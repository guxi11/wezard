// duty 逾期 (纯函数): 未关的 duty 距「最后一次活动」多久了, 该给哪一级提醒。
// 计时与去重都按 **holder** 算 (`ask to:[B,C]` 是 msg@B / msg@C 两条 duty): 活动 = 该 holder 自己写的行
// + 提问者对这条 msg 的补充 + 一次转交 (move) + (host 槽位) 当前 host 入座; daemon 自己的提醒不算,
// 否则一次提醒就把后面的升级压没了。处理人 chat_reply progress 一句就重新计时。
// remind 去重: 最后活动之后已有 `sys:overdue-remind` 且 `to` 含这个 holder 的行。
// group 去重: 最后活动之后已有 `sys:overdue-group@<holderUid>` 的行; 且必须等 remind 真的送到
// (holder 的 seen 游标越过那条 trigger) —— 否则处理人在跑长 turn、提醒还没投递, 群里就先说「没有动静」了。
// 无主的 duty (holder 已不是成员 / 名册上查无此人) 直接跳过: 它归 watchdog 的 canceled 路径收尾。
// 人名下的 duty (wizard 的 need / 点名人的 ask) 叫不醒人: 不发 remind, 到 groupMs 在群里让人看见一行, 之后按
// `backoff` 把间隔翻倍 (groupMs, groupMs×backoff, groupMs×backoff² …) 再提醒, 每次的间隔按距**上一条提醒行**
// 计时 (久无活动不会几轮扫描内连发), 最多 `humanMaxReminds` 次 (缺省 3, 0 = 不设上限), 每行标「第 k 次」;
// 只落 system 行, 不带 to、不唤醒谁。
// 计数按「自最后一次活动以来已落了几行」算, 人自己 / 提问者的一句新话 (lastActivity 前移) 就把它清零 ——
// 不按「给过就不再给」判, 否则人不说话就永远只提醒一次。
// 提问的 wizard 已不在 room 里就不催了。反过来, wizard 名下那条若它最后一句是 need、而它那句 need
// 在人名下开的账还开着 —— 球在人那边, 不对这个 wizard 计逾期。
// 派出去的子件也算 holder 的活动: duty 的 msg id 被别的 task / ask 行当作 `for` (血缘) 时, 那些子行自身的时刻、
// 它们 room 里非 daemon 行对它们的回应 (含子件 done 关账那一刻) 以及孙辈的同类活动, 都并入 lastActivity
// (`descendantActivityOf`, 跨 room 由调用方建一次索引传进来); 子件也静止超时才照常提醒。
// **递归式催促, 只催叶子**: `for` 名下还挂着一个未关、处理人仍在册的 wizard duty 时, 这条 duty 不催 ——
// 先催下游的处理人 (`buildOpenChildDuties`, 跨 room 建一次); 下游都关掉了, 上游才按自己的空闲时长收提醒。
// 这正是「执行者已 done、上游没转告人」的收口: 子件关账那一刻是活动, 计时从那里重来, remindMin 后催上游。
// progress duty 与普通未答 duty 同一套阈值: progress 只把 lastActivity 推到那一行 (重新计时), 不豁免、不单独计时。
// **球在别处不催 (ballElsewhere)**: holder 最后一句是 need (对人或对 wizard) 且球还在对方手里 —— 对人: 那句 need 在人名下开的账还开着;
// 对 wizard: 提问者没有在那句 need 之后再说过话; 或这条 duty 自己还有未满足的 after (holder 根本没被唤醒) —— 只抑制 remind,
// group 级照旧按 groupMs 走 (两个 wizard 互相 need 的静默死锁要让人看见)。对人 (人名下那条 need 账还开着) 两级都不计, 如旧:
// 人那条自己会按 humanMaxReminds 到群里报几行, holder 再报一行只是重复刷群。
// **退避 + 上限**: 同一条 duty 自「最后一次非 progress 的实质行」(anchor) 以来, 每催一次只换来 progress, 下一次提醒的间隔就乘
// `backoff` (60→120→240); 连续催了 `maxReminds` 次后不再唤醒 holder, 改落**一次** group 行 (hit.exhausted: 「球可能不在 .X 手里」)。
// 第 1 次 remind 照旧 remindMs。backoff ≤ 1 = 不退避, maxReminds 0 = 不设上限。
import { DAEMON, HOST_SLOT, afterSatisfied, holderOf, openDuties, sameWho, whoKey, type Duty, type MsgRow, type RoomState, type Who } from "./room.js";

