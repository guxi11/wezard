// 轮结束的旁路通知: 轮的生命周期在 detail.ts (recordTurnClose / recordCloseOpenTurns),
// 需要按会话复位的旁路状态 (审批手闸的本轮查看预算) 从这里订阅 —— 不让审批层去依赖
// mirror 的接线顺序, 也不让 turn store 反向 import 审批模块。
type Listener = (sessionId: string) => void;

const listeners = new Set<Listener>();

/** 订阅「某个会话的一轮结束了」。没有订阅者时 emit 是空操作。 */
export const onTurnClosed = (fn: Listener): void => { listeners.add(fn); };

/** 广播 (detail.ts 在每次真正收口一轮之后调)。监听方抛错不影响 turn 收口。 */
export const emitTurnClosed = (sessionId: string): void => {
  if (!sessionId) return;
  for (const fn of listeners) {
    try { fn(sessionId); } catch { /* 旁路状态复位失败不影响账 */ }
  }
};
