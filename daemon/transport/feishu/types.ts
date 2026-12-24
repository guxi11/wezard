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
  chat_type: "p2p" | "group" | string;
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
}
