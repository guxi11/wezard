// 假飞书 client: 实现 daemon/transport/feishu/client.ts 的 FeishuClient, 所有出站落在 sent[], 入站由 emit* 驱动 —— 测试不联网。
// 事件样例按官方文档的 JSON 写 (嵌套的 {schema, header, event}), 经 flattenEvent 摊平后交给处理器, 与 SDK 派发形状一致。
import pino from "pino";
import { failOf, type Api, type FeishuClient, type FeishuHandlers, type Receiver } from "../../daemon/transport/feishu/client.js";
import { flattenEvent, type LarkCardEvent, type LarkHistoryItem, type LarkMessageEvent } from "../../daemon/transport/feishu/types.js";
import type { Card, HumanLine } from "../../shared/transport.js";
import type { ContractRig } from "./transport-contract.js";
import { createFeishuTransport } from "../../daemon/transport/feishu/transport.js";

export const BOT_OPEN_ID = "ou_bot_self";

export interface Sent {
  id: string;
  how: "create" | "reply";
  to?: Receiver;
  replyTo?: string;
  inThread?: boolean;
  msgType: string;
  content: string;
}

export interface FakeLark {
  client: FeishuClient;
  sent: Sent[];
  patches: Array<{ id: string; content: string }>;
  removed: string[];
  uploads: Array<{ kind: "image" | "file"; path: string; fileType?: string; name?: string }>;
  handlers(): FeishuHandlers | undefined;
  /** 让下一次 create / reply 失败。 */
  breakNext(retryable?: boolean): void;
  /** 之后的 patch 一律回 230031 (超 14 天)。 */
  expirePatches(): void;
  /** 让 botInfo 失败 (默认不可重试 = 凭据错)。 */
  failBotInfo(retryable?: boolean): void;
  history: LarkHistoryItem[];
  /** list 收到的每次调用参数 (断言按群 / 按话题拉)。 */
  listCalls: Array<{ container: { type: string; id: string }; limit: number }>;
  /** chat_id → 群信息 (chatInfo 回它; 缺 = 失败); chatInfoCalls = 被问过几次 (缓存断言)。 */
  chats: Record<string, { chat_mode?: string; group_message_type?: string }>;
  chatInfoCalls: string[];
  /** 根消息 id → thread_id (threadOf 回它)。 */
  threads: Record<string, string>;
  names: Record<string, string>;
  closed(): boolean;
}

