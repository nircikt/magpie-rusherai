# Changelog
## 0.2.26 - 2026-12-12

- 图标改为 rusherai.com 官网 SVG（绿渐变四角星光），替换此前自绘图标；magpie.icon 与源码 ICON 同步。


## 0.2.24 — 2026-12-12

- R17-7：把两种同文案拒绝拆开。「`unavailable for free` + `paid version is available now - use this slug instead`」
  是**确定性的“这个模型不在免费池”**，之前被误当随机容量拒绝 → 429 让网关反复重打同一模型。
  生产路由 19:18–19:21 实测 51s / 70s / 53s 三次 429 加第四次重试，最终 199997ms / 499 canceled，
  每一次上游回复都明说付费替代 slug，根本不可能出答案。现在直接 404 `model_unavailable` + kept，
  只搁置该模型；同时不喂共享池的 emptyStreak，避免一个付费模型把其余模型一起冷却。
- 回归：新增 2 条 R17-7 用例；177/177 测试、278/278 静态检查（旧用例里的容量文案同步为不带 slug 的版本）。
- R17-8：修掉 R15-1b 工厂用例的时序抖动（旧版 7 个分支各 sleep 80ms 而 ceiling 只有 120ms，整套测试并行跑时 ceiling 先于分类触发，429 偶发红成 404，实测 1/2 次）。去掉人为延迟、ceiling 放到 400ms，连续 3 轮 177/177 稳定。

## 0.2.23 — 2026-12-12

- R17-3：**全静默回合**原来既不触发 verdict ceiling，也没有任何结论，最后靠内层 90s TTFB 超时抛出
  upstream unreachable，宿主看到 `s=502 ms=90009`（生产路由日志实测）。现在 ceiling 到点也结束全静默回合，
  并把「没有任何上游结论」判成 timeout（返回真实的池结论 429/504），不再伪装成 502。
- 回归：新增/改写 2 条 R17-3 用例（全静默回合、5xx + 静默分支），全量 175/175、check 278/278。
## 0.2.22 — 2026-12-12

- R15-1b：修复 0.2.21 的入口漏传——index.mjs 没把 ceiling 传给 createRelay，导致默认安装仍等 90s。现 factory 显式透传（`ceiling: 0` 可关闭、空串回退默认），package.json 清单声明 ceiling:70000，新增 `tests/factory.test.mjs` 从真实工厂入口回归（旧测试只测 createRelay，是假绿）。

## 0.2.21 — 2026-12-12

- R15-1：修复单个静默上游分支把整个回合拖到 90s 的问题。已有真实非 5xx 结论后，到 70s 仍未出现 200 就结束该轮；无结论或仅 5xx 时继续等待，慢速 200 不受影响。新增 4 条回归测试；ceiling 可配，0 关闭。

# Changelog

## 0.2.20 — 2026-12-12

- `package.json` 的 `magpie.options` 默认值与 `src/relay.mjs` 代码默认值对齐：`race` 3 → 8、`deadline` 50000 → 105000。修复清单旧值覆盖代码新默认、把已验证可等到 61s 的 200 在 50s 处掐断成 504 的回归。
- 测试 170/170、`scripts/check.mjs` 274/274 通过。

## 0.2.19

R14-9：**回合预算与网关 patience 撞车**，以及**三个免费节点从未被暴露**。这两条是「免费节点聊不通」最直接的病根，且都已用真实聊天验收。

- **预算撞车（致命）**：`DEADLINE_MS` 原为 `50_000`，与 magpie 网关默认 **1m patience** 同时到点——路由日志实测 `504 ms=50003` / `504 ms=50007`，插件的结构化诊断永远送不出去，回合被记成裸超时。更要命的是上游 200 的首字节**实测过 61 s**（`TTFB_TIMEOUT_MS` 注释自证），50 s 预算把**即将到达的答案亲手 abort**。改为 **105 s**：低于 provider 的 first-token 窗口（110 s）、高于实测最坏 TTFB，保证插件总是先给出真实判定。
- **配套网关设置**（无需重启 magpie）：`magpie provider set rusherai patience=2m`、`magpie provider first-token rusherai 110`。
- **免费节点未暴露**：`magpie provider show rusherai` 显示 **6 exposed of 9**，`sol / terra / glm-5.2` 标 `not picked` —— 用户在 magpie 里根本点不到这三个免费节点。已 `magpie provider models rusherai +sol +terra +glm-5.2` → **9 exposed of 9**。
- **真实聊天验收（两次）**：网关 `POST /v1/chat/completions`，`model=rusherai/glm-5.2`，提示「Reply with exactly: OK」→ **HTTP 200 / 94877 ms / `"OK"`**，第二次 **HTTP 200 / 152089 ms / `"OK"`**。两次耗时**全部远超原 50 s 预算**，是 R14-9 的直接实证。
- **反直觉结论（已写进 README）**：网关对 `429 fail=rate` 的 `again=2000` 重试链**是助力**——每跳都是一个完整探测回合，单个用户请求因此获得 2–3 轮 × 8 路 = 16–24 次上游机会，两次成功都落在重试链的第 2/3 跳。**不要**用 creditWords 文案把 429 伪装成欠费去掐这条链。

测试 170/170，自检 274/274。

## 0.2.18

R14-8：**默认竞速宽度 3 → 8**。这是「到底能不能拿到一句回答」上最大的单一杠杆，且**不增加墙钟成本**——8 路是并行跑在同一个 50 s 预算里的。

- 实测单请求命中率 ~3%：3 路每回合命中 ~8.7%，8 路 ~21.6%。上游实测容忍 **30 并发 identical 请求、0×429**（PROBE D3），8 路远在其容忍范围内。
- 按实测分布蒙特卡洛（12 h × 40 轮，预算 50 s）：width 3 → **7.80%/回合、6.27 次成功/小时**；width 5 → 13.10%、10.31；**width 8 → 20.06%、16.01**。相对 0.2.16 的 **0.88 次/小时**，约 **×18**。
- 冷却连击门槛仍按「回合」计（6 轮），宽度提高后等价于更多次真实拒绝证据，误判开池为关池的概率进一步下降（冷却占时 10.71% → 6.09%）。
- `race` 选项仍可 1–8 覆盖；上限未变。

测试 170/170（新增默认宽度断言），自检 274/274。

## 0.2.17

R14：**免费聊天可用性专项**。0.2.16 把外围缺陷修干净了，但免费节点仍然聊不通——本轮直接对着「真实聊天能不能成」查，发现插件自己在把本来能命中的回合掐死。全部修复都有实测或按实测分布的统计对照。

**先说如实结论**：用站点完全同构的匿名报文（`POST /api/chat`，仅 `Content-Type` + Origin/Referer，无 Authorization）实测 **18/18 全 404**（9 个模型并行各 1 次 + 先前 9 次串行），每次耗时 53–63 s，报文一律 `This model is unavailable for free. The paid version is available now - use this slug instead: the AI service/the AI service-5.5-flash-preview`。该「替代 slug」是站点自己的占位文本，不是可用模型 id；站点模型目录也确认就是这 9 个，没有别的免费 id。**此刻上游免费容量对全部模型关闭，站点自己也聊不了，插件无法凭空造出 200。** 本轮交付的是「不再自毁成功率」。

- **R14-1 冷却门槛按实测概率重定标（核心）**：单请求命中率实测 ~3%，3 路竞速一轮全空概率 `0.97³≈91%`，连续两轮全空 `≈83%` —— **「两轮全空」是开着的池子的正常结果，不是关闭证据**。旧版据此进 5 分钟冷却，等于绝大部分时间在做零探测的即时 429，连池子恢复都观察不到。改为**连续 6 轮全空**（约 18 次拒绝）才进 **45 秒**冷却。按实测分布做 12 h × 40 轮蒙特卡洛：旧 **2.93%/回合、83.1% 时间在冷却、0.92 次成功/小时**；新 **7.78%/回合、10.7%、6.25 次成功/小时** → **成功回答 ×6.79**。
- **R14-2 上游 Retry-After 封顶 60 s**：旧版原样采纳（实测见过 `3600`），一次瞬时上游 429 就让账号歇一小时。
- **R14-3 冷却故障域改为按模型**：旧版状态文件与 tick 目录都是 provider 全局键，A 模型一次拒绝 + B 模型一次拒绝就凑满连击，把 9 个模型一起关掉。磁盘文档改为 `models` 映射，tick 文件名带模型标签，写回时重读并保留兄弟模型的判定；旧扁平格式仍可读（升级不丢活体冷却）。
- **R14-4 grace 不再掐死预算内的慢 200**：实测 404 要 14–62 s 才回，而 200 可能在 37–48 s 到达（仍在 50 s 预算内）。旧版「首个 404 + 3 s」就 abort 全部兄弟，把能赢的回合变成拒绝，再反过来喂冷却。grace 触发改为**全部请求都已落定且无一 200**。
- **R14-5 随机容量拒绝不再搁置模型（最高频路径）**：`This model is unavailable for free` 是逐请求随机的容量判定（同报文 ~3% 回 200，文案自称付费通道此刻可用）。旧版归一为模型级 404 → 宿主 shelve 该模型，把仅存的 3% 机会在整个 shelve 窗口清零；这条路径占约 91% 的回合。现归一为**可重试 429 + 短 Retry-After + kept**；真正缺失的模型（`model_not_found` 等）仍 404 `model_unavailable`。拒绝证据（`lastRefusal`）与连击推进不变。
- **R14-6 Request 对象的 body/signal 不再被丢**：旧版只读 `init.body` / `init.signal`，宿主用 `fetch(new Request(url,{body,signal}))` 时上游收到的是**空 messages**，且自带 signal 无法取消。现从 Request 克隆读 body、并采纳其 signal。
- **R14-7 首帧 peek 不再硬砍 10 s**：推理模型思考超过 10 s 就被判 504，再反过来喂冷却。改为只受回合预算约束。

