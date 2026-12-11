import test from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { RusherAIPlugin } from "../index.mjs"
import { MODEL_IDS, modelsForConfig, modelsForProvider, CHAT_ENDPOINT } from "../src/provider.mjs"
const pkg = createRequire(import.meta.url)("../package.json")

const boot = async (options = {}) => RusherAIPlugin({ directory: "" }, { fetch: globalThis.fetch, ...options })
const authStub = () => async () => ({ type: "api", key: "anonymous" })

// Minimal logged-in fetch: securetoken mint + one existing users/{uid} doc. No network.
const fakeAuthFetch = (fields, { failToken = false } = {}) => async (url) => {
  const u = String(url)
  const J = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })
  if (u.includes("securetoken")) {
    if (failToken) return J({ error: { message: "INVALID_REFRESH_TOKEN", status: "INVALID_ARGUMENT" } }, 400)
    return J({ id_token: "ID-TOKEN", user_id: "uid-1", refresh_token: "REFRESH-X", expires_in: "3600", token_type: "Bearer", project_id: "aichat-1a829" })
  }
  if (u.includes("/documents/users/")) {
    return J({ name: "projects/aichat-1a829/databases/(default)/documents/users/uid-1", fields })
  }
  return J({})
}
const profileFields = (over = {}) => ({
  used: { integerValue: "12000000" },
  periodStart: { integerValue: String(Date.now() - 3_600_000) },
  bonusTokens: { integerValue: "5000000" },
  referralCount: { integerValue: "1" },
  referralCode: { stringValue: "CODE123" },
  weeklyTokens: { integerValue: "50000000" },
  ...over,
})

test("plugin exposes the full surface from a single factory", async () => {
  const plugin = await boot()
  assert.equal(typeof plugin.config, "function")
  assert.equal(typeof plugin.auth.loader, "function")
  assert.equal(typeof plugin.auth.usage, "function")
  assert.equal(typeof plugin.auth.checkin, "function")
  assert.equal(plugin.auth.provider, "rusherai")
  assert.equal(plugin.provider.id, "rusherai")
  for (const name of ["status", "models", "checkin", "balance", "referral"]) {
    assert.ok(plugin.tool[name], `${name} missing`)
    assert.equal(plugin.tool[name].args.type, "object")
    assert.equal(plugin.tool[name].args.additionalProperties, false)
  }
})

test("config() fills nine static models even without a login", async () => {
  const plugin = await boot()
  const cfg = {}
  await plugin.config(cfg)
  assert.equal(cfg.provider.rusherai.models && Object.keys(cfg.provider.rusherai.models).length, 9)
  assert.equal(cfg.provider.rusherai.api.endsWith("/api"), true)
})

test("model entries carry five boolean modalities and honour both tool-key spellings", async () => {
  const staticEntry = modelsForConfig()["gpt-6-astra"]
  const dynamicEntry = modelsForProvider()["gpt-6-astra"]
  for (const entry of [staticEntry, dynamicEntry]) {
    for (const key of ["text", "image", "audio", "video", "pdf"]) {
      assert.equal(typeof entry.capabilities.input[key], "boolean")
      assert.equal(typeof entry.capabilities.output[key], "boolean")
    }
    assert.equal(entry.capabilities.toolcall, false)
    assert.equal(entry.api.id, "gpt-6-astra")
    assert.equal(entry.api.url, CHAT_ENDPOINT)
  }
  assert.ok("tool_call" in staticEntry)
  assert.ok("toolcall" in dynamicEntry)
  assert.equal(staticEntry.tool_call, false)
})

test("provider.models returns all nine ids", async () => {
  const plugin = await boot()
  const models = await plugin.provider.models({}, {})
  assert.deepEqual(Object.keys(models).sort(), [...MODEL_IDS].sort())
})

test("loader works with no credentials (anonymous route is first class)", async () => {
  const plugin = await boot()
  const loaded = await plugin.auth.loader(async () => null)
  assert.equal(loaded.baseURL, "https://allaitools-generate.freemodels.workers.dev/api")
  assert.equal(typeof loaded.fetch, "function")
})

test("anonymous login method yields a usable credential record", async () => {
  const plugin = await boot()
  const method = plugin.auth.methods[0]
  const flow = await method.authorize()
  const record = await flow.callback()
  assert.equal(record.type, "success")
  assert.equal(record.key, "anonymous")
  assert.equal(record.refresh, "")
})

test("usage() reports no windows for the anonymous route", async () => {
  const plugin = await boot()
  const usage = await plugin.auth.usage(async () => ({ key: "anonymous" }))
  assert.deepEqual(usage.windows, [])
})

test("checkin() is inactive on the anonymous route instead of faking a claim", async () => {
  const plugin = await boot()
  const result = await plugin.auth.checkin(async () => ({ key: "anonymous" }))
  assert.equal(result.outcome, "inactive")
})

test("_internal surface stays available for tests", async () => {
  const plugin = await boot()
  assert.equal(plugin._internal.PROVIDER, "rusherai")
  assert.ok(plugin._internal.VERSION)
})

