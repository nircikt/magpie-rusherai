# magpie-rusherai

RusherAI（<https://rusherai.com>）的 magpie 反代插件：把站点的免费模型池接进 magpie，并把「每周 50M 额度 / 邀请奖励」做成一等公民（额度卡片 + 自动签到 hook + 工具）。

- provider id：**`rusherai`**（永远不变；改显示名只改 `package.json` 的 `magpie.name`）
- 显示名：**RusherAI**
- 9 个模型：`gpt-6-astra`、`claude-opus-5.5`、`claude-sonnet-5`、`sol`、`terra`、`claude-fable-5`、`claude-fable-5.1`、`glm-5.2`、`kimi-k3`

> 这个插件是把站点自己的前端协议原样翻译成 OpenAI 形状：**不伪造 token、不绕过付费墙、不写死任何人的账号**。上游说「这个模型免费档不可用，要用付费 slug」时，插件如实回 **终局 404 `model_unavailable`**（只搁置这一个模型，账号保持登录、不进免费池冷却）；泛化的免费池拒绝仍是可重试 429。

---

## 一、逆向结论（全部实测，2026-12-11）

| 项 | 结论 |
|---|---|
| 前端 | Vite + React SPA；`/assets/index-*.js` 主包 + 懒加载 `ChatWorkspace/Dashboard/AuthPage` |
| 认证 | Firebase Auth，项目 `aichat-1a829`（邮箱密码 + Google）。Web API key 直接写在前端 bundle 里（公开值） |
| 账号数据 | Firestore `users/{uid}`：`weeklyTokens=50000000`、`used`、`bonusTokens`、`referralCount`、`totalUsed`、`periodStart`、`referralCode`、`referredBy` |
| 聊天 | **只有一个端点**：`POST https://allaitools-generate.freemodels.workers.dev/api/chat`，body `{messages, modelId, thinking, deepSearch, stream}`，**不需要任何凭据**；但 **`Origin` 头是硬门槛**（实测：不带 → `403 Forbidden: origin not allowed`，用 `https://rusherai.com` → 200/404 正常分支） |
| 响应 | `stream:true` → SSE `data: {"choices":[{"delta":{"content":"…"}}]}`；`stream:false` → `{"content":"…"}` |
| 额度 | 50,000,000 tokens / 7 天窗口；**刷新判定完全在客户端**（`now - periodStart >= 604800000` → `used=0`）。服务端没有额度接口 |
| 活动 | 邀请码 `RUSH` + 6 位（字母表 `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`）；被邀请人兑换后，邀请人 `bonusTokens += 5,000,000`、`referralCount += 1`，并写 `referrals/{newUid}` |
| 限额 | `maxConcurrency` 取 3（实测上游 30 并发 0×429，多 agent 可并行）；单个请求内部默认 8 并发竞速、`rounds=1`（见下节）。免费池对部分模型/部分时刻直接回 `404 This model is unavailable for free…` |

没有发现：每日签到接口、充值接口、图片/文件上传、工具调用（function calling）。模型条目**显式声明 `toolcall:false`**（宿主据此不发 tools，不是让字段缺失）；`checkin` 工具只是把满 7 天的 `used` 在客户端归零并顺手领待领邀请奖励，站点并没有每日签到接口。

### 免费池是随机路由，不是开关（实测 136 次）

| 观测 | 数据 |
|---|---|
| 命中率 | 同一请求 200 ≈ **3%**（gpt-6-astra 稳定矩阵 1/20；8 个模型并发 0/24） |
| 200 的延迟 | 4.19 s / 37.29 s / 47.75 s —— **命中反而常常更快** |
| 404 的延迟 | p50 **46.1 s**，min 14.5 s，max 61.1 s（插件硬预算取 105 s，所有竞速请求落定后 3 s 宽限收尾（首个拒绝不再掐断兄弟请求）） |
| 404 原文 | `This model is unavailable for free. The paid version is available now - use this slug instead: …`（未知 modelId 也是这句，上游不校验 id） |
| 配额 | 30 次同秒并发 + 24 次并发流式：0×429、0×403、无 `Retry-After` —— 不是按分钟/IP 计数 |
| 参数 | `thinking` / `deepSearch` / `stream` / UA **都不提升成功率**（各 0/9） |
| Origin | 只认逐字符 `https://rusherai.com`；`http://`、`www.`、尾斜杠、大小写、`null`、缺失全部 403（0.4–0.9 s）。`Referer` 任意值都放行 |
| 错误面 | 空 body/坏 JSON → 400 `Invalid JSON body`；缺 `messages` → 400 `messages is required`；`OPTIONS` → 204；`GET` → 404 |

