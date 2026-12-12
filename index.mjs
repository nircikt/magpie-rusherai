// magpie-rusherai — RusherAI (rusherai.com) reverse proxy for magpie
//
// What the site really is (all facts measured, see README "Evidence"):
//   * Vite/React SPA, Firebase Auth (project aichat-1a829) + Firestore for the account
//   * every chat goes to one anonymous Cloudflare Worker:
//       POST https://allaitools-generate.freemodels.workers.dev/api/chat
//       {messages, modelId, thinking, deepSearch, stream}
//     -> SSE `data: {"choices":[{"delta":{"content":…}}]}` or JSON `{content}`
//   * allowance: 50,000,000 tokens per 7-day window, tracked client-side in Firestore
//     `users/{uid}` (used / bonusTokens / periodStart). No server-side quota endpoint.
//   * activity: referral code RUSHxxxxxx -> +5,000,000 bonus tokens for the inviter.
//
// So the plugin does three things:
//   1. provider `rusherai` — 9 models, chat relayed through the worker, OpenAI-shaped
//   2. auth               — optional Firebase login (needed only for balance/check-in/referral),
//                           plus an explicit anonymous route so the provider is usable with no login
//   3. tools + checkin    — weekly allowance roll-over ("签到"), balance, referral redeem, availability probe
import { createRequire } from "node:module"
import { BASE, CHAT_ENDPOINT, DEFAULT_MODEL, ICON, MODEL_IDS, PROVIDER, PROVIDER_NAME, SITE_ORIGIN, WORKER_ORIGIN, modelsForConfig, modelsForProvider } from "./src/provider.mjs"
import { createRelay, USER_AGENT } from "./src/relay.mjs"
import { WEEKLY_TOKENS, WEEK_MS, authRefresh, cachedSession, signInWithPassword, signUpWithPassword, lookupAccount, summarizeProfile, refreshSession, usageCacheGet, usageCacheSet, isTerminalAuthError, invalidateSession, isoDateOrNull } from "./src/firebase.mjs"
import { balanceInfo, checkinInfo, checkinAndClaim, ensureProfile, modelsInfo, referralInfo, saveAccount, statusInfo } from "./src/tools.mjs"

const VERSION = createRequire(import.meta.url)("./package.json").version
const USAGE_TIMEOUT_MS = 12_000

// Quota-card buttons (contract §P4 action / battle-tested O14): the host hard-truncates to the FIRST
// 4, so declare exactly 4 reachable ones, write actions first. Only declared when input.magpie
// .cardActions === true (older hosts never call auth.action). ids [a-z0-9_-]{1,40}, label ≤40.
const CARD_ACTIONS = [
  { id: "checkin", label: "签到·刷新周额度", confirm: "把已满 7 天的周额度 used 归零（站点同款逻辑），并自动领取名下待领邀请奖励？" },
  { id: "claim", label: "领邀请奖励", confirm: "领取当前账号名下每个有效邀请的 5,000,000 tokens（幂等，不重复领）？" },
  { id: "balance", label: "余额·邀请详情" },
  { id: "status", label: "体检·模型清单" },
]

