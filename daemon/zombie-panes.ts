// 僵尸 pane 回收: earlyoom 杀掉 claude 之后, pane 里只剩一个光秃秃的 bash 空壳, 没有任何
// 绑定认领它 (会话早已在别的 pane 里 `--resume` 重生了)。每个空壳常驻约 2MB、每 3s 的
// `list-panes -a` 还要多扫一行, 而且 `maxPanes` 只管「活着的会话 pane」, 它们永远没人收
// (docs/evolve 性能审视 §1.15: 本机 68 个 pane 里 56 个是这种壳)。
//
// **宁漏勿错杀**: 判据是一串「且」, 任何一条拿不准就不动 (见 `skipReason`) ——
//   · 在主 tmux session 里 (暖 shell 池 / 备用 CLI 住在 `<prefix>-warm`, 用户自己的 session 一概不碰);
//   · 带 `@corps_managed` (旧代 `@agentteam_managed` / `@wezard_managed`) (我们自己起的 pane; 用户手开的 pane 没有这个标记);
//   · 前台是 shell 且 pane 进程**没有任何子进程** (没有 agent CLI, 也没有 vim / tail / 后台任务);
//   · 窗口里只有这一个 pane、没有人 attach 着看;
//   · 窗口 `window_activity` 已空闲 ≥ idleMin (默认 6h; 刚起的 pane 在 spawn 的几秒里也是裸 bash,
//     这一条把它挡在外面; 活动时间读不出 = 不收);
//   · **没有任何绑定认领它**: 持久绑定 / 活 attach 里的 pane id、shell pid、CLI pid 都对不上。
//     窗口名**不算**认领 (同一个 wizard 每次重生都换新 pane、窗口名不变, 旧壳正是靠这点区别于现役 pane),
//     但绑定里记着这块 pane 的 shell pid 的, 一律保护 —— 那是「CLI 死了、绑定还指着它」的现役空壳。
// 再加两道闸: 连续两拍都是候选 (同 pid、活动时间没动) 才动手; 动手前重新探一次这块 pane、重判一遍。
//
// 回收前先把 pane 信息 (id / shell pid / cwd / 窗口名 / 起止时间 / 同窗口名的绑定线索) 追加进
// `<stateDir>/reclaimed-panes.jsonl` —— 这是「可找回索引」; 追加失败就不杀 (宁可留着)。
// 纯函数 (`parsePaneRows` / `skipReason` / `ownersOf`) 可单测, IO 全由 deps 注入。
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Logger } from "pino";
import { PANE_MARK_FORMAT } from "../shared/brand-ids.js";

const SHELL_RE = /^-?(zsh|bash|sh|fish|dash|ksh)$/;

/** 一块 pane 在某一刻的 tmux 视图。 */
export interface ZPane {
  id: string;
  pid: number;
  command: string;
  managed: boolean;
  session: string;
  window: string;
  windowPanes: number;
  cwd: string;
  /** `window_activity` 折成毫秒; 0 = 读不出。 */
  activityMs: number;
  dead: boolean;
  /** 有人 attach 着这条 session 且此窗口是当前窗口。 */
  watched: boolean;
}

/** list-panes / display-message 共用的格式串 (tab 分隔; 字段数不对的行整行丢弃 = fail closed)。 */
export const PANE_FORMAT = [
  "#{pane_id}", "#{pane_pid}", "#{pane_current_command}", PANE_MARK_FORMAT, "#{session_name}",
  "#{window_name}", "#{window_panes}", "#{window_activity}", "#{pane_dead}", "#{session_attached}", "#{window_active}", "#{pane_current_path}",
].join("\t");

