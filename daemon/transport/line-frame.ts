// 非企微传输的入站 HumanLine → 企微形状的帧 (纯函数)。
//
// inbound.ts 的 gate / route / mention / 下载 / 回话仍按企微帧读字段 (msgid / chatid / chattype / from.userid / quote / text|image|mixed|file);
// 微信 (原 weixin-port.frameOf) 与飞书 / Slack 的人话经 registry 的 sink 进来后, 在这里翻成同形的帧再交给同一套处理器 —— 下游一行不改。
// 帧只是「读字段的载体」: 回话不再经 client.replyStream(帧) (inbound.ts 的 `say` 看 HumanLine 的传输走 registry), 附件 url 就是 MediaRef.ref (下载走 Transport.download)。
//
// chatid 取 room 去掉 `chat:` 前缀: 微信 `chat:wx_x` → `wx_x` (chatPrincipal 照旧还原成 `chat:wx_x`); 飞书 / Slack 的 room id 自带命名空间
// (`feishu:chat:oc_x`), 原样放进 chatid —— inbound.ts 的 chatPrincipal 见到带冒号的 chatid 就当它已是 principal。
import type { WsFrame } from "@wecom/aibot-node-sdk";
import type { HumanLine } from "../../shared/transport.js";
import { WX_REQ } from "../../shared/wx-text.js";

// 提及事实 (适配器给的 HumanLine.mentionsBot / mentionsOthers) 随帧带进 inbound: 适配器已把正文里的 @bot 剥掉, 文本里没有 @token 可推,
// inbound 对带这个字段的帧直接信它, 不再用 detectBotName / 群启发式猜 (见 inbound.ts mentionFactsOf)。
export interface MentionFacts { bot: boolean; others: readonly string[] }

const bodyBase = (l: HumanLine, room: string): Record<string, unknown> => ({
  aibotid: l.transport,
  chatid: room.replace(/^chat:/, ""),
  // 私聊就是单聊 (不当群): 命名空间 room 的 chatPrincipal 不看 chattype, 但 isGroup / mention 启发式看。
  chattype: l.isDm ? "single" : "group",
  from: { userid: l.sender.id },
  create_time: Math.floor(l.at / 1000),
  wz_mention: { bot: l.mentionsBot, others: l.mentionsOthers } satisfies MentionFacts,
  ...(l.replyTo?.text ? { quote: { msgtype: "text", text: { content: l.replyTo.text } } } : {}),
});

// 微信帧的 req_id 沿用 `wx:<chatId>:…` —— 还拿帧去 client.replyStream 的旧路径 (非 brief 的 typewriter 流等) 靠它被 weixin-port 的出站分流认成微信帧。
const reqIdOf = (l: HumanLine, room: string, msgid: string): string =>
  l.transport === "weixin" ? `${WX_REQ}${room.replace(/^chat:/, "")}:${msgid}` : `${l.transport}:${msgid}`;

/** 一条人话拆出的第 i 帧: 第 0 帧沿用原 msgid (引用 / 去重照旧), 之后的加 `#i` —— 账本按 ext (= msgid) 去重, 同 id 的几帧会只留一条。 */
const frameOf = (l: HumanLine, room: string, i: number, extra: Record<string, unknown>): WsFrame => {
  const msgid = i === 0 ? l.msgId : `${l.msgId}#${i}`;
  return { cmd: "aibot_msg_callback", headers: { req_id: reqIdOf(l, room, msgid) }, body: { msgid, ...bodyBase(l, room), ...extra } } as unknown as WsFrame;
};

/** 一条人话 → 要依次处理的帧: 先文件 (一条一帧), 再图片 + 文字 (单图无字 = image, 有图 = mixed, 只有字 = text)。 */
export const framesOfLine = (l: HumanLine, room: string): WsFrame[] => {
  const images = l.files.filter((f) => f.kind === "image");
  const others = l.files.filter((f) => f.kind !== "image");
  const parts: Array<Record<string, unknown>> = [
    ...others.map((f) => { const t = f.kind === "video" ? "video" : "file"; return { msgtype: t, [t]: { url: f.ref } }; }),
    ...(images.length === 1 && !l.text ? [{ msgtype: "image", image: { url: images[0]!.ref } }]
      : images.length ? [{ msgtype: "mixed", mixed: { msg_item: [
          ...(l.text ? [{ msgtype: "text", text: { content: l.text } }] : []),
          ...images.map((i) => ({ msgtype: "image", image: { url: i.ref } })),
        ] } }]
      : l.text ? [{ msgtype: "text", text: { content: l.text } }]
      : []),
  ];
  return parts.map((extra, i) => frameOf(l, room, i, extra));
};
