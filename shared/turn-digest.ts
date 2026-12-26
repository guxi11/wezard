// 一轮的「过程摘要」—— 把一串工具调用折成一行人话: 几次调用 / 改了哪几个文件 / 提交了什么 / 花了多久,
// 以及「此刻正在做什么」(最后一次调用)。纯函数, 无 IO, 不落盘: rolepage 的过程条 (收起态) 和树节点的「做」一段都读它。
//
// 抓不全就是没有: 只认 Claude 系 CLI 的 Edit / Write / MultiEdit / NotebookEdit 与 Bash 的 git 输出;
// codex 等别的后端的工具名认不出来, 摘要里就只剩调用数与耗时, 不报错、不瞎猜。
import type { TurnItem } from "./detail-store.js";
import { clipLine } from "./std.js";

type Use = Extract<TurnItem, { t: "tool_use" }>;
type Result = Extract<TurnItem, { t: "tool_result" }>;

/** 一次调用 (配好对的 tool_use + tool_result), 摘要的输入单位。 */
export interface ToolEvent { name: string; input: unknown; result?: string; ts: number }

export interface TurnDigest {
  /** 工具调用次数 (含 ToolSearch / 写账本的 chat_* —— 与过程框头的计数同口径)。 */
  calls: number;
  /** 改过 (Edit / Write …) 的文件, 去重, 最多 FILES_MAX 个 (显示用短路径); 多出来的个数在 filesMore。 */
  files: string[];
  filesMore: number;
  /** 从 git 输出里认出的提交 (短 sha, 去重); 认不出 = 空 (`git commit -q` 什么都不打)。 */
  commits: string[];
  /** 跑过 `git commit` 且没报错, 但输出里认不出 sha (`-q`): 只能说「已提交」。 */
  committed: boolean;
  pushed: boolean;
  /** 首尾两条调用之间的毫秒; 只有一条 = 0。 */
  ms: number;
}

/** 此刻在做什么: 最后一次调用。 */
export interface LiveLine { tool: string; target: string; at: number }

export const FILES_MAX = 3;

const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");

const EDIT_TOOLS = new Set(["edit", "write", "multiedit", "notebookedit"]);
const isBash = (name: string): boolean => name.toLowerCase() === "bash";

/** `/a/b/c/d.ts` → `c/d.ts`: 两段足够认出是哪个文件, 又不占地方。 */
export const shortPath = (p: string): string => p.replace(/\/+$/, "").split("/").slice(-2).join("/");

const editedPath = (e: ToolEvent): string => {
  if (!EDIT_TOOLS.has(e.name.toLowerCase())) return "";
  const i = asRecord(e.input);
  return str(i.file_path) || str(i.notebook_path) || str(i.path);
};

// `git commit` 的输出: `[main 928a114] subject` / `[wt/x (root-commit) abc1234] …`
const COMMIT_OUT = /^\[[^\]\n]*?\s([0-9a-f]{7,40})\]/gm;
// `git push` 的输出: `   791e18e..928a114  corps -> corps`
const PUSH_OUT = /\b[0-9a-f]{7,40}\.\.[0-9a-f]{7,40}\s+\S+\s+->\s+\S+/;

// `git diff --stat` / `git commit` 的文件行: ` README.md | 4 +-` —— 用 Bash 改文件 (sed -i / python 脚本) 的执行者只有这里露得出改了哪些。
const STAT_LINE = /^\s*(\S+)\s+\|\s+\d+/gm;
const GIT_COMMIT = /\bgit\b[^\n&;|]*?\bcommit\b/;
const COMMIT_FAILED = /nothing (?:added )?to commit|^\s*(?:error|fatal):/m;

const shaIn = (re: RegExp, s: string): string[] => [...s.matchAll(re)].map((m) => m[1]!.slice(0, 7));
const uniq = <T>(xs: readonly T[]): T[] => [...new Set(xs)];

