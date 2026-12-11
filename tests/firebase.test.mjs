import test, { beforeEach } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { checkinInfo, balanceInfo, referralInfo, loadAccount } from "../src/tools.mjs"
import { summarizeProfile, makeReferralCode, toFirestore, fromFirestore, commit, runQuery, cachedSession, __resetSessionCache, WEEK_MS, WEEKLY_TOKENS } from "../src/firebase.mjs"

beforeEach(() => { __resetSessionCache() })

const UID = "uid-test-1"

function accountDir() {
  const dir = mkdtempSync(path.join(tmpdir(), "rusherai-account-"))
  writeFileSync(path.join(dir, "rusherai-account.json"), JSON.stringify({ email: "t@example.com", uid: UID, refresh: "REFRESH-TOKEN-VALUE" }))
  return dir
}

// A programmable Firestore/Identity fake: routes by URL, records every request.
function fakeFirestore({ profile, codeDoc = null, fail = null } = {}) {
  const calls = []
  let current = profile
  const fn = async (url, init = {}) => {
    const method = String(init.method ?? "GET").toUpperCase()
    calls.push({ url, method, body: init.body })
    if (fail && fail(url, method)) return new Response(JSON.stringify({ error: { message: "boom" } }), { status: 500 })
    if (url.includes("securetoken.googleapis.com")) {
      return new Response(JSON.stringify({ id_token: "ID-TOKEN", refresh_token: "REFRESH-TOKEN-VALUE", user_id: UID, expires_in: "3600" }), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (url.includes(":commit")) return new Response(JSON.stringify({ commitTime: "2026-12-11T00:00:00Z" }), { status: 200 })
    if (url.includes(":runQuery")) return new Response(JSON.stringify([{ document: { fields: toFirestore({ referrerUid: UID, newUserUid: UID, newUserName: "Bob", createdAt: Date.now() }) } }]), { status: 200, headers: { "content-type": "application/json" } })
    if (url.includes("referrals/")) {
      if (method === "PATCH") return new Response(JSON.stringify({ fields: toFirestore({ ok: true }) }), { status: 200 })
      return new Response("{}", { status: 404 })
    }
    if (url.includes("referralCodes/")) {
      if (method === "PATCH") return new Response(JSON.stringify({ fields: toFirestore({ ok: true }) }), { status: 200 })
      if (!codeDoc) return new Response("{}", { status: 404 })
      return new Response(JSON.stringify({ fields: toFirestore(codeDoc) }), { status: 200 })
    }
    if (url.includes(`users/${UID}`)) {
      if (method === "PATCH") {
        const fields = JSON.parse(init.body).fields
        current = { ...(current ?? {}), ...fromFirestore({ fields }) }
        return new Response(JSON.stringify({ fields: toFirestore(current) }), { status: 200 })
      }
      if (!current) return new Response("{}", { status: 404 })
      return new Response(JSON.stringify({ fields: toFirestore(current) }), { status: 200 })
    }
    if (url.includes("users/")) return new Response(JSON.stringify({ fields: toFirestore({ displayName: "Alice" }) }), { status: 200 })
    return new Response("{}", { status: 404 })
  }
  fn.calls = calls
  fn.profile = () => current
  return fn
}

const baseProfile = (over = {}) => ({
  uid: UID, email: "t@example.com", displayName: "Tester", photoURL: "",
  referralCode: "RUSHABC234", referredBy: null, referredByUid: null,
  weeklyTokens: WEEKLY_TOKENS, used: 12_000_000, bonusTokens: 0, referralCount: 0, totalUsed: 12_000_000,
  periodStart: Date.now() - 3600_000, createdAt: Date.now() - 3600_000, updatedAt: Date.now(),
  ...over,
})

test("summarizeProfile mirrors the site's allowance maths", () => {
  const s = summarizeProfile(baseProfile({ bonusTokens: 5_000_000, periodStart: Date.now() - 8 * 24 * 3600_000 }))
  assert.equal(s.used, 12_000_000)
  assert.equal(s.weeklyLeft, WEEKLY_TOKENS - 12_000_000)
  assert.equal(s.available, WEEKLY_TOKENS - 12_000_000 + 5_000_000)
  assert.equal(s.windowExpired, true)
  assert.ok(s.msUntilReset >= 0)
})

test("checkin inside the window reports 'already' and performs no write", async () => {
  const dir = accountDir()
  const fetchImpl = fakeFirestore({ profile: baseProfile() })
  const result = await checkinInfo({ directory: dir, fetchImpl })
  assert.equal(result.outcome, "already")
  assert.equal(fetchImpl.calls.some((c) => c.method === "PATCH"), false)
  rmSync(dir, { recursive: true, force: true })
})

test("checkin after 7 days rolls the window over and patches used=0", async () => {
  const dir = accountDir()
  const fetchImpl = fakeFirestore({ profile: baseProfile({ periodStart: Date.now() - 8 * 24 * 3600_000 }) })
  const result = await checkinInfo({ directory: dir, fetchImpl })
  assert.equal(result.outcome, "claimed")
  assert.equal(result.profile.used, 0)
  const patch = fetchImpl.calls.find((c) => c.method === "PATCH")
  assert.ok(patch.url.includes("users/" + UID))
  assert.match(patch.url, /updateMask\.fieldPaths=used/)
  assert.match(patch.url, /updateMask\.fieldPaths=periodStart/)
  rmSync(dir, { recursive: true, force: true })
})

test("checkin creates the profile document when Firestore has none", async () => {
  const dir = accountDir()
  const fetchImpl = fakeFirestore({ profile: null })
  const result = await checkinInfo({ directory: dir, fetchImpl })
  assert.equal(result.outcome, "created")
  const patched = fetchImpl.calls.filter((c) => c.method === "PATCH").map((c) => c.url)
  assert.ok(patched.some((u) => u.includes(`users/${UID}`)))
  assert.ok(patched.some((u) => u.includes("referralCodes/")))
  rmSync(dir, { recursive: true, force: true })
})

test("balance exposes code, share url and invite list", async () => {
  const dir = accountDir()
  const fetchImpl = fakeFirestore({ profile: baseProfile({ bonusTokens: 5_000_000, referralCount: 1 }) })
  const result = await balanceInfo({ directory: dir, fetchImpl })
  assert.equal(result.referralCode, "RUSHABC234")
  assert.equal(result.referralLink, "https://rusherai.com/?ref=RUSHABC234")
  assert.equal(result.profile.bonusTokens, 5_000_000)
  assert.equal(result.invites, 1)
  rmSync(dir, { recursive: true, force: true })
})

test("referral with no code returns the share info and writes nothing", async () => {
  const dir = accountDir()
  const fetchImpl = fakeFirestore({ profile: baseProfile() })
  const result = await referralInfo({ directory: dir, fetchImpl })
  assert.equal(result.action, "info")
  assert.equal(result.ownCode, "RUSHABC234")
  assert.equal(fetchImpl.calls.some((c) => c.method === "PATCH"), false)
  rmSync(dir, { recursive: true, force: true })
})

test("referral redeem binds the invite relation and writes the create-only ledger row", async () => {
  const dir = accountDir()
  const fetchImpl = fakeFirestore({ profile: baseProfile(), codeDoc: { uid: "inviter-1", displayName: "Alice", photoURL: "" } })
  const result = await referralInfo({ code: "rushxyz789", directory: dir, fetchImpl })
  assert.equal(result.action, "redeemed")
  assert.equal(result.code, "RUSHXYZ789")
  assert.equal(result.ledger, "written")
  const patched = fetchImpl.calls.filter((c) => c.method === "PATCH").map((c) => c.url)
  assert.ok(patched.some((u) => u.includes(`users/${UID}`) && u.includes("updateMask.fieldPaths=referredBy")))
  assert.ok(patched.some((u) => u.includes(`referrals/${UID}`)))
  // never writes another user's document: rules answer 403 there
  assert.equal(patched.some((u) => u.includes("users/inviter-1")), false)
  rmSync(dir, { recursive: true, force: true })
})

test("referral claim credits the inviter via an atomic :commit (increment + arrayUnion), not a RMW PATCH", async () => {
  const dir = accountDir()
  const fetchImpl = fakeFirestore({ profile: baseProfile({ referralCount: 0, bonusTokens: 0 }) })
  const result = await referralInfo({ action: "claim", directory: dir, fetchImpl })
  assert.equal(result.action, "claim")
  assert.equal(result.claimed, 1)
  assert.equal(result.bonus, 5_000_000)
  assert.equal(result.profile.bonusTokens, 5_000_000)
  const commitCall = fetchImpl.calls.find((c) => c.url.includes(":commit"))
  assert.ok(commitCall, "claim must use an atomic :commit")
  const tf = JSON.parse(commitCall.body).writes.find((w) => w.transform).transform.fieldTransforms
  assert.ok(tf.some((t) => t.fieldPath === "bonusTokens" && t.increment.integerValue === "5000000"))
  assert.ok(tf.some((t) => t.fieldPath === "referralCount" && t.increment.integerValue === "1"))
  assert.ok(tf.some((t) => t.fieldPath === "claimedRefs" && t.appendMissingElements.values.length === 1))
  assert.equal(fetchImpl.calls.some((c) => c.method === "PATCH" && c.url.includes(`users/${UID}`)), false, "no absolute-value PATCH of the users doc")
  rmSync(dir, { recursive: true, force: true })
})

test("referral claim is idempotent once the invitee is recorded as claimed", async () => {
  const dir = accountDir()
  const fetchImpl = fakeFirestore({ profile: baseProfile({ claimedRefs: [UID] }) })
  const result = await referralInfo({ action: "claim", directory: dir, fetchImpl })
  assert.equal(result.claimed, 0)
  assert.equal(fetchImpl.calls.some((c) => c.method === "PATCH"), false)
  rmSync(dir, { recursive: true, force: true })
})

test("referral refuses an unknown code and a self-redeem", async () => {
  const dir = accountDir()
  const missing = fakeFirestore({ profile: baseProfile(), codeDoc: null })
  await assert.rejects(() => referralInfo({ code: "RUSHNOPE99", directory: dir, fetchImpl: missing }), /不存在/)
  const self = fakeFirestore({ profile: baseProfile(), codeDoc: { uid: UID, displayName: "me" } })
  await assert.rejects(() => referralInfo({ code: "RUSHABC234", directory: dir, fetchImpl: self }), /自己/)
  rmSync(dir, { recursive: true, force: true })
})

test("missing credentials produce a clear sign-in error, not a stack trace", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "rusherai-empty-"))
  // accountFile pins the lookup to a nonexistent path so the test never falls through to the real
  // ~/.config/magpie store on a machine that has logged in (P2-10 test isolation).
  const accountFile = path.join(dir, "absent-account.json")
  await assert.rejects(() => checkinInfo({ directory: dir, accountFile, fetchImpl: fakeFirestore({ profile: null }) }), /登录/)
  rmSync(dir, { recursive: true, force: true })
})

