# rolepage 整体统计视图: 可行性与设计

状态: 设计稿, 未改代码。2026-12-07, 需求来自群消息 `7aeb85fc.708`。
目标: 在 rolepage 里看 **模型什么时候变慢**、**wizard 什么时候停下来**, 用来调并行度 / 协作方式 / daemon 行为。

标记: **[测]** 本机实测 · **[读]** 读代码得到 · **[推]** 推断, 未验证。

## 0. 结论

**可行, 建议做。** 三类指标所需的原始事实本机都已经有, 只是散在三处、且最细的那份只留 24 小时:

| 想看的 | 现在能不能算 | 缺什么 |
|---|---|---|
| 按模型的用量时间轴 (tokens / 调用数) | 能。transcript 每条 assistant 行带 `timestamp` / `model` / `message.id` / `usage` | 没有持久的逐调用记录: turn store 只存一轮的累计, 且 24h 回收 |
| 单次调用延迟分位、tok/s | 能。上一行时刻 → 同一 `message.id` 最后一行时刻 | 同上; mirror 解析时没把行时刻传下去 |
| 并行数时间轴 (在跑的轮) | 能。轮区间扫描线 | 同上 |
| busy / parked / idle / cold 的数量时间轴 | **历史不能**。只在 `/api/world` 被请求时现算 (5s 缓存), 不落盘 | 要新增每分钟一行采样 |
| 停滞: 卡审批 / 被 overdue 催 / 投不到 / 叫醒慢 | 能。审批记录 + 账本 `sys` 行 + `seen` 行 | 审批记录 24h 回收; 账本要扫 400 个文件 |
| daemon 自身 (loop lag / RSS / 慢后台任务) | 已有。`metrics.jsonl` 每 5 分钟一行, 从 11-29 起 | 无 |

所以要加的只有一样东西: **一份紧凑的、按天分文件的统计事件日志** (`<stateDir>/stats/`), 在数据本来就流过的三个点各写一行。聚合是纯函数, 视图是一个新路由 + 一个新主栏视图。历史可以用一次性回填脚本从 transcript 补回约 17 天 (本机最早的 transcript 是 11-20)。

原型 (只读脚本, 扫最近 7 天 576MB transcript, 15s 冷 / 7s 热, 峰值 RSS 31MB) 的结果 **[测]**:

| 模型 | 调用数 | 调用耗时 p50 / p90 / p99 | tok/s p50 / p10 |
|---|---|---|---|
| claude-opus-5-5 | 8725 | 5.8s / 22.1s / 74.7s | 92 / 39 |
| claude-sonnet-5-5 | 11023 | 5.8s / 18.8s / 63.7s | 83 / 33 |
| claude-fable-5-2 | 42 | 8.9s / 34.7s / 111.7s | 76 / 30 |
| `<synthetic>` (CLI 自己写的 API 报错 / 占位行) | 35 | 3.8s / 173s / 672s | — |

- 按小时切已经能看出差别: opus 的 p90 在 12-05 19 点是 24.7s, 20 点是 7.1s。
- 并行: 7 天里同时在跑的轮最多 9 个; 有轮在跑的时间里 64% 只有 1 个在跑, 2 个 14%, 3 个 13%, ≥4 个 10%。
- 这几个数没有按 clone 去重之外的任何清洗, 只说明「算得出来」, 不是结论。

## 1. 现有数据源逐项核对

### 1.1 turn store (`shared/detail-store.ts`, `<stateDir>/details.jsonl`) [读]
- `TurnDetailRecord`: `createdAt` / `updatedAt` / `closed` / `model` / `effort` / `usage{input,output,cacheRead,cacheWrite,calls,ctxPeak,ctxLast}` / `items[]` (每项带 `ts`) / `from` / `channel` / `agent`。
- **TTL 24h, 上限 8000 条** (`TTL_MS`, `MAX`)。本机此刻 466 轮, 两种主力模型各约 230 轮 [测]。
- `usage` 是一轮的累计, **没有逐调用的时刻**; `items[].ts` 是 daemon 尾读到那一行时的 `Date.now()` (1s 轮询, `mirror-bridge.ts:1102`), 不是 transcript 自己的时刻。
- `ApprovalDetailRecord` 有 `createdAt` / `decidedAt` → 卡审批时长, 同样 24h。
- 结论: 够做「最近 24 小时、轮粒度」的视图, 做不了延迟分位和更长窗口。

