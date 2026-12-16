// 陈旧 duty 判定 (纯函数; daemon/room-stale-gc.ts 负责落账)。
//
// 为什么要有它: duty 的完成只认 holder 写 status / 人话关账 / 提问者撤回, 没有任何超时回收。
// 结果是「开着的账」只增不减 —— 一天里 8+ 个 wizard 常年红底, 其中大半是 need 之后人没回、
// 或执行者被打断 / 停在审批卡后再也没回来。受支持的收账入口 (room_duty_cancel) 只收单条、
// 且要 asker / host / 人 逐条操作; 全机几十条时没人做得完。这里给出一个**可重复执行、判据可解释**的
// 批量口径: 只动「三方都不再推动」的账, 关账用 canceled, 不唤醒任何处理人 (silent)。
//
// 判据 (全部满足才收):
//   · 不是 join-req;
//   · 处理人是 wizard 时, 它还在 room 里、还在名册上 (已离开的由 leaveOps / gone 路径管, 这里不抢;
//     人不受 roster 限制 —— 频道帖子 room 里人不进成员表, 但人问 / 被问的账是真的);
//   · 距最后一次活动超过阈值: 默认 24h; 提问者是人时至少 humanWaitMs (人还在等, 多给宽限);
//   · `for` 血缘里没有仍开着的子件 (`openChild`): 下游没死, 上游就不算停滞;
//   · 不属于一个 active / paused 的 plan: 人还在推这个计划, 由 owner 决定;
//   · after 前置已满足 (未满足 = 排队中, 不是卡死);
//   · 球不在人手里 (`ballElsewhere`): wizard 最后一句是 need 且那条账还开在人名下 —— 这是「等人」,
//     由 B1 的 humanMaxReminds / humanCloseMs 收, 不该被 GC 抢先。
// 没在这里做「holder 正忙」的判断: 那是 IO (探 pane), 由调用方过滤, 默认也跳过忙的 holder。
import { afterSatisfied, holderOf, openDuties, sameWho, whoKey, type Duty, type RoomState, type Who } from "./room.js";
import { ballElsewhere, dutyIdleMs, type DescendantActivity, type OpenChildDuties, type QuietWizard } from "./room-overdue.js";

export interface StaleGcThresholds { minIdleMs: number; humanWaitMs: number }

export interface StaleGcCtx {
  /** 跨 room 的 `for` 血缘活动 (最近一次子孙活动时刻)。 */
  descendant: DescendantActivity;
  /** `for` 名下是否还挂着可催的未关子件。 */
  openChild: OpenChildDuties;
  /** 这条消息是否已全部以 done 关账 (after 前置判定)。 */
  closedDone: (msg: string) => boolean;
  /** plan id → 这个 plan 还活着 (active / paused)。未知 = true (fail closed: 宁可少收)。 */
  planActive: (planId: string) => boolean;
  /** 引导化身 / 未绑定幽灵房里的 wizard: 它开的或它名下的人账不走 GC (收了会唤醒引导重问)。 */
  quietWizard?: QuietWizard;
}

export interface StaleDutyHit { duty: Duty; holder?: Who; idleMs: number; reason: string }

const mins = (ms: number): number => Math.max(1, Math.round(ms / 60_000));
const span = (ms: number): string => (ms >= 86_400_000 ? (ms / 86_400_000).toFixed(1) + " 天" : mins(ms) + " 分钟");

export const staleDutyDue = (s: RoomState, now: number, o: StaleGcThresholds, ctx: StaleGcCtx): StaleDutyHit[] =>
  openDuties(s).flatMap((duty): StaleDutyHit[] => {
    if (duty.kind === "join-req") return [];
    const holder = holderOf(s, duty);
    if (ctx.quietWizard && (
      (duty.asker.kind === "wizard" && ctx.quietWizard(duty.asker.id, s.id))
      || (holder?.kind === "wizard" && ctx.quietWizard(holder.id, s.id))
    )) return [];
    // host 槽位而本 room 已经没有 host (wizard 全走光): 这条账永远不会落到任何人头上 ——
    // 逾期扫描 / 看门狗都要求 holder, 不在这里收就是永久僵尸。照常按阈值收, 告人不在这里做 (由 room 行说明)。
    const orphanHost = !holder;
    if (holder) {
      // wizard 的 holder 必须还在 room 里 (离开时 leaveOps 已经处理过账)。名册上查无此人的**不排除**:
      // stop_wizard end / 删掉的身份永远不会自己关账, 逾期扫描又跳过 unknown holder —— 不在这里收就永远开着。
      // 人不受这条限: 频道帖子 room 的账本里人不进 roster (人话按 author 落行), 但它名下的 need 账是真的。
      if (holder.kind === "wizard" && !s.members.has(whoKey(holder))) return [];
      if (sameWho(holder, duty.asker)) return [];
    }
    const idleMs = dutyIdleMs(s, duty, now, ctx.descendant);
    // 人问的账多给一段宽限: 人可能只是还没回, 不是「没人推动」。
    const need = duty.asker.kind === "human" ? Math.max(o.minIdleMs, o.humanWaitMs) : o.minIdleMs;
    if (need <= 0 || idleMs < need) return [];
    if (ctx.openChild(duty.msg)) return [];
    if (duty.planId && ctx.planActive(duty.planId)) return [];
    if (!afterSatisfied(duty.after, ctx.closedDone)) return [];
    if (holder && ballElsewhere(s, duty, holder, ctx.closedDone) === "human") return [];
    return [{
      duty, ...(holder ? { holder } : {}), idleMs,
      reason: (orphanHost ? "本 room 已没有 host" : "已 " + span(idleMs) + " 无活动") + (duty.asker.kind === "human" ? " (人问的账)" : ""),
    }];
  });
