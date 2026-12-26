// Rolepage routes, shared verbatim by the daemon and the standalone svr — both own a
// DetailStore, so both serve the same view off it. Room 历史另需一个 room 账本读者 (RoomReader):
// daemon 有, svr 没有该参数时 room 视图退化成「只有图与成员」。
//
//   GET /role             → static SPA shell (shared/chat-render)
//   GET /chat/app.css     → 视图样式 (高亮主题 + detail 共用样式 + web/chat.css)
//   GET /chat/app.js      → 视图脚本 (web/chat.js)
//   GET /chat/vendor.js   → markdown-it + highlight.js (随包分发, 不走 CDN)
//   GET /api/world        → 二部图: rooms + wizard/人 节点 + 家谱图层 + plans / 日程
//   GET /api/room         → 一个 room 的快照 + 历史分页 (before / limit)
//   GET /api/wizard       → 一个 wizard 的名片 + 与它相关的消息 (它说的 + 指向它的)
//   GET /api/turn         → 一条消息对应的那一轮的过程框 (工具调用只有摘要)
//   GET /api/tool         → 一次工具调用的展开正文 —— 过程框的第二级, 展开时才取
//   GET /api/charter      → 一个 wizard 出生时被压进系统提示的宪章
//   GET /api/search       → ⌘K: 搜 room 名 / 成员 / 消息正文 (账本全量)
//   GET /api/duties       → 看板: duty 分五列 (超时 / 开着 / 完成 / 取消·passed / 陈年), 带时间范围与当事人 / room / 频道过滤; tree=1 另给进展树 (按 for 串成的森林)
//   GET /api/stats        → 统计视图: 按模型的用量 / 延迟 / tok/s / 并行数, win=6h/24h/7d/30d (shared/stats.ts, 读 <stateDir>/stats)
//
// 资源路由不校验 ?id= —— 它们是纯静态前端代码, 不含任何会话数据。
//
// Capability: ?id= 是一条不可猜的记录 id, 它就是凭据。rolepage 的核心动作是
// 「点一条消息就切到它的作者 / 对端」—— 对端可能住在任何一个 room 里, 所以任一有效
// 票据可以看全部 role (单用户部署, 名册本来就对每个 wizard 敞开)。
import type { IncomingMessage, ServerResponse } from "node:http";
import { SYSTEM_AUTHOR } from "./brand-ids.js";
import { gzipSync } from "node:zlib";
import type { URL } from "node:url";
import { baseOfKey } from "./session-label.js";
import { channelBaseOf } from "./topic-room.js";
import { memberLabel } from "./room-label.js";
import { isTurn, turnDone } from "./chat-view.js";
import { buildWorld, EMPTY_FACTS, withChatNameFallback, withData, type WorldFacts } from "./world.js";
import { buildChannelFacts, buildRoomFact, buildRoomFacts, dutyFacts, verdictFacts, type ChannelOf, lastSaidAt, memberNotes, roomCreatedAt, roomHistory, whoRef, wizardMessages, wokeRows, type RoomFact, type RoomMsg } from "./room-view.js";
import { roomHash, unreadCount, type MsgRow, type RenderNames, type RoomState } from "./room.js";
import { channelOf, makeDirectory, roleInfo, roleStats, sessionsOf, spanKey, type SessionSpan } from "./role-view.js";
import { roomMembers } from "./group-members.js";
import { charterBrief, charterView } from "./charter-view.js";
import { renderToolBody } from "./detail-render.js";
import { streamPage } from "./stream-page.js";
import { isInjection, noteRow, renderTurnBox, roomDeco, spokenTurn, wireMsg, withNotes, wizardStream } from "./role-render.js";
import { searchRooms } from "./room-search.js";
import { classifyRoom, kindShortOf, withRoomClass } from "./room-class.js";
import { laneDeps, type LaneDep } from "./lane-deps.js";
import { buildDutyBoard, loadCut, roomWorthLoading, whoOfRef, type BoardCard } from "./duty-board.js";
import { digestLine, digestTurn, liveLineOf } from "./turn-digest.js";
import { debtsOf, enrichBoard, msgDecorator, type TurnReader } from "./duty-enrich.js";
import { STALE_MS } from "./duty-tree.js";
import { chatScript, chatStyles, chatVendor, renderChatPage } from "./chat-render.js";
import type { Asset } from "./web-assets.js";
import type { DetailRecord, DetailStore, TurnDetailRecord } from "./detail-store.js";
import type { SeenLog } from "./seen-log.js";
import { isParBucket, isWin, parBucketOk, type WinName } from "./stats.js";
import type { StatsReader } from "./stats-store.js";

export type SimpleHandler = (req: IncomingMessage, res: ServerResponse, url: URL) => void;

/** room 账本的读口 (daemon/rooms.ts 的 RoomStore 满足它)。svr 没有: room 视图只剩快照。 */
export interface RoomReader {
  ids: () => string[];
  get: (id: string) => RoomState | undefined;
  /** 账本此刻能不能读。daemon 的 reader 在 boot 早期先挂上、room store 之后才开
   *  (与 worldFacts 同一取舍), 所以「挂上了」不等于「读得到」。 */
  ready?: () => boolean;
  /** 这份账本属于哪个来源的票据 (多 daemon 共 svr): 不给 = 谁的票据都用它 (daemon 自己 / 单 daemon 的 svr)。 */
  serves?: (src: string | undefined) => boolean;
  /** 已归档 room 的轻状态 (只够列表用; 契约 §1a)。get(id) 会先恢复它。svr 没有 = 列表里不出现归档的 room。 */
  archived?: () => RoomState[];
}

