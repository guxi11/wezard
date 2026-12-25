// 飞书 SDK 薄 IO 层 —— 整个适配器里**唯一** import @larksuiteoapi/node-sdk 的文件; 逻辑 (寻址 / 渲染 / 归一化) 都在别处, 这里只翻译调用与错误。
// 长连接: new WSClient({appId, appSecret}).start({eventDispatcher}); 事件 im.message.receive_v1 与回调 card.action.trigger 都走这条
// (https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/event-subscription-guide/long-connection-mode ·
//  https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/event-subscription-guide/callback-subscription/configure-callback-request-address)。
// 长连接要求处理器 3 秒内返回: im.message 只拍平 + 同步交给 handlers; card.action.trigger 的返回值是回调响应 (新卡), 由适配器限时 (2s) 后给出。
import { createReadStream, mkdirSync } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import { Client, Domain, EventDispatcher, LoggerLevel, WSClient } from "@larksuiteoapi/node-sdk";
import type { Logger } from "pino";
import type { Config } from "../../../shared/config.js";
import { failOf, type Api, type ApiFail, type FeishuApi, type FeishuClient, type FeishuHandlers } from "./client.js";
import { flattenEvent, type LarkCardEvent, type LarkChatInfo, type LarkHistoryItem, type LarkMessageEvent } from "./types.js";

type FeishuCfg = NonNullable<Config["transports"]["feishu"]>;

const MB = 1024 * 1024;
const IMAGE_MAX = 10 * MB;
const FILE_MAX = 30 * MB;

interface FeishuBody { code?: number; msg?: string; data?: Record<string, unknown> }

/** 把一次 SDK 调用翻成 Api: 业务码非 0、HTTP 非 2xx (axios 抛)、网络错误都落成 ApiFail, 不外抛。 */
const call = async <T extends object>(fn: () => Promise<unknown>, pick: (body: FeishuBody) => T): Promise<Api<T>> => {
  try {
    const body = ((await fn()) ?? {}) as FeishuBody;
    return !body.code ? { ok: true, ...pick(body) } : failOf(body.msg ?? `code ${body.code}`, { code: body.code });
  } catch (e) {
    const err = e as { response?: { status?: number; data?: FeishuBody }; code?: string; message?: string };
    const data = err.response?.data;
    if (data?.code) return failOf(data.msg ?? `code ${data.code}`, { code: data.code, ...(err.response?.status ? { status: err.response.status } : {}) });
    return failOf(err.message ?? String(e), { ...(err.response?.status ? { status: err.response.status } : {}), network: !err.response });
  }
};

const noBody = (): object => ({});
const idOf = (b: FeishuBody): { messageId: string } => ({ messageId: String((b.data as { message_id?: string } | undefined)?.message_id ?? "") });

// 上传接口 SDK 直接回 data 本体 ({image_key}); 保险起见也认 {data:{image_key}}
const keyOf = (field: "image_key" | "file_key") => (b: FeishuBody): { key: string } => ({
  key: String((b as Record<string, unknown>)[field] ?? (b.data as Record<string, unknown> | undefined)?.[field] ?? ""),
});
const needKey = (r: Api<{ key: string }>): Api<{ key: string }> => (r.ok && !r.key ? failOf("上传没返回 key") : r);

const tooBig = (what: string, n: number, max: number): ApiFail => failOf(`${what} ${(n / MB).toFixed(1)}MB 超过 ${max / MB}MB 上限`);

