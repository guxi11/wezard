// 占位气泡表 (daemon/bubble-table.ts) + registry.coverPlaceholder + 飞书适配器的诊断日志。全程假实现, 不联网。
//   A. 飞书人话: open → 第一条 re 它的 reply cover (成功不再另发) / open 没开成 / cover 被拒撤卡
//   B. 防孤儿: 到期 close / duty 关账没人 re 它 → close / reload 后过期项清表 / cover 与 sweep 并发不互相撤
//   C. 企微 frame 项一字不变
//   D. registry.coverPlaceholder 走出站中间件 (页脚 / 分页) 对真飞书适配器
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { createBubbleTable, dueHandles, gcBubbles, rowOpenIn, type Bubble, type BubbleTableDeps } from "../daemon/bubble-table.js";
import { createTransportRegistry } from "../daemon/transports.js";
import { createFeishuTransport } from "../daemon/transport/feishu/transport.js";
import { applyOp, emptyRoom, type RoomOp, type Who } from "../shared/room.js";
import { loadJsonMap } from "../shared/json-map-store.js";
import type { HumanLine, InboundSink, OutboundMiddleware, ReplyHandle } from "../shared/transport.js";
import { asMessageEvent, createFakeLark, messageEventFixture } from "./support/fake-lark-client.js";

const ok = (what: string): void => console.log(`  ✓ ${what}`);
const dir = mkdtempSync(join(tmpdir(), "bubble-table-"));
let n = 0;
const file = (): string => join(dir, `b${++n}.json`);
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

const H: ReplyHandle = { transport: "feishu", data: { chatId: "oc_1", messageId: "om_in" } };
const opened = (id: string): ReplyHandle => ({ transport: "feishu", data: { chatId: "oc_1", messageId: "om_in", placeholder: id } });

interface Rig { calls: string[]; t: ReturnType<typeof createBubbleTable>; store: ReturnType<typeof loadJsonMap<Bubble>>; clock: { now: number }; open: Map<string, boolean>; logs: string[]; }
const rig = (over: Partial<BubbleTableDeps> & { path?: string; openOk?: boolean; coverOk?: boolean } = {}): Rig => {
  const calls: string[] = [];
  const logs: string[] = [];
  const clock = { now: 1_000 };
  const open = new Map<string, boolean>(); // row → duty 还开着
  const store = loadJsonMap<Bubble>(over.path ?? file(), (rows) => gcBubbles(rows, clock.now), { strict: true });
  const t = createBubbleTable({
    store,
    now: () => clock.now,
    coverFrame: async (_f, id, md) => { calls.push(`frame:${id}:${md}`); },
    openCard: async (h, md) => { calls.push(`open:${md}`); return over.openOk === false ? undefined : opened("ph_" + (h.data as { messageId: string }).messageId); },
    coverCard: async (room, h, md) => { calls.push(`cover:${room}:${(h.data as { placeholder: string }).placeholder}:${md}`); return over.coverOk !== false; },
    closeCard: async (h) => { calls.push(`close:${(h.data as { placeholder: string }).placeholder}`); },
    rowOpen: (_room, row) => open.get(row),
    log: { info: (_o, m) => logs.push("info " + m), warn: (_o, m) => logs.push("warn " + m) },
    ...over,
  });
  return { calls, t, store, clock, open, logs };
};