test("usage.actions declares exactly 4 reachable buttons only when the host advertises cardActions", async () => {
  const off = await RusherAIPlugin({ directory: "" }, { fetch: globalThis.fetch })
  const uOff = await off.auth.usage(async () => ({ key: "anonymous" }))
  assert.ok(uOff.actions == null, "no buttons when cardActions is not advertised (older host never calls action)")
  const on = await RusherAIPlugin({ directory: "", magpie: { cardActions: true } }, { fetch: globalThis.fetch })
  const uOn = await on.auth.usage(async () => ({ key: "anonymous" }))
  assert.ok(Array.isArray(uOn.actions))
  assert.equal(uOn.actions.length, 4, "host hard-truncates to the first 4 — declare exactly 4")
  const ids = uOn.actions.map((a) => a.id)
  assert.ok(ids.includes("checkin") && ids.includes("claim"), "the two write actions must be reachable within the first 4")
  for (const a of uOn.actions) {
    assert.match(a.id, /^[a-z0-9_-]{1,40}$/)
    assert.ok(a.label.length <= 40)
    if (a.confirm) assert.ok(a.confirm.length <= 300)
  }
})

test("auth.action routes card buttons; write actions need login, unknown id is reported", async () => {
  const plugin = await RusherAIPlugin({ directory: "", magpie: { cardActions: true } }, { fetch: globalThis.fetch })
  assert.equal(typeof plugin.auth.action, "function")
  const anon = async () => ({ key: "anonymous" })
  assert.match((await plugin.auth.action(anon, {}, { id: "claim" })).message, /登录/, "anonymous cannot claim")
  assert.match((await plugin.auth.action(anon, {}, { id: "checkin" })).message, /登录/, "anonymous cannot check in")
  assert.match((await plugin.auth.action(anon, {}, { id: "balance" })).message, /登录/, "anonymous has no quota card")
  assert.match((await plugin.auth.action(anon, {}, { id: "nope" })).message, /未知/)
})

test("usage.actions never leak through the disk cache to a cardActions=false host (B1)", async () => {
  const fetchImpl = fakeAuthFetch(profileFields())
  const getAuth = async () => ({ type: "api", key: "REFRESH-LEAK-TEST" })
  const on = await RusherAIPlugin({ directory: "", magpie: { cardActions: true } }, { fetch: fetchImpl })
  const uOn = await on.auth.usage(getAuth)
  assert.ok(Array.isArray(uOn.actions) && uOn.actions.length === 4, "cardActions host gets 4 buttons")
  // A second factory WITHOUT cardActions hits the 60 s disk cache; it must NOT inherit the buttons.
  const off = await RusherAIPlugin({ directory: "" }, { fetch: fetchImpl })
  const uOff = await off.auth.usage(getAuth)
  assert.ok(uOff.actions == null, "cached value must not carry actions into a cardActions=false host (dead buttons)")
  assert.ok(Array.isArray(uOff.windows), "the window data itself is still served from cache")
})

test("a permanently dead refresh token marks the account expired, not kept (C1)", async () => {
  const plugin = await RusherAIPlugin({ directory: "" }, { fetch: fakeAuthFetch({}, { failToken: true }) })
  const u = await plugin.auth.usage(async () => ({ type: "api", key: "REFRESH-DEAD" }))
  assert.equal(u.signIn, "expired", "terminal credential death must stop routing and prompt re-login")
  assert.match(u.error, /重新登录/)
})

test("an expired weekly window reads 0% and bonus credit is a separate non-routing window (B7/E3)", async () => {
  const fields = profileFields({ used: { integerValue: "40000000" }, periodStart: { integerValue: String(Date.now() - 8 * 86_400_000) } })
  const plugin = await RusherAIPlugin({ directory: "" }, { fetch: fakeAuthFetch(fields) })
  const u = await plugin.auth.usage(async () => ({ type: "api", key: "REFRESH-EXPIRED" }))
  const weekly = u.windows.find((w) => w.name === "每周额度")
  assert.equal(weekly.used, 0, "an expired window must not report last week's stale usage")
  const bonus = u.windows.find((w) => w.aside === true)
  assert.ok(bonus && bonus.balance === 5_000_000, "bonus credit is an aside window with a balance")
  assert.ok(bonus.used == null, "a non-routing aside window must never carry `used`")
})

test("the MAIN quota window must not carry a truthy aside — host coerces it to true and drops it from routing (R6-1, P1)", async () => {
  // bonus>0 used to set aside:"奖励 …" on the weekly window; the host normalises aside:!!w.aside → true,
  // excluding the main used/limit window from routing (an exhausted account would sort to the front).
  const plugin = await RusherAIPlugin({ directory: "" }, { fetch: fakeAuthFetch(profileFields()) })
  const u = await plugin.auth.usage(async () => ({ type: "api", key: "REFRESH-ASIDE-MAIN" }))
  const weekly = u.windows.find((w) => w.name === "每周额度")
  assert.ok(weekly, "weekly window present")
  assert.ok(!weekly.aside, "the main quota window must have NO truthy aside (string or bool) — it must stay routable")
  assert.equal(weekly.used, 24, "12M/50M = 24% used must be visible to routing")
  assert.equal(weekly.limit, 100)
})