test("redeem writes the ledger BEFORE binding, and a ledger failure leaves the account unbound (P2-8)", async () => {
  const dir = accountDir()
  // Fail only the create-only ledger PATCH; the users-doc bind must never happen.
  const fetchImpl = fakeFirestore({ profile: baseProfile(), codeDoc: { uid: "inviter-1", displayName: "Alice" }, fail: (url, method) => method === "PATCH" && url.includes(`referrals/${UID}`) })
  await assert.rejects(() => referralInfo({ code: "rushxyz789", directory: dir, fetchImpl }), /流水/)
  assert.equal(fetchImpl.calls.some((c) => c.method === "PATCH" && c.url.includes(`users/${UID}`) && c.url.includes("referredBy")), false, "must not bind referredBy when the ledger failed")
  rmSync(dir, { recursive: true, force: true })
})

test("referral code generator uses the site alphabet and the RUSH prefix", () => {
  const code = makeReferralCode(new Uint8Array([0, 1, 2, 3, 4, 5]))
  assert.match(code, /^RUSH[A-Z2-9]{6}$/)
})

test("loadAccount prefers the plugin's own store file", () => {
  const dir = accountDir()
  assert.equal(loadAccount({ directory: dir }).uid, UID)
  rmSync(dir, { recursive: true, force: true })
})