export interface ChatRoutes {
  page: SimpleHandler;
  styles: SimpleHandler;
  script: SimpleHandler;
  vendor: SimpleHandler;
  world: SimpleHandler;
  room: SimpleHandler;
  wizard: SimpleHandler;
  turn: SimpleHandler;
  tool: SimpleHandler;
  charter: SimpleHandler;
  search: SimpleHandler;
  duties: SimpleHandler;
  stats: SimpleHandler;
}

/** 注册表侧的事实 (wizard 身份 / 家谱 / plans / 日程 / room 快照) —— 只有 daemon 给得出。
 *  async 是因为活体状态要问 tmux; 独立 svr 用 daemon 推来的快照。
 *  实现方自己做节流: 这条路由会被前端定时轮询。 */
/** src = 票据的来源 daemon (多 daemon 共 svr 时只给它那一份快照); daemon 自己的 provider 不看它。 */
export type WorldFactsProvider = (src?: string) => Promise<WorldFacts> | WorldFacts;

const DEFAULT_LIMIT = 60;
/** rolepage 只看最近这么久: 更早的轮次、wizard 登记与家谱一律不进视图。
 *  room 历史不受它限 —— 那是账本, 该翻多久翻多久。 */
export const HORIZON_MS = 3 * 24 * 3600_000;

const lastTsOf = (r: DetailRecord): number => (r as { updatedAt?: number }).updatedAt ?? r.createdAt;
const publicPlan = <T extends WorldFacts["plans"][number]>({ reminder: _reminder, ...plan }: T) => plan;

/** 记录侧的源头裁剪 —— 下游 (节点 / 过程框) 都只见得到这一份。 */
const recentRecords = (records: readonly DetailRecord[], cutoff: number): DetailRecord[] =>
  records.filter((r) => lastTsOf(r) >= cutoff);

/** 注册表侧的源头裁剪: 久未活动、也没有 room 的 wizard 连同它挂着的家谱一起退场。 */
const recentFacts = (f: WorldFacts, records: readonly DetailRecord[], now: number): WorldFacts => {
  const participants = new Set(records.filter(isTurn).map((r) => (r as { target?: string }).target).filter((t): t is string => !!t));
  const cutoff = now - HORIZON_MS;
  const byTarget = new Map(f.wizards.map((w) => [w.target, w] as const));
  const retained = new Set(f.plans.filter((p) => p.state === "active" || p.state === "paused").map((p) => p.owner));
  const pending = [...retained];
  while (pending.length) {
    const parent = byTarget.get(pending.pop()!)?.parent;
    if (parent && !retained.has(parent)) { retained.add(parent); pending.push(parent); }
  }
  // room 成员的身份不能因为最近没说话就被裁掉 —— 图上的成员线会悬空。
  const inRoom = new Set((f.rooms ?? []).flatMap((r) => r.members.filter((m) => m.who.kind === "wizard").map((m) => m.who.id)));
  return {
    ...f,
    wizards: f.wizards.filter((w) => retained.has(w.target) || participants.has(w.target) || w.busy || (!!w.uid && inRoom.has(w.uid)) || Math.max(w.lastActivity, w.bornAt ?? 0) >= cutoff),
    plans: f.plans,
  };
};

// 多 daemon 共 svr: 记录由转发它的 daemon 署名 (`src`), 票据只看同一来源的。没署名的 (daemon 本地
// store、旧 daemon 推来的) 不分区, 维持原来的合并视图 —— 这是兼容, 不是放宽。
const srcOf = (r: DetailRecord): string | undefined => (r as { src?: string }).src || undefined;
const sameSrc = (src: string | undefined) => (r: DetailRecord): boolean => !src || !srcOf(r) || srcOf(r) === src;
/** 这张票据看得见的那一条: 同来源。 */
const sees = (t: Ticket) => (r: DetailRecord): boolean => sameSrc(t.src)(r);
const ticketRecords = (records: readonly DetailRecord[], t: Ticket): DetailRecord[] => records.filter(sees(t));

/** 浏览器收 gzip 吗 (ServerResponse.req 就是这条请求)。远端 svr 的 room / world 回包 5~70KB, 资源 200KB+, 全文本, 压后 1/5 ~ 1/8。 */
const wantsGzip = (res: ServerResponse): boolean => /\bgzip\b/i.test(String(res.req?.headers["accept-encoding"] ?? ""));
const GZIP_MIN = 1024;
const sendText = (res: ServerResponse, body: string | Buffer, gz?: () => Buffer): void => {
  const raw = typeof body === "string" ? Buffer.from(body) : body;
  if (raw.length >= GZIP_MIN && wantsGzip(res)) {
    const z = gz ? gz() : gzipSync(raw);
    res.setHeader("content-encoding", "gzip");
    res.setHeader("vary", "accept-encoding");
    res.end(z);
    return;
  }
  res.end(raw);
};

const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  sendText(res, JSON.stringify(body));
};

/** 票据自带的默认落点: turn/mark 的 target, 聊天票据的 base (= 那个聊天的默认 wizard)。 */
const ticketTarget = (store: DetailStore, rec: DetailRecord): string => {
  const direct = (rec as { target?: string }).target;
  if (direct) return direct;
  const sid = (rec as { sessionId?: string }).sessionId;
  if (!sid) return "";
  return store.list().filter(sameSrc(srcOf(rec))).filter(isTurn).filter((r) => r.sessionId === sid && r.target)
    .sort((a, b) => b.updatedAt - a.updatedAt)[0]?.target ?? "";
};

/** src: 签发这张票据的 daemon (svr 上才有); 没有 = 不分来源。 */
interface Ticket { selfTarget: string; turn?: TurnDetailRecord; src?: string }

