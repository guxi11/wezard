// 占位气泡表: 人话入站时挂的「处理中」气泡由谁收口, 落盘扛 reload。
//
// 两种占位共用一张表、一套收口 (第一条 re 这行人话的 reply 来 cover; 没人 cover 就到期 / 关账 / reload 后清掉):
//   · 企微: {frame, expires} —— stream 帧, 收口 = replyStream(finish)。窗口 6 分钟, 过了企微自己会收, 表里只管过期回收。
//   · 传输句柄 (飞书): {handle, room, row, expires} —— 一张真消息卡, 收口 = placeholder.cover (整卡改成正文)。
//     它**不会自己消失**, 所以必须有人兜底撤回: 到期没人 cover / 这行人话的 duty 关了却没有 re 它的 reply (chat_say 答的) /
//     reload 后表里剩下的过期项 —— 都在 sweep 里 close (撤回卡) 并清表。这是当初「飞书卡 / Slack ⏳ 一律不开」的原因, 补上它才敢开。
//
// 本模块只管表与时机, 不认识企微 SDK / 传输: 真正的 open / cover / close 全从 deps 注入 (测试 = 假实现)。
import type { JsonMap } from "../shared/json-map-store.js";
import { wasActivated, type RoomState } from "../shared/room.js";
import type { ReplyHandle } from "../shared/transport.js";

export interface FrameBubble { frame: Record<string, unknown>; expires: number }
export interface HandleBubble { handle: ReplyHandle; room: string; row: string; expires: number }
export type Bubble = FrameBubble | HandleBubble;

export const isHandleBubble = (b: Bubble): b is HandleBubble => "handle" in b;

const wellFormed = (v: unknown): v is Bubble => !!v && typeof v === "object" && ("handle" in v || "frame" in v);

/** 落盘前的 gc: 过期的企微 frame 直接丢; 句柄项**一律留着** —— 丢了就没人撤回那张卡了, 由 sweep 关完再 drop。 */
export const gcBubbles = (rows: Record<string, Bubble>, now: number): Record<string, Bubble> =>
  Object.fromEntries(Object.entries(rows).filter(([, v]) => wellFormed(v) && (isHandleBubble(v) || v.expires > now)));

/** 该撤回的句柄项 (纯): 到期, 或它那行人话的 duty 已经全关 (rowOpen === false; undefined = 读不到账本, 不动)。 */
export const dueHandles = (
  rows: Record<string, Bubble>, now: number, rowOpen: (room: string, row: string) => boolean | undefined, busy: ReadonlySet<string>,
): Array<{ msgid: string; why: "expired" | "settled" }> =>
  Object.entries(rows).flatMap(([msgid, b]): Array<{ msgid: string; why: "expired" | "settled" }> => {
    if (!isHandleBubble(b) || busy.has(msgid)) return [];
    if (b.expires <= now) return [{ msgid, why: "expired" as const }];
    return rowOpen(b.room, b.row) === false ? [{ msgid, why: "settled" as const }] : [];
  });

/** 这行人话的账还挂着吗 (纯; undefined = 账本里没有这行, 不动)。
 *  有未关的 duty 算挂着; **交给 monitor 且还没判** 也算 —— monitor 行本身不开 duty, 判决 (activate / perceive) 才在被点名者名下开,
 *  判之前 duty 为空 ≠ 已了结。把它当「已了结」会在占位卡刚开出的下一拍就把它撤回 (飞书话题群里人看到的「corps recalled a message.」);
 *  monitor 判不回应 / 一直没判的, 由卡自己的 expires 兜底撤回。 */
export const rowOpenIn = (s: Pick<RoomState, "byId" | "duties" | "msgs"> | undefined, row: string): boolean | undefined => {
  const m = s?.byId.get(row);
  if (!s || !m) return undefined;
  if ([...s.duties.values()].some((d) => d.msg === row && !d.closed)) return true;
  return m.kind === "say" && m.monitor === true && !wasActivated(s as RoomState, row);
};

export interface BubbleLog {
  info: (o: Record<string, unknown>, msg: string) => void;
  warn: (o: Record<string, unknown>, msg: string) => void;
}