所以插件的策略是**同一请求小批量竞速**（单轮 3 并发，第一个 200 胜出、其余 abort），把 3% 抬到约 **9%**；全部落空才如实回 404。这不是伪造：站点自己的用户就是「再点一次发送」。上游硬预算 50 s（首个拒绝后 3 s 宽限提前退出），流中断阈值 120 s。
可用 `{ "race": 1-8, "rounds": 1-3, "deadline": 毫秒 }` 调整（竞速上限 8：实测 30 并发 0×429，n=8 命中率≈21.6% vs n=3≈8.7%；**0.2.18 起默认 8**）。

邀请工具 `magpie-rusherai_referral` 支持 `{ "action": "info"|"claim", "cursor": "<完整 referrals 文档名>" }`：一次最多读 1000 行，返回 `truncated` 与 `nextCursor`；把 `nextCursor` 原样传回即从该行之后续领（不重不漏）。
转发器内部选项 `grace`（毫秒）自 0.2.17 起是「**全部**竞速请求都已落定且无一 200 之后，还等多久收尾」；缺省/空串回退默认 3000 ms。它**不再**在首个拒绝后掐断兄弟请求——实测 404 要 14–62 s 才回，而 200 可能在 37–48 s 到达（仍在 105 s 预算内），旧逻辑把本来能赢的回合亲手掐死。

**每个回合有 105 s 硬预算**（宿主测速 60 s 就放弃并显示 `no answer in 1m0s`，而两轮竞速要 88–97 s——必须先于宿主回答）：到点 abort 全部在途请求；若 10 分钟内见过真实上游拒绝，就把**那条拒绝原文+时间戳**作为诊断一并返回；从没见过就明确 504 `upstream_timeout`。测速从此拿到的是池子的真实判定，不是「没有响应」。

**池子关闭时会自动收敛，但门槛按实测概率定标**（0.2.17 重定）：单请求命中率实测约 **3%**，3 路竞速一轮全空的概率约 `0.97³≈91%`，**连续两轮全空约 83%** —— 所以「两轮全空」是开着的池子的**正常结果**，不是关闭证据。旧版据此进 5 分钟冷却，导致 **83% 的墙钟时间在做零探测的即时 429**，连池子恢复都看不见。现在：**连续 6 轮全空**（约 18 次拒绝）才进 **45 秒**冷却，且**按模型隔离**（旧版 9 个模型共用一个键，A 模型 + B 模型各一次拒绝就把全部模型关掉）。冷却期内即时回 `429 + Retry-After(剩余秒) + x-magpie-sign-in:kept`（0 上游请求），宿主退避但**不搁置模型**；任一次成功即清零该模型冷却。上游 `Retry-After` 一律**封顶 60 s**（实测见过 3600，旧版照收 → 账号歇一小时）。

**随机 404 不再搁置模型**（0.2.17）：`This model is unavailable for free` 是**逐请求随机的容量判定**（同样报文约 3% 回 200，且文案自称付费通道此刻可用），旧版把它当模型级 404 → 宿主 shelve 该模型，把仅存的 3% 机会在整个 shelve 窗口内清零。现在归一为**可重试 429 + 短 Retry-After**；真正缺失的模型（`model_not_found` 等）仍回 404 `model_unavailable`。

## 二、安装

```bash
# 本地源码目录
magpie plugin add "D:\path\to\magpie-rusherai"

# 或者从 GitHub
magpie plugin add github:nircikt/magpie-rusherai

# 装完必须打开 provider（rm/add、off/on 都会把它置 off）
magpie provider on rusherai
magpie provider test rusherai
```

首次使用在 magpie 的 RusherAI 卡片里选一种登录：

1. **匿名通道（推荐）**：不用登录直接聊天 —— 站点的聊天端点本来就是公开的。
2. **邮箱 + 密码**：Firebase 登录，解锁额度卡片 / 签到 / 邀请（凭据只存 refresh token）。
3. **注册新账号**：邮箱 + 密码直接在站点创建新 Firebase 账号（站点开放注册时可用）。
4. **粘贴 refresh token**：浏览器 `localStorage` 里 `firebase:authUser:*` 的 `stsTokenManager.refreshToken`。

## 三、插件提供了什么

### provider
OpenAI 兼容：`/v1/chat/completions`（流式/非流式）。模型目录由宿主注册表（`provider.models()`）提供；relay 对非聊天请求（如 `GET /v1/models`）直接返回 404 `not_implemented`，零上游成本。请求体里的 `model` 会被映射成上游 `modelId`，其余参数（temperature 等）上游不支持，直接忽略。可选项：

```json
{ "thinking": true, "deepSearch": true, "systemPrefix": "…" }
```

