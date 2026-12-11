# Changelog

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
