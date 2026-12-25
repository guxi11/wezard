// 接入层契约 (corps 阶段 2 · P2-contract): 一个 IM 传输 (企微 / 微信 / 飞书 / Slack) 对 daemon 的全部承诺。
// 纯类型 + 纯函数, 无 IO, 不 import daemon / 企微 SDK。设计见 docs/evolve/agentteam-transport.md §2-§3;
// 本文件以现有代码为准修正了设计稿 (修正点见文末「相对设计稿的修正」)。**本节点只落契约, 没有任何调用方接线。**
//
// ── 现有卡 → 中立 Card 字段对照表 ───────────────────────────────────────────────
// 企微 template_card 字段                      → Card 字段                                 备注
//   task_id                                    → id                                       点击回调 / 改卡都按它; 企微改卡必须原样回传 (cbTaskId)
//   source.desc / desc_color(2=红)             → from.label / from.tone ("alert")         身份位 `👮 .name`; 危险卡只变红不换文案
//   main_title.title (26 字截断)                → title                                    截断是企微适配器的事, Card 里放全文
//   sub_title_text (480 字截断)                 → subtitle                                 askq 终态卡 = 题目; /ask = detail; plan = 一行提示
//   quote_area {type:0|1, url, quote_text}     → quote {text, url?}                       命令 / 参数体; url = 整块可点跳详情页
//   horizontal_content_list [{keyname,value}]  → facts [{label,value}]                    「危险 / 审核」行
//   jump_list [{type:1,title,url}]             → links [{label,url}]                      「🔍 完整命令 · 详情」
//   action_menu {desc, action_list[{text,key}]}→ menu {label?, items[{key,label}]}        右上「⋯」: 「📄 展开完整命令」(纯展示, 不 resolve)
//   button_list [{text,style,key}]             → buttons [{label,tone,key,inert?}]        style 1→primary / 3→danger / 4→default; 文案 10 字截断归适配器
//   终态按钮 (key = noop:* / B-noop: / askq_noop: / plan_noop: / confirm_noop:)
//                                              → buttons[].inert = true                   点了无业务效果; 适配器可画成禁用 / 纯文字。
//                                                                                         例外: allow_window 终态 key = cancel_window:<chatKey>, 点了会取消窗口 → 非 inert
//   checkbox {question_key, mode(0单/1多), option_list[{id,text}]}
//                                              → choice {name, multi, options[{id,label,short?,hint?,exclusive?}]}
//   submit_button {text, key}                  → choice.submit {key, label}
//   vote_interaction 吞掉 sub_title / quote / 选项长文案 (企微硬限制)
//                                              → body (markdown) + option.label / hint     企微适配器把 title+body+选项长文案并成**前置 markdown 消息**
//                                                                                         (今天的 buildAskqMarkdown / buildPlanMarkdown), 卡上选项取 option.short
//   (没有等价物: 前置 markdown 消息本身)        → body                                      plan 正文 / askq 题面; 原生卡片传输直接画进卡里
//   event.template_card_event
//     .event_key / .task_id / .selected_items.selected_item[].{question_key, option_ids.option_id[]}
//                                              → CardAction.key / .card / .selections [{question, ids}]  双层 XML→JSON 包装由企微适配器拆平
//
// 逐张卡 (出处 → 形态):
//   approval.ts buildCard                  待决审批卡   from(alert?) title quote facts[危险|审核] menu[展开完整命令] links[详情] buttons[❌ ⏱窗口 ✅总是 ✅] (必发卡只留 ❌ ✅确认执行)
//   approval.ts buildResolvedCard          已决回执卡   同上骨架, buttons=[一个终态按钮]; allow_window 时那一个按钮 key=cancel_window:* 非 inert
//   approval.ts buildCancelledCard         已取消窗口   无 menu; buttons=[inert「已取消自动通过」]
//   approval.ts buildAlreadyResolvedCard   已处理再点   无 menu; buttons=[inert「已经放行」]
//   approval.ts buildBatchCard / …Resolved / …AlreadyResolved   批量卡: id=batchId, 其余同上 (key B|<id>|<decision>, 终态 B-noop:)
//   approval.ts buildAskqCard              AskUserQuestion 单 / 多选   from title(🤔…) choice{name:"q", multi, options[A,B,… + 「💬 聊聊这个」__chat__ + 「🖥️ 去 CLI 中处理」__cli__ (exclusive)]} choice.submit[提交]
//                                          body=题面; option.short=字母, option.label=完整文案, option.hint=description (企微并成前置 markdown)
//   approval.ts buildAskqResolvedCard      askq 终态    title subtitle(题目) buttons=[inert 摘要]; 卡型由 vote 变 button —— 所以 updateCard 收整张新 Card, 不是 patch
//   approval.ts 死卡点击 (「🤔 问题卡已失效」)  同上, buttons=[inert「⌛ 已失效」]
//   approval.ts buildPlanCard / …Resolved  ExitPlanMode 计划审批   title subtitle body=计划正文 buttons[✏️ 继续改 · ✅ 同意(danger 色, 沿用今天的 style 3)] / 终态 inert
//   approval.ts buildConfirmCard           config_set 放权确认卡   from title quote buttons[❌ 不改 · ✅ 确认写入] / 终态 inert (✅ 已确认写入 / ❌ 已拒绝 / ⌛ 已失效)
//   ask.ts /ask                            ask_user    title subtitle(detail) buttons(tone 取调用方给的 style, 缺省 primary); key=ASK|<reqId>|<choice>; 点击只 resolve, 不改卡
//   ask.ts /card                           MCP send_card 把**原始 TemplateCard** 直接转发 —— 无法无损进中立 Card; /card 保留企微专有 (原始 TemplateCard 只给企微适配器, 不进中立 Card)
//   mirror-bridge.ts detailCardFor         本轮工具调用  title subtitle buttons[primary「查看详情」 key=TOOL_DETAIL|<turnId>]; 点击只回 markdown, 不改卡
//   mirror-bridge.ts renderHookReviewCard  Codex hook 信任审查  from(无 emoji) title choice{name:"action", single, options[review|trust|skip]} choice.submit.label=状态文案 (key codex-hook-review:<id>:submit); 点 review 后原卡重置 → updateCard
//   mirror-bridge.ts renderHookReviewProgress  处理中卡  choice{name:"status", options[pending「请稍候」]} choice.submit{「处理中…」}
//
// ── 相对设计稿的修正 ─────────────────────────────────────────────────────────────
//  1. Card 补 from / quote / facts / links / body / 终态 inert / 选项 short·hint·exclusive: 设计稿的 {title, subtitle, body, actions, choice, menu} 表达不了审批卡的引用区、
//     危险 / 审核行、详情跳转、askq 的哨兵选项与「长文案走前置 markdown」。actions → buttons (命名与 buttons / choice 并列, 不再叫「动作」, 动作是 CardAction)。
//  2. CardAction.selections 由 string[] 改成 [{question, ids}] —— 今天的 selected_items 带 question_key, 多题时要分得清 (askq 只用第一题, codex 审查卡 name:"action")。
//  3. Addr 不含 container: 容器 (企微频道) 在 room 层是 kind "container", 传输层只是一个群地址 (createThread 吃容器的原生 id), 否则 `chat:<topic_id>` 与群地址无法互逆。
//  4. 加 Transport.inboundRoom (适配器遗留钩子, 企微 opk 帖子配对): 设计 §3 resolveInboundRoom 里「适配器遗留钩子」一环的落点。
//  5. SendResult 加 msgIds (分块发出多条; msgId = 第一条); retryable=true 才值得重试 (限频 / 掉线), 缺省 / false = 重试无用 (被拒 / 无权限)。
//  6. updateCard 的目标分 CardAction (点击带来的句柄, 企微 5s 窗口内) 与 CardRef (任意时刻, 靠 msgId; 企微超窗 → false)。
//  7. lifecycle 不单设 onReconnected: 「down → up」就是重连, 收尾 (企微 sweepStaleStreams) 由订阅方在 up 时做。
//  8. OutFile 与 shared/room.ts FileRef 同形 ({path, kind, name}) —— 账本行里的 files 可直接当 OutFile 发。
// 10. Placeholder.open 加可选首帧文本 md、新增可选 update (非终态刷新) —— P2-cut-bridge 补: mirror-bridge 的 brief 占位气泡今天 ack 就写「详情链接头 …」(finish=false)、
//     途中反复刷 CoT 进度 (finish=false)、收口 finish=true; 契约原先只有「…」/ 收口两端, 照着改会丢掉链接入口与进度。两处都向后兼容 (旧实现 open(h) 仍满足类型, update 缺省 = 不刷新)。
//  9. 中立 md → 方言转换归适配器 (caps.markdown 只是声明), 契约不规定「中立 md」的语法; 卡片降级文本 cardToMarkdown 用最朴素的 md 子集 (粗体 / 引用 / 链接 / 列表)。

