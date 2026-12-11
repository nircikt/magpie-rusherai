import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { ensureProfile, withClaimLock } from "../src/tools.mjs"
import { toFirestore, runQueryAll } from "../src/firebase.mjs"

// A Firestore REST mock. `holders` maps a referral-code doc path to its owner uid (or null = free).
function firestoreMock({ existingProfile = null, holders = {}, onPatch = () => {} }) {
  const patched = []
  const fn = async (url, init = {}) => {
    const method = init.method ?? "GET"
    if (url.includes("/users/") && method === "GET") {
      if (!existingProfile) return new Response("{}", { status: 404 })
      return new Response(JSON.stringify({ fields: toFirestore(existingProfile) }), { status: 200 })
    }
    if (url.includes("/referralCodes/") && method === "GET") {
      const owner = holders[url.split("/referralCodes/")[1]?.split("?")[0]]
      if (owner === undefined || owner === null) return new Response("{}", { status: 404 })
      return new Response(JSON.stringify({ fields: toFirestore({ uid: owner }) }), { status: 200 })
    }
    if (method === "PATCH") { patched.push(url); onPatch(url, init); return new Response("{}", { status: 200 }) }
    return new Response("{}", { status: 200 })
  }
  fn.patched = patched
  return fn
}

test("ensureProfile never clobbers another user's referral code; retries then fails closed (R7-9)", async () => {
  // Every candidate code already belongs to someone else (wildcard holder): the loop must exhaust its
  // retries and throw, and must NOT PATCH any referralCodes doc (no overwrite of another owner).
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? "GET"
    if (url.includes("/users/") && method === "GET") return new Response("{}", { status: 404 })
    if (url.includes("/referralCodes/") && method === "GET") {
      return new Response(JSON.stringify({ fields: toFirestore({ uid: "other-user" }) }), { status: 200 })
    }
    if (method === "PATCH") { fetchImpl.patched.push(url); return new Response("{}", { status: 200 }) }
    return new Response("{}", { status: 200 })
  }
  fetchImpl.patched = []
  await assert.rejects(
    () => ensureProfile({ idToken: "t", uid: "me", email: "me@x.test", fetchImpl }),
    /referral_code_collision/,
  )
  assert.equal(fetchImpl.patched.filter((u) => u.includes("/referralCodes/")).length, 0, "must not overwrite any existing code doc")
})

test("ensureProfile creates the profile and claims a free referral code (R7-9)", async () => {
  const fetchImpl = firestoreMock({ existingProfile: null, holders: {} }) // all codes free
  const out = await ensureProfile({ idToken: "t", uid: "me", email: "me@x.test", fetchImpl })
  assert.equal(out.created, true)
  assert.ok(out.profile.referralCode, "a referral code is generated")
  assert.ok(fetchImpl.patched.some((u) => u.includes("/users/me")), "profile doc written")
  assert.ok(fetchImpl.patched.some((u) => u.includes(`/referralCodes/${out.profile.referralCode}`)), "code doc claimed")
})

test("ensureProfile reuses a code already owned by this uid instead of regenerating forever (R7-9)", async () => {
  // The holder of whatever code is generated is this same uid (a prior partial creation): reuse it.
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? "GET"
    if (url.includes("/users/") && method === "GET") return new Response("{}", { status: 404 })
    if (url.includes("/referralCodes/") && method === "GET") {
      return new Response(JSON.stringify({ fields: toFirestore({ uid: "me" }) }), { status: 200 })
    }
    if (method === "PATCH") { fetchImpl.patched.push(url); return new Response("{}", { status: 200 }) }
    return new Response("{}", { status: 200 })
  }
  fetchImpl.patched = []
  const out = await ensureProfile({ idToken: "t", uid: "me", email: "me@x.test", fetchImpl })
  assert.equal(out.created, true)
  assert.ok(fetchImpl.patched.some((u) => u.includes("/referralCodes/")), "own code is (re)claimed, not skipped")
})

// ---- R8 audit fixes --------------------------------------------------------------------------

