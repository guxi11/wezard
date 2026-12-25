// 飞书卡片点击: 回调响应里同步回新卡 (+ PATCH 兜底 + 计时日志)。
//   症状: 点了确认卡 UI 不刷新, 人以为没点上又点一次 —— 回调处理器回空、卡只靠事后 PATCH 改。
//   官方 (card-callback-communication): card.action.trigger 须在 3 秒内响应, 响应体 {toast?, card?:{type:"raw", data}} 里的 card 立刻换掉原卡。
//   1. 适配器: sink 处理器 updateCard 的第一张卡 → 回调响应 (2.0 raw 卡), PATCH 在响应之后照发; 第二张只 PATCH
//   2. 没人改卡 → sink 收口后立刻回空响应 (不拖到 2s); sink 不给 promise 且没人改 → 2s 上限回空
//   3. 重复事件 / 不是 corps 的卡 → 空响应; 计时日志 (callback response / patch done)
//   4. 端到端: registry + cardPortOfRegistry + 真 approval 处理器 + requestConfirm —— 点 ✅ 的回调响应就是「已确认」终态卡, 重复点 (stale) 也有响应
//   5. 占位卡 JSON 带 update_multi (PATCH 前提)
// 运行: npx tsx tests/feishu-card-response.test.ts
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ConfigSchema } from "../shared/config.js";
import type { Card, CardAction, InboundSink } from "../shared/transport.js";
import { makeApprovalActionHandler, requestConfirm } from "../daemon/approval.js";
import { cardPortOfRegistry } from "../daemon/card-port.js";
import { createTransportRegistry } from "../daemon/transports.js";
import { markdownCardJson, renderLarkCard } from "../daemon/transport/feishu/card.js";
import { createFeishuTransport } from "../daemon/transport/feishu/transport.js";
import type { LarkCardResponse } from "../daemon/transport/feishu/types.js";
import { asCardEvent, cardEventFixture, createFakeLark } from "./support/fake-lark-client.js";

type J = Record<string, any>;
const ok = (what: string): void => console.log(`  ✓ ${what}`);
const CFG = { appId: "cli_a5fb0ae6a4000000", appSecret: "s", domain: "feishu" as const, botName: "" };
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 收日志行 (pino 写进数组), 断言计时日志。 */
const capture = (): { log: pino.Logger; lines: J[] } => {
  const lines: J[] = [];
  return { lines, log: pino({ level: "info" }, { write: (s: string) => { lines.push(JSON.parse(s) as J); } }) };
};

const card = (id: string, title: string, done = false): Card => ({
  id, title, body: "b",
  buttons: [{ label: done ? "✅ 已处理" : "✅ 确认", key: `K|${id}`, ...(done ? { inert: true } : {}) }],
});

let n = 0;
const click = (c: Card, key: string, messageId: string, eventId = `ev${++n}`): Promise<LarkCardResponse | undefined> =>
  Promise.resolve(createdRig!.fake.handlers()!.card(asCardEvent(cardEventFixture({ eventId, value: { wz: 1, c: c.id, k: key }, messageId }))));

interface Rig { fake: ReturnType<typeof createFakeLark>; t: ReturnType<typeof createFeishuTransport>; actions: CardAction[]; lines: J[] }
let createdRig: Rig | undefined;
const rig = async (action: (a: CardAction, t: Rig["t"]) => void | Promise<void>): Promise<Rig> => {
  const fake = createFakeLark();
  const { log, lines } = capture();
  const t = createFeishuTransport({ cfg: CFG, log, client: fake.client });
  const actions: CardAction[] = [];
  const sink: InboundSink = { message: () => undefined, lifecycle: () => undefined, action: (a) => { actions.push(a); return action(a, t); } };
  await t.start(sink);
  createdRig = { fake, t, actions, lines };
  return createdRig;
};