export { cardToMarkdown, cardMenuOf, cardAck, menuReplyToAction } from "./card.js";

export type TransportId = "wecom" | "weixin" | "feishu" | "slack";
export const TRANSPORT_IDS: readonly TransportId[] = ["wecom", "weixin", "feishu", "slack"];
export const isTransportId = (s: unknown): s is TransportId => typeof s === "string" && (TRANSPORT_IDS as readonly string[]).includes(s);

// ── 能力声明 ────────────────────────────────────────────────────────────────

export type MarkdownDialect = "wecom" | "lark" | "mrkdwn" | "plain";

export interface TransportCaps {
  /** 出站 markdown 方言; 中立 md → 方言由适配器转。 */
  markdown: MarkdownDialect;
  /** 单条文本上限 (字节), 分块阈值。 */
  maxTextBytes: number;
  /** silent = `open` 不落任何可见消息 (只是「正在输入」之类的指示, 之后任何一条答复自然收掉它), 调用方可以不持句柄放心 open;
   *  缺省 = open 会发出一条真消息 (飞书「处理中」卡 / Slack「⏳」消息 / 企微 stream), 必须由 cover / close 收口, 不持句柄就不许开。
   *  hold = daemon 在人话入站时开这张占位并持句柄收口 (daemon/bubble-table.ts: 第一条 re 它的 reply cover, 到期 / 关账 / reload 后 close); 只有声明了的传输才开,
   *  声明它 = 保证 cover / close 在真机上收得了口 (飞书卡)。Slack ⏳ 的 close 只是改字不撤回, 暂不声明。
   *  流式占位气泡; null = hub 不开占位 (此时 Transport.placeholder 必须不存在)。 */
  placeholder: { windowMs: number; silent?: boolean; hold?: boolean } | null;
  /** native 原生按钮卡 / menu 编号菜单降级 (人回数字) / none 不支持 (sendCard 退成纯文本)。 */
  cards: "native" | "menu" | "none";
  /** 点击后能改卡多久 (企微 5000); null = 不限或不支持改卡。 */
  cardUpdateWindowMs: number | null;
  /** 支持帖子 / 线程 room。 */
  threads: boolean;
  /** 能主动开新帖并拿回根帖 id (须 threads); 与 Transport.createThread 同进退。 */
  createThread: boolean;
  /** 入站引用带真消息 id (否则只有引用文本, 要靠 quotedRowIds 模糊回行)。 */
  replyToId: boolean;
  media: "upload-then-send" | "inline" | "none";
  /** 能拉容器历史 (read_channel); 与 Transport.history 同进退。 */
  history: boolean;
}