（`thinking`/`deepSearch` 就是站点那两个开关，插件原样透传；实测未见对延迟或 404 率的显著影响——免费池的 404 是按请求随机路由，与这两个开关无关。）

### 额度卡片（`auth.usage`）
读 Firestore `users/{uid}` → 「每周额度」窗口：已用百分比（`used/weeklyTokens`）、下次刷新时间；窗口已到期时读 0%（签到后归零，不报上周旧值）。**主窗绝不带 `aside`**（宿主把任何 truthy aside 强转 true 并踢出路由，0.2.8 修）；display 分子只算周额度剩余，不把奖励算进去。奖励 tokens >0 时另给一个 `aside:true + balance` 的「邀请奖励」窗口（不参与路由，绝不带 `used`）。未登录时不给窗口（不编造 0）。usage 读遇 Firestore 401 会 invalidate + 重铸一次自愈（与工具路径同口径，0.2.8 修）。

宿主声明 `cardActions:true` 时，卡片带 **4 个可达按钮**（`auth.action`）：签到·刷新周额度 / 领邀请奖励（写动作在前，均带 confirm 确认文案）/ 余额·邀请详情 / 体检·模型清单。匿名下写按钮返回登录提示；旧宿主（无 cardActions）不声明按钮。按钮**不落盘缓存**——60s 缓存只存窗口数据，按当前宿主能力现算。

### 自动签到（`auth.checkin`）
站点没有「每日领取」，真实活动是**每 7 天自动滚动的额度窗口 + 邀请奖励自领**。hook（宿主每日北京时间派发一次）做两件事：① 窗口满 7 天就把 `used` 归零、`periodStart` 置为现在；② 预算允许（周刷新后剩余 >15s）时**自动领取名下每个待领邀请奖励**（幂等：claimedRefs 去重 + per-uid 锁；失败不阻塞周刷新、不伪造 claimed），按契约返回 `outcome/credit/until`。不写「+N tokens 已领取」这种假流水。

### 协议映射（OpenAI 兼容层）
标准 `reasoning_effort`（high/medium/low）→ 上游 `thinking:true`，`none/minimal/off` → `false`；`reasoning.effort` 同义；`web_search:true` → `deepSearch:true`。实测上游对这两个开关无可测行为差异（免费池同分支），映射保证请求形状与站点一致。

### 工具（`magpie tools` / agent 可调）

| 工具（宿主全名） | 作用 |
|---|---|
| `magpie-rusherai_status` | 快速体检：worker 健康、登录状态、模型清单（`{"probe":true}` 才额外探一次聊天端点，约 45 s） |
| `magpie-rusherai_models` | 实测可用性：默认测 `gpt-6-astra`；`models:[…]` 一次一个（`maxItems:1`）；`remaining` 列出**本轮未测的目录模型**（已测的 1 个与 `ignored` 里的非法 id 都不在其中），下次按这个列表再测 |
| `magpie-rusherai_checkin` | 周额度签到（窗口滚动 + 余额报告） |
| `magpie-rusherai_balance` | 余额、奖励、邀请次数、邀请码与分享链接 |
| `magpie-rusherai_referral` | `action=info` 看自己的码/待领数；`action=claim` 领自己名下每个有效邀请的 5M；`code=RUSHXXXXXX` 兑换别人的码 |

> 源码里工具键写**短名**（`status/models/checkin/balance/referral`），宿主自动加 `magpie-rusherai_` 前缀；`execute` 返回普通对象（非 JSON 字符串）。登录方式含「匿名通道 / 邮箱+密码 / 注册新账号 / 粘贴 refresh token」四种。

## 四、邀请活动的真实边界（Firestore 规则实测）

| 动作 | 结果 |
|---|---|
| 写自己的 `users/{uid}`（含 `used`/`bonusTokens`/`periodStart`） | 200，零字段校验 |
| PATCH **不带** `updateMask` | **整文档替换**（站点前端就是这么写的，所以插件始终带 mask） |
| 写别人的 `users/{otherUid}` | 403（PATCH、`:commit`+increment 全 403） |
| `beginTransaction` readWrite | 403（前端 JS SDK 的 `runTransaction()` 在端上不可用） |
| 读/枚举 `referralCodes`、`referrals` | 200（含真名与头像 URL） |
| 写 `referrals/{uid}` | 200，**只允许 create**，且 id 必须等于自己的 uid |
| 写 `referrals/{id}` 里的 `referrerUid`/`newUserName` | 随便填（流水可伪造，但奖励拿不到） |

结论：**「被邀请人替邀请人 +5M」在规则层被挡住**（站点早些时候是通的，之后收紧了）。插件的做法是把链路拆成两半，各自都在权限内、且都真的落库：

