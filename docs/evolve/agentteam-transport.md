# agentteam: 可替换接入层 (Transport) + room 实现解耦 —— 阶段 1 设计

> 来源: admin 消息 7aeb85fc.837 (goal), 派活 5de6cbc2.1。lead `.MayaJones0`, plan `826ea10e`。
> 阶段 1 只读调研 + 设计, 不改代码; admin ok 后进阶段 2。

## 0. 一句话

今天的「接入层接口」就是企微 SDK 的 `WSClient` 方法签名本身: 个人微信 (`weixin-port.ts`)、频道帖 (`channel.ts`)、出站记账 (`last-response.ts`) 都是**原地 monkey-patch** 这个 client、把自己伪装成企微帧。要接飞书 / Slack, 先把这条事实上的缝抽成一个**中立的 Transport 接口**, 企微、微信都变成它的适配器; room 层不再靠 id 前缀猜传输和种类, 而是 `kind × transport` 两个显式字段。

## 1. 企微耦合点盘点

只有 13 个文件 import `@wecom/aibot-node-sdk`, 全在 `daemon/` (ws, weixin-port, channel, last-response, outbound, reach, aibot-media, ask, approval, claim, tasks, inbound, mirror-bridge)。`cli/` / `mcp/` 从不碰 SDK (都走 daemon 的 HTTP), room 内核 (`shared/room.ts` 的 judge / fold / wake、`daemon/room-hub.ts` 的 `HubPorts`) 基本已中立。

### 1a. 必须抽象成接口 (MA)