const parseRow = (line: string): ZPane | undefined => {
  const f = line.replace(/\r$/, "").split("\t");
  if (f.length !== 12 || !/^%\d+$/.test(f[0]!)) return undefined;
  const pid = parseInt(f[1]!, 10);
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  const act = parseInt(f[7]!, 10);
  return {
    id: f[0]!, pid, command: f[2]!, managed: f[3] === "1", session: f[4]!, window: f[5]!,
    windowPanes: parseInt(f[6]!, 10) || 0, cwd: f[11]!,
    activityMs: Number.isInteger(act) && act > 0 ? act * 1000 : 0,
    dead: f[8] === "1", watched: (parseInt(f[9]!, 10) || 0) > 0 && f[10] === "1",
  };
};

/** `tmux list-panes -a -F PANE_FORMAT` 的 stdout → ZPane[] (坏行丢弃)。 */
export const parsePaneRows = (stdout: string): ZPane[] =>
  stdout.split("\n").flatMap((l) => { const r = l.trim() ? parseRow(l) : undefined; return r ? [r] : []; });

/** 一条绑定对 pane 的全部记忆 (持久记录 ∪ 活 attach)。 */
export interface BindingRef {
  target: string;
  sessionId?: string;
  pane?: string;
  window?: string;
  /** 绑定时那块 pane 的 shell pid (字符串, 同 `MirrorAttachment.tmuxPid`)。 */
  pid?: string;
  cliPid?: number;
}

/** 哪些绑定认领这块 pane: pane id 等值 / shell pid 等值 / CLI pid 还在它的进程树里。窗口名不算。 */
export const ownersOf = (row: ZPane, refs: readonly BindingRef[], treeHas: (root: number, pid: number) => boolean): BindingRef[] =>
  refs.filter((r) => r.pane === row.id || (r.pid !== undefined && r.pid !== "" && r.pid === String(row.pid)) || (r.cliPid !== undefined && r.cliPid > 0 && treeHas(row.pid, r.cliPid)));

export type SkipReason =
  | "other-session" | "unmanaged" | "dead" | "not-shell" | "shared-window" | "watched"
  | "activity-unknown" | "recent" | "has-process" | "bound" | "disabled";

/** 不收的原因; `undefined` = 满足全部判据 (还要过两拍确认与动手前复核)。 */
export const skipReason = (
  row: ZPane,
  c: { mainSessions: readonly string[]; now: number; idleMs: number; childCount: number; owners: number },
): SkipReason | undefined => {
  if (c.idleMs <= 0) return "disabled";
  if (!c.mainSessions.includes(row.session)) return "other-session";
  if (!row.managed) return "unmanaged";
  if (row.dead) return "dead";
  if (!SHELL_RE.test(row.command)) return "not-shell";
  if (row.windowPanes !== 1) return "shared-window";
  if (row.watched) return "watched";
  if (!(row.activityMs > 0)) return "activity-unknown";
  if (c.now - row.activityMs < c.idleMs) return "recent";
  if (c.childCount > 0) return "has-process";
  if (c.owners > 0) return "bound";
  return undefined;
};

export interface ProcRow { ppid: number; cmd: string }

/** 进程快照 → 每个 pid 的直接子进程数 (一次建表, 免得逐 pane 全表扫)。 */
export const childCounts = (procs: ReadonlyMap<number, ProcRow>): Map<number, number> => {
  const m = new Map<number, number>();
  for (const p of procs.values()) m.set(p.ppid, (m.get(p.ppid) ?? 0) + 1);
  return m;
};

/** `treeHas` 的实现: root 往下 (含自己) 有没有 want。 */
export const treeHasIn = (procs: ReadonlyMap<number, ProcRow>) => (root: number, want: number): boolean => {
  const kids = new Map<number, number[]>();
  for (const [pid, p] of procs) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), pid]);
  const seen = new Set<number>();
  const stack = [root];
  while (stack.length) {
    const p = stack.pop()!;
    if (p === want) return true;
    if (seen.has(p)) continue;
    seen.add(p);
    stack.push(...(kids.get(p) ?? []));
  }
  return false;
};