/** caps 内部自洽性检查 —— 返回问题列表 (空 = 自洽)。契约测试与适配器自检共用。 */
export const capsProblems = (c: TransportCaps): string[] => [
  ...(c.maxTextBytes > 0 ? [] : ["maxTextBytes 必须 > 0"]),
  ...(c.placeholder && !(c.placeholder.windowMs > 0) ? ["placeholder.windowMs 必须 > 0"] : []),
  ...(c.createThread && !c.threads ? ["createThread 需要 threads"] : []),
  ...(c.cardUpdateWindowMs !== null && c.cards === "none" ? ["cards:none 没有可改的卡, cardUpdateWindowMs 应为 null"] : []),
  ...(c.cardUpdateWindowMs !== null && !(c.cardUpdateWindowMs > 0) ? ["cardUpdateWindowMs 必须 > 0 或 null"] : []),
];

// ── 地址 / 出站 ─────────────────────────────────────────────────────────────

/** 地址: room 种类相关的部分, 由传输从 room id 解出 / 编码回去。chat / user / container / root 都是传输原生 id。 */
export type Addr =
  | { kind: "group"; chat: string }
  | { kind: "direct"; chat: string }
  | { kind: "thread"; container: string; root: string };

export type MediaKind = "image" | "file" | "voice" | "video";

