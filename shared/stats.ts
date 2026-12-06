// rolepage 统计视图的纯核心 (设计: docs/evolve/rolepage-stats-view.md)。
// 事件行 → 5 分钟桶 (可相加的直方图, 不存分位数) → 任意窗口的视图。IO 在 shared/stats-store.ts。
// 约定: 时间一律 epoch ms; 事件日志按 UTC 日分文件; 直方图对数分箱, 所以任意两个桶可以无损相加。

// ── 事件行 ───────────────────────────────────────────────────────────
/** 一次 API 调用 (同一 message.id 的所有 transcript 行合成一条)。 */
export interface CallRow {
  k: "c";
  /** 调用结束 (该 message.id 最后一行的时刻)。 */
  t: number;
  /** message.id: 去重键 (clone 的 transcript 以父会话历史开头; 回填与实时可能撞同一条)。 */
  id: string;
  /** sessionId 前 8 位 / wizard target (实时才有)。 */
  s?: string;
  w?: string;
  m: string;
  /** 耗时 ms: 上一条 user 行 → 该 message.id 最后一行。拿不到起点 = 缺省 (只计 token, 不进延迟 / tok/s)。 */
  d?: number;
  /** 首块 ms: 上一条 user 行 → 该 message.id 第一行 (TTFT 的上界)。 */
  f?: number;
  i: number;
  o: number;
  cr: number;
  cw: number;
}

/** 一轮的区间 (并行数的原料)。 */
export interface TurnRow {
  k: "t";
  s: number;
  e: number;
  w?: string;
  m?: string;
  /** 这一轮的调用数。 */
  n?: number;
  id?: string;
}

export type StatRow = CallRow | TurnRow;

