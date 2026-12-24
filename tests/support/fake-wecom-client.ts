// 假 WSClient (企微 aibot SDK 的最小替身): EventEmitter + 记录每一次出站 / 改卡 / 流帧, 可注入一次失败。
// 契约测试 (tests/transport-wecom.test.ts) 与金标准用它; 不碰网络。
import { EventEmitter } from "node:events";
import type { WSClient } from "@wecom/aibot-node-sdk";

export interface SentRecord { chat: string; body: any }
export interface UpdateRecord { frame: any; card: any }
export interface StreamRecord { frame: any; streamId: string; content: string; finish: boolean }

export class FakeWecomClient extends EventEmitter {
  isConnected = true;
  sent: SentRecord[] = [];
  updates: UpdateRecord[] = [];
  streams: StreamRecord[] = [];
  replies: Array<{ cmd?: string; body: any }> = [];
  /** 下一次 sendMessage 抛这个。 */
  failNext: unknown[] = [];
  /** 下一次 replyStream 抛。 */
  failStream = false;
  /** reply(帧, body, cmd) 的回包 (频道 API 走它)。 */
  replyBody: (cmd: string | undefined, body: any) => any = () => ({ post_list: [] });
  /** downloadFile 的结果 (默认拒绝)。 */
  downloads = new Map<string, { buffer: Buffer; filename: string }>();

  async sendMessage(chat: string, body: any): Promise<unknown> {
    const f = this.failNext.shift();
    if (f !== undefined) throw f;
    this.sent.push({ chat, body });
    return { headers: { req_id: "ack" } };
  }
  async replyStream(frame: any, streamId: string, content: string, finish = false): Promise<unknown> {
    if (this.failStream) throw new Error("stream expired");
    this.streams.push({ frame, streamId, content, finish });
    return { headers: { req_id: "ack" } };
  }
  async updateTemplateCard(frame: any, card: any): Promise<unknown> {
    this.updates.push({ frame, card });
    return { headers: { req_id: "ack" } };
  }
  async reply(_frame: unknown, body: any, cmd?: string): Promise<unknown> {
    this.replies.push({ ...(cmd ? { cmd } : {}), body });
    return { body: this.replyBody(cmd, body) };
  }
  async downloadFile(url: string, _aesKey?: string): Promise<{ buffer: Buffer; filename: string }> {
    const hit = this.downloads.get(url);
    if (!hit) throw new Error(`cannot fetch ${url}`);
    return hit;
  }
  async uploadMedia(): Promise<{ media_id: string }> { return { media_id: "MEDIA1" }; }
  async sendMediaMessage(chat: string, kind: string, mediaId: string): Promise<unknown> {
    this.sent.push({ chat, body: { msgtype: "media", kind, mediaId } });
    return {};
  }
  asClient(): WSClient { return this as unknown as WSClient; }
}
