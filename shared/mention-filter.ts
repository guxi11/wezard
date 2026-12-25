// 群消息「艾特了别人」的判定 (纯函数, 入站在消息进任何 room / monitor 之前用)。
//
// 目标: 消息里有 @, 但没有一个是冲着本机器人的, 剩下的 @ 又确实是在叫人 (不是文件路径 / 资源)
// → 这句话是说给别人的, corps 不接。判定与 inbound 的 stripAt / atBot 刻意分开: 那两个靠
// 「群里第一个不像文件的 @token 就当机器人名」, 而这里要回答的恰恰是「这个 token 是不是本机器人」,
// 只能拿已知的机器人名 (`wrc.botNames` + 内置 corps) 比 —— 机器人名未知时调用方不该拦 (fail-open)。
//
// 一个 `@` 算「叫人」要同时满足:
//   ① 前一个字符不是邮箱 / URL 的组成字符 `[A-Za-z0-9_.%+\-/\\:=?&#~]` —— `a@b.com`、`git@host`、
//      `https://medium.com/@user`、`?u=@x` 都不是艾特。CJK 紧贴 (`你好@张三`) 和 `(@张三)` 算艾特。
//   ② 所在的整词 (按空白切) 不是 `scheme://…` 的 URL。
//   ③ token (`@` 之后到空白 / 下一个 `@` 为止, 去掉尾部标点) 非空, 且不是资源:
//        - 含 `/` 或 `\` (`@src/foo.ts`、`@a/b`、npm scope `@types/node`)
//        - 以扩展名结尾 `.xxx` (1~8 个字母数字: `@foo.ts`、`@README.md`、`@.env`、`@bob.com`)
//      边界假设: 带点的真人名 (`@john.smith`) 会被当成文件 → 不拦 (宁可放过, 不误杀); 机器人 /
//      群成员名里没有点与斜杠。
//   ④ 「全员」(`@all` / `@everyone` / `@here` / `@所有人`) 也冲着本机器人, 当作艾特了机器人。
//   ⑤ 围栏代码块 (```…```) 与行内代码 (`…`) 里的 @ 不算 (`@Override`、`@Component` 之类注解)。
//   ⑥ 企微选中式 @ 的零宽分隔: 渲染成 `@名字` + U+200B (常翻倍) + 人接着打的字 (频道帖 / 评论
//      实录 `@项目助手​/log`)。JS 的 `\s` 不认 U+200B —— 不归一, 名字会与后面的字黏成一个
//      token: 人给那个机器人打的 `/log` 让 token 成路径形状, 被 ③ 的资源判据剔掉, 门便以为
//      没叫任何人而放行 (2026-12-01 三条 `@项目助手​/log` 照此进了 monitor)。归一成空格 =
//      名字止于零宽处, 后面的字另起一词。
// 艾特本机器人 = token 以某个机器人名开头, 且其后不是名字字符 (中文紧贴 `@corps请看` 仍认, `@corpsx` 不认)。

import { BUILTIN_BOT_NAMES } from "./brand-ids.js";
import { nameTokenRe, unlinkTags } from "./session-label.js";

const NAME_CHAR = /[A-Za-z0-9_]/u;
const BEFORE_BLOCK = /[A-Za-z0-9_.%+\-/\\:=?&#~]/u;
const URL_WORD = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//u;
const TRAIL_PUNCT = /[\s,.;:!?)\]}>'"，。；：！？、）】》」』”’…]+$/u;
const EXT_SHAPE = /\.[A-Za-z0-9]{1,8}$/u;
const EVERYONE = new Set(["all", "everyone", "here", "所有人"]);

/** token 是文件路径 / 包名 / 域名这类资源。 */
export const looksLikeResource = (token: string): boolean => /[/\\]/u.test(token) || EXT_SHAPE.test(token);