| 耦合点 | 位置 | 为什么必须抽 |
|---|---|---|
| 主动推文本 `sendMessage(chatid,{msgtype:"markdown"})` | ~45 处直调: outbound.ts `deliverToChat` (自称唯一出口, 实际被绕过)、index.ts `notifyChat`、approval.ts、mirror-bridge.ts `sendStandalone`、claim.ts、tasks.ts | 每个传输都要发; 收成一个 `send(addr, OutMsg)` |
| 流式占位气泡 `replyStream(frame, streamId, …)` + cover + `hardTimer` (350s) + `bubble-frames.json` 持久化帧 | index.ts:447-464 / 1378 `coverBubble`; mirror-bridge.ts `BriefBubble` / `openBriefTurn` | 需要**入站帧**做回复句柄; 换成可序列化的 `ReplyHandle` + 可选能力 `placeholder` |
| 按钮卡 / 投票卡 (template_card JSON: button_interaction / vote_interaction / action_menu) + 点击后 `updateTemplateCard` (5s 窗口、复用 task_id) | approval.ts (审批 / 批量 / plan / confirm / askq / 取消窗口 / 展开完整命令)、ask.ts、mirror-bridge.ts (tool-detail、codex hook review) | 卡片语义 (标题 / 正文 / 按钮 / 单多选) 是中立的, 渲染与更新窗口是传输的; 抽成中立 `Card` + `CardAction` |
| 点击事件 `event.template_card_event` (`event_key` 双路径、`selected_items.selected_item[].option_ids.option_id[]`) | approval.ts ~2800-3150、ask.ts:114、mirror-bridge.ts:7137 / 8878 —— 4 个监听器 | 收成一个中立 `onAction({key, cardRef, selections, actor, handle})` |
| 入站消息帧字段 (`chatid / chattype / from.userid / msgid / create_time / quote / compat_info.source / text|image|mixed|file|voice`) | inbound.ts:1303-1428; frame 一路传到 `bridge.dispatch({frame})` | 归一化成 `HumanLine`, 下游不再见企微帧 |
| @bot 判定 | inbound.ts:360-418 (按 `wrc.botNames` 文本剥离)、channel.ts (`inline_mention` 对 botId) | `mentionsBot / mentionsOthers` 由适配器给出 |
| 附件下载 `downloadFile(url, aesKey)` | inbound.ts:579; 微信用 `wxcdn:` 前缀劫持 | `download(MediaRef)` |
| 媒体上传 + 发送 (`uploadMedia` → `sendMediaMessage`, WeCom 限额 `media.ts LIMITS`) | aibot-media.ts、`routeSendMedia` (weixin-cmd.ts:273)、频道 `uploadMediaId` → `image_list` | `send` 的 `files` + 能力 `media` 声明 |
| 连接状态 / 可达 (`isConnected` 单一全局旗, `reach.ts` 已有按 chat 覆盖钩子) | reach.ts、last-response.ts (主动发前等 30s)、http.ts `/status` | 每个传输各报 `status()` / `reachable(room)` |
| 生命周期 (`connected / authenticated / disconnected / kicked`, fatal → exit(1), 重连后 `sweepStaleStreams`) | ws.ts:112-140、index.ts:1408 | `start / stop / status / onReconnected` |
| room 出站分路 `roomMirror` (me → 气泡 cover → topic 媒体 → 群媒体 → wx → 频道回帖 → 群) | index.ts:1468-1601, 配 `shared/room.ts` `planOutbound` (`via: wx\|channel\|post\|group`, 纯内核里的传输路由表) | 变成 `transportOf(room).send(...)`; `OutboundPlan` 迁进各适配器 |
| room 种类靠前缀猜 | `RoomKind = wecom-group\|wecom-dm\|topic-post\|channel\|wx\|dm\|adhoc` (room.ts:61, 写了但读侧多不信); `isBoundRoom` = 非 dm/adhoc; `room-view.ts KIND_BY_PREFIX`; `chat-http.ts roomShortOf`; `web/chat.js` 写死「企微群 / 企微单聊」 | 拆成语义 `kind` + `transport` 两字段, 存在 open op 上, 读侧不再解析 id |
| 引用回溯 (`quotedRowIds`: 企微引用只有文本, 模糊匹配回行) | room.ts:483-495 | 飞书 / Slack 有真 reply-to id, 适配器给 `replyTo: {id}\|{text}` |
| 人的身份 (`Who.id` = 裸企微 userid; `human:<userid>`; `humanNames` 只微信有) | room.ts、role-view、world、mcp/tools.ts 等 | 新传输的 id 带命名空间 (`feishu:ou_…`), 企微旧 id 不动; 可选 `resolveName` |
| 首次接入 / claim (`shouldAutoClaim` 用 `chattype` 判单聊) | claim.ts、inbound.ts:793 | 需要适配器给 `isDm` 与 principal |
| 配置 (`bot.*`、`defaultChat` / `allowFrom` / `chatPolicy` / `approval.approvers` 的值是 principal) | shared/config.ts | `transports.<id>.*` 分节; principal 值带传输限定 (企微旧值隐式 = wecom) |

### 1b. 可保留为企微适配器内部 (ADP)

- `WSClient` 本体、`wsManager.handleFrame` 补丁 (SDK 丢弃 `aibot_topic_event_callback`)、`replyAckTimeout` 调整、`event.disconnected_event` 踢下线。
- template_card JSON 的字段形状、标题 26 字 / 按钮 10 字截断、5s 改卡窗口、点击帧 req_id 不能被动回复 (846605)。
- 流式 6 分钟窗口 (`HARD_TIMEOUT_MS`)、每 req_id 串行 5s ack。
- 频道 API (`aibot_topic_send_post / send_reply / get_post_list / get_reply_list / search`)、`opk…` 原生帧与 `topic_at_bot` 的 3s 配对 (`channel-posts.json`)、频道双路去重 (`dedupNativeChannelFrame`)、`topic_id` 含 `/` 的最长匹配解析、帖子里卡片改投提问者单聊。
- `wr…` = 群 / `~bot` 后缀等 id 形状启发式、`group:` / `external_user:` 遗留前缀、AES 附件解密、`wrc.botNames` 文本 @ 剥离、企微 markdown 方言与 20KB 分块。
- 微信 (ilink) 整套: `weixin.ts` / `ilink.ts` / `wx-text.ts` (卡片降编号菜单) —— 从 monkey-patch 改成独立适配器, 内部逻辑原样。