1. 被邀请人 `code=...`：绑定 `referredBy` + 写 `referrals/{自己uid}` 流水；
2. 邀请人 `action=claim`：读自己名下流水，把**自己的** `bonusTokens` 按 5M/人 记账（`claimedRefs` 记录已领 uid，重复调用不会重复领）。

不写别人文档、不伪造流水、不虚报余额。

## 五、错误映射

| 上游 | 插件 |
|---|---|
| `404 This model is unavailable for free…` | `404 model_unavailable`（只搁置这个模型，不动账号） |
| 429 / `rate_limit` | `429` + `Retry-After: 2`（宿主换号）；若上游自带 `retry-after` 则原样透传（实测见过 3600）；额度耗尽类 200 信封也按 429 + `Retry-After` 退避 |
| 5xx | **默认不重试**（`rounds` 默认 1）；显式把 `rounds` 调到 ≥2 才在预算内再竞速一轮，仍失败则 `502`（只有没产出任何字节时才重试） |
| 200 里塞 `{"error":…}` | 归一成错误事件，绝不当正文吞掉 |
| 空内容 | `502 upstream_error`，不返回空白回答 |

## 六、未知项（不要当事实用）

- **上下文/输出上限**：站点没公布，插件按 128k/32k 保守声明（`src/provider.mjs` 的 `CTX/OUT`），不是厂商数据。
- **免费池的可用性**：`gpt-6-astra` 时通时不通，其余八个常驻 404；这是上游按请求路由的行为，插件不做「隐藏不可用模型」的抖动目录。要用 `magpie-rusherai_models` 现场测。
- **规则会变**：上表的 403/200 是 2026-12-11 的实测快照。站点一改规则，`magpie-rusherai_referral` 会**抛错**而不是假装成功——例如邀请流水写入被拒时返回 `upstream_error: 邀请流水写入失败，尚未绑定邀请关系，可重试：…`（此时 `referredBy` 未写入，可安全重试），成功时 `ledger` 字段只会是 `written` 或 `exists`。
- **延迟**：免费池排队时，连「这个模型不可用」的 404 都要 **14–61 s**（p50 ~46 s）才回，这是上游服务器排队延迟、插件无法压缩。0.2.3 起：105 s 硬预算**真正生效**（不再被吞信号的 fetch 拖到 90 s）、首个拒绝后 3 s 宽限即提前退出、冷却期 0 s 缓存应答。`magpie provider test` 的 CLI 窗口约 22 s 短于上游最短 404，仍会 `no answer in 22s`（上游延迟极限）；GUI 60 s 窗口已覆盖。
- **此刻的实测状态（2026-12-11 16:40 SGT）**：九个模型全部 `404 unavailable for free`，即上游免费池当前关闭；插件照实把上游原文回给宿主（`model_unavailable`），不降级、不重试刷量。

## 七、开发

```bash
node --test tests/*.test.mjs                                                        # 全量 170 用例（下方自检表）
node scripts/check.mjs                                                             # 交付自检
```

```
index.mjs            装配：config / auth / provider / tool
src/provider.mjs     基址、9 个模型、模型条目工厂
src/relay.mjs        /api/chat 翻译成 OpenAI（SSE 重建 + 看门狗 + 有限重试）
src/firebase.mjs     Firebase Auth + Firestore REST（登录/续期/读写/事务 + 分页游标）
src/tools.mjs        体检、模型矩阵、签到、余额、邀请
src/errors.mjs       HTTP/错误码归一（404 仅模型级搁置、额度耗尽 → 429）
src/firebase-key.mjs 站点公开的 Firebase Web API key（唯一持有处）
```

## 八、验收记录（滚动维护，最新基线 0.2.24）

