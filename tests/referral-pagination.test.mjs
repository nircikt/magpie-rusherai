import test, { beforeEach } from "node:test"
import assert from "node:assert/strict"
import { referralInfo } from "../src/tools.mjs"
import { runQueryAll, toFirestore, __resetSessionCache } from "../src/firebase.mjs"
import { RusherAIPlugin } from "../index.mjs"

const UID = "pagination-test"
const PREFIX = "projects/aichat-1a829/databases/(default)/documents/referrals/"
const name = (i) => `${PREFIX}r${String(i).padStart(5, "0")}`
beforeEach(() => __resetSessionCache())

function ledger(total, { nameless = false } = {}) {
  const calls = []
  let profile = { uid: UID, referralCode: "RUSHABC234", weeklyTokens: 50000000, used: 0, periodStart: Date.now(), claimedRefs: [], bonusTokens: 0, referralCount: 0 }
  const commits = []
  const fetchImpl = async (url, init = {}) => {
    if (url.includes("securetoken.googleapis.com")) return Response.json({ id_token: "id", refresh_token: "pagination-refresh", user_id: UID, expires_in: "3600" })
    if (url.includes(":runQuery")) {
      const body = JSON.parse(init.body)
      assert.deepEqual(Object.keys(body), ["structuredQuery"])
      const sq = body.structuredQuery
      const allowed = new Set(["from", "where", "orderBy", "limit", "startAt"])
      for (const key of Object.keys(sq)) assert.ok(allowed.has(key), `unknown wire field ${key}`)
      assert.equal(sq.orderBy[0].field.fieldPath, "__name__")
      const cursor = sq.startAt?.values?.[0]?.referenceValue ?? null
      if (sq.startAt) assert.equal(sq.startAt.before, false)
      calls.push({ cursor, limit: sq.limit })
      const start = cursor ? Number(cursor.slice(-5)) + 1 : 0
      return Response.json(Array.from({ length: Math.min(sq.limit, Math.max(0, total - start)) }, (_, j) => ({ document: { ...(nameless ? {} : { name: name(start + j) }), fields: toFirestore({ newUserUid: `invite${start + j}` }) } })))
    }
    if (url.includes(":commit")) {
      const body = JSON.parse(init.body)
      commits.push(body)
      for (const write of body.writes) for (const transform of write.transform?.fieldTransforms ?? []) {
        if (transform.increment) profile[transform.fieldPath] += Number(transform.increment.integerValue)
        if (transform.appendMissingElements) profile.claimedRefs = [...new Set([...profile.claimedRefs, ...transform.appendMissingElements.values.map((v) => v.stringValue)])]
      }
      return Response.json({ commitTime: "2026-12-12T00:00:00Z" })
    }
    if (url.includes(`/users/${UID}`)) return Response.json({ fields: toFirestore(profile) })
    throw new Error(`unexpected URL: ${url}`)
  }
  return { fetchImpl, calls, commits, profile: () => profile, claimHead: () => { profile.claimedRefs = Array.from({ length: 1000 }, (_, i) => `invite${i}`) } }
}
const query = (mock, options = {}) => runQueryAll({ collection: "referrals", field: "referrerUid", value: UID, idToken: "id", fetchImpl: mock.fetchImpl, ...options })
const tool = (mock, args = {}) => referralInfo({ account: { key: "pagination-refresh", uid: UID }, fetchImpl: mock.fetchImpl, ...args })

test("maxRows boundary, non-divisible page size, and resume use the last actually returned document", async () => {
  const mock = ledger(2001)
  const first = await query(mock, { pageSize: 300 })
  assert.equal(first.rows.length, 1000)
  assert.deepEqual(mock.calls.map((c) => c.limit), [300, 300, 300, 100])
  assert.equal(first.nextCursor, name(999))
  assert.equal(first.truncated, true)
  const second = await query(mock, { cursorAfter: first.nextCursor })
  assert.equal(second.rows[0].newUserUid, "invite1000")
  assert.equal(second.nextCursor, name(1999))
  const third = await query(mock, { cursorAfter: second.nextCursor })
  assert.equal(third.rows[0].newUserUid, "invite2000")
  assert.equal(third.truncated, false)
  assert.equal(third.nextCursor, null)
})

test("short and exact-cap boundaries report only proven completeness", async () => {
  const short = await query(ledger(999))
  assert.equal(short.truncated, false)
  const exact = await query(ledger(1000))
  assert.equal(exact.truncated, true)
  assert.equal(exact.nextCursor, name(999))
  const end = await query(ledger(1000), { cursorAfter: exact.nextCursor })
  assert.equal(end.rows.length, 0)
  assert.equal(end.truncated, false)
  await assert.rejects(() => query(ledger(1), { maxRows: 0 }), RangeError)
})

test("12 full pages and missing cursor mark incomplete honestly", async () => {
  const mock = ledger(20)
  const result = await query(mock, { pageSize: 1 })
  assert.equal(mock.calls.length, 12)
  assert.equal(result.truncated, true)
  assert.equal(result.nextCursor, name(11))
  const missing = await query(ledger(20, { nameless: true }), { pageSize: 1 })
  assert.equal(missing.truncated, true)
  assert.equal(missing.nextCursor, null)
})