### 1c. 已经中立, 保持

room 账本 / judge / wake pump / `HubPorts` (`mirror / paste / coldStart / defaultChat`)、`mirrors()` / `coversBubble` 规则、`channel-newpost.ts` (先发后记、注入 gate)、`channel-onboarding / channel-rebind / channel-post-name / channel-context`、`room-bind.ts` 的 `planBind`、`group-members.ts` (成员来自账本 join, 不调传输 API)、`media.ts` 的 `SendMedia` 类型、slash 命令 (`/wx`、`/use wecom` 除外)。

> 顺带发现 (不在本 goal 范围, 单独报): 审批卡点击时**不校验 `approval.approvers`**, 点击人只记日志。中立 `CardAction.actor` 落地后可以顺手加闸。

## 2. Transport 接口契约

新文件 `shared/transport.ts` (纯类型 + 纯函数, 无 IO)。

```ts
type TransportId = "wecom" | "weixin" | "feishu" | "slack";

interface TransportCaps {
  markdown: "wecom" | "lark" | "mrkdwn" | "plain";   // 出站方言; 中立 md → 方言由适配器转
  maxTextBytes: number;                               // 分块阈值
  placeholder: { windowMs: number } | null;           // 流式占位气泡; null = hub 不开占位
  cards: "native" | "menu" | "none";                  // native 按钮卡 / 编号菜单降级 / 不支持
  cardUpdateWindowMs: number | null;                  // 点击后改卡的时限 (企微 5000, 飞书/Slack ~无限)
  threads: boolean;                                   // 支持帖子 / 线程 room
  createThread: boolean;                              // 能主动开新帖并拿回 id
  replyToId: boolean;                                 // 入站引用带真消息 id (否则只有文本)
  media: "upload-then-send" | "inline" | "none";
  history: boolean;                                   // 能拉容器历史 (read_channel)
}

// 地址: room 种类相关的部分, 由 transport 从 room id 解出 / 编码回去
type Addr =
  | { kind: "group" | "direct"; chat: string }
  | { kind: "thread"; container: string; root: string };

interface OutMsg { md: string; files?: OutFile[]; quote?: { id?: string; text?: string }; author?: string }
interface SendResult { ok: boolean; msgId?: string; reason?: string; retryable?: boolean }

// 可序列化 (落盘过 reload), 内容只有适配器懂 —— 取代今天持久化的企微帧
interface ReplyHandle { transport: TransportId; data: unknown }

interface HumanLine {                       // 入站人话, 归一化后进 room 层
  transport: TransportId;
  addr: Addr; isDm: boolean;
  sender: { id: string; name?: string };    // id 已带命名空间 (企微旧 id 原样)
  msgId: string; at: number;
  text: string; files: MediaRef[];
  replyTo?: { id?: string; text?: string };
  mentionsBot: boolean; mentionsOthers: string[];
  handle?: ReplyHandle;                     // 开占位 / 被动回复用
  raw?: unknown;                            // 只给日志
}

// 中立卡片: 渲染成企微 template_card / 飞书 interactive / Slack Block Kit / 微信编号菜单
interface Card {
  id: string;                                // = 今天的 task_id / reqId
  title: string; subtitle?: string; body?: string;
  actions: Array<{ key: string; label: string; style?: "primary" | "danger" | "default" }>;
  choice?: { key: string; multi: boolean; options: Array<{ id: string; label: string }>; submit: string };
  menu?: Array<{ key: string; label: string }>;   // 次要动作 (企微 action_menu)
}
interface CardAction { card: string; key: string; selections: string[]; actor: string; handle: ReplyHandle }

interface InboundSink {
  message(l: HumanLine): void;
  action(a: CardAction): void;
  lifecycle(e: { transport: TransportId; state: "up" | "down" | "kicked" | "fatal"; reason?: string }): void;
}

interface Transport {
  id: TransportId; caps: TransportCaps;
  owns(room: string): boolean;               // 这个 room id 归不归我
  addrOf(room: string): Addr | undefined; roomOf(addr: Addr): string;
  start(sink: InboundSink): Promise<void>; stop(): Promise<void>;
  status(): { up: boolean; detail?: Record<string, unknown> };
  reachable(room: string): boolean;

  send(addr: Addr, m: OutMsg): Promise<SendResult>;
  createThread?(container: string, m: OutMsg): Promise<SendResult & { root?: string }>;
  placeholder?: {
    open(h: ReplyHandle, md?: string): Promise<ReplyHandle | undefined>;  // md = 首帧文本, 缺省 "…" (mirror-bridge 的 brief 气泡 ack 要带详情链接头)
    update?(h: ReplyHandle, md: string): Promise<boolean>;                 // 可选: 非终态刷新 (进度行); 缺省 = 调用方静默跳过, 不抛
    cover(h: ReplyHandle, md: string): Promise<boolean>;
    close(h: ReplyHandle): Promise<void>;     // 窗口到点 / reload 后收尾
  };
  sendCard(addr: Addr, c: Card): Promise<SendResult>;
  cardTarget?(addr: Addr, asker?: string): Addr;   // 企微帖子 → 提问者单聊 这类规则住这里
  updateCard(a: CardAction | { card: string; addr: Addr }, c: Card): Promise<boolean>;
  download(ref: MediaRef): Promise<{ ok: true; path: string } | { ok: false; reason: string }>;
  history?(container: string, q: { query?: string; limit?: number; since?: number; until?: number }): Promise<string>;
  resolveName?(id: string): Promise<string | undefined>;
}
```