测试与自检：`node --test tests/*.test.mjs` **169/169**（新增 Request body/signal、慢首帧、按模型隔离、grace 不掐慢 200、Retry-After 封顶等回归）；`node scripts/check.mjs` **274/274**。

**注意**：本轮同时改写了 16 条把旧有害行为钉死的断言（随机拒绝→shelve、2 连击→5 分钟冷却、首个 404 即掐兄弟、Retry-After 3600 照收）。它们此前是「绿」的，但锁的正是让免费节点用不了的行为。

## 0.2.16

R13 审计（三个子智能体并行审计 relay / data / contract 三层 + 本人复核）：**11 条确证缺陷全部修复，3 条存疑按同类缺口提升为修复**。每条都有修复前复现与修复后对照。

### R13-1（P0）并发空回合抹掉刚建立的冷却——R12 tick 机制的残留同类竞态
- R12 用原子 tick 文件修好了「空回合计数」竞态，但**冷却本身仍是整快照回写**：`st` 在请求开始时加载，请求结束时 `saveDiskState(st)` 整份写回。一个在冷却建立**之前**启动、**之后**结束的空回合，会把自己陈旧的 `cooldownUntil:0` 写回，抹掉别的 isolate 刚建立的冷却。
- 真正的元凶不是 `noteEmpty`：404 分支在 `noteEmpty()` **之前**先 `persist()` 写 `lastRefusal`，那一步就把冷却清零了，随后 `noteEmpty` 读磁盘只看到 0，采纳不到任何东西。
- 实测（生产磁盘路径，3 个并发死回合 1000/1500/2500 ms，`maxConcurrency=3` 正是插件配置）：修复前 `cooldownUntil=0, cooling=false`（中间那个回合明明返回了 429）；修复后 `cooldownUntil=<now+5min>, cooling=true`。顺序两次对照始终 `cooling=true`。
- 修复：新增 `persistVerdict()`——写盘前采纳磁盘上仍然有效的 `cooldownUntil`（取 max）与更新的 `lastRefusal`；**所有非成功路径**（404 记录拒绝、5xx、其他错误、`noteEmpty`）一律走它。`noteContent` 与 200 头路径保留普通 `persist()`，因为「真实成功清冷却」是有意的。

### R13-2（P1）流式「内容后中途错误帧」泄漏上游 socket
- 上游先吐内容帧再吐错误帧时，`emit()` 抛错进入 `start()` 的 catch，只 enqueue 错误事件 + close，**从不 `events.return()`**；`sseEvents` 生成器悬停在 yield，其 `finally`（`reader.cancel()`）永不执行，且 idle 计时器已在 yield 前清掉，无看门狗兜底。
- 实测：内容+`[DONE]` 正常结束 `cancelled=true`；首帧错误（peek 路径）`cancelled=true`；**中途错误 `cancelled=false`**（等 1.2 s 仍挂起）。修复后中途错误路径 `cancelled=true`，新增回归用不关闭的上游流 + cancel spy 断言。
- R12 修的是客户端 cancel 路径，漏了这条；两处现已对齐（`streamCtrl.abort()` + `events.return()`）。

### R13-3（P2）5xx 不打断磁盘 tick 连击（生产/测试语义分裂）
- 注释明言「5xx 不是池关闭的证据」，测试模式靠 `st.emptyStreak=0` 实现；但生产连击由 tick 文件计数，5xx 分支没清 tick，于是「死→5xx→死」在生产路径产路径**建立了冷却**（过度冷却），同样序列在注入 state 下不建立。
- 实测（生产路径）：修复前 `dead→5xx→dead` → `cooling=true`；修复后 → `cooling=false`，与注入 state 语义一致。

### R13-4（P2）上游 `finish_reason:"length"` 被吞，一律报 `stop`
- 翻译层只提取 content，从不读上游 `choices[0].finish_reason`；非流式的 `truncated` 只反映本端预算截断。模型因 token 上限截断时，插件把不完整答案报成完整答案。
- 实测：上游终帧 `finish_reason:"length"` → 修复前流式/非流式都报 `"stop"`、`truncated:undefined`；修复后两路都报 `"length"`，非流式同时置 `truncated:true`。

### R13-5（P2）签到滚存文案硬编码 50M，对站点真实额度谎报
- R12 修好了**写入**（不再回写 `weeklyTokens`）与**卡片**（诚实显示 0），但滚存 **message** 仍用常量 `WEEKLY_TOKENS`：`weeklyTokens=10M` 的账户滚存后回「本周可用 50,000,000 tokens」，与同一返回对象里的 `profile.weeklyTokens=10M` 自相矛盾；`weeklyTokens=0`（被撤销）的账户同样被告知有 50M。
- 修复：改用 `after.weeklyTokens`（已在手，零额外读）。实测 10M → 「本周可用 10,000,000」，0 → 「本周可用 0」。

### R13-6（P2）`balanceInfo` 截断标记与展示上限脱钩
- 卡片只展示 `slice(0,10)`，但 `inviteesTruncated` 阈值是 `>20`（R12 为区分「恰好 20」把查询 limit 提到 21 时留下的魔数）：ledger 有 11~20 条时隐藏 1~10 个邀请人却**不告警**，宿主认为列表完整。
- 修复：阈值改 `>10`，与展示上限同源。R12 那条「恰好 20 → 不截断」的回归断言正是把这个脱钩钉死的共犯，已改写为按展示上限断言（10 → 无标记；11/20/21 → 标记为真），查询仍读 21 行以保证 `invites` 诚实。

### R13-7（P2）`check.mjs` 的 checkin outcome 断言可被变异假绿
- 允许表混入了 `created`/`already`（那是**工具**返回值的内部 outcome，不是宿主钩子枚举），且漏了宿主真实枚举里的 `ineligible`/`captcha`；正则 `outcome:\s*"..."` 只匹配字面量，而 `index.mjs` 的映射是**三元表达式**，`claimed/done/failed` 三个分支根本没被扫到。
- 变异实测：把映射改成 emit `"already"`（宿主会改写成 failed 的非法值）→ 修复前 `check.mjs exit=0`；修复后 `exit=1` 且点名 `failed,inactive,claimed,already,done`。
- 修复：允许表改宿主六枚举；只扫 `index.mjs` 的 `async checkin(` 块；按行收集**所有**字符串字面量（覆盖三元分支）；另加运行时断言（匿名 checkin 必须 `outcome==="inactive"`）。

### R13-8（P2）`check.mjs` 的 cardActions 断言只看源码文本，死按钮变异假绿
- 变异实测：删掉 `if (id === "claim") {...}` 整个 handler（卡片仍声明 claim → 点击落「未知卡片动作」死按钮）→ 修复前 `check.mjs exit=0`（同副本 `contract.test.mjs` 抓得到）；修复后 `exit=1` 且点名 `cardAction handler 覆盖 id=claim`。
- 修复：对每个声明的 id 真实调用 `auth.action`，断言返回不是「未知卡片动作」。

### R13-9（P3）`check.mjs` 自身污染生产共享缓存
- `node --test` 会设 `NODE_TEST_CONTEXT`，测试因此走内存态；但 `node scripts/check.mjs` 不设，R6 的 usage 探针把假条目写进 `os.tmpdir()` 下与活体 magpie isolate **共用**的 session/usage 文件（整份读改写，并发时可能丢更新）。
- 修复：在任何动态 import 之前 `process.env.NODE_TEST_CONTEXT ??= "check-isolated"`。实测：跑 check 前后生产 session 文件 mtime 完全不变。

### R13-10（P3）签到子项失败仍报 `outcome:"claimed"`
- 自动领邀请失败时错误被吞进 message，outcome 仍按 `rolledOver/claimed` 判定；宿主契约要求「任一子项失败一律 failed」（已领项重试命中幂等分支，无副作用，宿主当天还会重试）。修复后 `claimError` 存在即 `failed`，滚存结果与跳过原因仍完整保留在 message。

### R13-11（P3）窗口内签到文案把邀请奖励算进周额度
- `available` = 周剩余 + 奖励，措辞却是「周窗口内：剩余 X」。实测 used 12M + bonus 5M → 报「剩余 43,000,000」而周剩余其实是 38,000,000（与 R6-4 修的 display 分子混奖励同类，只是发生在工具文案）。修复：周窗口措辞用 `weeklyLeft`，奖励另述。

### 提升为修复的 3 条存疑
- **限流文案空格拼写**（R12 quota 修复的同类缺口）：`rate limit exceeded` / `rate limited` / `insufficient quota` / `You exceeded your current quota` 原来落到 502 且**无 Retry-After**，宿主当传输错误重试；现按 429 + Retry-After 退避（实测四种文案全部 429 且带 Retry-After + `x-magpie-sign-in: kept`）。
- **usage 帧前置被丢弃**：peek 跳过「无正文无错误」的帧时把其中的真实 usage 一起丢了，末帧 usage 被估算覆盖。实测 usage 前置 → 修复前 `{1,3,4}`（估算），修复后 `{11,22,33}`（真实）。
- **路由守卫被 Request/相对路径绕过**：`new URL(String(input))` 对 Request 对象得到 `"[object Request]"` 抛错，catch 放行旧的宽松行为，目录探针又变成真实聊天回合。实测 `Request GET /v1/models` 修复前 200 + 1 次上游调用；修复后 404 + **0 次上游调用**（字符串 URL 与相对路径同样 404）。