### 1.2 transcript (`~/.claude/projects/**.jsonl`) [测]
- 每行 `timestamp` (CLI 本机时钟, 毫秒); assistant 行带 `message.id` / `model` / `usage` / `requestId`; 一次 API 响应拆成多行, 共享 `message.id` (store 已按它去重, `usageMsgIds`)。
- `system.subtype = turn_duration` 行带 `durationMs` (7 天 2068 行)。
- 全机 1.5GB, 本工作区 162 个文件, 最早 11-20。`~/.claude/settings.json` 没设 `cleanupPeriodDays`; CLI 自己多久清一次 **没查证**, 回填要趁早。
- 调用耗时的定义: `上一行 (user / tool_result) 的时刻 → 该 message.id 最后一行的时刻`。它是 **排队 + 首字 + 生成** 的合计, 含 thinking; 拿不到纯 TTFT。「首块耗时」(到第一条 assistant 行) 可作 TTFT 的上界。tok/s = `output_tokens / 耗时`, 只统计输出 ≥ 300 tok 的调用 (`TPS_MIN_OUT`) —— 短调用的耗时全由排队 + 首字主导, 速率被压得没有意义。
- 坑: clone 的 transcript 以父会话的历史开头 (codebuddy 是字节拷贝), 回填必须按 `message.id` 全局去重; 实时路径不受影响 (mirror 本来就丢 `bornAt` 之前的轮)。subagent 在 `<sid>/subagents/agent-*.jsonl`, 记在父 wizard 名下并打标。codex 的 rollout 格式不同 (`shared/codex.ts`), 一期只给轮粒度。

### 1.3 room 账本 (`<stateDir>/rooms/*.jsonl`, 402 个文件, 11.6MB) [测]
- 永久保留, 每行有 `at`。`sys` 行累计: `overdue-remind` 450 · `pane-revive` 109 · `overdue-group` 66 · `undelivered` 64。
- 叫醒延迟 = `msg` 行 (`wake∋uid`) 的 `at` → 该成员 `seen` 行的 `at` (贴入确认) → 那一轮第一条 assistant 行。前半段是「pane 忙着排队 + 冷启动」, 后半段是模型首响。
- duty 开着的区间 (`openDuties` / `dutyFacts`, `shared/room-view.ts`) 减去处理人的轮区间 = **账开着但没人在跑** 的时间, 这是「wizard 停下来」最直接的口径。

### 1.4 busy / parked / pane [读]
- `collectWorldFacts` (`daemon/index.ts:3334` 附近) 逐 pane 问 tmux 得 `busy` / `alive` / `parked` (`m.parkedNow`) / `waiting` (挂着的审批) / `cacheCold`, 5s 缓存, **只在页面轮询时才算, 不留历史**。
- `metrics.jsonl` (`daemon/store-metrics.ts`): 5 分钟一行, `panes{total,cli}` / `rssMb` / `fd` / `loopLagMs` / `slowTasks` / `toolP50Ms`; 5MB 轮转留 1 份, 现在 2051 行 1.2MB ≈ 7 天, 所以大约能留 40 天 [推]。
- 缺: 分状态的 wizard 计数、MemAvailable / swap、未投递的唤醒数。earlyoom 杀 pane 没有任何记录, 只能拿 `pane-revive` 行当代理。

## 2. 设计

### 2.1 统计事件日志 (新增, 唯一的新落盘)

`<stateDir>/stats/YYYY-MM-DD.jsonl` (UTC 日), 追加写, 不 fsync, 写失败只 warn。四种行, 字段名取短:

