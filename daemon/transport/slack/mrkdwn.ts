// Slack mrkdwn 方言的纯函数: 中立 markdown → mrkdwn (出站) / mrkdwn → 纯文本 (入站) / 分块。
// 依据 docs.slack.dev/messaging/formatting-message-text:
//   *bold* _italic_ ~strike~ `code` ```block``` > quote, 链接 <url|label>, 提及 <@U…>, 频道 <#C…|name>,
//   & < > 必须转义成 &amp; &lt; &gt;, 没有标题 / 列表 / 表格语法 (列表靠 `•` 或 `-` + 换行模拟)。
// 文本上限 (chat.postMessage / chat.update 文档): 建议 ≤ 4000 字符, 超过 40000 被截断; section 块的 mrkdwn ≤ 3000 字符。

/** 单条 text 的字符数上限 (文档建议值; 超出会被 Slack 拆成多条 / chat.update 报 msg_too_long)。 */
export const SLACK_TEXT_CHARS = 4000;
/** section / context 里 mrkdwn 文本的字符数上限 (text object 文档)。 */
export const SLACK_BLOCK_TEXT_CHARS = 3000;

const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const unesc = (s: string): string => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** 超过 n 个字符就截断并补 `…` (按 UTF-16 单元数, 对 Slack 的字符数上限是保守的)。 */
export const clip = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, Math.max(0, n - 1))}…`);

// ── 中立 md → mrkdwn ────────────────────────────────────────────────────────
// 先把「内容不能再被格式规则碰」的片段 (代码 / 链接 / 表格) 换成占位符, 剩下的文本转义后再做粗体 / 斜体 / 标题 / 列表,
// 最后把占位符还原。占位符用私有区字符: 输入里本来就有的先抹掉, 免得被误还原。
const OPEN = "";
const CLOSE = "";
const QUOTE = "";
const TOKEN = new RegExp(`${OPEN}(\\d+)${CLOSE}`);
const TOKENS = new RegExp(TOKEN.source, "g");

const isTableLine = (l: string): boolean => /^\s*\|.*\|\s*$/.test(l);
const isTableSep = (l: string): boolean => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l) && l.includes("|");

/** 连续的 markdown 表格行 (含分隔行) 套进代码块: Slack 没有表格, 等宽至少能对齐。 */
const wrapTables = (md: string, stash: (s: string) => string): string => {
  const lines = md.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (isTableLine(lines[i]!) && i + 1 < lines.length && isTableSep(lines[i + 1]!)) {
      const rows: string[] = [];
      while (i < lines.length && isTableLine(lines[i]!)) rows.push(lines[i++]!);
      i--;
      out.push(stash("```\n" + esc(rows.join("\n")) + "\n```"));
    } else out.push(lines[i]!);
  }
  return out.join("\n");
};

export const toMrkdwn = (md: string): string => {
  const store: string[] = [];
  const stash = (s: string): string => { store.push(s); return `${OPEN}${store.length - 1}${CLOSE}`; };

  let s = md.replace(/[-]/g, "").replace(/\r\n?/g, "\n");
  // 1. 围栏代码块 (未闭合的当到文末); 语言标记 Slack 不认, 丢掉
  s = s.replace(/```[^\n]*\n([\s\S]*?)(?:```|$)/g, (_m, code: string) => stash("```\n" + esc(code.replace(/\n$/, "")) + "\n```"));
  s = wrapTables(s, stash);
  // 2. 行内代码、链接、自动链接
  s = s.replace(/`([^`\n]+)`/g, (_m, c: string) => stash("`" + esc(c) + "`"));
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => stash(`<${esc(url)}|${esc(label).replace(/\|/g, "¦")}>`));
  s = s.replace(/<(https?:\/\/[^>\s]+)>/g, (_m, url: string) => stash(`<${esc(url)}>`));
  // 3. 引用行的前导 `>` 先换成记号, 免得被下面的转义吃掉
  s = s.replace(/^([ \t]*)>/gm, `$1${QUOTE}`);
  s = esc(s);
  // 4. 分隔线 / 标题 / 列表 / 粗体 / 斜体 / 删除线 (顺序有讲究: 标题先吃掉里面的粗体, 粗体先于斜体, 否则 `**x**` 会被当成两层斜体)
  s = s.replace(/^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/gm, "──────────");
  s = s.replace(/^#{1,6}[ \t]+(.+?)[ \t]*#*$/gm, (_m, t: string) => stash(`*${t.replace(/\*\*|__/g, "").replace(/\*/g, "")}*`));
  s = s.replace(/^([ \t]*)[-*+][ \t]+/gm, "$1• ");
  s = s.replace(/\*\*(.+?)\*\*/g, (_m, t: string) => stash(`*${t}*`));
  s = s.replace(/(?<![\w])__(.+?)__(?![\w])/g, (_m, t: string) => stash(`*${t}*`));
  s = s.replace(/(?<![*\w])\*(?![\s*])([^*\n]+?)(?<![\s*])\*(?![*\w])/g, "_$1_");
  s = s.replace(/~~(.+?)~~/g, "~$1~");
  // 5. 还原占位符 (可能嵌套: 标题里的行内代码), 再还原引用记号
  for (let i = 0; i < 4 && TOKEN.test(s); i++) s = s.replace(TOKENS, (_m, n: string) => store[Number(n)] ?? "");
  return s.split(QUOTE).join(">");
};

// ── 入站 mrkdwn → 给模型看的纯文本 ───────────────────────────────────────────
export interface FromOpts {
  /** 机器人自己的 user id: 它的 `<@U…>` 提及从文本里剥掉 (同企微按 botNames 剥 @)。 */
  botUserId?: string;
}

/** `<@U1>` / `<@U1|name>` 里的 user id (按出现顺序, 去重)。 */
export const mentionIds = (text: string): string[] =>
  [...new Set([...text.matchAll(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g)].map((m) => m[1]!))];

/** Slack 入站文本 → 纯文本: 提及 / 频道 / 链接 / 特殊提及还原成可读形, 实体反转义。 */
export const fromMrkdwn = (text: string, o: FromOpts = {}): string => {
  const s = text
    .replace(/<@([UW][A-Z0-9]+)(?:\|([^>]*))?>/g, (_m, id: string, name?: string) => (id === o.botUserId ? "" : `@${name || id}`))
    .replace(/<#([CG][A-Z0-9]+)(?:\|([^>]*))?>/g, (_m, id: string, name?: string) => `#${name || id}`)
    .replace(/<!subteam\^([A-Z0-9]+)(?:\|([^>]*))?>/g, (_m, id: string, name?: string) => name || `@${id}`)
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, "@$1")
    .replace(/<!date\^[^|>]*(?:\^[^|>]*)?(?:\|([^>]*))?>/g, (_m, fb?: string) => fb ?? "")
    .replace(/<((?:https?|mailto|tel):[^|>]+)\|([^>]+)>/g, (_m, url: string, label: string) => (label === url || url === `mailto:${label}` || url === `tel:${label}` ? label : `${label} (${url})`))
    .replace(/<((?:https?|mailto|tel):[^>]+)>/g, "$1");
  return unesc(s).replace(/[ \t]{2,}/g, " ").trim();
};

// ── 分块 ────────────────────────────────────────────────────────────────────
export interface ChunkLimits { maxBytes: number; maxChars: number }

const sizeOf = (s: string): { bytes: number; chars: number } => ({ bytes: Buffer.byteLength(s, "utf8"), chars: s.length });
const fits = (s: string, l: ChunkLimits): boolean => {
  const z = sizeOf(s);
  return z.bytes <= l.maxBytes && z.chars <= l.maxChars;
};

/** 按码点硬切 (一行本身就超限时才用)。 */
const hardSplit = (line: string, l: ChunkLimits): string[] => {
  const out: string[] = [];
  let cur = "";
  for (const ch of line) {
    if (cur && !fits(cur + ch, l)) { out.push(cur); cur = ""; }
    cur += ch;
  }
  return cur ? [...out, cur] : out;
};

const FENCE = "```";
const fenceToggles = (line: string): boolean => (line.split(FENCE).length - 1) % 2 === 1;

/** 把已转成 mrkdwn 的文本切成 ≤ 上限的块: 优先在换行处断; 断在代码围栏中间时补 ``` 收口 / 下一块重开, 不让格式串到后面。 */
export const chunkText = (text: string, l: ChunkLimits): string[] => {
  if (fits(text, l)) return text === "" ? [] : [text];
  const room: ChunkLimits = { maxBytes: l.maxBytes - 2 * (FENCE.length + 1), maxChars: l.maxChars - 2 * (FENCE.length + 1) };
  const lines = text.split("\n").flatMap((ln) => (fits(ln, room) ? [ln] : hardSplit(ln, room)));
  const out: string[] = [];
  let cur: string[] = [];
  let open = false; // cur 开头继承的围栏状态
  let fenced = false; // 读到当前行为止, 是否在围栏里
  const flush = (): void => {
    if (!cur.length) return;
    const body = cur.join("\n");
    out.push((open ? `${FENCE}\n` : "") + body + (fenced ? `\n${FENCE}` : ""));
    open = fenced;
    cur = [];
  };
  for (const ln of lines) {
    const probe = [...cur, ln].join("\n");
    if (cur.length && !fits((open ? `${FENCE}\n` : "") + probe + `\n${FENCE}`, l)) flush();
    cur.push(ln);
    if (fenceToggles(ln)) fenced = !fenced;
  }
  flush();
  return out;
};
