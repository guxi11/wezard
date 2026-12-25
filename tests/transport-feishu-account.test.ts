// 飞书适配器的多账号 (docs/evolve/multi-account-transport.md §2): 默认账号 id 形状不变, 命名账号 `feishu@sales:` 往返 / 互斥 / 入站盖章。
// 假 client, 不联网。
import assert from "node:assert/strict";
import pino from "pino";
import type { CardAction, HumanLine, InboundSink, Card } from "../shared/transport.js";
import { addrOf as defAddrOf, humanId as defHumanId, owns as defOwns, openIdOf as defOpenIdOf, roomOf as defRoomOf, makeAddr } from "../daemon/transport/feishu/addr.js";
import { actionOfCallback } from "../daemon/transport/feishu/card.js";
import { humanLineOf } from "../daemon/transport/feishu/inbound.js";
import { createFeishuTransport } from "../daemon/transport/feishu/transport.js";
import { asCardEvent, asMessageEvent, cardEventFixture, createFakeLark, messageEventFixture } from "./support/fake-lark-client.js";

const ok = (what: string): void => console.log(`  ✓ [feishu-account] ${what}`);
const log = pino({ level: "silent" });
const cfg = { appId: "cli_a5fb0ae6a4000000", appSecret: "secret", domain: "feishu" as const, botName: "" };

const sales = makeAddr("sales");
const ops = makeAddr("ops");
const dflt = makeAddr();

// ── 1. 默认账号: id 形状与老版本一字不变 ──
{
  assert.equal(dflt.prefix, "feishu:");
  assert.equal(defRoomOf({ kind: "group", chat: "oc_x" }), "feishu:chat:oc_x");
  assert.equal(defRoomOf({ kind: "direct", chat: "ou_x" }), "feishu:user:ou_x");
  assert.equal(defRoomOf({ kind: "thread", container: "oc_x", root: "om_y" }), "feishu:thread:oc_x/om_y");
  assert.equal(defHumanId("ou_x"), "feishu:ou_x");
  assert.equal(defOpenIdOf("feishu:ou_x"), "ou_x");
  assert.equal(defOpenIdOf("ou_x"), "ou_x");
  assert.deepEqual(defAddrOf("feishu:thread:oc_x/om_y"), { kind: "thread", container: "oc_x", root: "om_y" });
  assert.deepEqual(defAddrOf("feishu:user:ou_x"), { kind: "direct", chat: "ou_x" });
  assert.equal(defAddrOf("feishu:thread:oc_x"), undefined, "话题缺根 = 不是可发的 room");
  assert.equal(defOwns("feishu:chat:oc_x"), true);
  assert.equal(defOwns("slack:chat:C0123ABCD"), false);
  assert.equal(defOwns("chat:wrABC"), false);
  ok("默认账号: 具名导出 = makeAddr() 的实例, id 形状与老版本一致");
}

// ── 2. 命名账号: 往返 ──
{
  assert.equal(sales.prefix, "feishu@sales:");
  const rooms = [
    [{ kind: "group", chat: "oc_x" }, "feishu@sales:chat:oc_x"],
    [{ kind: "direct", chat: "ou_x" }, "feishu@sales:user:ou_x"],
    [{ kind: "thread", container: "oc_x", root: "om_y" }, "feishu@sales:thread:oc_x/om_y"],
  ] as const;
  for (const [a, room] of rooms) {
    assert.equal(sales.roomOf(a), room);
    assert.deepEqual(sales.addrOf(room), a, `addrOf(${room})`);
    assert.equal(sales.roomOf(sales.addrOf(room)!), room, "roomOf ∘ addrOf = id");
  }
  assert.equal(sales.humanId("ou_x"), "feishu@sales:ou_x");
  assert.equal(sales.openIdOf("feishu@sales:ou_x"), "ou_x");
  assert.equal(sales.bareOf("feishu@sales:chat:oc_x"), "oc_x");
  assert.equal(sales.bareOf("feishu@sales:thread:oc_x/om_y"), "oc_x/om_y");
  assert.equal(dflt.bareOf("feishu:thread:oc_x/om_y"), "oc_x/om_y");
  ok("命名账号 feishu@sales:chat|user|thread 往返 addrOf/roomOf, humanId/openIdOf/bareOf 按本前缀");
}