```
{"k":"c","t":<调用结束 ms>,"w":<wizard uid>,"m":<model>,"d":<耗时 ms>,"f":<首块 ms>,"i":..,"o":..,"cr":..,"cw":..,"sub":1?}
{"k":"t","s":<轮开始>,"e":<轮结束>,"w":..,"m":..,"n":<调用数>,"mo":<模型 ms>,"to":<工具 ms>,"ap":<审批等待 ms>,"by":"human|peer|task","room":..,"id":<turnId>}
{"k":"s","t":..,"working":n,"parked":n,"idle":n,"cold":n,"owing":<闲着但名下有开着的 duty>,"panes":n,"memAvailMb":n,"swapUsedMb":n}
{"k":"r","t":..,"e":"overdue-remind|overdue-group|undelivered|pane-revive|wake","w":..,"room":..,"ms":<wake 才有: 叫醒延迟>}
```

写入点 (每处只多一行调用, 都在数据已经流过的地方):

| 行 | 在哪写 | 说明 |
|---|---|---|
| `c` | `daemon/detail.ts` 的 `addTurnUsage` 包装处 (`:257`) | mirror 解析 assistant 行时已有 `line.timestamp` (`mirror-bridge.ts:676` `lineTs`), 把「本行时刻 / 上一行时刻」随 delta 多传两个数; 同一 `message.id` 收齐 (id 变了或轮关了) 才写一行 |
| `t` | 同文件的 `closeTurn` 包装处 | `to` = 各 `tool_use→tool_result` 区间的并集; `ap` 取自 `approval` item; `mo` = 该轮各 `c` 的 `d` 之和 |
| `s` | 新的 60s 定时器, 读 `collectWorldFacts` 的缓存结果 + `/proc/meminfo` | 一分钟一次 tmux 轮, 与页面开着时的开销同量级; 页面没开时是新增开销 (26 个 pane ≈ 26 次 `tmux`), 可接受, 若嫌多改 120s |
| `r` | `room-hub.ts` 的追加门 (唯一入口) 之后 | 只挑 `sys` 行与 `seen` 行; 不复制正文 |

不往 `mirror-bridge.ts` 里加 import (`tests/pane-delivery` 与 `maintenance-scheduler` 的 vm 沙箱要同步注入), 发射点放在 `daemon/detail.ts`, mirror 只多传两个数。

体量按 7 天实测外推: `c` ≈ 2.8k 行/天 × ~110B ≈ 310KB; `t` ≈ 340 行/天 ≈ 50KB; `s` 1440 行 ≈ 170KB; `r` 可忽略。**约 0.55MB/天**。原始日文件留 30 天 (≈16MB), 之后只留日聚合。

### 2.2 聚合 (纯函数, `shared/stats.ts`)

- `foldStats(events, {from, to, stepMs}) → StatsView`。桶内:
  - 每个模型: `calls` / `in` / `out` / `cacheRead` / `cacheWrite` / 耗时直方图 / tok/s 直方图 / `<synthetic>` 计数。
  - 全局: 在跑的轮的并行数 (按轮区间做时间加权的 avg 与 max) · `s` 行的各状态均值 · 时间分解 (模型 / 工具 / 审批, 来自 `t`) · `r` 各类计数与叫醒延迟直方图。
- **存直方图不存分位数** (对数分箱, 0.5s 起每档 ×2, 12 档): 直方图可以相加, 所以 5 分钟桶能无损并成 30 分钟 / 2 小时桶, 分位数在出口处从直方图读 (误差 ≤ 一档)。
- 过去的日子不可变: 第一次被请求时算一份 `YYYY-MM-DD.agg.json` (5 分钟桶, 稀疏, 估 30~60KB), 之后直接读。今天的那份每次从原始日文件现算 (≤0.6MB), 30s 缓存。
- 窗口 → 步长: 6h / 24h → 5 分钟 (≤288 桶) · 7d → 30 分钟 (336) · 30d → 2 小时 (360)。回包 ≤ ~100KB。
- 泳道另给: 窗口内最活跃的前 N 个 wizard 的 `t` 区间原样返回 (24h 约 340 段), 只在 6h / 24h 窗口提供。

### 2.3 路由与 svr

