// 统计事件日志的盘上形态与读口 (纯核心在 shared/stats.ts)。
//   <stateDir>/stats/YYYY-MM-DD.jsonl      实时追加 (UTC 日, 按事件结束时刻分文件), 不 fsync, 写失败只丢一行
//   <stateDir>/stats/YYYY-MM-DD.bf.jsonl   回填脚本整份重写 (与实时分开, 重跑不会和 daemon 的追加抢同一个文件)
//   <stateDir>/stats/YYYY-MM-DD.agg.json   过去的日子的 5 分钟桶 (不可变, 带源文件签名; 原始日文件过期删除后它是唯一留存)
// 读出来时 jsonl 与 bf.jsonl 一并去重 (c 按 message.id, t 按 (s,e)), 所以回填与实时撞到同一条不会算两遍。
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expandHome } from "./paths.js";
import { DAY_MS, PAR_STEP, WINDOWS, buildLanes, buildParCoarse, buildParFine, buildView, dedupeRows, foldRows, mergeBuckets, parBucketOk, parseStatLines, rowTime, type Buckets, type LanesView, type ParBucket, type ParView, type StatRow, type StatsView, type WinName } from "./stats.js";

// stateDir 常是 "~/.wezard/state" 原文: 不展开会在 daemon 的 cwd 下建出字面 "~" 目录, 实时行全写丢。
export const statsDirOf = (stateDir: string): string => join(expandHome(stateDir), "stats");

/** 原始日文件留多少天; 更早的只剩 .agg.json。 */
export const RAW_KEEP_DAYS = 30;

const pad = (n: number): string => String(n).padStart(2, "0");
export const dayOf = (ms: number): string => { const d = new Date(ms); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; };
export const dayStart = (day: string): number => Date.parse(day + "T00:00:00Z");
const DAY_RE = /^(\d{4}-\d{2}-\d{2})\.(jsonl|bf\.jsonl|agg\.json)$/;

const known = new Set<string>();
/** 追加一行; 目录第一次用才 mkdir。失败返回 false, 调用方只记 warn —— 统计丢一行不该影响任何别的事。 */
export const appendStat = (dir: string, row: StatRow): boolean => {
  try {
    if (!known.has(dir)) { mkdirSync(dir, { recursive: true }); known.add(dir); }
    appendFileSync(join(dir, dayOf(rowTime(row)) + ".jsonl"), JSON.stringify(row) + "\n");
    return true;
  } catch { return false; }
};

const rawFiles = (dir: string, day: string): string[] => [join(dir, day + ".jsonl"), join(dir, day + ".bf.jsonl")].filter((f) => existsSync(f));

/** 源文件签名 (大小 + mtime): 变了, agg 缓存就作废。没有源文件 = ""。 */
const sigOf = (dir: string, day: string): string =>
  rawFiles(dir, day).map((f) => { try { const s = statSync(f); return `${s.size}:${Math.floor(s.mtimeMs)}`; } catch { return "0"; } }).join("|");

export const readDayRows = (dir: string, day: string): StatRow[] =>
  rawFiles(dir, day).flatMap((f) => { try { return parseStatLines(readFileSync(f, "utf8")); } catch { return []; } });

interface AggFile { v: 2; sig: string; b: Buckets }

const readAgg = (dir: string, day: string): AggFile | undefined => {
  try {
    const j = JSON.parse(readFileSync(join(dir, day + ".agg.json"), "utf8")) as AggFile;
    return j && j.v === 2 && j.b && typeof j.b === "object" ? j : undefined;
  } catch { return undefined; }
};

/** 一天的 5 分钟桶。过去的日子读 / 写 .agg.json (签名对得上才信); 今天现算。 */
export const dayBuckets = (dir: string, day: string, now: number): Buckets => {
  const lo = dayStart(day);
  const hi = lo + DAY_MS;
  const sig = sigOf(dir, day);
  const past = hi <= now;
  const cached = past ? readAgg(dir, day) : undefined;
  // 原始文件已按保留期删掉 (sig === ""): agg 是唯一的留存, 照单全收。
  if (cached && (cached.sig === sig || sig === "")) return cached.b;
  if (sig === "") return {};
  const b = foldRows(readDayRows(dir, day), lo, hi);
  if (past) {
    try {
      const tmp = join(dir, `${day}.agg.json.${process.pid}.tmp`);
      writeFileSync(tmp, JSON.stringify({ v: 2, sig, b } satisfies AggFile));
      renameSync(tmp, join(dir, day + ".agg.json"));
    } catch { /* 下次再算 */ }
  }
  return b;
};

/** 删掉过了保留期的原始日文件 (先确保 agg 已落盘); 返回删了几个文件。 */
export const pruneStats = (dir: string, now: number, keepDays = RAW_KEEP_DAYS): number => {
  let names: string[];
  try { names = readdirSync(dir); } catch { return 0; }
  const cutDay = dayOf(now - keepDays * DAY_MS);
  const stale = names.flatMap((n) => { const m = DAY_RE.exec(n); return m && m[2] !== "agg.json" && m[1]! < cutDay ? [{ day: m[1]!, file: n }] : []; });
  return stale.reduce((n, { day, file }) => {
    dayBuckets(dir, day, now); // 保证 agg 在
    if (!existsSync(join(dir, day + ".agg.json"))) return n;
    try { unlinkSync(join(dir, file)); return n + 1; } catch { return n; }
  }, 0);
};