### 文档订正
- README §三：`/v1/models` 改为如实描述——目录由 `provider.models()` 注册表提供，relay 对非聊天请求回 404 `not_implemented`（R12 行为，文档漏改）。
- README §二：登录方式补第 4 种「注册新账号」（代码与 §三 自述都是四种，§二 只列了三种）。
- README §八：版本头从「0.2.7」改为「滚动维护，最新基线 0.2.16」；自检计数从过期的「258 项」改为当前值并注明**计数随根目录文件数浮动，不是固定基线**。

### 测试与自检
- 新增 7 个 R13 回归（空格限流文案、流式/非流式 `finish_reason:length`、中途错误释放上游 socket、usage 前置不丢、Request/相对路径路由、5xx 打断连击），并改写 R12 那条钉死展示脱钩的断言。总计 **163/163 通过**。
- `node scripts/check.mjs`：**273 项全通过**（比 0.2.15 的 280 少，是把 4 条误放在 5 工具循环内、每条重复跑 5 次的断言移出循环——虚增的 16 项去掉，另加 4 项 cardAction 运行时覆盖 + 1 项匿名 checkin 运行时断言）。
- 变异验证：两条假绿（非法 outcome、死按钮）现在都被 `check.mjs` 拦下（exit=1）。
- 生产磁盘路径实测：3 并发死回合建立冷却、顺序两次建立冷却、`dead→5xx→dead` 不建立冷却。

## 0.2.15

### R12（第十二轮全面自检）实测修复项
- **登录续期**：`authRefresh` 现在取 `key`/`refresh` 中第一个非空字符串，空 key 不再挡住有效 refresh；`access` 非字符串时不再被当成有效令牌。
- **额度真实性**：`weeklyTokens: 0` 作为真实 0 保留（不再回退 50M 默认）；百分比钳制到 0–100；无额度账户的额度窗不再伪报 `used:0`/`limit`，改显示「站点未分配周额度」；`used` 字段未知时不伪造 0%，显示「已用未知」。
- **邀请分页**：游标等于最后返回文档时如实报告 `truncated:true`、`nextCursor:null`，不再死循环；一批内游标文档只服务一次；`balanceInfo` 取 21 行、只在 `>20` 时标记截断（原来 20 行就误报）。
- **签到滚存**：周重置只写 `{used:0,periodStart,updatedAt}`，不再回写 `weeklyTokens` 把站点真实额度覆盖成默认值。
- **错误归一**：只有模型级 404（`model is unavailable` / `not available for free` 等精确短语）才映射 `model_unavailable`；路由/挑战页 404 归 502 可重试。额度耗尽补上空格写法（`quota exceeded` / `balance exhausted` / `out of credits`）→ 429 + Retry-After；402 同样按余额耗尽处理。
- **转发器**：非流式正文预算耗尽改回 504 `upstream_timeout`（原 502「上游流为空」），与流式同口径；200+`text/html` 挑战页计入空回合冷却（原来直接返回、永不冷却）；客户端取消立即 abort 上游流（实测上游 socket 释放从 120009 ms → **7 ms**）；`GET /v1/models` 等非聊天请求零上游成本直接 404（原来会打 3 路真实聊天）。
- **跨进程冷却**：空回合计数改为原子 tick 文件（每个空回合一个唯一文件），不再用「请求开始时读到的整份快照」覆盖写入。实测两个**并发**死回合：修复前 `emptyStreak=1 cooling=false`，修复后 `emptyStreak=0 cooling=true`，与顺序两次一致。
- **自检强化**：`scripts/check.mjs` 增加显示名三处一致、`PROVIDER_NAME`、`usage.plan`/`signIn` 枚举、cardActions ≤4 且 id 合规、checkin outcome 枚举等断言；usage 检查改用每次唯一 refresh key，避开 60 s 磁盘缓存污染。

### 文档订正
- README：`toolcall` 从「不声明」改为「显式 `toolcall:false`」；上游 404 延迟表的「超时必须 ≥90 s」纠正为 50 s 硬预算；`remaining` 语义写明为未测目录模型；错误表补上游 Retry-After 透传与额度耗尽 200 信封；文件列表补 `src/errors.mjs`；测试计数 143 → 156；新增 `cursor` / `grace` 说明。
- CHANGELOG 0.2.14：`invalid_request` 的时机从「任何 Firestore 读取之前」改为「扫描邀请流水之前」（登录态读取照常）。

### 测试与自检
- 新增 R12 回归：空 key 续期、真实 0 额度、usedPct 钳制、游标边界、20 行截断边界、滚存不覆盖 weeklyTokens、模型级/非模型级 404、空格版额度耗尽、流式与非流式超时同口径、挑战页计入冷却、非聊天请求路由、取消释放上游 socket。
- `node --test tests/*.test.mjs`：**156/156 通过**；`node scripts/check.mjs`：**280/280 通过**。
## 0.2.14

### R11-1（P1）邀请续领：显式游标续页，0.2.13 的「再次 claim」是一句空话
- 0.2.13 的 R10-3 披露了「单次读取上限 1000 条，剩余邀请请再次执行 claim 领取」，但**再次 claim 并不会读到第 1001 行**：每次 claim 都从首行开始扫描、封顶 1000 行，已领过的行被 `claimedRefs` 过滤成 `fresh=[]`，于是永远回「都已领过」，1001+ 的邀请永久不可达。审计实测（1500 行静态 ledger）：pass1 `claimed=1000`，pass2 `claimed=0` 且仍提示「再次 claim」。
- 修复：`runQueryAll` 支持**显式续页**——新增入参 `cursorAfter` 与返回 `nextCursor`（= 最后一个实际返回文档的完整 `_name`，原样传回即从该文档之后继续，`startAt{values:[{referenceValue}],before:false}`，不跳行不重复）。`referral` 工具新增可选 `cursor` 参数（校验必须是本项目 `referrals/` 完整文档 name，否则 `invalid_request` 且在**扫描邀请流水之前**失败（登录态读取仍按正常鉴权流程进行）），`info`/`claim`（含 `fresh` 为空的分支）都回 `truncated` + `nextCursor` + 明确续页提示。
- 游标**不写入 profile**：新邀请可插入到 `__name__` 序的任意位置，落盘游标会跳过插入点之前的行；每次新扫描仍从首行开始，只有调用方显式续页才用游标。
- 实测对照（`git show HEAD:src/firebase.mjs` 临时副本探针）：旧 pass2 `head=inv0`（重扫头部，1001+ 不可达）→ 新 pass2 `head=inv1000, hasInv1000=true`。

### R11-2（P2）分页边界：不再超读、不再把 12 页耗尽谎报成完整
- 每页 `limit` 收缩为 `min(pageSize, maxRows - seen.size)`：pageSize=300/maxRows=1000 旧版返回 **1200 行**（超读 200），现为 `[300,300,300,100]` 恰好 1000。
- 只有**短页/空页**才证明读完：旧版 `pageSize=1` 读到第 12 页就停却回 `truncated=false`（100 行只读到 12 行、88 行静默丢失）；现在 12 页耗尽一律 `truncated=true`，缺 `_name`（无法生成续页游标）时也如实标不完整而非谎报完整。
- 恰好 1000 行仍**保守**报 `truncated=true`（不发探测页，保住 12 页硬预算）；带 `nextCursor` 再读一页得空即证明完整。

### R11-3（P2）pingModel 复用 relay 的 SSE 解析器，消除四类假阳/假阴
- 旧实现用 `/^data:\s*(.+)$/gm` 手搓分帧：`\s*` 会跨行吞掉下一行（空 `data:` 行把下一条真 `{"content":"pong"}` 当自己的载荷），`$` 在 `\r` 前不匹配（`[DONE]\r` 永不被识别为终止符）。另有：只有 `[DONE]` 的流被 `[{text}]` 兜底判成 `ok:true`；HTML 正文在 `text/plain` 或缺失 content-type 时被当成模型答案。
- 修复：改用 `relay.mjs` 的 `sseEvents`（CRLF 安全、跳过空 data/keepalive、遇 `[DONE]` 终止），探针与转发路径共用同一解析器；HTML 文档（`<!doctype`/`<html`/`<div` 等开头）无论 content-type 一律判非正文；错误帧保留**真实错误文案**（字符串或 `{message}` 对象），不再笼统回「响应为空」。

### R11-4（P2）邀请奖励按邀请人去重：一个邀请人只发一次奖励
- `fresh` 只对 `claimedRefs` 去重、不对**批内**去重。站点正常把 ledger 文档 id 设为被邀请人 uid（一邀请人一行），但规则允许任意字段：两条不同文档名携带同一 `newUserUid` 时 `fresh.length=2` → `bonusTokens +10M` / `referralCount +2`，而 `arrayUnion` 把 refs 去重成一条——行看起来已领、奖励却已双倍。现按 `newUserUid` 批内去重，一个邀请人一条。

### R11-5（P2）首登半写自愈：先写码再写档案，空码档案就地修复
- 旧顺序先 PATCH `users/{uid}` 再 PATCH `referralCodes/{code}`：若第二步失败，档案永久指向一个**不存在的邀请码**，而之后每次 `ensureProfile` 都因 `existing` 立即返回，再也不会补写——该账号的邀请码永远无法被兑换。
- 修复：倒序写入（先码后档案），失败只留「什么都没有」（干净重试）或一个属于本 uid 的孤儿码文档（无害）；另对 `referralCode` 为空的档案就地补码（该字段已在读到的文档里，零额外读）。

