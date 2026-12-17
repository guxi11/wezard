// 工具调用 / 授权详情。Store + rendering 都在 shared/, 本文件是 daemon 侧胶水:
//   • 单例 store (init on boot, replay)
//   • record*() 写本地 + 可选转发到 remote svr (共享网络上的 detail 服务)
//   • buildDetailUrl 用 config.detailPublicBase / detailRemoteBase / LAN IP 兜底
//   • makeDetailHandler 把 GET /detail?id=xxx 渲染成 HTML
import { randomBytes } from "node:crypto";
import type { Logger } from "pino";
import type { Decision } from "./pending.js";
import type { Handler } from "./http.js";
import { resolvePublicHost } from "../shared/lan-ip.js";
import { baseOfKey } from "../shared/session-label.js";
import { wizardStore } from "./wizard.js";
import {
  createDetailStore,
  type ApprovalDecision,
  type ApprovalDetailRecord,
  type CharterRecord,
  type CharterLineage,
  type ChatTicketRecord,
  type DetailRecord,
  type DetailStore,
  type MarkDetailRecord,
  type ToolDetailRecord,
  type TurnDetailRecord,
  type TurnInject,
  type TurnItem,
  type TurnUsage,
} from "../shared/detail-store.js";
import { renderDetailPage, renderNotFound } from "../shared/detail-render.js";
import { createChatRoutes, chatRouteTable, CHAT_ROUTE_KEYS, type RoomReader, type WorldFactsProvider } from "../shared/chat-http.js";
import type { ChannelOf } from "../shared/room-view.js";
import { EMPTY_FACTS } from "../shared/world.js";
import { canonicalDir, daemonSourceOf } from "../shared/instance-id.js";
import { roomsDirOf } from "../shared/room.js";
import { createStatsReader, statsDirOf, type StatsReader } from "../shared/stats-store.js";
import { feedStatsLine, flushStatsSession, initStatsLog, recordStatsTurn } from "./stats-log.js";
import { emitTurnClosed } from "../shared/turn-events.js";
import type { TxLine } from "../shared/stats.js";

export type { ToolDetailRecord, ApprovalDetailRecord, TurnDetailRecord, MarkDetailRecord, TurnItem, TurnInject, TurnUsage, CtxCut, TurnFrom, TurnAgentMeta } from "../shared/detail-store.js";

let store: DetailStore | null = null;
let remoteBase = "";
let remoteToken = "";
// 关系视图的注册表侧数据源。路由在 boot 早期就注册好了, 而 wizard/plan/schedule
// 注册表要到 mirror 块才建得起来 —— 所以这里存的是 provider 而不是数据, 由那边
// 装上 (同 bindWizardStore 的取舍)。装上之前关系图退化成只画观测边。
let worldFacts: WorldFactsProvider | undefined;
export const setWorldFactsProvider = (fn: WorldFactsProvider): void => { worldFacts = fn; startFactsForward(); };
// room 账本读者 (room 历史路由的第 4 参, room-ui): chatHandlers 在 boot 早期被调用,
// 与 worldFacts 同一模式 —— 先挂闭包, room store 在 mirror 块里才 set。
let roomReader: RoomReader | undefined;
export const setRoomReader = (r: RoomReader): void => { roomReader = r; };
/** 路由在 boot 早期就建好了 (chatHandlers), 账本更晚才开 —— 传进去的必须是这个代理:
 *  每次调用都现取, 否则钉死成 undefined, 整页看不到 room 历史 (room-ui 那次的真实故障)。 */
const liveRoomReader: RoomReader = {
  ids: () => roomReader?.ids() ?? [],
  get: (id) => roomReader?.get(id),
  archived: () => roomReader?.archived?.() ?? [],
  ready: () => !!roomReader,
};

