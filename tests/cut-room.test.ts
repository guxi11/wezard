// P2-cut-room: room 出入站改走 Transport registry。
//   1. kind: isBoundRoom / roomMark / roomKindOf 读 shared/room-kind.ts (含新传输 id、open 行的 kind 优先)
//   2. 出站: registry (企微适配器 + 假 WSClient) 上挂 chat-gate 中间件 —— 空消息 gate / 记账 / 文件随行 / 帖子评论根帖 / 无适配器的房返回 noTransport
//   3. 入站: 企微帧 → 适配器 humanLineOf → registry sink → installInboundRouter (viaSink) → bridge.dispatch;
//      落 room = resolveInboundRoom (bind > 适配器 opk 钩子 (注入 topicFacts) > 源本身); 别的机器人的回复仍在 daemon 侧丢弃
// 运行: npx tsx tests/cut-room.test.ts
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ConfigSchema } from "../shared/config.js";
import { emptyRoom, isBoundRoom, roomMark, type RoomState } from "../shared/room.js";
import { roomKindOf } from "../shared/room-view.js";
import { withMessageFooter } from "../shared/message-footer.js";
import { chatOutboundMiddleware, registryRoomOf, type OutboundPlan } from "../daemon/outbound.js";
import { createTransportRegistry } from "../daemon/transports.js";
import { createWecomTransport } from "../daemon/transport/wecom/index.js";
import { getLastResponse } from "../daemon/last-response.js";
import { resolveInboundRoom } from "../daemon/inbound-room.js";
import { inboundLine, installInboundRouter } from "../daemon/inbound.js";
import { learnChannel, learnChannelPost } from "../daemon/channel-posts.js";
import { bindWizardStore, loadWizardStore } from "../daemon/wizard.js";
import { FakeWecomClient } from "./support/fake-wecom-client.js";

const log = pino({ level: process.env.LOG ?? "silent" });
const ROOT = mkdtempSync(join(tmpdir(), "cut-room-"));
const cfg = ConfigSchema.parse({
  bot: { botId: "aibTEST", secret: "s" },
  daemon: { stateDir: join(ROOT, "state") },
  wrc: { allowFrom: ["user:tester"], botNames: ["wezard"], channel: { history: { enabled: false } } },
  defaultChat: "user:home",
});

// ── 1. kind ─────────────────────────────────────────────────────────────
{
  for (const r of ["chat:wrG", "user:alice", "topic:T1/P1", "me:alice", "chat:wx_o9", "feishu:chat:oc_1", "feishu:user:ou_1", "slack:thread:C1/1.2"]) assert.equal(isBoundRoom(r), true, r);
  for (const r of ["dm:w000000000001|w000000000002", "adhoc:abcdef01", ""]) assert.equal(isBoundRoom(r), false, r);
  const marks: Array<[string, string]> = [
    ["chat:wrG", "群"], ["user:alice", "单"], ["me:alice", "单"], ["topic:T1/P1", "群"], ["chat:wx_o9", "群"],
    ["feishu:user:ou_1", "单"], ["slack:thread:C1/1.2", "群"], ["dm:w000000000001|w000000000002", "私"], ["adhoc:abcdef01", "临"],
  ];
  for (const [r, m] of marks) assert.equal(roomMark(r, undefined), m, r);
  // open 行写了语义 kind 就以它为准 (id 形状在别家传输里认不出的 room)
  assert.equal(roomMark("zz:custom", "direct"), "单");
  assert.equal(roomMark("zz:custom", "thread"), "群");
  assert.equal(roomMark("zz:custom", "adhoc"), "临");
  // 旧落盘值 (wecom-group / wecom-dm) 与新 kind 并存
  assert.equal(roomMark("user:alice", "wecom-dm"), "单");
  assert.equal(roomMark("chat:wrG", "wecom-group"), "群");

  const st = (id: string, kind?: RoomState["kind"]): RoomState => ({ ...emptyRoom(id), ...(kind ? { kind } : {}) });
  // roomKindOf: open 行优先; 缺省按 kind 推断回旧值 (rolepage / 幽灵房 / 帖子配对认的还是旧字面量)
  assert.equal(roomKindOf(st("chat:wrG")), "wecom-group");
  assert.equal(roomKindOf(st("user:alice")), "wecom-dm");
  assert.equal(roomKindOf(st("chat:wx_o9")), "wx");
  assert.equal(roomKindOf(st("dm:w000000000001|w000000000002")), "dm");
  assert.equal(roomKindOf(st("adhoc:abcdef01")), "adhoc");
  assert.equal(roomKindOf(st("chat:wrG", "topic-post")), "topic-post");
}