// ── A. open → cover ───────────────────────────────────────────────
{
  const r = rig();
  r.open.set("r1", true);
  r.t.hang("m1", "feishu:chat:oc_1", "r1", H, "⏳ 处理中…", 5_000);
  await tick();
  assert.deepEqual(r.calls, ["open:⏳ 处理中…"], "首帧 = 调用方给的文本");
  assert.deepEqual(r.store.get("m1"), { handle: opened("ph_om_in"), room: "feishu:chat:oc_1", row: "r1", expires: 5_000 }, "句柄 / room / 人话行 id / 到期 都进表 (可 JSON 往返)");
  assert.deepEqual(JSON.parse(JSON.stringify(r.store.all())), r.store.all());
  assert.equal(await r.t.cover("m1", "答复"), true);
  assert.deepEqual(r.calls.slice(1), ["cover:feishu:chat:oc_1:ph_om_in:答复"]);
  assert.equal(r.store.get("m1"), undefined, "盖成就清表");
  assert.equal(await r.t.cover("m1", "第二条"), false, "只有第一条 re 它的 reply 盖, 之后的普通发送");
  assert.ok(r.logs.includes("info bubble: 占位卡已开") && r.logs.includes("info bubble: 占位卡已盖成答复"), "open / cover 成功各一行 info");
  ok("人话 open → 第一条 reply cover 成功 (不再另发) → 清表");
}
{
  // open 还在飞时 cover 来了 (快答): 等 open 落表再盖, 不漏
  let release!: () => void;
  const gate = new Promise<void>((res) => { release = res; });
  const r = rig({ openCard: async () => { await gate; return opened("ph_slow"); } });
  r.open.set("r1", true);
  r.t.hang("m1", "feishu:chat:oc_1", "r1", H, "x", 5_000);
  const covering = r.t.cover("m1", "快答");
  release();
  assert.equal(await covering, true);
  assert.deepEqual(r.calls, ["cover:feishu:chat:oc_1:ph_slow:快答"]);
  ok("open 在飞时来的 cover 等它落表再盖");
}
{
  const r = rig({ openOk: false });
  r.open.set("r1", true);
  r.t.hang("m1", "feishu:chat:oc_1", "r1", H, "x", 5_000);
  await tick();
  assert.deepEqual(r.store.all(), {}, "开不成不落表");
  assert.equal(await r.t.cover("m1", "答"), false, "没占位 → 调用方走普通发送");
  assert.ok(r.logs.includes("warn bubble: 占位卡没开成 (传输拒了), 答复走普通发送"), "open 失败有 warn");
  const t2 = rig({ openCard: async () => { throw new Error("boom"); } });
  t2.t.hang("m1", "feishu:chat:oc_1", "r1", H, "x", 5_000);
  await tick();
  assert.deepEqual(t2.store.all(), {});
  assert.ok(t2.logs.includes("warn bubble: 占位卡开卡失败, 答复走普通发送"));
  ok("open 没开成 / 抛错: 不落表, 答复照常发, 各有一行 warn");
}
{
  const r = rig({ coverOk: false });
  r.open.set("r1", true);
  r.t.hang("m1", "feishu:chat:oc_1", "r1", H, "x", 5_000);
  await tick();
  assert.equal(await r.t.cover("m1", "答"), false);
  assert.deepEqual(r.calls.slice(1), ["cover:feishu:chat:oc_1:ph_om_in:答", "close:ph_om_in"], "盖被拒: 撤卡再让调用方普通发送, 不留一张转圈的卡");
  assert.equal(r.store.get("m1"), undefined);
  assert.ok(r.logs.includes("warn bubble: 占位卡没盖成, 撤回后走普通发送"));
  const t2 = rig({ coverCard: async () => { throw new Error("net"); } });
  t2.t.hang("m1", "feishu:chat:oc_1", "r1", H, "x", 5_000);
  await tick();
  assert.equal(await t2.t.cover("m1", "答"), false);
  assert.ok(t2.calls.includes("close:ph_om_in") && t2.logs.includes("warn bubble: 占位卡覆盖抛错, 撤回后走普通发送"));
  ok("cover 被拒 / 抛错: 撤卡 + warn, 返回 false");
}