// 注册表侧的事实同样要过河。turn 记录是 POST /d 一条条推的, 但身份 / 家谱 / plan /
// 日程不是"发生的事", 而是"当下的状态" —— 没有增量可推, 只能整份快照定期覆盖。
// 30s: 采一次要按 pane 问一遍 tmux (见 index.ts 的 WORLD_TTL 说明), 而一个开着的
// 浏览器本来就 6s 问一次, 这个频率比它轻五倍, 却足够让远端的日程与名册是准的。
const FACTS_PUSH_MS = 30_000;
/** 上一次没推成 (svr 正在重启 / 还没起来) 就紧着重试 —— svr 的快照只在内存里,
 *  它起来后到下一次推送之间, 名册是真的缺席。 */
const FACTS_RETRY_MS = 5_000;
let factsTimer: NodeJS.Timeout | undefined;
/** 快照与转发记录的来源署名 —— 一个 svr 可能接着好几个 daemon (同机也可能), 它按这个键分区
 *  (见 shared/instance-id.ts)。initDetailPersistence 按 stateDir 定下来。 */
let source = "";
/** 本 daemon 的 room 账本目录 (规范路径), 随快照报给 svr: 同机 svr 只把它本地读的那份账本给对得上的来源。 */
let ledgerDir = "";
/** 本 daemon 的统计目录 (规范路径), 随快照报给 svr —— 同 ledgerDir 的归属判定。 */
let statsHome = "";
let statsReader: StatsReader | undefined;

/** 推一次, 答「推成没有」。占位快照 (absent) 不推: 那不是注册表的状态, 推过去只会覆盖掉一份好的。 */
const pushFacts = async (): Promise<boolean> => {
  if (!remoteBase || !worldFacts) return false;
  const facts = await Promise.resolve(worldFacts()).catch(() => undefined);
  if (!facts || facts.absent) return false;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (remoteToken) headers.authorization = `Bearer ${remoteToken}`;
  return fetch(`${remoteBase.replace(/\/+$/, "")}/w`, {
    method: "POST",
    headers,
    body: JSON.stringify({ source, facts, ...(ledgerDir ? { roomsDir: ledgerDir } : {}), ...(statsHome ? { statsDir: statsHome } : {}) }),
  }).then((r) => r.ok, () => false); // 同 forwardToRemote: 远端挂了不该影响本机
};

// 聊天票据是长期凭据, 却只在造出来那一刻推过一次: 远端换过地址 (lisct → 本机 svr)、
// 或那一下 svr 恰好不在, 它就永远缺席 —— 链接在本机开得了, 在 svr 上「未找到该会话」。
// 所以每次 (重新) 连上远端都把全部票据补推一遍; 一个聊天一条, 量可以忽略, svr 侧 put 幂等。
// 宪章同理: 一个 wizard 一份、只在出生那刻推一次, 错过了就要等它下次重生。
const forwardTickets = (): void =>
  store?.list().filter((r) => r.kind === "chat" || r.kind === "charter").forEach(forwardToRemote);

// 两个前置条件 (配了远端、装上了 provider) 谁先到都可能 —— 两处都调一次, 起过就不再起。
const startFactsForward = (): void => {
  if (factsTimer || !remoteBase || !worldFacts) return;
  let linked = false;
  const tick = (): void => {
    void pushFacts().then((ok) => {
      if (ok && !linked) forwardTickets();
      linked = ok;
      factsTimer = setTimeout(tick, ok ? FACTS_PUSH_MS : FACTS_RETRY_MS);
      factsTimer.unref();
    });
  };
  factsTimer = setTimeout(tick, 0);
  factsTimer.unref();
};

// 转发失败静默 — 远端 svr 挂了不该拖垮本地工具调用。
const forwardToRemote = (rec: DetailRecord): void => {
  if (!remoteBase) return;
  const url = `${remoteBase.replace(/\/+$/, "")}/d`;
  // 只在过河时署名: 本地 store 不分来源, svr 上的票据按 src 只看自己 daemon 的记录。
  const body = JSON.stringify(source ? { ...rec, src: source } : rec);
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (remoteToken) headers.authorization = `Bearer ${remoteToken}`;
  fetch(url, { method: "POST", headers, body }).catch(() => { /* ignore */ });
};

