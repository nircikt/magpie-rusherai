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
// Retry policy (measured, not guessed): the free pool routes stochastically — the same request
// answers 404 "unavailable for free" ~97% of the time and 200 ~3%, with a 200 sometimes in 4 s
// and a 404 only after 14-61 s. So one request in flight is a wasted turn: `raceUpstream` fires
// a small identical batch and keeps the first 200, aborting the rest. Nothing is replayed after
// bytes reached the client (that would duplicate an answer), and no answer is ever invented.
import { asApiError, errorResponseOf, ApiError, CODES } from "./errors.mjs"
import { CHAT_ENDPOINT, DEFAULT_MODEL, isKnownModel, SITE_ORIGIN, WORKER_ORIGIN } from "./provider.mjs"
import { readFileSync, writeFileSync, renameSync, readdirSync, unlinkSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const TTFB_TIMEOUT_MS = 90_000     // a 200 has been measured at 61 s; never judge before 90 s
const IDLE_TIMEOUT_MS = 120_000    // max gap between two real data frames
const RETRY_DELAY_MS = 600
// R14-8: width is the biggest single lever on "can I get an answer at all". At the measured ~3%
// per-request hit rate, 3 hedged requests win ~8.7% of turns while 8 win ~21.6% — SAME wall-clock
// cost, because they run in parallel inside the one 50 s budget. Upstream was measured tolerating
// 30 concurrent identical requests with zero 429 (PROBE D3), so 8 is comfortably inside its limit.
// Monte-Carlo on the measured distribution (12 h x 40 runs): 6.27 -> 16.01 successful answers/hour.
const RACE_WIDTH = 8               // identical requests per round
const RACE_ROUNDS = 1              // the budget below leaves no room for a second round
// R14-1: the cooldown used to be 5 minutes after just TWO empty turns. With the measured per-request
// hit rate ~3% (README §1), a 3-wide round misses ~91% of the time, so two consecutive misses happen
// ~83% of the time EVEN WHEN THE POOL IS OPEN. The plugin therefore spent most wall-clock time serving
// instant 429s with ZERO upstream probing — it could not even observe recovery, and a genuinely open
// pool looked permanently dead. Two misses are the EXPECTED outcome of a 3% pool, not shutdown evidence.
// Now: require a longer run of misses, and keep the pause short so recovery is picked up quickly.
const EMPTY_STREAK_LIMIT = 6       // ~18 refusals at width 3 before we call the pool shut
const COOLDOWN_MS = 45_000         // short pause: bounds gateway amplification, still probes recovery
// R14-2: upstream Retry-After was adopted verbatim (3600 seen in the wild), so ONE transient upstream
// 429 rested the account for an hour. Cap it: our own verdict must never rest longer than the cooldown.
const MAX_RETRY_AFTER_S = 60
// A 200 is a fast-path hit (~4 s measured); a 404 takes 14-61 s. So once the first refusal
// arrives, other in-flight requests get only this much grace to produce a 200 before they are
// aborted and the real refusal is returned. Keeps the "one 200 in the batch wins" property
// while cutting a fully-refused turn from ~50 s to ~first-404 + grace.
const EARLY_EXIT_GRACE_MS = 3_000
// R15-1: a SINGLE stuck branch used to hold the whole turn to the 90 s TTFB ceiling even after
// seven siblings had already returned the pool's real refusal. Measured both ways:
//   probe  (7x real 404 at 80 ms + 1 silent sibling) -> elapsedMs 90002
//   live   routing log                               -> status=429 ms=90009
// The grace window could not save it either: it only arms once EVERY attempt has settled, so one
// silent socket disabled it entirely. The cost lands on the user, because the gateway reads the
// 429 as rate-limiting and retries (`again=2000`), so four to five hops later the turn is 240 s
// long: usage.jsonl has `status=499 ms=239993` — a real user cancelling mid-flight.
// A 200 has never been measured past 61 s (see DEADLINE_MS below), so once a REAL refusal is on
// record and the turn is older than this ceiling, a branch still silent cannot be the winning 200:
// it is a dead socket. End the round there instead of waiting out the TTFB timer.
const VERDICT_CEILING_MS = 70_000  // measured 200 ceiling 61 s + 9 s margin
// R14-9: this used to be 50 s, which COLLIDED with the gateway's own default 1m patience: the gateway
// judged 504 at ms=50003/50007 (routing log) at the exact moment our budget expired, so our structured
// diagnosis never reached the caller and the turn was recorded as a bare timeout. Worse, upstream TTFB
// has been MEASURED at 61 s for a 200 — a 50 s budget aborted answers that were about to arrive.
// The budget must sit BELOW the provider's first-token window (set to 110 s) and ABOVE the measured
// worst-case TTFB, so we always answer first with a real verdict instead of being cut off mid-flight.
const DEADLINE_MS = 105_000
const REFUSAL_TTL_MS = 10 * 60_000 // how long an observed upstream refusal stays quotable
const CODES_TIMEOUT = "upstream_timeout"
const CODES_MODEL_UNAVAILABLE = CODES.modelUnavailable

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
  // R8-4 (O4): only finite numbers count. `Number("abc")` is NaN, and JSON.stringify turns NaN into
  // null — a partly-broken usage object would then emit {"prompt_tokens":null} to the client.
  // R9-3: a side that is missing/invalid (null) is NOT the same as a genuine 0. Returning null for
  // `{prompt_tokens:0,completion_tokens:0}` would hide a real zero from the caller and force the
  // estimate fallback. Keep both sides as numbers when at least one is genuinely present.
  const num = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : null }
  const prompt = num(u.prompt_tokens ?? u.input_tokens)
  const completion = num(u.completion_tokens ?? u.output_tokens)
  // Both sides absent/invalid → no usage info at all. A present usage object with any real number
  // (even 0) is truthful data and must be returned as-is.
  if (prompt === null && completion === null) return null
  const promptTokens = prompt ?? 0
  const completionTokens = completion ?? 0
  return { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens }
}

const sseChunk = (obj) => `data: ${JSON.stringify(obj)}\n\n`

function completionChunk(model, delta, id, created) {
  return { id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: null }] }
}

// ---- upstream call ------------------------------------------------------------------------