// ── B. 防孤儿 ─────────────────────────────────────────────────────
{
  const r = rig();
  r.open.set("r1", true);
  r.t.hang("m1", "feishu:chat:oc_1", "r1", H, "x", 5_000);
  await tick();
  await r.t.sweep();
  assert.equal(r.calls.filter((c) => c.startsWith("close")).length, 0, "未到期且 duty 还开着: 不动");
  r.clock.now = 5_000;
  await r.t.sweep();
  assert.deepEqual(r.calls.filter((c) => c.startsWith("close")), ["close:ph_om_in"], "到期没人 cover → 撤回");
  assert.deepEqual(r.store.all(), {}, "…并清表");
  await r.t.sweep();
  assert.equal(r.calls.filter((c) => c.startsWith("close")).length, 1, "不二次撤回");
  assert.ok(r.logs.includes("info bubble: 占位卡已撤回"), "close 成功一行 info");
  ok("到期没人 cover → close + 清表, 幂等");
}
{
  const r = rig();
  r.open.set("r1", true);
  r.t.hang("m1", "feishu:chat:oc_1", "r1", H, "x", 50_000);
  await tick();
  r.open.set("r1", undefined as unknown as boolean); // 读不到账本
  await r.t.sweep();
  assert.equal(r.calls.filter((c) => c.startsWith("close")).length, 0, "读不到账本 = 不动 (宁可晚撤)");
  r.open.set("r1", false); // duty 全关了, 没有 reply re 它 (chat_say 答的)
  await r.t.sweep();
  assert.deepEqual(r.calls.filter((c) => c.startsWith("close")), ["close:ph_om_in"], "duty 关了没人 cover → 撤回");
  assert.equal(r.store.get("m1"), undefined);
  ok("duty 关账但没有 re 它的 reply → close + 清表");
}
{
  // 开卡落表时这行人话已经关账 (快答 / 没人接): 落表后立刻对一次, 不等下一拍
  const r = rig();
  r.open.set("r1", false);
  r.t.hang("m1", "feishu:chat:oc_1", "r1", H, "x", 50_000);
  await tick(); await tick();
  assert.deepEqual(r.calls, ["open:x", "close:ph_om_in"]);
  ok("落表时 duty 已关: 立即撤回");
}
{
  // cover 与 sweep 并发: closedHook 的 sweep 紧跟在 fanout 的 cover 之后同步到, 不能把正要盖的卡撤了
  const r = rig();
  r.open.set("r1", true);
  r.t.hang("m1", "feishu:chat:oc_1", "r1", H, "x", 50_000);
  await tick();
  r.open.set("r1", false); // 这条 reply 关了账
  const covering = r.t.cover("m1", "答"); // 同步占位
  await r.t.sweep();
  assert.equal(await covering, true);
  assert.deepEqual(r.calls.filter((c) => c.startsWith("close")), [], "没被 sweep 抢着撤");
  ok("cover 与 sweep 并发: 盖的那张不被撤");
}
{
  // reload: 盘上有 过期句柄 / 未过期句柄 / 过期 frame / 未过期 frame / 坏项
  const path = file();
  const stale = { handle: opened("ph_old"), room: "feishu:chat:oc_1", row: "r0", expires: 500 };
  const live = { handle: opened("ph_live"), room: "feishu:chat:oc_1", row: "r9", expires: 9_000 };
  writeFileSync(path, JSON.stringify({ s: stale, l: live, fo: { frame: { a: 1 }, expires: 500 }, fl: { frame: { a: 2 }, expires: 9_000 }, bad: "x" }));
  const r = rig({ path });
  r.open.set("r9", true);
  r.store.set("trigger-gc", { frame: { z: 1 }, expires: 9_000 }); // 任何一次写都会跑 gc
  assert.deepEqual(Object.keys(r.store.all()).sort(), ["fl", "l", "s", "trigger-gc"], "gc 丢过期 frame 与坏项, 但**不丢句柄项** (丢了就没人撤那张卡)");
  r.clock.now = 1_000;
  await r.t.sweep();
  assert.deepEqual(r.calls, ["close:ph_old"], "reload 后只撤过期的句柄, 没过期的留着等 cover");
  assert.deepEqual(Object.keys(r.store.all()).sort(), ["fl", "l", "trigger-gc"]);
  ok("reload 后过期句柄项: gc 不丢、sweep 撤卡并清表; 未过期保留");
}
{
  assert.deepEqual(dueHandles({ a: { handle: H, room: "r", row: "x", expires: 10 }, f: { frame: {}, expires: 1 } }, 5, () => false, new Set()), [{ msgid: "a", why: "settled" }], "frame 项不归它管");
  assert.deepEqual(dueHandles({ a: { handle: H, room: "r", row: "x", expires: 10 } }, 5, () => false, new Set(["a"])), [], "busy 的跳过");
  ok("dueHandles 纯判定");
}

// ── C. 企微 frame 项不变 ──────────────────────────────────────────
{
  const r = rig();
  r.t.rememberFrame("w1", { req: 1 }, 5_000);
  r.t.rememberFrame("", { req: 1 }, 5_000);
  r.t.rememberFrame("w2", undefined, 5_000);
  assert.deepEqual(Object.keys(r.store.all()), ["w1"], "空 msgid / 空 frame 不记");
  assert.deepEqual(r.store.get("w1"), { frame: { req: 1 }, expires: 5_000 }, "落盘形状与改前一致");
  assert.equal(await r.t.cover("w1", "答"), true);
  assert.deepEqual(r.calls, ["frame:w1:答"]);
  assert.equal(await r.t.cover("w1", "再答"), true, "frame 项盖了不摘 (与改前一致, 靠 expires 回收)");
  r.clock.now = 6_000;
  assert.equal(await r.t.cover("w1", "过期"), false, "过期 = false, 退回普通发送");
  const bad = rig({ coverFrame: async () => { throw new Error("stream gone"); } });
  bad.t.rememberFrame("w1", { req: 1 }, 5_000);
  assert.equal(await bad.t.cover("w1", "x"), false);
  assert.ok(bad.logs.includes("warn room: 占位气泡覆盖失败, 退回普通发送"));
  assert.equal(await bad.t.cover("nope", "x"), false);
  await r.t.sweep();
  assert.deepEqual(r.calls.filter((c) => c.startsWith("close")), [], "sweep 不碰 frame 项");
  ok("企微 frame 项: 记 / 盖 / 过期 / 失败 与改前一致, sweep 不碰");
}