export const initDetailPersistence = (stateDir: string, log?: Logger): void => {
  store = createDetailStore({ stateDir, log });
  initStatsLog(stateDir, log);
  statsHome = canonicalDir(statsDirOf(stateDir));
  statsReader = createStatsReader(statsDirOf(stateDir));
  source = daemonSourceOf(stateDir);
  ledgerDir = canonicalDir(roomsDirOf(stateDir));
};

export const configureRemoteForward = (base: string, token: string): void => {
  remoteBase = base.trim();
  remoteToken = token.trim();
  startFactsForward();
};

// Decision (pending.ts) 是 4 项;detail 层扩了 timeout/swept 两个终态。
const toApprovalDecision = (d: Decision | "timeout" | "swept"): ApprovalDecision => d;

export const recordTool = (rec: Omit<ToolDetailRecord, "kind" | "createdAt"> & { createdAt?: number }): void => {
  if (!store) return;
  store.recordTool(rec);
  const full = store.get(rec.id);
  if (full) forwardToRemote(full);
};

export const recordToolResult = (toolUseId: string, full: string): void => {
  if (!store) return;
  store.recordToolResult(toolUseId, full);
  const rec = store.get(toolUseId);
  if (rec) forwardToRemote(rec);
};

export const recordApproval = (
  rec: Omit<ApprovalDetailRecord, "kind" | "createdAt" | "decision" | "decidedAt" | "decidedBy"> & { createdAt?: number },
): void => {
  if (!store) return;
  store.recordApproval(rec);
  const full = store.get(rec.id);
  if (full) forwardToRemote(full);
};

export const recordApprovalDecision = (
  reqId: string,
  decision: Decision | "timeout" | "swept",
  decidedBy?: string,
): void => {
  if (!store) return;
  store.recordApprovalDecision(reqId, toApprovalDecision(decision), decidedBy);
  const rec = store.get(reqId);
  if (rec) forwardToRemote(rec);
};

// 上下文断点标记: 清空/轮换发生的那一刻就落一条独立记录, chat 线程据此画分隔线,
// 不必等下一轮开口 (那一轮还可能是个被丢弃的空壳)。
export const recordMark = (rec: Omit<MarkDetailRecord, "kind" | "createdAt"> & { createdAt?: number }): void => {
  if (!store) return;
  store.recordMark(rec);
  const full = store.get(rec.id);
  if (full) forwardToRemote(full);
};

// notify 贴进群的那段话: rolepage 把它画成发话 wizard 在那个群里的一条出消息。
// P7-S3b: id 可指定 —— 出站 tracker 的 hook 拿流 id 当 post id, 占位→交付同一流
// 两次落账时 upsert 成一条 (detail 只画最终交付的那句)。

// 宪章: 每次渲染都是一次 spawn 要压进系统提示的那份 —— 记下来, rolepage 才看得见它在吃多少上下文。
export const recordCharter = (target: string, text: string, lineage?: CharterLineage): void => {
  if (!store || !target || !text.trim()) return;
  const full: CharterRecord = { kind: "charter", id: `k${randomBytes(12).toString("base64url")}`, createdAt: Date.now(), target, text, ...(lineage ? { lineage } : {}) };
  store.put(full);
  forwardToRemote(full);
};

/** 这条记录出现之前就已经活着的 wizard: 从 spawn 落在盘上的那份补一条, 已经有了就不动。 */
export const backfillCharter = (target: string, text: string, at: number): void => {
  if (!store || store.list().some((r) => r.kind === "charter" && r.target === target)) return;
  const full: CharterRecord = { kind: "charter", id: `k${randomBytes(12).toString("base64url")}`, createdAt: at, target, text };
  store.put(full);
  forwardToRemote(full);
};

// Brief 模式聚合详情: 一个 turn 的时间线。startTurn 建空壳,item 增量 append,close 收尾。
// 每次变更都完整重推整条 record 给 remote svr — svr 侧存的是 last-write-wins 快照。
export const recordTurnStart = (
  rec: Omit<TurnDetailRecord, "kind" | "createdAt" | "updatedAt" | "closed" | "items"> & { createdAt?: number },
): void => {
  if (!store) return;
  store.startTurn(rec);
  const full = store.get(rec.id);
  if (full) forwardToRemote(full);
};

