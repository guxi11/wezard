# 更好的「进展」视图: 痛点、三个方案、推荐

状态: §5 第一步已落地 (admin 消息 774 拍板, 见 CHANGELOG「rolepage 进展树」); 其余仍是研究稿。2026-12-15, 需求来自群消息 `7aeb85fc.771` (admin: 有没有比现在 rolepage 里更好的查看进展的视图)。
标记: **[测]** 本机实测 / 截图所见 · **[读]** 读代码得到 · **[推]** 推断, 未验证。

## 0. 结论

**有, 而且不用另起炉灶 —— 现在缺的不是数据, 是「按事 (而不是按账) 看」的这一层。**

rolepage 已经有 5 种进展相关的面 (关系图 / room 流 / duty 看板 / plan DAG / 统计+泳道), 每个都在回答一个**局部**问题, 没有一个回答人真正会问的那句: **「我交代的这件事, 现在到哪了? 谁在干、卡在哪、还差什么?」** 这句话的答案在账本里是连着的 (人话 duty → `for` 血缘 → 子 duty → 持有人此刻状态), 但前端把它拆成了互不相连的几个卡片。

推荐: **方案 A「进展树」** (以人交代的事为根, 沿 `for` 血缘展开, 每个节点带持有人此刻状态与「卡在谁」), 并先做**最小第一步** (§5): 一个纯函数 `buildDutyTree` + 阻塞分类 `blockerOf`, 在现有看板上加「按事」开关, 同时折叠陈年老账。不新增账本语义, 不新增数据源, 预计 ~300 行。

## 1. 现有进展呈现逐项看 (截图所见)

| 面 | 入口 | 回答什么 | 看不出什么 |
|---|---|---|---|
| 关系图 | 左栏 图 | 谁在哪些 room、谁生的谁、此刻 工作中/等审批/闲/休眠/缓存冷 (`stateOfNode`, `web/chat.js:316`) | 它在干**哪件事**、为谁干、卡多久; 只有颜色 |
| room 列表 | 左栏 列表 | 哪个 room 最近有动静、最后一句话预览、未读数 | 进展: 预览是最后一句话, 不是状态 |
| wizard 页 / room 流 | 点节点 / room | 它说了什么、每条消息背后的过程框 (工具调用) | 一屏一个 wizard, 想知道全局要逐个点 |
| duty 看板 | 左栏 看板 | 账本里每条 duty 的开 / 超时 / 完成 / 取消 (`shared/duty-board.ts`, `/api/duties`) | 见 P2、P3 |
| plan DAG | 名片「📅 N 个计划」 | 一个 owner 的任务依赖图与状态 | 见 P4 |
| 统计 + 泳道 | 左栏 统计 | 模型延迟 / 并行数; 页底有「停滞泳道」(`stLanesSection`, `web/chat.js:2151`) | 是运维视角; 泳道藏在统计页最底部, 绿条 = 在跑, 红底 = 欠账闲着 |

## 2. 痛点 (想一眼知道「谁在干什么 / 卡在哪 / 整体到哪」时)

**P1 · 没有「此刻」总览, 只有颜色。** 关系图把 wizard 画成 4~5 种状态色, 想知道它在干什么只能点进去翻工具调用流。[读/测] 世界快照里其实有 `parked` / `waiting[]` (停在哪个工具的审批) / `busy` / `cacheCold` / `preview`, 但没有「正在做的是哪条 duty」这个字段 —— 状态与账没有连起来。

**P2 · 看板是「记账视图」, 不是「进展视图」。** [测, wezard-1 看板截图]
- 四列是账本状态: 已超时 / 开着 / 已完成 / 已取消。**「开着」里混着四种完全不同的情形**: 正在被跑、停在审批卡上、在等人回话 (`need`)、持有人 pane 已不在/缓存冷等唤醒。对「卡在哪」没有区分力。
- **同一件事被拆成互不相连的卡片。** 截图里 `admin → wizard-1` (人话, 即本研究题的来源 771) 与 `wizard-1 → OliveQuincy` (派) 是两张并排的无关卡片; 账本其实有它们的父子关系 —— duty 行带 `for` (派生它的上一条 duty 的 msg id, `Duty.for`, `shared/room.ts:232`), daemon 的催办已经在用这条血缘 (`buildOpenChildDuties` / `buildDescendantActivity`, `shared/room-overdue.ts`), 只是前端没画。[测] 全机 1919 条非入群 duty 里 738 条 (38%) 带 `for`。
- 卡片没有持有人此刻状态 (忙 / 等审批 / 休眠), 没有它最近在做什么 (最近一个工具调用), 没有 `planId`。

