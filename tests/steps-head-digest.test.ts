// 过程框收起态的头: 「N 次工具调用 · 改 … · commit …」, 不再只是个数。
import assert from "node:assert/strict";
import { renderTurnBox } from "../shared/role-render.js";
import type { TurnDetailRecord, TurnItem } from "../shared/detail-store.js";

const items: TurnItem[] = [
  { t: "tool_use", toolUseId: "a", toolName: "Edit", toolInput: { file_path: "/p/a/README.md" }, ts: 1000 },
  { t: "tool_result", toolUseId: "a", body: "ok", ts: 1100 },
  { t: "tool_use", toolUseId: "b", toolName: "Bash", toolInput: { command: "git commit -q -m x" }, ts: 6000 },
  { t: "tool_result", toolUseId: "b", body: "[main 928a114] x", ts: 6100 },
  { t: "text", body: "已摘, 提交完成。", ts: 7000, final: true },
];
const rec = { kind: "turn", id: "T", createdAt: 1000, updatedAt: 7000, closed: true, target: "chat:x#w", items } as unknown as TurnDetailRecord;
const html = renderTurnBox(rec, [rec], 8000);
const head = /<button type="button" class="steps-head">([^<]*)<\/button>/.exec(html)?.[1];
assert.equal(head, "2 次工具调用 · 改 a/README.md · commit 928a114 · 5s");
// 没有工具调用的一段 (只有审批 / 文字): 退回「过程」
const bare = { ...rec, items: [{ t: "approval", approvalId: "x", toolName: "Bash", ts: 1000 }, { t: "text", body: "好", ts: 2000, final: true }] } as unknown as TurnDetailRecord;
assert.ok(!/class="steps-head">\d+ 次/.test(renderTurnBox(bare, [bare], 8000)));
console.log("steps-head-digest ok");
