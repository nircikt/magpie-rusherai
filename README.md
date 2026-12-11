# magpie-rusherai

RusherAI（<https://rusherai.com>）的 magpie 反代插件：把站点的免费模型池接进 magpie，并把「每周 50M 额度 / 邀请奖励」做成一等公民（额度卡片 + 自动签到 hook + 工具）。

- provider id：**`rusherai`**（永远不变；改显示名只改 `package.json` 的 `magpie.name`）
- 显示名：**RusherAI**
- 9 个模型：`gpt-6-astra`、`claude-opus-5.5`、`claude-sonnet-5`、`sol`、`terra`、`claude-fable-5`、`claude-fable-5.1`、`glm-5.2`、`kimi-k3`

> 这个插件是把站点自己的前端协议原样翻译成 OpenAI 形状：**不伪造 token、不绕过付费墙、不写死任何人的账号**。上游说「这个模型免费档不可用」时，插件如实回 404 模型级错误。

---

## 一、逆向结论（全部实测，2026-12-11）

| 项 | 结论 |
|---|---|
| 前端 | Vite + React SPA；`/assets/index-*.js` 主包 + 懒加载 `ChatWorkspace/Dashboard/AuthPage` |
| 认证 | Firebase Auth，项目 `aichat-1a829`（邮箱密码 + Google）。Web API key 直接写在前端 bundle 里（公开值） |
| 账号数据 | Firestore `users/{uid}`：`weeklyTokens=50000000`、`used`、`bonusTokens`、`referralCount`、`totalUsed`、`periodStart`、`referralCode`、`referredBy` |
| 聊天 | **只有一个端点**：`POST https://allaitools-generate.freemodels.workers.dev/api/chat`，body `{messages, modelId, thinking, deepSearch, stream}`，**不需要任何凭据** |
| 响应 | `stream:true` → SSE `data: {"choices":[{"delta":{"content":"…"}}]}`；`stream:false` → `{"content":"…"}` |
| 额度 | 50,000,000 tokens / 7 天窗口；**刷新判定完全在客户端**（`now - periodStart >= 604800000` → `used=0`）。服务端没有额度接口 |
| 活动 | 邀请码 `RUSH` + 6 位（字母表 `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`）；被邀请人兑换后，邀请人 `bonusTokens += 5,000,000`、`referralCount += 1`，并写 `referrals/{newUid}` |
| 限额 | 上游 `maxConcurrency` 保守取 1；免费池对部分模型直接回 `404 This model is unavailable for free…` |

没有发现：每日签到接口、充值接口、图片/文件上传、工具调用（function calling）。所以插件**不声明** `toolcall`，也不假装有每日签到。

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
3. **粘贴 refresh token**：浏览器 `localStorage` 里 `firebase:authUser:*` 的 `stsTokenManager.refreshToken`。

## 三、插件提供了什么

### provider
OpenAI 兼容：`/v1/chat/completions`（流式/非流式）、`/v1/models`。请求体里的 `model` 会被映射成上游 `modelId`，其余参数（temperature 等）上游不支持，直接忽略。可选项：

```json
{ "thinking": true, "deepSearch": true, "systemPrefix": "…" }
```

（`thinking`/`deepSearch` 就是站点那两个开关；开着更慢，且免费池更容易回 404。）

### 额度卡片（`auth.usage`）
读 Firestore `users/{uid}` → 「每周额度」窗口：已用百分比（`used/weeklyTokens`）、奖励 tokens、下次刷新时间。未登录时不给窗口（不编造 0）。

### 自动签到（`auth.checkin`）
站点没有「每日领取」，真实活动是**每 7 天自动滚动的额度窗口**。hook 做的事和站点客户端一致：窗口满 7 天就把 `used` 归零、`periodStart` 置为现在，然后如实报告「已刷新 / 还在窗口内 / 匿名没有窗口」。不写「+N tokens 已领取」这种假流水。

### 工具（`magpie tools` / agent 可调）

| 工具 | 作用 |
|---|---|
| `rusherai_status` | worker 健康、登录状态、3 个代表模型实时可用性 |
| `rusherai_models` | 九个模型逐个 ping，返回状态码/耗时/上游错误原文 |
| `rusherai_checkin` | 周额度签到（窗口滚动 + 余额报告） |
| `rusherai_balance` | 余额、奖励、邀请次数、邀请码与分享链接 |
| `rusherai_referral` | 不带参数看自己的码；带 `code=RUSHXXXXXX` 兑换邀请（邀请人 +5M） |

## 四、错误映射

| 上游 | 插件 |
|---|---|
| `404 This model is unavailable for free…` | `404 model_unavailable`（只搁置这个模型，不动账号） |
| 429 / `rate_limit` | `429` + `Retry-After: 2`（宿主换号） |
| 5xx | 重试**一次**后 `502`（只有没产出任何字节时才重试） |
| 200 里塞 `{"error":…}` | 归一成错误事件，绝不当正文吞掉 |
| 空内容 | `502 upstream_error`，不返回空白回答 |

## 五、未知项（不要当事实用）

- **上下文/输出上限**：站点没公布，插件按 128k/32k 保守声明（`src/provider.mjs` 的 `CTX/OUT`），不是厂商数据。
- **免费池的可用性**：`gpt-6-astra` 时通时不通，其余八个常驻 404；这是上游按请求路由的行为，插件不做「隐藏不可用模型」的抖动目录。要用 `rusherai_models` 现场测。
- **Firestore 安全规则**：客户端能写自己的 `users/{uid}`；能否靠 `:commit` 给**别人**加 `bonusTokens` 取决于规则（站点自己的前端就是这么写的，见 `references` 里的实测记录）。

## 六、开发

```bash
node --test tests/contract.test.mjs tests/relay.test.mjs tests/firebase.test.mjs   # 32 用例
node scripts/check.mjs                                                             # 234 项交付自检
```

```
index.mjs            装配：config / auth / provider / tool
src/provider.mjs     基址、9 个模型、模型条目工厂
src/relay.mjs        /api/chat 翻译成 OpenAI（SSE 重建 + 看门狗 + 有限重试）
src/firebase.mjs     Firebase Auth + Firestore REST（登录/续期/读写/事务）
src/tools.mjs        体检、模型矩阵、签到、余额、邀请
src/firebase-key.mjs 站点公开的 Firebase Web API key（唯一持有处）
```

MIT.
