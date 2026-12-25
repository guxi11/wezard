// 飞书话题群 = 企微频道的同一概念 (容器 + 每个话题一个 room): 上层 (管家绑定 / 准入 / 开新话题 / 历史 / 展示) 不分是哪家。
//   ① shared/topic-room 的命名空间感知 helper (企微 `topic:` 行为不变; 飞书 `feishu:thread:` 认得出容器)
//   ② channel-posts / steward: wrc.channel.steward.<容器 room id> 绑管家, 话题 room 经 channelOf 回到容器 → 同一个绑定
//   ③ 开新话题 (chat_say 到容器): newPostChannelOf 认容器 + channelNewPost 开 `feishu:thread:<C>/<root>` room + registry.createThread 走中间件
//   ④ 出站不被带偏: planOutbound 仍把飞书话题当 group 走 registry.send (回评根话题), 不当企微帖子
//   ⑤ 准入: 话题 room 的 allowFrom 认容器群
//   ⑥ room-kind: 话题 room = thread, 归飞书传输, 容器规格在表里
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../shared/config.js";
import {
  channelBaseOf, foreignThreadRoomId, isForeignId, isTopicRoomId, parseForeignThreadId, parseThreadRoomId, parseTopicRoomId, topicOfChannelBase, topicRoomLabel,
} from "../shared/topic-room.js";
import { kindOf, kindOfId, specOf, transportOfRoomId } from "../shared/room-kind.js";
import { channelNameOf, channelOf, channelRefOf, knownChannels, topicRoomsOf } from "../daemon/channel-posts.js";
import { channelKeyOf, channelMonitorWanted } from "../daemon/channel-onboarding.js";
import { appointedChannelSteward, stewardIdentityOf } from "../daemon/steward.js";
import { loadWizardStore } from "../daemon/wizard.js";
import { channelNewPost, newPostChannelOf, newPostTopicOfRef } from "../daemon/channel-newpost.js";
import { planOutbound, registryRoomOf } from "../daemon/outbound.js";
import { createTransportRegistry } from "../daemon/transports.js";
import { DAEMON, type Verdict } from "../shared/room.js";
import { createFakeTransport } from "./support/fake-transport.js";
import { authPrincipals } from "../daemon/inbound.js";

const ok = (what: string): void => console.log(`  ✓ ${what}`);
const ROOT = mkdtempSync(join(tmpdir(), "feishu-topic-"));
const C = "feishu:chat:oc_topic";              // 话题群 (容器) 的频道键 = 它的 room id
const T = "feishu:thread:oc_topic/om_root1";   // 它里面的一个话题 room
const cfgOf = (steward: Record<string, string> = {}, name: Record<string, string> = {}) =>
  ConfigSchema.parse({
    bot: { botId: "test", secret: "test" },
    daemon: { stateDir: join(ROOT, "state") },
    wrc: { allowFrom: ["feishu:chat:oc_topic"], channel: { history: { enabled: false }, steward, name } },
    defaultChat: "user:home",
  });

// ── ① helper ─────────────────────────────────────────────────────────
{
  assert.deepEqual(parseForeignThreadId(T), { channel: C, post: "om_root1" });
  assert.deepEqual(parseForeignThreadId("slack:thread:C0A/1700.01"), { channel: "slack:chat:C0A", post: "1700.01" });
  assert.deepEqual(parseForeignThreadId(T + "#fix"), { channel: C, post: "om_root1" }, "带 #slot 的 target key 先剥 slot");
  for (const bad of ["feishu:chat:oc_topic", "feishu:thread:oc_topic", "feishu:thread:/om_r", "feishu:thread:oc/", "topic:T/P", "chat:wrx", "dm:a|b"]) assert.equal(parseForeignThreadId(bad), undefined, bad);
  // 企微 topic: 的解析一个字没变, 且不认飞书 id (出站规划靠这点把两边分开)
  assert.deepEqual(parseTopicRoomId("topic:T1/P1"), { channel: "T1", post: "P1" });
  assert.equal(parseTopicRoomId(T), undefined);
  assert.equal(isTopicRoomId(T), false);
  assert.deepEqual(parseThreadRoomId("topic:T1/P1"), { channel: "T1", post: "P1" });
  assert.deepEqual(parseThreadRoomId(T), { channel: C, post: "om_root1" });
  assert.equal(parseThreadRoomId("feishu:chat:oc_1"), undefined);
  assert.equal(channelBaseOf("T1"), "chat:T1", "企微频道键不变");
  assert.equal(channelBaseOf(C), C, "飞书容器键本身就是 room id");
  assert.equal(topicOfChannelBase("chat:T1"), "T1");
  assert.equal(topicOfChannelBase(C), C);
  assert.equal(topicOfChannelBase("user:x"), "");
  assert.equal(topicOfChannelBase("chat:"), "");
  assert.equal(isForeignId(C) && isForeignId("slack:x") && !isForeignId("chat:wr1"), true);
  assert.equal(foreignThreadRoomId(C, "om_root1"), T, "容器键 + 根消息 → 话题 room (与适配器的 roomOf 互逆)");
  assert.equal(topicRoomLabel(parseThreadRoomId(T)!, "运营话题群"), "运营话题群 · 帖 _root1");
  assert.equal(topicRoomLabel(parseThreadRoomId(T)!, ""), "oc_topic · 帖 _root1", "没起名: 用容器 chat id 前 8 位, 不是 `feishu:c`");
  assert.equal(topicRoomLabel(parseThreadRoomId("topic:CiDryABCDEF/p1")!, ""), "CiDryABC · 帖 p1", "企微不变");
  ok("topic-room: 命名空间感知 (企微 topic: 不变, 飞书话题 → 容器键)");
}