test("runQueryAll pages past the first 100 rows via a startAfter document cursor (R8-3/R9-2)", async () => {
  // Real firestore v1 protocol: the request has NO pageToken field and the response has NO
  // continueToken field (R8-3's mock invented both → false green). Paging is structuredQuery
  // startAfter with a document reference under an explicit __name__ ordering.
  const full = "projects/aichat-1a829/databases/(default)/documents/"
  const allRows = Array.from({ length: 101 }, (_, i) => ({ _name: `${full}referrals/r${String(i).padStart(3, "0")}`, newUserUid: `u${i}` }))
  const cursors = []
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body)
    assert.equal(body.pageToken, undefined, "pageToken is not a real RunQueryRequest field")
    assert.equal(body.structuredQuery.orderBy[0].field.fieldPath, "__name__", "the cursor must anchor on __name__")
    const startAfter = body.structuredQuery.startAfter?.[0]?.referenceValue
    cursors.push(startAfter ?? null)
    const startIdx = startAfter ? allRows.findIndex((r) => r._name === startAfter) + 1 : 0
    const slice = allRows.slice(startIdx, startIdx + body.structuredQuery.limit)
    const out = slice.map((r) => ({ document: { name: r._name, fields: toFirestore({ newUserUid: r.newUserUid }) } }))
    return new Response(JSON.stringify(out), { status: 200 })
  }
  const all = await runQueryAll({ collection: "referrals", field: "referrerUid", value: "host1", idToken: "t", fetchImpl })
  assert.deepEqual(cursors, [null, allRows[99]._name], "page 2 must resume after exactly the 100th document")
  assert.equal(all.length, 101, "every row across pages is returned")
  assert.ok(all.some((r) => r.newUserUid === "u100"), "the 101st invite is visible to the claim")
})

test("runQueryAll's cursor never skips a row that arrives mid-scan (R9-2)", async () => {
  // A row written between two pages: an offset pager skips it (offset counts from the start),
  // a startAfter cursor still sees it because the next page resumes after the last-read document.
  const full = "projects/aichat-1a829/databases/(default)/documents/"
  let lateRow = null
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body)
    const startAfter = body.structuredQuery.startAfter?.[0]?.referenceValue
    const rows = [{ _name: `${full}referrals/a`, newUserUid: "a" }]
    if (!startAfter) lateRow = { _name: `${full}referrals/late`, newUserUid: "late" }
    const ordered = [...rows.filter((r) => r._name !== "late"), ...(lateRow ? [lateRow] : [])].filter((r) => !startAfter || r._name > startAfter)
    const slice = ordered.slice(0, body.structuredQuery.limit)
    return new Response(JSON.stringify(slice.map((r) => ({ document: { name: r._name, fields: toFirestore({ newUserUid: r.newUserUid }) } }))), { status: 200 })
  }
  const all = await runQueryAll({ collection: "referrals", field: "referrerUid", value: "h", idToken: "t", fetchImpl, pageSize: 1 })
  assert.ok(all.some((r) => r.newUserUid === "late"), "a row written between pages must not be skipped")
})

test("runQueryAll stops on a short page and de-dupes a repeating backend instead of spinning (R8-3/R9-2)", async () => {
  let calls = 0
  const fetchImpl = async (_url, init) => {
    calls++
    const body = JSON.parse(init.body)
    assert.ok(Array.isArray(body.structuredQuery.orderBy), "the __name__ ordering must always be present")
    // A pathological backend that keeps returning the SAME full page must not loop forever:
    // de-dupe keeps seen.size flat, and the page cap bounds the calls.
    const out = [{ document: { name: "projects/x/databases/(default)/documents/referrals/x", fields: toFirestore({ newUserUid: "x" }) } }]
    return new Response(JSON.stringify(out), { status: 200 })
  }
  const all = await runQueryAll({ collection: "referrals", field: "referrerUid", value: "h", idToken: "t", fetchImpl, pageSize: 1 })
  assert.ok(calls <= 12, `a repeating page must not loop forever (calls=${calls})`)
  assert.equal(all.length, 1, "de-duplicated across pages")
})

test("waiting for the claim lock honours ctx.abort instead of sleeping out the full wait (R8-6)", async () => {
  let release
  const held = new Promise((r) => { release = r })
  const first = withClaimLock("uid-abort-test", async () => { await held })
  await new Promise((r) => setTimeout(r, 40)) // let the first caller take the lock
  const ac = new AbortController()
  const t0 = Date.now()
  setTimeout(() => ac.abort(new Error("user cancelled")), 120)
  await assert.rejects(() => withClaimLock("uid-abort-test", async () => "never", ac.signal), /user cancelled|aborted/)
  const waited = Date.now() - t0
  assert.ok(waited < 1200, `abort must wake the lock wait promptly (waited ${waited}ms)`)
  release()
  await first
})