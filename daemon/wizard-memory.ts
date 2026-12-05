// 群记忆 / 工作区记忆: wizard 自己的 memory 之外的两份**共享**记忆。
//
// 一个 wizard 的 memory 跟着它自己走 (wizards.json), 可很多东西不属于某一个 wizard:
// 「这个群里人习惯先出方案再动手」属于这个群, 「这个仓库没有测试、reload 要先 build」
// 属于这个工作区。它们各存一份 markdown, 任何 wizard 出生时两份都注进宪章 —— 于是
// 一个新来的不必被人再教一遍。是 md 而不是 json: 人也会直接打开改它。
//
//   ~/.wezard/memory/chats/<base>.md
//   ~/.wezard/memory/workspaces/<cwd 编码>.md
//
// 共享记忆只有一个写入者: wizard 的 `wizard_remember({scope})` 不再直写 md, 而是往
// 同名的收件箱 (`memory/inbox/<chats|workspaces>/<key>.jsonl`) 投一条提议; 定时整理者
// (memory-steward.ts) 把提议按 新增/改写/删除/不动 合并进 md。直接追加的老路在几十个
// wizard 同写一份文件时只会越来越长、互相矛盾, 而每个新 wizard 出生都要把它整份吃下。
// 人照旧可以直接改 md —— 人不是并发写者。
//
// 读写失败一律吞掉: 记忆是锦上添花, 读不到就当没有, 写不进就回报失败, 都不该拖垮 spawn。
import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { expandHome } from "../shared/paths.js";

export type MemoryScope = "chat" | "workspace";

/** 任意 key → 一个安全的文件名。`chat:wr4…` → `chat_wr4…`, `/Users/a/b` → `-Users-a-b`。 */
const fileKey = (k: string): string =>
  k.trim().replace(/\/+$/, "").replace(/\//g, "-").replace(/[^\p{L}\p{N}_.-]+/gu, "_").slice(0, 200) || "_";

// ── worktree → 主仓 ───────────────────────────────────────────────────
// 并行执行者各在自己的 git worktree 里干活 (docs/evolve/worktree-parallel.md), 它们的 cwd
// 是 `<repo>/.claude/worktrees/<x>` —— 而工作区记忆按 cwd 编码做 key, 不归一就是一份空记忆,
// 读不到主仓的规矩。只在这里折回主仓: 只影响记忆的 key (读 / 写 / 提议收件箱 / 整理者找参考源
// 同源), 会话 cwd、绑定、transcript 目录一概不动。

const WORKTREES_SEG = `${sep}.claude${sep}worktrees${sep}`;

/** `<repo>/.claude/worktrees/<x>[/rest]` → `<repo>[/rest]`; 不是这个形状 (含 `.claude/agents` 之类) 就 undefined。 */
const claudeWorktreeRoot = (cwd: string): string | undefined => {
  const i = cwd.indexOf(WORKTREES_SEG);
  if (i <= 0) return undefined;
  const rest = cwd.slice(i + WORKTREES_SEG.length).split(sep).filter(Boolean);
  return rest.length ? join(cwd.slice(0, i), ...rest.slice(1)) : undefined;
};

/** 向上找最近的 `.git` (文件或目录); 找不到 / 读不出 = undefined。深度有限, 不起子进程。 */
const nearestDotGit = (cwd: string): { root: string; isFile: boolean } | undefined => {
  for (let dir = cwd, n = 0; n < 32; n++) {
    try {
      const st = statSync(join(dir, ".git"));
      return { root: dir, isFile: st.isFile() };
    } catch { /* 这一层没有, 继续往上 */ }
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
  return undefined;
};

/** linked worktree 的 `.git` 文件 → 主仓根: `gitdir: <p>` 指向 `<main>/.git/worktrees/<x>`, 其下 `commondir`
 *  (通常 `../..`) 指向 `<main>/.git`。submodule 的 gitdir 没有 commondir、裸仓的 commondir 不叫 `.git` —— 都读成 undefined。 */
const linkedWorktreeRoot = (dotGitFile: string): string | undefined => {
  try {
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGitFile, "utf8"));
    if (!m) return undefined;
    const gitdir = resolve(dirname(dotGitFile), m[1]!);
    const commondir = resolve(gitdir, readFileSync(join(gitdir, "commondir"), "utf8").trim());
    return basename(commondir) === ".git" ? dirname(commondir) : undefined;
  } catch {
    return undefined;
  }
};

/** 工作区记忆的键用的目录: worktree (约定位置 `.claude/worktrees/<x>`, 或任意 git linked worktree) 折回主仓,
 *  保留它在 worktree 里的相对子目录; 其余一律原样返回。纯读文件、读不出就原样返回, 绝不抛。 */
export const workspaceRootOf = (cwd: string): string => {
  if (!cwd) return cwd;
  try {
    const byConvention = claudeWorktreeRoot(cwd);
    if (byConvention) return byConvention;
    const git = nearestDotGit(cwd);
    if (!git?.isFile) return cwd;
    const main = linkedWorktreeRoot(join(git.root, ".git"));
    return main ? join(main, relative(git.root, cwd)) : cwd;
  } catch {
    return cwd;
  }
};

