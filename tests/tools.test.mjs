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

test("ensureProfile writes referralCodes/ BEFORE users/ so a failed code write cannot strand a code-less profile (R11)", async () => {
  // audit-r11: the old order (users first) left a permanent half-state — if the second write failed,
  // every later call saw `existing` and returned, so the account pointed at a code that never landed.
  // Assert the order, and that a failure of the FIRST write leaves users/ untouched (clean retry).
  const order = []
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? "GET"
    if (url.includes("/users/") && method === "GET") return new Response("{}", { status: 404 })
    if (url.includes("/referralCodes/") && method === "GET") return new Response("{}", { status: 404 })
    if (method === "PATCH") {
      order.push(url.includes("/referralCodes/") ? "code" : "profile")
      if (url.includes("/referralCodes/")) return new Response(JSON.stringify({ error: { message: "boom" } }), { status: 500 })
      return new Response("{}", { status: 200 })
    }
    return new Response("{}", { status: 200 })
  }
  await assert.rejects(() => ensureProfile({ idToken: "t", uid: "me", email: "me@x.test", fetchImpl }))
  assert.deepEqual(order, ["code"], "the code doc is attempted FIRST; the profile is never written when the code fails")
})

test("ensureProfile repairs a profile whose referralCode is empty instead of returning it broken (R11)", async () => {
  // A half-written profile with no code used to be returned as-is forever: no invite could be redeemed.
  // repairCode is opt-in (the referral tool) so quota/checkin hot paths stay single-read and read-only.
  const fetchImpl = firestoreMock({ existingProfile: { uid: "me", email: "me@x.test", referralCode: "" }, holders: {} })
  const out = await ensureProfile({ idToken: "t", uid: "me", email: "me@x.test", fetchImpl, repairCode: true })
  assert.equal(out.created, false)
  assert.equal(out.repairedCode, out.profile.referralCode)
  assert.match(out.profile.referralCode, /^RUSH[A-Z0-9]{6}$/, "a real code is minted")
  assert.ok(fetchImpl.patched.some((u) => u.includes(`/referralCodes/${out.profile.referralCode}`)), "code doc created")
  assert.ok(fetchImpl.patched.some((u) => u.includes("/users/me")), "profile patched with the new code")
})

test("ensureProfile's hot path (no repairCode) never mints a code or throws on a code-less profile (R11)", async () => {
  // Guard for scripts/check.mjs's R6-1 quota-window probe: usage/checkin must not do extra reads here,
  // or a code-less profile blanks the whole quota card via the usage catch.
  const fetchImpl = firestoreMock({ existingProfile: { uid: "me", email: "me@x.test", referralCode: "" }, holders: {} })
  const out = await ensureProfile({ idToken: "t", uid: "me", email: "me@x.test", fetchImpl })
  assert.equal(out.created, false)
  assert.equal(out.profile.referralCode, "")
  assert.equal(fetchImpl.patched.length, 0, "no write on the hot path")
})

// ---- R8 audit fixes --------------------------------------------------------------------------

// Protocol-faithful mock: the real Firestore API rejects ANY unknown field in the RunQueryRequest
// body with a 400. A mock that silently ignores invented fields is what let R8-3's pageToken and
// R9-2's startAfter sit undetected — every pagination test mock must therefore reject unknown keys.
const PROTOCOL_KEYS = new Set(["structuredQuery", "newTransaction", "transaction", "readTime", "explainOptions"])
const STRUCT_KEYS = new Set(["select", "from", "where", "orderBy", "startAt", "endAt", "offset", "limit", "findNearest"])
const rejectUnknownFields = (body) => {
  for (const k of Object.keys(body)) {
    if (!PROTOCOL_KEYS.has(k)) return new Response(`{"error":{"code":400,"message":"Unknown name \"${k}\""}}`, { status: 400 })
  }
  const sq = body.structuredQuery ?? {}
  for (const k of Object.keys(sq)) {
    if (!STRUCT_KEYS.has(k)) return new Response(`{"error":{"code":400,"message":"Unknown name \"structuredQuery.${k}\""}}`, { status: 400 })
  }
  return null
}

// Reads the cursor from the protocol-correct spelling: startAt { values:[{referenceValue}], before:false }.
const readCursor = (body) => {
  if (body.structuredQuery.startAt) assert.equal(body.structuredQuery.startAt.before, false, "continuation must exclude the cursor document")
  return body.structuredQuery.startAt?.values?.[0]?.referenceValue
}

