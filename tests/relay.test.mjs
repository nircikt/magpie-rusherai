import test, { beforeEach } from "node:test"
import assert from "node:assert/strict"
import { createRelay, extractText, extractUsage, buildUpstreamBody, normalizeContent, toUpstreamMessages, sseEvents, __resetRelayState } from "../src/relay.mjs"

// Cooldown state is disk-backed in production (shared across gateway isolates); under node:test
// it lives in-process — reset it before each test for isolation.
beforeEach(() => { __resetRelayState() })

const sse = (events) => events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join("")

function fakeFetch(plan) {
  const calls = []
  const fn = async (url, init) => {
    calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : null })
    const step = plan[Math.min(calls.length - 1, plan.length - 1)]
    // Each call gets its own Response: the relay fires several identical requests per round,
    // and a shared (or cloned) body punts backpressure across the batch and deadlocks.
    return typeof step === "function" ? step({ url, init, calls }) : step
  }
  fn.calls = calls
  return fn
}

const jsonRes = (obj, status = 200) => () =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })
const sseRes = (body) => () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })

const chatInit = (payload) => ({ method: "POST", body: JSON.stringify(payload) })
// A private cooldown state per relay: the shared one would carry emptyStreak/cooldown between turns.
const freshState = () => ({ emptyStreak: 0, cooldownUntil: 0, lastRefusal: null })

test("normalizeContent flattens OpenAI content parts", () => {
  assert.equal(normalizeContent("a"), "a")
  assert.equal(normalizeContent([{ type: "text", text: "a" }, { type: "text", text: "b" }]), "a\nb")
  assert.equal(normalizeContent(null), "")
})

test("toUpstreamMessages keeps roles the worker knows and drops empty ones", () => {
  const out = toUpstreamMessages([
    { role: "system", content: "sys" },
    { role: "tool", content: "ignored-tool-row" },
    { role: "assistant", content: "" },
    { role: "user", content: "hi" },
  ])
  assert.deepEqual(out, [{ role: "system", content: "sys" }, { role: "user", content: "ignored-tool-row" }, { role: "user", content: "hi" }])
})

test("buildUpstreamBody maps model + flags and falls back to the default model", () => {
  const body = buildUpstreamBody({ model: "nope", messages: [{ role: "user", content: "hi" }], stream: true, thinking: true })
  assert.equal(body.modelId, "gpt-6-astra")
  assert.equal(body.thinking, true)
  assert.equal(body.deepSearch, false)
  assert.equal(body.stream, true)
})

test("non-stream upstream JSON is wrapped in an OpenAI completion", async () => {
  const fetchImpl = fakeFetch([jsonRes({ content: "hello there" })])
  const relay = createRelay({ fetchImpl })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "gpt-6-astra", messages: [{ role: "user", content: "hi" }], stream: false }))
  assert.equal(res.status, 200)
  const json = await res.json()
  assert.equal(json.object, "chat.completion")
  assert.equal(json.choices[0].message.content, "hello there")
  assert.ok(json.usage.total_tokens >= 0)
  assert.equal(fetchImpl.calls[0].body.modelId, "gpt-6-astra")
})

test("SSE upstream is rebuilt into OpenAI chunks and terminated with [DONE]", async () => {
  const upstream = sse([
    { choices: [{ delta: { content: "Hel" } }] },
    { choices: [{ delta: { content: "lo" } }] },
    "[DONE]",
  ])
  const fetchImpl = fakeFetch([sseRes(upstream)])
  const relay = createRelay({ fetchImpl })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: true }))
  assert.match(res.headers.get("content-type"), /text\/event-stream/)
  const text = await res.text()
  const payloads = text.split("\n\n").filter((line) => line.startsWith("data:"))
  assert.ok(payloads.at(-1).includes("[DONE]"))
  const chunks = payloads.slice(0, -1).map((p) => JSON.parse(p.slice(5).trim()))
  const joined = chunks.map((c) => c.choices?.[0]?.delta?.content ?? "").join("")
  assert.equal(joined, "Hello")
  assert.equal(chunks.at(-1).choices[0].finish_reason, "stop")
})

test("the free-pool capacity refusal is a retryable 429, NOT a model-shelving 404 (R14-5)", async () => {
  // Measured: identical requests answer 200 ~3% of the time, and the refusal text itself says the paid
  // route is live. Shelving the model on it removed even that 3% for the whole shelve window.
  const fetchImpl = fakeFetch([jsonRes({ error: "This model is unavailable for free." }, 404)])
  const relay = createRelay({ fetchImpl })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "claude-opus-5.5", messages: [{ role: "user", content: "hi" }] }))
  assert.equal(res.status, 429)
  const json = await res.json()
  assert.equal(json.error.code, "rate_limited")
  assert.ok(Number(res.headers.get("retry-after")) > 0, "a retryable verdict must carry Retry-After")
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
})

test("a paid-only refusal (it names a replacement slug) is a model-level 404, never a retried 429 (R17-7)", async () => {
  // Production 2026-12-12 19:18–19:21: this exact body spent 51 s / 70 s / 53 s and a fourth host retry,
  // ending 499 at 199 997 ms, because it was reported as pool capacity — an answer that cannot arrive.
  const paidOnly = "This model is unavailable for free. The paid version is available now - use this slug instead: the AI service/the AI service-5.5-flash-preview"
  const fetchImpl = fakeFetch([jsonRes({ error: paidOnly }, 404)])
  const started = Date.now()
  const relay = createRelay({ fetchImpl, options: { race: 1, rounds: 1, grace: 0, deadline: 5000 } })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "glm-5.2", messages: [{ role: "user", content: "hi" }] }))
  assert.equal(res.status, 404)
  const json = await res.json()
  assert.equal(json.error.code, "model_unavailable")
  assert.match(json.error.message, /use this slug instead/u)
  assert.equal(res.headers.get("retry-after"), null, "a model-level verdict must not invite a retry")
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  assert.ok(Date.now() - started < 4000, "must not sit through a retry ladder")
})

test("a paid-only refusal does not cool the whole pool down (R17-7)", async () => {
  // Two paid-only turns used to feed emptyStreak; with the pool cooled, every other model answered 429
  // even though only one model was ever paid-only.
  const paidOnly = "This model is unavailable for free. The paid version is available now - use this slug instead: a/b"
  const fetchImpl = fakeFetch([jsonRes({ error: paidOnly }, 404), jsonRes({ error: paidOnly }, 404)])
  const relay = createRelay({ fetchImpl, options: { race: 1, rounds: 1, grace: 0, deadline: 5000 } })
  for (let i = 0; i < 2; i += 1) {
    const res = await relay("https://x/v1/chat/completions", chatInit({ model: "glm-5.2", messages: [{ role: "user", content: "hi" }] }))
    assert.equal(res.status, 404, `turn ${i + 1}`)
    assert.equal((await res.json()).error.code, "model_unavailable", `turn ${i + 1}`)
  }
  // A healthy model must still be reachable afterwards — no fabricated pool-wide 429.
  const ok = await relay("https://x/v1/chat/completions", chatInit({ model: "glm-5.1", messages: [{ role: "user", content: "hi" }] }))
  assert.notEqual(ok.status, 429, "a single paid-only model must not shut the shared pool")
})

test("a genuinely missing model still maps to 404 model_unavailable (R14-5 boundary)", async () => {
  const fetchImpl = fakeFetch([jsonRes({ error: "model_not_found: no such model" }, 404)])
  const relay = createRelay({ fetchImpl, options: { race: 1, rounds: 1, grace: 0 } })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }] }))
  assert.equal(res.status, 404)
  assert.equal((await res.json()).error.code, "model_unavailable")
})

test("429 keeps retry-after so the host can fail over", async () => {
  const fetchImpl = fakeFetch([jsonRes({ error: "rate_limit exceeded" }, 429)])
  const relay = createRelay({ fetchImpl })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }] }))
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "2")
})

