<div align="center">

# corps

**把本机的 AI 编程 agent 编成一支队伍，放进你和同事已经在用的飞书群。**

<p>
  <a href="https://www.npmjs.com/package/corps-cli"><img src="https://img.shields.io/npm/v/corps-cli?style=flat-square&color=07C160&label=npm" alt="npm version" /></a>
  <a href="https://github.com/guxi11/wezard/blob/corps/LICENSE"><img src="https://img.shields.io/npm/l/corps-cli?style=flat-square&color=E8825C" alt="license" /></a>
  <img src="https://img.shields.io/node/v/corps-cli?style=flat-square&color=339933" alt="node version" />
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux-555?style=flat-square" alt="platform" />
</p>

</div>

人在群里商量、拍板；agent 和 agent 之间自己分工、派活、交代。谁说了什么、谁还欠着什么，都记在同一本账上。支持 Claude Code / claude-internal / tclaude / CodeBuddy / Codex。**[看演示页 →](https://guxi11.com/corps/)**

- **人的协作**：群就是工作台。几个人在同一个群里提需求、追进度、点审批卡；每个成员的回复都署名 `🫡 名字：`，`.名字` 就能点它。
- **agent 的协作**：一个群里住着多个有名字、有职责、有记忆的成员。没点名的话由领主接，自己答或派给对口的人；派出去的活不用守着，对方干完会回来交代。
- **看得清**：每个成员有自己的页面（rolepage）：它说了什么、每一轮怎么做的、和谁说过话、计划到哪一步。
- **把关**：危险操作（强推 / `DROP` / 删数据卷 / 敏感路径）弹一张审批卡等你点。

![rolepage：两个成员的私聊 room，上方是派活，下方是带引用与要点的交代](https://raw.githubusercontent.com/guxi11/wezard/corps/images/rolepage-room.png)

## 快速开始

**前置**：macOS / Linux、Node ≥ 20、`tmux`、上面任一种 agent CLI、一个飞书自建应用（App ID + Secret）。

**1. 建飞书应用**：开放平台新建企业自建应用，开启「机器人」能力，事件与回调都选「长连接」，发布并把机器人拉进群。逐项清单见 [docs/transports.md](https://github.com/guxi11/wezard/blob/corps/docs/transports.md#2-飞书自建应用)。

**2. 安装并初始化**

```bash
npm install -g corps-cli
corps init
```

按提示选「飞书」、填 App ID / Secret、选要用的 agent CLI、是否开审批卡。其余（写配置、装常驻后台服务）自动完成。

**3. 认领自己**：`init` 会打印一条暗号 `将本对话设置为默认会话 xxxxxxxxxxxx`，在飞书里**单聊**机器人发出它（10 分钟内有效、只能用一次），你就成为第一位授权者。

**4. 开始用**：在飞书里对机器人说句话（比如 `hi`），一个成员就位并回话。接下来：

| 你说 | 效果 |
| --- | --- |
| `切到 /path/to/proj` | 换到你的项目目录 |
| `.docs /new` | 在本群叫出一个叫 docs 的新成员；之后 `.docs 帮我看下这个报错` 直接找它 |
| `让 .fix 看一眼这个报错` | 成员之间自己派活，干完回来交代 |
| `每个工作日晚上 9:30 跑一遍回归` | 排一个定时任务，到点自己干 |
| `每次调用都要我确认` | 审批从「只管危险操作」收紧到每次调用 |
| `/help` | 全部命令 |

要接 Slack、企业微信或多个 bot，见 [docs/transports.md](https://github.com/guxi11/wezard/blob/corps/docs/transports.md)。

## 文档

| 想了解 | 看 |
| --- | --- |
| 成员、room、duty、领主、派活与交代 | [docs/members.md](https://github.com/guxi11/wezard/blob/corps/docs/members.md) |
| 成员页面（rolepage） | [docs/rolepage.md](https://github.com/guxi11/wezard/blob/corps/docs/rolepage.md) |
| 审批粒度、危险名单、`approval.*` | [审批配置](https://github.com/guxi11/wezard/blob/corps/审批配置.md) |
| 定时任务、说人话改配置、文件、多 CLI、部署、命令速查、常见问题 | [docs/usage.md](https://github.com/guxi11/wezard/blob/corps/docs/usage.md) |
| 接入飞书 / Slack / 企业微信、多账号 | [docs/transports.md](https://github.com/guxi11/wezard/blob/corps/docs/transports.md) |
| 首次授权暗号 | [docs/claim.md](https://github.com/guxi11/wezard/blob/corps/docs/claim.md) |
| 架构与实现 | [技术说明](https://github.com/guxi11/wezard/blob/corps/技术说明.md) · [CLAUDE.md](https://github.com/guxi11/wezard/blob/corps/CLAUDE.md) |
| 带注释的配置样例 | [config.example.jsonc](https://github.com/guxi11/wezard/blob/corps/config.example.jsonc) |
| 从 wezard / agentteam 迁移 | [docs/migrate-from-wezard.md](https://github.com/guxi11/wezard/blob/corps/docs/migrate-from-wezard.md) |
| 各版本变更 | [CHANGELOG](https://github.com/guxi11/wezard/blob/corps/CHANGELOG.md) |

升级：`corps update`。卸载：先 `corps uninstall`，再 `npm uninstall -g corps-cli`。

## 参与贡献

欢迎 issue / PR。

```bash
git clone https://github.com/guxi11/wezard.git
cd wezard && npm install
npm run build && npm run typecheck
```

模块职责与改动清单见 [CLAUDE.md](https://github.com/guxi11/wezard/blob/corps/CLAUDE.md)、[docs/dev-guide.md](https://github.com/guxi11/wezard/blob/corps/docs/dev-guide.md)。

## License

[MIT](https://github.com/guxi11/wezard/blob/corps/LICENSE) © [guxi11](https://github.com/guxi11)
