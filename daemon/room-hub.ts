// room 模型的唯一 append 口子 + 唤醒泵 (契约 §2 / §3 / §3a / §3b / §5)。
//
// 人 (inbound) 与 wizard (工具) 都从 append 进: judge (ACL / status 写入权 / 覆盖 / 去重 /
// 唤醒 / 预算) → 落盘 → 扇出 (镜像进企微 + 唤醒泵)。被拒的发言不成行。
//
// 唤醒泵不持有任何队列事实: 「谁该被叫、给它看什么」每次都从账本现算 —— 某 room 里有
// wake∋uid 且 seq > 它的 seen 游标的行 = 待唤醒。投递成功才写 seen 行; 不确定就不推游标,
// 下次重投时标「可能已读过」。所以 reload / teardown 清掉内存, 未投的消息也不会丢。
//
// 终句零语义: 本文件不读 transcript。一轮结束 (mirror 报 idle) 时只看账本: 唤醒它的 duty
// 还开着、它在最近一次被唤醒之后又没 chat_reply 过 (任何 status, progress / need 也算交代)
// → 当轮提醒一次; 再闲下来仍没交代 → 给提问者写一条系统行。
// 带 Stop hook 的后端 (onStop) 把「提醒一次」提前到轮内: CLI 要结束时 hook 来问, 有欠账就
// block 让它同一轮接着交代; 轮终这条路只在 hook 没来问时兜底。
import type { Logger } from "pino";
import {
  DAEMON, afterIsFake, afterTriggerText, afterWakeDue, dutyAnswered, hasMonitor, holderOf, isBoundRoom, judge, mirrors, coversBubble, openDuties,
  renderMsgLine, replyHintDue, sameWho, unreadFor, whoKey, type Draft, type Duty, type JudgeCtx, type MsgRow, type RoomOp, type RoomState, type Verdict, type Who,
  isDirectParent, msgIdOf, roomHash, roomMark,
} from "../shared/room.js";
import type { WakeTail } from "./notices.js";
import type { RoomStore } from "./rooms.js";
import type { DeliveryBatch, ShortIdLog } from "./short-id-log.js";
import type { DeliveryEvent } from "./delivery-log.js";
import { sleep } from "../shared/std.js";
import { STATUS_GUIDE } from "../shared/room-overdue.js";
import { parseThreadRoomId } from "../shared/topic-room.js";

/** gone = 目标没有任何会话绑定 (stop_wizard end / /kill 丢掉了它): 重试也贴不进去, 要有人重生或改派。
 *  唯一例外是先过 coldStart (帖子 / 频道 room 只落记录的实例, 第一次唤醒时由它起会话)。
 *  modal = 目标停在 CLI 原生确认框上, 注入会被拒 (不能替你点掉框)。 */
export type PasteResult = "ok" | "uncertain" | "failed" | "gone" | "modal";
/** 投递失败 (failed / gone / modal) 按 (uid, room, msg) 退避 + 上限: 第 n 次失败后等 base × 2^(n-1)
 *  (封顶 maxBackoff), attempts 到 maxAttempts 后不再自动重试 (新行到来仍可立即尝试)。 */
export const DELIVERY_FAIL_BASE_MS = 30_000;
export const DELIVERY_FAIL_MAX_ATTEMPTS = 5;
export const DELIVERY_FAIL_MAX_BACKOFF_MS = 30 * 60_000;

export interface HubPorts {
  store: RoomStore;
  /** 最近投递记录 (短 id 补全的依据; 轮终 / reload 后仍有效)。不给 = 短 id 只能走可行动报错。 */
  deliveryLog?: ShortIdLog;
  log?: Logger;
  now?: () => number;
  /** uid → 现在的 target 与名字 (投递 / 渲染那一刻现查)。 */
  wizardOf: (uid: string) => { target: string; name: string; parentUid?: string } | undefined;
  /** 名字渲染: wizard → .名字, 人 → userid (或人名), daemon → wezard。 */
  nameOf: (w: Who) => string;
  roomLabel: (room: string) => string;
  /** 绑定 room 的镜像出站 (§3a)。cover = 被这一行覆盖占位气泡的那条人话行。
   * 返回 true = 已成功交给传输 (O3 的 room: mirrored 以它为准)。 */
  mirror: (row: MsgRow, cover?: MsgRow) => Promise<boolean>;
  /** pane 原语: 有无活 pane / 空闲判定 / 先 Esc / 粘贴一段文本。cold 的目标不算忙 ——
   *  贴进去时 injectText 会为它重生, 所以缺省 live 视为 true 的老行为。 */
  live?: (target: string) => Promise<boolean>;
  idle: (target: string) => Promise<boolean>;
  /** 判忙时的**进度**判据: 目标绑定的 transcript 最后一条真记录的时刻 (0 = 没有 / 读不到)。
   *  判忙期间它比上次观测大 = 这一轮还在调工具前进, 判忙起点重置、不升级; 连续
   *  BUSY_ESCALATE_MS 也不前进才是真卡住。缺省不给 = 老行为 (纯 5 分钟超时)。 */
  activeAt?: (target: string) => number;
  /** 「真在干活」的两条判据 (判忙升级前现查, 任一为真就不 Esc):
   *  inFlight = transcript 里有 tool_use 还没有 tool_result —— 长工具调用执行期间不写行,
   *  activeAt 看着就是卡死; inApproval = 这个会话有一张挂着的审批卡在等人点。
   *  缺省不给 = 老行为 (只看 activeAt)。 */
  inFlight?: (target: string) => boolean;
  inApproval?: (target: string) => boolean;
  interrupt: (target: string) => Promise<void>;
  /** `tail` = 这次唤醒要挂的提醒尾巴 (见 tailOf); pane 放行之后才由 injectText 渲染。 */
  paste: (target: string, text: string, tail?: WakeTail) => Promise<PasteResult>;
  /** `paste` 拿到 gone 之后的一次冷启动 (帖子 / 频道 room 的实例只落记录、不预起 pane —— 第一次被
   *  唤醒时由它起会话)。返回:
   *   "started"  = 会话已起好 (newSession 已返回), 立刻重投这一批;
   *   "birthing" = 已经在起了 (出生窗口), 这次不重复 spawn, 也不写 undelivered 行, 30s 后重投;
   *   "declined" = 不该替它重生 (有过会话 / 被显式结束), 照旧按 gone 处理。
   *  不给 = 老行为 (gone 就是 gone)。 */
  coldStart?: (uid: string, target: string) => Promise<"started" | "birthing" | "declined">;
  /** 唤醒时才挂的提醒尾巴 (管家自查 / 点名提示): 按「被唤醒的 target + 触发它的行」现算, 不写进账本行。
   *  只对人话触发行挂 (见 wake-tail.ts); 没有就不挂。 */
  tailOf?: (target: string, triggers: readonly MsgRow[]) => WakeTail | undefined;
  /** 有 duty 被关账之后 (任何 status, 任何来路) —— lead 摘章等对账用; 抛错不影响 append。 */
  onClosed?: () => void;
  /** 轮终等 Stop hook 的 grace (ms, 缺省 3000; 测试给 0)。只对来问过 hook 的 wizard 生效。 */
  stopGraceMs?: number;
  /** 「你要交代」用法提示的节流窗口 (= 最近多少次唤醒批次; 0 / 缺省 = 每次都附)。热读。 */
  replyHintWindow?: () => number;
  /** 感知门控的懒建钩子 (2026-11-24): 人话 say 落绑定 room、未点名、未 @bot、本 room 还没有
   *  perceptron 时, append 在进 judge **之前**回调它 (它写 join op 使 hasMonitor 成立),
   *  judge 的 toMonitor 据此把这一行交给 perceptron。门控在 index.ts (有 wizard 成员即建,
   *  单聊 / .me / 引导中不建)。 */
  ensurePerceptron?: (room: string) => void;
  /** 非绑定 room (dm / adhoc) 的系统行只在 rolepage 可见: undelivered 之类「要人看见」的话
   *  没有 home 群时回落这里 (= cfg.defaultChat)。缺省不给 = 只记账本。 */
  defaultChat?: () => string;
  /** 结构化投递账 (state/delivery.jsonl): 每次投递尝试一行 —— 回答「为什么没投进去」。
   *  缺省不给 = 只打日志。 */
  delivery?: (e: DeliveryEvent) => void;
  /** 这个 target 是不是被显式结束过 (WizardRecord.endedAt): 区分 gone 的原因
   *  (ended / no-session), 写进投递账与 undelivered 文案。 */
  endedOf?: (target: string) => boolean;
}