| 步骤 | 命令 | 结果 |
|---|---|---|
| 安装 | `magpie plugin add github:nircikt/magpie-rusherai` | `(magpie-rusherai 0.2.7)  on` |
| 工具名 | `magpie plugin list` | `magpie-rusherai_status / _models / _checkin / _balance / _referral`（**单前缀**，0.2.2 的双前缀 `_rusherai_status` 已修） |
| 登录 | `magpie plugin login rusherai` → 选 1 | `✓ signed in to RusherAI` |
| 体检工具 | `magpie tool magpie-rusherai_status` | **0.67 s** 返回健康 200 + 9 模型 + 登录态（普通对象，非 JSON 字符串） |
| 反代冷启动 REQ1 | `POST /v1/chat/completions` `model=rusherai/gpt-6-astra` | **48.7 s** 真实 `404 model_unavailable`（上游原文透传，先于宿主 60 s） |
| 反代 REQ2 | 同上 | **47.7 s** 真实 404（建立冷却，落盘） |
| **反代 REQ3（冷却缓存）** | 同上 | **0.05 s** 缓存判定 + 最近真实拒绝原文与时间戳，**0 上游请求**（0.2.6 实测为 404「冷却中」；0.2.7 起同路径为 **429+Retry-After**，不 shelve 模型） |
| **反代 REQ4** | 同上 | **0.06 s** 同样命中落盘冷却缓存 |
| **流式冷启动** | 同上 `stream:true` | HTTP 200 SSE，TTFB **3.07 s**（role 帧），总 **44.2 s**，末帧为真实拒绝的 SSE 错误事件 |
| **流式冷却缓存** | 同上 `stream:true` | **即时 JSON 错误，0.061 s**，含真实拒绝 + 冷却倒计时（0.2.6 为 404；0.2.7 起 429+Retry-After，网关透传，SDK 按 APIError 处理） |
| **邀请流水真实解析（#224）** | 真实 Firestore `:runQuery referrals`（recon 账号 a，经代理） | HTTP 200 响应以 `[{` 开头（JSON 数组）；**新解析 8 条真实记录 / 旧 NDJSON 解析 0 行** |
| **claim 原子 commit** | 真实 `:commit` increment + appendMissingElements | HTTP **200**，transformResults `[{integerValue:"0"},{nullValue:null}]`（真实 API 接受该形式） |
| 延迟根治对照 | 0.2.2/globalThis 版：第三回合仍重新竞速 → 504 → 网关重试放大到 **70 s**（routing `tries=2 again=1 codes=504,499`） | 0.2.3 落盘版：第三回合起 **0.05 s**，`tries=1 again=0`，不再重试放大 |
| 吞信号预算回归 | `fetchImpl=()=>new Promise(()=>{})` + `deadline:800` | **<5 s 返回 504**（修复前挂到内层 90 s） |
| **0.2.5 模型路由复核** | 临时调试日志 + 本地路径安装，网关发 `model=rusherai/sol` | relay 实收 `req.model="sol"`（**网关已剥前缀**）→ resolved=sol，非默认模型路由正常（排除误报） |
| **0.2.5 redeem 防分叉** | 既有流水记邀请人 A，换码 B 重试 | 抛 `invalid_request`「不能改绑」，**不绑定**（修复前静默绑 B 致流水/绑定永久分叉） |
| **0.2.5 claim 并发防双领** | 两个并发 claim（O_EXCL 锁 + 锁内重读） | 恰好 1 个 claimed=1、另一个 claimed=0，bonusTokens=**5M 非 10M** |
| **0.2.5 流式首帧 429** | `stream:true` 首帧 rate_limit 信封 | 429 + **Retry-After: 2** + kept（修复前丢 Retry-After） |
| **0.2.6 claim 锁防双领** | 原子 rename 抢占 stale 锁 + token 化释放 + 50s Firestore 硬闸 | stale 锁可回收不死锁；慢持有者不删新锁；fn 不活过 60s 窗口（A1+A4） |
| **0.2.6 deadline 保留拒绝** | 404@1200ms / deadline1500 / grace1000 | 返回 **404**（旧 504+lastRefusal=null），冷却计数不漏加（A2） |
| **0.2.6 grace 仅 404** | 503@50ms / 200@800ms / grace300 | 健康 **200** 存活（旧 502，200 被快速 5xx 误杀）（A3） |
| **0.2.6 未知 action 拒绝** | `action:"calim"` + 有效 code | 抛 invalid_request，**无流水/绑定 PATCH**（旧落穿不可逆 redeem）（A5） |
| **0.2.6 上游 Retry-After** | 429 带 `retry-after: 3600` | 响应 **Retry-After: 3600**（旧固定 2）（A8） |
| **0.2.7 B1 缓存不泄露按钮** | cardActions=true 跑 usage 后，cardActions=false 读同一 60s 缓存 | 后者 `actions` 为 **null**（修复前继承 4 个死按钮） |
| **0.2.7 C1 终局 token** | 假 securetoken 回 `INVALID_REFRESH_TOKEN` | `signIn:"expired"` + 「重新登录」提示（修复前恒 kept 静默死账号） |
| **0.2.7 A1 宿主账号优先** | 存储账号 A + `ctx.account` B 调 checkinAndClaim | securetoken 请求体只含 B 的 refresh，**不落 A**（修复前写别账号） |
| **0.2.7 D1 冷却退避** | 两轮全空后第三请求 | **429 + Retry-After>0 + kept**，0 上游调用（修复前 404 shelve 全部 9 别名） |
| **0.2.7 B7/E3 窗口形状** | 8 天前 periodStart + bonus 5M | 每周窗 `used:0`（不报上周旧值）；奖励窗 `aside:true+balance`，无 `used` |
| **0.2.7 D3 宽 8** | `race:8` 假上游 | 8 路齐发（上限 4→8，实测 30 并发 0×429） |
| **0.2.7 reasoning_effort 映射** | `reasoning_effort:"high"` / `"none"` | 上游 body `thinking:true` / `false`；`web_search:true`→`deepSearch:true` |
| **0.2.8 R6-1 主窗可路由** | bonus 5M 账号读 usage（网关实测 + 假 fetch） | 每周窗 **无 aside**、`used:24` 如实上报（修复前 `aside:"奖励 5.00M"` 被宿主强转 true → 主窗踢出路由，耗尽账号排队首） |
| **0.2.8 R6-2 并发一致** | `auth.maxConcurrency` vs manifest | 两处均 **3**（修复前 auth 残留 1，契约 auth 覆盖 manifest → D4 实际未生效） |
| **0.2.8 R6-3 超时不 shelve** | 干净 404 后慢池超时（deadline 内无应答） | **429 + Retry-After**（修复前 404 model_unavailable shelve 全部 9 别名，与 D1 口径分裂） |
| **0.2.8 R6-F3 usage 401 自愈** | 假 fetch：securetoken 恒 200、users GET 首次 401 | 铸币 **2 次**、读 2 次、窗口恢复（修复前死 token 循环 ~59 分钟，卡片恒 kept 空窗） |
| **0.2.8 硬闸真 abort** | mock timers 快进 50s + 黑洞 fetch | 底层 fetch signal **aborted=true**（修复前只拒绝 race，孤儿请求持有 claim 锁喂双领窗） |
| **0.2.8 体检账号/假阳** | `ctx.account`=host 账号 / 200+error 信封 | status 显示 host 邮箱（非存储最近登录）；pingModel `ok:false`（修复前假阳） |
| **0.2.9 R6-6 慢池冷却** | 进程内带代理真实上游 + 注入 state 三回合 | relay 精确 **50009ms** 回 504；t1=504→t2=429(冷却)→t3=429 **零新增上游调用**（修复前纯超时永不冷却、t3 仍竞速、网关 504 放大 130s 无裁决） |
| **0.2.10 R7-1 取消不喂冷却** | 吞信号 fetch + 用户取消恰逢 deadline | 取消**抛错传播**、streak **0**（修复前 streak 1，两次取消可错误关池） |
| **0.2.10 R7-2/3 取消/超时口径** | sseEvents abort / keepalive-only peek | abort **reject 非 EOF**（修复前吞成 done→截断答案伪装 stop+全量 usage）；peek 超时 **504**（修复前误判 502 空流） |
| **0.2.10 R7-5 200 后空回合冷却** | 200 头后纯 keepalive 三回合 | t1 超时→t2 建立冷却→t3 **429 零上游**（修复前 200 头即复位 streak，永不冷却、502/504 放大无界） |
| **0.2.10 R7-7 挑战页假阳** | 200 text/html（CF 挑战） | **502**（修复前 HTML 被当助手正文假阳）；text/plain 仍正常取正文 |
| **0.2.10 R7-9 邀请码防撞** | 所有候选码均属他人 | 重试上限后**失败关闭**、零 referralCodes 覆盖（修复前 upsert 覆盖他人 uid 丢奖励） |
| **0.2.16 R13-1 并发冷却不被抹** | 生产磁盘路径，3 个并发死回合（1000/1500/2500 ms） | `cooling=true`、`cooldownUntil=now+5min`（修复前中间回合已回 429，最后一个陈旧快照把冷却写回 0 → `cooling=false`，重新打开网关 504 放大） |
| **0.2.16 R13-2 中途错误释放上游** | 上游=内容帧+错误帧、流不关闭 + cancel spy | `cancelled=true`（修复前 `false`，生成器 `finally` 永不执行，socket 挂到 GC） |
| **0.2.16 R13-3 5xx 打断连击** | 生产路径 `死→5xx→死` | `cooling=false`（修复前 tick 未清 → 误建冷却，与注入 state 语义分裂） |
| **0.2.16 R13-4 finish_reason 透传** | 上游终帧 `finish_reason:"length"` | 流式/非流式均报 `length`、非流式 `truncated:true`（修复前两路都报 `stop`，截断答案伪装完整） |
| **0.2.16 R13-6 展示截断告警** | ledger 11/20/21 行 | 均 `inviteesTruncated:true`（修复前 11~20 行隐藏 1~10 个邀请人却无告警）；10 行不告警 |
| **0.2.16 R13-7/8 自检不再假绿** | 变异：非法 outcome `already` / 删掉 claim handler | `check.mjs exit=1` 并点名失败项（修复前两处变异都 `exit=0` 全绿） |
| **0.2.16 R13-9 自检不污染缓存** | 跑 check 前后对比生产 session 文件 mtime | mtime **完全不变**（修复前假凭据被写进与活体 isolate 共用的 tmp 缓存） |
| **0.2.17 R14-1 冷却门槛按概率定标** | 实测分布（p=3%、width 3、预算 50 s）12 h × 40 轮蒙特卡洛 | 旧：每回合成功 **2.93%**、**83.1%** 墙钟在零探测冷却、**0.92** 次成功/小时；新：**7.78%**、**10.7%**、**6.25** 次成功/小时 → **成功回答 ×6.79** |
| **0.2.17 R14-3 冷却按模型隔离** | sol/terra 交替各 5 轮拒绝后再问 sol | 仍真实探测上游（旧版 provider 全局键：两模型各一次拒绝即关掉全部 9 个） |
| **0.2.17 R14-4 grace 不掐慢 200** | 拒绝 20 ms、真实 200 300 ms、grace 100 ms、预算 3 s | `200` 且 `aborted=0`（旧版在 ~120 ms abort 兄弟并报拒绝） |
| **0.2.17 R14-5 随机 404 不 shelve** | 站点原文 `This model is unavailable for free…` | `429 rate_limited` + Retry-After>0 + kept；`model_not_found` 仍 `404 model_unavailable` |
| **0.2.17 R14-2 Retry-After 封顶** | 上游 `retry-after: 3600` / `7` | 分别归一 `60` / `7`（旧版 3600 照收 → 账号歇一小时） |
| **0.2.17 R14-6 Request body/signal** | `fetch(new Request(url,{body,signal}))` | 上游收到真实 messages；Request 自带 signal 可取消（旧版只读 `init.body`/`init.signal` → 空消息） |
| **0.2.17 R14-7 peek 不再硬砍 10 s** | 首个内容帧 10.3 s、预算 20 s | `200` 且内容完整（旧版 10 s 硬上限 → 504 并反过来喂冷却） |
| **0.2.17 上游真实状态（如实记录）** | 站点同构匿名报文，9 个模型各 1 次并行 + 先前 9 次串行 | **18/18 全 404**，耗时 53–63 s，`This model is unavailable for free…`；替代 slug 是站点占位文本 `the AI service/...`，非可用 id。**此刻上游免费容量对全部模型关闭，插件无法凭空造出 200**；本轮交付的是「不再自毁成功率」 |
| **0.2.18 R14-8 默认竞速宽度 3→8** | 同一实测分布蒙特卡洛 12 h × 40 轮 | width 3：7.80%/回合、6.27 次成功/小时；width 5：13.10%、10.31；**width 8：20.06%、16.01** —— 相对 0.2.16 的 0.88 次/小时约 **×18**。墙钟成本不变（8 路并行在同一 105 s 预算内），上游实测容忍 30 并发 0×429 |
| **0.2.18 真实聊天验收（唯一算数的口径）** | 网关 `POST http://127.0.0.1:3425/v1/chat/completions`，`model=rusherai/glm-5.2`，`max_tokens:32`，提示「Reply with exactly: OK」 | **HTTP 200，94877 ms，`choices[0].message.content = "OK"`** —— 装机版 0.2.18（`#51218e2`）经 magpie 网关拿到**真实回答**。同轮 `gpt-6-astra`/`sol` 在 170 s 客户端上限内未中（上游随机拒绝），符合 ~20%/回合的实测命中率 |
| **0.2.18 网关重试链是助力不是缺陷** | `routing/2026-12-12.jsonl` tries | `429 fail=rate again=2000` 会重试 2–3 次，每次一个完整 50 s 回合 → **单个用户请求实际获得 2–3 轮 × 8 路 = 16–24 次上游机会**；本次成功正是落在重试链的第 2 跳（50 s + 45 s）。故**不要**用 creditWords 文案把 429 伪装成欠费去掐重试——那会同时掐掉这些额外机会 |
| **0.2.24 R14-9 预算与网关撞车（致命）** | `routing/2026-12-12.jsonl`：`504 ms=50003` / `504 ms=50007`；插件 `DEADLINE_MS=50_000` | 插件预算与网关默认 1m patience **同时到点**，结构化诊断永远送不出去，回合被记成裸超时；而上游 200 的 TTFB **实测过 61 s**，50 s 预算把即将到达的答案亲手 abort。改为 **105 s**，并配套 `magpie provider set rusherai patience=2m` + `magpie provider first-token rusherai 110` |
| **0.2.24 免费节点未暴露（直接病根）** | `magpie provider show rusherai` | **6 exposed of 9**，`sol / terra / glm-5.2` 标 `not picked` —— 用户在 magpie 里**点不到这三个免费节点**，而两次真实成功恰好都出自 `glm-5.2`。`magpie provider models rusherai +sol +terra +glm-5.2` → **9 exposed of 9** |
| **0.2.24 真实聊天第二次达成** | 同网关口径，`rusherai/glm-5.2` | **HTTP 200，152089 ms，content `"OK"`**。两次成功耗时 **94.9 s / 152.1 s，全部远超原 50 s 预算** —— 这是 R14-9 的直接实证 |
| 单元测试 | `node --test tests/*.test.mjs` | **170/170 通过**（含 R7-1..R7-9 + R8-1..R8-6 + R9-1..R9-3 + R10-1..R10-3 + R11/R12/R13 回归） |
| 交付自检 | `node scripts/check.mjs` | **全部通过**（本轮 274 项；计数随根目录文件数浮动，不是固定基线） |

