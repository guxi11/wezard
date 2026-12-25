# Changelog

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### Added
- **[草稿 · 进行中] agentteam: 可替换接入层 (飞书 / Slack / 企微) + room 实现解耦 (admin 消息 837)** — 阶段 1 (只读调研 + 设计) 产出 `docs/evolve/agentteam-transport.md`: 企微耦合点按「必须抽象 / 留在企微适配器 / 已中立」分类 (SDK 只在 `daemon/` 13 个文件, 事实上的接入缝是 `WSClient` 本身, 微信 / 频道 / 出站记账都在原地 monkey-patch 它); 中立 `Transport` 契约 (能力声明 `caps`、可序列化 `ReplyHandle` 取代持久化企微帧、中立 `Card` / `CardAction`、归一化入站 `HumanLine`); room 种类改成语义 `kind` (group / direct / thread / container / me / dm / adhoc) × `transport` 两字段, 企微旧 room id 不迁移 (隐式归 wecom), 新传输带命名空间前缀; 阶段 2 拆成 contract → wecom → cut-{room,cards,bridge} 关键路径 + 飞书 / Slack / 微信 / rolepage 并行节点; 改名 agentteam 最后做 (`~/.wezard` → `~/.agentteam` 原子迁移留软链, 数据标识读两种写新的)。待 admin 过目后进阶段 2, 未改代码。

## [0.1.0] - 2026-12-25

### Added
- **`approval.skipAll.keepCardPatterns`: skip_all 下命中的命令仍出审批卡 (admin 7aeb85fc.918 「force push 等 danger 操作 skip_all 也要给我发卡」)** — 新配置 (`gate: card`, 热生效): Bash 命令原文的正则数组, `mode=skip_all` 时命中者当 danger 走同一条出卡链路 (单次确认、无「⏱全过 / 总是」、不进合流 / 窗口 / 缓存, approvers 点击校验照旧, 不吃 `danger.allowPatterns`, `denyRules` 仍先拒); hook 路径 (`approval.ts`) 与 CodeBuddy 原生框 (`picker-policy.ts`, 含「解不出结构」的正文) 都遵守; `releaseForSkipAll` 不放行这类已挂着的卡 (`PendingMeta.hardCard`)。**默认** = git 强推 (`--force*` / `-f` / `+refspec`) 与删远程分支 (`--delete` / `-d`), 普通 push 不在内, 写 `[]` = 全放; 默认值放 `shared/config.ts` (`KEEP_CARD_FORCE_PUSH` / `KEEP_CARD_DELETE_REMOTE`, 每条 JSON ≤120 字符以便 lisct 的 push 门经 `/config/get` 逐字读回)。判定 `danger.ts` `keepCardOf`。
  - 测试: `tests/skip-all-keepcard.test.ts` (新: 默认值与长度、11 条命中 / 8 条不命中的纯判定、picker 路径、`/approve` 命中发卡并挂起 / 点允许放行 / 点拒绝 deny / 不命中 skip_all 放行 / allowPatterns 不豁免 / `[]` 与自定义清单热生效 / danger 档挂起的强推卡在切 skip_all 时不被放行); `tests/skip-all-release.test.ts` 与 `tests/picker-policy.test.ts` 的 skip_all 用例改用非强推的危险样例并补默认断言。文档 `审批配置.md`「skip_all 的边界」。

### Changed
- **`wezard update` / `uninstall` 跟上 npm 包名 `corps-cli`, 并迁走旧全局包** — `cli/wezard.sh update` 的 `npm view` / `npm root -g` 下的目录 / `npm i -g` / 各条提示全部改为 `corps-cli` (命令名 `agentteam` / `wezard*`、状态目录、插件与 marketplace 名 `wezard@wezard-local` 不变); `uninstall` 末尾提示、重装提示、帮助行同步。机器上全局装的还是旧包 `wezard` (或占位包 `agentcorps` / `squadchat`) 时, 它们与 corps-cli 提供同名 bin, 直接 `npm i -g corps-cli` 会 `EEXIST`: 现在「已是最新」只按 corps-cli 的全局目录判, 有旧包 (哪怕 corps-cli 已最新) 一律算需要更新, 并**先 `npm uninstall -g` 旧包 (有 corps-cli 则一并卸, 让重装重建 bin 链), 再 `npm i -g corps-cli@<ver>`**, 不用 `--force` —— 实测先 `--force` 装新包、再卸旧包会把新包的 `agentteam` / `wezard` bin 链一并删掉。update 本身可能就跑在旧包目录里的脚本上: bash 已把整段 `case` 解析进内存、被 unlink 的文件靠已打开的 fd 照读, 之后只 `exec` 新副本的 `__update-finish`; 装新包失败则尽力把原先那个包装回去并退出非 0。`__update-finish` 认得 daemon 的 unit / plist 仍指向 `…/node_modules/{wezard,agentcorps,squadchat}`, 打印专门提示并 repoint 到新目录 (这类路径不再可能被误判成 dev 检出); 若 Claude 的 `wezard-local` marketplace (目录源, 绝对路径) 仍指向旧包目录, 打印重新注册的命令 (只提示不自动改)。`scripts/postinstall.sh` / `install.sh` / `uninstall.sh` 不含包名或全局目录名依赖, 未改。
  - 测试: `tests/update-pkg-migrate.test.ts` (新: 假 `npm` 放进 PATH 驱动真的 `wezard.sh update`, 断言 npm 调用及顺序 —— 只装旧 `wezard` / 已是最新 corps-cli / 旧版 corps-cli, 另含脚本跑在被卸的旧包目录里、装新包失败回装、corps-cli 旁残留旧包、`__update-finish` 认旧目录)。

[Unreleased]: https://github.com/guxi11/wezard/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/guxi11/wezard/releases/tag/v0.1.0
