// 企微 Transport 适配器 (corps 阶段 2 · P2-wecom): 第一个照 shared/transport.ts 契约实现的传输。
//
// **本节点不接线**: 没有任何调用方用它, daemon/index.ts 也不 `register` 它 —— approval / ask / mirror-bridge / inbound 与
// monkey-patch 栈 (installChannelTransport / weixin-port / last-response) 原样工作。后面 cut-room / cut-cards / cut-bridge 三个节点
// 才把调用方改到这里。所以这里的一切出站都**委托现有函数** (channel.ts 的 sendTopic* / readChannel, aibot-media.ts, reach.ts),
// 自己只做「中立形状 ↔ 企微形状」的翻译 (addr.ts / card.ts / inbound.ts / mention.ts 都是纯函数)。
//
// 能力 (如实): 企微 markdown、分块阈值 = wrc.mirror.chunkBytes (热配置, caps 是 getter)、占位气泡窗口 350s (= mirror-bridge HARD_TIMEOUT_MS)、
// 原生按钮卡 + 5s 改卡窗口、threads / createThread / history (频道)、没有 replyToId (引用只有文本)、媒体先上传后发。
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { WSAuthFailureError, WSReconnectExhaustedError, type WSClient } from "@wecom/aibot-node-sdk";
import type { Logger } from "pino";
import type { Config } from "../../../shared/config.js";
import { splitMarkdown } from "../../../shared/md-chunk.js";
import { expandHome } from "../../../shared/paths.js";
import type {
  Addr, Card, CardAction, CardRef, DownloadResult, HistoryQuery, HumanLine, InboundSink, MediaRef, OutFile, OutMsg, Placeholder,
  ReplyHandle, SendResult, Transport, TransportCaps, TransportStatus,
} from "../../../shared/transport.js";
import { aibotSendMedia, downloadAibotMedia, uploadMediaId } from "../../aibot-media.js";
import { fetchMedia, isTopicChat, lastAskerOf, readChannel, sendTopicPostRaw, sendTopicReply, type TopicMedia } from "../../channel.js";
import { postIdOfBody } from "../../channel-newpost.js";
import { knownChannels, postRefOf, topicRoomOf } from "../../channel-posts.js";
import { errText } from "../../last-response.js";
import { inboxName, saveToInbox, sniffExt } from "../../media.js";
import { reachable } from "../../reach.js";
import type { DaemonWs } from "../../ws.js";
import { DEFAULT_ACCOUNT, validAccountName } from "../../../shared/account-ns.js";
import { isTerminalWsPhase } from "../../../shared/transport-view.js";
import { defaultWecomAddr, makeNamedWecomAddr } from "./addr.js";
import { cardActionOf, cardPrelude, renderTemplateCard, type RenderLimits, type WecomClickHandle } from "./card.js";
import { clone, type Frame } from "./frame.js";
import { humanLineOf } from "./inbound.js";

/** 占位气泡 (流式 stream) 的有效窗口: 企微 stream 约 6 分钟过期, 取 350s —— 与 mirror-bridge.ts 的 HARD_TIMEOUT_MS 同值 (测试钉住)。 */
export const WECOM_PLACEHOLDER_WINDOW_MS = 350_000;
/** 点击事件帧的 req_id 只能用来改卡, 且只在 5s 内有效 (approval.ts 的 installApprovalEventListener 同口径)。 */
export const WECOM_CARD_UPDATE_WINDOW_MS = 5_000;

/** daemon 才知道的「这个帖子现在落哪个 room」的事实 (账本在 daemon 手里); 缺省 = 都不存在, 帖子一律落新口径 `topic:<T>/<P>`。 */
export interface TopicRoomFacts {
  roomOfSource?: (source: string) => string | undefined;
  roomExists?: (room: string) => boolean;
  roomKind?: (room: string) => string | undefined;
}