const resolveTicket = (store: DetailStore, url: URL): Ticket | undefined => {
  const rec = store.get(url.searchParams.get("id") ?? "");
  const src = rec ? srcOf(rec) : undefined;
  return rec ? { selfTarget: ticketTarget(store, rec), turn: isTurn(rec) && rec.target ? rec : undefined, ...(src ? { src } : {}) } : undefined;
};

const NOT_FOUND = "未找到该会话 (链接可能已过期)";

/** `role=` (名字 / target key / human:x) > 票据自带的那个 wizard。 */
const pickRole = (dir: ReturnType<typeof makeDirectory>, ticket: Ticket, url: URL): string => {
  const ref = url.searchParams.get("role") ?? "";
  // 只在 room 里出现过、注册表已经没有的 wizard 用 uid:<uid> 当节点 id —— 不经过名录。
  return ref.startsWith("uid:") ? ref : dir.resolve(ref) ?? ticket.selfTarget;
};

// Infinity 过不了 JSON。runs 是服务端的时间窗, 前端只认 start/end/turns。
const wireSpan = (s: SessionSpan) => { const { runs: _runs, ...rest } = s; return { ...rest, key: spanKey(s), end: Number.isFinite(s.end) ? s.end : 0 }; };

// ── room 的名字 / 消息补轮次 ──────────────────────────────────────────
const namesOf = (f: WorldFacts): RenderNames => {
  const byUid = new Map(f.wizards.filter((w) => w.uid).map((w) => [w.uid!, w.name] as const));
  const titleOf = new Map((f.rooms ?? []).map((r) => [r.id, r.title] as const));
  const labelOf = new Map((f.rooms ?? []).map((r) => [r.id, memberLabel(r.members.map((m) => m.name))] as const));
  return {
    nameOf: (w) => w.kind === "wizard" ? byUid.get(w.id) ?? f.names?.[w.id] ?? w.id
      : w.kind === "human" ? f.humanNames?.["human:" + w.id] ?? f.names?.[w.id] ?? w.id
      : SYSTEM_AUTHOR,
    // host 起的名字 (title) 是显式别名, 优先于聊天名 —— 只影响显示, 寻址仍只认 id。
    roomLabel: (room) => titleOf.get(room) || f.chatNames[room] || labelOf.get(room) || room,
  };
};

/** 提示行里的去处: 起过名 / 有聊天名就用名字; 没名字的 dm / adhoc 用成员名 (与前端 roomTitle 同口径), 其余一个短代号。 */
const roomShortOf = (f: WorldFacts) => {
  const titleOf = new Map((f.rooms ?? []).map((r) => [r.id, r.title] as const));
  return (room: string): string => {
    const named = titleOf.get(room) || f.chatNames[room];
    if (named) return named;
    if (room.startsWith("dm:") || room.startsWith("adhoc:")) {
      const label = memberLabel(((f.rooms ?? []).find((r) => r.id === room)?.members ?? []).map((m) => m.name));
      if (label) return label;
    }
    const tail = room.replace(/^[a-z-]+:/, "").slice(-6);
    const c = classifyRoom(room);
    return kindShortOf(c.kind, c.transport) + (tail ? " …" + tail : "");
  };
};

const TURN_SLACK_MS = 30 * 60_000;
/** 回包 JSON 里的账本行 id (`"id":"ef965dca.157"`, 可能被转义过几层)。 */
const ROW_ID_RE = /\bid\\*"\s*:\s*\\*"([0-9a-f]{8}\.\d+)\\*"/g;
const TURN_AHEAD_MS = 2 * 60_000;
/** 一条 room 消息对应哪一轮 turn —— 只为了「点开看过程框」, 不参与任何语义判定:
 *  作者是 wizard, 取它在这一刻之前 (容许一点时钟偏差) 最近开的那一轮。 */
const turnLinker = (records: readonly DetailRecord[], f: WorldFacts) => {
  const byTarget = new Map<string, TurnDetailRecord[]>();
  for (const r of records.filter(isTurn)) {
    if (!r.target || r.agent) continue;
    byTarget.set(r.target, [...(byTarget.get(r.target) ?? []), r]);
  }
  for (const rs of byTarget.values()) rs.sort((a, b) => a.createdAt - b.createdAt);
  const uidTarget = new Map(f.wizards.filter((w) => w.uid).map((w) => [w.uid!, w.target] as const));
  // 注册表里已经没有的成员 (切换前 migrate 进来的那批) 只剩显示名 —— 按 target 的 tag 兜底,
  // 不然这些成员的「过程」框永远点不开。
  const byTag = new Map<string, string>();
  for (const r of records.filter(isTurn)) {
    const tag = r.target && !r.agent ? r.target.split("#")[1] : "";
    if (tag) byTag.set(tag, r.target!);
  }
  const targetOf = (uid: string): string => {
    const hit = uidTarget.get(uid);
    if (hit) return hit;
    const name = f.names?.[uid] ?? "";
    return name ? byTag.get(name) ?? "" : "";
  };
  // 先认回包: 写账本的工具 (chat_reply / chat_say / chat_ask …) 回包里带着新行的 id —— 哪一轮的
  // tool_result 第一次出现这个 id, 这一行就是那一轮写的。按时刻猜会被紧接着开的下一轮抢走。
  const byRow = new Map<string, TurnDetailRecord>();
  for (const rs of byTarget.values()) for (const r of rs) for (const it of r.items) {
    if (it.t !== "tool_result") continue;
    for (const hit of it.body.matchAll(ROW_ID_RE)) if (!byRow.has(hit[1]!)) byRow.set(hit[1]!, r);
  }
  const lastAtOrBefore = (rs: readonly TurnDetailRecord[], at: number): TurnDetailRecord | undefined => {
    let lo = 0, hi = rs.length - 1, hit: TurnDetailRecord | undefined;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (rs[mid]!.createdAt <= at) { hit = rs[mid]; lo = mid + 1; } else hi = mid - 1;
    }
    return hit;
  };
  return (m: RoomMsg): string | undefined => {
    if (m.author.kind !== "wizard") return undefined;
    const target = targetOf(m.author.id);
    const exact = byRow.get(m.id);
    if (exact && exact.target === target) return exact.id;
    const rs = byTarget.get(target);
    if (!rs?.length) return undefined;
    // 回包里认不出 (老记录 / 迁移行): 退回时刻 —— 先找这一刻之前开的那一轮, 没有才容许一点时钟偏差。
    const hit = lastAtOrBefore(rs, m.at) ?? lastAtOrBefore(rs, m.at + TURN_AHEAD_MS);
    return hit && m.at - hit.createdAt <= TURN_SLACK_MS ? hit.id : undefined;
  };
};


