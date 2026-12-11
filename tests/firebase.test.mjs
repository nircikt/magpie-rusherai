import test, { beforeEach } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync, unlinkSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { checkinInfo, checkinAndClaim, balanceInfo, referralInfo, loadAccount, pingModel, withClaimLock, statusInfo } from "../src/tools.mjs"
import { summarizeProfile, makeReferralCode, toFirestore, fromFirestore, commit, runQuery, runQueryAll, isoDateOrNull, cachedSession, invalidateSession, __resetSessionCache, usageCacheGet, usageCacheSet, __resetUsageCache, WEEK_MS, WEEKLY_TOKENS, signUpWithPassword, isTerminalAuthError, authRefresh } from "../src/firebase.mjs"

beforeEach(() => { __resetSessionCache(); __resetUsageCache() })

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

test("balance flags inviteesTruncated against the DISPLAY cap, not the query cap (R12 query / R13 display)", async () => {
  // R12 read 21 rows so a ledger of exactly 20 was not called "truncated" — but the card only SHOWS
  // slice(0,10). With the flag keyed to >20, a ledger of 11..20 hid 1..10 invitees with NO warning.
  // R13: the flag must track what the user can actually see (>10), while the query still reads 21 so
  // `invites`/ledger size stays honest. The old `exactly 20 → false` assertion encoded the mismatch.
  const rows = (n) => Array.from({ length: n }, (_, i) => ({ document: { fields: toFirestore({ newUserUid: `u${i}`, newUserName: `U${i}`, createdAt: 1 }) } }))
  const balanceWith = async (count) => {
    const dir = accountDir()
    const fetchImpl = async (url, init = {}) => {
      const u = String(url)
      if (u.includes("securetoken.googleapis.com")) return new Response(JSON.stringify({ id_token: "ID-TOKEN", refresh_token: "REFRESH-TOKEN-VALUE", user_id: UID, expires_in: "3600" }), { status: 200 })
      if (u.includes(":runQuery")) {
        const body = JSON.parse(init.body)
        assert.equal(body.structuredQuery.limit, 21, "read one extra row to prove truncation")
        return new Response(JSON.stringify(rows(count).slice(0, body.structuredQuery.limit)), { status: 200 })
      }
      if (u.includes(`users/${UID}`)) return new Response(JSON.stringify({ fields: toFirestore(baseProfile({ referralCount: count })) }), { status: 200 })
      if (u.includes("referralCodes/")) return new Response("{}", { status: 404 })
      return new Response("{}", { status: 404 })
    }
    const result = await balanceInfo({ directory: dir, fetchImpl })
    rmSync(dir, { recursive: true, force: true })
    return result
  }
  const ten = await balanceWith(10)
  assert.equal("inviteesTruncated" in ten, false, "exactly the display cap shows everything")
  assert.equal(ten.invitees.length, 10)
  const eleven = await balanceWith(11)
  assert.equal(eleven.inviteesTruncated, true, "the 11th invitee is hidden, so warn")
  assert.equal(eleven.invitees.length, 10)
  const twenty = await balanceWith(20)
  assert.equal(twenty.inviteesTruncated, true, "20 rows hide 10 invitees behind a 10-row preview")
  assert.equal((await balanceWith(21)).inviteesTruncated, true, "a 21st row proves more exist")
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

// ---- third-audit regressions (0.2.5) --------------------------------------------------------

const tokenResponse = () => new Response(JSON.stringify({ id_token: "ID-TOKEN", refresh_token: "REFRESH-TOKEN-VALUE", user_id: UID, expires_in: "3600" }), { status: 200, headers: { "content-type": "application/json" } })

test("redeem rejects a code that conflicts with an existing ledger's inviter, never re-binds (P1-B)", async () => {
  const dir = accountDir()
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const method = String(init.method ?? "GET").toUpperCase()
    calls.push({ url, method })
    if (url.includes("securetoken")) return tokenResponse()
    if (url.includes(`referrals/${UID}`) && method === "GET") return new Response(JSON.stringify({ fields: toFirestore({ referrerUid: "inviter-A", referrerCode: "RUSHAAA111", newUserUid: UID }) }), { status: 200 })
    if (url.includes("referralCodes/") && method === "GET") return new Response(JSON.stringify({ fields: toFirestore({ uid: "inviter-B", displayName: "Bob" }) }), { status: 200 })
    if (url.includes(`users/${UID}`) && method === "GET") return new Response(JSON.stringify({ fields: toFirestore(baseProfile()) }), { status: 200 })
    if (method === "PATCH") return new Response(JSON.stringify({ fields: toFirestore({ ok: true }) }), { status: 200 })
    return new Response("{}", { status: 404 })
  }
  await assert.rejects(() => referralInfo({ code: "RUSHBBB222", directory: dir, fetchImpl }), /不能改绑/)
  assert.equal(calls.some((c) => c.method === "PATCH" && c.url.includes(`users/${UID}`) && c.url.includes("referredBy")), false, "must not bind a different inviter than the permanent ledger records")
  rmSync(dir, { recursive: true, force: true })
})

test("redeem treats a 403 on the ledger read as an error, not 'absent' (P2-13)", async () => {
  const dir = accountDir()
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const method = String(init.method ?? "GET").toUpperCase()
    calls.push({ url, method })
    if (url.includes("securetoken")) return tokenResponse()
    if (url.includes(`referrals/${UID}`) && method === "GET") return new Response(JSON.stringify({ error: { message: "forbidden" } }), { status: 403 })
    if (url.includes("referralCodes/") && method === "GET") return new Response(JSON.stringify({ fields: toFirestore({ uid: "inviter-B", displayName: "Bob" }) }), { status: 200 })
    if (url.includes(`users/${UID}`) && method === "GET") return new Response(JSON.stringify({ fields: toFirestore(baseProfile()) }), { status: 200 })
    if (method === "PATCH") return new Response(JSON.stringify({ fields: toFirestore({ ok: true }) }), { status: 200 })
    return new Response("{}", { status: 404 })
  }
  await assert.rejects(() => referralInfo({ code: "RUSHBBB222", directory: dir, fetchImpl }), /forbidden/)
  assert.equal(calls.some((c) => c.method === "PATCH" && c.url.includes(`referrals/${UID}`)), false, "must not PATCH a create-only ledger it failed to read")
  rmSync(dir, { recursive: true, force: true })
})