`daemon/transports.ts` (registry): `register(t)` / `of(room)` (按 `owns` 依序问, 企微兜底) / `all()`。出站全收口到它; 记账 / footer / 空消息 gate (今天 `installResponseTracker` 干的) 变成 registry 上的一层中间件, 对所有传输一视同仁。

### room id 与身份: **企微旧 id 一个不改**

- 现存 `chat:<id>` / `user:<id>` / `topic:<T>/<P>` / `chat:wx_…` 隐式归 `wecom` / `weixin` —— 账本、`allowFrom`、`chatPolicy`、`defaultChat`、wizard target key 全部原样可读, **不做账本迁移**。
- 新传输带命名空间: `feishu:chat:<oc_…>` / `feishu:user:<ou_…>` / `feishu:thread:<chat>/<root>`, `slack:chat:<C…>` / `slack:user:<U…>` / `slack:thread:<C>/<ts>`。人的 `Who.id` 同理 (`feishu:ou_…`), `human:<id>` 寻址不变。
- `session-label.ts` 的 `baseOfKey` / `tagOfKey` 本来就按 `#` 切, 对新前缀天然成立; 散落各处的「剥 `chat:|user:` 前缀拿 chatid」(outbound / ask / approval / claim / aibot-media / reach / last-response 九处) 全收进各适配器的 `addrOf`。

## 3. room 实现种类

`RoomKind` 改成语义种类, 与传输正交; `open` op 写 `kind` + `transport`, 读侧以它为准, 缺省 (旧 room) 才回落前缀推断。

