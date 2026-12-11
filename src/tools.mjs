// Tools + hooks body. Everything here talks to the site's real backend:
//   * chat availability  -> worker /api/chat
//   * balance / check-in -> Firestore users/{uid}
//   * referral activity  -> Firestore referralCodes / referrals
//
// Contract reminders: `execute(args, ctx)` returns a plain JSON-serialisable object (the host
// serialises it; never return a JSON string), must pass ctx.abort through, and must never invent
// a "claimed" result when nothing was actually credited.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs"
import path from "node:path"
import os from "node:os"
import {
  WEEK_MS, WEEKLY_TOKENS, REFERRAL_BONUS,
  authRefresh, cachedSession, commit, getDoc, idTokenFrom, initialProfile, makeReferralCode,
  patchDoc, refreshSession, runQuery, summarizeProfile, toFirestore,
} from "./firebase.mjs"
import { CHAT_ENDPOINT, MODEL_IDS, SITE_ORIGIN, WORKER_ORIGIN, isKnownModel } from "./provider.mjs"
import { USER_AGENT } from "./relay.mjs"

export const STORE_DIR = path.join(os.homedir(), ".config", "magpie")
export const STORE_FILE = path.join(STORE_DIR, "rusherai-account.json")

export function saveAccount(record) {
  try {
    mkdirSync(STORE_DIR, { recursive: true })
    // The file holds a Firebase refresh token — owner-only (0600), not world-readable.
    writeFileSync(STORE_FILE, JSON.stringify(record, null, 2), { encoding: "utf8", mode: 0o600 })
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
  const account = loadAccount({ directory: ctx?.directory ?? "", accountFile: ctx?.accountFile })
  if (!account || !authRefresh(account)) {
    const err = new Error("当前是匿名通道（聊天可用，但没有账号）：额度/签到/邀请需要一个 Firestore 账号，在 magpie 的 RusherAI 卡片里选「邮箱 + 密码」登录一次即可")
    err.code = "sign_in_required"
    throw err
  }
  return account
}

async function sessionOf(ctx) {
  const account = requireAccount(ctx)
  const fresh = await cachedSession({ refreshToken: authRefresh(account), fetchImpl: ctx?.fetchImpl ?? fetch, signal: ctx?.signal })
  if (fresh.refreshToken && fresh.refreshToken !== authRefresh(account)) {
    saveAccount({ ...account, refresh: fresh.refreshToken, idToken: undefined, uid: fresh.uid || account.uid })
  }
  return { idToken: fresh.idToken, uid: fresh.uid || account.uid, email: account.email ?? "" }
}

// ---- chat availability --------------------------------------------------------------------

export async function pingModel(model, { fetchImpl = fetch, signal, timeoutMs = 90_000 } = {}) {
  const started = Date.now()
  const abort = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([signal, abort]) : abort
  try {
    const res = await fetchImpl(CHAT_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json", origin: SITE_ORIGIN, "user-agent": USER_AGENT },
      body: JSON.stringify({ messages: [{ role: "user", content: "ping" }], modelId: model, stream: false }),
      signal: combined,
    })
    const text = await res.text().catch(() => "")
    let payload = {}
    try { payload = JSON.parse(text) } catch { payload = { raw: text.slice(0, 200) } }
    const message = payload?.error ?? payload?.message ?? ""
    return {
      model,
      ok: res.ok,
      status: res.status,
      ms: Date.now() - started,
      ...(res.ok ? {} : { error: String(message).slice(0, 240) }),
    }
  } catch (error) {
    return { model, ok: false, status: 0, ms: Date.now() - started, error: String(error?.message ?? error) }
  }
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
  const account = loadAccount({ directory: ctx.directory ?? "" })
  let health = null
  try {
    const res = await fetchImpl(`${WORKER_ORIGIN}/`, { headers: { "user-agent": USER_AGENT }, signal: ctx.signal })
    health = { status: res.status, body: (await res.text().catch(() => "")).slice(0, 200) }
  } catch (error) {
    health = { status: 0, error: String(error?.message ?? error) }
  }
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
    login: account ? { email: account.email || null, uid: account.uid || null, source: "stored" } : { email: null, uid: null, source: "none" },
    reachability: probes,
    note: "聊天端点免登录；登录只用于额度/签到/邀请（Firestore users/{uid}）",
  }
}

export async function modelsInfo({ models, ...ctx } = {}) {
  const fetchImpl = ctx.fetchImpl ?? fetch
  // A refusal alone costs ~45 s upstream and the host tool deadline is 55 s, so a single call
  // can only ever measure one model. Extra ids are reported in `remaining` for the next call.
  const known = Array.isArray(models) ? models.filter(isKnownModel) : []
  const list = (known.length ? known : MODEL_IDS).slice(0, 1)
  const out = await mapLimit(list, 1, (m) => pingModel(m, { fetchImpl, signal: ctx.signal, timeoutMs: 50_000 }))
  return {
    checkedAt: new Date().toISOString(),
    total: out.length,
    ok: out.filter((r) => r.ok).length,
    results: out,
    remaining: MODEL_IDS.filter((m) => !list.includes(m)),
    note: out.length < (known.length || MODEL_IDS.length) ? "工具时限只够测 1 个模型，其余在 remaining 里，下次再测" : undefined,
  }
}

// ---- allowance / check-in -----------------------------------------------------------------

export async function ensureProfile({ idToken, uid, email, displayName, fetchImpl = fetch, signal }) {
  const existing = await getDoc({ path: `users/${uid}`, idToken, fetchImpl, signal })
  if (existing) return { profile: existing, created: false }
  const code = makeReferralCode()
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
  const signal = ctx.signal
  const { idToken, uid, email } = await sessionOf(ctx)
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
}