// ── D. registry.coverPlaceholder × 真飞书适配器 + 出站中间件 ─────────
{
  const fake = createFakeLark();
  const feishu = createFeishuTransport({ cfg: { appId: "cli_a5fb0ae6a4000000", appSecret: "s", domain: "feishu", botName: "" }, log: pino({ level: "silent" }), client: fake.client, inboxDir: join(dir, "inbox"), now: () => 5 });
  const lines: HumanLine[] = [];
  const sink: InboundSink = { message: (l) => lines.push(l), action: () => undefined, lifecycle: () => undefined };
  await feishu.start(sink);
  const reg = createTransportRegistry();
  reg.register(feishu);
  const mw: OutboundMiddleware = { name: "foot", before: (_c, m) => ({ ...m, md: m.md + "\n\n— footer" }) };
  reg.use(mw);
  fake.handlers()!.message(asMessageEvent(messageEventFixture({ message: { message_id: "om_h1", chat_id: "oc_1", chat_type: "group", content: JSON.stringify({ text: "@_user_1 hi" }) } })));
  const line = lines[0]!;
  const room = reg.roomOfLine(line)!;
  assert.equal(room, "feishu:chat:oc_1");
  // 与 index.ts 的 openCard / coverCard / closeCard 同接线
  const store = loadJsonMap<Bubble>(file(), (rows) => gcBubbles(rows, Date.now()), { strict: true });
  const infos: string[] = [];
  const t = createBubbleTable({
    store,
    coverFrame: async () => undefined,
    openCard: (h, md) => reg.byId(h.transport, h.account)!.placeholder!.open(h, md),
    coverCard: (rm, h, md) => reg.coverPlaceholder(rm, h, { md }),
    closeCard: async (h) => { await reg.byId(h.transport, h.account)!.placeholder!.close(h); },
    rowOpen: () => true,
    log: { info: (_o, m) => infos.push(m), warn: (_o, m) => infos.push("WARN " + m) },
  });
  t.hang("om_h1", room, "r1", line.handle!, "🧙 .w ⏳ 处理中…", Date.now() + 60_000);
  await tick(); await tick();
  const card = fake.sent.at(-1)!;
  assert.equal(card.msgType, "interactive");
  assert.ok(card.content.includes("处理中"), "首帧是「处理中」卡");
  assert.equal(await t.cover("om_h1", "🧙 .w\n\n结论"), true);
  assert.equal(fake.patches.length, 1, "整卡 PATCH 成正文");
  assert.ok(fake.patches[0]!.content.includes("结论") && fake.patches[0]!.content.includes("— footer"), "盖上去的正文过了出站中间件 (页脚)");
  assert.equal(fake.sent.length, 1, "盖成功就不另发");
  // 到期撤卡
  t.hang("om_h2", room, "r2", line.handle!, "x", Date.now() - 1);
  await tick(); await tick();
  await t.sweep();
  assert.equal(fake.removed.length, 1, "到期撤回 = 删那条卡");
  // 空答复被中间件丢 → false (卡由调用方 / sweep 善后)
  const drop: OutboundMiddleware = { name: "gate", before: () => ({ drop: "empty" }) };
  const reg2 = createTransportRegistry();
  reg2.register(feishu);
  reg2.use(drop);
  const h = (await feishu.placeholder!.open(line.handle!))!;
  assert.equal(await reg2.coverPlaceholder(room, h, { md: "" }), false);
  assert.equal(await reg.coverPlaceholder("dm:a|b", h, { md: "x" }), false, "room 没传输 = false");
  // 适配器 open / cover / close 失败有日志: 用带记录的 log 复核
  const warns: string[] = [];
  const fake2 = createFakeLark();
  const f2 = createFeishuTransport({ cfg: { appId: "cli_a5fb0ae6a4000000", appSecret: "s", domain: "feishu", botName: "" }, log: { child: () => ({}) as never, warn: (_o: unknown, m: string) => warns.push(m), info: () => undefined, debug: () => undefined, error: () => undefined } as never, client: fake2.client, inboxDir: join(dir, "inbox2"), now: () => 5 });
  const lines2: HumanLine[] = [];
  await f2.start({ ...sink, message: (l) => lines2.push(l) });
  fake2.handlers()!.message(asMessageEvent(messageEventFixture({ message: { message_id: "om_h9", chat_id: "oc_1", chat_type: "group", content: JSON.stringify({ text: "@_user_1 hi" }) } })));
  const hh = (await f2.placeholder!.open(lines2[0]!.handle!))!;
  fake2.expirePatches();
  assert.equal(await f2.placeholder!.update!(hh, "x"), false);
  assert.equal(await f2.placeholder!.cover(hh, "x"), false);
  assert.equal(await f2.placeholder!.cover({ transport: "feishu", data: {} }, "x"), false);
  assert.ok(warns.filter((w) => /update 被拒|cover 被拒|没有占位消息 id/.test(w)).length >= 3, "update / cover 被拒不再静默: " + warns.join(" | "));
  ok("registry.coverPlaceholder 走中间件盖卡 / 到期撤卡 / 被 gate 丢 → false; 适配器 patch 被拒有 warn");
}

