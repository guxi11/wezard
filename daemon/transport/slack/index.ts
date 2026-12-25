// Slack 传输适配器 (agentteam P2-slack): Socket Mode (WebSocket, 无需公网) 收事件与点击, Web API 发消息 / 卡片 / 文件。
// 能力声明与依据见 docs/evolve/slack-transport.md; 契约见 shared/transport.ts。本文件只做编排: 纯函数在 addr / mrkdwn / blocks / inbound,
// 网络只经 SlackApi 接口 (api.ts), 所以契约测试注入假 client 即可跑完整条链路。
import { join } from "node:path";
import type { Logger } from "pino";
import type { Config } from "../../../shared/config.js";
import { cardToMarkdown } from "../../../shared/card.js";
import { homePath } from "../../../shared/home.js";
import type {
  Addr, Card, CardAction, CardRef, DownloadResult, InboundSink, MediaRef, OutMsg, Placeholder, ReplyHandle, SendResult, Transport, TransportCaps,
} from "../../../shared/transport.js";
import { INBOX_MAX_BYTES, inboxName, saveToInbox, sniffExt } from "../../media.js";
import { DEFAULT_ACCOUNT, validAccountName } from "../../../shared/account-ns.js";
import { isTs, makeSlackAddr } from "./addr.js";
import { SlackApiError, isSlackFileUrl, type SlackApi, type SocketHandlers } from "./api.js";
import { MAX_CARD_ID, clickOf, renderBlocks } from "./blocks.js";
import { dedupKey, humanLineOf } from "./inbound.js";
import { SLACK_TEXT_CHARS, chunkText, toMrkdwn } from "./mrkdwn.js";

export type SlackConfig = NonNullable<Config["transports"]["slack"]>;

/** 能力声明 (逐项依据见 docs/evolve/slack-transport.md §能力核实)。 */
export const SLACK_CAPS: TransportCaps = {
  markdown: "mrkdwn",
  // 文档限制按字符 (建议 ≤4000 字符 / >40000 截断), 契约按字节: 声明 12000 字节 (= 4000 个 3 字节的 CJK 字符), 分块时两个上限同时守
  maxTextBytes: 12_000,
  // Slack 没有流式窗口: 先发「⏳」占位、之后 chat.update 覆盖。windowMs 不是平台限制而是自设的收尾期 (到点 close 把占位收成一行灰字, 不让它永远挂着)
  placeholder: { windowMs: 10 * 60_000 },
  cards: "native",
  // chat.update 对机器人自己发的消息没有文档化的时限 (edit_window_closed 只在团队禁止编辑时出现, 此时 updateCard 返回 false)
  cardUpdateWindowMs: null,
  threads: true,
  createThread: true,
  replyToId: true,
  media: "upload-then-send",
  // conversations.history / replies 能拉, 但「按关键词搜」只有 search.messages (要 user token); 本节点不做, 见遗留
  history: false,
};

export interface SlackTransportOpts {
  cfg: SlackConfig;
  log: Logger;
  /** 账号名 (shared/account-ns.ts); 缺 / `default` = 默认账号 (老前缀 `slack:`), 命名账号前缀 `slack@<name>:`。 */
  account?: string;
  /** 注入假 client (测试); 缺省 start() 时按 cfg 建真 SDK client。 */
  client?: SlackApi;
  /** 入站附件落盘目录; 缺省 `<home>/inbox` (同企微)。 */
  inboxDir?: string;
}

const DEDUP_MAX = 500;
const PLACEHOLDER_TEXT = "⏳ …";
const PLACEHOLDER_DONE = "_⌛ 本轮已结束_";

const failure = (e: unknown): SendResult => {
  const err = e instanceof SlackApiError ? e : new SlackApiError((e as Error)?.message || "unknown", false);
  return { ok: false, reason: err.code, retryable: err.retryable };
};

/** 把 md 切成可发的 mrkdwn 块 (转方言 → 同时守字符数与字节数上限)。 */
export const chunksOf = (md: string, caps: TransportCaps = SLACK_CAPS): string[] =>
  chunkText(toMrkdwn(md), { maxBytes: caps.maxTextBytes, maxChars: SLACK_TEXT_CHARS });

