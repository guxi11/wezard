// 单聊 (DM) 绑管家类: roster 暴露类名 · 列类入口 · 宪章覆盖单聊 · config_set 写 chatPolicy.<单聊>.steward 之后
// host / 唤醒目标换成新类的实例 (旧管家不离开) · 解绑回落全局管家 · 写入时校验类名 · 群 / 话题群不受影响。
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../shared/config.js";
import {
  applyOp, DAEMON, emptyRoom, openDuties, roomHost, wakeTargets, whoKey,
  type MsgRow, type RoomOp, type RoomState, type Who,
} from "../shared/room.js";
import { isDmBase } from "../shared/session-label.js";
import { loadClassStore } from "../daemon/classes.js";
import { loadWizardStore, renderCharter, renderRoster, type CharterArgs, type RosterRow } from "../daemon/wizard.js";
import { applyHot, pinChatKeys, planSet } from "../daemon/config-api.js";
import { reseatChannelHosts, reseatDmHost } from "../daemon/channel-rebind.js";
import { dmReceptionIdentity, stewardBindingError, stewardRoute } from "../daemon/steward.js";
import { guideCandidatesOf, renderClassCatalog } from "../daemon/onboarding.js";
import { bareDefersToHost, liveHostOf } from "../daemon/bare-route.js";

const DM = "feishu:user:ou_5062c052522f336e7b30bf1149610689";
const dir = mkdtempSync(join(tmpdir(), "dm-steward-"));
const cfg = ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, daemon: { stateDir: join(dir, "state") }, defaultChat: "user:home" });
const src = join(dir, "config.jsonc");
writeFileSync(src, "{\n  \"bot\": { \"botId\": \"b\" }\n}\n");

// ── 世界: 全局管家 workspace (锚点 user:G, 在这个 DM 里是 #workspace 化身) + 类 wezard ──
const classes = loadClassStore(join(dir, "classes.json"));
classes.create({ id: "chat:W", name: "wezard", role: "steward", workspace: "/tmp/wezard-ws", description: "wezard dev 群管家: 分派、收回执", nextOrdinal: 1 });
classes.create({ id: "chat:L", name: "lisct", role: "steward", workspace: "/tmp/lisct-ws", description: "lisct 管家", nextOrdinal: 1 });
const store = loadWizardStore(join(dir, "wizards.json"), () => undefined, classes);
store.upsert("user:G", { identity: "user:G", kind: "global-steward", name: "workspace", workspace: "/tmp/gs-ws", description: "全局管家" });
store.upsert("chat:W", { identity: "chat:W", kind: "steward", name: "wezard-1", ordinal: 1, workspace: "/tmp/wezard-ws" });
store.upsert(DM + "#workspace", { identity: "user:G", kind: "global-steward", name: "workspace", workspace: "/tmp/gs-ws" });
const gsUid = store.get(DM + "#workspace")!.uid!;
const gsWho: Who = { kind: "wizard", id: gsUid };
const human: Who = { kind: "human", id: "ou_5062c052522f336e7b30bf1149610689" };

assert.ok(isDmBase(DM) && isDmBase("user:abc") && isDmBase("feishu@sales:user:ou_x"), "单聊 base: 企微 / 飞书 / 命名账号");
assert.ok(!isDmBase("chat:wrX") && !isDmBase("feishu:chat:oc_x") && !isDmBase("feishu:thread:oc_x/om_y"), "群 / 话题不是单聊");

// DM room: 全局管家是 founder (host), 已读过一条人话 (seen 游标 + 一笔未关的账 —— 换座位后都要原样留着)
const rooms = new Map<string, RoomState>();
const write = (room: string, ops: RoomOp[]): void => { ops.forEach((o) => applyOp(rooms.get(room)!, o)); };
const openRoom = (id: string, kind: "wecom-dm" | "wecom-group", founder?: Who): void => {
  const s = emptyRoom(id);
  applyOp(s, { op: "open", at: 1, room: id, kind, by: DAEMON });
  if (founder) applyOp(s, { op: "join", at: 1, room: id, who: founder, ord: 1, via: "founder", by: DAEMON });
  rooms.set(id, s);
};
openRoom(DM, "wecom-dm", gsWho);
openRoom("chat:wrPlain", "wecom-group", gsWho);
const say = (room: string, text: string): MsgRow => {
  const s = rooms.get(room)!;
  const seq = s.seq + 1;
  const row: MsgRow = {
    op: "msg", at: 10 + seq, room, id: room + "." + seq, seq, author: human, ord: 0, speak: "human", kind: "say", text, origin: "inbound",
    wake: wakeTargets(s, { op: "msg", room, author: human, kind: "say", text } as MsgRow),
  } as MsgRow;
  applyOp(s, row);
  return row;
};
const first = say(DM, "你好");
assert.deepEqual(first.wake, [gsUid], "绑定之前: 单聊人话唤醒全局管家 (host)");
applyOp(rooms.get(DM)!, { op: "seen", at: 20, room: DM, who: gsWho, seq: first.seq });
const seenBefore = rooms.get(DM)!.members.get(whoKey(gsWho))!.seen;
const dutiesBefore = openDuties(rooms.get(DM)!).length;
assert.ok(seenBefore > 0 && dutiesBefore > 0, "夹具: 旧管家有游标和未关的账");