// ── E. 话题群 (有 monitor): 人话行交给 monitor 还没判时 duty 为空, 不能当「已了结」把刚开的卡撤回 ──
{
  const room = "feishu:thread:oc_g/om_root";
  const human: Who = { kind: "human", id: "feishu:ou_h" };
  const monitor: Who = { kind: "wizard", id: "w_mon" };
  const owner: Who = { kind: "wizard", id: "w_own" };
  const at = 1;
  const base = (): RoomOp[] => [
    { op: "open", at, room, kind: "wecom-group", by: { kind: "daemon", id: "d" } },
    { op: "join", at, room, who: owner, ord: 1, via: "founder", by: { kind: "daemon", id: "d" } },
    { op: "join", at, room, who: monitor, ord: 2, via: "invite", by: { kind: "daemon", id: "d" }, role: "monitor" },
  ] as RoomOp[];
  const say = (id: string, seq: number, extra: Record<string, unknown>): RoomOp =>
    ({ op: "msg", at, room, id, seq, author: human, ord: 0, speak: "human", kind: "say", text: "x", origin: "inbound", ...extra }) as RoomOp;
  const fold = (ops: RoomOp[]) => ops.reduce(applyOp, emptyRoom(room));

  // 交给 monitor 还没判: 卡留着 (这就是话题群「处理中」被撤回的根因)
  const pending = fold([...base(), say("r.1", 1, { monitor: true, wake: [monitor] })]);
  assert.equal(rowOpenIn(pending, "r.1"), true, "monitor 行未判 = 还挂着");
  // monitor 判给 owner → 在 owner 名下开 duty, 仍挂着; 关账后才算了结
  const judged = fold([...base(), say("r.1", 1, { monitor: true, wake: [monitor] }),
    { op: "perceive", at, room, duty: "r.1", to: [owner], asker: human, by: monitor } as RoomOp]);
  assert.equal(rowOpenIn(judged, "r.1"), true, "判过且 duty 未关 = 挂着");
  const closed = fold([...base(), say("r.1", 1, { monitor: true, wake: [monitor] }),
    { op: "perceive", at, room, duty: "r.1", to: [owner], asker: human, by: monitor } as RoomOp,
    { op: "msg", at, room, id: "r.2", seq: 2, author: owner, ord: 1, speak: "member", kind: "reply", text: "ok", re: ["r.1"], status: "done", closes: ["r.1@wizard:w_own"] } as RoomOp]);
  assert.equal(rowOpenIn(closed, "r.1"), false, "duty 关了 = 了结");
  // 普通群: 人话直接开给 host 的 duty, 行为不变
  const plain = fold([...base().slice(0, 2), say("r.1", 1, { wake: [owner] })]);
  assert.equal(rowOpenIn(plain, "r.1"), true);
  assert.equal(rowOpenIn(plain, "nope"), undefined, "账本里没有这行 = 不动");
  assert.equal(rowOpenIn(undefined, "r.1"), undefined);
  ok("rowOpenIn: monitor 行未判不算了结 (话题群占位卡不被抢撤), 判后 / 关账 / 普通群照旧");
}

rmSync(dir, { recursive: true, force: true });
console.log("bubble-table: ok");
