#!/usr/bin/env node
// 统计回填: 把各 CLI 的 transcript 补成 <stateDir>/stats/<day>.bf.jsonl (设计: docs/evolve/rolepage-stats-view.md §2.1)。
//   npx tsx cli/stats-backfill.ts [--days N] [--state <dir>] [--dry-run]     缺省回填 transcript 里的全部历史
// 只读 transcript, 只写 *.bf.jsonl (整份重写, 与 daemon 的实时追加是两个文件); 可重跑; 与实时行撞到同一条时
// 读侧按 message.id 去重。一条 message.id 全局只记一次 (clone 的 transcript 以父会话的历史开头)。
// subagent 的 transcript (<sid>/subagents/) 不进 —— 实时侧也还没接, 两边口径一致。
import { createReadStream, existsSync, mkdirSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { CLI_BACKEND_DEFAULTS, type CliBackend } from "../shared/cli-backends.js";
import { loadConfig } from "../shared/config.js";
import { expandHome } from "../shared/paths.js";
import { DAY_MS, createCallTracker, type CallRow, type StatRow, type TurnRow, type TxLine } from "../shared/stats.js";
import { coverage, dayOf, statsDirOf } from "../shared/stats-store.js";

interface Opts { days: number; stateDir: string; dry: boolean }

const parseArgs = (argv: readonly string[]): Opts => {
  const o: Opts = { days: 0, stateDir: "", dry: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--days") o.days = Number(argv[++i]);
    else if (argv[i] === "--state") o.stateDir = argv[++i]!;
    else if (argv[i] === "--dry-run") o.dry = true;
  }
  if (!o.stateDir) {
    try { o.stateDir = loadConfig().config.daemon.stateDir; } catch { o.stateDir = "~/.wezard/state"; }
  }
  return o;
};

const BACKENDS: readonly CliBackend[] = ["claude", "claude-internal", "tclaude", "codebuddy"].map((n) => CLI_BACKEND_DEFAULTS[n as keyof typeof CLI_BACKEND_DEFAULTS]);

/** <projectsDir>/<项目>/<sid>.jsonl —— 只取这一层 (<sid>/ 子目录是 subagent / tool-results)。 */
const transcriptsOf = (b: CliBackend): string[] => {
  const root = expandHome(b.projectsDir);
  if (!existsSync(root)) return [];
  return readdirSync(root).flatMap((proj) => {
    const d = join(root, proj);
    try { return statSync(d).isDirectory() ? readdirSync(d).filter((f) => f.endsWith(".jsonl")).map((f) => join(d, f)) : []; } catch { return []; }
  });
};

const isPrompt = (l: TxLine & { isMeta?: boolean }): boolean => {
  if (l.type !== "user" || l.isMeta || l.isSidechain) return false;
  const c = l.message?.content;
  return typeof c === "string" ? c.trim().length > 0 : Array.isArray(c) && c.some((b) => (b as { type?: string })?.type === "text");
};

interface FileRows { calls: CallRow[]; turns: TurnRow[] }

/** 一个 transcript → 调用行 + 轮区间。轮 = 一条真人 / 注入的 user 行 → system/turn_duration (没有就取它最后一条活动)。 */
const scanFile = async (file: string, backend: CliBackend, seen: Set<string>): Promise<FileRows> => {
  const sid = file.split("/").at(-1)!.replace(/\.jsonl$/, "").slice(0, 8);
  const tracker = createCallTracker({ s: sid });
  const calls: CallRow[] = [];
  const turns: TurnRow[] = [];
  let turn: { s: number; last: number } | undefined;
  const closeTurn = (e: number): void => { if (turn && e > turn.s) turns.push({ k: "t", s: turn.s, e }); turn = undefined; };
  const takeCalls = (cs: CallRow[]): void => cs.forEach((c) => { if (!seen.has(c.id)) { seen.add(c.id); calls.push(c); } });
  const rl = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const raw of rl) {
    if (!raw.includes('"timestamp"')) continue;
    let line: (TxLine & { subtype?: string; isMeta?: boolean }) | null;
    try {
      const parsed: unknown = JSON.parse(raw);
      line = (backend.normalizeTranscriptLine ? backend.normalizeTranscriptLine(parsed) : parsed) as typeof line;
    } catch { continue; }
    if (!line) continue;
    const ts = Date.parse(line.timestamp ?? "");
    if (Number.isNaN(ts)) continue;
    if (line.type === "system" && line.subtype === "turn_duration") { closeTurn(ts); continue; }
    if (line.type !== "user" && line.type !== "assistant") continue;
    takeCalls(tracker.push(line));
    if (isPrompt(line)) { if (turn) closeTurn(turn.last); turn = { s: ts, last: ts }; }
    else if (turn && !line.isSidechain) turn.last = Math.max(turn.last, ts);
  }
  takeCalls(tracker.flush());
  if (turn) closeTurn(turn.last);
  return { calls, turns };
};

const rowDay = (r: StatRow): string => dayOf(r.k === "c" ? r.t : r.e);

export const main = async (argv: readonly string[]): Promise<void> => {
  const o = parseArgs(argv);
  const dir = statsDirOf(expandHome(o.stateDir));
  const since = o.days > 0 ? Date.now() - o.days * DAY_MS : 0;
  const seen = new Set<string>();
  const byDay = new Map<string, StatRow[]>();
  const turnKeys = new Set<string>();
  let files = 0;
  for (const b of BACKENDS) {
    for (const f of transcriptsOf(b)) {
      if (since && statSync(f).mtimeMs < since) continue;
      files++;
      const { calls, turns } = await scanFile(f, b, seen);
      for (const r of [...calls, ...turns]) {
        if (since && (r.k === "c" ? r.t : r.e) < since) continue;
        // 轮跨文件去重 (clone 带着父会话的历史): 同 (s,e) 只记一次。
        if (r.k === "t") { const k = `${r.s}|${r.e}`; if (turnKeys.has(k)) continue; turnKeys.add(k); }
        const d = rowDay(r);
        byDay.set(d, [...(byDay.get(d) ?? []), r]);
      }
    }
  }
  const days = [...byDay.keys()].sort();
  const calls = [...byDay.values()].flat().filter((r) => r.k === "c").length;
  const turns = [...byDay.values()].flat().filter((r) => r.k === "t").length;
  console.log(`扫了 ${files} 个 transcript → ${calls} 次调用, ${turns} 个轮, ${days.length} 天 (${days[0] ?? "-"} ~ ${days.at(-1) ?? "-"})`);
  if (o.dry) { console.log("dry-run: 不写盘"); return; }
  mkdirSync(dir, { recursive: true });
  for (const [day, rows] of byDay) {
    const sorted = [...rows].sort((a, b) => (a.k === "c" ? a.t : a.e) - (b.k === "c" ? b.t : b.e));
    const tmp = join(dir, `${day}.bf.jsonl.${process.pid}.tmp`);
    writeFileSync(tmp, sorted.map((r) => JSON.stringify(r)).join("\n") + "\n");
    renameSync(tmp, join(dir, `${day}.bf.jsonl`));
  }
  const cov = coverage(dir);
  console.log(`写入 ${dir} 的 ${days.length} 个 .bf.jsonl; 目录现覆盖 ${cov?.from ?? "-"} ~ ${cov?.to ?? "-"} (${cov?.days ?? 0} 天)`);
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) void main(process.argv.slice(2));
