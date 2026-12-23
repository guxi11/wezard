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
  /** sessionId 前 8 位: 并行数按「不同会话数」去重的键 (同一会话重叠的轮只算 1); 老行没有 = 每行自成一键 (旧口径)。 */
  x?: string;
}

/** 60s 状态采样 (P3): 每个 wizard 此刻落在哪一类。ow = 没在跑、没停在审批卡、名下却有开着的 duty (「欠账闲着」);
 *  wh = 同样闲着且名下有账, 但球在人手里 (need 开在人名下且没回) —— 这一类是「等人」, 不是「欠活」,
 *  泳道不再把它染成红底 (老行没有 wh / whT)。 */
export interface SampleRow {
  k: "s";
  t: number;
  wk: number; pk: number; id: number; cd: number; ow: number; wh?: number;
  /** 欠账闲着的 / 等人回话的 / 停在审批卡上的 wizard target (泳道画红 / 蓝 / 橙底; 通常很短)。 */
  owT?: string[]; whT?: string[]; pkT?: string[];
  /** MemAvailable / swap 已用, MB。 */
  mem?: number; sw?: number;
}

export type EventName = "overdue-remind" | "overdue-group" | "undelivered" | "pane-revive" | "wake";
export const EVENT_NAMES: readonly EventName[] = ["overdue-remind", "overdue-group", "undelivered", "pane-revive", "wake"];
/** 账本里的停滞事件; wake = 一次叫醒投成功, ms = 从那一行落账到贴进输入框 (确认) 的耗时。 */
export interface EventRow { k: "r"; t: number; e: EventName; w?: string; room?: string; ms?: number }

export type StatRow = CallRow | TurnRow | SampleRow | EventRow;

