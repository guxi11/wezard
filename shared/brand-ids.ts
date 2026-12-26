// 品牌「线上标识」的单一来源: 写侧只写现行名 (corps), 读侧依次认 corps → agentteam → wezard 三代。
//
// 这些标识都会被持久化或活在旧进程里 (旧 transcript 里的工具名与 reminder 属性、旧账本行的系统作者、
// 升级前就在跑的 pane 上的 tmux 标记 / MCP server 名 / relay 请求头), 不能一刀切 —— 所以全部从下面这一张有序名单
// 生成, 别处不要再写 `"wezard"` / `"agentteam"` / `mcp__wezard__` / `@agentteam_managed` / `x-wezard-token` 之类字面量
// (需要一个正则交替就用 `BRAND_ALT`)。
//
// 回滚到旧 daemon 时, 新 pane 的标记 / 请求头 / env 旧版不认 —— 写侧不再双写, 这一点已接受 (见 CHANGELOG)。
//
// 只依赖标准库: 不拖 zod / SDK, 任何进程 (relay / hook 辅助) 都能 import。

/** 品牌名, 现行在前。读侧遍历全部, 写侧取 [0]。 */
export const BRANDS: readonly string[] = ["corps", "agentteam", "wezard"];
export const BRAND = BRANDS[0]!;
/** 正则交替片段: `corps|agentteam|wezard` (名字都是纯字母, 无需转义)。 */
export const BRAND_ALT = BRANDS.join("|");

// ── MCP server 名 ────────────────────────────────────────────────────
export const MCP_SERVER = BRAND;
/** 新写在前: 需要「第一个」的地方 (生成名字) 取 [0]; 需要「认」的地方遍历全部。 */
export const MCP_SERVERS: readonly string[] = BRANDS;

/** 短名 → Claude 式全名 (`mcp__corps__chat_reply`)。 */
export const mcpToolName = (short: string): string => `mcp__${MCP_SERVER}__${short}`;

/** 一个工具调用的所有拼写前缀: Claude `mcp__<s>__x`、CodeBuddy REPL `mcp_<s>.x` 与 `mcp.<s>.x` (沙箱拆成两段)。 */
export const TOOL_SPELLINGS: readonly string[] = MCP_SERVERS.flatMap((s) => [`mcp__${s}__`, `mcp_${s}.`, `mcp.${s}.`]);

/** 静态成员链 / 工具路径 → 归一成现行名全名; 不是我们的 server → undefined。 */
export const canonicalToolName = (path: string): string | undefined => {
  const spelling = TOOL_SPELLINGS.find((s) => path.startsWith(s));
  return spelling === undefined ? undefined : mcpToolName(path.slice(spelling.length));
};

const CLAUDE_PREFIX_RE = new RegExp(`^mcp__(?:${BRAND_ALT})__`);
const REPL_NAME_RE = new RegExp(`^mcp_(?:${BRAND_ALT})\\.[A-Za-z0-9_]`);
const SERVER_SEGMENT_RE = new RegExp(`^mcp__(?:${BRAND_ALT})(?=__|$)`);

/** 是不是我们自家 MCP server 的工具 (Claude 式 `mcp__<s>__x` 或 REPL 式 `mcp_<s>.x`)。
 *  只认确切的 server 名: `mcp__corps2__x` / `mcp_wezard_extra.y` 不沾光。 */
export const isOurMcpTool = (name: string): boolean => CLAUDE_PREFIX_RE.test(name) || REPL_NAME_RE.test(name);

/** 把 `mcp__agentteam` / `mcp__wezard__x` 的 server 段归一成现行名 (其余原样): 用户写的 allow / deny / ask 规则与实际
 *  工具名各自过一遍再比, 旧规则匹配得到新 pane 的工具, 新规则也匹配得到旧 pane 的 —— deny 不会悄悄失效。
 *  只认确切的 server 段: `mcp__wezard2__x` / `mcp__foocorps__x` 不动。 */
export const canonServer = (name: string): string => name.replace(SERVER_SEGMENT_RE, `mcp__${MCP_SERVER}`);

/** 一个调用名 (顶层工具名, 或 REPL 脚本里的 `tools.mcp__s__x` / `mcp_s.x` / `mcp.s.x`) 是不是我们 server 的工具。
 *  按确切前缀判, 不做子串匹配 (`mcp__foocorps__rm` 不算)。 */
