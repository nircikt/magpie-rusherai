import test from "node:test"
import assert from "node:assert/strict"
import { RusherAIPlugin } from "../index.mjs"

const POOL_REFUSAL = JSON.stringify({
  error: "This model is unavailable for free. The paid version is available now - use this slug instead: the AI service/the AI service-5.5-flash-preview",
})

// Factory-level guard for R15-1b. 0.2.21 had ceiling support in relay.mjs + 4 green relay tests,
// yet the installed plugin still waited 90 s because the factory never forwarded `options.ceiling`.
// A short ceiling proves the entry point honours the option without waiting 70 s every test run.
test("the exported factory forwards ceiling so a silent sibling cannot hold the round (R15-1b)", async () => {
  let call = 0
  const fetchImpl = async () => {
    call += 1
    if (call <= 7) {
      await new Promise((r) => setTimeout(r, 80))
      return new Response(POOL_REFUSAL, { status: 404, headers: { "content-type": "application/json" } })
    }
    return new Promise(() => {})
  }
  const plugin = await RusherAIPlugin({}, {
    fetch: fetchImpl,   // the host injects fetch as `options.fetch`
    race: 8,
    ceiling: 120,       // short ceiling: proves forwarding without waiting 70 s
    deadline: 5_000,
  })
  const loader = await plugin.auth.loader(async () => null)
  assert.equal(call, 0, "auth.loader must not burn upstream calls")

  const t0 = Date.now()
  const res = await loader.fetch("https://gw/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false }),
    signal: new AbortController().signal,
  })
  const elapsed = Date.now() - t0
  assert.equal(call, 8, "all eight branches must be attempted")
  assert.equal(res.status, 429, "the real pool refusal must be reported")
  // Without forwarding: factory waits for the 5 s deadline. With it: returns in ~120 ms.
  assert.ok(elapsed < 3_000, `factory must forward the ceiling option (took ${elapsed} ms)`)
})
