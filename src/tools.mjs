// Tools + hooks body. Everything here talks to the site's real backend:
//   * chat availability  -> worker /api/chat
//   * balance / check-in -> Firestore users/{uid}
//   * referral activity  -> Firestore referralCodes / referrals
//
// Contract reminders: `execute(args, ctx)` returns a plain JSON-serialisable object (the host
// serialises it; never return a JSON string), must pass ctx.abort through, and must never invent
// a "claimed" result when nothing was actually credited.
import { existsSync, readFileSync, writeFileSync, mkdirSync, statSync, unlinkSync, renameSync, chmodSync } from "node:fs"
import path from "node:path"
import os from "node:os"
import {
  WEEK_MS, WEEKLY_TOKENS, REFERRAL_BONUS,
  authRefresh, cachedSession, commit, getDoc, idTokenFrom, initialProfile, invalidateSession, isoDateOrNull, makeReferralCode,
  patchDoc, refreshSession, runQuery, runQueryAll, summarizeProfile, toFirestore,
} from "./firebase.mjs"
import { CHAT_ENDPOINT, MODEL_IDS, SITE_ORIGIN, WORKER_ORIGIN, isKnownModel } from "./provider.mjs"
import { USER_AGENT, extractText, sseEvents } from "./relay.mjs"

export const STORE_DIR = path.join(os.homedir(), ".config", "magpie")
export const STORE_FILE = path.join(STORE_DIR, "rusherai-account.json")

