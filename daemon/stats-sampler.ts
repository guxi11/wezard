// 60s 状态采样 (统计视图 P3): 此刻每个有活会话的 wizard 落在哪一类 —— 工作中 / 停在审批卡 / 闲着 / 欠账闲着。
// 忙闲读注册表 (idleVerdict), 审批卡读 transcript 悬着的工具调用 (parkedNow), 欠账读账本; 是否 live 由调用方用 paneAliveFor 探 (spawn-mode 冷 attach 不算)。
import { readFileSync } from "node:fs";
import type { SampleRow } from "../shared/stats.js";

export type WizState = "working" | "parked" | "idle";

/** 停在审批卡优先: idleVerdict 把「闲着却悬着工具调用」也报成 false (不算闲, mirror-bridge idleVerdict), 只有 parkedNow
 *  (注册表说闲 + transcript 悬着调用) 能把它和真在跑分开。其余注册表说忙 = 工作中; 认不得的后端 = 闲着。 */
export const classify = (idleVerdict: boolean | undefined, parked: boolean): WizState =>
  parked ? "parked" : idleVerdict === false ? "working" : "idle";

export interface SamplerView {
  /** 有活 attach 的 wizard: target + uid + 此刻的忙闲判据。 */
  live: Array<{ target: string; uid?: string; idleVerdict: boolean | undefined; parked: boolean }>;
  /** 名下有开着的 duty 的 wizard uid (含 waiting 的那些)。 */
  owing: ReadonlySet<string>;
  /** 名下有账但**球全在人手里** (need 开在人名下且没回) 的 wizard uid: 「等人」, 不是「欠活」。
   *  必须是 owing 的子集 —— 采样按它把 owe 挪进 wait。 */
  waiting?: ReadonlySet<string>;
  /** 注册表里没有活会话的 wizard 数 (冷)。 */
  cold: number;
  memAvailMb?: number;
  swapUsedMb?: number;
}

/** 把名下有未结 duty 的 wizard 按 ballElsewhere 分类: waiting = 名下每条球都在别处 (人在回话 / 等同伴或 after),
 *  owe = 至少有一条球在自己手里 (ball === false) —— 等同伴的不再被染成红底欠账。 */
export const owesSplitOf = (items: ReadonlyArray<{ uid: string; ball: "human" | "wizard" | false }>): { owing: Set<string>; waiting: Set<string> } => {
  const owing = new Set<string>();
  const nonWait = new Set<string>();
  for (const x of items) {
    owing.add(x.uid);
    if (x.ball === false) nonWait.add(x.uid);
  }
  return { owing, waiting: new Set([...owing].filter((u) => !nonWait.has(u))) };
};

/** 只把「有活 attach 且 pane 真活着」的 wizard 算 live: 重启后 restoreFromStore 给无 pane 的会话也挂
 *  attach (spawn-mode), 那些是冷会话, 不能每 60s 写进 owT / 泳道红底。 */
export const sampledCandidatesOf = <T extends { target: string }>(
  all: readonly T[], attached: (target: string) => boolean, paneAlive: (target: string) => boolean,
): { live: T[]; cold: number } => {
  const live = all.filter((w) => attached(w.target) && paneAlive(w.target));
  return { live, cold: all.length - live.length };
};

export const sampleOf = (v: SamplerView, t: number): SampleRow => {
  const rows = v.live.map((w) => ({ ...w, state: classify(w.idleVerdict, w.parked), owes: !!w.uid && v.owing.has(w.uid), waits: !!w.uid && !!v.waiting?.has(w.uid) }));
  const owe = rows.filter((w) => w.state === "idle" && w.owes && !w.waits);
  const wait = rows.filter((w) => w.state === "idle" && w.waits);
  const park = rows.filter((w) => w.state === "parked");
  return {
    k: "s", t,
    wk: rows.filter((w) => w.state === "working").length,
    pk: park.length,
    ow: owe.length,
    wh: wait.length,
    id: rows.filter((w) => w.state === "idle" && !w.owes).length,
    cd: v.cold,
    ...(owe.length ? { owT: owe.map((w) => w.target) } : {}),
    ...(wait.length ? { whT: wait.map((w) => w.target) } : {}),
    ...(park.length ? { pkT: park.map((w) => w.target) } : {}),
    ...(v.memAvailMb !== undefined ? { mem: v.memAvailMb } : {}),
    ...(v.swapUsedMb !== undefined ? { sw: v.swapUsedMb } : {}),
  };
};

/** /proc/meminfo → MemAvailable / swap 已用 (MB); 读不到 (非 Linux) = 空。 */
export const memOf = (text: string): { memAvailMb?: number; swapUsedMb?: number } => {
  const kb = (k: string): number | undefined => { const m = new RegExp("^" + k + ":\\s+(\\d+)", "m").exec(text); return m ? Number(m[1]) : undefined; };
  const avail = kb("MemAvailable"), st = kb("SwapTotal"), sf = kb("SwapFree");
  return {
    ...(avail !== undefined ? { memAvailMb: Math.round(avail / 1024) } : {}),
    ...(st !== undefined && sf !== undefined ? { swapUsedMb: Math.round((st - sf) / 1024) } : {}),
  };
};

export const readMem = (): { memAvailMb?: number; swapUsedMb?: number } => {
  try { return memOf(readFileSync("/proc/meminfo", "utf8")); } catch { return {}; }
};