export type OverdueLevel = "remind" | "group" | "close";
export interface OverdueThresholds { remindMs: number; groupMs: number; backoff?: number; maxReminds?: number; humanMaxReminds?: number; humanCloseMs?: number; zombieMs?: number }
/** exhausted = 这是「连催 maxReminds 次只换来 progress」后落的那一行 group;
 *  final = 人名下这次是 `humanMaxReminds` 允许的最后一行 (之后 daemon 不再提醒, 如实写在正文里);
 *  zombie = 空闲超过 zombieMs 的 wizard duty 的僵尸升级行 (level=group, 独立 sys, 按 zombieMs 重复);
 *  level=close 时 final 恒 true (提醒用尽、宽限也过完, 该收账了)。 */
export interface OverdueHit { duty: Duty; holder: Who; level: OverdueLevel; idleMs: number; exhausted?: boolean; final?: boolean; reminds?: number; parked?: boolean; zombie?: boolean }
/** 不该被自动催 / 自动收账的 wizard (引导化身, 或未绑定群 / 误生幽灵房里的成员): 催它只会让它把同一个问题再问一遍。 */
export type QuietWizard = (uid: string, room: string) => boolean;

/** 提醒 / Stop hook 共用的「该写哪个 status」口径: progress 只给新事实, 等别人就 need 点名, 做完 done —— 不再有「还在做就报一句」。 */
export const STATUS_GUIDE =
  "有新事实 (commit / 产物 / 结论) 才 status:\"progress\"; 在等人或同伴就 status:\"need\" 点名对方; 在等你派出去的子件就检查子件的 `for` 是否挂在这条上; 做完 done; 不做 canceled";

export const DEFAULT_BACKOFF = 2;
export const DEFAULT_MAX_REMINDS = 2;
/** 人名下的 duty 最多提醒几次 (人一说话就清零; 人那条不唤醒谁, 所以可以比 wizard 的 maxReminds 多一次)。 */
export const DEFAULT_HUMAN_MAX_REMINDS = 3;
/** wizard 名下 duty 空闲超过这么久仍没任何活动: 除了原有 group 之外再落僵尸升级行 (按同间隔重复, 不再永久静默)。 */
export const DEFAULT_ZOMBIE_MS = 1440 * 60_000;

export const SYS_OVERDUE_REMIND = "overdue-remind";
export const SYS_OVERDUE_GROUP = "overdue-group";
export const SYS_OVERDUE_ZOMBIE = "overdue-zombie";
/** group 行的 sys 带 holder uid: 同一条 msg 的多个 holder 各自去重 (group 行不能带 to, 否则会唤醒)。 */
export const groupSysOf = (holderUid: string): string => SYS_OVERDUE_GROUP + "@" + holderUid;
export const zombieSysOf = (holderUid: string): string => SYS_OVERDUE_ZOMBIE + "@" + holderUid;

const touches = (r: MsgRow, d: Duty): boolean => r.id === d.msg || (r.re ?? []).includes(d.msg);

/** 子件活动查询: msg id → 它名下派出去的子件 (含孙辈) 最近一次活动的时刻, 没有 = 0。 */
export type DescendantActivity = (msgId: string) => number;

const MAX_LINEAGE_DEPTH = 5;

/** 跨 room 建 `for` 血缘索引: 每条带 `for` 的 msg 行挂到 children[for]; 子件活动 = 子行自身 at 与其 room 里
 *  `re` 含子行 id 的非 daemon 行的最大 at, 递归并入孙辈 (visited 防环, 深度 ≤ 5)。
 *  `for` 写的是名字而非消息 id 时, 没有任何 msg id 会命中它 —— 自然被忽略。 */
export const buildDescendantActivity = (states: Iterable<RoomState>): DescendantActivity => {
  const children = new Map<string, MsgRow[]>();
  const touched = new Map<string, number>(); // msg id → 非 daemon 行对它的最近一次回应
  for (const s of states) for (const r of s.msgs) {
    if (r.for) children.set(r.for, [...(children.get(r.for) ?? []), r]);
    if (r.author.kind !== DAEMON.kind) for (const id of r.re ?? []) touched.set(id, Math.max(touched.get(id) ?? 0, r.at));
  }
  const walk = (id: string, depth: number, seen: Set<string>): number =>
    (children.get(id) ?? []).reduce((acc, c) => {
      if (seen.has(c.id)) return acc;
      seen.add(c.id);
      const own = Math.max(c.at, touched.get(c.id) ?? 0);
      return Math.max(acc, own, depth < MAX_LINEAGE_DEPTH ? walk(c.id, depth + 1, seen) : 0);
    }, 0);
  return (id) => walk(id, 1, new Set([id]));
};