const stripCode = (text: string): string => text.replace(/```[\s\S]*?```/gu, " ").replace(/`[^`\n]*`/gu, " ");

/** 企微选中式 @ 后面的零宽分隔 (⑥): 名字与人在其后打的字之间的 U+200B 一族。 */
const ZW_SEP = /[\u200b-\u200d\u2060\ufeff]/gu;

/** 正文里每个「像在叫人」的 @token (已去尾标点, 未剔资源)。 */
const atTokens = (text: string): string[] =>
  stripCode(text.replace(ZW_SEP, " ")).split(/\s+/u).filter((w) => w && !URL_WORD.test(w)).flatMap((w) =>
    [...w.matchAll(/@/gu)]
      .filter((m) => !((m.index ?? 0) > 0 && BEFORE_BLOCK.test(w[(m.index ?? 0) - 1] ?? "")))
      .map((m) => (w.slice((m.index ?? 0) + 1).split("@")[0] ?? "").replace(TRAIL_PUNCT, ""))
      .filter(Boolean));

const isBot = (botNames: readonly string[], token: string): boolean =>
  EVERYONE.has(token.toLowerCase()) ||
  botNames.some((n) => {
    const name = n.toLowerCase();
    const t = token.toLowerCase();
    return !!name && t.startsWith(name) && !(NAME_CHAR.test(name.at(-1) ?? "") && NAME_CHAR.test(t[name.length] ?? ""));
  });

/** 这句话里「叫的是别人」的 @ 名字: 有艾特本机器人 → 空 (放行); 否则 = 剔掉资源后剩下的 @token。 */
export const mentionedOthers = (botNames: readonly string[], text: string): string[] => {
  const tokens = atTokens(text);
  return tokens.some((t) => isBot(botNames, t)) ? [] : tokens.filter((t) => !looksLikeResource(t));
};

/** 这句话是说给别人的 (有人被艾特, 且没有一个是本机器人)。 */
export const addressesOthers = (botNames: readonly string[], text: string): boolean => mentionedOthers(botNames, text).length > 0;

/** 这句话里明确点了本机器人 (token 是机器人名 / 全员)。与 `addressedElsewhere` 的区别:
 *  它回答「有没有冲我来的 @」而不是「该不该拦」—— 帖级闩锁靠它认「明确 @ corps」这条解除信号。 */
export const mentionsSelf = (botNames: readonly string[], text: string): boolean =>
  atTokens(text).some((t) => isBot(botNames, t));

/** 内置机器人名 (恒生效, 与 `wrc.botNames` 合并后才拿来比): 各代品牌名, 来源 shared/brand-ids.ts。 */
export { BUILTIN_BOT_NAMES };

const LEAD_NOISE = /^[\s\u200b-\u200d\u2060\ufeff]+/u;
/** 消息开头点了 `.name` (显式寻址 wizard, 与 inbound 的 parseTag 同一把尺子)。 */
export const leadsWithName = (text: string): boolean => {
  const m = nameTokenRe().exec(unlinkTags(text).replace(LEAD_NOISE, ""));
  return !!m && m.index === 0;
};

/** 频道 content 里的结构化 @ 标记 (`${inline_mention:<id>}`; 裸标记没有 id): 取出被点到的 id。
 *  频道出站 @ 走 inline_mention_list (member.type=1 = 机器人 aibotid, type=0 = 人), 正文里只剩标记。 */
const INLINE_MENTION_ID = /\$\{inline_mention(?::([^}]*))?\}/gu;
export const mentionIds = (raw: string): string[] =>
  [...raw.matchAll(INLINE_MENTION_ID)].map((m) => (m[1] ?? "").trim()).filter(Boolean);
/** 一个结构化标记出现了但没带 id (`${inline_mention}`) —— 说不清点的是谁。 */
export const hasBareMention = (raw: string): boolean => /\$\{inline_mention\}/u.test(raw);
/** 企微 aibotid 的形状 (本机 botId 也是 `aib…`); userid 不是。 */
export const looksLikeBotId = (id: string): boolean => /^aib/u.test(id);

/** 入站 / 频道落行共用的门: 返回「被艾特的别人」(非空 = 该丢)。放行 (空): `wrc.botNames` 没配 —— 机器人叫什么
 *  消息里没有字段, 认不出「是不是我」就不拦 (inbound 的 detectBotName 把任何第一个不像文件的 @token 当机器人名,
 *  所以没配名字时 @ 真名与 @ 别人无从区分); 开头点了 `.name`; 其余按 mentionedOthers。 */
export const addressedElsewhere = (configuredBotNames: readonly string[], text: string): string[] => {
  const configured = configuredBotNames.filter(Boolean);
  return !configured.length || leadsWithName(text) ? [] : mentionedOthers([...BUILTIN_BOT_NAMES, ...configured], text);
};
