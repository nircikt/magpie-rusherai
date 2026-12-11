// Chat relay: OpenAI chat.completions  ->  worker /api/chat  ->  OpenAI SSE or JSON.
//
// Why a translator and not a passthrough: the worker speaks its own dialect
// ({messages, modelId, thinking, deepSearch, stream}) and answers either
//   * JSON  {content:"…"}                        (stream:false)
//   * SSE   data: {"choices":[{"delta":{…}}]}     (stream:true)
// so every byte is rebuilt into the OpenAI shape magpie/agents expect. Reading the response
// before handing it over is what lets a 200-with-error-envelope be reported as an error
// instead of being swallowed as assistant text (the A1 disaster in the skill notes).
//
// Retry policy: only when the attempt produced NO usable bytes and the status is 5xx.
// A POST that already streamed tokens is never replayed (double work, duplicate answers).
import { asApiError, errorResponseOf, ApiError } from "./errors.mjs"
import { CHAT_ENDPOINT, DEFAULT_MODEL, isKnownModel, SITE_ORIGIN, WORKER_ORIGIN } from "./provider.mjs"

const TTFB_TIMEOUT_MS = 60_000     // free pool can queue a long time before the first byte
const IDLE_TIMEOUT_MS = 120_000    // max gap between two real data frames
const RETRY_DELAY_MS = 600
const MAX_ATTEMPTS = 2

export const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36"

function bodyToText(body) {
  if (body == null) return ""
  if (typeof body === "string") return body
  if (body instanceof Uint8Array) return new TextDecoder().decode(body)
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body))
  if (ArrayBuffer.isView(body)) return new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength))
  return ""
}

export function parseRequestBody(body) {
  const text = bodyToText(body)
  if (!text) return {}
  try { return JSON.parse(text) } catch { return {} }
}

// OpenAI content can be a string or an array of parts; the worker takes strings only.
export function normalizeContent(content) {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part
        if (part?.type === "text") return part.text ?? ""
        if (typeof part?.text === "string") return part.text
        return ""
      })
      .filter(Boolean)
      .join("\n")
  }
  if (content == null) return ""
  return String(content)
}

export function toUpstreamMessages(messages, { systemPrefix = "" } = {}) {
  const list = Array.isArray(messages) ? messages : []
  const out = list
    .filter((m) => m && typeof m === "object")
    .map((m) => {
      // The worker only knows user/assistant/system; tool/function rows would confuse it.
      const role = m.role === "assistant" ? "assistant" : m.role === "system" ? "system" : "user"
      return { role, content: normalizeContent(m.content) }
    })
    .filter((m) => m.content.length > 0)
  if (systemPrefix) out.unshift({ role: "system", content: systemPrefix })
  return out
}

export function buildUpstreamBody({ model, messages, stream, thinking, deepSearch, systemPrefix }) {
  const modelId = isKnownModel(model) ? String(model) : DEFAULT_MODEL
  return {
    modelId,
    messages: toUpstreamMessages(messages, { systemPrefix }),
    thinking: thinking === true,
    deepSearch: deepSearch === true,
    stream: stream !== false,
  }
}

// Pull assistant text out of any envelope the worker (or an OpenAI-ish proxy) may send.
export function extractText(obj) {
  if (!obj || typeof obj !== "object") return ""
  const choice = obj.choices?.[0]
  const candidates = [
    choice?.delta?.content,
    choice?.message?.content,
    choice?.text,
    obj.delta?.content,
    obj.message?.content,
    obj.content,
    obj.text,
    obj.response,
    obj.output_text,
  ]
  for (const c of candidates) {
    if (typeof c === "string" && c) return c
  }
  if (Array.isArray(obj.content)) return normalizeContent(obj.content)
  return ""
}

export function extractUsage(obj) {
  const u = obj?.usage
  if (!u || typeof u !== "object") return null
  const prompt = Number(u.prompt_tokens ?? u.input_tokens ?? 0)
  const completion = Number(u.completion_tokens ?? u.output_tokens ?? 0)
  if (!prompt && !completion) return null
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
}

