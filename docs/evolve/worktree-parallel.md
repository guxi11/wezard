# 并行 wizard 的 git worktree 隔离 (调研 + 落点)

起因: 多个 wizard 共用同一工作区与 git index, 出过「把别人暂存的 hunk 一起提交」的事故; 现靠临时 index (`GIT_INDEX_FILE`) 手艺规避, 每个 wizard 都要会、会错。admin 671 要求: 编排并行时引导 wizard 用 worktree 隔离, 最后合并。

标记: **[查]** 来自下方来源 · **[测]** 本机实测 · **[推]** 推断。

## 1. 业内做法

| 维度 | Claude Code 官方 | Conductor / Cursor | 取舍 |
|---|---|---|---|
| 隔离粒度 | 一个会话 / 一个 subagent 一个 worktree (`claude --worktree <name>` / subagent frontmatter `isolation: worktree`) [查] | Conductor 一个 workspace = 一个 worktree + 分支, 聊天 / 终端 / diff 挂在上面; Cursor 本地 worktree 是会话级沙箱 [查] | 隔离到「会写文件的执行者」一级; 只读 reviewer 不需要 (官方指南也建议别给只读 agent 开) |
| 位置 / 分支 | `.claude/worktrees/<name>/`, 分支 `worktree-<name>`, 默认从远端默认分支切 (`worktree.baseRef`: `fresh` / `head`) [查] | 各自管理 | 我们: `.claude/worktrees/<slug>` + `wt/<slug>`; **基线要显式写** (HEAD 还是 main) —— 本仓库的活常基于未合的 `v3` |
| 谁合并 | 官方文档没有合并指引, 只讲删除 [查]; 社区指南共识 = 事前按模块 / 文件边界拆活, 避免同文件并行 [查] | Conductor 一 workspace 一 PR, 合并走 PR [查] | wezard 没有 PR 流: **合并是 lead 的活** (它拥有 plan 与验收), 不是 daemon 的 |
| 冲突 | 无自动解 | 无自动解 | 拆活时避免相交 > 事后解; 冲突由 lead 解, 看不懂语义就问原执行者 (只有它知道自己为什么这么改) |
| 清理 | 交互退出: 干净且未命名则自动删, 有改动提示保留 / 删除; `-p` 非交互不清理, 要手动 `git worktree remove`; subagent worktree 干净即删, 否则留到定期清扫 (`cleanupPeriodDays`) [查] | 归档 workspace 时删 | wezard 的执行者是 tmux 常驻 pane, 没有「退出」时机, 所以**清理必须是 lead 合并后的显式步骤**, 否则 worktree 与分支只增不减 |
| 依赖 / 构建产物 | worktree 是干净检出, 不含 gitignored 文件; `.worktreeinclude` (gitignore 语法) 可把 `.env` 等复制过去; 依赖要自己装 [查] | Conductor 有「Files to copy」配置; 社区对 node_modules 软链有分歧: 软链省盘但共享依赖树, 版本冲突会回来 [查] | 见 §3 |

