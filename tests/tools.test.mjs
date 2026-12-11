import test from "node:test"
import assert from "node:assert/strict"
import { ensureProfile } from "../src/tools.mjs"
import { toFirestore } from "../src/firebase.mjs"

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