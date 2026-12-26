// 一条账的题 (第一句而非第一行) 与交代摘要 (第一句 + commit + ARTIFACT)。
import assert from "node:assert/strict";
import { closeBrief, dutyTitle, firstSentence } from "../shared/duty-title.js";

// ── firstSentence ──
assert.equal(firstSentence("修好导出按钮。再补一个测试。"), "修好导出按钮 再补一个测试", "不够长就并上下一句");
assert.equal(firstSentence("Fix the export button. Then add a test."), "Fix the export button");
assert.equal(firstSentence("升到 v1.2.3 再说"), "升到 v1.2.3 再说", "版本号里的点不是句末");
assert.equal(firstSentence("好的。开始做, 先读 README"), "好的 开始做, 先读 README");
assert.equal(firstSentence("修好导出按钮, 并补一个回归测试。再说别的"), "修好导出按钮, 并补一个回归测试", "够长就停");
assert.equal(firstSentence("\n\n第一行\n第二行"), "第一行", "跳过空行, 只取首行");
assert.match(firstSentence("a".repeat(100)), /^a{56}…$/, "超长截断");
assert.equal(firstSentence(""), "");

// ── dutyTitle: 转述头 / JSON / 引号 ──
assert.equal(
  dutyTitle("人在 a519e283.308 说 (你在 dm 里看不到, 原话): 「看着挺不错。现在再根据这个去优化下 rolepage 吧」"),
  "看着挺不错 现在再根据这个去优化下 rolepage 吧",
);
assert.equal(dutyTitle("人 (a519e283.310) 问: README 里 images/rolepage-room.png 是否还有必要展示? 我判断: 没必要"), "README 里 images/rolepage-room.png 是否还有必要展示");
assert.equal(dutyTitle('{ "probe": "lisct-shape-2026-12-26", "readMs": 234, "cells": 43694 }'), "数据 · probe, readMs, cells");
assert.equal(dutyTitle("[1,2,3]"), "数据");
assert.equal(dutyTitle("人工检查一下: 日志里有没有 error"), "人工检查一下: 日志里有没有 error", "「人工」不是转述头");
assert.equal(dutyTitle("请独立审查 Mac 分支 `wt/simplify-w1` 上的 3 个 commit,只读。别改代码"), "请独立审查 Mac 分支 wt/simplify-w1 上的 3 个 commit,只读");

// ── closeBrief ──
{
  const b = closeBrief("已摘, commit 928a114 已推到 origin/corps, 没有发版。\n- README.md: 删掉图片行\nARTIFACT: /tmp/shots/a.png");
  assert.equal(b.line, "已摘, commit 928a114 已推到 origin/corps, 没有发版");
  assert.deepEqual(b.commits, ["928a114"]);
  assert.deepEqual(b.artifacts, ["/tmp/shots/a.png"]);
}
assert.deepEqual(closeBrief("提交 1a2b3c4d5e 和 abcdef1, 并 commit: 7654321x").commits, ["1a2b3c4", "abcdef1"], "多个 sha; 全字母 / 非 hex 不算");
assert.deepEqual(closeBrief("commit deadbeef 修了").commits, [], "没有数字的十六进制词不当 sha");
assert.deepEqual(closeBrief("结论: 不用改。").commits, []);
assert.deepEqual(closeBrief("ARTIFACT: a.md\nARTIFACT：b.md,\nARTIFACT: a.md").artifacts, ["a.md", "b.md"], "去重 + 全角冒号 + 尾逗号");
assert.equal(closeBrief("ARTIFACT: a.md").line, "", "只有 ARTIFACT 行 = 没有正文句");
console.log("duty-title ok");