const args = { cfg, store, stateOf: (r: string) => rooms.get(r), write };

// ── 0. 未绑: 单聊接待身份 = 全局管家, reseat 只是确认座位, 不写任何东西 ──
assert.equal(dmReceptionIdentity(cfg, store, DM), "user:G", "未绑 → 全局管家");
const seq0 = rooms.get(DM)!.seq;
assert.deepEqual(reseatDmHost({ ...args, path: ["chatPolicy", DM, "steward"] }).map((s) => s.host), [gsUid], "未绑时 host 仍是全局管家");
assert.equal(rooms.get(DM)!.members.size, 1, "未绑: 没拉任何新成员");

// ── 1. 绑定: config_set chatPolicy.<单聊>.steward = wezard ──
const pinned = pinChatKeys(cfg, { path: `chatPolicy.${DM}.steward`, op: "set", value: "wezard" } as never) as { path: string };
assert.equal(pinned.path, `chatPolicy.${DM}.steward`, "单聊键照落 chatPolicy (不进频道表)");
const pl = planSet(cfg, src, { ...pinned, op: "set", value: "wezard" } as never);
assert.ok(pl.ok, "planSet 认单聊键: " + JSON.stringify(pl));
applyHot(cfg, pl as never);
assert.equal(dmReceptionIdentity(cfg, store, DM), "chat:W", "绑定后接待身份 = wezard 类");

// 复现问题: 不换座位时, 人话仍唤醒旧 host, 且 bareDefersToHost 把接待人 (新类实例) 挡在门外
const routed = stewardRoute(cfg, store, DM).fresh; // 本 DM 还没有 wezard 化身: stewardRoute 给 fresh 描述子
assert.ok(routed?.classId === "chat:W", "stewardRoute 认出类绑定, 要在本单聊新开 wezard 的实例");
assert.deepEqual(say(DM, "绑定后说一句 (没换座)").wake, [gsUid], "没换座位 = 人话仍唤醒旧 host (bug 现象)");

const seats = reseatDmHost({ ...args, path: ["chatPolicy", DM, "steward"] });
assert.equal(seats.length, 1, "只动这一个单聊 room");
const s1 = rooms.get(DM)!;
const wezardTarget = seats[0]!.seat;
assert.match(wezardTarget, new RegExp("^" + DM + "#wezard-\\d+$"), "新实例是本单聊里的 <类名>-<序号>: " + wezardTarget);
const wezardUid = store.get(wezardTarget)!.uid!;
assert.equal(roomHost(s1)?.id, wezardUid, "host 换成新管家的实例");
assert.ok(s1.members.has(whoKey(gsWho)), "旧管家不离开 room");
assert.equal(s1.members.get(whoKey(gsWho))!.seen, seenBefore, "旧管家的游标一个字不动 (不会重投已读的行)");
assert.equal(s1.members.get(whoKey(gsWho))!.ord, 1, "旧管家的序号不动");
assert.equal(openDuties(s1).length >= dutiesBefore, true, "旧管家名下的账不丢");
assert.deepEqual(say(DM, "绑定后第一句").wake, [wezardUid], "下一条人话唤醒新管家");
assert.ok(!say(DM, "再来一句").wake!.includes(gsUid), "旧管家不再被未点名的人话唤醒");

// 接待与 host 一致: stewardRoute 现在落在这条化身上, bareDefersToHost 不再把人话挡给别人
const route = stewardRoute(cfg, store, DM);
assert.equal(route.target, wezardTarget, "stewardRoute 的接待 target = host 那条化身");
assert.equal(route.fresh, undefined, "本单聊已有化身, 不再新开");
const defer = bareDefersToHost({
  named: false, state: s1, routed: { kind: "wizard", id: wezardUid },
  hostLive: !!liveHostOf(s1, (u) => { const r = store.byUid(u); return r ? { target: r.target, guide: false } : undefined; }),
});
assert.equal(defer, false, "接待人就是 host: 不走「交给现任 host」的旁路");