export interface WecomDeps {
  client: WSClient;
  cfg: Config;
  log: Logger;
  /** startWs 的返回: status 带上连接阶段, stop 一并关连接。缺省 = 只看 client.isConnected、stop 不碰连接。 */
  ws?: Pick<DaemonWs, "status" | "shutdown">;
  now?: () => number;
  /** 已知频道表 (topic_id 含 `/` 时定界), 缺省读 channel-posts 的 knownChannels(cfg)。 */
  channels?: () => readonly string[];
  topicFacts?: TopicRoomFacts;
  /** 卡片截断口径 (见 card.ts RenderLimits); 缺省 = 最宽松的现行值。 */
  cardLimits?: Partial<RenderLimits>;
  /** 命名企微账号 (shared/account-ns.ts; 缺 / `default` = 默认 bot, 老前缀无, 行为一字不变)。命名账号: room / 人 id 带 `wecom@<名>:` 前缀,
   *  所有入站 / 句柄 / 生命周期事件盖 account, 没有频道 / topic (caps.threads=false), @ 判定用本 bot 的 botId。 */
  account?: string;
  /** 本 bot 的 botId (命名账号必填; 默认账号缺省读 cfg.bot.botId)。 */
  botId?: string;
}

type Dataed = { frame?: Frame; streamId?: string; expires?: number };
/** 句柄里的数据 —— 只认**本实例**签出的句柄 (stream id / 点击帧都只在签出它的那条连接上有效, 拿别的 bot 的句柄来用会静默失败)。 */
const dataOfFor = (account: string) => (h: ReplyHandle | undefined): Dataed | undefined =>
  h?.transport === "wecom" && (h.account || DEFAULT_ACCOUNT) === account && h.data && typeof h.data === "object" ? (h.data as Dataed) : undefined;

const fail = (reason: string, retryable = false): SendResult => ({ ok: false, reason, retryable });
/** SDK 的回执失败 reject 的是回执帧 ({errcode, errmsg}), 传输层失败 (超时 / 断线) 是 Error: 前者重试无用, 后者值得稍后重试。 */
const failOf = (e: unknown): SendResult => fail(errText(e), !(e && typeof e === "object" && "errcode" in e));

const quoteMd = (t: string): string => t.split("\n").map((l) => `> ${l}`).join("\n");
/** 中立消息 → 要发的 markdown (引用文本以 blockquote 前缀; 企微没有真消息 id 可引, quote.id 只在有 replyToId 的传输里用)。 */
const textOf = (m: OutMsg): string => [m.quote?.text ? quoteMd(m.quote.text) : "", m.md].filter((x) => x.trim() !== "").join("\n\n");

const isChannelFrame = (f: Frame | undefined): boolean => (f?.body as { compat_info?: { source?: string } } | undefined)?.compat_info?.source === "channel";