test("commit keeps BOTH plain fields and increments when one write carries both (#10)", async () => {
  let body = null
  const fetchImpl = async (_url, init) => {
    body = JSON.parse(init.body)
    return new Response(JSON.stringify({ commitTime: "2026-12-11T00:00:00Z" }), { status: 200 })
  }
  await commit({
    idToken: "ID", fetchImpl,
    writes: [{ update: `users/${UID}`, fields: { updatedAt: 1 }, transform: [{ field: "bonusTokens", increment: 5000000 }] }],
  })
  assert.equal(body.writes.length, 2, "update and transform must both survive")
  assert.ok(body.writes.some((w) => w.update?.fields?.updatedAt), "plain field write present")
  assert.ok(body.writes.some((w) => w.transform?.fieldTransforms?.[0]?.increment?.integerValue === "5000000"), "increment write present")
})

test("commit expands appendMissingElements into a REST arrayUnion fieldTransform", async () => {
  let body = null
  const fetchImpl = async (_url, init) => {
    body = JSON.parse(init.body)
    return new Response(JSON.stringify({ commitTime: "2026-12-11T00:00:00Z" }), { status: 200 })
  }
  await commit({
    idToken: "ID", fetchImpl,
    writes: [{ update: `users/${UID}`, fields: { updatedAt: 1 }, transform: [{ field: "claimedRefs", appendMissingElements: ["u2", "u3"] }] }],
  })
  const tf = body.writes.find((w) => w.transform).transform.fieldTransforms
  assert.equal(tf[0].fieldPath, "claimedRefs")
  assert.deepEqual(tf[0].appendMissingElements.values, [{ stringValue: "u2" }, { stringValue: "u3" }])
})

