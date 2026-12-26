// Outbound message handler for /message endpoint (used by `corps send` & MCP).
import type { WSClient } from "@wecom/aibot-node-sdk";
import type { Logger } from "pino";
import type { Handler } from "./http.js";
import { json, readBody } from "./http.js";
import { DEFAULT_ACCOUNT, isNamedWecom, parseNs } from "../shared/account-ns.js";
import { reachable } from "./reach.js";
import { baseOfKey, withTagHeader } from "../shared/session-label.js";
import { withMessageFooter, withoutMessageFooter, type MessageFooterPolicy } from "../shared/message-footer.js";
import { splitMarkdown } from "../shared/md-chunk.js";
import { headed, rawTagHeader } from "../shared/session-label.js";
import { parseTopicRoomId, topicRoomId } from "../shared/topic-room.js";
import type { MsgRow } from "../shared/room.js";
import type { OutCtx, OutboundMiddleware, TransportRegistry } from "./transports.js";
import { hasVisibleBody, lastKeyOf, recordLastResponse, untilUp } from "./last-response.js";
import { basename } from "node:path";
import { statSync } from "node:fs";
import { kindOf, planMedia, type MediaSpec, type Planned, type SendMedia } from "./media.js";
import { withBubbleFooter } from "./message-format.js";

// Strip principal prefix (`user:` / `chat:`) AND `#tag` suffix so callers
// can pass daemon-internal target keys (`user:xxx#foo`) verbatim; the WeCom
// SDK only accepts bare chatid/userid.
const stripPrefix = (s: string): string => {
  const i = s.indexOf(":");
  const rest = i >= 0 ? s.slice(i + 1) : s;
  const h = rest.indexOf("#");
  return h >= 0 ? rest.slice(0, h) : rest;
};

interface MsgReq {
  chat: string;
  text?: string;
  markdown?: string;
}

/** 带命名空间的 room (`wecom@old:alice` / `feishu:…`) 走到「退回默认企微 client」这一步 = registry 里没有认领它的实例 (账号被删 / 被拒 / 未配置)。
 *  默认 client 的 stripPrefix 只剥第一段前缀, 会把 `wecom@old:user:alice` 剥成 `alice` 发给默认 bot 的同名人 —— 发错 bot。所以一律拒绝, 回原因。 */
export const unclaimedRefusal = (room: string): string | undefined => {
  const ns = parseNs(room);
  return ns ? `账号 ${ns.account === DEFAULT_ACCOUNT ? ns.kind : `${ns.kind}@${ns.account}`} 未配置或未连接` : undefined;
};

/** 「这一句话怎么进群」的唯一出口 (v3 §7 出站接缝): 给定会话 target (可带 #tag) 与
 *  正文, 加上气泡头交给人。现在走企微 markdown 直发; 将来「群聊严格治理」切显式工具
 *  出站 (chat_say / chat_reply) 时, 只改这一处 —— 所有进群路径 (corps send / MCP 推送 /
 *  定时任务预告 / 学徒入群) 都必须经过这里, 不许各自直呼 client.sendMessage。 */
export const deliverToChat = async (
  client: WSClient,
  chatKey: string,
  content: string,
  log?: Logger,
): Promise<boolean> => {
  const refused = unclaimedRefusal(baseOfKey(chatKey));
  if (refused) {
    log?.error({ chatKey, reason: refused }, "deliverToChat refused: namespaced room has no transport");
    return false;
  }
  try {
    await client.sendMessage(stripPrefix(chatKey), {
      msgtype: "markdown",
      markdown: { content: withTagHeader(chatKey, content) },
    });
    return true;
  } catch (e) {
    log?.error({ err: (e as Error).message, chatKey }, "deliverToChat failed");
    return false;
  }
};

