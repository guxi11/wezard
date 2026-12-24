// Outbound message handler for /message endpoint (used by `wezard send` & MCP).
import type { WSClient } from "@wecom/aibot-node-sdk";
import type { Logger } from "pino";
import type { Handler } from "./http.js";
import { json, readBody } from "./http.js";
import { reachable } from "./reach.js";
import { baseOfKey, withTagHeader } from "../shared/session-label.js";
import { withMessageFooter, type MessageFooterPolicy } from "../shared/message-footer.js";
import { parseTopicRoomId, topicRoomId } from "../shared/topic-room.js";
import type { MsgRow } from "../shared/room.js";
import type { OutboundMiddleware, TransportRegistry } from "./transports.js";
import { hasVisibleBody, recordLastResponse, untilUp } from "./last-response.js";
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

/** 「这一句话怎么进群」的唯一出口 (v3 §7 出站接缝): 给定会话 target (可带 #tag) 与
 *  正文, 加上气泡头交给人。现在走企微 markdown 直发; 将来「群聊严格治理」切显式工具
 *  出站 (chat_say / chat_reply) 时, 只改这一处 —— 所有进群路径 (wezard send / MCP 推送 /
 *  定时任务预告 / 学徒入群) 都必须经过这里, 不许各自直呼 client.sendMessage。 */
export const deliverToChat = async (
  client: WSClient,
  chatKey: string,
  content: string,
  log?: Logger,
): Promise<boolean> => {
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
  policy: (chatid: string) => MessageFooterPolicy | undefined;
  /** 企微长连接是否在线 (等连接用)。 */
  up: () => boolean;
  log?: Logger;
  waitMs?: number;
}

export const chatOutboundMiddleware = (d: ChatGateDeps): OutboundMiddleware => {
  /** 出站的最终正文: before 算好、after 记账时取回 (after 拿不到正文; 同一次 send 的 ctx 是同一个对象)。 */
  const finals = new WeakMap<object, string>();
  return {
    name: "chat-gate",
    before: async (ctx, m) => {
      if (ctx.transport === "wecom") await untilUp(d.up, d.waitMs);
      // 帖子出站 = send_reply / send_post 直连, 一直没经过 SDK footer: 署名收尾以 room 为 principal 补一遍 (无头的正文原样放过);
      // 群 / 单聊与 tracker 同口径。
      const md = ctx.addr.kind === "thread" ? withBubbleFooter(m.md, ctx.room) : withMessageFooter(m.md, d.policy(ctx.addr.chat));
      if (md.trim() && hasVisibleBody(md)) {
        finals.set(ctx, md);
        return { ...m, md };
      }
      // 正文是空 / 只剩一个光秃秃的头: 文本不发; 随行的文件仍照发 (tracker 的 gate 只管 markdown 推送, 媒体另走)。
      if (m.files?.length) return { ...m, md: "" };
      d.log?.warn({ room: ctx.room, len: md.length }, "chat-gate: dropped empty push (no visible body)");
      return { drop: "no visible body" };
    },
    after: (ctx, r) => {
      const md = finals.get(ctx);
      if (r.ok && md && ctx.addr.kind !== "thread") recordLastResponse(ctx.addr.chat, md);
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
 *  残留一条 `🧙 tpmt-100: …`)。入站决定挂不挂占位气泡时按它判。 */
export const topicOutboundSource = (source: string, d: Pick<OutboundDeps, "isTopic" | "postRefOf" | "topicRefOf">): boolean =>
  !!(d.topicRefOf?.(source) ?? parseTopicRoomId(source)) || !!d.postRefOf(source) || d.isTopic(source);

/** plan → 交给 registry 的 room id: 帖子 (含旧 chat:<opk> 配对) 统一成 `topic:<T>/<P>` —— 适配器认它是 thread 地址、评论根帖;
 *  群 / 单聊就是源本身。wx / 存档频道 (评论某条老帖需要 post 级定位, 契约没有) 返回 undefined, 由调用方走旧路。 */
export const registryRoomOf = (plan: OutboundPlan, source: string): string | undefined =>
  plan.via === "post" ? topicRoomId(plan.channel, plan.post)
  : plan.via === "group" ? source
  : undefined;