test("invalidateSession forces a re-mint on the next cachedSession (P2-10)", async () => {
  const fetchImpl = tokenFake("3600")
  await cachedSession({ refreshToken: "REFRESH-TOKEN-VALUE", fetchImpl })
  invalidateSession("REFRESH-TOKEN-VALUE")
  await cachedSession({ refreshToken: "REFRESH-TOKEN-VALUE", fetchImpl })
  assert.equal(fetchImpl.calls.length, 2, "after invalidation the cache must miss and re-mint")
})

test("a Firestore 401 re-mints once and retries the operation (P2-10)", async () => {
  const dir = accountDir()
  let userGets = 0
  const fetchImpl = async (url, init = {}) => {
    const method = String(init.method ?? "GET").toUpperCase()
    if (url.includes("securetoken")) return tokenResponse()
    if (url.includes(`users/${UID}`) && method === "GET") {
      userGets++
      if (userGets === 1) return new Response(JSON.stringify({ error: { message: "invalid_token" } }), { status: 401 })
      return new Response(JSON.stringify({ fields: toFirestore(baseProfile()) }), { status: 200 })
    }
    if (method === "PATCH") return new Response(JSON.stringify({ fields: toFirestore({ ok: true }) }), { status: 200 })
    return new Response("{}", { status: 404 })
  }
  const result = await checkinInfo({ directory: dir, fetchImpl })
  assert.equal(result.outcome, "already")
  assert.ok(userGets >= 2, "must retry the read after dropping the poisoned token and re-minting")
  rmSync(dir, { recursive: true, force: true })
})