export const makeMessageHandler = (client: WSClient, log: Logger, registry?: TransportRegistry): Handler => {
  return async (req, res) => {
    const body = (await readBody(req)) as Partial<MsgReq>;
    const chat = body.chat ?? "";
    const content = body.markdown ?? body.text ?? "";
    if (!chat || !content) {
      json(res, 400, { ok: false, error: "missing chat or text" });
      return;
    }
    // registry 认得出地址的 chat (企微群 / 单聊 / 帖子) 走 of(room).send —— 头与 chatid 剥前缀都在这条路径里;
    // 认不出的 (微信 chat:wx_…: 还没有适配器) 退回旧接缝 deliverToChat, 不让微信路径断。
    const room = baseOfKey(chat);
    const t = registry?.of(room);
    if (registry && t?.addrOf(room)) {
      if (!t.reachable(room)) {
        json(res, 503, { ok: false, error: "ws_disconnected" });
        return;
      }
      const r = await registry.send(room, { md: withTagHeader(chat, content) });
      if (r.ok) {
        log.info({ chat, len: content.length }, "tx markdown");
        json(res, 200, { ok: true });
      } else {
        log.error({ chat, reason: r.reason }, "message send failed");
        json(res, 502, { ok: false, error: "send failed" });
      }
      return;
    }
    const refused = unclaimedRefusal(room);
    if (refused) {
      json(res, 404, { ok: false, error: refused });
      return;
    }
    if (!reachable(client, chat)) {
      json(res, 503, { ok: false, error: "ws_disconnected" });
      return;
    }
    // 进群出站走唯一接缝 deliverToChat (§7); 接缝内部负责 #tag 头与 chatid 剥前缀。
    if (await deliverToChat(client, chat, content, log)) {
      log.info({ chat, len: content.length }, "tx markdown");
      json(res, 200, { ok: true });
    } else {
      json(res, 502, { ok: false, error: "send failed" });
    }
  };
};

// ── registry 出站中间件 ───────────────────────────────────────────────────
// 原先由 last-response.ts 的 installResponseTracker 在 SDK 包装层做的三件事, 对 registry 出站原样重做一遍 (对传输一视同仁):
//   ① 主动推送前等连接 (reload 窗口), ② 尾部署名 footer + 空消息 gate (无可见正文不下发), ③ 记「最后一条」(入站 quote 去重读它)。
// tracker 自己还在 —— approval / mirror-bridge / ask 仍直调 client.replyStream / sendMessage 并依赖它 (cut-cards / cut-bridge 才改)。
// 两套共用 last-response.ts 的 hasVisibleBody / untilUp / 记账表, 不各写一份。
export interface ChatGateDeps {
  /** 群 / 单聊 chatid (裸 id, 含 ~bot) 的 footer 口径 = responseFormatPolicy 绑好 cfg 与 urlOf; undefined = 不挂 footer (微信)。 */
  policy: (chatid: string, ctx?: OutCtx) => MessageFooterPolicy | undefined;
  /** 这条出站走的企微长连接是否在线 (等连接用); ctx.account 是命名企微实例时看那条连接, 缺 = 默认 bot。 */
  up: (ctx?: OutCtx) => boolean;
  /** 这条出站的实例已被摘 (命名企微 stopped / failed / kicked): 不等连接, 直接让适配器立即失败。缺省 = 都等。 */
  detached?: (ctx: OutCtx) => boolean;
  log?: Logger;
  waitMs?: number;
  /** 单条文本上限 (字节; = 传输的 caps.maxTextBytes, 热配置所以是函数)。超过就在这里分页, 每页各带头尾。缺省 = 不分页。 */
  maxBytes?: () => number;
}

const bytesOf = (s: string): number => Buffer.byteLength(s, "utf8");
/** 序号 ` 12/34` 最坏占的字节 (头里补页码用)。 */
const SEQ_SLACK = 8;

/** 超长正文按页拆: 页页以作者头开头 (带 `i/n` 页码)、以 footer 收尾。
 *  footer 在适配器分块**之前**加的话只有最后一块有尾、只有第一块有头 —— 同群里别的 corps 机器人认「以 footer 收尾」丢掉机器人气泡
 *  (`endsWithBotFooter`), 中间几页会被当成人话唤醒它的 wizard。所以拆页必须在这里 (知道头与尾), 适配器的分块对已经放得下的页是空操作。
 *  `footer` = 对一段「头 + 正文」补尾 (群: withMessageFooter 的 policy; 帖子: 以 room 为 principal)。 */
