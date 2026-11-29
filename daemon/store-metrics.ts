// store 规模计数 (/status) 与趋势行 (<stateDir>/metrics.jsonl)。
// 目的: 之后每一项性能优化都有数可对, 退化 (RSS 缓涨、账本变大、pane 堆积) 在一周内被看见, 不靠人追问。
// 这里全是廉价的只读计数: 目录 stat、文件大小、/proc 里数 fd; tmux 只由后台任务异步取 (见 PaneCensus),
// /status 读缓存, 绝不在请求里同步 spawn tmux。
import { appendFileSync, readdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

export const fileBytes = (path: string): number | null => {
  try { return statSync(path).size; } catch { return null; }
};

/** 目录下某后缀文件的个数与字节数 (目录不在 = 0)。 */
export const dirTally = (dir: string, suffix: string): { files: number; bytes: number } => {
  try {
    return readdirSync(dir).filter((f) => f.endsWith(suffix)).reduce(
      (t, f) => ({ files: t.files + 1, bytes: t.bytes + (fileBytes(join(dir, f)) ?? 0) }),
      { files: 0, bytes: 0 },
    );
  } catch { return { files: 0, bytes: 0 }; }
};

/** 本进程打开的 fd 数: Linux 读 /proc/self/fd, macOS 读 /dev/fd; 读不到 = undefined。减 1 是扣掉 readdir 自己那个。 */
export const fdCount = (): number | undefined => {
  for (const d of ["/proc/self/fd", "/dev/fd"]) {
    try { return Math.max(0, readdirSync(d).length - 1); } catch { /* 下一个 */ }
  }
  return undefined;
};

export const rssMb = (): number => Math.round(process.memoryUsage().rss / 1048576);

// ── tmux pane 普查: 后台异步取, /status 读缓存 ─────────────────────────

export interface PaneCensus { at: number; total: number; cli: number }

const SHELL_RE = /^-?(zsh|bash|sh|fish|dash|ksh|tcsh|csh)$/;

/** `tmux list-panes -a -F '#{pane_current_command}'` 的 stdout → 总数与「前台不是 shell」的数 (= 里面跑着 agent CLI)。 */
export const parsePaneCensus = (stdout: string, at: number): PaneCensus => {
  const cmds = stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  return { at, total: cmds.length, cli: cmds.filter((c) => !SHELL_RE.test(c)).length };
};

export interface PaneCensusSource {
  get: () => PaneCensus | undefined;
  refresh: () => Promise<void>;
}

/** run 失败 (tmux 没起 / 超时) 就保留上一份读数, 不把它写成 0。 */
export const createPaneCensus = (
  run: () => Promise<{ ok: boolean; stdout: string }>,
  now: () => number = Date.now,
): PaneCensusSource => {
  let last: PaneCensus | undefined;
  return {
    get: () => last,
    refresh: async () => {
      try {
        const r = await run();
        if (r.ok) last = parsePaneCensus(r.stdout, now());
      } catch { /* 保留上一份 */ }
    },
  };
};

// ── store 规模 ─────────────────────────────────────────────────────────

export interface StoreSizesDeps {
  roomsDir: string;
  /** 已归档 room 的索引行 (只要 gz 字节数)。 */
  archived: () => Iterable<{ gzSize: number }>;
  /** wizard 身份数。 */
  wizards: () => number;
  /** 其他要报字节数的文件: 名 → 路径。 */
  files: Readonly<Record<string, string>>;
}

export interface StoreSizes {
  rooms: { files: number; bytes: number; archived: number; archivedGzBytes: number };
  wizards: number;
  fileBytes: Record<string, number | null>;
}

export const storeSizes = (d: StoreSizesDeps): StoreSizes => {
  const t = dirTally(d.roomsDir, ".jsonl");
  const arc = [...d.archived()];
  return {
    rooms: { ...t, archived: arc.length, archivedGzBytes: arc.reduce((n, e) => n + (e.gzSize || 0), 0) },
    wizards: d.wizards(),
    fileBytes: Object.fromEntries(Object.entries(d.files).map(([k, p]) => [k, fileBytes(p)])),
  };
};

/** 带 TTL 的记忆: /status 被人 / 脚本轮询时, 300 个 stat 不必每次都跑。 */
export const memo = <T>(ttlMs: number, f: () => T, now: () => number = Date.now): (() => T) => {
  let hit: { at: number; v: T } | undefined;
  return () => (hit && now() - hit.at < ttlMs ? hit.v : (hit = { at: now(), v: f() }).v);
};

// ── 趋势行 ─────────────────────────────────────────────────────────────

/** 追加一行 jsonl; 超过 maxBytes 先把当前文件轮转成 <path>.1 (覆盖旧的 .1, 只留 1 份) 再写。写失败只返回错误, 不抛。 */
export const appendJsonlRotating = (path: string, line: unknown, maxBytes = 5 * 1048576): { rotated: boolean; error?: string } => {
  try {
    const size = fileBytes(path);
    const rotated = size !== null && size >= maxBytes;
    if (rotated) renameSync(path, path + ".1");
    appendFileSync(path, JSON.stringify(line) + "\n");
    return { rotated };
  } catch (e) { return { rotated: false, error: e instanceof Error ? e.message : String(e) }; }
};

export interface MetricsDeps {
  file: string;
  loopLag: { takePeak: () => { p99: number; max: number } };
  sizes: () => StoreSizes;
  census: PaneCensusSource;
  latency: { p50: (tool: string, windowMs: number, now?: number) => number | undefined; count: (tool: string, windowMs: number, now?: number) => number };
  bg: { recent: (sinceMs: number) => Array<{ name: string; count: number; maxMs: number; maxSyncMs: number }> };
  /** 趋势行的采样间隔 (ms), 缺省 5 分钟。 */
  everyMs?: number;
  maxBytes?: number;
  warn?: (fields: Record<string, unknown>, msg: string) => void;
  now?: () => number;
}

/** 工具延迟看多长一段: 比采样间隔长, 慢工具 (delegate) 一个 5 分钟窗里可能一个样本都没有。 */
const LATENCY_WINDOW_MS = 30 * 60_000;
const TREND_TOOLS = ["wizard_roster", "delegate"] as const;

/** 一行趋势 (纯数据, 取走 loop-lag 峰值有副作用 —— 每行一次)。 */
export const metricsLine = (d: MetricsDeps, now: number): Record<string, unknown> => {
  const sizes = d.sizes();
  const pane = d.census.get();
  const peak = d.loopLag.takePeak();
  const everyMs = d.everyMs ?? 300_000;
  return {
    at: new Date(now).toISOString(),
    ts: now,
    rssMb: rssMb(),
    fd: fdCount() ?? null,
    panes: pane ? { total: pane.total, cli: pane.cli } : null,
    loopLagMs: { p99: peak.p99, max: peak.max },
    rooms: sizes.rooms,
    wizards: sizes.wizards,
    fileBytes: sizes.fileBytes,
    toolP50Ms: Object.fromEntries(TREND_TOOLS.map((t) => [t, { p50: d.latency.p50(t, LATENCY_WINDOW_MS, now) ?? null, n: d.latency.count(t, LATENCY_WINDOW_MS, now) }])),
    // 这一段里最慢的三个后台任务 (按最大同步耗时): 趋势里直接看到谁在变慢。
    slowTasks: d.bg.recent(everyMs).slice(0, 3).map((s) => ({ name: s.name, n: s.count, maxMs: s.maxMs, maxSyncMs: s.maxSyncMs })),
  };
};

/** 起趋势采样: 先刷一次 pane 普查再写第一行 (firstMs 后), 之后每 everyMs 一行。返回停止函数。 */
export const startMetricsSampler = (d: MetricsDeps, firstMs = 10_000): (() => void) => {
  const now = d.now ?? Date.now;
  const tick = async (): Promise<void> => {
    await d.census.refresh();
    const r = appendJsonlRotating(d.file, metricsLine(d, now()), d.maxBytes);
    if (r.error) d.warn?.({ err: r.error, file: d.file }, "metrics.jsonl 写不进去 (下一轮再试)");
  };
  const first = setTimeout(() => void tick(), firstMs);
  const timer = setInterval(() => void tick(), d.everyMs ?? 300_000);
  first.unref(); timer.unref();
  return () => { clearTimeout(first); clearInterval(timer); };
};
