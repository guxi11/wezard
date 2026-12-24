// 微信 (iLink / ClawBot) 传输适配器 (agentteam P2-weixin): 取代 daemon/weixin-port.ts 的 monkey-patch。
// 内部**委托** weixin.ts (账号表 / outbox 账本 / 频控 / typing / 媒体) 与 wx-text.ts (wxMarkdown / chunkText), 逻辑不重写;
// 这里只做契约形状的翻译:
//   出站  md → wxMarkdown 纯文本 → chunkText → wx.send (进 outbox, 由 weixin.ts 的 pump 按额度 / 节流发); 文件 → wx.sendMedia
//   卡片  cards:"menu" —— cardToMarkdown 出编号菜单并记 open card; 人回数字 → menuReplyToAction → sink.action (不再合成企微帧)
//   入站  WxInbound → HumanLine (inbound.ts); 先问「是不是在答某张卡」, 是就吞掉改发 CardAction
//
// ── caps 取值与理由 ──
//  markdown "plain"        微信只认一个 md 子集, 链接还要剥成文字 (wxMarkdown), 对契约来说就是纯文本方言。
//  maxTextBytes 12000      chunkText 按字符切 (4000 字, 官方插件同值); 全中文每字 3 字节 → 12000 字节是上界, 契约按字节检查。
//  placeholder 24h         「正在输入」没有企微 stream 的 ~6 分钟窗口 (wx-text isWxFrame 的注释), 不需要到点强制收口; windowMs 必须 > 0, 取一天即「不限」。
//                          占位 = typing 指示, 不是一条可改的消息: cover 就是关 typing + 发答复, close 只关 typing。
//  cards "menu"            没有原生卡; 编号菜单降级。cardUpdateWindowMs null: 发出去的菜单本来就不能改, updateCard 只补一行回执文本。
//  threads / createThread / history false, replyToId false (入站引用只有文本 ref_msg.title, 没有真消息 id), media "upload-then-send" (getuploadurl → CDN → sendmessage)。
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Logger } from "pino";
import { cardAck, cardMenuOf, cardToMarkdown, menuReplyToAction } from "../../../shared/card.js";
import { chunkText, parseMenuReply, wxMarkdown } from "../../../shared/wx-text.js";
import type {
  Addr, Card, CardAction, CardRef, DownloadResult, InboundSink, MediaKind, MediaRef, OutFile, OutMsg, Placeholder,
  SendResult, Transport, TransportCaps,
} from "../../../shared/transport.js";
import type { Weixin, WxInbound, WxMediaKind } from "../../weixin.js";
import { addrOf, chatIdOfRoom, roomOf } from "./addr.js";
import { chatOfHandle, handleOf, humanLineOf, isEmptyInbound } from "./inbound.js";
import { createOpenCards, type OpenCard } from "./open-cards.js";

export const WEIXIN_CAPS: TransportCaps = {
  markdown: "plain",
  maxTextBytes: 12000,
  placeholder: { windowMs: 24 * 3600_000, silent: true },
  cards: "menu",
  cardUpdateWindowMs: null,
  threads: false,
  createThread: false,
  replyToId: false,
  media: "upload-then-send",
  history: false,
};

export interface WeixinTransportOpts {
  wx: Weixin;
  log: Logger;
  /** 卡 id 此刻是否仍在待决表 (integrate 注入 daemon/pending.ts getPending); 缺省 = 都不跟踪, 只靠 24h TTL。 */
  pending?: (cardId: string) => boolean;
  /** 入站附件落盘目录。 */
  inboxDir?: string;
  now?: () => number;
  /** start / stop 时是否一并 wx.start() / wx.stop() (缺省 true: weixin-port 没了, 适配器就是它的宿主)。 */
  manageWx?: boolean;
}

// voice 微信不发语音条 (官方插件也不发) → 当文件; 与 weixin-cmd.ts WX_KIND 同表。
const WX_KIND: Record<MediaKind, WxMediaKind> = { image: "image", video: "video", file: "file", voice: "file" };

/** OutMsg → 要发的纯文本 (引用无真 id → 引文本)。 */
const textOf = (m: OutMsg): string => {
  const quote = m.quote?.text?.trim();
  const body = wxMarkdown(m.md);
  return [quote ? quote.split("\n").map((l) => `> ${l}`).join("\n") : "", body].filter(Boolean).join("\n");
};

