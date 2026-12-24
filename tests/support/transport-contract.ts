// 传输契约测试 (agentteam 阶段 2): 对任一 Transport 实现跑同一组断言。
// 用法: `await runTransportContract("feishu", () => createFeishuRig(...))` —— make 返回的 rig 把「怎么让这个传输收到一条入站 / 一次点击」
// 「出站落到哪能看见」这些只有实现自己知道的东西递出来, 契约本身只读 Transport 公共面。假传输见 ./fake-transport.ts。
import assert from "node:assert/strict";
import { isBoundId, kindOf, transportOfRoomId } from "../../shared/room-kind.js";
import {
  capsProblems, pickedIds,
  type Card, type CardAction, type HumanLine, type MediaRef, type Transport,
} from "../../shared/transport.js";

export interface ContractRig {
  transport: Transport;
  /** 这个传输认领的样例 room id (thread 缺 = 它没有线程)。 */
  rooms: { group: string; direct?: string; thread?: string };
  /** 它**不**认领的 room id。 */
  foreign: readonly string[];
  /** 一个必然取不到的附件定位符 (download 错误路径)。 */
  badRef: MediaRef;
  /** 让传输在 rooms.group 里收到一条入站人话 (start 之后调); 「menu」传输里人回的数字应被翻成 action 而不是 message。 */
  emitMessage(over?: Partial<HumanLine>): Promise<void>;
  /** 让传输收到对 card (已 sendCard 过) 的一次点击; ids = 选择卡选中的选项。 */
  emitClick(card: Card, key: string, ids?: string[]): Promise<void>;
  /** 出站实际落线的视图: 文本 / 卡片 (卡片的 text 取标题)。 */
  outboxView(): Array<{ kind: "text" | "card"; text: string }>;
  /** 让下一次出站失败 (可选: 没法模拟就不给, 对应断言跳过)。 */
  breakSend?(): void;
  /** 让已发的卡超过改卡窗口 (可选)。 */
  expireCardWindow?(): void;
  cleanup?(): Promise<void>;
}

const roundTrip = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

const SAMPLE_CHOICE: Card = {
  id: "contract-choice", title: "选一个",
  choice: { name: "q", multi: false, options: [{ id: "0", label: "甲" }, { id: "1", label: "乙" }], submit: { key: "submit|contract-choice", label: "提交" } },
};
const SAMPLE_BUTTONS: Card = {
  id: "contract-btn", title: "放行吗", subtitle: "rm -rf /tmp/x",
  buttons: [{ key: "contract-btn|deny", label: "❌" }, { key: "contract-btn|allow", label: "✅" }],
};