### 文档订正
- README §五 5xx 行：改为「默认不重试（`rounds=1`），显式 ≥2 才再竞速一轮」——原文「重试一次」与 `RACE_ROUNDS=1` 矛盾。
- README §五 `ledger` 说明：原文称失败时「`ledger` 字段显示 `failed: 403`」，实际是**抛错**（`upstream_error: 邀请流水写入失败…可重试`），`ledger` 只会是 `written`/`exists`。
- README §三 `thinking`/`deepSearch`：原文「开着更慢且更易 404」与实测不符（无可测影响），改为如实描述透传。
- README §七 测试命令与计数：改为 `node --test tests/*.test.mjs` / 全量 143 用例（原文漏了 `tests/tools.test.mjs`）。

### 测试与自检
- 新增 14 个回归（分页续页 7 项：边界/非整除页/12 页耗尽/缺失游标/2001 行两次续页/空 fresh 续页/info 非法 cursor 6 类；pingModel 4 项：DONE-only、HTML 伪装、错误文案、CRLF 空 data；ensureProfile 2 项：写入顺序、空码自愈；奖励去重 1 项）。总计 **143/143**。
- 活体协议对照（真 Firestore）：`startAt{values,before:false}` → HTTP 200 接受；0.2.12 虚构的 `startAfter[{referenceValue}]` → HTTP 400 拒绝。

## 0.2.13

### R10-1（P1）分页字段修正：`startAt {values, before}`，0.2.12 的 `startAfter` 在协议中不存在
- 0.2.12 的 R9-2 修复引入了一个**协议中不存在的字段** `structuredQuery.startAfter`：firestore v1 的 `StructuredQuery` JSON 字段只有 `select/from/where/orderBy/startAt/endAt/offset/limit/findNearest`，而游标类型是 `Cursor { values: [Value], before: boolean }`——「startAfter」语义须表达为 `startAt: { values: [{referenceValue}], before: false }`。Google API JSON 转码对未知字段回 400，于是 ≥100 条邀请的账号，`runQueryAll` 必在第 2 页 400 硬失败——百条饱和以更糟的形态回归（旧版至少能领前 100 条）。
- 修复：`startAt = { values: [{ referenceValue: cursorAfter }], before: false }`。`referenceValue`（文档全名 `projects/.../databases/(default)/documents/...`）与 `__name__` 排序自洽，值不变、仅包装纠正。
- 测试教训固化：三个分页 mock 改为**协议忠实 mock**——按官方字段集拒绝任何未知顶层/`structuredQuery` 字段并回 400，与真实 API 的行为同构；断言 `startAfter` 不存在、`startAt.values[0].referenceValue` 与 `before===false` 正确。0.2.12 条目的「startAfter …协议合法」表述就此更正为虚构字段错误（同 R8-3 pageToken 假绿模式）。

### R10-2（P2）pingModel 非 JSON 分支收紧：空正文/CF 挑战页/SSE 错误流不再判 ok
- 旧 raw 分支（JSON.parse 失败 → `{raw}` → 信任 `res.ok`）让 R8-5 的「空正文 not-ok」、R7-7 的挑战页防线在探针侧失效：空字符串 200、text/html 挑战页、SSE 错误帧流全部报 `ok:true`——恰是 `rusherai_models`/`status probe` 这两个诊断工具唯一职责上的假阳。
- 修复：解析改为显式 `parsedJson` 成功标志；非 JSON 正文仅在 `text/plain`/`event-stream`（或缺失 content-type）时才信，且须 `extractText` 能逐帧抽出正文、无错误帧；`text/html` 及未知类型直接判 not-ok。SSE 正常 delta 流、纯文本回答仍判 ok。

### R10-3（P3）maxRows 截断如实披露：返回值带 `truncated`，claim/info 提示剩余
- `runQueryAll` 改为返回 `{ rows, truncated }`：达 1000 行上限且仍有余页时 `truncated=true`。`referral claim` 成功文案与「无新待领」文案、以及 `info` 的 `invitesTruncated` 字段据此披露「单次读取上限 1000 条，剩余邀请请再次 claim」，不再把封顶值当全体低报/假报成功。

### 文档订正
- README §一「2 轮」改为与代码一致的 `rounds=1`（`relay.mjs` `RACE_ROUNDS=1`）；§七「46 用例」改为全量 129 用例。

### 测试与自检
- 新增 2 个回归（R10-2 三类假阳正文 + SSE/纯文本真阳、R10-3 1500 行截断标志），分页三测重写为协议忠实 mock。总计 **129/129**。
- `scripts/check.mjs` 全过（258 项；动态计数随模型清单波动时为 254，均无 FAIL）；FFFD 扫描 0 命中。

## 0.2.12

### R9-1（P1）pingModel 判正文改走 relay 统一形状，消除假阴
- `pingModel` 的空正文判定原只认 `payload.content`/`payload.text` 两个硬编码键；relay 的 `extractText` 支持 9 种信封形状（choices/delta/message/text/response/output_text/数组 content）。worker 若以 OpenAI 兼容 `choices` 形状回成功帧，旧判定会把真成功判为 `ok:false`，`rusherai_models` 误报模型不可用。
- 修复：`src/tools.mjs` 导入 `extractText`，`hasContent = !bodyIsJson || Boolean(extractText(payload).trim())`，与 relay 判定口径完全一致；R8-5 的空正文 not-ok 语义不变。

### R9-2（P2）invitation 分页改 startAfter 文档游标，并发写入不再跳行
- R8-3 的分页用了**协议中不存在**的字段：请求体顶层 `pageToken`、响应 `continueToken`（firestore v1 `RunQueryRequest`/`RunQueryResponse` 均无此字段）——生产上永远只读第一页，百条饱和实际未修复，且 mock 测试假绿。
- 先改为 `structuredQuery.offset`（协议合法），但 offset 在两次请求间有并发写入时会跳过新增行。最终方案：显式 `orderBy __name__ ASC`（`__name__` 自带隐式索引，无需复合索引，对既有调用方安全）+ `startAfter [{referenceValue}]` 文档游标分页，游标只前进、不重数，并发写入不跳行。
- `runQuery` 增加 `cursorAfter` 参数；`runQueryAll` 以批次末条文档名作为下一页游标，去重 Map 保留作兜底；12 页/1000 行上限不变。

### R9-3（P2）extractUsage 区分「字段缺失」与「值为 0」
- 旧逻辑 `if (!promptTokens && !completionTokens) return null` 把真实 `usage:{prompt_tokens:0,completion_tokens:0}`（缓存/空回答）当成无 usage，降级为 estimateUsage 估算值，丢失真实数据。
- 修复：仅当两侧**都缺失/非法**时返回 null；usage 对象存在且至少一侧为真实数字（含 0）时如实返回。

### 测试与自检
- 新增 3 个回归测试（R9-1 全形状 ping 判定、R9-2 游标翻页/并发不跳行/重复页不空转、R9-3 全零 usage 保留），总计 **127/127**。
- `scripts/check.mjs` **258** 项全过；FFFD 扫描 0 命中。

## 0.2.11

### R8-1（P2）未知 used 不再编造 0，主路由窗遵守「绝不填 0」铁律
- `summarizeProfile` 新增 `reportedNumber()` 守卫：`null`/`undefined`/`"abc"` 等非真实数值统一归 `usedKnown=false`，`usedPct=null`。
- `windowsFrom` 在 `usedKnown===false` 时省略 `used`/`limit` 键（宿主转 null 不参与路由），真 0 与过期窗口仍报 0%。
- 根因：旧代码 `Number(raw.used)||0` 把缺失字段归一成 0，导致账号被当空号排到队首。

### R8-2（P2）非法日期不再崩卡崩签到
- 新增 `isoDateOrNull(ms)` 导出函数：非有限 / 非正 / 超 8.64e15 → null，合法才调 `toISOString()`。
- `summarizeProfile` 的 `periodStart` 走同一守卫；`windowsFrom` 的 `resetsAt`、`checkinAndClaim` 的 `until` 均改用 `isoDateOrNull`。
- 根因：裸 `new Date(1e16).toISOString()` 抛 RangeError，整张额度卡和签到一起炸。

### R8-3（P2）邀请 claim 分页翻全，不再 100 条饱和
- `runQuery` 增加 `orderBy __name__ ASC` + `pageToken` 透传，返回 `nextPageToken`。
- 新增 `runQueryAll` 循环翻页（上限 12 页 / 1000 行），Map 去重防空洞。
- `pendingInvites` 改用 `runQueryAll`，>100 条邀请可正常领取。

### R8-4（P3）extractUsage NaN 防御
- `Number("abc")` 产生 NaN → JSON.stringify 变 null。现用 `Number.isFinite(n)&&n>=0` 过滤，非有限侧回退 0，双侧无效返回 null。

### R8-5（P3）pingModel 200 空正文判 not-ok
- 成功帧恒带 content，空 200 是死模型假阳。新增 `hasContent` 检查，空正文标 ok:false + error:"响应为空（无正文）"。

### R8-6（P3）withClaimLock 接取消信号
- 签名加 `signal` 参数，锁等待循环每轮先查 `signal.aborted`，sleep 改用 `sleepWithSignal`（AbortEvent 唤醒）。
- `referralInfoAuthed` 的 claim 分支传入 `opSignal`。

### 测试与自检
- 新增 5 个回归测试（R8-1 unknown used、R8-2 isoDateOrNull 边界、R8-3 跨页+去重、R8-6 锁取消），总计 **124/124**。
- `scripts/check.mjs` **258** 项全过。
- FFFD 扫描：0 命中。

## 0.2.10 — 2026-12-11

第七轮全面自检（对照 dsh-plugin-dev 契约 + 81 项交付自检）。独立 audit-r7 子代理 fresh-eyes 审计（探针 import 真实源码、注入私有 state，不触生产磁盘缓存）+ 本人逐路径复核。本轮聚焦「取消语义」「超时口径跨路径一致」「200 后空回合冷却」与「假阳正文」，全部为真实可复现缺陷。

