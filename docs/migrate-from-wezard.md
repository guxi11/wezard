# 从 wezard / agentteam 迁移

corps 是 wezard（中间一度叫 agentteam）改名后的延续线，装上新版即可原地升级，不需要重配。

## 变了什么

| 项 | 旧 | 新 |
| --- | --- | --- |
| npm 包 / 命令 | `wezard` / `agentteam` | `corps-cli` / `corps`（旧命令**已移除**） |
| 状态目录 | `~/.wezard` / `~/.agentteam` | `~/.corps` |
| 环境变量前缀 | `WEZARD_*` / `AGENTTEAM_*` | `CORPS_*`（旧前缀仍读） |
| systemd / launchd 单元 | `wezard` / `agentteam` | `corps` / `corps-svr` |

## 自动完成的

- 首次运行任一 `corps` 命令、启动 daemon、或跑 `scripts/install.sh` 时，旧状态目录自动迁成 `~/.corps` 并留一个软链。
- 装新单元时旧单元会被停用并清掉；手配的 `<unit>.d/` drop-in 不动，只提示。
- 升级前就在跑的成员继续能用，`/new` 或下次 respawn 后换成新名。

## 你要做的

```bash
npm install -g corps-cli
corps update      # 重指 daemon、清理旧注册
```

`corps update` 会顺手卸掉旧的全局包（wezard / agentcorps / squadchat）。之后用 `corps status` 确认各端点已连上。

各版本的具体变化见 [CHANGELOG](https://github.com/guxi11/wezard/blob/corps/CHANGELOG.md)。
