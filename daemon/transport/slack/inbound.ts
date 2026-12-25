// Slack 入站事件 → HumanLine 的纯函数。事件形状取自 docs.slack.dev/reference/events/{message,app_mention}:
//   message:     {type:"message", channel, user, text, ts, channel_type: channel|group|im|mpim, thread_ts?, files?, subtype?, bot_id?}
//   app_mention: {type:"app_mention", channel, user, text, ts, event_ts, thread_ts?}  (没有 channel_type)
// 机器人在频道里被 @ 时 Slack 会同时发 message 与 app_mention 两个事件 (同 channel + ts): 去重由调用方按 dedupKey 做。
// file_share 子类型已不再下发 (docs: "This event is no longer served"), 带文件的消息就是普通 message + files[]; 这里仍兼容旧值。
import type { Addr, HumanLine, MediaKind, MediaRef } from "../../../shared/transport.js";
import { fromMrkdwn, mentionIds } from "./mrkdwn.js";
import { makeSlackAddr } from "./addr.js";

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v && typeof v === "object" ? (v as Rec) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/** 当作人话处理的 subtype; 其余 (message_changed / message_deleted / channel_join / bot_message …) 一律丢。 */
const HUMAN_SUBTYPES: ReadonlySet<string | undefined> = new Set([undefined, "file_share", "thread_broadcast", "me_message"]);

export interface InboundCtx {
  /** auth.test 取到的机器人 user id (过滤自己的消息 / 判 @机器人 / 剥掉文本里的提及)。 */
  botUserId: string;
  /** 配置的显示名 (transports.slack.botName): 文本里还有 `@名字` 字面量 (非结构化提及) 时也算 @机器人并剥掉。 */
  botName?: string;
  /** 本实例的账号名; 缺 = 默认账号 (人 id 前缀 / 句柄 / 入站行据此盖章)。 */
  account?: string;
}

/** message 与 app_mention 同一条的去重键。 */
export const dedupKey = (ev: unknown): string | undefined => {
  const e = rec(ev);
  const channel = str(e.channel);
  const ts = str(e.ts);
  return channel && ts ? `${channel}:${ts}` : undefined;
};

const kindOfMime = (mime: string | undefined, name: string | undefined): MediaKind =>
  mime?.startsWith("image/") ? "image" : mime?.startsWith("video/") ? "video" : mime?.startsWith("audio/") ? "voice"
  : /\.(png|jpe?g|gif|webp|heic)$/i.test(name ?? "") ? "image" : "file";

/** files[] → MediaRef。外链 (mode:external) 的 url_private 是别人的地址, 不是 Slack 的, 不收 (见 download 的安全说明)。 */
export const mediaOf = (files: unknown): MediaRef[] =>
  (Array.isArray(files) ? files.map(rec) : [])
    .filter((f) => f.mode !== "external" && f.is_external !== true && f.mode !== "tombstone")
    .flatMap((f) => {
      const id = str(f.id);
      const url = str(f.url_private_download) ?? str(f.url_private);
      const name = str(f.name) ?? str(f.title);
      const mime = str(f.mimetype);
      // Slack Connect 等共享文件事件里可能只有 id (file_access: check_file_info): 退成 slack-file:<id>, 下载时 files.info 现取
      const ref = url ?? (id ? `slack-file:${id}` : undefined);
      return ref ? [{
        kind: kindOfMime(mime, name), ref,
        ...(name ? { name } : {}), ...(mime ? { mime } : {}),
        ...(typeof f.size === "number" ? { size: f.size } : {}),
      } satisfies MediaRef] : [];
    });

/** ts "1355517523.000005" → 毫秒。 */
export const tsToMs = (ts: string): number => Math.round(Number.parseFloat(ts) * 1000);

/** 一条 message / app_mention 事件 → HumanLine; 不是人话 (自己 / 别的 bot / 编辑 / 入群提示 …) = undefined。 */
export const humanLineOf = (event: unknown, ctx: InboundCtx): HumanLine | undefined => {
  const e = rec(event);
  if (e.type !== "message" && e.type !== "app_mention") return undefined;
  if (!HUMAN_SUBTYPES.has(str(e.subtype))) return undefined;
  const user = str(e.user);
  const channel = str(e.channel);
  const ts = str(e.ts);
  if (!user || !channel || !ts || e.bot_id || user === ctx.botUserId) return undefined;

  const { whoOf } = makeSlackAddr(ctx.account);
  const acct = ctx.account ? { account: ctx.account } : {};
  const raw = typeof e.text === "string" ? e.text : "";
  const isDm = e.channel_type === "im" || channel.startsWith("D");
  const threadTs = str(e.thread_ts);
  // 回复 (thread_ts ≠ 自己的 ts) 才算话题里的话; 话题根自己带 thread_ts === ts, 仍是顶层
  const inThread = !!threadTs && threadTs !== ts;
  // DM 里的话题不另开 room (用户在 DM 里点「回复」只是引用): 地址仍是 direct, 话题根进 replyTo
  const addr: Addr = isDm ? { kind: "direct", chat: user }
    : inThread ? { kind: "thread", container: channel, root: threadTs! } : { kind: "group", chat: channel };

  // 非结构化的 `@名字` (用户手敲 / 复制来的纯文本) 按配置的 botName 认, 同企微按 botNames 剥 @
  const nameRe = ctx.botName ? new RegExp(`(^|\\s)@${ctx.botName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w])`, "g") : undefined;
  const named = !!nameRe && new RegExp(nameRe.source).test(raw);
  const mentioned = mentionIds(raw);
  const stripped = nameRe ? raw.replace(nameRe, "$1") : raw;

  return {
    transport: "slack",
    ...acct,
    addr, isDm,
    sender: { id: whoOf(user) },
    msgId: ts,
    at: tsToMs(ts),
    text: fromMrkdwn(stripped, { botUserId: ctx.botUserId }),
    files: mediaOf(e.files),
    ...(inThread ? { replyTo: { id: threadTs! } } : {}),
    mentionsBot: e.type === "app_mention" || mentioned.includes(ctx.botUserId) || named,
    mentionsOthers: mentioned.filter((id) => id !== ctx.botUserId).map(whoOf),
    // 句柄只放 JSON 安全的原始事实 (无 undefined 值): 占位 / 回复靠它回到同一个 channel + 话题
    handle: { transport: "slack", ...acct, data: { channel, ts, ...(inThread ? { thread_ts: threadTs } : {}) } },
    raw: event,
  };
};
