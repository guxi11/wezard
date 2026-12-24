// rolepage chatdetail 的排序口径: 消息行与工具调用节点在同一条时间流里 (排序主键 = 时间)。
//
// 验收: 一轮还在跑时, 别人中途发进来的消息不能被压在这个还在长的工具调用块下面 ——
// 工具块在消息处断开; 中间没有消息的连续调用仍合成一个紧凑块。
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { createChatRoutes, type SimpleHandler } from "../shared/chat-http.js";
import type { DetailStore, TurnDetailRecord } from "../shared/detail-store.js";
import type { WorldFacts } from "../shared/world.js";
import { buildRoomFacts } from "../shared/room-view.js";
import { H, W, room, say, uid } from "./room-fixture.js";

const A = W(uid(1)), H1 = H("U1");
const now = Date.now();
const G = room("chat:wrG", [A, H1], now - 5000);
// 这一轮跑着的时候, 人中途说了一句 (投递要等它闲下来, 但账本行先落地)。
const mid = say(G, { author: H1, kind: "say", text: "中途插一句", origin: "inbound" }, { now: now - 2200 });
assert.ok(mid.wake.includes(A.id), "fixture: 人话唤醒了 A");

const turn: TurnDetailRecord = {
  kind: "turn", id: "t1", createdAt: now - 3000, updatedAt: now - 1700, closed: false,
  target: "chat:wrG#guide", sessionId: "s1", channel: "chat:wrG",
  userQuery: "[agentteam] 干活",
  items: [
    { t: "tool_use", toolUseId: "u1", toolName: "Bash", toolInput: { command: "ls" }, ts: now - 2500 },
    { t: "tool_result", toolUseId: "u1", body: "a", ts: now - 2450 },
    // now-2200: 人的那句 (不是这一轮的 item, 但排在两次调用之间)
    { t: "tool_use", toolUseId: "u2", toolName: "Bash", toolInput: { command: "pwd" }, ts: now - 1800 },
    { t: "tool_result", toolUseId: "u2", body: "/w", ts: now - 1750 },
    { t: "text", body: "做到一半", ts: now - 1700 },
  ],
} as TurnDetailRecord;
const store = { get: (id: string) => (id === "t1" ? turn : undefined), list: () => [turn] } as unknown as DetailStore;
const NAMES = { nameOf: () => "alice", roomLabel: () => "群G" };
const facts: WorldFacts = {
  wizards: [{ target: "chat:wrG#guide", name: "alice", uid: A.id, description: "", chat: "群G", cwd: "/w",
    model: "deepseek-v4.1-flash", cli: "codebuddy", busy: true, alive: true, bornAt: now - 9000, lastActivity: now, summary: "" }],
  rooms: buildRoomFacts([G], NAMES), plans: [], schedules: [],
  chatNames: { "chat:wrG": "群G" }, names: { [A.id]: "alice" }, humanNames: { "human:U1": "张三" },
} as WorldFacts;

const get = (handler: SimpleHandler, query: string): Promise<any> => new Promise((resolve) => {
  const res = { setHeader() {}, end: (body: string) => resolve(JSON.parse(body)) } as unknown as ServerResponse;
  handler({ headers: {} } as IncomingMessage, res, new URL("http://x/?" + query));
});