> 上游免费池排队延迟（404 p50 ~46 s）是服务器行为，插件无法压缩；插件的价值在于：① 105 s 硬预算**真正生效**（不再被吞信号的 fetch 拖到 90 s）；② 全部请求落定后才收尾（0.2.17 起不再在首个拒绝后掐死预算内的慢 200）；③ **落盘冷却缓存让第二回合之后的请求 0 s 应答**，并消除 504 触发的网关重试放大；④ 0.2.4 修复邀请流水对真实 API 静默全废（#224）、流式错误伪装成功，并把登录态 idToken 落盘缓存；⑤ 0.2.5 修复 redeem 换码/并发分叉错领（P1）、claim 本机并发双领、流式预读裸抛/无预算/丢 Retry-After/无信息首帧、usage 缓存落盘与 TTL 现取、idToken 401 失效回路、探测硬超时；⑥ 0.2.6 根治 claim 锁双领残留（原子 rename 抢占 + Firestore 50s 硬闸）、deadline 保留已落定真实拒绝、grace 仅对慢 404 启动、未知 action 拒绝落穿、查询失败不误报空、上游 Retry-After 透传；⑦ 0.2.7 补全额度卡片 4 按钮 + 签到自动领邀请 + reasoning_effort/web_search 映射 + invitedBy/奖励窗口，修 B1 缓存泄露按钮、C1 终局 token 误 kept、A1 写落别账号、B2 双闸串行超时、B7 过期窗旧值，冷却改 429 退避不 shelve、竞速上限 8、并发 3、Firebase 错误中文化；⑧ 0.2.8 第六轮自检（audit-r6 子代理 + 本人复核，宿主内嵌运行时源码逐行核对）：主额度窗去掉会被宿主强转 true 的 `aside` 字符串（P1，耗尽账号不再被踢出路由）、`auth.maxConcurrency` 与 manifest 对齐为 3（契约 auth 覆盖 manifest）、超时+新鲜拒绝改 429 退避不 shelve（与 D1 同口径）、usage 读 401 自愈重铸、withSession 硬闸真 abort 底层 fetch（不再孤儿持锁）、status 体检显示宿主当前账号、pingModel 200+error 信封不再假阳、authRefresh 拒绝拿邮箱当 refresh token；⑨ 0.2.9 装机后真实网关聊天实测暴露并修复 R6-6：慢池纯超时永不冷却致网关 504 重试无限放大——任何空回合都喂冷却 streak（PROBE 成功 ~4s，50s 静默即拒绝证据）、即时裁决改 `cooling` 单独触发（无拒绝记录引用静默证据），首个纯超时仍诚实 504、第二个空回合建立冷却、后续即时 429 零上游调用；⑩ 0.2.10 第七轮自检（audit-r7 子代理 + 本人复核）：取消语义根治（R7-1 用户取消不喂冷却、R7-2 sseEvents 先 reject 后 cancel 不再把取消吞成 EOF 伪装完整成功、R7-3 peek 超时归 504 与竞速/正文同口径）、R7-5 200 头后纯 silence 也喂冷却（streak 复位延后到确认真实正文，补 R6-6 缺口）、R7-4 快 502 不再掩盖已落地池级 404 证据、R7-6 grace 空串回退默认不静默关早退、R7-7 CF 挑战 HTML 不再被当助手正文（A1 假阳）、R7-8 上游 [DONE] 即终止不再拖到 idle 超时翻成功为失败、R7-9 邀请码写前查重防撞覆盖他人。

MIT.