/** 出站附件; 与 shared/room.ts FileRef 同形。 */
export interface OutFile { path: string; kind: MediaKind; name: string; caption?: string }

/** 入站附件的定位符: ref 只有适配器看得懂 (URL / `wxcdn:…` / file_key …); data 放适配器私有的解密材料 (企微 aesKey)。可 JSON 序列化。 */
export interface MediaRef { kind: MediaKind; ref: string; name?: string; mime?: string; size?: number; data?: unknown }

export interface OutMsg {
  /** 中立 markdown; 方言转换 / 分块 / 标题头由适配器 + 出站中间件做。 */
  md: string;
  files?: OutFile[];
  /** 引用某条 (有真 id 的传输用 id, 否则引文本)。 */
  quote?: { id?: string; text?: string };
  /** 显示名提示 (支持逐条署名的传输用; 绝大多数忽略)。 */
  author?: string;
}

export interface SendResult {
  ok: boolean;
  /** 第一条的原生消息 id (改卡 / 回评用)。 */
  msgId?: string;
  /** 分块发出时的全部 id。 */
  msgIds?: string[];
  reason?: string;
  /** true = 值得稍后重试 (限频 / 掉线); false / 缺省 = 重试无用 (被拒 / 无权)。ok:true 时忽略。 */
  retryable?: boolean;
}

/** 可序列化的回复句柄 (落盘过 reload), 内容只有适配器懂 —— 取代今天持久化的企微入站帧。 */
export interface ReplyHandle { transport: TransportId; /** 缺 = 默认账号。 */ account?: string; data: unknown }

// ── 入站 ────────────────────────────────────────────────────────────────────

/** 入站人话, 归一化后进 room 层; 下游不再见企微帧。 */
export interface HumanLine {
  transport: TransportId;
  /** 哪个账号收到的 (缺 = 默认账号); registry.roomOfLine 据此挑实例。 */
  account?: string;
  addr: Addr;
  /** 单聊 (首次接入 / claim 判单聊用)。 */
  isDm: boolean;
  /** id 已带命名空间 (飞书 `feishu:ou_…`; 企微旧 id 原样)。 */
  sender: { id: string; name?: string };
  msgId: string;
  /** 毫秒时间戳。 */
  at: number;
  text: string;
  files: MediaRef[];
  replyTo?: { id?: string; text?: string };
  mentionsBot: boolean;
  /** 被点名的其他人 (已带命名空间的 id)。 */
  mentionsOthers: string[];
  /** 开占位 / 被动回复用; 可 JSON 往返。 */
  handle?: ReplyHandle;
  /** 只给日志, 不进账本。 */
  raw?: unknown;
}

// ── 中立卡片 ────────────────────────────────────────────────────────────────

/** 企微 style 1 / 3 / 4 → primary / danger / default。 */
export type ButtonTone = "primary" | "danger" | "default";

export interface CardButton {
  /** 点击回传的键 (今天的 event_key); 终态按钮也要有 (企微要求每个按钮有 key)。 */
  key: string;
  label: string;
  tone?: ButtonTone;
  /** 终态指示按钮: 点了无业务效果, 适配器可画成禁用 / 纯文字。 */
  inert?: boolean;
}

export interface CardOption {
  id: string;
  /** 完整文案。 */
  label: string;
  /** 版面紧张的渲染 (企微卡上的 A / B / C) 用的短标; 缺省用 label。 */
  short?: string;
  /** 一句说明 (askq 的 description)。 */
  hint?: string;
  /** 选它就应取消其他选项 (askq 的「聊聊 / 去 CLI」哨兵)。 */
  exclusive?: boolean;
}

export interface CardChoice {
  /** 题目键 (今天的 question_key), 回传在 CardAction.selections[].question。 */
  name: string;
  multi: boolean;
  options: CardOption[];
  /** 提交按钮: 点它才算作答 (今天的 submit_button); label 可以是状态文案 (codex 审查卡)。 */
  submit: { key: string; label: string };
}