export const isOurToolRef = (name: string): boolean => canonicalToolName(name.replace(/^tools\./, "")) !== undefined;

/** 去掉 `mcp__<s>__` 前缀 (各代 server 名都认); 不带前缀原样返回。 */
export const stripMcpPrefix = (name: string): string => name.replace(CLAUDE_PREFIX_RE, "");

/** 自家 MCP server 的放行规则默认值 (`allowRules`): 每代 server 名一条 `mcp__<s>`。 */
export const MCP_ALLOW_RULES: readonly string[] = MCP_SERVERS.map((s) => `mcp__${s}`);

// ── reminder 开标签属性 ──────────────────────────────────────────────
// `<system-reminder corps="envelope" …>`: 只写现行名; 读侧用 `kindOf` 取种类, `attrsOf` 把旧属性名归一成现行名。
export const REMINDER_ATTR = BRAND;
export const REMINDER_ATTRS: readonly string[] = BRANDS;

/** 一个 reminder 的种类 (现行属性优先, 依次回落旧属性); 不是我们的块 → ""。 */
export const kindOf = (attrs: Readonly<Record<string, string>>): string =>
  REMINDER_ATTRS.map((a) => attrs[a]).find((v) => v !== undefined) ?? "";

// ── 账本系统作者 / 系统行正文前缀 ─────────────────────────────────────
// daemon 写的行 (`DAEMON`) 作者 id / 渲染名。旧账本行不改写, 它们的 `agentteam` / `wezard` 靠读侧判定继续被认成系统。
export const SYSTEM_AUTHOR = BRAND;
export const SYSTEM_AUTHORS: readonly string[] = BRANDS;
export const isSystemAuthor = (author: string): boolean => SYSTEM_AUTHORS.includes(author);
/** 系统行正文头 `[corps] ` (写侧)。 */
export const SYSTEM_HEAD = `[${SYSTEM_AUTHOR}] `;
/** 读侧: 正文以任一代的 `[<name>]` 开头 (可再带 `extra` 个别的系统头, 如 mirror)。 */
export const systemHeadRe = (...extra: string[]): RegExp => new RegExp(`^\\[(?:${[...BRANDS, ...extra].join("|")})\\]`);

/** 机器人在群里的内置名 (剥 @ 用): 各代都认。 */
export const BUILTIN_BOT_NAMES: readonly string[] = BRANDS;

// ── tmux pane 标记 ───────────────────────────────────────────────────
// 写侧只写 `@corps_managed`; 读侧任一代为 "1" 即算 (升级前起的 pane 只有旧标记)。
export const PANE_MARK = `@${BRAND}_managed`;
export const PANE_MARKS: readonly string[] = BRANDS.map((b) => `@${b}_managed`);
/** tmux 格式串: 现行标记非空取现行, 否则依次取旧代 —— 一个字段, 调用方按 `=== "1"` 判。 */
export const PANE_MARK_FORMAT = PANE_MARKS.reduceRight((rest, m) => (rest === "" ? `#{${m}}` : `#{?#{${m}},#{${m}},${rest}}`), "");

// ── 请求头 ───────────────────────────────────────────────────────────
// relay / hook / 外部调用方 ↔ daemon: `x-corps-token` / `x-corps-pane` / `x-corps-session` / `x-corps-relay` / `x-corps-ext` / `x-corps-ext-token`。
// 写侧只发 `x-corps-*`; daemon 读侧现行名优先、旧名回落 (升级前就在跑的 pane 的 relay 进程仍发旧头)。
export const headerNames = (suffix: string): string[] => BRANDS.map((b) => `x-${b}-${suffix}`);
export const header = (suffix: string): string => headerNames(suffix)[0]!;
/** 读侧: 从一个 header 取值函数里按现行 → 旧代取第一个非空的。 */
export const headerFrom = (get: (name: string) => string | undefined, suffix: string): string | undefined =>
  headerNames(suffix).map(get).find((v) => v !== undefined && v !== "");

// ── 自家 CLI 命令 ────────────────────────────────────────────────────
// `corps` / `corps-cli` / `cli/corps.sh` (旧代 `agentteam` / `wezard`) 的调用: 只认命令名在开头 (可带路径), 后面接空白或结尾。
const SELF_CLI_RE = new RegExp(`^\\s*(?:[^\\s]*/)?(?:${BRAND_ALT})(?:-cli)?(?:\\.sh)?(?:\\s|$)`);
export const isSelfCliCommand = (command: string): boolean => SELF_CLI_RE.test(command);