test("runQueryAll pages past the first 100 rows via a startAt document cursor (R8-3/R9-2/R10-1)", async () => {
  // Real firestore v1 protocol: the request has NO pageToken field and NO `startAfter` field —
  // the cursor is `startAt { values, before }`. R9-2 invented `startAfter` and the mocks consumed
  // the invention, so the wrong wire shape was never caught (same false-green pattern as R8-3).
  const full = "projects/aichat-1a829/databases/(default)/documents/"
  const allRows = Array.from({ length: 101 }, (_, i) => ({ _name: `${full}referrals/r${String(i).padStart(3, "0")}`, newUserUid: `u${i}` }))
  const cursors = []
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body)
    const rejection = rejectUnknownFields(body)
    if (rejection) return rejection
    assert.equal(body.pageToken, undefined, "pageToken is not a real RunQueryRequest field")
    assert.equal(body.structuredQuery.startAfter, undefined, "startAfter is not a real StructuredQuery field (R10-1)")
    assert.equal(body.structuredQuery.orderBy[0].field.fieldPath, "__name__", "the cursor must anchor on __name__")
    const cursor = readCursor(body)
    cursors.push(cursor ?? null)
    const startIdx = cursor ? allRows.findIndex((r) => r._name === cursor) + 1 : 0
    const slice = allRows.slice(startIdx, startIdx + body.structuredQuery.limit)
    const out = slice.map((r) => ({ document: { name: r._name, fields: toFirestore({ newUserUid: r.newUserUid }) } }))
    return new Response(JSON.stringify(out), { status: 200 })
  }
  const { rows: all } = await runQueryAll({ collection: "referrals", field: "referrerUid", value: "host1", idToken: "t", fetchImpl })
  assert.deepEqual(cursors, [null, allRows[99]._name], "page 2 must resume after exactly the 100th document")
  assert.equal(all.length, 101, "every row across pages is returned")
  assert.ok(all.some((r) => r.newUserUid === "u100"), "the 101st invite is visible to the claim")
})

test("runQueryAll's cursor never skips a row that arrives mid-scan (R9-2/R10-1)", async () => {
  // A row written between two pages: an offset pager skips it (offset counts from the start),
  // a startAt cursor still sees it because the next page resumes after the last-read document.
  const full = "projects/aichat-1a829/databases/(default)/documents/"
  let lateRow = null
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body)
    const rejection = rejectUnknownFields(body)
    if (rejection) return rejection
    const cursor = readCursor(body)
    const rows = [{ _name: `${full}referrals/a`, newUserUid: "a" }]
    if (!cursor) lateRow = { _name: `${full}referrals/late`, newUserUid: "late" }
    const ordered = [...rows, ...(lateRow ? [lateRow] : [])].filter((r) => !cursor || r._name > cursor)
    const slice = ordered.slice(0, body.structuredQuery.limit)
    return new Response(JSON.stringify(slice.map((r) => ({ document: { name: r._name, fields: toFirestore({ newUserUid: r.newUserUid }) } }))), { status: 200 })
  }
  const { rows: all } = await runQueryAll({ collection: "referrals", field: "referrerUid", value: "h", idToken: "t", fetchImpl, pageSize: 1 })
  assert.ok(all.some((r) => r.newUserUid === "late"), "a row written between pages must not be skipped")
})

test("runQueryAll stops on a short page and de-dupes a repeating backend instead of spinning (R8-3/R9-2/R10-1)", async () => {
  let calls = 0
  const fetchImpl = async (_url, init) => {
    calls++
    const body = JSON.parse(init.body)
    const rejection = rejectUnknownFields(body)
    if (rejection) return rejection
    assert.ok(Array.isArray(body.structuredQuery.orderBy), "the __name__ ordering must always be present")
    // A pathological backend that keeps returning the SAME full page must not loop forever:
    // de-dupe keeps seen.size flat, and the page cap bounds the calls.
    const out = [{ document: { name: "projects/x/databases/(default)/documents/referrals/x", fields: toFirestore({ newUserUid: "x" }) } }]
    return new Response(JSON.stringify(out), { status: 200 })
  }
  const { rows: all } = await runQueryAll({ collection: "referrals", field: "referrerUid", value: "h", idToken: "t", fetchImpl, pageSize: 1 })
  assert.ok(calls <= 12, `a repeating page must not loop forever (calls=${calls})`)
  assert.equal(all.length, 1, "de-duplicated across pages")
})

