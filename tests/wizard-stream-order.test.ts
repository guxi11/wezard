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
  userQuery: "[wezard] 干活",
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
