// 假 SlackApi: Slack 适配器测试的对端。不联网, 出站落在 posts / updates / uploads, 入站由 emit* 驱动 (经适配器注册的 SocketHandlers)。
// 事件 / payload 的样子照 docs.slack.dev 的样例写 (message / app_mention / block_actions)。
import { isSlackFileUrl, SlackApiError, type PostArgs, type SlackApi, type SocketHandlers, type UploadArgs } from "../../daemon/transport/slack/api.js";
import { parseBlockId, type SlackBlock } from "../../daemon/transport/slack/blocks.js";
import type { Card } from "../../shared/transport.js";

export interface PostedMessage extends PostArgs { ts: string }
export interface UpdatedMessage { channel: string; ts: string; text: string; blocks?: unknown[] }

export const BOT = "U0BOT0001";
export const ALICE = "U0ALICE01";

export interface FakeSlack {
  api: SlackApi;
  posts: PostedMessage[];
  updates: UpdatedMessage[];
  uploads: UploadArgs[];
  opened: string[];
  acks: string[];
  fetched: string[];
  /** 下载内容 (默认 PNG 魔数) / content-type。 */
  fileBody: { buf: Buffer; contentType: string };
  /** 下一次 postMessage 失败。 */
  failNextPost(code: string, retryable?: boolean): void;
  /** 之后的 chat.update 都失败 (模拟 edit_window_closed)。 */
  failUpdates(code: string): void;
  connected(): boolean;
  emitEvent(type: "message" | "app_mention", event: Record<string, unknown>): void;
  emitInteractive(payload: unknown): void;
  emitState(state: "connected" | "disconnected", reason?: string): void;
  /** 按卡 id 找最近一次发出的卡消息。 */
  cardMessage(cardId: string): PostedMessage | undefined;
  /** 造一个对该卡的 block_actions payload: key = 点的按钮 / 提交键 / 菜单项; picks = 选项值 (如 `o:1`)。 */
  clickPayload(card: Card, key: string, picks?: string[], over?: { user?: string; thread_ts?: string }): unknown;
}

const blocksOf = (m: PostedMessage): SlackBlock[] => (m.blocks ?? []) as SlackBlock[];

export const createFakeSlack = (): FakeSlack => {
  const posts: PostedMessage[] = [];
  const updates: UpdatedMessage[] = [];
  const uploads: UploadArgs[] = [];
  const opened: string[] = [];
  const acks: string[] = [];
  const fetched: string[] = [];
  let handlers: SocketHandlers | undefined;
  let failPost: SlackApiError | undefined;
  let failUpd: string | undefined;
  let n = 0;
  const ts = (): string => `1700000${String(++n).padStart(3, "0")}.${String(n).padStart(6, "0")}`;
  const fileBody = { buf: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]), contentType: "image/png" };

  const api: SlackApi = {
    authTest: async () => ({ userId: BOT, team: "T0TEAM001" }),
    postMessage: async (a) => {
      if (failPost) { const e = failPost; failPost = undefined; throw e; }
      const m = { ...a, ts: ts() };
      posts.push(m);
      return { ts: m.ts, channel: a.channel };
    },
    update: async (a) => {
      if (failUpd) throw new SlackApiError(failUpd, false);
      updates.push(a);
    },
    openDm: async (user) => { opened.push(user); return `D0${user.slice(2)}`; },
    uploadFile: async (a) => { uploads.push(a); },
    fileInfo: async (id) => (id === "F0EXTERNAL" ? { url: "https://evil.example.com/x", external: true } : { url: `https://files.slack.com/files-pri/T0TEAM001-${id}/x.png`, external: false }),
    userInfo: async (id) => (id === ALICE ? { name: "alice" } : {}),
    fetchFile: async (url) => {
      fetched.push(url);
      if (!isSlackFileUrl(url)) throw new SlackApiError("download_host_refused", false);
      return fileBody;
    },
    connect: async (h) => { handlers = h; h.onState("connected"); },
    disconnect: async () => { handlers?.onState("disconnected"); handlers = undefined; },
  };

  const cardMessage = (id: string): PostedMessage | undefined =>
    [...posts].reverse().find((m) => blocksOf(m).some((b) => parseBlockId(b.block_id)?.card === id));

  return {
    api, posts, updates, uploads, opened, acks, fetched, fileBody,
    failNextPost: (code, retryable = false) => { failPost = new SlackApiError(code, retryable); },
    failUpdates: (code) => { failUpd = code; },
    connected: () => handlers !== undefined,
    emitEvent: (type, event) => handlers?.onEvent(type, { type, ...event }, async () => { acks.push(`${type}:${String(event.ts)}`); }),
    emitInteractive: (payload) => handlers?.onInteractive(payload, async () => { acks.push("interactive"); }),
    emitState: (s, r) => handlers?.onState(s, r),
    cardMessage,
    clickPayload: (card, key, picks = [], over = {}) => {
      const msg = cardMessage(card.id);
      if (!msg) throw new Error(`card ${card.id} was never posted`);
      const blocks = blocksOf(msg);
      const actions = blocks.filter((b) => b.type === "actions");
      const elements = [
        ...actions.flatMap((b) => (b.elements as Array<Record<string, unknown>>).map((e) => ({ b, e }))),
        ...blocks.flatMap((b) => (b.accessory ? [{ b, e: b.accessory as Record<string, unknown> }] : [])),
      ];
      const hit = elements.find(({ e }) => e.value === key || (e.options as Array<{ value: string }> | undefined)?.some((o) => o.value === key));
      if (!hit) throw new Error(`no element for key ${key}`);
      const isOverflow = hit.e.type === "overflow";
      const q = actions.find((b) => parseBlockId(b.block_id)?.role === "q");
      return {
        type: "block_actions",
        user: { id: ALICE, username: "alice", team_id: "T0TEAM001" },
        api_app_id: "A0APP0001",
        container: { type: "message", message_ts: msg.ts, channel_id: msg.channel, is_ephemeral: false },
        trigger_id: "13345224609.738474920.8088930838d88f008e0",
        team: { id: "T0TEAM001", domain: "example" },
        channel: { id: msg.channel, name: "general" },
        message: { type: "message", user: BOT, ts: msg.ts, text: msg.text, ...((over.thread_ts ?? msg.thread_ts) ? { thread_ts: over.thread_ts ?? msg.thread_ts } : {}) },
        state: {
          values: q ? {
            [String(q.block_id)]: Object.fromEntries((q.elements as Array<Record<string, unknown>>).map((e) => {
              const chosen = (e.options as Array<{ text: unknown; value: string }>).filter((o) => picks.includes(o.value));
              return [String(e.action_id), e.type === "radio_buttons" || e.type === "static_select"
                ? { type: e.type, selected_option: chosen[0] ?? null }
                : { type: e.type, selected_options: chosen }];
            })),
          } : {},
        },
        actions: [{
          action_id: String(hit.e.action_id), block_id: String(hit.b.block_id), type: String(hit.e.type),
          ...(isOverflow ? { selected_option: { text: { type: "plain_text", text: "x" }, value: key } } : { value: key, text: { type: "plain_text", text: "x" } }),
          action_ts: "1700000999.123456",
        }],
      };
    },
  };
};