/** 下游未关的 duty 查询: msg id → 它 `for` 名下是否还挂着一个**可催的**未关 duty。 */
export type OpenChildDuties = (msgId: string) => boolean;

/** 跨 room 建「下游还开着」索引 (递归式催促的抑制条件)。一条子 bound duty 算数 (会拦住上游) 的条件:
 *  未关, 处理人是 wizard, 仍是那个 room 的成员, 且名册上认得 —— 与 `overdueDue` 会去催的条件一致。
 *  查无此人 / 已离开的孤儿 duty 不算数: 催不动它, 再拦住上游就整条链静默了 (它会走 watchdog 的
 *  canceled 路径收尾, 上游照常收提醒)。只看直接子件: 每一层自己都会被 `overdueDue` 逐条判定, 逐层
 *  抑制自然就是递归的, 不必在这里做深度遍历。 */
export const buildOpenChildDuties = (states: Iterable<RoomState>, known: (uid: string) => boolean = () => true): OpenChildDuties => {
  const blocking = new Set<string>(); // 可催的未关 duty 的 msg id
  const parents = new Map<string, string[]>(); // for → 子行 id
  for (const s of states) {
    for (const d of openDuties(s)) {
      const h = holderOf(s, d);
      if (h?.kind === "wizard" && s.members.has(whoKey(h)) && known(h.id)) blocking.add(d.msg);
    }
    for (const r of s.msgs) if (r.for) parents.set(r.for, [...(parents.get(r.for) ?? []), r.id]);
  }
  return (id) => (parents.get(id) ?? []).some((c) => blocking.has(c));
};

const lastActivity = (s: RoomState, d: Duty, holder: Who, descendant: DescendantActivity): number => Math.max(
    d.at,
    descendant(d.msg),
    d.movedAt ?? 0,
    d.slot === HOST_SLOT ? (s.members.get(whoKey(holder))?.since ?? 0) : 0,
    ...s.msgs.filter((r) => touches(r, d) && (sameWho(r.author, holder) || sameWho(r.author, d.asker))).map((r) => r.at),
  );

/** 这条 duty 距「最后一次活动」过了多久 (无 holder 时从开账算)。陈旧 GC 与逾期扫描共用同一口径。 */
export const dutyIdleMs = (s: RoomState, d: Duty, now: number, descendant: DescendantActivity = () => 0): number => {
  const holder = holderOf(s, d);
  return now - (holder ? lastActivity(s, d, holder, descendant) : d.at);
};

/** 跨 room 建「这条消息是否已以 done 关账」索引 (带 after 的 duty 判前置用; 与 room-hub 的 closedDoneAnywhere 同义)。 */
export const buildClosedDone = (states: Iterable<RoomState>): ((msg: string) => boolean) => {
  const ds = new Map<string, Duty[]>();
  for (const s of states) for (const d of s.duties.values()) ds.set(d.msg, [...(ds.get(d.msg) ?? []), d]);
  return (msg) => { const x = ds.get(msg) ?? []; return x.length > 0 && x.every((d) => d.closed?.status === "done"); };
};

/** need 之后又把话递回给 holder 的行: 触到这条 duty / 回应那句 need 行 / 新点名 holder 的 ask·task。 */
const ballBackToHolder = (r: MsgRow, d: Duty, holder: Who, needRow: MsgRow): boolean =>
  touches(r, d) || (r.re ?? []).includes(needRow.id)
  || ((r.kind === "ask" || r.kind === "task") && (r.to ?? []).some((t) => sameWho(t, holder)));

/** 球在别处: 催 holder 没有意义 (它在等别人)。"human" = 那句 need 在人名下开的账还开着 (人那条自己会到 groupMs 在群里报一行,
 *  holder 不再重复报); "wizard" = 在等同伴 (need 对 wizard 提问者 / 前置 after 未满足) —— 这一类只抑制 remind, group 照旧。 */