export const isStatRow = (v: unknown): v is StatRow => {
  if (!v || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  if (r.k === "c") return typeof r.t === "number" && typeof r.id === "string" && typeof r.m === "string" && typeof r.o === "number";
  if (r.k === "t") return typeof r.s === "number" && typeof r.e === "number" && r.e >= r.s;
  return false;
};

/** jsonl 文本 → 行; 坏行 (半截 / 非 JSON / 形状不对) 跳过。 */
export const parseStatLines = (text: string): StatRow[] =>
  text.split("\n").flatMap((l) => {
    if (!l) return [];
    try { const v: unknown = JSON.parse(l); return isStatRow(v) ? [v] : []; } catch { return []; }
  });

/** 同一条被写了两遍 (回填 + 实时) 只算一次: c 按 message.id, t 按 (s,e)。 */
export const dedupeRows = (rows: readonly StatRow[]): StatRow[] => {
  const seen = new Set<string>();
  return rows.filter((r) => {
    const key = r.k === "c" ? "c" + r.id : `t${r.s}|${r.e}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

// ── 直方图 ───────────────────────────────────────────────────────────
/** 稀疏对数直方图: 箱号 → 个数。每个八度 4 箱 (相邻边界比 2^¼ ≈ 1.19)。 */
export type Hist = Record<string, number>;
export interface HistSpec { base: number; bins: number }
/** 耗时 ms: 0.1s 起, 56 箱 ≈ 1638s 封顶。 */
export const DUR_SPEC: HistSpec = { base: 100, bins: 56 };
/** tok/s: 1 起, 48 箱 ≈ 4096 封顶。 */
export const TPS_SPEC: HistSpec = { base: 1, bins: 48 };

const PER_OCTAVE = 4;
const binOf = (v: number, s: HistSpec): number =>
  Math.min(s.bins - 1, Math.max(0, Math.floor(Math.log2(Math.max(v, s.base) / s.base) * PER_OCTAVE)));
const edge = (i: number, s: HistSpec): number => s.base * 2 ** (i / PER_OCTAVE);

export const histAdd = (h: Hist, v: number, s: HistSpec): Hist => {
  const k = String(binOf(v, s));
  return { ...h, [k]: (h[k] ?? 0) + 1 };
};
// 下面几个合并函数对外是纯的 (返回新对象, 不改入参); 内部对自己刚拷出来的那份做局部累加 ——
// 逐项展开重建在 3000+ 个桶上是平方级, 30d 窗口会慢到秒级。
export const histMerge = (a: Hist, b: Hist): Hist => {
  const out: Hist = { ...a };
  for (const [k, n] of Object.entries(b)) out[k] = (out[k] ?? 0) + n;
  return out;
};
export const histCount = (h: Hist): number => Object.values(h).reduce((s, n) => s + n, 0);

/** 分位数: 箱内按对数线性插值, 误差远小于一箱 (≤19%) —— 实测与精确分位数差在 3% 内。空 = undefined。 */
export const histQuantile = (h: Hist, q: number, s: HistSpec): number | undefined => {
  const total = histCount(h);
  if (!total) return undefined;
  const target = q * total;
  const bins = Object.keys(h).map(Number).sort((a, b) => a - b);
  let acc = 0;
  for (const i of bins) {
    const n = h[String(i)]!;
    if (acc + n >= target) {
      const frac = n ? (target - acc) / n : 0;
      return edge(i, s) * 2 ** (Math.min(1, Math.max(0, frac)) / PER_OCTAVE);
    }
    acc += n;
  }
  return edge(bins.at(-1)! + 1, s);
};

// ── 一次调用的拼装 (实时与回填共用同一条规则) ─────────────────────────
/** transcript 行里这个口径只认这几个字段; 其余忽略。 */
export interface TxLine {
  type?: string;
  timestamp?: string;
  isSidechain?: boolean;
  message?: {
    id?: string;
    model?: string;
    role?: string;
    content?: unknown;
    usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  };
}

/** 网关把 input_tokens 报成 cr+cw+fresh 的总和时反推 fresh (与 mirror-bridge 同一判据)。 */
const freshInput = (rawIn: number, cr: number, cw: number): number => (rawIn >= cr + cw ? rawIn - cr - cw : rawIn);

interface Pending { id: string; m: string; start?: number; first: number; last: number; i: number; o: number; cr: number; cw: number }

const callOf = (p: Pending, who: { s?: string; w?: string }): CallRow => ({
  k: "c", t: p.last, id: p.id, ...(who.s ? { s: who.s } : {}), ...(who.w ? { w: who.w } : {}), m: p.m,
  ...(p.start !== undefined && p.last >= p.start ? { d: p.last - p.start, f: p.first - p.start } : {}),
  i: p.i, o: p.o, cr: p.cr, cw: p.cw,
});

export interface CallTracker {
  /** 喂一条 transcript 行; 返回因它而收齐的调用 (上一个 message.id)。 */
  push: (line: TxLine) => CallRow[];
  /** 收尾: 还挂着的最后一个调用。 */
  flush: () => CallRow[];
}

/**
 * 起点 = 该 message.id 第一行之前最近的一条 user 行 (含 tool_result); 终点 = 它最后一行。
 * user 行夹在同一 message.id 的行之间 (CLI 边流边跑工具) 不收口它, 只推进「最近 user 行」给下一个调用用。
 * usage 取第一次见到的 (与 detail-store 的去重一致)。无 message.id / 无 timestamp / sidechain 的行不参与。
 */
export const createCallTracker = (who: { s?: string; w?: string } = {}): CallTracker => {
  let prevUser: number | undefined;
  let cur: Pending | undefined;
  return {
    push: (line) => {
      if (line.isSidechain) return [];
      const ts = Date.parse(line.timestamp ?? "");
      if (Number.isNaN(ts)) return [];
      if (line.type === "user") { prevUser = ts; return []; }
      const msg = line.message;
      if (line.type !== "assistant" || !msg?.id || !msg.usage) return [];
      if (cur && cur.id === msg.id) { cur = { ...cur, last: Math.max(cur.last, ts) }; return []; }
      const done = cur ? [callOf(cur, who)] : [];
      const u = msg.usage;
      const cr = u.cache_read_input_tokens ?? 0;
      const cw = u.cache_creation_input_tokens ?? 0;
      cur = { id: msg.id, m: msg.model ?? "", start: prevUser, first: ts, last: ts, i: freshInput(u.input_tokens ?? 0, cr, cw), o: u.output_tokens ?? 0, cr, cw };
      return done;
    },
    flush: () => {
      const done = cur ? [callOf(cur, who)] : [];
      cur = undefined;
      return done;
    },
  };
};

// ── 5 分钟桶 ─────────────────────────────────────────────────────────
export const AGG_STEP = 5 * 60_000;
export const DAY_MS = 86_400_000;
/** 参与 tok/s 的最小输出: 几个 token 的调用耗时全是排队 + 首字, 除出来的速率没有意义。 */
export const TPS_MIN_OUT = 20;
export const SYNTHETIC = "<synthetic>";

export interface ModelBucket {
  n: number; i: number; o: number; cr: number; cw: number;
  /** 耗时直方图 / tok/s 直方图。 */
  dh: Hist; th: Hist;
}
export interface Bucket {
  m: Record<string, ModelBucket>;
  /** 在跑的轮的「轮·毫秒」积分 (除以窗口长度 = 时间加权平均并行数) / 峰值 / 各并行数持续的毫秒。 */
  pm: number; px: number; pd: Record<string, number>;
}
export type Buckets = Record<string, Bucket>;

const emptyModel = (): ModelBucket => ({ n: 0, i: 0, o: 0, cr: 0, cw: 0, dh: {}, th: {} });
const emptyBucket = (): Bucket => ({ m: {}, pm: 0, px: 0, pd: {} });
const keyOf = (t: number, step: number): string => String(Math.floor(t / step));

/** 把一次调用记进桶 (原地累加传入的 b —— 只在 foldRows 里对它自己的局部对象用)。 */
const addCall = (b: Buckets, c: CallRow): Buckets => {
  const k = keyOf(c.t, AGG_STEP);
  const bk = b[k] ?? emptyBucket();
  const mb = bk.m[c.m] ?? emptyModel();
  const timed = c.d !== undefined && c.d > 0;
  const next: ModelBucket = {
    n: mb.n + 1, i: mb.i + c.i, o: mb.o + c.o, cr: mb.cr + c.cr, cw: mb.cw + c.cw,
    dh: timed ? histAdd(mb.dh, c.d!, DUR_SPEC) : mb.dh,
    th: timed && c.o >= TPS_MIN_OUT ? histAdd(mb.th, c.o / (c.d! / 1000), TPS_SPEC) : mb.th,
  };
  bk.m[c.m] = next;
  b[k] = bk;
  return b;
};

/** 轮区间扫描线: [lo,hi) 内每个 5 分钟桶的 积分 / 峰值 / 并行数持续时间。 */
const sweepTurns = (turns: readonly TurnRow[], lo: number, hi: number): Buckets => {
  const clipped = turns.map((t) => ({ s: Math.max(t.s, lo), e: Math.min(t.e, hi) })).filter((t) => t.e > t.s);
  const events = clipped.flatMap((t) => [{ at: t.s, d: 1 }, { at: t.e, d: -1 }]).sort((a, b) => a.at - b.at || a.d - b.d);
  const out: Buckets = {};
  let count = 0;
  let at = lo;
  const span = (from: number, to: number, c: number): void => {
    if (c <= 0 || to <= from) return;
    for (let b = Math.floor(from / AGG_STEP); b * AGG_STEP < to; b++) {
      const ms = Math.min(to, (b + 1) * AGG_STEP) - Math.max(from, b * AGG_STEP);
      const bk = out[String(b)] ?? emptyBucket();
      const dk = String(Math.min(c, 9));
      out[String(b)] = { ...bk, pm: bk.pm + c * ms, px: Math.max(bk.px, c), pd: { ...bk.pd, [dk]: (bk.pd[dk] ?? 0) + ms } };
    }
  };
  for (const ev of events) {
    span(at, ev.at, count);
    count += ev.d;
    at = ev.at;
  }
  return out;
};

const mergeModel = (a: ModelBucket, b: ModelBucket): ModelBucket => ({
  n: a.n + b.n, i: a.i + b.i, o: a.o + b.o, cr: a.cr + b.cr, cw: a.cw + b.cw, dh: histMerge(a.dh, b.dh), th: histMerge(a.th, b.th),
});
const mergeBucket = (a: Bucket, b: Bucket): Bucket => {
  const m: Record<string, ModelBucket> = { ...a.m };
  for (const [k, v] of Object.entries(b.m)) m[k] = m[k] ? mergeModel(m[k]!, v) : v;
  const pd: Record<string, number> = { ...a.pd };
  for (const [k, v] of Object.entries(b.pd)) pd[k] = (pd[k] ?? 0) + v;
  return { m, pm: a.pm + b.pm, px: Math.max(a.px, b.px), pd };
};
export const mergeBuckets = (a: Buckets, b: Buckets): Buckets => {
  const out: Buckets = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = out[k] ? mergeBucket(out[k]!, v) : v;
  return out;
};

/** 一天 (或任意一段) 的事件行 → 5 分钟桶。轮区间截到 [lo,hi) —— 跨午夜的轮在它结束的那天只算落在这天的部分。 */
export const foldRows = (rows: readonly StatRow[], lo: number, hi: number): Buckets => {
  const uniq = dedupeRows(rows);
  const calls = uniq.filter((r): r is CallRow => r.k === "c" && r.t >= lo && r.t < hi);
  const turns = uniq.filter((r): r is TurnRow => r.k === "t");
  return mergeBuckets(calls.reduce<Buckets>(addCall, {}), sweepTurns(turns, lo, hi));
};

// ── 视图 ─────────────────────────────────────────────────────────────
export const WINDOWS = { "6h": { ms: 6 * 3600_000, step: 5 * 60_000 }, "24h": { ms: 24 * 3600_000, step: 5 * 60_000 }, "7d": { ms: 7 * DAY_MS, step: 30 * 60_000 }, "30d": { ms: 30 * DAY_MS, step: 2 * 3600_000 } } as const;
export type WinName = keyof typeof WINDOWS;
export const isWin = (v: string): v is WinName => Object.hasOwn(WINDOWS, v);

/** 视图里最多画几个模型 (其余并进 "other")。 */
const MAX_MODELS = 6;
const OTHER = "other";

export interface ModelTotals {
  calls: number; in: number; out: number; cacheRead: number; cacheWrite: number;
  /** cacheRead / (in + cacheRead + cacheWrite)。 */
  hit: number | null;
  /** 耗时 ms。 */
  p50: number | null; p90: number | null; p99: number | null;
  /** 输出 tokens / 耗时 (tok/s): p50 与 p10 (慢的那一端)。 */
  tps50: number | null; tps10: number | null;
  timed: number;
}
export interface ModelSeries {
  calls: number[]; in: number[]; out: number[]; cr: number[]; cw: number[];
  p50: (number | null)[]; p90: (number | null)[]; tps50: (number | null)[]; tps10: (number | null)[];
}
export interface StatsView {
  ok: true;
  win: WinName;
  /** 桶 i 覆盖 [from + i*step, from + (i+1)*step)。 */
  from: number; to: number; step: number; n: number;
  models: string[];
  series: Record<string, ModelSeries>;
  totals: Record<string, ModelTotals>;
  /** 上一个同长窗口的合计 (数字卡的「比之前」)。 */
  prev: Record<string, ModelTotals>;
  /** <synthetic> (CLI 自己写的 API 报错 / 占位行) 每桶个数。 */
  synthetic: number[];
  /** 并行: 时间加权平均与峰值 (每桶); 并行数分布 = 各并行数持续的毫秒 (key "9" = ≥9)。 */
  par: { avg: number[]; max: number[]; dist: Record<string, number> };
}

const round = (v: number | undefined, d = 0): number | null => (v === undefined ? null : Math.round(v * 10 ** d) / 10 ** d);

const totalsOf = (mb: ModelBucket): ModelTotals => {
  const ctx = mb.i + mb.cr + mb.cw;
  return {
    calls: mb.n, in: mb.i, out: mb.o, cacheRead: mb.cr, cacheWrite: mb.cw, hit: ctx ? Math.round((mb.cr / ctx) * 1000) / 1000 : null,
    p50: round(histQuantile(mb.dh, 0.5, DUR_SPEC)), p90: round(histQuantile(mb.dh, 0.9, DUR_SPEC)), p99: round(histQuantile(mb.dh, 0.99, DUR_SPEC)),
    tps50: round(histQuantile(mb.th, 0.5, TPS_SPEC), 1), tps10: round(histQuantile(mb.th, 0.1, TPS_SPEC), 1),
    timed: histCount(mb.dh),
  };
};

/** 窗口内的各模型合计: 按调用数排名, 前 MAX_MODELS 个单列, 其余并进 other; <synthetic> 另算。 */
const modelRollup = (buckets: Buckets): { names: string[]; of: (m: string) => string } => {
  const calls = Object.values(buckets).flatMap((b) => Object.entries(b.m)).reduce<Record<string, number>>((m, [k, v]) => ({ ...m, [k]: (m[k] ?? 0) + v.n }), {});
  const ranked = Object.entries(calls).filter(([k]) => k !== SYNTHETIC).sort((a, b) => b[1] - a[1]).map(([k]) => k);
  const top = new Set(ranked.slice(0, MAX_MODELS));
  return { names: ranked.length > MAX_MODELS ? [...ranked.slice(0, MAX_MODELS), OTHER] : ranked, of: (m) => (top.has(m) ? m : OTHER) };
};

const sumModels = (buckets: Buckets, of: (m: string) => string): Record<string, ModelBucket> =>
  Object.values(buckets).flatMap((b) => Object.entries(b.m)).filter(([m]) => m !== SYNTHETIC).reduce<Record<string, ModelBucket>>((acc, [m, v]) => {
    const k = of(m);
    acc[k] = acc[k] ? mergeModel(acc[k]!, v) : v;
    return acc;
  }, {});

/** 5 分钟桶 → 窗口视图。buckets 须覆盖 [to - ms, to) 以及更早一个同长窗口 (算 prev); step 必须是 AGG_STEP 的整数倍。 */
export const buildView = (buckets: Buckets, win: WinName, to: number): StatsView => {
  const { ms, step } = WINDOWS[win];
  const n = Math.ceil(ms / step);
  const from = to - n * step;
  const idxOf = (b: string): number => Math.floor((Number(b) * AGG_STEP - from) / step);
  const inWin = Object.fromEntries(Object.entries(buckets).filter(([b]) => { const i = idxOf(b); return i >= 0 && i < n; }));
  const inPrev = Object.fromEntries(Object.entries(buckets).filter(([b]) => { const i = idxOf(b); return i >= -n && i < 0; }));
  const roll = modelRollup(inWin);
  // 单遍扫描 5 分钟桶, 落进 (模型, 窗口桶) 格子 —— 局部可变累加, 30d 窗口也只走一遍。
  const cells = Object.fromEntries(roll.names.map((m) => [m, Array.from({ length: n }, emptyModel)]));
  const pm = Array<number>(n).fill(0);
  const px = Array<number>(n).fill(0);
  const synthetic = Array<number>(n).fill(0);
  const dist: Record<string, number> = {};
  for (const [b, bk] of Object.entries(inWin)) {
    const i = idxOf(b);
    for (const [m, v] of Object.entries(bk.m)) {
      if (m === SYNTHETIC) { synthetic[i] = synthetic[i]! + v.n; continue; }
      const col = cells[roll.of(m)]!;
      col[i] = mergeModel(col[i]!, v);
    }
    pm[i] = pm[i]! + bk.pm;
    px[i] = Math.max(px[i]!, bk.px);
    for (const [k, v] of Object.entries(bk.pd)) dist[k] = (dist[k] ?? 0) + v;
  }
  const series = Object.fromEntries(roll.names.map((m) => {
    const bs = cells[m]!;
    return [m, {
      calls: bs.map((b) => b.n), in: bs.map((b) => b.i), out: bs.map((b) => b.o), cr: bs.map((b) => b.cr), cw: bs.map((b) => b.cw),
      p50: bs.map((b) => round(histQuantile(b.dh, 0.5, DUR_SPEC))), p90: bs.map((b) => round(histQuantile(b.dh, 0.9, DUR_SPEC))),
      tps50: bs.map((b) => round(histQuantile(b.th, 0.5, TPS_SPEC), 1)), tps10: bs.map((b) => round(histQuantile(b.th, 0.1, TPS_SPEC), 1)),
    } satisfies ModelSeries];
  }));
  const totalsMap = (bs: Buckets): Record<string, ModelTotals> => Object.fromEntries(Object.entries(sumModels(bs, roll.of)).filter(([k]) => k !== SYNTHETIC).map(([k, v]) => [k, totalsOf(v)]));
  return {
    ok: true, win, from, to, step, n,
    models: roll.names, series, totals: totalsMap(inWin), prev: totalsMap(inPrev), synthetic,
    par: { avg: pm.map((v) => Math.round((v / step) * 100) / 100), max: px, dist },
  };
};