interface AfterScan { closed?: readonly string[]; fake?: boolean; only?: readonly string[] }
export interface AfterDue { room: string; msg: string; holder: Who; asker: Who; after: string[]; at: number; fake: boolean }

/** 一轮里它被什么唤醒、交代了什么 (只在内存: 轮界由 mirror 报, reload 后从账本重算唤醒)。 */
interface Owed { room: string; key: string; msg: string; asker: Who }
interface TurnWake { rooms: Set<string>; msgs: Set<string>; replied: Set<string>; at: number }

export const REMIND_TEXT = (ids: readonly string[]): string =>
  "[agentteam] 你这一轮被唤醒处理的 " + ids.join(", ") + " 还没交代 —— 终句不会送到任何人那里。用 chat_reply({re, text, status}) 交代; 不需要答就 chat_reply({re}) 记 passed。";

/** Stop hook 拦截时给模型的话 (同一轮里接着做, 不是新的一轮)。 */
export const STOP_TEXT = (ids: readonly string[]): string =>
  "[agentteam] 结束这一轮之前: 唤醒你的 " + ids.join(", ") + " 还没交代 —— 终句不会送到任何人那里。现在用 chat_reply({re, text, status}) 交代 (" + STATUS_GUIDE + "; 不需要答就 chat_reply({re}) 记 passed), 然后再结束。";

/** 判忙多久算「不是这一轮」: 正常一轮的收口在秒级到分钟级, 5 分钟还贴不进去就只可能是
 *  探测误判或会话本身卡住 (2026-11-27 实测: 一次 handoff 卡死连带 5 条唤醒静默 12 分钟,
 *  全程只有一行 info)。到点往 room 写一行告警并强制 Esc 后投递, 之后再试的间隔按
 *  「同一 uid 已 Esc 几次」指数退避 5 → 10 → 20 → 40 分钟 —— 真卡住的会话不该被每 5 分钟
 *  打断一次 (12-04~07 共 84 次, 其中长工具调用被误杀)。 */
const BUSY_ESCALATE_MS = 5 * 60_000;
/** 退避上限: 5 × 2^3 = 40 分钟。 */
const BUSY_ESCALATE_MAX_MULT = 8;

