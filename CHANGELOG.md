# Changelog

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