**P3 · 陈年老账淹没真进展。** [测 · 全机 461 个 room 账本现扫]
- 开着的 duty 24 条, 其中 **21 条超过 24 小时、15 条超过 7 天**, 开着的账龄中位数 ≈ 14.5 天。看板「已超时」榜首就是一条「开了 8 天 16 小时」的老账 (截图)。
- 这些老账还污染别的视图: 统计页泳道里 UmaGreen / VictorKing / YaraFord / KatePrice 整整 24h 都是红底「名下有账却闲着」(泳道截图), 真正的停滞被这层常驻红色盖住, 红色失去信息量。
- 催办 (`remindMin` 60 / `groupMin` 120) 只管「提醒」, 不会、也不该 `canceled`; 没有「陈年」这一档。

**P4 · plan 与 duty 两张皮。** [读]
- plan 只在 owner 的名片里一个小入口 (`planFact`, `web/chat.js:1830`), 没有跨 owner 的总览; 一眼看不出「现在有几个 plan 在推、哪个卡了」。
- plan 节点的状态是 owner **手工**维护的 (daemon 不推进 DAG, 见 CLAUDE.md「Teams plans」), 节点上显示的是 `status` + 执行者 + model/ctx, **不显示对应 duty 的真实状态**。duty 行虽带 `planId` (248 条), 但只是「记录」, 两边没有合到一个画面。结果: plan 可能写着 `in_progress` 而持有人早已休眠, 反之亦然, 谁都看不出矛盾。

**P5 · 给人的结论仍靠管家手拼。** [推] 管家要回答「进展如何」得依次 `wizard_roster` → `pending_items` → `peek_peer` → `room_read` 自己归纳; 页面上没有一份现成的、可以直接转述的汇总。人看页面也一样: 要在 5 个面之间切换才能拼出一个答案。

## 3. 三个方案

### 方案 A · 进展树 (以事为主轴) —— 推荐

**回答**: 「这件事到哪了? 谁在干、卡在谁身上、还差什么?」

**画面**: 根 = 人交代的一件事 (`kind: human` 的 duty, 或没有 `for` 的最上游 duty); 子 = `for` 指向它的 duty, 逐层缩进; 每个节点一行:
`状态点 · 持有人 · 一句话题 · 此刻在做什么 (最近工具) · 卡在 (等人 / 等审批 / 等同伴 / 休眠 / 无人) · 开了多久 / 静默多久 · [plan:任务]`。
根行是子树的**汇总状态**: 取最差者 (等人 > 停审批 > 停滞 > 在跑 > 完成), 加 `3/5 子项已交代`。点一行跳到 room 里那条消息 (复用 `jumpRow`)。顶部一排计数 chip: 等我处理 N · 卡审批 N · 停滞 N · 在跑 N, 点即过滤。

**数据 (够用)**:
| 要的 | 从哪来 |
|---|---|
| 根 / 父子 | `Duty.kind` / `Duty.for` / `Duty.asker` (账本, 已有); 跨 room 索引沿用 `buildOpenChildDuties` |
| 题、开关账时刻、最后 status (need/progress) | `dutySummary` / `Duty.at` / `Duty.closed` / `Duty.last` (已有, `/api/duties` 已出) |
| 超时 / 静默 | `overdueStateOf` (已有, 看板已出 `idleMs`) |
| 持有人此刻状态、卡在哪个工具 | `WorldNode.busy/alive/parked/waiting[]/cacheCold` (已有, 世界快照) |
| 此刻在做什么 | 持有人最近一轮的最后一项 (turn store `items[-1]`, 24h TTL; 够「此刻」) —— 目前没随世界快照带, 需补一个字段 (~1 行/节点) |
| plan 任务 | `Duty.planId` → `plans[].tasks` (已有, 世界快照带 `plans`) |
| 缺 | `for` 只有 38% 的 duty 有 (daemon 仅在「本轮被单一 duty 唤醒」时自动补, `hub.defaultFor`): 没有 `for` 的各自成根, **降级而不是出错**; 长期靠让 `delegate` 默认补 `for` 提高覆盖 |