**确证真 bug（audit-r7 复现 + 本人实证）**
- **R7-1（P2）用户取消被当空回合喂冷却**：`if(!res)` 超时块缺取消守卫。宿主吞 AbortSignal（C3/C5）时，用户取消恰逢 deadline → 取消被当空回合喂 streak，两次取消可错误关闭免费池。修复：块顶加 `if(init?.signal?.aborted) throw`（与正文/peek 路径同口径）。探针实证 streak 1→0。
- **R7-2（P2）取消被吞成正常 EOF → 截断答案伪装完整成功**：`sseEvents` 的 `onAbort` 先 `reader.cancel()` 再 `abortReject()`；Web Streams `cancel()` 同步把 pending read 解析成 `{done:true}`，其 microtask 先于 rejection 入队 → `Promise.race` 取 done → 正常收口。流式取消发 `finish_reason:"stop"`+[DONE]+估算 usage（假阳，usage.jsonl 记全量）；非流式聚合取消返 200+部分正文+`truncated:false`。修复：**先 reject 再 cancel**，done 分支补取消守卫，非流式聚合循环后补 `if(init.signal.aborted) throw`。旧测试只断言「不挂死」（done:true 也通过）故未暴露，已改为断言「必须 reject 非 EOF」。
- **R7-3（P2）peek 超时误判 502，504 分支不可达**：同 R7-2 根因，peek 期 keepalive 撑过预算 → abort 吞成 EOF → 走「空流」502，而「首帧超时」504 永不到达，违背 O16（TimeoutError→504），与竞速/正文超时的 504 口径不一致。修复后 peek 超时进 catch→504；idle 超时亦归 504（非一律 502）；`!firstObj` 分支补 peekTimedOut/取消守卫。
- **R7-6（P3）grace 空串静默关早退**：`Number("")===0` 通过 `>=0` 守卫 → grace=0 → 早退宽限被静默禁用，全拒绝回合从「首 404+3s」退化到烧满 50s 预算（C3 numOption 空串须回退默认）。index 与 relay 两处 grace 解析加 `String(...).trim()!==""` 前置。

**疑似项（机制已探针复现、触发未现网实测，一并防御性修复）**
- **R7-4（P3）快 502 掩盖已落地真 404**：`chosen` 偏好非 404 → 同批快 502+真 404 时返 502、丢 lastRefusal、5xx 复位 streak，CF 抖动期冷却永不建立。修复：`chosen` 改为「非 404 且非 5xx」优先，其次真 404，最后兜底——5xx 不再掩盖池级 404 证据。
- **R7-5（P3）200 头后纯 silence 永不冷却（R6-6 缺口）**：旧逻辑见 200 头即复位 streak，peek/正文超时不喂 → 「200 后挂死」池永不冷却，网关 502/504 放大无界。修复：200 头仅清冷却（利于恢复），streak 复位延后到**确认真实正文**（noteContent），200 后空回合（peek/正文超时、空流）喂 streak（noteEmpty）。两回合建立冷却、第三回合即时 429 零上游。
- **R7-7（P3）200 非 JSON 正文被当助手答案（A1 变体假阳）**：CF 挑战 HTML（200 text/html）经 `{content:text}` 兜底被当成功正文。修复：非 SSE 200 须 JSON parse 成功或 `text/plain` 才取正文，否则 502 upstream_error。
- **R7-8（P3）上游 [DONE] 不终止 sseEvents**：worker 发完 [DONE] 若不立刻关流（继续 keepalive），relay 读到 120s idle 超时 → 完整正文后补发 SSE error、无 [DONE]（成功翻失败）。修复：[DONE] 视为终止，yield 后 return。
- **R7-9（P3）邀请码碰撞覆盖他人码文档**：`ensureProfile` 随机码直接 upsert `referralCodes/{code}`，撞已有码即覆盖他人 `{uid}`（丢奖励）。修复：写前 getDoc 查重，碰撞重生成（上限 8 次），自有码复用，超限失败关闭（绝不覆盖他人）。

**复审无缺陷区**：冷却恢复边界（到期即恢复竞速、eager 不延长冷却、无永久挡死）、streak 双喂（404+纯超时单喂）、lastRefusal TTL×COOLDOWN 死区、tools 55s 透传/claim 跨 isolate 锁/firebase 续期+401 自愈/usage 窗口形状/catalog/authRefresh。

测试 107 → **119**（+R7-1..R7-9 回归 + tools.test.mjs 新建）；自检 **258** 项通过；FFFD 0。0.2.8/0.2.9 修复全部保留。

## 0.2.9 — 2026-12-11

0.2.8 装机后**真实网关聊天实测**暴露并修复一个边缘可用性缺陷（R6-6），非审计纸面项。

**R6-6（P2）慢池纯超时永不冷却 → 网关 504 重试无限放大**
- **现象**：免费池当前比 50s 预算更慢（进程内带代理实测 relay 精确 50009ms 回 504），且无近期拒绝记录（lastRefusal 超 10min TTL）。旧逻辑「纯超时不喂冷却 streak」（刻意设计），致连续满预算静默**永不建立冷却**，网关对 504 反复重试——实测客户端 130s 仍无最终裁决。这违背插件核心价值「落盘冷却消除 504 重试放大」。
- **根因**：①超时路径仅在 `fresh`（有近期拒绝）时喂 streak；②即时冷却裁决要求 `cooling && freshRefusal`，纯超时建立的冷却无拒绝记录 → 即时裁决被跳过 → 冷却期仍逐回合竞速烧预算。
- **修复（数据支撑）**：PROBE 实测成功 ~4s（最慢 37s），故 50s 满预算静默即拒绝/关闭证据。①超时路径改为**任何空回合都喂 streak**（`if (!cooling)`）；首个纯超时仍诚实 504（streak1，无可引用），第二个连续空回合建立冷却。②即时裁决改为 **`if (cooling)`** 单独触发，有拒绝记录引用真实拒绝、否则引用「连续满预算无应答」证据，一律 429+Retry-After（防 shelve，与 D1/R6-3 同口径）。
- **实证**：注入 state 三回合探针 t1=504(calls1)→t2=429(calls2,冷却)→t3=429(**calls2 零新增**，即时裁决)；修复前 t3 calls3（仍竞速）。新增回归 + check 断言（连续纯超时建立冷却且第三回合零调用）。

测试 106 → **107**；自检 248 → **257** 项通过；FFFD 0。0.2.8 的 10 项审计修复全部保留。

## 0.2.8 — 2026-12-11

第六轮全面自检（对照 dsh-plugin-dev 契约 + magpie.exe 0.1.5560 内嵌 JS 运行时源码逐行核对）。独立 audit-r6 子代理 fresh-eyes 审计（假 fetch 注入真实源码实证）+ 本人逐文件复核。本轮聚焦「宿主契约口径分裂」与「读路径自愈缺失」，全部为真实可复现缺陷，无误修。

**正确性修复（audit-r6 确认 + 本人实证）**
- **R6-1（P1）主额度窗被踢出路由**：`windowsFrom` 曾给「每周额度」主窗设 `aside:"奖励 N.NNM"`（字符串）。宿主 `usageOf` 归一 `aside:!!w.aside` 把任何 truthy 强转 `true` → 主 used/limit 窗被路由忽略（铁律「耗尽账号排队首」灾难类：used=98 也不 spent）。网关实测坐实（bonus 5M 账号主窗 `aside:true`）。改为**主窗绝不带 aside**，奖励单独走 `aside:true+balance` 窗。
- **R6-2（P2）auth.maxConcurrency 覆盖 manifest**：契约 `declared()` 中 auth 级值优先于 pkg。auth 残留 `maxConcurrency:1` 使 D4「并发 3」实际未生效（宿主 effective=1）。对齐为 **3**，并加自检断言两处一致。
- **R6-3（P2）超时+新鲜拒绝 shelve 口径分裂**：慢池超时且近期有真实拒绝时曾返 `404 model_unavailable`（shelve 全部 9 别名），与 D1 冷却路径的 `429+Retry-After`（防 shelve）口径分裂。超时本无当前上游裁决，归 404 语义错误。改为 **429 rate_limited + Retry-After**（退避信号，保留模型注册，冷却结束自动恢复）；冷却 streak 仍照常累加。干净当前 404 仍 404（真实拒绝，契约正确）。
- **R6-F3（P2）usage 读 401 从不自愈**：usage 直接 `cachedSession→ensureProfile`，catch 只判 terminal/kept，**无 invalidateSession**；而工具路径 withSession 会 invalidate+重铸一次。idToken 被提前吊销/时钟偏移时，usage 每 5s 拿同一枚死 token 打 Firestore→401→kept，**循环 ~59 分钟**（额度卡片长期报错、路由 windows 空）。改为 usage catch 对 401 先 `invalidateSession` 再重铸重试一次，与工具路径同口径。假 fetch 实证：铸币 1→2、读 1→2、窗口恢复。