test("weekly display uses weekly-only remaining, not bonus-inflated available (R6-4)", async () => {
  const plugin = await RusherAIPlugin({ directory: "" }, { fetch: fakeAuthFetch(profileFields()) })
  const u = await plugin.auth.usage(async () => ({ type: "api", key: "REFRESH-DISPLAY" }))
  const weekly = u.windows.find((w) => w.name === "每周额度")
  // used 12M → weeklyLeft 38M; bonus 5M lives in its own window, NOT in this numerator.
  assert.match(weekly.display, /^38\.00M \/ 50\.00M/, "display must not read 43.00M/50.00M (bonus in numerator)")
})

test("a site-reported ZERO allowance is not advertised as a fresh, fully-free account (R12)", async () => {
  // summarizeProfile now keeps a genuine weeklyTokens:0 instead of substituting 50M. Without a guard the
  // percentage became a guarded 0 → "0% used / 100% free" → the host sorts this account FIRST, the exact
  // fabricated reading R8-1 fixed for `used`. A zero allowance must carry no used/limit at all.
  const fields = profileFields({ weeklyTokens: { integerValue: "0" }, used: { integerValue: "0" }, bonusTokens: { integerValue: "0" } })
  const plugin = await RusherAIPlugin({ directory: "" }, { fetch: fakeAuthFetch(fields) })
  const u = await plugin.auth.usage(async () => ({ type: "api", key: "REFRESH-ZERO-WEEKLY" }))
  const weekly = u.windows.find((w) => w.name === "每周额度")
  assert.ok(weekly, "the weekly window still renders")
  assert.ok(weekly.used == null, "no fabricated 0% for an account with no allowance")
  assert.ok(weekly.limit == null, "no 100% limit when the allowance is zero")
  assert.match(weekly.display, /0\.00M \/ 0\.00M/, "display shows the real zero")
  assert.match(weekly.display, /未分配周额度/, "and says why")
})

test("an UNKNOWN used is reported as unknown in the display too, not a full 50M card (R12)", async () => {
  // R8-1 made the numeric `used` key disappear when the vendor did not report it; the display still
  // used the derived weeklyLeft (= weekly - 0) and rendered a completely full account.
  const { used: _unused, ...withoutUsed } = profileFields()
  const fields = { ...withoutUsed, bonusTokens: { integerValue: "0" } }
  const plugin = await RusherAIPlugin({ directory: "" }, { fetch: fakeAuthFetch(fields) })
  const u = await plugin.auth.usage(async () => ({ type: "api", key: "REFRESH-UNKNOWN-USED" }))
  const weekly = u.windows.find((w) => w.name === "每周额度")
  assert.ok(weekly, "weekly window present")
  assert.ok(!("used" in weekly), "no fabricated used percentage")
  assert.match(weekly.display, /已用未知/, "the card SAYs the reading is unknown")
  assert.doesNotMatch(weekly.display, /50\.00M \/ 50\.00M/, "no fabricated full allowance")
})

test("auth.maxConcurrency equals the manifest — auth overrides pkg, so a stale 1 silently defeats D4 (R6-2)", async () => {
  const plugin = await boot()
  assert.equal(plugin.auth.maxConcurrency, pkg.magpie.maxConcurrency, "auth-level value wins; keep it equal to the manifest")
  assert.equal(plugin.auth.maxConcurrency, 3, "D4 raised concurrency to 3 (free pool measured 30 concurrent, 0×429)")
})

test("usage() self-heals a Firestore 401 by invalidate + re-mint once, like the tools path (R6-F3)", async () => {
  let mints = 0
  let usersGets = 0
  const J = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })
  const fetchImpl = async (url) => {
    const u = String(url)
    if (u.includes("securetoken")) {
      mints++
      return J({ id_token: "ID-TOKEN", user_id: "uid-1", refresh_token: "REFRESH-401", expires_in: "3600", token_type: "Bearer", project_id: "aichat-1a829" })
    }
    if (u.includes("/documents/users/")) {
      usersGets++
      // First read with the cached ID token is revoked early (401); after re-mint it succeeds.
      if (usersGets === 1) return J({ error: { code: 401, message: "Request had invalid authentication credentials.", status: "UNAUTHENTICATED" } }, 401)
      return J({ name: "projects/aichat-1a829/databases/(default)/documents/users/uid-1", fields: profileFields() })
    }
    return J({})
  }
  const plugin = await RusherAIPlugin({ directory: "" }, { fetch: fetchImpl })
  const u = await plugin.auth.usage(async () => ({ type: "api", key: "REFRESH-401" }))
  assert.ok(Array.isArray(u.windows) && u.windows.length > 0, "usage must recover windows after the 401 re-mint, not stay stuck on kept")
  assert.notEqual(u.signIn, "expired", "a 401 on a permanent refresh token is not credential death")
  assert.ok(mints >= 2, `must re-mint after invalidate (mints=${mints})`)
  assert.ok(usersGets >= 2, `must retry the read (usersGets=${usersGets})`)
})
