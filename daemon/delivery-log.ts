// 投递事件的结构化账 (P2-1): 一行一次投递尝试 —— {t,uid,target,room,msg,result,reason,lagMs,stuckMs,esc}。
// 回答「这条 duty 为什么没投进去」。以前只有 daemon.log (50MB, 被 danger-only / slow-task 淹没),
// 而且 gone 只有一个 result, 分不出是 endedAt / coldStart declined / 绑定丢了。
// 像 stats 一样追加写、不 fsync, 失败只丢一行; boot 时整份文件超过 7 天就清掉 (回归无界增长)。
import { appendFileSync, existsSync, mkdirSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";

export type DeliveryResult = "ok" | "uncertain" | "failed" | "gone";

export interface DeliveryEvent {
  /** 这一次投递尝试的时刻。 */
  t: number;
  uid: string;
  target: string;
  /** 这一行属于哪个 room; msg = 触发这次唤醒的行 id。 */
  room: string;
  msg: string;
  result: DeliveryResult;
  /** gone: ended / no-session / cold-declined / revived; failed: cold-declined; 其余缺省。 */
  reason?: string;
  /** 触发行落账 → 这次尝试的时延。 */
  lagMs: number;
  /** 这次尝试前连续判忙了多久 (只在这条投递通道等过才给)。 */
  stuckMs?: number;
  /** 这一次尝试按过 Esc。 */
  esc?: boolean;
}

export const DELIVERY_KEEP_MS = 7 * 24 * 3600_000;

export const deliveryLogPath = (stateDir: string): string => join(stateDir, "delivery.jsonl");

/** 打开写口: boot 时清掉超期整份 (7 天前的投递事件已没有追问价值)。返回写函数 (失败只丢一行)。 */
export const openDeliveryLog = (stateDir: string, log?: { warn: (o: Record<string, unknown>, m: string) => void }): ((e: DeliveryEvent) => void) => {
  const file = deliveryLogPath(stateDir);
  try {
    if (existsSync(file) && Date.now() - statSync(file).mtimeMs > DELIVERY_KEEP_MS) {
      unlinkSync(file);
      log?.warn({ file }, "delivery: 超 7 天, 开机清掉旧投递账");
    }
    mkdirSync(dirname(file), { recursive: true });
  } catch { /* 下一次写入再试 */ }
  let failed = false;
  return (e) => {
    if (failed) return;
    try { appendFileSync(file, JSON.stringify(e) + "\n"); }
    catch { failed = true; }
  };
};