**健壮性 / 显示（P3）**
- **withSession 硬闸真 abort**：50s 硬闸此前只 `Promise.race` 拒绝、**无自己的 AbortController**；`auth.checkin` 不传 signal → 底层 Firestore fetch 无取消，孤儿请求活到进程退出并持有 claim 锁喂 60s stale-reclaim 双领窗。改为自建 controller，闸触发 `ctrl.abort()`，opSignal=`AbortSignal.any([ctx.signal,ctrl.signal])` 透传到 op 与 sessionOf。mock timers 实证：快进 50s 后底层 signal `aborted=true`。
- **statusInfo 账号错位**：卡片「体检」曾恒读存储最近登录，忽略 `ctx.account`。改为优先宿主当前账号（匿名宿主显示 none，不泄露存储邮箱），独立工具路径仍回退存储。
- **pingModel 假阳**：200+error 信封（CF 挑战/隐藏业务错误）曾报 `ok:true`。改为 `ok:res.ok && !payload?.error`，200 带 error 时 surfaced 错误文本。
- **authRefresh 邮箱兜底**：`key ?? refresh ?? access` 在畸形记录（key 丢失剩 access=邮箱）会拿邮箱去 securetoken→INVALID_REFRESH_TOKEN→误标 expired。改为 access 含 `@` 时排除。
- **R6-4 display 分子含奖励**：每周窗 display 曾用 `s.available`（=weeklyLeft+bonus），bonus 5M 时显示「55.00M / 50.00M」分子>分母误导。改为只算周额度剩余 `weeklyLeft`。
- **R6-5** 竞速注释「4 is the cap」更正为「8 is the cap (D3)」。

**回归 / 自检补强（漏网根因）**
- 新增 8 条回归：主窗无 truthy aside（R6-1）、display 周额度分子（R6-4）、auth.maxConcurrency===manifest（R6-2）、usage 401 自愈（R6-F3）、pingModel 200+error 非 ok、statusInfo 宿主账号优先、authRefresh 拒邮箱、withSession 硬闸真 abort（mock timers）。
- check.mjs 补 5 项行为断言：超时+拒绝 429、auth/manifest 并发一致、主窗无 aside、主窗 used 如实、奖励窗 aside+balance。

测试 98 → **106**；自检 243 → **248** 项通过；FFFD 坏字符 0。

**经复核不改（披露而非误修）**：per-pool 冷却（PROBE §8 九模型同池同 404 分支）；grace 3s 取舍（仅真实 404 落定后启动）；reasoning_content（上游成功帧只发 delta.content）；单槽存储（A1 已收窄写路径，多账号池为未来项）。

## 0.2.7 — 2026-12-11

第五轮全面自检（功能完整性 / 效率 / 协议速度 / 残留 bug，对照 dsh-plugin-dev 技能契约）。独立 audit-r5 子代理 fresh-eyes 审计 + 本人逐文件复核 + 假 fetch 实证。本轮先把站点真实可达能力补全，再修审计确认的正确性缺陷与效率余量。

**功能补全（对照站点真实能力）**
- **额度卡片按钮（usage.actions + auth.action）**：恰好 4 个可达按钮（宿主硬截前 4），写动作在前——签到·刷新周额度 / 领邀请奖励 / 余额·邀请详情 / 体检·模型清单；仅当 `input.magpie.cardActions===true` 时声明（旧宿主从不调用 action）。匿名下写动作返回登录提示而非抛错。
- **每日签到自动领邀请（auth.checkin → checkinAndClaim）**：宿主每日（北京时间）派发签到时，周窗口滚动之外自动领取名下每个待领邀请奖励（幂等，claimedRefs 去重 + per-uid 锁），按契约返回 `outcome/credit/until`；领奖失败不阻塞周刷新、不伪造 claimed。
- **协议映射**：标准 `reasoning_effort`（high/medium/low）→ 上游 `thinking` 开关，`none/minimal/off` 关闭；`web_search:true` → `deepSearch`。
- **E2 谁邀请了我**：referral info 增 `invitedBy {code,name,uid}`（读已绑定码的公开 referralCodes 文档）。
- **E3 奖励额度独立窗口**：bonus 以 `aside:true + balance` 的非路由窗口呈现（绝不带 `used`，避免宿主当可耗尽容量 shelve 模型）。

**正确性修复（audit-r5 确认）**
- **B1 卡片按钮经落盘缓存穿透 cardActions 门禁（本人早先引入）**：`usage()` 曾把含按钮的整体值写进 60s 缓存，致 `cardActions=false` 宿主读缓存拿到 4 个死按钮。改为缓存只存原始 `{plan,windows}`，`withActions()` 仅在 return 处按当前 flag 叠加。
- **C1 终局 token 失效误报 kept**：吊销/改密/停用此前恒 `signIn:"kept"`（静默死账号）。新增 `isTerminalAuthError`（按 rawMessage/code 判终局码）→ `signIn:"expired"` + 中文提示、不写 5s 缓存；瞬时网络/5xx 仍 kept。
- **A1 写操作落到别账号**：`auth.checkin`/`auth.action` 此前忽略 `getAuth()` 传入的具体账号、走全局单槽存储。改为 `requireAccount` 优先 `ctx.account`，宿主账号透传进 tools；旋转 token 仅在从存储加载时回写，不覆盖别账号。
- **B2 签到两个 50s 闸串行 ~106s**：checkinAndClaim 共享预算——周刷新已耗 >35s 则跳过自动领奖（幂等，留待下次签到/手动 claim），不冒半完成超时风险。
- **B7 过期窗口仍报旧 used%**：读路径改 `used: windowExpired ? 0 : usedPct`，display 注明「窗口已到期，签到后归零」。

**效率 / 协议（侦察实证支撑）**
- **D1 冷却不再 shelve 9 模型**：冷却期 verdict 由 `404 model_unavailable`（宿主逐模型搁置）改为 `429 rate_limited + Retry-After(剩余秒) + kept`（宿主退避但保留模型注册），可用性不再被冷却放大成「多数时间直接断」。
- **D3 竞速宽度上限 4→8**：PROBE §7 实测 30 并发 0×429；命中率 1-(1-p)^n，n=8≈21.6% vs n=3≈8.7%（默认仍 3，可调）。
- **D4 maxConcurrency 1→3**：多 agent 不再串行排队（×竞速宽度仍在实测 30 并发安全区内）。
- **C6** 删 SSE `connection:keep-alive`（HTTP/2 禁连接级头，undici/Bun 可能告警/丢弃）。
- **D9** pingModel 探针补 `thinking/deepSearch` 四字段，与真实聊天同形。
- **A4** statusProfile 复用登录已带的 idToken，省一次 ~300ms securetoken 铸币；**A5** 三条登录路径 metadata.profile 统一 summarizeProfile 形状。
- **A7** Firebase 鉴权错误中文映射（EMAIL_EXISTS→「该邮箱已注册，请改用邮箱+密码登录」等），保留 rawMessage 供终局判定。
- **B3** modelsInfo 对未知 id 报告 `ignored`（不静默替换成默认模型）；**B4** balance invites 用真实 `referralCount`（不被 limit:20 截断）。

**经复核不改（披露而非误修）**
- D2 grace 3s 误杀慢 200：grace 只在真实 404 落定后启动，该 404 是确定拒绝证据，计入冷却正确；预算内无法等满 37s 慢 200 是启发式固有取舍。
- per-pool 冷却（非 per-model）：PROBE §8 九模型同一免费池同一 404 分支，per-pool 正确。
- reasoning_content：上游成功帧只发 delta.content，从不发 reasoning_content，「思考文本被吞」不成立。
- CTX 128k / OUT 32k 为保守猜测；单槽存储（A8/E4 多账号池）为未来项，A1 已收窄写路径风险。

测试 85 → **98**（新增：reasoning_effort 映射×2、慢池超时也冷却、checkinAndClaim 自动领/无可领、usage.actions 门禁+恰 4+写动作可达、auth.action 路由+匿名闸门、B1 缓存不泄露、C1 终局 expired、A1 宿主账号优先、B7/E3 过期窗+奖励窗、A7 中文错误+终局判定、D3 宽 8）；自检 **243** 项通过；FFFD 坏字符 0。

## 0.2.6 — 2026-12-11

第四轮全面自检（独立 fresh-eyes 审计 + 本人逐文件复核 + 注入 state/fake fetch 实证）后的正确性与健壮性修复。审计同时确认了本轮早先落盘的 R4-1/2/3/4 自查修复。