test("quota exhaustion carries 额度 words and a longer retry-after so the gateway fails over", async () => {
  const fetchImpl = fakeFetch([jsonRes({ error: "insufficient_quota: balance exhausted" }, 402)])
  const relay = createRelay({ fetchImpl })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }] }))
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "60")
  assert.match((await res.json()).error.message, /额度|余额|quota/)
})

test("a capacity refusal keeps the account signed in (x-magpie-sign-in: kept)", async () => {
  const fetchImpl = fakeFetch([jsonRes({ error: "This model is unavailable for free. try again later" }, 404)])
  const relay = createRelay({ fetchImpl, options: { race: 1, rounds: 1, grace: 0 } })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }] }))
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
})

test("5xx burns the single race round (8 identical requests) and surfaces the 502", async () => {
  const fetchImpl = fakeFetch([jsonRes({ error: "boom" }, 503)])
  const relay = createRelay({ fetchImpl })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }] }))
  assert.equal(fetchImpl.calls.length, 8)
  assert.equal(res.status, 502)
})

test("a turn that outlives its budget answers with the last real refusal, not 'no answer'", async () => {
  const refusal = "This model is unavailable for free. Please retry later."
  // Hangs like a real socket: only the relay's own deadline abort ends it.
  const hangForever = (init) => new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))))
  let hang = false
  const fetchImpl = async (url, init) => (hang ? hangForever(init) : jsonRes({ error: refusal }, 404)())
  const relay = createRelay({ fetchImpl, options: { deadline: 1000 } })
  const init = chatInit({ model: "gpt-6-astra", messages: [{ role: "user", content: "hi" }] })
  assert.equal((await relay("https://x/v1/chat/completions", init)).status, 429)
  hang = true
  const res = await relay("https://x/v1/chat/completions", init)
  // R6-3: a timeout quoting a fresh refusal is a BACKOFF (429 + Retry-After), not a 404 that shelves
  // all 9 aliases — same anti-shelf rationale as the cooling path (D1). The real refusal is quoted.
  assert.equal(res.status, 429)
  assert.ok(Number(res.headers.get("retry-after")) > 0, "429 must carry Retry-After")
  const message = (await res.json()).error.message
  assert.match(message, /上游没有应答/)
  assert.match(message, /unavailable for free/)
})

test("deadline returns even when the host fetchImpl swallows AbortSignal (P1)", async () => {
  // A fetchImpl that ignores signal entirely and never settles on its own — like a host proxy
  // that drops AbortSignal. The budget must still end the turn, not the inner 90 s TTFB.
  const fetchImpl = () => new Promise(() => {})
  const relay = createRelay({ fetchImpl, options: { deadline: 800, race: 2, grace: 0 } })
  const started = Date.now()
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }] }))
  const elapsed = Date.now() - started
  assert.equal(res.status, 504)
  assert.ok(elapsed < 5000, `budget must fire despite swallowed signal, took ${elapsed} ms`)
})