**改动面**: `shared/duty-tree.ts` 新增纯函数 (`buildDutyTree` / `blockerOf` / 汇总状态) + 测试; `/api/duties` 回包多一个 `tree` (或新路由 `/api/progress`, 走 `chatRouteTable`, svr 共用); 前端看板加「列 | 树」开关。无账本 / daemon 语义改动。**成本: 中, ~300~400 行 + 测试**。**风险**: `for` 覆盖率决定树的完整度 —— 见 §4 取舍。

### 方案 B · 「卡在谁」阻塞视图 (以阻塞方为主轴)

**回答**: 「现在要谁动一下, 事情才能往前走?」(对 admin 即「等我处理的清单」)

**画面**: 不按账本状态分列, 按**阻塞方**分列: ① 等我 (人话没回、`need` 反问了人、askq 卡) · ② 等审批 (停在审批卡上的 wizard, 带工具名与已等时长) · ③ 等同伴 (账开在忙着的同伴手上) · ④ 无人在跑 (持有人休眠 / 被杀 / 唤醒投不到 `undelivered`) · ⑤ 陈年 (折叠) · ⑥ 在跑 (不需要动)。

**数据**: 全部已有 —— `/api/duties` 的卡片 ∪ 世界快照 `parked/waiting/alive/busy` ∪ 账本 `sys` 行 (`undelivered` / `overdue-*` / `pane-revive`) ∪ 看板已有的 `kind: need|human`。**缺**: 卡片没带持有人状态 (服务端补 join)。

**改动面**: `shared/duty-board.ts` 给 `BoardCard` 加 `blocker` 字段与一个纯分类函数; 前端把 4 列换成可切换的列模式。**成本: 小, ~150 行**。**局限**: 只是对**同一批卡片**换一种分组, 仍然是「平的」—— 看不出一件事的整体进度, P2 的「一件事被拆成互不相连的卡片」没解。它其实是 A 的节点状态 (`blockerOf`) 的单独变体。

### 方案 C · 时间线 / 泳道 (以时间为主轴)

**回答**: 「这段时间谁在什么时候干了什么、空档在哪、谁在等谁?」(事后复盘 / 调并行度)

**现状**: [测] **已经有了** —— 统计页底部的「停滞泳道」(6h / 24h): 行 = wizard, 绿条 = 在跑的轮, 红底 = 欠账闲着, 橙底 = 停审批卡, 标记 = 账本事件 (`shared/stats.ts` `LanesView`)。缺的是: ① 藏在统计页最底、不是进展入口; ② 红底被 P3 的陈年老账常驻污染; ③ 条上没有「是哪件事」, 点不进去; ④ 范围只有 6h/24h。

**改动面**: 要做成真正的甘特 (条 = duty 区间, 按事着色, 点击钻取) 要把 duty 开关账时刻接进 `lanes`; 要读更久得扩 `stats/` 的 `t` 行字段。**成本: 大 (~600+ 行 SVG 交互)**, 且回答的是「过去」而非「现在到哪」, 对 admin 日常问的那句话帮助最小。**建议只做两件小事**: 泳道行点击跳 wizard 页; 红底按「陈年」过滤后再画 (随 §5 的陈年折叠自动受益)。

### 对比

| | 回答 | 新数据 | 成本 | 解决 P1 | P2 | P3 | P4 | P5 |
|---|---|---|---|---|---|---|---|---|
| A 进展树 | 这件事到哪了 | 仅「此刻在做什么」一个字段 | 中 | ✓ | ✓ | 配合陈年折叠 | ✓ (plan 任务挂在 duty 上) | ✓ (汇总可同源出文本) |
| B 阻塞视图 | 谁该动一下 | 无 | 小 | 部分 | 部分 | 配合陈年折叠 | ✗ | 部分 |
| C 泳道/甘特 | 过去发生了什么 | 扩 stats 行 | 大 | ✗ | ✗ | ✗ | ✗ | ✗ |

## 4. 推荐与取舍

**推荐 A, 以 B 的分类作为节点状态**: 一棵树解决「到哪了」, 节点上的 `blocker` 解决「卡在谁」, 二者共用一个 `blockerOf`, 不会做两套。C 只做两个顺手的小改。