export const paginate = (md: string, maxBytes: number, footer: (raw: string) => string): string[] => {
  const whole = footer(md);
  if (!(maxBytes > 0) || bytesOf(whole) <= maxBytes) return [whole];
  const clean = withoutMessageFooter(md);
  const h = rawTagHeader(clean);
  const head = h?.header.trimEnd() ?? "";
  const body = h ? h.body : clean;
  // 每页的固定开销 = 头 + footer: 拿一页最小正文过一遍实际的补尾函数量出来。
  const overhead = bytesOf(footer(headed(head, "x"))) - 1 + SEQ_SLACK;
  const pieces = splitMarkdown(body, Math.max(200, maxBytes - overhead)).filter((p) => p.trim());
  if (pieces.length <= 1) return [whole];
  return pieces.map((p, i) => footer(headed(head ? `${head} ${i + 1}/${pieces.length}` : "", p)));
};

export const chatOutboundMiddleware = (d: ChatGateDeps): OutboundMiddleware => {
  /** 出站的最终正文: before 算好、after 记账时取回 (after 拿不到正文; 同一次 send 的 ctx 是同一个对象)。 */
  const finals = new WeakMap<object, string>();
  return {
    name: "chat-gate",
    before: async (ctx, m) => {
      if (ctx.transport === "wecom" && !d.detached?.(ctx)) await untilUp(() => d.up(ctx), d.waitMs);
      // 帖子出站 = send_reply / send_post 直连, 一直没经过 SDK footer: 署名收尾以 room 为 principal 补一遍 (无头的正文原样放过);
      // 群 / 单聊与 tracker 同口径。
      const footer = (raw: string): string => (ctx.addr.kind === "thread" ? withBubbleFooter(raw, ctx.room) : withMessageFooter(raw, d.policy(ctx.addr.chat, ctx)));
      const md = footer(m.md);
      if (md.trim() && hasVisibleBody(md)) {
        // 文件只随第一页发出 (其余页是纯文本续页)。
        const pages = paginate(m.md, d.maxBytes?.() ?? 0, footer);
        finals.set(ctx, pages.at(-1) ?? md);
        return pages.length <= 1 ? { ...m, md } : pages.map((p, i) => ({ ...m, md: p, ...(i === 0 ? {} : { files: [] }) }));
      }
      // 正文是空 / 只剩一个光秃秃的头: 文本不发; 随行的文件仍照发 (tracker 的 gate 只管 markdown 推送, 媒体另走)。
      if (m.files?.length) return { ...m, md: "" };
      d.log?.warn({ room: ctx.room, len: md.length }, "chat-gate: dropped empty push (no visible body)");
      return { drop: "no visible body" };
    },
    after: (ctx, r) => {
      const md = finals.get(ctx);
      // 带命名空间的 room 整串当键 (lastKeyOf, 入站 getLastResponse 读同一个键): 两个 bot 各自的单聊 / 同名 userid 不串; 默认企微仍是裸 chatid
      if (r.ok && md && ctx.addr.kind !== "thread") recordLastResponse(lastKeyOf(ctx.room, ctx.addr.chat), md);
    },
  };
};

// ── 出站分路 (企微侧) ──────────────────────────────────────────────────────
// 从 shared/room.ts 迁出: 「这一行走企微的哪条路」是传输的事, room 内核不该知道 (via wx / channel / post / group 全是企微 + 微信的词汇)。
// 纯函数, 原样搬来 (tests/topic-room-of.test.ts / outbound-src.test.ts 钉住); 等微信 / 频道各有适配器后随它们落到适配器里。

export type OutboundPlan =
  | { via: "wx"; chatId: string }
  | { via: "channel"; topicId: string; action: "post" | "reply"; post?: string }
  | { via: "post"; channel: string; post: string }
  | { via: "group"; chatId: string };