export interface Card {
  /** = 今天的 task_id / reqId / batchId; 点击回调与改卡都按它。 */
  id: string;
  /** 身份位 (`👮 .name`); alert = 危险 (红)。 */
  from?: { label: string; tone?: "normal" | "alert" };
  title: string;
  subtitle?: string;
  /** 长正文 markdown (plan 计划正文 / askq 题面)。 */
  body?: string;
  /** 引用区: 命令 / 参数体; url = 整块可点跳详情页。 */
  quote?: { text: string; url?: string };
  /** 元信息行 (危险 / 审核)。 */
  facts?: Array<{ label: string; value: string }>;
  links?: Array<{ label: string; url: string }>;
  /** 按钮卡的按钮 (与 choice 二选一; 都没有 = 纯展示卡)。 */
  buttons?: CardButton[];
  /** 选择卡 (askq / codex 审查): 单 / 多选 + 提交。 */
  choice?: CardChoice;
  /** 次要动作 (企微右上「⋯」): 纯展示类, 不 resolve。 */
  menu?: { label?: string; items: Array<{ key: string; label: string }> };
}

/** 一次作答: 某一题选中的选项 id。 */
export interface Selection { question: string; ids: string[] }

/** 点击事件, 取代今天 4 个 `event.template_card_event` 监听器各自拆的企微帧。 */
export interface CardAction {
  transport: TransportId;
  /** 缺 = 默认账号。 */
  account?: string;
  /** = Card.id (今天的 task_id)。 */
  card: string;
  /** = 按钮 / 提交键 / 菜单项的 key (今天的 event_key)。 */
  key: string;
  /** 选择卡: 各题选中的 id (今天的 selected_items, 已拆平); 按钮卡为空数组。 */
  selections: Selection[];
  /** 点击人 (带命名空间的 id)。 */
  actor: string;
  /** 毫秒时间戳。 */
  at: number;
  /** 卡所在的地址 (传输给得出时)。 */
  addr?: Addr;
  /** 改卡 / 被动回复用的句柄 (企微: 点击帧, 仅 cardUpdateWindowMs 内有效)。 */
  handle: ReplyHandle;
}

/** 不靠点击也能定位一张已发出的卡 (靠 msgId 改卡; 企微超窗 → updateCard 返回 false)。 */
export interface CardRef { transport: TransportId; card: string; addr: Addr; msgId?: string }

/** 某一题选中的 id (question 缺省 = 第一题)。 */
export const pickedIds = (a: Pick<CardAction, "selections">, question?: string): string[] =>
  (question === undefined ? a.selections[0] : a.selections.find((s) => s.question === question))?.ids ?? [];

// ── 传输 ────────────────────────────────────────────────────────────────────

export type LifecycleState = "up" | "down" | "kicked" | "fatal";

export interface InboundSink {
  message(l: HumanLine): void;
  /** 返回的 promise (可选) = 这次点击的各处理器都跑完了; 需要「在点击回调里同步回新卡」的传输 (飞书 3s 回调响应) 用它判断「没人要改卡」, 别的传输忽略返回值。 */
  action(a: CardAction): void | Promise<void>;
  lifecycle(e: { transport: TransportId; account?: string; state: LifecycleState; reason?: string }): void;
}

export interface TransportStatus { up: boolean; detail?: Record<string, unknown> }

export type DownloadResult = { ok: true; path: string } | { ok: false; reason: string };

export interface Placeholder {
  /** 以入站句柄开一个占位气泡; 返回新句柄 (之后 update / cover / close 用), 开不了 = undefined。
   *  md = 首帧文本 (缺省 "…"): mirror-bridge 的 brief 气泡一开始就要带详情链接头, 不能只是一个「…」。 */
  open(h: ReplyHandle, md?: string): Promise<ReplyHandle | undefined>;
  /** 非终态刷新气泡 (finish=false): 进度行 / CoT。可选 —— 没有这个能力的传输 (微信 typing、只能一次性收口的) 缺省, 调用方静默跳过。
   *  返回是否写成; 过窗口 / 句柄失效 = false, 不抛。 */
  update?(h: ReplyHandle, md: string): Promise<boolean>;
  /** 用答复覆盖占位 (收口)。 */
  cover(h: ReplyHandle, md: string): Promise<boolean>;
  /** 窗口到点 / reload 后收尾。 */
  close(h: ReplyHandle): Promise<void>;
}

