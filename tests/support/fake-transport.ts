// 内存假传输: 契约测试的参照实现, 之后 cut-* / 适配器节点的测试也拿它当对端。
// 它假扮 feishu / slack (room id 用命名空间前缀 `feishu:chat:…` / `slack:user:…` / `…:thread:<c>/<root>`),
// 这样 registry 的 of(room) 与 room-kind 的 transportOfRoomId 能一起被测。所有出站落在 outbox, 入站由 rig 驱动。
import { DEFAULT_ACCOUNT, nsPrefix } from "../../shared/account-ns.js";
import { menuReplyToAction } from "../../shared/card.js";
import { cardToMarkdown } from "../../shared/card.js";
import type {
  Addr, Card, CardAction, CardRef, DownloadResult, HumanLine, InboundSink, MediaRef, OutMsg, Placeholder, ReplyHandle, SendResult,
  Transport, TransportCaps, TransportId, TransportStatus,
} from "../../shared/transport.js";
import type { ContractRig } from "./transport-contract.js";

export const fakeCaps = (over: Partial<TransportCaps> = {}): TransportCaps => ({
  markdown: "plain",
  maxTextBytes: 200,
  placeholder: { windowMs: 60_000 },
  cards: "native",
  cardUpdateWindowMs: 5_000,
  threads: true,
  createThread: true,
  replyToId: true,
  media: "inline",
  history: true,
  ...over,
});

export type OutboxItem =
  | { kind: "text"; addr: Addr; text: string; msgId: string }
  | { kind: "card"; addr: Addr; card: Card; msgId: string };

export interface FakeOpts { id?: Extract<TransportId, "feishu" | "slack">; /** 账号名; 缺 = 默认账号 (前缀 `feishu:`), 命名 = `feishu@sales:`。 */ account?: string; caps?: Partial<TransportCaps> }

const enc = (s: string): number => Buffer.byteLength(s, "utf8");
/** 按 UTF-8 字节切块 (不劈开码点)。 */
export const chunkByBytes = (s: string, max: number): string[] => {
  const out: string[] = [];
  let cur = "";
  for (const ch of s) {
    if (enc(cur + ch) > max && cur) { out.push(cur); cur = ""; }
    cur += ch;
  }
  return cur ? [...out, cur] : out;
};

