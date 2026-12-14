# 并行不加速串行链: plan 形状体检 + 编排规则

起因: admin 740 / 742 —— agent 也有「人月神话」: 复杂串行任务靠多开会话 / 分身提不了速。wezard-1 在 740 的答复里给了成因与业界解法, 742 要求落到 wezard 的编排里。
本页 = 现状差距 + 方案 + 取舍。相关: [worktree-parallel.md](worktree-parallel.md) (写集隔离已落的部分) · [perf-parallel-wizards.md](perf-parallel-wizards.md) (本机并行的资源上限: 同时 2 个写执行者)。

## 1. 成因 (为什么加分身不提速)

1. **关键路径决定下限**: 后一步要用前一步的产出, n 个分身也只能一个接一个跑; 多出来的分身只是在等。
2. **交接是净成本**: 每次换手 = 一次 chat_ask/chat_reply 往返 + 接手方重读材料 (白板起步 ~25k ctx, 再加它要读的代码) + 交代里丢掉的隐性上下文。
3. **接口不清的并行 = 冲突**: 两个分身同时改同一组文件 / 各自假设对方的接口, 合并时返工, 比串行还慢。
4. **集成与验收是瓶颈**: 并行产出最后汇到一个人手里合并、跑测试; 没有显式的集成节点和判据 (oracle), 这一步被默默跳过或无限拉长。

## 2. 现状差距

| 方向 | 已有 | 缺口 |
|---|---|---|
| 拆分判断 | 宪章「分身有成本: 少于两三件自己做更快」 | 按**件数**判, 不按**依赖宽度**判: 5 步串行链也是「5 件」, 照样被拆成 5 次接力 |
| 契约先行 | — | plan 节点只有 title / dependsOn / executor, 说不出「这是接口契约节点」, 也没有规则要求并行实现共同依赖一个契约 |
| 写集隔离 | 宪章 worktree 规则 + `spawn_wizard.cwd` 描述 ([worktree-parallel.md](worktree-parallel.md)) | 纯文字; plan 里表达不了节点写哪些文件, 也就查不出两个可并行节点写集相交 |
| 成本可见 | `route_candidates` / `delegate` 给单个候选的唤醒成本 | 一次 fan-out 的总成本 (n 个白板起步 + n 次重读共享材料) 没地方看 |
| 验收瓶颈 | lead 打法里有 reviewer 阶段 | plan 里没有「集成 / 验收」节点的概念, 也不记判据; 并行分支可以没有任何收口 |

plan 是唯一能看到「整件活的依赖图」的地方 (delegate 只看见一件), 而 daemon 至今从不读它的形状。

## 3. 方案: plan 体检 (advisory) + 三处文案

原则不变: **daemon 只数数, 不替模型判断** —— 不拒绝、不派活、不推进 DAG; 体检结果随回包给 owner 看。

### 3.1 plan 节点加三个可选字段 (`shared/plan.ts` `PlanTaskSchema`)
- `kind`: `contract` (接口 / 类型 / schema 先定) · `build` (实现) · `integrate` (合并分支) · `verify` (跑判据验收)。缺 = 不归类。
- `writes`: 这个节点会写的路径 (文件或目录前缀, 允许尾部 `/**`)。
- `oracle`: 判据 —— 证明它做完的命令或标准 (`npm run typecheck`、`npx tsx tests/x.test.ts`)。

### 3.2 体检 `shared/plan-shape.ts` (纯函数)
只看**未完成**节点 (pending / in_progress); 指向已完成节点的依赖视为已满足。
- **形状**: 节点数 · 关键路径长 (层数) · 最宽层宽度 · 当前就绪节点。判定: 最宽 ≤1 = **串行链**; 节点数 / 关键路径 < 1.5 = **窄**; 否则 **宽**。
- **体检项** (每条一行, 有上限):
  1. 串行链 / 窄却分给 ≥2 个 executor → 交接只加成本, 换一个执行者串着做。
  2. 两个可并行节点 `writes` 相交 → 串起来, 或先拆一个 contract 节点把接口定死。
  3. 并行的实现节点没有共同的 `contract` 祖先 → 先定契约再分头做。
  4. 并行分支没有一个 `integrate` / `verify` 节点把它们全部收口 → 补集成 / 验收节点。
  5. `integrate` / `verify` 节点没写 `oracle` → 写上测试 / 类型检查命令。
  6. ≥2 个可并行节点都有 `writes` → 一个节点一个 worktree (`spawn_wizard({cwd})`)。
  7. 未完成节点依赖已取消的节点 → 永远就绪不了。