export interface HistoryQuery { query?: string; limit?: number; since?: number; until?: number }

export interface Transport {
  /** 传输种类 (不是实例): 同一种类可有多个账号。 */
  readonly id: TransportId;
  /** 账号名 (shared/account-ns.ts); 缺 = 默认账号。registry 键 = instanceKey(id, account)。 */
  readonly account?: string;
  readonly caps: TransportCaps;

  /** 这个 room id 归不归我。 */
  owns(room: string): boolean;
  /** room id → 原生地址; 不归我或不是可发的 room = undefined。 */
  addrOf(room: string): Addr | undefined;
  /** 与 addrOf 互逆: roomOf(addrOf(r)) === r (r 归我时)。 */
  roomOf(addr: Addr): string;
  /** 适配器遗留钩子: 入站行该落哪个 room (企微 `opk` 帖子配对); undefined = 用 roomOf(line.addr)。 */
  inboundRoom?(l: HumanLine): string | undefined;

  start(sink: InboundSink): Promise<void>;
  stop(): Promise<void>;
  status(): TransportStatus;
  /** 此刻能不能往这个 room 发 (连接 / 登录态 / 频控)。 */
  reachable(room: string): boolean;

  /** 发文本 (含附件)。不抛: 失败 = {ok:false, reason, retryable}。 */
  send(addr: Addr, m: OutMsg): Promise<SendResult>;
  /** 在容器里开新帖并拿回根帖 id (caps.createThread 为 true 才有)。 */
  createThread?(container: string, m: OutMsg): Promise<SendResult & { root?: string }>;
  /** 流式占位气泡 (caps.placeholder 非 null 才有)。 */
  placeholder?: Placeholder;
  /** 发卡。caps.cards 为 "none" 时退成 cardToMarkdown 纯文本; "menu" 时发编号菜单并自己把人回的数字翻成 CardAction。 */
  sendCard(addr: Addr, c: Card): Promise<SendResult>;
  /** 卡该落哪 (企微帖子里的卡改投提问者单聊这类规则住这里)。 */
  cardTarget?(addr: Addr, asker?: string): Addr;
  /** 用整张新卡替换旧卡 (卡型可变: vote → button)。超窗 / 不支持 = false, 不抛。 */
  updateCard(on: CardAction | CardRef, c: Card): Promise<boolean>;
  /** 取入站附件到本地。不抛: 失败 = {ok:false, reason}。 */
  download(ref: MediaRef): Promise<DownloadResult>;
  /** 拉容器历史 (caps.history 为 true 才有); 返回可直接给模型看的纯文本。
   *  container 是传输自己认的引用: 容器 room id (整个容器) 或话题 room id (只这一个话题; 传输有按话题拉的接口就该用它)。 */
  history?(container: string, q: HistoryQuery): Promise<string>;
  /** 这个 room id 是不是「容器」(话题群 / 频道): 它自己没有 room, 只是开新话题的虚地址 —— `chat_say` 到它 = createThread。
   *  与 group 同形的 id 要查传输才分得出 (飞书: chat_mode / group_message_type), 所以是 async; 查不到 = false (退回普通群发送)。 */
  isContainer?(room: string): Promise<boolean>;
  /** 人名解析 (可选)。 */
  resolveName?(id: string): Promise<string | undefined>;
}

/** 只在 open 不落可见消息的传输 (caps.placeholder.silent: 微信「正在输入」) 上开占位; 会落真消息的 (飞书卡 / Slack ⏳) 没人持句柄收口, 不开。永不抛。 */
export const openSilentPlaceholder = async (t: Transport | undefined, h: ReplyHandle | undefined): Promise<boolean> => {
  if (!t || !h || !t.caps.placeholder?.silent || !t.placeholder) return false;
  try { await t.placeholder.open(h); return true; } catch { return false; }
};