export async function balanceInfo(ctx = {}) {
  const fetchImpl = ctx.fetchImpl ?? fetch
  const signal = ctx.signal
  const { idToken, uid, email } = await sessionOf(ctx)
  const { profile, created } = await ensureProfile({ idToken, uid, email, fetchImpl, signal })
  const summary = summarizeProfile(profile)
  let referrals = []
  try {
    referrals = await runQuery({ collection: "referrals", field: "referrerUid", value: uid, idToken, limit: 20, fetchImpl, signal })
  } catch { referrals = [] }
  return {
    profile: summary,
    profileCreated: created,
    referralCode: summary.referralCode,
    referralLink: summary.referralCode ? `${SITE_ORIGIN}/?ref=${summary.referralCode}` : null,
    invites: referrals.length,
    invitees: referrals.slice(0, 10).map((r) => ({ name: r.newUserName ?? "", at: r.createdAt ?? 0 })),
    weeklyResetInMs: summary.msUntilReset,
  }
}

// ---- referral activity ---------------------------------------------------------------------

// Measured rules (see README "邀请活动的真实边界"): a client may only write its own
// users/{uid}; writing users/{inviterUid} (even just bonusTokens) is rejected 403, so the
// invitee cannot credit the inviter. `referrals/{id}` is create-only and its id must equal
// the caller's uid. What stays possible, and what the site intends, is: the inviter claims
// one bonus per recorded invitee from their own document. `claim` does exactly that.
async function pendingInvites({ uid, idToken, profile, fetchImpl, signal }) {
  let rows = []
  try {
    rows = await runQuery({ collection: "referrals", field: "referrerUid", value: uid, idToken, limit: 100, fetchImpl, signal })
  } catch { rows = [] }
  const claimed = new Set(Array.isArray(profile?.claimedRefs) ? profile.claimedRefs : [])
  const fresh = rows.filter((r) => r.newUserUid && !claimed.has(r.newUserUid))
  return { rows, fresh, claimed }
}

export async function referralInfo({ code = "", action = "", ...ctx } = {}) {
  const fetchImpl = ctx.fetchImpl ?? fetch
  const signal = ctx.signal
  const { idToken, uid, email } = await sessionOf(ctx)
  const { profile } = await ensureProfile({ idToken, uid, email, fetchImpl, signal })
  const summary = summarizeProfile(profile)
  const wanted = String(code ?? "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "")
  const mode = String(action ?? "").trim().toLowerCase() || (wanted ? "redeem" : "info")

  if (mode === "claim") {
    const { rows, fresh, claimed } = await pendingInvites({ uid, idToken, profile, fetchImpl, signal })
    if (!fresh.length) {
      return {
        action: "claim",
        claimed: 0,
        pending: rows.length,
        message: rows.length
          ? `没有新的待领邀请（${rows.length} 条流水都已领过）`
          : "名下还没有邀请流水：把你的邀请码发给别人，对方兑换后就能领",
        profile: summary,
      }
    }
    const bonus = fresh.length * REFERRAL_BONUS
    const newUids = fresh.map((f) => f.newUserUid)
    // Atomic server-side increment + arrayUnion (appendMissingElements): concurrent claims — or the
    // site's own increment racing ours — can no longer lose updates or double-credit, which a
    // read-modify-write of absolute values would (P2-7). No precondition: rules reject readWrite
    // transactions here, but a blind atomic commit with transforms is allowed (recon measured 200).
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
      bonusTokens: summary.bonusTokens + bonus,
      referralCount: summary.referralCount + fresh.length,
      claimedRefs: [...claimed, ...newUids],
    }
    return {
      action: "claim",
      claimed: fresh.length,
      bonus,
      claimable: fresh.map((f) => ({ uid: f.newUserUid, name: f.newUserName ?? "", at: f.createdAt ?? 0 })),
      profile: summarizeProfile({ ...profile, ...fields }),
      note: `邀请人自领：每个有效邀请 +${REFERRAL_BONUS.toLocaleString("en-US")} tokens（原子 increment 写回自己的 bonusTokens）`,
    }
  }

  if (mode === "info") {
    const { rows, fresh } = await pendingInvites({ uid, idToken, profile, fetchImpl, signal })
    return {
      action: "info",
      ownCode: summary.referralCode,
      shareUrl: summary.referralCode ? `${SITE_ORIGIN}/?ref=${summary.referralCode}` : null,
      bonusTokens: summary.bonusTokens,
      referralCount: summary.referralCount,
      invitees: rows.length,
      pendingClaim: fresh.length,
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
  // Write the create-only ledger row FIRST (keyed by the caller's uid, so it is idempotent and safe
  // to retry). If it fails the account is NOT yet bound, so the user can retry; binding referredBy
  // first would permanently lock the relation even when the ledger write failed, leaving the inviter
  // unable to ever claim and the invitee unable to re-bind (P2-8).
  const existingLedger = await getDoc({ path: `referrals/${uid}`, idToken, fetchImpl, signal }).catch(() => null)
  let ledger = existingLedger ? "exists" : "written"
  if (!existingLedger) {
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

export function formatHours(ms) {
  const hours = Math.max(0, Math.round((Number(ms) || 0) / 3_600_000))
  if (hours < 48) return `${hours} 小时`
  return `${Math.round(hours / 24)} 天`
}

export { idTokenFrom, refreshSession, WEEK_MS, toFirestore }
