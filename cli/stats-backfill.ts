#!/usr/bin/env node
// 统计回填: 把各 CLI 的 transcript 补成 <stateDir>/stats/<day>.bf.jsonl (设计: docs/evolve/rolepage-stats-view.md §2.1)。
//   npx tsx cli/stats-backfill.ts [--days N] [--state <dir>] [--rooms <dir>] [--dry-run]     缺省回填 transcript 与账本里的全部历史
//   (--state = 写 stats/ 的 stateDir, 账本缺省读 <state>/rooms; 验收时 --state 指临时目录、--rooms 仍指真账本, 就不碰线上 stats/)
// 只读 transcript, 只写 *.bf.jsonl (整份重写, 与 daemon 的实时追加是两个文件); 可重跑; 与实时行撞到同一条时
// 读侧按 message.id 去重。一条 message.id 全局只记一次 (clone 的 transcript 以父会话的历史开头)。
// subagent 的 transcript (<sid>/subagents/) 不进 —— 实时侧也还没接, 两边口径一致。
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { CLI_BACKEND_DEFAULTS, type CliBackend } from "../shared/cli-backends.js";
import { parseJournal } from "../daemon/rooms.js";
import { loadConfig } from "../shared/config.js";
import { homeRef } from "../shared/home.js";
import { expandHome } from "../shared/paths.js";
import { DAY_MS, createCallTracker, rowTime, type CallRow, type StatRow, type TurnRow, type TxLine } from "../shared/stats.js";
import { applyOp, emptyRoom, roomsDirOf, type RoomOp } from "../shared/room.js";
import { statEventsOfOps } from "../shared/stats-events.js";
import { coverage, dayOf, statsDirOf } from "../shared/stats-store.js";

interface Opts { days: number; stateDir: string; dry: boolean; wizardsFile: string; roomsDir: string }

const parseArgs = (argv: readonly string[]): Opts => {
  const o: Opts = { days: 0, stateDir: "", dry: false, wizardsFile: homeRef("wizards.json"), roomsDir: "" };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--days") o.days = Number(argv[++i]);
    else if (argv[i] === "--state") o.stateDir = argv[++i]!;
    else if (argv[i] === "--rooms") o.roomsDir = argv[++i]!;
    else if (argv[i] === "--dry-run") o.dry = true;
  }
  if (!o.stateDir) {
    try { const c = loadConfig().config; o.stateDir = c.daemon.stateDir; o.wizardsFile = c.wrc.mirror.wizardsFile; } catch { o.stateDir = homeRef("state"); }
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
  const closeTurn = (e: number): void => { if (turn && e > turn.s) turns.push({ k: "t", s: turn.s, e, x: sid }); turn = undefined; };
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

/** 账本 (永久保留) → 停滞事件行: 逐个 room 按序重放, 每个落行交给与实时同一个翻译 (shared/stats-events.ts)。
 *  uid → target 取自名册 (已被忘掉的 wizard 没有 w, 事件仍计数)。 */
const ledgerEvents = (roomsDir: string, wizardsFile: string): StatRow[] => {
  let targetByUid: Record<string, string> = {};
  try {
    const reg = JSON.parse(readFileSync(expandHome(wizardsFile), "utf8")) as Record<string, { target?: string; uid?: string }>;
    targetByUid = Object.fromEntries(Object.values(reg).flatMap((w) => (w.uid && w.target ? [[w.uid, w.target] as const] : [])));
  } catch { /* 没有名册: 事件照记, 只是没有 w */ }
  if (!existsSync(roomsDir)) return [];
  return readdirSync(roomsDir).filter((f) => f.endsWith(".jsonl")).flatMap((f) => {
    let ops: RoomOp[];
    try { ops = parseJournal(f, readFileSync(join(roomsDir, f), "utf8")); } catch { return []; } // 坏账本这里不修, 跳过
    const id = decodeURIComponent(f.replace(/\.jsonl$/, ""));
    const s = emptyRoom(id);
    return ops.flatMap((op) => {
      const ev = statEventsOfOps(s, [op], (uid) => targetByUid[uid]);
      try { applyOp(s, op); } catch { /* 重放到坏行: 后面的照旧尽力 */ }
      return ev;
    });
  });
};

const rowDay = (r: StatRow): string => dayOf(rowTime(r));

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
        if (since && rowTime(r) < since) continue;
        // 轮跨文件去重 (clone 带着父会话的历史): 同 (s,e) 只记一次。
        if (r.k === "t") { const k = `${r.s}|${r.e}`; if (turnKeys.has(k)) continue; turnKeys.add(k); }
        const d = rowDay(r);
        byDay.set(d, [...(byDay.get(d) ?? []), r]);
      }
    }
  }
  const events = ledgerEvents(o.roomsDir ? expandHome(o.roomsDir) : roomsDirOf(expandHome(o.stateDir)), o.wizardsFile).filter((r) => !since || rowTime(r) >= since);
  for (const r of events) { const d = rowDay(r); byDay.set(d, [...(byDay.get(d) ?? []), r]); }
  const days = [...byDay.keys()].sort();
  const all = [...byDay.values()].flat();
  const calls = all.filter((r) => r.k === "c").length;
  const turns = all.filter((r) => r.k === "t").length;
  console.log(`扫了 ${files} 个 transcript → ${calls} 次调用, ${turns} 个轮; 账本 → ${events.length} 条停滞 / 叫醒事件; 共 ${days.length} 天 (${days[0] ?? "-"} ~ ${days.at(-1) ?? "-"})`);
  console.log("注: 60s 状态采样 (s 行) 没有历史可回填, 并行图的分状态面积 / 泳道的欠账·审批时段只从 daemon 开始采样起才有");
  if (o.dry) { console.log("dry-run: 不写盘"); return; }
  mkdirSync(dir, { recursive: true });
  for (const [day, rows] of byDay) {
    const sorted = [...rows].sort((a, b) => rowTime(a) - rowTime(b));
    const tmp = join(dir, `${day}.bf.jsonl.${process.pid}.tmp`);
    writeFileSync(tmp, sorted.map((r) => JSON.stringify(r)).join("\n") + "\n");
    renameSync(tmp, join(dir, `${day}.bf.jsonl`));
  }
  const cov = coverage(dir);
  console.log(`写入 ${dir} 的 ${days.length} 个 .bf.jsonl; 目录现覆盖 ${cov?.from ?? "-"} ~ ${cov?.to ?? "-"} (${cov?.days ?? 0} 天)`);
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) void main(process.argv.slice(2));