export const isStatRow = (v: unknown): v is StatRow => {
  if (!v || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  if (r.k === "c") return typeof r.t === "number" && typeof r.id === "string" && typeof r.m === "string" && typeof r.o === "number";
  if (r.k === "t") return typeof r.s === "number" && typeof r.e === "number" && r.e >= r.s;
  if (r.k === "s") return typeof r.t === "number" && typeof r.wk === "number";
  if (r.k === "r") return typeof r.t === "number" && typeof r.e === "string" && (EVENT_NAMES as readonly string[]).includes(r.e);
  return false;
};

/** 一行事件的「发生时刻」: 调用 / 采样 / 停滞事件取 t, 轮取结束 e (按结束时刻分日文件)。 */
export const rowTime = (r: StatRow): number => (r.k === "t" ? r.e : r.t);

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
    const key = r.k === "c" ? "c" + r.id : r.k === "t" ? `t${r.s}|${r.e}|${r.x ?? ""}` : r.k === "s" ? `s${r.t}` : `r${r.t}|${r.e}|${r.w ?? ""}|${r.room ?? ""}`;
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
/** 参与 tok/s 的最小输出: 短调用的耗时全由排队 + 首字主导, 除出来的速率被压得没有意义, 只让输出 ≥300 tok 的调用进 tok/s 直方图。 */
export const TPS_MIN_OUT = 300;
export const SYNTHETIC = "<synthetic>";

export interface ModelBucket {
  n: number; i: number; o: number; cr: number; cw: number;
  /** 耗时直方图 / tok/s 直方图。 */
  dh: Hist; th: Hist;
}
/** 状态采样的桶内累加 (除以 n 得平均); mem 另有自己的计数, 因为不是每行都带。 */
export interface SampleBucket { n: number; wk: number; pk: number; id: number; cd: number; ow: number; wh: number; mem: number; memN: number }
export interface Bucket {
  m: Record<string, ModelBucket>;
  /** 状态采样 / 停滞事件计数 / 叫醒延迟直方图 (P3; 老桶没有)。 */
  sm?: SampleBucket;
  ev?: Record<string, number>;
  wh?: Hist;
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

/** 轮区间扫描线: [lo,hi) 内每个 5 分钟桶的 积分 / 峰值 / 并行数持续时间。
 *  并行数 = 此刻有轮在跑的**不同会话数**: 键 = 轮的 x (sessionId 前 8 位), 同键重叠只算 1; 没有 x 的老行每行自成一键 (旧口径, 不报错)。 */
const sweepTurns = (turns: readonly TurnRow[], lo: number, hi: number, bucketMs: number = AGG_STEP): Buckets => {
  const clipped = turns.map((t, i) => ({ s: Math.max(t.s, lo), e: Math.min(t.e, hi), key: t.x ?? `#${i}` })).filter((t) => t.e > t.s);
  const events = clipped.flatMap((t) => [{ at: t.s, d: 1, key: t.key }, { at: t.e, d: -1, key: t.key }]).sort((a, b) => a.at - b.at || a.d - b.d);
  const out: Buckets = {};
  const open = new Map<string, number>();
  let at = lo;
  const span = (from: number, to: number, c: number): void => {
    if (c <= 0 || to <= from) return;
    for (let b = Math.floor(from / bucketMs); b * bucketMs < to; b++) {
      const ms = Math.min(to, (b + 1) * bucketMs) - Math.max(from, b * bucketMs);
      const bk = out[String(b)] ?? emptyBucket();
      const dk = String(Math.min(c, 9));
      out[String(b)] = { ...bk, pm: bk.pm + c * ms, px: Math.max(bk.px, c), pd: { ...bk.pd, [dk]: (bk.pd[dk] ?? 0) + ms } };
    }
  };
  for (const ev of events) {
    span(at, ev.at, open.size);
    const n = (open.get(ev.key) ?? 0) + ev.d;
    if (n > 0) open.set(ev.key, n); else open.delete(ev.key);
    at = ev.at;
  }
  return out;
};

const addSample = (b: Buckets, r: SampleRow): Buckets => {
  const k = keyOf(r.t, AGG_STEP);
  const bk = b[k] ?? emptyBucket();
  const sm = bk.sm ?? { n: 0, wk: 0, pk: 0, id: 0, cd: 0, ow: 0, wh: 0, mem: 0, memN: 0 };
  bk.sm = { n: sm.n + 1, wk: sm.wk + r.wk, pk: sm.pk + r.pk, id: sm.id + r.id, cd: sm.cd + r.cd, ow: sm.ow + r.ow, wh: (sm.wh ?? 0) + (r.wh ?? 0), mem: sm.mem + (r.mem ?? 0), memN: sm.memN + (r.mem !== undefined ? 1 : 0) };
  b[k] = bk;
  return b;
};
const addEvent = (b: Buckets, r: EventRow): Buckets => {
  const k = keyOf(r.t, AGG_STEP);
  const bk = b[k] ?? emptyBucket();
  bk.ev = { ...bk.ev, [r.e]: (bk.ev?.[r.e] ?? 0) + 1 };
  if (r.e === "wake" && r.ms !== undefined && r.ms >= 0) bk.wh = histAdd(bk.wh ?? {}, Math.max(r.ms, 1), DUR_SPEC);
  b[k] = bk;
  return b;
};

const mergeSample = (a: SampleBucket | undefined, b: SampleBucket | undefined): SampleBucket | undefined =>
  !a ? b : !b ? a : { n: a.n + b.n, wk: a.wk + b.wk, pk: a.pk + b.pk, id: a.id + b.id, cd: a.cd + b.cd, ow: a.ow + b.ow, wh: (a.wh ?? 0) + (b.wh ?? 0), mem: a.mem + b.mem, memN: a.memN + b.memN };
const mergeEv = (a: Record<string, number> | undefined, b: Record<string, number> | undefined): Record<string, number> | undefined => {
  if (!a || !b) return a ?? b;
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = (out[k] ?? 0) + v;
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
  const sm = mergeSample(a.sm, b.sm), ev = mergeEv(a.ev, b.ev), wh = a.wh && b.wh ? histMerge(a.wh, b.wh) : a.wh ?? b.wh;
  return { m, pm: a.pm + b.pm, px: Math.max(a.px, b.px), pd, ...(sm ? { sm } : {}), ...(ev ? { ev } : {}), ...(wh ? { wh } : {}) };
};
export const mergeBuckets = (a: Buckets, b: Buckets): Buckets => {
  const out: Buckets = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = out[k] ? mergeBucket(out[k]!, v) : v;
  return out;
};

/** 老的实时轮行 (没有 x) 与回填的同一轮 (有 x) 会同时在盘上、起止时刻差几秒 → 并行被算两遍。
 *  没有 x 的行, 只要有带 x 的行盖住它一半以上, 就当它是那一轮的影子丢掉; 没有回填覆盖的老行照旧计。 */
const withoutShadowed = (turns: readonly TurnRow[]): TurnRow[] => {
  const keyed = turns.filter((t) => t.x);
  if (keyed.length === turns.length || !keyed.length) return [...turns];
  const covered = (t: TurnRow): boolean => keyed.some((k) => Math.min(k.e, t.e) - Math.max(k.s, t.s) >= (t.e - t.s) / 2);
  return turns.filter((t) => t.x || !covered(t));
};

/** 一天 (或任意一段) 的事件行 → 5 分钟桶。轮区间截到 [lo,hi) —— 跨午夜的轮在它结束的那天只算落在这天的部分。 */
export const foldRows = (rows: readonly StatRow[], lo: number, hi: number): Buckets => {
  const uniq = dedupeRows(rows);
  const calls = uniq.filter((r): r is CallRow => r.k === "c" && r.t >= lo && r.t < hi);
  const turns = withoutShadowed(uniq.filter((r): r is TurnRow => r.k === "t"));
  const samples = uniq.filter((r): r is SampleRow => r.k === "s" && r.t >= lo && r.t < hi);
  const events = uniq.filter((r): r is EventRow => r.k === "r" && r.t >= lo && r.t < hi);
  const base = events.reduce<Buckets>(addEvent, samples.reduce<Buckets>(addSample, calls.reduce<Buckets>(addCall, {})));
  return mergeBuckets(base, sweepTurns(turns, lo, hi));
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
  /** 并行 (= 同时有轮在跑的不同会话 / wizard 数): 时间加权平均与峰值 (每桶); 分布 = 各并行数持续的毫秒 (key "9" = ≥9)。 */
  par: { avg: number[]; max: number[]; dist: Record<string, number> };
  /** 状态采样 (P3): 每格各类 wizard 数的平均 (没有采样的格 = null; 采样行出现之前的历史整段为 null); mem = MemAvailable MB。 */
  states: { wk: (number | null)[]; pk: (number | null)[]; ow: (number | null)[]; wh: (number | null)[]; id: (number | null)[]; cd: (number | null)[]; mem: (number | null)[] };
  /** 停滞事件每格计数 (overdue-remind / overdue-group / undelivered / pane-revive / wake) 及合计。 */
  events: Record<string, number[]>;
  eventTotals: Record<string, number>;
  /** 叫醒延迟 (账本行落账 → 贴进输入框确认): 每格 p50 / p90 与整窗合计。 */
  wake: { p50: (number | null)[]; p90: (number | null)[]; total: { n: number; p50: number | null; p90: number | null } };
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
  const sms: (SampleBucket | undefined)[] = Array<SampleBucket | undefined>(n).fill(undefined);
  const evs: Record<string, number>[] = Array.from({ length: n }, () => ({}));
  const whs: Hist[] = Array.from({ length: n }, () => ({}));
  for (const [b, bk] of Object.entries(inWin)) {
    const i = idxOf(b);
    sms[i] = mergeSample(sms[i], bk.sm);
    if (bk.ev) evs[i] = mergeEv(evs[i], bk.ev)!;
    if (bk.wh) whs[i] = histMerge(whs[i]!, bk.wh);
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
  const avgOf = (f: (x: SampleBucket) => number, per: (x: SampleBucket) => number = (x) => x.n): (number | null)[] =>
    sms.map((x) => (x && per(x) > 0 ? Math.round((f(x) / per(x)) * 100) / 100 : null));
  const names = [...new Set([...Object.keys(evs.reduce((a, e) => ({ ...a, ...e }), {})), ...EVENT_NAMES])];
  const allWh = whs.reduce((a, h) => histMerge(a, h), {} as Hist);
  const totalsMap = (bs: Buckets): Record<string, ModelTotals> => Object.fromEntries(Object.entries(sumModels(bs, roll.of)).filter(([k]) => k !== SYNTHETIC).map(([k, v]) => [k, totalsOf(v)]));
  return {
    ok: true, win, from, to, step, n,
    models: roll.names, series, totals: totalsMap(inWin), prev: totalsMap(inPrev), synthetic,
    par: { avg: pm.map((v) => Math.round((v / step) * 100) / 100), max: px, dist },
    states: { wk: avgOf((x) => x.wk), pk: avgOf((x) => x.pk), ow: avgOf((x) => x.ow), wh: avgOf((x) => x.wh ?? 0), id: avgOf((x) => x.id), cd: avgOf((x) => x.cd), mem: avgOf((x) => x.mem, (x) => x.memN).map((v) => (v === null ? null : Math.round(v))) },
    events: Object.fromEntries(names.map((e) => [e, evs.map((x) => x[e] ?? 0)])),
    eventTotals: Object.fromEntries(names.map((e) => [e, evs.reduce((a, x) => a + (x[e] ?? 0), 0)])),
    wake: { p50: whs.map((h) => round(histQuantile(h, 0.5, DUR_SPEC))), p90: whs.map((h) => round(histQuantile(h, 0.9, DUR_SPEC))), total: { n: histCount(allWh), p50: round(histQuantile(allWh, 0.5, DUR_SPEC)), p90: round(histQuantile(allWh, 0.9, DUR_SPEC)) } },
  };
};

// ── 泳道 (P3): 一行一个 wizard, 轮画成段; 欠账闲着 / 停在审批卡的时间段 + 停滞事件标记 ─────────────
export interface Lane {
  w: string;
  /** [开始, 结束, 调用数]。 */
  turns: [number, number, number][];
  /** 名下有开着的 duty、却没在跑也没停在审批卡上的时段 / 停在审批卡上的时段 (按 60s 采样拼出, 精度 ±1 分钟)。 */
  owe: [number, number][];
  /** 名下有账、但球在人手里 (need 开在人名下且没回) 的时段 —— 「等人」, 不是「欠活」。老采样没有 = 空。 */
  wait: [number, number][];
  park: [number, number][];
  /** [时刻, 事件名, 叫醒延迟 ms?]: 叫醒只带超过阈值的。 */
  marks: [number, EventName, number?][];
}
export interface LanesView { from: number; to: number; sampled: boolean; lanes: Lane[] }

/** 慢叫醒的标记阈值: 贴进输入框前排了超过这么久才值得在泳道上打点。 */
export const SLOW_WAKE_MS = 60_000;
/** 采样节拍与「连续」容差: 两次采样相隔超过它 = 中间没采到 (daemon 停过), 不拼成一段。 */
export const SAMPLE_MS = 60_000;

const spansOf = (times: readonly number[]): [number, number][] =>
  [...times].sort((a, b) => a - b).reduce<[number, number][]>((acc, t) => {
    const last = acc.at(-1);
    if (last && t - last[1] <= SAMPLE_MS * 2) { last[1] = t + SAMPLE_MS; return acc; }
    return [...acc, [t, t + SAMPLE_MS]];
  }, []);

/** 窗口内最忙的 topN 个 wizard (按轮时长之和) 的泳道。rows 是窗口内的原始行 (已去重)。 */
export const buildLanes = (rows: readonly StatRow[], from: number, to: number, topN = 14): LanesView => {
  const turns = rows.filter((r): r is TurnRow => r.k === "t" && !!r.w && r.e > from && r.s < to);
  const samples = rows.filter((r): r is SampleRow => r.k === "s" && r.t >= from && r.t < to);
  // 快速叫醒不是停滞: 不打标记, 也不为它单开一行 (账本里几千次叫醒, 绝大多数是秒级)。
  const events = rows.filter((r): r is EventRow => r.k === "r" && !!r.w && r.t >= from && r.t < to && (r.e !== "wake" || (r.ms ?? 0) >= SLOW_WAKE_MS));
  const busy = turns.reduce<Map<string, number>>((m, t) => m.set(t.w!, (m.get(t.w!) ?? 0) + Math.min(t.e, to) - Math.max(t.s, from)), new Map());
  // 欠账 / 等人 / 审批的 wizard 即使这段时间没跑过轮也要有一行 —— 那正是「停下来」。
  samples.forEach((x) => [...(x.owT ?? []), ...(x.whT ?? []), ...(x.pkT ?? [])].forEach((w) => { if (!busy.has(w)) busy.set(w, 0); }));
  events.forEach((e) => { if (!busy.has(e.w!)) busy.set(e.w!, 0); });
  // 排名只看「欠活 + 停卡」: 等人不是它的错, 不该把一条只是等回话的泳道顶上来。
  const stallOf = (w: string): number => samples.filter((x) => x.owT?.includes(w) || x.pkT?.includes(w)).length;
  const ranked = [...busy].sort((a, b) => (b[1] + stallOf(b[0]) * SAMPLE_MS) - (a[1] + stallOf(a[0]) * SAMPLE_MS)).slice(0, topN).map(([w]) => w);
  return {
    from, to, sampled: samples.length > 0,
    lanes: ranked.map((w) => ({
      w,
      turns: turns.filter((t) => t.w === w).map((t): [number, number, number] => [Math.max(t.s, from), Math.min(t.e, to), t.n ?? 0]).sort((a, b) => a[0] - b[0]),
      owe: spansOf(samples.filter((x) => x.owT?.includes(w)).map((x) => x.t)),
      wait: spansOf(samples.filter((x) => x.whT?.includes(w)).map((x) => x.t)),
      park: spansOf(samples.filter((x) => x.pkT?.includes(w)).map((x) => x.t)),
      marks: events.filter((e) => e.w === w).map((e): [number, EventName, number?] => (e.ms !== undefined ? [e.t, e.e, e.ms] : [e.t, e.e])).sort((a, b) => a[0] - b[0]),
    })),
  };
};

// ── 并行 wizard 图的桶宽 (可选): 与 5 分钟聚合桶同口径, 只是换一把尺 ─────────────────────
export type ParBucket = "live" | "1m" | "30m" | "1h" | "3h" | "6h" | "24h";
/** 实时 = 15s 一格 (轮区间扫描线的精度; 状态采样每 60s 一次, 格内取最近一次采样); 其余按名。 */
export const PAR_STEP: Record<ParBucket, number> = { live: 15_000, "1m": 60_000, "30m": 30 * 60_000, "1h": 3600_000, "3h": 3 * 3600_000, "6h": 6 * 3600_000, "24h": DAY_MS };
export const PAR_BUCKETS: readonly ParBucket[] = ["live", "1m", "30m", "1h", "3h", "6h", "24h"];
export const isParBucket = (v: string): v is ParBucket => Object.hasOwn(PAR_STEP, v);
/** 桶宽不得大于所选窗口的跨度; 细于 5 分钟的两档要读原始行 (与泳道同一条路, 只给 6h / 24h), 实时再收窄到 6h (24h × 15s = 5760 格画不下)。 */
export const parBucketOk = (b: ParBucket, win: WinName): boolean =>
  PAR_STEP[b] <= WINDOWS[win].ms && (PAR_STEP[b] >= AGG_STEP || ((win === "6h" || win === "24h") && (b !== "live" || win === "6h")));

export interface ParView {
  bucket: ParBucket;
  from: number; to: number; step: number; n: number;
  /** 每格: 同时在跑的 wizard 数的时间加权平均 / 峰值; 分布 = 各并行数持续的毫秒 (key "9" = ≥9)。 */
  avg: number[]; max: number[]; dist: Record<string, number>;
  states: { wk: (number | null)[]; pk: (number | null)[]; ow: (number | null)[]; wh: (number | null)[]; mem: (number | null)[] };
}

const r2 = (v: number): number => Math.round(v * 100) / 100;
/** 格 i 里「已经过去的」毫秒数: 最后一格只走了一部分, 不能拿整格去除 (否则平均被稀释)。 */
const elapsedOf = (from: number, step: number, now: number, i: number): number => Math.max(1, Math.min(step, now - (from + i * step)));

/** 5 分钟聚合桶 → 任意 (5 分钟整数倍) 桶宽的并行视图。 */
export const buildParCoarse = (buckets: Buckets, bucket: ParBucket, from: number, to: number, now: number): ParView => {
  const step = PAR_STEP[bucket];
  const n = Math.max(1, Math.round((to - from) / step));
  const pm = Array<number>(n).fill(0), px = Array<number>(n).fill(0);
  const sms: (SampleBucket | undefined)[] = Array<SampleBucket | undefined>(n).fill(undefined);
  const dist: Record<string, number> = {};
  for (const [b, bk] of Object.entries(buckets)) {
    const i = Math.floor((Number(b) * AGG_STEP - from) / step);
    if (i < 0 || i >= n) continue;
    pm[i] = pm[i]! + bk.pm;
    px[i] = Math.max(px[i]!, bk.px);
    sms[i] = mergeSample(sms[i], bk.sm);
    for (const [k, v] of Object.entries(bk.pd)) dist[k] = (dist[k] ?? 0) + v;
  }
  const avgOf = (f: (x: SampleBucket) => number, per: (x: SampleBucket) => number = (x) => x.n): (number | null)[] =>
    sms.map((x) => (x && per(x) > 0 ? r2(f(x) / per(x)) : null));
  return {
    bucket, from, to, step, n,
    avg: pm.map((v, i) => r2(v / elapsedOf(from, step, now, i))), max: px, dist,
    states: { wk: avgOf((x) => x.wk), pk: avgOf((x) => x.pk), ow: avgOf((x) => x.ow), wh: avgOf((x) => x.wh ?? 0), mem: avgOf((x) => x.mem, (x) => x.memN).map((v) => (v === null ? null : Math.round(v))) },
  };
};

/** 原始行 → 细桶 (实时 15s / 1 分) 的并行视图。并行数直接用轮区间扫描线; 状态格: 1 分起取格内采样的平均, 比采样节拍还细时取最近一次采样 (两个节拍内有效)。
 *  rows 已去重。 */
export const buildParFine = (rows: readonly StatRow[], bucket: ParBucket, from: number, to: number, now: number): ParView => {
  const step = PAR_STEP[bucket];
  const n = Math.max(1, Math.round((to - from) / step));
  const sw = sweepTurns(withoutShadowed(rows.filter((r): r is TurnRow => r.k === "t")), from, to, step);
  const at = (i: number): Bucket | undefined => sw[String(Math.floor(from / step) + i)];
  const samples = rows.filter((r): r is SampleRow => r.k === "s" && r.t >= from - 2 * SAMPLE_MS && r.t < to).sort((a, b) => a.t - b.t);
  const stateOf = (i: number): SampleRow[] => {
    const lo = from + i * step, hi = lo + step;
    const inside = samples.filter((x) => x.t >= lo && x.t < hi);
    if (step >= SAMPLE_MS) return inside;
    const prior = samples.filter((x) => x.t < hi && x.t > lo - 2 * SAMPLE_MS).slice(-1);
    return prior;
  };
  const cells = Array.from({ length: n }, (_, i) => stateOf(i));
  const mean = (f: (x: SampleRow) => number | undefined): (number | null)[] =>
    cells.map((c) => { const v = c.flatMap((x) => { const y = f(x); return y === undefined ? [] : [y]; }); return v.length ? r2(v.reduce((a, b) => a + b, 0) / v.length) : null; });
  const dist: Record<string, number> = {};
  for (let i = 0; i < n; i++) for (const [k, v] of Object.entries(at(i)?.pd ?? {})) dist[k] = (dist[k] ?? 0) + v;
  return {
    bucket, from, to, step, n,
    avg: Array.from({ length: n }, (_, i) => r2((at(i)?.pm ?? 0) / elapsedOf(from, step, now, i))),
    max: Array.from({ length: n }, (_, i) => at(i)?.px ?? 0), dist,
    states: { wk: mean((x) => x.wk), pk: mean((x) => x.pk), ow: mean((x) => x.ow), wh: mean((x) => x.wh ?? 0), mem: mean((x) => x.mem).map((v) => (v === null ? null : Math.round(v))) },
  };
};