test("concurrent claims do not double-credit: the cross-isolate lock + fresh re-read serializes them (P2-14)", async () => {
  const dir = accountDir()
  const current = baseProfile({ claimedRefs: [], bonusTokens: 0, referralCount: 0 })
  const fetchImpl = async (url, init = {}) => {
    const method = String(init.method ?? "GET").toUpperCase()
    if (url.includes("securetoken")) return tokenResponse()
    if (url.includes(":commit")) {
      const w = JSON.parse(init.body).writes.find((x) => x.transform)
      for (const t of w.transform.fieldTransforms) {
        if (t.increment) current[t.fieldPath] = (current[t.fieldPath] ?? 0) + Number(t.increment.integerValue)
        if (t.appendMissingElements) { const arr = current[t.fieldPath] ?? []; for (const v of t.appendMissingElements.values) if (!arr.includes(v.stringValue)) arr.push(v.stringValue); current[t.fieldPath] = arr }
      }
      return new Response(JSON.stringify({ commitTime: "x" }), { status: 200 })
    }
    if (url.includes(":runQuery")) return new Response(JSON.stringify([{ document: { fields: toFirestore({ referrerUid: UID, newUserUid: "invitee-1", newUserName: "Bob", createdAt: 1 }) } }]), { status: 200 })
    if (url.includes(`users/${UID}`) && method === "GET") return new Response(JSON.stringify({ fields: toFirestore(current) }), { status: 200 })
    if (method === "PATCH") return new Response(JSON.stringify({ fields: toFirestore({ ok: true }) }), { status: 200 })
    return new Response("{}", { status: 404 })
  }
  const [a, b] = await Promise.all([
    referralInfo({ action: "claim", directory: dir, fetchImpl }),
    referralInfo({ action: "claim", directory: dir, fetchImpl }),
  ])
  assert.equal(a.claimed + b.claimed, 1, "exactly one claim credits; the other sees the invitee already claimed")
  assert.equal(current.bonusTokens, 5_000_000, "no double increment under concurrency")
  rmSync(dir, { recursive: true, force: true })
})

test("usage cache TTL is taken at write time, so a slow failure is cached fresh (P2-8)", () => {
  usageCacheSet("RT-SLOW", { error: "usage timeout", windows: [] }, 5_000)
  assert.deepEqual(usageCacheGet("RT-SLOW"), { error: "usage timeout", windows: [] }, "a failure written after a 12 s await must still be live, not pre-expired")
})

test("usage cache is keyed by credential and honours expiry (P2-9)", () => {
  usageCacheSet("ACCT-A", { v: 1 }, 60_000)
  usageCacheSet("ACCT-B", { v: 2 }, 60_000)
  assert.equal(usageCacheGet("ACCT-A").v, 1)
  assert.equal(usageCacheGet("ACCT-B").v, 2)
  usageCacheSet("ACCT-C", { v: 3 }, -1)
  assert.equal(usageCacheGet("ACCT-C"), null, "an expired entry must miss")
})

test("pingModel returns a timeout result even when fetchImpl swallows AbortSignal (P2-11)", async () => {
  const fetchImpl = () => new Promise(() => {}) // never settles, ignores the signal — the host trap
  const r = await pingModel("sol", { fetchImpl, timeoutMs: 300 })
  assert.equal(r.ok, false)
  assert.equal(r.status, 0)
  assert.match(r.error, /timeout/, "the hard race must settle the probe inside the deadline instead of hanging")
})

test("claim lock release is token-checked: a replaced lock survives the original holder's finally (R4-3)", async () => {
  const uid = "lock-test-uid"
  const lockFile = path.join(tmpdir(), `magpie-rusherai-claim-${uid}.lock`)
  try { unlinkSync(lockFile) } catch { /* absent */ }
  await withClaimLock(uid, async () => {
    // simulate a stale reclaim by another isolate replacing our lock while fn ran slow
    writeFileSync(lockFile, "some-other-holder-token")
  })
  assert.equal(existsSync(lockFile), true, "must not delete a lock that no longer carries our token")
  assert.equal(readFileSync(lockFile, "utf8"), "some-other-holder-token")
  unlinkSync(lockFile)
})

