// 企微适配器的公共面。本节点没有调用方 (见 transport.ts 文件头), 后续 cut-* 节点从这里取。
export { createWecomTransport, WECOM_CARD_UPDATE_WINDOW_MS, WECOM_PLACEHOLDER_WINDOW_MS, type TopicRoomFacts, type WecomDeps } from "./transport.js";
export { defaultWecomAddr, makeNamedWecomAddr, wecomAddrOf, wecomOwns, wecomRoomOf, type NamedWecomAddr } from "./addr.js";
export { DEFAULT_LIMITS, cardActionOf, cardPrelude, renderTemplateCard, selectionsOf, styleOf, type RenderLimits, type WecomClickHandle } from "./card.js";
export { humanLineOf, humanLineOfTopic, quoteText, wecomHandleOf, type InboundCtx, type TopicHuman } from "./inbound.js";
export { mentionsBotIn, othersMentionedIn, stripBotMention, topicMention, type MentionCtx, type MentionScene } from "./mention.js";
export type { Frame } from "./frame.js";