export interface BubbleTableDeps {
  store: JsonMap<Bubble>;
  /** 企微: 把 frame 的流收口 (finish=true)。抛 = 没收成。 */
  coverFrame: (frame: Record<string, unknown>, msgid: string, md: string) => Promise<void>;
  /** 传输: 以入站句柄开卡 (首帧 md); 返回新句柄, 开不成 = undefined。 */
  openCard: (h: ReplyHandle, md: string) => Promise<ReplyHandle | undefined>;
  /** 传输: 用答复盖掉卡 (room 供出站中间件补页脚 / 分页); 没盖成 = false。 */
  coverCard: (room: string, h: ReplyHandle, md: string) => Promise<boolean>;
  /** 传输: 撤回卡。 */
  closeCard: (h: ReplyHandle) => Promise<void>;
  /** 这行人话的 duty 还有没有未关的 (true 还有 / false 全关了 / undefined 读不到)。 */
  rowOpen: (room: string, row: string) => boolean | undefined;
  now?: () => number;
  log?: BubbleLog;
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export const createBubbleTable = (d: BubbleTableDeps) => {
  const now = d.now ?? Date.now;
  /** 正在 open 的 (句柄还没落表) 与正在 cover 的: sweep 不碰, 免得把刚要盖的卡撤了。 */
  const opening = new Map<string, Promise<void>>();
  const covering = new Set<string>();
  const busy = (): Set<string> => new Set([...opening.keys(), ...covering]);
  const drop = (msgid: string): void => { try { d.store.drop(msgid); } catch { /* 落盘失败下次 sweep 再来 */ } };

  /** 摘表再撤回: 先摘 (sweep 并发不会二次 close), 撤回失败只记日志 —— 卡留着也比留一条永远指向死句柄的表项强。 */
  const retire = async (msgid: string, b: HandleBubble, why: string): Promise<void> => {
    drop(msgid);
    try {
      await d.closeCard(b.handle);
      d.log?.info({ room: b.room, msgid, row: b.row, why }, "bubble: 占位卡已撤回");
    } catch (e) {
      d.log?.warn({ room: b.room, msgid, row: b.row, why, err: errText(e) }, "bubble: 占位卡撤回失败 (表项已清)");
    }
  };

  const sweep = async (): Promise<void> => {
    const due = dueHandles(d.store.all(), now(), d.rowOpen, busy());
    await Promise.all(due.map(async ({ msgid, why }) => {
      const b = d.store.get(msgid);
      if (b && isHandleBubble(b)) await retire(msgid, b, why);
    }));
  };

  /** 企微: 记 frame, 之后第一条 re 它的 reply 用它收口。 */
  const rememberFrame = (msgid: string, frame: unknown, expires: number): void => {
    if (!msgid?.trim() || !frame) return;
    try { d.store.set(msgid, { frame: frame as Record<string, unknown>, expires }); } catch { /* 记录失败不挡消息 */ }
  };

  /** 传输: 开卡并按人话行记表。不等: 句柄落表前来的 cover 会等它 (opening)。开不成只记日志 —— 答复照常走普通发送。 */
  const hang = (msgid: string, room: string, row: string, handle: ReplyHandle, md: string, expires: number): void => {
    if (!msgid?.trim()) return;
    const p = (async () => {
      try {
        const h = await d.openCard(handle, md);
        if (!h) { d.log?.warn({ room, msgid, row }, "bubble: 占位卡没开成 (传输拒了), 答复走普通发送"); return; }
        d.store.set(msgid, { handle: h, room, row, expires });
        d.log?.info({ room, msgid, row }, "bubble: 占位卡已开");
      } catch (e) {
        d.log?.warn({ room, msgid, row, err: errText(e) }, "bubble: 占位卡开卡失败, 答复走普通发送");
      }
    })().finally(() => { opening.delete(msgid); });
    opening.set(msgid, p);
    // 开卡的当口这行人话可能已经被关了账 (快答 / 没人接), 落表后立刻对一次, 不等下一拍
    void p.then(sweep);
  };

  const coverHandle = async (msgid: string, b: HandleBubble, md: string): Promise<boolean> => {
    drop(msgid);
    if (b.expires <= now()) {
      await retire(msgid, b, "expired-at-cover").catch(() => undefined);
      return false;
    }
    try {
      if (await d.coverCard(b.room, b.handle, md)) {
        d.log?.info({ room: b.room, msgid, row: b.row }, "bubble: 占位卡已盖成答复");
        return true;
      }
      d.log?.warn({ room: b.room, msgid, row: b.row }, "bubble: 占位卡没盖成, 撤回后走普通发送");
    } catch (e) {
      d.log?.warn({ room: b.room, msgid, row: b.row, err: errText(e) }, "bubble: 占位卡覆盖抛错, 撤回后走普通发送");
    }
    try { await d.closeCard(b.handle); } catch (e) { d.log?.warn({ room: b.room, msgid, err: errText(e) }, "bubble: 盖失败后撤回也失败"); }
    return false;
  };

  /** 收口一条占位: 表里有 (未过期) 就盖; 没有 / 没盖成 = false, 调用方退回普通发送。 */
  const cover = async (msgid: string, md: string): Promise<boolean> => {
    covering.add(msgid); // 同步占位: 紧随其后的 closedHook → sweep 不能抢在 await 之前把这张卡撤了
    try {
      await opening.get(msgid);
      const hit = d.store.get(msgid);
      if (!hit) return false;
      if (isHandleBubble(hit)) return await coverHandle(msgid, hit, md);
      if (hit.expires > now()) {
        try { await d.coverFrame(hit.frame, msgid, md); return true; }
        catch (e) { d.log?.warn({ mod: "room", msgid, err: errText(e) }, "room: 占位气泡覆盖失败, 退回普通发送"); }
      }
      return false;
    } finally { covering.delete(msgid); }
  };

  return { rememberFrame, hang, cover, sweep, all: d.store.all, drop };
};

export type BubbleTable = ReturnType<typeof createBubbleTable>;