export const runTransportContract = async (name: string, make: () => ContractRig | Promise<ContractRig>): Promise<void> => {
  const rig = await make();
  const t = rig.transport;
  const caps = t.caps;
  const ok = (what: string): void => console.log(`  ✓ [${name}] ${what}`);

  // ── 1. caps 自洽, 且与可选方法同进退 ──
  assert.deepEqual(capsProblems(caps), [], "caps 自洽");
  assert.equal(caps.placeholder === null, t.placeholder === undefined, "placeholder 为 null ⇔ 没有 placeholder 方法");
  assert.equal(caps.createThread, typeof t.createThread === "function", "caps.createThread ⇔ createThread 方法");
  assert.equal(caps.history, typeof t.history === "function", "caps.history ⇔ history 方法");
  if (!caps.threads) assert.equal(rig.rooms.thread, undefined, "threads:false 的传输不该有 thread room");
  ok("caps 自洽 / 与可选方法同进退");

  // ── 2. 寻址: owns / addrOf / roomOf 互逆, 且与 room-kind 一致 ──
  const samples = [rig.rooms.group, rig.rooms.direct, rig.rooms.thread].filter((r): r is string => !!r);
  for (const r of samples) {
    assert.ok(t.owns(r), `owns(${r})`);
    const a = t.addrOf(r);
    assert.ok(a, `addrOf(${r})`);
    assert.equal(t.roomOf(a!), r, `roomOf(addrOf(${r})) 互逆`);
    assert.deepEqual(roundTrip(a), a, "Addr JSON 往返相等");
    assert.equal(transportOfRoomId(r), t.id, `transportOfRoomId(${r}) 指向本传输`);
    assert.ok(isBoundId(r), `${r} 是绑定 room`);
    assert.equal(kindOf(r), a!.kind, `kindOf(${r}) 与 addr.kind 一致`);
  }
  for (const r of rig.foreign) {
    assert.equal(t.owns(r), false, `不该认领 ${r}`);
    assert.equal(t.addrOf(r), undefined, `addrOf(${r}) = undefined`);
  }
  ok("owns / addrOf / roomOf 互逆, 与 room-kind 一致");

  // ── 3. 生命周期 + 入站 sink ──
  const lines: HumanLine[] = [];
  const actions: CardAction[] = [];
  await t.start({
    message: (l) => { lines.push(l); },
    action: (a) => { actions.push(a); },
    lifecycle: () => undefined,
  });
  try {
    assert.equal(t.status().up, true, "start 后 up");
    for (const r of samples) assert.equal(typeof t.reachable(r), "boolean", "reachable 返回 boolean");
    for (const r of rig.foreign) assert.equal(t.reachable(r), false, "不认领的 room 不可达");
    ok("start → status.up / reachable");

    // ── 4. 入站 HumanLine 字段齐全 ──
    await rig.emitMessage({ text: "你好 @bot" });
    assert.equal(lines.length, 1, "sink.message 收到一条");
    const l = lines[0]!;
    assert.equal(l.transport, t.id);
    assert.ok(l.addr && ["group", "direct", "thread"].includes(l.addr.kind), "addr");
    const lineRoom = t.inboundRoom?.(l) ?? t.roomOf(l.addr);
    assert.ok(t.owns(lineRoom), "入站行落进本传输认领的 room");
    assert.equal(l.isDm, l.addr.kind === "direct", "isDm ⇔ direct");
    assert.ok(typeof l.sender.id === "string" && l.sender.id !== "", "sender.id 非空");
    assert.ok(typeof l.msgId === "string" && l.msgId !== "", "msgId 非空");
    assert.ok(Number.isFinite(l.at) && l.at > 0, "at 是毫秒时间戳");
    assert.equal(typeof l.text, "string");
    assert.ok(Array.isArray(l.files), "files 是数组");
    assert.equal(typeof l.mentionsBot, "boolean");
    assert.ok(Array.isArray(l.mentionsOthers), "mentionsOthers 是数组");
    ok("入站 HumanLine 字段齐全");

    // ── 5. ReplyHandle 可 JSON 往返, 且往返后仍可用 ──
    if (l.handle) {
      const revived = roundTrip(l.handle);
      assert.deepEqual(revived, l.handle, "ReplyHandle JSON 往返相等");
      assert.equal(revived.transport, t.id);
      if (t.placeholder) {
        // open 带 / 不带 md 都合法 (缺省 "…"), 返回句柄可 JSON 往返; update 若实现则返回 boolean 且不抛
        const h2b = await t.placeholder.open(revived);
        if (h2b) assert.deepEqual(roundTrip(h2b), h2b, "不带 md 的 open 也返回可往返句柄");
        const h2 = await t.placeholder.open(revived, "首帧文本");
        if (h2) {
          assert.deepEqual(roundTrip(h2), h2, "占位句柄也可 JSON 往返");
          if (t.placeholder.update) assert.equal(typeof (await t.placeholder.update(h2, "进度")), "boolean", "update 返回 boolean");
          assert.equal(typeof (await t.placeholder.cover(h2, "done")), "boolean");
        }
        await t.placeholder.close(revived); // 不抛
      }
    }
    ok("ReplyHandle JSON 往返 / 占位生命周期不抛");

    // ── 6. 出站 send: 返回 SendResult, 不超块限 ──
    const a0 = t.addrOf(rig.rooms.group)!;
    const before = rig.outboxView().length;
    const r1 = await t.send(a0, { md: "hello" });
    assert.equal(r1.ok, true, "send ok");
    assert.ok(r1.msgId === undefined || typeof r1.msgId === "string");
    const long = "长".repeat(Math.ceil(caps.maxTextBytes / 3) * 3);
    const r2 = await t.send(a0, { md: long, quote: { text: "被引的话" } });
    assert.equal(r2.ok, true, "超长文本被分块而不是失败");
    for (const o of rig.outboxView().slice(before).filter((x) => x.kind === "text")) {
      assert.ok(Buffer.byteLength(o.text, "utf8") <= caps.maxTextBytes, "单条出站不超 maxTextBytes");
    }
    if (rig.breakSend) {
      rig.breakSend();
      const bad = await t.send(a0, { md: "will fail" });
      assert.equal(bad.ok, false, "出站失败 = ok:false, 不抛");
      assert.equal(typeof bad.reason, "string");
      assert.equal(typeof (bad.retryable ?? false), "boolean");
    }
    ok("send → SendResult / 分块 / 失败不抛");

    // ── 7. 卡片: 按 caps.cards 走原生 / 菜单 / 纯文本 ──
    const n1 = rig.outboxView().length;
    const cr = await t.sendCard(a0, SAMPLE_BUTTONS);
    assert.equal(cr.ok, true, "sendCard ok");
    const wire = rig.outboxView().slice(n1);
    assert.ok(wire.length >= 1, "卡片确实发出了东西");
    if (caps.cards === "native") assert.equal(wire[0]!.kind, "card");
    else {
      assert.ok(wire.every((w) => w.kind === "text"), "无原生卡 → 降级成文本");
      assert.ok(wire.map((w) => w.text).join("\n").includes("放行吗"), "降级文本带标题");
      if (caps.cards === "menu") assert.ok(wire.map((w) => w.text).join("\n").includes("【1】"), "menu 传输带编号菜单");
    }
    ok(`sendCard (cards:${caps.cards})`);

    // ── 8. 点击 → CardAction (按钮卡 + 选择卡) ──
    const clickKey = "contract-btn|allow";
    if (caps.cards === "menu") {
      await rig.emitMessage({ text: "2" }); // 回第 2 项 = ✅
    } else if (caps.cards === "native") {
      await rig.emitClick(SAMPLE_BUTTONS, clickKey);
    }
    if (caps.cards !== "none") {
      const a = actions.at(-1)!;
      assert.ok(a, "收到 CardAction");
      assert.equal(a.transport, t.id);
      assert.equal(a.card, SAMPLE_BUTTONS.id, "card = Card.id");
      assert.equal(a.key, clickKey, "key = 点的按钮的 key");
      assert.deepEqual(a.selections, [], "按钮卡没有 selections");
      assert.ok(typeof a.actor === "string" && a.actor !== "", "actor 非空");
      assert.ok(Number.isFinite(a.at), "at");
      assert.deepEqual(roundTrip(a.handle), a.handle, "CardAction.handle 可 JSON 往返");
      // 改卡: 窗口内成功; 声明了窗口且 rig 能让它过期的, 过期后返回 false 且不抛
      if (caps.cards === "native") {
        const done: Card = { ...SAMPLE_BUTTONS, buttons: [{ key: "noop:contract-btn", label: "✅ 已通过", inert: true }] };
        assert.equal(await t.updateCard(a, done), true, "窗口内改卡成功");
        await t.sendCard(a0, SAMPLE_CHOICE);
        await rig.emitClick(SAMPLE_CHOICE, SAMPLE_CHOICE.choice!.submit.key, ["1"]);
        const pa = actions.at(-1)!;
        assert.equal(pa.key, SAMPLE_CHOICE.choice!.submit.key);
        assert.deepEqual(pickedIds(pa, "q"), ["1"], "选择卡的 selections 带题目键与选中 id");
        assert.deepEqual(pickedIds(pa), ["1"], "pickedIds 缺省取第一题");
        if (caps.cardUpdateWindowMs !== null && rig.expireCardWindow) {
          rig.expireCardWindow();
          assert.equal(await t.updateCard(pa, done), false, "超窗改卡 = false, 不抛");
        }
      }
    }
    ok("点击 → CardAction / 改卡");

    // ── 9. 附件: 下载错误不抛 ──
    const dl = await t.download(rig.badRef);
    assert.equal(dl.ok, false, "取不到 = ok:false");
    if (!dl.ok) assert.equal(typeof dl.reason, "string");
    ok("download 错误不抛");

    // ── 10. 线程 / 容器 ──
    if (caps.createThread) {
      const th = await t.createThread!("oc_1", { md: "新帖" });
      assert.equal(typeof th.ok, "boolean");
      // 拿不到 root 时 ok:true + reason 合法 (企微回包可能不带 post_id: 帖子已发出, 只是没法回挂); 有 root 就必须是 string。
      if (th.ok && th.root === undefined) assert.equal(typeof th.reason, "string", "开帖成功但没有 root, 要在 reason 里说明");
      if (th.ok && th.root !== undefined) assert.equal(typeof th.root, "string", "root 是根帖 id");
    }
    if (caps.history) assert.equal(typeof (await t.history!("oc_1", { limit: 5 })), "string");
    ok("createThread / history");
  } finally {
    await t.stop();
    await rig.cleanup?.();
  }
  assert.equal(t.status().up, false, "stop 后 down");
  ok("stop → status.down");
};