export const ballElsewhere = (s: RoomState, d: Duty, holder: Who, closedDone: (msg: string) => boolean): "human" | "wizard" | false => {
  if (d.after?.length && !afterSatisfied(d.after, closedDone)) return "wizard"; // 前置没满足: holder 还没轮到
  if (d.last?.status !== "need") return false;
  const row = s.msgs.find((r) => r.seq === d.last!.seq);
  if (!row) return false;
  if (openDuties(s).some((x) => x.msg === row.id && x.kind === "need")) return "human";
  // 对 wizard: need 行不开账 (球传给提问者); 提问者 (或任何非 holder 的人) 在那句之后没再说过话就算球在对方。
  // 递回 holder 的不只 re 原账: 提问者用新 ask/task 点名 holder 续派 (不 re 旧账) 或回应那句 need 行, 都算已回应。
  return d.asker.kind === "wizard" && s.members.has(whoKey(d.asker))
    && !s.msgs.some((r) => r.seq > row.seq && r.author.kind !== DAEMON.kind && !sameWho(r.author, holder) && ballBackToHolder(r, d, holder, row))
    ? "wizard" : false;
};

/** 退避的锚点: 最后一条非 progress 的实质行 (holder 的 need / error / 提问者的补充 ...); progress 与 daemon 行不算。 */
const anchorOf = (s: RoomState, d: Duty, holder: Who): number => Math.max(
  d.at, d.movedAt ?? 0,
  ...s.msgs.filter((r) => touches(r, d) && r.id !== d.msg && r.author.kind !== DAEMON.kind && r.status !== "progress"
    && (sameWho(r.author, holder) || sameWho(r.author, d.asker))).map((r) => r.at),
);

const remindsTo = (s: RoomState, d: Duty, holder: Who, since: number): MsgRow[] =>
  s.msgs.filter((r) => r.sys === SYS_OVERDUE_REMIND && (r.re ?? []).includes(d.msg) && r.at > since && (r.to ?? []).some((t) => sameWho(t, holder)));

/** 自 `since` 起, 这条 duty 在人名下已落的 group 提醒行 (按 holder 分开; 重新计时后从 0 数)。 */
const groupRowsTo = (s: RoomState, d: Duty, holder: Who, since: number): MsgRow[] =>
  s.msgs.filter((r) => r.sys === groupSysOf(holder.id) && (r.re ?? []).includes(d.msg) && r.at > since);

const groupGiven = (s: RoomState, d: Duty, holder: Who, since: number): boolean => groupRowsTo(s, d, holder, since).length > 0;

/** 僵尸升级行: 按 holder + duty 去重, 空闲每满 zombieMs 最多落一行 (不永久静默也不刷屏)。 */
const zombieDue = (s: RoomState, d: Duty, holder: Who, now: number, idleMs: number, zombieMs: number): boolean => {
  if (zombieMs <= 0 || idleMs < zombieMs) return false;
  const last = s.msgs.filter((r) => r.sys === zombieSysOf(holder.id) && (r.re ?? []).includes(d.msg)).reduce((a, r) => Math.max(a, r.at), 0);
  return !last || now - last >= zombieMs;
};