/** 账本的读侧索引: 按 id 找行、找 re 它的行, 以及切换时刻 (第一条非迁移行; 此后终句零语义)。 */
interface Ledger { lookup: (id: string) => MsgRow | undefined; repliesOf: (id: string) => MsgRow[]; roomFrom: number }
const ledgerIndex = (states: readonly RoomState[]): Ledger => {
  const replies = new Map<string, MsgRow[]>();
  let roomFrom = Infinity;
  for (const s of states) for (const m of s.msgs) {
    if (m.origin !== "migrate") roomFrom = Math.min(roomFrom, m.at);
    for (const id of m.re ?? []) replies.set(id, [...(replies.get(id) ?? []), m]);
  }
  return {
    lookup: (id) => states.reduce<MsgRow | undefined>((hit, s) => hit ?? s.byId.get(id), undefined),
    repliesOf: (id) => replies.get(id) ?? [],
    roomFrom,
  };
};

export const createChatRoutes = (store: DetailStore, facts?: WorldFactsProvider, _seen?: SeenLog, rooms?: RoomReader, channelResolver?: ChannelOf, stats?: StatsReader): ChatRoutes => {
  // room 账本在手边 (daemon / 同机 svr) 就以账本为准重建 rooms —— 推送快照只补认表,
  // 不然 daemon 没重启时这里会一直是旧的一份 (比如人节点缺失)。
  const liveRooms = (t: Ticket): RoomReader | undefined =>
    (rooms && (!rooms.ready || rooms.ready()) && (!rooms.serves || rooms.serves(t.src)) ? rooms : undefined);
  // 没有 channel-posts 的进程 (独立 svr) 用快照里已有的指针 —— 端口/帖子的归属不会因重建而丢。
  const chFrom = (f: WorldFacts): ChannelOf => channelResolver ?? ((room) => {
    const r = (f.rooms ?? []).find((x) => x.id === room);
    if (!r) return undefined;
    if (r.channel) return { channel: r.channel.id, post: r.rootPost ?? "", ...(r.channel.host ? { host: r.channel.host } : {}) };
    // 频道 room 在快照里没有 channel 指针 (它本身就是频道): kind 直接说明它是频道 ——
    // 独立 svr 没有 channel-posts, 只看账本会把频道当成企微群 (图标/类型全错)。
    return r.kind === "channel" ? { channel: room.replace(/^chat:/, ""), post: "" } : undefined;
  });
  // 过程摘要: 一轮的 items 只追加, 以 (id, updatedAt) 为键缓存 —— 房 / 看板的轮询不为没变的轮重算。
  const dgCache = new Map<string, string>();
  const DG_CACHE_MAX = 4000;
  const digestOf = (turnId: string): string => {
    const r = store.get(turnId);
    if (!r || !isTurn(r)) return "";
    const key = `${r.id}:${r.updatedAt}`;
    const hit = dgCache.get(key);
    if (hit !== undefined) return hit;
    const line = digestLine(digestTurn(r.items));
    if (dgCache.size >= DG_CACHE_MAX) dgCache.clear();
    dgCache.set(key, line);
    return line;
  };
  /** 看板 / 名片读 turn 的口子: 谁写的这一行、一轮的摘要、某 wizard 此刻在做什么 (它最近一轮的最后一次调用)。 */
  const turnReader = (records: readonly DetailRecord[], f: WorldFacts): TurnReader => {
    const link = turnLinker(records, f);
    const latest = records.filter(isTurn).reduce((m, r) => (r.target && !r.agent && (m.get(r.target)?.createdAt ?? 0) < r.createdAt ? m.set(r.target, r) : m), new Map<string, TurnDetailRecord>());
    const targetOf = new Map(f.wizards.filter((w) => w.uid).map((w) => [w.uid!, w.target] as const));
    return {
      turnOf: link, digestOf,
      liveOf: (uid) => {
        const r = latest.get(targetOf.get(uid) ?? "");
        const line = r && liveLineOf(r.items);
        return r && line ? { line, dg: digestOf(r.id) } : undefined;
      },
    };
  };
  const roomsNow = (f: WorldFacts, t: Ticket): WorldFacts => {
    const rs = liveRooms(t);
    if (!rs) return f;
    const states = rs.ids().flatMap((id) => { try { const s = rs.get(id); return s ? [s] : []; } catch { return []; } });
    const live = new Set(states.map((s) => s.id));
    const archived = (rs.archived?.() ?? []).filter((s) => !live.has(s.id));
    return states.length ? { ...f, rooms: buildRoomFacts(states, namesOf(f), chFrom(f), archived) } : f;
  };
  const getFacts = (t: Ticket): Promise<WorldFacts> =>
    Promise.resolve(facts ? facts(t.src) : EMPTY_FACTS)
      .then((f) => {
        const now = Date.now();
        const records = listRecent(t);
        return withData(recentFacts(roomsNow(withChatNameFallback(f), t), records, now), records, now);
      })
      .catch(() => EMPTY_FACTS);
  const listRecent = (t: Ticket): DetailRecord[] => ticketRecords(recentRecords(store.list(), Date.now() - HORIZON_MS), t);
  const statesNow = (t: Ticket): RoomState[] => {
    const rs = liveRooms(t);
    return rs ? rs.ids().flatMap((id) => { try { const s = rs.get(id); return s ? [s] : []; } catch { return []; } }) : [];
  };

  const page: SimpleHandler = (_req, res) => {
    res.statusCode = 200;
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.end(renderChatPage());
  };

  const gzCache = new Map<string, Buffer>();
  // 前端资源: ETag 跟着文件 mtime 走 —— 改一次 web/chat.js 浏览器就重新取一次。
  const asset = (make: () => Asset): SimpleHandler => (req, res) => {
    const a = make();
    res.setHeader("cache-control", "no-cache");
    res.setHeader("etag", a.etag);
    if (req.headers["if-none-match"] === a.etag) { res.statusCode = 304; res.end(); return; }
    res.statusCode = 200;
    res.setHeader("content-type", a.type);
    // 资源按 etag 缓存压缩结果: 压一次, 之后每个浏览器直接发。
    sendText(res, a.body, () => { const k = a.etag; let z = gzCache.get(k); if (!z) { z = gzipSync(typeof a.body === "string" ? Buffer.from(a.body) : a.body); if (gzCache.size > 16) gzCache.clear(); gzCache.set(k, z); } return z; });
  };

  const withTicket = (handler: (t: Ticket, url: URL, res: ServerResponse) => void): SimpleHandler => (_req, res, url) => {
    const ticket = resolveTicket(store, url);
    if (!ticket) { json(res, 404, { ok: false, error: NOT_FOUND }); return; }
    handler(ticket, url, res);
  };

  const roomOf = (url: URL): string => url.searchParams.get("room") ?? url.searchParams.get("id") ?? "";

  /** 一个 room 的快照 + 历史分页。没有账本读者 (独立 svr) 时明确说没有, 不装作空。 */
  const room: SimpleHandler = withTicket((ticket, url, res) => {
    const id = roomOf(url);
    if (!id) { json(res, 400, { ok: false, error: "room required" }); return; }
    const ledger = liveRooms(ticket);
    if (!ledger) { json(res, 503, { ok: false, error: "这个部署没有 room 账本 (只在 daemon 侧可读)" }); return; }
    let s: RoomState | undefined;
    try { s = ledger.get(id); } catch (e) { json(res, 409, { ok: false, error: String(e) }); return; }
    if (!s) { json(res, 404, { ok: false, error: "没有这个 room: " + id }); return; }
    void getFacts(ticket).then((f) => {
      const now = Date.now();
      const n = namesOf(f);
      const raw = url.searchParams.get("limit");
      const limit = raw && Number.isFinite(Number(raw)) ? Number(raw) : DEFAULT_LIMIT;
      const fromRef = url.searchParams.get("from");
      const from = fromRef ? whoRef([s], fromRef, n) : undefined;
      const hist = roomHistory(s, { ...(url.searchParams.get("before") ? { before: url.searchParams.get("before")! } : {}), limit, ...(from ? { from } : {}) }, n);
      const link = turnLinker(listRecent(ticket), f);
      const deco = msgDecorator([s], n)(digestOf);
      const fact = buildRoomFact(s, n, chFrom(f));
      const said = lastSaidAt(s);
      json(res, 200, {
        ok: true, at: now,
        room: withRoomClass(fact),
        label: n.roomLabel(s.id),
        createdAt: roomCreatedAt(s),
        members: roomMembers(fact, f.wizards, f.classes ?? []).map((m) => {
          const at = said.get((m.kind === "wizard" ? "wizard:" : "human:") + m.id);
          return at ? { ...m, lastAt: at } : m;
        }),
        duties: dutyFacts(s, n),
        // 感知判决 (perceive op): 全量给, 前端按 msg id 挂在人话行上 (成员读侧 room_read 不出)。
        verdicts: verdictFacts(s, n),
        // 成员进出 (系统通知): 全量给 (一个 room 的进出再多也是几十条), 前端按 at 插进已加载那一段消息里。
        notes: memberNotes(s, n),
        msgs: hist.msgs.map(wireMsg(ledgerIndex([s]).lookup, n.nameOf)).map((m) => deco({ ...m, ...(link(m) ? { turn: link(m)! } : {}) })),
        total: hist.total,
        ...(hist.earlier ? { earlier: hist.earlier } : {}),
      });
    });
  });

  /** 一个 wizard 的名片 + W-1 / W-2 消息 (跨 room 按时间合并)。 */
  const wizard: SimpleHandler = withTicket((ticket, url, res) => {
    void getFacts(ticket).then((f) => {
      const now = Date.now();
      const records = listRecent(ticket);
      const dir = makeDirectory(records, f);
      const role = pickRole(dir, ticket, url);
      if (!role) { json(res, 404, { ok: false, error: "不认识这个 role" }); return; }
      const n = namesOf(f);
      const fact = f.wizards.find((w) => w.target === role);
      const uid = fact?.uid ?? (role.startsWith("uid:") ? role.slice(4) : "");
      const spans = sessionsOf(records, role, now);
      const sid = url.searchParams.get("session");
      const span = !sid || sid === "all" ? undefined : spans.find((s) => spanKey(s) === sid);
      const raw = url.searchParams.get("limit");
      const limit = raw && Number.isFinite(Number(raw)) ? Number(raw) : DEFAULT_LIMIT;
      const states = statesNow(ticket);
      // 票据的落点 room (detail link 进来「选中该 role + 该群聊」): turn 票据 = 这一轮说话的那个聊天, 其余 = 票据 wizard 的 home 群。
      // 只在它是现存 room 时给; 该 role 是不是它的成员留给前端判 (换 role 时不一定是)。
      const landing = ticket.turn ? channelOf(ticket.turn) : baseOfKey(ticket.selfTarget);
      const landingRoom = landing && (states.some((s) => s.id === landing) || (f.rooms ?? []).some((r) => r.id === landing)) ? landing : "";
      const schedules = f.schedules.filter((x) => (x.owner || x.createdBy || x.target) === role);
      const card = {
        ok: true, at: now,
        role: roleInfo(role, dir, f, roleStats(records, role, now, span), now),
        uid: uid || "",
        ledger: !!liveRooms(ticket),
        sessions: spans.map(wireSpan),
        session: span ? spanKey(span) : "all",
        plans: f.plans.filter((p) => p.owner === role && (p.state === "active" || p.state === "paused" || p.state === "completed")).map(publicPlan),
        // 日程栏与 main 同形: gate 去向 / 出错理由 / 执行目标 / 任务文件都要, 前端按老卡片渲染。
        schedules,
        stats: roleStats(records, role, now, span),
        charter: charterBrief(ticketRecords(store.list(), ticket), role),
        ...(uid && states.length ? { debts: debtsOf(states, uid, n) } : {}),
        // 此刻在做什么: 只给在跑的 (busy) —— 空闲的 wizard 没有「正在」。
        ...(uid && fact?.busy ? ((): { doing?: unknown } => { const d = turnReader(records, f).liveOf(uid); return d ? { doing: { ...d.line, dg: d.dg } } : {}; })() : {}),
        ...(landingRoom ? { landingRoom } : {}),
      };
      // card=1: 只要名片 (room 视角下左上角仍是 role, 不必为它再算一遍消息与时间轴)。
      if (url.searchParams.get("card") === "1") { json(res, 200, card); return; }
      const lx = ledgerIndex(states);
      const wire = wireMsg(lx.lookup, n.nameOf);
      const hist = uid && states.length
        ? wizardMessages(states, uid, { limit, ...(url.searchParams.get("before") ? { before: url.searchParams.get("before")! } : {}) }, n)
        : { msgs: [] as (RoomMsg & { roomLabel: string })[], total: 0 };
      const link = turnLinker(records, f);
      const deco = msgDecorator(states, n)(digestOf);
      const linked = <M extends RoomMsg>(m: M) => deco({ ...m, ...(link(m) ? { turn: link(m)! } : {}) });
      // 时间轴要的是视野 (HORIZON) 内的全部账本行, 不是分页那 60 条 —— 一轮的气泡就是它写进账本的行。
      const since = now - HORIZON_MS;
      const streamMsgs = uid && states.length
        ? wizardMessages(states, uid, { limit: 0 }, n).msgs.filter((m) => m.at >= since).map(wire).map(linked)
        : [];
      // 时间轴只回最近一页 (见 stream-page.ts); sbefore = 往前翻的游标, 带它时只回那一页的行, 名片 / 消息 / 名册一概不重复。
      // 注入头只有 #hash8 (上一条消息的房头): 时间轴要把块里的房间认回来, 按当前账本现建反查表;
      // 撞车的不进表 (认不出时退回块头里的显示名, 不猜)。
      const roomByHash = ((): ((h: string) => string | undefined) => {
        const byHash = new Map<string, string>();
        const dup = new Set<string>();
        for (const s of states) {
          const h = roomHash(s.id), prev = byHash.get(h);
          if (prev && prev !== s.id) dup.add(h); else byHash.set(h, s.id);
        }
        for (const h of dup) byHash.delete(h);
        return (h) => byHash.get(h);
      })();
      const sb = url.searchParams.get("sbefore"), sl = url.searchParams.get("slimit");
      const page = streamPage(
        withNotes(wizardStream(records, role, dir, now, {
          span,
          msgs: streamMsgs,
          woke: uid ? wokeRows(states, uid, since, n).map(wire) : [],
          roomLabel: n.roomLabel,
          roomByHash,
          chatLabel: roomShortOf(f),
          repliesOf: lx.repliesOf,
          lookup: lx.lookup,
          roomFrom: lx.roomFrom,
        }), uid ? states.flatMap((s) => memberNotes(s, n, uid).map((m) => noteRow(m, n.roomLabel(s.id)))) : []),
        { ...(sb !== null && Number.isFinite(Number(sb)) ? { before: Number(sb) } : {}), ...(sl !== null && Number.isFinite(Number(sl)) ? { limit: Number(sl) } : {}) },
      );
      if (sb !== null) { json(res, 200, { ok: true, at: now, stream: page.rows, ...(page.earlier !== undefined ? { streamEarlier: page.earlier } : {}) }); return; }
      json(res, 200, {
        ...card,
        // msgs=0: 前端 wizard 视图只画 stream, 这 60 条分页消息 (~80KB) 是白传; 缺省仍给, 老调用方 / 无 stream 的降级路径要用。
        ...(url.searchParams.get("msgs") === "0" ? {} : { msgs: hist.msgs.map(wire).map(linked) }),
        // 时间轴: 轮次为主线 (入 / 出 + 过程框), 账本行挂上去; 前端 wizard 视图按它画。
        stream: page.rows,
        ...(page.earlier !== undefined ? { streamEarlier: page.earlier } : {}),
        total: hist.total,
        ...(hist.earlier ? { earlier: hist.earlier } : {}),
        // rooms / names 不再随名片重复一份: 前端的名册与 room 表只认 /api/world (每次切视角省 ~75KB 原文)。
      });
    });
  });

  /** 关系图: room 二部图 + 家谱图层。 */
  const world: SimpleHandler = withTicket((ticket, url, res) => {
    void getFacts(ticket).then((f) => {
      const records = listRecent(ticket);
      const self = pickRole(makeDirectory(records, f), ticket, url);
      const { at, ...w } = buildWorld(records, f, { base: baseOfKey(self), self }, Date.now());
      // 未读 = 当前查看的 role 在每个 room 里游标之后别人说的行数 (room 账本的 member.seen); 只有 wizard 有游标。
      const uid = f.wizards.find((x) => x.target === self)?.uid ?? (self.startsWith("uid:") ? self.slice(4) : "");
      const byRoom = new Map(statesNow(ticket).map((s) => [s.id, s] as const));
      const withUnread = (r: RoomFact) => {
        const s = uid ? byRoom.get(r.id) : undefined;
        return { ...withRoomClass(r), unread: s ? unreadCount(s, { kind: "wizard", id: uid }) : 0 };
      };
      json(res, 200, {
        ok: true, at, ...w, rooms: w.rooms.map(withUnread), plans: w.plans.map(publicPlan),
        // 频道 (不是 room): 一组 topic room + host 身份, 前端图上画框用。种子 = daemon 推来的已知频道。
        channels: buildChannelFacts(w.rooms, f.channels ?? []),
        // 名字表: room 成员只有 id (uid / userid), 图上与消息里的显示名都从这里取。
        chatNames: f.chatNames, names: f.names ?? {}, humanNames: f.humanNames ?? {},
      });
    });
  });

  const tool: SimpleHandler = withTicket((ticket, url, res) => {
    const r = store.get(url.searchParams.get("turn") ?? "");
    const html = r && isTurn(r) && sees(ticket)(r) ? renderToolBody(r, url.searchParams.get("use") ?? "") : undefined;
    if (html === undefined) { json(res, 404, { ok: false, error: "未找到该工具调用" }); return; }
    json(res, 200, { ok: true, html });
  });

  /** 一条消息对应的那一轮的过程框。 */
  const turn: SimpleHandler = withTicket((ticket, url, res) => {
    const r = store.get(url.searchParams.get("turn") ?? "");
    if (!r || !isTurn(r) || !sees(ticket)(r)) {
      json(res, 404, { ok: false, error: "未找到这一轮" });
      return;
    }
    void getFacts(ticket).then((f) => {
      const lx = ledgerIndex(statesNow(ticket));
      const deco = roomDeco(makeDirectory(listRecent(ticket), f), { chatLabel: roomShortOf(f), repliesOf: lx.repliesOf, lookup: lx.lookup });
      // room 视图点开的过程框: 气泡就是那一行账本本身, 框里的 CLI 原话 (账本时代) 一律是过程。
      const era = r.createdAt >= lx.roomFrom || isInjection(r);
      json(res, 200, { ok: true, html: renderTurnBox(spokenTurn(r, [], era), ticketRecords(store.list(), ticket), Date.now(), deco) });
    });
  });

  const charter: SimpleHandler = withTicket((ticket, url, res) => {
    void getFacts(ticket).then((f) => {
      const records = ticketRecords(store.list(), ticket);
      const r = pickRole(makeDirectory(listRecent(ticket), f), ticket, url);
      const v = r ? charterView(records, r) : undefined;
      json(res, 200, v ? { ok: true, role: r, ...v } : { ok: true, role: r, none: true });
    });
  });

  /** ⌘K: room 名 / 成员 / 消息正文。范围 = 这张票据看得到的 room (与 /api/world 同一份)。 */
  const search: SimpleHandler = withTicket((ticket, url, res) => {
    const q = url.searchParams.get("q") ?? "";
    void getFacts(ticket).then((f) => {
      const facts = f.rooms ?? [];
      const ids = new Set(facts.map((r) => r.id));
      const r = searchRooms(statesNow(ticket).filter((s) => ids.has(s.id)), facts, namesOf(f), roomShortOf(f), q);
      // 命中里的 kind 同 /api/world: 语义 kind + transport + kindLabel (旧值落 legacyKind)。
      json(res, 200, {
        ok: true, q, ...r,
        rooms: r.rooms.map(withRoomClass),
        msgs: r.msgs.map((m) => ({ ...m, roomKind: classifyRoom(m.room, m.roomKind).kind })),
      });
    });
  });

  /** 看板: 房账本里的 duty 分四列 (超时 / 开着 / 完成 / 取消·passed), 按时间范围与当事人 / room / 频道收。
   *  只读已载入的 room: 先用快照的轻状态预筛 (loadCut), 冷归档 room 不在 ids() 里、也不会被 get 恢复。 */
  const duties: SimpleHandler = withTicket((ticket, url, res) => {
    const ledger = liveRooms(ticket);
    if (!ledger) { json(res, 503, { ok: false, error: "这个部署没有 room 账本 (只在 daemon 侧可读)" }); return; }
    const num = (k: string): number | undefined => { const v = url.searchParams.get(k); return v !== null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined; };
    void getFacts(ticket).then((f) => {
      const now = Date.now();
      const since = num("since") ?? 0, until = num("until");
      const thresholds = { remindMs: (f.overdueMin?.remind ?? 60) * 60_000, groupMs: (f.overdueMin?.group ?? 120) * 60_000 };
      const cut = loadCut(since, now, thresholds.groupMs);
      const snap = new Map((f.rooms ?? []).map((r) => [r.id, r] as const));
      // 快照里没有的 room (快照比账本旧) 照载: 宁可多读一个, 不漏一条账。
      const ids = ledger.ids().filter((id) => { const r = snap.get(id); return !r || roomWorthLoading(r, cut); });
      const states = ids.flatMap((id) => { try { const s = ledger.get(id); return s ? [s] : []; } catch { return []; } });
      const n = namesOf(f);
      const ch = chFrom(f);
      const uids = new Set(f.wizards.flatMap((w) => (w.uid ? [w.uid] : [])));
      const who = whoOfRef(url.searchParams.get("who") ?? "");
      const live = new Map(f.wizards.flatMap((w) => (w.uid ? [[w.uid, { alive: w.alive, busy: w.busy, parked: w.parked, waiting: w.waiting }] as const] : [])));
      const board = buildDutyBoard(states, {
        since, ...(until !== undefined ? { until } : {}), ...(who ? { who } : {}),
        ...(url.searchParams.get("room") ? { room: url.searchParams.get("room")! } : {}),
        ...(url.searchParams.get("channel") ? { channel: url.searchParams.get("channel")! } : {}),
        ...(num("limit") !== undefined ? { limit: num("limit")! } : {}),
        ...(url.searchParams.get("tree") === "1" ? { tree: true } : {}),
      }, { names: n, now, thresholds, known: (uid) => uids.has(uid) || !!f.names?.[uid], channelOf: ch, channelName: (id) => n.roomLabel(channelBaseOf(id)),
        holderState: (uid) => live.get(uid), staleMs: STALE_MS });
      // 「做」一段: 已关的账挂关账那一轮的摘要, 在跑的挂「正在: …」。一次请求里整棵树一起补, 前端不逐节点打接口。
      enrichBoard(board, states, n, turnReader(listRecent(ticket), f));
      json(res, 200, { ok: true, at: now, ...board, loaded: states.length, archived: (ledger.archived?.() ?? []).length });
    });
  });

  /** 统计视图。读口缺 / 不归这张票据的来源 (多 daemon 共 svr) = available:false, 前端说一句「读不到」, 不报错。 */
  const statsRoute: SimpleHandler = withTicket((ticket, url, res) => {
    const reader = stats && (!stats.ready || stats.ready()) && (!stats.serves || stats.serves(ticket.src)) ? stats : undefined;
    if (!reader) { json(res, 200, { ok: true, available: false }); return; }
    const w = url.searchParams.get("win") ?? "24h";
    const win: WinName = isWin(w) ? w : "24h";
    const u = Number(url.searchParams.get("until"));
    const until = Number.isFinite(u) && u > 0 ? u : undefined;
    // 泳道只在 6h / 24h 窗口给, 且要显式 lanes=1 (数字表 / 三张图不为它多读原始行)。
    const lanes = url.searchParams.get("lanes") === "1" ? reader.lanes?.(win, until) : undefined;
    // 并行图的桶宽: 不合窗口跨度的组合 (或读不了) 就不给, 前端退回窗口自带的步长。
    const pb = url.searchParams.get("bucket") ?? "";
    const parallel = isParBucket(pb) && parBucketOk(pb, win) ? reader.parallel?.(win, pb, until) : undefined;
    const send = (deps?: LaneDep[]): void => {
      try { json(res, 200, { ...reader.read(win, until), ...(lanes ? { lanes } : {}), ...(deps ? { deps } : {}), ...(parallel ? { parallel } : {}), available: true, at: Date.now() }); }
      catch (e) { json(res, 500, { ok: false, error: String(e) }); }
    };
    const ledger = lanes ? liveRooms(ticket) : undefined;
    if (!lanes || !ledger) { send(); return; }
    // 依赖连线读账本 (duty 的 for 血缘); 账本读不到 (独立 svr 没有 room 读口) 就只是没有连线。
    void Promise.resolve(facts ? facts(ticket.src) : EMPTY_FACTS).catch(() => EMPTY_FACTS).then((f) => {
      const now = Date.now();
      const snap = new Map((f.rooms ?? []).map((r) => [r.id, r] as const));
      const cut = loadCut(lanes.from, now, 0);
      const states = ledger.ids().filter((id) => { const r = snap.get(id); return !r || roomWorthLoading(r, cut); })
        .flatMap((id) => { try { const s = ledger.get(id); return s ? [s] : []; } catch { return []; } });
      const uidTarget = new Map(f.wizards.flatMap((w) => (w.uid ? [[w.uid, w.target] as const] : [])));
      const lane = new Set(lanes.lanes.map((l) => l.w));
      send(laneDeps(states, (uid) => uidTarget.get(uid), lanes.from, lanes.to).filter((e) => lane.has(e.a) && lane.has(e.b)));
    });
  });

  return { page, styles: asset(chatStyles), script: asset(chatScript), vendor: asset(chatVendor), world, room, wizard, turn, tool, charter, search, duties, stats: statsRoute };
};

/** Path → handler map; the daemon registers each, svr dispatches through it. */
export const chatRouteTable = (routes: ChatRoutes): Record<string, SimpleHandler> => ({
  "GET /role": routes.page,
  "GET /chat/app.css": routes.styles,
  "GET /chat/app.js": routes.script,
  "GET /chat/vendor.js": routes.vendor,
  "GET /api/world": routes.world,
  "GET /api/room": routes.room,
  "GET /api/wizard": routes.wizard,
  "GET /api/turn": routes.turn,
  "GET /api/tool": routes.tool,
  "GET /api/charter": routes.charter,
  "GET /api/search": routes.search,
  "GET /api/duties": routes.duties,
  "GET /api/stats": routes.stats,
});

/** Route keys, single-sourced so the daemon's registration can't drift. */
export const CHAT_ROUTE_KEYS = [
  "GET /role", "GET /chat/app.css", "GET /chat/app.js", "GET /chat/vendor.js",
  "GET /api/world", "GET /api/room", "GET /api/wizard", "GET /api/turn", "GET /api/tool", "GET /api/charter", "GET /api/search", "GET /api/duties", "GET /api/stats",
] as const;