- **claim 锁双领残留根治（P1，A1）**：0.2.5 的 token 化释放只防「慢持有者误删新锁」，未关「双入临界区」。两条路径：① stale 回收用 stat→unlink 非原子，B/C 两等待者可同时删旧锁、各自建新锁 → 同时进入 → 各 +5M；② 持有期无心跳，fn 内 Firestore 调用无硬闸，宿主吞信号时一次黑洞可让 fn 活过 60s stale 窗口被干净回收 → 双领。改为：回收用**原子 rename 抢占**（`renameSync(lock, lock.reclaim.token)`，仅 rename 成功者继续，败者 ENOENT 重轮询），配合 A4 的 50s 硬闸使 fn 不可能活过 60s 窗口。stale 窗口 15s→60s（大于宿主 55s 工具时限，活锁不被回收）。
- **Firestore 全链路硬闸（P2，A4）**：checkin/balance/referral 的 Firestore 调用此前只透传 signal，宿主吞 AbortSignal 时黑洞连接可挂过 55s 宿主时限并喂 A1。`withSession` 现把整段（铸币 + op + 一次 401 重铸重试）包进 `Promise.race([work, 50s 硬计时器])`，到点归一 504 upstream_timeout。
- **deadline 不再丢弃已落定真实拒绝（P2，A2）**：首个真实 404 在 (deadline-grace, deadline) 区间到达且兄弟在途时，deadline 先触发 → 旧代码返回纯 timeout，那条 404 既不返回也不写 lastRefusal/emptyStreak（冷却计数漏加、下回合重复烧请求）。改为 raceUpstream 收尾**优先返回已落定的真实状态**（即使 deadlineHit），仅当无任何真实状态落定才是真 timeout。实证：404@1200ms/deadline1500/grace1000 → 旧 504+lastRefusal=null，新 404。
- **grace 仅对慢 404 启动（P2，A3）**：P2-15 只排除 status-0 传输错误，但快速真实 5xx（CF 502/503 可 <1s）同样启动 3s grace，误杀 ~4s 才到的健康兄弟 200。grace 的设计前提是「真实拒绝慢（14-61s）、兄弟已有充分时间」，快速 5xx 不满足。改为**仅 404 启动 grace**，其余状态交 allDone/deadline。实证：503@50ms/200@800ms/grace300 → 旧 502（200 被杀），新 200。
- **未知 referral action 拒绝（P2，A5）**：`action:"calim"`（拼写错）/任意非 claim/info 字符串 + 有效 code 此前落穿到 redeem 分支，写 create-only 流水 + 绑 referredBy（永久不可改）。execute 内现对 mode 做 enum 复核，非 {info,claim,redeem} 抛 invalid_request，不猜测意图。
- **查询失败不再误报「无邀请」（P3，A6）**：balance/pendingInvites 的 runQuery catch→[] 把 403/5xx/网络错静默当空，claim 误报「名下还没有邀请流水」。改为区分失败与空：claim 遇查询失败抛 upstream_error（不领），info/balance 附 invitesQueryError 字段。
- **saveAccount 原子写 + 权限兜底（P3，A7）**：直接 writeFileSync 无 tmp+rename（写中途崩溃 JSON 损坏），且 mode 仅创建时生效（旧宽松权限文件仍可读）。改为 tmp+rename+chmodSync(0600) 兜底，与 session/usage/state 一致。
- **上游 Retry-After 透传（P3，A8）**：竞速此前只捕获 status+text 丢响应头，429 恒回固定 2/60。现捕获上游 retry-after 头，存在且有限正数时覆盖默认值（如上游 3600 不再被压成 2 致网关过早重试）。
- **usage 取消不毒化缓存 + 超时 abort 底层（P3，A9）**：调用方 abort 此前被当失败缓存 5s（其他 isolate 额度卡片误显错误）；12s 超时只 reject 外层不 abort 底层。改为自有 AbortController（超时 abort 底层 mint/profile），调用方取消不写缓存。
- **死分支/外观清理（P3，A11）**：移除 streaming `if(!produced)` 不可达分支（firstObj 必含正文）；pingModel 上游 error 为对象时不再 "[object Object]"（JSON.stringify）；纠正 firebase commit 注释（Write.updateTransforms 可单 op update+transform，双 op 展开是 :commit 已验证形状，「不可合并」限制仅针对 batchWrite）。
- **本轮早先自查修复（R4-1/2/3/4，审计确认）**：① 全传输失败裸抛 Error 出 loader.fetch（无状态码/无 kept）→ 归一 502+kept；② 非 SSE JSON 正文闸改自持 reader（旧 res.text() 锁流致 body.cancel() no-op、socket 不复位），超时真取消连接、复位归一 502、加调用方 abort 监听；③ claim 锁 token 化释放 + stale 60s；④ redeem 残缺流水（无 referrerUid）也拒绑（旧仅判 referrerUid 存在且不等，缺失时仍绑致无人可领的分叉）。
- 测试 74 → **85**（新增：全传输失败 502+kept、JSON 正文滴流 504/复位 502、claim 锁 token 释放/原子回收 stale、redeem 残缺流水拒绑、deadline 保留已落定 404、快速 5xx 不误启 grace、上游 Retry-After 透传、未知 action 拒绝、claim 查询失败抛错）；自检 **243** 项通过。
- 仍属客观受限/已披露的观察项（非 bug）：A10 永不 settle 的 promise 逐帧累积 reaction（32k 输出量级影响微，未改）；模型声明 reasoning:true 但 relay 仅转发 content，上游 thinking 流是否发 delta.reasoning_content 未实证（免费池 ~97% 404 且慢，未烧请求验证），若发则思考文本被丢弃——待一次真实 thinking 流确认；站点端跨客户端并发 claim 仍需服务端前置条件（规则不允许，已披露收窄）。

## 0.2.5 — 2026-12-11

第三轮全面自检（独立 fresh-eyes 审计 + 逐路径复核 + 网关实测）后的正确性与健壮性修复：

- **redeem 换码重试/并发防分叉（P1）**：`ledger="exists"` 路径此前只判流水存在、不校验既有流水的邀请人。首次兑换 A 流水写成功但绑定失败后换码 B 重试（或两码并发），会把 `referredBy` 绑成 B 而流水仍记 A——错误邀请人 A 凭流水领走 5M、B 名下无流水永远领不到，create-only 流水不可改写故分叉永久。改为：既有流水 `referrerUid` 与本次邀请人不一致时抛 `invalid_request`（不能改绑），仅同邀请人重试才幂等放行。
- **redeem 存在性仅 404 当 absent（P2-13）**：`getDoc(referrals/{uid}).catch(()=>null)` 把 403/5xx/网络错一律当「不存在」，会对已存在的 create-only 流水发 PATCH 被规则拒、永远报「可重试」却重试无门。`getDoc` 本已区分 404→null，去掉外层吞错 catch，非 404 原样上抛。
- **流式预读健壮化（P2-1/2/3/4）**：① 预读首帧期间 socket 复位/空闲超时/abort 此前以**裸 Error** 抛出 `loader.fetch`（无状态码、无 kept 头），现包 try/catch 归一为 `errorResponseOf`（调用方取消原样重抛）；② 预读加 `min(剩余预算,10s)` 上限，200 头后只发 keepalive 的慢首帧不再拖到 120 s 空闲看门狗、超宿主探针窗口，到点回 504+kept；③ 首帧错误重新包装时**保留 `retryAfter`**（旧代码丢字段致首帧 429 无 Retry-After，网关指数重试放大）；④ 预读**跳过无正文且无错误的帧**（role-only/usage-only），不再停在无信息帧上提交 200 而放弃后续错误/空流的真实状态码。
- **非 SSE JSON 正文预算闸（P2-5）**：`stream:false` 上游回 200+application/json（多藏错误信封/CF 挑战页）时 `res.text()` 无 signal/计时器、胜者 fetch 控制器已 unlink，慢滴或挂死会永久挂起。改为 `Promise.race([res.text(), 预算闸])`，到点 cancel body 回 504。
- **截断回答语义（P2-6）**：非流式正文聚合到点 abort 的半截回答此前恒 `finish_reason:"stop"`（与完整回答不可区分，agent 会当完整继续行动）。改为截断时 `finish_reason:"length"` + 顶层 `truncated:true`；调用方主动取消重抛而非吞成 200 部分正文。
- **登录聊天去掉无谓铸币（P2-7/12）**：loader 登录分支此前铸 idToken 并设 Authorization 头，但 relay 自建上游头、从不读 `init.headers`，头到不了上游——纯死代码 + 误导注释 + 缓存未命中白付 ~300 ms，且 securetoken 黑洞可挂死聊天。聊天端点本匿名，登录/匿名统一走 relay；凭据仅供工具/usage。
- **usage 缓存落盘 + TTL 现取（P2-8/9）**：usage 缓存此前是闭包 Map，网关每请求新 isolate 下永不命中（与 0.2.3 负缓存落盘同根因）；且失败 TTL 用 await 前的 `now` 计算，12 s 超时失败落缓存即已过期、最贵的失败恰永不命中。改为按 refresh 哈希键控的**落盘** usage 缓存（原子 rename、0600、过期剪枝），TTL 在**写入时** `Date.now()` 现取（成功 60 s/失败 5 s）。
- **idToken 401 失效回路（P2-10）**：被吊销（改密/Firebase 侧）或时钟回拨的坏 idToken 此前毒化全机最长 ~59 min（无 invalidate 路径）。新增 `invalidateSession`；工具层 `withSession` 包裹 Firestore 操作，遇 401 删缓存重铸**一次**再重试（refresh token 永久，401≠凭据死亡）。checkin/balance/referral 三入口统一接入。
- **探测硬超时（P2-11）**：`pingModel`/`statusInfo` 健康探测此前只靠 AbortSignal，宿主吞信号时慢上游（404 最长 61 s）挂过 55 s 工具时限、`mapLimit` 的 Promise.all 挂死交白卷。改为 `Promise.race([fetch, 硬计时器])` 到点返回 `{ok:false,status:0,error:"probe timeout"}`；健康 fetch 加 6 s 闸。
- **claim 跨 isolate 防双领（P2-14）**：0.2.4 的原子 increment 解决「丢更新」但未解决「重复领」——两个并发 claim 都读到 `claimedRefs=[]` 会各自 +5M（appendMissingElements 只去重数组不去重 increment）。新增按 uid 的 **O_EXCL 锁文件**（15 s 过期回收防崩溃死锁）串行化「锁内重读档案 + commit」，本机并发不再双领；站点 web UI 跨客户端并发仍需服务端前置条件（规则不允许），故为收窄而非根治。CHANGELOG 0.2.4 的「不再双领」措辞同步修正。
- **grace 仅对真实上游状态启动（P2-15）**：传输层秒级失败（status 0）此前也启动 3 s grace，会误杀 ~4 s 才到的健康兄弟 200。grace 的设计依据是「真实拒绝要 14-61 s、兄弟已有充分时间」，传输错误不满足该前提。改为 status-0 失败不启动 grace（全传输失败仍由 allDone 收尾）。
- **模型路由复核（排除误报）**：曾疑 relay 不剥 `rusherai/` 前缀致非默认模型回落默认。**网关实测**（临时调试日志 + 本地路径安装）：网关转发给 provider fetch 的 `req.model` 已是裸 id（`"sol"`），relay 解析正确——非 bug，未改路由逻辑。
- 测试 60 → **74**（新增：redeem 流水冲突拒绑/403 不当 absent、invalidateSession 重铸、Firestore 401 重铸重试、claim 并发不双领、usage 缓存 TTL 现取/按号隔离/过期、pingModel 吞信号硬超时、流式首帧 429 带 Retry-After、role-only 首帧跳过/空流 502、预读 socket 复位 502+kept、非流式截断 finish_reason:length、传输失败不误启 grace）；自检 **243** 项通过。