// 问话以落盘为准 —— 注入前记下的原文缺了 CLI 插进去的东西 (如图片的 `[Image #N]`)。
export const recordTurnQuery = (id: string, userQuery: string, same: (prev: string | undefined) => boolean): void => {
  if (!store || !userQuery) return;
  const r = store.get(id);
  if (r?.kind !== "turn" || r.userQuery === userQuery || !same(r.userQuery)) return;
  store.put({ ...r, userQuery, updatedAt: Date.now() });
  const full = store.get(id);
  if (full) forwardToRemote(full);
};

/** 一轮跑着时插进来的一句。同一句 (同时刻同正文) 只记一次 —— tail 重放不该把它记成两句。 */
export const recordTurnInject = (id: string, inj: TurnInject): void => {
  if (!store) return;
  const r = store.get(id);
  if (r?.kind !== "turn" || (r.injects ?? []).some((x) => x.ts === inj.ts && x.body === inj.body)) return;
  store.put({ ...r, injects: [...(r.injects ?? []), inj], updatedAt: Date.now() });
  const full = store.get(id);
  if (full) forwardToRemote(full);
};

export const recordTurnItem = (id: string, item: TurnItem): void => {
  if (!store) return;
  const full = store.get(store.appendTurnItem(id, item) ?? id);
  if (full) forwardToRemote(full);
};

/** 把最后一枚同正文的 text 项升级为 final —— tail 已按软收口记过这句话 (final:false),
 *  收口时别再追加一条同文的, 就地升级。返回是否升级成功。 */
export const markTurnTextFinal = (id: string, body: string): boolean => {
  if (!store) return false;
  const r = store.get(id);
  if (r?.kind !== "turn") return false;
  let idx = -1;
  for (let i = r.items.length - 1; i >= 0; i--) {
    const x = r.items[i]!;
    if (x.t === "text" && x.body === body && x.final !== true) { idx = i; break; }
  }
  if (idx < 0) return false;
  store.put({ ...r, items: r.items.map((x, i) => (i === idx ? { ...x, final: true } : x)), updatedAt: Date.now() });
  const full = store.get(id);
  if (full) forwardToRemote(full);
  return true;
};

export const recordTurnUsage = (id: string, delta: { model?: string; effort?: string; messageId?: string; usage?: TurnUsage }): void => {
  if (!store) return;
  store.addTurnUsage(id, delta);
  const full = store.get(id);
  if (full) forwardToRemote(full);
};

/** mirror 尾读到的一行 transcript → 统计日志 (见 stats-log.ts)。 */
export const recordStatsLine = (sessionId: string, target: string, line: unknown): void => feedStatsLine(sessionId, target, line as TxLine);

/** 一轮首次收口 → 一行统计 (并行数的原料), 并把它会话里挂着的最后一个调用写出去。已经收过口的不再记。 */
const statsOnClose = (r: DetailRecord | undefined): void => {
  if (r?.kind !== "turn" || r.closed) return;
  if (r.sessionId) flushStatsSession(r.sessionId);
  if (r.agent) return; // 子 agent 的轮挂在父会话上, 不单独算并行
  recordStatsTurn({ s: r.createdAt, e: Date.now(), ...(r.target ? { w: r.target } : {}), ...(r.model ? { m: r.model } : {}), ...(r.usage ? { n: r.usage.calls } : {}), ...(r.sessionId ? { x: r.sessionId.slice(0, 8) } : {}), id: r.id });
};

export const recordTurnClose = (id: string): void => {
  if (!store) return;
  const r = store.get(id);
  statsOnClose(r);
  store.closeTurn(id);
  if (r?.kind === "turn" && r.sessionId) emitTurnClosed(r.sessionId);
  const full = store.get(id);
  if (full) forwardToRemote(full);
};

// 收尾此前遗留未关闭的 turn (按 target + sessionId 限定, 排除仍在收尾的当前 turn)。
export const recordCloseOpenTurns = (scope: { target?: string; sessionId?: string; exceptIds?: readonly string[] }): void => {
  if (!store) return;
  const before = new Map(store.list().filter((r) => r.kind === "turn" && !r.closed).map((r) => [r.id, r] as const));
  for (const id of store.closeOpenTurns(scope)) {
    const r = before.get(id);
    statsOnClose(r);
    if (r?.kind === "turn" && r.sessionId) emitTurnClosed(r.sessionId);
    const full = store.get(id);
    if (full) forwardToRemote(full);
  }
};

