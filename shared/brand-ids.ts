// 改名 wezard → agentteam 的「线上标识」单一来源: 写侧只写新名, 读侧新旧都认。
//
// 这些标识都会被持久化或活在旧进程里 (旧 transcript 里的工具名与 reminder 属性、旧账本行的系统作者、
// 升级前就在跑的 pane 上的 tmux 标记与 MCP server 名), 不能一刀切 —— 所以每一项都是
// 「新名 + 旧名 + 读侧判定」三件套, 别处不要再写 `"wezard"` / `mcp__wezard__` / `@wezard_managed` 字面量。
//
// 只依赖标准库: 不拖 zod / SDK, 任何进程 (relay / hook 辅助) 都能 import。

// ── MCP server 名 ────────────────────────────────────────────────────
export const MCP_SERVER = "agentteam";
export const LEGACY_MCP_SERVER = "wezard";
/** 新写在前: 需要「第一个」的地方 (生成名字) 取 [0]; 需要「认」的地方遍历全部。 */
export const MCP_SERVERS: readonly string[] = [MCP_SERVER, LEGACY_MCP_SERVER];

/** 短名 → Claude 式全名 (`mcp__agentteam__chat_reply`)。 */
export const mcpToolName = (short: string): string => `mcp__${MCP_SERVER}__${short}`;

/** 一个工具调用的所有拼写前缀: Claude `mcp__<s>__x`、CodeBuddy REPL `mcp_<s>.x` 与 `mcp.<s>.x` (沙箱拆成两段)。 */
export const TOOL_SPELLINGS: readonly string[] = MCP_SERVERS.flatMap((s) => [`mcp__${s}__`, `mcp_${s}.`, `mcp.${s}.`]);

/** 静态成员链 / 工具路径 → 归一成新名全名; 不是我们的 server → undefined。 */
export const canonicalToolName = (path: string): string | undefined => {
  const spelling = TOOL_SPELLINGS.find((s) => path.startsWith(s));
  return spelling === undefined ? undefined : mcpToolName(path.slice(spelling.length));
};

const SERVER_ALT = MCP_SERVERS.join("|");
const CLAUDE_PREFIX_RE = new RegExp(`^mcp__(?:${SERVER_ALT})__`);
const REPL_NAME_RE = new RegExp(`^mcp_(?:${SERVER_ALT})\\.[A-Za-z0-9_]`);

/** 是不是我们自家 MCP server 的工具 (Claude 式 `mcp__<s>__x` 或 REPL 式 `mcp_<s>.x`)。
 *  只认确切的 server 名: `mcp__agentteam2__x` / `mcp_wezard_extra.y` 不沾光。 */
export const isOurMcpTool = (name: string): boolean => CLAUDE_PREFIX_RE.test(name) || REPL_NAME_RE.test(name);

/** 把 `mcp__wezard` / `mcp__wezard__x` 的 server 段归一成新名 (其余原样): 用户写的 allow / deny / ask 规则与实际
 *  工具名各自过一遍再比, 旧规则匹配得到新 pane 的工具, 新规则也匹配得到旧 pane 的 —— deny 不会悄悄失效。
 *  只认确切的 server 段: `mcp__wezard2__x` / `mcp__fooagentteam__x` 不动。 */
export const canonServer = (name: string): string =>
  name.replace(new RegExp(`^mcp__${LEGACY_MCP_SERVER}(?=__|$)`), `mcp__${MCP_SERVER}`);

/** 一个调用名 (顶层工具名, 或 REPL 脚本里的 `tools.mcp__s__x` / `mcp_s.x` / `mcp.s.x`) 是不是我们 server 的工具。
 *  按确切前缀判, 不做子串匹配 (`mcp__fooagentteam__rm` 不算)。 */
export const isOurToolRef = (name: string): boolean => canonicalToolName(name.replace(/^tools\./, "")) !== undefined;

/** 去掉 `mcp__<s>__` 前缀 (两种 server 名都认); 不带前缀原样返回。 */
export const stripMcpPrefix = (name: string): string => name.replace(CLAUDE_PREFIX_RE, "");

// ── reminder 开标签属性 ──────────────────────────────────────────────
// `<system-reminder agentteam="envelope" …>`: 只写新的; 读侧用 `kindOf` 取种类。
export const REMINDER_ATTR = "agentteam";
export const LEGACY_REMINDER_ATTR = "wezard";

/** 一个 reminder 的种类 (新属性优先, 回落旧属性); 不是我们的块 → ""。 */
export const kindOf = (attrs: Readonly<Record<string, string>>): string => attrs[REMINDER_ATTR] ?? attrs[LEGACY_REMINDER_ATTR] ?? "";

// ── 账本系统作者 ─────────────────────────────────────────────────────
// daemon 写的行 (`DAEMON`) 作者 id / 渲染名。旧账本行不改写, 它们的 `wezard` 靠读侧判定继续被认成系统。
export const SYSTEM_AUTHOR = "agentteam";
export const LEGACY_SYSTEM_AUTHOR = "wezard";
export const isSystemAuthor = (author: string): boolean => author === SYSTEM_AUTHOR || author === LEGACY_SYSTEM_AUTHOR;

// ── tmux pane 标记 ───────────────────────────────────────────────────
// 写侧两个都写 (回滚到旧版本时旧 hook / 旧 daemon 仍认得它是我们起的 pane); 读侧任一为 "1" 即算。
export const PANE_MARK = "@agentteam_managed";
export const LEGACY_PANE_MARK = "@wezard_managed";
/** tmux 格式串: 新标记非空取新, 否则取旧 —— 一个字段, 调用方按 `=== "1"` 判。 */
export const PANE_MARK_FORMAT = `#{?#{${PANE_MARK}},#{${PANE_MARK}},#{${LEGACY_PANE_MARK}}}`;
