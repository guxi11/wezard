// 账本落行 → 统计事件行 (r) 的纯翻译。daemon 在 hub 的存储口子上挂一个只读旁路, 把每次 append 的 ops 交给它:
// 停滞类 sys 行 (overdue-remind / overdue-group / undelivered / pane-revive) 记一条, 批量 seen (一次叫醒投成功)
// 记一条带延迟的 wake。不复制正文; 失败 / 认不得的行都不产出, 绝不影响账本写入。
import { holderOf, whoKey, type MsgRow, type RoomOp, type RoomState, type Who } from "./room.js";
import { SYS_OVERDUE_GROUP, SYS_OVERDUE_REMIND, SYS_OVERDUE_ZOMBIE } from "./room-overdue.js";
import type { EventRow } from "./stats.js";

const wizardId = (w: Who | undefined): string | undefined => (w?.kind === "wizard" ? w.id : undefined);

/** 这条 sys 行说的是谁: remind / revive 看 to[0]; group / zombie 的 sys 里带 holder uid; undelivered 看它引用的那条 duty 现在的处理人。 */
const subjectOf = (prev: RoomState, row: MsgRow): string | undefined => {
  const sys = row.sys ?? "";
  if (sys.startsWith(SYS_OVERDUE_GROUP + "@")) return sys.slice(SYS_OVERDUE_GROUP.length + 1);
  if (sys.startsWith(SYS_OVERDUE_ZOMBIE + "@")) return sys.slice(SYS_OVERDUE_ZOMBIE.length + 1);
  if (sys === SYS_OVERDUE_REMIND || sys === "pane-revive") return wizardId(row.to?.[0]);
  if (sys === "undelivered") {
    const duty = [...prev.duties.values()].find((d) => (row.re ?? []).includes(d.msg) && !d.closed);
    return duty ? wizardId(holderOf(prev, duty)) : undefined;
  }
  return undefined;
};

const STALL_SYS = new Set([SYS_OVERDUE_REMIND, SYS_OVERDUE_GROUP, "undelivered", "pane-revive"]);

/** prev = 这批 ops 落账之前的 room 状态 (没有 = 新建 room, 只可能是 open 行, 不产出)。 */
export const statEventsOfOps = (prev: RoomState | undefined, ops: readonly RoomOp[], targetOf: (uid: string) => string | undefined): EventRow[] => {
  if (!prev) return [];
  return ops.flatMap((op): EventRow[] => {
    if (op.op === "msg" && op.sys) {
      const base = op.sys.startsWith(SYS_OVERDUE_GROUP + "@") ? SYS_OVERDUE_GROUP
        : op.sys.startsWith(SYS_OVERDUE_ZOMBIE + "@") ? SYS_OVERDUE_GROUP
        : op.sys;
      if (!STALL_SYS.has(base)) return [];
      const uid = subjectOf(prev, op);
      const w = uid ? targetOf(uid) : undefined;
      return [{ k: "r", t: op.at, e: base as EventRow["e"], ...(w ? { w } : {}), room: prev.id }];
    }
    if (op.op === "seen" && op.batch && op.who.kind === "wizard") {
      // 这一批里最早的那行 (游标之后、wake 里有它、seq ≤ 本次推到的位置) 落账 → 贴进输入框确认, 就是叫醒延迟。
      const cursor = prev.members.get(whoKey(op.who))?.seen ?? 0;
      const first = prev.msgs.filter((m) => m.seq > cursor && m.seq <= op.seq && m.wake.includes(op.who.id)).reduce<number | undefined>((a, m) => (a === undefined || m.at < a ? m.at : a), undefined);
      if (first === undefined || op.at < first) return [];
      const w = targetOf(op.who.id);
      return [{ k: "r", t: op.at, e: "wake", ...(w ? { w } : {}), room: prev.id, ms: op.at - first }];
    }
    return [];
  });
};