const quotePrefix = (text: string): string => text.split("\n").map((l) => `> ${l}`).join("\n") + "\n\n";

interface Target { channel: string; thread?: string }

export const createSlackTransport = (opts: SlackTransportOpts): Transport => {
  const { cfg } = opts;
  if (opts.account && opts.account !== DEFAULT_ACCOUNT && !validAccountName(opts.account)) throw new Error(`slack: 非法账号名 ${JSON.stringify(opts.account)}`);
  // 默认账号不盖 account (与老版本一字不变); 命名账号所有出入站对象都盖
  const account = opts.account && opts.account !== DEFAULT_ACCOUNT ? opts.account : undefined;
  const acct = account ? { account } : {};
  const { addrOfRoom, ownsRoom, roomOfAddr, userIdOf } = makeSlackAddr(account);
  const log = account ? opts.log.child({ account }) : opts.log;
  const inboxDir = opts.inboxDir ?? join(homePath(), "inbox");
  let api: SlackApi | undefined = opts.client;
  let sink: InboundSink | undefined;
  let up = false;
  let botUserId = "";
  let team: string | undefined;
  const seen = new Set<string>();
  const dmChannels = new Map<string, string>();
  const names = new Map<string, string>();

  const remember = (key: string): boolean => {
    if (seen.has(key)) return false;
    seen.add(key);
    if (seen.size > DEDUP_MAX) seen.delete(seen.values().next().value as string);
    return true;
  };

  /** Addr → 发往哪个 channel / thread (DM 要 conversations.open, 结果记下)。 */
  const targetOf = async (a: Addr): Promise<Target> => {
    if (a.kind === "group") return { channel: a.chat };
    if (a.kind === "thread") return { channel: a.container, thread: a.root };
    const hit = dmChannels.get(a.chat);
    if (hit) return { channel: hit };
    const ch = await api!.openDm(a.chat);
    dmChannels.set(a.chat, ch);
    return { channel: ch };
  };

  // ── 出站文本 ──
  const post = async (t: Target, md: string, quote?: OutMsg["quote"], files: OutMsg["files"] = [], broot = false): Promise<SendResult & { root?: string }> => {
    if (!api) return { ok: false, reason: "not started", retryable: true };
    try {
      // quote.id 是真 Slack ts 才能当 thread_ts (账本行 id 之类不是); 已在话题里就不必再引
      const replyTo = !broot && !t.thread && isTs(quote?.id) ? quote!.id : undefined;
      const thread = broot ? undefined : (t.thread ?? replyTo);
      const text = quote?.text && !replyTo ? quotePrefix(quote.text) + md : md;
      const chunks = chunksOf(text);
      const ids: string[] = [];
      for (const c of chunks) {
        // 开新帖: 第一块是顶层根帖, 其余块挂进它
        const into = broot ? ids[0] : thread;
        const r = await api.postMessage({ channel: t.channel, text: c, ...(into ? { thread_ts: into } : {}) });
        ids.push(r.ts);
      }
      // 新开帖: 根 = 第一条的 ts, 后续块与附件都挂进这个话题
      const root = broot ? ids[0] : undefined;
      for (const f of files) {
        await api.uploadFile({
          channel: t.channel, path: f.path, filename: f.name,
          ...(thread ?? root ? { thread_ts: (thread ?? root)! } : {}),
          ...(f.caption ? { initial_comment: toMrkdwn(f.caption) } : {}),
        });
      }
      return { ok: true, ...(ids[0] ? { msgId: ids[0] } : {}), ...(ids.length ? { msgIds: ids } : {}), ...(root ? { root } : {}) };
    } catch (e) {
      return failure(e);
    }
  };

  // ── 占位气泡: 先发「⏳」, 答复来了 chat.update 覆盖 (长答复: 第一块覆盖, 余下接在同一话题里) ──
  const ph = (h: ReplyHandle): { channel: string; ts: string; thread_ts?: string; placeholder?: boolean } | undefined => {
    const d = h.data as Record<string, unknown> | null;
    return d && typeof d.channel === "string" && typeof d.ts === "string"
      ? { channel: d.channel, ts: d.ts, ...(typeof d.thread_ts === "string" ? { thread_ts: d.thread_ts } : {}), ...(d.placeholder === true ? { placeholder: true } : {}) }
      : undefined;
  };
  const placeholder: Placeholder = {
    open: async (h) => {
      const at = ph(h);
      if (!at || !api) return undefined;
      try {
        const r = await api.postMessage({ channel: at.channel, text: PLACEHOLDER_TEXT, ...(at.thread_ts ? { thread_ts: at.thread_ts } : {}) });
        return { transport: "slack", ...acct, data: { channel: r.channel, ts: r.ts, placeholder: true, ...(at.thread_ts ? { thread_ts: at.thread_ts } : {}) } };
      } catch (e) {
        log.warn({ err: (e as Error).message }, "slack placeholder open failed");
        return undefined;
      }
    },
    cover: async (h, md) => {
      const at = ph(h);
      if (!at || !api) return false;
      try {
        const [first = "_(空)_", ...rest] = chunksOf(md);
        await api.update({ channel: at.channel, ts: at.ts, text: first, blocks: [] });
        for (const c of rest) await api.postMessage({ channel: at.channel, text: c, ...(at.thread_ts ? { thread_ts: at.thread_ts } : {}) });
        return true;
      } catch (e) {
        log.warn({ err: (e as Error).message }, "slack placeholder cover failed");
        return false;
      }
    },
    close: async (h) => {
      const at = ph(h);
      if (!at?.placeholder || !api) return;
      await api.update({ channel: at.channel, ts: at.ts, text: PLACEHOLDER_DONE, blocks: [] }).catch(() => undefined);
    },
  };

  // ── 卡片 ──
  const sendCard = async (addr: Addr, c: Card): Promise<SendResult> => {
    if (!api) return { ok: false, reason: "not started", retryable: true };
    // block_id 带卡 id, 限 255 字符; 超长的卡 id 会让点击对不回卡, 不如明确拒掉
    if (c.id.length > MAX_CARD_ID) return { ok: false, reason: `card id too long (${c.id.length} > ${MAX_CARD_ID})`, retryable: false };
    try {
      const t = await targetOf(addr);
      const m = renderBlocks(c);
      const r = await api.postMessage({ channel: t.channel, text: m.text, blocks: m.blocks, ...(t.thread ? { thread_ts: t.thread } : {}) });
      return { ok: true, msgId: r.ts, msgIds: [r.ts] };
    } catch (e) {
      // 卡片被 Slack 拒 (invalid_blocks 等) 时退成纯文本: 人至少看得见, 点不了而已
      if (e instanceof SlackApiError && e.code.startsWith("invalid_blocks")) {
        log.warn({ card: c.id, code: e.code }, "slack card rejected, falling back to text");
        return send(addr, { md: cardToMarkdown(c) });
      }
      return failure(e);
    }
  };

  const send = async (addr: Addr, m: OutMsg): Promise<SendResult> => {
    if (!api) return { ok: false, reason: "not started", retryable: true };
    if (!m.md.trim() && !m.files?.length) return { ok: true, reason: "empty" };
    try {
      return await post(await targetOf(addr), m.md, m.quote, m.files);
    } catch (e) {
      return failure(e);
    }
  };

  const updateCard = async (on: CardAction | CardRef, c: Card): Promise<boolean> => {
    if (!api) return false;
    try {
      const at = "handle" in on
        ? ph(on.handle)
        : on.msgId ? { channel: (await targetOf(on.addr)).channel, ts: on.msgId } : undefined;
      if (!at) return false;
      const m = renderBlocks(c, Date.now().toString(36));
      await api.update({ channel: at.channel, ts: at.ts, text: m.text, blocks: m.blocks });
      return true;
    } catch (e) {
      log.info({ card: on.card, err: (e as Error).message }, "slack updateCard refused");
      return false;
    }
  };

  // ── 下载 ──
  const download = async (ref: MediaRef): Promise<DownloadResult> => {
    if (!api) return { ok: false, reason: "not started" };
    try {
      if (ref.size !== undefined && ref.size > INBOX_MAX_BYTES) return { ok: false, reason: `file too large (${ref.size} bytes)` };
      const url = ref.ref.startsWith("slack-file:")
        ? await api.fileInfo(ref.ref.slice("slack-file:".length)).then((i) => (i.external ? undefined : i.url))
        : ref.ref;
      // 只有 files.slack.com 才会收到 bot token (远程文件的 url_private 是别人的地址)
      if (!url || !isSlackFileUrl(url)) return { ok: false, reason: "not a Slack-hosted file url" };
      const { buf, contentType } = await api.fetchFile(url);
      // 缺 files:read scope 时 Slack 回 200 + 登录页 HTML, 不是文件
      if (/^text\/html/i.test(contentType) && !/html/i.test(ref.mime ?? "")) return { ok: false, reason: "Slack returned an HTML page (missing files:read scope?)" };
      const saved = saveToInbox(inboxDir, inboxName(`slack-${Date.now().toString(36)}`, 0, ref.name || `file${sniffExt(buf)}`), buf);
      return "path" in saved ? { ok: true, path: saved.path } : { ok: false, reason: saved.reason };
    } catch (e) {
      return { ok: false, reason: failure(e).reason ?? "download failed" };
    }
  };

  // ── 入站 ──
  const handlers: SocketHandlers = {
    onEvent: (type, event, ack) => {
      void ack().catch((e: Error) => log.warn({ err: e.message }, "slack ack failed")); // 先 ack, 再处理
      if (type !== "message" && type !== "app_mention") return;
      try {
        const key = dedupKey(event);
        const line = humanLineOf(event, { botUserId, ...(cfg.botName ? { botName: cfg.botName } : {}), ...acct });
        if (!line || !key || !remember(key)) return;
        if (line.addr.kind === "direct" && (event as { channel?: string }).channel) dmChannels.set(line.addr.chat, (event as { channel: string }).channel);
        sink?.message(line);
      } catch (e) {
        log.error({ err: (e as Error).message }, "slack inbound event failed");
      }
    },
    onInteractive: (payload, ack) => {
      void ack().catch((e: Error) => log.warn({ err: e.message }, "slack ack failed"));
      try {
        const c = clickOf(payload, Date.now(), account);
        if (c.kind === "ignore") return log.debug({ reason: c.reason }, "slack interactive ignored");
        sink?.action({ ...c.action, transport: "slack", ...acct, handle: { transport: "slack", ...acct, data: c.at } });
      } catch (e) {
        log.error({ err: (e as Error).message }, "slack interactive failed");
      }
    },
    onState: (state, reason) => {
      up = state === "connected";
      sink?.lifecycle({ transport: "slack", ...acct, state: up ? "up" : "down", ...(reason ? { reason } : {}) });
    },
  };

  const t: Transport = {
    id: "slack",
    ...acct,
    caps: SLACK_CAPS,
    owns: ownsRoom,
    addrOf: addrOfRoom,
    roomOf: roomOfAddr,

    start: async (s) => {
      sink = s;
      api ??= (await import("./sdk-api.js")).createSdkApi({ botToken: cfg.botToken, appToken: cfg.appToken, log });
      const me = await api.authTest();
      botUserId = me.userId;
      team = me.team;
      await api.connect(handlers);
      up = true;
      log.info({ bot: botUserId, team }, "slack transport up");
    },
    stop: async () => {
      up = false;
      await api?.disconnect().catch(() => undefined);
      sink?.lifecycle({ transport: "slack", ...acct, state: "down" });
      sink = undefined;
    },
    status: () => ({ up, detail: { ...acct, botUserId, ...(team ? { team } : {}), dmCached: dmChannels.size } }),
    reachable: (room) => up && ownsRoom(room) && !!addrOfRoom(room),

    send,
    createThread: async (container, m) => {
      if (!api) return { ok: false, reason: "not started", retryable: true };
      if (!m.md.trim() && !m.files?.length) return { ok: false, reason: "empty", retryable: false };
      const r = await post({ channel: container }, m.md, m.quote, m.files, true);
      return r.ok && !r.root ? { ok: false, reason: "no root ts", retryable: false } : r;
    },
    placeholder,
    sendCard,
    updateCard,
    download,
    resolveName: async (id) => {
      const u = userIdOf(id);
      const hit = names.get(u);
      if (hit || !api) return hit;
      const n = await api.userInfo(u).then((r) => r.name).catch(() => undefined);
      if (n) names.set(u, n);
      return n;
    },
  };
  return t;
};