test("redeem rejects a malformed ledger with no referrerUid, never binds (R4-4)", async () => {
  const dir = accountDir()
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const method = String(init.method ?? "GET").toUpperCase()
    calls.push({ url, method })
    if (url.includes("securetoken")) return tokenResponse()
    if (url.includes(`referrals/${UID}`) && method === "GET") return new Response(JSON.stringify({ fields: toFirestore({ newUserUid: UID }) }), { status: 200 }) // no referrerUid
    if (url.includes("referralCodes/") && method === "GET") return new Response(JSON.stringify({ fields: toFirestore({ uid: "inviter-B", displayName: "Bob" }) }), { status: 200 })
    if (url.includes(`users/${UID}`) && method === "GET") return new Response(JSON.stringify({ fields: toFirestore(baseProfile()) }), { status: 200 })
    if (method === "PATCH") return new Response(JSON.stringify({ fields: toFirestore({ ok: true }) }), { status: 200 })
    return new Response("{}", { status: 404 })
  }
  await assert.rejects(() => referralInfo({ code: "RUSHBBB222", directory: dir, fetchImpl }), /不能改绑/)
  assert.equal(calls.some((c) => c.method === "PATCH" && c.url.includes(`users/${UID}`) && c.url.includes("referredBy")), false, "must not bind when the permanent ledger records no usable inviter")
  rmSync(dir, { recursive: true, force: true })
})

test("an unknown referral action is rejected, never falls through to an irreversible redeem (A5)", async () => {
  const dir = accountDir()
  const fetchImpl = fakeFirestore({ profile: baseProfile(), codeDoc: { uid: "inviter-1", displayName: "Alice" } })
  await assert.rejects(() => referralInfo({ action: "calim", code: "RUSHXYZ789", directory: dir, fetchImpl }), /info \/ claim \/ redeem/)
  assert.equal(fetchImpl.calls.some((c) => c.method === "PATCH"), false, "no ledger write / bind on an unknown action")
  rmSync(dir, { recursive: true, force: true })
})

test("claim surfaces a failed ledger query instead of reporting 'no invites' (A6)", async () => {
  const dir = accountDir()
  const fetchImpl = fakeFirestore({ profile: baseProfile({ claimedRefs: [] }), fail: (url) => url.includes(":runQuery") })
  await assert.rejects(() => referralInfo({ action: "claim", directory: dir, fetchImpl }), /查询失败/)
  assert.equal(fetchImpl.calls.some((c) => c.url.includes(":commit")), false, "must not credit on a failed read")
  rmSync(dir, { recursive: true, force: true })
})

test("a stale claim lock is reclaimed atomically so a crash cannot deadlock claims (A1)", async () => {
  const uid = "stale-lock-uid"
  const lockFile = path.join(tmpdir(), `magpie-rusherai-claim-${uid}.lock`)
  writeFileSync(lockFile, "dead-holder-token")
  const old = new Date(Date.now() - 120_000) // older than the 60 s stale window
  utimesSync(lockFile, old, old)
  let ran = false
  await withClaimLock(uid, async () => { ran = true })
  assert.equal(ran, true, "the stale lock must be reclaimed via atomic rename")
  assert.equal(existsSync(lockFile), false, "our own lock is released after fn completes")
})

test("checkinAndClaim auto-claims pending invites and reports credit/until (daily activity)", async () => {
  const dir = accountDir()
  const fetchImpl = fakeFirestore({ profile: baseProfile({ claimedRefs: [] }) })
  const r = await checkinAndClaim({ directory: dir, fetchImpl })
  assert.equal(r.claimed, 1, "the pending invite under this uid must be auto-claimed")
  assert.equal(r.credit, 5_000_000)
  assert.equal(r.outcome, "claimed")
  assert.match(r.message, /自动领取 1 个邀请奖励/)
  assert.ok(r.until, "until (periodEnds RFC3339) must be present for the host card")
  assert.ok(fetchImpl.calls.some((c) => c.url.includes(":commit")), "the invite bonus must be committed")
  rmSync(dir, { recursive: true, force: true })
})

test("checkinAndClaim with nothing to claim is 'done', no fabricated credit", async () => {
  const dir = accountDir()
  const fetchImpl = fakeFirestore({ profile: baseProfile({ claimedRefs: [UID] }) })
  const r = await checkinAndClaim({ directory: dir, fetchImpl })
  assert.equal(r.claimed, 0)
  assert.equal(r.outcome, "done")
  assert.equal(r.credit, undefined)
  rmSync(dir, { recursive: true, force: true })
})