// 幂等: 再写一遍 / 重放 = 一个字节都不写
const size = (): number => rooms.get(DM)!.seq + rooms.get(DM)!.members.size + rooms.get(DM)!.nextOrd;
const before = size();
reseatDmHost({ ...args, path: ["chatPolicy", DM, "steward"] });
assert.equal(size(), before, "幂等: 已在座且是 host = 不写");
assert.equal(store.all().filter((w) => w.identity === "chat:W" && w.target.startsWith(DM)).length, 1, "不会重复开实例");

// ── 2. 解绑回落: unset 这一项, host 回到全局管家, wezard 实例留着 ──
// (planSet 的 unset 预览需要盘上真有这个键; 这里直接摘活 cfg, 与 applyHot 落下的结果等价)
delete (cfg.chatPolicy as Record<string, { steward?: string }>)[DM]!.steward;
assert.equal(dmReceptionIdentity(cfg, store, DM), "user:G", "解绑后接待身份回到全局管家");
const back = reseatDmHost({ ...args, path: ["chatPolicy", DM, "steward"] });
const s2 = rooms.get(DM)!;
assert.equal(roomHost(s2)?.id, gsUid, "解绑: host 回到全局管家");
assert.equal(back[0]!.host, gsUid);
assert.ok(s2.members.has(whoKey({ kind: "wizard", id: wezardUid })), "wezard 实例留在 room (不 leave, 手上的账不被取消)");
assert.equal(s2.members.get(whoKey(gsWho))!.seen, seenBefore, "回座也不动游标");
assert.deepEqual(say(DM, "解绑后一句").wake, [gsUid], "解绑后人话又唤醒全局管家");
assert.equal(stewardRoute(cfg, store, DM).target, DM + "#workspace", "接待 target 回到全局管家的单聊化身");

// 再绑回去: 复用同一个实例, 不重新开
cfg.chatPolicy[DM] = { ...(cfg.chatPolicy[DM] ?? {}), steward: "wezard" } as never;
const again = reseatDmHost({ ...args, path: ["chatPolicy", DM, "steward"] });
assert.equal(again[0]!.seat, wezardTarget, "再绑回同一类 = 复用本单聊已有的实例");
assert.equal(roomHost(rooms.get(DM)!)?.id, wezardUid, "host 又是 wezard 实例");
// 整条 chatPolicy.<单聊> 被 unset 同样回落
delete (cfg.chatPolicy as Record<string, unknown>)[DM];
reseatDmHost({ ...args, path: ["chatPolicy", DM] });
assert.equal(roomHost(rooms.get(DM)!)?.id, gsUid, "整条 chatPolicy.<单聊> 删掉也回落");

// ── 3. 不该动的: 群 / 话题 / 别的路径 ──
const groupBefore = JSON.stringify([...rooms.get("chat:wrPlain")!.members.values()]);
assert.deepEqual(reseatDmHost({ ...args, path: ["chatPolicy", "chat:wrPlain", "steward"] }), [], "群的 chatPolicy 不走单聊换座");
assert.deepEqual(reseatDmHost({ ...args, path: ["chatPolicy", "feishu:chat:oc_x", "steward"] }), [], "飞书群同上");
assert.deepEqual(reseatDmHost({ ...args, path: ["chatPolicy", DM, "stewardBudget"] }), [], "单聊的其它 chatPolicy 项不动");
assert.deepEqual(reseatDmHost({ ...args, path: ["wrc", "channel", "steward", DM] }), [], "频道表路径不归它");
assert.deepEqual(reseatChannelHosts({ ...args, roomIds: () => [...rooms.keys()], path: ["chatPolicy", DM, "steward"] }), [], "频道换座也不接单聊路径");
assert.equal(JSON.stringify([...rooms.get("chat:wrPlain")!.members.values()]), groupBefore, "群 room 座位一个字节没动");
assert.deepEqual(reseatDmHost({ ...args, path: ["chatPolicy", "user:nobody", "steward"] }).map((s) => s.note), ["没有 room 账本"], "单聊还没有 room 账本 = 什么也不写 (首条人话建 room 时按绑定落 founder)");

// 老语义: 普通 join 对已在座成员仍保留原序号 (只有 reseat:true 才改)
{
  const s = emptyRoom("t");
  applyOp(s, { op: "join", at: 1, room: "t", who: gsWho, ord: 3, via: "founder", by: DAEMON });
  applyOp(s, { op: "join", at: 2, room: "t", who: gsWho, ord: 9, via: "mention", by: DAEMON });
  assert.equal(s.members.get(whoKey(gsWho))!.ord, 3, "重复 join 保留原序号 (老行为)");
  applyOp(s, { op: "join", at: 3, room: "t", who: gsWho, ord: -2, via: "invite", by: DAEMON, reseat: true });
  assert.equal(s.members.get(whoKey(gsWho))!.ord, -2, "reseat:true 才改序号");
}

