// 中立 Card 的纯函数: 无原生卡片的传输 (cards:"menu" / "none") 用的「编号菜单」降级。
// 思路同 shared/wx-text.ts 的 renderCard / parseMenuReply / clickOf (那套吃企微 template_card, 这里吃中立 Card),
// 但不改它: weixin 适配器接线时再决定要不要切到这里。
//
// 与 wx-text 的差别 (有意的):
//  - 终态 (inert) 按钮不进菜单, 只当状态行 —— wx-text 把「✅ 已通过」也编成【1】, 人回 1 会合成一次无用点击;
//  - 链接保留成 markdown 链接 (方言转换归适配器; 微信的 wxMarkdown 会再把链接剥成文字);
//  - 次要菜单 (action_menu) 默认不进编号, 与今天 renderCard 保持一致; opts.secondary 打开后编在按钮之后。
import { parseMenuReply } from "./wx-text.js";
import type { Card, Selection } from "./transport.js";

export interface MenuOpts {
  /** 回数字时带的短码 (多张卡并存时分辨回的是哪张)。 */
  code?: string;
  /** 把 card.menu 的次要动作也编进菜单 (默认不编)。 */
  secondary?: boolean;
}

/** 数字菜单背后的映射: 回第 n 项 = 哪个 key / 哪个选项 id。 */
export type CardMenu =
  | { kind: "none" }
  | { kind: "button"; entries: Array<{ key: string; label: string }> }
  | { kind: "vote"; question: string; multi: boolean; submitKey: string; entries: Array<{ id: string; label: string }> };

const strip = (s: string): string => s.trim();

/** 卡片上能让人「回数字」作答的东西。 */
export const cardMenuOf = (c: Card, o: MenuOpts = {}): CardMenu => {
  const buttons = (c.buttons ?? []).filter((b) => !b.inert).map((b) => ({ key: b.key, label: b.label }));
  const secondary = o.secondary ? (c.menu?.items ?? []).map((i) => ({ key: i.key, label: i.label })) : [];
  const entries = [...buttons, ...secondary];
  if (entries.length) return { kind: "button", entries };
  const ch = c.choice;
  if (ch?.options.length) {
    return { kind: "vote", question: ch.name, multi: ch.multi, submitKey: ch.submit.key, entries: ch.options.map((x) => ({ id: x.id, label: x.label })) };
  }
  return { kind: "none" };
};

const howLine = (m: CardMenu, code?: string): string => {
  const tail = code ? ` · 短码 ${code}` : "";
  return m.kind === "none" ? "" : m.kind === "vote" && m.multi ? `回数字作答 (可多选, 如 "1 3")${tail}` : `回数字作答${tail}`;
};

/** 卡片 → 一条纯 markdown 文本: 标题 / 副标题 / 正文 / 引用 / 元信息 / 链接 / 编号菜单 / 作答提示。只认结构不认语义。 */
export const cardToMarkdown = (c: Card, o: MenuOpts = {}): string => {
  const menu = cardMenuOf(c, o);
  const statuses = (c.buttons ?? []).filter((b) => b.inert).map((b) => `→ ${strip(b.label)}`);
  const numbered = (menu.kind === "none" ? [] : menu.entries).map((e, i) => `【${i + 1}】${strip(e.label)}`);
  const optHints = c.choice?.options.filter((x) => x.hint).map((x) => `- ${strip(x.label)} — ${strip(x.hint!)}`) ?? [];
  return [
    c.from?.label && strip(c.from.label),
    c.title && `**${strip(c.title)}**`,
    c.subtitle,
    c.body,
    c.quote?.text && c.quote.text.split("\n").map((l) => `> ${l}`).join("\n"),
    ...(c.facts ?? []).map((f) => `${f.label}: ${f.value}`),
    ...(c.links ?? []).map((l) => `[${l.label}](${l.url})`),
    ...optHints,
    ...statuses,
    numbered.join("  "),
    howLine(menu, o.code),
  ].filter((x): x is string => typeof x === "string" && x.trim() !== "").join("\n");
};

/** 卡片被处理之后的新卡 → 一行回执 (终态按钮 / 提交键文案 / 标题, 取第一个有的)。 */
export const cardAck = (c: Card, code?: string): string => {
  const verdict = c.buttons?.[0]?.label || c.choice?.submit.label || c.title || "已处理";
  return code ? `${code} → ${strip(verdict)}` : strip(verdict);
};

/** 人的数字回复 → 要合成的点击 (key + selections); 不是菜单回复 / 越界 / 单选多填 = undefined。 */
export const menuReplyToAction = (
  c: Card,
  text: string,
  o: MenuOpts = {},
): { code?: string; key: string; selections: Selection[] } | undefined => {
  const r = parseMenuReply(text);
  if (!r) return undefined;
  const m = cardMenuOf(c, o);
  const base = r.code ? { code: r.code } : {};
  if (m.kind === "button") {
    const e = r.picks.length === 1 ? m.entries[(r.picks[0] ?? 0) - 1] : undefined;
    return e ? { ...base, key: e.key, selections: [] } : undefined;
  }
  if (m.kind === "vote") {
    const ids = r.picks.map((p) => m.entries[p - 1]?.id);
    if (!ids.length || ids.some((x) => x === undefined) || (!m.multi && ids.length > 1)) return undefined;
    return { ...base, key: m.submitKey, selections: [{ question: m.question, ids: ids as string[] }] };
  }
  return undefined;
};
