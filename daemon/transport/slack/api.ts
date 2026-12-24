// Slack 适配器与 SDK 之间的缝: 一个可注入的、JSON 级的 client 接口。
// 适配器其余部分 (寻址 / 渲染 / 归一化 / 分块) 都是纯函数, 只通过这个接口碰网络 —— 测试注入假 client, 不联网;
// 真实现 (`@slack/web-api` + `@slack/socket-mode`) 只在 ./sdk-api.ts 一个文件里出现。

/** 出站失败: code = Slack 的 error 串 (如 not_in_channel / ratelimited / invalid_auth) 或 net_error; retryable 见 shared/transport.ts SendResult。 */
export class SlackApiError extends Error {
  constructor(readonly code: string, readonly retryable: boolean, readonly retryAfterMs?: number) {
    super(`slack: ${code}`);
    this.name = "SlackApiError";
  }
}

/** 值得稍后重试的平台错误 (限频 / 服务端故障); 其余 (被拒 / 无权 / 频道不存在) 重试无用。 */
export const RETRYABLE_CODES: ReadonlySet<string> = new Set([
  "ratelimited", "rate_limited", "internal_error", "service_unavailable", "fatal_error", "request_timeout", "net_error",
]);

export interface PostArgs {
  channel: string;
  text: string;
  thread_ts?: string;
  blocks?: unknown[];
}
export interface UploadArgs { channel: string; thread_ts?: string; path: string; filename: string; initial_comment?: string }

/** Socket Mode 收到的东西; ack 必须在 3 秒内调用 (interactivity 文档: HTTP 200 within 3 seconds; Socket Mode 对应 envelope ack)。 */
export interface SocketHandlers {
  /** Events API: message / app_mention …。 */
  onEvent(type: string, event: unknown, ack: () => Promise<void>): void;
  /** interactive: block_actions / view_submission / shortcut …。 */
  onInteractive(payload: unknown, ack: () => Promise<void>): void;
  /** 连接状态: connected / disconnected (SDK 自带自动重连, 重连成功会再 connected)。 */
  onState(state: "connected" | "disconnected", reason?: string): void;
}

export interface SlackApi {
  /** auth.test: 机器人自己的 user id。 */
  authTest(): Promise<{ userId: string; team?: string }>;
  /** chat.postMessage。 */
  postMessage(a: PostArgs): Promise<{ ts: string; channel: string }>;
  /** chat.update。 */
  update(a: { channel: string; ts: string; text: string; blocks?: unknown[] }): Promise<void>;
  /** conversations.open: 与某人的 DM 频道 id (D…)。 */
  openDm(user: string): Promise<string>;
  /** files.uploadV2 (getUploadURLExternal → 上传 → completeUploadExternal), 带 channel_id + thread_ts。 */
  uploadFile(a: UploadArgs): Promise<void>;
  /** files.info (入站事件里只有文件 id 时现取下载地址)。 */
  fileInfo(id: string): Promise<{ url?: string; external: boolean }>;
  /** users.info → 显示名。 */
  userInfo(id: string): Promise<{ name?: string }>;
  /** 带 bot token 下载 Slack 托管文件; 只允许 https://files.slack.com, 重定向逐跳复核 (实现见 sdk-api.ts)。 */
  fetchFile(url: string): Promise<{ buf: Buffer; contentType: string }>;
  /** 建 Socket Mode 连接 (resolve = 已连上); 起不来 (token 无效等) = reject。 */
  connect(h: SocketHandlers): Promise<void>;
  disconnect(): Promise<void>;
}

/** 下载地址的白名单: 只有 Slack 自己托管文件的主机才会收到 bot token (docs: 远程文件的 url_private 是别人的地址, 不能带 Slack 凭据)。 */
export const isSlackFileUrl = (u: string): boolean => {
  try {
    const url = new URL(u);
    return url.protocol === "https:" && url.hostname === "files.slack.com" && !url.username && !url.password;
  } catch { return false; }
};