// One round of identical requests; the first 200 wins and every loser is aborted. A refusal is
// slow upstream (14-61 s) while a hit is fast (~4 s), so the first concrete failure starts a
// short grace window: if no sibling produces a 200 in time, all in-flight requests are aborted
// and the real refusal is returned instead of waiting out the whole 50 s budget. Nothing is
// replayed after bytes reached the client, and no answer is ever invented.
async function raceUpstream({ fetchImpl, upstreamBody, signal, extraHeaders, width = RACE_WIDTH, budgetMs = 0, graceMs = 0, ceilingMs = VERDICT_CEILING_MS }) {
  const controllers = []
  const unlinks = []
  const settledResults = []
  let winner = null
  let winnerCtrl = null
  let deadlineHit = false
  let ceilingHit = false
  let releaseFirst, releaseWinner, releaseDeadline, graceTimer, deadlineTimer, ceilingTimer
  const firstFailure = new Promise((r) => { releaseFirst = r })
  const winnerSignal = new Promise((r) => { releaseWinner = r })
  const deadlineSignal = new Promise((r) => { releaseDeadline = r })

  if (budgetMs > 0) {
    deadlineTimer = setTimeout(() => {
      deadlineHit = true
      for (const ac of controllers) if (!ac.signal.aborted) ac.abort(new Error("upstream budget spent"))
      releaseFirst()
      releaseDeadline()
    }, budgetMs)
    // R15-1: end the round as soon as a REAL refusal is on record and the measured 200 ceiling has
    // passed. Only non-5xx verdicts count: a transient 5xx says nothing about this round.
    if (ceilingMs > 0) {
      ceilingTimer = setTimeout(() => {
        if (winner) return
        ceilingHit = true
        const hasVerdict = settledResults.some((f) => f.status > 0 && f.status < 500)
        // R17-3: a round with NO verdict at all is ended here too. Measured 200s arrive within 61 s,
        // so 70 s of total silence is not a slow success — without this the inner 90 s branch timeout
        // was the only thing that ended the turn and the relay then reported a 502 at 90 s
        // (live: `rusherai/glm-5.2 => s=502 ms=90009`) instead of an honest pool timeout.
        for (const ac of controllers) {
          if (ac.signal.aborted) continue
          ac.abort(new Error(hasVerdict ? "verdict reached; silent branches abandoned" : "free pool stayed silent past the ceiling"))
        }
        releaseFirst()
        releaseDeadline()
      }, Math.min(ceilingMs, budgetMs))
    }
  }

  const open = () => {
    const ac = new AbortController()
    const onAbort = () => ac.abort(signal?.reason)
    if (signal?.aborted) ac.abort(signal.reason)
    else signal?.addEventListener("abort", onAbort, { once: true })
    unlinks.push(() => signal?.removeEventListener("abort", onAbort))
    controllers.push(ac)
    return ac
  }

  const abortLosers = (exceptCtrl) => {
    for (const other of controllers) if (other !== exceptCtrl && !other.signal.aborted) other.abort(new Error("another attempt settled first"))
  }

  const attempt = async () => {
    const ac = open()
    try {
      const res = await callUpstream({ fetchImpl, upstreamBody, signal: ac.signal, extraHeaders, budgetMs })
      if (res.ok) {
        if (!winner) {
          winner = res
          winnerCtrl = ac
          abortLosers(ac)
          releaseWinner()
          releaseFirst()
          return null
        }
        await res.body?.cancel().catch(() => {})
        return null
      }
      const text = await res.text().catch(() => "")
      const out = { status: res.status, text, retryAfter: res.headers.get("retry-after") }
      settledResults.push(out)
      // R14-4: grace used to start on the FIRST 404 and abort every sibling 3 s later. Measured
      // latencies make that actively harmful: a 404 lands at 14–62 s while a 200 can land at 37–48 s,
      // i.e. INSIDE the 50 s budget. Aborting siblings at first-404+3 s turned winnable turns into
      // refusals and then fed the cooldown. Grace now only starts once EVERY attempt has settled
      // without a 200 — at that point nothing healthy is left to kill, and it merely bounds the wait
      // for a host fetchImpl that swallows AbortSignal.
      if (settledResults.length >= Math.max(1, width)) releaseFirst()
      return out
    } catch (error) {
      const out = { status: 0, error }
      settledResults.push(out)
      // A transport failure (status 0) does NOT start the grace window on its own: a fast connection
      // reset must not prematurely abort a healthy sibling whose 200 lands ~4 s in (P2-15).
      if (settledResults.length >= Math.max(1, width)) releaseFirst()
      return out
    }
  }

  const attempts = Array.from({ length: Math.max(1, width) }, attempt)
  const allDone = Promise.all(attempts)
  const graceSignal = graceMs > 0
    ? firstFailure.then(() => new Promise((r) => { graceTimer = setTimeout(r, graceMs) }))
    : new Promise(() => {}) // never resolves when early-exit is off
  try {
    // Race the four ways a round can end. Crucially we do NOT await Promise.all afterwards:
    // a host fetchImpl that swallows AbortSignal would keep it pending until the inner 90 s
    // timeout, blowing the host probe window. Whichever signal fires first ends the round;
    // abandoned attempts are released by abort + the budget-capped inner timeout, async.
    await Promise.race([allDone, winnerSignal, deadlineSignal, graceSignal])
    if (!winner && !deadlineHit) abortLosers(null)
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer)
    if (ceilingTimer) clearTimeout(ceilingTimer)
    if (graceTimer) clearTimeout(graceTimer)
    for (const unlink of unlinks) unlink()
  }
  if (winner) return { res: winner, ctrl: winnerCtrl }
  // A2: a real refusal that settled inside the budget must not be discarded just because the
  // deadline also fired (e.g. a 404 at deadline-2 s while grace is still pending). Returning it lets
  // the relay persist lastRefusal / advance the cooldown streak and quote the real verdict instead
  // of a bare "no answer" timeout. Only when NOTHING real settled is it a genuine timeout.
  const withStatus = settledResults.filter((f) => f.status)
  // R7-4: a specific actionable verdict (429/403/…) outranks the stochastic 404, but a transient 5xx
  // must NOT mask a settled pool-level 404 — that would discard the shutdown evidence (lastRefusal +
  // cooldown streak) during CF jitter. Prefer non-404 non-5xx, then a real 404, then anything left.
  const chosen = withStatus.find((f) => f.status !== 404 && f.status < 500) ?? withStatus.find((f) => f.status === 404) ?? withStatus[0]
  if (chosen) return { status: chosen.status, text: chosen.text, retryAfter: chosen.retryAfter }
  // R17-3: nothing settled with a status. Distinguish "nobody answered in time" from a real transport
  // failure: the first is a TIMEOUT (504/429 with the pool verdict), the second a 502. Collapsing the
  // timeout into `throw settledResults[0].error` reported a bare 502 at 90 s for a silent pool.
  const timeoutLike = (e) => {
    const name = String(e?.name ?? "")
    const msg = String(e?.message ?? "")
    return name === "TimeoutError" || name === "AbortError" || /TTFB timeout|budget spent|past the ceiling|silent branches abandoned|timed?\s?out/i.test(msg)
  }
  const allTimedOut = settledResults.length > 0 && settledResults.every((f) => f.status === 0 && timeoutLike(f.error))
  // `ceilingHit` with an EMPTY settled list is the silent-pool case: the fetchImpl had not settled a
  // single branch when the ceiling ended the round, so there is nothing to quote and nothing to throw.
  if (deadlineHit || ceilingHit || allTimedOut) return { status: 0, timeout: true }
  throw settledResults[0]?.error ?? new Error("upstream unreachable")
}

