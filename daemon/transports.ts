// Transport registry (corps 阶段 2 · P2-contract): daemon 里所有传输的唯一出口 / 入口。
// 本节点只落接口 + 最小可测的实现, **没有任何调用方接线**: 今天的出站 (outbound.ts / index.ts notifyChat / last-response 补丁) 仍走企微 client。
//
//  - `of(room)`: 先问非默认企微的传输 (owns 依序; 含命名企微), 都不认才落到默认企微 (带 `@账号` 前缀却无人认领 = undefined, 不兜底) —— 企微适配器的 owns 可以宽松, 兜底语义由这里保证;
//    不绑传输的 room (dm: / adhoc:) 没有传输, 返回 undefined。
//  - 出站中间件: `use({name, before?, after?})`。before 依序改写 / 丢弃一条出站 (今天 installResponseTracker 的 footer / 空消息 gate),
//    after 看结果 (记账); 对所有传输一视同仁。本节点不挂任何中间件, 只留挂点。
//  - 入站: `start(sink)` 把每个传输的 sink 汇成同一个: 下游只订阅一处, 不必知道有几个传输。
import { isTerminalWsPhase } from "../shared/transport-view.js";
import { DEFAULT_ACCOUNT, instanceKey, parseNs } from "../shared/account-ns.js";
import { isBoundId } from "../shared/room-kind.js";
import type { Addr, Card, CardAction, HumanLine, InboundSink, OutMsg, ReplyHandle, SendResult, Transport, TransportId, TransportStatus } from "../shared/transport.js";

/** 一次出站的上下文: 中间件据此决定要不要动手。 */
export interface OutCtx { room: string; addr: Addr; transport: TransportId; /** 命名账号实例 (缺 = 默认): 中间件按它判「哪条连接在线」「署名 / 记账键」。 */ account?: string; what: "text" | "card" }

/** before 的裁决: 原样 / 改写后的消息 / 拆成依次发出的几条 (每条自带头尾, 如超长正文按传输上限分页) / 丢弃 (带原因, 出站方收到 ok:true + reason, 不当失败)。 */
export type BeforeVerdict = OutMsg | readonly OutMsg[] | { drop: string };

export interface OutboundMiddleware {
  name: string;
  /** 只作用于文本 (卡片不过 before: 卡片没有「空消息」「footer」)。 */
  before?(ctx: OutCtx, m: OutMsg): BeforeVerdict | Promise<BeforeVerdict>;
  /** 文本与卡片都会走; 抛错被吞 (记账不该拦出站)。 */
  after?(ctx: OutCtx, r: SendResult): void | Promise<void>;
}

const isDrop = (v: BeforeVerdict): v is { drop: string } => typeof (v as { drop?: unknown }).drop === "string";
const asList = (v: OutMsg | readonly OutMsg[]): readonly OutMsg[] => (Array.isArray(v) ? v : [v as OutMsg]);

/** 只起 / 排除哪几个传输 (缺省 = 全部): 分两段起 —— 企微要早订阅 (WS 事件没人听就丢), 微信 / 飞书 / Slack 等路由与 room 块都就绪后再开收。
 *  每一项既可写 kind (整类, 含它所有账号: `feishu`) 也可写 instanceKey (单个实例: `feishu#sales`)。 */
export interface StartSel { only?: readonly string[]; except?: readonly string[] }

export interface TransportRegistry {
  register(t: Transport): void;
  /** 这个 room 归哪个传输; 找不到 = undefined。 */
  of(room: string): Transport | undefined;
  /** 按 (种类, 账号) 找实例; 账号缺省 = default。 */
  byId(id: TransportId, account?: string): Transport | undefined;
  /** 按注册键 (`instanceKey`: `feishu` / `feishu#sales`) 找实例。 */
  byKey(key: string): Transport | undefined;
  all(): readonly Transport[];
  use(mw: OutboundMiddleware): void;
  /** room 里的入站行该落哪个 room: 适配器遗留钩子 > roomOf(addr)。 */
  roomOfLine(l: HumanLine): string | undefined;
  send(room: string, m: OutMsg): Promise<SendResult>;
  /** 在容器 room (话题群 / 频道的虚地址) 里开新话题: 与 send 同一套出站中间件, 拿回新话题的根消息 id。传输没有 createThread / room 不是群地址 = ok:false。 */
  createThread(room: string, m: OutMsg): Promise<SendResult & { root?: string }>;
  sendCard(room: string, c: Card, asker?: string): Promise<SendResult>;
  /** 用答复盖掉 room 里的占位卡 (句柄来自 placeholder.open): 与 send 同一套出站中间件 (footer / 分页 / 空消息 gate), 第一页盖在卡上, 余页照常往后发。
   *  没盖成 (被 gate 丢了 / 传输拒 / 没占位能力) = false, 不抛; 卡怎么善后归调用方。 */
  coverPlaceholder(room: string, h: ReplyHandle, m: OutMsg): Promise<boolean>;
  /** 启动全部传输, 入站汇进 sink; 单个传输起不来只记成 lifecycle fatal, 不拖垮别的。 */
  start(sink: InboundSink, sel?: StartSel): Promise<void>;
  /** 各传输并行停, 每个最多等 timeoutMs (缺省 1500): 某个传输的断连卡住 (Slack disconnect 等) 不拖住关机。 */
  stop(timeoutMs?: number): Promise<void>;
  /** 键 = instanceKey (默认实例 = 种类本身, 与老版本一字不变)。 */
  status(): Record<string, TransportStatus>;
}