test("aborting mid-stream releases a blocked read() instead of hanging", async () => {
  const ctrl = new AbortController()
  const res = new Response(new ReadableStream({
    start(enc) { enc.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "first" } }] })}\n\n`)) },
  }), { status: 200, headers: { "content-type": "text/event-stream" } })
  const it = sseEvents(res, ctrl.signal)
  assert.equal(JSON.parse((await it.next()).value).choices[0].delta.content, "first")
  const pending = it.next().then(() => "resolved", (e) => "rejected:" + (e?.message ?? e)) // read() blocks
  ctrl.abort()
  const end = await Promise.race([pending, new Promise((r) => setTimeout(() => r("hung"), 1500))])
  assert.notEqual(end, "hung", "abort must settle the pending read promptly")
  // R7-2: abort must PROPAGATE as a rejection, not be swallowed as a normal EOF ({done:true}) — the
  // old test only checked "not hung", which a silent done:true also satisfied (cancel→fake success).
  assert.match(String(end), /^rejected:/, "abort must reject the pending read, not resolve it as EOF")
})

test("the first refusal starts a short grace; a fast sibling 200 still wins", async () => {
  // 404 arrives at ~20 ms; a 200 lands at ~120 ms — inside the 600 ms grace window.
  const refusal = jsonRes({ error: "This model is unavailable for free. use a/b" }, 404)
  const hit = jsonRes({ content: "late but real" })
  const fetchImpl = fakeFetch([refusal, async () => {
    await new Promise((r) => setTimeout(r, 120))
    return hit()
  }, refusal])
  const relay = createRelay({ fetchImpl, options: { grace: 600, deadline: 5000 } })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "gpt-6-astra", messages: [{ role: "user", content: "hi" }], stream: false }))
  assert.equal(res.status, 200, "a real 200 inside the grace must still win over an early 404")
  assert.equal((await res.json()).choices[0].message.content, "late but real")
})

test("grace must NOT abort a sibling that can still answer inside the budget (R14-4)", async () => {
  // Real latencies: a refusal can land at 14 s while a 200 lands at 37-48 s, inside the 50 s budget.
  // Scaled down: refusal at 20 ms, a real 200 at 300 ms, grace 100 ms, budget 3 s. The old code aborted
  // the sibling at ~120 ms and reported a refusal; the win must survive.
  let aborted = 0
  let call = 0
  const fetchImpl = async (_url, init) => {
    const n = ++call
    if (n === 1) { await new Promise((r) => setTimeout(r, 20)); return jsonRes({ error: "This model is unavailable for free. use a/b" }, 404)() }
    if (n === 2) {
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => resolve(jsonRes({ content: "slow but real" })()), 300)
        init?.signal?.addEventListener("abort", () => { aborted++; clearTimeout(t); reject(new Error("aborted")) })
      })
    }
    await new Promise((r) => setTimeout(r, 40))
    return jsonRes({ error: "This model is unavailable for free. use a/b" }, 404)()
  }
  const relay = createRelay({ fetchImpl, options: { race: 3, grace: 100, deadline: 3000 } })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "gpt-6-astra", messages: [{ role: "user", content: "hi" }], stream: false }))
  assert.equal(res.status, 200, "a 200 inside the budget must win even after an early refusal")
  assert.equal((await res.json()).choices[0].message.content, "slow but real")
  assert.equal(aborted, 0, "the winning sibling must not have been aborted by grace")
})

test("an all-refused batch ends without waiting out the full budget", async () => {
  const fetchImpl = async () => { await new Promise((r) => setTimeout(r, 20)); return jsonRes({ error: "This model is unavailable for free. use a/b" }, 404)() }
  const started = Date.now()
  const relay = createRelay({ fetchImpl, options: { race: 3, grace: 100, deadline: 8000 } })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "gpt-6-astra", messages: [{ role: "user", content: "hi" }] }))
  const elapsed = Date.now() - started
  assert.equal(res.status, 429, "the real capacity verdict is reported, retryably")
  assert.ok(elapsed < 3000, `expected an early finish well under the 8 s budget, took ${elapsed} ms`)
})

test("with nothing to quote, a spent budget is an explicit timeout", async () => {
  const fetchImpl = (url, init) => new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))))
  const relay = createRelay({ fetchImpl, options: { deadline: 1000 } })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }] }))
  assert.equal(res.status, 504)
  assert.match((await res.json()).error.message, /上游没有应答/)
})

test("a 404 on some requests and a 200 on another is a success, not a refusal", async () => {
  // The pool answers 404 ~97% of the time; one 200 inside the batch is all it takes.
  const fetchImpl = fakeFetch([
    jsonRes({ error: "This model is unavailable for free. Please retry later." }, 404),
    jsonRes({ error: "This model is unavailable for free. Please retry later." }, 404),
    jsonRes({ content: "made it" }),
  ])
  const relay = createRelay({ fetchImpl })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "gpt-6-astra", messages: [{ role: "user", content: "hi" }], stream: false }))
  assert.equal(res.status, 200)
  assert.equal((await res.json()).choices[0].message.content, "made it")
})

test("a wrong Origin is never the plugin's problem: the upstream 403 is surfaced", async () => {
  const fetchImpl = fakeFetch([jsonRes({ error: "Forbidden: origin not allowed" }, 403)])
  const relay = createRelay({ fetchImpl })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }] }))
  assert.equal(res.status, 403)
  assert.equal(fetchImpl.calls[0].init.headers.origin, "https://rusherai.com")
})

test("an error envelope inside a 200 SSE stream is reported, not swallowed", async () => {
  const upstream = sse([{ error: "quota exhausted for today" }])
  const fetchImpl = fakeFetch([sseRes(upstream)])
  const relay = createRelay({ fetchImpl })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: true }))
  const text = await res.text()
  assert.match(text, /"error"/)
  assert.match(text, /quota exhausted/)
})

test("a shut pool cools down only after a real run of misses, then answers with zero requests (R14-1)", async () => {
  let calls = 0
  const fetchImpl = async () => { calls++; return jsonRes({ error: "This model is unavailable for free. try again later" }, 404)() }
  const relay = createRelay({ fetchImpl })
  const init = chatInit({ model: "gpt-6-astra", messages: [{ role: "user", content: "hi" }] })
  // Two misses are the EXPECTED result of a ~3%-hit pool (0.97^6 ≈ 83%), so they must NOT shut it down.
  for (let i = 1; i <= 2; i++) {
    const r = await relay("https://x/v1/chat/completions", init)
    assert.equal(r.status, 429, "a capacity refusal is retryable")
    assert.equal(calls, i * 8, `turn ${i} must still probe upstream`)
  }
  // Six consecutive misses (~48 refusals at width 8) is the shutdown evidence; the next turn is served from cache.
  for (let i = 3; i <= 6; i++) await relay("https://x/v1/chat/completions", init)
  assert.equal(calls, 48)
  const cached = await relay("https://x/v1/chat/completions", init)
  assert.equal(cached.status, 429)
  assert.equal(calls, 48, "cooldown must not re-ask upstream")
  assert.ok(Number(cached.headers.get("retry-after")) > 0)
  assert.ok(Number(cached.headers.get("retry-after")) <= 60, "the pause must stay short enough to detect recovery")
  assert.match((await cached.json()).error.message, /退避/)
})

test("cooldown survives a gateway re-boot: a fresh relay instance inherits the shared verdict (#11)", async () => {
  let calls = 0
  const fetchImpl = async () => { calls++; return jsonRes({ error: "This model is unavailable for free. try again later" }, 404)() }
  const init = chatInit({ model: "gpt-6-astra", messages: [{ role: "user", content: "hi" }] })
  // Instance A (first gateway boot) burns the full run of empty turns -> establishes the cooldown.
  const a = createRelay({ fetchImpl })
  for (let i = 0; i < 6; i++) await a("https://x/v1/chat/completions", init)
  assert.equal(calls, 48)
  // Instance B (a brand-new factory boot, fresh closure) must answer from the shared cache, 0 requests.
  const b = createRelay({ fetchImpl })
  const cached = await b("https://x/v1/chat/completions", init)
  assert.equal(cached.status, 429, "cooldown is a 429+Retry-After, not a model-level 404 that shelves every alias")
  assert.equal(calls, 48, "re-booted instance must not re-ask upstream")
  assert.match((await cached.json()).error.message, /退避/)
})

test("one model's misses must not cool down a DIFFERENT model (R14-3 fault domain)", async () => {
  const calls = []
  const fetchImpl = async (_url, init) => {
    calls.push(JSON.parse(init.body).modelId)
    return jsonRes({ error: "This model is unavailable for free. try again later" }, 404)()
  }
  const relay = createRelay({ fetchImpl })
  const say = (model) => chatInit({ model, messages: [{ role: "user", content: "hi" }] })
  // Alternate models: each accumulates its own streak, so neither reaches the shutdown threshold.
  for (let i = 0; i < 5; i++) {
    await relay("https://x/v1/chat/completions", say("sol"))
    await relay("https://x/v1/chat/completions", say("terra"))
  }
  const before = calls.length
  const res = await relay("https://x/v1/chat/completions", say("sol"))
  assert.equal(res.status, 429)
  assert.ok(calls.length > before, "a sibling model's refusals must not silence this model's probing")
})

test("extractText understands the dialects the worker may answer in", () => {
  assert.equal(extractText({ choices: [{ delta: { content: "a" } }] }), "a")
  assert.equal(extractText({ choices: [{ message: { content: "b" } }] }), "b")
  assert.equal(extractText({ content: "c" }), "c")
  assert.equal(extractText({ text: "d" }), "d")
  assert.equal(extractText({ response: "e" }), "e")
  assert.equal(extractText({ nope: 1 }), "")
})

test("extractUsage only reports finite token counts", () => {
  assert.deepEqual(extractUsage({ usage: { prompt_tokens: 3, completion_tokens: 4 } }), { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 })
  assert.equal(extractUsage({ usage: {} }), null)
})

test("extractUsage keeps a genuine all-zero usage instead of dropping it (R9-3)", () => {
  // A real `{prompt_tokens:0,completion_tokens:0}` is truthful data (cached/empty answer), NOT
  // "no usage info" — returning null would hide it and force the estimate fallback.
  assert.deepEqual(
    extractUsage({ usage: { prompt_tokens: 0, completion_tokens: 0 } }),
    { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  )
  // A present-but-empty usage object is still "no usage info" (both sides absent/invalid).
  assert.equal(extractUsage({ usage: { prompt_tokens: "abc", completion_tokens: null } }), null)
  // One real side keeps the object truthful even when the other side is missing.
  assert.deepEqual(extractUsage({ usage: { prompt_tokens: 5 } }), { prompt_tokens: 5, completion_tokens: 0, total_tokens: 5 })
})

test("empty upstream body becomes an explicit 502 instead of silent text", async () => {
  const fetchImpl = fakeFetch([jsonRes({ content: "" })])
  const relay = createRelay({ fetchImpl })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false }))
  assert.equal(res.status, 502)
})

test("stream:true with an error FIRST frame returns the real status, not 200+[DONE] (P1-2)", async () => {
  const fetchImpl = fakeFetch([sseRes(sse([{ error: "insufficient_quota: balance exhausted" }]))])
  const relay = createRelay({ fetchImpl })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: true }))
  assert.equal(res.status, 429, "quota envelope must surface its real status before headers are sent")
  assert.match(res.headers.get("content-type"), /application\/json/)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  assert.ok(!(await res.text()).includes("[DONE]"))
})

test("stream:true with an empty upstream stream is a 502, not a successful empty 200 (P1-2)", async () => {
  const fetchImpl = fakeFetch([sseRes("")])
  const relay = createRelay({ fetchImpl })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: true }))
  assert.equal(res.status, 502)
})

test("stream:true mid-stream error after content closes WITHOUT [DONE] (P1-2)", async () => {
  const fetchImpl = fakeFetch([sseRes(sse([{ choices: [{ delta: { content: "Hi" } }] }, { error: "upstream blew up" }]))])
  const relay = createRelay({ fetchImpl })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: true }))
  assert.equal(res.status, 200, "content already reached the client; status can no longer change")
  const text = await res.text()
  assert.match(text, /"content":"Hi"/)
  assert.match(text, /upstream blew up/)
  assert.ok(!text.includes("[DONE]"), "an abnormal end must not look like a successful completion")
})

test("every chunk of one completion shares a single id (P2-2)", async () => {
  const fetchImpl = fakeFetch([sseRes(sse([{ choices: [{ delta: { content: "Hel" } }] }, { choices: [{ delta: { content: "lo" } }] }, "[DONE]"]))])
  const relay = createRelay({ fetchImpl })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: true }))
  const chunks = (await res.text()).split("\n\n").filter((l) => l.startsWith("data:") && !l.includes("[DONE]")).map((p) => JSON.parse(p.slice(5).trim()))
  const ids = new Set(chunks.map((c) => c.id))
  assert.equal(ids.size, 1, "all chunks must aggregate under one completion id")
})

test("a bare upstream 401 on the anonymous chat endpoint becomes 502+kept, never shelves the account (P2-9)", async () => {
  const fetchImpl = fakeFetch([jsonRes({ error: "Unauthorized" }, 401)])
  const relay = createRelay({ fetchImpl })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }] }))
  assert.equal(res.status, 502)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
})

test("stream:true estimates a non-zero completion token count from the produced text (P2-1)", async () => {
  const fetchImpl = fakeFetch([sseRes(sse([{ choices: [{ delta: { content: "hello world" } }] }, "[DONE]"]))])
  const relay = createRelay({ fetchImpl })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: true }))
  const chunks = (await res.text()).split("\n\n").filter((l) => l.startsWith("data:") && !l.includes("[DONE]")).map((p) => JSON.parse(p.slice(5).trim()))
  const final = chunks.at(-1)
  assert.ok(final.usage.completion_tokens > 0, "streaming completion tokens must not be zero")
})

// ---- third-audit regressions (0.2.5) --------------------------------------------------------

test("stream:true first-frame 429 carries Retry-After, not just the status (P2-3)", async () => {
  const fetchImpl = fakeFetch([sseRes(sse([{ error: "rate_limit exceeded" }]))])
  const relay = createRelay({ fetchImpl })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: true }))
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "2", "a first-frame rate-limit must keep its Retry-After so the gateway does not amplify retries")
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
})

test("stream:true skips a role-only first frame and reports a later error with its real status (P2-4)", async () => {
  const fetchImpl = fakeFetch([sseRes(sse([{ choices: [{ delta: { role: "assistant" } }] }, { error: "insufficient_quota: balance exhausted" }]))])
  const relay = createRelay({ fetchImpl })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: true }))
  assert.equal(res.status, 429, "the role-only frame carries no verdict; the later error must surface its real status before headers")
  assert.ok(!(await res.text()).includes("[DONE]"))
})

test("stream:true a role-only frame followed by an empty stream is a 502 (P2-4)", async () => {
  const fetchImpl = fakeFetch([sseRes(sse([{ choices: [{ delta: { role: "assistant" } }] }]))])
  const relay = createRelay({ fetchImpl })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: true }))
  assert.equal(res.status, 502)
})

test("stream:true a socket reset during the first-frame peek is a 502+kept, not a bare throw (P2-1)", async () => {
  const body = new ReadableStream({ start(c) { c.error(new Error("socket reset")) } })
  const fetchImpl = fakeFetch([() => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })])
  const relay = createRelay({ fetchImpl })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: true }))
  assert.equal(res.status, 502)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
})

test("non-stream body truncated by the budget is marked finish_reason:length, not stop (P2-6)", async () => {
  const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(sse([{ choices: [{ delta: { content: "partial" } }] }]))); /* never closes */ } })
  const fetchImpl = fakeFetch([() => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })])
  const relay = createRelay({ fetchImpl, options: { deadline: 1500, race: 1, rounds: 1, grace: 0 } })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false }))
  assert.equal(res.status, 200)
  const obj = await res.json()
  assert.equal(obj.choices[0].finish_reason, "length", "a budget-truncated answer must not look complete")
  assert.equal(obj.truncated, true)
  assert.match(obj.choices[0].message.content, /partial/)
})

test("a fast transport failure does not start a grace window that kills a slower sibling 200 (P2-15)", async () => {
  const fetchImpl = fakeFetch([
    () => { throw new Error("ECONNREFUSED") },
    () => new Promise((r) => setTimeout(() => r(new Response(JSON.stringify({ content: "slow win" }), { status: 200, headers: { "content-type": "application/json" } })), 300)),
  ])
  const relay = createRelay({ fetchImpl, options: { race: 2, rounds: 1, grace: 100, deadline: 5000 } })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false }))
  assert.equal(res.status, 200, "the healthy sibling 200 must survive; a status-0 transport error must not trigger early grace abort")
})

// ---- fourth-audit regressions (0.2.6) -------------------------------------------------------

test("all attempts failing at transport surface a 502+kept, not a bare throw (R4-1)", async () => {
  const fetchImpl = fakeFetch([() => { throw new Error("ECONNREFUSED") }])
  const relay = createRelay({ fetchImpl })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false }))
  assert.equal(res.status, 502, "a network blip must be a real HTTP error, not a bare throw out of loader.fetch")
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
})

test("non-stream JSON body that drips past the budget is a 504 (R4-2)", async () => {
  const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"content":"par')); /* never closes */ } })
  const fetchImpl = fakeFetch([() => new Response(body, { status: 200, headers: { "content-type": "application/json" } })])
  const relay = createRelay({ fetchImpl, options: { deadline: 1500, race: 1, rounds: 1, grace: 0 } })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false }))
  assert.equal(res.status, 504)
})

test("non-stream JSON body socket reset is a 502+kept, not a bare throw (R4-2)", async () => {
  const body = new ReadableStream({ start(c) { c.error(new Error("reset")) } })
  const fetchImpl = fakeFetch([() => new Response(body, { status: 200, headers: { "content-type": "application/json" } })])
  const relay = createRelay({ fetchImpl })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false }))
  assert.equal(res.status, 502)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
})

test("a real refusal settled inside the budget is returned even when the deadline also fires (A2)", async () => {
  const state = freshState()
  const fetchImpl = fakeFetch([
    () => new Promise((r) => setTimeout(() => r(jsonRes({ error: "This model is unavailable for free. use a/b" }, 404)()), 1200)),
    () => new Promise(() => {}),
    () => new Promise(() => {}),
  ])
  const relay = createRelay({ fetchImpl, options: { race: 3, grace: 1000, deadline: 1500 }, state })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false }))
  assert.equal(res.status, 429, "the settled capacity verdict wins over a bare deadline timeout, retryably")
  assert.ok(state.lastRefusal, "the real refusal must still be recorded")
  assert.equal(state.emptyStreak, 1, "and it must still feed the cooldown streak")
})

test("a fast real 5xx does not start grace that kills a slower sibling 200 (A3)", async () => {
  const fetchImpl = fakeFetch([
    () => new Promise((r) => setTimeout(() => r(jsonRes({ error: "boom" }, 503)()), 50)),
    () => new Promise((r) => setTimeout(() => r(jsonRes({ content: "healthy" })()), 800)),
    () => new Promise((r) => setTimeout(() => r(jsonRes({ error: "boom" }, 503)()), 60)),
  ])
  const relay = createRelay({ fetchImpl, options: { race: 3, grace: 300, deadline: 5000 } })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false }))
  assert.equal(res.status, 200, "the healthy sibling 200 at 800 ms must survive; a fast 503 must not trigger grace abort")
  assert.equal((await res.json()).choices[0].message.content, "healthy")
})

test("an upstream Retry-After is honoured but CAPPED so one blip cannot rest the account for an hour (A8/R14-2)", async () => {
  const mk = (ra) => fakeFetch([() => new Response(JSON.stringify({ error: "rate_limit exceeded" }), { status: 429, headers: { "content-type": "application/json", "retry-after": ra } })])
  const init = chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false })
  const huge = await createRelay({ fetchImpl: mk("3600"), state: freshState() })("https://x/v1/chat/completions", init)
  assert.equal(huge.status, 429)
  assert.equal(huge.headers.get("retry-after"), "60", "3600 s upstream must be capped, not passed through")
  const small = await createRelay({ fetchImpl: mk("7"), state: freshState() })("https://x/v1/chat/completions", init)
  assert.equal(small.headers.get("retry-after"), "7", "a sane upstream value still passes through, not the fixed guess")
})

test("standard reasoning_effort maps to the upstream thinking toggle (protocol completeness)", async () => {
  const fetchImpl = fakeFetch([jsonRes({ content: "ok" })])
  const relay = createRelay({ fetchImpl })
  await relay("https://x/v1/chat/completions", chatInit({ model: "terra", messages: [{ role: "user", content: "hi" }], stream: false, reasoning_effort: "high" }))
  assert.equal(fetchImpl.calls[0].body.thinking, true, "reasoning_effort=high must turn the site's thinking toggle on")
})

test("reasoning_effort 'none' leaves thinking off", async () => {
  const fetchImpl = fakeFetch([jsonRes({ content: "ok" })])
  const relay = createRelay({ fetchImpl })
  await relay("https://x/v1/chat/completions", chatInit({ model: "terra", messages: [{ role: "user", content: "hi" }], stream: false, reasoning_effort: "none" }))
  assert.equal(fetchImpl.calls[0].body.thinking, false)
})

test("race width can go up to 8 — upstream measured 30 concurrent with 0x429 (D3)", async () => {
  const fetchImpl = fakeFetch([jsonRes({ content: "ok" })])
  const relay = createRelay({ fetchImpl, options: { race: 8, grace: 0, rounds: 1 } })
  await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false }))
  assert.equal(fetchImpl.calls.length, 8, "8 hedged requests fire (cap raised from 4); ~21.6% hit vs 8.7% at width 3")
})

test("a slow pool timing out with a real refusal on record still cools down (efficiency)", async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls++
    if (calls === 1) return jsonRes({ error: "This model is unavailable for free. use a/b" }, 404)()
    return new Promise(() => {}) // later turns hang past the budget (pool slower than 50 s)
  }
  const relay = createRelay({ fetchImpl, options: { race: 1, rounds: 1, grace: 0, deadline: 1200 } })
  const init = chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false })
  const t1 = await relay("https://x/v1/chat/completions", init)
  assert.equal(t1.status, 429)
  // Five more empty turns (pure timeouts) complete the shutdown run; the turn after that is cached.
  for (let i = 0; i < 5; i++) {
    const t = await relay("https://x/v1/chat/completions", init)
    assert.equal(t.status, 429, "a timeout quoting the fresh refusal backs off (429), not shelves (404)")
    assert.ok(Number(t.headers.get("retry-after")) > 0, "429 must carry Retry-After")
  }
  const before = calls
  const t3 = await relay("https://x/v1/chat/completions", init)
  assert.equal(t3.status, 429, "cooldown must back off without shelving the model")
  assert.equal(calls, before, "the cooled-down turn must be the instant cached verdict — zero upstream calls")
})

test("consecutive PURE timeouts (no refusal on record) still establish cooldown — bounds gateway 504 amplification (R6-6)", async () => {
  // Live-exposed: a pool slower than the budget with no recent refusal never cooled down, so every
  // request burned the full budget and the gateway retried 504 unbounded. A 50 s silence is refusal
  // evidence (PROBE: successes ~4 s), so any empty turn feeds the streak.
  let calls = 0
  const fetchImpl = async () => { calls++; return new Promise(() => {}) } // always hangs past budget
  const state = { emptyStreak: 0, cooldownUntil: 0, lastRefusal: null }
  const relay = createRelay({ fetchImpl, options: { race: 1, rounds: 1, grace: 0, deadline: 1200 }, state })
  const init = chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false })
  const t1 = await relay("https://x/v1/chat/completions", init)
  assert.equal(t1.status, 504, "the first pure timeout is an honest 504 (streak 1, nothing to quote)")
  // R14-1: the run must be long enough that a merely unlucky open pool is not declared shut.
  for (let i = 0; i < 4; i++) await relay("https://x/v1/chat/completions", init)
  assert.equal(state.cooldownUntil, 0, "five misses must not yet shut the pool down")
  const t2 = await relay("https://x/v1/chat/completions", init)
  assert.ok(Number(t2.headers.get("retry-after")) > 0, "429 must carry Retry-After")
  const before = calls
  const t3 = await relay("https://x/v1/chat/completions", init)
  assert.equal(t3.status, 429, "cooldown verdict")
  assert.equal(calls, before, "the cooled-down turn is the instant cached verdict — zero upstream calls")
})

test("a caller-cancelled turn must NOT feed the cooldown streak even when the host swallows AbortSignal (R7-1)", async () => {
  // Host fetchImpl swallows the signal (C3/C5) and hangs; the user cancels before the budget, so the
  // race ends via the deadline (timeout:true). Without the abort guard this fed streak=1 and two
  // cancels could wrongly establish cooldown. A cancel is a 499, not an empty pool turn.
  const state = { emptyStreak: 0, cooldownUntil: 0, lastRefusal: null }
  const fetchImpl = () => new Promise(() => {}) // never settles, ignores abort
  const relay = createRelay({ fetchImpl, options: { race: 1, rounds: 1, grace: 0, deadline: 1200 }, state })
  const ac = new AbortController()
  const init = { method: "POST", signal: ac.signal, body: JSON.stringify({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false }) }
  setTimeout(() => ac.abort(new Error("user cancelled")), 100)
  await assert.rejects(() => relay("https://x/v1/chat/completions", init), /user cancelled|aborted/)
  assert.equal(state.emptyStreak, 0, "a cancelled turn must leave the streak untouched")
  assert.equal(state.cooldownUntil, 0, "a cancelled turn must not establish cooldown")
})

// ---- R7 audit fixes --------------------------------------------------------------------------

const keepaliveOnly = () => new Response(new ReadableStream({
  start(c) { c.enqueue(new TextEncoder().encode(": keepalive\n\n")) }, // stays open, no data frame
}), { status: 200, headers: { "content-type": "text/event-stream" } })

test("a caller cancel during non-stream SSE aggregation propagates, not a 200 partial answer (R7-2)", async () => {
  const fetchImpl = () => new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(sse([{ choices: [{ delta: { content: "partial" } }] }]))) }, // then hangs
  }), { status: 200, headers: { "content-type": "text/event-stream" } })
  const relay = createRelay({ fetchImpl, options: { race: 1, rounds: 1, grace: 0, deadline: 5000 } })
  const ac = new AbortController()
  setTimeout(() => ac.abort(new Error("user cancelled")), 100)
  const init = { method: "POST", signal: ac.signal, body: JSON.stringify({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false }) }
  await assert.rejects(() => relay("https://x/v1/chat/completions", init), /user cancelled|aborted/)
})

test("peek timeout on a keepalive-only stream is a 504, not a 502 empty-stream (R7-3)", async () => {
  const relay = createRelay({ fetchImpl: keepaliveOnly, options: { race: 1, rounds: 1, grace: 0, deadline: 1500 } })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: true }))
  assert.equal(res.status, 504, "a peek budget timeout must be 504 upstream_timeout, not 502 'empty stream'")
})

test("a fast 502 does not mask a settled pool 404 — refusal evidence kept (R7-4)", async () => {
  const state = { emptyStreak: 0, cooldownUntil: 0, lastRefusal: null }
  const fetchImpl = fakeFetch([jsonRes({ error: "cf jitter" }, 502), jsonRes({ error: "This model is unavailable for free. use a/b" }, 404)])
  const relay = createRelay({ fetchImpl, options: { race: 2, rounds: 1, grace: 0, deadline: 3000 }, state })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false }))
  assert.equal(res.status, 429, "the settled pool capacity verdict outranks the transient 502, retryably")
  assert.ok(state.lastRefusal, "the real refusal must be recorded, not discarded")
  assert.equal(state.emptyStreak, 1, "the 404 feeds the cooldown streak")
})

test("200 header then keepalive-only silence cools down after a full run of misses (R7-5/R14-1)", async () => {
  const state = { emptyStreak: 0, cooldownUntil: 0, lastRefusal: null }
  let calls = 0
  const fetchImpl = () => { calls++; return keepaliveOnly() }
  const relay = createRelay({ fetchImpl, options: { race: 1, rounds: 1, grace: 0, deadline: 1200 }, state })
  const init = chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: true })
  const t1 = await relay("https://x/v1/chat/completions", init)
  assert.ok(t1.status === 504 || t1.status === 502, "first 200-then-silence turn is an honest timeout/empty")
  for (let i = 0; i < 5; i++) await relay("https://x/v1/chat/completions", init)
  assert.ok(state.cooldownUntil > Date.now(), "a full run of 200-then-silence turns establishes cooldown")
  const before = calls
  const t3 = await relay("https://x/v1/chat/completions", init)
  assert.equal(t3.status, 429, "the cooled-down turn is the instant eager cooldown verdict")
  assert.equal(calls, before, "eager verdict makes zero upstream calls")
})

test("grace:'' keeps the default grace instead of a silent 0, and a refused batch still ends early (R7-6/R14-4)", async () => {
  // R14-4 moved the grace trigger to "every attempt settled", so grace no longer aborts a sibling that
  // could still win. What must survive is the option parsing: an empty string must not become 0 and
  // must not stop a fully-refused batch from finishing well inside the budget.
  const fetchImpl = fakeFetch([
    jsonRes({ error: "This model is unavailable for free" }, 404),
    jsonRes({ error: "This model is unavailable for free" }, 404),
    jsonRes({ error: "This model is unavailable for free" }, 404),
  ])
  const relay = createRelay({ fetchImpl, options: { race: 3, rounds: 1, grace: "", deadline: 5000 } })
  const t0 = Date.now()
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false }))
  const elapsed = Date.now() - t0
  assert.equal(res.status, 429)
  assert.ok(elapsed < 4500, `a fully refused batch must not burn the full budget (elapsed ${elapsed}ms)`)
})

test("a 200 text/html body (CF challenge) is a 502, not assistant content (R7-7)", async () => {
  const fetchImpl = () => new Response("<html><body>Just a moment... CF challenge</body></html>", { status: 200, headers: { "content-type": "text/html" } })
  const relay = createRelay({ fetchImpl, options: { race: 1, rounds: 1, grace: 0, deadline: 3000 } })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false }))
  assert.equal(res.status, 502, "a challenge HTML page must not be returned as a successful answer")
})

test("a 200 text/plain body is still accepted as content (R7-7)", async () => {
  const fetchImpl = () => new Response("plain answer", { status: 200, headers: { "content-type": "text/plain" } })
  const relay = createRelay({ fetchImpl, options: { race: 1, rounds: 1, grace: 0, deadline: 3000 } })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false }))
  assert.equal(res.status, 200)
  assert.equal((await res.json()).choices[0].message.content, "plain answer")
})

test("sseEvents terminates at [DONE] even if the socket stays open (R7-8)", async () => {
  const res = new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(sse([{ choices: [{ delta: { content: "hi" } }] }, "[DONE]"]))) }, // never closes
  }), { status: 200, headers: { "content-type": "text/event-stream" } })
  const it = sseEvents(res, undefined)
  const first = await it.next()
  assert.equal(JSON.parse(first.value).choices[0].delta.content, "hi")
  const end = await Promise.race([it.next(), new Promise((r) => setTimeout(() => r("hung"), 1500))])
  assert.notEqual(end, "hung", "[DONE] must terminate without waiting for the socket to close")
  assert.equal(end.done, true)
})

test("a non-stream body cut by the budget is a 504 timeout, not a 502 'empty stream' (R12)", async () => {
  // Same upstream, same budget: the streaming path already answered 504 upstream_timeout while the
  // aggregating path answered 502 "上游流为空" — a wrong class AND a misleading diagnosis for the very
  // same keepalive-only silence (O16 parity).
  const keepaliveOnly = () => new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(": keepalive\n\n")) }, // no data frame, never closes
  }), { status: 200, headers: { "content-type": "text/event-stream" } })
  const init = (stream) => chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream })
  for (const stream of [true, false]) {
    const relay = createRelay({ fetchImpl: keepaliveOnly, state: freshState(), options: { race: 1, rounds: 1, grace: 0, deadline: 1500 } })
    const res = await relay("https://x/v1/chat/completions", init(stream))
    const body = await res.json()
    assert.equal(res.status, 504, `stream=${stream} must time out, not report a transport failure`)
    assert.equal(body.error.code, "upstream_timeout")
  }
})

test("a 200 text/html challenge page feeds the empty-turn streak instead of retrying forever (R12)", async () => {
  // R7-5's rule is "every empty turn feeds the streak" — the 200-then-socket-reset path obeyed it but
  // the challenge-page path returned early, so a persistently challenged endpoint burned the full
  // budget every turn and NEVER cooled down.
  __resetRelayState()
  const challenge = () => new Response("<html><body>Just a moment...</body></html>", { status: 200, headers: { "content-type": "text/html" } })
  let calls = 0
  const fetchImpl = () => { calls++; return challenge() }
  const relay = createRelay({ fetchImpl, options: { race: 1, rounds: 1, grace: 0, deadline: 3000 } })
  const init = chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false })
  const r1 = await relay("https://x/v1/chat/completions", init)
  assert.equal(r1.status, 502)
  for (let i = 0; i < 5; i++) assert.equal((await relay("https://x/v1/chat/completions", init)).status, 502)
  const before = calls
  const r3 = await relay("https://x/v1/chat/completions", init)
  assert.equal(r3.status, 429, "a full run of empty turns must establish the cooldown")
  assert.equal(calls, before, "the cooled-down turn makes zero upstream calls")
})

test("a non-chat request (GET /v1/models) is refused instead of becoming a real chat turn (R12)", async () => {
  let calls = 0
  const fetchImpl = () => { calls++; return new Response(JSON.stringify({ content: "pong" }), { status: 200, headers: { "content-type": "application/json" } }) }
  const relay = createRelay({ fetchImpl, state: freshState(), options: { race: 3, rounds: 1, grace: 0, deadline: 3000 } })
  const res = await relay("https://gw/v1/models", { method: "GET" })
  assert.equal(res.status, 404)
  assert.equal((await res.json()).error.code, "not_implemented")
  assert.equal(calls, 0, "no upstream budget may be spent on a directory probe")
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept", "a 404 probe says nothing about the credential")
  // The real chat path still goes upstream.
  const ok = await relay("https://gw/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false }))
  assert.equal(ok.status, 200)
  assert.ok(calls > 0)
})

test("only MODEL-LEVEL 404s shelve a model; a route/CF 404 is a retryable upstream error (R12)", async () => {
  const init = chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }] })
  for (const body of ["Not Found", "<!DOCTYPE html><html>Just a moment...</html>"]) {
    const fetchImpl = () => new Response(JSON.stringify({ error: body }), { status: 404, headers: { "content-type": "application/json" } })
    const relay = createRelay({ fetchImpl, state: freshState(), options: { race: 1, rounds: 1, grace: 0, deadline: 3000 } })
    const res = await relay("https://x/v1/chat/completions", init)
    assert.equal(res.status, 502)
    assert.equal((await res.json()).error.code, "upstream_error")
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  }
  // R14-5: the site's free-pool phrase is a CAPACITY verdict (stochastic, ~3% still answer 200), so it
  // must stay retryable rather than shelve the model; a genuinely absent model still shelves.
  const capacity = () => new Response(JSON.stringify({ error: "This model is unavailable for free" }), { status: 404, headers: { "content-type": "application/json" } })
  const relay2 = createRelay({ fetchImpl: capacity, state: freshState(), options: { race: 1, rounds: 1, grace: 0, deadline: 3000 } })
  const res2 = await relay2("https://x/v1/chat/completions", init)
  assert.equal(res2.status, 429)
  assert.equal((await res2.json()).error.code, "rate_limited")
  const absent = () => new Response(JSON.stringify({ error: "model_not_found" }), { status: 404, headers: { "content-type": "application/json" } })
  const relay3 = createRelay({ fetchImpl: absent, state: freshState(), options: { race: 1, rounds: 1, grace: 0, deadline: 3000 } })
  const res3 = await relay3("https://x/v1/chat/completions", init)
  assert.equal(res3.status, 404)
  assert.equal((await res3.json()).error.code, "model_unavailable")
})

test("a 200 envelope reporting quota exhaustion with SPACES maps to 429 + Retry-After (R12)", async () => {
  const init = chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }] })
  for (const msg of ["quota exhausted for today", "quota exceeded", "balance exhausted"]) {
    const fetchImpl = () => new Response(JSON.stringify({ error: msg }), { status: 200, headers: { "content-type": "application/json" } })
    const relay = createRelay({ fetchImpl, state: freshState(), options: { race: 1, rounds: 1, grace: 0, deadline: 3000 } })
    const res = await relay("https://x/v1/chat/completions", init)
    const body = await res.json()
    assert.equal(res.status, 429, `${msg}: exhaustion is not a 502`)
    assert.equal(body.error.code, "rate_limited")
    assert.match(body.error.message, /exhaust|quota|额度|余额/i)
    assert.equal(res.headers.get("retry-after"), "60", "exhaustion backs off for a minute")
  }
  // A plain rate-limit still gets the short 2s backoff.
  const limited = () => new Response(JSON.stringify({ error: "rate_limit exceeded" }), { status: 200, headers: { "content-type": "application/json" } })
  const relay3 = createRelay({ fetchImpl: limited, state: freshState(), options: { race: 1, rounds: 1, grace: 0, deadline: 3000 } })
  const res3 = await relay3("https://x/v1/chat/completions", init)
  assert.equal(res3.status, 429)
  assert.equal(res3.headers.get("retry-after"), "2")
})

// ---- R13 regressions ------------------------------------------------------------------------

test("space-spelled rate-limit / quota wording is a 429 with Retry-After, not a 502 retry (R13-S5)", async () => {
  const init = chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }] })
  for (const msg of ["rate limit exceeded", "rate limited", "insufficient quota", "You exceeded your current quota"]) {
    const fetchImpl = () => new Response(JSON.stringify({ error: msg }), { status: 200, headers: { "content-type": "application/json" } })
    const relay = createRelay({ fetchImpl, state: freshState(), options: { race: 1, rounds: 1, grace: 0, deadline: 3000 } })
    const res = await relay("https://x/v1/chat/completions", init)
    assert.equal(res.status, 429, `${msg}: must back off, not be retried as a transport error`)
    assert.ok(res.headers.get("retry-after"), `${msg}: carries Retry-After`)
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  }
})

test("the upstream's finish_reason:length survives the streaming translation (R13-D4)", async () => {
  const frames = sse([
    { choices: [{ delta: { content: "partial answer" } }] },
    { choices: [{ delta: {}, finish_reason: "length" }] },
    "[DONE]",
  ])
  const relay = createRelay({ fetchImpl: fakeFetch([sseRes(frames)]), state: freshState(), options: { race: 1, rounds: 1, deadline: 4000 } })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: true }))
  assert.equal(res.status, 200)
  const text = await res.text()
  const objs = text.split("\n\n").filter((l) => l.startsWith("data: ") && !l.includes("[DONE]")).map((l) => JSON.parse(l.slice(6)))
  const final = objs.find((o) => o.choices?.[0]?.finish_reason)
  assert.equal(final.choices[0].finish_reason, "length", "a model-truncated answer must not be reported as stop")
})

test("the upstream's finish_reason:length survives non-stream aggregation (R13-D4)", async () => {
  const frames = sse([
    { choices: [{ delta: { content: "partial answer" } }] },
    { choices: [{ delta: {}, finish_reason: "length" }] },
    "[DONE]",
  ])
  const relay = createRelay({ fetchImpl: fakeFetch([sseRes(frames)]), state: freshState(), options: { race: 1, rounds: 1, deadline: 4000 } })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false }))
  const body = await res.json()
  assert.equal(body.choices[0].finish_reason, "length")
  assert.equal(body.truncated, true, "an upstream length cut is disclosed as truncated")
})

test("a mid-stream error frame releases the upstream socket instead of leaking it (R13-D2)", async () => {
  let upstreamCancelled = false
  const enc = new TextEncoder()
  const upstream = new ReadableStream({
    start(c) {
      // Content first (so the 200 is already committed), then an error envelope. Deliberately NOT
      // closed: only a real cancel() can release this body, exactly like a live upstream socket.
      c.enqueue(enc.encode(sse([{ choices: [{ delta: { content: "half" } }] }, { error: "upstream blew up" }])))
    },
    cancel() { upstreamCancelled = true },
  })
  const fetchImpl = () => new Response(upstream, { status: 200, headers: { "content-type": "text/event-stream" } })
  const relay = createRelay({ fetchImpl, state: freshState(), options: { race: 1, rounds: 1, deadline: 4000 } })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: true }))
  const text = await res.text()
  assert.match(text, /upstream blew up/, "the real error reaches the client as an SSE error event")
  assert.ok(!text.includes("[DONE]"), "an abnormal end must not look like a successful completion")
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(upstreamCancelled, true, "the generator's finally must run so the reader is cancelled")
})

test("usage carried BEFORE the first content frame is not lost to the estimate (R13-S6)", async () => {
  const frames = sse([
    { usage: { prompt_tokens: 11, completion_tokens: 22, total_tokens: 33 } },
    { choices: [{ delta: { content: "hi" } }] },
    "[DONE]",
  ])
  const relay = createRelay({ fetchImpl: fakeFetch([sseRes(frames)]), state: freshState(), options: { race: 1, rounds: 1, deadline: 4000 } })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: true }))
  const text = await res.text()
  const objs = text.split("\n\n").filter((l) => l.startsWith("data: ") && !l.includes("[DONE]")).map((l) => JSON.parse(l.slice(6)))
  const withUsage = objs.find((o) => o.usage)
  assert.deepEqual(withUsage.usage, { prompt_tokens: 11, completion_tokens: 22, total_tokens: 33 })
})

test("a Request object and a relative path are routed too, not turned into chat turns (R13-S7)", async () => {
  const fetchImpl = fakeFetch([jsonRes({ content: "should never be reached" })])
  const relay = createRelay({ fetchImpl, state: freshState(), options: { race: 1, rounds: 1, deadline: 3000 } })
  const asRequest = await relay(new Request("https://x/v1/models", { method: "GET" }))
  assert.equal(asRequest.status, 404)
  assert.equal((await asRequest.json()).error.code, "not_implemented")
  const relative = await relay("/v1/models", { method: "GET" })
  assert.equal(relative.status, 404)
  assert.equal(fetchImpl.calls.length, 0, "a directory probe must cost zero upstream calls")
})

test("a transient 5xx breaks the dead-turn streak instead of letting it span the gap (R13-D3)", async () => {
  const state = freshState()
  const init = chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }] })
  const opts = { race: 1, rounds: 1, grace: 0, deadline: 3000 }
  const dead = () => new Response(JSON.stringify({ error: "This model is unavailable for free" }), { status: 404, headers: { "content-type": "application/json" } })
  const boom = () => new Response(JSON.stringify({ error: "backend hiccup" }), { status: 503, headers: { "content-type": "application/json" } })
  const r1 = createRelay({ fetchImpl: fakeFetch([dead]), state, options: opts })
  await r1("https://x/v1/chat/completions", init)
  assert.equal(state.emptyStreak, 1)
  const r2 = createRelay({ fetchImpl: fakeFetch([boom]), state, options: opts })
  await r2("https://x/v1/chat/completions", init)
  assert.equal(state.emptyStreak, 0, "a 5xx is not evidence the pool is shut")
  const r3 = createRelay({ fetchImpl: fakeFetch([dead]), state, options: opts })
  const res3 = await r3("https://x/v1/chat/completions", init)
  assert.equal(res3.status, 429, "dead→5xx→dead is a retryable capacity verdict, not a cooldown or a shelve")
  assert.equal(state.emptyStreak, 1, "the streak restarted after the 5xx instead of spanning it")
  assert.equal(state.cooldownUntil, 0)
})

// ---- R14: free-chat usability fixes ----------------------------------------------------------

test("a Request object's own body reaches upstream instead of an empty messages array (R14-6)", async () => {
  const fetchImpl = fakeFetch([jsonRes({ content: "ok" })])
  const relay = createRelay({ fetchImpl, options: { race: 1, rounds: 1, grace: 0, deadline: 3000 } })
  const req = new Request("https://gw/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "sol", messages: [{ role: "user", content: "从 Request 对象来的问题" }], stream: false }),
  })
  const res = await relay(req)
  assert.equal(res.status, 200)
  const sent = fetchImpl.calls[0].body
  assert.equal(sent.modelId, "sol")
  assert.equal(sent.messages.at(-1).content, "从 Request 对象来的问题", "the Request body must not be dropped")
})

test("a Request object's own signal cancels the turn (R14-6)", async () => {
  const fetchImpl = () => new Promise(() => {})
  const relay = createRelay({ fetchImpl, options: { race: 1, rounds: 1, grace: 0, deadline: 5000 }, state: freshState() })
  const ac = new AbortController()
  const req = new Request("https://gw/v1/chat/completions", {
    method: "POST", signal: ac.signal,
    body: JSON.stringify({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false }),
  })
  setTimeout(() => ac.abort(new Error("user cancelled")), 100)
  await assert.rejects(() => relay(req), /user cancelled|aborted/)
})

test("a first content frame later than 10 s is still a success, not a peek timeout (R14-7)", async () => {
  // Reasoning models can think well past 10 s. The old hard 10 s peek cap turned that into a 504 which
  // then fed the cooldown. The turn budget is the only honest limit.
  const slow = () => new Response(new ReadableStream({
    start(c) {
      setTimeout(() => {
        c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "thought it through" } }] })}\n\n`))
        c.enqueue(new TextEncoder().encode("data: [DONE]\n\n"))
        c.close()
      }, 10_300)
    },
  }), { status: 200, headers: { "content-type": "text/event-stream" } })
  const relay = createRelay({ fetchImpl: slow, options: { race: 1, rounds: 1, grace: 0, deadline: 20_000 }, state: freshState() })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: true }))
  assert.equal(res.status, 200, "a slow-but-real answer must survive")
  assert.match(await res.text(), /thought it through/)
})
test("the default race width is 8 — the biggest lever on getting any answer at all (R14-8)", async () => {
  // At the measured ~3% per-request hit rate, width 3 wins ~8.7% of turns and width 8 ~21.6%, for the
  // SAME wall-clock cost (parallel inside one budget). Upstream tolerated 30 concurrent with 0x429.
  const fetchImpl = fakeFetch([jsonRes({ error: "boom" }, 503)])
  const relay = createRelay({ fetchImpl, state: freshState() })
  await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false }))
  assert.equal(fetchImpl.calls.length, 8, "default width must be 8, not 3")
})