export const createFakeLark = (): FakeLark => {
  const sent: Sent[] = [];
  const patches: FakeLark["patches"] = [];
  const removed: string[] = [];
  const uploads: FakeLark["uploads"] = [];
  const history: LarkHistoryItem[] = [];
  const listCalls: FakeLark["listCalls"] = [];
  const chats: FakeLark["chats"] = {};
  const chatInfoCalls: string[] = [];
  const threads: Record<string, string> = {};
  const names: Record<string, string> = {};
  let h: FeishuHandlers | undefined;
  let broken: { retryable: boolean } | undefined;
  let expired = false;
  let botFail: { retryable: boolean } | undefined;
  let closed = false;
  let n = 0;
  const nextId = (): string => `om_fake${++n}`;

  const out = (s: Omit<Sent, "id">): Api<{ messageId: string }> => {
    if (broken) {
      const b = broken;
      broken = undefined;
      return failOf("fake: send broken", { code: b.retryable ? 230020 : 230027 });
    }
    const id = nextId();
    sent.push({ id, ...s });
    return { ok: true, messageId: id };
  };

  const client: FeishuClient = {
    api: {
      botInfo: async () => (botFail ? failOf("fake: invalid app secret", { code: botFail.retryable ? 99991400 : 10003 }) : { ok: true, openId: BOT_OPEN_ID, name: "wezard" }),
      create: async (to, msgType, content) => out({ how: "create", to, msgType, content }),
      reply: async (replyTo, msgType, content, inThread) => out({ how: "reply", replyTo, inThread, msgType, content }),
      patch: async (id, content) => (expired ? failOf("Message can only be modified within 14 days after sending.", { code: 230031 }) : (patches.push({ id, content }), { ok: true })),
      remove: async (id) => { removed.push(id); return { ok: true }; },
      uploadImage: async (path) => (path.includes("huge") ? failOf("图片超过 10MB") : (uploads.push({ kind: "image", path }), { ok: true, key: `img_${uploads.length}` })),
      uploadFile: async (path, fileType, name) => (uploads.push({ kind: "file", path, fileType, name }), { ok: true, key: `file_${uploads.length}` }),
      download: async ({ messageId, key, dest }) => (key.startsWith("file_missing") ? failOf("resource not found", { code: 234001 }) : { ok: true, path: `${dest}#${messageId}` }),
      list: async ({ container, limit }) => (listCalls.push({ container, limit }), { ok: true, items: history }),
      chatInfo: async (id) => (chatInfoCalls.push(id), chats[id] ? { ok: true, info: chats[id]! } : failOf("chat not found", { code: 232006 })),
      threadOf: async (id) => ({ ok: true, threadId: threads[id] ?? "" }),
      userName: async (id) => (names[id] ? { ok: true, name: names[id]! } : failOf("no permission", { code: 99991672 })),
    },
    connect: async (handlers) => {
      h = handlers;
      closed = false;
      handlers.lifecycle("up");
      return { close: () => { closed = true; handlers.lifecycle("down"); } };
    },
  };

  return {
    client, sent, patches, removed, uploads, history, listCalls, chats, chatInfoCalls, threads, names,
    handlers: () => h,
    breakNext: (retryable = true) => { broken = { retryable }; },
    expirePatches: () => { expired = true; },
    failBotInfo: (retryable = false) => { botFail = { retryable }; },
    closed: () => closed,
  };
};

// ── 官方文档形状的事件 fixture ───────────────────────────────────────────────

/** im.message.receive_v1 —— 照 https://open.feishu.cn/document/server-docs/im-v1/message/events/receive 的事件体示例。 */
export const messageEventFixture = (over: { message?: Partial<LarkMessageEvent["message"]>; sender?: Partial<LarkMessageEvent["sender"]>; eventId?: string } = {}): unknown => ({
  schema: "2.0",
  header: {
    event_id: over.eventId ?? "5e3702a84e847582be8db7fb73283c02",
    event_type: "im.message.receive_v1",
    create_time: "1608725989000",
    token: "rvaYgkND1GOiu5MM0E1rncYC6PLtF7JV",
    app_id: "cli_9f5343c580712544",
    tenant_key: "2ca1d211f64f6438",
  },
  event: {
    sender: {
      sender_id: { union_id: "on_8ed6aa67826108097d9ee143816345", user_id: "e33ggbyz", open_id: "ou_alice" },
      sender_type: "user",
      tenant_key: "736588c9260f175e",
      ...over.sender,
    },
    message: {
      message_id: "om_5ce6d572455d361153b7cb51da133945",
      create_time: "1609073151345",
      update_time: "1687343654666",
      chat_id: "oc_1",
      chat_type: "group",
      message_type: "text",
      content: JSON.stringify({ text: "@_user_1 hello" }),
      mentions: [{ key: "@_user_1", id: { union_id: "on_bot", user_id: "", open_id: BOT_OPEN_ID }, name: "wezard", tenant_key: "736588c9260f175e", mentioned_type: "bot" }],
      ...over.message,
    },
  },
});

