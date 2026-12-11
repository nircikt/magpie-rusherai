import test from "node:test"
import assert from "node:assert/strict"
import { RusherAIPlugin } from "../index.mjs"
import { MODEL_IDS, modelsForConfig, modelsForProvider, CHAT_ENDPOINT } from "../src/provider.mjs"

const boot = async (options = {}) => RusherAIPlugin({ directory: "" }, { fetch: globalThis.fetch, ...options })
const authStub = () => async () => ({ type: "api", key: "anonymous" })

test("plugin exposes the full surface from a single factory", async () => {
  const plugin = await boot()
  assert.equal(typeof plugin.config, "function")
  assert.equal(typeof plugin.auth.loader, "function")
  assert.equal(typeof plugin.auth.usage, "function")
  assert.equal(typeof plugin.auth.checkin, "function")
  assert.equal(plugin.auth.provider, "rusherai")
  assert.equal(plugin.provider.id, "rusherai")
  for (const name of ["rusherai_status", "rusherai_models", "rusherai_checkin", "rusherai_balance", "rusherai_referral"]) {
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
