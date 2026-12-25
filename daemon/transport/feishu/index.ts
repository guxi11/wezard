// 飞书传输适配器入口 (agentteam 阶段 2 · P2-feishu)。注册进 daemon 由 P2-integrate 接线: registry.register(createFeishuTransport({ cfg: config.transports.feishu, log })).
export { createFeishuTransport, FEISHU_CAPS, renderHistory, type FeishuOpts } from "./transport.js";
export { renderLarkCard, larkCardJson, actionOfCallback } from "./card.js";
export { humanLineOf, bodyOf, type InboundCtx } from "./inbound.js";
export { chunkMd, toLarkMd } from "./md.js";
export { addrOf, roomOf, owns, humanId, openIdOf, makeAddr, type FeishuAddr } from "./addr.js";
export { flattenEvent } from "./types.js";
export type { FeishuClient, FeishuApi, FeishuHandlers } from "./client.js";