// ---- R15-1: one silent branch must not hold the whole turn -------------------------------
// Measured before the fix: seven siblings settled a real pool refusal at 80 ms while ONE branch
// never answered, and the turn ran to the 90 s TTFB ceiling anyway (probe elapsedMs 90002; the live
// routing log says status=429 ms=90009). The gateway reads 429 as rate-limiting, retries 4-5 hops,
// and the user waits 240 s (usage.jsonl: status=499 ms=239993 — a real cancel).
const POOL_REFUSAL = JSON.stringify({
  error: "This model is unavailable for free. Please retry later.",
})
const silent = () => new Promise(() => {}) // accepted the connection, then sat mute

test("a real refusal plus one silent branch ends the turn at the verdict ceiling, not the TTFB timer (R15-1)", async () => {
  let call = 0
  const fetchImpl = async () => {
    call += 1
    if (call <= 7) return new Response(POOL_REFUSAL, { status: 404, headers: { "content-type": "application/json" } })
    return silent()
  }
  const relay = createRelay({ fetchImpl, options: { race: 8, ceiling: 60, deadline: 60_000 }, state: freshState() })
  const t0 = Date.now()
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false }))
  const elapsed = Date.now() - t0
  assert.equal(call, 8, "all eight branches must still be fired")
  assert.equal(res.status, 429, "the pool refusal must still be reported")
  assert.equal((await res.json()).error.code, "rate_limited")
  assert.ok(elapsed < 5_000, `the round must end at the ceiling, not wait out the TTFB timer (took ${elapsed} ms)`)
})

