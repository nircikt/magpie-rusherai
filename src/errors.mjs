// Error layer — every mapping decision lives here.
//
// Rules that matter for this provider:
//   * upstream `404 {"error":"This model is unavailable for free…"}` is a MODEL-level
//     error: 404 + model_unavailable so magpie shelves that model only, never the account.
//   * the chat endpoint is anonymous, so 401 can only mean our optional Firebase token
//     was rejected by a *Firestore* call (tools), never by the chat relay.
//   * 429 keeps retry-after; 5xx becomes 502 so the host retries another account.

export const CODES = {
  signInRequired: "sign_in_required",
  sessionExpired: "session_expired",
  rateLimited: "rate_limited",
  modelUnavailable: "model_unavailable",
  upstream: "upstream_error",
  invalidRequest: "invalid_request",
  notConfigured: "not_configured",
}

export class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message || code)
    this.name = "ApiError"
    this.status = status
    this.code = code
    Object.assign(this, extra)
  }
}

export function errorResponse(status, code, message, headers = {}) {
  const safe = status >= 400 && status < 600 ? status : 502
  return new Response(
    JSON.stringify({ error: { message: message || code, type: "api_error", code, status: safe } }),
    { status: safe, headers: { "content-type": "application/json", ...headers } },
  )
}

// Exact model-level phrases only. A broad /unavailable/ would swallow "service unavailable".
const MODEL_ONLY = /model is unavailable|model_not_found|model_not_supported|unsupported_model|not available for free|模型不存在|模型不可用|模型不支持/i
// R14-5: the worker's free-pool refusal is STOCHASTIC per request (measured ~3% of identical requests
// answer 200), and its own text says the paid route is available right now. Mapping it to a model-level
// 404 made magpie SHELF the model, which removes even that ~3% chance for the whole shelve window —
// the single most frequent path (~91% of turns) was actively suppressing the only wins available.
// It is a capacity verdict, not a missing model: report a short, retryable 429 and keep the model live.
const POOL_CAPACITY = /unavailable for free|not available for free|paid version is available/i
const AUTH_FAIL = /invalid_token|invalid_grant|invalid_id_token|unauthorized|token_expired|api[_ ]?key[_ ]?not[_ ]?valid/i
// R12: the worker also reports exhaustion with SPACES ("quota exhausted for today", "quota exceeded",
// "balance exhausted") in a 200 envelope. Only the underscore spellings were recognised, so those
// messages fell through to `invalid_request` → errorResponse turned them into a 502 with NO
// Retry-After — the host then retried an already exhausted pool instead of failing over.
// R13-S5: add space-separated rate-limit variants ("rate limit exceeded", "rate limited",
// "insufficient quota", "exceeded your current quota") so they map to 429 + Retry-After
// instead of falling through to 502 transport-error retries.
const CREDIT = /quota_exceeded|quota\s+exceeded|quota\s+exhausted|rate_limit|rate\s*limit(?:ed|\s+exceeded)?|too many requests|insufficient[_ ](?:balance|credit|quota)|balance\s+exhausted|credit\s+exhausted|out\s+of\s+credits|exceeded\s+your\s+current\s+quota|余额不足|额度不足|次数用完/i
const BROKE = /insufficient[_ ](?:balance|credit|quota)|quota_exceeded|quota\s+exceeded|quota\s+exhausted|balance\s+exhausted|credit\s+exhausted|out\s+of\s+credits|exceeded\s+your\s+current\s+quota|余额不足|额度不足|次数用完/i

export function asApiError(status, payload) {
  const code = String(payload?.code ?? payload?.error?.code ?? payload?.error_code ?? "")
  const msg = String(payload?.message ?? payload?.error?.message ?? (typeof payload?.error === "string" ? payload.error : "") ?? "")

  // R14-5: capacity refusal first — it must NOT become a model-shelving 404 (see POOL_CAPACITY).
  if (POOL_CAPACITY.test(code) || POOL_CAPACITY.test(msg))
    return new ApiError(429, CODES.rateLimited, msg || "免费池此刻未分配该模型，稍后重试", { retryAfter: 2 })

  if (MODEL_ONLY.test(code) || MODEL_ONLY.test(msg))
    return new ApiError(404, CODES.modelUnavailable, msg || "该模型当前不可用")

  if (AUTH_FAIL.test(code) && status === 401)
    return new ApiError(401, CODES.sessionExpired, msg || "登录已失效")

  if (status === 402 || status === 429 || CREDIT.test(code) || CREDIT.test(msg)) {
    // Quota/balance exhaustion vs transient rate-limit: the gateway reads 额度/余额/quota words
    // as "broke" and fails over instead of exponentially retrying the same exhausted pool.
    const broke = status === 402 || BROKE.test(`${code} ${msg}`)
    const message = broke
      ? (msg || "RusherAI 额度/余额已用尽（quota exhausted），请切换账号或等待周额度刷新")
      : (msg || "RusherAI 被上游限流（rate limited），稍后重试")
    return new ApiError(429, CODES.rateLimited, message, { retryAfter: broke ? 60 : 2 })
  }

  if (status >= 500) return new ApiError(502, CODES.upstream, msg || "上游错误")
  // R12: a 404 alone does NOT prove a model-level absence. A worker route that moved, a CF 404
  // challenge page or an empty 404 used to become `404 model_unavailable` and the host shelved all
  // nine aliases one by one (the exact failure D1 spent a round removing). Only the known model-level
  // phrases (matched above) get 404; every other 404 is a retryable upstream failure.
  if (status === 404) return MODEL_ONLY.test(`${code} ${msg}`)
    ? new ApiError(404, CODES.modelUnavailable, msg || "该模型当前不可用")
    : new ApiError(502, CODES.upstream, msg || "上游 404（非模型级）")
  return new ApiError(status || 502, code || CODES.invalidRequest, msg || "请求失败")
}

export function errorResponseOf(error) {
  const headers = {}
  if (error?.retryAfter) headers["retry-after"] = String(error.retryAfter)
  // Anything that is NOT a real auth failure must keep the account signed in: a model-level
  // 404, a transient 502/504 or a 429 says nothing about the credential (contract A6 / BUG#136).
  if (error?.status !== 401 && error?.code !== CODES.sessionExpired && error?.code !== CODES.signInRequired) {
    headers["x-magpie-sign-in"] = "kept"
  }
  return errorResponse(error?.status, error?.code, error?.message, headers)
}