export const RusherAIPlugin = async (ctx = {}, options = {}) => {
  const fetchImpl = typeof options?.fetch === "function" ? options.fetch : globalThis.fetch
  const relayOptions = {
    thinking: options?.thinking === true,
    deepSearch: options?.deepSearch === true,
    systemPrefix: typeof options?.systemPrefix === "string" ? options.systemPrefix : "",
    // The free pool answers 404 ~97% of the time per request, so a small identical batch is
    // the only practical way to get an answer; 1 disables the race, 8 is the cap (D3).
    race: Number(options?.race) || undefined,
    rounds: Number(options?.rounds) || undefined,
    // Grace after the first refusal for a sibling 200 to land (ms). 0 disables early exit.
    grace: String(options?.grace ?? "").trim() !== "" && Number.isFinite(Number(options?.grace)) && Number(options?.grace) >= 0 ? Number(options.grace) : undefined,
    // R15-1 (entry-point half): a real verdict must end the round even when one sibling stays silent.
    // Passed through explicitly, with the same empty-string fallback as grace. 0 = operator disables.
    // Without this the factory's default relay never sees VERDICT_CEILING_MS and still waits out the
    // 90 s inner TTFB timer — the defect the 0.2.21 tests missed by calling createRelay directly.
    ceiling: String(options?.ceiling ?? "").trim() !== "" && Number.isFinite(Number(options?.ceiling)) && Number(options?.ceiling) >= 0 ? Number(options.ceiling) : undefined,
    // Hard per-turn budget; must answer before the host probe gives up (60 s), otherwise the
    // host can only say "no answer" instead of the pool's real verdict. Guard against ≤0 / NaN.
    deadline: Number.isFinite(Number(options?.deadline)) && Number(options.deadline) > 0 ? Number(options.deadline) : undefined,
  }
  const relay = createRelay({ fetchImpl, options: relayOptions })
  const toolCtx = (extra = {}) => ({ fetchImpl, directory: ctx?.directory ?? "", ...extra })
  // Card buttons only when the host advertises cardActions (it then calls auth.action on click).
  const cardActions = ctx?.magpie?.cardActions === true ? CARD_ACTIONS : null
  const withActions = (v) => (cardActions ? { ...v, actions: cardActions } : v)
  // usage() cache is disk-backed (firebase.usageCacheGet/Set): the gateway spawns a fresh isolate per
  // request, so a closure Map would never hit (P2-9). Success 60 s / failure 5 s, TTL taken at write.

  const loginWithPassword = async ({ email, password, signUp = false }) => {
    const mail = String(email ?? "").trim()
    const pw = String(password ?? "")
    if (!mail.includes("@")) throw new Error("邮箱格式不对")
    if (pw.length < 6) throw new Error("密码至少 6 位")
    const authFn = signUp ? signUpWithPassword : signInWithPassword
    const session = await authFn({ email: mail, password: pw, fetchImpl })
    saveAccount({ email: mail, uid: session.uid, refresh: session.refreshToken, savedAt: new Date().toISOString() })
    // materialise the Firestore profile exactly like the site does on first load
    let profile = null
    try { profile = await statusProfile(session) } catch { profile = null }
    return {
      type: "success",
      access: mail,
      key: session.refreshToken,
      refresh: "",
      expires: 0,
      accountId: mail,
      uid: session.uid,
      metadata: {
        email: mail,
        uid: session.uid,
        site: SITE_ORIGIN,
        weeklyTokens: WEEKLY_TOKENS,
        profile: profile ?? undefined,
        savedAt: new Date().toISOString(),
        version: VERSION,
      },
    }
  }

  // A4: reuse the idToken the login/paste response already carries instead of re-minting through
  // checkinInfo→cachedSession (saves a ~300 ms securetoken round-trip). A5: return the same
  // summarizeProfile() shape every login path uses, not a raw initialProfile.
  const statusProfile = async (session) => {
    if (!session?.idToken || !session?.uid) return null
    const { profile } = await ensureProfile({ idToken: session.idToken, uid: session.uid, email: session.email ?? "", fetchImpl })
    return summarizeProfile(profile)
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: "@ai-sdk/openai-compatible",
        api: BASE,
        website: SITE_ORIGIN,
        models: modelsForConfig(),
        searches: false,
      }
      cfg.provider[PROVIDER].website ??= SITE_ORIGIN
      cfg.provider[PROVIDER].api ??= BASE
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      // R6-2: auth.maxConcurrency OVERRIDES package.json magpie.maxConcurrency (contract §P1: auth
      // wins). This was 1, silently defeating D4's raise to 3 — effective concurrency stayed 1.
      // Keep it equal to the manifest (3): the free pool measured 30 concurrent with 0×429.
      maxConcurrency: 3,

      methods: [
        {
          type: "oauth",
          label: "匿名通道（免登录直接聊天，推荐）",
          async authorize() {
            return {
              url: "",
              opened: true,
              method: "auto",
              instructions: "RusherAI 的聊天端点是公开的：不用登录就能用 gpt-6-astra 等模型。登录只影响额度卡片/签到/邀请奖励。",
              callback: async () => ({
                type: "success",
                access: "RusherAI 匿名通道",
                key: "anonymous",
                refresh: "",
                expires: 0,
                accountId: "anonymous",
                metadata: { site: SITE_ORIGIN, mode: "anonymous", version: VERSION },
              }),
            }
          },
        },
        {
          type: "oauth",
          label: "邮箱 + 密码（Firebase 账号，解锁额度/签到/邀请）",
          get prompts() {
            return [
              {
                type: "text", key: "email", message: "RusherAI 账号邮箱", placeholder: "you@example.com",
                validate: (v) => (String(v ?? "").includes("@") ? undefined : "邮箱格式不对"),
              },
              {
                type: "password", key: "password", message: "密码", placeholder: "••••••••",
                validate: (v) => (String(v ?? "").length >= 6 ? undefined : "至少 6 位"),
              },
            ]
          },
          async authorize(inputs) {
            const email = String(inputs?.email ?? "").trim()
            const password = String(inputs?.password ?? "")
            if (!email || !password) throw new Error("邮箱或密码为空")
            return {
              url: "", opened: true, method: "auto",
              instructions: "正在用 Firebase（aichat-1a829）登录，并初始化 Firestore 档案…",
              callback: async () => loginWithPassword({ email, password }),
            }
          },
        },
        {
          type: "oauth",
          label: "注册新账号（邮箱 + 密码，站点开放注册）",
          get prompts() {
            return [
              {
                type: "text", key: "email", message: "要注册的邮箱", placeholder: "you@example.com",
                validate: (v) => (String(v ?? "").includes("@") ? undefined : "邮箱格式不对"),
              },
              {
                type: "password", key: "password", message: "设置密码（至少 6 位）", placeholder: "••••••••",
                validate: (v) => (String(v ?? "").length >= 6 ? undefined : "至少 6 位"),
              },
            ]
          },
          async authorize(inputs) {
            const email = String(inputs?.email ?? "").trim()
            const password = String(inputs?.password ?? "")
            if (!email || !password) throw new Error("邮箱或密码为空")
            return {
              url: "", opened: true, method: "auto",
              instructions: "正在 Firebase（aichat-1a829）注册账号并初始化 Firestore 档案（站点无需邮箱验证）…",
              callback: async () => loginWithPassword({ email, password, signUp: true }),
            }
          },
        },
        {
          type: "oauth",
          label: "粘贴 refresh token（已登录过的话最快）",
          get prompts() {
            return [
              {
                type: "password", key: "refresh", message: "Firebase refresh token（浏览器 localStorage 里 Firebase:…:authUser 的 refreshToken 字段）",
                placeholder: "AMf-vB…",
                validate: (v) => (String(v ?? "").trim().length >= 20 ? undefined : "token 太短"),
              },
            ]
          },
          async authorize(inputs) {
            const refresh = String(inputs?.refresh ?? "").trim()
            if (!refresh) throw new Error("token 为空")
            return {
              url: "", opened: true, method: "auto",
              instructions: "正在用这个 refresh token 换 ID token、补全邮箱并初始化 Firestore 档案…",
              callback: async () => {
                const fresh = await refreshSession({ refreshToken: refresh, fetchImpl })
                // securetoken only returns the uid; accounts:lookup fills the email for the card.
                let mail = fresh.email ?? ""
                try { mail = (await lookupAccount({ idToken: fresh.idToken, fetchImpl })).email || mail } catch { /* uid fallback */ }
                saveAccount({ email: mail, uid: fresh.uid, refresh: fresh.refreshToken, savedAt: new Date().toISOString() })
                let profile = null
                try { profile = await ensureProfile({ idToken: fresh.idToken, uid: fresh.uid, email: mail, fetchImpl }) } catch { profile = null }
                return {
                  type: "success",
                  access: mail || fresh.uid,
                  key: fresh.refreshToken,
                  refresh: "",
                  expires: 0,
                  accountId: mail || fresh.uid,
                  uid: fresh.uid,
                  metadata: { email: mail, uid: fresh.uid, site: SITE_ORIGIN, weeklyTokens: WEEKLY_TOKENS, profile: profile?.profile ? summarizeProfile(profile.profile) : null, version: VERSION },
                }
              },
            }
          },
        },
      ],

      async loader(getAuth) {
        const base = { baseURL: BASE, headers: { "user-agent": USER_AGENT } }
        // The chat endpoint is anonymous: /api/chat takes no credentials and the relay builds its
        // own upstream headers (it never reads init.headers). Minting an ID token here would be
        // wasted latency (~300 ms on a cache miss) for a header the worker ignores, and a securetoken
        // black hole could hang the chat request. Logged-in and anonymous chat use the same relay;
        // the credential is used by tools/usage only (P2-7 / P2-12).
        return { ...base, fetch: relay }
      },

      async usage(getAuth, _provider, opts = {}) {
        let auth = null
        try { auth = await getAuth() } catch { return withActions({ error: "读取登录态失败", windows: [], signIn: "kept" }) }
        const refresh = authRefresh(auth)
        if (!refresh || refresh === "anonymous") {
          return withActions({ plan: "RusherAI 匿名（无额度卡片）", windows: [] })
        }
        // Cache by credential identity: success 60 s, failure 5 s (contract §4/P4.3) so routing
        // does not hammer Firebase with refresh+getDoc on every model probe. Disk-backed across
        // isolates; the TTL is taken at write time so a 12 s timeout failure is not cached expired.
        // B1: the DISK cache stores the raw window value only — actions are added at return time.
        // Otherwise a cardActions=true host's buttons leak to a 60 s-later cardActions=false host,
        // which never calls auth.action → 4 dead buttons (host anti-pattern O14).
        const cached = usageCacheGet(refresh)
        if (cached) return withActions(cached)
        // A9: own controller so the 12 s timeout actually aborts the underlying mint/profile fetch
        // (the host may swallow AbortSignal, but we still signal it); a CALLER cancellation is not a
        // provider failure and must not poison the shared disk cache for other isolates.
        const ctrl = new AbortController()
        const signal = opts?.signal ? AbortSignal.any([opts.signal, ctrl.signal]) : ctrl.signal
        let timer
        try {
          // The 12 s budget covers the WHOLE read (mint + profile), not just the first await, so a
          // network black hole in ensureProfile/getDoc cannot hang the quota card (P2-5). The minted
          // ID token comes from the shared disk cache, and ensureProfile's returned document is reused
          // directly instead of a second getDoc of the same users/{uid} (P2-6).
          const value = await Promise.race([
            (async () => {
              const readProfile = (sess) => ensureProfile({ idToken: sess.idToken, uid: sess.uid, email: sess.email ?? "", fetchImpl, signal })
              let session = await cachedSession({ refreshToken: refresh, fetchImpl, signal })
              let result
              try {
                result = await readProfile(session)
              } catch (e) {
                // R6-F3: a 401 means the cached ID token was revoked early / clock skew. The tools
                // path (withSession) self-heals by invalidate + re-mint ONCE; usage must match, or the
                // dead token is re-served from the session cache until its natural ~59 min expiry and
                // the quota card stays stuck on signIn:kept with empty windows. The refresh token is
                // permanent, so a 401 is not credential death — re-mint and retry the idempotent read.
                if (e?.status !== 401) throw e
                invalidateSession(refresh)
                session = await cachedSession({ refreshToken: refresh, fetchImpl, signal })
                result = await readProfile(session)
              }
              return { plan: "RusherAI Free · 50M tokens / 7 天", windows: windowsFrom(result.profile) }
            })(),
            new Promise((_, reject) => { timer = setTimeout(() => { ctrl.abort(new Error("usage timeout")); reject(new Error("usage timeout")) }, USAGE_TIMEOUT_MS) }),
          ])
          // C1: terminal credential death (revoked token / password change / disabled account) must
          // be reported as signIn:"expired" so the host stops routing and asks the user to re-login.
          usageCacheSet(refresh, value, 60_000)
          return withActions(value)
        } catch (error) {
          const terminal = isTerminalAuthError(error)
          const value = { error: String(error?.message ?? error), windows: [], signIn: terminal ? "expired" : "kept" }
          if (!opts?.signal?.aborted && !terminal) usageCacheSet(refresh, value, 5_000)
          return withActions(value)
        } finally {
          clearTimeout(timer)
        }
      },

      async checkin(getAuth) {
        let auth = null
        try { auth = await getAuth() } catch { return { outcome: "failed", message: "读取登录态失败" } }
        const refresh = authRefresh(auth)
        if (!refresh || refresh === "anonymous") return { outcome: "inactive", message: "匿名通道没有额度窗口，登录后才有每周 50M 签到与邀请奖励" }
        try {
          // Daily host check-in = weekly window roll-over + AUTO-CLAIM pending referral invites, so the
          // site's two "活动" both happen without a manual tool call. credit/until per contract §P4.
          const result = await checkinAndClaim({ ...toolCtx(), account: auth })
          return {
            outcome: result.outcome === "claimed" ? "claimed" : result.outcome === "failed" ? "failed" : "done",
            message: result.message,
            ...(result.credit != null ? { credit: result.credit } : {}),
            ...(result.until ? { until: result.until } : {}),
          }
        } catch (error) {
          return { outcome: "failed", message: String(error?.message ?? error) }
        }
      },

      // Card-button callback (contract §P4 action). The host only invokes ids declared in usage.actions
      // (the first 4); keep handlers for exactly those. Read-only buttons work anonymously; the two
      // write actions (checkin/claim) need a logged-in Firebase account.
      async action(getAuth, _provider, { id, signal } = {}) {
        let auth = null
        try { auth = await getAuth() } catch { auth = null }
        const refresh = authRefresh(auth)
        const loggedIn = !!refresh && refresh !== "anonymous"
        const actx = { ...toolCtx(), signal, account: auth }
        try {
          if (id === "status") {
            const r = await statusInfo(actx)
            return { message: `worker ${r.workerHealth?.status ?? "?"} · 登录 ${r.login?.email ?? "匿名"} · ${r.models?.length ?? 0} 个模型 · 聊天端点免登录` }
          }
          if (id === "balance") {
            if (!loggedIn) return { message: "匿名通道无额度卡片；登录后查周额度/奖励/邀请详情。" }
            const r = await balanceInfo(actx)
            return { message: `剩余 ${(r.profile.available / 1e6).toFixed(2)}M / 奖励 ${(r.profile.bonusTokens / 1e6).toFixed(2)}M · 邀请 ${r.invites} 次 · 邀请码 ${r.referralCode ?? "无"}` }
          }
          if (id === "checkin") {
            if (!loggedIn) return { message: "匿名通道没有周额度窗口；登录后才能签到刷新。" }
            const r = await checkinAndClaim(actx)
            return { message: r.message }
          }
          if (id === "claim") {
            if (!loggedIn) return { message: "匿名通道不能领邀请奖励；登录后才能领取。" }
            const r = await referralInfo({ action: "claim", ...actx })
            return { message: r.claimed > 0 ? `领取 ${r.claimed} 个邀请奖励 +${r.bonus.toLocaleString("en-US")} tokens` : (r.message ?? "没有新的待领邀请") }
          }
          return { message: `未知卡片动作：${id}` }
        } catch (error) {
          return { message: `动作失败：${String(error?.message ?? error)}` }
        }
      },
    },

    provider: {
      id: PROVIDER,
      async models() {
        // Availability is per-request upstream (the free pool refuses some slugs), so the
        // catalogue stays static; `rusherai_models` measures the live matrix instead.
        return modelsForProvider()
      },
    },

    tool: {
      status: {
        description: "RusherAI 体检（快速）：worker 健康、当前登录状态、模型清单。默认不探聊天端点（免费池连拒绝都要 45 秒）；要看可用性用 models。",
        args: {
          type: "object",
          properties: { probe: { type: "boolean", description: "true 时额外探一次 gpt-6-astra（约 45 秒）" } },
          additionalProperties: false,
        },
        async execute(args = {}, ctx = {}) {
          return await statusInfo({ ...toolCtx(), signal: ctx.abort, probe: args.probe === true })
        },
      },
      models: {
        description: "实测某个 RusherAI 模型此刻能不能通（发一句 ping，返回状态码/耗时/上游错误原文）。上游免费池连拒绝都要 45 秒，一次只测一个（工具时限 55 秒），多余的 id 会在 remaining 里列出，下次再测。",
        args: {
          type: "object",
          properties: { models: { type: "array", items: { type: "string" }, maxItems: 1, description: "要测的模型 id（一次一个），默认 gpt-6-astra" } },
          additionalProperties: false,
        },
        async execute(args = {}, ctx = {}) {
          return await modelsInfo({ models: args.models, ...toolCtx(), signal: ctx.abort })
        },
      },
      checkin: {
        description: "RusherAI 每周额度签到：读 Firestore users/{uid}，窗口满 7 天就把 used 归零（站点同款逻辑），返回刷新前后的可用额度与下次刷新时间。需要先登录账号。",
        args: { type: "object", properties: {}, additionalProperties: false },
        async execute(_args, ctx = {}) {
          return await checkinInfo({ ...toolCtx(), signal: ctx.abort })
        },
      },
      balance: {
        description: "RusherAI 余额：周额度已用/剩余、奖励 tokens、邀请次数与最近被邀请人、邀请码与分享链接。",
        args: { type: "object", properties: {}, additionalProperties: false },
        async execute(_args, ctx = {}) {
          return await balanceInfo({ ...toolCtx(), signal: ctx.abort })
        },
      },
      referral: {
        description: "RusherAI 邀请活动：不带参数返回自己的邀请码/分享链接/待领奖励；action=claim 领取自己名下每个有效邀请的 5,000,000 tokens；code=RUSHXXXXXX 把当前账号绑定到该邀请码（奖励由邀请人自领）。",
        args: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["info", "claim", "redeem"], description: "info 查状态 / claim 领自己名下的邀请奖励 / redeem 兑换别人的码" },
            code: { type: "string", pattern: "^RUSH[A-Z0-9]{6}$", description: "要兑换的邀请码，形如 RUSHXXXXXX" },
            cursor: { type: "string", pattern: "^projects/aichat-1a829/databases/\\(default\\)/documents/referrals/[^/\\s]+$", description: "info/claim 截断时，把返回的 nextCursor 原样传入以继续；省略会从首行重新读取" },
          },
          additionalProperties: false,
        },
        async execute(args = {}, ctx = {}) {
          return await referralInfo({ code: args.code ?? "", action: args.action ?? "", cursor: args.cursor ?? "", ...toolCtx(), signal: ctx.abort })
        },
      },
    },

    _internal: {
      PROVIDER, PROVIDER_NAME, VERSION, BASE, CHAT_ENDPOINT, DEFAULT_MODEL, MODEL_IDS,
      modelsForConfig, modelsForProvider, summarizeProfile, authRefresh, WEEK_MS, WEEKLY_TOKENS, relayOptions,
    },
  }
}