test("checkinAndClaim honours the host-supplied account, not the stored last-login (A1)", async () => {
  const dir = accountDir() // store refresh = REFRESH-TOKEN-VALUE
  const fetchImpl = fakeFirestore({ profile: baseProfile({ claimedRefs: [UID] }) })
  await checkinAndClaim({ directory: dir, fetchImpl, account: { refresh: "HOST-REFRESH", uid: UID, email: "host@example.com" } })
  const mint = fetchImpl.calls.find((c) => c.url.includes("securetoken"))
  assert.ok(mint && String(mint.body).includes("HOST-REFRESH"), "the mint must use the host account's refresh token")
  assert.ok(!String(mint.body).includes("REFRESH-TOKEN-VALUE"), "a write must never fall back to a different stored account")
  rmSync(dir, { recursive: true, force: true })
})

test("Firebase auth failures surface in Chinese and keep the raw code for terminal detection (A7/C1)", async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ error: { message: "EMAIL_EXISTS" } }), { status: 400, headers: { "content-type": "application/json" } })
  await assert.rejects(
    () => signUpWithPassword({ email: "a@b.c", password: "123456", fetchImpl }),
    (e) => /已注册/.test(e.message) && e.rawMessage === "EMAIL_EXISTS",
  )
  const dead = new Error("登录已失效")
  dead.rawMessage = "INVALID_REFRESH_TOKEN"
  assert.equal(isTerminalAuthError(dead), true)
  assert.equal(isTerminalAuthError(new Error("ECONNRESET")), false, "a network blip is not credential death")
})

test("pingModel treats a 200 error envelope as NOT ok — no false-positive availability (R6-P3)", async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ error: "cf challenge: please verify" }), { status: 200, headers: { "content-type": "application/json" } })
  const r = await pingModel("sol", { fetchImpl, timeoutMs: 1000 })
  assert.equal(r.status, 200)
  assert.equal(r.ok, false, "a 200 carrying an error envelope must not report ok:true")
  assert.match(r.error, /cf challenge/)
  const okFetch = async () => new Response(JSON.stringify({ content: "pong" }), { status: 200, headers: { "content-type": "application/json" } })
  assert.equal((await pingModel("sol", { fetchImpl: okFetch, timeoutMs: 1000 })).ok, true, "a genuine 200 content answer is ok")
})

test("pingModel judges content through the relay's full envelope shapes, not two hard-coded keys (R9-1)", async () => {
  // The hand-rolled `payload.content ?? payload.text` check false-negatived any OpenAI-ish
  // choices-shaped success frame. All of these are real envelopes extractText already supports.
  const shapes = [
    { choices: [{ message: { content: "pong" } }] },
    { choices: [{ delta: { content: "pong" } }] },
    { text: "pong" },
    { response: "pong" },
    { output_text: "pong" },
    { content: [{ type: "text", text: "pong" }] },
  ]
  for (const body of shapes) {
    const fetchImpl = async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })
    const r = await pingModel("sol", { fetchImpl, timeoutMs: 1000 })
    assert.equal(r.ok, true, `a 200 with ${JSON.stringify(body).slice(0, 60)} must be judged by its real payload, not false-negatived`)
  }
  // And a choices-shaped EMPTY answer is still not ok (R8-5 stays enforced).
  const emptyFetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: "" } }] }), { status: 200, headers: { "content-type": "application/json" } })
  const r2 = await pingModel("sol", { fetchImpl: emptyFetch, timeoutMs: 1000 })
  assert.equal(r2.ok, false, "an empty choices-shaped 200 must still report not-ok")
})

test("pingModel does not trust a non-JSON 200 body blindly — R10-2 closes the raw-branch hole", async () => {
  // The old raw branch (JSON.parse failed → `raw` payload → res.ok decides) reported ok:true for
  // empty bodies, CF-challenge HTML, and SSE streams of error frames. None of those are a live model.
  const probes = [
    ["empty 200 body", async () => new Response("", { status: 200, headers: { "content-type": "application/json" } })],
    ["CF-challenge HTML", async () => new Response("<html>Just a moment...</html>", { status: 200, headers: { "content-type": "text/html" } })],
    ["SSE error frames", async () => new Response('data:{"error":"unavailable for free"}\n\ndata:[DONE]\n\n', { status: 200, headers: { "content-type": "text/event-stream" } })],
  ]
  for (const [label, fetchImpl] of probes) {
    const r = await pingModel("sol", { fetchImpl, timeoutMs: 1000 })
    assert.equal(r.ok, false, `a 200 ${label} must not report ok:true`)
  }
  // A real SSE delta stream and a plain-text body DO count as content.
  const sseOk = async () => new Response('data:{"choices":[{"delta":{"content":"pong"}}]}\n\ndata:[DONE]\n\n', { status: 200, headers: { "content-type": "text/event-stream" } })
  assert.equal((await pingModel("sol", { fetchImpl: sseOk, timeoutMs: 1000 })).ok, true, "a real SSE delta stream is a live model")
  const plainOk = async () => new Response("pong", { status: 200, headers: { "content-type": "text/plain" } })
  assert.equal((await pingModel("sol", { fetchImpl: plainOk, timeoutMs: 1000 })).ok, true, "a plain-text answer counts as content")
})

