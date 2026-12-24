// SlackApi 的真实现: @slack/web-api + @slack/socket-mode。**整个适配器里 SDK 只在这个文件出现**, 所以也只有它没有被 mock 契约测试覆盖
// (真机冒烟清单见 docs/evolve/slack-transport.md)。index.ts 在 start() 里才动态 import 它: 没配 Slack 的机器不为它付加载成本。
import { createReadStream } from "node:fs";
import { SocketModeClient } from "@slack/socket-mode";
import { WebClient, WebAPIPlatformError, WebAPIRateLimitedError, WebAPIRequestError, WebAPIHTTPError } from "@slack/web-api";
import type { Logger } from "pino";
import { RETRYABLE_CODES, SlackApiError, isSlackFileUrl, type SlackApi, type SocketHandlers } from "./api.js";

export interface SdkOpts { botToken: string; appToken: string; log: Logger }

/** SDK 异常 → SlackApiError。 */
const wrap = (e: unknown): SlackApiError => {
  if (e instanceof SlackApiError) return e;
  if (e instanceof WebAPIRateLimitedError) return new SlackApiError("ratelimited", true, e.retryAfter * 1000);
  if (e instanceof WebAPIPlatformError) return new SlackApiError(e.data.error, RETRYABLE_CODES.has(e.data.error));
  if (e instanceof WebAPIRequestError) return new SlackApiError("net_error", true);
  if (e instanceof WebAPIHTTPError) return new SlackApiError(`http_${(e as unknown as { statusCode?: number }).statusCode ?? "error"}`, ((e as unknown as { statusCode?: number }).statusCode ?? 500) >= 500);
  return new SlackApiError((e as Error)?.message || "unknown", false);
};
const call = async <T>(f: () => Promise<T>): Promise<T> => { try { return await f(); } catch (e) { throw wrap(e); } };

const MAX_REDIRECTS = 3;

export const createSdkApi = (o: SdkOpts): SlackApi => {
  // 限频直接抛 (rejectRateLimitedCalls), 由出站方按 retryable 退避; 不要让 SDK 默认的「30 分钟内重试 10 次」把一次 send 挂住
  const web = new WebClient(o.botToken, { rejectRateLimitedCalls: true, retryConfig: { retries: 1 } });
  const socket = new SocketModeClient({ appToken: o.appToken, clientOptions: { rejectRateLimitedCalls: true } });

  return {
    authTest: () => call(async () => {
      const r = await web.auth.test();
      if (!r.user_id) throw new SlackApiError("auth_test_no_user", false);
      return { userId: r.user_id, ...(r.team ? { team: r.team } : {}) };
    }),
    postMessage: (a) => call(async () => {
      const r = await web.chat.postMessage({
        channel: a.channel, text: a.text, unfurl_links: false, unfurl_media: false,
        ...(a.thread_ts ? { thread_ts: a.thread_ts } : {}),
        ...(a.blocks ? { blocks: a.blocks as never } : {}),
      });
      if (!r.ts || !r.channel) throw new SlackApiError("no_ts_in_response", false);
      return { ts: r.ts, channel: r.channel };
    }),
    update: (a) => call(async () => {
      await web.chat.update({ channel: a.channel, ts: a.ts, text: a.text, blocks: (a.blocks ?? []) as never });
    }),
    openDm: (user) => call(async () => {
      const r = await web.conversations.open({ users: user });
      if (!r.channel?.id) throw new SlackApiError("no_dm_channel", false);
      return r.channel.id;
    }),
    uploadFile: (a) => call(async () => {
      await web.filesUploadV2({
        channel_id: a.channel, file: createReadStream(a.path), filename: a.filename,
        ...(a.thread_ts ? { thread_ts: a.thread_ts } : {}),
        ...(a.initial_comment ? { initial_comment: a.initial_comment } : {}),
      } as never);
    }),
    fileInfo: (id) => call(async () => {
      const r = await web.files.info({ file: id });
      const f = r.file;
      return { ...(f?.url_private_download || f?.url_private ? { url: f.url_private_download ?? f.url_private } : {}), external: f?.is_external === true || f?.mode === "external" };
    }),
    userInfo: (id) => call(async () => {
      const r = await web.users.info({ user: id });
      const name = r.user?.profile?.display_name || r.user?.real_name || r.user?.name;
      return name ? { name } : {};
    }),
    // 手动跟重定向: 每一跳都得仍是 files.slack.com 才继续带 Authorization (docs: 别把 Slack 凭据发给别的主机)
    fetchFile: async (url) => {
      let cur = url;
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        if (!isSlackFileUrl(cur)) throw new SlackApiError("download_host_refused", false);
        const res = await fetch(cur, { headers: { Authorization: `Bearer ${o.botToken}` }, redirect: "manual" }).catch(() => { throw new SlackApiError("net_error", true); });
        if (res.status >= 300 && res.status < 400) {
          const loc = res.headers.get("location");
          if (!loc) throw new SlackApiError("download_bad_redirect", false);
          cur = new URL(loc, cur).toString();
          continue;
        }
        if (!res.ok) throw new SlackApiError(`http_${res.status}`, res.status >= 500 || res.status === 429);
        return { buf: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get("content-type") ?? "" };
      }
      throw new SlackApiError("download_too_many_redirects", false);
    },
    connect: async (h: SocketHandlers) => {
      // 收到即 ack (Socket Mode: 用 envelope_id 回包, 3 秒内); 业务处理放到 ack 之后、且吞异常
      socket.on("message", ({ event, ack }: { event: unknown; ack: () => Promise<void> }) => h.onEvent("message", event, ack));
      socket.on("app_mention", ({ event, ack }: { event: unknown; ack: () => Promise<void> }) => h.onEvent("app_mention", event, ack));
      socket.on("interactive", ({ body, ack }: { body: unknown; ack: () => Promise<void> }) => h.onInteractive(body, ack));
      socket.on("connected", () => h.onState("connected"));
      socket.on("disconnected", (err?: Error) => h.onState("disconnected", err?.message));
      socket.on("error", (err: Error) => o.log.warn({ err: err?.message }, "slack socket error"));
      await socket.start();
    },
    disconnect: async () => { await socket.disconnect().catch(() => undefined); },
  };
};