export const createRoomHub = (p: HubPorts) => {
  const now = (): number => p.now?.() ?? Date.now();
  const turns = new Map<string, TurnWake>();      // uid → 本轮
  const inflight = new Set<string>();              // uid 正在被粘贴
  const uncertain = new Map<string, Set<string>>(); // uid → 上次不确定投递过的 room
  const reminded = new Set<string>();              // duty key: 已提醒过 (轮终贴提醒 / Stop hook 拦一次)
  const stopChecked = new Map<string, number>();   // uid → 它的 Stop hook 最近一次来问的时刻
  const busyNoted = new Set<string>(); // 已打过「目标忙」info 的 uid, 投成功或不忙时清掉
  // uid → 连续判忙的起点 + 上次观测到的 transcript 进度记号 (升级判据)
  const busySince = new Map<string, { since: number; mark: number }>();
  const escalated = new Set<string>();         // uid → 这一场卡忙已写过告警行 (投成功/不忙时清掉)
  const escCount = new Map<string, number>();  // uid → 这一场连续 Esc 了几次 (退避 5→10→20→40 分钟; 投成功时清)
  const replyHintGiven = new Set<string>(); // uid → 已随投递附过「用 chat_reply 交代」半句 (本进程内不再附; 重启重给一次)
  const failedAs = new Map<string, PasteResult>(); // uid → 上次投递失败的结果 (只在状态变化时打 warn, 30s 重踢不刷屏)
  interface FailState { attempts: number; nextAt: number; last: PasteResult; capped: boolean }
  const failState = new Map<string, FailState>(); // uid|room|msg → 失败退避/上限状态
  const deliveryLogged = new Map<string, string>(); // uid|room|msg → 上次写进 delivery.jsonl 的 result|reason
  const failKey = (uid: string, room: string, msg: string): string => uid + "|" + room + "|" + msg;
  const backoffMsOf = (attempts: number): number => Math.min(DELIVERY_FAIL_BASE_MS * 2 ** Math.max(0, attempts - 1), DELIVERY_FAIL_MAX_BACKOFF_MS);
  let running: Promise<void> | undefined;
  let again = false;

  const state = (room: string): RoomState | undefined => p.store.get(room);
  const closedHook = (): void => { try { p.onClosed?.(); } catch (e) { p.log?.warn({ err: (e as Error).message }, "room: onClosed 失败 (不影响 append)"); } };

  /** 唯一的 append 口子。成功 → 已落盘并已触发扇出。 */
  const append = (room: string, d: Draft, extra: Partial<JudgeCtx> = {}, opts: { noMirror?: boolean } = {}): Verdict => {
    const s = state(room);
    if (!s) return { ok: false, status: 400, reason: "没有这个 room: " + room };
    // perceptron 的发言权是硬的 (§2.2, 2026-11-23 人定): **一行消息都不写** —— 判决走 perceive op
    // (room_activate), 不进消息记录; 不发言、不派活、不关账。
    if (s.members.get(whoKey(d.author))?.role === "monitor")
      return { ok: false, status: 403, reason: "perceptron 不写任何消息行: 判决用 room_activate (perceive op)" };
    // 懒建 (2026-11-24): 第一条需要感知的人话先建 perceptron (join op 落在本 state 上), 再进 judge ——
    // judge 的 toMonitor 立刻看得见它。回调抛错不拦 append (建不成 = 照旧落 host)。
    if (p.ensurePerceptron && d.kind === "say" && d.author.kind === "human" && isBoundRoom(room)
      && d.mention !== "bot" && !(d.to ?? []).some((t) => t.kind === "wizard") && !hasMonitor(s)) {
      try { p.ensurePerceptron(room); } catch (e) { p.log?.warn({ room, err: String(e) }, "room: ensurePerceptron 失败 (本行照旧落 host)"); }
    }
    const v = judge(s, d, {
      now: now(),
      isParent: (parent, child) => isDirectParent((u) => p.wizardOf(u)?.parentUid, parent, child),
      closedDone: (msg) => closedDoneAnywhere(msg),
      isWizardLive: (u) => !!p.wizardOf(u),
      ...extra,
    });
    if (!v.ok || v.duplicate) return v;
    p.store.append(room, [v.row]);
    if (v.degraded.length) p.log?.info({ room, id: v.row.id, degraded: v.degraded }, "room: 回合预算用尽, 这几位只推游标不唤醒");
    if (d.author.kind === "wizard" && v.row.kind === "reply") markReplied(d.author.id, v.row);
    fanout(room, v.row, opts.noMirror);
    if (v.row.closes?.length) closedHook();
    // 以 done 关账 = 可能有 after 等着它: 只重算 after 含被关消息的那些 duty (trigger 行无 closes, 不递归)。
    if (v.row.closes?.length && v.row.status === "done") reconcileAfter({ closed: v.row.re ?? [] });
    return v;
  };

  /** 非 msg 行 (join / leave / move / watch / open) 的落盘口; leave 带出的 canceled 行照常扇出。 */
  const write = (room: string, ops: readonly RoomOp[]): RoomState => {
    const s = p.store.append(room, ops);
    ops.forEach((o) => { if (o.op === "msg") fanout(room, o); });
    if (ops.some((o) => o.op === "msg" && o.closes?.length)) closedHook();
    return s;
  };

  const closedDoneAnywhere = (msg: string): boolean => {
    const room = p.store.roomOfMsg(msg);
    const s = room ? state(room) : undefined;
    if (!s) return false;
    const ds = [...s.duties.values()].filter((x) => x.msg === msg);
    return ds.length > 0 && ds.every((x) => x.closed?.status === "done");
  };

  /** noMirror: 这一行的传输已经由调用方做完了 (频道开新帖: send_post 本身就是外发, 再 mirror 就发两遍)。 */
  const fanout = (room: string, row: MsgRow, noMirror = false): void => {
    if (mirrors(row) && !noMirror) {
      const s = state(room)!;
      const cover = coversBubble(s, row);
      void p.mirror(row, cover ? s.byId.get(cover) : undefined)
        .then((sent) => { if (sent) p.log?.info({ room, msgId: row.id, lagMs: now() - row.at }, "room: mirrored"); }) // O3: 账本行 at → 镜像进企微成功 (字段名 msgId: pino 的 msg 键是日志文案, 再放消息 id 会撞成重复键)
        .catch((e) => p.log?.warn({ room, id: row.id, err: String(e) }, "room: 镜像失败 (只影响传输, 不回滚)"));
    }
    if (row.wake.length || row.interrupt) kick();
  };

  // ── after 补唤醒 ────────────────────────────────────────────────────

  /** 欠补唤醒的 after duty (从账本现算; 判定见 shared/room.ts afterWakeDue)。
   *  closed: 只看 after 含这些消息的 (关账时); 缺省全扫 (boot / 管理入口)。
   *  fake: 全扫时也收 after 全是假 id "undefined" 的旧受害行 —— 缺省不收, 要人确认清单后经管理入口补。
   *  only: 只补这几条 ask/task。 */
  const afterDue = (o: AfterScan = {}): AfterDue[] => {
    const out: AfterDue[] = [];
    for (const room of p.store.ids()) {
      let s: RoomState | undefined;
      try { s = state(room); } catch { continue; }
      if (!s) continue;
      for (const d of openDuties(s)) {
        if (!d.after?.length) continue;
        if (o.closed && !d.after.some((id) => o.closed!.includes(id))) continue;
        if (o.only && !o.only.includes(d.msg)) continue;
        if (!o.closed && !o.fake && afterIsFake(d.after)) continue;
        const holder = afterWakeDue(s, d, closedDoneAnywhere);
        if (holder) out.push({ room, msg: d.msg, holder, asker: d.asker, after: d.after, at: d.at, fake: afterIsFake(d.after) });
      }
    }
    return out;
  };

  /** 给每条欠账写一条 trigger 行 (to = holder, re = 原 ask): 不开新 duty, 渲染的「你要交代」经 re 指回原 ask。
   *  不占回合预算 —— 补唤醒被预算降级就等于又丢一次, 而它本该在原 ask 那一刻就花掉这一份。 */
  const reconcileAfter = (o: AfterScan & { dryRun?: boolean } = {}): { due: AfterDue[]; written: string[] } => {
    const due = afterDue(o);
    if (o.dryRun) return { due, written: [] };
    const written: string[] = [];
    for (const x of due) {
      const ask = state(x.room)?.byId.get(x.msg);
      if (!ask) continue;
      const v = append(x.room, {
        author: DAEMON, kind: "trigger", origin: "daemon", sys: "after-wake", to: [x.holder], re: [x.msg],
        text: afterTriggerText(ask, p.nameOf(x.asker)),
      }, { budget: Number.MAX_SAFE_INTEGER });
      if (v.ok) written.push(v.row.id);
      else p.log?.warn({ room: x.room, msgId: x.msg, reason: v.reason }, "room: after 补唤醒写入被拒");
    }
    if (written.length) p.log?.info({ written, msgIds: due.map((x) => x.msg) }, "room: after 前置满足, 补唤醒");
    return { due, written };
  };

  const markReplied = (uid: string, row: MsgRow): void => {
    const t = turns.get(uid);
    if (t) (row.re ?? []).forEach((id) => t.replied.add(id));
  };

  // ── 唤醒泵 ──────────────────────────────────────────────────────────

  /** 每个 wizard 待唤醒的 room 与触发行 (从账本现算)。 */
  const pending = (): Map<string, Map<string, MsgRow[]>> => {
    const out = new Map<string, Map<string, MsgRow[]>>();
    for (const room of p.store.ids()) {
      let s: RoomState | undefined;
      try { s = state(room); } catch { continue; }
      if (!s) continue;
      // 开着的 assign duty 按 msg 分组, 每个 room 只算一次 (以前每个成员 × 每一行都现算一遍 openDuties)。
      const assigned = new Map<string, Duty[]>();
      for (const x of openDuties(s)) if (x.via === "assign") assigned.set(x.msg, [...(assigned.get(x.msg) ?? []), x]);
      for (const m of s.members.values()) {
        if (m.who.kind !== "wizard") continue;
        // 触发行: 原 wake 列表 (游标之后); 或 monitor 判决 assign 在这条人话上开的账 —— 没有 trigger 行,
        // 行本身在未读里就该投; 已经读过的行 (别的唤醒把游标推过去了) 只有「判决晚于它最近一次唤醒批次」时才补投。
        const rows = s.msgs.filter((r) => {
          if (r.seq > m.seen && r.wake.includes(m.who.id)) return true;
          const d = assigned.get(r.id)?.find((x) => sameWho(holderOf(s!, x), m.who));
          return !!d && (r.seq > m.seen || d.at > (m.batches[m.batches.length - 1] ?? 0));
        });
        if (!rows.length) continue;
        const per = out.get(m.who.id) ?? new Map<string, MsgRow[]>();
        per.set(room, rows);
        out.set(m.who.id, per);
      }
    }
    return out;
  };

  /** uid 当前所在的全部 room 状态 (内存里的 fold, 只做成员判断)。 */
  const roomsOf = (uid: string): RoomState[] => {
    const k = whoKey({ kind: "wizard", id: uid });
    return p.store.ids().flatMap((id) => { try { const s = state(id); return s?.members.has(k) ? [s] : []; } catch { return []; } });
  };

  /** 渲染一次唤醒: 每个 room 一段 (游标之后没看过的行, 触发行全文), 末尾列出它要交代的 duty。 */
  const render = (uid: string, rooms: Map<string, MsgRow[]>): { text: string; seen: Array<{ room: string; seq: number }>; msgs: string[]; hintGiven: boolean; shown: Array<{ room: string; seqs: number[] }> } => {
    const who: Who = { kind: "wizard", id: uid };
    const names = { nameOf: p.nameOf, roomLabel: p.roomLabel };
    const parts: string[] = [];
    const seen: Array<{ room: string; seq: number }> = [];
    const msgs: string[] = [];
    // 这一批真的写进注入文本的行号 (含补引用的原话) —— 投递成功后记进 deliveryLog, 短 id 靠它反查。
    const shown = new Map<string, Set<number>>();
    const noteShown = (room: string, rows: readonly MsgRow[]): void => {
      const set = shown.get(room) ?? new Set<number>();
      rows.forEach((x) => set.add(x.seq));
      shown.set(room, set);
    };
    const again = uncertain.get(uid);
    // 用法半句是教学不是事实: 它最近 N 批唤醒里自己回过 chat_reply 就不再重复 (id 与「这是你的 duty」照旧给)。
    const usage = !replyHintGiven.has(uid) && replyHintDue(roomsOf(uid), uid, p.replyHintWindow?.() ?? 0) ? " —— 用 chat_reply({re, text, status}) 交代。" : "";
    let hintGiven = false;
    for (const [room, triggers] of rooms) {
      const s = state(room)!;
      const u = unreadFor(s, who, triggers.map((t) => t.id));
      const label = p.roomLabel(room);
      const h8 = roomHash(room);
      // 房头: 默认 #hash8 + 一个字标记 (群 / 单 / 私 / 临) —— 全 id 47 字符太贵; 只在 hash 撞车时
      // 退回全 id (反查、寻址、账本一律仍用全 id, 这里只是渲染)。
      const ref = p.store.hashAmbiguous(h8) ? "(" + room + ")" : "#" + h8 + " " + roomMark(room, s.kind);
      // 频道帖子 room: 头上补 topic=<频道 id> —— read_channel 翻频道历史要它 (频道没有 room, id 里才有)。
      const topicTag = parseThreadRoomId(room) ? " · topic=" + parseThreadRoomId(room)!.channel : "";
      const head = "【" + label + "】" + ref + topicTag + (again?.has(room) ? " · 上次投递不确定, 下面可能有你已读过的" : "") + (u.more ? " · 更早还有 " + u.more + " 条没列, 用 room_read 翻" : "");
      const lines = u.rows.map((r) => renderMsgLine(r, names, triggers.some((t) => t.id === r.id) ? 100_000 : 500, h8));
      noteShown(room, u.rows);
      const held = openDuties(s).filter((d) => sameWho(holderOf(s, d), who));
      const owe = held.filter((d) => triggers.some((t) => t.id === d.msg || (t.re ?? []).includes(d.msg)));
      // 绑定 room 里同伴说的每一行都真的进了企微 (mirrors) —— 人已经看见。它手上还欠着人的话时,
      // 这一轮多半正要向人交代: 说清这一点, 免得 host 把同伴的结论再转述一遍
      // (人报: 同一个 room 里 host 复述 member 的话)。只数本批真会出站的 reply / say ——
      // 派活的 ask、trigger 不算「同伴说了一句」。
      const seenByHuman = !isBoundRoom(room) ? [] : [...new Set(u.rows
        .filter((r) => (r.kind === "reply" || r.kind === "say") && mirrors(r))
        .map((r) => p.nameOf(r.author)))];
      const peerSeen = seenByHuman.length && held.some((d) => d.asker.kind === "human");
      const humanHint = peerSeen
        ? "人已经在群里看过上面 " + seenByHuman.join(" / ") + " 的发言 —— 向人关账只补人还不知道的 (commit / 取舍 / 下一步), 它说过的别再复述。"
        : "";
      // 它反问过人、人另发一条新话 (不带引用) 作答: 原 duty 没被本批触发行碰到, 但答复很可能就在上面 —— 附在后面提醒一并关掉 (只是提示, 不改 seen / turns)。
      const answered = held.filter((d) => !owe.includes(d) && d.last?.status === "need" && d.asker.kind === "human" && triggers.some((t) => sameWho(t.author, d.asker)));
      // 交代行里的 id 也用本块短形 (都是本 room 的账) —— 模型照抄回来的短 id 由 daemon 补全。
      const shortMsg = (id: string): string => (id.startsWith(h8 + ".") ? id.slice(h8.length + 1) : id);
      const oweLine = owe.length || answered.length
        ? "你要交代: " + [
          ...owe.map((d) => shortMsg(d.msg) + " (" + d.kind + ", 来自 " + p.nameOf(d.asker) + ")"),
          ...answered.map((d) => shortMsg(d.msg) + " (" + d.kind + ", 来自 " + p.nameOf(d.asker) + " · 你反问过, 对方的答复可能就在上面)"),
        ].join("; ") + usage : "";
      // 派活方用 `for` 指一条消息 id、人话本身在 task 里不复述时, 接活者得真读得到那条:
      // 它不在本批未读里 (早已读过 / 被游标推过) 就补一行引用 —— 只补本 room 的, trigger 不算。
      const refRows = [...new Map([...owe, ...answered].flatMap((d) => {
        if (!d.for || u.rows.some((r) => r.id === d.for)) return [];
        const r = s.byId.get(d.for);
        return r && r.kind !== "trigger" && !sameWho(r.author, who) ? [[r.id, r] as [string, MsgRow]] : [];
      })).values()];
      const refLines = refRows.length ? ["派活指向的原话: " + refRows.map((r) => renderMsgLine(r, names, 300, h8)).join(" / ")] : [];
      if (refRows.length) noteShown(room, refRows);
      if (oweLine && usage) hintGiven = true;
      parts.push([head, ...lines, ...refLines, ...(humanHint ? [humanHint] : []), ...(oweLine ? [oweLine] : [])].join("\n"));
      seen.push({ room, seq: s.seq });
      msgs.push(...triggers.map((t) => t.id));
    }
    return { text: parts.join("\n\n"), seen, msgs, hintGiven, shown: [...shown].map(([room, s]) => ({ room, seqs: [...s] })) };
  };

  const deliver = async (uid: string, rooms: Map<string, MsgRow[]>): Promise<void> => {
    const w = p.wizardOf(uid);
    if (!w) return;
    // 失败退避 / 上限: 这一批里没有任何一行可再试 (全在退避窗口内 / 都已到上限) 就直接返回,
    // 不探 pane、不重复投递、不刷 warn / delivery.jsonl。新行到来是新的 key (attempts=0) → 立刻可试。
    const entries = [...rooms].flatMap(([room, rows]) => rows.map((row) => ({ room, row, key: failKey(uid, room, row.id) })));
    const nowAtAttempt = now();
    const eligible = entries.filter(({ key }) => {
      const st = failState.get(key);
      return !st?.capped && (!st || nowAtAttempt >= st.nextAt);
    });
    if (!eligible.length) return;
    const eligibleKeys = new Set(eligible.map((e) => e.key));
    const wantsInterrupt = [...rooms.values()].some((rows) => rows.some((r) => r.interrupt));
    // 这一轮走了升级 (Esc) 路径: 收尾时不清退避状态, 判忙计时从 Esc 那一刻接着算。
    let escalatedHere = false;
    let stuckMsSeen = 0;   // 这次尝试前连续判忙多久 (投递账用)
    let coldVerdict: string | undefined; // coldStart 的裁决 (gone 的原因之一)
    // 没有活 pane ≠ 忙: 那是冷会话 (reload 后没重挂 / pane 已死), 贴进去会把它重生。
    // 只有活着的 pane 才需要等它闲 (或按 interrupt 先 Esc)。
    const live = p.live ? await p.live(w.target) : true;
    if (live && !(await p.idle(w.target))) {
      // transcript 还在前进 = 长回合在调工具, 不是卡死: 起点随每次前进重置。
      const active = p.activeAt ? p.activeAt(w.target) : 0;
      const prev = busySince.get(uid);
      const since = prev && active <= prev.mark ? prev.since : now();
      busySince.set(uid, { since, mark: Math.max(prev?.mark ?? 0, active) });
      const stuckMs = now() - since;
      stuckMsSeen = stuckMs;
      const grace = BUSY_ESCALATE_MS * Math.min(2 ** (escCount.get(uid) ?? 0), BUSY_ESCALATE_MAX_MULT);
      if (!wantsInterrupt && stuckMs < grace) {
        if (!busyNoted.has(uid)) {
          busyNoted.add(uid);
          p.log?.info({ uid, target: w.target, msgs: [...rooms.values()].flat().map((r) => r.id) }, "room: 目标忙, 等它这一轮结束");
        }
        return;
      }
      // 真在干活 (长工具调用 / 停在审批卡上等人点) 就不升级: 工具执行期间 transcript 不写行,
      // 只看 activeAt 会把 6 分钟的工具调用误判成卡死 (12-06 事故: run_channel_round 6m48s
      // 被 Esc, 沙箱重跑)。判据是「悬着 tool_use」或「这个会话有挂着的审批卡」——两者都空
      // 才是真卡住。显式 interrupt 不算 (那是人 / parent 明确要求的)。
      if (!wantsInterrupt && ((p.inFlight?.(w.target) ?? false) || (p.inApproval?.(w.target) ?? false))) {
        if (!busyNoted.has(uid)) {
          busyNoted.add(uid);
          p.log?.info({ uid, target: w.target, stuckMs, inFlight: p.inFlight?.(w.target) ?? false, inApproval: p.inApproval?.(w.target) ?? false },
            "room: 目标在长工具调用 / 审批卡里, 不算卡死, 不升级");
        }
        return;
      }
      // 判忙超过阈值: 不再无限等 (探测误判时它会静默卡到 pane 消失)。先往 room 写一行
      // 告警 (人看得见, 不只留 info 日志), 再按 interrupt 语义强制 Esc 后投递。
      // 之后同一 uid 的 Esc 间隔指数退避 (5 → 10 → 20 → 40 分钟), 不做成每 30s 一次的 Esc 风暴,
      // 也不每 5 分钟打断一次真在干活的会话。
      const msgs = [...rooms.values()].flat().map((r) => r.id);
      if (!escalated.has(uid)) {
        escalated.add(uid);
        p.log?.warn({ uid, target: w.target, stuckMs, msgs }, "room: 判忙超时, 强制投递");
        for (const room of rooms.keys()) {
          if (!state(room)) continue;
          append(room, {
            author: DAEMON, kind: "system", origin: "daemon",
            text: "[agentteam] " + p.nameOf({ kind: "wizard", id: uid }) + " 判忙已 " + Math.round(stuckMs / 60_000)
              + " 分钟, 唤醒 (" + msgs.join(", ") + ") 一直投不进去 —— 已强制 Esc 后投递; 若它仍不动, 用 spawn_wizard 同名重生它",
          });
        }
      }
      escCount.set(uid, Math.min((escCount.get(uid) ?? 0) + 1, 3));
      // 退避从这次 Esc 起算: 下面不清 busySince (清了就退回「每轮从 0 重新等 grace」,
      // 退避永远只生效一次)。
      busySince.set(uid, { since: now(), mark: Math.max(prev?.mark ?? 0, active) });
      escalatedHere = true;
      await p.interrupt(w.target); // 先 Esc 打断再投, 不拆 pane (§3b I-1); 被打断那一轮的 duty 不关
    }
    busyNoted.delete(uid);
    if (!escalatedHere) { busySince.delete(uid); escalated.delete(uid); }
    const { text, seen, msgs, hintGiven, shown } = render(uid, rooms);
    const tail = p.tailOf?.(w.target, [...rooms.values()].flat());
    let res = await p.paste(w.target, text, tail);
    // 帖子 / 频道 room 的实例不预起 pane: 第一次唤醒由这里冷启动, 起好再投一次。
    // revived = 这次 gone 不是「没有会话」的终态 (起上了 / 正在起) —— 不写 undelivered 系统行。
    let revived = false;
    if (res === "gone" && p.coldStart) {
      const cold = await p.coldStart(uid, w.target);
      coldVerdict = cold;
      if (cold !== "declined") {
        revived = true;
        if (cold === "started") {
          // 起好但这一贴仍没落 (绑定还没齐 / pane 还没就绪): 当可重试, 不当「已被结束」。
          const again = await p.paste(w.target, text, tail);
          res = again === "gone" ? "failed" : again;
        } else res = "failed";
      }
    }
    if (res === "ok") {
      for (const [room, rows] of rooms) for (const t of rows)
        p.log?.info({ room, msgId: t.id, target: w.target, lagMs: now() - t.at }, "room: delivered"); // O3: 账本行 at → 注入成功 (msgId 同上, 避开 pino 的 msg 键)
      const batchAt = now(); // 同一批跨 room 共用一个 at: 「最近 N 批」按它去重
      for (const { room, seq } of seen) p.store.append(room, [{ op: "seen", at: batchAt, room, who: { kind: "wizard", id: uid }, seq, batch: true }]);
      // 投递事实落盘: 轮终 / reload 之后短 id 还要能反查到是哪一批的哪一行。
      p.deliveryLog?.record(uid, { at: batchAt, rooms: shown });
      uncertain.delete(uid);
      escCount.delete(uid); // 投进去了 = 这一场卡忙结束, 下次重新从 5 分钟起算
      busySince.delete(uid);
      escalated.delete(uid);
      if (hintGiven) replyHintGiven.add(uid);
      for (const { key } of entries) { failState.delete(key); deliveryLogged.delete(key); }
      const t: TurnWake = turns.get(uid) ?? { rooms: new Set(), msgs: new Set(), replied: new Set(), at: now() };
      seen.forEach(({ room }) => t.rooms.add(room));
      msgs.forEach((m) => t.msgs.add(m));
      turns.set(uid, t);
    } else if (res === "uncertain") {
      // 不推游标: 下次重投 (同一批 msg id), 标「可能已读过」。
      uncertain.set(uid, new Set(seen.map((x) => x.room)));
    }
    if (res === "ok") failedAs.delete(uid);
    // 失败记账: failed / gone / modal 按 (uid, room, msg) 退避 + 上限; birthing (冷启动正在起) 是瞬态, 不占退避。
    const birthing = res === "failed" && coldVerdict === "birthing";
    const hardFail = res === "failed" || res === "gone" || res === "modal";
    let newlyCapped = false;
    if (hardFail && !birthing) {
      const at = now();
      for (const { key } of eligible) {
        if (!eligibleKeys.has(key)) continue;
        const st = failState.get(key) ?? { attempts: 0, nextAt: 0, last: res, capped: false };
        if (st.capped) continue;
        const attempts = st.attempts + 1;
        const capped = attempts >= DELIVERY_FAIL_MAX_ATTEMPTS;
        failState.set(key, { attempts, nextAt: at + backoffMsOf(attempts), last: res, capped });
        if (capped) newlyCapped = true;
      }
    }
    // gone / 首次 modal / 连续失败到上限: 给提问者或 room 落一条可见的 undelivered 系统行 (账本去重, 只写一次;
    // sys:"undelivered" 同时被 stats-events 记成「投不到」泳道事件)。
    const wrote = res === "gone" ? reportUndeliverable(uid, rooms, "gone")
      : res === "modal" ? reportUndeliverable(uid, rooms, "modal")
      : newlyCapped ? reportUndeliverable(uid, rooms, "exhausted") : 0;
    // 结构化投递账 (P2-1): 「这条 duty 为什么没投进去」直接可答; 同一 (uid,room,msg) 同样的失败不重复写行
    // (gone / cold-declined 曾经每 30s 重写一行, 撑到 259MB)。
    // reason: gone 分 ended / cold-declined / no-session / revived, failed 分 cold-declined / modal。
    const reason = res === "gone"
      ? (revived ? "revived" : coldVerdict === "declined" ? "cold-declined" : p.endedOf?.(w.target) ? "ended" : "no-session")
      : res === "modal" ? "modal"
      : res === "failed" && coldVerdict === "declined" ? "cold-declined" : undefined;
    if (p.delivery) {
      const at = now();
      const result = res === "modal" ? "failed" : res;
      for (const [room, rows] of rooms) for (const m of rows) {
        const key = failKey(uid, room, m.id);
        const sig = result + "|" + (reason ?? "");
        if (res !== "ok" && deliveryLogged.get(key) === sig) continue;
        if (res === "ok") deliveryLogged.delete(key); else deliveryLogged.set(key, sig);
        p.delivery({ t: at, uid, target: w.target, room, msg: m.id, result, ...(reason ? { reason } : {}),
          lagMs: at - m.at, ...(stuckMsSeen ? { stuckMs: stuckMsSeen } : {}), ...(escalatedHere ? { esc: true } : {}) });
      }
    }
    if (res !== "ok" && res !== "uncertain" && failedAs.get(uid) !== res) {
      failedAs.set(uid, res);
      const lvl = res === "gone" && wrote === 0 ? "debug" : "warn";
      p.log?.[lvl]?.({ uid, target: w.target, result: res, msgs, ...(newlyCapped ? { capped: true } : {}) }, "room: 唤醒投递失败, 游标不动, 按退避重试 (到上限后停)");
    }
  };

  type UndeliverableKind = "gone" | "modal" | "exhausted";
  /** 投不进去时给提问者 (或 room) 写一条可见的系统行 —— 不然 chat_ask 只落在账本里, 提问方以为对方在做,
   *  泵沉默重试到天荒地老。账本里有 (同 re + 含 uid) 即不重复 (同 escalate); 游标不推, 重生后照样读得到。
   *  gone = 没有任何会话 / 被结束; modal = 目标停在 CLI 原生确认框; exhausted = 连续失败到上限。 */
  const reportUndeliverable = (uid: string, rooms: Map<string, MsgRow[]>, kind: UndeliverableKind): number => {
    const who: Who = { kind: "wizard", id: uid };
    let wrote = 0;
    for (const [room, rows] of rooms) {
      const s = state(room);
      if (!s) continue;
      for (const d of openDuties(s)) {
        if (!sameWho(holderOf(s, d), who) || !rows.some((r) => r.id === d.msg || (r.re ?? []).includes(d.msg))) continue;
        if (s.msgs.some((m) => m.sys === "undelivered" && (m.re ?? []).includes(d.msg) && m.text.includes(uid))) continue;
        // 原因写清楚 (P2-1): 被显式结束 / 根本没有会话 / 停在原生弹框 / 重试用尽 —— 处置不一样。
        const ended = p.endedOf?.(p.wizardOf(uid)?.target ?? "") ?? false;
        const name = p.nameOf(who);
        const text = kind === "modal"
          ? "[agentteam] " + name + " 停在 CLI 原生确认框等待确认, " + d.msg + " 投不进去 (" + uid + "): 请到 tmux 里处理该确认框 (或 /stop 取消当前操作) 后再试"
          : kind === "exhausted"
            ? "[agentteam] " + name + " 连续 " + DELIVERY_FAIL_MAX_ATTEMPTS + " 次投递失败, " + d.msg + " 投不进去 (" + uid + "): 检查它的会话 / pane 是否能恢复, 或用 spawn_wizard 同名重生 / 改派别人"
            : "[agentteam] " + name + (ended ? " 已被结束 (endedAt)" : " 没有会话")
              + ", " + d.msg + " 投不进去 (" + uid + "): " + (ended ? "用 spawn_wizard 同名重生它, 或改派别人" : "用 spawn_wizard 重新起它, 或改派别人");
        append(room, {
          author: DAEMON, kind: "system", origin: "daemon", sys: "undelivered", re: [d.msg],
          ...(d.asker.kind !== "daemon" ? { to: [d.asker] } : {}),
          text,
        });
        wrote++;
        // 非绑定 room (dm / adhoc) 的这行不进企微 —— 没有 home 群时人永远看不见, 回落默认聊天再记一行。
        if (!isBoundRoom(room)) humanFallback(d, text);
      }
    }
    return wrote;
  };

  /** 非绑定 room 里没人看得见的系统行, 在 cfg.defaultChat (绑定 room) 也记一条 (按正文去重 ——
   *  那条 ask 在别的 room, 这里不能用 re 指它: judge 要求 re 都在本 room)。 */
  const humanFallback = (d: Duty, text: string): void => {
    const chat = (p.defaultChat?.() ?? "").trim();
    if (!chat || !isBoundRoom(chat)) return;
    let s: RoomState | undefined;
    try { s = state(chat); } catch { return; }
    if (!s) return;
    if (s.msgs.some((m) => m.sys === "undelivered" && m.text === text)) return;
    const v = append(chat, { author: DAEMON, kind: "system", origin: "daemon", sys: "undelivered", text });
    if (!v.ok) p.log?.warn({ room: chat, msg: d.msg, reason: v.reason }, "room: 默认聊天回落通知被拒");
  };

  /** 串行泵: 跑着时再踢只记一笔「再来一轮」, 返回的是正在跑的那一轮 (调用方 await 到它跑完)。 */
  const pump = (): Promise<void> => {
    if (running) { again = true; return running; }
    running = drain().finally(() => { running = undefined; });
    return running;
  };
  const drain = async (): Promise<void> => {
    {
      do {
        again = false;
        const work = [...pending().entries()].filter(([uid]) => !inflight.has(uid));
        await Promise.all(work.map(async ([uid, rooms]) => {
          inflight.add(uid);
          try { await deliver(uid, rooms); }
          catch (e) { p.log?.warn({ uid, err: String(e) }, "room: 唤醒投递失败, 下轮重试"); }
          finally { inflight.delete(uid); }
        }));
      } while (again);
    }
  };
  const kick = (): void => { void pump(); };

  // ── 轮界 (§5, F-1) ──────────────────────────────────────────────────

  /** 唤醒过它、它仍持有、未关、且最近一次被唤醒后还没 chat_reply 过的 duty。
   *  顺手清掉已交代者的提醒记号: 之后被同一 duty 再唤醒 (need 被补答) 又没交代时重新从「提醒一次」开始。
   *  delivered: 只算已经贴进它输入框的 (Stop hook 当轮拦截不能拿它没见过的行催它)。 */
  const scanOwed = (uid: string, t: TurnWake | undefined, delivered = false): Owed[] => {
    const who: Who = { kind: "wizard", id: uid };
    const owed: Owed[] = [];
    for (const room of p.store.ids()) {
      let s: RoomState | undefined;
      try { s = state(room); } catch { continue; }
      const me = s?.members.get(whoKey(who));
      if (!s || !me) continue;
      for (const d of openDuties(s)) {
        if (!sameWho(holderOf(s, d), who)) continue;
        const row = s.byId.get(d.msg);
        // 原 ask 唤醒过它, 或 after / overdue 的 trigger 行 (re 原 ask) 唤醒过它;
        // monitor 判决 (assign) 开的账没有 trigger 行, 人话行自己就是叫醒它的那一行。
        const waker = row?.wake.includes(uid) ? row
          : s.msgs.find((r) => r.kind === "trigger" && (r.re ?? []).includes(d.msg) && r.wake.includes(uid))
          ?? (d.via === "assign" ? row : undefined);
        if (!waker && !t?.msgs.has(d.msg)) continue;
        if (delivered && (!waker || waker.seq > me.seen)) continue;
        // progress / need 交代过: duty 照常开着等 done, 但这一轮的账算清了 —— 不提醒、不告状。
        if (dutyAnswered(s, d, who)) { reminded.delete(d.key); continue; }
        owed.push({ room, key: d.key, msg: d.msg, asker: d.asker });
      }
    }
    return owed;
  };

  /** 已提醒过仍未交代 → 给提问者写系统行 (账本里有即不重复)。正文自带 [agentteam], 镜像不再叠 (roomBubble)。 */
  const escalate = (uid: string, owed: readonly Owed[]): void => {
    const who: Who = { kind: "wizard", id: uid };
    for (const o of owed.filter((x) => reminded.has(x.key))) {
      const s = state(o.room)!;
      const done = s.msgs.some((m) => m.sys === "undelivered" && (m.re ?? []).includes(o.msg) && m.text.includes(uid));
      if (done) continue;
      append(o.room, {
        author: DAEMON, kind: "system", origin: "daemon", sys: "undelivered", re: [o.msg],
        ...(o.asker.kind !== "daemon" ? { to: [o.asker] } : {}),
        text: "[agentteam] " + p.nameOf(who) + " 被提醒后仍没有交代 " + o.msg + " (" + uid + ")",
      });
    }
  };

  /** CLI 的 Stop hook 在它要结束这一轮时同步来问 (hooks/stop.sh → POST /room/stop-check):
   *  有没提醒过的欠账 → 返回 reason, hook 用 decision:"block" 让它同一轮接着 chat_reply (算「提醒一次」);
   *  全都提醒过仍欠着 → 放行并立刻写系统行。每条 duty 至多拦一次, 所以不会无限 block。 */
  const onStop = (uid: string): { block?: string } => {
    stopChecked.set(uid, now());
    const owed = scanOwed(uid, turns.get(uid), true);
    const fresh = owed.filter((o) => !reminded.has(o.key));
    if (fresh.length) {
      fresh.forEach((o) => reminded.add(o.key));
      return { block: STOP_TEXT(fresh.map((o) => o.msg)) };
    }
    escalate(uid, owed);
    return {};
  };

  /** mirror 报「这个 wizard 闲下来了」时调: 当轮提醒一次, 之后仍未交代就给提问者写系统行。
   *  带 Stop hook 的 pane 由 onStop 在轮内判过了 —— 这里先等一个 grace (hook 与 tail 谁先到不定),
   *  这段时间里 hook 来问过就不再插手; hook 没来 (老 pane / 不支持的后端 / hook 连不上) 才走下面的老路兜底。 */
  const onIdle = async (uid: string): Promise<void> => {
    const t = turns.get(uid);
    turns.delete(uid);
    const idleAt = now();
    const grace = p.stopGraceMs ?? 3000;
    if (stopChecked.has(uid) && grace > 0) await sleep(grace);
    if ((stopChecked.get(uid) ?? -Infinity) >= idleAt - grace) return;
    const w = p.wizardOf(uid);
    const owed = scanOwed(uid, t);
    const fresh = owed.filter((o) => !reminded.has(o.key) && (!t || !t.replied.has(o.msg)));
    if (fresh.length && w && t) {
      fresh.forEach((o) => reminded.add(o.key));
      const res = await p.paste(w.target, REMIND_TEXT(fresh.map((o) => o.msg)));
      if (res !== "ok") fresh.forEach((o) => reminded.delete(o.key));
      return;
    }
    escalate(uid, owed);
  };

  /** 工具缺省 room: 本轮唤醒它的 room; 多个 → undefined (调用方 400 要求显式给)。 */
  const defaultRoom = (uid: string): { room?: string; many: string[] } => {
    const rooms = [...(turns.get(uid)?.rooms ?? [])];
    return rooms.length === 1 ? { room: rooms[0], many: rooms } : { many: rooms };
  };

  /** 本轮唤醒它的 room (resolveFor 的血缘口径用; 短 id 补全已改按投递记录, 见 msgRoomsOfSeq)。 */
  const turnRooms = (uid: string): string[] => [...(turns.get(uid)?.rooms ?? [])];
  /** 短 id 的候选 room: 最近投递记录里渲染过这个 seq 的 room (轮终 / reload 不影响)。 */
  const msgRoomsOfSeq = (uid: string, seq: number): string[] => p.deliveryLog?.roomsOfSeq(uid, seq) ?? [];
  /** 短形消息 id (纯 seq) → 唯一候选 room 的 `hash8.seq`; 多个 / 0 个候选 / 不是短形 = 原样。 */
  const shortToFull = (uid: string, id: string): string => {
    if (!/^\d+$/.test(id)) return id;
    const rooms = msgRoomsOfSeq(uid, Number(id));
    return rooms.length === 1 ? msgIdOf(rooms[0]!, Number(id)) : id;
  };

  /** 派活工具缺省的 `for` (血缘): 本轮唤醒它、且仍由它持有未关的那一条 duty 的 msg id。
   *  「唤醒」= 本轮贴进来的行里有这条 duty 的 msg, 或有一条 re 指向它的 trigger (overdue-remind / after 补唤醒);
   *  **传递**: 本轮唤醒它的是它所派子件 C 的 reply (C 的 author 是它、C.for = D), 而 D 仍由它持有且开着 —— D 也算
   *  (lead 在子件 reply 唤醒的那一轮再派活, 这一轮本身没有它自己的 duty 被点名, 血缘全靠这条传递);
   *  恰好一条才返回, 零条 / 多条 → undefined —— 多条有歧义, 不猜。 */
  const defaultFor = (uid: string): string | undefined => {
    const t = turns.get(uid);
    if (!t?.msgs.size) return undefined;
    const who: Who = { kind: "wizard", id: uid };
    const ids = new Set<string>();
    const stateOfMsg = (msg: string): RoomState | undefined => {
      try { const room = p.store.roomOfMsg(msg); return room ? state(room) : undefined; } catch { return undefined; }
    };
    for (const room of t.rooms) {
      let s: RoomState | undefined;
      try { s = state(room); } catch { continue; }
      if (!s) continue;
      const woke = (msg: string): boolean => t.msgs.has(msg) || [...t.msgs].some((id) => {
        const r = s!.byId.get(id);
        return r?.kind === "trigger" && (r.re ?? []).includes(msg);
      });
      openDuties(s)
        .filter((d) => d.kind !== "join-req" && sameWho(holderOf(s!, d), who) && woke(d.msg))
        .forEach((d) => ids.add(d.msg));
    }
    // 传递: 本轮贴进来的 reply → 它答的子件 C (我派的) → C.for = D (我持有且开着)。
    for (const id of t.msgs) {
      const reply = stateOfMsg(id)?.byId.get(id);
      if (reply?.kind !== "reply") continue;
      for (const cid of reply.re ?? []) {
        const child = stateOfMsg(cid)?.byId.get(cid);
        if (!child?.for || !sameWho(child.author, who)) continue;
        const ds = stateOfMsg(child.for);
        if (ds && openDuties(ds).some((d) => d.msg === child.for && d.kind !== "join-req" && sameWho(holderOf(ds, d), who))) ids.add(child.for);
      }
    }
    return ids.size === 1 ? [...ids][0] : undefined;
  };

  /** 派活工具的 for 是「你在为哪条**你持有的** duty 派活」: 显式给的那条必须是调用者自己持有、仍开着的 duty 才算血缘。
   *  关掉的 / 写错的 id 挂不上任何下游 (buildOpenChildDuties / buildDescendantActivity 都按 msg id 索引);
   *  指向「自己问出去的件」(线程语义: 模型把 for 当 re 用) 更糟 —— 子件在干活、上游却被反复催。
   *  这两种都当没给, 回落到 defaultFor, 并带一句 note 让回包告诉模型。 */
  const resolveForEx = (uid: string, explicit?: string): { for?: string; note?: string } => {
    const want = shortToFull(uid, (explicit ?? "").toString().trim());
    if (!want) return { for: defaultFor(uid) };
    const who: Who = { kind: "wizard", id: uid };
    const room = p.store.roomOfMsg(want);
    const s = room ? state(room) : undefined;
    const open = s ? openDuties(s).filter((d) => d.msg === want && d.kind !== "join-req") : [];
    if (open.some((d) => sameWho(holderOf(s!, d), who))) return { for: want };
    const fallback = defaultFor(uid);
    const thread = open.some((d) => sameWho(d.asker, who));
    p.log?.info({ uid, for: want, thread }, "room: 显式 for 不是调用者持有的开着的 duty, 按本轮唤醒重算血缘");
    return {
      ...(fallback ? { for: fallback } : {}),
      note: `for=${want} ${thread ? "是你自己问出去的件" : open.length ? "不在你名下" : "已关账或不存在"} —— for 写「你在为哪条你持有的 duty 派活」, 已${fallback ? "改挂 " + fallback : "忽略 (没有唯一的本轮 duty 可挂)"}`,
    };
  };
  const resolveFor = (uid: string, explicit?: string): string | undefined => resolveForEx(uid, explicit).for;

  return { append, write, pump, kick, onIdle, onStop, defaultRoom, defaultFor, resolveFor, resolveForEx, pending, isBoundRoom, reconcileAfter, turnRooms, msgRoomsOfSeq };
};

export type RoomHub = ReturnType<typeof createRoomHub>;