export function saveAccount(record) {
  try {
    mkdirSync(STORE_DIR, { recursive: true })
    // The file holds a Firebase refresh token — owner-only (0600), not world-readable. A7: write
    // tmp+rename (atomic, no half-written JSON on crash) and chmod explicitly (mode only applies on
    // CREATE, so a pre-existing loose-permission file would otherwise stay readable).
    const tmp = `${STORE_FILE}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(record, null, 2), { encoding: "utf8", mode: 0o600 })
    try { chmodSync(tmp, 0o600) } catch { /* best effort */ }
    renameSync(tmp, STORE_FILE)
  } catch { /* tools simply fall back to plugin-auth.json */ }
}

export function loadAccount({ directory = "", accountFile } = {}) {
  // accountFile pins the lookup to one explicit path (used by tests to isolate from the real
  // ~/.config/magpie store); without it the normal candidate chain + plugin-auth fallback applies.
  const candidates = []
  if (accountFile !== undefined) {
    candidates.push(accountFile)
  } else {
    if (directory) candidates.push(path.join(directory, "rusherai-account.json"))
    candidates.push(STORE_FILE)
  }
  for (const file of candidates) {
    try {
      if (!existsSync(file)) continue
      const parsed = JSON.parse(readFileSync(file, "utf8"))
      if (parsed && (parsed.refresh || parsed.key)) return parsed
    } catch { /* keep looking */ }
  }
  if (accountFile !== undefined) return null
  // Last resort: magpie's own credential file (provider id -> record).
  try {
    const authFile = path.join(STORE_DIR, "plugin-auth.json")
    if (existsSync(authFile)) {
      const all = JSON.parse(readFileSync(authFile, "utf8"))
      for (const [id, rec] of Object.entries(all ?? {})) {
        if (!id.startsWith("rusherai")) continue
        const refresh = authRefresh(rec)
        if (refresh && refresh !== "anonymous") return { refresh, uid: rec?.uid ?? "", email: rec?.access ?? "" }
      }
    }
  } catch { /* none */ }
  return null
}

function requireAccount(ctx) {
  // A1: auth.checkin / auth.action receive the SPECIFIC account from the host's getAuth(); honour it
  // (ctx.account) instead of the global single-slot store, so a weekly roll-over / invite claim never
  // lands on a DIFFERENT logged-in account. Tools without an explicit account fall back to the store.
  const explicit = ctx?.account
  const account = explicit && authRefresh(explicit) && authRefresh(explicit) !== "anonymous"
    ? explicit
    : loadAccount({ directory: ctx?.directory ?? "", accountFile: ctx?.accountFile })
  if (!account || !authRefresh(account) || authRefresh(account) === "anonymous") {
    const err = new Error("当前是匿名通道（聊天可用，但没有账号）：额度/签到/邀请需要一个 Firestore 账号，在 magpie 的 RusherAI 卡片里选「邮箱 + 密码」登录一次即可")
    err.code = "sign_in_required"
    throw err
  }
  return account
}

async function sessionOf(ctx, opSignal) {
  const account = requireAccount(ctx)
  const fresh = await cachedSession({ refreshToken: authRefresh(account), fetchImpl: ctx?.fetchImpl ?? fetch, signal: opSignal ?? ctx?.signal })
  // Only persist a rotated token back to the single-slot store when we loaded FROM that store; an
  // explicit host account (ctx.account) must not clobber the stored last-login record.
  if (!ctx?.account && fresh.refreshToken && fresh.refreshToken !== authRefresh(account)) {
    saveAccount({ ...account, refresh: fresh.refreshToken, idToken: undefined, uid: fresh.uid || account.uid })
  }
  return { idToken: fresh.idToken, uid: fresh.uid || account.uid, email: account.email ?? "" }
}

// P2-10: run a Firestore operation under a minted session; on a 401 (cached ID token revoked early or
// clock skew) drop the cached token and re-mint ONCE, then retry. The refresh token is permanent, so a
// 401 is not credential death. Reads/ledger writes before any credit are idempotent to retry.
// A4: the host fetch can swallow AbortSignal, so a Firestore black hole would hang the tool past the
// 55 s host deadline AND keep a claim lock held past the 60 s stale window (feeding the A1 double-claim
// path). Bound the WHOLE operation — mint + op + one 401 re-mint retry — with a hard race gate at 50 s.
const SESSION_OP_BUDGET_MS = 50_000
async function withSession(ctx, op) {
  const account = requireAccount(ctx)
  const refreshToken = authRefresh(account)
  // R6-P3: the hard gate must ACTUALLY abort the underlying Firestore fetch, not just reject the
  // race. auth.checkin passes no ctx.signal, so without our own controller a black-hole request
  // orphans until process exit AND keeps the claim lock held past the 60 s stale window (feeding the
  // double-claim path). opSignal combines the caller's signal with ours; the gate aborts it.
  const ctrl = new AbortController()
  const opSignal = ctx?.signal ? AbortSignal.any([ctx.signal, ctrl.signal]) : ctrl.signal
  let timer
  const gate = new Promise((_, reject) => {
    timer = setTimeout(() => {
      ctrl.abort(new Error("Firestore 操作超时"))
      const e = new Error("Firestore 操作超时（50 s 硬预算，上游可能吞掉了取消信号）")
      e.status = 504; e.code = "upstream_timeout"
      reject(e)
    }, SESSION_OP_BUDGET_MS)
  })
  const work = (async () => {
    let session = await sessionOf(ctx, opSignal)
    try {
      return await op(session, opSignal)
    } catch (error) {
      if (error?.status !== 401) throw error
      invalidateSession(refreshToken)
      session = await sessionOf(ctx, opSignal)
      return await op(session, opSignal)
    }
  })()
  work.catch(() => { /* late rejection after the gate won must not be unhandled */ })
  try {
    return await Promise.race([work, gate])
  } finally { clearTimeout(timer) }
}

// ---- chat availability --------------------------------------------------------------------

export async function pingModel(model, { fetchImpl = fetch, signal, timeoutMs = 90_000 } = {}) {
  const started = Date.now()
  const abort = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([signal, abort]) : abort
  // R11: reuse the relay's SSE parser instead of a hand-rolled regex. sseEvents splits lines
  // (CRLF-safe via trim), skips empty `data:` payloads and keepalive comments, and stops at
  // [DONE] — the old /^data:\s*(.+)$/gm let \s* span newlines (an empty `data:   \r\n` swallowed
  // the NEXT line as its payload) and left a trailing \r on "[DONE]\r" so the terminator was
  // never filtered. Shared parser keeps probe and relay framing consistent.
  // The host fetch can swallow AbortSignal (recon), so a slow refusal would otherwise hang past the
  // tool deadline. Race the whole probe against a hard timer that always settles (P2-11).
  let timer
  const guard = new Promise((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs) })
  const probe = (async () => {
    const res = await fetchImpl(CHAT_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json", origin: SITE_ORIGIN, "user-agent": USER_AGENT },
      body: JSON.stringify({ messages: [{ role: "user", content: "ping" }], modelId: model, thinking: false, deepSearch: false, stream: false }),
      signal: combined,
    })
    const ctype = String(res.headers?.get?.("content-type") ?? "").toLowerCase()
    // Judge an SSE body through sseEvents: any error frame fails with its REAL message (string or
    // {message} object, same shape the relay reads); content frames are judged by extractText.
    // No frames / no text is a failure with a specific reason — never framed as a generic "empty".
    const judgeSse = async (sseRes) => {
      let sawFrame = false
      let sawText = false
      let frameErr = ""
      for await (const data of sseEvents(sseRes, combined)) {
        sawFrame = true
        let obj
        try { obj = JSON.parse(data) } catch { continue }
        const errText = typeof obj?.error === "string" ? obj.error : obj?.error?.message || (obj?.error ? JSON.stringify(obj.error) : "")
        if (errText) { frameErr = String(errText); break }
        if (extractText(obj).trim()) sawText = true
      }
      if (frameErr) return { textVerdict: false, verdictNote: frameErr }
      if (sawText) return { textVerdict: true, verdictNote: "" }
      return { textVerdict: false, verdictNote: sawFrame ? "SSE 帧没有正文内容（只有 role/usage 等空帧）" : "SSE 流没有内容帧（只有 [DONE]/keepalive/空 data）" }
    }
    let textVerdict = false
    let verdictNote = ""
    let msgText = ""
    let hasError = false
    if (ctype.includes("event-stream")) {
      ({ textVerdict, verdictNote } = await judgeSse(res))
    } else {
      const text = await res.text().catch(() => "")
      let payload = null
      try { payload = JSON.parse(text) } catch { /* non-JSON body */ }
      const parsedJson = payload && typeof payload === "object"
      if (parsedJson) {
        const message = payload?.error ?? payload?.message ?? ""
        msgText = typeof message === "string" ? message : JSON.stringify(message)
        // R6-P3: a 200 carrying an error envelope (CF challenge / hidden business error) is NOT a
        // success. ok must reflect the envelope, else the probe reports a false positive.
        hasError = Boolean(payload?.error)
        // R8-5 / R9-1 (N6 family): judge by the SAME extractText shape list as the relay, so any
        // envelope the worker actually sends is judged by its real payload (choices included).
        textVerdict = Boolean(extractText(payload).trim())
        if (!textVerdict && !hasError) verdictNote = "上游 JSON 正文没有内容"
      } else {
        // R10-2: only plain-text / SSE bodies are human-readable answers; text/html or other
        // binary-ish types never count. An empty content-type is allowed through (some CDNs omit
        // it) but the body still has to carry real text.
        const isPlainOrSse = ctype === "" || ctype.includes("text/plain")
        // R11: an HTML document is a challenge/error page even when it arrives as text/plain or
        // with NO content-type — the old raw fallback [{text}] counted the markup itself as an answer.
        const looksLikeHtml = /^\s*(?:<!doctype\s+html|<!--|<\s*(?:html|head|body|script|title|meta|div|span|iframe|form|p)\b)/i.test(text)
        if (!isPlainOrSse) {
          verdictNote = `上游返回非 JSON 正文（${ctype || "未知类型"}），疑似挑战页/错误页`
        } else if (looksLikeHtml) {
          verdictNote = "上游返回 HTML 页面（疑似 CF 挑战/错误页），不是模型正文"
        } else if (/(?:^|\r?\n)[ \t]*(?:data:|:)/.test(text)) {
          // SSE framing under a missing/plain content-type: same sseEvents verdict as above.
          ({ textVerdict, verdictNote } = await judgeSse(new Response(text)))
        } else {
          textVerdict = Boolean(text.trim())
          if (!textVerdict) verdictNote = "上游正文为空"
          else if (!res.ok) verdictNote = text.trim() // a non-2xx plain refusal: quote the real body
        }
      }
    }
    const ok = res.ok && !hasError && textVerdict
    return {
      model,
      ok,
      status: res.status,
      ms: Date.now() - started,
      ...(ok ? {} : { error: String(msgText || verdictNote || (res.ok ? "" : `HTTP ${res.status}`)).slice(0, 240) }),
    }
  })()
  probe.catch(() => { /* late rejection after the guard won must not be unhandled */ })
  try {
    const result = await Promise.race([probe, guard])
    if (result?.timedOut) return { model, ok: false, status: 0, ms: Date.now() - started, error: `probe timeout after ${timeoutMs}ms` }
    return result
  } catch (error) {
    return { model, ok: false, status: 0, ms: Date.now() - started, error: String(error?.message ?? error) }
  } finally { clearTimeout(timer) }
}

// The free pool answers a refusal only after ~50 s of queueing, so probes run a few at a
// time with a generous per-request deadline instead of failing fast and reporting nothing.
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++
      out[index] = await fn(items[index], index)
    }
  })
  await Promise.all(workers)
  return out
}

export async function statusInfo(ctx = {}) {
  const fetchImpl = ctx.fetchImpl ?? fetch
  // R6-P3: honour the host's SPECIFIC account (ctx.account) for the login display instead of the
  // global stored last-login. When the host explicitly passes an account (even anonymous) reflect
  // THAT; only fall back to the store when no host account is given (the standalone tool path).
  const explicit = ctx?.account
  const hasExplicit = explicit !== undefined && explicit !== null
  const account = hasExplicit
    ? (authRefresh(explicit) && authRefresh(explicit) !== "anonymous" ? explicit : null)
    : loadAccount({ directory: ctx.directory ?? "", accountFile: ctx?.accountFile })
  const loginEmail = account ? (account.email || account.access || account.metadata?.email || null) : null
  const loginUid = account ? (account.uid || account.metadata?.uid || null) : null
  const loginSource = hasExplicit ? (account ? "host" : "none") : (account ? "stored" : "none")
  let health = null
  let healthTimer
  try {
    const healthGuard = new Promise((resolve) => { healthTimer = setTimeout(() => resolve({ timedOut: true }), 6_000) })
    const healthProbe = (async () => {
      const res = await fetchImpl(`${WORKER_ORIGIN}/`, { headers: { "user-agent": USER_AGENT }, signal: ctx.signal })
      return { status: res.status, body: (await res.text().catch(() => "")).slice(0, 200) }
    })()
    healthProbe.catch(() => {})
    const h = await Promise.race([healthProbe, healthGuard])
    health = h?.timedOut ? { status: 0, error: "health probe timeout after 6000ms" } : h
  } catch (error) {
    health = { status: 0, error: String(error?.message ?? error) }
  } finally { clearTimeout(healthTimer) }
  // No chat probe by default: the free pool spends 43-52 s on a refusal, which outlives most
  // hosts' tool deadline. Health + login are fast; availability is `rusherai_models`' job.
  const probes = ctx.probe
    ? await mapLimit(["gpt-6-astra"], 1, (m) => pingModel(m, { fetchImpl, signal: ctx.signal, timeoutMs: 45_000 }))
    : []
  return {
    site: SITE_ORIGIN,
    worker: WORKER_ORIGIN,
    workerHealth: health,
    chatEndpoint: CHAT_ENDPOINT,
    models: MODEL_IDS,
    login: { email: loginEmail, uid: loginUid, source: loginSource },
    reachability: probes,
    note: "聊天端点免登录；登录只用于额度/签到/邀请（Firestore users/{uid}）",
  }
}

export async function modelsInfo({ models, ...ctx } = {}) {
  const fetchImpl = ctx.fetchImpl ?? fetch
  // A refusal alone costs ~45 s upstream and the host tool deadline is 55 s, so a single call
  // can only ever measure one model. Extra ids are reported in `remaining` for the next call.
  const requested = Array.isArray(models) ? models : []
  const known = requested.filter(isKnownModel)
  const ignored = requested.filter((m) => !isKnownModel(m)) // B3: don't silently probe a typo as the default
  const list = (known.length ? known : MODEL_IDS).slice(0, 1)
  const out = await mapLimit(list, 1, (m) => pingModel(m, { fetchImpl, signal: ctx.signal, timeoutMs: 50_000 }))
  return {
    checkedAt: new Date().toISOString(),
    total: out.length,
    ok: out.filter((r) => r.ok).length,
    results: out,
    remaining: MODEL_IDS.filter((m) => !list.includes(m)),
    ...(ignored.length ? { ignored, ignoredNote: "这些 id 不在目录里，已跳过（不静默替换成默认模型）" } : {}),
    note: out.length < (known.length || MODEL_IDS.length) ? "工具时限只够测 1 个模型，其余在 remaining 里，下次再测" : undefined,
  }
}

// ---- allowance / check-in -----------------------------------------------------------------

export async function ensureProfile({ idToken, uid, email, displayName, fetchImpl = fetch, signal, repairCode = false }) {
  const existing = await getDoc({ path: `users/${uid}`, idToken, fetchImpl, signal })
  if (existing) {
    // R11 (audit-r11): a profile whose referralCode is empty/missing is a half-written document.
    // Repair it IN PLACE — but only when the caller asks (the referral tool, where the code is
    // actually surfaced). The quota/checkin hot paths must stay read-only and single-read: repairing
    // there would turn a code-less profile into 8 extra doc reads and a thrown collision error, which
    // the usage catch turns into an EMPTY quota card (caught by scripts/check.mjs).
    // The other half-state — profile has a code whose referralCodes/{code} never landed — can no
    // longer be CREATED: the write order below lands the code first.
    const code = String(existing.referralCode ?? "").trim()
    if (code || !repairCode) return { profile: existing, created: false }
    const repaired = await claimCode({ uid, idToken, displayName: existing.displayName ?? "", fetchImpl, signal })
    await patchDoc({ path: `referralCodes/${repaired}`, fields: { uid, displayName: existing.displayName ?? "", photoURL: "", createdAt: Date.now() }, idToken, fetchImpl, signal })
    const profile = { ...existing, referralCode: repaired }
    await patchDoc({ path: `users/${uid}`, fields: { referralCode: repaired }, idToken, fetchImpl, signal })
    return { profile, created: false, repairedCode: repaired }
  }
  // R7-9: a random referral code can collide with an existing one; blindly upserting referralCodes/{code}
  // would overwrite another user's {uid} and steal their future invites. Check existence and regenerate
  // on collision (bounded); reuse a code already owned by this uid, never clobber a different owner.
  const code = await claimCode({ uid, idToken, displayName: displayName || (email ? email.split("@")[0] : "Member"), fetchImpl, signal })
  const profile = initialProfile({ uid, email, displayName, referralCode: code })
  // R11 (audit-r11): write referralCodes/{code} FIRST, then users/{uid}. The old order left a
  // permanent half-state: if the code write failed after the profile landed, every later call saw
  // `existing` and returned, so the account pointed at a code that did not exist and no invite could
  // ever be redeemed. With this order a failure leaves either nothing (clean retry) or an orphan code
  // document owned by this uid — harmless, since a redeemer still binds to a real uid.
  await patchDoc({ path: `referralCodes/${code}`, fields: { uid, displayName: profile.displayName, photoURL: "", createdAt: profile.createdAt }, idToken, fetchImpl, signal })
  await patchDoc({ path: `users/${uid}`, fields: profile, idToken, fetchImpl, signal })
  return { profile, created: true }
}

// Pick a referral code that is free or already owned by this uid (bounded retries). Extracted so the
// create path and the half-written-profile repair share one collision policy.
async function claimCode({ uid, idToken, displayName, fetchImpl, signal }) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = makeReferralCode()
    const holder = await getDoc({ path: `referralCodes/${candidate}`, idToken, fetchImpl, signal })
    if (!holder || holder.uid === uid) return candidate
  }
  throw Object.assign(new Error("referral_code_collision: 无法生成唯一邀请码（已达重试上限）"), { status: 502 })
}

// The site has no daily endpoint: the "activity" is a 7-day allowance window that the client
// itself rolls over. We perform the same roll-over server-side (Firestore) and report exactly
// what changed — no invented "+N tokens claimed today".
export async function checkinInfo(ctx = {}) {
  const fetchImpl = ctx.fetchImpl ?? fetch
  return await withSession(ctx, async ({ idToken, uid, email }, opSignal) => {
    const signal = opSignal ?? ctx.signal
    const { profile, created } = await ensureProfile({ idToken, uid, email, fetchImpl, signal })
    const now = Date.now()
    const summaryBefore = summarizeProfile(profile)
    if (summaryBefore.windowExpired) {
      // R12: the roll-over means "a new week starts", i.e. used→0 and periodStart→now. It used to also
      // rewrite weeklyTokens to the 50M default, which would resurrect a site-reported 0 allowance
      // (a blocked/revoked plan) into a full one — contradicting the honest 0 that summarizeProfile now
      // keeps. The allowance is the SITE's number; the roll-over only resets consumption.
      const fields = { used: 0, periodStart: now, updatedAt: now }
      await patchDoc({ path: `users/${uid}`, fields, idToken, fetchImpl, signal })
      const after = summarizeProfile({ ...profile, ...fields })
      return {
        outcome: "claimed",
        message: `周额度已刷新：used 归零，本周可用 ${after.weeklyTokens.toLocaleString("en-US")} tokens（另有奖励 ${after.bonusTokens.toLocaleString("en-US")}）`,
        profile: after,
        rolledOver: true,
      }
    }
    return {
      outcome: created ? "created" : "already",
      message: created
        ? "账号档案已初始化（50M tokens/周窗口从此刻开始）"
        // R13-D10: use weeklyLeft (not available which includes bonus) for the weekly-window wording.
        : `周窗口内：剩余 ${summaryBefore.weeklyLeft.toLocaleString("en-US")} tokens${summaryBefore.bonusTokens > 0 ? `（另有奖励 ${summaryBefore.bonusTokens.toLocaleString("en-US")}）` : ""}，${formatHours(summaryBefore.msUntilReset)} 后自动刷新`,
      profile: summaryBefore,
      rolledOver: false,
    }
  })
}

// The host calls auth.checkin once per day (Beijing time). Beyond the weekly window roll-over, the
// referral activity is the site's other "签到/活动": auto-claim every pending invite under this account
// so the user need not call claim by hand. Idempotent (claimedRefs dedup + per-uid lock). A failed
// invite read never blocks the weekly roll-over, and never fabricates a claim.
export async function checkinAndClaim(ctx = {}) {
  const started = Date.now()
  const checkin = await checkinInfo(ctx)
  let claim = null
  let claimError = null
  // B2: checkinInfo and referralInfo each carry their own 50 s Firestore hard gate; run serially the
  // worst case is ~100 s, past the host's daily-checkin window (roll-over done, claim half-finished).
  // If the roll-over already ate most of the budget, skip the auto-claim — it is idempotent, so the
  // next day's check-in or a manual `claim` picks it up. Never risk a half-done timeout.
  if (Date.now() - started < 35_000) {
    try {
      claim = await referralInfo({ action: "claim", ...ctx })
    } catch (e) { claimError = String(e?.message ?? e) }
  } else {
    claimError = "周刷新已用尽本次预算，邀请奖励留待下次签到或手动 claim"
  }
  const claimed = claim?.claimed ?? 0
  const credit = claimed > 0 ? claim.bonus : undefined
  const periodEnds = checkin.profile?.periodEnds
  // R8-2: a malformed period would make `new Date(...).toISOString()` throw RangeError and turn a
  // successful check-in into a `failed` outcome. Omit the key instead.
  const until = isoDateOrNull(periodEnds) ?? undefined
  // R13-D9: contract §P4 requires outcome:"failed" when any sub-action fails. The roll-over is
  // already persisted (idempotent), so the host retrying hits the "already" fast-path next time.
  const outcome = claimError ? "failed" : (checkin.rolledOver || claimed > 0 ? "claimed" : "done")
  const parts = [checkin.message]
  if (claimed > 0) parts.push(`自动领取 ${claimed} 个邀请奖励 +${credit.toLocaleString("en-US")} tokens`)
  else if (claimError) parts.push(`邀请自动领取跳过：${claimError}`)
  return {
    outcome,
    message: parts.join("；"),
    ...(credit != null ? { credit } : {}),
    ...(until ? { until } : {}),
    profile: checkin.profile,
    rolledOver: checkin.rolledOver,
    claimed,
  }
}

export async function balanceInfo(ctx = {}) {
  const fetchImpl = ctx.fetchImpl ?? fetch
  return await withSession(ctx, async ({ idToken, uid, email }, opSignal) => {
    const signal = opSignal ?? ctx.signal
    const { profile, created } = await ensureProfile({ idToken, uid, email, fetchImpl, signal })
    const summary = summarizeProfile(profile)
    let referrals = []
    let invitesQueryError = null
    try {
      // R12: ask for 21 to tell "exactly 20" from "more than 20". With limit:20 a ledger holding
      // EXACTLY 20 invites was reported as truncated, so the card warned about hidden invitees that
      // did not exist. Only a 21st row proves there is more.
      referrals = await runQuery({ collection: "referrals", field: "referrerUid", value: uid, idToken, limit: 21, fetchImpl, signal })
    } catch (e) { invitesQueryError = String(e?.message ?? e) } // A6: failed read ≠ zero invites
    return {
      profile: summary,
      profileCreated: created,
      referralCode: summary.referralCode,
      referralLink: summary.referralCode ? `${SITE_ORIGIN}/?ref=${summary.referralCode}` : null,
      invites: summary.referralCount ?? referrals.length, // B4: authoritative counter, not the limit-truncated row count
      invitees: referrals.slice(0, 10).map((r) => ({ name: r.newUserName ?? "", at: r.createdAt ?? 0 })),
      // R13-D2-data: threshold must match the slice limit, not the query limit.
      ...(referrals.length > 10 ? { inviteesTruncated: true } : {}),
      ...(invitesQueryError ? { invitesQueryError } : {}),
      weeklyResetInMs: summary.msUntilReset,
    }
  })
}

// ---- referral activity ---------------------------------------------------------------------

// Measured rules (see README "邀请活动的真实边界"): a client may only write its own
// users/{uid}; writing users/{inviterUid} (even just bonusTokens) is rejected 403, so the
// invitee cannot credit the inviter. `referrals/{id}` is create-only and its id must equal
// the caller's uid. What stays possible, and what the site intends, is: the inviter claims
// one bonus per recorded invitee from their own document. `claim` does exactly that.
// R11: an explicit resume cursor for capped reads. The 0.2.13 claim re-read the ledger from the FIRST
// row every time, so with >1000 invites rows 1001+ were permanently invisible — repeated claims only
// re-scanned the same first 1000. pendingInvites now forwards `cursor` (a referrals document's full
// name, from a previous nextCursor) into runQueryAll's initial cursorAfter and hands back the fresh
// nextCursor + truncated so the caller can continue exactly where the scan stopped. The cursor is
// NEVER persisted in the profile: new invites can be inserted anywhere in __name__ order, so a stored
// cursor would skip rows inserted before it; each new scan starts from the head unless the caller
// explicitly continues a truncated read.
async function pendingInvites({ uid, idToken, profile, fetchImpl, signal, cursor = null }) {
  let rows = []
  let truncated = false
  let nextCursor = null
  let queryError = null
  try {
    // R8-3 / R9-2: read the WHOLE ledger. A single limit:100 read saturated permanently after 100 invites:
    // `fresh` went empty forever and the claim reported "every row already claimed" while invite
    // #101+ was silently never credited. runQueryAll pages via a startAt document cursor and de-dupes.
    const res = await runQueryAll({ collection: "referrals", field: "referrerUid", value: uid, cursorAfter: cursor, idToken, fetchImpl, signal })
    rows = res.rows
    truncated = Boolean(res.truncated)
    nextCursor = res.nextCursor ?? null
  } catch (e) { queryError = String(e?.message ?? e) } // A6: a failed read is NOT "no invites"
  const claimed = new Set(Array.isArray(profile?.claimedRefs) ? profile.claimedRefs : [])
  // R11 (audit-r11 P5): de-dupe WITHIN the batch by newUserUid, not just against claimedRefs. The
  // ledger doc id is normally the invitee's uid, so one invitee = one row; but the rules allow any
  // field, and two distinct doc names carrying the same newUserUid used to yield fresh.length=2 →
  // bonus +10M / referralCount +2 for a single invitee (arrayUnion deduped the refs, so the row
  // looked claimed while the bonus stayed doubled). Keep the first row per invitee.
  const fresh = []
  const seenFresh = new Set()
  for (const r of rows) {
    if (!r.newUserUid || claimed.has(r.newUserUid) || seenFresh.has(r.newUserUid)) continue
    seenFresh.add(r.newUserUid)
    fresh.push(r)
  }
  return { rows, fresh, claimed, queryError, truncated, nextCursor }
}

export async function referralInfo({ code = "", action = "", cursor = "", ...ctx } = {}) {
  return await withSession(ctx, (session, opSignal) => referralInfoAuthed({ code, action, cursor, ctx, session, opSignal }))
}

async function referralInfoAuthed({ code, action, cursor = "", ctx, session, opSignal }) {
  const { idToken, uid, email } = session
  const fetchImpl = ctx.fetchImpl ?? fetch
  const signal = opSignal ?? ctx.signal
  const { profile } = await ensureProfile({ idToken, uid, email, fetchImpl, signal, repairCode: true })
  const summary = summarizeProfile(profile)
  const wanted = String(code ?? "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "")
  const mode = String(action ?? "").trim().toLowerCase() || (wanted ? "redeem" : "info")
  // A5: an unknown action (e.g. a typo "calim") used to fall through to the redeem branch and write
  // the create-only ledger + bind referredBy — PERMANENT. Reject anything outside the enum instead of
  // guessing intent (the schema enum is only the first line of defence; execute must re-validate).
  if (!["info", "claim", "redeem"].includes(mode)) {
    const err = new Error(`action 只能是 info / claim / redeem（收到 "${mode}"）；不猜测意图，以免误兑换造成不可逆绑定`)
    err.code = "invalid_request"
    throw err
  }

  // R11: validate the continuation cursor before the ledger query. info and claim may resume a
  // previously truncated scan; redeem never pages a ledger so a cursor there is meaningless.
  const prefix = "projects/aichat-1a829/databases/(default)/documents/referrals/"
  if (typeof cursor !== "string" || (cursor && (!cursor.startsWith(prefix) || !/^[^/\s]+$/.test(cursor.slice(prefix.length))))) {
    throw Object.assign(new Error("cursor 无效：请原样传入本项目 referrals 完整文档 name（上次的 nextCursor）"), { code: "invalid_request" })
  }
  const cursorArg = cursor || null
  if (cursorArg && mode === "redeem") {
    const err = new Error("cursor 只用于 info / claim 的续页读取，redeem 不接受 cursor")
    err.code = "invalid_request"
    throw err
  }

  if (mode === "claim") {
    // Serialize read+commit across isolates with a per-uid lockfile, and RE-READ the profile inside
    // the lock: the atomic increment prevents lost updates, but two concurrent claims that both read
    // claimedRefs=[] would each increment +5M (appendMissingElements dedups the array, not the
    // increment). The lock + fresh read closes that local double-claim window (P2-14). A claim racing
    // the site's own web UI still can't be fully serialized without a server precondition (rules
    // forbid readWrite transactions here), so this narrows — not eliminates — cross-client races.
    return await withClaimLock(uid, async () => {
      const liveProfile = (await getDoc({ path: `users/${uid}`, idToken, fetchImpl, signal })) ?? profile
      const liveSummary = summarizeProfile(liveProfile)
      const { rows, fresh, claimed, queryError, truncated, nextCursor } = await pendingInvites({ uid, idToken, profile: liveProfile, fetchImpl, signal, cursor: cursorArg })
      if (queryError) {
        // A6: never claim (or report "no invites") on a FAILED ledger read — surface the error so the
        // caller retries instead of acting on a silently-empty result.
        const err = new Error(`邀请流水查询失败，未领取（可重试）：${queryError}`)
        err.code = "upstream_error"
        throw err
      }
      // R10-3 / R11: a capped read is not a complete read — say so, and say HOW to continue. A blind
      // re-claim without the cursor re-scans the same first 1000 rows forever (rows 1001+ stay
      // invisible); the returned nextCursor is the only way past the cap.
      const continueHint = truncated && nextCursor
        ? `本次读取已截断，后续流水尚未确认：请带 cursor="${nextCursor}" 再次执行 claim 续页领取（不要不带 cursor 盲目重试）`
        : ""
      const truncatedNote = truncated ? (continueHint ? `（${continueHint}）` : "（单次读取达上限且无法续页：读取不完整）") : ""
      if (!fresh.length) {
        return {
          action: "claim",
          claimed: 0,
          pending: rows.length,
          message: rows.length
            ? `本次读取范围内没有新的待领邀请（${rows.length} 条流水都已领过）${truncatedNote}`
            : `名下还没有邀请流水：把你的邀请码发给别人，对方兑换后就能领${truncatedNote}`,
          profile: liveSummary,
          truncated,
          nextCursor,
          ...(continueHint ? { continueWithCursor: nextCursor, continueHint } : {}),
        }
      }
      const bonus = fresh.length * REFERRAL_BONUS
      const newUids = fresh.map((f) => f.newUserUid)
      // Atomic server-side increment + arrayUnion: no lost update vs a read-modify-write of absolute
      // values. No precondition: rules reject readWrite transactions, blind atomic commit is allowed
      // (recon measured 200).
      await commit({
        idToken, fetchImpl, signal,
        writes: [{
          update: `users/${uid}`,
          fields: { updatedAt: Date.now() },
          transform: [
            { field: "bonusTokens", increment: bonus },
            { field: "referralCount", increment: fresh.length },
            { field: "claimedRefs", appendMissingElements: newUids },
          ],
        }],
      })
      const fields = {
        bonusTokens: liveSummary.bonusTokens + bonus,
        referralCount: liveSummary.referralCount + fresh.length,
        claimedRefs: [...claimed, ...newUids],
      }
      return {
        action: "claim",
        claimed: fresh.length,
        bonus,
        claimable: fresh.map((f) => ({ uid: f.newUserUid, name: f.newUserName ?? "", at: f.createdAt ?? 0 })),
        profile: summarizeProfile({ ...liveProfile, ...fields }),
        truncated,
        nextCursor,
        ...(continueHint ? { continueWithCursor: nextCursor, continueHint } : {}),
        note: `邀请人自领：每个有效邀请 +${REFERRAL_BONUS.toLocaleString("en-US")} tokens（原子 increment 写回自己的 bonusTokens）${continueHint ? `（${continueHint}）` : truncated ? "（读取达上限且无法续页：读取不完整）" : ""}`,
      }
    }, signal)
  }

  if (mode === "info") {
    const { rows, fresh, queryError, truncated, nextCursor } = await pendingInvites({ uid, idToken, profile, fetchImpl, signal, cursor: cursorArg })
    // E2: "who invited me" — the bound code's public referralCodes/{code} doc carries the inviter's
    // display name. One extra read, only when this account is actually bound to an inviter.
    let invitedBy = null
    if (summary.referredBy) {
      const fallback = { code: summary.referredBy, name: "", uid: profile.referredByUid ?? null }
      try {
        const inv = await getDoc({ path: `referralCodes/${summary.referredBy}`, idToken, fetchImpl, signal })
        invitedBy = inv ? { code: summary.referredBy, name: inv.displayName ?? "", uid: inv.uid ?? fallback.uid } : fallback
      } catch { invitedBy = fallback }
    }
    return {
      action: "info",
      ownCode: summary.referralCode,
      shareUrl: summary.referralCode ? `${SITE_ORIGIN}/?ref=${summary.referralCode}` : null,
      bonusTokens: summary.bonusTokens,
      referralCount: summary.referralCount,
      invitees: rows.length,
      pendingClaim: fresh.length,
      truncated,
      nextCursor,
      ...(truncated ? { invitesTruncated: true } : {}),
      ...(nextCursor ? { continueHint: `本次读取已截断，invitees/pendingClaim 只覆盖已读部分：请带 cursor="${nextCursor}" 继续 info/claim 读取后续流水（不要不带 cursor 盲目重试）` } : {}),
      ...(invitedBy ? { invitedBy } : {}),
      ...(queryError ? { invitesQueryError: queryError } : {}),
      rule: `每个有效邀请 +${REFERRAL_BONUS.toLocaleString("en-US")} tokens（邀请人自领：action=claim）`,
      usage: "兑换别人的邀请码：code=RUSHXXXXXX；领自己的邀请奖励：action=claim；读取截断时带 cursor=<上次返回的 nextCursor> 续页",
    }
  }

  if (wanted.length < 4) {
    const err = new Error("邀请码格式不对（站点格式形如 RUSHXXXXXX）")
    err.code = "invalid_request"
    throw err
  }
  if (summary.referredBy) {
    return { action: "noop", reason: "这个账号已经兑换过邀请码", referredBy: summary.referredBy, bonusTokens: summary.bonusTokens }
  }
  const target = await getDoc({ path: `referralCodes/${wanted}`, idToken, fetchImpl, signal })
  if (!target || !target.uid) {
    const err = new Error("这个邀请码不存在")
    err.code = "not_found"
    throw err
  }
  if (target.uid === uid) {
    const err = new Error("不能兑换自己的邀请码")
    err.code = "invalid_request"
    throw err
  }

  const now = Date.now()
  // Write the create-only ledger row FIRST (keyed by the caller's uid). getDoc returns null ONLY on
  // 404; a 403/5xx/network error propagates rather than being mistaken for "absent" (P2-13), so we
  // never blindly PATCH a create-only doc we failed to read. If the ledger write fails the account is
  // NOT yet bound, so the user can retry (P2-8).
  const existingLedger = await getDoc({ path: `referrals/${uid}`, idToken, fetchImpl, signal })
  let ledger = "written"
  if (existingLedger) {
    // The ledger is create-only and permanent. If it already records a DIFFERENT inviter — or is
    // malformed and records none (R4-4: binding then forks with NO inviter able to claim) — binding
    // a new code would fork ledger vs binding (P1-B). Only a same-inviter retry is idempotent.
    if (existingLedger.referrerUid !== target.uid) {
      const err = new Error(`这个账号已有一条指向其他邀请人的邀请流水（${existingLedger.referrerCode ?? existingLedger.referrerUid ?? "邀请人字段缺失"}），不能改绑到 ${wanted}；流水不可改写`)
      err.code = "invalid_request"
      throw err
    }
    ledger = "exists"
  } else {
    try {
      await patchDoc({
        path: `referrals/${uid}`,
        idToken, fetchImpl, signal,
        fields: {
          referrerUid: target.uid, referrerCode: wanted, referrerName: target.displayName ?? "RusherAI member",
          referrerPhotoURL: target.photoURL ?? "", newUserUid: uid, newUserName: summary.displayName ?? "",
          newUserPhotoURL: "", createdAt: now,
        },
      })
    } catch (error) {
      const err = new Error(`邀请流水写入失败，尚未绑定邀请关系，可重试：${error?.message ?? error}`)
      err.code = "upstream_error"
      throw err
    }
  }
  await patchDoc({ path: `users/${uid}`, fields: { referredBy: wanted, referredByUid: target.uid, updatedAt: now }, idToken, fetchImpl, signal })
  return {
    action: "redeemed",
    code: wanted,
    inviter: { uid: target.uid, name: target.displayName ?? "" },
    bonus: REFERRAL_BONUS,
    profile: summarizeProfile({ ...profile, referredBy: wanted, referredByUid: target.uid }),
    ledger,
    note: `已绑定邀请关系；奖励 ${REFERRAL_BONUS.toLocaleString("en-US")} tokens 记在邀请人名下，由对方用 action=claim 自领（Firestore 规则不允许第三方写他人 bonusTokens，实测 403）`,
  }
}

// ---- helpers ------------------------------------------------------------------------------

// Cross-isolate claim lock: the gateway spawns a fresh isolate per request, so an in-memory mutex
// would not serialize two concurrent claims. An O_EXCL lockfile (per uid) does; a stale lock left by
// a crashed isolate is reclaimed after CLAIM_LOCK_STALE_MS so a crash cannot deadlock claims forever.
// R4-3: the stale window must outlive the host tool deadline (55 s) or a LIVE slow claim gets
// reclaimed; and release is TOKEN-CHECKED — a slow original holder whose lock was stale-reclaimed
// must not delete the NEW holder's lock in its finally (the classic distributed-lock bug).
const CLAIM_LOCK_STALE_MS = 60_000
export async function withClaimLock(uid, fn, signal) {
  const lockFile = path.join(os.tmpdir(), `magpie-rusherai-claim-${uid}.lock`)
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  let acquired = false
  for (let attempt = 0; attempt < 40 && !acquired; attempt++) {
    // R8-6 (Q7): a cancelled caller must stop waiting for the lock instead of burning the full
    // bounded wait. The wait itself is signal-aware now, so ctx.abort wakes it immediately.
    if (signal?.aborted) throw signal.reason ?? new Error("aborted")
    try { writeFileSync(lockFile, token, { flag: "wx" }); acquired = true } catch (e) {
      if (e?.code !== "EEXIST") throw e
      try {
        if (Date.now() - statSync(lockFile).mtimeMs > CLAIM_LOCK_STALE_MS) {
          // A1: reclaim by ATOMIC rename, not stat→unlink. Only one waiter's rename succeeds; the
          // losers' rename fails (ENOENT) and they re-poll, so two waiters can never both delete the
          // stale file and both create a new lock (the stat→unlink cross-process double-entry race
          // that let two claims into the critical section → double-credit).
          const reclaim = `${lockFile}.reclaim.${token}`
          try { renameSync(lockFile, reclaim); unlinkSync(reclaim); continue } catch { /* another waiter reclaimed first */ }
        }
      } catch { /* vanished */ }
      await sleepWithSignal(150, signal)
    }
  }
  if (!acquired) { const err = new Error("领取正在进行中（另一个会话持有锁），请稍后重试"); err.code = "rate_limit"; throw err }
  try { return await fn() } finally {
    // Only delete OUR lock: if a stale reclaim replaced it while fn ran slow, the file now carries
    // the new holder's token and must survive.
    try { if (readFileSync(lockFile, "utf8") === token) unlinkSync(lockFile) } catch { /* already gone */ }
  }
}

// A sleep that wakes on abort, so lock waits and polling loops honour ctx.abort (R8-6/Q7).
function sleepWithSignal(ms, signal) {
  if (!signal) return new Promise((r) => setTimeout(r, ms))
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("aborted"))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener?.("abort", onAbort); resolve() }, ms)
    const onAbort = () => { clearTimeout(timer); reject(signal.reason ?? new Error("aborted")) }
    signal.addEventListener?.("abort", onAbort, { once: true })
  })
}

export function formatHours(ms) {
  const hours = Math.max(0, Math.round((Number(ms) || 0) / 3_600_000))
  if (hours < 48) return `${hours} 小时`
  return `${Math.round(hours / 24)} 天`
}

export { idTokenFrom, refreshSession, WEEK_MS, toFirestore }