const makeApi = (c: Client): FeishuApi => ({
  botInfo: () =>
    call(() => c.request({ method: "GET", url: "/open-apis/bot/v3/info" }), (b) => {
      const bot = (b as { bot?: { open_id?: string; app_name?: string } }).bot;
      return { openId: bot?.open_id ?? "", ...(bot?.app_name ? { name: bot.app_name } : {}) };
    }).then((r) => (r.ok && !r.openId ? failOf("bot/v3/info 没返回 open_id (应用没开机器人能力?)") : r)),

  create: (to, msgType, content) =>
    call(() => c.im.message.create({ params: { receive_id_type: to.type }, data: { receive_id: to.id, msg_type: msgType, content } }), idOf),

  reply: (messageId, msgType, content, inThread) =>
    call(() => c.im.message.reply({ path: { message_id: messageId }, data: { msg_type: msgType, content, reply_in_thread: inThread } }), idOf),

  patch: (messageId, content) => call(() => c.im.message.patch({ path: { message_id: messageId }, data: { content } }), noBody),

  remove: (messageId) => call(() => c.im.message.delete({ path: { message_id: messageId } }), noBody),

  uploadImage: async (path) => {
    const size = (await stat(path).catch(() => undefined))?.size;
    if (size === undefined) return failOf(`文件不存在: ${path}`);
    if (size === 0 || size > IMAGE_MAX) return size === 0 ? failOf("空文件") : tooBig("图片", size, IMAGE_MAX);
    return call(() => c.im.image.create({ data: { image_type: "message", image: createReadStream(path) } }), keyOf("image_key")).then(needKey);
  },

  uploadFile: async (path, fileType, name) => {
    const size = (await stat(path).catch(() => undefined))?.size;
    if (size === undefined) return failOf(`文件不存在: ${path}`);
    if (size === 0 || size > FILE_MAX) return size === 0 ? failOf("空文件") : tooBig("文件", size, FILE_MAX);
    return call(() => c.im.file.create({ data: { file_type: fileType as "stream", file_name: name, file: createReadStream(path) } }), keyOf("file_key")).then(needKey);
  },

  download: async ({ messageId, key, type, dest }) => {
    try {
      mkdirSync(dirname(dest), { recursive: true });
      const r = await c.im.messageResource.get({ path: { message_id: messageId, file_key: key }, params: { type } });
      await r.writeFile(dest);
      return { ok: true, path: dest };
    } catch (e) {
      const err = e as { response?: { status?: number; data?: FeishuBody }; message?: string };
      return failOf(err.response?.data?.msg ?? err.message ?? String(e), { ...(err.response?.status ? { status: err.response.status } : {}), ...(err.response?.data?.code ? { code: err.response.data.code } : {}), network: !err.response });
    }
  },

  list: ({ container, limit, startSec, endSec }) =>
    call(
      () => c.im.message.list({ params: { container_id_type: container.type, container_id: container.id, sort_type: "ByCreateTimeDesc", page_size: Math.min(50, Math.max(1, limit)), ...(startSec ? { start_time: String(startSec) } : {}), ...(endSec ? { end_time: String(endSec) } : {}) } }),
      (b) => ({ items: ((b.data as { items?: LarkHistoryItem[] } | undefined)?.items ?? []).slice().reverse() }),
    ),

  chatInfo: (chatId) =>
    call(() => c.im.chat.get({ path: { chat_id: chatId } }), (b) => ({ info: (b.data ?? {}) as LarkChatInfo })),

  threadOf: (messageId) =>
    call(() => c.im.message.get({ path: { message_id: messageId } }), (b) => ({
      threadId: String(((b.data as { items?: Array<{ thread_id?: string }> } | undefined)?.items ?? [])[0]?.thread_id ?? ""),
    })),

  userName: (openId) =>
    call(() => c.contact.user.get({ path: { user_id: openId }, params: { user_id_type: "open_id" } }), (b) => ({
      name: String((b.data as { user?: { name?: string } } | undefined)?.user?.name ?? ""),
    })).then((r) => (r.ok && !r.name ? failOf("没有姓名") : r)),
});

/** 真 client: 凭据来自 transports.feishu; domain=lark 走国际版。 */
export const createLarkClient = (cfg: FeishuCfg, log: Logger): FeishuClient => {
  const domain = cfg.domain === "lark" ? Domain.Lark : Domain.Feishu;
  const api = makeApi(new Client({ appId: cfg.appId, appSecret: cfg.appSecret, domain, loggerLevel: LoggerLevel.warn }));

  return {
    api,
    connect: (h: FeishuHandlers) =>
      new Promise((resolve, reject) => {
        // WSClient.start 在 appId 不合 cli_ + 16 位 hex 时只打日志就返回, 永远不会 onReady —— 提前拦下, 报得明白
        if (!/^cli_[0-9a-fA-F]{16}$/.test(cfg.appId)) return reject(new Error(`feishu appId 形状不对 (应为 cli_ + 16 位十六进制): ${cfg.appId.slice(0, 8)}…`));
        let settled = false;
        const ws = new WSClient({
          appId: cfg.appId, appSecret: cfg.appSecret, domain, loggerLevel: LoggerLevel.warn,
          onReady: () => { h.lifecycle("up"); if (!settled) { settled = true; resolve({ close: () => ws.close({ force: true }) }); } },
          onReconnecting: () => h.lifecycle("down", "reconnecting"),
          onReconnected: () => h.lifecycle("up"),
          onError: (err) => { log.error({ err: err.message }, "feishu ws gave up"); h.lifecycle("fatal", err.message); },
        });
        const dispatcher = new EventDispatcher({}).register({
          "im.message.receive_v1": (data: unknown) => {
            try { h.message(flattenEvent<LarkMessageEvent>(data)); } catch (e) { log.error({ err: (e as Error).message }, "feishu message handler threw"); }
          },
          // 处理器返回值就是回调响应 (SDK handleEventData: result → base64 进回帧 data); 适配器保证 ≤2 秒 resolve, 抛了也只回空
          "card.action.trigger": async (data: unknown) => {
            try { return await h.card(flattenEvent<LarkCardEvent>(data)); } catch (e) { log.error({ err: (e as Error).message }, "feishu card handler threw"); return undefined; }
          },
        });
        ws.start({ eventDispatcher: dispatcher }).catch((e: Error) => { if (!settled) { settled = true; reject(e); } });
        // 15 秒还没 ready (网络慢): 不拖死 daemon 启动, 放行; SDK 自己继续重连, 之后 onReady 会把状态翻成 up
        setTimeout(() => { if (!settled) { settled = true; log.warn("feishu ws not ready after 15s, continuing in background"); resolve({ close: () => ws.close({ force: true }) }); } }, 15_000).unref();
      }),
  };
};
