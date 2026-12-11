import test from "node:test"
import assert from "node:assert/strict"
import { createRelay, extractText, extractUsage, buildUpstreamBody, normalizeContent, toUpstreamMessages } from "../src/relay.mjs"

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

test("upstream model-level 404 maps to 404 model_unavailable, not an account error", async () => {
  const fetchImpl = fakeFetch([jsonRes({ error: "This model is unavailable for free. The paid version is available now - use this slug instead: foo/bar" }, 404)])
  const relay = createRelay({ fetchImpl })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "claude-opus-5.5", messages: [{ role: "user", content: "hi" }] }))
  assert.equal(res.status, 404)
  const json = await res.json()
  assert.equal(json.error.code, "model_unavailable")
})

test("429 keeps retry-after so the host can fail over", async () => {
  const fetchImpl = fakeFetch([jsonRes({ error: "rate_limit exceeded" }, 429)])
  const relay = createRelay({ fetchImpl })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }] }))
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "2")
})

test("5xx burns the single race round (3 identical requests) and surfaces the 502", async () => {
  const fetchImpl = fakeFetch([jsonRes({ error: "boom" }, 503)])
  const relay = createRelay({ fetchImpl })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }] }))
  assert.equal(fetchImpl.calls.length, 3)
  assert.equal(res.status, 502)
})

test("a turn that outlives its budget answers with the last real refusal, not 'no answer'", async () => {
  const refusal = "This model is unavailable for free. The paid version is available now - use this slug instead: foo/bar"
  // Hangs like a real socket: only the relay's own deadline abort ends it.
  const hangForever = (init) => new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))))
  let hang = false
  const fetchImpl = async (url, init) => (hang ? hangForever(init) : jsonRes({ error: refusal }, 404)())
  const relay = createRelay({ fetchImpl, options: { deadline: 1000 } })
  const init = chatInit({ model: "gpt-6-astra", messages: [{ role: "user", content: "hi" }] })
  assert.equal((await relay("https://x/v1/chat/completions", init)).status, 404)
  hang = true
  const res = await relay("https://x/v1/chat/completions", init)
  assert.equal(res.status, 404)
  const message = (await res.json()).error.message
  assert.match(message, /上游没有应答/)
  assert.match(message, /unavailable for free/)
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
    jsonRes({ error: "This model is unavailable for free. The paid version is available now - use this slug instead: foo/bar" }, 404),
    jsonRes({ error: "This model is unavailable for free. The paid version is available now - use this slug instead: foo/bar" }, 404),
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

test("a shut pool cools down: two empty turns, then one request per turn", async () => {
  let calls = 0
  const fetchImpl = async () => { calls++; return jsonRes({ error: "This model is unavailable for free. use this slug instead: a/b" }, 404)() }
  const relay = createRelay({ fetchImpl })
  const init = chatInit({ model: "gpt-6-astra", messages: [{ role: "user", content: "hi" }] })
  assert.equal((await relay("https://x/v1/chat/completions", init)).status, 404)
  assert.equal(calls, 3)
  assert.equal((await relay("https://x/v1/chat/completions", init)).status, 404)
  assert.equal(calls, 6)
  assert.equal((await relay("https://x/v1/chat/completions", init)).status, 404)
  assert.equal(calls, 7)   // cooling: one request, no race, fast fail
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

test("empty upstream body becomes an explicit 502 instead of silent text", async () => {
  const fetchImpl = fakeFetch([jsonRes({ content: "" })])
  const relay = createRelay({ fetchImpl })
  const res = await relay("https://x/v1/chat/completions", chatInit({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false }))
  assert.equal(res.status, 502)
})