// ── 3. 互斥: 默认不认命名, 命名不认默认也不认别的命名 ──
{
  assert.equal(dflt.owns("feishu@sales:chat:oc_x"), false, "默认账号绝不认 feishu@x:");
  assert.equal(dflt.addrOf("feishu@sales:chat:oc_x"), undefined);
  assert.equal(sales.owns("feishu:chat:oc_x"), false);
  assert.equal(sales.addrOf("feishu:chat:oc_x"), undefined);
  assert.equal(sales.owns("feishu@ops:chat:oc_x"), false);
  assert.equal(ops.owns("feishu@sales:chat:oc_x"), false);
  assert.equal(sales.owns("slack@sales:chat:C0123ABCD"), false, "别的 kind 同名账号也不认");
  assert.equal(sales.owns("chat:wrABC"), false);
  assert.equal(sales.openIdOf("feishu:ou_x"), "feishu:ou_x", "别的账号的人 id 不剥");
  ok("owns / addrOf 按 (kind, account) 互斥");
}

// ── 4. 入站纯函数盖章 ──
{
  const ev = asMessageEvent(messageEventFixture({ message: { chat_id: "oc_1", message_id: "om_a1" } }));
  const def = humanLineOf(ev, {}, 1)!;
  assert.equal("account" in def, false, "默认账号不盖 account");
  assert.equal(def.sender.id, "feishu:ou_alice");
  assert.equal("account" in def.handle, false);

  const l = humanLineOf(ev, { account: "sales" }, 1)!;
  assert.equal(l.account, "sales");
  assert.equal(l.sender.id, "feishu@sales:ou_alice", "人 id = 本账号前缀 + open_id");
  assert.equal(l.handle.account, "sales");
  assert.equal(l.handle.transport, "feishu");
  assert.equal(sales.roomOf(l.addr), "feishu@sales:chat:oc_1");

  const withMention = humanLineOf(asMessageEvent(messageEventFixture({
    message: { mentions: [{ key: "@_user_1", id: { union_id: "", user_id: "", open_id: "ou_bob" }, name: "bob", tenant_key: "t", mentioned_type: "user" }, ...(messageEventFixture().event as { message: { mentions: never[] } }).message.mentions] },
  })), { account: "sales", botOpenId: "ou_bot_self" }, 1)!;
  assert.deepEqual(withMention.mentionsOthers, ["feishu@sales:ou_bob"], "被 @ 的他人 id 也带账号前缀");

  const a = actionOfCallback(asCardEvent(cardEventFixture({ value: { wz: 1, c: "req1", k: "allow" } })), 7, "sales")!;
  assert.equal(a.account, "sales");
  assert.equal(a.actor, "feishu@sales:ou_alice");
  assert.equal(a.handle.account, "sales");
  const ad = actionOfCallback(asCardEvent(cardEventFixture({ value: { wz: 1, c: "req1", k: "allow" } })), 7)!;
  assert.equal("account" in ad, false);
  assert.equal(ad.actor, "feishu:ou_alice");
  ok("humanLineOf / actionOfCallback: 命名账号盖 account + 带前缀的人 id, 默认账号一字不变");
}