const chatOfAddr = (a: Addr | undefined): string | undefined => (a && a.kind !== "thread" ? a.chat : undefined);

const failure = (e: unknown, retryable = true): SendResult => ({ ok: false, reason: (e as Error)?.message ?? String(e), retryable });

export const createWeixinTransport = (opts: WeixinTransportOpts): Transport => {
  const { wx, log } = opts;
  const now = opts.now ?? Date.now;
  const manageWx = opts.manageWx ?? true;
  const inboxDir = opts.inboxDir ?? join(tmpdir(), "wezard-weixin-inbox");
  const open = createOpenCards(opts.pending ?? (() => false), now);
  let sink: InboundSink | undefined;
  let up = false;

  const owned = (chat: string): boolean => wx.owns(chat);

  // ── 出站 ──
  const sendText = (chat: string, md: string): void => {
    chunkText(md).forEach((c) => wx.send(chat, c));
  };
  const sendFile = async (chat: string, f: OutFile): Promise<SendResult> => {
    const r = await wx.sendMedia(chat, { path: f.path, kind: WX_KIND[f.kind], name: f.name });
    return r.ok ? { ok: true } : { ok: false, reason: r.reason, retryable: false };
  };

  const send = async (addr: Addr, m: OutMsg): Promise<SendResult> => {
    const chat = chatOfAddr(addr);
    if (!chat || !owned(chat)) return { ok: false, reason: `weixin: no account for ${JSON.stringify(addr)}`, retryable: false };
    try {
      const text = textOf(m);
      if (text) sendText(chat, text);
      // 文件在文本之后: weixin.ts sendMedia 先冲掉排着的文本再发, 顺序不乱。
      for (const f of m.files ?? []) {
        if (f.caption) sendText(chat, wxMarkdown(f.caption));
        const r = await sendFile(chat, f);
        if (!r.ok) return r;
      }
      return { ok: true };
    } catch (e) {
      log.warn({ chat, err: (e as Error).message }, "weixin send failed");
      return failure(e);
    }
  };

  // ── 卡片 ──
  const sendCard = async (addr: Addr, c: Card): Promise<SendResult> => {
    const chat = chatOfAddr(addr);
    if (!chat || !owned(chat)) return { ok: false, reason: `weixin: no account for ${JSON.stringify(addr)}`, retryable: false };
    try {
      // 同 id 重发顶替旧条目并沿用旧短码 —— 人手里那张菜单仍然作数。
      const code = open.add(chat, c);
      wx.send(chat, wxMarkdown(cardToMarkdown(c, { code })), { card: true });
      return { ok: true };
    } catch (e) {
      return failure(e);
    }
  };

  // 点击 (数字回复) 之后的改卡 → 一行回执, 并把这张卡从待答表里摘掉。
  const updateCard = async (on: CardAction | CardRef, c: Card): Promise<boolean> => {
    const chat = ("handle" in on ? chatOfHandle(on.handle) : undefined) ?? chatOfAddr(on.addr);
    if (!chat || !owned(chat)) return false;
    try {
      const hit = open.take(chat, c.id);
      wx.send(chat, wxMarkdown(cardAck(c, hit?.code ?? "卡片")), { card: true });
      return true;
    } catch {
      return false;
    }
  };

  // ── 占位 = 正在输入 ──
  const placeholder: Placeholder = {
    open: async (h) => {
      const chat = chatOfHandle(h);
      if (!chat || !owned(chat)) return undefined;
      wx.typing(chat, true);
      return handleOf(chat);
    },
    // 微信 typing 指示不是一条可改的消息: 没有「非终态刷新」可做, 报成功即可 (进度行本来就不会出现在微信里)。
    update: async (h) => {
      const chat = chatOfHandle(h);
      return !!chat && owned(chat);
    },
    cover: async (h, md) => {
      const chat = chatOfHandle(h);
      if (!chat || !owned(chat)) return false;
      wx.typing(chat, false);
      const text = wxMarkdown(md);
      if (text) sendText(chat, text);
      return true;
    },
    close: async (h) => {
      const chat = chatOfHandle(h);
      if (chat && owned(chat)) wx.typing(chat, false);
    },
  };

  // ── 入站 ──
  // 人回的是菜单数字 → CardAction, 返回 true = 已消费, 不再当普通消息转给 wizard。
  // 拿不准是在答哪张卡 (短码对不上、多张待答又没带短码) 就不吞: 照常转 —— 「k7q 1」「top 3」也可能就是一句话。
  const answerCard = (m: WxInbound): boolean => {
    if (m.images.length || m.files.length) return false;
    const r = parseMenuReply(m.text);
    const cards = open.live(m.chatId);
    if (!r || cards.length === 0) return false;
    const target: OpenCard | undefined = r.code ? cards.find((x) => x.code === r.code) : cards.length === 1 ? cards[0] : undefined;
    if (!target) {
      if (!r.code) wx.send(m.chatId, `有 ${cards.length} 张待答卡 (${cards.map((x) => x.code).join(" / ")}), 要作答请带短码, 如 "${cards[0]!.code} 1" —— 刚才那句已照常转给 wizard`);
      return false;
    }
    const menu = cardMenuOf(target.card);
    const act = menuReplyToAction(target.card, m.text);
    if (!act) {
      wx.send(m.chatId, `${target.code}: 选项不对, 请回菜单里的编号${menu.kind === "vote" && menu.multi ? " (可多个, 空格隔开)" : ""}`);
      return true;
    }
    // 不在这里摘: 点击可能被 approvers 闸拒掉 (卡保持原样、不会有 updateCard), 摘早了人再回编号就成了普通消息。
    // 作答成功 → updateCard(take) 摘; 已登记待决的卡 → 待决表里没了即了结; 其余只剩 24h TTL。
    log.info({ chatId: m.chatId, code: target.code, key: act.key }, "weixin menu reply → card action");
    sink?.action({
      transport: "weixin",
      card: target.card.id,
      key: act.key,
      selections: act.selections,
      actor: m.chatId,
      at: m.at,
      addr: addrOf(`chat:${m.chatId}`)!,
      handle: handleOf(m.chatId),
    });
    return true;
  };

  const onInbound = (m: WxInbound): void => {
    try {
      if (answerCard(m) || isEmptyInbound(m)) return;
      sink?.message(humanLineOf(m));
    } catch (e) {
      log.error({ err: (e as Error).message }, "weixin transport: inbound sink threw");
    }
  };

  const download = async (ref: MediaRef): Promise<DownloadResult> => {
    if (!ref.ref.startsWith("wxcdn:")) return { ok: false, reason: `weixin: not a wxcdn ref: ${ref.ref.slice(0, 40)}` };
    try {
      const { buffer, filename } = await wx.download(ref.ref);
      mkdirSync(inboxDir, { recursive: true });
      const name = basename(filename || ref.name || `wx-${now().toString(36)}`).replace(/[^\w.\-一-龥]/g, "_");
      const path = join(inboxDir, `${now().toString(36)}-${name}`);
      writeFileSync(path, buffer);
      return { ok: true, path };
    } catch (e) {
      return { ok: false, reason: (e as Error).message };
    }
  };

  const lifecycle = (state: "up" | "down", reason?: string): void => {
    up = state === "up";
    sink?.lifecycle({ transport: "weixin", state, ...(reason ? { reason } : {}) });
  };

  return {
    id: "weixin",
    caps: WEIXIN_CAPS,
    owns: (room) => { const c = chatIdOfRoom(room); return !!c && owned(c); },
    // 没绑定的 wx_ 号不给地址 (契约: 不认领的 room addrOf = undefined)。
    addrOf: (room) => { const c = chatIdOfRoom(room); return c && owned(c) ? addrOf(room) : undefined; },
    roomOf,
    start: async (s) => {
      sink = s;
      // 要等入站监听装好再 wx.start(): 首轮 getupdates 会立刻带回 reload 期间的消息, 游标随即前移。
      wx.onInbound(onInbound);
      if (manageWx) wx.start();
      lifecycle("up");
    },
    stop: async () => {
      if (manageWx) await wx.stop();
      lifecycle("down");
      sink = undefined;
    },
    status: () => ({ up, detail: { accounts: wx.list().length, live: wx.list().filter((a) => wx.live(a.chatId)).length } }),
    reachable: (room) => { const c = chatIdOfRoom(room); return !!c && owned(c) && wx.live(c); },
    send,
    placeholder,
    sendCard,
    updateCard,
    download,
  };
};