test("pingModel rejects SSE terminators and whitespace-only data without treating framing as text (R11)", async () => {
  for (const body of ["data:[DONE]\n\n", "data: [DONE]\r\n\r\n", "data:   \r\n\r\n", ": keepalive\r\n\r\n", "data:\r\n\r\ndata:[DONE]"]) {
    for (const contentType of ["text/event-stream", "text/plain", ""]) {
      const fetchImpl = async () => {
        const res = new Response(body, { status: 200, headers: { "content-type": contentType } })
        if (!contentType) res.headers.delete("content-type")
        return res
      }
      const r = await pingModel("sol", { fetchImpl, timeoutMs: 1000 })
      assert.equal(r.ok, false, `framing is not content: ${JSON.stringify(body)} (${contentType})`)
    }
  }
})

test("pingModel rejects HTML disguised as plain text or missing content-type (R11)", async () => {
  for (const body of ["<html>Just a moment...</html>", "  <!DOCTYPE html><html><body>challenge</body></html>", "<div>upstream error page</div>"]) {
    for (const contentType of ["text/plain", ""]) {
      const fetchImpl = async () => {
        const res = new Response(body, { status: 200, headers: { "content-type": contentType } })
        if (!contentType) res.headers.delete("content-type")
        return res
      }
      const r = await pingModel("sol", { fetchImpl, timeoutMs: 1000 })
      assert.equal(r.ok, false, `HTML is not a model answer (${contentType})`)
    }
  }
})

test("pingModel preserves SSE error text, including object messages, rather than reporting empty (R11)", async () => {
  for (const error of ["unavailable for free", { message: "quota exceeded", code: "quota" }]) {
    const fetchImpl = async () => new Response(`data: {"choices":[{"delta":{"content":"pong"}}]}\r\n\r\ndata: ${JSON.stringify({ error })}\r\n\r\ndata: [DONE]\r\n\r\n`, { status: 200, headers: { "content-type": "text/event-stream" } })
    const r = await pingModel("sol", { fetchImpl, timeoutMs: 1000 })
    assert.equal(r.ok, false, "an error after content still fails the probe")
    assert.equal(r.error, typeof error === "string" ? error : error.message)
  }
  // a bare error OBJECT with no message is quoted as JSON, never flattened into "响应为空"
  const fetchImpl = async () => new Response('data: {"error":{"code":"blocked","reason":"policy"}}\r\n\r\ndata: [DONE]\r\n\r\n', { status: 200, headers: { "content-type": "text/event-stream" } })
  const r = await pingModel("sol", { fetchImpl, timeoutMs: 1000 })
  assert.equal(r.ok, false)
  assert.match(r.error, /blocked/)
})

