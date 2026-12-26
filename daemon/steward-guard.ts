// 群领主 (聊天的默认会话) 的手闸。领主跑的是 models.steward 那档轻模型, 宪章里「分派, 别亲手干」
// 它一接到活就忘 —— 自己改一片代码, 全群排在它后面。所以在 PreToolUse 上由守护进程拦:
// 改文件 / 开子代理一律拒; 读代码放行 (人 2026-10-20 定的口径: 只拦「写」这一面)。
// 其余自己查 (状态命令、外部工具) 每轮限 budget 次。
// 拒的理由写成改道说明 —— 模型读 deny reason 就知道下一步是 delegate。

import { isOurToolRef } from "../shared/brand-ids.js";
import { BASH_CMD, unquote } from "../shared/repl-script.js";

/** 不占预算: 分派与协作本身 (corps MCP)、不碰工作区的元工具, 以及读工作区 ——
 *  Read / Grep / Glob 与 cat / grep / git show 之类只读命令只看不改, 放它看。 */
const FREE = new Set(["ToolSearch", "TodoWrite", "AskUserQuestion", "EnterPlanMode", "ExitPlanMode", "Skill", "Read", "Grep", "Glob", "NotebookRead", "LSP"]);
/** 亲手干活: 领主一次都不做。 */
const HANDS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "Agent", "Task"]);

/** 只读的 shell 命令: 只认命令位 (行首或 `;` `&&` `||` `(` `$(` 之后) —— 管道后面的 grep / head 读的是上游输出 (`git log | grep x`), 不算。
 *  清单按 12-04~07 的 reject 日志补全: git status/log/branch/tag/remote/rev-parse 这些看一眼状态的命令
 *  以前全算 look (每轮 budget = 4), 领主光「看看它在哪」就把配额用光, 正事只能 delegate。
 *  tmux 只认列 / 读类子命令 (send-keys / kill-* 不算); `./cli/corps.sh status|logs` 同理。
 *  写操作仍由下面的 bashWrites 先判 (find -delete / -exec 也在那里拦)。 */
