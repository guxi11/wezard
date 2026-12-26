# 接入平台与多账号

corps 的主入口是飞书。Slack、企业微信、个人微信是可选的其他入口：同一套成员、room、审批和 rolepage，只是人换一个地方说话。同一个平台（飞书 / Slack / 企业微信）还能挂多个 bot，每个 bot 一个**命名账号**。

> **配置方式**：`corps init` 先让你选端点（企业微信 / 飞书 / 微信 / Slack，多选），飞书 / Slack 还能再加命名账号；脚本 / 容器里用非交互的 `corps init --endpoint …`（见下文「非交互配置」）。下面是它写出的配置形状，也可以照着手写。

先看总览，再按平台往下读：

| 平台 | 怎么接 | 能接几个 | 配置节 |
|---|---|---|---|
| 企业微信 | `corps init`（填 `botId` + `secret`） | 默认 bot 1 个 + 任意个命名账号（`kind:"wecom"`，见下文「企业微信的第二个及更多 bot」）。命名账号只支持私聊和普通群 | 默认 `bot`；命名 `transports.accounts.<名>` |
| 飞书 | `corps init` 选「飞书」（或手写 `transports.feishu` / `transports.accounts.<名>`） | 多个（每个 bot 一个账号） | `transports` |
| Slack | `corps init` 选「Slack」（或手写 `transports.slack` / `transports.accounts.<名>`） | 多个 | `transports` |
| 个人微信（ClawBot） | `weixin.enabled: true` + 聊天里 `/wx bind` 扫码 | 一份配置；多个微信号靠多次 `/wx bind`，上限 `weixin.maxAccounts`（缺省 8，范围 1–64） | `weixin` |

**企微 `bot` 可以省**：只接飞书 / Slack 时 `bot.botId` / `bot.secret` 不用写（缺省为空 = 不接企业微信，daemon 不建企微长连接，别的端点照常起；`corps status` 里 `wecom` 显示「未配置」）。

---

## 1. 通用步骤（飞书 / Slack）

