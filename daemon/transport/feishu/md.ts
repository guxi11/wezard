// 中立 markdown → 飞书出站文本 (纯函数)。
// 飞书方言选 post 富文本里的 `md` 标签 (CommonMark 0.31 + GFM: 表格 / 任务列表 / 删除线 / 代码块), 而不是 text: text 只有极少样式标签。
// 官方文档: https://open.feishu.cn/document/server-docs/im-v1/message-content-description/create_json (「富文本 post · md 标签」)
// 所以「中立 md → lark md」几乎是恒等, 只做换行归一; 真正要紧的是**分块** —— 且不能把围栏代码块劈成两半。
const enc = (s: string): number => Buffer.byteLength(s, "utf8");

/** 归一换行、去尾空白; 飞书拒绝空文本。 */
export const toLarkMd = (md: string): string => md.replace(/\r\n?/g, "\n").replace(/\n{4,}/g, "\n\n\n").trimEnd();

const FENCE = /^\s*(`{3,}|~{3,})/;
const CLOSE = "\n```";

/** 按码点切一行, 每段不超过 max 字节。 */
const cutLine = (line: string, max: number): string[] => {
  const out: string[] = [];
  let cur = "";
  for (const ch of line) {
    if (cur && enc(cur + ch) > max) { out.push(cur); cur = ""; }
    cur += ch;
  }
  return cur ? [...out, cur] : out;
};

/** 按 UTF-8 字节分块 (每块 ≤ max): 优先在换行处断; 断在围栏代码块里时, 本块补上收尾围栏、下一块重开同一围栏。 */
export const chunkMd = (md: string, max: number): string[] => {
  if (enc(md) <= max) return md ? [md] : [];
  const out: string[] = [];
  let cur: string[] = [];
  let size = 0;
  let open: string | undefined; // 当前打开的围栏行 (原样)
  const flush = (): void => {
    if (!cur.length) return;
    out.push(cur.join("\n") + (open ? CLOSE : ""));
    cur = open ? [open] : [];
    size = open ? enc(open) : 0;
  };
  for (const line of md.split("\n")) {
    const f = FENCE.exec(line);
    const openAfter = f ? (open ? undefined : line) : open;
    const reserve = openAfter ? enc(CLOSE) : 0;
    const budget = max - reserve - (open ? enc(open) + 1 : 0) - 1;
    for (const piece of enc(line) > budget ? cutLine(line, Math.max(16, budget)) : [line]) {
      const add = enc(piece) + (cur.length ? 1 : 0);
      if (cur.length && size + add + reserve > max) flush();
      size += enc(piece) + (cur.length ? 1 : 0);
      cur.push(piece);
    }
    open = openAfter;
  }
  if (cur.length) out.push(cur.join("\n"));
  return out;
};

/** 只有文本引用 (没有真消息 id) 时, 把引用画成 md 引用块放在正文前。 */
export const quoteBlock = (text: string): string => text.trim().split("\n").map((l) => `> ${l}`).join("\n");

/** post 消息的 content (字符串化的 JSON)。 */
export const postContent = (md: string): string => JSON.stringify({ zh_cn: { content: [[{ tag: "md", text: md }]] } });