- `GET /api/stats?id=<ticket>&win=6h|24h|7d|30d[&until=<ms>]`, 加进 `shared/chat-http.ts` 的 `createChatRoutes` / `chatRouteTable` (view 监听器只挂这张表里的键, 加进去就自动可达)。票据口径同 `/api/world`: 任何有效票据可看。
- 读口照 `RoomReader` 的样子做一个 `StatsReader { read(win, until), ready?, serves?(src) }`:
  - daemon: 读自己的 `<stateDir>/stats`。
  - svr (同机): 读本地 `svr.statsDir` (缺省 `<daemon.stateDir>/stats`); 归属沿用 `roomsDir` 那套 —— daemon 的 facts push 多报一个 `statsDir`, 只有报来的规范路径与本地相同的那个 `src` 的票据能读。没有读口 / 不归它 → `{available:false}`, 前端显示「这个 svr 读不到统计」, 不报错。
- 不走「daemon 把聚合结果 POST 给 svr」: 那要在 svr 内存里再存一份, 且 daemon 停了就没数。

### 2.4 前端 (`web/chat.js`)

入口: 主栏视图, 与 duty 看板同级 (`chat.js:1840` 起的看板是现成先例: 自带范围控件、自己的轮询、主栏整块渲染)。URL 用 `#stats`, 可分享。不引图表库 (vendor 里只有 markdown-it / highlight), 像关系图那样手写 SVG。

布局: 顶部一排窗口切换 `6h · 24h · 7d · 30d` 和数字卡, 下面几张**共用同一条时间轴**的小图, 竖着叠; 鼠标十字线联动, 一眼对上「这一刻延迟高、并行也高」还是「延迟高、并行低」。

1. **数字卡**: 各模型 tokens (输出 / 含缓存) 与缓存命中率 · 调用耗时 p50 / p90 及与前一个同长窗口的差 · 时间分解 (模型 / 工具 / 审批 / 账开着没人跑) · 叫醒延迟 p50 / p90 · 并行数分布。
2. **用量**: 按模型堆叠柱; 切换 输出 tokens / 总 tokens / 调用数。
3. **延迟**: 每个模型一条 p50 实线 + p90 虚线; 切换成 tok/s; `<synthetic>` 行在轴上打点。这张图回答「模型什么时候变慢」。
4. **并行**: 阶梯面积 —— 工作中 / 卡审批 / 闲着但欠账; 叠一条「同时在跑的轮」的 max 线和一条细的 MemAvailable 线。采样行出现之前的历史只有 max 线。
5. **停滞泳道** (6h / 24h): 一行一个 wizard, 轮画成段, 段内按 模型 / 工具 / 审批 着色; 段之间的空白若落在它有 duty 开着的时候就标红底; `overdue-remind` / `undelivered` / `pane-revive` / 叫醒慢 (超阈值) 打标记。点一段 → 用现有 `/api/turn` 打开那一轮 (turn store 还留着才有, 即约 24h 内)。这张图回答「wizard 什么时候停下来、停在哪」。
6. **daemon**: loop lag p99 · RSS · 慢后台任务, 直接读 `metrics.jsonl`, 5 分钟粒度。

**后续 (2026-12-23, admin 消息 824)**: ① 泳道图例分三组 (条带·状态 / 标记·账本事件 / 连线·依赖), 底色与标记各自画出图上的样子, 含义不再靠颜色词互指; ② 泳道间画依赖连线 = duty 的 `for` 血缘 (父账处理人 → 子账处理人, 落在子账开账那一刻; `shared/lane-deps.ts`, `/api/stats?lanes=1` 回 `deps`), 可开关; ③ 并行图可选桶宽 实时(15s) / 1 分 / 30 分 / 1h / 3h / 6h / 24h, 上限 = 所选时间窗, 细桶读原始行 (`/api/stats?bucket=` 回 `parallel`)。

窄屏: 单列, 泳道换成「最长的 10 次停滞」列表。轮询: 只在 6h / 24h 且页面可见时每 60s 一次。

配色与图例走 `dataviz` 的规矩 (模型用分类色, 状态沿用图上已有的 working 绿 / blocked 红 / idle 灰)。

### 2.5 对 3.7GB 机器的开销

