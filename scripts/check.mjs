// Pre-release self-check: dynamic import + real contract assertions + source scan.
// Run: node scripts/check.mjs   (exit 0 = all good)
import { readFileSync, readdirSync, statSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

// R13-D6: the behavioural probes below drive the REAL hooks, whose firebase layer caches sessions and
// usage in os.tmpdir() — the SAME files live magpie isolates use. Under `node --test` the runner sets
// NODE_TEST_CONTEXT, so tests are isolated; a plain `node scripts/check.mjs` did not, and the fake
// probe credential was written into the production cache. Claim the same isolation flag BEFORE the
// dynamic import below evaluates those modules.
process.env.NODE_TEST_CONTEXT ??= "check-isolated"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
const problems = []
const ok = []
const check = (cond, label) => (cond ? ok : problems).push(label)

// ---------- 1. manifest ----------
check(pkg.type === "module", "package.json type=module")
check(!!pkg.main && pkg.main === pkg.exports, "main 与 exports 指向同一入口")
check(!!pkg.magpie?.name, "magpie.name 存在（显示名）")
check(Object.keys(pkg.magpie?.providers ?? {}).length > 0, "magpie.providers 非空")
check((pkg.engines?.node ?? "") !== "", "engines.node 已声明")
check(/^[a-z0-9@/._-]+$/.test(pkg.name), "package name 是 ASCII slug")

// ---------- 2. icon ----------
const icon = pkg.magpie?.icon ?? ""
if (icon.startsWith("data:image/svg+xml")) {
  let svg = ""
  try { svg = Buffer.from(icon.split(",")[1], "base64").toString("utf8") } catch { /* empty */ }
  check(svg.includes("<svg") && svg.includes("</svg>"), "SVG 图标可解码且闭合")
  const dq = (svg.match(/"/g) ?? []).length
  check(dq % 2 === 0, `SVG 双引号成对（${dq}）`)
} else {
  check(icon === "" || icon.startsWith("https://"), "图标是 https 或 data:image")
}

// ---------- 3. dynamic import + truthy assertions ----------
let hooks = null
try {
  const pid = Object.keys(pkg.magpie.providers)[0]
  const entryUrl = new URL(pkg.main ?? "./index.mjs", `file://${root}/`).href
  const mod = await import(entryUrl)
  const factories = Object.entries(mod).filter(([, v]) => typeof v === "function")
  check(factories.length === 1, `入口只导出一个插件工厂（发现 ${factories.length}: ${factories.map(([n]) => n).join(",")}）`)
  hooks = await factories[0][1]({ client: {} }, { fetch: globalThis.fetch })
  check(typeof hooks.config === "function" && !!hooks.auth && typeof hooks.provider?.models === "function", "返回 config/auth/provider 钩子")
  check(hooks.auth?.provider === pid, "auth.provider 与 magpie.providers 的 id 一致")
  check(hooks.provider?.id === pid, "provider.id 与 magpie.providers 一致")

  const cfg = {}
  await hooks.config(cfg)
  const models = cfg.provider?.[pid]?.models ?? {}
  check(Object.keys(models).length === 9, `config 未登录也有 9 个静态模型（实际 ${Object.keys(models).length}）`)
  for (const [id, m] of Object.entries(models)) {
    check(typeof m.id === "string" && !!m.name, `模型 ${id} 有 id/name`)
    check(typeof m.free === "boolean", `模型 ${id} free 是布尔`)
    for (const k of ["text", "image", "audio", "video", "pdf"]) {
      check(typeof m.capabilities?.input?.[k] === "boolean", `模型 ${id} capabilities.input.${k} 是布尔`)
      check(typeof m.capabilities?.output?.[k] === "boolean", `模型 ${id} capabilities.output.${k} 是布尔`)
    }
    check(Array.isArray(m.modalities?.input), `模型 ${id} modalities.input 是数组`)
    check(!!m.api?.id && m.api.id === id, `模型 ${id} 用 api.id 表达上游 id`)
    check(!("apiId" in m), `模型 ${id} 无过时字段 apiId`)
    check("tool_call" in m, `模型 ${id} 静态顶层用 tool_call`)
    check(typeof m.limit?.context === "number", `模型 ${id} limit.context 是数字`)
  }

  const pm = await hooks.provider.models({}, {})
  check(Object.keys(pm ?? {}).length === 9, "provider.models 返回 9 个动态模型")
  check("toolcall" in (Object.values(pm)[0] ?? {}), "动态模型顶层用 toolcall（无下划线）")

  const loader = await hooks.auth.loader(async () => null)
  check(typeof loader.baseURL === "string" && typeof loader.fetch === "function", "loader 给 baseURL+fetch（匿名可用）")
  const { PROVIDER_NAME } = await import(new URL("provider.mjs", new URL("src/", entryUrl))).then((m) => ({ PROVIDER_NAME: m.PROVIDER_NAME }))
check(PROVIDER_NAME === "RusherAI", `PROVIDER_NAME 与显示名一致（${PROVIDER_NAME}）`)
  check(pkg.magpie?.name === "RusherAI" && pkg.magpie?.providers?.rusherai?.name === "RusherAI", "显示名三处一致（magpie.name / providers.rusherai.name / RusherAI）")

  // ---------- 3.5 runtime behaviour ----------
  const { createRelay } = await import(new URL("relay.mjs", new URL("src/", entryUrl)))
  const json = (obj, status = 200) => () => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })
  // Inject a private state so the smoke tests never read/write the production disk cooldown cache.
  const mk = (impl) => createRelay({ fetchImpl: impl, state: { emptyStreak: 0, cooldownUntil: 0, lastRefusal: null } })

  const r1 = await mk(async () => json({ content: "pong" })())("https://x/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "gpt-6-astra", messages: [{ role: "user", content: "hi" }], stream: false }) })
  const j1 = await r1.json()
  check(r1.status === 200 && j1.choices?.[0]?.message?.content === "pong", "非流式上游 JSON 被包成 OpenAI completion")

  const r2 = await mk(async () => json({ error: "This model is unavailable for free. use this slug instead: a/b" }, 404)())("https://x/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "claude-opus-5.5", messages: [{ role: "user", content: "hi" }] }) })
  const j2 = await r2.json()
  // R14-5: the free-pool refusal is stochastic capacity (~3% of identical requests answer 200), so it
  // must stay RETRYABLE. A model-shelving 404 here removed even that 3% for the whole shelve window.
  check(r2.status === 429 && j2.error?.code === "rate_limited" && Number(r2.headers.get("retry-after")) > 0, `免费池容量拒绝归一为可重试 429（实际 ${r2.status}/${j2.error?.code}）`)

  const r2b = await mk(async () => json({ error: "model_not_found" }, 404)())("https://x/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "claude-opus-5.5", messages: [{ role: "user", content: "hi" }] }) })
  const j2b = await r2b.json()
  check(r2b.status === 404 && j2b.error?.code === "model_unavailable", `真正缺失的模型仍归一为 model_unavailable（实际 ${r2b.status}/${j2b.error?.code}）`)

  const sse = ["data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}", "data: {\"choices\":[{\"delta\":{\"content\":\"b\"}}]}", "data: [DONE]"].join("\n\n") + "\n\n"
  const r3 = await mk(async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }))("https://x/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: true }) })
  const t3 = await r3.text()
  check(t3.includes("\"content\":\"a\"") && t3.trimEnd().endsWith("data: [DONE]"), "上游 SSE 被重建成 OpenAI 流并以 [DONE] 收尾")

  let calls = 0
  const r4 = await mk(async () => { calls++; return json({ error: "boom" }, 503)() })("https://x/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "sol", messages: [{ role: "user", content: "hi" }] }) })
  check(r4.status === 502 && calls === 8, `5xx 耗尽单轮竞速（8 路，R14-8 默认宽度）后收敛为 502（实际 status=${r4.status}, calls=${calls}）`)

  let n = 0
  const r4b = await mk(async () => {
    n++
    return n < 3 ? json({ error: "This model is unavailable for free. use this slug instead: a/b" }, 404)() : json({ content: "survived" })()
  })("https://x/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "gpt-6-astra", messages: [{ role: "user", content: "hi" }], stream: false }) })
  check(r4b.status === 200 && (await r4b.json()).choices?.[0]?.message?.content === "survived", "同批里只要有一个 200 就算成功（免费池随机路由）")

  const r5 = await mk(async () => json({ error: "rate_limit exceeded" }, 429)())("https://x/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "sol", messages: [{ role: "user", content: "hi" }] }) })
  check(r5.status === 429 && r5.headers.get("retry-after") === "2", "429 带 retry-after")

  // R6-3: a timeout quoting a fresh refusal must back off (429 + Retry-After), never shelf (404).
  let c6 = 0
  const mk6 = createRelay({
    fetchImpl: async () => { c6++; return c6 === 1 ? json({ error: "This model is unavailable for free. use a/b" }, 404)() : new Promise(() => {}) },
    options: { race: 1, rounds: 1, grace: 0, deadline: 300 },
    state: { emptyStreak: 0, cooldownUntil: 0, lastRefusal: null },
  })
  const init6 = { method: "POST", body: JSON.stringify({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false }) }
  await mk6("https://x/v1/chat/completions", init6) // clean 404 → streak 1
  const r6 = await mk6("https://x/v1/chat/completions", init6) // timeout with fresh refusal
  check(r6.status === 429 && Number(r6.headers.get("retry-after")) > 0, `超时+新鲜拒绝退避 429 而非 shelve 404（实际 ${r6.status}）`)

  // R6-6: consecutive PURE timeouts (no refusal on record) must still establish cooldown, else a pool
  // slower than the budget never cools and the gateway's 504 retry amplification runs unbounded.
  // R14-1: the run is 6 misses, not 2 — two misses are the expected outcome of a ~3%-hit open pool.
  let c6b = 0
  const mk6b = createRelay({ fetchImpl: async () => { c6b++; return new Promise(() => {}) }, options: { race: 1, rounds: 1, grace: 0, deadline: 1200 }, state: { emptyStreak: 0, cooldownUntil: 0, lastRefusal: null } })
  const a1 = await mk6b("https://x/v1/chat/completions", init6)
  for (let i = 0; i < 5; i++) await mk6b("https://x/v1/chat/completions", init6)
  const before6b = c6b
  const a3 = await mk6b("https://x/v1/chat/completions", init6)
  check(a1.status === 504 && a3.status === 429 && c6b === before6b, `连续纯超时满 6 次建立冷却且随后即时零调用防 504 放大（${a1.status}→${a3.status}, calls=${c6b}）`)

  // R14-2: an upstream Retry-After of 3600 must not rest the account for an hour.
  const mkRA = (ra) => createRelay({ fetchImpl: async () => new Response(JSON.stringify({ error: "rate_limit exceeded" }), { status: 429, headers: { "content-type": "application/json", "retry-after": ra } }), state: { emptyStreak: 0, cooldownUntil: 0, lastRefusal: null }, options: { race: 1, rounds: 1, grace: 0, deadline: 2000 } })
  const raBig = await mkRA("3600")("https://x/v1/chat/completions", init6)
  check(raBig.headers.get("retry-after") === "60", `上游 Retry-After 封顶 60s（实际 ${raBig.headers.get("retry-after")}）`)

  // R14-3: one model's refusals must not silence another model's probing (fault domain is per model).
  const seen14 = []
  const mkIso = createRelay({ fetchImpl: async (_u, i) => { seen14.push(JSON.parse(i.body).modelId); return json({ error: "This model is unavailable for free" }, 404)() }, options: { race: 1, rounds: 1, grace: 0, deadline: 2000 } })
  const say14 = (model) => ({ method: "POST", body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }) })
  for (let i = 0; i < 5; i++) {
    await mkIso("https://x/v1/chat/completions", say14("sol"))
    await mkIso("https://x/v1/chat/completions", say14("terra"))
  }
  const isoBefore = seen14.length
  await mkIso("https://x/v1/chat/completions", say14("sol"))
  check(seen14.length > isoBefore, "冷却按模型隔离：兄弟模型的拒绝不得让本模型停止探测")

  // R14-4: a sibling that can still answer inside the budget must not be aborted by grace.
  let ab14 = 0
  let n14 = 0
  const mkGrace = createRelay({
    fetchImpl: async (_u, i) => {
      const k = ++n14
      if (k === 2) return new Promise((res, rej) => { const t = setTimeout(() => res(json({ content: "slow win" })()), 300); i?.signal?.addEventListener("abort", () => { ab14++; clearTimeout(t); rej(new Error("aborted")) }) })
      await new Promise((r) => setTimeout(r, k === 1 ? 20 : 40))
      return json({ error: "This model is unavailable for free" }, 404)()
    },
    state: { emptyStreak: 0, cooldownUntil: 0, lastRefusal: null }, options: { race: 3, grace: 100, deadline: 3000 },
  })
  const gRes = await mkGrace("https://x/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "gpt-6-astra", messages: [{ role: "user", content: "hi" }], stream: false }) })
  check(gRes.status === 200 && ab14 === 0, `grace 不得掐死预算内的慢 200（实际 ${gRes.status}, aborted=${ab14}）`)

  // R14-6: a Request object's own body must reach upstream (not an empty messages array).
  let reqSeen = null
  const mkReq = createRelay({ fetchImpl: async (_u, i) => { reqSeen = JSON.parse(i.body); return json({ content: "ok" })() }, state: { emptyStreak: 0, cooldownUntil: 0, lastRefusal: null }, options: { race: 1, rounds: 1, grace: 0, deadline: 2000 } })
  await mkReq(new Request("https://gw/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "sol", messages: [{ role: "user", content: "request-body-probe" }], stream: false }) }))
  check(reqSeen?.messages?.at(-1)?.content === "request-body-probe", "Request 对象的 body 被转发到上游（不丢消息）")

  // R7-1: a caller-cancelled turn (host swallows AbortSignal) must NOT feed the cooldown streak.
  const st7 = { emptyStreak: 0, cooldownUntil: 0, lastRefusal: null }
  const mk7 = createRelay({ fetchImpl: () => new Promise(() => {}), options: { race: 1, rounds: 1, grace: 0, deadline: 1200 }, state: st7 })
  const ac7 = new AbortController()
  setTimeout(() => ac7.abort(new Error("user cancelled")), 100)
  let threw7 = false
  try { await mk7("https://x/v1/chat/completions", { method: "POST", signal: ac7.signal, body: JSON.stringify({ model: "sol", messages: [{ role: "user", content: "hi" }], stream: false }) }) } catch { threw7 = true }
  check(threw7 && st7.emptyStreak === 0 && st7.cooldownUntil === 0, `用户取消不喂冷却 streak（threw=${threw7}, streak=${st7.emptyStreak}）`)

  // R6-2: auth-level maxConcurrency OVERRIDES the manifest (contract) — a stale 1 silently defeats D4.
  check(hooks.auth?.maxConcurrency === pkg.magpie?.maxConcurrency, `auth.maxConcurrency 与 manifest 一致（${hooks.auth?.maxConcurrency} vs ${pkg.magpie?.maxConcurrency}）`)

  // R6-1: the MAIN quota window must never carry a truthy aside — the host coerces any string to true
  // and drops the window from routing. Fake a bonus>0 profile and inspect the weekly window shape.
  // R12: a per-run nonce makes the usage-card key unique, so a 60 s disk cache from an earlier run
  // cannot make this shape check inspect stale data.
  const refreshForCheck = `check-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2)}`
  const fakeProfileFetch = async (url) => {
    const u = String(url)
    const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json" } })
    if (u.includes("securetoken")) return J({ id_token: "ID", user_id: "uid-check", refresh_token: refreshForCheck, expires_in: "3600" })
    if (u.includes("/documents/users/")) return J({ fields: { used: { integerValue: "12000000" }, periodStart: { integerValue: String(Date.now() - 3_600_000) }, bonusTokens: { integerValue: "5000000" }, weeklyTokens: { integerValue: "50000000" }, referralCount: { integerValue: "0" } } })
    return J({})
  }
  const hooksR6 = await factories[0][1]({ client: {} }, { fetch: fakeProfileFetch })
  const uR6 = await hooksR6.auth.usage(async () => ({ type: "api", key: refreshForCheck }))
  const weeklyR6 = (uR6.windows ?? []).find((w) => w.name === "每周额度")
  check(!!weeklyR6 && !weeklyR6.aside, "主额度窗无 truthy aside（宿主强转 true 会踢出路由，R6-1）")
  check(weeklyR6?.used === 24, `主额度窗 used 如实上报 24%（实际 ${weeklyR6?.used}）`)
  const bonusR6 = (uR6.windows ?? []).find((w) => w.aside === true)
  check(bonusR6?.balance === 5_000_000 && bonusR6.used == null, "奖励窗 aside:true 且只带 balance（E3）")

  for (const name of ["status", "models", "checkin", "balance", "referral"]) {
    check(typeof hooks.tool?.[name]?.execute === "function", `工具 ${name} 存在且有 execute`)
    check(hooks.tool?.[name]?.args?.type === "object" && hooks.tool?.[name]?.args?.additionalProperties === false, `工具 ${name} args 是闭合 JSON Schema`)
  }

  // R12/R13: host-contract assertions on the ACTUAL usage-card result (plan/signIn/actions live there,
  // not on the hook object — asserting hooks.agent.plan would test a field that never existed).
  // R13-D5: moved OUT of the tool for-loop so each runs exactly once.
  check(typeof uR6.plan === "string" && uR6.plan.length > 0, `usage.plan 非空（${uR6.plan}）`)
  check(uR6.signIn === undefined || ["kept","expired"].includes(uR6.signIn), `usage.signIn 是宿主枚举（${uR6.signIn}）`)
  const idxSrc = readFileSync(join(root, "index.mjs"), "utf8")
  const cardBlock = /const CARD_ACTIONS = \[([\s\S]*?)\n\]/.exec(idxSrc)?.[1] ?? ""
  const cardIds = [...cardBlock.matchAll(/id:\s*"([^"]+)"/g)].map((m) => m[1])
  check(cardIds.length > 0 && cardIds.length <= 4 && cardIds.every((id) => /^[a-z0-9_-]{1,40}$/.test(id)), `cardActions ≤4 且 id 合规（${cardIds.join(",")}）`)
  // R13-D3: only scan the auth.checkin mapping layer in index.mjs (where outcome is mapped to the
  // host enum), NOT tools.mjs where internal tool outcomes (created/already) are valid but irrelevant.
  // Use the host's actual six-value enum per contract.md §P4. The mapping is a TERNARY, so a regex
  // anchored on `outcome: "literal"` only saw the two early-return literals and let the mapped branch
  // (claimed/done/failed) go unchecked — collect every literal on each `outcome:` line instead.
  const checkinBlock = idxSrc.slice(idxSrc.indexOf("async checkin("), idxSrc.indexOf("async action("))
  const checkinOutcomes = [...checkinBlock.matchAll(/outcome:[^\n]*/g)]
    .flatMap((m) => [...m[0].matchAll(/"([a-z_]+)"/g)].map((s) => s[1]))
  const HOST_CHECKIN_OUTCOMES = ["claimed","done","ineligible","inactive","captcha","failed"]
  check(checkinOutcomes.length >= 4 && checkinOutcomes.every((o) => HOST_CHECKIN_OUTCOMES.includes(o)), `checkin.outcome 只用宿主可判别枚举（${[...new Set(checkinOutcomes)].join(",")}）`)
  // R13-D3b: the anonymous route must report inactive, never a fabricated claim (runtime, not text).
  const anonCheckin = await hooksR6.auth.checkin(async () => ({ type: "api", key: "anonymous" }))
  check(anonCheckin?.outcome === "inactive", `匿名 checkin 运行时 outcome=inactive（实际 ${anonCheckin?.outcome}）`)
  // R13-D4: verify every declared cardAction id has a handler in auth.action that does NOT return "未知".
  for (const cid of cardIds) {
    const actionResult = await hooks.auth.action(async () => null, "rusherai", { id: cid }).catch(() => ({ message: "THREW" }))
    check(!String(actionResult?.message ?? "").startsWith("未知卡片动作"), `cardAction handler 覆盖 id=${cid}`)
  }
} catch (error) {
  problems.push(`动态 import / 行为自检失败：${error?.message ?? error}`)
}

// ---------- 4. source scan (all published text, not just .mjs — BUG#168 family) ----------
const files = []
const scanExt = /\.(mjs|json|md|txt)$/
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (name === "node_modules" || name === ".git") continue
    if (statSync(p).isDirectory()) walk(p)
    else if (scanExt.test(name)) files.push(p)
  }
}
walk(root)
const forbidden = [
  [/D:\\DSH/, "本机路径 D:\\DSH"],
  [/C:\\Users\\/, "本机路径 C:\\Users"],
  [/sk-[A-Za-z0-9]{20,}/, "疑似真 API key"],
  [/eyJ[A-Za-z0-9_-]{40,}/, "疑似 JWT"],
]
for (const file of files) {
  const text = readFileSync(file, "utf8")
  for (const [re, label] of forbidden) check(!re.test(text), `${file.replace(root, ".")} 无 ${label}`)
}
const keyFile = join(root, "src", "firebase-key.mjs")
const keyText = readFileSync(keyFile, "utf8")
check(/export const API_KEY = "AIza[0-9A-Za-z_-]{30,}"/.test(keyText), "firebase-key.mjs 内置站点公开 Web API key")
const leaks = files.filter((f) => f !== keyFile && /AIza[0-9A-Za-z_-]{30,}/.test(readFileSync(f, "utf8")))
check(leaks.length === 0, `站点 key 只出现在 firebase-key.mjs（泄漏文件：${leaks.map((f) => f.replace(root, ".")).join(",") || "无"}）`)

// ---------- report ----------
console.log("PASS:")
ok.forEach((x) => console.log("  ✓", x))
if (problems.length) {
  console.log("\nFAIL:")
  problems.forEach((x) => console.log("  ✗", x))
  process.exit(1)
}
console.log(`\n全部 ${ok.length} 项通过。`)