// ── 2. 出站 ─────────────────────────────────────────────────────────────
const mkRegistry = (client: FakeWecomClient) => {
  const reg = createTransportRegistry();
  reg.register(createWecomTransport({ client: client.asClient(), cfg, log, channels: () => ["T1"] }));
  reg.use(chatOutboundMiddleware({ policy: () => undefined, up: () => client.isConnected, log, waitMs: 20 }));
  return reg;
};
{
  const plans: Array<[OutboundPlan, string, string | undefined]> = [
    [{ via: "post", channel: "T1", post: "P9" }, "chat:opkX", "topic:T1/P9"],
    [{ via: "group", chatId: "wrG" }, "chat:wrG", "chat:wrG"],
    [{ via: "group", chatId: "alice" }, "user:alice", "user:alice"],
    [{ via: "wx", chatId: "wx_o9" }, "chat:wx_o9", undefined],
    [{ via: "channel", topicId: "T1", action: "post" }, "chat:T1", undefined],
  ];
  for (const [plan, source, want] of plans) assert.equal(registryRoomOf(plan, source), want, JSON.stringify(plan));

  const client = new FakeWecomClient();
  client.replyBody = (cmd) => (cmd === "aibot_topic_send_post" ? { post_id: "P-new" } : {});
  const reg = mkRegistry(client);

  // 群: 文本原样发出, 记「最后一条」(入站 quote 去重读它)
  const g = await reg.send("chat:wrG", { md: "[agentteam] hello" });
  assert.equal(g.ok, true);
  assert.deepEqual(client.sent.map((s) => [s.chat, s.body.markdown?.content]), [["wrG", "[agentteam] hello"]]);
  assert.equal(getLastResponse("chat:wrG"), "[agentteam] hello", "群出站记账");

  // 空消息 gate: 全空白 / 只有裸头 → 不下发, 出站方拿到 ok:true + 原因 (不当失败); 不覆盖「最后一条」
  client.sent.length = 0;
  for (const md of ["", "   \n ", "🧙 gsw：", "🧙 gsw： "]) {
    const r = await reg.send("chat:wrG", { md });
    assert.equal(r.ok, true, JSON.stringify(md));
    assert.match(r.reason ?? "", /dropped by chat-gate/, JSON.stringify(md));
  }
  assert.equal(client.sent.length, 0, "空消息一条都没发出去");
  assert.equal(getLastResponse("chat:wrG"), "[agentteam] hello");

  // 文本空但带文件: 中间件只丢文本、文件随行放过 (tracker 的 gate 只管 markdown, 媒体另走) —— 直接看裁决。
  // (契约缺口: 企微适配器 sendChat 对 md="" 会发出一条空 markdown, splitMarkdown("") === [""]; 适配器不在本节点写集, 见交付说明)
  const mw = chatOutboundMiddleware({ policy: () => undefined, up: () => true, waitMs: 1 });
  const ctx = { room: "chat:wrG", addr: { kind: "group" as const, chat: "wrG" }, transport: "wecom" as const, what: "text" as const };
  const file = { path: "/x/a.png", kind: "image" as const, name: "a.png" };
  assert.deepEqual(await mw.before!(ctx, { md: "🧙 gsw：", files: [file] }), { md: "", files: [file] });
  assert.deepEqual(await mw.before!(ctx, { md: "", files: [file] }), { md: "", files: [file] });
  assert.deepEqual(await mw.before!(ctx, { md: "" }), { drop: "no visible body" });

  // 帖子: 评论根帖 (reply 命令), 不记「最后一条」
  client.replies.length = 0;
  const before = getLastResponse("chat:T1");
  const t = await reg.send("topic:T1/P1", { md: "[agentteam] 评论" });
  assert.equal(t.ok, true);
  assert.equal(client.replies[0]?.cmd, "aibot_topic_send_reply");
  assert.equal(client.replies[0]?.body.post_id, "P1");
  assert.equal(getLastResponse("chat:T1"), before);

  // 断线: 中间件最多等 waitMs, 等不到就让适配器如实失败 (retryable)
  client.isConnected = false;
  const d = await reg.send("chat:wrG", { md: "[agentteam] x" });
  assert.equal(d.ok, false);
  assert.equal(d.retryable, true);
  client.isConnected = true;

  // 没有传输的房 (微信 chat:wx_… 还没有适配器): of() 兜底到企微但 addrOf = undefined → noTransport, 调用方 (index) 据此退回旧路
  assert.equal(reg.of("chat:wx_o9")?.addrOf("chat:wx_o9"), undefined);
  const w = await reg.send("chat:wx_o9", { md: "[agentteam] x" });
  assert.equal(w.ok, false);
  assert.match(w.reason ?? "", /no transport/);

  // footer 幂等: 已带尾部 / 无头的正文再过一遍不变 (中间件与调用方各补一道也不会叠)
  assert.equal(withMessageFooter("[agentteam] 系统行", { principal: "chat:wrG" }), "[agentteam] 系统行");
}

