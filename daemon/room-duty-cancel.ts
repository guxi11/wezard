// room_duty_cancel 的判定 (纯函数; 路由只管认调用者 / 落账 / 回包)。
//
// 为什么需要它: duty 只有 holder (或人) 能写 status 是对的, 但 holder 被 stop_wizard end
// 之后泵再也投不进去 (endedAt 禁止重生), 那个 duty 就永远开着 —— 提问方只能看到 undelivered。
// 唯一受支持的收账入口是这里: 提问者 / 本 room 的 host / 人, 且只在处理人已被显式结束或这条
// duty 逾期超过 groupMin 之后。落账仍是 daemon 写一条 canceled reply (过 judge, 唤醒提问者),
// 不是谁去直写 state/rooms/*.jsonl (那条路被 CLI 对工作区外写入的分类器拦)。
import { holderOf, openDuties, roomHost, sameWho, type Duty, type RoomState, type Who } from "../shared/room.js";
import { overdueStateOf } from "../shared/room-overdue.js";

export interface DutyCancelCtx {
  now: number;
  /** rooms.overdue.groupMin (分钟; 0 = 不设这道闸, 只认 endedAt)。 */
  groupMin: number;
  /** rooms.overdue.remindMin (分钟) —— 只用于 idleMs 的口径与提醒阈值对齐。 */
  remindMin: number;
  /** 处理人 (uid) 是否已被显式结束 (WizardRecord.endedAt)。 */
  ended: (uid: string) => boolean;
}

export type DutyCancelVerdict =
  | { ok: true; duty: Duty; holder: Who; idleMs: number; ended: boolean }
  | { ok: false; status: 400 | 403 | 404 | 409; reason: string };

export const judgeDutyCancel = (s: RoomState, msg: string, me: Who, ctx: DutyCancelCtx): DutyCancelVerdict => {
  if (!msg) return { ok: false, status: 400, reason: "re required: 要收掉的那条 duty 的消息 id" };
  const duty = openDuties(s).find((d) => d.msg === msg && d.kind !== "join-req");
  if (!duty) return { ok: false, status: 404, reason: "这条没有开着的 duty (已关账, 或不是 ask/task): " + msg };
  const holder = holderOf(s, duty);
  if (!holder || holder.kind !== "wizard") {
    return { ok: false, status: 409, reason: "这条 duty 的处理人是人 —— 收账走它自己对那条消息的下一句话" };
  }
  if (!sameWho(duty.asker, me) && !sameWho(roomHost(s), me)) {
    return { ok: false, status: 403, reason: "只有提问者 / 本 room 的 host 能收这条 (或由人自己说)" };
  }
  const idleMs = overdueStateOf(s, duty, ctx.now, {
    remindMs: ctx.remindMin * 60_000,
    groupMs: ctx.groupMin * 60_000,
  }).idleMs;
  const ended = ctx.ended(holder.id);
  const past = ctx.groupMin <= 0 || idleMs >= ctx.groupMin * 60_000;
  if (!ended && !past) {
    return {
      ok: false, status: 409,
      reason: "处理人还在, 逾期未过 groupMin (" + Math.round(idleMs / 60_000) + "/" + ctx.groupMin + " 分钟) —— 先催, 或等它交代",
    };
  }
  return { ok: true, duty, holder, idleMs, ended };
};