// ── 1. 第一张新卡 = 回调响应, PATCH 之后照发 ─────────────────────────────────
{
  const c = card("c1", "待确认");
  const done = card("c1", "已确认", true);
  const r = await rig(async (a, t) => { await sleep(20); await t.updateCard(a, done); });
  const sent = await r.t.sendCard({ kind: "group", chat: "oc_1" }, c);
  assert.ok(sent.ok && sent.msgId);
  const patchesAtResponse: number[] = [];
  const t0 = Date.now();
  const resp = await click(c, "K|c1", sent.msgId!).then((v) => { patchesAtResponse.push(r.fake.patches.length); return v; });
  assert.ok(Date.now() - t0 < 1000, "有人改卡就立刻回, 不等 2s 上限");
  assert.equal(resp?.card?.type, "raw");
  assert.deepEqual(resp!.card!.data, renderLarkCard(done), "回调响应 = 终态卡 (2.0, 与 PATCH 同一份渲染)");
  assert.equal((resp!.card!.data as J).schema, "2.0");
  assert.equal((resp!.card!.data as J).config.update_multi, true, "共享卡声明 update_multi");
  assert.equal(patchesAtResponse[0], 0, "回调响应先于 PATCH");
  await sleep(50);
  assert.equal(r.fake.patches.length, 1, "PATCH 兜底照发");
  assert.equal(r.fake.patches[0]!.id, sent.msgId);
  assert.deepEqual(JSON.parse(r.fake.patches[0]!.content), renderLarkCard(done));
  // 日志: 点击 → 响应 → PATCH 完成
  const respLog = r.lines.find((l) => l.msg === "feishu card click: callback response")!;
  const patchLog = r.lines.find((l) => l.msg === "feishu card click: patch done")!;
  assert.equal(respLog.response, "card");
  assert.equal(typeof respLog.respondMs, "number");
  assert.equal(patchLog.offeredToCallback, true);
  assert.equal(patchLog.ok, true);
  assert.equal(typeof patchLog.patchMs, "number");
  ok("第一张新卡进回调响应 (终态 2.0 卡), PATCH 在响应后照发, 计时日志齐");
}

// ── 1b. 同一次点击的第二次 updateCard 只 PATCH ───────────────────────────────
{
  const c = card("c2", "待确认");
  const first = card("c2", "中间态");
  const last = card("c2", "最终态", true);
  const r = await rig(async (a, t) => { await t.updateCard(a, first); await t.updateCard(a, last); });
  const sent = await r.t.sendCard({ kind: "group", chat: "oc_1" }, c);
  const resp = await click(c, "K|c2", sent.msgId!);
  assert.deepEqual(resp!.card!.data, renderLarkCard(first), "响应只取第一张");
  await sleep(50);
  assert.equal(r.fake.patches.length, 2);
  assert.deepEqual(JSON.parse(r.fake.patches[1]!.content), renderLarkCard(last), "后一张靠 PATCH 追上");
  ok("同一次点击只有第一张卡进响应, 后面的走 PATCH");
}

// ── 2. 没人改卡 ──────────────────────────────────────────────────────────────
{
  const c = card("c3", "x");
  const r = await rig(async () => { await sleep(10); }); // 处理器收口但不改卡 (比如「展开完整命令」)
  const sent = await r.t.sendCard({ kind: "group", chat: "oc_1" }, c);
  const t0 = Date.now();
  const resp = await click(c, "K|c3", sent.msgId!);
  assert.equal(resp, undefined, "没人改卡 = 空响应");
  assert.ok(Date.now() - t0 < 1000, "sink 收口就回, 不拖到 2s");
  assert.equal(r.lines.find((l) => l.msg === "feishu card click: callback response")!.response, "idle");
  assert.equal(r.fake.patches.length, 0);
  ok("处理器收口没改卡 → 立刻回空响应");
}
{
  const c = card("c4", "x");
  const r = await rig(() => undefined); // sink 不返回 promise (老接线): 只能靠 2s 上限
  const sent = await r.t.sendCard({ kind: "group", chat: "oc_1" }, c);
  const t0 = Date.now();
  const resp = await click(c, "K|c4", sent.msgId!);
  const ms = Date.now() - t0;
  assert.equal(resp, undefined);
  assert.ok(ms >= 1900 && ms < 2800, `上限 2s (实际 ${ms}ms), 给飞书 3s 超时留余量`);
  assert.equal(r.lines.find((l) => l.msg === "feishu card click: callback response")!.response, "timeout");
  ok("sink 无 promise 且没人改卡 → 2s 上限回空响应");
}

// ── 2b. 处理器慢 (>2s) 才改卡: 响应已回空, 卡靠 PATCH 追上 ───────────────────
{
  const c = card("c5", "x");
  const done = card("c5", "晚到", true);
  const r = await rig(async (a, t) => { await sleep(2300); await t.updateCard(a, done); });
  const sent = await r.t.sendCard({ kind: "group", chat: "oc_1" }, c);
  const resp = await click(c, "K|c5", sent.msgId!);
  assert.equal(resp, undefined, "超过 2s 的慢处理器不拖住回调");
  await sleep(600);
  assert.equal(r.fake.patches.length, 1, "晚到的卡走 PATCH");
  assert.equal(r.lines.find((l) => l.msg === "feishu card click: patch done")!.offeredToCallback, false);
  ok("慢处理器: 响应不等它, PATCH 兜底");
}