test("a backend that never advances hands back NO cursor instead of an unusable one (R12)", async () => {
  // Before R12 a repeating FULL page returned nextCursor = the very document the scan had already
  // reached. A caller obeying "continue with cursor=…" then re-read the same page forever with zero
  // progress, and nothing in the result said the cursor was useless.
  const name = "projects/x/databases/(default)/documents/referrals/a"
  const fetchImpl = async () => new Response(JSON.stringify([
    { document: { name, fields: toFirestore({ newUserUid: "a" }) } },
    { document: { name, fields: toFirestore({ newUserUid: "a" }) } },
  ]), { status: 200 })
  const res = await runQueryAll({ collection: "referrals", field: "referrerUid", value: "h", idToken: "t", fetchImpl, pageSize: 2 })
  assert.equal(res.rows.length, 1, "the repeat is de-duplicated")
  assert.equal(res.truncated, true, "an unadvanceable scan is NOT a complete read")
  assert.equal(res.nextCursor, null, "no cursor is offered when resuming cannot make progress")
})

test("a re-served boundary document still lets the scan advance (R12)", async () => {
  // `startAt {values, before:false}` is the exclusive (startAfter) shape; a backend that served the
  // cursor row INCLUSIVELY used to leave tail === cursor, stalling the walk at limit-1 new rows/page.
  const full = "projects/x/databases/(default)/documents/referrals/"
  const rows = Array.from({ length: 6 }, (_, i) => ({ name: `${full}r${i}`, uid: `u${i}` }))
  let calls = 0
  const fetchImpl = async (_url, init) => {
    calls++
    const body = JSON.parse(init.body)
    const rejection = rejectUnknownFields(body)
    if (rejection) return rejection
    const cursor = readCursor(body)
    // INCLUSIVE cursor: the page starts AT the cursor document, not after it.
    const startIdx = cursor ? rows.findIndex((r) => r.name === cursor) : 0
    const slice = rows.slice(startIdx, startIdx + body.structuredQuery.limit)
    return new Response(JSON.stringify(slice.map((r) => ({ document: { name: r.name, fields: toFirestore({ newUserUid: r.uid }) } }))), { status: 200 })
  }
  const res = await runQueryAll({ collection: "referrals", field: "referrerUid", value: "h", idToken: "t", fetchImpl, pageSize: 2 })
  assert.equal(res.rows.length, 6, "every row is reached even under inclusive-cursor semantics")
  assert.equal(res.truncated, false)
  assert.ok(calls <= 12)
})

test("runQueryAll flags a capped read instead of reporting it as complete (R10-3)", async () => {
  // 1500 rows with the default maxRows=1000: the reader must stop at the cap AND tell the caller.
  const full = "projects/aichat-1a829/databases/(default)/documents/"
  const allRows = Array.from({ length: 1500 }, (_, i) => ({ _name: `${full}referrals/r${String(i).padStart(4, "0")}`, newUserUid: `u${i}` }))
  let calls = 0
  const fetchImpl = async (_url, init) => {
    calls++
    const body = JSON.parse(init.body)
    const rejection = rejectUnknownFields(body)
    if (rejection) return rejection
    const cursor = readCursor(body)
    const startIdx = cursor ? allRows.findIndex((r) => r._name === cursor) + 1 : 0
    const slice = allRows.slice(startIdx, startIdx + body.structuredQuery.limit)
    return new Response(JSON.stringify(slice.map((r) => ({ document: { name: r._name, fields: toFirestore({ newUserUid: r.newUserUid }) } }))), { status: 200 })
  }
  const { rows: all, truncated } = await runQueryAll({ collection: "referrals", field: "referrerUid", value: "h", idToken: "t", fetchImpl })
  assert.equal(all.length, 1000, "the reader stops exactly at the cap")
  assert.equal(truncated, true, "a capped read must be flagged, not silently reported as complete")
  assert.ok(calls >= 10, `a 1000-row cap needs the full page walk (calls=${calls})`)
  // And a ledger under the cap is reported as NOT truncated.
  let calls2 = 0
  const fetchImpl2 = async (_url, init) => {
    calls2++
    const body = JSON.parse(init.body)
    const rejection = rejectUnknownFields(body)
    if (rejection) return rejection
    const out = [{ document: { name: "projects/x/databases/(default)/documents/referrals/a", fields: toFirestore({ newUserUid: "a" }) } }]
    return new Response(JSON.stringify(out), { status: 200 })
  }
  const res2 = await runQueryAll({ collection: "referrals", field: "referrerUid", value: "h", idToken: "t", fetchImpl: fetchImpl2, pageSize: 100 })
  assert.equal(res2.truncated, false, "a complete read must not be flagged truncated")
  assert.ok(calls2 <= 1)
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