test("claim plus two explicit continuations reaches 1001+ and 2001 without persisting cursor", async () => {
  const mock = ledger(2001)
  const first = await tool(mock, { action: "claim" })
  assert.equal(first.claimed, 1000)
  assert.equal(first.nextCursor, name(999))
  assert.match(first.note, /cursor=/)
  const second = await tool(mock, { action: "claim", cursor: first.nextCursor })
  assert.equal(second.claimed, 1000)
  assert.equal(second.claimable[0].uid, "invite1000")
  const third = await tool(mock, { action: "claim", cursor: second.nextCursor })
  assert.equal(third.claimed, 1)
  assert.equal(third.claimable[0].uid, "invite2000")
  assert.equal(third.truncated, false)
  assert.equal(third.nextCursor, null)
  assert.equal(mock.profile().claimedRefs.length, 2001)
  assert.ok(!JSON.stringify(mock.commits).includes("cursor"))
})

test("empty-fresh claim returns a usable cursor instead of instructing a blind retry", async () => {
  const mock = ledger(1001)
  mock.claimHead()
  const first = await tool(mock, { action: "claim" })
  assert.equal(first.claimed, 0)
  assert.equal(first.truncated, true)
  assert.equal(first.nextCursor, name(999))
  assert.match(first.message, /cursor=/)
  const second = await tool(mock, { action: "claim", cursor: first.nextCursor })
  assert.equal(second.claimed, 1)
})

test("info returns pagination and validates full project referrals document names", async () => {
  const mock = ledger(1001)
  const first = await tool(mock, { action: "info" })
  assert.equal(first.nextCursor, name(999))
  assert.equal(first.truncated, true)
  const second = await tool(mock, { action: "info", cursor: first.nextCursor })
  assert.equal(second.invitees, 1)
  assert.equal(second.truncated, false)
  const count = mock.calls.length
  for (const cursor of ["referrals/x", PREFIX, `${PREFIX}x/y`, name(1).replace("aichat-1a829", "other"), `${PREFIX}x\n`, 42]) {
    await assert.rejects(() => tool(mock, { action: "info", cursor }), /cursor/)
  }
  assert.equal(mock.calls.length, count)
})

test("real referral tool schema and execute pass continuation through", async () => {
  const mock = ledger(1001)
  const plugin = await RusherAIPlugin({ directory: "pagination-test" }, { fetch: mock.fetchImpl })
  const schema = plugin.tool.referral.args.properties.cursor
  assert.equal(schema.type, "string")
  assert.ok(new RegExp(schema.pattern).test(name(999)))
  // This tool loads its account from disk; the direct domain tests above exercise the same execute
  // target with explicit credentials. Verify the real execute forwarding source, not a retyped helper.
  assert.match(String(plugin.tool.referral.execute), /cursor: args.cursor/)
})

test("two ledger rows carrying the same invitee credit the bonus ONCE, not twice (R11 P5)", async () => {
  // The ledger doc id is normally the invitee's uid, so this needs a hand-written mock; the rules allow
  // any field, and audit-r11 measured claimed=2 / bonus +10M / arrayUnion [X,X] for one invitee.
  // arrayUnion deduped the refs while the increment stayed doubled — a permanent over-credit.
  let profile = { uid: UID, referralCode: "RUSHABC234", weeklyTokens: 50000000, used: 0, periodStart: Date.now(), claimedRefs: [], bonusTokens: 0, referralCount: 0 }
  const commits = []
  const fetchImpl = async (url, init = {}) => {
    if (url.includes("securetoken.googleapis.com")) return Response.json({ id_token: "id", refresh_token: "pagination-refresh", user_id: UID, expires_in: "3600" })
    if (url.includes(":runQuery")) {
      // Two DISTINCT document names, one shared newUserUid.
      return Response.json([
        { document: { name: name(0), fields: toFirestore({ newUserUid: "same-invitee" }) } },
        { document: { name: name(1), fields: toFirestore({ newUserUid: "same-invitee" }) } },
      ])
    }
    if (url.includes(":commit")) {
      const body = JSON.parse(init.body)
      commits.push(body)
      for (const write of body.writes) for (const transform of write.transform?.fieldTransforms ?? []) {
        if (transform.increment) profile[transform.fieldPath] += Number(transform.increment.integerValue)
        if (transform.appendMissingElements) profile.claimedRefs = [...new Set([...profile.claimedRefs, ...transform.appendMissingElements.values.map((v) => v.stringValue)])]
      }
      return Response.json({ commitTime: "2026-12-12T00:00:00Z" })
    }
    if (url.includes(`/users/${UID}`)) return Response.json({ fields: toFirestore(profile) })
    throw new Error(`unexpected URL: ${url}`)
  }
  const out = await referralInfo({ account: { key: "pagination-refresh", uid: UID }, fetchImpl, action: "claim" })
  assert.equal(out.claimed, 1, "one invitee is one reward, regardless of row count")
  assert.equal(out.bonus, 5000000)
  assert.equal(profile.bonusTokens, 5000000)
  assert.equal(profile.referralCount, 1)
  assert.deepEqual(profile.claimedRefs, ["same-invitee"])
})
