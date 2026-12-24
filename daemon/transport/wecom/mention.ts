// 「人 @ 了机器人」的判定与 @ 文本剥离 (纯函数)。从两处现行规则抽出来, 原处不改 (本节点不接线):
//   - daemon/inbound.ts: mentionRe / detectBotName / stripName / botNameIn / maybeStripMentions / atBot (群里按 botNames 文本剥离)
//   - daemon/channel.ts ingest: 频道正文里 `${inline_mention:<id>}` 结构化标记 + 文本 @ + 帖级「@ 了别人」判定
// 与 inbound.ts 的一致性由 tests/transport-wecom.test.ts 对一组语料逐条比对 (atBot 是导出的, 剥离结果与它的行为对得上)。
import {
  BUILTIN_BOT_NAMES, addressedElsewhere, hasBareMention, leadsWithName, mentionIds, mentionedOthers, mentionsSelf,
} from "../../../shared/mention-filter.js";

export interface MentionCtx {
  /** `wrc.botNames` (不含内置名)。 */
  botNames: readonly string[];
  /** 本机器人的 aibotid (cfg.bot.botId): 频道结构化 @ 点的是它 = 点名本机器人。 */
  botId?: string;
}

/** 消息所在场景 (从帧里读出来的两个布尔): 群里才做「第一个不像文件的 @token 就是机器人名」的猜测; 频道原生帧本就冲着机器人。 */
export interface MentionScene { group: boolean; channel: boolean }

const MENTION_RE = "(^|\\s)@NAME(?=\\s|$)";
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const mentionRe = (name: string): RegExp => new RegExp(MENTION_RE.replace("NAME", escapeRe(name)), "giu");
/** 扩展名形状的裸 token: `@README.md` 是文件, 不是人。 */
const looksLikeFile = (name: string): boolean => /\.[A-Za-z0-9]{1,8}$/u.test(name);

/** 这条消息里的机器人名 —— 第一个不像文件的 @token (候选 token 不含 `/` `\`, 所以 `@src/foo.ts` 进不来)。 */
const detectBotName = (text: string): string | undefined =>
  [...text.matchAll(new RegExp(MENTION_RE.replace("NAME", "([^\\s/\\\\]+)"), "gu"))]
    .map((m) => m[2] ?? "")
    .find((n) => n && !looksLikeFile(n));

/** 剥掉 `@name` 的每一次出现; 分隔符留着免得吃掉换行, 收尾清每行尾随空白。 */
const stripName = (text: string, name: string): string =>
  text.replace(mentionRe(name), "$1").replace(/[^\S\n]{2,}/g, " ").replace(/[^\S\n]+$/gmu, "").trim();

const allNames = (c: MentionCtx): string[] => [...BUILTIN_BOT_NAMES, ...c.botNames.filter(Boolean)];

/** 这条消息里认定的机器人名: 配置 / 内置名优先, 群里再退到第一个不像文件的 @token (单聊里的 @ 都是正文)。 */
const botNameIn = (c: MentionCtx, s: MentionScene, text: string): string | undefined =>
  allNames(c).find((n) => mentionRe(n).test(text)) ?? (s.group ? detectBotName(text) : undefined);

/** 剥掉机器人 @ (≡ inbound.ts maybeStripMentions)。 */
export const stripBotMention = (c: MentionCtx, s: MentionScene, text: string): string => {
  const name = botNameIn(c, s, text);
  return name ? stripName(text, name) : text.trim();
};

/** 人 @ 了机器人 (≡ inbound.ts atBot): 频道原生帧 (企微只为 @ 的那一句发) 或正文里真有一个机器人名。 */
export const mentionsBotIn = (c: MentionCtx, s: MentionScene, text: string): boolean => s.channel || !!botNameIn(c, s, text);

/** 群里这句 @ 了别人而没 @ 本机器人 → 被艾特的名字 (≡ inbound.ts addressesOthersOnly 的判据; 单聊 / 频道原生帧恒空)。 */
export const othersMentionedIn = (c: MentionCtx, s: MentionScene, text: string): string[] =>
  !s.group || s.channel ? [] : addressedElsewhere(c.botNames, text);

// ── 频道帖 / 评论 (channel.ts ingest) ───────────────────────────────────────────

/** 频道正文的 @ 判定。raw = 带 `${inline_mention:<id>}` 标记的原始 content, text = 清洗后的正文。
 *  点名本机器人: 事件本身标了 mention:"bot" (topic_at_bot) / 结构化标记里有本机器人 id / 开头没点 `.name` 而文本 @ 了机器人名;
 *  点名别人: 开头没点 `.name` 时, 结构化标记里别人的 id, 或没 id 的裸标记 (`<inline_mention>`), 或文本 @ 了别人。 */
export const topicMention = (c: MentionCtx, raw: string, text: string, explicitBot = false): { mentionsBot: boolean; mentionsOthers: string[] } => {
  const ids = mentionIds(raw);
  const selfMention = !!c.botId && ids.includes(c.botId);
  const lead = leadsWithName(text);
  const mentionsBot = explicitBot || selfMention || (!lead && mentionsSelf(allNames(c), text));
  if (mentionsBot || lead) return { mentionsBot, mentionsOthers: [] };
  const others = ids.length
    ? ids.filter((id) => id !== c.botId)
    : hasBareMention(raw) ? ["<inline_mention>"] : mentionedOthers(allNames(c), text);
  return { mentionsBot: false, mentionsOthers: others };
};