/** 追加进 reclaimed-panes.jsonl 的一行 (可找回索引)。 */
export interface ReclaimedRecord {
  at: string;
  pane: string;
  shellPid: number;
  session: string;
  window: string;
  cwd: string;
  /** 窗口最后一次有输出的时刻 (ISO)。 */
  lastActivityAt: string;
  /** shell 进程的启动时刻 (≈ pane 创建时刻, ISO); 读不出省略。 */
  startedAt?: string;
  idleMin: number;
  /** 原绑定: 认领这块 pane 的 (按定义恒为空, 留着这个字段是为了让「没有」也是显式记录)。 */
  boundTo: string[];
  /** 线索: 窗口名相同、后来接手的绑定 (target + sessionId), 想找回上下文从这里 `--resume`。 */
  sameWindow: Array<{ target: string; sessionId?: string; pane?: string }>;
}

export interface ZombieDeps {
  log?: Logger;
  now?: () => number;
  mainSessions: () => readonly string[];
  /** 0 = 关。每拍现读 (hot)。 */
  idleMs: () => number;
  /** 每拍最多收几块。 */
  perScan: () => number;
  listPanes: () => Promise<{ ok: boolean; panes?: readonly ZPane[]; error?: string }>;
  /** 动手前复核: 单块 pane 的此刻视图; undefined = 已经没了。 */
  probe: (pane: string) => Promise<ZPane | undefined>;
  procs: () => Promise<ReadonlyMap<number, ProcRow>>;
  /** 此刻所有绑定的记忆 (含内部 key; 宁多勿少)。 */
  bindings: () => readonly BindingRef[];
  startedAt?: (pid: number) => number | undefined;
  /** 追加一行索引; 抛错 = 这块不杀。 */
  record: (r: ReclaimedRecord) => void;
  killPane: (pane: string) => Promise<{ ok: boolean; reason?: string }>;
}

export interface ZombieStats { panes: number; candidates: number; reclaimed: number; failed: number; skipped: Partial<Record<SkipReason, number>> }