// ── ② 管家绑定按容器 ──────────────────────────────────────────────────
{
  const store = loadWizardStore(join(ROOT, "wizards.json"));
  store.upsert("chat:A#fix", { identity: "chat:A#fix", name: "fix", description: "修东西的工人", bornAt: 2 });
  const bound = cfgOf({ [C]: "fix" });
  assert.equal(channelOf(bound, T), C, "话题 room → 容器");
  assert.equal(channelOf(bound, T + "#fix"), C, "带 slot 的化身 key 同样回到容器");
  assert.equal(channelOf(bound, C), C, "绑过管家的容器键自己也认得出是频道");
  assert.equal(channelOf(bound, "feishu:chat:oc_plain"), "", "没绑的普通飞书群不是频道");
  assert.equal(channelOf(bound, "feishu:user:ou_a"), "");
  assert.equal(appointedChannelSteward(bound, T), "fix", "话题 room 复用容器的管家绑定");
  assert.equal(stewardIdentityOf(bound, store, T), "chat:A#fix");
  assert.equal(stewardIdentityOf(bound, store, C), "chat:A#fix", "按容器键问 (seatChannelRoom 的口径) 同一个身份");
  assert.equal(appointedChannelSteward(cfgOf(), T), "", "没绑 → 不改变现状 (话题 room 各自默认会话)");
  assert.equal(channelKeyOf(bound, T), C, "频道键 = 容器 room id (企微是 chat:<topic_id>)");
  assert.equal(channelKeyOf(cfgOf(), T), C, "话题 room 总能算出它的容器键 (哪怕没绑)");
  assert.equal(channelMonitorWanted(bound, store, C), true, "飞书容器不走新群引导 (needsOnboarding 只认 chat:), 绑与不绑都直接要 perceptron");
  assert.deepEqual(channelRefOf(bound, T), { channel: C, post: "om_root1" });
  assert.deepEqual(channelRefOf(bound, C), { channel: C, post: "" });
  assert.deepEqual(knownChannels(bound), [C], "绑了管家的容器进已知频道表 (rolepage 的频道框)");
  assert.deepEqual(topicRoomsOf(bound, C, [T, "feishu:thread:oc_other/om_9", "feishu:chat:oc_topic", "chat:wrx"]), [T], "容器下的话题 room (绑定落定 / 换绑时每个 room 补本 room 的 host 实例)");
  assert.equal(channelNameOf(cfgOf({ [C]: "fix" }, { [C]: "运营话题群" }), C), "运营话题群", "频道名表按容器键");
  ok("channel-posts / steward: wrc.channel.steward.<容器 room id> 绑管家, 话题 room 复用");
}

