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
import { USER_AGENT, extractText } from "./relay.mjs"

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
    const text = await res.text().catch(() => "")
    let payload = {}
    let parsedJson = false
    try { payload = JSON.parse(text); parsedJson = payload && typeof payload === "object" } catch { payload = { raw: text.slice(0, 200) } }
    const message = payload?.error ?? payload?.message ?? ""
    const msgText = typeof message === "string" ? message : JSON.stringify(message)
    // R6-P3: a 200 carrying an error envelope (CF challenge / hidden business error) is NOT a success.
    // ok must reflect the envelope, else the availability probe reports a false positive.
    const hasError = Boolean(payload?.error)
    // R8-5 / R9-1 / R10-2 (N6 family): a 200 with NO content is not a working model either — the site's
    // success frame always carries text. Use the SAME extractText shape list as the relay so any envelope
    // the worker actually sends is judged by its real payload, not by a hand-rolled two-key check that
    // could false-negative a legitimate choices-shaped reply.
    // R10-2 closes the non-JSON blind spot: the old raw branch trusted res.ok for ANY unreadable body, so
    // an EMPTY 200, a CF-challenge HTML page or an SSE stream of error frames all reported ok:true.
    // Now a non-JSON body is only judged ok when it is SSE/plain carrying actual text and no error frame;
    // JSON is judged by extractText exactly as before. text/html or other binary-ish types never count.
    let textVerdict
    if (parsedJson) {
      textVerdict = Boolean(extractText(payload).trim())
    } else {
      // R10-2: only plain-text / SSE bodies are human-readable answers. text/html (CF challenge),
      // unparsed JSON-ish garbage and empty bodies are never a working model. (An empty content-type
      // is allowed through — some CDNs omit it — but the body still has to carry text.)
      const ctype = String(res.headers?.get?.("content-type") ?? "").toLowerCase()
      const isPlainOrSse = ctype === "" || ctype.includes("text/plain") || ctype.includes("event-stream")
      if (!isPlainOrSse) {
        textVerdict = false
      } else {
        // SSE or plain text: fold every `data:` frame and judge by extractText; any error frame fails.
        const frames = [...text.matchAll(/^data:\s*(.+)$/gm)].map((m) => m[1]).filter((l) => l !== "[DONE]")
        const framePayloads = []
        let frameErr = ""
        for (const f of frames) {
          try { const p = JSON.parse(f); framePayloads.push(p); if (p?.error) frameErr = String(p.error) } catch { framePayloads.push({ raw: f }) }
        }
        const combined = framePayloads.length ? framePayloads : [{ text }]
        textVerdict = !frameErr && combined.some((p) => extractText(p).trim())
      }
    }
    const ok = res.ok && !hasError && textVerdict
    return {
      model,
      ok,
      status: res.status,
      ms: Date.now() - started,
      ...(ok ? {} : { error: String(msgText).slice(0, 240) || (res.ok && !hasError ? "响应为空（无正文）" : "") }),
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

export async function ensureProfile({ idToken, uid, email, displayName, fetchImpl = fetch, signal }) {
  const existing = await getDoc({ path: `users/${uid}`, idToken, fetchImpl, signal })
  if (existing) return { profile: existing, created: false }
  // R7-9: a random referral code can collide with an existing one; blindly upserting referralCodes/{code}
  // would overwrite another user's {uid} and steal their future invites. Check existence and regenerate
  // on collision (bounded); reuse a code already owned by this uid, never clobber a different owner.
  let code = null
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = makeReferralCode()
    const holder = await getDoc({ path: `referralCodes/${candidate}`, idToken, fetchImpl, signal })
    if (!holder || holder.uid === uid) { code = candidate; break }
  }
  if (!code) throw Object.assign(new Error("referral_code_collision: 无法生成唯一邀请码（已达重试上限）"), { status: 502 })
  const profile = initialProfile({ uid, email, displayName, referralCode: code })
  await patchDoc({ path: `users/${uid}`, fields: profile, idToken, fetchImpl, signal })
  await patchDoc({ path: `referralCodes/${code}`, fields: { uid, displayName: profile.displayName, photoURL: "", createdAt: profile.createdAt }, idToken, fetchImpl, signal })
  return { profile, created: true }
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
      const fields = { used: 0, weeklyTokens: WEEKLY_TOKENS, periodStart: now, updatedAt: now }
      await patchDoc({ path: `users/${uid}`, fields, idToken, fetchImpl, signal })
      const after = summarizeProfile({ ...profile, ...fields })
      return {
        outcome: "claimed",
        message: `周额度已刷新：used 归零，本周可用 ${WEEKLY_TOKENS.toLocaleString("en-US")} tokens（另有奖励 ${after.bonusTokens.toLocaleString("en-US")}）`,
        profile: after,
        rolledOver: true,
      }
    }
    return {
      outcome: created ? "created" : "already",
      message: created
        ? "账号档案已初始化（50M tokens/周窗口从此刻开始）"
        : `周窗口内：剩余 ${summaryBefore.available.toLocaleString("en-US")} tokens，${formatHours(summaryBefore.msUntilReset)} 后自动刷新`,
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
  const outcome = checkin.rolledOver || claimed > 0 ? "claimed" : "done"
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
      referrals = await runQuery({ collection: "referrals", field: "referrerUid", value: uid, idToken, limit: 20, fetchImpl, signal })
    } catch (e) { invitesQueryError = String(e?.message ?? e) } // A6: failed read ≠ zero invites
    return {
      profile: summary,
      profileCreated: created,
      referralCode: summary.referralCode,
      referralLink: summary.referralCode ? `${SITE_ORIGIN}/?ref=${summary.referralCode}` : null,
      invites: summary.referralCount ?? referrals.length, // B4: authoritative counter, not the limit:20-truncated row count
      invitees: referrals.slice(0, 10).map((r) => ({ name: r.newUserName ?? "", at: r.createdAt ?? 0 })),
      ...(referrals.length >= 20 ? { inviteesTruncated: true } : {}),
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
async function pendingInvites({ uid, idToken, profile, fetchImpl, signal }) {
  let rows = []
  let truncated = false
  let queryError = null
  try {
    // R8-3 / R9-2: read the WHOLE ledger. A single limit:100 read saturated permanently after 100 invites:
    // `fresh` went empty forever and the claim reported "every row already claimed" while invite
    // #101+ was silently never credited. runQueryAll pages via a startAt document cursor and de-dupes.
    const res = await runQueryAll({ collection: "referrals", field: "referrerUid", value: uid, idToken, fetchImpl, signal })
    rows = res.rows
    truncated = Boolean(res.truncated)
  } catch (e) { queryError = String(e?.message ?? e) } // A6: a failed read is NOT "no invites"
  const claimed = new Set(Array.isArray(profile?.claimedRefs) ? profile.claimedRefs : [])
  const fresh = rows.filter((r) => r.newUserUid && !claimed.has(r.newUserUid))
  return { rows, fresh, claimed, queryError, truncated }
}

export async function referralInfo({ code = "", action = "", ...ctx } = {}) {
  return await withSession(ctx, (session, opSignal) => referralInfoAuthed({ code, action, ctx, session, opSignal }))
}

async function referralInfoAuthed({ code, action, ctx, session, opSignal }) {
  const { idToken, uid, email } = session
  const fetchImpl = ctx.fetchImpl ?? fetch
  const signal = opSignal ?? ctx.signal
  const { profile } = await ensureProfile({ idToken, uid, email, fetchImpl, signal })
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
      const { rows, fresh, claimed, queryError, truncated } = await pendingInvites({ uid, idToken, profile: liveProfile, fetchImpl, signal })
      if (queryError) {
        // A6: never claim (or report "no invites") on a FAILED ledger read — surface the error so the
        // caller retries instead of acting on a silently-empty result.
        const err = new Error(`邀请流水查询失败，未领取（可重试）：${queryError}`)
        err.code = "upstream_error"
        throw err
      }
      // R10-3: a capped read is not a complete read — say so instead of reporting "all claimed".
      const truncatedNote = truncated
        ? `（单次读取上限 1000 条，剩余邀请请再次执行 claim 领取）`
        : ""
      if (!fresh.length) {
        return {
          action: "claim",
          claimed: 0,
          pending: rows.length,
          message: rows.length
            ? `没有新的待领邀请（${rows.length} 条流水都已领过）${truncatedNote}`
            : `名下还没有邀请流水：把你的邀请码发给别人，对方兑换后就能领${truncatedNote}`,
          profile: liveSummary,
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
        note: `邀请人自领：每个有效邀请 +${REFERRAL_BONUS.toLocaleString("en-US")} tokens（原子 increment 写回自己的 bonusTokens）${truncated ? "（单次读取上限 1000 条，剩余邀请请再次 claim）" : ""}`,
      }
    }, signal)
  }

  if (mode === "info") {
    const { rows, fresh, queryError, truncated } = await pendingInvites({ uid, idToken, profile, fetchImpl, signal })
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
      ...(truncated ? { invitesTruncated: true } : {}),
      ...(invitedBy ? { invitedBy } : {}),
      ...(queryError ? { invitesQueryError: queryError } : {}),
      rule: `每个有效邀请 +${REFERRAL_BONUS.toLocaleString("en-US")} tokens（邀请人自领：action=claim）`,
      usage: "兑换别人的邀请码：code=RUSHXXXXXX；领自己的邀请奖励：action=claim",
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