// ── 4. D: 写入时校验 ──
const sb = (path: string[], value: unknown, op = "set"): string | undefined => stewardBindingError(store, path, op, value);
assert.equal(sb(["chatPolicy", DM, "steward"], "wezard"), undefined, "已知类名放行");
assert.equal(sb(["chatPolicy", DM, "steward"], "Wezard"), undefined, "类名大小写不敏感");
assert.equal(sb(["chatPolicy", DM, "steward"], ".wezard"), undefined, "带点的写法也认");
assert.equal(sb(["chatPolicy", DM, "steward"], "wezard-1"), undefined, "实例 / 身份名放行 (读侧本来就认)");
assert.equal(sb(["chatPolicy", DM, "steward"], "workspace"), undefined, "全局管家的身份名放行");
assert.equal(sb(["chatPolicy", DM, "steward"], ""), undefined, "空串 = 解绑, 放行");
assert.equal(sb(["chatPolicy", DM, "steward"], "wezrad", "unset"), undefined, "unset 不校验值");
const rej = sb(["chatPolicy", DM, "steward"], "wezrad")!;
assert.match(rej, /不认识管家「wezrad」/, "未知名字拒绝");
assert.match(rej, /wezard/, "拒绝信息带候选类名");
assert.match(rej, /lisct/, "候选是全部管家类");
assert.ok(sb(["wrc", "channel", "steward", "feishu:chat:oc_x"], "nope"), "频道表同样校验");
assert.equal(sb(["chatPolicy", DM, "stewardBudget"], "nope"), undefined, "别的配置项不管");
assert.equal(sb(["models", "router"], "nope"), undefined, "无关路径不管");

// ── 5. A: roster 暴露类名 ──
const NOW = 1_800_000_000_000;
const row = (o: Partial<RosterRow> & { target: string }): RosterRow => ({
  name: "x", address: "x", description: "", cwd: "", chat: "单聊", solo: true, busy: false, alive: true, self: false,
  lastActivity: NOW, summary: "", clones: [], ...o,
});
const rosterText = renderRoster([
  row({ target: wezardTarget, name: "wezard-1", address: "wezard-1", className: "wezard" }),
  row({ target: DM + "#workspace", name: "workspace", address: "workspace" }),
], NOW);
const wezLine = rosterText.split("\n").find((l) => l.includes("wezard-1"))!;
const wsLine = rosterText.split("\n").find((l) => l.includes("`workspace`"))!;
assert.match(wezLine, /类 wezard/, "实例行写出所属类: " + wezLine);
assert.ok(!wsLine.includes("类 "), "没有类的身份不画「类」: " + wsLine);

// ── 6. C: 列类入口 (复用 guideCandidatesOf) ──
const cands = guideCandidatesOf(classes.all());
const catalog = renderClassCatalog(cands.map((c) => ({ ...c, instances: c.name === "wezard" ? ["wezard-1"] : [] })));
assert.match(catalog, /管家类 \(2\)/);
assert.match(catalog, /· wezard @ \/tmp\/wezard-ws — wezard dev 群管家/, "类名 · 工作区 · 简述");
assert.match(catalog, /实例 wezard-1/, "带已有实例");
assert.match(catalog, /· lisct @ \/tmp\/lisct-ws/);
assert.match(catalog, /chatPolicy\.<本 room 全 id>\.steward/, "目录自带怎么绑");
assert.match(renderClassCatalog([]), /还没有管家类/, "没有类也明说");

// ── 7. B: 宪章覆盖单聊 ──
const charterArgs: CharterArgs = {
  self: { name: "workspace", address: "workspace", description: "全局管家", cwd: "/tmp/gs-ws" },
  chat: "", principal: DM, inherited: false, siblings: [], memory: [], chatMemory: "", workspaceMemory: "", steward: true, stewardBudget: 4, lead: false, tiers: [],
};
const charter = renderCharter(charterArgs);
for (const frag of ["单聊", "user:", "不走引导", "wizard_roster({classes:true})", "不要 `set_workspace`", "绑定 xx 项目", "解绑", "chatPolicy.<本 room 的全 id>.steward = 类名"])
  assert.ok(charter.includes(frag), "宪章缺: " + frag);
assert.ok(!charter.includes("类名查 `wizard_roster`;"), "旧的「类名查 wizard_roster」(roster 里根本没有类) 已改");

console.log("dm-steward ✓");