// ── ③ 开新话题 ───────────────────────────────────────────────────────
{
  const bound = cfgOf({ [C]: "fix" });
  const chOf = (b: string) => channelOf(bound, b);
  assert.equal(newPostChannelOf(C, chOf), C, "已绑管家的容器 = 开新话题虚地址");
  assert.equal(newPostChannelOf(" " + C + " ", chOf), C);
  assert.equal(newPostChannelOf(T, chOf), undefined, "话题 room 不是虚地址: 在里面说话 = 评论根话题");
  assert.equal(newPostChannelOf("feishu:chat:oc_plain", chOf), undefined, "没认出的群不算 (isContainer 另问传输)");
  assert.equal(newPostChannelOf("feishu:user:ou_a", chOf), undefined);
  assert.equal(newPostTopicOfRef("#abcd1234", () => C, chOf), C, "#hash8 / 聊天名还原成容器 id 后同口径");

  const reg = createTransportRegistry();
  const fake = createFakeTransport({ id: "feishu" });
  reg.register(fake.transport);
  const seen: string[] = [];
  reg.use({ name: "mark", before: (ctx, m) => { seen.push(`${ctx.addr.kind}:${ctx.room}`); return { ...m, md: m.md + "\n— sig" }; } });
  const made = await reg.createThread(C, { md: "新话题" });
  assert.ok(made.ok && made.root, "registry.createThread 拿回根消息 id");
  assert.deepEqual(seen, [`thread:${C}`], "中间件按话题口径过 (署名尾部以 room 为 principal, 不记群里最后一条)");
  const posted = fake.outbox.at(-1)!;
  assert.equal(posted.kind === "text" && posted.text.endsWith("— sig"), true);
  assert.deepEqual(posted.addr, { kind: "group", chat: "oc_topic" }, "顶层消息 (传输层: 容器里发一条, 它就是话题根)");
  assert.equal((await reg.createThread(T, { md: "x" })).ok, false, "话题 room 不能再开话题");
  assert.equal((await reg.createThread("dm:a|b", { md: "x" })).ok, false);

  // channelNewPost: 先发后记, 开的是 feishu:thread:<C>/<root> room
  const rooms: string[] = [];
  const recorded: string[] = [];
  const out = await channelNewPost(C, {
    caller: { monitor: false, guide: false, hostClass: true, archiveMember: false },
    roomOf: foreignThreadRoomId,
    send: async () => { const r = await reg.createThread(C, { md: "hi" }); return { ok: r.ok, body: r.root ? { post_id: r.root } : {} }; },
    ensureRoom: (r) => { rooms.push(r); },
    record: (r) => { recorded.push(r); return { ok: true } as unknown as Verdict; },
    logShape: () => undefined,
  });
  assert.ok(out.ok && "room" in out);
  const room = (out as { room: string }).room;
  assert.equal(room, `feishu:thread:oc_topic/${(out as { post: string }).post}`);
  assert.deepEqual(rooms, [room]);
  assert.deepEqual(recorded, [room]);
  assert.equal(transportOfRoomId(room), "feishu");
  assert.equal(reg.of(room)?.id, "feishu", "新话题 room 归飞书传输, 之后回评走 registry.send");
  // 不是 host 类 / 存档成员 → 外发之前就拒 (与企微同一道硬门)
  let sent = 0;
  const denied = await channelNewPost(C, { caller: { monitor: false, guide: false, hostClass: false, archiveMember: false }, send: async () => { sent++; return { ok: true, body: {} }; }, ensureRoom: () => undefined, record: () => ({ ok: true }) as unknown as Verdict, logShape: () => undefined });
  assert.equal(denied.ok, false);
  assert.equal(sent, 0, "硬门在发之前判");
  // 发失败: 不开 room、不记行
  const failed = await channelNewPost(C, { caller: { monitor: false, guide: false, hostClass: true, archiveMember: false }, roomOf: foreignThreadRoomId, send: async () => ({ ok: false, body: {}, errmsg: "no perm" }), ensureRoom: () => { throw new Error("不该开 room"); }, record: () => { throw new Error("不该记行"); }, logShape: () => undefined });
  assert.equal(failed.ok, false);
  ok("开新话题: 容器虚地址 + registry.createThread (中间件) + channelNewPost(roomOf) + 硬门");
  void DAEMON;
}

// ── ④ 出站规划不被带偏 ────────────────────────────────────────────────
{
  const deps = { wxOwns: () => false, isTopic: () => false, postRefOf: () => undefined };
  const row = { id: "r1", kind: "say" } as never;
  assert.deepEqual(planOutbound(T, row, deps), { via: "group", chatId: T }, "飞书话题不是企微帖子: 走 group → registry.send(话题 room) = 回评根话题");
  assert.equal(registryRoomOf(planOutbound(T, row, deps), T), T);
  assert.equal(planOutbound("topic:T1/P1", row, deps).via, "post", "企微帖子照旧");
  ok("出站: 飞书话题仍走 registry.send (回评根话题), 企微帖子不变");
}

// ── ⑤ 准入 ───────────────────────────────────────────────────────────
{
  const msg = (chatid: string) => ({ chatid, chattype: "group", from: { userid: "feishu:ou_a" } }) as never;
  assert.deepEqual(authPrincipals(msg(T)), [T, C, "feishu:ou_a"], "话题 room 的准入 = 话题自己 / 容器群 / 发言人 任一在 allowFrom");
  assert.deepEqual(authPrincipals(msg("feishu:chat:oc_1")), ["feishu:chat:oc_1", "feishu:ou_a"], "普通群不变");
  assert.deepEqual(authPrincipals({ chatid: "wrABC", chattype: "group", from: { userid: "u1" } } as never), ["chat:wrABC", "user:u1"], "企微不变");
  ok("准入: 容器群放行 → 群里的话题不必逐个放行");
}

// ── ⑥ room-kind ──────────────────────────────────────────────────────
{
  assert.equal(kindOfId(T), "thread");
  assert.equal(kindOf(T, "wecom-group"), "thread", "ledger 里 open 行写成 wecom-group 的飞书话题 room 仍按 id 认成 thread");
  assert.equal(kindOf(T, "topic-post"), "thread");
  assert.equal(specOf("thread").hostByContainer, true, "话题 room 的 host 按容器绑定 (与企微帖子同一条规则)");
  assert.equal(specOf("container").writable, false);
  assert.equal(kindOfId(C), "group", "容器没有 room: 与群同形的 id 在 kind 表里仍记 group (是不是容器要问传输 isContainer)");
  ok("room-kind: 话题 room = thread, 容器规格在表里");
}

console.log("feishu-topic-container: all passed");