test("pingModel keeps plain pong and CRLF SSE choices, ignoring empty data and stopping at DONE (R11)", async () => {
  for (const contentType of ["text/plain", ""]) {
    const fetchImpl = async () => new Response("pong", { status: 200, headers: { "content-type": contentType } })
    assert.equal((await pingModel("sol", { fetchImpl, timeoutMs: 1000 })).ok, true)
  }
  for (const body of [
    'data:   \r\n\r\ndata: {"choices":[{"delta":{"content":"pong"}}]}\r\n\r\ndata: [DONE]\r\n\r\n',
    'data: {"choices":[{"message":{"content":"pong"}}]}\r\n\r\ndata:[DONE]\r\n\r\ndata:{"error":"after terminator"}\r\n',
    'data: {"choices":[{"delta":{"content":"pong"}}]}',
  ]) {
    const fetchImpl = async () => {
      const enc = new TextEncoder()
      return new Response(new ReadableStream({ start(controller) {
        for (const char of body) controller.enqueue(enc.encode(char))
        controller.close()
      } }), { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    assert.equal((await pingModel("sol", { fetchImpl, timeoutMs: 1000 })).ok, true, `valid SSE: ${JSON.stringify(body)}`)
  }
})

test("statusInfo honours the host account, not the stored last-login; anonymous host shows none (R6-P3)", async () => {
  const dir = accountDir() // store: t@example.com / REFRESH-TOKEN-VALUE
  const fetchImpl = fakeFirestore({ profile: baseProfile() })
  const host = await statusInfo({ directory: dir, fetchImpl, account: { access: "host@example.com", key: "HOST-REFRESH", uid: "host-uid", metadata: { email: "host@example.com", uid: "host-uid" } } })
  assert.equal(host.login.email, "host@example.com", "must show the host's account, not the stored t@example.com")
  assert.equal(host.login.source, "host")
  const anon = await statusInfo({ directory: dir, fetchImpl, account: { type: "api", key: "anonymous" } })
  assert.equal(anon.login.email, null, "an anonymous host must not leak the stored account email")
  assert.equal(anon.login.source, "none")
  const tool = await statusInfo({ directory: dir, fetchImpl })
  assert.equal(tool.login.source, "stored", "the standalone tool path still falls back to the store")
  rmSync(dir, { recursive: true, force: true })
})

test("authRefresh never uses an email-looking access field as a refresh token (R6-P3)", () => {
  assert.equal(authRefresh({ access: "a@b.c" }), "", "an email is not a refresh token — must not mint with it")
  assert.equal(authRefresh({ key: "REAL-REFRESH", access: "a@b.c" }), "REAL-REFRESH", "key wins")
  assert.equal(authRefresh({ refresh: "R-ONLY" }), "R-ONLY")
  assert.equal(authRefresh({ access: "opaque-token-no-at" }), "opaque-token-no-at", "a non-email access token is still accepted")
  assert.equal(authRefresh({ key: "anonymous" }), "anonymous")
})

test("authRefresh falls through an EMPTY key to a populated refresh instead of reporting anonymous (R12)", () => {
  // `key ?? refresh` treated "" as a present value: a record whose key was cleared (host rotation, a
  // partial import) but whose refresh still held the token resolved to "" → the account looked
  // anonymous and every Firestore tool demanded a re-login despite a valid token in the same record.
  assert.equal(authRefresh({ key: "", refresh: "R-STILL-GOOD" }), "R-STILL-GOOD")
  assert.equal(authRefresh({ key: "   ", refresh: "R-TRIMMED" }), "R-TRIMMED", "whitespace-only key is empty too")
  assert.equal(authRefresh({ key: "", refresh: "", access: "a@b.c" }), "", "all empty → still anonymous")
  assert.equal(authRefresh({ key: "", refresh: "" }), "")
  assert.equal(authRefresh({ key: "K-WINS", refresh: "R-LOSES" }), "K-WINS", "a populated key still wins")
})

test("summarizeProfile keeps a genuine 0 weekly allowance and clamps a corrupt negative used (R12)", () => {
  // `Number(raw.weeklyTokens) || WEEKLY_TOKENS` turned a reported 0 (revoked/blocked plan) into a full
  // 50M allowance — the fabricated-reading class R8-1 already fixed for `used`.
  const zero = summarizeProfile({ uid: "u", weeklyTokens: 0, used: 0 })
  assert.equal(zero.weeklyTokens, 0)
  assert.equal(zero.available, 0, "no allowance is advertised when the site reports none")
  const absent = summarizeProfile({ uid: "u", used: 0 })
  assert.equal(absent.weeklyTokens, WEEKLY_TOKENS, "an ABSENT weeklyTokens still falls back to the site default")
  const junk = summarizeProfile({ uid: "u", weeklyTokens: "abc", used: 0 })
  assert.equal(junk.weeklyTokens, WEEKLY_TOKENS, "a non-numeric value is not a reported allowance")
  // A negative used (corrupt doc) produced a negative percentage → a negative bar in the card.
  assert.equal(summarizeProfile({ uid: "u", weeklyTokens: 1000, used: -5 }).usedPct, 0)
  assert.equal(summarizeProfile({ uid: "u", weeklyTokens: 1000, used: 5000 }).usedPct, 100, "still capped at 100")
})

test("withSession's 50s gate ACTUALLY aborts the underlying fetch — no orphan holding the claim lock (R6-P3)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const dir = accountDir()
  let sawAbort = false
  let usersGetStarted = false
  const fetchImpl = async (url, init = {}) => {
    if (String(url).includes("securetoken")) return new Response(JSON.stringify({ id_token: "ID-TOKEN", refresh_token: "REFRESH-TOKEN-VALUE", user_id: UID, expires_in: "3600" }), { status: 200, headers: { "content-type": "application/json" } })
    if (String(url).includes(`users/${UID}`)) {
      usersGetStarted = true
      return new Promise((_, reject) => {
        if (init?.signal?.aborted) { sawAbort = true; reject(new Error("aborted")); return }
        init?.signal?.addEventListener("abort", () => { sawAbort = true; reject(new Error("aborted")) })
      })
    }
    return new Response("{}", { status: 404 })
  }
  const p = checkinInfo({ directory: dir, fetchImpl })
  const assertion = assert.rejects(p, (e) => e.status === 504)
  for (let i = 0; i < 50 && !usersGetStarted; i++) await Promise.resolve()
  t.mock.timers.tick(50_000)
  await assertion
  assert.equal(sawAbort, true, "the gate must abort the underlying fetch signal, not just reject the race")
  rmSync(dir, { recursive: true, force: true })
})

// ---- R8 audit fixes --------------------------------------------------------------------------

test("an UNKNOWN `used` stays unknown instead of being fabricated as 0 (R8-1)", () => {
  // Number(null/undefined/"abc")||0 used to yield 0, and the main routing window then reported
  // used:0 — the host reads 0% as a fresh account and routes it FIRST (O5 / §P4.3 iron rule 2).
  for (const raw of [{ used: null }, { used: undefined }, { used: "abc" }, {}]) {
    const s = summarizeProfile({ uid: "u", weeklyTokens: WEEKLY_TOKENS, ...raw })
    assert.equal(s.usedKnown, false, `unknown used must stay unknown for ${JSON.stringify(raw)}`)
    assert.equal(s.usedPct, null, "usedPct must be null (omitted), never 0, when used is unknown")
  }
  // A genuine 0 is a KNOWN 0% and must still be reported as such.
  const zero = summarizeProfile({ uid: "u", weeklyTokens: WEEKLY_TOKENS, used: 0 })
  assert.equal(zero.usedKnown, true)
  assert.equal(zero.usedPct, 0)
  const twelve = summarizeProfile({ uid: "u", weeklyTokens: 50_000_000, used: 12_000_000 })
  assert.equal(twelve.usedPct, 24)
})

test("a malformed periodStart/persist date yields null, never a RangeError (R8-2)", () => {
  // `new Date(1e16).toISOString()` throws RangeError, which blanked the quota card AND turned a
  // successful check-in into `failed`. Both must degrade to "no date" instead.
  assert.equal(isoDateOrNull(1e16), null, "out-of-range ms must not throw")
  assert.equal(isoDateOrNull(Number.NaN), null)
  assert.equal(isoDateOrNull(Number.POSITIVE_INFINITY), null)
  assert.equal(isoDateOrNull(null), null)
  assert.equal(isoDateOrNull(undefined), null)
  assert.equal(isoDateOrNull("2026-01-01T00:00:00Z"), null, "a string date is not a ms timestamp")
  assert.equal(isoDateOrNull(-5), null, "non-positive is not a real period")
  assert.match(isoDateOrNull(1_800_000_000_000) ?? "", /^\d{4}-\d\d-\d\dT/)
  // A malformed periodStart must not make the window look "expired" or throw inside summarizeProfile.
  const s = summarizeProfile({ uid: "u", weeklyTokens: WEEKLY_TOKENS, used: 1, periodStart: 1e16 })
  assert.equal(s.periodStart, 0)
  assert.equal(s.windowExpired, false)
  assert.equal(isoDateOrNull(s.periodEnds), null)
})