export interface OutboundDeps {
  /** 自管道 (wx) 是否接管这个裸 chat id。 */
  wxOwns: (chatId: string) => boolean;
  /** 该 base 是不是频道 (chat:<topic_id>)。 */
  isTopic: (base: string) => boolean;
  /** 帖子 base 的 {频道, 根帖} (channel-posts 映射); 没配对 = undefined。 */
  postRefOf: (base: string) => { channel: string; post: string } | undefined;
  /** 频道 room 里这行该评论哪条帖 (现行 channelOutboundOf 口径); 缺省 = 发新帖。 */
  channelAction?: (row: MsgRow) => { action: "post" } | { action: "reply"; post: string };
  /** topic room id 的拆分 (频道 id 可能含 `/`, 需要已知频道表定界); 缺省 = parseTopicRoomId。 */
  topicRefOf?: (room: string) => { channel: string; post: string } | undefined;
}

/** 目标源 → 传输 (设计稿 §4.2 表): topic room > wx > (存档) 频道 room > 旧帖子 (有配对) > 群。
 *  topic room (`topic:<T>/<P>`) 的企微侧地址就在 id 里: 一律评论根帖, 与 row.kind 无关 (回话 / 主动说 /
 *  文件 / notify 都是评论区的一条), 不查任何映射。旧帖子源仍查 channel-posts 的 {频道, 根帖}。 */
export const planOutbound = (source: string, row: MsgRow, d: OutboundDeps): OutboundPlan => {
  const topic = d.topicRefOf?.(source) ?? parseTopicRoomId(source);
  if (topic) return { via: "post", channel: topic.channel, post: topic.post };
  const chatId = source.replace(/^(user|chat|group):/, "");
  if (d.wxOwns(chatId)) return { via: "wx", chatId };
  if (d.isTopic(source)) {
    const topicId = source.replace(/^chat:/, "");
    const a = d.channelAction?.(row) ?? { action: "post" as const };
    return a.action === "reply" ? { via: "channel", topicId, action: "reply", post: a.post } : { via: "channel", topicId, action: "post" };
  }
  const ref = d.postRefOf(source);
  if (ref) return { via: "post", channel: ref.channel, post: ref.post };
  return { via: "group", chatId };
};

/** 占位气泡只该被「答复就发在本聊天里」的源覆盖。帖子 / 频道 room 在企微侧的地址是评论区的
 *  一条: 覆盖走 replyStream 到帖子原生的 aibot 会话, 帖子下看不到答复, 而且这条 stream 回复
 *  会带上入站帧的整帖引用 —— 企微客户端画不出来, 正文尾部落一行「[不支持的内容]」。 */
export const mayCoverPlaceholder = (plan: OutboundPlan): boolean =>
  plan.via !== "post" && plan.via !== "channel";

/** 这个源 (room id / 人话行的发生源) 的答复是否只能落进频道评论区 (帖子 / 频道 room)。
 *  这些源上的占位气泡**开不得**: 覆盖是唯一收口路径 (见 mayCoverPlaceholder), 它被禁掉之后
 *  那条 `…` 流气泡就永远没人 finish —— 企微里留一个不会消失的「…」(2026-12-05 人报: 频道里
 *  残留一条 `👮 tpmt-100: …`)。入站决定挂不挂占位气泡时按它判。 */
export const topicOutboundSource = (source: string, d: Pick<OutboundDeps, "isTopic" | "postRefOf" | "topicRefOf">): boolean =>
  !!(d.topicRefOf?.(source) ?? parseTopicRoomId(source)) || !!d.postRefOf(source) || d.isTopic(source);

/** 一行带的文件走哪条路 (每个文件只许发一次):
 *  - topic-media: 存档频道 —— 素材先换 media_id, 随 send_post / send_reply 一起带 (旧路);
 *  - with-text:  帖子 —— 文件随 registry.send 的 files 交给适配器 (它自己上传、挂在第一条评论上), 不得再另走 sendMedia
 *                (topic: / 旧 chat:<opk> 帖子房上 sendMediaMessage 要么被拒要么落进帖子原生会话「[不支持的内容]」);
 *  - send-media: 群 / 微信 —— 逐个 sendMedia, 之后才是文本。 */