export const digestEvents = (events: readonly ToolEvent[]): TurnDigest => {
  const bash = events.filter((e) => isBash(e.name));
  const gitBash = bash.filter((e) => /\bgit\b/.test(str(asRecord(e.input).command)));
  const statted = gitBash.flatMap((e) => [...(e.result ?? "").matchAll(STAT_LINE)].map((m) => m[1]!));
  const paths = uniq([...events.map(editedPath).filter(Boolean), ...statted].map(shortPath));
  const commits = uniq(bash.flatMap((e) => shaIn(COMMIT_OUT, e.result ?? "")));
  const committed = bash.some((e) => GIT_COMMIT.test(str(asRecord(e.input).command)) && !COMMIT_FAILED.test(e.result ?? ""));
  const pushed = bash.some((e) => PUSH_OUT.test(e.result ?? ""));
  const ts = events.map((e) => e.ts);
  return {
    calls: events.length,
    files: paths.slice(0, FILES_MAX), filesMore: Math.max(0, paths.length - FILES_MAX),
    commits, committed, pushed,
    ms: ts.length > 1 ? Math.max(...ts) - Math.min(...ts) : 0,
  };
};

/** 一轮的 items → 配好对的调用 (只认 tool_use; 没回包的 result 缺省)。 */
export const eventsOf = (items: readonly TurnItem[]): ToolEvent[] => {
  const results = new Map(items.filter((i): i is Result => i.t === "tool_result").map((r) => [r.toolUseId, r.body] as const));
  return items.filter((i): i is Use => i.t === "tool_use")
    .map((u) => ({ name: u.toolName, input: u.toolInput, ts: u.ts, ...(results.has(u.toolUseId) ? { result: results.get(u.toolUseId)! } : {}) }));
};

export const digestTurn = (items: readonly TurnItem[]): TurnDigest => digestEvents(eventsOf(items));

/** 调用的「对象」: 文件 → 短路径; 命令 → 首行截断; 搜索 → 关键词; MCP 工具 → 空 (名字本身就说明了)。 */
const targetOf = (e: ToolEvent): string => {
  const i = asRecord(e.input);
  const n = e.name.toLowerCase();
  if (isBash(e.name)) return clipLine(str(i.command).replace(/^\s*cd\s+\S+\s*&&\s*/, ""), 56);
  if (n === "read" || EDIT_TOOLS.has(n)) { const p = str(i.file_path) || str(i.notebook_path) || str(i.path); return p ? shortPath(p) : ""; }
  if (n === "grep" || n === "glob") return clipLine(str(i.pattern), 40);
  if (n === "websearch") return clipLine(str(i.query), 40);
  if (n === "webfetch") return clipLine(str(i.url), 56);
  if (n === "toolsearch") return clipLine(str(i.query), 40);
  return "";
};

const toolLabel = (name: string): string => name.replace(/^mcp__.+?__/, "");

export const liveLineOf = (items: readonly TurnItem[]): LiveLine | undefined => {
  const last = eventsOf(items).sort((a, b) => a.ts - b.ts).at(-1);
  return last ? { tool: toolLabel(last.name), target: targetOf(last), at: last.ts } : undefined;
};

const fmtMs = (ms: number): string => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m${s % 60 ? String(s % 60).padStart(2, "0") + "s" : ""}` : `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
};

/** 一行摘要: `8 次工具调用 · 改 a/b.md c/d.ts +2 · commit 928a114 · 已推 · 45s`。 */
export const digestLine = (d: TurnDigest): string => [
  d.calls ? `${d.calls} 次工具调用` : "",
  d.files.length ? `改 ${d.files.join(" ")}${d.filesMore ? ` +${d.filesMore}` : ""}` : "",
  d.commits.length ? `commit ${d.commits.join(" ")}` : d.committed ? "已提交" : "",
  d.pushed ? "已推" : "",
  d.ms >= 1000 ? fmtMs(d.ms) : "",
].filter(Boolean).join(" · ");