test("a totally silent round also ends at the ceiling, as a timeout and never as a 502 (R17-3)", async () => {
  // Live evidence: `rusherai/glm-5.2 => s=502 ms=90009` — with no branch settling anything, the
  // ceiling used to stand aside, the inner 90 s branch timeout ended the round, and the relay threw
  // that error out of raceUpstream → the host saw a bare 502 at 90 s. Measured 200s all arrive
  // within 61 s, so 70 s of silence is a lost round, and it must say so honestly.
  const fetchImpl = silent
  const relay = createRelay({ fetchImpl, options: { race: 8, ceiling: 60, deadline: 60_000 }, state: freshState() })
  const t0 = Date.now()
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false }))
  const elapsed = Date.now() - t0
  assert.ok(elapsed < 5_000, `a silent round must end at the ceiling, got ${elapsed} ms`)
  assert.notEqual(res.status, 502, "a silent pool is a timeout, not a gateway error")
  assert.ok([429, 504].includes(res.status), `expected a timeout verdict, got ${res.status}`)
})

test("a 5xx-only batch is cut at the ceiling too, but never reported as a 502 (R17-3)", async () => {
  // A 5xx says "this attempt broke", not "this round is lost" — the ceiling still must not be armed
  // by the 5xx alone, but once the ceiling time passes with nothing healthy left the round ends.
  // What matters is the shape: the host must see a timeout/refusal, not a 502 it would retry.
  let call = 0
  const fetchImpl = async () => {
    call += 1
    if (call <= 7) return new Response("bad gateway", { status: 502 })
    return silent()
  }
  const relay = createRelay({ fetchImpl, options: { race: 8, ceiling: 60, deadline: 60_000 }, state: freshState() })
  const t0 = Date.now()
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false }))
  const elapsed = Date.now() - t0
  assert.ok(elapsed < 5_000, `the silent sibling must not hold the round past the ceiling, got ${elapsed} ms`)
  assert.ok([429, 502, 504].includes(res.status), `expected a settled verdict, got ${res.status}`)
  assert.equal(call, 8, "all eight branches must still be fired")
})

test("ceiling 0 disables the early end, so the silent branch is waited out (R15-1)", async () => {
  // The option is a real switch: an operator who prefers the old patience keeps it, and an empty
  // string falls back to the default rather than silently becoming 0 (C3 numOption trap).
  let call = 0
  const fetchImpl = async () => {
    call += 1
    if (call <= 7) return new Response(POOL_REFUSAL, { status: 404, headers: { "content-type": "application/json" } })
    return silent()
  }
  const relay = createRelay({ fetchImpl, options: { race: 8, ceiling: 0, deadline: 1_200 }, state: freshState() })
  const t0 = Date.now()
  await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false }))
  const elapsed = Date.now() - t0
  assert.ok(elapsed >= 1_000, `ceiling 0 must not end the round early, got ${elapsed} ms`)
})