1. **在平台侧建应用**，拿到凭据：飞书见[第 2 节](#2-飞书自建应用)，Slack 见[第 3 节](#3-slack-应用)。
2. **写配置**：不含密钥的部分进 `~/.corps/config.jsonc`，凭据进 `~/.corps/secrets.json`（见[第 4 节](#4-配置与凭据)）。
3. **`corps reload`**。`transports` 不是热配置，`config_set` / `config_get` 也看不到、改不了它（整节对成员隐藏），只能手改文件再 reload。reload 后用 `corps logs` 找 `transport lifecycle`：`state=up` 是连上了，`state=fatal` 带原因（凭据错、飞书没开机器人能力、`appId` 形状不对等）。**一个平台起不来只记 fatal，不拖垮别的平台**。
4. **放行人**：在新平台里给机器人发 `/id`（免准入），它回当前聊天和你自己的 id；把要放行的 id 写进 `wrc.allowFrom`。没放行的人说话，机器人会回「未授权」并附上同样的 id，照抄即可。
   - 名单还空着时也可以用**首次授权暗号**：每个接入层（含命名账号）各有一条一次性暗号，名单为空时首次启动随机生成写进 `secrets.json`（键 `claim.phrases.<实例键>`，如 `feishu` / `feishu#sales`），在该平台**单聊**机器人发出它的人进该实例的 `allowFrom`。「第一个来的人自动放行」默认关，命名账号永不自动认领，群里发暗号无效。规则见 [docs/claim.md](claim.md)。
5. **审批人**：`approval.approvers` 既是审批卡的去处（第一项），也是「谁点了才算数」的名单。多 bot 时见[第 5 节](#5-多账号命名账号)。

---

## 2. 飞书自建应用

用的是**企业自建应用**，走**长连接**接收事件，**不需要公网地址、不需要填请求网址**。国际版 Lark 同理，配置里写 `"domain": "lark"`。

下面的清单从适配器实际订阅的事件和调用的接口推出（`daemon/transport/feishu/`）。**权限的具体名称我没有逐个核对飞书开放平台**：这里只写「要能做什么」，在后台「权限管理」里按功能搜索申请；少了哪项，以飞书开放平台的提示为准。

**① 建应用，开机器人能力**

- 开放平台新建企业自建应用，记下 **App ID**（形如 `cli_` + 16 位十六进制）和 **App Secret**。
- 「添加应用能力」里开启**机器人**。没开的话启动会失败：适配器启动时调 `GET /open-apis/bot/v3/info`，拿不到机器人的 `open_id` 就判 fatal，不重试。

**② 事件与回调：两处都选「长连接」**

| 订阅 | 用途 |
|---|---|
| 事件 `im.message.receive_v1`（接收消息） | 人在单聊 / 群 / 话题里说话 |
| 回调 `card.action.trigger`（卡片回传交互） | 点审批卡、提问卡上的按钮 |

两项都要**使用长连接接收**。卡片回调必须在 3 秒内应答，适配器自己限在 2 秒内把新卡片当响应返回。`Encrypt Key` / `Verification Token` 长连接模式可以不填。

**③ 权限：按功能申请**

| 适配器做的事 | 调用的接口 | 需要的权限 |
|---|---|---|
| 收消息（文本、富文本、图片、文件、语音、视频） | 事件 `im.message.receive_v1` | 接收消息类权限 |
| 发消息、回复、话题里回复、更新占位卡片、撤回占位卡片 | `im.message.create` / `reply` / `patch` / `delete` | 以应用身份发送、更新、撤回消息类权限 |
| 发图片 / 文件（图 ≤10MB，文件 ≤30MB） | `im.image.create` / `im.file.create` | 上传图片、上传文件类权限 |
| 下载人发来的图片 / 文件 | `im.messageResource.get` | 获取消息中资源文件类权限 |
| 拉群 / 话题的历史（`read_channel`、话题 room 的上下文） | `im.message.list` / `im.message.get` | 读取历史消息类权限 |
| 判断是不是话题群 | `im.chat.get` | 读取群信息类权限 |
| 把 `open_id` 显示成人名 | `contact.user.get` | 读取通讯录用户信息类权限；**可选**，没有就退回显示 id |

> 群里**没有 @ 机器人**的话要不要收到，取决于飞书的权限（有一项是接收群内全部消息）。只开「接收 @ 机器人的消息」时，没点名的人话到不了 corps。这一点我没有在真机上核对，需要时以飞书开放平台的提示为准。

**④ 发布**

- 创建版本并发布（企业内通常要管理员审批），可用范围里包含要用机器人的人。
- 把机器人拉进要用的群，或直接和它单聊。

**飞书里的行为**

- 单聊里每句话都当成对机器人说的；群里要 `@` 机器人才算点名。
- 「处理中」占位是一张卡片，答复来了再覆盖；超过 30 分钟没答复会收掉，不让它一直转圈。
- 话题群：每个话题一个 room（`feishu:thread:<群>/<根消息>`），话题群本身只绑一个领主。**这条新路径只有假 client 的自动化测试，没有真机验证记录**。
- 收到不认识的消息类型会回一行「[飞书 xxx 消息, 暂不支持解析]」，不会悄悄吞掉。

---

## 3. Slack 应用

走 **Socket Mode**：事件和按钮点击都经 WebSocket 送达，**不需要公网地址、不需要填 Request URL**。

> 这份清单来自开发时对 Slack 官方文档的整理，**没有联网逐项核对**；Slack 后台提示缺权限时，以提示为准。适配器实际调用的接口：`auth.test`、`chat.postMessage`、`chat.update`、`conversations.open`、`files.info`、`users.info`，上传走 SDK 的 `filesUploadV2`；监听 `message`、`app_mention`、`interactive` 三类 Socket 事件。

1. **Socket Mode**：Settings → Socket Mode → Enable。
2. **App-Level Token**：Basic Information → App-Level Tokens → 生成，scope 选 `connections:write`，得到 `xapp-…`。
3. **Bot Token Scopes**（OAuth & Permissions）：`chat:write` · `app_mentions:read` · `channels:history` · `groups:history` · `im:history` · `mpim:history` · `im:write` · `files:read` · `files:write` · `users:read`。
4. **Event Subscriptions** → Subscribe to bot events：`app_mention` · `message.channels` · `message.groups` · `message.im` · `message.mpim`（Socket Mode 下不用填 Request URL）。只订 `app_mention` 也能跑，但群里没 `@` 的话就收不到。
5. **Interactivity & Shortcuts**：打开（审批卡 / 提问卡的按钮靠它）。
6. **App Home**：打开 Messages Tab，勾「Allow users to send Slash commands and messages from the messages tab」，否则单聊里发不了话。
7. 安装到工作区，得到 `xoxb-…`（Bot User OAuth Token）；在要用的频道里 `/invite @机器人`。

**Slack 里的行为**

- 「处理中」是一条「⏳」消息，答复来了用 `chat.update` 覆盖。
- 人在任意频道消息下点「回复」开的话题，会落成一个话题 room。
- 机器人没进的频道，要到真发送时才知道发不出（`not_in_channel`）。
- 没有 `search.messages`（需要 user token），所以不支持按关键词搜频道历史。

---

## 4. 配置与凭据

**原则**：`config.jsonc` 不放密钥，可以进 dotfiles 仓库；凭据放 `~/.corps/secrets.json`（建议 `chmod 600`）。两份文件按键**深合并**：对象逐键递归合并、数组整体替换、空串 `""` 被忽略——所以凭据写在哪个文件里都能生效，拆开写只是为了不泄密。

**`~/.corps/config.jsonc`**（默认账号）：

```jsonc
// ~/.corps/config.jsonc
{
  "transports": {
    "feishu": { "domain": "feishu" },   // 国际版写 "lark"
    "slack": { "botName": "" }          // 留空 = 按 auth.test 取到的 bot user id 判断 @
  },
  "weixin": { "enabled": true },        // 可选；放权项，用 config_set 会推确认卡
  "wrc": { "allowFrom": ["user:<企微userid>", "feishu:<open_id>", "slack:<U…>"] }
}
```

**`~/.corps/secrets.json`**：

```jsonc
// ~/.corps/secrets.json
{
  "bot": { "botId": "<WECOM_BOT_ID>", "secret": "<WECOM_SECRET>" },
  "transports": {
    "feishu": { "appId": "cli_0123456789abcdef", "appSecret": "<FEISHU_APP_SECRET>" },
    "slack": { "botToken": "xoxb-…", "appToken": "xapp-…" }
  }
}
```

字段一览：

| 键 | 必填 | 说明 |
|---|---|---|
| `transports.feishu.appId` / `appSecret` | 是 | `appId` 必须匹配 `^cli_[0-9a-fA-F]{16}$`。配置校验只要求非空，**形状不对到适配器启动时才报**（fatal，其他平台照常） |
| `transports.feishu.domain` | 否 | `feishu`（缺省，国内版）或 `lark`（国际版） |
| `transports.feishu.botName` | 否 | 群里被 `@` 时的显示名；空 = 按事件里的 mention 判 |
| `transports.feishu.encryptKey` / `verificationToken` | 否 | 长连接模式可不填 |
| `transports.slack.botToken` / `appToken` | 是 | `xoxb-…` / `xapp-…`（Socket Mode 用） |
| `transports.slack.signingSecret` / `botName` | 否 | Socket Mode 可不填 |
| `transports.<feishu\|slack>.approvers` / `allowFrom` | 否 | 本实例的审批人 / 额外放行名单，见[第 5 节](#5-多账号命名账号) |
| `weixin.enabled` | 否 | 缺省 `false`；放权项（`config_set` 推确认卡） |

**凭据缺项**会让整份配置校验失败，报错带路径（例如 `transports.feishu.appId: Required`）。

可直接复制的带注释版本在仓库的 [config.example.jsonc](../config.example.jsonc)（`transports` / `weixin` 两块）。

---

## 5. 多账号（命名账号）

同一平台要挂**第二个及以后的 bot**，用 `transports.accounts.<名>`。只用命名账号、不写 `transports.feishu` / `slack` 也可以。

```jsonc
// ~/.corps/config.jsonc
{
  "transports": {
    "accounts": {
      "sales": {
        "kind": "feishu",
        "allowFrom": ["feishu@sales:<open_id>"],
        "approvers": ["feishu@sales:<open_id>"]
      },
      "ops": { "kind": "slack" }
    }
  }
}
```

```jsonc
// ~/.corps/secrets.json
{
  "transports": {
    "accounts": {
      "sales": { "appId": "cli_0123456789abcdef", "appSecret": "<FEISHU_APP_SECRET>" },
      "ops": { "botToken": "xoxb-…", "appToken": "xapp-…" }
    }
  }
}
```

**账号名**：`^[a-z][a-z0-9_-]{0,19}$`——小写字母开头、只含小写字母 / 数字 / `_` / `-`、至多 20 个字符，**不能叫 `default`**。不合法就是配置校验失败。`kind` 只认 `feishu` / `slack` / `wecom`；写在 `config.jsonc` 里能一眼看出有哪些账号（写进 `secrets.json` 也能合并出来，但 `config_get` 看不到）。

**id 前缀**：默认账号的 id 与老版本**一字不变**（`feishu:…`），命名账号带账号段：

| | 默认账号 | 命名账号 `sales` |
|---|---|---|
| 群 | `feishu:chat:oc_x` | `feishu@sales:chat:oc_x` |
| 话题 | `feishu:thread:oc_x/om_y` | `feishu@sales:thread:oc_x/om_y` |
| 单聊 | `feishu:user:ou_x` | `feishu@sales:user:ou_x` |
| 人 | `feishu:ou_x` | `feishu@sales:ou_x` |

Slack 同形：`slack:chat:<C…>` / `slack:user:<U…>` / `slack:thread:<C…>/<ts>`，命名账号换成 `slack@<账号>:`。显式写 `feishu@default:` 是**非法**的——默认账号只有一种写法。

**准入与审批人，每个账号各写各的**

- **准入** = 全局 `wrc.allowFrom` ∪ 该账号的 `allowFrom`。
- **点卡名单** = 该账号的 `approvers`；**没写这个键**就回落全局 `approval.approvers`；**写 `[]`** = 该账号不限。
- 飞书的 `open_id` 是**应用级**的：同一个人在两个飞书应用下 `open_id` 不同。所以全局名单里的 `feishu:ou_x` **不会**放行 `feishu@sales:ou_x`，每个账号的名单里都要写带自己前缀的 id。
- 症状对照：命名账号里的人说话总被回「未授权」，而老名单里明明有他 → 十有八九是名单里写的是默认账号前缀的 id。在那个账号的机器人里发 `/id`，把它回的 id 原样抄进该账号的 `allowFrom`。

**`chatPolicy` 的键带账号前缀原样写**：

```jsonc
"chatPolicy": {
  "feishu:chat:oc_AAA": { "steward": "<领主名>" },        // 默认账号的这个群
  "feishu@sales:chat:oc_AAA": { "steward": "<领主名>" },  // sales 账号里的「同一个群」——是另一个键
  "feishu@sales:user:ou_BBB": { "steward": "<领主名>" }   // sales 账号下的单聊
}
```

可用的领主名，向成员询问即可（让它查领主目录）。飞书话题群的话题不走 `chatPolicy`，领主落在 `wrc.channel.steward.<群>`；对成员说「把这个话题绑给 xxx」，它用 `config_set chatPolicy.<话题 room 全 id>.steward` 时 daemon 会自动改写过去。

**同一个群被两个 bot 同时加入：先到先得**。账本里最早建立的那个 bot 成为这个群的主人；另一个 bot 收到该群的人话会丢弃（不落账本、不唤醒成员），并在该群发一次「本群已由 bot X 接待，这个 bot 在本群不会回应」（只对已准入的人发，不会被陌生人刷屏）。单聊不冲突——同一个人私聊两个 bot 是两个不同的 room。

**故障隔离**：每个账号是独立的传输，一个起不来只记 `fatal`，不影响其他账号。审批卡的句柄和点击都带账号，改卡、回话走原来那个 bot。**例外**：**默认**企微 bot 断线重连用尽 / 认证失败后是整个 daemon 退出（由 launchd / systemd 拉起），飞书和 Slack 随之重启；**命名**企微 bot 不在此列——它认证失败只摘它自己（日志 `wecom account detached (fatal)`），daemon 与别的 bot 照常。

### 企业微信的第二个及更多 bot

默认 bot（顶层 `bot`，`bot.botId` / `bot.secret`）的 id、行为、注册键一字不变；再接的 bot 是 `transports.accounts.<名>` 里 `kind:"wecom"` 的命名账号，各自一条独立长连接 + 一个适配器实例：

```jsonc
// ~/.corps/config.jsonc
{ "transports": { "accounts": { "b2": { "kind": "wecom", "allowFrom": ["wecom@b2:<企微userid>"], "approvers": ["wecom@b2:<企微userid>"] } } } }
// ~/.corps/secrets.json
{ "transports": { "accounts": { "b2": { "botId": "<botId>", "secret": "<secret>" } } } }
```

| | 默认 bot | 命名 bot `b2` |
|---|---|---|
| 群 | `chat:wr…` | `wecom@b2:chat:wr…` |
| 单聊 | `user:<userid>` | `wecom@b2:user:<userid>` |
| 人（allowFrom / approvers） | `user:<userid>`（全局名单） | `wecom@b2:<userid>`（准入 = 全局 ∪ 该账号 `allowFrom`；点卡 = 该账号 `approvers`，**没写这个键**才回落全局） |
| 注册键 / 暗号键 | `wecom` | `wecom#b2` |
| 频道 / 话题帖 | 支持 | **不支持** |

- **暗号认领**：每个命名 bot 各一条一次性暗号 `claim.phrases.wecom#b2`（名单为空时首次启动随机生成写进 `secrets.json`），在**该 bot 的单聊**里发；认领人写进 `transports.accounts.b2.allowFrom` 与该账号的 `defaultChat`，不动全局 `allowFrom`；**全局 `defaultChat` 为空时**也会被顺手写成这位首个认领人的私聊（与飞书 / Slack 一致，别处没有更具体去向时有处可去），不为空则不动。命名账号永不自动认领。
- **同一个人私聊两个 bot = 两个 room**（`user:alice` 与 `wecom@b2:user:alice`），成员仍是同一个团队。
- **同群先到先得**：企微 chatid 是企业级的，两个 bot 在同一个群里看到同一个 chatid；账本里最早建立该群 room 的 bot 是主人，另一个（含默认 bot）丢弃该群人话并提示一次。只配了默认 bot 时没有这个检查。
- **`approvers` 点击名单 / 审批卡**与飞书命名账号同口径；改卡必须由推卡的那个 bot 的连接做（5 秒窗口内，点击句柄带 `account`）。**名单怎么写**：点击人是 `wecom@b2:<userid>`，所以名单项写 `wecom@b2:<userid>`（`wecom@b2:user:<userid>` 也认，等价）；全局 `approval.approvers` 里的裸 `alice` / `user:alice` 是默认 bot 的人，**永远对不上** `wecom@b2:alice`。因此 b2 上要有人能点卡，就在 `transports.accounts.b2.approvers` 里写带前缀的 id（不写这个键 = 回落全局名单，全局名单若只有裸 id，b2 上谁点都会被拒；写 `[]` = b2 不限）。暗号认领只写 `allowFrom` / `defaultChat`，不写 `approvers`。
- 起不来 / 认证失败只摘该实例；切网时每个 bot 的连接各自重建。

---

## 6. 已知限制

- **命名企微 bot 的范围**：只支持私聊和普通群。**没有频道 / 话题帖**（`caps.threads=false`，频道只属于默认 bot）、**没有微信**；**不装企微的补丁栈**（频道出站 / `installResponseTracker` / `weixin-port` 是按默认 client 装的），footer / 空消息 gate / 分页 / 记最后一条由 registry 的出站中间件统一覆盖，入站走 registry sink → 翻成同形帧 → 同一套 gate / route（回话经 `registry.send`，**非流式**：占位气泡由 daemon 持句柄收口，不是默认 bot 那种逐步更新的流）。
- **`botId` 全局唯一**：同一个企微 bot 在两处连接，服务端会踢掉旧连接且 SDK 被踢后不再重连。命名账号的 `botId` 与默认 bot 或另一个命名账号重复时，**该命名账号启动时被拒**（`corps logs` 里 `wecom account rejected`），不会拖垮别的；`corps init` 也会当场拒。
- **多 daemon 共用同一个 bot 会互相踢**：每个命名 bot 只能由一个 daemon 连接。
- **命名企微的媒体上限沿用企微 aibot 的校验**（`planMedia`，`send_file` 预检就按它，超限当场拒），文件经该 bot 自己的连接上传。
- **被摘的命名 bot（认证失败 / 被踢 / 已停）**：出站立即失败（`account_detached`，不重试、不等连接），切网不再替它重连，它在同群里让出主人位（只数还活着的实例的 room，别的 bot 照常接待并重新落主）。配置里删掉的账号同理。
- **定时任务的「预告」不会发给命名企微的目标**：`tasks.ts` 的 announce 仍直连默认 client，命名账号的 target 会被拒（日志里 `deliverToChat refused`），任务本身照常触发。与飞书同属补丁栈遗留。
- **个人微信只有一份全局配置**。要多个微信号，对不同的号各发一次 `/wx bind`，上限 `weixin.maxAccounts`。
- **没有会话的审批请求不按实例 `approvers` 走**：没有镜像到任何聊天的审批请求，卡发到**全局** `approval.approvers[0]`，没配就发 `defaultChat`——哪怕这个请求来自某个命名账号。此时账号自己的 `approvers` 只管「谁点了算数」，不管卡发去哪。有镜像会话的审批卡发到该会话所在的 room（我只从代码上推出这一点，没有逐账号实测）。
- **换群主人要人工处理账本**：「先到先得」的归属固定在账本里，想把一个群从 bot A 换给 bot B，没有命令，要手工处理 room 账本。首句并发时的临时占位只在进程内，重启后以账本为准。
- **成员能不能同时服务不同账号的 room 没有验证**：成员名字全局唯一，各账号的 room 是不同的 room；同一个成员被拉进两个账号的 room 是否可行，不要依赖。
- **多账号路径目前只有假 client 的自动化测试**（`multi-account-*`、`transport-feishu-account`、`transport-slack-account` 等），**没有真机验证记录**；飞书话题群的新路径同样没真机测过。
- **「飞书·sales」这类带账号名的显示文案**：界面里账号名怎么显示没有核实，以实际界面为准。
- `corps init` 会校验它写下的账号名 / 飞书 appId / 带前缀的名单，但不会检查你手写的 `transports`；写错了看 `corps logs` 里的 `transport lifecycle`，或 `corps status` 的各端点连接状态。

---

## 非交互配置（脚本 / 容器）

每次配一个端点，只写配置（写完 `corps reload`），已配置的凭据不会被覆盖（除非加 `--overwrite`）。secret **只认环境变量**，命令行不收（会进 shell 历史）：

| 端点 | 参数 | 环境变量 |
|---|---|---|
| `--endpoint wecom` | `--bot-id`、`[--account <名>]`、`[--allow-from a,b]`、`[--approvers a,b]`（后三项只对命名账号） | `CORPS_WECOM_BOT_ID`（可代替 `--bot-id`）、`CORPS_WECOM_SECRET` |
| `--endpoint feishu` | `--app-id`、`[--domain feishu\|lark]`、`[--account <名>]`、`[--allow-from a,b]`、`[--approvers a,b]` | `CORPS_FEISHU_APP_ID`（可代替 `--app-id`）、`CORPS_FEISHU_APP_SECRET` |
| `--endpoint slack` | `[--account <名>]`、`[--allow-from]`、`[--approvers]` | `CORPS_SLACK_BOT_TOKEN`、`CORPS_SLACK_APP_TOKEN` |
| `--endpoint weixin` | 无 | 无 |

```bash
CORPS_FEISHU_APP_SECRET=… corps init --endpoint feishu --app-id cli_0123456789abcdef --account sales \
  --allow-from feishu@sales:<open_id> --approvers feishu@sales:<open_id>
corps reload
```

`--allow-from` / `--approvers` 的每一项要带本账号前缀（默认实例 `feishu:ou_…` / `slack:U…`，命名账号 `feishu@sales:ou_…` / `wecom@b2:<企微userid>`）；不知道 id 就先不填，之后在该 bot 里发 `/id`。微信只有一份全局配置，不接 `--account`；企微**默认 bot** 也不带 `--account`（带了就是再接一个命名 bot）。

---

## 企业微信文档

对 Agent 说「把周报整理成一篇企业微信文档」，它会新建在线文档、写入内容，把链接贴回会话；也能读文档链接、操作智能表格，文档归属到你本人。首次使用需在企业微信「工作台 - 智能机器人 - 可使用权限」里勾选「文档」「智能表格」。由官方 `wecom-unified` skill 提供，随包安装、按会话注入；`corps skills list|install|remove|pin|unpin|update` 管它的落地状态。