async function callUpstream({ fetchImpl, upstreamBody, signal, extraHeaders, budgetMs = 0 }) {
  const outer = signal
  const ctrl = new AbortController()
  const onAbort = () => ctrl.abort(outer?.reason)
  if (outer?.aborted) ctrl.abort(outer.reason)
  else outer?.addEventListener("abort", onAbort, { once: true })

  // Cap the inner timeout by the round budget so a fetchImpl that ignores AbortSignal still
  // settles inside the host probe window instead of running the full 90 s TTFB grace.
  const cap = budgetMs > 0 ? Math.min(TTFB_TIMEOUT_MS, budgetMs) : TTFB_TIMEOUT_MS
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      ctrl.abort(new Error("upstream TTFB timeout"))
      reject(new Error("upstream TTFB timeout"))
    }, cap)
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

export async function* sseEvents(res, signal) {
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let lastByte = Date.now()
  let lastData = Date.now()
  // A blocked read() never returns, so a check placed before it cannot fire. Race each read
  // against two deadlines: no bytes at all (socket dead) and no real `data:` frame (keepalive
  // bytes deliberately do NOT renew this one — C4). Whichever is earlier wins; abort releases
  // the reader.
  let abortReject
  const aborted = new Promise((_, reject) => { abortReject = reject })
  const onAbort = () => {
    // R7-2: reject FIRST, then cancel. Web Streams cancel() synchronously resolves a pending read()
    // to {done:true}; if cancel ran first, its microtask would win Promise.race and the abort would be
    // swallowed as a normal EOF — a cancelled stream then reported as a successful "stop" (false
    // positive, full usage billed). Rejecting first makes the aborted rejection win the race.
    abortReject?.(signal?.reason ?? new Error("aborted"))
    reader.cancel?.().catch?.(() => {})
  }
  if (signal?.aborted) onAbort()
  else signal?.addEventListener("abort", onAbort, { once: true })
  try {
    while (true) {
      const waitMs = Math.max(0, Math.min(lastByte, lastData) + IDLE_TIMEOUT_MS - Date.now())
      let idleTimer
      const idle = new Promise((_, reject) => {
        idleTimer = setTimeout(() => reject(new Error("upstream idle timeout")), waitMs)
      })
      let readResult
      try {
        readResult = await Promise.race([reader.read(), idle, aborted])
      } finally {
        clearTimeout(idleTimer)
      }
      const { value, done } = readResult
      if (done) {
        // R7-2: cancel() can still resolve the read as done before the rejection settles; an aborted
        // signal must never masquerade as a normal end-of-stream.
        if (signal?.aborted) throw signal.reason ?? new Error("aborted")
        break
      }
      lastByte = Date.now()
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split("\n")
      buffer = lines.pop() ?? ""
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith(":")) continue // keepalive: advances lastByte only
        if (!trimmed.startsWith("data:")) continue
        const payload = trimmed.slice(5).trim()
        if (!payload) continue
        // R7-8: [DONE] terminates the stream. A worker that keeps the socket open after [DONE]
        // (keepalive) must not drag this into the 120 s idle timeout and flip a complete answer into
        // a failure (SSE error event, no [DONE]).
        if (payload === "[DONE]") return
        lastData = Date.now()
        yield payload
      }
    }
    const tail = buffer.trim()
    if (tail.startsWith("data:")) {
      const payload = tail.slice(5).trim()
      if (payload && payload !== "[DONE]") yield payload
    }
  } finally {
    signal?.removeEventListener("abort", onAbort)
    // Release the upstream socket on EVERY exit (idle timeout, abort, normal end, consumer
    // cancel). Without this the idle-timeout path left the reader holding a live connection.
    try { reader.cancel().catch(() => {}) } catch { /* already released */ }
  }
}

