import { headed, rawTagHeader, resolveTagTarget, said, tagHead, tagUrlsOf, targetOfTagUrl } from "./session-label.js";

export interface MessageFooterPolicy {
  principal: string;
  url?: string;
}

// 尾部 = 一条或多条 `[<记号>](url)`, 空格相隔、落在正文最后。第 i 条的记号固定取 FOOTER_GLYPHS[i]
// (第一条 ✦, 往后依次换别的, 用完循环) —— 链接本身不带名字, 配置也只是 URL 列表。
// 第一条是主入口, 身份 (发话人) 由它认; 其余是同一张票据在别的入口上的副本。
// ✨ 是老版记号, 不在其内 (按正文算, 见测试)。
export const FOOTER_GLYPHS = ["✦", "🌐", "🔗", "📎", "🧭", "🚪"] as const;
const GLYPH_SRC = FOOTER_GLYPHS.join("|");
const FOOTER_LINK = new RegExp(`\\[(?:${GLYPH_SRC})\\]\\(([^\\n)]*)\\)`, "gu");
const FOOTER_BLOCK = new RegExp(`(?:\\n\\s*|[ \\t]+)?(?:\\[(?:${GLYPH_SRC})\\]\\([^\\n)]*\\)[ \\t]*)+\\s*$`, "u");

/** 正文末尾那一串尾部链接 (按出现序); 没有 = []。 */
export const footerLinks = (content: string): string[] =>
  [...(FOOTER_BLOCK.exec(content)?.[0] ?? "").matchAll(FOOTER_LINK)].map((m) => m[1]!);
const footerUrl = (content: string): string | undefined => footerLinks(content)[0];

/** 头上自带的链接 (本轮 turn 的票据) 决定票据, 入口取发话人的全部入口: 其余几条换上同一张票据。
 *  发话人没有入口 (名册 / 票据拿不到) 就只挂头上那一条。 */
const withTicketOf = (links: readonly string[], headUrl: string): string[] => {
  if (!links.length) return [headUrl];
  const id = ((): string | null => { try { return new URL(headUrl).searchParams.get("id"); } catch { return null; } })();
  const retick = (l: string): string => {
    if (!id) return l;
    const u = new URL(l);
    return u.searchParams.get("id") === id ? l : (u.searchParams.set("id", id), u.toString());
  };
  return links.map((l, i) => (i === 0 ? headUrl : retick(l)));
};
/** 尾部的 markdown: 第 i 条用第 i 个记号。 */
export const renderFooter = (links: readonly string[]): string =>
  links.map((url, i) => `[${FOOTER_GLYPHS[i % FOOTER_GLYPHS.length]}](${url})`).join(" ");

const endsWithClosedFence = (content: string): boolean => {
  const lines = content.split("\n");
  const open = lines.reduce<{ char: string; size: number } | undefined>((fence, line) => {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (!marker) return fence;
    const token = marker[1]!;
    if (!fence) return { char: token[0]!, size: token.length };
    return token[0] === fence.char && token.length >= fence.size && !marker[2]!.trim() ? undefined : fence;
  }, undefined);
  return !open && /^\s*(`{3,}|~{3,})\s*$/.test(lines.at(-1) ?? "") &&
    lines.slice(0, -1).some((line) => /^\s*(`{3,}|~{3,})/.test(line));
};

/** 别的 wezard 机器人的出站气泡: `withMessageFooter` 一律以 `[✦](…/role?id=…)` 收尾。
 *  入站拿它认「这不是人说的话」—— 只认形状 (域名/路径前缀不问), 别的 wezard 实例也认得出。 */
const BOT_FOOTER = new RegExp(`\\n?\\s*\\[(?:${GLYPH_SRC})\\]\\(\\s*https?:\\/\\/[^\\s)]*\\/role\\?[^\\s)]*\\)\\s*$`, "u");
export const endsWithBotFooter = (text: string): boolean => BOT_FOOTER.test(text);

/** Only the daemon's trusted ticket resolver can classify a generated footer. */
export const withoutMessageFooter = (content: string): string => {
  const match = FOOTER_BLOCK.exec(content);
  return match && targetOfTagUrl(footerUrl(content)!) ? content.slice(0, match.index).trimEnd() : content;
};

/** 出站**兜底** (不是根治): 模型在派活回包上取 `.name` 拿到 undefined 时会把「已经交给 .undefined」
 *  写进正文 —— 这里在最后一道改写里换成一句人话, 保证企微 / 频道里不再出现 `.undefined`。
 *  根治在回包侧 (mcp/output.ts 的 `said` + chat_ask 的 name / names 不再被 pick 掉); 这一层只认这一种
 *  拼坏的名字 (后面紧跟标识符字符的 `.undefined` 不碰, 那是代码 / 变量名), 账本里的原文也不改 ——
 *  留证据, 只改发给人的那份。 */
export const scrubUndefinedName = (content: string): string =>
  content.replace(/\.undefined(?![A-Za-z0-9_])/g, "一个执行者");

/** Every known sender has a detail footer; only the destination default omits its name header. */
export const withMessageFooter = (content: string, policy?: MessageFooterPolicy): string => {
  content = scrubUndefinedName(content);
  if (!policy) return content;
  const candidate = footerUrl(content);
  const footerTarget = candidate && targetOfTagUrl(candidate);
  const clean = footerTarget ? withoutMessageFooter(content) : content;
  // A previously generated footer owns the identity. A body link at the start stays body content.
  const raw = rawTagHeader(clean);
  const header = !footerTarget || (raw && !raw.url && resolveTagTarget(raw.tag, policy.principal) === footerTarget) ? raw : undefined;
  const sender = footerTarget || (header?.url ? targetOfTagUrl(header.url) : header && resolveTagTarget(header.tag, policy.principal));
  if (!sender) return content;
  // 已带尾部 = 原样复用 (幂等); 头上自带链接 = 以它的票据挂全部入口; 否则挂该发话人的全部入口。
  const links: string[] = footerTarget ? footerLinks(content)
    : header?.url ? withTicketOf(tagUrlsOf(sender), header.url)
    : tagUrlsOf(sender);
  if (!links.length) return content;
  const body = header?.body ?? clean;
  const emptyHeader = footerTarget && rawTagHeader(body);
  const emptySender = emptyHeader && (emptyHeader.url ? targetOfTagUrl(emptyHeader.url) : resolveTagTarget(emptyHeader.tag, policy.principal));
  const payload = emptyHeader && !emptyHeader.body.trim() && emptySender === sender ? "" : body;
  const seq = header?.header.match(/\b\d+\/\d+\b/)?.[0];
  // 这一层是所有出站气泡 (stream / standalone / frozen final) 的最后一道改写: 上游 chatHead 写的头在这里被剥掉重写,
  // 所以署名样式只能在这里定 —— 名字不挂链接, rolepage 入口归尾部 ✦。署名一律裸
  // `🧙 name：`: default / 非 default 都一样 (2026-11-16 人口径, 反引号在企微里渲染成代码样式)。
  const head = [said(tagHead(sender)), seq].filter(Boolean).join(" ");
  const message = headed(head, payload).trimEnd();
  return `${message}${endsWithClosedFence(payload) ? "\n\n" : " "}${renderFooter(links)}`;
};
