// 后台周期任务的统一计时。daemon 是单线程: 一个定时器里的同步重活 (账本扫描、transcript 尾读) 会让所有
// 请求一起停摆, 而 loop-lag 告警原先只能列出「此刻在跑的 HTTP 路由」—— 11-28 之后的卡顿多半不在路由里。
// 这里给每个周期任务套一层 track(name, fn): 每次的耗时进一个小环形缓冲, 超线 warn 带任务名,
// loop-lag 再从缓冲里读「最近 N 秒跑过哪些任务、各用了多久」附在它的告警上, 卡顿就能指认到任务。
//
// 两个耗时: ms = 从开始到收口的墙钟 (含 await), syncMs = fn 同步返回之前占着事件循环的那一段。
// 异步任务 (扫描里 await tmux) 的 ms 大多在等 IO, 真正堵循环的是 syncMs —— 所以两个都记。
// 外部包装 (wrap) 不改被包的函数: 谁的内部都不用动。

export interface BgRun {
  name: string;
  /** 收口时刻 (epoch ms)。 */
  at: number;
  ms: number;
  syncMs: number;
  ok: boolean;
}

export interface BgSummary {
  name: string;
  count: number;
  totalMs: number;
  maxMs: number;
  maxSyncMs: number;
}

export interface BgRunning { name: string; runningMs: number }

export interface BgLog { warn: (fields: Record<string, unknown>, msg: string) => void }

export interface BgOpts {
  log?: BgLog;
  /** 超过它 (墙钟) 就 warn, 缺省 300。 */
  warnMs?: number;
  /** 环形缓冲容量, 缺省 512。 */
  capacity?: number;
  /** 同一任务两次 warn 的最短间隔, 缺省 60s (周期任务每轮都慢就不刷屏; 被压掉的次数随下一条带出)。 */
  warnEveryMs?: number;
  now?: () => number;
}

export interface BgTracker {
  /** 立刻跑 fn 并计时; 返回值 / 抛错原样透传 (Promise 则等它收口再记总耗时)。 */
  track: <T>(name: string, fn: () => T) => T;
  /** 包一层: 之后每次调用都 track。 */
  wrap: <A extends unknown[], R>(name: string, fn: (...a: A) => R) => (...a: A) => R;
  /** 最近 sinceMs 内收口的运行, 按任务名聚合, 最大同步耗时在前。 */
  recent: (sinceMs: number) => BgSummary[];
  /** 此刻还没收口的运行 (一次卡顿正在发生时它们才是嫌疑人)。 */
  running: () => BgRunning[];
  /** 环形缓冲全量 (旧→新)。 */
  runs: () => BgRun[];
  /** 给 warn 用的 logger 可以晚到 (tracker 先于 logger 之外的模块创建)。 */
  setLog: (log: BgLog) => void;
}

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  !!v && (typeof v === "object" || typeof v === "function") && typeof (v as { then?: unknown }).then === "function";

/** 聚合 (纯): 按任务名折叠一批运行。 */
export const summarize = (runs: readonly BgRun[]): BgSummary[] =>
  [...runs.reduce((m, r) => {
    const s = m.get(r.name) ?? { name: r.name, count: 0, totalMs: 0, maxMs: 0, maxSyncMs: 0 };
    return m.set(r.name, { ...s, count: s.count + 1, totalMs: s.totalMs + r.ms, maxMs: Math.max(s.maxMs, r.ms), maxSyncMs: Math.max(s.maxSyncMs, r.syncMs) });
  }, new Map<string, BgSummary>()).values()]
    .sort((a, b) => b.maxSyncMs - a.maxSyncMs || b.maxMs - a.maxMs);

export const createBgTracker = (opts: BgOpts = {}): BgTracker => {
  const { warnMs = 300, capacity = 512, warnEveryMs = 60_000, now = Date.now } = opts;
  let log = opts.log;
  const ring: BgRun[] = [];
  const live = new Map<number, { name: string; startedAt: number }>();
  const lastWarn = new Map<string, { at: number; suppressed: number }>();
  let seq = 0;

  const record = (r: BgRun): void => {
    ring.push(r);
    if (ring.length > capacity) ring.splice(0, ring.length - capacity);
    if (r.ms <= warnMs) return;
    const w = lastWarn.get(r.name);
    if (w && r.at - w.at < warnEveryMs) { w.suppressed++; return; }
    lastWarn.set(r.name, { at: r.at, suppressed: 0 });
    log?.warn(
      { task: r.name, ms: r.ms, syncMs: r.syncMs, ok: r.ok, ...(w?.suppressed ? { suppressed: w.suppressed } : {}) },
      r.syncMs > warnMs ? "background task slow (同步段堵住了事件循环)" : "background task slow (多半在等 IO, 同步段不长)",
    );
  };

  const track = <T>(name: string, fn: () => T): T => {
    const id = ++seq;
    const t0 = now();
    live.set(id, { name, startedAt: t0 });
    const done = (syncMs: number, ok: boolean): void => {
      live.delete(id);
      const at = now();
      record({ name, at, ms: at - t0, syncMs, ok });
    };
    let out: T;
    try { out = fn(); }
    catch (e) { const d = now() - t0; done(d, false); throw e; }
    const syncMs = now() - t0;
    if (!isThenable(out)) { done(syncMs, true); return out; }
    // 原样返回 thenable 的结果 / 拒绝: 调用方的 .catch / await 行为不变。
    return (out as unknown as Promise<unknown>).then(
      (v) => { done(syncMs, true); return v; },
      (e: unknown) => { done(syncMs, false); throw e; },
    ) as unknown as T;
  };

  return {
    track,
    wrap: (name, fn) => (...a) => track(name, () => fn(...a)),
    recent: (sinceMs) => { const cut = now() - sinceMs; return summarize(ring.filter((r) => r.at >= cut)); },
    running: () => { const t = now(); return [...live.values()].map((l) => ({ name: l.name, runningMs: t - l.startedAt })); },
    runs: () => [...ring],
    setLog: (l) => { log = l; },
  };
};

/** 进程级默认实例: daemon 的各处周期任务共用一份缓冲, loop-lag 与 /status 读它。 */
export const bg: BgTracker = createBgTracker();