const run = async (): Promise<void> => {
  const live = { ids: () => [G.id], get: (id: string) => (id === G.id ? G : undefined), ready: () => true };
  const routes = createChatRoutes(store, () => facts, undefined, live);
  const r = await get(routes.wizard, "id=t1&role=alice");
  const rows = r.stream as Array<{ kind: string; id: string; ts: number; html?: string; headless?: boolean; row?: { id: string } }>;
  assert.deepEqual(rows.map((x) => x.kind), ["in", "out", "ledger", "out"], "入 / 工具块 / 人的消息 / 工具块 —— 按时间排成一条流");
  assert.equal(rows[2]!.row!.id, mid.id, "中途插进来的消息排在自己的时刻上, 不在过程块下面");
  assert.match(rows[1]!.html!, /data-use="u1"/, "第一块只有消息之前的那次调用");
  assert.ok(!/data-use="u2"/.test(rows[1]!.html!), "消息之后的调用不并进前一块");
  assert.match(rows[3]!.html!, /data-use="u2"/, "第二块是消息之后的调用");
  assert.match(rows[3]!.html!, /class="bubble note/, "中间没有消息的相邻调用与 CLI 原话合在同一块里");
  assert.ok(!/data-use="u1"/.test(rows[3]!.html!), "第二块不重复第一次调用");
  assert.ok(rows[1]!.ts < rows[2]!.ts && rows[2]!.ts < rows[3]!.ts, "行按 ts 严格递增");
  assert.equal(rows[1]!.headless, false, "第一块带轮次头");
  assert.equal(rows[3]!.headless, true, "后续块不重复轮次头");
  console.log("wizard-stream-order: 消息与工具调用同一条时间流, 连续调用合成紧凑块");
};

await run();

// ── 续篇: final text 并入前一个工具块 ──────────────────────────────────
// 一轮以 chat_reply 收尾时, 现在的形状是「工具块 / 气泡 / final text 过程」三块;
// 无工具调用的 final text 要并回前一个工具块 (块按块首时刻排序, 气泡仍独立成行)。
const A2 = W(uid(3));
const G2 = room("chat:wrM", [A2, H1], now - 6000);
say(G2, { author: H1, kind: "say", text: "开个头", origin: "inbound" }, { now: now - 5000 });
const t2: TurnDetailRecord = {
  kind: "turn", id: "t2", createdAt: now - 3000, updatedAt: now - 2300, closed: false,
  target: "chat:wrM#guide", sessionId: "s2", channel: "chat:wrM", userQuery: "[agentteam] 干活",
  items: [
    { t: "tool_use", toolUseId: "c1", toolName: "Bash", toolInput: { command: "ls" }, ts: now - 2500 },
    { t: "tool_result", toolUseId: "c1", body: "a", ts: now - 2450 },
    { t: "text", body: "最后收尾", ts: now - 2400, final: true },
  ],
} as TurnDetailRecord;
const replied2 = say(G2, { author: A2, kind: "say", text: "回复", origin: "tool" }, { now: now - 2420 });
const facts2: WorldFacts = {
  wizards: [{ target: "chat:wrM#guide", name: "alice", uid: A2.id, description: "", chat: "群M", cwd: "/w",
    model: "deepseek-v4.1-flash", cli: "codebuddy", busy: true, alive: true, bornAt: now - 9000, lastActivity: now, summary: "" }],
  rooms: buildRoomFacts([G2], NAMES), plans: [], schedules: [],
  chatNames: { "chat:wrM": "群M" }, names: { [A2.id]: "alice" }, humanNames: { "human:U1": "张三" },
} as WorldFacts;
const store2 = { get: (id: string) => (id === "t2" ? t2 : undefined), list: () => [t2] } as unknown as DetailStore;

// ── 反向: 工具块与 final text 之间插过别人的消息 → 仍断开 ────────────────
const A3 = W(uid(4));
const G3 = room("chat:wrN", [A3, H1], now - 6000);
say(G3, { author: H1, kind: "say", text: "开个头", origin: "inbound" }, { now: now - 5000 });
say(G3, { author: H1, kind: "say", text: "中途插一句", origin: "inbound" }, { now: now - 2430 });
const t3: TurnDetailRecord = {
  ...t2, id: "t3", target: "chat:wrN#guide", sessionId: "s3", channel: "chat:wrN",
} as TurnDetailRecord;
const facts3: WorldFacts = {
  ...facts2,
  wizards: [{ ...facts2.wizards[0]!, target: "chat:wrN#guide", uid: A3.id }],
  rooms: buildRoomFacts([G3], NAMES),
  chatNames: { "chat:wrN": "群N" }, names: { [A3.id]: "alice" },
} as WorldFacts;
const store3 = { get: (id: string) => (id === "t3" ? t3 : undefined), list: () => [t3] } as unknown as DetailStore;

const runTail = async (): Promise<void> => {
  const l2 = { ids: () => [G2.id], get: (id: string) => (id === G2.id ? G2 : undefined), ready: () => true };
  const r2 = await get(createChatRoutes(store2, () => facts2, undefined, l2).wizard, "id=t2&role=alice");
  const rows = r2.stream as Array<{ kind: string; id: string; ts: number; html?: string; said?: Array<{ id: string; text: string }> }>;
  assert.deepEqual(rows.map((x) => x.kind), ["ledger", "in", "out", "out"], "开头的账本行 / 入 / 工具块 / 气泡");
  const block = rows[2]!, bubble = rows[3]!;
  assert.match(block.html!, /data-use="c1"/, "工具块里有那次调用");
  assert.match(block.html!, /最后收尾/, "final text 并进前一个工具块");
  assert.equal(block.ts, now - 2500, "合并块的排序时刻取前一个工具块的时刻, 不是 final text 的");
  assert.equal(bubble.said![0]!.id, replied2.id, "账本气泡仍按自己的时刻独立成行");
  assert.equal(bubble.ts, now - 2420);

  const l3 = { ids: () => [G3.id], get: (id: string) => (id === G3.id ? G3 : undefined), ready: () => true };
  const r3 = await get(createChatRoutes(store3, () => facts3, undefined, l3).wizard, "id=t3&role=alice");
  const rows3 = r3.stream as Array<{ kind: string; ts: number; html?: string }>;
  assert.deepEqual(rows3.map((x) => x.kind), ["ledger", "in", "out", "ledger", "out"], "中间插过消息: 工具块 / 消息 / final text 三块仍分开");
  assert.ok(!/最后收尾/.test(rows3[2]!.html!), "foreign cut 之前的工具块不并入 final text");
  assert.match(rows3[4]!.html!, /最后收尾/, "final text 单独成块");
  console.log("wizard-stream-order: final text 并回前一个工具块 (跨气泡) / foreign cut 仍断开");
};

await runTail();