const sseChunk = (obj) => `data: ${JSON.stringify(obj)}\n\n`

function completionChunk(model, delta) {
  return { id: `chatcmpl-rusherai-${Date.now().toString(36)}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta, finish_reason: null }] }
}

// ---- upstream call ------------------------------------------------------------------------

async function callUpstream({ fetchImpl, upstreamBody, signal, extraHeaders }) {
  const outer = signal
  const ctrl = new AbortController()
  const onAbort = () => ctrl.abort(outer?.reason)
  if (outer?.aborted) ctrl.abort(outer.reason)
  else outer?.addEventListener("abort", onAbort, { once: true })

  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      ctrl.abort(new Error("upstream TTFB timeout"))
      reject(new Error("upstream TTFB timeout"))
    }, TTFB_TIMEOUT_MS)
  })
  try {
    const res = await Promise.race([
      fetchImpl(CHAT_ENDPOINT, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: SITE_ORIGIN,
          referer: "https://rusherai.com/",
          "user-agent": USER_AGENT,
          ...extraHeaders,
        },
        body: JSON.stringify(upstreamBody),
        signal: ctrl.signal,
      }),
      timeout,
    ])
    return res
  } finally {
    clearTimeout(timer)
    outer?.removeEventListener("abort", onAbort)
  }
}

// ---- response translation ----------------------------------------------------------------

async function* sseEvents(res, signal) {
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let lastData = Date.now()
  while (true) {
    if (signal?.aborted) { await reader.cancel().catch(() => {}); return }
    if (Date.now() - lastData > IDLE_TIMEOUT_MS) throw new Error("upstream idle timeout")
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split("\n")
    buffer = lines.pop() ?? ""
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith(":")) continue
      if (!trimmed.startsWith("data:")) continue
      const payload = trimmed.slice(5).trim()
      if (!payload || payload === "[DONE]") continue
      lastData = Date.now()
      yield payload
    }
  }
  const tail = buffer.trim()
  if (tail.startsWith("data:")) {
    const payload = tail.slice(5).trim()
    if (payload && payload !== "[DONE]") yield payload
  }
}

export function createRelay({ fetchImpl, options = {} }) {
  return async function relay(input, init) {
    const req = parseRequestBody(init?.body)
    const model = isKnownModel(req.model) ? req.model : DEFAULT_MODEL
    const wantStream = req.stream !== false
    const thinking = options.thinking === true || req.thinking === true || req.rush_thinking === true
    const deepSearch = options.deepSearch === true || req.deepSearch === true || req.rush_deep_search === true
    const upstreamBody = buildUpstreamBody({
      model, messages: req.messages, stream: true, thinking, deepSearch,
      systemPrefix: typeof options.systemPrefix === "string" ? options.systemPrefix : "",
    })

    let res
    let lastError
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        res = await callUpstream({ fetchImpl, upstreamBody, signal: init?.signal })
      } catch (error) {
        lastError = error
        if (init?.signal?.aborted || attempt === MAX_ATTEMPTS) throw error
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS))
        continue
      }
      if (res.ok) break
      const text = await res.text().catch(() => "")
      let payload
      try { payload = JSON.parse(text) } catch { payload = { error: text } }
      const apiError = asApiError(res.status, payload)
      // 5xx only, and only when nothing was generated — a retry cannot invent a missing model.
      if (res.status >= 500 && attempt < MAX_ATTEMPTS) { lastError = apiError; await new Promise((r) => setTimeout(r, RETRY_DELAY_MS)); continue }
      return errorResponseOf(apiError)
    }
    if (!res) return errorResponseOf(lastError instanceof ApiError ? lastError : new ApiError(502, "upstream_error", String(lastError?.message ?? "上游无响应")))

    const contentType = (res.headers.get("content-type") ?? "").toLowerCase()
    const id = `chatcmpl-rusherai-${Date.now().toString(36)}`
    const created = Math.floor(Date.now() / 1000)

    // Non-SSE upstream (stream:false → worker answers {"content":…}): aggregate or synthesize.
    if (!contentType.includes("text/event-stream")) {
      const text = await res.text().catch(() => "")
      let payload
      try { payload = JSON.parse(text) } catch { payload = { content: text } }
      const content = extractText(payload) || (typeof payload?.content === "string" ? payload.content : "")
      if (!content) {
        const err = asApiError(200, payload)
        if (err.code === "invalid_request" && !payload?.error && !payload?.code) {
          // genuinely empty answer — say so instead of returning silence
          return errorResponseOf(new ApiError(502, "upstream_error", "上游返回空内容"))
        }
        return errorResponseOf(err)
      }
      const usage = extractUsage(payload) ?? estimateUsage(upstreamBody.messages, content)
      if (!wantStream) return openAiJson({ id, model, content, usage, created })
      return syntheticStream({ id, model, content, usage, created })
    }

    if (!wantStream) {
      let content = ""
      let usage = null
      for await (const payload of sseEvents(res, init?.signal)) {
        let obj
        try { obj = JSON.parse(payload) } catch { continue }
        usage = extractUsage(obj) ?? usage
        content += extractText(obj)
      }
      if (!content) return errorResponseOf(new ApiError(502, "upstream_error", "上游流为空"))
      return openAiJson({ id, model, content, usage: usage ?? estimateUsage(upstreamBody.messages, content), created })
    }

    // Streaming: rebuild the SSE in the OpenAI dialect chunk by chunk.
    const stream = new ReadableStream({
      async start(controller) {
        const enc = new TextEncoder()
        let usage = null
        let produced = false
        try {
          controller.enqueue(enc.encode(sseChunk(completionChunk(model, { role: "assistant" }))))
          for await (const payload of sseEvents(res, init?.signal)) {
            let obj
            try { obj = JSON.parse(payload) } catch { continue }
            usage = extractUsage(obj) ?? usage
            const text = extractText(obj)
            if (!text) {
              const errText = typeof obj?.error === "string" ? obj.error : obj?.error?.message
              if (errText) throw new ApiError(asApiError(400, obj).status, asApiError(400, obj).code, errText)
              continue
            }
            produced = true
            controller.enqueue(enc.encode(sseChunk(completionChunk(model, { content: text }))))
          }
          if (!produced) throw new ApiError(502, "upstream_error", "上游流没有返回任何内容")
          const finalUsage = usage ?? estimateUsage(upstreamBody.messages, "")
          controller.enqueue(enc.encode(sseChunk({
            id, object: "chat.completion.chunk", created, model,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            ...(finalUsage ? { usage: finalUsage } : {}),
          })))
          controller.enqueue(enc.encode("data: [DONE]\n\n"))
          controller.close()
        } catch (error) {
          // Headers are already sent, so the only honest signal left is an SSE error event.
          const message = String(error?.message ?? error)
          try {
            controller.enqueue(enc.encode(sseChunk({ error: { message, type: "api_error", code: error?.code ?? "upstream_error" } })))
            controller.enqueue(enc.encode("data: [DONE]\n\n"))
          } catch { /* stream already cancelled */ }
          try { controller.close() } catch { /* ignore */ }
        }
      },
      cancel() { res.body?.cancel?.().catch?.(() => {}) },
    })
    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      },
    })
  }
}

export function estimateUsage(messages, content) {
  const chars = (Array.isArray(messages) ? messages : []).reduce((n, m) => n + String(m?.content ?? "").length, 0) + String(content ?? "").length
  const prompt = Math.ceil(chars * 0.25 / 2)
  const completion = Math.ceil(String(content ?? "").length * 0.25)
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
}

function openAiJson({ id, model, content, usage, created }) {
  return new Response(JSON.stringify({
    id, object: "chat.completion", created, model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage,
  }), { status: 200, headers: { "content-type": "application/json" } })
}

function syntheticStream({ id, model, content, usage, created }) {
  const body = [
    sseChunk(completionChunk(model, { role: "assistant" })),
    sseChunk(completionChunk(model, { content })),
    sseChunk({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], ...(usage ? { usage } : {}) }),
    "data: [DONE]\n\n",
  ].join("")
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } })
}
