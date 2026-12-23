// 泳道的依赖连线 (纯函数): 账本里 duty 的 `for` 就是血缘 (派生它的上一条 duty 的 msg id) ——
// 父账的处理人把活派给子账的处理人 = 泳道间一条「父 → 子」的线, 落在子账开出来的那一刻。
// 只读已载入的账本状态, 不新增账本语义; 找不到父 / 两端不是名录里的 wizard / 同一个人派给自己 = 不画。
import { holderOf, sameWho, type Duty, type RoomState } from "./room.js";

export interface LaneDep {
  /** 父账处理人 / 子账处理人的泳道键 (wizard target)。 */
  a: string;
  b: string;
  /** 子账开出来的时刻 (线落在这一刻)。 */
  t: number;
  /** 子账关掉的时刻; 还开着 = 缺省。 */
  end?: number;
  /** 子账关账 status。 */
  st?: string;
  room: string;
  /** 子账的消息 id (点开 / 提示用)。 */
  msg: string;
}

/** 一次最多给多少条: 24h 内几百条已经是上限, 再多线只会糊成一片。 */
export const MAX_LANE_DEPS = 400;

export const laneDeps = (
  states: readonly RoomState[], targetOf: (uid: string) => string | undefined, from: number, to: number,
): LaneDep[] => {
  const all = states.flatMap((s) => [...s.duties.values()].filter((d) => d.kind !== "join-req").map((d) => ({ s, d })));
  const byMsg = all.reduce((m, x) => m.set(x.d.msg, [...(m.get(x.d.msg) ?? []), x]), new Map<string, { s: RoomState; d: Duty }[]>());
  const target = (s: RoomState, d: Duty): string | undefined => {
    const h = holderOf(s, d);
    return h && h.kind === "wizard" ? targetOf(h.id) : undefined;
  };
  return all.flatMap(({ s, d }) => {
    if (!d.for || d.at < from || d.at >= to) return [];
    const ps = (byMsg.get(d.for) ?? []).filter((p) => p.d !== d);
    // 同一条消息派给多人时, 取持有人就是子账提问者的那张 (与进展树同一条规则)。
    const p = ps.find((x) => { const h = holderOf(x.s, x.d); return h && sameWho(h, d.asker); }) ?? ps[0];
    if (!p) return [];
    const a = target(p.s, p.d), b = target(s, d);
    if (!a || !b || a === b) return [];
    return [{ a, b, t: d.at, ...(d.closed ? { end: d.closed.at, st: d.closed.status } : {}), room: s.id, msg: d.msg } satisfies LaneDep];
  }).sort((x, y) => x.t - y.t).slice(-MAX_LANE_DEPS);
};