export const getDetail = (id: string): DetailRecord | undefined => store?.get(id);

/** 这次 tool_use 是否已经落过库。单卡记录会被容量回收挤掉 (一个挂了几小时的审批),
 *  所以再问一遍有没有哪一轮还握着它 —— 两处都没有, 才算真丢了。 */
export const knowsToolUse = (toolUseId: string): boolean =>
  getDetail(toolUseId)?.kind === "tool" ||
  (store?.list() ?? []).some((r) => r.kind === "turn" && r.items.some((it) => it.t === "tool_use" && it.toolUseId === toolUseId));

// 一个 wizard 名字背后的 rolepage 链接需要一张票据 —— `?id=` 既是凭据, 也是页面默认
// 落点。从没跑过一轮的会话没有自己的票据, 返回 undefined。
export const latestTurnIdFor = (target: string): string | undefined => latestTurnId((r) => r.target === target);

/** 这个会话**当前这一轮**若是人开的 (有问话、没有同伴出处), 那句原话; 回执 / peer 轮 = 无。
 *  管家开需求根单时记「需求原话」用: 取更早一轮的人话会把上一件事的话记到这件上。 */
export const currentHumanQueryOf = (target: string): string | undefined => {
  const id = latestTurnIdFor(target);
  const r = id ? store?.get(id) : undefined;
  return r?.kind === "turn" && r.userQuery && !r.from ? r.userQuery : undefined;
};

/** 这个会话还开着的轮次 (子 agent 的不算), 新的在前 —— reload 时正跑着的那一轮旧进程没来得及收口, 也有排着还没接上的。 */
/** 这个会话最近一轮记在谁名下 —— 镜像绑定已经对不上时 (/clear 换了 sid、绑定刚丢) 认它归哪个机器人用。 */
export const targetOfSession = (sessionId: string): string | undefined =>
  (store?.list() ?? [])
    .filter((r): r is TurnDetailRecord => r.kind === "turn" && r.sessionId === sessionId && !!r.target)
    .sort((x, y) => y.updatedAt - x.updatedAt)[0]?.target;

export const openTurnsOf = (target: string, sessionId: string): TurnDetailRecord[] =>
  (store?.list() ?? [])
    .filter((r): r is TurnDetailRecord => r.kind === "turn" && r.target === target && r.sessionId === sessionId && !r.closed && !r.agent)
    .sort((x, y) => y.createdAt - x.createdAt);

/** 这个会话最近一次有人开口的那一轮落下的频道印章。没有问话也没有出处的续写轮
 *  只是沿用来的, 可能正是一次 reload 记错的, 都不算数。 */
export const lastChannelOf = (target: string): Pick<TurnDetailRecord, "channel" | "speaker" | "from"> | undefined => {
  const id = latestTurnId((r) => r.target === target && r.channel !== undefined && !!(r.userQuery || r.from));
  const r = id ? store?.get(id) : undefined;
  return r?.kind === "turn" ? { channel: r.channel, speaker: r.speaker, from: r.from } : undefined;
};

// 一个聊天的长期票据 —— 没有就现造一条。任一有效票据都能看任一 role (见 chat-http
// 的 capability 说明), 所以一张聊天级的票据不多给任何权限; 从谁的视角看交给 `role=`。
// 为什么不能只靠 turn 记录: detail store 只留 24h / 1000 条, 而跨聊天派活的收信方
// 恰恰常常是刚出生 / 闲了一天的 wizard —— 气泡就落在它那个群里, 它却是全场唯一
// 点不开的那个名字。票据一个聊天一条、不参与回收, 于是「有没有链接」不再取决于
// 「最近有没有跑过一轮」。
export const chatTicketFor = (base: string): string | undefined => {
  if (!store || !base) return undefined;
  const found = store.list().find((r) => r.kind === "chat" && r.target === base);
  if (found) return found.id;
  // 长期凭据, 熵给足 —— turn id 那种 `t<时间戳><6 随机>` 的强度是按 24h 寿命定的。
  const rec: ChatTicketRecord = {
    kind: "chat",
    id: `c${randomBytes(12).toString("base64url")}`,
    createdAt: Date.now(),
    target: base,
  };
  store.put(rec);
  forwardToRemote(rec);
  return rec.id;
};