export const overdueDue = (
  s: RoomState, now: number, o: OverdueThresholds, known: (uid: string) => boolean = () => true,
  descendantActivity: DescendantActivity = () => 0, openChild: OpenChildDuties = () => false,
  closedDone: (msg: string) => boolean = () => true, quietWizard: QuietWizard = () => false,
): OverdueHit[] =>
  openDuties(s).flatMap((duty): OverdueHit[] => {
    const holder = holderOf(s, duty);
    // 人不受成员表限制 (频道帖子 room 里人话按 author 落行, 人不进成员表), 照 staleGc 同口径。
    if (duty.kind === "join-req" || !holder || (holder.kind !== "human" && !s.members.has(whoKey(holder)))) return [];
    if (holder.kind === "human") {
      if (duty.asker.kind === "wizard" && !s.members.has(whoKey(duty.asker))) return [];
      // 引导化身开的账: 可以催人, 但到顶不收账 —— 收了会唤醒引导重问, 24h 循环。
      const quietAsk = duty.asker.kind === "wizard" && quietWizard(duty.asker.id, s.id);
      const last = lastActivity(s, duty, holder, descendantActivity);
      // 人名下可重复: 第 k 次 (k ≥ 1) 的间隔 = groupMs × backoff^(k-1); 计数按「自 last 起已落了几行」,
      // 人 / 提问者的一句新话把 last 前移即清零。到达 humanMaxReminds 后不再落 (0 = 不设上限)。
      const rows = groupRowsTo(s, duty, holder, last);
      const given = rows.length;
      const max = o.humanMaxReminds ?? DEFAULT_HUMAN_MAX_REMINDS;
      // 提醒到顶了: 人一直不说话, 这条账不能永远开着 (它是「问了一个不理的人」的典型卡死路径)。
      // 最后一行之后再过 humanCloseMs 仍没有任何新活动 → 收账 (level=close): daemon 写 canceled,
      // 唤醒提问的 wizard 让它重新决策 (改派 / 换人问 / 自己做完)。0 = 不自动收, 保持旧行为。
      if (max > 0 && given >= max) {
        if (quietAsk) return [];
        const lastRow = rows.at(-1);
        const closeAfter = o.humanCloseMs ?? 0;
        return closeAfter > 0 && lastRow && now - lastRow.at >= closeAfter
          ? [{ duty, holder, level: "close", idleMs: now - last, final: true, reminds: given }] : [];
      }
      if (o.groupMs <= 0) return [];
      const factor = Math.max(1, o.backoff ?? DEFAULT_BACKOFF);
      const nextMs = o.groupMs * Math.pow(factor, Math.min(given, 10));
      // 退避按「距上一条提醒行」计时 (第 1 条仍按距最后一次活动): 久无活动时不会几轮扫描内连发好几条。
      const sinceLast = rows.at(-1)?.at ?? last;
      return now - sinceLast >= nextMs
        ? [{ duty, holder, level: "group", idleMs: now - last, reminds: given + 1, ...(max > 0 && given + 1 >= max ? { final: true } : {}) }] : [];
    }
    if (holder.kind !== "wizard" || !known(holder.id)) return [];
    // 引导化身 / 未绑定幽灵房: 不催 (催它只会把同一个问题再问一遍)。
    if (quietWizard(holder.id, s.id) || (duty.asker.kind === "wizard" && quietWizard(duty.asker.id, s.id))) return [];
    // 下游还开着: 先催下游 (它自己也在这一轮被逐条判定), 上游两级都不催。
    if (openChild(duty.msg)) return [];
    const last = lastActivity(s, duty, holder, descendantActivity);
    const idleMs = now - last;
    const ball = ballElsewhere(s, duty, holder, closedDone);
    if (ball === "human") return [];
    const elsewhere = ball === "wizard";
    const anchor = anchorOf(s, duty, holder);
    const n = remindsTo(s, duty, holder, anchor).length; // 自锚点起催过几次 (期间 holder 只回了 progress)
    const exhausted = !elsewhere && (o.maxReminds ?? DEFAULT_MAX_REMINDS) > 0 && n >= (o.maxReminds ?? DEFAULT_MAX_REMINDS);
    const factor = Math.max(1, o.backoff ?? DEFAULT_BACKOFF);
    const nextRemindMs = o.remindMs * Math.pow(factor, Math.min(n, 10));
    const reminds = remindsTo(s, duty, holder, last);
    const hits: OverdueHit[] = [];
    if (o.remindMs > 0 && !elsewhere && !exhausted && idleMs >= nextRemindMs && !reminds.length) hits.push({ duty, holder, level: "remind", idleMs, reminds: n });
    const seen = s.members.get(whoKey(holder))?.seen ?? 0;
    // 已落的 remind 必须先被读到; remind 关了 / 球在别处 / 已到上限时不会再有 remind, 就只看自己的阈值。
    const delivered = !reminds.some((r) => seen < r.seq)
      && (o.remindMs <= 0 || elsewhere || exhausted || reminds.length > 0);
    // 到上限后「落一次」: group 去重改按锚点算 (progress 把 last 往后推, 按 last 去重会每次 progress 都再落一行)。
    const given = exhausted ? groupGiven(s, duty, holder, anchor) : groupGiven(s, duty, holder, last);
    const groupAt = exhausted && o.groupMs > 0 ? Math.min(o.groupMs, nextRemindMs) : o.groupMs;
    if (o.groupMs > 0 && idleMs >= groupAt && delivered && !given) hits.push({ duty, holder, level: "group", idleMs, ...(exhausted ? { exhausted: true, reminds: n } : {}) });
    // 僵尸账升级: group 之后空闲满 zombieMs 再落一行 (按 zombieMs 重复), 不再永久静默 ——
    // 本轮的普通 group 已命中时不叠两行 (僵尸行下一轮 / 下一间隔照落)。
    if (!hits.length && zombieDue(s, duty, holder, now, idleMs, o.zombieMs ?? DEFAULT_ZOMBIE_MS)) hits.push({ duty, holder, level: "group", idleMs, zombie: true });
    return hits;
  });

