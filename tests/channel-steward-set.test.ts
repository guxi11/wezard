// 话题群 (飞书) 的「绑管家」: config_set 写 chatPolicy.<话题键 | 话题容器键>.steward 改写到频道表
// wrc.channel.steward.<容器键>, 且频道表被写的当下, 该容器每个话题 room 的 host 立刻换成新绑类在本 room 的实例
// (旧 host —— 全局管家 —— 不离开)。对照: 普通群 / 没有话题 room 的容器键仍落 chatPolicy。
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../shared/config.js";
import { applyOp, DAEMON, emptyRoom, openDuties, roomHost, type RoomOp, type RoomState } from "../shared/room.js";
import { loadClassStore } from "../daemon/classes.js";
import { loadWizardStore } from "../daemon/wizard.js";
import { applyHot, pinChatKeys, planSet } from "../daemon/config-api.js";
import { reseatChannelHosts } from "../daemon/channel-rebind.js";
import { appointedChannelSteward, stewardIdentityOf } from "../daemon/steward.js";

const CONTAINER = "feishu:chat:oc_topicgrp";
const THREAD = `feishu:thread:oc_topicgrp/om_root1`;
const THREAD2 = `feishu:thread:oc_topicgrp/om_root2`;
const dir = mkdtempSync(join(tmpdir(), "chan-steward-set-"));
const cfg = ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, daemon: { stateDir: join(dir, "state") }, defaultChat: "user:home" });
const src = join(dir, "config.jsonc");
writeFileSync(src, "{\n  \"bot\": { \"botId\": \"b\" }\n}\n");

// ── pinChatKeys ──
const hasThreads = (c: string): boolean => c === CONTAINER;
const pin = (path: string, h = hasThreads) => pinChatKeys(cfg, { path, op: "set", value: "lisct" } as never, h) as { path: string; ok?: false; reason?: string };
assert.equal(pin(`chatPolicy.${THREAD}.steward`).path, `wrc.channel.steward.${CONTAINER}`, "话题 room 键 → 频道表 (容器键)");
assert.equal(pin(`chatPolicy.${CONTAINER}.steward`).path, `wrc.channel.steward.${CONTAINER}`, "有话题 room 的容器键 → 频道表");
assert.equal(pin(`chatPolicy.${CONTAINER}.steward`, () => false).path, `chatPolicy.${CONTAINER}.steward`, "没有话题 room 的容器键 = 普通群, 照落 chatPolicy");
assert.equal(pin(`chatPolicy.feishu:chat:oc_plain.steward`).path, "chatPolicy.feishu:chat:oc_plain.steward", "别的群不受影响");
assert.equal(pin(`chatPolicy.chat:wrABC.steward`).path, "chatPolicy.chat:wrABC.steward", "企微群不受影响");
const bad = pin(`chatPolicy.${THREAD}.stewardBudget`);
assert.equal(bad.ok, false, "话题键的其它 chatPolicy 项仍拒 (读侧读不到)");
const unset = pinChatKeys(cfg, { path: `chatPolicy.${THREAD}.steward`, op: "unset" } as never, hasThreads) as { path: string };
assert.equal(unset.path, `wrc.channel.steward.${CONTAINER}`, "unset 也走频道表");
assert.equal((pinChatKeys(cfg, { path: `chatPolicy.${CONTAINER}.steward`, op: "set", value: "x" } as never) as { path: string }).path, `chatPolicy.${CONTAINER}.steward`, "不传 hasThreads = 旧行为");

// 命名账号 (feishu@sales:) 的话题群同理: 键里的账号前缀原样带进频道表键
const SALES = "feishu@sales:chat:oc_s1";
const salesPin = pinChatKeys(cfg, { path: "chatPolicy.feishu@sales:thread:oc_s1/om_r.steward", op: "set", value: "lisct" } as never, (c) => c === SALES) as { path: string };
assert.equal(salesPin.path, `wrc.channel.steward.${SALES}`, "命名账号的话题键 → 它自己账号的容器键");
assert.equal((pinChatKeys(cfg, { path: `chatPolicy.${SALES}.steward`, op: "set", value: "lisct" } as never, (c) => c === SALES) as { path: string }).path, `wrc.channel.steward.${SALES}`, "命名账号的容器键 (有话题 room)");

// ── 改写后的路径 config_set 真能写 (键里有冒号) ──
const pl = planSet(cfg, src, { path: pin(`chatPolicy.${THREAD}.steward`).path, op: "set", value: "lisct" } as never);
assert.ok(pl.ok, "planSet 认 wrc.channel.steward.<容器键>: " + JSON.stringify(pl));