| 项 | 开销 |
|---|---|
| daemon 常驻内存 | 约 0: 不在内存里留事件, 只有「未收齐的 message.id」这一小张表和 30s 的回包缓存 (≤100KB) |
| 一次请求的瞬时 | 6h / 24h: 读今天 + 昨天的原始文件 ≈ 1MB 文本; 30d: 30 份日聚合 ≈ 1.5MB。解析后几 MB, 请求结束即回收 |
| 写盘 | 每分钟 1 行采样 + 每次调用 1 行, 约 0.55MB/天; 30 天原始 ≈ 16MB |
| CPU | 写入是字符串拼接 + `appendFileSync`; 采样每分钟一轮 tmux |
| 回填 | 一次性, `nice` 跑, 原型 7 天 15s / 31MB; 全量 1.5GB 估 1 分钟内 [推] |
| 截图验收 | 沿用 `scripts/shot.mjs`, 峰值 ~300MB, 单实例 |

## 3. 分阶段方案与验收

**P1 · 落盘 + 回填 (纯后端)**
- `shared/stats.ts` (行类型、`foldStats`、直方图) · `daemon/stats-log.ts` (按天追加、30 天清理) · `detail.ts` 两处发射 · mirror 多传两个时刻 · `cli/stats-backfill.ts` (transcript + 账本 + `metrics.jsonl` → 日文件, 按 `message.id` 去重, 可重跑)。
- 验收: (a) 回填最近 7 天, 各模型调用数与 p50 和本文原型差 ≤1%; (b) 跑一轮真实对话, 日文件里出现对应的 `c` / `t` 行, `Σc.o` 等于该轮 turn store 的 `usage.output`; (c) `tests/stats.test.ts` 覆盖: 直方图合并、跨桶的轮区间、clone 去重、坏行跳过; (d) `tests/pane-delivery` / `maintenance-scheduler` 仍过; (e) reload 前后 daemon RSS 差 <5MB。

**P2 · 路由 + 视图前三张图**
- `/api/stats` + `StatsReader` + svr 侧读口与 `statsDir` 归属 · 前端数字卡 / 用量 / 延迟 / 并行 (max 线) · 窗口切换。
- 验收: (a) `shot.mjs` 桌面 + `--mobile` 各一张, 四个窗口都能出图; (b) 30d 请求 <300ms、回包 <100KB; (c) 经 svr 打开与经 daemon 打开数字一致, 别的 `src` 的票据拿到 `available:false`; (d) `tests/svr-source-scope.test.ts` 补一例。

**P3 · 状态采样 + 停滞**
- 60s 采样行 · `room-hub` 追加门后的 `r` 行 · 并行图的分状态面积 · 停滞泳道 · 时间分解 · daemon 那张图。
- 验收: (a) 人为让一个 wizard 卡在审批卡上 3 分钟, 并行图出现 parked、泳道该段标审批; (b) 一条 `overdue-remind` 在泳道上有标记, 时刻与账本行一致; (c) 叫醒延迟的 p50 与手工从账本算的一致。

**之后可选, 本次不做**: 延迟超过自身 7 天基线 N 倍时往 home 群发一行 notice; 按 tier / 按 workspace 分组; codex 的逐调用数据。

每期结束更新 `CHANGELOG.md` 的 `[Unreleased]`。P1 与 P2 可以一个执行者顺着做; P3 改 `room-hub` 和采样, 建议单独一段。

## 4. 取舍与没解决的

- **「调用耗时」不是纯模型延迟**: 含 thinking 和输出长度的影响。所以延迟图同时给 tok/s, 并按模型分开; 仍然分不出「API 排队」和「生成慢」。CLI 不写 TTFT, 这一点在 daemon 这一层补不了。
- **重试 / 限速**只看得到 `<synthetic>` 行这一个痕迹 (7 天 35 条), 不保证覆盖所有重试。
- **采样行之前的历史**没有 busy / parked / idle, 回填只能给「在跑的轮」这一条线。
- **`s` 行的 tmux 开销**: 若 watchdog 已有逐 pane 的忙闲读数可复用就不另起一轮 —— 没核对过, P3 开工时先查。
- **CLI 清 transcript 的周期没查证**: 想要 11-20 以来的全部历史, P1 的回填别拖。
- **泳道点进一轮**只在 turn store 还留着时可用 (24h); 更早的段只有数字, 没有过程。要更久就得动 `TTL_MS`, 那是另一件事 (内存账要重算)。
- 时间一律存 epoch ms, 桶按 UTC 日分文件; 前端按浏览器时区画轴。