// A securetoken-only fake that counts mints and lets the test set the ID-token lifetime.
function tokenFake(expiresIn = "3600") {
  const calls = []
  const fn = async (url) => {
    calls.push(url)
    return new Response(JSON.stringify({ id_token: "ID-TOKEN", refresh_token: "REFRESH-TOKEN-VALUE", user_id: UID, expires_in: expiresIn }), { status: 200, headers: { "content-type": "application/json" } })
  }
  fn.calls = calls
  return fn
}

test("cachedSession reuses a fresh ID token: no second securetoken round-trip", async () => {
  const fetchImpl = tokenFake("3600")
  const a = await cachedSession({ refreshToken: "REFRESH-TOKEN-VALUE", fetchImpl })
  const b = await cachedSession({ refreshToken: "REFRESH-TOKEN-VALUE", fetchImpl })
  assert.equal(a.idToken, "ID-TOKEN")
  assert.equal(b.idToken, "ID-TOKEN")
  assert.equal(fetchImpl.calls.length, 1, "the second call must hit the cache, not Firebase")
})

test("cachedSession re-mints inside the 60s expiry buffer (expires_in=30 never counts as fresh)", async () => {
  const fetchImpl = tokenFake("30")
  await cachedSession({ refreshToken: "REFRESH-TOKEN-VALUE", fetchImpl })
  await cachedSession({ refreshToken: "REFRESH-TOKEN-VALUE", fetchImpl })
  assert.equal(fetchImpl.calls.length, 2, "a token expiring within the buffer must be refreshed")
})

test("cachedSession keys the cache by refresh token, so two accounts mint independently", async () => {
  const fetchImpl = tokenFake("3600")
  await cachedSession({ refreshToken: "ACCOUNT-A", fetchImpl })
  await cachedSession({ refreshToken: "ACCOUNT-B", fetchImpl })
  await cachedSession({ refreshToken: "ACCOUNT-A", fetchImpl })
  assert.equal(fetchImpl.calls.length, 2, "A cached after its first mint; B mints once")
})

test("runQuery parses the real Firestore JSON-array response (pretty-printed), not NDJSON (#224)", async () => {
  const doc = { fields: toFirestore({ referrerUid: UID, newUserUid: "u2", newUserName: "Bob", createdAt: 1 }) }
  // Google REST transcodes the server-streaming runQuery into a JSON ARRAY, usually pretty-printed.
  const prettyArray = JSON.stringify([{ document: doc }, { readTime: "2026-12-11T00:00:00Z" }], null, 2)
  const fetchImpl = async () => new Response(prettyArray, { status: 200, headers: { "content-type": "application/json" } })
  const rows = await runQuery({ collection: "referrals", field: "referrerUid", value: UID, idToken: "ID", fetchImpl })
  assert.equal(rows.length, 1, "the document row must survive; the readTime-only row is skipped")
  assert.equal(rows[0].newUserUid, "u2")
})

test("runQuery still accepts a compact array and an NDJSON fallback", async () => {
  const doc = { fields: toFirestore({ newUserUid: "u3" }) }
  const compact = async () => new Response(JSON.stringify([{ document: doc }]), { status: 200 })
  assert.equal((await runQuery({ collection: "referrals", field: "referrerUid", value: UID, idToken: "ID", fetchImpl: compact }))[0].newUserUid, "u3")
  const ndjson = async () => new Response(JSON.stringify({ document: doc }) + "\n", { status: 200 })
  assert.equal((await runQuery({ collection: "referrals", field: "referrerUid", value: UID, idToken: "ID", fetchImpl: ndjson }))[0].newUserUid, "u3")
})
