// 飞书适配器的 IO 缝: 适配器逻辑只认这里的接口, 真实现 (sdk.ts) 是唯一 import @larksuiteoapi/node-sdk 的地方,
// 测试注入假 client —— 所以适配器测试不联网。
import type { LarkCardEvent, LarkCardResponse, LarkChatInfo, LarkHistoryItem, LarkMessageEvent } from "./types.js";

export interface ApiFail { ok: false; reason: string; code?: number; retryable: boolean }
export type Api<T extends object = object> = ({ ok: true } & T) | ApiFail;

export type Receiver = { type: "chat_id" | "open_id"; id: string };

/** 飞书开放接口的最小子集 (全部 tenant_access_token, 由 SDK 自动换发 / 续期); 都不抛, 失败 = ApiFail。 */
export interface FeishuApi {
  /** GET /open-apis/bot/v3/info —— 机器人自己的 open_id (判 @ 自己用)。 */
  botInfo(): Promise<Api<{ openId: string; name?: string }>>;
  /** POST /im/v1/messages?receive_id_type= */
  create(to: Receiver, msgType: string, content: string): Promise<Api<{ messageId: string }>>;
  /** POST /im/v1/messages/:id/reply (inThread = reply_in_thread) */
  reply(messageId: string, msgType: string, content: string, inThread: boolean): Promise<Api<{ messageId: string }>>;
  /** PATCH /im/v1/messages/:id —— 更新卡片 (仅 interactive; 14 天内; 单条 5 QPS)。 */
  patch(messageId: string, content: string): Promise<Api>;
  /** DELETE /im/v1/messages/:id —— 撤回自己发的消息 (收掉占位气泡)。 */
  remove(messageId: string): Promise<Api>;
  /** POST /im/v1/images (≤10MB)。 */
  uploadImage(path: string): Promise<Api<{ key: string }>>;
  /** POST /im/v1/files (≤30MB); fileType ∈ opus|mp4|pdf|doc|xls|ppt|stream。 */
  uploadFile(path: string, fileType: string, name: string): Promise<Api<{ key: string }>>;
  /** GET /im/v1/messages/:id/resources/:key?type= (≤100MB) 落到 dest。 */
  download(a: { messageId: string; key: string; type: "image" | "file"; dest: string }): Promise<Api<{ path: string }>>;
  /** GET /im/v1/messages —— 按时间升序。container_id_type=chat 拉整个群; =thread 只拉一个话题 (id = thread_id, omt_…)。 */
  list(a: { container: { type: "chat" | "thread"; id: string }; limit: number; startSec?: number; endSec?: number }): Promise<Api<{ items: LarkHistoryItem[] }>>;
  /** GET /im/v1/chats/:chat_id —— 群信息 (分辨话题群)。 */
  chatInfo(chatId: string): Promise<Api<{ info: LarkChatInfo }>>;
  /** GET /im/v1/messages/:message_id —— 一条消息所属话题的 thread_id (话题没有 thread_id = 空)。 */
  threadOf(messageId: string): Promise<Api<{ threadId: string }>>;
  /** GET /contact/v3/users/:open_id (要通讯录权限; 没权限 = 失败)。 */
  userName(openId: string): Promise<Api<{ name: string }>>;
}

export interface FeishuHandlers {
  /** im.message.receive_v1 (已拍平); 须同步 / 很快返回 —— 长连接要求 3 秒内处理完。 */
  message(ev: LarkMessageEvent): void;
  /** card.action.trigger (已拍平)。返回值 = 回调响应: 长连接下由 SDK 回给飞书, 要 3 秒内 resolve (适配器自己有 2 秒上限); undefined = 卡原样不动。 */
  card(ev: LarkCardEvent): Promise<LarkCardResponse | undefined> | LarkCardResponse | undefined;
  lifecycle(state: "up" | "down" | "fatal", reason?: string): void;
}

export interface FeishuClient {
  api: FeishuApi;
  /** 建长连接 (WebSocket, 不需要公网地址); 返回的 close 关掉它。 */
  connect(h: FeishuHandlers): Promise<{ close(): void }>;
}

// ── 错误分类 (纯) ────────────────────────────────────────────────────────────
// 限频 / 掉线才值得重试; 无权限 / 被撤回 / 参数错 / 内容超限重试无用。
// 码表: 230020 触发频控, 99991400 请求过于频繁 (https://open.feishu.cn/document/server-docs/api-call-guide/frequency-control)
const RETRYABLE_CODES: ReadonlySet<number> = new Set([230020, 99991400, 99991401]);

export const failOf = (reason: string, o: { code?: number; status?: number; network?: boolean } = {}): ApiFail => ({
  ok: false,
  reason,
  ...(o.code !== undefined ? { code: o.code } : {}),
  retryable: !!o.network || (o.status !== undefined && (o.status === 429 || o.status >= 500)) || (o.code !== undefined && RETRYABLE_CODES.has(o.code)),
});
