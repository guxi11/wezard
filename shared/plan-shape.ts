// plan 形状体检 (纯函数, advisory): 只数 owner 画出来的图, 不拒绝、不派活、不推进 DAG。
import type { PlanTask } from "./plan.js";

export type PlanReport = { shape: string; warnings: string[] };

const MAX_WARNINGS = 8;
const OPEN = new Set(["pending", "in_progress"]);
const byId = <T extends { id: string }>(a: T, b: T): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const names = (ids: readonly string[]): string => [...ids].sort().join(", ");

/** 路径规范化: 去 ./ 与尾部 /** 、/; 含 * 的取第一个 * 前的前缀 (空 = 整个仓库)。 */
const normPath = (raw: string): string => {
  const p = raw.trim().replace(/^(\.\/)+/, "").replace(/\/\*\*$/, "");
  const cut = p.includes("*") ? p.slice(0, p.indexOf("*")) : p;
  return cut.replace(/\/+$/, "");
};
const pathsOverlap = (a: string, b: string): boolean =>
  a === b || a === "" || b === "" || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
const overlapOf = (a: readonly string[], b: readonly string[]): string[] => {
  const hit = new Set<string>();
  for (const x of a) for (const y of b) {
    const nx = normPath(x), ny = normPath(y);
    if (pathsOverlap(nx, ny)) hit.add(nx.length >= ny.length ? x : y);
  }
  return [...hit].sort();
};

const executorOf = (t: PlanTask): string | undefined => t.executor?.replace(/^\./, "");

export const planReport = (tasks: readonly PlanTask[], opts: { freshCtx: number }): PlanReport => {
  const all = new Map(tasks.map((t) => [t.id, t]));
  const open = tasks.filter((t) => OPEN.has(t.status)).sort(byId);
  if (open.length === 0) return { shape: "形状: 无未完成节点", warnings: [] };
  const openIds = new Set(open.map((t) => t.id));

  // 层级只在 open 节点之间建 (完成的依赖已满足); DAG 由 validatePlanTasks 保证。
  const level = new Map<string, number>();
  const levelOf = (id: string): number => {
    const hit = level.get(id);
    if (hit !== undefined) return hit;
    const l = 1 + Math.max(0, ...all.get(id)!.dependsOn.filter((d) => openIds.has(d)).map(levelOf));
    level.set(id, l);
    return l;
  };
  open.forEach((t) => levelOf(t.id));
  const perLevel = new Map<number, number>();
  level.forEach((l) => perLevel.set(l, (perLevel.get(l) ?? 0) + 1));
  const depth = Math.max(...level.values());
  const width = Math.max(...perLevel.values());
  const verdict = width <= 1 ? "串行链" : open.length / depth < 1.5 ? "窄" : "宽";

  // 祖先沿 dependsOn 全图传递
  const anc = new Map<string, Set<string>>();
  const ancOf = (id: string): Set<string> => {
    const hit = anc.get(id);
    if (hit) return hit;
    const s = new Set<string>();
    anc.set(id, s);
    for (const d of all.get(id)?.dependsOn ?? []) { s.add(d); ancOf(d).forEach((x) => s.add(x)); }
    return s;
  };
  tasks.forEach((t) => ancOf(t.id));
  const parallel = (a: PlanTask, b: PlanTask): boolean => !anc.get(a.id)!.has(b.id) && !anc.get(b.id)!.has(a.id);
  const pairs = open.flatMap((a, i) => open.slice(i + 1).filter((b) => parallel(a, b)).map((b) => [a, b] as const));

  const ready = open.filter((t) => t.status === "pending" && t.dependsOn.every((d) => all.get(d)?.status === "completed")).map((t) => t.id);
  const advice = verdict === "串行链" ? "一个执行者串着做, 别为它多开分身"
    : verdict === "窄" ? "一个执行者串着做, 别为它多开分身"
    : `并行 ${width} 路白板执行者 ≈ ${width}×${Math.round(opts.freshCtx / 1000)}k 起步 ctx 且各读一遍共享材料 —— 共享材料先读进上下文再 clone_wizard`;
  const shape = `形状: ${open.length} 个未完成节点 · 关键路径 ${depth} · 最宽 ${width} → ${verdict}: ${advice}${ready.length ? ` · 就绪: ${ready.join(", ")}` : ""}`;

  const w: string[][] = [];
  const add = (lines: string[]) => w.push(lines.sort());

  // R1
  const execs = new Set(open.map(executorOf).filter((e): e is string => !!e));
  if (verdict !== "宽" && execs.size >= 2)
    add([`R1 依赖图是${verdict}却分给 ${execs.size} 个执行者 (${names([...execs])}): 交接只加成本, 换一个执行者串着做`]);

  // R2
  add(pairs.flatMap(([a, b]) => {
    const hit = overlapOf(a.writes ?? [], b.writes ?? []);
    return hit.length ? [`R2 可并行的 ${a.id} 与 ${b.id} 写集相交 (${hit.join(", ")}): 串起来, 或先拆一个 contract 节点把接口定死`] : [];
  }));

  // R3
  const buildish = (t: PlanTask): boolean => t.kind === "build" || (!t.kind && (t.writes?.length ?? 0) > 0);
  const contractAnc = (t: PlanTask): string[] => [...anc.get(t.id)!].filter((x) => all.get(x)?.kind === "contract");
  const noContract = pairs.filter(([a, b]) => buildish(a) && buildish(b) && !contractAnc(a).some((c) => contractAnc(b).includes(c)));
  if (noContract.length) {
    const ids = [...new Set(noContract.flatMap(([a, b]) => [a.id, b.id]))];
    add([`R3 并行实现节点 (${names(ids)}) 没有共同的 contract 祖先: 先定契约节点, 让并行实现共同依赖它`]);
  }

  // R4: 没标 kind / writes 的老 plan 不报 (设计 §5: 字段不强制, 缺字段不触发对应项)
  const inPair = new Set(pairs.flatMap(([a, b]) => [a, b]).filter((t) => t.kind !== "contract" && (t.kind || t.writes?.length)).map((t) => t.id));
  if (inPair.size) {
    const closers = tasks.filter((t) => (t.kind === "integrate" || t.kind === "verify") && t.status !== "canceled");
    if (!closers.some((v) => [...inPair].every((id) => anc.get(v.id)!.has(id))))
      add([`R4 并行分支 (${names([...inPair])}) 没有一个 integrate/verify 节点把它们全部收口: 补一个集成/验收节点`]);
  }

  // R5
  add(open.filter((t) => (t.kind === "integrate" || t.kind === "verify") && !t.oracle)
    .map((t) => `R5 ${t.kind} 节点 ${t.id} 没写 oracle: 写上测试/类型检查命令作判据`));

  // R6
  const writers = new Set(pairs.filter(([a, b]) => a.writes?.length && b.writes?.length).flatMap(([a, b]) => [a.id, b.id]));
  if (writers.size) add([`R6 可并行且都写文件的节点 (${names([...writers])}): 一个节点一个 worktree (spawn_wizard 的 cwd)`]);

  // R7
  add(open.filter((t) => t.status === "pending").flatMap((t) => {
    const dead = t.dependsOn.filter((d) => all.get(d)?.status === "canceled");
    return dead.length ? [`R7 节点 ${t.id} 依赖了已取消的 ${names(dead)}: 永远就绪不了, 改依赖或一并取消`] : [];
  }));

  return { shape, warnings: w.flat().slice(0, MAX_WARNINGS) };
};
