// 频道 @ 两路入站 (原生帧 compat_info.source=channel 与 topic_at_bot 事件) 的迟到去重 (2026-12-22):
// 企微把同一句话推两路、两边 msgid 各自一套哈希, 且原生帧可比事件晚 3–11s (超过 awaitNative 的 3s 窗),
// 不能靠 msgid 去重。按 (room, 发话人, 归一化正文) 1:1 配对: 哪路先落了行就登记, 迟到的另一路消费配对项
// 后跳过落行; 连续两条相同的真话因 1:1 消费仍各落一行。正文先剥零宽字符 (频道正文 @ 占位符后带 U+200B)。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ConfigSchema } from "../shared/config.js";
import {
  dedupNativeChannelFrame, forgetNativeChannelFrame, installChannelEvents, normChannelText,
  noteChannelFallbackRow, noteNativeChannelFrame, noteNativeRow, takeNativeRowForFallback,
  type ChannelHuman,
} from "../daemon/channel.js";
import { channelOfPost } from "../daemon/channel-posts.js";
import { judge } from "../shared/room.js";
import { H, room as mkRoom, say } from "./room-fixture.js";

const log = pino({ level: "silent" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

assert.equal(normChannelText("​正文  \n 内容​"), "正文 内容", "归一化剥零宽并折叠空白");

interface Setup {
  cfg: ReturnType<typeof ConfigSchema.parse>;
  asker: string;
  rows: ChannelHuman[];
  skipped: number;
  nativeRows: Array<{ room: string; text: string; msgid: string }>;
  atBot: (postId: string, msgid: string) => void;
  nativeAppend: (room: string, text: string, msgid: string, at?: number) => boolean;
}
const setup = (tag: string, replyContent: string, delayMs = 0, nativeWaitMs = 30): Setup => {
  const root = mkdtempSync(join(tmpdir(), "channel-dedupe-" + tag + "-"));
  const cfg = ConfigSchema.parse({
    bot: { botId: "test", secret: "test" },
    daemon: { stateDir: join(root, "state") },
    wrc: { allowFrom: ["user:tester"], channel: { history: { enabled: false } } },
    defaultChat: "user:home",
  });
  const asker = "tester-" + tag;  // 每个场景独立发话人, 免得共享的 nativeFrames 互相认领
  const rows: ChannelHuman[] = [];
  const nativeRows: Array<{ room: string; text: string; msgid: string }> = [];
  const state = { skipped: 0 };
  const client = {
    wsManager: { handleFrame: (_f: unknown) => {} },
    reply: async (_h: unknown, body: Record<string, unknown>) => {
      if (delayMs > 0) await sleep(delayMs);
      return { body: {
        post_list: [{ post_id: (body.post_id_list as string[] | undefined)?.[0], content: replyContent }],
        reply_list: [{ reply_id: (body.reply_id_list as string[] | undefined)?.[0], post_id: body.post_id, content: replyContent }],
      } };
    },
  };
  installChannelEvents(client as never, cfg, log, {
    nativeWaitMs,
    ingest: (e) => {
      // 模拟 daemon/index.ts channelIngest 的配对检查与登记。
      if (e.mention === "bot" && takeNativeRowForFallback({ room: e.room, author: e.author, text: e.text })) { state.skipped++; return; }
      rows.push(e);
      if (e.mention === "bot") noteChannelFallbackRow({ room: e.room, author: e.author, text: e.text });
    },
  });
  return {
    cfg, asker, rows, nativeRows,
    get skipped() { return state.skipped; },
    atBot: (postId, msgid) => client.wsManager.handleFrame({
      cmd: "aibot_topic_event_callback",
      body: { topic_id: "topic" + tag, msgid, from: { userid: asker }, aibotid: "bot", create_time: 1700000000,
        event: { eventtype: "topic_at_bot", topic_at_bot: { post_id: postId } } },
    }),
    // 模拟 inbound 原生帧路径: message 回调记帧 → dispatch 去重 → 落行并登记原生行。
    nativeAppend: (room, text, msgid, at = Date.now()) => {
      noteNativeChannelFrame(asker, "chat:opk" + tag, { msgid, at });
      if (dedupNativeChannelFrame({ room, author: asker, text, msgid })) return false;
      nativeRows.push({ room, text, msgid });
      noteNativeRow({ room, author: asker, text, msgid });
      return true;
    },
  };
};

// ① 兜底行先落 (原生帧在 3s 窗之后才到): 迟到原生帧命中配对项被跳过; 频道正文的 U+200B 归一化后能对上。
{
  const s = setup("late", "${inline_mention:mention_ph_001}​正文一");
  s.atBot("p1", "ev1");
  await sleep(300);
  assert.equal(s.rows.length, 1, "没等到原生帧: 兜底落一行");
  assert.equal(s.rows[0]!.room, "topic:topiclate/p1");
  assert.equal(s.rows[0]!.mention, "bot");
  assert.equal(s.nativeAppend("topic:topiclate/p1", "正文一", "nf1"), false, "迟到的原生帧被去重, 不落第二行");
  assert.equal(s.nativeRows.length, 0);
  assert.equal(s.rows.length, 1, "账本只有一行");
}

// ② 原生帧先落行 (事件迟到, 配对窗错过): 兜底命中待配对的原生行被跳过; 之后真再说一遍同样的话不受影响。
{
  const s = setup("native-first", "同文二");
  const room = "topic:topicnative-first/p2";
  assert.equal(s.nativeAppend(room, "同文二", "nf2a", Date.now() - 5000), true, "原生帧先落行并登记待配对");
  await sleep(20);
  s.atBot("p2", "ev2a");
  await sleep(350);
  assert.equal(s.rows.length, 0, "兜底命中原生行: 不重复落账");
  s.atBot("p2", "ev2b");
  await sleep(350);
  assert.equal(s.rows.length, 1, "配对被消费后, 下一次真说同一句话正常落一行");
}

// ③ 真正连续两次相同发言: 两路各两份 → 2 条兜底 + 2 条迟到原生帧配对后仍只落 2 行; 第三条真话不吞。
{
  const s = setup("repeat", "同文三");
  const room = "topic:topicrepeat/p3";
  s.atBot("p3", "ev3a");
  s.atBot("p3", "ev3b");
  await sleep(400);
  assert.equal(s.rows.length, 2, "两次真话两次兜底 = 两行");
  assert.equal(s.nativeAppend(room, "同文三", "nf3a"), false, "第一条迟到原生帧配对第一个兜底");
  assert.equal(s.nativeAppend(room, "同文三", "nf3b"), false, "第二条迟到原生帧配对第二个兜底");
  assert.equal(s.nativeRows.length, 0);
  assert.equal(s.nativeAppend(room, "同文三", "nf3c"), true, "没有配对项时第三条真话照常落原生行");
  assert.equal(s.nativeRows.length, 1);
  assert.equal(s.rows.length + s.nativeRows.length, 3);
}

// ④ 兜底前的一次补认领: 等待窗过后原生帧在抓正文期间到达 → 不落兜底, 只由原生帧落行且学到配对。
{
  const s = setup("late-recheck", "正文四", 120, 30);
  s.atBot("p4", "ev4");
  setTimeout(() => noteNativeChannelFrame(s.asker, "chat:opklate-recheck", { msgid: "nf4" }), 150);
  await sleep(400);
  assert.equal(s.rows.length, 0, "抓正文期间到的原生帧被补认领, 不落兜底行");
  assert.equal(channelOfPost(s.cfg, "chat:opklate-recheck"), "topiclate-recheck", "配对落定");
}

// ⑤ 已被 topic_at_bot 认领的原生帧不再登记待配对 (否则会误挡后面真说的同一句话)。
{
  const s = setup("claimed", "正文五", 0, 200);
  s.atBot("p5", "ev5");
  setTimeout(() => noteNativeChannelFrame(s.asker, "chat:opkclaimed", { msgid: "nf5" }), 40);
  await sleep(120);
  assert.equal(channelOfPost(s.cfg, "chat:opkclaimed"), "topicclaimed", "原生帧被事件认领并学到配对");
  assert.equal(s.rows.length, 0, "事件路径跳过, 由原生帧落行");
  noteNativeRow({ room: "topic:topicclaimed/p5", author: s.asker, text: "正文五", msgid: "nf5" });
  assert.equal(takeNativeRowForFallback({ room: "topic:topicclaimed/p5", author: s.asker, text: "正文五" }), false,
    "被认领的帧不留在待配对表里");
  forgetNativeChannelFrame("nonexistent");
}

// ⑥ 账本层: 带 ext 的人话行按 msgid 幂等 (同一个 msgid 重投只落一行), 不同 msgid 的同文真话照落。
{
  const s = mkRoom("chat:same-ext", []);
  say(s, { author: H("u1"), origin: "inbound", text: "同一句", ext: "mid-1" });
  const dup = judge(s, { author: H("u1"), kind: "say", text: "同一句", origin: "inbound", ext: "mid-1" }, { now: 9_000 });
  assert.ok(dup.ok && dup.duplicate, "同一个 msgid 重投 = 幂等返回已有行");
  const next = judge(s, { author: H("u1"), kind: "say", text: "同一句", origin: "inbound", ext: "mid-2" }, { now: 9_001 });
  assert.ok(next.ok && !next.duplicate, "不同 msgid 的连续同文发言照常落行");
}

console.log("channel duplicate dedupe ok");