| kind | 含义 | 今天对应 | bound | 对传输的能力要求 | 无此能力时 |
|---|---|---|---|---|---|
| `group` | 群聊 | wecom-group / wx | ✓ | `send`; 可选 `placeholder`、`cards`、`media` | 卡片降菜单 (`cards:"menu"`), 无占位就不开 |
| `direct` | 与某人的单聊 | wecom-dm | ✓ | 同 group; 审批卡的默认落点 | — |
| `thread` | 容器里的一个帖子 / 线程 (一帖一 room) | topic-post | ✓ | `threads` + `send` 回根帖; `createThread` 才能「chat_say 到容器 = 开新帖」 | 传输无 threads → 该传输不提供 thread room; 卡片走 `cardTarget` 改投 |
| `container` | 帖子容器 (频道 / Slack channel / 飞书话题群), 本身不是可写 room, 只是开新帖的地址 + host 类绑定点 | channel (`chat:<topic_id>`) | — | `createThread`, 可选 `history` | — |
| `me` | `.me` 路由 | me | ✓ | 在原发生地 cover 占位 | 回落 direct |
| `dm` / `adhoc` | wizard 之间 | 同 | ✗ | 无 | — |

规则从 id 前缀挪到 kind 表上: `bound` (镜像 msg 行)、无点名人话交给 host / perceptron、是否 onboarding、host 类按容器绑定 (`wrc.channel.steward.<container>`) 再每帖一实例 —— 这些今天散在 `isBoundRoom` / `roomMark` / `ensureTopicRoom` 的 if 里, 改成查表。入站选 room 收成一个 `resolveInboundRoom(HumanLine)`: bind > 已有 thread room > 适配器遗留钩子 (企微 `opk` 配对) > 新 id。

飞书话题群 (落地 · CHANGELOG [Unreleased]): 话题 room 沿用 `feishu:thread:<chat>/<root>` (不用 `topic:` —— 它归企微适配器); 容器没有 room, 它的频道键就是自己的 room id `feishu:chat:<chat>`, 由 `shared/topic-room.ts` 一处认两种形状; 判容器靠传输的可选 `isContainer(room)` (`chat_type=topic_group` / `chat_mode=topic` / `group_message_type=thread`); `chat_say` 到容器 = `registry.createThread`; 话题历史走 `container_id_type=thread`。

三家能力 (飞书 / Slack 一栏在适配器节点开工前用官方文档核实):

| | 企微 aibot | 微信 ilink | 飞书 (长连接) | Slack (Socket Mode) |
|---|---|---|---|---|
| 接入方式 | WS 长连 | HTTP 长轮询 | `@larksuiteoapi/node-sdk` WS 长连事件, 无需公网 | `@slack/socket-mode` + web-api, 无需公网 |
| markdown | 企微方言 | plain | lark md (卡片内) | mrkdwn |
| placeholder | ✓ 6 min | 「正在输入」 | 卡片 patch / 流式卡 | `chat.update` 伪流式 |
| cards / 更新窗口 | native / 5s | menu / — | native / 长 | Block Kit / 长 (3s 内 ack) |
| threads / createThread | ✓ (频道 API) / ✓ | ✗ | ✓ (`reply_in_thread`, 话题群) / ✓ | ✓ (`thread_ts`) / ✓ (发顶层消息) |
| replyToId | ✗ (只有引用文本) | ✗ | ✓ `parent_id` | ✓ `thread_ts` |

## 4. 并行拆分 (阶段 2 起)

```
P2-contract ──┬─► P2-wecom ──► P2-cut-{room,cards,bridge} ─┐
              ├─► P2-feishu ───────────────────────────────┤
              ├─► P2-slack  ───────────────────────────────┼─► P2-integrate ─► P3-rename
              ├─► P2-weixin ───────────────────────────────┤
              └─► P2-rolepage ─────────────────────────────┘
关键路径: contract → wecom → cut-* (三路并行) → integrate → rename
```