// ── 世界: 全局管家是话题 room 的 founder (host), lisct 是类 ──
const classes = loadClassStore(join(dir, "classes.json"));
classes.create({ id: "chat:L", name: "lisct", role: "steward", workspace: "/tmp/lisct-ws", nextOrdinal: 1 });
classes.create({ id: "user:G", name: "workspace", role: "steward", workspace: "/tmp/gs-ws", nextOrdinal: 1 });
const store = loadWizardStore(join(dir, "wizards.json"), () => undefined, classes);
store.upsert("user:G", { identity: "user:G", kind: "global-steward", name: "workspace", workspace: "/tmp/gs-ws", description: "全局管家" });
store.upsert("chat:L", { identity: "chat:L", kind: "steward", name: "lisct-1", ordinal: 1, workspace: "/tmp/lisct-ws", description: "lisct 管家" });
const gsOf = (room: string): string => {
  const t = room + "#workspace";
  store.upsert(t, { identity: "user:G", kind: "global-steward", name: "workspace", workspace: "/tmp/gs-ws" });
  return store.get(t)!.uid!;
};
const rooms = new Map<string, RoomState>();
const write = (room: string, ops: RoomOp[]): void => { ops.forEach((o) => applyOp(rooms.get(room)!, o)); };
const openRoom = (id: string): string => {
  const s = emptyRoom(id);
  applyOp(s, { op: "open", at: 1, room: id, kind: "wecom-group", by: DAEMON });
  const gs = gsOf(id);
  applyOp(s, { op: "join", at: 1, room: id, who: { kind: "wizard", id: gs }, ord: 1, via: "founder", by: DAEMON });
  rooms.set(id, s);
  return gs;
};
const gs1 = openRoom(THREAD);
const gs2 = openRoom(THREAD2);
openRoom("feishu:thread:oc_other/om_x");           // 别的容器的话题: 不动
openRoom("chat:wrPlain");                           // 普通群: 不动

// 先把频道表写上并热生效 (同 /config/set 的 applyHot), 再补座位
assert.ok(pl.ok);
applyHot(cfg, pl as never);
assert.equal(appointedChannelSteward(cfg, THREAD), "lisct", "频道表写入后, 话题键读得到绑定");
assert.equal(stewardIdentityOf(cfg, store, THREAD), "chat:L");

const args = { cfg, store, stateOf: (r: string) => rooms.get(r), roomIds: () => [...rooms.keys()], write };
assert.deepEqual(reseatChannelHosts({ ...args, path: ["chatPolicy", "x", "steward"] }), [], "不是频道表路径 = 不动");
assert.deepEqual(reseatChannelHosts({ ...args, path: ["wrc", "channel", "steward"] }), [], "缺键 = 不动");
const before = rooms.get("chat:wrPlain")!.members.size;

const seats = reseatChannelHosts({ ...args, path: ["wrc", "channel", "steward", CONTAINER] });
assert.equal(seats.length, 2, "只动这个容器的两个话题 room");
for (const [room, gs] of [[THREAD, gs1], [THREAD2, gs2]] as const) {
  const s = rooms.get(room)!;
  const host = roomHost(s)!;
  const rec = store.byUid?.(host.id) ?? store.all().find((w) => w.uid === host.id);
  assert.notEqual(host.id, gs, `${room}: host 不再是全局管家`);
  assert.equal(rec?.identity, "chat:L", `${room}: host 是 lisct 类在本 room 的实例`);
  assert.ok(rec!.target.startsWith(room + "#"), `${room}: 是本 room 的实例, 不是别处的`);
  assert.ok(s.members.has("wizard:" + gs) || [...s.members.values()].some((m) => m.who.id === gs), `${room}: 旧 host 没离开`);
  assert.equal(openDuties(s).length, 0);
}
assert.equal(rooms.get("chat:wrPlain")!.members.size, before, "普通群没动");
assert.equal(rooms.get("feishu:thread:oc_other/om_x")!.members.size, 1, "别的容器的话题没动");

// 幂等: 再跑一遍一个 op 都不写
let wrote = 0;
const again = reseatChannelHosts({ ...args, write: (r, o) => { wrote += o.length; write(r, o); }, path: ["wrc", "channel", "steward", CONTAINER] });
assert.equal(wrote, 0, "幂等: 已在座不重复写");
assert.ok(again.every((x) => x.host === roomHost(rooms.get(x.room)!)!.id && !x.note), "幂等: 结果仍是同一个 host, 没有「不是 host」的告警");

// unset: 值空 → 认不出身份 → 不动
delete (cfg.wrc.channel.steward as Record<string, string>)[CONTAINER];
assert.deepEqual(reseatChannelHosts({ ...args, path: ["wrc", "channel", "steward", CONTAINER] }), [], "解绑 = 不动 host");
console.log("channel-steward-set ok");
