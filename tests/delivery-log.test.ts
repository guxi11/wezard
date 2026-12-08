// P2-1: 结构化投递账 (state/delivery.jsonl) —— 写口 / 7 天开机清理 / room-hub 集成
// (ok 有 lagMs; gone 区分 ended / no-session / cold-declined / revived)。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DELIVERY_KEEP_MS, deliveryLogPath, openDeliveryLog, type DeliveryEvent } from "../daemon/delivery-log.js";
import { openRoomStore } from "../daemon/rooms.js";
import { createRoomHub, type PasteResult } from "../daemon/room-hub.js";
import { DAEMON, type Who } from "../shared/room.js";
import { uid } from "./room-fixture.js";

const dir = mkdtempSync(join(tmpdir(), "delivery-log-"));
const file = deliveryLogPath(dir);
const lines = (): DeliveryEvent[] => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

// ① 一行一条 JSON
{
  const write = openDeliveryLog(dir);
  write({ t: 1, uid: "u1", target: "chat:a", room: "chat:a", msg: "m1", result: "ok", lagMs: 12 });
  write({ t: 2, uid: "u1", target: "chat:a", room: "chat:a", msg: "m2", result: "gone", reason: "ended", lagMs: 34, stuckMs: 300_000, esc: true });
  const rows = lines();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[1], { t: 2, uid: "u1", target: "chat:a", room: "chat:a", msg: "m2", result: "gone", reason: "ended", lagMs: 34, stuckMs: 300_000, esc: true });
}

// ② boot 清理: 超过 7 天的整份文件删掉
{
  writeFileSync(file, JSON.stringify({ t: 0, uid: "old", target: "x", room: "x", msg: "m", result: "ok", lagMs: 1 }) + "\n");
  const old = (Date.now() - DELIVERY_KEEP_MS - 60_000) / 1000;
  utimesSync(file, old, old);
  const warns: string[] = [];
  openDeliveryLog(dir, { warn: (_o, m) => warns.push(m) });
  assert.equal(existsSync(file), false, "超 7 天 → 开机清掉");
  assert.deepEqual(warns, ["delivery: 超 7 天, 开机清掉旧投递账"]);
  assert.ok(statSync(dir).isDirectory());
}

// ③ hub 集成: ok / gone(no-session) / gone(ended) / gone(cold-declined)
{
  const run = async (opts: { ended?: boolean; cold?: "started" | "birthing" | "declined"; paste?: PasteResult }): Promise<DeliveryEvent[]> => {
    const st = openRoomStore(mkdtempSync(join(tmpdir(), "delivery-hub-")));
    const events: DeliveryEvent[] = [];
    const A = uid(1), B = uid(2);
    const wiz: Record<string, { target: string; name: string }> = { [A]: { target: "chat:wrG", name: "a" }, [B]: { target: "chat:wrG#b", name: "b" } };
    let pastes = 0;
    const hub = createRoomHub({
      store: st, now: () => 10_000, wizardOf: (u) => wiz[u],
      nameOf: (w: Who) => (w.kind === "wizard" ? "." + (wiz[w.id]?.name ?? w.id) : w.id),
      roomLabel: (r) => r, mirror: async () => true, live: async () => true,
      idle: async () => true, interrupt: async () => {},
      paste: async (t): Promise<PasteResult> => {
        if (t !== "chat:wrG#b") return "ok";
        pastes++;
        return pastes === 1 ? (opts.paste ?? "ok") : "ok"; // 冷启动起好后重投: 这次成功
      },
      delivery: (e) => events.push(e),
      endedOf: (t) => !!opts.ended && t === "chat:wrG#b",
      ...(opts.cold ? { coldStart: async () => opts.cold! } : {}),
    });
    const room = "chat:wrG";
    st.ensure(room, { at: 1, kind: "wecom-group", by: DAEMON });
    hub.write(room, [
      { op: "join", at: 1, room, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON },
      { op: "join", at: 2, room, who: { kind: "wizard", id: B }, ord: 2, via: "spawn", by: { kind: "wizard", id: A } },
    ]);
    hub.append(room, { author: { kind: "wizard", id: A }, kind: "ask", origin: "tool", to: [{ kind: "wizard", id: B }], text: "干" });
    await hub.pump();
    return events;
  };

  const ok = await run({});
  assert.equal(ok.length, 1);
  assert.equal(ok[0]!.result, "ok");
  assert.equal(ok[0]!.uid, uid(2));
  assert.equal(ok[0]!.reason, undefined);
  assert.ok(ok[0]!.lagMs >= 0);

  const gone = await run({ paste: "gone" });
  assert.equal(gone[0]!.result, "gone");
  assert.equal(gone[0]!.reason, "no-session", "没有冷启动 = 根本没有会话");

  const ended = await run({ paste: "gone", ended: true });
  assert.equal(ended[0]!.reason, "ended", "endedAt 可区分");

  const declined = await run({ paste: "gone", cold: "declined" });
  assert.equal(declined[0]!.reason, "cold-declined", "冷启动判 declined");

  const revived = await run({ paste: "gone", cold: "started" });
  assert.equal(revived[0]!.result, "ok", "冷启动成功后会重投")
  assert.equal(revived[0]!.reason, undefined, "重投成功 = ok");
}

console.log("delivery-log ok");