取舍 / 风险:
1. **`for` 覆盖率 38%** 决定树有多「连」。没有 `for` 的 duty 各自成根 —— 退化成现在的看板而不更糟。提覆盖是另一件小事 (让 `delegate` / `chat_ask` 在无歧义时默认补 `for`, 现已是「单一 duty 唤醒时补」), 不该和视图绑在同一个 PR。
2. **「陈年」档需要一个口径**: 提议 = 开着、静默超过 `groupMin × N` (如 24h, 新 knob 或复用 `rooms.overdue`) **或**持有人已不在名册。只是**读时折叠 / 不计入红底**, 不自动 `canceled` (沿用「催办永不自动取消」的原则)。真正清账仍要人或 asker `chat_reply canceled`; 可另给 admin 一个「批量 canceled 陈年账」的入口, 但那是有写副作用的动作, 本稿不含。
3. **plan 状态是 owner 手工写的**, 树上把它挂在 duty 旁只是并排展示, 发现矛盾 (plan 说在做、持有人休眠) 时只标 ⚠, 不替 owner 改 —— 守住「daemon 不推进 DAG」。
4. **「此刻在做什么」读 turn store, 24h TTL**: 对「此刻」够用; 休眠很久的持有人该字段为空, 显示「(休眠)」即可。
5. 视图是只读的 (`?id=` 票据只给读权限); 「等我处理」只展示, 回话仍在企微 / room 里。

## 5. 最小可落地的第一步 (一个 PR, 只读)

1. **`shared/duty-tree.ts` (纯函数, 无 IO)**: `buildDutyTree(cards, holderState)` —— 按 `for` 把 `BoardCard` 串成森林 (跨 room; `for` 指向未载入 / 已冷归档的 duty = 当根); `blockerOf(card, holderState)` → `human | approval | peer | cold | stale | running | done`; 汇总状态取最差。`BoardCard` 加 `for?: string` 与 `planId?: string` 两个已有字段的透传。
2. **陈年折叠**: `isStale(card, holderState)` (口径见 §4.2), 同一函数供树、看板、泳道红底三处过滤。
3. **回包**: `/api/duties` 多一个 `tree` (持有人状态从世界快照 join: `busy/alive/parked/waiting/cacheCold`); 老前端忽略多余字段。
4. **前端**: 看板标题行加「列 | 树」开关 (复用 `bdBar` / `paintBoard`, `web/chat.js:1915` / `1940`); 树先画成**缩进列表**, 不做图形; 顶部 chip 计数 (等我 / 卡审批 / 停滞 / 在跑) 点击过滤。
5. **验证**: `tests/duty-tree.test.ts` 用上面那批账本形状 (有 / 无 `for`、跨 room、父已关子未关、陈年、持有人不在名册); 截图 `node scripts/shot.mjs --role wezard-1 --click 'button[data-board]'` 对照本稿 §2 的看板截图。

不在第一步里: `delegate` 补 `for` 覆盖率、「此刻在做什么」字段、plan 并排展示、泳道改造、批量取消陈年账 —— 都是 A 站稳之后各自独立的小步。

## 6. 本次核对的事实来源

- 截图 (`~/.wezard/shots/`, 本机一次一个实例): wezard-1 duty 看板 `2026-12-15T13-49-39-wezard-1-desktop.png`; 统计页 `…13-49-48-…`; 泳道 `…13-51-14-…`; OliveQuincy 关系图 `…13-49-20-…`。
- 账本现扫 (`~/.wezard/state/rooms/` 461 文件, 只读, 脚本在会话 scratchpad, 未入库): 非入群 duty 1919 条, 开着 24 (task 14 / human 7 / ask 3), 开着 >24h 21 条 / >7d 15 条, 账龄中位数 ≈ 347h, 带 `for` 738, 带 `planId` 248。
- 代码: `web/chat.js` (`stateOfNode` 316 / `planFact` 1830 / 看板 1864~1991 / 统计 1993~ / 泳道 2151) · `shared/duty-board.ts` · `shared/room-view.ts` (`dutyFacts` / `dutySummary`) · `shared/room.ts` (`Duty`) · `shared/room-overdue.ts` · `shared/world.ts` (`WorldFactWizard` / `WorldNode`) · `docs/evolve/rolepage-stats-view.md`。
- 没做: 移动端截图; 真实用户的使用频次 (无埋点, 痛点排序来自读代码与数据形状, 不是用户调研) [推]。