const latestTurnId = (pick: (r: TurnDetailRecord) => boolean): string | undefined =>
  store?.list()
    .filter((r): r is TurnDetailRecord => r.kind === "turn" && pick(r))
    .reduce<TurnDetailRecord | undefined>((best, r) => (best && best.updatedAt >= r.updatedAt ? best : r), undefined)
    ?.id;

// 视图监听的实际口 (http.ts 的 onView 报来, 同时写进 <stateDir>/run/ports.json):
// undefined = 还没定 (boot 早期, 先用配置口), null = 没起来 (port=0 / 全被占)。
let viewPort: number | null | undefined;
export const setViewPort = (port: number | null): void => { viewPort = port; };
/** 没有任何 base、视图口也没起来: 本机链接一定是死链。 */
export const linksDead = (publicBase: string): boolean => !publicBase && !remoteBase && viewPort === null;

/** 链接入口配置的读口: `detailLinks` 非空就取代 `detailPublicBase`。 */
export interface LinkConf { detailPublicBase: string; detailLinks?: readonly { name: string; base: string }[]; host: string; port: number }
/** 主入口的 base (卡片 / 气泡头 / 身份识别用): 列表第一条, 没列表 = 老的单值 detailPublicBase。 */
export const publicBaseOf = (d: Pick<LinkConf, "detailPublicBase" | "detailLinks">): string =>
  d.detailLinks?.length ? d.detailLinks[0]!.base : d.detailPublicBase;

// URL 优先级: publicBase (反代/自定义 host) > remoteBase (chat 端直连 svr)
// > fallback host + **实际监听口** (回环 → LAN IP 替换; 配置口被占时视图落在 +N 上)。
// 都没有 (视图没起来 / port=0) = "": 调用方按无链接处理 (裸头 / 卡片不挂跳转), 不发死链。
// forceInnerBrowser=1 / ww_vw / ww_vh: WeCom 桌面端识别参数, 让链接在内置浏览器打开。
export const detailRoot = (publicBase: string, fallbackHost: string, fallbackPort: number): string => {
  if (publicBase) return publicBase.replace(/\/+$/, "");
  if (remoteBase) return remoteBase.replace(/\/+$/, "");
  const port = viewPort === undefined ? fallbackPort : viewPort;
  return port ? `http://${resolvePublicHost(fallbackHost)}:${port}` : "";
};

// ww_uniq 决定 WeCom 内置浏览器窗口复用: 同 chat 的所有 detail 链接共用一个窗口,
// 而不是每条 id 各开一个。无 chatId 时退回 record id (保留旧行为)。
const detailParams = (id: string, uniq?: string, role?: string): string =>
  new URLSearchParams({
    id,
    ...(role ? { role } : {}),
    forceInnerBrowser: "1", ww_vw: "1600", ww_vh: "1200", ww_uniq: uniq ?? id,
  }).toString();

/** 全部入口 `{name, root}` 按配置序; 空根 (视图没起来且无 base) 丢掉, 相同的根只留第一条。
 *  没配 `detailLinks` = 老行为: 恰好一条无名入口 (根可能为空 → 空数组)。 */
export const detailRoots = (d: LinkConf): { name: string; root: string }[] =>
  (d.detailLinks?.length ? d.detailLinks : [{ name: "", base: d.detailPublicBase }])
    .map(({ name, base }) => ({ name: name.trim(), root: detailRoot(base, d.host, d.port) }))
    .filter(({ root }, i, all) => root && all.findIndex((x) => x.root === root) === i);

/** 没有根就没有链接 (""), 不拼出一个 `/detail?…` 相对路径。 */
const under = (root: string, path: string): string => (root ? `${root}${path}` : "");