| 节点 | 内容 | 写集 (互不相交) | 验收 oracle | 档 |
|---|---|---|---|---|
| **P2-contract** (串行, 先行) | `shared/transport.ts` 类型; 中立 `Card` → 中立 md 渲染器; `RoomKind` 语义表 (`shared/room-kind.ts`); config `transports.{wecom,weixin,feishu,slack}` 分节 schema (旧 `bot.*` 读成 `transports.wecom`); `tests/support/transport-contract.ts` 可复用契约测试 + 内存假传输 | shared/transport.ts, shared/room-kind.ts, shared/card.ts, shared/config.ts (只加节), tests/support/**, tests/transport-contract.test.ts | `npm run typecheck`; `npx tsx tests/transport-contract.test.ts` (假传输过契约) | standard + lead 审 |
| **P2-wecom** | 企微适配器: 包现有 WSClient, 把 `channel.ts` 的出站补丁、`aibot-media.ts`、template_card 渲染 / 点击解析 (从 approval/ask/mirror-bridge 抽出纯函数)、入站帧 → `HumanLine` 归一化搬进来; 行为不变 | daemon/transport/wecom/** (新), daemon/channel.ts, daemon/aibot-media.ts, daemon/ws.ts | typecheck; 契约测试跑企微适配器 (假 WSClient); `tests/channel-*.test.ts` / `topic-room-*.test.ts` / `inbound-channel-pair.test.ts` 全绿 | standard |
| **P2-cut-room** | room 出站 / 入站改走 registry: `roomMirror` → `of(room).send`, `planOutbound` 迁出 `shared/room.ts`, `resolveInboundRoom`, `isBoundRoom`/`roomMark`/`KIND_BY_PREFIX` 改读 kind; `deliverToChat` / `notifyChat` / `reach` / `last-response` 收口为 registry 中间件 | daemon/index.ts, daemon/inbound.ts, daemon/outbound.ts, daemon/reach.ts, daemon/last-response.ts, shared/room.ts, shared/room-view.ts, daemon/channel-*.ts, daemon/room-bind.ts, daemon/me-room.ts | typecheck; `tests/room-*.test.ts` / `channel-*.test.ts` / `me-room.test.ts` 全绿 | standard (hard 审) |
| **P2-cut-cards** | 审批 / askq / plan / confirm / 批量 / ask 卡改用中立 `Card` + `onAction`; 加 approvers 点击校验 | daemon/approval.ts, daemon/ask.ts, daemon/claim.ts, daemon/tasks.ts | typecheck; `approval-mode` / `skip-all-release` / `card-send-fail` / `codex-approval` 测试全绿 | standard |
| **P2-cut-bridge** | mirror-bridge 的占位气泡 (`ReplyHandle` 替代帧)、`[mirror]` 通知、tool-detail / codex hook review 卡改走 registry | daemon/mirror-bridge.ts | typecheck; `tests/pane-delivery*` / `maintenance-scheduler` (vm 沙箱记得注入新 import) 全绿 | standard |
| **P2-feishu** | 飞书适配器 (WS 长连事件 + 卡片回调 + 线程 + 文件) | daemon/transport/feishu/**, tests/transport-feishu*.test.ts, package.json (加依赖) | typecheck; 契约测试 (mock HTTP / 事件); 真机冒烟需 admin 给飞书自建应用凭据 | standard |
| **P2-slack** | Slack 适配器 (Socket Mode + Block Kit + thread_ts + files.uploadV2) | daemon/transport/slack/**, tests/transport-slack*.test.ts | 同上; 真机需 Slack app (bot token + app token) | standard |
| **P2-weixin** | 微信 ilink 从 `weixin-port.ts` monkey-patch 改成独立适配器 (`weixin.ts` / `ilink.ts` / `wx-text.ts` 内部逻辑不动) | daemon/transport/weixin/**, tests/transport-weixin*.test.ts (删 weixin-port.ts 留给 integrate) | typecheck; 契约测试 (假 ilink); `tests/card-send-fail.test.ts` / `slash-replies.test.ts` 全绿 (现无专门的微信测试, 本节点补一个) | light |
| **P2-rolepage** | 服务端下发 `kind` / `transport` / `label`, 前端不再解析 id、去掉写死的「企微」字样 | web/chat.js, web/chat.css, shared/chat-http.ts | `tests/room-graph.dom.mjs` + `scripts/shot.mjs` 截图 | light |
| **P2-integrate** (lead) | 按序合并 (contract → wecom → cut-room → cut-cards → cut-bridge → weixin → feishu → slack → rolepage), `index.ts` 注册各适配器, 删 weixin-port / 旧 patch 栈 | 合并冲突 | `npm run typecheck` + 全部 `tests/*.test.ts` + 企微真机回归 (发话 / 审批卡点击 / 帖子回评 / 微信菜单) | lead |
| **P3-rename** (最后, 独立) | 见 §5 | 全仓 | typecheck + 全测 + 旧 `~/.wezard` 机器上装新包能起、旧 pane 不断 | standard |

说明:
- 三个 `cut-*` 写集按文件切开, 但都要改 `index.ts` 里各自的注入几行 —— 约定只有 cut-room 改 `index.ts` 主体, cut-cards / cut-bridge 只改自己 installer 的签名, 注入处的那一两行冲突由 lead 合并时解。
- 飞书 / Slack / 微信 / rolepage 只依赖契约, 可以与 wecom + cut-* 同时跑; 真正的串行链是 contract → wecom → cut-*。
- 资源: 本机 3.7GB, 阶段 2 同时活跃的执行者上限按 3 个排 (contract 完成后先起 wecom + feishu + slack, wecom 交差后再起 cut-* 三路, weixin / rolepage 穿插)。

## 5. 改名 agentteam (P3, 最后做)

用户可见层改名, 线上数据标识**读两种、写新的**:

| 层 | 做法 |
|---|---|
| npm 包 / bin | `agentteam` (+ `agentteam-daemon` / `-mcp` / `-init`); 保留 `wezard` bin 作别名一个大版本 |
| 状态目录 | 单一派生 `shared/home.ts` (`$AGENTTEAM_HOME` → `$WEZARD_HOME` → `~/.agentteam`) 取代 ~20 处 `~/.wezard` 字面量; 首次启动若只有 `~/.wezard` → 原子 `rename` 成 `~/.agentteam` 并留软链 `~/.wezard → ~/.agentteam` (config 里的绝对路径、task 文件、在跑 pane 启动行、systemd/launchd 里的旧路径照常可用) |
| 环境变量 | 先读 `AGENTTEAM_*` 再回落 `WEZARD_*` (154 处收进一个 `envOf`); spawn 时两套都写一个版本 |
| 服务 | `com.agentteam.daemon` / `agentteam-daemon.service`; `install.sh` 停旧 unit 装新 unit, `uninstall` 两套都清 |
| MCP server 名 | 新 pane 注册为 `agentteam` (`mcp__agentteam__*`); charter / 权限 allow 规则 / hook 按新名生成, 旧 pane 走 `legacy-panes` 回收 |
| 数据标识 | `<system-reminder wezard=…>` 属性、账本系统作者 `wezard`、tmux `@wezard_managed`、`wezard:internal`: 读侧两者都认, 写侧切新名 |
| 文档 | README / CLAUDE.md / 技术说明 / CHANGELOG 标 **BREAKING** (包名与 MCP 工具名变了) |

改名前核实 `agentteam` 在 npm 官方 registry 与 GitHub 是否可用 (腾讯镜像查询 404, 不作数)。

## 6. 待 admin 拍板

1. **企微旧 room id 不迁移** (隐式归 wecom, 新传输带前缀) —— 推荐, 否则要改写全部账本 / 配置 / wizard key。
2. **飞书、Slack 真机凭据**: 阶段 2 适配器节点先靠 mock 契约测试交付, 真机冒烟需要你建飞书自建应用 (App ID / Secret, 开长连接事件 + 卡片回调) 与 Slack app (Socket Mode 的 app token + bot token), 放进 `secrets.json` 的 `transports.*`。
3. **改名范围**: 推荐上表「用户可见层全改 + 数据标识读两种写新的 + 旧 `wezard` bin 别名保留一个大版本」。
4. 审批卡点击不校验 approvers (§1 末): 是否在 P2-cut-cards 顺手加闸。