- **宽时的成本行**: 「并行 N 路白板执行者 ≈ N×25k 起步 ctx, 且各读一遍共享材料 —— 共享材料先读进上下文再 `clone_wizard`」。25k 取 `daemon/route.ts` 的 `FRESH_CTX`, 与 route_candidates 同口径。

### 3.3 接线
`plan_create` / `plan_update` / `plan_get` 的回包多带 `shape` (一行) 与 `warnings` (空则不带); `plan_list` 不带 (保持轻)。`mcp/output.ts` 放行这两个字段。

### 3.4 文案 (宪章 / lead 打法 / 工具描述)
- 宪章「编排」: 把「少于两三件自己做更快」换成「**先判依赖图宽度**」一条 —— 串行链一个执行者做到底; 只有互不依赖、写集不相交的分支才并行, 先契约、后实现、留集成 + 验收 (oracle)。
- lead 打法: 建 plan 时标 `kind` / `writes` / `oracle`, 回包的 `shape` / `warnings` 是体检。
- `delegate` 描述一句: 串行链整件交给一个执行者 (或 lead), 别拆成多次 delegate 接力。`plan_create` / `plan_update` 描述带上三个字段与体检回包。

## 4. 分阶段

| 阶段 | 内容 | 验收 |
|---|---|---|
| P0 | 本设计 | 本页 |
| P1 | 3.1 字段 + 3.2 体检纯函数 + 3.3 接线 + 3.4 文案, 单个执行者串着做 (这件活本身是窄链: 字段 → 体检 → 接线 → 文案, 每步依赖前一步的类型) | `npm run typecheck`; `tests/plan-shape.test.ts` 新增; `tests/charter.test.ts` / 既有 plan 测试通过; CHANGELOG |
| P2 (不做, 留观察) | 见 §5 | — |

## 5. 取舍 / 不做的

- **只提示, 不拦**: 体检永不让 `plan_create` / `plan_update` 失败。依赖宽度是模型对任务的判断, daemon 只能数它画出来的图; 画错了图, 拦也拦不对。
- **不从任务文本猜宽度**: `delegate` 只看见一件活的一段话, 用正则猜「这是串行链」误判率太高 (route.ts 的 `COMPLEX_RE` 自动升档就是前车之鉴); 宽度只在 plan 里有图时算。delegate 侧只加一句描述。
- **delegate dryRun 不加 fan-out 成本**: 一次 delegate 只派一件, 总成本只有 plan 层看得到; 成本行放在 plan 体检里。
- **写集相交只比路径前缀**: 不展开 glob, 不读 git; `src/a/**` 与 `src/a/b.ts` 算相交, `*.ts` 这类无前缀的 glob 当作整个仓库。宁可多报。
- **字段不强制**: 老 plan / 不标字段的 plan 照常工作, 只是对应体检项不触发 (缺 `writes` 不报相交, 缺 `kind` 不报契约 / 收口)。
- **回滚风险**: `PlanTaskSchema` 是 strict 的; 写过新字段的 journal 被**旧版本** daemon 读会解析失败 → plans 503 (fail closed, 不丢数据)。回滚时要先把新字段从 journal 里去掉或同时回滚 plan 数据。
- **宪章生效面**: 宪章是源码常量, 改了不触发 `config_set` 的 handoff 通知; 在跑的 wizard 要等 `/clear` / 压缩 / handoff / respawn 重武装才看到。改动只是引导, 旧宪章的 wizard 行为不变。工具描述与回包体检对所有 wizard 立刻生效 (reload 后)。
- **rolepage 不画新字段**: plan DAG 视图暂不显示 kind / writes / oracle; 等字段在实际 plan 里用起来再说。