/** 记忆根目录: stateDir 的兄弟 (`~/.wezard/state` → `~/.wezard/memory`)。 */
export const memoryRoot = (stateDir: string): string => join(dirname(expandHome(stateDir)), "memory");

const scopeDir = (scope: MemoryScope): string => (scope === "chat" ? "chats" : "workspaces");

export const memoryPath = (stateDir: string, scope: MemoryScope, key: string): string =>
  join(memoryRoot(stateDir), scopeDir(scope), `${fileKey(key)}.md`);

/** 提议收件箱: 与 md 同名、同子目录, 整理者据此把一份收件箱对回它的 md。 */
export const inboxPath = (stateDir: string, scope: MemoryScope, key: string): string =>
  join(memoryRoot(stateDir), "inbox", scopeDir(scope), `${fileKey(key)}.jsonl`);

export interface MemoryProposal {
  at: number;
  /** 提议者的名字 (不带点)。 */
  by: string;
  note?: string;
  /** 希望删掉的那条记忆里的一个子串。 */
  forget?: string;
  /** workspace 提议的工作区 —— 整理者据此找参考源, 不必等提议者还在场。 */
  cwd?: string;
}

/** 一行一个 json, 追加写 —— 多个写者并发也不会互相覆盖。失败回 false 不抛。 */
const appendJsonl = (path: string, row: object): boolean => {
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${JSON.stringify(row)}\n`);
    return true;
  } catch {
    return false;
  }
};

/** 投一条提议。 */
export const proposeMemory = (path: string, p: MemoryProposal): boolean => appendJsonl(path, p);

/** 宪章里每份共享记忆的字数上限。超了只截头并指路 —— 压短是整理者的活, 不是渲染器的。 */
export const CHARTER_MEMORY_MAX = 4000;

export const clipForCharter = (text: string, path: string, max: number = CHARTER_MEMORY_MAX): string =>
  text.length <= max ? text : `${text.slice(0, max).replace(/\n[^\n]*$/, "")}\n- …(超长截断, 全文见 \`${path}\`)`;

/** 整份读出 (去掉首尾空白); 不存在 / 读失败 = ""。 */
export const readMemory = (path: string): string => {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
};

// ── md ↔ wizard ───────────────────────────────────────────────────────
// 一律正向算: 对每个 wizard 求出它读的那两份 md, 再与给定的 md 比对。不从路径反推
// key —— fileKey 是有损的 (`/` 与 `-` 撞成一个), 反推出来的 cwd 可能根本不存在。

/** 一个 wizard 读哪两份共享记忆; 没有工作区就只有 chat 那份。工作区那份按 base 的机器人分。 */
export const mdsOf = (stateDir: string, base: string, cwd: string): { scope: MemoryScope; md: string }[] => [
  { scope: "chat", md: memoryPath(stateDir, "chat", base) },
  ...(cwd ? [{ scope: "workspace" as const, md: memoryPath(stateDir, "workspace", cwd) }] : []),
];

/** 工作区收件箱 (含已认领的) 里提议者留下的 cwd —— cwdOfMd 的候选来源之一。读不到就是空。 */
export const proposedCwds = (stateDir: string): string[] => {
  const dir = join(memoryRoot(stateDir), "inbox", "workspaces");
  try {
    return [...new Set(readdirSync(dir).filter((f) => f.endsWith(".jsonl")).flatMap((f) =>
      readFileSync(join(dir, f), "utf8").split("\n").flatMap((l) => {
        try { const c = (JSON.parse(l) as MemoryProposal).cwd; return c ? [c] : []; } catch { return []; }
      })))];
  } catch {
    return [];
  }
};

/** 一份工作区 md 对应的 cwd: 在已知的那些 cwd × 机器人里找正向算出来正好是它的; 不是工作区 md 就 undefined。 */
export const cwdOfMd = (stateDir: string, md: string, cwds: readonly string[]): string | undefined =>
  cwds.find((c) => memoryPath(stateDir, "workspace", c) === md);

// ── 情景记忆 ─────────────────────────────────────────────────────────
// 交接简报按名字留档 (`memory/episodes/<name>.jsonl`, 只追加): 名字是 wizard 的身份,
// 换会话不换名。

interface EpisodeBase {
  at: number;
  name: string;
  text: string;
}

export interface HandoffEpisode extends EpisodeBase {
  kind: "handoff";
  /** 交接前 / 后的 sessionId —— 回头翻 transcript 的锚。 */
  sid: string;
  nextSid: string;
}

export type Episode = HandoffEpisode;

export const episodePath = (stateDir: string, name: string): string =>
  join(memoryRoot(stateDir), "episodes", `${fileKey(name)}.jsonl`);

// ── 类公告栏 ─────────────────────────────────────────────────────────
// 每类一份 jsonl (`memory/classes/<类 id>.jsonl`), 读写见 class-bulletin.ts。

export const bulletinPath = (stateDir: string, classId: string): string =>
  join(memoryRoot(stateDir), "classes", `${fileKey(classId)}.jsonl`);

export const appendEpisode = (path: string, e: Episode): boolean => appendJsonl(path, e);
