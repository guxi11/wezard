// plan 形状体检: 串行链 / 宽判定 + R1~R7 正反例。
import assert from "node:assert/strict";
import { planReport } from "../shared/plan-shape.js";
import { PlanTaskSchema, type PlanTask } from "../shared/plan.js";

const t = (id: string, o: Partial<PlanTask> = {}): PlanTask => PlanTaskSchema.parse({ id, title: id, ...o });
const rep = (tasks: PlanTask[]) => planReport(tasks, { freshCtx: 25_000 });
const has = (tasks: PlanTask[], re: RegExp) => rep(tasks).warnings.some((w) => re.test(w));

// 串行链
{
  const r = rep([t("a"), t("b", { dependsOn: ["a"] }), t("c", { dependsOn: ["b"] })]);
  assert.match(r.shape, /3 个未完成节点 · 关键路径 3 · 最宽 1 → 串行链/);
  assert.match(r.shape, /就绪: a$/);
  assert.deepEqual(r.warnings, []);
}
// 宽 + 成本行
{
  const r = rep([t("a"), t("b"), t("c"), t("d", { dependsOn: ["a", "b", "c"] })]);
  assert.match(r.shape, /最宽 3 → 宽/);
  assert.match(r.shape, /3×25k/);
  assert.match(r.shape, /clone_wizard/);
}
// 窄: 6 节点 depth 5 width 2
{
  const r = rep([t("a"), t("b", { dependsOn: ["a"] }), t("c", { dependsOn: ["b"] }), t("d", { dependsOn: ["c"] }), t("e", { dependsOn: ["d"] }), t("x")]);
  assert.match(r.shape, /关键路径 5 · 最宽 2 → 窄/);
}
// completed / canceled 不入图
{
  const r = rep([t("a", { status: "completed" }), t("b", { dependsOn: ["a"] }), t("z", { status: "canceled" })]);
  assert.match(r.shape, /1 个未完成节点 · 关键路径 1 · 最宽 1 → 串行链.*就绪: b/);
  assert.equal(rep([t("a", { status: "completed" })]).shape, "形状: 无未完成节点");
}
// 旧 plan (无新字段) 无 warnings
assert.deepEqual(rep([t("a"), t("b"), t("c", { dependsOn: ["a", "b"] })]).warnings, []);

// R1
{
  const chain = [t("a", { executor: ".x" }), t("b", { dependsOn: ["a"], executor: "y" })];
  assert.ok(has(chain, /^R1/));
  assert.ok(!has([t("a", { executor: ".x" }), t("b", { dependsOn: ["a"], executor: "x" })], /^R1/));
}
// R2
{
  const mk = (wa: string, wb: string) => [t("a", { writes: [wa] }), t("b", { writes: [wb] })];
  assert.ok(has(mk("src/a/**", "src/a/b.ts"), /^R2.*a 与 b/));
  assert.ok(has(mk("./src", "src/x.ts"), /^R2/));
  assert.ok(has(mk("*.ts", "src/x.ts"), /^R2/));
  assert.ok(!has(mk("src/a/", "src/ab/c.ts"), /^R2/));
  assert.ok(!has([t("a", { writes: ["s"] }), t("b", { writes: ["s"], dependsOn: ["a"] })], /^R2/));
}
// R3
{
  const par = (extra: PlanTask[], dep: string[]) => [...extra, t("a", { kind: "build", dependsOn: dep }), t("b", { kind: "build", dependsOn: dep })];
  assert.ok(has(par([], []), /^R3/));
  assert.ok(!has(par([t("c", { kind: "contract" })], ["c"]), /^R3/));
}
// R4
{
  const base = [t("a", { kind: "build" }), t("b", { kind: "build" })];
  assert.ok(has(base, /^R4/));
  assert.ok(!has([...base, t("v", { kind: "verify", oracle: "npm run typecheck", dependsOn: ["a", "b"] })], /^R4/));
  assert.ok(has([...base, t("v", { kind: "verify", oracle: "x", dependsOn: ["a"] })], /^R4/));
}
// R5
{
  assert.ok(has([t("v", { kind: "verify" })], /^R5/));
  assert.ok(!has([t("v", { kind: "verify", oracle: "npm run typecheck" })], /^R5/));
}
// R6
{
  assert.ok(has([t("a", { writes: ["x/"] }), t("b", { writes: ["y/"] })], /^R6.*worktree/));
  assert.ok(!has([t("a", { writes: ["x/"] }), t("b", { writes: ["y/"], dependsOn: ["a"] })], /^R6/));
}
// R7
{
  assert.ok(has([t("a", { status: "canceled" }), t("b", { dependsOn: ["a"] })], /^R7/));
  assert.ok(!has([t("a", { status: "completed" }), t("b", { dependsOn: ["a"] })], /^R7/));
}
// 上限 8
{
  const many = Array.from({ length: 12 }, (_, i) => t(`v${i}`, { kind: "verify" }));
  assert.equal(rep(many).warnings.length, 8);
}
console.log("plan-shape ok");