/** 一拍: 判候选 → 两拍确认 → 复核 → 记索引 → kill-pane。 */
export const createZombiePaneReaper = (deps: ZombieDeps) => {
  const now = (): number => deps.now?.() ?? Date.now();
  /** 上一拍的候选: pane id → 当时的 shell pid + 活动时间 (任何一个变了 = 它不是静止的, 重新数)。 */
  let suspects = new Map<string, { pid: number; activityMs: number }>();
  const warned = new Set<string>();

  const judge = (row: ZPane, procs: ReadonlyMap<number, ProcRow>, kids: ReadonlyMap<number, number>, refs: readonly BindingRef[]): SkipReason | undefined => {
    if (!procs.has(row.pid)) return "dead"; // 快照里看不到这个 shell: 认不出就不动
    return skipReason(row, {
      mainSessions: deps.mainSessions(), now: now(), idleMs: deps.idleMs(),
      childCount: kids.get(row.pid) ?? 0, owners: ownersOf(row, refs, treeHasIn(procs)).length,
    });
  };

  const scan = async (): Promise<ZombieStats> => {
    const stats: ZombieStats = { panes: 0, candidates: 0, reclaimed: 0, failed: 0, skipped: {} };
    if (deps.idleMs() <= 0) { suspects = new Map(); return stats; }
    const listed = await deps.listPanes();
    // tmux 问不出来 (含 0 个 pane) = 这一拍什么也别判, 也不累计确认次数。
    if (!listed.ok || !listed.panes?.length) return stats;
    const procs = await deps.procs();
    if (!procs.size) return stats;
    stats.panes = listed.panes.length;
    const kids = childCounts(procs);
    const refs = deps.bindings();

    const next = new Map<string, { pid: number; activityMs: number }>();
    const confirmed: ZPane[] = [];
    for (const row of listed.panes) {
      const why = judge(row, procs, kids, refs);
      if (why) { stats.skipped[why] = (stats.skipped[why] ?? 0) + 1; continue; }
      stats.candidates++;
      next.set(row.id, { pid: row.pid, activityMs: row.activityMs });
      const prev = suspects.get(row.id);
      if (prev && prev.pid === row.pid && prev.activityMs === row.activityMs) confirmed.push(row);
    }
    suspects = next;

    for (const row of confirmed.slice(0, Math.max(0, deps.perScan()))) {
      // 复核: 候选到现在又过了一阵 (前面的 kill 也要时间), 重新看 pane、进程、绑定, 任何一项变了就放过。
      const fresh = await deps.probe(row.id);
      const freshProcs = fresh ? await deps.procs() : undefined;
      if (!fresh || !freshProcs?.size || fresh.pid !== row.pid || judge(fresh, freshProcs, childCounts(freshProcs), deps.bindings())) {
        suspects.delete(row.id);
        continue;
      }
      const startedMs = deps.startedAt?.(fresh.pid);
      const rec: ReclaimedRecord = {
        at: new Date(now()).toISOString(), pane: fresh.id, shellPid: fresh.pid, session: fresh.session, window: fresh.window, cwd: fresh.cwd,
        lastActivityAt: new Date(fresh.activityMs).toISOString(),
        ...(startedMs ? { startedAt: new Date(startedMs).toISOString() } : {}),
        idleMin: Math.round((now() - fresh.activityMs) / 60_000),
        boundTo: [],
        sameWindow: deps.bindings().filter((b) => b.window === fresh.window).map((b) => ({ target: b.target, ...(b.sessionId ? { sessionId: b.sessionId } : {}), ...(b.pane ? { pane: b.pane } : {}) })),
      };
      try { deps.record(rec); }
      catch (e) {
        stats.failed++;
        if (!warned.has("record")) { warned.add("record"); deps.log?.warn({ mod: "zombie-panes", err: (e as Error).message }, "zombie panes: cannot write reclaimed-panes.jsonl — keeping the panes (no index, no kill)"); }
        break;
      }
      warned.delete("record");
      const r = await deps.killPane(fresh.id);
      if (r.ok) { stats.reclaimed++; suspects.delete(fresh.id); warned.delete(fresh.id); }
      else {
        stats.failed++;
        if (!warned.has(fresh.id)) { warned.add(fresh.id); deps.log?.warn({ mod: "zombie-panes", pane: fresh.id, reason: r.reason }, "zombie panes: kill-pane failed, will retry next beat"); }
      }
    }
    if (stats.reclaimed) deps.log?.info({ mod: "zombie-panes", reclaimed: stats.reclaimed, candidates: stats.candidates, panes: stats.panes }, "zombie panes: bare-shell panes with no binding reclaimed (index: reclaimed-panes.jsonl)");
    else deps.log?.debug({ mod: "zombie-panes", ...stats }, "zombie panes: scan");
    return stats;
  };

  return { scan };
};

/** 追加一行 JSON 到索引文件 (目录不在就建)。 */
export const appendReclaimed = (file: string, r: ReclaimedRecord): void => {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(r) + "\n");
};

/** Linux: 进程启动时刻 (/proc/<pid>/stat 第 22 项 starttime ÷ CLK_TCK + /proc/stat btime); 其他平台 / 读不出 = undefined。 */
export const procStartedAtMs = (pid: number): number | undefined => {
  if (process.platform !== "linux") return undefined;
  try {
    // comm 可能含空格 / 括号: 从最后一个 ")" 之后切, 之后第 20 项 (从 state 起算, 下标 19) 才是 starttime。
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const tail = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const ticks = parseInt(tail[19] ?? "", 10);
    const btime = /^btime\s+(\d+)/m.exec(readFileSync("/proc/stat", "utf8"));
    return Number.isInteger(ticks) && btime ? (parseInt(btime[1]!, 10) + ticks / 100) * 1000 : undefined;
  } catch { return undefined; }
};
