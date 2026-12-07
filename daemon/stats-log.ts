// 统计事件日志的实时写口 (盘上形态与聚合见 shared/stats-store.ts / shared/stats.ts)。
// 发射点放在 detail.ts 之后, mirror-bridge 只多喂一行 transcript —— 不往 mirror 里加 IO 依赖。
import type { Logger } from "pino";
import { appendStat, pruneStats, statsDirOf } from "../shared/stats-store.js";
import { createCallTracker, type CallTracker, type StatRow, type TxLine } from "../shared/stats.js";

let dir = "";
let log: Logger | undefined;
let warned = false;
/** 每个会话一个调用拼装器 (只存「还没收口的最后一个 message.id」, 常驻几百字节)。 */
const trackers = new Map<string, CallTracker>();

export const initStatsLog = (stateDir: string, logger?: Logger): void => {
  dir = statsDirOf(stateDir);
  log = logger;
  // 开机清一次过期原始日文件 (先落 agg); 失败不影响启动。
  try { const n = pruneStats(dir, Date.now()); if (n) logger?.info({ removed: n }, "stats: pruned raw day files"); } catch { /* 下次 */ }
};

export const statsDir = (): string => dir;

const emit = (rows: readonly StatRow[]): void => {
  if (!dir) return;
  for (const r of rows) {
    if (appendStat(dir, r) || warned) continue;
    warned = true;
    log?.warn({ dir }, "stats: append failed (further failures silent)");
  }
};

const trackerOf = (sessionId: string, target: string): CallTracker => {
  const hit = trackers.get(sessionId);
  if (hit) return hit;
  const t = createCallTracker({ s: sessionId.slice(0, 8), ...(target ? { w: target } : {}) });
  trackers.set(sessionId, t);
  return t;
};

/** 尾读到的一行 transcript (已 JSON.parse + 后端归一化)。只关心 user / assistant 行。 */
export const feedStatsLine = (sessionId: string, target: string, line: TxLine): void => {
  if (!dir || (line.type !== "user" && line.type !== "assistant")) return;
  emit(trackerOf(sessionId, target).push(line));
};

/** 一轮收口 / 会话结束: 把还挂着的最后一个调用写出去, 并释放拼装器。 */
export const flushStatsSession = (sessionId: string): void => {
  const t = trackers.get(sessionId);
  if (!t) return;
  emit(t.flush());
  trackers.delete(sessionId);
};

export const recordStatsTurn = (row: { s: number; e: number; w?: string; m?: string; n?: number; id?: string; x?: string }): void =>
  emit(row.e >= row.s ? [{ k: "t", ...row }] : []);

/** 采样 / 停滞事件行 (P3): 同一个写口, 同样的「失败只丢一行」。 */
export const recordStatRows = (rows: readonly StatRow[]): void => emit(rows);