// ── 3. 入站 ─────────────────────────────────────────────────────────────
{
  const store = bindWizardStore(loadWizardStore(join(ROOT, "wizards.json")));
  store.upsert("user:home", { identity: "user:home", name: "gsw", description: "全局管家", kind: "global-steward", bornAt: 1 });
  // 群里有记录的管家 = 不是新群 (否则先走 onboarding 引导, 与本测试要看的入站落 room 无关)
  for (const c of ["chat:wrG", "chat:wrBound", "chat:wrTarget"]) store.upsert(c, { identity: c, name: c.slice(5), description: "群管家", kind: "worker", bornAt: 1 });
  const bound = new Map<string, string>([["chat:wrBound", "chat:wrTarget"]]);
  const existing = new Set<string>();
  const dispatched: Array<{ channel?: string; principal: string; speaker?: string; text: string }> = [];
  const bridge = {
    hasMirrorTarget: () => true, isOpenBubbleQuote: () => false, status: () => ({ mirrors: [] }),
    getCwd: () => ({ runningCwd: "/repo", defaultCwd: "/repo" }),
    newSession: async () => ({ ok: true }), armCharter: () => {},
    dispatch: async (a: never) => { dispatched.push(a); },
    chatRoster: () => [], peers: async () => [], interruptPane: async () => ({ ok: true }),
    killPane: async () => ({ ok: true }), submitPane: async () => ({ ok: true }),
  };
  const client = new FakeWecomClient();
  const reg = createTransportRegistry();
  // 适配器要的账本事实: roomOfSource (bind) / roomExists / roomKind —— daemon 注入
  reg.register(createWecomTransport({
    client: client.asClient(), cfg, log, channels: () => ["topicP"],
    topicFacts: { roomOfSource: (s) => bound.get(s), roomExists: (r) => existing.has(r), roomKind: () => undefined },
  }));
  const deps = {
    roomOfSource: (s: string) => bound.get(s),
    roomOfLine: (l: Parameters<typeof reg.roomOfLine>[0]) => reg.roomOfLine(l),
    sourceOf: (l: Parameters<typeof reg.roomOfLine>[0]) => reg.byId(l.transport)?.roomOf(l.addr),
  };
  const landed: Array<string | undefined> = [];
  const guard = <T>(write: () => T) => ({ r: write(), note: Promise.resolve("") });
  const port = installInboundRouter(client.asClient(), cfg, log, bridge as never, join(ROOT, "unused.jsonc"), guard as never, {
    viaSink: true, channelPairWaitMs: 10,
    sourceRoute: (base) => {
      const line = inboundLine();
      const room = line ? resolveInboundRoom(line, deps) : undefined;
      landed.push(room);
      // 频道原生帧配上对的, 落点即使就是 base 本身 (存量 chat:<opk> 帖子 room) 也算「已有归属」, 不再走频道引导 (与 index.ts sourceRouteHook 同形)
      const native = (line?.raw as { body?: { compat_info?: { source?: string } } } | undefined)?.body?.compat_info?.source === "channel";
      return room && (room !== base || native) ? { room, target: "user:home" } : undefined;
    },
  });
  await reg.start({ message: (l) => port.message(l), action: () => undefined, lifecycle: () => undefined });

  const frame = (chatid: string | undefined, msgid: string, content: string, extra: Record<string, unknown> = {}, user = "tester") => ({
    cmd: "aibot_msg_callback", headers: { req_id: "r-" + msgid },
    body: { msgid, ...(chatid ? { chatid, chattype: "group" } : { chattype: "single" }), from: { userid: user }, msgtype: "text", text: { content }, ...extra },
  });
  const settle = () => new Promise((r) => setTimeout(r, 30));

  // 群里一句: 经适配器 → sink → router → dispatch; channel = 群本身, speaker = 发话人
  client.emit("message", frame("wrG", "m1", "你好"));
  await settle();
  assert.equal(dispatched.length, 1, "人话走 sink 到了 dispatch");
  assert.equal(dispatched[0]!.channel, "chat:wrG");
  assert.equal(dispatched[0]!.speaker, "user:tester");
  assert.equal(dispatched[0]!.text.includes("你好"), true);

  // 单聊: 房 = user:<发话人>
  client.emit("message", frame(undefined, "m2", "单聊一句"));
  await settle();
  assert.equal(dispatched.at(-1)!.channel, "user:tester");

  // 已绑进别的 room 的源: 落那个 room (bind 压过推断)
  client.emit("message", frame("wrBound", "m3", "绑定源上的话"));
  await settle();
  assert.equal(dispatched.at(-1)!.channel, "chat:wrTarget", "bind 优先");

  // 下游策略仍在 daemon 侧: 别的 wezard 机器人的出站收尾 → 丢弃, 不落行
  const n = dispatched.length;
  client.emit("message", frame("wrG", "m4", "转述\n[✦](https://other.test/role?id=abc&role=x)"));
  await settle();
  assert.equal(dispatched.length, n, "别的机器人的回复不激活任何 wizard");

  // 频道帖子的原生帧 (chat:opk…): 配上对 → 落 topic room (新口径); 旧 chat:<opk> 帖子 room 已存在 → 仍落旧 room (topicFacts 注入生效)
  learnChannel(cfg, "topicP");
  learnChannelPost(cfg, "chat:opkPaired", "topicP", "p9");
  const nativeFrame = (id: string) => frame("opkPaired", id, "帖子里 @ 了一句", { compat_info: { source: "channel" } });
  client.emit("message", nativeFrame("c1"));
  await settle();
  assert.equal(dispatched.at(-1)?.channel, "topic:topicP/p9", "配对帖子 → 新口径 topic room");
  existing.add("chat:opkPaired");
  client.emit("message", nativeFrame("c2"));
  await settle();
  assert.equal(dispatched.at(-1)?.channel, "chat:opkPaired", "存量 chat:<opk> 帖子 room 不分家 (roomExists 事实由 daemon 注入)");
  existing.delete("chat:opkPaired");

  assert.ok(landed.length > 0);
}

console.log("cut-room ok");
