# Slack 传输适配器 (agentteam P2-slack)

代码: `daemon/transport/slack/` · 契约: `shared/transport.ts` · 测试: `tests/transport-slack.test.ts` (假 client, 不联网)。**未接线**: 注册进 daemon 在 integrate 节点。
下面「核实」一栏的结论都来自 docs.slack.dev 的官方页面 (2026-12-24 抓取); 设计稿 §3 的 Slack 一栏是凭印象写的, 以本页为准。

## 能力核实 → caps 取值

| 问题 | 官方文档结论 | caps / 实现 |
|---|---|---|
| 收事件 + 点击是否都走 WebSocket、无需公网 | 是。Socket Mode 把 Events API **与** interactivity 都经 `apps.connections.open` 换来的 WS 送达, 不需要 Request URL; 需要 app-level token (`xapp-…`); 同时最多 10 条连接, 连接每隔数小时 `refresh_requested` 要换新 URL; Socket Mode 的 app 不能上架 Marketplace。[using-socket-mode](https://docs.slack.dev/apis/events-api/using-socket-mode) | `@slack/socket-mode` 自带自动重连 / 换连接; `connected`/`disconnected` → `lifecycle up/down` |
| 3 秒内 ack | 「3 秒」的措辞只出现在 HTTP 派发 (`200 OK within 3 seconds`) [handling-user-interaction](https://docs.slack.dev/interactivity/handling-user-interaction); Socket Mode 页只说「每个 envelope 都要用 `envelope_id` 回包, Slack 才知道要不要重发」。 | 不赌时限: 收到即 ack (`void ack()` 在任何处理之前), 被过滤 / 去重的事件也 ack |
| 话题回复 | `chat.postMessage` 的 `thread_ts` (+ 可选 `reply_broadcast`); 顶层发一条即话题根, 其 `ts` 就是后续 `thread_ts`。[chat.postMessage](https://docs.slack.dev/reference/methods/chat.postMessage) | `threads:true` `createThread:true`; room `slack:thread:<C>/<ts>` |
| `chat.update` 时限 | 机器人可改自己发的消息; **文档没有时限**; 唯一相关错误是 `edit_window_closed` = 「团队的消息编辑设置不允许」。改带 `blocks` 的消息会按新 `blocks` 重画 (传 `blocks: []` 才清掉旧块)。[chat.update](https://docs.slack.dev/reference/methods/chat.update) | `cardUpdateWindowMs: null` (设计稿写「~无限」, 改为「无文档化时限」); 失败 (含 `edit_window_closed` / `message_not_found`) → `updateCard` 返回 false |
| Block Kit 写法与上限 | button: `text`(plain_text ≤75) `value` ≤2000 `action_id` ≤255 `style: primary\|danger`。checkboxes / radio_buttons: options ≤10 (option `value` ≤150, `text`/`description` ≤75)。static_select / multi_static_select: options ≤100。overflow: ≤5 项。actions ≤25 元素, context ≤10, section.text ≤3000 / fields ≤10, 一条消息 ≤50 块, `block_id` ≤255 且「消息更新时应换新 block_id」。[button](https://docs.slack.dev/reference/block-kit/block-elements/button-element) · [checkboxes](https://docs.slack.dev/reference/block-kit/block-elements/checkboxes-element) · [radio](https://docs.slack.dev/reference/block-kit/block-elements/radio-button-group-element) · [select](https://docs.slack.dev/reference/block-kit/block-elements/select-menu-element) · [overflow](https://docs.slack.dev/reference/block-kit/block-elements/overflow-menu-element) · [actions](https://docs.slack.dev/reference/block-kit/blocks/actions-block) · [section](https://docs.slack.dev/reference/block-kit/blocks/section-block) | `renderBlocks` 全部按上限截断; 改卡换 `block_id` 版本后缀; 选项 > 10 退成 select |
| 选择卡怎么收作答 | checkboxes / radio / select 每次变动都发一次 `block_actions`; payload 的 `state` 带「所有有状态元素」的当前值 (`state.values[block_id][action_id]`, 单选 `selected_option`, 多选 `selected_options`, 样例见 [modals](https://docs.slack.dev/surfaces/modals) 与 [block_actions payload](https://docs.slack.dev/reference/interaction-payloads/block_actions-payload))。 | 选项变动只 ack、不出 CardAction; 点「提交」按钮时读 `state` 收齐 `selections`。**`selected_options` 的 JSON 样例官方页面没给出, 按 Block Kit 约定写的, 真机要验一次** |
| 文件上传 | `files.getUploadURLExternal` → POST 文件 → `files.completeUploadExternal` (`channel_id` + `thread_ts`); SDK 的 `filesUploadV2` 封装这三步; scope `files:write`。[working-with-files](https://docs.slack.dev/messaging/working-with-files) · [completeUploadExternal](https://docs.slack.dev/reference/methods/files.completeUploadExternal) | `media:"upload-then-send"`; `uploadFile({channel, thread_ts})` |
| 文件下载 | `GET url_private(_download)` + `Authorization: Bearer <bot token>`, 需 `files:read`。**远程文件 (`mode:"external"`) 的 `url_private` 是别人的地址, 不能带 Slack 凭据; 重定向要逐跳复核**。同页。 | 只认 `https://files.slack.com`, 手动跟重定向且每跳复核; 外链文件入站时就丢; 缺 scope 时 Slack 回 200 + 登录页 HTML, 识别后报错而不是存成「文件」 |
| mrkdwn 方言 | `*bold*` `_italic_` `~strike~` `` `code` `` ` ``` ` `> 引用`; 链接 `<url\|label>`; 没有标题 / 列表 / 表格; `& < >` 必须转成 `&amp; &lt; &gt;`; `<@U…>` `<#C…\|name>` `<!here>` 是特殊语法。[formatting-message-text](https://docs.slack.dev/messaging/formatting-message-text) | `toMrkdwn` / `fromMrkdwn`; 模型输出里的 `<!channel>` / `<@U…>` 一律转义成字面量, **不能借适配器 @ 到人** |
| text 长度 | `chat.postMessage`: 建议 ≤4000 字符, >40000 被截断; `chat.update` 超 4000 报 `msg_too_long`; 同一频道约 1 条/秒。 | `maxTextBytes:12000` 且分块时另守 ≤4000 字符 (契约按字节, Slack 按字符; CJK 3 字节/字符所以取 12000) |
| mention 结构 | 文本里 `<@U123>` / `<@U123\|name>`; `app_mention` 事件 (scope `app_mentions:read`) 不带 `channel_type`; 机器人在频道里被 @ 时 `message.*` 与 `app_mention` **两个事件都会来** (同 channel + ts)。[app_mention](https://docs.slack.dev/reference/events/app_mention) · [message](https://docs.slack.dev/reference/events/message) | `humanLineOf`: 文本提及 → `mentionsBot` / `mentionsOthers`; 按 `channel:ts` 去重 |
| `file_share` 子类型 | 「This event is no longer served」: 带文件的消息就是普通 `message` + `files[]`。[file_share](https://docs.slack.dev/reference/events/message/file_share) | 照 `files[]` 收; 旧 subtype 仍兼容 |

### 与设计稿 §3 的出入
- **placeholder**: 设计稿写「`chat.update` 伪流式」。实际是「先发 `⏳ …`, 答复来了 `chat.update` 一次覆盖」(不是流式); `windowMs` 取 10 分钟是**自设的收尾期** (Slack 没有流式窗口), 到点 `close` 把占位改成「本轮已结束」。
- **cardUpdateWindowMs**: 「~无限」→ `null` (无文档化时限, 且可能因团队设置失败)。
- **replyToId**: `true`, 但 Slack 只有「话题根」这一种引用, 没有逐条引用; `HumanLine.replyTo.id` = `thread_ts`。
- **history**: `false`。`conversations.history` / `replies` 能拉历史, 但「按关键词搜」只有 `search.messages` (要 user token), 与 `read_channel` 的 `query` 对不上, 本节点不做。

## 真机冒烟: admin 要在 Slack app 里配什么

1. **Socket Mode**: Settings → Socket Mode → Enable。
2. **App-level token**: Basic Information → App-Level Tokens → 生成, scope `connections:write` → `xapp-…`。
3. **Bot Token Scopes** (OAuth & Permissions): `chat:write` · `app_mentions:read` · `channels:history` · `groups:history` · `im:history` · `mpim:history` · `im:write` (首次主动给人发 DM 要 `conversations.open`) · `files:read` · `files:write` · `users:read` (人名解析)。
4. **Event Subscriptions** → Subscribe to bot events: `app_mention` · `message.channels` · `message.groups` · `message.im` · `message.mpim` (Socket Mode 下不用填 Request URL)。只订 `app_mention` 也能跑, 但群里没 @ 的话就收不到 (host 接待无点名人话需要 `message.*`)。
5. **Interactivity & Shortcuts**: 打开 (按钮 / 选择卡的 `block_actions` 靠它; Socket Mode 下不用填 Request URL)。
6. **App Home**: 打开 Messages Tab, 勾「Allow users to send Slash commands and messages from the messages tab」(否则 DM 里不能给机器人发话)。
7. 安装到工作区, 把机器人拉进要用的频道 (`/invite @bot`)。
8. 凭据放 `secrets.json`: `{"transports":{"slack":{"botToken":"xoxb-…","appToken":"xapp-…"}}}`; `botName` 可留空 (按 `auth.test` 取的 user id 判 @)。

冒烟项: 频道 @ 机器人 (只来一条) → 回话题 · DM → 占位覆盖 · 审批卡点 ✅/❌ (卡变灰字) · askq 多选 + 哨兵项 + 提交 (**验 `selected_options`**) · 发图 / 文件进来能下载 · `createThread` 开帖 · 机器人发图 / 文件进话题 · 超长回复分块 · 断网重连。

## 契约表达不了的 / 留给 integrate 的

- **互斥选项** (`CardOption.exclusive`): Block Kit 没有「选了它就取消别的」, 适配器在**提交时**兜底 (选了哨兵项 → 只留它), 提交前界面上仍可同时勾。
- **`reachable(room)` 只有 boolean**: 机器人没进该频道要等发送时才知道 (`not_in_channel`, `retryable:false`)。
- **`OutMsg.author` 被忽略**: 逐条署名要 `chat:write.customize` scope, 本节点不要求。
- **文件发送没有 `msgId`**: `files.uploadV2` 不返回分享消息的 ts。
- **`msgId` = 消息 `ts`**: 只在频道内唯一; 引用回复 (`quote.id`) 只有合法 ts 才当 `thread_ts` 用, 账本行 id 之类退成文本引用。
- **危险按钮的二次确认**: Slack 有 `confirm` 对话框, `Card` 里没有对应字段, 未用。
- **人开的话题 = 新 thread room**: 人在任意频道消息下点「回复」, 都会落成 `slack:thread:<C>/<ts>` 一个 room (与 createThread 开的同形); 是否要限制到「机器人参与过的话题」留给 cut-room 决定。
- **编辑 / 删除**: `message_changed` / `message_deleted` 丢弃, 不进账本。
- **`transports.slack` 配置**: schema 已有; `botName` 只用于文本里的非结构化 `@名字`。