export const createFakeTransport = (opts: FakeOpts = {}): ContractRig & { outbox: OutboxItem[]; transport: Transport } => {
  const id = opts.id ?? "feishu";
  const account = opts.account && opts.account !== DEFAULT_ACCOUNT ? opts.account : undefined;
  const ns = nsPrefix(id, account);
  /** 带账号的出入站事件字段 (默认账号不写, 与老形状一致)。 */
  const acct = account ? { account } : {};
  const caps = fakeCaps(opts.caps);
  const outbox: OutboxItem[] = [];
  const cards = new Map<string, { card: Card; addr: Addr; msgId: string; sentAt: number }>();
  let sink: InboundSink | undefined;
  let up = false;
  let breakNext = false;
  let windowExpired = false;
  let n = 0;
  const nextId = (): string => `${account ? `${id}#${account}` : id}-m${++n}`;

  const roomOf = (a: Addr): string =>
    a.kind === "thread" ? `${ns}thread:${a.container}/${a.root}` : `${ns}${a.kind === "direct" ? "user" : "chat"}:${a.chat}`;
  const addrOf = (room: string): Addr | undefined => {
    if (!room.startsWith(ns)) return undefined;
    const m = /^(chat|user|thread):(.+)$/.exec(room.slice(ns.length));
    if (!m) return undefined;
    if (m[1] === "thread") {
      const [c, r] = m[2]!.split("/");
      return c && r && caps.threads ? { kind: "thread", container: c, root: r } : undefined;
    }
    return { kind: m[1] === "user" ? "direct" : "group", chat: m[2]! };
  };

  const handleOf = (addr: Addr, msgId: string): ReplyHandle => ({ transport: id, ...acct, data: { addr, msgId } });

  const sendText = async (addr: Addr, m: OutMsg): Promise<SendResult> => {
    if (breakNext) { breakNext = false; return { ok: false, reason: "fake: send broken", retryable: true }; }
    const ids = chunkByBytes(m.md, caps.maxTextBytes).map((text) => {
      const msgId = nextId();
      outbox.push({ kind: "text", addr, text, msgId });
      return msgId;
    });
    return { ok: true, msgId: ids[0], msgIds: ids };
  };

  const placeholder: Placeholder | undefined = caps.placeholder ? {
    open: async (h) => ({ ...h, data: { ...(h.data as object), placeholder: true } }),
    update: async () => true,
    cover: async () => true,
    close: async () => undefined,
  } : undefined;

  const t: Transport = {
    id, ...acct, caps,
    owns: (room) => room.startsWith(ns),
    addrOf, roomOf,
    start: async (s) => { sink = s; up = true; s.lifecycle({ transport: id, ...acct, state: "up" }); },
    stop: async () => { up = false; sink?.lifecycle({ transport: id, ...acct, state: "down" }); sink = undefined; },
    status: (): TransportStatus => ({ up }),
    reachable: (room) => up && t.owns(room) && !!addrOf(room),
    send: sendText,
    ...(caps.createThread ? {
      createThread: async (container: string, m: OutMsg) => {
        const r = await sendText({ kind: "group", chat: container }, m);
        return { ...r, root: r.msgId };
      },
    } : {}),
    ...(placeholder ? { placeholder } : {}),
    sendCard: async (addr, c) => {
      if (caps.cards !== "native") {
        const r = await sendText(addr, { md: cardToMarkdown(c) });
        if (r.ok && caps.cards === "menu") cards.set(c.id, { card: c, addr, msgId: r.msgId ?? "", sentAt: Date.now() });
        return r;
      }
      if (breakNext) { breakNext = false; return { ok: false, reason: "fake: send broken", retryable: true }; }
      const msgId = nextId();
      outbox.push({ kind: "card", addr, card: c, msgId });
      cards.set(c.id, { card: c, addr, msgId, sentAt: Date.now() });
      return { ok: true, msgId };
    },
    updateCard: async (on: CardAction | CardRef, c: Card) => {
      const cur = cards.get(on.card);
      if (!cur || caps.cards !== "native") return false;
      if (caps.cardUpdateWindowMs !== null && (windowExpired || Date.now() - cur.sentAt > caps.cardUpdateWindowMs)) return false;
      cards.set(c.id, { ...cur, card: c });
      return true;
    },
    download: async (ref: MediaRef): Promise<DownloadResult> =>
      ref.ref.startsWith("fake:ok:") ? { ok: true, path: `/tmp/fake/${ref.name ?? "file"}` } : { ok: false, reason: `fake: cannot fetch ${ref.ref}` },
    ...(caps.history ? { history: async (container: string) => `history of ${container}` } : {}),
  };

  const line = (room: string, over: Partial<HumanLine> = {}): HumanLine => {
    const addr = addrOf(room)!;
    return {
      transport: id, ...acct, addr, isDm: addr.kind === "direct",
      sender: { id: `${ns}ou_alice`, name: "alice" }, msgId: nextId(), at: Date.now(),
      text: "hello", files: [], mentionsBot: true, mentionsOthers: [],
      handle: handleOf(addr, "in-1"),
      ...over,
    };
  };

  const rooms = { group: `${ns}chat:oc_1`, direct: `${ns}user:ou_alice`, ...(caps.threads ? { thread: `${ns}thread:oc_1/root1` } : {}) };

  return {
    transport: t,
    outbox,
    rooms,
    foreign: ["dm:w000000000001|w000000000002", "adhoc:abcdef01", `${id === "feishu" ? "slack" : "feishu"}:chat:x`, ...(account ? [`${id}:chat:oc_1`] : [`${id}@other:chat:oc_1`])],
    badRef: { kind: "file", ref: "fake:missing", name: "gone.txt" },
    emitMessage: async (over = {}) => {
      const l = line(rooms.group, over);
      // 「menu」传输: 人回的数字先对照挂着的卡, 命中就翻成点击 (真适配器照此写)
      const hit = caps.cards === "menu"
        ? [...cards.values()].map((c) => ({ c, r: menuReplyToAction(c.card, l.text) })).find((x) => x.r)
        : undefined;
      if (hit?.r) {
        sink?.action({ transport: id, ...acct, card: hit.c.card.id, key: hit.r.key, selections: hit.r.selections, actor: l.sender.id, at: l.at, addr: l.addr, handle: l.handle! });
        return;
      }
      sink?.message(l);
    },
    emitClick: async (card, key, ids) => {
      const c = cards.get(card.id);
      sink?.action({
        transport: id, ...acct, card: card.id, key,
        selections: ids && card.choice ? [{ question: card.choice.name, ids }] : [],
        actor: `${ns}ou_alice`, at: Date.now(), ...(c ? { addr: c.addr } : {}), handle: handleOf(c?.addr ?? addrOf(rooms.group)!, "click-1"),
      });
    },
    outboxView: () => outbox.map((o) => (o.kind === "text" ? { kind: "text" as const, text: o.text } : { kind: "card" as const, text: o.card.title })),
    breakSend: () => { breakNext = true; },
    expireCardWindow: () => { windowExpired = true; },
  };
};
