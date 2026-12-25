// Slack 适配器的多账号 (docs/evolve/multi-account-transport.md §2): 默认账号 id 形状不变, 命名账号 `slack@sales:` 往返 / 互斥 / 入站盖章。
// 假 client, 不联网。
import assert from "node:assert/strict";
import pino from "pino";
import type { Card, CardAction, HumanLine, InboundSink } from "../shared/transport.js";
import { addrOfRoom, makeSlackAddr, ownsRoom, roomOfAddr, userIdOf, whoOf } from "../daemon/transport/slack/addr.js";
import { clickOf } from "../daemon/transport/slack/blocks.js";
import { humanLineOf } from "../daemon/transport/slack/inbound.js";
import { createSlackTransport } from "../daemon/transport/slack/index.js";
import { ALICE, BOT, createFakeSlack } from "./support/fake-slack-api.js";

const ok = (what: string): void => console.log(`  ✓ [slack-account] ${what}`);
const log = pino({ level: "silent" });
const cfg = { botToken: "xoxb-test", appToken: "xapp-test", botName: "" };
const msgEvent = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: "message", channel: "C0123ABCD", user: ALICE, text: "Hello world", ts: "1355517523.000005", channel_type: "channel", ...over,
});

const sales = makeSlackAddr("sales");
const ops = makeSlackAddr("ops");
const dflt = makeSlackAddr();

// ── 1. 默认账号: id 形状与老版本一字不变 ──
{
  assert.equal(dflt.prefix, "slack:");
  assert.equal(roomOfAddr({ kind: "group", chat: "C0123ABCD" }), "slack:chat:C0123ABCD");
  assert.equal(roomOfAddr({ kind: "direct", chat: ALICE }), `slack:user:${ALICE}`);
  assert.equal(roomOfAddr({ kind: "thread", container: "C0123ABCD", root: "1700000000.000100" }), "slack:thread:C0123ABCD/1700000000.000100");
  assert.equal(whoOf(ALICE), `slack:${ALICE}`);
  assert.equal(userIdOf(`slack:${ALICE}`), ALICE);
  assert.equal(userIdOf(ALICE), ALICE);
  assert.deepEqual(addrOfRoom("slack:thread:C0123ABCD/1700000000.000100"), { kind: "thread", container: "C0123ABCD", root: "1700000000.000100" });
  assert.equal(addrOfRoom("slack:chat:lower"), undefined, "channel id 形状不对");
  assert.equal(ownsRoom("slack:chat:C0123ABCD"), true);
  assert.equal(ownsRoom("feishu:chat:oc_1"), false);
  assert.equal(ownsRoom("chat:wrABC"), false);
  ok("默认账号: 具名导出 = makeSlackAddr() 的实例, id 形状与老版本一致");
}

// ── 2. 命名账号: 往返 ──
{
  assert.equal(sales.prefix, "slack@sales:");
  const rooms = [
    [{ kind: "group", chat: "C0123ABCD" }, "slack@sales:chat:C0123ABCD"],
    [{ kind: "direct", chat: ALICE }, `slack@sales:user:${ALICE}`],
    [{ kind: "thread", container: "C0123ABCD", root: "1700000000.000100" }, "slack@sales:thread:C0123ABCD/1700000000.000100"],
  ] as const;
  for (const [a, room] of rooms) {
    assert.equal(sales.roomOfAddr(a), room);
    assert.deepEqual(sales.addrOfRoom(room), a, `addrOfRoom(${room})`);
    assert.equal(sales.ownsRoom(room), true);
  }
  assert.equal(sales.whoOf(ALICE), `slack@sales:${ALICE}`);
  assert.equal(sales.userIdOf(`slack@sales:${ALICE}`), ALICE);
  assert.equal(sales.addrOfRoom("slack@sales:chat:lower"), undefined, "命名账号同样校验 channel id 形状");
  ok("命名账号 slack@sales:chat|user|thread 往返, whoOf / userIdOf 按本前缀");
}

// ── 3. 互斥 ──
{
  assert.equal(dflt.ownsRoom("slack@sales:chat:C0123ABCD"), false, "默认账号绝不认 slack@x:");
  assert.equal(dflt.addrOfRoom("slack@sales:chat:C0123ABCD"), undefined);
  assert.equal(sales.ownsRoom("slack:chat:C0123ABCD"), false);
  assert.equal(sales.addrOfRoom("slack:chat:C0123ABCD"), undefined);
  assert.equal(sales.ownsRoom("slack@ops:chat:C0123ABCD"), false);
  assert.equal(ops.ownsRoom("slack@sales:chat:C0123ABCD"), false);
  assert.equal(sales.ownsRoom("feishu@sales:chat:C0123ABCD"), false, "别的 kind 同名账号也不认");
  assert.equal(sales.userIdOf(`slack:${ALICE}`), `slack:${ALICE}`, "别的账号的人 id 不剥");
  ok("ownsRoom / addrOfRoom 按 (kind, account) 互斥");
}