function windowsFrom(raw) {
  const s = summarizeProfile(raw)
  if (!s) return []
  // B7: an expired window means the used counter is stale (site/client rolls it on check-in).
  // Reflect the rolled-over state (0% used, full weekly remaining) instead of last week's usage.
  const expired = s.windowExpired
  const weeklyLeft = expired ? s.weeklyTokens : s.weeklyLeft
  // R8-2: build the reset stamp through isoDateOrNull so a malformed periodStart omits the key
  // instead of throwing RangeError out of auth.usage and blanking the whole quota card.
  const resetsAt = isoDateOrNull(s.periodEnds)
  // R8-1 (O5 / §P4.3 iron rule 2): only report `used` when the vendor actually reported it.
  // An UNKNOWN used must omit the key (host → null → not routed); inventing used:0 makes the
  // host treat the account as untouched and route it FIRST. A known 0 is a real 0% (keep it);
  // an expired window legitimately rolls back to 0.
  // R12: a ZERO allowance has no routable capacity at all. Since summarizeProfile now keeps a
  // site-reported `weeklyTokens: 0` instead of silently substituting 50M, the percentage would be a
  // guarded 0 → "0% used, 100% free" → the host routes this account FIRST, which is the same
  // fabricated-reading failure R8-1 fixed for `used`. Omit the numbers (host → null → not routed).
  const hasAllowance = s.weeklyTokens > 0
  const usedValue = !hasAllowance || (!s.usedKnown && !expired) ? null : (expired ? 0 : s.usedPct)
  // R12: the display must tell the same truth as the `used` key. `summarizeProfile` folds an UNKNOWN
  // used into 0 for derived maths, so reusing `weeklyLeft` here rendered "50.00M / 50.00M" (a full
  // card) for a profile whose `used` the host was explicitly TOLD to treat as unknown. Keep the
  // honest reading in every branch instead of only guarding the numeric key.
  const quotaDisplay = !hasAllowance
    ? `${(s.weeklyTokens / 1e6).toFixed(2)}M / ${(s.weeklyTokens / 1e6).toFixed(2)}M（站点未分配周额度）`
    : expired
      ? `${(weeklyLeft / 1e6).toFixed(2)}M / ${(s.weeklyTokens / 1e6).toFixed(2)}M（窗口已到期，签到后归零）`
      : s.usedKnown
        ? `${(weeklyLeft / 1e6).toFixed(2)}M / ${(s.weeklyTokens / 1e6).toFixed(2)}M`
        : `${(s.weeklyTokens / 1e6).toFixed(2)}M 上限（已用未知）`
  return [{
    name: "每周额度",
    ...(usedValue != null ? { used: usedValue, limit: 100 } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    span: Math.round(WEEK_MS / 1000),
    // R6-1: NO `aside` on the MAIN quota window. The host coerces any truthy aside (even a string)
    // to aside:true, which EXCLUDES the window from routing — the old `aside:"奖励 …"` annotation
    // silently hid used% from routing for every bonus>0 account (live-proven via gateway quotas:
    // 每周额度 came back aside:true). Bonus lives in its own non-routing window below.
    // R6-4: display uses weekly-only remaining; bonus in the numerator read as >100% of the limit.
    display: quotaDisplay,
  }, ...(s.bonusTokens > 0 ? [{
    // E3: bonus credit is a separate, non-routing window (contract §P4.3 iron rule 2: aside + balance,
    // never `used`, or the host will treat it as exhaustible capacity and shelve the model).
    name: "邀请奖励", aside: true, balance: s.bonusTokens,
    display: `${(s.bonusTokens / 1e6).toFixed(2)}M 邀请奖励（不参与路由）`,
  }] : [])]
}
