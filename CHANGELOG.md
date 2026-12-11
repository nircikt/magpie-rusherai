# Changelog

## 0.2.3 — 2026-12-11

全面自检（对照 dsh-plugin-dev 契约 + 4 路审计）后的延迟与正确性修复：

- **测速延迟根治（P1）**：`raceUpstream` 此前在选出胜者后仍 `await Promise.all(全部)`，而宿主注入的 fetch ���**吞掉 AbortSignal**（陷阱 #91/#95）——被 abort 的兄弟请求不会 settle，导致 50 s 预算形同虚设、实际挂到内层 90 s。改为 `Promise.race([allDone, winner, deadline, grace])` **不再等待 Promise.all**，并把内层首字节超时按预算封顶（`min(TTFB, budget)`）。回归测试：`fetchImpl=()=>new Promise(()=>{})`（永久挂起）+ `deadline:800` → **<5 s 返回 504**（修复前挂 90 s）。
- **提前退出宽限（grace，默认 3 s）**：首个真实拒绝到达后再等 3 s 看有没有 200，没有就立即 abort 其余在途请求并返回，不必等满 50 s。全 404 时排队中的兄弟请求被真正取消。
- **冷却期即时应答**：进入 5 min 冷却且引用未过期时，直接返回缓存的 404（**0 s**），不再每回合烧请求；进入冷却即清零 emptyStreak，5xx 不再误累加空轮计数。
- **冷却状态跨实例落盘（#11，延迟根治关键）**：网关**每请求新起插件 isolate/进程**，闭包计数每次归零，连 `globalThis` 也不跨 isolate 共享（实测第三回合仍重新竞速并 504，触发网关重试放大到 70 s）。改为把负缓存**落盘**（`os.tmpdir()` 下按 provider 键控的 JSON，原子 rename 写入，skill D4「跨实例负缓存落盘」），每请求新鲜读取，使本机所有 relay 实例共享一份判定；测试态（`NODE_TEST_CONTEXT`）改用进程内可重置 state，不碰真实文件。回归：两个独立 relay 实例，A 烧两空轮建立冷却，B（全新闭包）**0 请求**命中缓存。落盘后第三回合起 0 s 缓存应答，且超时也引用最近真实拒绝回 404（不再 504 触发网关重试）。
- **流式空闲看门狗（C4）**：`sseEvents` 双 deadline——keepalive（`:` 行）只续 lastByte，真实 `data:` 才续 lastData；首字节后挂死能被空闲超时切断并 cancel reader。
- **200 藏业务错误信封（A1）**：非流式 SSE 循环检测 `obj.error` → 归一为错误响应，不再把错误当正文吞。
- **账号保留（A6/BUG#136）**：所有非 401/非会话失效错误带 `x-magpie-sign-in: kept`，模型级 404、502/504、429 不再误标账号失效。
- **429 文案分层（A3）**：额度/余额耗尽（402 或 insufficient/quota_exceeded/额度不足）携带「额度/余额/quota」词 + retry-after 60，让网关换号而非指数重试；纯限流保留 retry-after 2。
- **工具契约修正（§P5）**：源码改用**短名** `status/models/checkin/balance/referral`（宿主自动加 `magpie-rusherai_` 前缀，此前写全名会双前缀）；`execute` 返回**普通对象**而非 `JSON.stringify` 字符串；`models` 加 `maxItems:1`、`referral.code` 加 `pattern` 校验。
- **注册登录方式（G1）**：新增「��册新账号」method（站点开放注册、无需邮箱验证），复用 `signUpWithPassword`（此前是死代码）。
- **粘贴 token 补全邮箱（G3）**：`accounts:lookup` 把 uid 换成邮箱用于卡片显示；并 `ensureProfile` 初始化 Firestore 档案（G6）。
- **usage 额度卡片**：60 s 成功 / 5 s 失败缓存、透传 `opts.signal`、读档前 `ensureProfile`、错误返回 `signIn:"kept"`。
- **commit() 丢字段修复（#10）**：同一 write 同时带 fields 与 increment 时，展开为 update + transform 两条写，不再丢弃普通字段。
- **凭据落盘 0600**：`saveAccount` 以 `{mode:0o600}` 写入。
- **自检扫描扩面（#9）**：`check.mjs` 现扫描 `.mjs/.json/.md/.txt` 全部发布文本，不止 `.mjs`。
- 测试 39 → **47**（新增：吞信号预算回归、grace 提前退出、全 404 取消兄弟、流空闲看门狗、kept 头、429 额度文案、commit 双写、冷却跨实例共享）；自检 **243** 项通过。
- 说明：Firebase refresh token 是**永久凭据**（不轮换、仅吊销时失效），idToken 由 loader 每请求现铸，故 `expires:0`（永不调度续期）是正确形状，不伪造 1 h 到期。