// ── 4. 入站纯函数盖章 ──
{
  const ctx = { botUserId: BOT };
  const def = humanLineOf(msgEvent(), ctx)!;
  assert.equal("account" in def, false, "默认账号不盖 account");
  assert.equal(def.sender.id, `slack:${ALICE}`);
  assert.equal("account" in def.handle, false);

  const l = humanLineOf(msgEvent({ text: `<@${BOT}> hi <@U0OTHER01>` }), { ...ctx, account: "sales" })!;
  assert.equal(l.account, "sales");
  assert.equal(l.sender.id, `slack@sales:${ALICE}`);
  assert.equal(l.handle.account, "sales");
  assert.equal(l.handle.transport, "slack");
  assert.deepEqual(l.mentionsOthers, ["slack@sales:U0OTHER01"], "被 @ 的他人 id 也带账号前缀");
  assert.equal(sales.roomOfAddr(l.addr), "slack@sales:chat:C0123ABCD");
  ok("humanLineOf: 命名账号盖 account + 带前缀的人 id, 默认账号一字不变");
}

// ── 5. 整条链路: 两个实例并存, 互不串味 ──
{
  const mk = (account?: string) => {
    const fake = createFakeSlack();
    const t = createSlackTransport({ cfg, log, client: fake.api, ...(account ? { account } : {}) });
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

  assert.equal(d.t.account, undefined);
  assert.equal(s.t.account, "sales");
  assert.equal(s.t.owns("slack@sales:chat:C0123ABCD"), true);
  assert.equal(s.t.owns("slack:chat:C0123ABCD"), false);
  assert.equal(d.t.owns("slack@sales:chat:C0123ABCD"), false);
  assert.equal(d.t.owns("slack:chat:C0123ABCD"), true);
  assert.equal(s.t.reachable("slack@sales:chat:C0123ABCD"), true);
  assert.equal(s.t.reachable("slack:chat:C0123ABCD"), false);
  assert.equal((s.t.status().detail as { account?: string }).account, "sales");

  s.fake.emitEvent("message", msgEvent({ text: "你好 @bot" }));
  d.fake.emitEvent("message", msgEvent({ text: "你好 @bot" }));
  assert.equal(s.lines[0]!.account, "sales");
  assert.equal(s.lines[0]!.sender.id, `slack@sales:${ALICE}`);
  assert.equal(s.lines[0]!.handle.account, "sales");
  assert.equal(d.lines[0]!.account, undefined);
  assert.equal(d.lines[0]!.sender.id, `slack:${ALICE}`);

  // 出站: 命名实例的 room → 它自己的 client; DM 的 user id 剥的是本前缀
  const room = s.t.addrOf(`slack@sales:user:${ALICE}`)!;
  assert.deepEqual(room, { kind: "direct", chat: ALICE });
  const card: Card = { id: "req1", title: "t", body: "b", buttons: [{ key: "allow", label: "允许" }] };
  assert.ok((await s.t.sendCard(room, card)).ok);
  assert.equal(s.fake.posts.length, 1);
  assert.equal(d.fake.posts.length, 0, "另一个实例的 client 没动");
  assert.equal(await s.t.resolveName!(`slack@sales:${ALICE}`), "alice");

  // 点击
  s.fake.emitInteractive(s.fake.clickPayload(card, "allow"));
  assert.equal(s.actions[0]!.account, "sales");
  assert.equal(s.actions[0]!.actor, `slack@sales:${ALICE}`);
  assert.equal(s.actions[0]!.handle.account, "sales");
  const bare = clickOf(s.fake.clickPayload(card, "allow"));
  assert.ok(bare.kind === "action" && !("account" in bare.action), "clickOf 本身只负责人 id 前缀; account 由适配器盖");
  const named = clickOf(s.fake.clickPayload(card, "allow"), 1, "sales");
  assert.ok(named.kind === "action" && named.action.actor === `slack@sales:${ALICE}`);

  // 占位气泡句柄带 account
  const ph = await s.t.placeholder!.open(s.lines[0]!.handle);
  assert.equal(ph?.account, "sales");
  assert.equal(ph?.transport, "slack");
  const phd = await d.t.placeholder!.open(d.lines[0]!.handle);
  assert.equal(phd !== undefined && "account" in phd, false, "默认实例的句柄不盖 account");

  // lifecycle 盖章
  s.fake.emitState("disconnected", "net");
  assert.equal(s.life.at(-1)!.account, "sales");
  d.fake.emitState("disconnected", "net");
  assert.equal("account" in d.life.at(-1)!, false);
  await s.t.stop();
  assert.equal(s.life.at(-1)!.account, "sales", "stop 的 down 也带账号");
  await d.t.stop();
  ok("两实例并存: owns 互斥, 入站 / 点击 / 句柄 / lifecycle 盖 account, 出站各走各的 client");
}

// ── 6. 账号名校验 ──
{
  const fake = createFakeSlack();
  assert.throws(() => createSlackTransport({ cfg, log, client: fake.api, account: "Bad Name" }), /非法账号名/);
  assert.equal(createSlackTransport({ cfg, log, client: fake.api, account: "default" }).account, undefined, "显式 default = 默认实例");
  ok("非法账号名拒绝; account:'default' 等同缺省");
}

console.log("transport-slack-account: all passed");