/** 默认企微实例 (兜底的那个): 命名企微与它同 id, 只靠账号区分。 */
const isDefaultWecom = (t: Transport): boolean => t.id === "wecom" && (!t.account || t.account === DEFAULT_ACCOUNT);
const acctOf = (t: Transport): { account?: string } => (t.account && t.account !== DEFAULT_ACCOUNT ? { account: t.account } : {});
/** 一个实例的注册键。 */
const keyOf = (t: Transport): string => instanceKey(t.id, t.account);
/** start 的 only / except 项是否点中这个实例: 整类 (kind) 或单实例 (instanceKey)。 */
const selects = (t: Transport, items: readonly string[]): boolean => items.includes(t.id) || items.includes(keyOf(t));

/** 命名企微实例已被摘 (ws 阶段 stopped / failed / kicked): 连接不会再回来 —— 出站立即失败 (不等 30s)、切网不再重连、同群主人位让出。
 *  只有带 ws 状态的传输 (企微) 会是 true; 默认 bot 不看这个 (它的 fatal = 整个 daemon 退出, 老语义不动)。 */
export const isDetached = (t: Transport | undefined): boolean => {
  return isTerminalWsPhase((t?.status().detail?.ws as { phase?: string } | undefined)?.phase);
};

const noTransport = (room: string): SendResult => ({ ok: false, reason: `no transport for room ${room}`, retryable: false });

