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

test("runQueryAll pages past the first 100 rows instead of saturating the claim ledger (R8-3)", async () => {
  // 100 already-claimed rows on page 1, the 101st (unclaimed) on page 2 — the old limit:100 read saw
  // only page 1, so `fresh` was empty forever and invite #101 was never credited.
  const pages = [
    { rows: Array.from({ length: 100 }, (_, i) => ({ _name: `p/referrals/r${i}`, newUserUid: `u${i}` })), continueToken: "tok-2" },
    { rows: [{ _name: "p/referrals/r100", newUserUid: "u100" }], continueToken: null },
  ]
  let calls = 0
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body)
    const page = pages[Math.min(calls, pages.length - 1)]
    calls++
    assert.ok(body.structuredQuery.orderBy?.length, "a stable order is required for a real cursor")
    const out = page.rows.map((r) => ({ document: { name: r._name, fields: toFirestore({ newUserUid: r.newUserUid }) } }))
    if (page.continueToken) out.push({ continueToken: page.continueToken })
    return new Response(JSON.stringify(out), { status: 200 })
  }
  const all = await runQueryAll({ collection: "referrals", field: "referrerUid", value: "host1", idToken: "t", fetchImpl })
  assert.equal(calls, 2, "the second page must actually be fetched")
  assert.equal(all.length, 101, "every row across pages is returned")
  assert.ok(all.some((r) => r.newUserUid === "u100"), "the 101st invite is visible to the claim")
})

test("runQueryAll stops on a non-advancing or absent cursor instead of spinning (R8-3)", async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls++
    return new Response(JSON.stringify([{ document: { name: "p/referrals/x", fields: toFirestore({ newUserUid: "x" }) }, continueToken: "same" }]), { status: 200 })
  }
  const all = await runQueryAll({ collection: "referrals", field: "referrerUid", value: "h", idToken: "t", fetchImpl, pageSize: 1 })
  assert.ok(calls <= 3, `a repeating token must not loop forever (calls=${calls})`)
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