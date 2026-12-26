// 过程摘要: 调用数 / 改了哪些文件 / commit / 已推 / 耗时 / 此刻在做什么。
import assert from "node:assert/strict";
import { digestLine, digestTurn, liveLineOf, shortPath } from "../shared/turn-digest.js";
import type { TurnItem } from "../shared/detail-store.js";

let n = 0;
const use = (toolName: string, toolInput: unknown, ts: number, result?: string): TurnItem[] => {
  const id = "u" + ++n;
  return [{ t: "tool_use", toolUseId: id, toolName, toolInput, ts }, ...(result === undefined ? [] : [{ t: "tool_result" as const, toolUseId: id, body: result, ts: ts + 1 }])];
};
const S = 1000;

assert.equal(shortPath("/home/u/p/site/index.html"), "site/index.html");
assert.equal(shortPath("README.md"), "README.md");

const items: TurnItem[] = [
  ...use("Read", { file_path: "/p/a/README.md" }, 0, "x"),
  ...use("Edit", { file_path: "/p/a/README.md", old_string: "a", new_string: "b" }, 10 * S, "ok"),
  ...use("Write", { file_path: "/p/CHANGELOG.md", content: "c" }, 11 * S, "ok"),
  ...use("Edit", { file_path: "/p/a/README.md" }, 12 * S, "ok"),
  ...use("Bash", { command: "git commit -q -m x" }, 20 * S, "[wt/rolepage 928a114] docs: x\n 2 files changed"),
  ...use("Bash", { command: "git push origin HEAD" }, 45 * S, "To github.com:x/y.git\n   791e18e..928a114  HEAD -> corps"),
  { t: "text", body: "done", ts: 50 * S, final: true },
];
{
  const d = digestTurn(items);
  assert.equal(d.calls, 6, "text 不算调用");
  assert.deepEqual(d.files, ["a/README.md", "p/CHANGELOG.md"], "改过的文件去重, Read 不算");
  assert.equal(d.filesMore, 0);
  assert.deepEqual(d.commits, ["928a114"]);
  assert.equal(d.pushed, true);
  assert.equal(d.ms, 45 * S, "首尾调用的间隔");
  assert.equal(digestLine(d), "6 次工具调用 · 改 a/README.md p/CHANGELOG.md · commit 928a114 · 已推 · 45s");
}
{
  const many = Array.from({ length: 5 }, (_, i) => use("Edit", { file_path: `/p/f${i}.ts` }, i * S, "ok")).flat();
  const d = digestTurn(many);
  assert.equal(d.files.length, 3); assert.equal(d.filesMore, 2);
  assert.match(digestLine(d), /改 p\/f0\.ts p\/f1\.ts p\/f2\.ts \+2/);
}
// 认不出的后端 / 空: 只剩调用数, 不报错
{
  const d = digestTurn(use("apply_patch", { input: "*** Update File: a.ts" }, 0, "ok"));
  assert.deepEqual(d.files, []); assert.deepEqual(d.commits, []); assert.equal(d.pushed, false);
  assert.equal(digestLine(d), "1 次工具调用");
  assert.equal(digestLine(digestTurn([])), "");
  assert.equal(digestTurn([{ t: "text", body: "hi", ts: 1 }]).calls, 0);
}
// `git commit -q` 什么都不打: 没有 sha 就不报 commit; 非 git 输出里的 [x y] 不误判
{
  const d = digestTurn([...use("Bash", { command: "git commit -q -m x" }, 0, ""), ...use("Bash", { command: "echo" }, 1, "[ab cd] nothing")]);
  assert.deepEqual(d.commits, []);
}
// 没回包的调用 (还在跑) 也计数; 大小写不敏感的 bash
assert.equal(digestTurn(use("bash", { command: "ls" }, 0)).calls, 1);


// Bash 里改的文件 (sed -i / 脚本) 只能从 git 的 stat 行认: `git diff --cached --stat && git commit -q` → 文件 + 「已提交」
{
  const d = digestTurn([
    ...use("Bash", { command: "sed -i 's/a/b/' README.md" }, 0, ""),
    ...use("Bash", { command: "git add README.md CHANGELOG.md && git diff --cached --stat && git commit -q -m x" }, 5000, " README.md    | 4 ++--\n CHANGELOG.md | 3 +++\n 2 files changed, 5 insertions(+), 2 deletions(-)"),
  ]);
  assert.deepEqual(d.files, ["README.md", "CHANGELOG.md"]);
  assert.deepEqual(d.commits, []); assert.equal(d.committed, true);
  assert.equal(digestLine(d), "2 次工具调用 · 改 README.md CHANGELOG.md · 已提交 · 5s");
  // 提交失败 / 什么都没提交: 不说已提交; 非 git 命令里的表格不算文件
  assert.equal(digestTurn(use("Bash", { command: "git commit -m x" }, 0, "nothing to commit, working tree clean")).committed, false);
  assert.equal(digestTurn(use("Bash", { command: "git commit -m x" }, 0, "error: pathspec")).committed, false);
  assert.deepEqual(digestTurn(use("Bash", { command: "cat t.txt" }, 0, " a.md | 3")).files, []);
  // 有 sha 就说 sha, 不再说「已提交」
  assert.equal(digestLine(digestTurn(use("Bash", { command: "git commit -m x" }, 0, "[main abc1234] x"))), "1 次工具调用 · commit abc1234");
}

// ── liveLineOf: 最后一次调用 ──
assert.equal(liveLineOf([]), undefined);
assert.deepEqual(liveLineOf(use("Edit", { file_path: "/p/site/index.html" }, 5 * S)), { tool: "Edit", target: "site/index.html", at: 5 * S });
assert.deepEqual(liveLineOf([...use("Read", { file_path: "/a/b.ts" }, 1), ...use("Bash", { command: "cd /p/x && npm test -- --run" }, 9)]), { tool: "Bash", target: "npm test -- --run", at: 9 });
assert.deepEqual(liveLineOf(use("mcp__corps__chat_reply", { re: "x" }, 3)), { tool: "chat_reply", target: "", at: 3 });
assert.equal(liveLineOf(use("Grep", { pattern: "foo.*bar" }, 3))!.target, "foo.*bar");
console.log("turn-digest ok");
