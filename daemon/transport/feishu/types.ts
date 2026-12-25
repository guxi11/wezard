// 飞书事件 / 接口的最小结构 (只列适配器读到的字段), 与 SDK 解耦: 纯函数与假 client 只认这里。
// 事件体来自官方文档:
//   接收消息 im.message.receive_v1  https://open.feishu.cn/document/server-docs/im-v1/message/events/receive
//   卡片回传 card.action.trigger    https://open.feishu.cn/document/feishu-cards/card-callback-communication

export interface LarkUserId { open_id?: string; user_id?: string; union_id?: string }

export interface LarkMention { key: string; id: LarkUserId; name?: string; mentioned_type?: string }

export interface LarkMessage {
  message_id: string;
  root_id?: string;
  parent_id?: string;
  create_time?: string;
  chat_id: string;
  thread_id?: string;
  /** p2p 单聊 / group 群聊 / topic_group 话题群 (文档: 接收消息事件 chat_type)。 */
  chat_type: "p2p" | "group" | "topic_group" | string;
  message_type: string;
  content: string;
  mentions?: LarkMention[];
}

/** SDK 派发给 `im.message.receive_v1` 处理器的就是这个「拍平」形状 (header 与 event 摊开); 官方文档的嵌套形状用 flattenEvent 摊平。 */
export interface LarkMessageEvent {
  event_id?: string;
  event_type?: string;
  sender: { sender_id: LarkUserId; sender_type?: string; tenant_key?: string };
  message: LarkMessage;
}

export interface LarkCardEvent {
  event_id?: string;
  event_type?: string;
  create_time?: string;
  operator: LarkUserId;
  token?: string;
  action: {
    value?: unknown;
    tag?: string;
    name?: string;
    option?: string;
    options?: string[];
    form_value?: Record<string, unknown>;
  };
  context?: { open_message_id?: string; open_chat_id?: string };
}

/** `card.action.trigger` 的回调响应 (长连接下 SDK 把处理器返回值 base64 回给飞书; 须 3 秒内给出, 否则客户端报请求错误)。
 *  card.type="raw" 的 data 与原卡同版本 (2.0); 不回 card = 卡原样不动。
 *  https://open.feishu.cn/document/feishu-cards/card-callback-communication */
export interface LarkCardResponse {
  toast?: { type: "info" | "success" | "error" | "warning"; content: string };
  card?: { type: "raw"; data: Record<string, unknown> };
}

/** 官方文档里的 `{schema, header, event}` → SDK 派发给处理器的拍平形状 (header 摊开, 再 event 摊开)。 */
export const flattenEvent = <T>(raw: unknown): T => {
  const r = (raw ?? {}) as { header?: object; event?: object };
  const { header, event, ...rest } = r;
  return { ...rest, ...(header ?? {}), ...(event ?? {}) } as T;
};

/** 获取会话历史消息 (GET /im/v1/messages) 里 items[] 的一条。 */
export interface LarkHistoryItem {
  message_id: string;
  msg_type: string;
  create_time?: string;
  deleted?: boolean;
  body?: { content?: string };
  sender?: { id?: string; sender_type?: string };
  mentions?: LarkMention[];
  thread_id?: string;
}

/** 获取群信息 (GET /im/v1/chats/:chat_id) 里分辨话题群要用的字段。
 *  chat_mode: group 群 / topic 话题群 (老式) / p2p; group_message_type: chat 会话消息 / thread 话题消息 (新式「话题模式」的群, chat_mode 仍是 group)。 */
export interface LarkChatInfo { chat_mode?: string; group_message_type?: string; chat_type?: string; name?: string }

/** 是话题类群 (容器): 老式话题群 (chat_mode=topic) 或话题模式的群 (chat_mode=group 且 group_message_type=thread)。 */
export const isTopicChatInfo = (c: LarkChatInfo): boolean => c.chat_mode === "topic" || c.group_message_type === "thread";