/** 数据覆盖的起止日 (原始 + agg)。没有 = undefined。 */
export const coverage = (dir: string): { from: string; to: string; days: number } | undefined => {
  try {
    const days = [...new Set(readdirSync(dir).flatMap((n) => { const m = DAY_RE.exec(n); return m ? [m[1]!] : []; }))].sort();
    return days.length ? { from: days[0]!, to: days.at(-1)!, days: days.length } : undefined;
  } catch { return undefined; }
};

/** 统计的读口: daemon 读自己的 stats 目录, 同机 svr 读 svr.statsDir (归属判定与 RoomReader 同一套 serves)。 */
export interface StatsReader {
  read: (win: WinName, until?: number) => StatsView;
  /** 泳道 (只给 6h / 24h): 窗口内的原始轮区间 / 采样 / 停滞事件拼出来的, 不走 agg。 */
  lanes?: (win: WinName, until?: number) => LanesView | undefined;
  /** 并行 wizard 图的另一把桶宽 (bucket 不合 win 的跨度 / 读不了 = undefined)。 */
  parallel?: (win: WinName, bucket: ParBucket, until?: number) => ParView | undefined;
  ready?: () => boolean;
  serves?: (src: string | undefined) => boolean;
}

const VIEW_TTL_MS = 30_000;

export const createStatsReader = (dir: string, opts: { serves?: StatsReader["serves"]; now?: () => number } = {}): StatsReader => {
  const clock = opts.now ?? Date.now;
  const cache = new Map<string, { at: number; sig: string; view: StatsView }>();
  const lanesCache = new Map<string, { at: number; sig: string; view: LanesView }>();
  const parCache = new Map<string, { at: number; sig: string; view: ParView }>();
  const daysOf = (from: number, to: number): string[] => {
    const out: string[] = [];
    for (let t = dayStart(dayOf(from)); t <= dayStart(dayOf(to - 1)); t += DAY_MS) out.push(dayOf(t));
    return out;
  };
  const toOf = (win: WinName, until: number | undefined, now: number): number => {
    const { step } = WINDOWS[win];
    // 窗口右端对齐到步长: 同一窗口内重复请求落在同一组桶上, 图不会随秒数抖。
    return Math.ceil(Math.min(until ?? now, now + step) / step) * step;
  };
  return {
    serves: opts.serves,
    lanes: (win, until) => {
      if (win !== "6h" && win !== "24h") return undefined;
      const now = clock();
      const to = toOf(win, until, now);
      const from = to - WINDOWS[win].ms;
      const days = [dayOf(from), dayOf(to - 1)].filter((d, i, a) => a.indexOf(d) === i);
      const sig = days.map((d) => sigOf(dir, d)).join(";");
      const hit = lanesCache.get(win + "|" + to);
      if (hit && hit.sig === sig && now - hit.at < VIEW_TTL_MS) return hit.view;
      const rows = dedupeRows(days.flatMap((d) => readDayRows(dir, d)).filter((r) => rowTime(r) >= from - DAY_MS && rowTime(r) < to + DAY_MS));
      const view = buildLanes(rows, from, to);
      lanesCache.set(win + "|" + to, { at: now, sig, view });
      if (lanesCache.size > 8) lanesCache.delete(lanesCache.keys().next().value!);
      return view;
    },
    parallel: (win, bucket, until) => {
      if (!parBucketOk(bucket, win)) return undefined;
      const now = clock();
      const step = PAR_STEP[bucket];
      const { ms } = WINDOWS[win];
      // 右端对齐到桶宽; 桶宽 ≥ 5 分钟时多留一格: 对齐后最左一格可能只有一部分落在窗口内, 不多留就把窗口头上的数据削掉了。
      const to = Math.ceil(Math.min(until ?? now, now + step) / step) * step;
      const n = Math.ceil(ms / step) + (step >= 5 * 60_000 ? 1 : 0);
      const from = to - n * step;
      const days = daysOf(from, to);
      const sig = days.map((d) => sigOf(dir, d)).join(";");
      const key = `${win}|${bucket}|${to}`;
      const hit = parCache.get(key);
      if (hit && hit.sig === sig && now - hit.at < VIEW_TTL_MS) return hit.view;
      const view = step >= 5 * 60_000
        ? buildParCoarse(days.reduce<Buckets>((acc, d) => mergeBuckets(acc, dayBuckets(dir, d, now)), {}), bucket, from, to, now)
        : buildParFine(dedupeRows(days.flatMap((d) => readDayRows(dir, d)).filter((r) => rowTime(r) >= from - DAY_MS && rowTime(r) < to + DAY_MS)), bucket, from, to, now);
      parCache.set(key, { at: now, sig, view });
      if (parCache.size > 16) parCache.delete(parCache.keys().next().value!);
      return view;
    },
    read: (win, until) => {
      const now = clock();
      const { ms } = WINDOWS[win];
      const to = toOf(win, until, now);
      const first = dayOf(to - 2 * ms);
      const lastDay = dayOf(to - 1);
      const days: string[] = [];
      for (let t = dayStart(first); t <= dayStart(lastDay); t += DAY_MS) days.push(dayOf(t));
      const key = `${win}|${to}`;
      const sig = days.map((d) => sigOf(dir, d)).join(";");
      const hit = cache.get(key);
      if (hit && hit.sig === sig && now - hit.at < VIEW_TTL_MS) return hit.view;
      const buckets = days.reduce<Buckets>((acc, d) => mergeBuckets(acc, dayBuckets(dir, d, now)), {});
      const view = buildView(buckets, win, to);
      cache.set(key, { at: now, sig, view });
      if (cache.size > 16) cache.delete(cache.keys().next().value!);
      return view;
    },
  };
};