const SHELL_READ = /(?:^|[;&|(]\s*|\$\(\s*)(?:cat|head|tail|sed|awk|grep|egrep|rg|ag|less|more|bat|nl|xxd|od|ls|find|wc|jq|file|stat|du|df|tree|which|type|command|git\s+(?:show|diff|blame|grep|status|log|shortlog|ls-files|ls-tree|rev-parse|rev-list|describe|branch|tag|remote|cat-file|show-ref|name-rev)|tmux\s+(?:list-[\w-]+|display-message|capture-pane|show-options|show-environment)|(?:\.\/)?cli\/corps\.sh\s+(?:status|logs?))\b/;
const shellReads = (cmd: string): boolean =>
  cmd.split(/\n/).some((line) => SHELL_READ.test(line.replace(/\|\|/g, ";").replace(/\|[^|;&]*/g, "")));

// Bash 也能亲手干活: Edit/Write 被拦之后模型会绕到 sed -i / 重定向 / tee。这类判 hands,
// 不算 look —— 否则每轮 budget 次机会足够它把文件改完。`>&2` / `2>&1` / `2>/dev/null`
// 不写工作区, 放行; 引号里的 "-i" 可能误伤, 领主场景下宁严勿宽 (deny 只叫他去 delegate)。
const REDIRECT = /(?:^|[\s;|&(])\d*>>?\s*([^\s&|]+)/g;
const bashWrites = (command: string): boolean => {
  if (/\bsed\b[^|;&]*\s-\w*i/.test(command)) return true;
  if (/\btee\b/.test(command)) return true;
  // find 的写动作: -delete / -exec (含 -exec rm / -exec sh -c)。只读的 find 照常放行。
  if (/\bfind\b[^|;&]*\s-(?:delete|exec)\b/.test(command)) return true;
  for (const m of command.matchAll(REDIRECT)) {
    if (!(m[1] ?? "").startsWith("/dev/")) return true;
  }
  return false;
};

type Kind = "free" | "hands" | "look";

// ── REPL (CodeBuddy PTC 模式) ──────────────────────────────────────────
// CodeBuddy 把一切工具调用 (Read / Bash / MCP) 包进 REPL 这一个工具的 code 参数里,
// 只按 toolName 判会把领主的读和 delegate 全记成自查看吃配额; 配额一满连 delegate
// 也被拒 —— 领主唯一合法的出路被自己人堵死 (死锁)。所以 REPL 下钻到内层调用名判:
// 读 / 派活 (mcp.corps.* / 旧代 mcp_agentteam.* / mcp_wezard.*) 放行, 写文件 / 开子代理 / 写文件的 Bash 仍按原规则拦。
/** REPL 自带的元调用 (工具发现); ToolSearch 同级, 不碰工作区。 */
const REPL_META = new Set(["REPL.searchTools", "REPL.describeTool", "REPL.describeTools"]);
/** 调用位: 名字前不能是 `.` 或标识符字符 —— rows.map( 不算工具调用。 */
const CALL = /(?<![.\w$])([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\(/g;
/** REPL 里 Bash 的 command 字面量; 变量拼的认不出 → 保守按 look 计 (口径见 repl-script.ts)。 */
/** 名字级判级; 不认识的调用不是工具, 返回 undefined 不参与判级。 */
const nameKind = (name: string): Kind | undefined =>
  REPL_META.has(name) || FREE.has(name) || isOurToolRef(name) ? "free"
  : HANDS.has(name) ? "hands"
  : undefined;
const replKind = (code: string): Kind => {
  const names = [...code.matchAll(CALL)].map((m) => m[1] ?? "").filter(Boolean);
  const bashCalls = names.filter((n) => n === "Bash").length;
  const cmds = [...code.matchAll(BASH_CMD)].map((m) => unquote(m[1] ?? "")).filter(Boolean);
  const kinds = names.map(nameKind).filter((k): k is Kind => k !== undefined);
  if (bashCalls > 0) {
    // Bash 条数对不上字面量条数 = 有 command 是变量拼的, 认不出 → 保守。
    kinds.push(cmds.length < bashCalls ? "look"
      : cmds.some(bashWrites) ? "hands" : cmds.every(shellReads) ? "free" : "look");
  }
  // 又读又写的先算写 (写比读严重); 无可识别调用 = 纯计算, 仍按 look 吃配额。
  if (kinds.includes("hands")) return "hands";
  return kinds.length > 0 && kinds.every((k) => k === "free") ? "free" : "look";
};

const kindOf = (toolName: string, toolInput: unknown): Kind => {
  if (toolName === "REPL") {
    const code = (toolInput as { code?: unknown } | null)?.code;
    return typeof code === "string" ? replKind(code) : "look";
  }
  if (FREE.has(toolName) || isOurToolRef(toolName)) return "free";
  if (HANDS.has(toolName)) return "hands";
  const cmd = (toolInput as { command?: unknown } | null)?.command;
  if (toolName !== "Bash" || typeof cmd !== "string") return "look";
  // 又读又写的 (sed -i 同时中两条) 先算写 —— 写比读严重, 拒的理由也要说对。
  if (bashWrites(cmd)) return "hands";
  return shellReads(cmd) ? "free" : "look";
};

/** 日志要的命令摘要 (前 120 字): Bash 取 command, REPL 取 code, 其余取输入 JSON。 */
const commandOf = (toolName: string, toolInput: unknown): string => {
  const raw = toolName === "Bash"
    ? (toolInput as { command?: unknown } | null)?.command
    : toolName === "REPL"
      ? (toolInput as { code?: unknown } | null)?.code
      : toolInput;
  const text = typeof raw === "string" ? raw : raw === undefined ? "" : JSON.stringify(raw);
  return text.replace(/\s+/g, " ").trim().slice(0, 120);
};

const DELEGATE = "`delegate({task, name, description})` 交出去 (task 写目标加你知道的背景; 接活者在同一个 room 看得到人的话时别复述原话, 只写补充与验收标准)";
const handsReason = (toolName: string): string =>
  toolName === "REPL"
    ? `你是这个群的领主, 这段 REPL 在亲手干活 (写文件 / 开子代理) —— 领主一律不做, 用 ${DELEGATE}。这是守护进程拦的, 重试结果一样。`
    : toolName === "Bash"
    ? `你是这个群的领主, 这条 Bash 在写文件 —— 改文件领主一律不做 (sed -i / 重定向 / tee / find -delete 也算), 用 ${DELEGATE}。这是守护进程拦的, 重试结果一样。`
    : `你是这个群的领主, ${toolName} 是亲手干活 —— 改文件、开子代理领主一律不做, 用 ${DELEGATE}。这是守护进程拦的, 重试结果一样。`;
const budgetReason = (budget: number): string =>
  `这一轮你已经自己跑了 ${budget} 次命令 —— 领主每轮只够看一两眼状态。还要接着查, 说明这是一件活: 用 ${DELEGATE}, 结论回来再向人交代。这是守护进程拦的, 别重试。`;

/** 一次拒绝: 理由给模型, kind / command 给日志 (2026-12-07: 日志只有 toolName, 分不出
 *  是预算用尽还是越位, 也看不出它当时在跑什么)。 */
export interface StewardReject {
  reason: string;
  kind: "hands" | "budget";
  command: string;
}

/** 一个领主会话本轮已查的次数; 轮次一换就归零。 */
interface Tally { turn: string; used: number }

export interface StewardGuard {
  (a: { sessionId: string; turn: string; toolName: string; toolInput: unknown; budget: number }): StewardReject | undefined;
  /** 轮结束 (shared/turn-events.ts 的 emitTurnClosed): 按会话清零。
   *  turn id 缺失时 (openTurnsOf 空, 常见于 CLI 自己开的轮) 旧实现把键退化成 "", 预算跨轮累计、
   *  永不复位 —— 这条复位是那个 bug 的兜底。 */
  resetTurn: (sessionId: string) => void;
}

/** 判一次领主的工具调用: 放行 = undefined, 拒 = {reason, kind, command}。`turn` 换了即新一轮; budget < 0 = 不设闸。 */
export const makeStewardGuard = (): StewardGuard => {
  const tallies = new Map<string, Tally>();
  const guard = (a: { sessionId: string; turn: string; toolName: string; toolInput: unknown; budget: number }): StewardReject | undefined => {
    if (a.budget < 0) return undefined;
    const kind = kindOf(a.toolName, a.toolInput);
    if (kind === "free") return undefined;
    if (kind === "hands") return { reason: handsReason(a.toolName), kind: "hands", command: commandOf(a.toolName, a.toolInput) };
    const prev = tallies.get(a.sessionId);
    const used = prev?.turn === a.turn ? prev.used : 0;
    if (used >= a.budget) return { reason: budgetReason(a.budget), kind: "budget", command: commandOf(a.toolName, a.toolInput) };
    tallies.set(a.sessionId, { turn: a.turn, used: used + 1 });
    return undefined;
  };
  guard.resetTurn = (sessionId: string): void => { tallies.delete(sessionId); };
  return guard;
};