// ── 5. 整条链路: 两个实例并存, 互不串味 ──
{
  const mk = (account?: string) => {
    const fake = createFakeLark();
    const t = createFeishuTransport({ cfg, log, client: fake.client, ...(account ? { account } : {}) });
    const lines: HumanLine[] = [];
    const actions: CardAction[] = [];
    const life: Array<{ account?: string; state: string }> = [];
    const sink: InboundSink = { message: (l) => lines.push(l), action: (a) => actions.push(a), lifecycle: (e) => life.push(e) };
    return { fake, t, lines, actions, life, sink };
  };
  const d = mk();
  const s = mk("sales");
  await d.t.start(d.sink);
  await s.t.start(s.sink);

  assert.equal(d.t.account, undefined, "默认实例 account 缺省");
  assert.equal(s.t.account, "sales");
  assert.equal(d.t.id, "feishu");
  assert.equal(s.t.id, "feishu");
  assert.equal(s.t.owns("feishu@sales:chat:oc_1"), true);
  assert.equal(s.t.owns("feishu:chat:oc_1"), false);
  assert.equal(d.t.owns("feishu@sales:chat:oc_1"), false);
  assert.equal(d.t.owns("feishu:chat:oc_1"), true);
  assert.equal(s.t.reachable("feishu@sales:chat:oc_1"), true);
  assert.equal(s.t.reachable("feishu:chat:oc_1"), false);
  assert.deepEqual(s.t.addrOf("feishu@sales:chat:oc_1"), { kind: "group", chat: "oc_1" });
  assert.equal((s.t.status().detail as { account?: string }).account, "sales");

  // 入站
  s.fake.handlers()!.message(asMessageEvent(messageEventFixture({ eventId: "e1", message: { message_id: "om_s1" } })));
  d.fake.handlers()!.message(asMessageEvent(messageEventFixture({ eventId: "e2", message: { message_id: "om_d1" } })));
  assert.equal(s.lines[0]!.account, "sales");
  assert.equal(s.lines[0]!.sender.id, "feishu@sales:ou_alice");
  assert.equal(s.lines[0]!.handle.account, "sales");
  assert.equal(d.lines[0]!.account, undefined);
  assert.equal(d.lines[0]!.sender.id, "feishu:ou_alice");
  assert.equal(s.t.roomOf(s.lines[0]!.addr), "feishu@sales:chat:oc_1");

  // 出站: 往命名实例的 room 发, 走它自己的 client
  const card: Card = { id: "req1", title: "t", body: "b", buttons: [{ key: "allow", label: "允许" }] };
  const r = await s.t.sendCard(s.t.addrOf("feishu@sales:chat:oc_1")!, card);
  assert.ok(r.ok);
  assert.equal(s.fake.sent.length, 1);
  assert.equal(d.fake.sent.length, 0, "另一个实例的 client 没动");

  // 点击
  s.fake.handlers()!.card(asCardEvent(cardEventFixture({ eventId: "c1", value: { wz: 1, c: "req1", k: "allow" } })));
  assert.equal(s.actions[0]!.account, "sales");
  assert.equal(s.actions[0]!.actor, "feishu@sales:ou_alice");
  assert.equal(s.actions[0]!.handle.account, "sales");

  // 占位气泡句柄带 account
  const ph = await s.t.placeholder!.open(s.lines[0]!.handle);
  assert.equal(ph?.account, "sales");
  assert.equal(ph?.transport, "feishu");
  const phd = await d.t.placeholder!.open(d.lines[0]!.handle);
  assert.equal(phd !== undefined && "account" in phd, false, "默认实例的句柄不盖 account");

  // 话题 / 容器: 命名账号按自己前缀处理
  s.fake.chats["oc_topic"] = { chat_mode: "topic" };
  assert.equal(await s.t.isContainer!("feishu@sales:chat:oc_topic"), true);
  assert.equal(await s.t.isContainer!("feishu:chat:oc_topic"), false, "别的账号的 id 不是我的容器");
  const th = await s.t.createThread!("oc_topic", { md: "新话题" });
  assert.ok(th.ok && th.root);
  await s.t.history!("feishu@sales:thread:oc_1/om_root1", {});
  await s.t.history!("feishu@sales:chat:oc_1", {});
  assert.deepEqual(s.fake.listCalls.map((c) => c.container.id).slice(-1), ["oc_1"], "history 按本账号前缀裁出群 id");

  // lifecycle 盖章
  s.fake.handlers()!.lifecycle("down", "net");
  assert.equal(s.life.at(-1)!.account, "sales");
  d.fake.handlers()!.lifecycle("down", "net");
  assert.equal("account" in d.life.at(-1)!, false);

  await s.t.stop();
  assert.equal(s.life.at(-1)!.account, "sales", "stop 的 down 也带账号");
  await d.t.stop();
  ok("两实例并存: owns 互斥, 入站 / 点击 / 句柄 / lifecycle 盖账号, 出站各走各的 client, 容器 / 历史按本前缀");
}

// ── 6. 账号名校验 ──
{
  const fake = createFakeLark();
  assert.throws(() => createFeishuTransport({ cfg, log, client: fake.client, account: "Bad Name" }), /非法账号名/);
  assert.throws(() => createFeishuTransport({ cfg, log, client: fake.client, account: "a:b" }), /非法账号名/);
  assert.equal(createFeishuTransport({ cfg, log, client: fake.client, account: "default" }).account, undefined, "显式 default = 默认实例");
  ok("非法账号名拒绝; account:'default' 等同缺省");
}

console.log("transport-feishu-account: all passed");
