// 投递失败 (modal / gone / failed): 按 (uid, room, msg) 退避 + 上限, 首次 modal/gone 落可见 undelivered 系统行,
// delivery 账同状态不重复写, 到上限停 (新行到来仍可立即投); 失败到上限的通用 failed 也落一行说明。
// 运行: npx tsx tests/room-delivery-retry.test.ts
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRoomStore } from "../daemon/rooms.js";
import { createRoomHub, DELIVERY_FAIL_BASE_MS, DELIVERY_FAIL_MAX_ATTEMPTS, type PasteResult } from "../daemon/room-hub.js";
import type { DeliveryEvent } from "../daemon/delivery-log.js";
import { DAEMON, type Who } from "../shared/room.js";
import { uid } from "./room-fixture.js";

const A = uid(1), B = uid(2);
const wiz: Record<string, { target: string; name: string }> = {
  [A]: { target: "chat:wrG", name: "lead" },
  [B]: { target: "chat:wrG#b", name: "b" },
};
const nameOf = (w: Who): string => (w.kind === "wizard" ? "." + (wiz[w.id]?.name ?? w.id) : w.id);
const log = { info: () => {}, warn: () => {}, debug: () => {}, child: () => log } as never;

const mk = (initial: PasteResult) => {
  const store = openRoomStore(mkdtempSync(join(tmpdir(), "room-retry-")));
  let clock = 1_000_000;
  let result: PasteResult = initial;
  let calls = 0;
  const events: DeliveryEvent[] = [];
  const hub = createRoomHub({
    store, log, now: () => clock,
    wizardOf: (u) => wiz[u], nameOf, roomLabel: (r) => r,
    mirror: async () => true, live: async () => false, idle: async () => true, interrupt: async () => {},
    paste: async (target) => { if (target !== wiz[B]!.target) return "ok"; calls++; return result; },
    delivery: (e) => { if (e.uid === B) events.push(e); },
  });
  const room = "adhoc:retry" + calls + Math.round(clock);
  store.ensure(room, { at: 1, kind: "adhoc", by: DAEMON });
  hub.write(room, [
    { op: "join", at: 1, room, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room, who: { kind: "wizard", id: B }, ord: 2, via: "spawn", by: { kind: "wizard", id: A } },
  ]);
  const ask = (text: string): string => {
    const v = hub.append(room, { author: { kind: "wizard", id: A }, kind: "ask", origin: "tool", to: [{ kind: "wizard", id: B }], text });
    assert.ok(v.ok);
    return v.row.id;
  };
  const sysRows = () => store.get(room)!.msgs.filter((m) => m.sys === "undelivered");
  return {
    hub, store, room, events, sysRows, ask,
    get calls() { return calls; }, get clock() { return clock; }, set clock(v: number) { clock = v; },
    set result(v: PasteResult) { result = v; },
  };
};

// ① modal: 首次落一行可见 undelivered (说清停在原生确认框), 退避窗口内不重试, 同状态不重写 delivery 账, 到上限停
{
  const t = mk("modal");
  const id = t.ask("干");
  await t.hub.pump();
  assert.equal(t.calls, 1, "首次尝试");
  assert.equal(t.events.length, 1, "写一条 delivery 账");
  assert.equal(t.events[0]!.result, "failed", "modal 在投递账里归 failed");
  assert.equal(t.events[0]!.reason, "modal");
  const rows = t.sysRows();
  assert.equal(rows.length, 1, "落一条可见的 undelivered 系统行");
  assert.deepEqual(rows[0]!.re, [id]);
  assert.match(rows[0]!.text, /原生确认框/);
  assert.ok(rows[0]!.wake.includes(A), "唤醒提问者");
  // 退避窗口内 (29.999s): 不重试
  t.clock += DELIVERY_FAIL_BASE_MS - 1;
  await t.hub.pump();
  assert.equal(t.calls, 1, "退避窗口内不重试");
  // 到期重试: 仍 modal → 不重写 sys 行 / delivery 账
  t.clock += 1;
  await t.hub.pump();
  assert.equal(t.calls, 2, "退避到期再试");
  assert.equal(t.sysRows().length, 1, "系统行只写一次");
  assert.equal(t.events.length, 1, "同状态不重写 delivery.jsonl");
  // 连续重试到上限
  for (let n = 2; n < DELIVERY_FAIL_MAX_ATTEMPTS; n++) {
    t.clock += 20 * 60_000;
    await t.hub.pump();
  }
  assert.equal(t.calls, DELIVERY_FAIL_MAX_ATTEMPTS, "重试到上限次数");
  assert.equal(t.events.length, 1, "全过程 delivery 账只一行");
  t.clock += 24 * 3600_000;
  await t.hub.pump();
  assert.equal(t.calls, DELIVERY_FAIL_MAX_ATTEMPTS, "到上限后不再自动重试");
  // 新行到来仍可立即尝试 (不被旧行的上限卡死); 成功推进游标清掉失败状态
  t.result = "ok";
  t.ask("又来一件");
  await t.hub.pump();
  assert.equal(t.calls, DELIVERY_FAIL_MAX_ATTEMPTS + 1, "新行是新的 key → 立刻重试");
  assert.ok(t.store.get(t.room)!.members.get("wizard:" + B)!.seen > 0, "投成功 → 游标推进");
}

// ② gone: 首次落 undelivered (没有会话), delivery 账对同一条 gone 不重复写; 到上限停
{
  const t = mk("gone");
  const id = t.ask("投不进去");
  await t.hub.pump();
  assert.equal(t.sysRows().length, 1);
  assert.match(t.sysRows()[0]!.text, /没有会话/);
  assert.deepEqual(t.sysRows()[0]!.re, [id]);
  assert.equal(t.events.length, 1);
  assert.equal(t.events[0]!.result, "gone");
  assert.equal(t.events[0]!.reason, "no-session");
  for (let n = 1; n < DELIVERY_FAIL_MAX_ATTEMPTS; n++) {
    t.clock += 20 * 60_000;
    await t.hub.pump();
  }
  assert.equal(t.calls, DELIVERY_FAIL_MAX_ATTEMPTS);
  assert.equal(t.events.length, 1, "gone 不每次重写 delivery.jsonl");
  assert.equal(t.sysRows().length, 1, "系统行只写一次");
  t.clock += 24 * 3600_000;
  await t.hub.pump();
  assert.equal(t.calls, DELIVERY_FAIL_MAX_ATTEMPTS, "上限后不再重试");
}

// ③ 通用 failed: 前几次不落系统行, 到上限落一行 (连续 N 次投递失败); delivery 账只一行
{
  const t = mk("failed");
  const id = t.ask("网络抖");
  await t.hub.pump();
  assert.equal(t.sysRows().length, 0, "普通 failed 先不写系统行 (可能自己好)");
  assert.equal(t.events.length, 1);
  assert.equal(t.events[0]!.result, "failed");
  for (let n = 1; n < DELIVERY_FAIL_MAX_ATTEMPTS; n++) {
    t.clock += 20 * 60_000;
    await t.hub.pump();
  }
  assert.equal(t.calls, DELIVERY_FAIL_MAX_ATTEMPTS);
  const rows = t.sysRows();
  assert.equal(rows.length, 1, "到上限落一行可见说明");
  assert.deepEqual(rows[0]!.re, [id]);
  assert.match(rows[0]!.text, /连续 5 次投递失败/);
  assert.equal(t.events.length, 1, "delivery 账只一行");
}

console.log("room-delivery-retry ok");