// ── 3. 重复事件 / 外人的卡 ───────────────────────────────────────────────────
{
  const c = card("c6", "x");
  const done = card("c6", "ok", true);
  const r = await rig(async (a, t) => { await t.updateCard(a, done); });
  const sent = await r.t.sendCard({ kind: "group", chat: "oc_1" }, c);
  const first = await click(c, "K|c6", sent.msgId!, "dup1");
  assert.ok(first?.card);
  const again = await click(c, "K|c6", sent.msgId!, "dup1");
  assert.equal(again, undefined, "同一 event_id 重推: 空响应, 不重复处理");
  assert.equal(r.actions.length, 1);
  const foreign = await Promise.resolve(r.fake.handlers()!.card(asCardEvent(cardEventFixture({ eventId: "other", value: { not: "ours" }, messageId: "om_z" }))));
  assert.equal(foreign, undefined, "不是 corps 的卡: 空响应");
  ok("重复事件 / 外人的卡 → 空响应");
}

// ── 4. 端到端: registry + 真 approval 处理器 + requestConfirm ────────────────
{
  const fake = createFakeLark();
  const { log, lines } = capture();
  const t = createFeishuTransport({ cfg: CFG, log, client: fake.client });
  createdRig = { fake, t, actions: [], lines };
  const reg = createTransportRegistry();
  reg.register(t);
  const cards = cardPortOfRegistry(reg);
  const cfg = ConfigSchema.parse({ bot: { botId: "t", secret: "t" }, defaultChat: "feishu:chat:oc_1", daemon: { stateDir: join(mkdtempSync(join(tmpdir(), "fcr-")), "state") } });
  const act = makeApprovalActionHandler({ cards, log, cfg });
  // 与 daemon/index.ts onCardAction 同形: 处理器各自 catch, 全收口后 resolve
  const sink: InboundSink = {
    message: () => undefined, lifecycle: () => undefined,
    action: (a) => Promise.all([act(a).catch(() => undefined)]).then(() => undefined),
  };
  await reg.start(sink);
  const cf = await requestConfirm({ cards, cfg, principal: "feishu:chat:oc_1", who: "probe", title: "放权: danger.skipAll", body: "false → true", timeoutMs: 5000 });
  const sentCard = fake.sent.find((s) => s.msgType === "interactive")!;
  const body = JSON.parse(sentCard.content) as J;
  const btn = JSON.stringify(body).match(/"k":"(CONFIRM\|[^"]+\|yes)","c":"([^"]+)"|"c":"([^"]+)","k":"(CONFIRM\|[^"]+\|yes)"/)!;
  const key = btn[1] ?? btn[4]!;
  const cardId = btn[2] ?? btn[3]!;
  const t0 = Date.now();
  const resp = await Promise.resolve(fake.handlers()!.card(asCardEvent(cardEventFixture({ eventId: "e2e1", value: { wz: 1, c: cardId, k: key }, messageId: sentCard.id }))));
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(await cf.decided, true, "点 ✅ 解开 pending");
  assert.ok(resp?.card, "回调响应带新卡");
  const data = resp!.card!.data as J;
  assert.equal(data.header.template, "grey", "回调响应里的卡已是终态 (灰, 按钮 inert)");
  assert.ok(JSON.stringify(data).includes('"disabled":true'), "终态按钮禁用, 不会再被点第二次");
  await sleep(50);
  assert.equal(fake.patches.length, 1, "PATCH 兜底也发了");
  // 重复点 (stale): 同样有响应, 卡保持终态
  const resp2 = await Promise.resolve(fake.handlers()!.card(asCardEvent(cardEventFixture({ eventId: "e2e2", value: { wz: 1, c: cardId, k: key }, messageId: sentCard.id }))));
  assert.ok(resp2?.card, "重复点击也回一张终态卡 (不是空响应)");
  assert.equal((resp2!.card!.data as J).header.template, "grey");
  assert.ok(lines.some((l) => l.msg === "feishu card click: callback response" && l.response === "card"));
  ok("端到端: 确认卡点击 → 回调响应即终态卡 (灰/按钮禁用) → PATCH 兜底; 重复点也有响应");
}

// ── 5. 占位卡 PATCH 前提 ─────────────────────────────────────────────────────
{
  const j = JSON.parse(markdownCardJson("⏳ 处理中…")) as J;
  assert.equal(j.schema, "2.0");
  assert.equal(j.config.update_multi, true, "占位卡声明 update_multi (PATCH 前提), 不用再补字段");
  ok("占位卡 JSON 已带 config.update_multi");
}

console.log("feishu-card-response: all passed");
process.exit(0);