export const createTransportRegistry = (): TransportRegistry => {
  const transports: Transport[] = [];
  const middleware: OutboundMiddleware[] = [];
  const byKey = (key: string): Transport | undefined => transports.find((t) => keyOf(t) === key);
  const byId = (id: TransportId, account?: string): Transport | undefined => byKey(instanceKey(id, account));

  const of = (room: string): Transport | undefined => {
    if (!isBoundId(room)) return undefined;
    // owns 由适配器按「前缀 + 账号段」判, 同 kind 不同账号互斥, 所以先到先得不会串号 (命名企微也在其中: 它只认 `wecom@<名>:` 前缀)。
    const named = transports.filter((t) => !isDefaultWecom(t)).find((t) => t.owns(room));
    if (named) return named;
    // 带账号段 (`feishu@sales:` / `wecom@b2:`) 却没有任何实例认领: 那个账号没配 / 没起来, 绝不兜底到默认企微 (会静默发进另一个 bot)。
    const ns = parseNs(room);
    if (ns && ns.account !== DEFAULT_ACCOUNT) return undefined;
    return byId("wecom");
  };

  const runAfter = async (ctx: OutCtx, r: SendResult): Promise<void> => {
    for (const mw of middleware) {
      try { await mw.after?.(ctx, r); } catch { /* 记账不拦出站 */ }
    }
  };

  /** before 中间件依序过一遍: 拆成要发的几条, 或被某个中间件丢弃 (已记账)。 */
  const runBefore = async (ctx: OutCtx, m: OutMsg): Promise<{ msgs: readonly OutMsg[] } | { dropped: SendResult }> => {
    let cur: readonly OutMsg[] = [m];
    for (const mw of middleware) {
      if (!mw.before) continue;
      const next: OutMsg[] = [];
      for (const one of cur) {
        const v = await mw.before(ctx, one);
        if (isDrop(v)) {
          const r: SendResult = { ok: true, reason: `dropped by ${mw.name}: ${v.drop}` };
          await runAfter(ctx, r);
          return { dropped: r };
        }
        next.push(...asList(v));
      }
      cur = next;
    }
    return { msgs: cur };
  };

  const createThread = async (room: string, m: OutMsg): Promise<SendResult & { root?: string }> => {
    const t = of(room);
    const base = t?.addrOf(room);
    if (!t || !base) return noTransport(room);
    if (!t.createThread || base.kind !== "group") return { ok: false, reason: `${t.id} cannot open a thread in ${room}`, retryable: false };
    // 新话题还没有根: 按话题口径过中间件 (署名尾部以 room 为 principal), 不记「群里最后一条」
    const ctx: OutCtx = { room, addr: { kind: "thread", container: base.chat, root: "" }, transport: t.id, ...acctOf(t), what: "text" };
    const pre = await runBefore(ctx, m);
    if ("dropped" in pre) return pre.dropped;
    const [head, ...rest] = pre.msgs;
    const made = await t.createThread(base.chat, head!);
    if (!made.ok || !made.root) { await runAfter(ctx, made); return made; }
    // 超长被拆成几页: 第一页开话题, 其余页回评进这个话题
    const tail = { kind: "thread", container: base.chat, root: made.root } as const;
    for (const one of rest) {
      const r = await t.send(tail, one);
      if (!r.ok) { await runAfter(ctx, r); return { ...r, root: made.root }; }
    }
    await runAfter(ctx, made);
    return made;
  };

  const send = async (room: string, m: OutMsg): Promise<SendResult> => {
    const t = of(room);
    const addr = t?.addrOf(room);
    if (!t || !addr) return noTransport(room);
    const ctx: OutCtx = { room, addr, transport: t.id, ...acctOf(t), what: "text" };
    const pre = await runBefore(ctx, m);
    if ("dropped" in pre) return pre.dropped;
    const cur = pre.msgs;
    // 几条依次发; 第一条失败就停 (后面的发出去也是缺了头的残篇), 回那条的失败。
    const sent: SendResult[] = [];
    for (const one of cur) {
      const r = await t.send(addr, one);
      if (!r.ok) { await runAfter(ctx, r); return r; }
      sent.push(r);
    }
    const ids = sent.flatMap((r) => r.msgIds ?? (r.msgId ? [r.msgId] : []));
    const r: SendResult = { ok: true, ...(sent[0]?.msgId ? { msgId: sent[0].msgId } : {}), ...(ids.length > 1 ? { msgIds: ids } : {}) };
    await runAfter(ctx, r);
    return r;
  };

  const sendCard = async (room: string, c: Card, asker?: string): Promise<SendResult> => {
    const t = of(room);
    const base = t?.addrOf(room);
    if (!t || !base) return noTransport(room);
    const addr = t.cardTarget?.(base, asker) ?? base;
    const ctx: OutCtx = { room, addr, transport: t.id, ...acctOf(t), what: "card" };
    const r = await t.sendCard(addr, c);
    await runAfter(ctx, r);
    return r;
  };

  const coverPlaceholder = async (room: string, h: ReplyHandle, m: OutMsg): Promise<boolean> => {
    const t = byId(h.transport, h.account);
    const addr = of(room)?.addrOf(room);
    if (!t?.placeholder || !addr) return false;
    const ctx: OutCtx = { room, addr, transport: t.id, ...acctOf(t), what: "text" };
    const pre = await runBefore(ctx, m);
    if ("dropped" in pre) return false;
    const [head, ...rest] = pre.msgs;
    if (!head || !(await t.placeholder.cover(h, head.md))) return false;
    for (const one of rest) {
      const r = await t.send(addr, one);
      if (!r.ok) { await runAfter(ctx, r); return true; } // 首页已盖上, 余页失败不回头撤卡
    }
    await runAfter(ctx, { ok: true });
    return true;
  };

  const merged = (sink: InboundSink): InboundSink => ({
    message: (l: HumanLine) => sink.message(l),
    action: (a: CardAction) => sink.action(a), // 原样透传返回值 (飞书的回调响应要等处理器收口)
    lifecycle: (e) => sink.lifecycle(e),
  });

  return {
    register: (t) => {
      if (byKey(keyOf(t))) throw new Error(`transport already registered: ${keyOf(t)}`);
      transports.push(t);
    },
    of,
    byId,
    byKey,
    all: () => transports,
    use: (mw) => { middleware.push(mw); },
    roomOfLine: (l) => {
      const t = byId(l.transport, l.account);
      return t ? (t.inboundRoom?.(l) ?? t.roomOf(l.addr)) : undefined;
    },
    send,
    createThread,
    sendCard,
    coverPlaceholder,
    start: async (sink, sel = {}) => {
      const picked = transports.filter((t) => (!sel.only || selects(t, sel.only)) && !(sel.except && selects(t, sel.except)));
      await Promise.all(picked.map(async (t) => {
        try { await t.start(merged(sink)); }
        catch (e) { sink.lifecycle({ transport: t.id, ...(t.account ? { account: t.account } : {}), state: "fatal", reason: (e as Error).message }); }
      }));
    },
    stop: async (timeoutMs = 1500) => {
      await Promise.all(transports.map(async (t) => {
        let timer: NodeJS.Timeout | undefined;
        try { await Promise.race([t.stop().catch(() => undefined), new Promise<void>((r) => { timer = setTimeout(r, timeoutMs); })]); }
        finally { clearTimeout(timer); }
      }));
    },
    status: () => Object.fromEntries(transports.map((t) => [keyOf(t), t.status()])),
  };
};