export const fileRouteOf = (plan: OutboundPlan): "topic-media" | "with-text" | "send-media" =>
  plan.via === "channel" ? "topic-media" : plan.via === "post" ? "with-text" : "send-media";

/** plan → 交给 registry 的 room id: 帖子 (含旧 chat:<opk> 配对) 统一成 `topic:<T>/<P>` —— 适配器认它是 thread 地址、评论根帖;
 *  群 / 单聊就是源本身。wx / 存档频道 (评论某条老帖需要 post 级定位, 契约没有) 返回 undefined, 由调用方走旧路。 */
export const registryRoomOf = (plan: OutboundPlan, source: string): string | undefined =>
  plan.via === "post" ? topicRoomId(plan.channel, plan.post)
  : plan.via === "group" ? source
  : undefined;

// ── 出站媒体: 飞书 / Slack 随 registry.send 的 files 走 ────────────────────
/** 媒体的唯一入口 (SendMedia) 的分流: 企微 / 微信照旧 (`inner`, 各带自己的上限与校验), 其余传输 (飞书 / Slack) 把文件随 registry.send 的 files 交给适配器 —— 它们没有企微式的
 *  uploadMedia → sendMediaMessage 两步; 文本为空时 chat-gate 放文件过 (md 置空)。校验只做通用的 (绝对路径 / 存在 / 普通文件), 各平台的大小上限是适配器 / 平台自己的事。 */
export const routeRegistryMedia = (
  reg: Pick<TransportRegistry, "of" | "send">,
  inner: { send: SendMedia; plan: (target: string, spec: MediaSpec) => Planned },
): { send: SendMedia; plan: (target: string, spec: MediaSpec) => Planned } => {
  // 命名企微 (id 仍是 wecom, 但连接不是默认 client): 文件随 registry.send 交给它自己的适配器 (用它的长连接上传), 不能走绑死默认 client 的 inner
  const namedWecom = (target: string): boolean => {
    const t = reg.of(baseOfKey(target));
    return !!t && isNamedWecom({ transport: t.id, ...(t.account ? { account: t.account } : {}) });
  };
  const foreign = (target: string): boolean => {
    const t = reg.of(baseOfKey(target));
    return !!t && ((t.id !== "wecom" && t.id !== "weixin") || namedWecom(target));
  };
  /** 通用预检 (飞书 / Slack: 各平台的大小上限是适配器 / 平台自己的事); 命名企微走企微的 planMedia (类型 / 大小上限与默认 bot 同口径, 超限在这里就拒, 不等到上传才报错)。 */
  const plan = (spec: MediaSpec, wecom: boolean): Planned => {
    if (wecom) return planMedia(spec);
    if (!spec.path.startsWith("/")) return { ok: false, reason: `path 要写绝对路径: ${spec.path}` };
    try {
      const st = statSync(spec.path);
      if (!st.isFile()) return { ok: false, reason: `不是普通文件: ${spec.path}` };
      const name = spec.name?.trim() || basename(spec.path);
      return { ok: true, kind: spec.kind ?? kindOf(name), name, bytes: Number(st.size) };
    } catch { return { ok: false, reason: `文件不存在: ${spec.path}` }; }
  };
  return {
    plan: (t, s) => (foreign(t) ? plan(s, namedWecom(t)) : inner.plan(t, s)),
    send: async (t, s) => {
      if (!foreign(t)) return inner.send(t, s);
      const p = plan(s, namedWecom(t));
      if (!p.ok) return p;
      const r = await reg.send(baseOfKey(t), { md: "", files: [{ path: s.path, kind: p.kind, name: p.name }] });
      return r.ok ? { ok: true, kind: p.kind, name: p.name, bytes: p.bytes } : { ok: false, reason: r.reason ?? "send failed" };
    },
  };
};