## 0.2.4 — 2026-12-11

第二轮全面自检（独立 fresh-eyes 审计 + 真实 API 活验）后的正确性与效率修复：

- **邀请流水解析根治（P1，BUG #224）**：`runQuery` 此前按 NDJSON 逐行 `split("\n")+JSON.parse`，但真实 Firestore REST `:runQuery` 是服务端流式 RPC 转码成的 **JSON 数组**（通常 pretty-print）。逐行解析对真实响应必抛异常 → 双层 catch 静默返回 `[]`，使 `balance` 的 invites/invitees 恒 0、`action=claim` 恒回「名下还没有邀请流水」、`info` 的 pendingClaim 恒 0——邀请功能对真实 API **静默全废**，而旧测试 fake 恰按 NDJSON 造数据把 bug 固化。改为整体 `JSON.parse`（数组直接用，NDJSON 仅作回退）。**真实生产活验**：runQuery HTTP 200 响应以 `[{` 开头，新解析得 **8 条真实邀请记录**，旧 NDJSON 解析得 **0 行**；测试 fake 同步改为真实数组格式 + 新增数组/NDJSON 双格式用例。
- **流式错误/空流不再伪装成功（P1）**：`stream:true` 时旧代码先构造 `Response(200, SSE)`，`start()` 里才发现错误信封/空流，只能补发 error 事件**且仍发 `[DONE]`**——严格消费者按 schema 拒收、宽松消费者见 `[DONE]` 判成功（A1 变体，错误被当成功的空回答）。改为**预读首个真实 data 帧**：首帧即错误信封或流为空时，在 200 头尚未发出前按**真实状态码**返回 `errorResponseOf`（与非流式路径一致）；已有正文后的中途错误发 error 事件但**不发 `[DONE]`**（异常收尾不伪装完成）。
- **claim 原子化（P2-7）**：邀请奖励领取从「读 bonusTokens/claimedRefs → 回写绝对值」改为单次 `:commit` 原子 `increment(bonusTokens/referralCount)` + `appendMissingElements(claimedRefs)`（REST arrayUnion），并发领取或与站点端 increment 交错不再丢更新（原子 increment 防丢更新；并发「重复领」的收窄见 0.2.5 跨 isolate 锁）。`commit()` 扩展支持 appendMissingElements 展开；不带 currentDocument 前置条件（本项目规则拒 readWrite 事务，但盲原子 commit 允许）。**真实 API 活验**：该 commit 形式 HTTP 200，transformResults `[{integerValue:"0"},{nullValue:null}]`。
- **redeem 先写流水再绑定（P2-8）**：旧代码先绑 `referredBy` 后写 create-only 流水，流水失败则绑定永久生效、邀请人无流水可领且被邀请人无法重绑。改为先写 `referrals/{uid}`（按 uid 幂等、可重试；已存在则跳过），成功后才绑 `referredBy`；流水失败抛错且**不绑定**，可重试。
- **登录态 idToken 落盘缓存（效率）**：refresh token 永久，但每请求现铸 idToken 要一次 securetoken 往返（~300 ms），网关每请求新 isolate 使内存缓存永不命中。新增按 refresh token 哈希键控的**落盘 idToken 缓存**（1 h 寿命、60 s 安全缓冲、原子 rename、0600），loader 与工具 `sessionOf` 共用，使登录用户的冷却快路径也回到 ~0.05 s。usage 钩子改用该缓存。
- **usage 整段超时 + 省重复读档（P2-5/P2-6）**：12 s 预算此前只包 refreshSession，ensureProfile/getDoc 网络黑洞可无限挂；改为整段 race。并复用 ensureProfile 返回的档案，省掉对同一 `users/{uid}` 的第二次 getDoc。
- **裸 401 不误标账号失效（P2-9）**：聊天端点匿名，上游 401 只能是 CF 挑战/worker 鉴权变化，与凭据无关。relay 专用 `upstreamError` 把上游 401 归一为 502 + kept，永久 refresh token 不被聊天侧 401 误标失效（工具层 Firestore 401 仍正常映射 session_expired）。
- **SSE chunk id 一致（P2-2）**：同一 completion 的所有 chunk 共享一个 id（旧代码每帧现铸 id，按 id 聚合的客户端会拆成多个回答）。
- **流式 usage 不再恒零（P2-1）**：流式累计正文再估算 completion_tokens（旧代码传空串致 completion 恒 0）；估算公式改为 prompt/completion 分别 ~4 字符/token（旧公式把回答字符混进 prompt 再减半）。
- **reader 连接泄漏（P2-3）**：`sseEvents` 在**所有**退出路径（空闲超时/abort/正常结束/消费者取消）cancel reader，旧代码仅 abort 路径 cancel，空闲超时路径泄漏一条上游连接。
- **非流式正文预算闸（P2-4）**：50 s 预算此前只覆盖竞速段，`stream:false` 聚合整个 SSE 无总预算，慢滴流可超宿主窗口；改为正文聚合也受剩余预算约束（到点 abort，返回已得正文或空流 502）。
- **测试隔离（P2-10）**：`loadAccount` 支持 `accountFile` 注入，missing-credentials 用例不再回落到真实 `~/.config/magpie` 凭据库（曾在登录过的机器上变红）。
- **显示名修正**：`claude-sonnet-5` 显示名 "Claude Sonnet 5.5" → "Claude Sonnet 5"（与 slug 一致，旧名是无证据猜测）。
- 测试 47 → **60**（新增：runQuery 真实数组/NDJSON 双格式、流式首帧错误/空流/中途错误三态、chunk id 一致、裸 401→502+kept、流式 usage 非零、idToken 缓存命中/缓冲/按号隔离、claim 原子 commit、appendMissingElements 展开、redeem 流水失败不绑定）；自检 **243** 项通过。
- 仍属客观受限/已披露的观察项（非 bug）：上下文 128k/输出 32k 是站点未公布下的保守猜测（README §六已声明）；冷却按池而非按模型键控；`modelsInfo` 未知 id 静默换默认；多账号时工具操作最后落盘账号。

## 0.2.3 — 2026-12-11

全面自检（对照 dsh-plugin-dev 契约 + 4 路审计）后的延迟与正确性修复：

- **测速延迟根治（P1）**：`raceUpstream` 此前在选出胜者后仍 `await Promise.all(全部)`，而宿主注入的 fetch 会**吞掉 AbortSignal**（陷阱 #91/#95）——被 abort 的兄弟请求不会 settle，导致 50 s 预算形同虚设、实际挂到内层 90 s。改为 `Promise.race([allDone, winner, deadline, grace])` **不再等待 Promise.all**，并把内层首字节超时按预算封顶（`min(TTFB, budget)`）。回归测试：`fetchImpl=()=>new Promise(()=>{})`（永久挂起）+ `deadline:800` → **<5 s 返回 504**（修复前挂 90 s）。
- **提前退出宽限（grace，默认 3 s）**：首个真实拒绝到达后再等 3 s 看有没有 200，没有就立即 abort 其余在途请求并返回，不必等满 50 s。全 404 时排队中的兄弟请求被真正取消。
- **冷却期即时应答**：进入 5 min 冷却且引用未过期时，直接返回缓存的 404（**0 s**），不再每回合烧请求；进入冷却即清零 emptyStreak，5xx 不再误累加空轮计数。
- **冷却状态跨实例落盘（#11，延迟根治关键）**：网关**每请求新起插件 isolate/进程**，闭包计数每次归零，连 `globalThis` 也不跨 isolate 共享（实测第三回合仍重新竞速并 504，触发网关重试放大到 70 s）。改为把负缓存**落盘**（`os.tmpdir()` 下按 provider 键控的 JSON，原子 rename 写入，skill D4「跨实例负缓存落盘」），每请求新鲜读取，使本机所有 relay 实例共享一份判定；测试态（`NODE_TEST_CONTEXT`）改用进程内可重置 state，不碰真实文件。回归：两个独立 relay 实例，A 烧两空轮建立冷却，B（全新闭包）**0 请求**命中缓存。落盘后第三回合起 0 s 缓存应答，且超时也引用最近真实拒绝回 404（不再 504 触发网关重试）。
- **流式空闲看门狗（C4）**：`sseEvents` 双 deadline——keepalive（`:` 行）只续 lastByte，真实 `data:` 才续 lastData；首字节后挂死能被空闲超时切断并 cancel reader。
- **200 藏业务错误信封（A1）**：非流式 SSE 循环检测 `obj.error` → 归一为错误响应，不再把错误当正文吞。
- **账号保留（A6/BUG#136）**：所有非 401/非会话失效错误带 `x-magpie-sign-in: kept`，模型级 404、502/504、429 不再误标账号失效。
- **429 文案分层（A3）**：额度/余额耗尽（402 或 insufficient/quota_exceeded/额度不足）携带「额度/余额/quota」词 + retry-after 60，让网关换号而非指数重试；纯限流保留 retry-after 2。
- **工具契约修正（§P5）**：源码改用**短名** `status/models/checkin/balance/referral`（宿主自动加 `magpie-rusherai_` 前缀，此前写全名会双前缀）；`execute` 返回**普通对象**而非 `JSON.stringify` 字符串；`models` 加 `maxItems:1`、`referral.code` 加 `pattern` 校验。
- **注册登录方式（G1）**：新增「注册新账号」method（站点开放注册、无需邮箱验证），复用 `signUpWithPassword`（此前是死代码）。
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