// Closed-pool memory must survive the gateway spawning a FRESH plugin isolate/process per
// request: closure-local counters reset every boot, and even globalThis is not shared across
// isolates (measured live: 3rd turn still raced and 504'd). So the negative cache lives ON DISK
// (skill D4 "跨实例负缓存落盘"), keyed by provider, shared by every relay instance on this machine.
// Tests inject a private in-memory `state` to stay isolated and avoid touching the real file.
const STATE_FILE = join(tmpdir(), "magpie-rusherai-relay-state.v1.json")
const EMPTY_STATE = () => ({ emptyStreak: 0, cooldownUntil: 0, lastRefusal: null })
// R14-3: the cooldown used to be keyed by PROVIDER, so one model's stochastic refusal plus another
// model's refusal made two ticks and shut down all nine aliases for every account. The real fault
// domain is per-model (the worker routes each model independently), so the verdict is now per-model.
// The disk document keeps a `models` map; a relay instance works on one model's view of it.
const EMPTY_DOC = () => ({ models: {} })
const IS_TEST = !!process.env.NODE_TEST_CONTEXT
let testState = EMPTY_DOC()
export function __resetRelayState() { testState = EMPTY_DOC() }
function normalizeEntry(e) {
  return { emptyStreak: Number(e?.emptyStreak) || 0, cooldownUntil: Number(e?.cooldownUntil) || 0, lastRefusal: e?.lastRefusal ?? null }
}
function loadDiskState() {
  try {
    const s = JSON.parse(readFileSync(STATE_FILE, "utf8"))
    // Pre-0.2.17 files were a single flat verdict; keep reading them as the default model's entry
    // so an upgrade does not silently forget a live cooldown.
    const models = {}
    if (s && typeof s.models === "object" && s.models) {
      for (const [k, v] of Object.entries(s.models)) models[k] = normalizeEntry(v)
    } else if (s && (s.cooldownUntil || s.emptyStreak || s.lastRefusal)) {
      models[DEFAULT_MODEL] = normalizeEntry(s)
    }
    return { models }
  } catch { return EMPTY_DOC() }
}
function saveDiskState(doc) {
  try {
    const tmp = `${STATE_FILE}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(doc), { mode: 0o600 })
    renameSync(tmp, STATE_FILE) // atomic: concurrent isolates never read a half-written file
  } catch { /* a failed hint write must never break the request */ }
}

// R12: the empty-turn COUNT cannot live in that snapshot. Two gateway isolates that both lose their
// races read the same `emptyStreak`, and whichever writes second erases the other's increment — measured:
// two CONCURRENT dead turns left `emptyStreak=1` while two sequential ones established the cooldown, so
// the cooldown needed twice as many dead turns exactly when the pool was being hammered concurrently.
// A per-turn file is atomic by construction (O_CREAT|O_EXCL, unique name): no read-modify-write exists
// to lose. Ticks older than the refusal window are pruned on every count.
const TICK_DIR = join(tmpdir(), "magpie-rusherai-relay-ticks.v1")
const TICK_TTL_MS = REFUSAL_TTL_MS
// R14-3: ticks are per-model too, else cross-model refusals still add up into one shutdown verdict.
const tickTag = (model) => String(model).replace(/[^A-Za-z0-9._-]/g, "_")
function countTicks(model) {
  let n = 0
  const now = Date.now()
  const tag = tickTag(model)
  let names = []
  try { names = readdirSync(TICK_DIR) } catch { return 0 }
  for (const f of names) {
    const m = /^tick-(\d+)-([^-]+(?:\.[^-]+)*)-/.exec(f)
    const at = m ? Number(m[1]) : 0
    if (!at || now - at > TICK_TTL_MS) { try { unlinkSync(join(TICK_DIR, f)) } catch { /* raced */ } ; continue }
    if (m && m[2] === tag) n += 1
  }
  return n
}
function addTick(model) {
  try {
    mkdirSync(TICK_DIR, { recursive: true })
    writeFileSync(join(TICK_DIR, `tick-${Date.now()}-${tickTag(model)}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`), "")
  } catch { /* counting must never break the request */ }
}
function clearTicks(model) {
  const tag = tickTag(model)
  try {
    for (const f of readdirSync(TICK_DIR)) {
      const m = /^tick-(\d+)-([^-]+(?:\.[^-]+)*)-/.exec(f)
      // A missing model means "clear everything" (used by the reset helpers).
      if (model == null || (m && m[2] === tag)) { try { unlinkSync(join(TICK_DIR, f)) } catch { /* raced */ } }
    }
  } catch { /* none */ }
}

// The chat endpoint is anonymous, so an upstream 401 here is never a credential failure (only a CF
// challenge / worker auth change). Normalize it to 502 so the host keeps the account signed in — a
// permanent refresh token must not be shelved by a chat-side 401. Firestore 401s in the tools layer
// still map to session_expired via asApiError directly (that IS a real credential rejection).
function upstreamError(status, payload) {
  const e = asApiError(status, payload)
  return e.status === 401 ? new ApiError(502, "upstream_error", e.message) : e
}

export function createRelay({ fetchImpl, options = {}, state }) {
  // Closed-pool memory: when two turns in a row lose every race, the pool is not "unlucky",
  // it is shut, and racing six requests for 90 s per turn is worse than failing in ~45 s.
  // The cooldown keeps one request per round for a few minutes, then racing resumes.
  return async function relay(input, init) {
    // R12: the host hands loader.fetch the FULL request URL, so route it. This used to POST a chat
    // completion for ANY input: a `GET /v1/models` (or any non-chat probe) became a real chat turn —
    // three upstream races and up to 50 s of budget — and answered with a chat.completion body.
    // Only /chat/completions is served here; the model directory comes from provider.models().
    // R13-S7: also handle Request objects (input.url / input.method) and relative paths that
    // would make `new URL(String(input))` throw and silently fall through to the old permissive path.
    try {
      const rawUrl = typeof input === "object" && input !== null && typeof input.url === "string" ? input.url : String(input ?? "")
      const reqUrl = rawUrl.startsWith("/") || rawUrl.startsWith("http") ? new URL(rawUrl, "http://localhost") : new URL(rawUrl)
      const method = String(init?.method ?? (typeof input === "object" && input?.method ? input.method : "POST")).toUpperCase()
      const path = reqUrl.pathname.replace(/\/+$/, "")
      if (method === "GET" || method === "HEAD" || path.endsWith("/models")) {
        return new Response(JSON.stringify({
          error: { message: "RusherAI 插件只提供 /chat/completions（模型目录由宿主注册表提供）", type: "api_error", code: "not_implemented", status: 404 },
        }), { status: 404, headers: { "content-type": "application/json", "x-magpie-sign-in": "kept" } })
      }
    } catch { /* a truly unparseable input keeps the old permissive behaviour */ }
    // R14-6: a Request object carries its own body and signal. Reading only `init.body` meant a host
    // calling `fetch(new Request(url, {method:"POST", body}))` sent an EMPTY messages array upstream.
    let bodySource = init?.body
    if (bodySource == null && typeof input === "object" && input !== null && typeof input.clone === "function") {
      try { bodySource = await input.clone().text() } catch { bodySource = null }
    }
    const callerSignal = init?.signal ?? (typeof input === "object" && input !== null ? input.signal : undefined)
    const req = parseRequestBody(bodySource)
    const model = isKnownModel(req.model) ? req.model : DEFAULT_MODEL
    // Load fresh per request so this isolate sees verdicts written by other isolates — for THIS model.
    const doc = state ? null : (IS_TEST ? testState : loadDiskState())
    const st = state ?? (doc.models[model] ??= EMPTY_STATE())
    const persist = () => { if (doc && !IS_TEST) { doc.models[model] = st; saveDiskState(doc) } }
    // R13-D1: EVERY non-success write goes through here. `st` was loaded when the request started, so
    // on production (one isolate per request) it can be tens of seconds stale: another isolate may have
    // established the cooldown in between. Writing `st` wholesale then erased that verdict — measured
    // with three CONCURRENT dead turns (1000/1500/2500 ms): the middle one established the cooldown and
    // answered 429, the last one (started before, finished after) wrote its stale `cooldownUntil:0` back,
    // leaving cooling=false and reopening exactly the gateway-504 amplification R12 closed. Adopting the
    // disk verdict before writing makes an empty turn unable to lower a live cooldown. `noteContent` and
    // the 200-header path keep plain `persist()` because clearing on a real success is deliberate.
    // R14-3: other models' entries are re-read too, so a per-model write never erases a sibling model.
    const persistVerdict = () => {
      if (!doc || IS_TEST) { persist(); return }
      const fresh = loadDiskState()
      const other = fresh.models?.[model]
      if (other && other.cooldownUntil > Date.now()) st.cooldownUntil = Math.max(st.cooldownUntil, other.cooldownUntil)
      if (!st.lastRefusal && other?.lastRefusal) st.lastRefusal = other.lastRefusal
      else if (other?.lastRefusal && st.lastRefusal && other.lastRefusal.at > st.lastRefusal.at) st.lastRefusal = other.lastRefusal
      for (const [k, v] of Object.entries(fresh.models ?? {})) if (k !== model) doc.models[k] = v
      doc.models[model] = st
      saveDiskState(doc)
    }
    const wantStream = req.stream !== false
    // Map the standard OpenAI reasoning fields magpie's openai-compatible SDK sends for a reasoning
    // model onto the site's `thinking` toggle, so a per-request 思考档 reaches upstream (the free pool
    // ignores it — PROBE §4 — but the mapping must exist for protocol completeness). `none/minimal/
    // disable/off` mean "no thinking"; any other effort level (low/medium/high) turns it on.
    const effortRaw = req.reasoning_effort ?? (req.reasoning && typeof req.reasoning === "object" ? req.reasoning.effort : undefined)
    const effortOn = typeof effortRaw === "string" && !["", "none", "minimal", "disable", "off"].includes(effortRaw.toLowerCase())
    const thinking = options.thinking === true || req.thinking === true || req.rush_thinking === true || req.reasoning === true || effortOn
    const deepSearch = options.deepSearch === true || req.deepSearch === true || req.rush_deep_search === true || req.web_search === true
    const upstreamBody = buildUpstreamBody({
      model, messages: req.messages, stream: true, thinking, deepSearch,
      systemPrefix: typeof options.systemPrefix === "string" ? options.systemPrefix : "",
    })

    const cooling = Date.now() < st.cooldownUntil
    // Eager verdict for a known-shut pool: the last refusal is real and recent, so repeating a
    // 45 s queue wait to learn the same thing is the definition of wasted latency. The quote
    // carries its timestamp, and new requests still refresh cooldown, so a recovering pool is
    // picked up within COOLDOWN_MS — no fabricated availability, just no pointless re-ask.
    const freshRefusal = st.lastRefusal && Date.now() - st.lastRefusal.at < REFUSAL_TTL_MS ? st.lastRefusal : null
    // D1: a 404 here would make the host SHELF all 9 aliases (model-only error) and stop trying
    // for much longer than the cooldown — availability dropped ~3.4x. A 503/429 + Retry-After keeps
    // the model registered and tells the host to back off, then resume the probe when cooldown ends.
    // R6-6: cooldown can now be established from consecutive PURE timeouts (no refusal on record), so
    // the eager verdict must fire on `cooling` alone — requiring freshRefusal here would skip it and
    // race (width 1) every turn during a silence-established cooldown, re-burning the budget and the
    // gateway's 504 amplification. Quote the real refusal when present, else the silence evidence.
    if (cooling) {
      const wait = Math.max(1, Math.ceil((st.cooldownUntil - Date.now()) / 1000))
      const detail = freshRefusal
        ? `真实拒绝 ${new Date(freshRefusal.at).toISOString()}：${freshRefusal.text}`
        : "近期连续满预算无应答，免费池排队/关闭"
      const e = new ApiError(429, "rate_limited",
        `RusherAI: 免费池近期持续拒绝，退避 ${wait} s（${detail}）`,
        { retryAfter: wait })
      return errorResponseOf(e)
    }
    const raceWidth = cooling ? 1 : Math.min(8, Math.max(1, Number(options.race) || RACE_WIDTH))
    const raceRounds = cooling ? 1 : Math.min(3, Math.max(1, Number(options.rounds) || RACE_ROUNDS))
    // R7-6: an empty-string grace (user cleared the option) must fall back to the default, not
    // silently become 0 (Number("")===0 passes >=0) and disable early-exit (C3 numOption empty-string).
    const graceMs = cooling ? 0 : Math.max(0, String(options.grace ?? "").trim() !== "" && Number(options.grace) >= 0 ? Number(options.grace) : EARLY_EXIT_GRACE_MS)
    // R15-1: same empty-string rule as grace. 0 disables the ceiling (wait out the TTFB timer).
    const ceilingMs = cooling ? 0 : Math.max(0, String(options.ceiling ?? "").trim() !== "" && Number(options.ceiling) >= 0 ? Number(options.ceiling) : VERDICT_CEILING_MS)
    // Hard wall-clock budget for the whole turn. A host probe gives up at 60 s and then knows
    // nothing; finishing inside that window turns "no answer" into the real upstream verdict.
    const budgetMs = Math.max(1_000, Number(options.deadline) || DEADLINE_MS)
    const deadlineAt = Date.now() + budgetMs
    // R7-5: a 200 HEADER alone is not a success. A pool that answers 200 then drips only keepalive must
    // still cool down, else the gateway's 502/504 amplification runs unbounded (the R6-6 gap for the
    // "200-then-silence" shape). Reset the streak only when real content is confirmed (noteContent) and
    // feed it on a 200-then-empty turn (noteEmpty); clearing cooldown on the header lets a recovering
    // pool resume immediately.
    const noteContent = () => {
      // R12: real content also clears the on-disk dead-turn ticks, else a single success followed by one
      // dead turn would already count 2 and shut the pool.
      if (!state && !IS_TEST) clearTicks(model)
      if (st.emptyStreak !== 0 || st.cooldownUntil !== 0) { st.emptyStreak = 0; st.cooldownUntil = 0; persist() }
    }
    // R12: count an empty turn against a FRESH disk read. The streak used to be a whole-snapshot
    // overwrite of state loaded at request START, so two gateway isolates that both lost their races
    // read `emptyStreak:0`, both wrote `1`, and one increment vanished — the cooldown then needed twice
    // as many dead turns (measured: 2 concurrent turns → streak 1; 2 sequential → cooldown). Reading at
    // the moment of the increment shrinks the race window from the whole 14–46 s request to microseconds.
    const noteEmpty = () => {
      if (cooling) return
      if (!state && !IS_TEST) {
        // Production: one atomic tick per dead turn, then decide from the count (see TICK_DIR above).
        addTick(model)
        const streak = countTicks(model)
        const disk = loadDiskState()
        if (!st.lastRefusal && disk.lastRefusal) st.lastRefusal = disk.lastRefusal
        if (streak >= EMPTY_STREAK_LIMIT) { st.cooldownUntil = Date.now() + COOLDOWN_MS; clearTicks(model); st.emptyStreak = 0 }
        else st.emptyStreak = streak
        // R13-D1: adopt any cooldown another isolate established before writing (see persistVerdict).
        persistVerdict()
        return
      }
      st.emptyStreak += 1
      if (st.emptyStreak >= EMPTY_STREAK_LIMIT) { st.cooldownUntil = Date.now() + COOLDOWN_MS; st.emptyStreak = 0 }
      persist()
    }
    let res
    for (let round = 1; round <= raceRounds; round++) {
      const remaining = deadlineAt - Date.now()
      if (remaining <= 500) break
      let raced
      try {
        raced = await raceUpstream({ fetchImpl, upstreamBody, signal: callerSignal, width: raceWidth, budgetMs: remaining, graceMs, ceilingMs })
      } catch (error) {
        if (callerSignal?.aborted) throw error
        // R4-1: every attempt failing at the transport layer (ECONNREFUSED / DNS / reset) used to
        // throw a BARE Error out of loader.fetch — no status, no x-magpie-sign-in: kept, so the host
        // could not tell a network blip from a credential failure. Surface it as a real 502+kept.
        if (round === raceRounds) return errorResponseOf(asApiError(502, error))
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS))
        continue
      }
      if (raced.res) { res = raced.res; st.cooldownUntil = 0; persist(); break } // R7-5: streak reset deferred to confirmed content (noteContent)
      if (raced.timeout) break
      let payload
      try { payload = JSON.parse(raced.text) } catch { payload = { error: raced.text } }
      const apiError = upstreamError(raced.status, payload)
      // A8: honour the upstream's own Retry-After when present (e.g. 3600) instead of the fixed 2/60
      // guess, so the gateway does not retry an exhausted pool too early.
      if (raced.retryAfter) { const ra = Number(raced.retryAfter); if (Number.isFinite(ra) && ra > 0) apiError.retryAfter = Math.min(MAX_RETRY_AFTER_S, Math.ceil(ra)) } // R14-2: cap (3600 seen upstream)
      // R17-7: a paid-only refusal ("…the paid version is available now - use this slug instead: X") is
      // model-level, and asApiError has already turned it into 404 model_unavailable. It says nothing
      // about the shared free pool, so it must NOT feed the pool cooldown streak — otherwise two
      // paid-only models would cool every other model down and every later turn would answer 429.
      if (apiError.code === CODES_MODEL_UNAVAILABLE) return errorResponseOf(apiError)
      // R13-D1: this write lands BEFORE noteEmpty(), so a plain persist() here was the actual clobber:
      // a stale `st` (loaded at request start) overwrote another isolate's live cooldown with 0, and the
      // later noteEmpty then adopted nothing because the disk already read 0.
      if (raced.status === 404) { st.lastRefusal = { text: apiError.message, at: Date.now() }; persistVerdict() }
      // 404 is the pool's stochastic "not this time" (and 5xx a transient), so another round is
      // the same thing the site does when the user presses send again — never a fabricated answer.
      const retriable = raced.status >= 500 || raced.status === 404
      if (retriable && round < raceRounds && !callerSignal?.aborted && deadlineAt - Date.now() > 5_000) {
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS))
        continue
      }
      if (raced.status === 404 && !cooling) {
        noteEmpty()
      } else if (raced.status >= 500) {
        // A transient server error is not evidence the pool is shut; don't let it feed the streak.
        st.emptyStreak = 0
        // R13-D3: production ticks were not cleared here, so dead→5xx→dead left the first tick alive
        // and the third one pushed count to 2 → spurious cooldown. Align with test-mode semantics.
        if (!state && !IS_TEST) clearTicks(model)
        persistVerdict()
      } else persistVerdict()
      return errorResponseOf(apiError)
    }
    if (!res) {
      // R7-1: a caller cancellation is NOT an empty pool turn. When the host fetchImpl swallows the
      // AbortSignal (C3/C5), a user cancel that lands before the budget still ends the race via the
      // deadline (timeout:true) — without this guard it would feed the cooldown streak and two cancels
      // could wrongly shut the pool. Propagate the cancel like the body/peek paths (547/591/630).
      if (callerSignal?.aborted) throw callerSignal.reason ?? new Error("aborted")
      // Nothing came back in time. Report the deadline, and attach the last real upstream
      // refusal (with its timestamp) so the caller learns why instead of "no answer".
      const fresh = st.lastRefusal && Date.now() - st.lastRefusal.at < REFUSAL_TTL_MS
      // R6-6: a full-budget silence IS refusal evidence — PROBE shows successes answer in ~4 s (one
      // 37 s), so 50 s of nothing means the pool is refusing/shut, not a slow success. Feed the streak
      // on ANY empty turn (not just ones quoting a refusal), else a pool slower than the budget NEVER
      // cools down and the gateway's 504 retry amplification runs unbounded (live-exposed: 130 s with
      // no verdict). The FIRST pure timeout still answers an honest 504 (streak 1, nothing to quote);
      // the second consecutive empty turn establishes cooldown and every later turn is the instant 429.
      if (!cooling) noteEmpty()
      const seconds = Math.round(budgetMs / 1000)
      const message = fresh
        ? `RusherAI: ${seconds} s 内上游没有应答（免费池会排队）。最近一次真实拒绝（${new Date(st.lastRefusal.at).toISOString()}）：${st.lastRefusal.text}`
        : `RusherAI: ${seconds} s 内上游没有应答，也没有可引用的最近拒绝记录。`
      // R6-3: back off (429 + Retry-After), never a 404 that shelves all 9 aliases (the ~3.4x
      // availability loss D1 removed). Applies once a refusal is on record OR cooldown has established
      // from consecutive empty turns; the host keeps the models registered and resumes when it recovers.
      const nowCooling = st.cooldownUntil > Date.now()
      if (fresh || nowCooling) {
        const wait = nowCooling ? Math.max(1, Math.ceil((st.cooldownUntil - Date.now()) / 1000)) : 2
        return errorResponseOf(new ApiError(429, "rate_limited", message, { retryAfter: wait }))
      }
      return errorResponseOf(new ApiError(504, CODES_TIMEOUT, message))
    }

    const contentType = (res.headers.get("content-type") ?? "").toLowerCase()
    const id = `chatcmpl-rusherai-${Date.now().toString(36)}`
    const created = Math.floor(Date.now() / 1000)

    // Non-SSE upstream (stream:false → worker answers {"content":…}): aggregate or synthesize.
    if (!contentType.includes("text/event-stream")) {
      // P2-5: a 200 JSON body (often a hidden error envelope / CF challenge page) can drip or hang.
      // The race budget only covered TTFB, so the body read needs its own budget gate. R4-2: read
      // through an OWNED reader — res.text() locks the stream, so the old res.body.cancel() on
      // timeout was a no-op (locked-stream rejection) and the socket was never actually released.
      // A mid-body socket reset also used to throw bare; it is a 502+kept now.
      let bodyTimer
      let bodyTimedOut = false
      let bodyFailed = null
      let text = ""
      const reader = res.body?.getReader?.()
      if (reader) {
        const dec = new TextDecoder()
        let openGate
        const gate = new Promise((r) => { openGate = r })
        bodyTimer = setTimeout(() => { bodyTimedOut = true; openGate() }, Math.max(1_000, deadlineAt - Date.now()))
        const onCallerAbort = () => openGate()
        if (callerSignal?.aborted) onCallerAbort()
        else callerSignal?.addEventListener("abort", onCallerAbort, { once: true })
        try {
          while (true) {
            const chunk = await Promise.race([reader.read(), gate])
            if (chunk === undefined || chunk.done) break // gate fired (timeout / caller abort) or EOF
            text += dec.decode(chunk.value, { stream: true })
          }
          text += dec.decode()
        } catch (error) {
          bodyFailed = error
        } finally {
          clearTimeout(bodyTimer)
          callerSignal?.removeEventListener("abort", onCallerAbort)
          try { reader.cancel().catch(() => {}) } catch { /* already released */ }
        }
      } else {
        text = await res.text().catch(() => "")
      }
      if (callerSignal?.aborted) throw callerSignal.reason ?? new Error("aborted")
      if (bodyTimedOut) { noteEmpty(); return errorResponseOf(new ApiError(504, CODES_TIMEOUT, "上游正文读取超时")) } // R7-5: 200-then-silence feeds cooldown
      if (bodyFailed) return errorResponseOf(asApiError(502, bodyFailed))
      let payload
      let parsed = true
      try { payload = JSON.parse(text) } catch { parsed = false }
      if (!parsed) {
        // R7-7: a non-JSON 200 body (e.g. a Cloudflare challenge HTML page) is NOT an assistant answer.
        // The old `{content:text}` fallback returned the challenge page as a successful completion (A1
        // variant false positive). Only accept raw text when upstream declared text/plain; anything
        // else (text/html, unknown) is an upstream error.
        if (contentType.includes("text/plain")) {
          payload = { content: text }
        } else {
          // R12: a challenge/error page is an EMPTY TURN for cooldown purposes. It used to return here
          // without noteEmpty(), so a worker that kept answering 200+text/html burned the full 50 s
          // budget every turn and never cooled down (the R6-6/R7-5 rule: every empty turn feeds the
          // streak — the 200-then-reset path already did).
          noteEmpty()
          return errorResponseOf(new ApiError(502, "upstream_error", `上游返回非 JSON 正文（${contentType || "未知类型"}），疑似挑战页/错误页`))
        }
      }
      const content = extractText(payload) || (typeof payload?.content === "string" ? payload.content : "")
      if (!content) {
        const err = upstreamError(200, payload)
        if (err.code === "invalid_request" && !payload?.error && !payload?.code) {
          // genuinely empty answer — say so instead of returning silence
          noteEmpty() // R7-5
          return errorResponseOf(new ApiError(502, "upstream_error", "上游返回空内容"))
        }
        return errorResponseOf(err)
      }
      noteContent() // R7-5: real content confirmed — now reset the empty-turn streak
      const usage = extractUsage(payload) ?? estimateUsage(upstreamBody.messages, content)
      if (!wantStream) return openAiJson({ id, model, content, usage, created })
      return syntheticStream({ id, model, content, usage, created })
    }

    if (!wantStream) {
      let content = ""
      let usage = null
      let errRes = null
      let truncated = false
      // R13-D4: capture the upstream's real finish_reason for the non-stream aggregation path too.
      let upstreamFinishReason = null
      // The race budget covers TTFB; aggregating the whole body for a non-stream answer must also
      // stay inside the turn budget, or a slow drip could outlive the host probe window (P2-4).
      const bodyCtrl = new AbortController()
      const bodySignal = callerSignal ? AbortSignal.any([callerSignal, bodyCtrl.signal]) : bodyCtrl.signal
      const bodyTimer = setTimeout(() => { truncated = true; bodyCtrl.abort(new Error("body budget")) }, Math.max(1_000, deadlineAt - Date.now()))
      try {
        for await (const payload of sseEvents(res, bodySignal)) {
          let obj
          try { obj = JSON.parse(payload) } catch { continue }
          usage = extractUsage(obj) ?? usage
          const fr = obj?.choices?.[0]?.finish_reason ?? obj?.choices?.[0]?.delta?.finish_reason
          if (typeof fr === "string" && fr) upstreamFinishReason = fr
          const text = extractText(obj)
          if (text) { content += text; continue }
          // A 200 SSE error envelope carries no content; surface its real reason instead of
          // collapsing it into a meaningless "empty stream" 502 (parity with the streaming path).
          const errText = typeof obj?.error === "string" ? obj.error : obj?.error?.message
          if (errText) { errRes = errorResponseOf(upstreamError(200, obj)); break }
        }
      } catch (error) {
        // P2-6: a caller cancellation is not a partial answer — propagate it. A body-budget or
        // upstream reset keeps whatever arrived but must be marked truncated, not "stop".
        if (callerSignal?.aborted) throw error
        truncated = true
      } finally { clearTimeout(bodyTimer) }
      // R7-2: a caller cancellation is never a partial answer — propagate it even if the loop ended
      // via EOF (parity with the JSON body path; the catch above handles the throwing case).
      if (callerSignal?.aborted) throw callerSignal.reason ?? new Error("aborted")
      if (errRes) return errRes
      // R12: a body-budget cut is a TIMEOUT, not a transport failure. `truncated` is already set by the
      // budget timer or an upstream reset above; the old code collapsed both into a 502 "上游流为空",
      // while the STREAMING path reported the identical condition as 504 upstream_timeout (O16 parity).
      // Non-stream callers (tools, probes) were told "the stream was empty" — a wrong class AND a wrong
      // diagnosis — and the host retried it as a transport error instead of backing off.
      if (!content && truncated) { noteEmpty(); return errorResponseOf(new ApiError(504, CODES_TIMEOUT, "上游流正文读取超时（预算耗尽）")) }
      if (!content) { noteEmpty(); return errorResponseOf(new ApiError(502, "upstream_error", "上游流为空")) } // R7-5
      noteContent() // R7-5
      // R13-D4: prefer the upstream's own finish_reason; fall back to local truncation detection, then "stop".
      const finishReason = upstreamFinishReason || (truncated ? "length" : "stop")
      return openAiJson({ id, model, content, usage: usage ?? estimateUsage(upstreamBody.messages, content), created, finishReason, truncated: truncated || upstreamFinishReason === "length" })
    }

    // Streaming: peek the FIRST informative data frame before committing to a 200 SSE response. An
    // error envelope or an empty stream is then reported with its real status code while headers are
    // still unsent (parity with the non-stream path; the old code sent 200 + error + [DONE], which
    // strict consumers reject and lenient ones swallow as a successful empty answer — A1 variant).
    // The peek is bounded (P2-2): a 200 header followed by keepalive-only bytes must not drag to the
    // 120 s idle watchdog and outlive the host probe window. Frames carrying neither text nor error
    // (role-only / usage-only) are skipped (P2-4) so a later error/empty stream keeps its real status.
    const peekCtrl = new AbortController()
    // R12: a SECOND controller the consumer can trip. `sseEvents` owns the upstream body's reader, so
    // `res.body.cancel()` from the Response's cancel() throws "Cannot cancel a locked stream" (swallowed)
    // and `events.return()` cannot preempt a pending `reader.read()` — the upstream socket then stayed
    // open until the 120 s idle watchdog even though the client hung up immediately (measured 120009 ms).
    // Tripping this signal rejects the generator's own abort race, so its `finally` releases the reader.
    const streamCtrl = new AbortController()
    const peekSignal = callerSignal
      ? AbortSignal.any([callerSignal, peekCtrl.signal, streamCtrl.signal])
      : AbortSignal.any([peekCtrl.signal, streamCtrl.signal])
    const events = sseEvents(res, peekSignal)
    // R14-7: a hard 10 s cap on the first CONTENT frame turned a slow reasoning model into a 504 that
    // then fed the cooldown. The turn budget is the only honest limit here.
    const peekBudget = Math.max(1_000, deadlineAt - Date.now())
    let peekTimedOut = false
    let peekTimer = setTimeout(() => { peekTimedOut = true; peekCtrl.abort(new Error("peek budget")) }, peekBudget)
    let firstObj = null
    // R13-S6: cache usage from frames skipped during peek (e.g. usage-only before content).
    let peekCachedUsage = null
    try {
      while (true) {
        const { value, done } = await events.next()
        if (done) break
        let obj
        try { obj = JSON.parse(value) } catch { continue }
        const errText = typeof obj?.error === "string" ? obj.error : obj?.error?.message
        if (!extractText(obj) && !errText) {
          // Not a verdict frame yet, but it may carry real usage data — cache it so the
          // downstream emit loop doesn't have to rely on estimateUsage.
          peekCachedUsage = extractUsage(obj) ?? peekCachedUsage
          continue // no verdict yet — keep peeking
        }
        firstObj = obj
        break
      }
    } catch (error) {
      // P2-1: a socket reset / idle timeout / abort during the peek must surface as a real HTTP
      // error with the kept header, not a bare throw out of loader.fetch (the non-stream path has
      // this catch; the peek used to lack it).
      clearTimeout(peekTimer)
      await events.return?.().catch?.(() => {})
      if (callerSignal?.aborted) throw error
      if (peekTimedOut) { noteEmpty(); return errorResponseOf(new ApiError(504, CODES_TIMEOUT, "上游首帧超时（只有 keepalive，无正文）")) } // R7-5
      // R7-3: an idle timeout during the peek is a TIMEOUT (504), not a transport failure (502) —
      // O16 cross-path parity with the race/body timeouts. A real socket reset stays 502.
      if (/idle timeout/i.test(String(error?.message ?? error))) {
        noteEmpty() // R7-5
        return errorResponseOf(new ApiError(504, CODES_TIMEOUT, "上游首帧空闲超时（只有 keepalive，无正文）"))
      }
      return errorResponseOf(asApiError(502, error))
    }
    clearTimeout(peekTimer)
    if (!firstObj) {
      await events.return?.().catch?.(() => {})
      // R7-3: defensive parity — if the peek budget fired or the caller cancelled, report that real
      // reason instead of a misleading "empty stream" 502 (the abort path normally throws above).
      if (callerSignal?.aborted) throw callerSignal.reason ?? new Error("aborted")
      if (peekTimedOut) { noteEmpty(); return errorResponseOf(new ApiError(504, CODES_TIMEOUT, "上游首帧超时（只有 keepalive，无正文）")) } // R7-5
      noteEmpty() // R7-5: 200 header then an empty stream is still an empty pool turn
      return errorResponseOf(new ApiError(502, "upstream_error", "上游流没有返回任何内容"))
    }
    if (!extractText(firstObj)) {
      const errText = typeof firstObj?.error === "string" ? firstObj.error : firstObj?.error?.message
      await events.return?.().catch?.(() => {})
      const e = upstreamError(200, firstObj)
      // P2-3: carry retryAfter through so a first-frame 429 still emits Retry-After (the gateway
      // would otherwise exponentially retry an exhausted pool).
      return errorResponseOf(new ApiError(e.status, e.code, errText, { retryAfter: e.retryAfter }))
    }

    const stream = new ReadableStream({
      async start(controller) {
        const enc = new TextEncoder()
        // R13-S6: seed usage from any frames the peek loop skipped over.
        let usage = peekCachedUsage ?? null
        let producedText = ""
        // R13-D4: capture the upstream's real finish_reason instead of always reporting "stop".
        let upstreamFinishReason = null
        const emit = (obj) => {
          usage = extractUsage(obj) ?? usage
          // Extract finish_reason from any choice that carries one (typically the last frame).
          const fr = obj?.choices?.[0]?.finish_reason ?? obj?.choices?.[0]?.delta?.finish_reason
          if (typeof fr === "string" && fr) upstreamFinishReason = fr
          const text = extractText(obj)
          if (!text) {
            const errText = typeof obj?.error === "string" ? obj.error : obj?.error?.message
            if (errText) { const e = upstreamError(400, obj); throw new ApiError(e.status, e.code, errText) }
            return
          }
          producedText += text
          controller.enqueue(enc.encode(sseChunk(completionChunk(model, { content: text }, id, created))))
        }
        try {
          controller.enqueue(enc.encode(sseChunk(completionChunk(model, { role: "assistant" }, id, created))))
          emit(firstObj)
          while (true) {
            const { value, done } = await events.next()
            if (done) break
            let obj
            try { obj = JSON.parse(value) } catch { continue }
            emit(obj)
          }
          const finalUsage = usage ?? estimateUsage(upstreamBody.messages, producedText)
          const finishReason = upstreamFinishReason || "stop"
          controller.enqueue(enc.encode(sseChunk({
            id, object: "chat.completion.chunk", created, model,
            choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
            ...(finalUsage ? { usage: finalUsage } : {}),
          })))
          controller.enqueue(enc.encode("data: [DONE]\n\n"))
          controller.close()
        } catch (error) {
          // Content already reached the client, so the status can no longer change. Emit an SSE error
          // event and close WITHOUT [DONE]: an abnormal end must not look like a successful completion.
          const message = String(error?.message ?? error)
          try { controller.enqueue(enc.encode(sseChunk({ error: { message, type: "api_error", code: error?.code ?? "upstream_error" } }))) } catch { /* cancelled */ }
          try { controller.close() } catch { /* ignore */ }
          // R13-D2: a mid-stream error frame thrown by emit() lands here while the sseEvents generator
          // is suspended at yield. Without return(), its finally (reader.cancel()) never runs and the
          // upstream socket leaks until GC. Align with the cancel() path at line ~849.
          try { streamCtrl.abort(new Error("mid-stream error")) } catch { /* already aborted */ }
          events.return?.().catch?.(() => {})
        }
      },
      // R12: trip the stream controller FIRST so a pending read() rejects and the generator's finally
      // releases the upstream socket immediately; `res.body.cancel()` stays for the (already unlocked)
      // error paths.
      cancel() { try { streamCtrl.abort(new Error("client cancelled")) } catch { /* already aborted */ } events.return?.().catch?.(() => {}); res.body?.cancel?.().catch?.(() => {}) },
    })
    noteContent() // R7-5: the peek confirmed a real first content frame — reset the empty-turn streak
    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        // C6: no `connection: keep-alive` — HTTP/2 forbids connection-level headers and undici/Bun
        // may warn or drop them. cache-control + x-accel-buffering are enough to disable buffering.
        "x-accel-buffering": "no",
      },
    })
  }
}

export function estimateUsage(messages, content) {
  // Rough ~4 chars/token estimate, prompt and completion counted separately (the old formula
  // mixed completion chars into prompt and halved it). Only used when upstream sends no usage;
  // cost is 0 so this never affects billing, but it must be consistent across stream/non-stream.
  const promptChars = (Array.isArray(messages) ? messages : []).reduce((n, m) => n + String(m?.content ?? "").length, 0)
  const completionChars = String(content ?? "").length
  const prompt = Math.ceil(promptChars / 4)
  const completion = Math.ceil(completionChars / 4)
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
}

function openAiJson({ id, model, content, usage, created, finishReason = "stop", truncated = false }) {
  return new Response(JSON.stringify({
    id, object: "chat.completion", created, model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: finishReason }],
    usage,
    ...(truncated ? { truncated: true } : {}),
  }), { status: 200, headers: { "content-type": "application/json" } })
}

function syntheticStream({ id, model, content, usage, created }) {
  const body = [
    sseChunk(completionChunk(model, { role: "assistant" }, id, created)),
    sseChunk(completionChunk(model, { content }, id, created)),
    sseChunk({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], ...(usage ? { usage } : {}) }),
    "data: [DONE]\n\n",
  ].join("")
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } })
}