// ── 技能 / 插件命名空间 ──────────────────────────────────────────────
// `Skill` 工具的 skill 名形如 `corps:audit`; 读侧各代命名空间都认 (旧 transcript / 旧 pane 的 `wezard:*`)。
export const skillIsOurs = (skill: string): boolean => BRANDS.some((b) => skill.startsWith(`${b}:`));

// ── 品牌 emoji (BRAND_EMOJI, 进 IM) 与档位 emoji (TIER_EMOJI, 只给 rolepage) ───────────────────
// 进 IM 的回复头是 `🫡 名字：` —— 🫡 (BRAND_EMOJI) 对所有成员一样, 不随档位变。档位 emoji 按成员的档位
// (WizardRecord.tier) 取一个人物 emoji, 像军人按军阶戴不同的帽子, **只在 rolepage 展示** (头像 / 图例), 不进任何消息正文。
// 读侧 (解析回复头 / 点名 / 提及) 认「🫡 + 这五个档位 emoji + 旧版的 🧙 (含 man-mage 全序列)」—— 存量 transcript / 账本行 /
// 引用气泡带着旧头。**这是全仓唯一写这些 emoji 字面量的地方**, 别处用 `BRAND_EMOJI` / `tierEmoji()` / `SIGIL_SRC`;
// 浏览器端 (web/chat.js) 经 chat-render 注入的 `WZ.tierEmoji` 取同一份档位表。
// 全部是 Unicode ≤ 11 的人物 / 头饰 (🧑‍✈️ 是 ZWJ 序列: 🧑 + U+200D + ✈ + VS16)。
export const TIER_EMOJI: Readonly<Record<string, string>> = {
  ultra: "\u{1F934}",                    // 🤴 只做策略判断
  hard: "\u{1F9D1}‍✈️",   // 🧑‍✈️
  standard: "\u{1F46E}",                 // 👮 (回落)
  light: "\u{1F920}",                    // 🤠
  mini: "\u{1F477}",                     // 👷
};
/** corps 的品牌 emoji 🫡: **进 IM 的回复头** (`🫡 名字：`、卡片 Source、created 确认、/help …) 一律用它, 所有成员同一个、不随档位变。
 *  全仓唯一写这个字面量的地方; 档位 emoji (TIER_EMOJI) 只给 rolepage 展示用。读侧 SIGIL_SRC 认它。 */
export const BRAND_EMOJI = "\u{1FAE1}";
/** 档位未知 / 老记录 / 人 / 系统 → standard 的那个。 */
export const DEFAULT_TIER = "standard";
/** 档位 → emoji; 没有这个档位 (undefined / 自定义档名 / 原型链上的键) 一律回落 standard。
 *  会被 toString 原样送进浏览器 (chat-render 的 `WZ`), 所以只引用 `TIER_EMOJI` / `DEFAULT_TIER` 两个全局名。 */
export const tierEmoji = (tier?: string): string =>
  tier !== undefined && Object.prototype.hasOwnProperty.call(TIER_EMOJI, tier) ? TIER_EMOJI[tier]! : TIER_EMOJI[DEFAULT_TIER]!;

/** 旧版记号: 中性单体 mage 🧙 (U+1F9D9), 旧 man-mage 序列的 ZWJ + ♂ + VS16 段可缺 (存量 transcript / 引用气泡 / 旧账本)。 */
export const LEGACY_MAGE_SRC = "\\uD83E\\uDDD9(?:\\u200D\\u2642\\uFE0F?)?";
/** 一个 emoji 的正则源: 码元逐个转义成 `\uXXXX` (代理对写法在带 / 不带 `u` 旗标的正则里都认), VS16 (U+FE0F) 可缺。 */
const emojiSrc = (e: string): string => {
  const bare = e.replace(/\uFE0F/g, "");
  return Array.from({ length: bare.length }, (_, i) => `\\u${bare.charCodeAt(i).toString(16).toUpperCase().padStart(4, "0")}`).join("") + "\\uFE0F?";
};
/** 读侧: 任一档位 emoji 或旧 🧙 的非捕获组正则源。按序列整体匹配 (🧑‍✈️ 不会被拆成 🧑 + ✈)。 */
export const SIGIL_SRC = `(?:${[...Object.values(TIER_EMOJI).map(emojiSrc), emojiSrc(BRAND_EMOJI), LEGACY_MAGE_SRC].join("|")})`;