/** 看板的「已超时」口径: 与 `overdueDue` 同一套 holder / 子件 / 球在别处判定, 但不看已落的提醒行 ——
 *  `overdueDue` 是「这一刻该不该落一行」(落过就不再命中), 看板要的是「这条账此刻是不是超时状态」, 所以单独一个稳定谓词。
 *  阈值: wizard 名下过 remindMs (球在同伴手里时只认 groupMs); 人名下过 groupMs; 子件还开着 / 球在人那边 / 没有可催的 holder = 不超时。
 *  人名下的 `humanMaxReminds` 上限不进来: 它只关「还催不催」, 人一直不回, 看板就该一直显示已超时。
 *  退避与连催上限不进来 (那是「要不要再催一次」, 不是「超没超时」)。idleMs = 距最后一次活动多久 (无 holder 时从开账算)。 */
export const overdueStateOf = (
  s: RoomState, duty: Duty, now: number, o: OverdueThresholds, known: (uid: string) => boolean = () => true,
  descendantActivity: DescendantActivity = () => 0, openChild: OpenChildDuties = () => false,
  closedDone: (msg: string) => boolean = () => true,
): { overdue: boolean; idleMs: number } => {
  const holder = holderOf(s, duty);
  if (duty.kind === "join-req" || !holder || (holder.kind !== "human" && !s.members.has(whoKey(holder)))) return { overdue: false, idleMs: now - duty.at };
  const idleMs = now - lastActivity(s, duty, holder, descendantActivity);
  const past = (ms: number): boolean => ms > 0 && idleMs >= ms;
  if (holder.kind === "human") {
    return { overdue: !(duty.asker.kind === "wizard" && !s.members.has(whoKey(duty.asker))) && past(o.groupMs), idleMs };
  }
  if (holder.kind !== "wizard" || !known(holder.id) || openChild(duty.msg)) return { overdue: false, idleMs };
  const ball = ballElsewhere(s, duty, holder, closedDone);
  if (ball === "human") return { overdue: false, idleMs };
  return { overdue: past(o.groupMs) || (ball === false && past(o.remindMs)), idleMs };
};

/** 停在审批卡上的 holder 的升级: 逾期扫描对「忙」的 holder 整条跳过 (提醒贴不进去), 但它不是在干活 ——
 *  一张卡挂了几小时没人点, 结果就是这条 duty 永远不动、看板上却只是一条普通逾期。调用方先判出
 *  holder 确实 parked (idleVerdict + 悬着的 tool_use), 再把这里给出的 hit 落成**一次 group 行**
 *  (不唤醒, 去重与普通 group 行共用 groupSysOf)。判据与 overdueDue 同源:
 *  子件还开着不落、球在人手里不落 (那是 need 的等待, 人名下那条自己会走 humanMaxReminds / close)。 */
export const parkedOverdue = (
  s: RoomState, now: number, o: OverdueThresholds, known: (uid: string) => boolean = () => true,
  descendantActivity: DescendantActivity = () => 0, openChild: OpenChildDuties = () => false,
  closedDone: (msg: string) => boolean = () => true,
): OverdueHit[] =>
  o.groupMs <= 0 ? [] : openDuties(s).flatMap((duty): OverdueHit[] => {
    const holder = holderOf(s, duty);
    if (duty.kind === "join-req" || !holder || holder.kind !== "wizard" || !s.members.has(whoKey(holder)) || !known(holder.id)) return [];
    if (openChild(duty.msg)) return [];
    if (ballElsewhere(s, duty, holder, closedDone) === "human") return [];
    const last = lastActivity(s, duty, holder, descendantActivity);
    const idleMs = now - last;
    if (idleMs < o.groupMs) return [];
    if (groupGiven(s, duty, holder, last)) return [];
    return [{ duty, holder, level: "group", idleMs }];
  });