## 0.2.2 — 2026-12-11

- **测速不再「没有响应」**：宿主测速 60 s 就放弃，而竞速要 88–97 s 才拿到结果，宿主只能显示 `no answer in 1m0s`。现在每个回合有 **50 s 硬预算**（`deadline` 可调），到点主动 abort 全部在途请求并**先于宿主**给出回答：
  - 有 200 → 正常返回；
  - 有真实拒绝 → 原样透传（404 model_unavailable）；
  - 都没等到 → 引用**最近 10 分钟内的真实上游拒绝**（带时间戳）一并返回，而不是空洞的超时；
  - 连引用都没有 → 明确 504 `upstream_timeout`。
- 竞速改为单轮 3 路（预算内塞不下第二轮；404 p50 46 s，两轮必超宿主窗口）。冷却机制不变。
- `race` / `rounds` / `deadline` 全部可从插件 options 传入。
- 测试 37 → **39**（新增：预算耗尽引用最近拒绝、无引用时显式超时）。

## 0.2.1 — 2026-12-11

- **关闭检测**：连续两轮竞速全空 → 5 分钟冷却（每次只发 1 个请求、单轮，约 45 s 快速失败，而不是每回合烧 90 s）。任一次成功立即清零。
- `race` / `rounds` 现在真的能从插件 options 传进来（此前只在内部常量里）。
- 补测试：两轮全空后第三次只发一个请求（37 用例）。

## 0.2.0 — 2026-12-11

- **免费池随机路由的应对**：实测命中率约 3%、404 要 14–61 s、200 反而常更快，于是把单个请求改成小批量竞速（默认 3 并发 × 2 轮，第一个 200 胜出、其余 abort），命中率 3% → ~17%；全部落空才回 404。可用 `{race,rounds}` 调整。
- 首字节宽限 60 s → **90 s**（实测 200 最长 61.1 s，60 s 会把真实答案误判成超时）；流中断阈值保持 120 s。
- 404 现在也进入下一轮竞速（此前只对 5xx 重试），因为 404 在此上游是"这次没抽中"而不是"模型不存在"。

## 0.1.5 — 2026-12-11

- 账号类工具在匿名通道下的报错改写为「当前是匿名通道（聊天可用，但没有账号）…」，不再误报「还没登录」。

## 0.1.4 — 2026-12-11

- `rusherai_status` 默认不再探聊天端点（免费池连拒绝都要 45 s，会撞宿主工具时限），改为 0.8 s 返回健康/登录/目录；要探就 `{"probe":true}`。
- `rusherai_models` 默认只测 `gpt-6-astra` 一个模型（实测 48.9 s 拿到真实 404），返回 `remaining` 供分批继续。

## 0.1.3 — 2026-12-11

- `rusherai_status` 探针宽限 45 s。

## 0.1.2 — 2026-12-11

- 探针不再打满宿主的工具时限：`rusherai_models` 两路并发、`rusherai_status` 单路。

## 0.1.1 — 2026-12-11

- 邀请链路按实测 Firestore 规则重做：被邀请人只写自己的 `referredBy` + `referrals/{自己uid}` 流水；新增 `action=claim` 让邀请人从**自己的**文档领 5,000,000/人（`claimedRefs` 防重复）。不再尝试写他人 `bonusTokens`（实测 403）。
- 探针按上游真实延迟标定：单次宽限 90 s（免费池连 404 都要 43–52 s），`rusherai_models` 3 路并发。
- 记录关键门槛：worker 要求 `Origin: https://rusherai.com`，否则 `403 Forbidden: origin not allowed`。

## 0.1.0 — 2026-12-11

首个版本，逆向自 rusherai.com 线上前端（2026-12-11 抓取）。

- provider `rusherai`：9 个模型，`/api/chat` 反代，OpenAI 形状（SSE 重建 + 非流式聚合）
- 错误分层：模型级 404 / 429+Retry-After / 5xx 单次重试后 502 / 200 错误信封归一 / 空内容 502
- 登录：匿名通道、邮箱+密码（Firebase）、粘贴 refresh token；凭据只存 refresh token
- 额度卡片：`users/{uid}` 的 50M/7 天窗口（used 百分比 + bonus + 下次刷新）
- 自动签到 hook：按站点同款规则滚动 7 天窗口，如实报告 claimed/already/inactive
- 工具：`rusherai_status`、`rusherai_models`、`rusherai_checkin`、`rusherai_balance`、`rusherai_referral`
- 邀请活动：`RUSHxxxxxx` 兑换 + 5,000,000 bonus（commit 事务里对邀请人 increment）
- 测试 32 项 + 自检 234 项