export const createWecomTransport = (deps: WecomDeps): Transport => {
  const { client, cfg } = deps;
  if (deps.account && deps.account !== DEFAULT_ACCOUNT && !validAccountName(deps.account)) throw new Error(`wecom: 非法账号名 ${JSON.stringify(deps.account)}`);
  // 默认账号不盖 account (与老版本一字不变); 命名账号所有出入站对象都盖
  const account = deps.account && deps.account !== DEFAULT_ACCOUNT ? deps.account : undefined;
  const acctOf = account ? { account } : {};
  const log = account ? deps.log.child({ account }) : deps.log;
  const now = deps.now ?? Date.now;
  const channels = deps.channels ?? ((): readonly string[] => knownChannels(cfg));
  const named = account ? makeNamedWecomAddr(account) : undefined;
  const wa = named ?? defaultWecomAddr(channels);
  const dataOf = dataOfFor(account ?? DEFAULT_ACCOUNT);
  /** 频道 / topic 只属于默认 bot (channel.ts 的补丁栈与 3s 帧配对是按默认 client 装的): 命名账号一律当「没有这回事」。 */
  const isTopic = (chat: string): boolean => !account && isTopicChat(`chat:${chat}`);
  const mentionCtx = () => ({ botNames: cfg.wrc.botNames, botId: deps.botId ?? cfg.bot.botId });
  let started = false;
  let offs: Array<() => void> = [];

  const caps: TransportCaps = {
    markdown: "wecom",
    get maxTextBytes(): number { return cfg.wrc.mirror.chunkBytes; },
    // 命名账号: 占位气泡由 daemon 持句柄收口 (bubble-table 的句柄项, 句柄带 account 落盘, reload 后仍回原 bot 的连接); 默认 bot 走 frame 表 (老路径, 不动)
    placeholder: account ? { windowMs: WECOM_PLACEHOLDER_WINDOW_MS, hold: true } : { windowMs: WECOM_PLACEHOLDER_WINDOW_MS },
    cards: "native",
    cardUpdateWindowMs: WECOM_CARD_UPDATE_WINDOW_MS,
    threads: !account,
    createThread: !account,
    replyToId: false,
    media: "upload-then-send",
    history: !account,
  };

  const addrOf = wa.addrOf;
  const connected = (): boolean => client.isConnected;
  /** 断线的失败形: 命名实例已被摘 (停 / 认证失败 / 被踢) = 不会再回来, 不可重试 (room 泵别再按退避死磕); 其余 = 等重连的可重试。默认 bot 不看 ws 阶段, 与老版本一致。 */
  const down = (): SendResult => (account && isTerminalWsPhase(deps.ws?.status().phase) ? fail("account_detached", false) : fail("ws_disconnected", true));

  // ── 出站 ──────────────────────────────────────────────────────────────

  /** 频道帖子出站带的素材: 逐个上传换 media_id (图片走 image_list, 其余 inline_file_list); 单个失败只跳过并记 reason。 */
  const uploadTopicMedia = async (container: string, files: readonly OutFile[]): Promise<{ media?: TopicMedia; lost: string[] }> => {
    const ups = await Promise.all(files.map((f) => uploadMediaId(client, container, { path: f.path, kind: f.kind, name: f.name }, log)));
    const ok = ups.flatMap((u) => (u.ok ? [u] : []));
    const imageIds = ok.filter((u) => u.kind === "image").map((u) => u.mediaId);
    const inline = ok.filter((u) => u.kind !== "image").map((u) => ({ mediaId: u.mediaId, name: u.name }));
    return {
      lost: ups.flatMap((u) => (u.ok ? [] : [u.reason])),
      ...(imageIds.length || inline.length ? { media: { ...(imageIds.length ? { imageIds } : {}), ...(inline.length ? { files: inline } : {}) } } : {}),
    };
  };

  /** 评论回根帖; 被企微拒 (errcode) 回退发新帖 (与 sendTopicReplyOrPost 同策略, 但回退这一步看得见成败)。 */
  const commentOrPost = async (container: string, root: string, content: string, media?: TopicMedia): Promise<SendResult> => {
    if ((await sendTopicReply(client, log, container, root, content, media)) === "reply") return { ok: true };
    log.warn({ topicId: container, postId: root }, "channel reply rejected → fallback to post");
    const posted = await sendTopicPostRaw(client, log, container, content, media);
    return posted.ok ? { ok: true } : fail(`企微拒收: errcode=${posted.errcode} ${posted.errmsg ?? ""}`.trim());
  };

  const sendThread = async (container: string, root: string, md: string, files: readonly OutFile[]): Promise<SendResult> => {
    const { media, lost } = await uploadTopicMedia(container, files);
    // splitMarkdown("") === [""]: 空文本不能当一条评论发 (企微拒收, 且素材跟着丢)。
    const chunks = md.trim() ? splitMarkdown(md, caps.maxTextBytes) : [];
    // 只有素材没有正文也要发一条 (企微评论 content 不能缺): 用空串的话会被拒, 给一个最小占位。
    const parts = chunks.length ? chunks : media ? [" "] : [];
    for (const [i, c] of parts.entries()) {
      const r = await commentOrPost(container, root, c, i === 0 ? media : undefined);
      if (!r.ok) return r;
    }
    return lost.length ? { ok: false, reason: `素材未发出: ${lost.join("; ")}`, retryable: false } : { ok: true };
  };

  const sendChat = async (chat: string, md: string, files: readonly OutFile[]): Promise<SendResult> => {
    // 同上: 没有正文就不发文本, 直接走素材 (空 markdown 被拒时抛错会让后面的文件一个都发不出去)。
    for (const c of md.trim() ? splitMarkdown(md, caps.maxTextBytes) : []) await client.sendMessage(chat, { msgtype: "markdown", markdown: { content: c } });
    const lost: string[] = [];
    const sendMedia = aibotSendMedia(client, log);
    for (const f of files) {
      const r = await sendMedia(chat, { path: f.path, kind: f.kind, name: f.name });
      if (!r.ok) lost.push(r.reason);
    }
    return lost.length ? { ok: false, reason: lost.join("; "), retryable: false } : { ok: true };
  };

  const send = async (addr: Addr, m: OutMsg): Promise<SendResult> => {
    if (!connected()) return down();
    const md = textOf(m);
    const files = m.files ?? [];
    try {
      if (addr.kind === "thread") return account ? fail("wecom named account has no threads", false) : await sendThread(addr.container, addr.root, md, files);
      // 存档频道 room (chat:<topic_id>) 与群同形: 已登记的频道一律发新帖 (今天由 installChannelTransport 的 sendMessage 补丁完成)。
      if (isTopic(addr.chat)) {
        const r = await sendTopicPostRaw(client, log, addr.chat, md);
        return r.ok ? { ok: true } : fail(`企微拒收: errcode=${r.errcode} ${r.errmsg ?? ""}`.trim());
      }
      return await sendChat(addr.chat, md, files);
    } catch (e) {
      log.warn({ addr, err: errText(e) }, "wecom send failed");
      return failOf(e);
    }
  };

  const createThread = async (container: string, m: OutMsg): Promise<SendResult & { root?: string }> => {
    if (!connected()) return down();
    try {
      const { media, lost } = await uploadTopicMedia(container, m.files ?? []);
      const r = await sendTopicPostRaw(client, log, container, textOf(m), media);
      if (!r.ok) return fail(`企微拒收: errcode=${r.errcode} ${r.errmsg ?? ""}`.trim());
      const root = postIdOfBody(r.body);
      const note = [...(root ? [] : ["帖子已发出但回包里没有 post_id"]), ...lost.map((x) => `素材未发出: ${x}`)];
      return { ok: true, ...(root ? { root, msgId: root } : {}), ...(note.length ? { reason: note.join("; ") } : {}) };
    } catch (e) {
      return failOf(e);
    }
  };

  // ── 占位气泡 (流式 stream) ────────────────────────────────────────────────
  // open 以入站帧开一条「…」流; cover 整条覆盖收口; close 到点 / reload 后只把流收掉。频道帖子里不做 stream
  // (帖下看不到、未收口就是永不消失的「…」, 见 channel.ts 的拦截): open 直接不开, cover 返回 false 让调用方走普通评论。
  const placeholder: Placeholder = {
    open: async (h, md) => {
      const d = dataOf(h);
      const frame = d?.frame;
      const streamId = (frame?.body as { msgid?: string } | undefined)?.msgid;
      if (!frame || !streamId || isChannelFrame(frame)) return undefined;
      try {
        await client.replyStream(frame as Parameters<WSClient["replyStream"]>[0], streamId, md ?? "…", false);
        return { transport: "wecom", ...acctOf, data: { frame: clone(frame), streamId, expires: now() + WECOM_PLACEHOLDER_WINDOW_MS } };
      } catch (e) {
        log.warn({ streamId, err: errText(e) }, "wecom placeholder open failed");
        return undefined;
      }
    },
    update: async (h, md) => {
      const d = dataOf(h);
      if (!d?.frame || !d.streamId || isChannelFrame(d.frame) || (d.expires ?? 0) <= now()) return false;
      try {
        await client.replyStream(d.frame as Parameters<WSClient["replyStream"]>[0], d.streamId, md, false);
        return true;
      } catch (e) {
        log.warn({ streamId: d.streamId, err: errText(e) }, "wecom placeholder update failed");
        return false;
      }
    },
    cover: async (h, md) => {
      const d = dataOf(h);
      if (!d?.frame || !d.streamId || isChannelFrame(d.frame) || (d.expires ?? 0) <= now()) return false;
      try {
        await client.replyStream(d.frame as Parameters<WSClient["replyStream"]>[0], d.streamId, md, true);
        return true;
      } catch (e) {
        log.warn({ streamId: d.streamId, err: errText(e) }, "wecom placeholder cover failed");
        return false;
      }
    },
    close: async (h) => {
      const d = dataOf(h);
      if (!d?.frame || !d.streamId || isChannelFrame(d.frame) || (d.expires ?? 0) <= now()) return;
      try { await client.replyStream(d.frame as Parameters<WSClient["replyStream"]>[0], d.streamId, " ", true); }
      catch (e) { log.warn({ streamId: d.streamId, err: errText(e) }, "wecom placeholder close failed (流可能已过期)"); }
    },
  };

  // ── 卡片 ───────────────────────────────────────────────────────────────

  /** 帖子里的卡改投提问者单聊: 频道帖子评论区画不出模板卡片 (客户端显示「[不支持的内容]」), 单聊 / 群才行。
   *  没有提问者就原样返回 (之后 sendCard 会拒: 没送出去的卡绝不静默成功)。 */
  const cardTarget = (addr: Addr, asker?: string): Addr => {
    const topic = addr.kind === "thread" ? addr.container : isTopic(addr.chat) ? addr.chat : "";
    const who = topic ? (asker?.trim() || lastAskerOf(topic)) : "";
    return who ? { kind: "direct", chat: who } : addr;
  };

  const sendCard = async (addr: Addr, c: Card): Promise<SendResult> => {
    if (!connected()) return down();
    if (addr.kind === "thread" || isTopic(addr.chat)) {
      return fail(`topic_card_no_target:${addr.kind === "thread" ? `${addr.container}/${addr.root}` : addr.chat}`);
    }
    const pre = cardPrelude(c);
    // 前置 markdown 失败不阻断 (卡片仍按短标显示), 与今天 askq / plan 的 prelude 一致。
    if (pre) {
      const p = await send(addr, { md: pre });
      if (!p.ok) log.warn({ card: c.id, reason: p.reason }, "wecom card prelude send failed");
    }
    try {
      await client.sendMessage(addr.chat, { msgtype: "template_card", template_card: renderTemplateCard(c, deps.cardLimits) });
      return { ok: true };
    } catch (e) {
      log.warn({ card: c.id, err: errText(e) }, "wecom card send failed");
      return failOf(e);
    }
  };

  const updateCard = async (on: CardAction | CardRef, c: Card): Promise<boolean> => {
    // CardRef 没有点击帧: 企微只能凭点击事件的 req_id 改卡, 离开点击就没有句柄 → false。
    if (!("handle" in on)) return false;
    const d = on.handle.data as Partial<WecomClickHandle> | undefined;
    // 点击帧只在收到它的那条连接上能改卡: 别的 bot (含默认 bot) 签出的句柄一律不碰 (调用方按 handle.account 找回实例, 这里再闸一道)
    if ((on.handle.account || DEFAULT_ACCOUNT) !== (account ?? DEFAULT_ACCOUNT)) return false;
    if (on.handle.transport !== "wecom" || !d?.frame || typeof d.recvAt !== "number") return false;
    if (now() - d.recvAt > WECOM_CARD_UPDATE_WINDOW_MS) return false;
    try {
      // 改卡时 task_id 必须与回调里的一致 (= on.card), 否则企微拒掉更新。
      await client.updateTemplateCard(d.frame as Parameters<WSClient["updateTemplateCard"]>[0], { ...renderTemplateCard(c, deps.cardLimits), task_id: on.card });
      return true;
    } catch (e) {
      log.warn({ card: on.card, err: errText(e) }, "wecom card update failed");
      return false;
    }
  };

  // ── 入站 / 生命周期 ────────────────────────────────────────────────────────

  const start = async (sink: InboundSink): Promise<void> => {
    for (const off of offs) off();
    offs = [];
    const guard = <A extends unknown[]>(what: string, fn: (...a: A) => void) => (...a: A): void => {
      try { fn(...a); } catch (e) { log.warn({ err: errText(e) }, `wecom ${what} sink failed`); }
    };
    const on = (ev: string, fn: (...a: never[]) => void): void => {
      (client as unknown as { on(e: string, f: unknown): void }).on(ev, fn);
      offs.push(() => (client as unknown as { off(e: string, f: unknown): void }).off(ev, fn));
    };
    // 只订 `message` 一个事件: SDK 对每条消息先 emit "message" 再按 msgtype 分发, 订 message.<type> 会重复。
    on("message", guard("message", (frame: Frame) => {
      const l = humanLineOf(frame, { ...mentionCtx(), now, ...acctOf, ...(named ? { humanId: named.humanId } : {}) });
      if (l) sink.message(l);
      else log.debug({ msgid: (frame.body as { msgid?: string } | undefined)?.msgid, msgtype: (frame.body as { msgtype?: string } | undefined)?.msgtype }, "wecom: 帧没有可归一的人话 (缺 msgid / 发话人, 或非人话类 msgtype), 不进 sink");
    }));
    on("event.template_card_event", guard("action", (frame: Frame) => { const a = cardActionOf(frame, now(), { ...acctOf, ...(named ? { humanId: named.humanId } : {}) }); if (a) sink.action(a); }));
    on("authenticated", guard("up", () => sink.lifecycle({ transport: "wecom", ...acctOf, state: "up" })));
    on("disconnected", guard("down", (reason?: string) => sink.lifecycle({ transport: "wecom", ...acctOf, state: "down", ...(reason ? { reason: String(reason) } : {}) })));
    on("event.disconnected_event", guard("kicked", () => sink.lifecycle({ transport: "wecom", ...acctOf, state: "kicked", reason: "Another client connected using this bot" })));
    on("error", guard("fatal", (err: Error) => {
      if (err instanceof WSAuthFailureError || err instanceof WSReconnectExhaustedError) sink.lifecycle({ transport: "wecom", ...acctOf, state: "fatal", reason: err.message });
    }));
    started = true;
    if (connected()) sink.lifecycle({ transport: "wecom", ...acctOf, state: "up" });
  };

  const stop = async (): Promise<void> => {
    for (const off of offs) off();
    offs = [];
    started = false;
    await deps.ws?.shutdown();
  };

  const status = (): TransportStatus => ({
    up: started && connected(),
    detail: { connected: connected(), started, ...(deps.ws ? { ws: deps.ws.status() } : {}) },
  });

  // ── 下载 / 历史 ────────────────────────────────────────────────────────────

  const download = async (ref: MediaRef): Promise<DownloadResult> => {
    const d = (ref.data ?? {}) as { aeskey?: string; msgid?: string; index?: number; cookieName?: string; cookieValue?: string };
    const dir = expandHome(cfg.wrc.mirror.inboxDir);
    try {
      // 频道正文里的素材 channel.ts 已在事件时刻落进 inbox, MediaRef.ref 就是本地路径。
      if (ref.ref.startsWith("/")) return existsSync(ref.ref) ? { ok: true, path: ref.ref } : { ok: false, reason: `文件不存在: ${ref.ref}` };
      const id = d.msgid ?? createHash("sha1").update(ref.ref).digest("hex").slice(0, 12);
      if (d.cookieName && d.cookieValue) {
        // 频道素材没有 aeskey, 是带 cookie 的普通 HTTPS GET, 不能走 downloadFile。
        const buf = await fetchMedia({ url: ref.ref, cookieName: d.cookieName, cookieValue: d.cookieValue }, log, id);
        if (!buf) return { ok: false, reason: "频道素材下载失败" };
        const saved = saveToInbox(dir, inboxName(id, d.index ?? 0, ref.name ?? `media${sniffExt(buf)}`), buf);
        return "reason" in saved ? { ok: false, reason: saved.reason } : { ok: true, path: saved.path };
      }
      const r = await downloadAibotMedia(client, log, dir, { url: ref.ref, ...(d.aeskey ? { aesKey: d.aeskey } : {}), msgid: id, index: d.index ?? 0 });
      return r.ok ? { ok: true, path: r.path } : { ok: false, reason: r.reason };
    } catch (e) {
      return { ok: false, reason: errText(e) };
    }
  };

  const history = async (container: string, q: HistoryQuery): Promise<string> =>
    (await readChannel({ client, cfg, log }, {
      topic: container,
      ...(q.query !== undefined ? { query: q.query } : {}),
      ...(q.limit !== undefined ? { limit: q.limit } : {}),
      ...(q.since !== undefined ? { since: q.since } : {}),
      ...(q.until !== undefined ? { until: q.until } : {}),
    })).text;

  /** 原生帧的帖子配对 (opk 群 → 频道 + 根帖): 配过对就落 topic room, 没配过 (企微还没推 topic_at_bot) = undefined → 用 roomOf(addr) 即 chat:<opk>。 */
  const inboundRoom = (l: HumanLine): string | undefined => {
    if (account) return undefined; // 命名账号没有频道: 一律 roomOf(addr)
    if (l.addr.kind !== "group" || !isChannelFrame(dataOf(l.handle)?.frame)) return undefined;
    const base = wa.roomOf(l.addr);
    const ref = postRefOf(cfg, base);
    if (!ref?.post) return undefined;
    const f = deps.topicFacts;
    return topicRoomOf({
      cfg, topic: ref.channel, post: ref.post, opk: base,
      roomOfSource: f?.roomOfSource ?? (() => undefined), roomExists: f?.roomExists ?? (() => false),
      ...(f?.roomKind ? { roomKind: f.roomKind } : {}),
    });
  };

  return {
    id: "wecom",
    ...acctOf,
    caps,
    owns: wa.owns,
    addrOf,
    roomOf: wa.roomOf,
    inboundRoom,
    start,
    stop,
    status,
    // 命名账号只看自己这条连接 (reach.ts 的 other() 是微信的钩子, 不关它的事)
    reachable: (room) => wa.owns(room) && addrOf(room) !== undefined && (account ? connected() : reachable(client, room)),
    send,
    ...(account ? {} : { createThread, history }),
    placeholder,
    sendCard,
    cardTarget,
    updateCard,
    download,
  };
};