/** card.action.trigger —— 照 https://open.feishu.cn/document/feishu-cards/card-callback-communication 的回调体示例。 */
export const cardEventFixture = (a: {
  value?: unknown; tag?: string; option?: string; form_value?: Record<string, unknown>; messageId?: string; eventId?: string; createTime?: string;
}): unknown => ({
  schema: "2.0",
  header: {
    event_id: a.eventId ?? "f7984f25108f8137722bb63c00000001",
    token: "066zT6pS4QCbgj5Do145GfDbbag00000",
    create_time: a.createTime ?? "1603977298000000",
    event_type: "card.action.trigger",
    tenant_key: "2df73991750",
    app_id: "cli_a5fb0ae6a4000000",
  },
  event: {
    operator: { tenant_key: "2df73991750", user_id: "867", open_id: "ou_alice", union_id: "on_cad4860e7af114fb4ff6c5d496d00000" },
    token: "c-295ee57216a5dc9de90fefd0aadb4b1d7d00000",
    action: { value: a.value, tag: a.tag ?? "button", ...(a.option !== undefined ? { option: a.option } : {}), ...(a.form_value ? { form_value: a.form_value } : {}), name: "Button_lvkepfu3" },
    host: "im_message",
    context: { open_message_id: a.messageId ?? "om_574d639e4a44e4dd646eaf628e200000", open_chat_id: "oc_1" },
  },
});

export const asMessageEvent = (raw: unknown): LarkMessageEvent => flattenEvent<LarkMessageEvent>(raw);
export const asCardEvent = (raw: unknown): LarkCardEvent => flattenEvent<LarkCardEvent>(raw);

// ── 契约 rig ────────────────────────────────────────────────────────────────

const textOf = (s: Sent): { kind: "text" | "card"; text: string } => {
  const c = JSON.parse(s.content) as Record<string, unknown>;
  if (s.msgType === "interactive") {
    const title = (c.header as { title?: { content?: string } } | undefined)?.title?.content;
    return { kind: "card", text: title ?? "(card)" };
  }
  if (s.msgType === "post") return { kind: "text", text: ((c.zh_cn as { content: Array<Array<{ text: string }>> }).content[0]![0]!).text };
  return { kind: "text", text: `[${s.msgType}]` };
};

export const createFeishuRig = (opts: { inboxDir?: string } = {}): ContractRig & { fake: FakeLark } => {
  const fake = createFakeLark();
  const transport = createFeishuTransport({
    cfg: { appId: "cli_a5fb0ae6a4000000", appSecret: "secret", domain: "feishu", botName: "" },
    log: pino({ level: "silent" }),
    client: fake.client,
    inboxDir: opts.inboxDir ?? "/tmp/wezard-feishu-test-inbox",
  });
  let k = 0;
  return {
    fake,
    transport,
    rooms: { group: "feishu:chat:oc_1", direct: "feishu:user:ou_alice", thread: "feishu:thread:oc_1/om_root1" },
    foreign: ["dm:w000000000001|w000000000002", "adhoc:abcdef01", "slack:chat:x", "chat:wrABC", "user:alice"],
    badRef: { kind: "file", ref: "om_x/file_missing", data: { type: "file" } },
    emitMessage: async (over: Partial<HumanLine> = {}) => {
      const text = over.text ?? "hello";
      fake.handlers()!.message(asMessageEvent(messageEventFixture({
        eventId: `ev${++k}`,
        message: { message_id: `om_in${k}`, content: JSON.stringify({ text: `@_user_1 ${text}` }) },
      })));
    },
    emitClick: async (card: Card, key: string, ids?: string[]) => {
      const sentCard = fake.sent.find((s) => s.msgType === "interactive" && s.content.includes(`"c":"${card.id}"`));
      const multi = card.choice?.multi ?? false;
      fake.handlers()!.card(asCardEvent(cardEventFixture({
        eventId: `cb${++k}`,
        value: { wz: 1, c: card.id, k: key },
        ...(ids && card.choice ? { form_value: { [card.choice.name]: multi ? ids : ids[0] } } : {}),
        ...(sentCard ? { messageId: sentCard.id } : {}),
      })));
    },
    outboxView: () => fake.sent.map(textOf),
    breakSend: () => fake.breakNext(true),
    expireCardWindow: () => fake.expirePatches(),
  };
};