来源: [Claude Code worktrees 文档](https://code.claude.com/docs/en/worktrees) · [Conductor: git worktrees](https://conductor.build/docs/concepts/git-worktrees) · [Conductor: parallel agents](https://conductor.build/docs/concepts/parallel-agents) · [Cursor 论坛: Working with Worktrees](https://forum.cursor.com/t/working-with-worktrees-in-cursor/153472) · [dev.to: 并行 agent 与 worktree 的具体做法](https://dev.to/dublecc/parallel-ai-agent-workflows-with-git-worktrees-the-concrete-pattern-59lp) · [Upsun](https://developer.upsun.com/posts/ai/git-worktrees-for-parallel-ai-coding-agents)。注: 第三方指南对「自动清理」的说法互相矛盾, 以官方文档为准; 没有任何来源给出 node_modules 的实测盘占。

## 2. 本机约束 [测]

- 磁盘: `/` 50G 用 17G, 余 31G。本仓库一份检出 (不含 node_modules) **12MB**, node_modules 94MB, dist 6.8MB —— 盘不是约束。
- 内存才是: 3.7GB / 2 核, 每个 claude pane 热态 300~400MB ([perf-parallel-wizards.md](perf-parallel-wizards.md) §1.2); worktree 里 `npx tsc --noEmit` 峰值 **~500MB / 19s**。所以并行 worktree 执行者同时最多 **2 个**, 且交差即收 (与 admin 2026-11-22「别半分钟连生多个」一致)。
- node_modules 软链主仓的可用: 实测 worktree 里 `ln -s <主仓>/node_modules` 后 `tsc --noEmit` 通过。依赖不变时用软链 (省 94MB 与 `npm ci` 的内存 / CPU 突发); 节点要改 package.json / lock 才在 worktree 里装。

## 3. 落点: 引导, 不强制

**不加 daemon 参数就够用**: `spawn_wizard` 早有 `cwd`, 并且 daemon 已认得 worktree —— `shared/claude-config-path.ts` 把 `.claude/worktrees/**` 当代码树而非配置面 (不弹配置写入卡), `mirror-bridge.ts` 认得 worktree 内的会话迁移 / 漂移。所以 lead 自己 `git worktree add` + `spawn_wizard({cwd})` 今天就能跑通。

已落 (本次提交):
1. **宪章** (`renderCharter`「怎么干活: 编排」一条): 何时用 (多个执行者并行改同一仓库) + 谁合并 (lead 按序) + 红线 (执行者不 push、不碰主工作区); 不用的情形 (只读 / 单执行者 / 改动不相交的小活) 一并写明。机制不进宪章 (宪章只写「何时用」)。
2. **`spawn_wizard.cwd` 描述**: 建 worktree 命令、基线要显式、合并 / 清理步骤、两个坑 (无 node_modules / 内存上限两个并行) 与一条说明 (工作区记忆已折回主仓, 见 §4 ①)。
3. **`delegate` 描述**一句: delegate 不能指定目录, 这种活走 `spawn_wizard`。
4. `.gitignore` 加 `.claude/worktrees/`。
5. 测试 `tests/charter.test.ts` 钉住宪章四个片段。

### 与现有「Git 协作」工作区记忆衔接
- 现有两条 (提交前看 `git diff --cached`、临时 index 手艺、别用 stash) **保留**: 它们是「没用 worktree 的共享工作区」的兜底, 以及 lead 在**主工作区合并时**仍适用。
- 新增一条工作区记忆提议 (`wizard_remember scope=workspace`, 由整理者合并): 并行改同一仓库优先 worktree, 临时 index 只在共享工作区里兜底。
- 一个 worktree 里的执行者读写的是**主仓那份**工作区记忆 (key 经 `workspaceRootOf` 折回主仓, 见 §4 ①, admin 675 已拍板并实现), lead 的 task 不必再复述仓库规矩。

### 宪章变更影响评估 (config_set 式)
宪章随首条消息注入, 运行中的 wizard 看不到新文字。受影响面:
- **已在跑的 wizard** (含当前 lead / 管家): 不会知道 worktree 引导, 直到 `/clear`、压缩、`handoff` 或 pane 死后 `--resume` 重武装 (`armCharter`)。**没有强推机制** —— 本次改的是源码常量不是配置, `config_set` 的「通知受影响者 handoff」不会触发。
- **新生 wizard / `/new` / 备用池认领**: 立即带新宪章。
- 风险低: 新增只是一条引导, 不改任何工具行为、不改既有条目; 旧宪章的 wizard 行为与今天完全一致。想让当前几个编排者立刻生效, 可对它们 `chat_say` 一句 (见回包), 不必全体 handoff。
- 宪章多一条 ≈ 330 字, 每个 wizard 每次冷启动多付这些 token; 已把机制挪进工具描述控制宪章增量。

## 4. 待 admin 拍板 (需改 daemon 行为, 本次未实现)

① **worktree 的工作区记忆折回主仓** —— **已做 (admin 675 拍板)**。此前工作区记忆按 cwd 编码做 key, worktree 里的执行者 (cwd = `<repo>/.claude/worktrees/x`) 读到的是一份空记忆。现在 `daemon/wizard-memory.ts` 的纯函数 `workspaceRootOf(cwd)` 把 worktree 折回主仓, `daemon/index.ts` 的 `memoryCwdOf` 是读 (宪章) / 写 (`wizard_remember scope=workspace`) / 提议收件箱 / 整理者找参考源与通知 的唯一入口, 一处归一就读写一致:
  - 约定位置 `<repo>/.claude/worktrees/<x>[/sub]` → `<repo>[/sub]` (按路径, 目录已被删也折);
  - 任意位置的 git linked worktree: 向上找最近的 `.git` **文件**, 读 `gitdir:` → `<gitdir>/commondir`, 它叫 `.git` 才取其父为主仓根 (不起子进程);
  - 其余原样: 普通目录 / 主仓及其子目录 / 非 worktree 的 `.claude/*` / 不存在的目录 / submodule (无 commondir) / 裸仓 (commondir 不叫 `.git`) / 读不出 —— 绝不抛;
  - 只影响记忆的 key: 会话 cwd、绑定、transcript 目录、`WizardRecord` 里的 workspace 都不动。
  - 测试 `tests/workspace-root.test.ts` (真 git worktree + 手写 fixture)。
  - 遗留: 已经落在 worktree 路径下的老 md / 收件箱不会被迁移, 只是不再被读 (本机核对过, 没有这类文件); 整理者的 cwd 候选里提议带的 cwd 也过 `workspaceRootOf`, 老提议同样折回。

② **`spawn_wizard({worktree:true|{branch,base}})`** (中, 暂不建议): daemon 在 `cwd` 下 `git worktree add .claude/worktrees/<name> -b wt/<name> <base>` 再把 pane 的 cwd 指过去, 并自动软链 node_modules / 复制 `.worktreeinclude`。
  - 好处: 少一步手工、命名与基线统一、失败有一处报错。
  - 代价 / 风险: daemon 要碰用户仓库的 git 状态 (CLAUDE.md「引导而非强制」的反面); 基线、node_modules 策略、非 git 目录、已存在分支、`stop_wizard` 时是否自动删 (有未合并提交时不能删) 全是新决策; spawn 失败路径多一支; 要同步改 `mcp/tools.ts` + `/wizard/clone` handler + 文档 + 测试。
  - 建议: 先靠宪章引导跑一两周, 看 lead 手工建 worktree 的错误率 (命名不一致、忘清理、忘基线) 再决定; 若做, 只做「建」不做「自动删 / 自动合」, 合并清理仍归 lead。

③ **`wizard_roster` / 看门狗对 worktree 的可见性** (小): `git worktree list` 里有 `wt/*` 但名下没有活 wizard 的 → overdue 式提醒 lead 清理 (防遗留)。同样先观察再说。

④ **不建议做**: daemon 自动合并 / 自动解冲突 / 自动派发 —— 违背「daemon 不代替 owner 推进」的既有原则 (plan 章节同理)。
