// 一次性清理: detail 账本里被「幽灵会话」标错的断点与卡在运行中的轮次。
//
// 背景 (2026-12-06, FrankAdams0): tclaude 注册表的 tmux 字段来自继承的 TMUX_PANE,
// Bash 工具起的 `-p -` 子进程会冒充该 pane 的会话; 修复前的 sessionOnPane 追着它们
// 迁移, 在 details.jsonl 里落下一串 cut:"switch" 的假断点 (真身会话一个字没变), 并留下
// 一个永远开着、挂在幽灵 sid 上的 turn。store 没有删除接口, 这里离线重写账本 —— 只动
// 指定 target 的 switch 断点与本 target 下不在 keep 列表里的未收口 turn, 其余行原样保留。
//
// 用法 (先停 daemon, 免得清理窗口里还有 appends 被丢):
//   node dist/cli/detail-cleanup.js --file <details.jsonl> [--file <svr/details.jsonl>] \
//     --target <target> --keep <sid> --close-ghost-turns --before <epoch-ms> \
//     [--close-turn <turnId>]... [--apply]
// --close-turn 用于账本间不同步留下的个别未收口轮 (svr 没收到 close 推送时, 真身那一轮
// 会永远显示「运行中」)。不给 --apply 只做 dry-run 并打印将删/将收口的 id。
import { createReadStream, createWriteStream, renameSync, statSync } from "node:fs";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { expandHome } from "../shared/paths.js";

interface Args {
  files: string[];
  target: string;
  keep: Set<string>;
  closeTurns: boolean;
  closeIds: Set<string>;
  before: number;
  apply: boolean;
}

const parseArgs = (argv: string[]): Args => {
  const files: string[] = [];
  const keep = new Set<string>();
  const closeIds = new Set<string>();
  let target = "", before = Date.now(), closeTurns = false, apply = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = (): string => { const v = argv[++i]; if (v === undefined) throw new Error(`${a} 缺少取值`); return v; };
    if (a === "--file") files.push(expandHome(next()));
    else if (a === "--target") target = next();
    else if (a === "--keep") keep.add(next());
    else if (a === "--close-turn") closeIds.add(next());
    else if (a === "--before") before = /^\d+$/.test(argv[i + 1] ?? "") ? Number(next()) : Date.parse(next());
    else if (a === "--close-ghost-turns") closeTurns = true;
    else if (a === "--apply") apply = true;
    else throw new Error(`未知参数 ${a}`);
  }
  if (!files.length || !target) throw new Error("需要 --file 与 --target");
  return { files, target, keep, closeTurns, closeIds, before, apply };
};

type Row = { id?: string; kind?: string; target?: string; sessionId?: string; cut?: string; createdAt?: number; closed?: boolean };

const forEachRow = async (file: string, fn: (row: Row, raw: string) => void): Promise<void> => {
  const rl = createInterface({ input: createReadStream(file, "utf8"), crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      let row: Row;
      try { row = JSON.parse(line) as Row; } catch { continue; }
      fn(row, line);
    }
  } finally { rl.close(); }
};

const plan = async (file: string, args: Args): Promise<{ del: Set<string>; close: Set<string> }> => {
  const del = new Set<string>(), close = new Set<string>();
  await forEachRow(file, (r) => {
    if (r.target !== args.target || !r.id) return;
    if (r.kind === "mark" && r.cut === "switch" && (r.createdAt ?? 0) < args.before) { del.add(r.id); return; }
    if (r.kind === "turn" && r.closed !== true && args.closeIds.has(r.id)) close.add(r.id);
    if (args.closeTurns && r.kind === "turn" && r.closed !== true && r.sessionId && !args.keep.has(r.sessionId)) close.add(r.id);
  });
  for (const id of del) close.delete(id); // 幽灵断点不会同时是 turn; 万一撞上, 删除优先
  return { del, close };
};

const rewrite = async (file: string, p: { del: Set<string>; close: Set<string> }): Promise<void> => {
  const tmp = join(dirname(file), `.detail-cleanup.${process.pid}.tmp`);
  const out = createWriteStream(tmp, { encoding: "utf8" });
  await forEachRow(file, (r, raw) => {
    const id = r.id ?? "";
    if (p.del.has(id)) return;
    out.write(`${p.close.has(id) ? JSON.stringify({ ...r, closed: true }) : raw}\n`);
  });
  out.end();
  await once(out, "close");
  renameSync(tmp, file);
};

const main = async (): Promise<void> => {
  const args = parseArgs(process.argv.slice(2));
  for (const file of args.files) {
    const before = statSync(file).size;
    const p = await plan(file, args);
    const sample = (s: Set<string>): string => [...s].slice(0, 6).join(",") + (s.size > 6 ? ",…" : "");
    console.log(`${file}: 将删 switch 断点 ${p.del.size} 条 [${sample(p.del)}], 将收口幽灵轮 ${p.close.size} 条 [${sample(p.close)}]`);
    if (!args.apply) continue;
    await rewrite(file, p);
    console.log(`  已重写: ${before} → ${statSync(file).size} bytes`);
  }
  if (!args.apply) console.log("dry-run: 加 --apply 才会重写");
};

void main();