export const buildDetailUrl = (
  publicBase: string,
  fallbackHost: string,
  fallbackPort: number,
  id: string,
  uniq?: string,
): string => under(detailRoot(publicBase, fallbackHost, fallbackPort), `/detail?${detailParams(id, uniq)}`);

// Rolepage 入口。id 是那条 turn 记录 —— 它是凭据, 也是没指定视角时的默认落点
// (那一轮的 wizard, 以及它所在的那个群); `role` 显式指定从谁的视角看。role 用 target
// key 而不是名字: 名字可以改, key 不变, 链接发出去之后不该因为改名失效。
export const buildChatUrl = (
  publicBase: string,
  fallbackHost: string,
  fallbackPort: number,
  id: string,
  uniq?: string,
  role?: string,
): string => under(detailRoot(publicBase, fallbackHost, fallbackPort), `/role?${detailParams(id, uniq, role)}`);

// 一个 wizard 的 rolepage URL —— 气泡头上的链接都走这里。票据优先取它自己最近
// 那条 turn, 取不到退到它所在聊天的长期票据 (见 chatTicketFor): 任一有效票据都能看
// 任一 role, 视角由 `role=` 明说, 所以换票既不多给权限也不会开错人。
// undefined = store 还没起来 (boot 早期), 调用方退回裸头。
export const chatUrlFor = (d: LinkConf, target: string): string | undefined =>
  chatUrlsFor(d, target)[0]?.url;

/** 同一张票据在每个入口上的 rolepage 链接 (气泡尾部同时全挂); 主入口在前。 */
export const chatUrlsFor = (d: LinkConf, target: string): { name: string; url: string }[] => {
  const id = latestTurnIdFor(target) ?? chatTicketFor(baseOfKey(target));
  return id ? detailRoots(d).map(({ name, root }) => ({ name, url: `${root}/role?${detailParams(id, roleUniq(target), target)}` })) : [];
};

// rolepage 的 ww_uniq 取 wizard 名字: 同一个 wizard 的链接复用一个 WeCom 窗口, 不同
// wizard 各开各的。名册还没有它 (boot 早期 / 未落名) 时退回 target key。
export const roleUniq = (target: string): string => wizardStore()?.get(target)?.name || target;

// Chat 视图路由 (页面 + JSON API + SSE)。store 未初始化时全部 503 —— 只可能发生在
// initDetailPersistence 之前, 正常启动路径不会命中。
/** channel-posts 的读侧解析器 (index 注入; 没有 = 频道 / 帖子按普通群画)。 */
let channelRefOfRoom: ChannelOf | undefined;
export const setChannelRef = (f?: ChannelOf): void => { channelRefOfRoom = f; };

export const chatHandlers = (): Record<string, Handler> => {
  // provider 以闭包间接引用 —— chatHandlers 在 boot 早期就被调用, 那时 mirror 块
  // 还没装上 provider; 直接把 worldFacts 传进去会把 undefined 钉死。
  const routes = store ? chatRouteTable(createChatRoutes(store, () => (worldFacts ? worldFacts() : EMPTY_FACTS), undefined, liveRoomReader, channelRefOfRoom, statsReader)) : {};
  const unavailable: Handler = (_req, res) => {
    res.statusCode = 503;
    res.end("detail store not ready");
  };
  return Object.fromEntries(
    CHAT_ROUTE_KEYS.map((key) => {
      const h = routes[key];
      return [key, h ? ((req, res, url) => h(req, res, url)) as Handler : unavailable];
    }),
  );
};

export const makeDetailHandler = (log: Logger): Handler => {
  return (_req, res, url) => {
    const id = url.searchParams.get("id") ?? "";
    if (!id) {
      res.statusCode = 400;
      res.setHeader("content-type", "text/plain; charset=utf-8");
      res.end("missing ?id=");
      return;
    }
    const rec = getDetail(id);
    if (!rec) {
      res.statusCode = 404;
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(renderNotFound(id));
      log.info({ id }, "detail not found");
      return;
    }
    res.statusCode = 200;
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.end(renderDetailPage(rec));
  };
};
