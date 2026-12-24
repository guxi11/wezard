// workspaceRootOf: 工作区记忆的键把 worktree 折回主仓 (docs/evolve/worktree-parallel.md §4①)。
// 双向: worktree → 主仓; 普通目录 / 非 worktree 的 .claude / 不存在 / submodule / 裸仓 → 原样; 不抛。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryPath, workspaceRootOf } from "../daemon/wizard-memory.js";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "wsroot-")));
const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd, stdio: "pipe" });
try {
  // 真 git: 主仓 + 约定位置 worktree + 任意位置 linked worktree
  const repo = join(tmp, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q");
  writeFileSync(join(repo, "a.txt"), "x");
  git(repo, "add", "a.txt");
  git(repo, "commit", "-q", "-m", "init");
  mkdirSync(join(repo, "sub"));
  const conv = join(repo, ".claude", "worktrees", "feat");
  const elsewhere = join(tmp, "elsewhere-wt");
  git(repo, "worktree", "add", "-q", conv, "-b", "wt/feat");
  git(repo, "worktree", "add", "-q", elsewhere, "-b", "wt/else");
  mkdirSync(join(conv, "deep", "er"), { recursive: true });
  mkdirSync(join(elsewhere, "deep"), { recursive: true });

  // worktree → 主仓
  assert.equal(workspaceRootOf(conv), repo, "约定位置的 worktree 折回主仓");
  assert.equal(workspaceRootOf(`${conv}/`), repo, "尾斜杠");
  assert.equal(workspaceRootOf(join(conv, "deep", "er")), join(repo, "deep", "er"), "worktree 内的子目录保留相对路径");
  assert.equal(workspaceRootOf(elsewhere), repo, "任意位置的 linked worktree 靠 .git 文件的 commondir 折回主仓");
  assert.equal(workspaceRootOf(join(elsewhere, "deep")), join(repo, "deep"));
  // 读写同一份: 同一个 key
  assert.equal(memoryPath("/s/state", "workspace", workspaceRootOf(conv)), memoryPath("/s/state", "workspace", repo));

  // 普通目录原样 (含主仓自己及其子目录、主仓里的 .claude)
  for (const d of [repo, join(repo, "sub"), tmp, "/", "/usr/bin"]) assert.equal(workspaceRootOf(d), d, `普通目录不变: ${d}`);
  mkdirSync(join(repo, ".claude", "agents"), { recursive: true });
  assert.equal(workspaceRootOf(join(repo, ".claude")), join(repo, ".claude"), "非 worktree 的 .claude 不误判");
  assert.equal(workspaceRootOf(join(repo, ".claude", "agents")), join(repo, ".claude", "agents"));
  // `.claude/worktrees` 本身 (还没有 <x>) 不是某个 worktree
  assert.equal(workspaceRootOf(join(repo, ".claude", "worktrees")), join(repo, ".claude", "worktrees"));
  assert.equal(workspaceRootOf(`${join(repo, ".claude", "worktrees")}/`), `${join(repo, ".claude", "worktrees")}/`);
  // 名字相近但不是约定段
  mkdirSync(join(repo, ".claude-x", "worktrees", "y"), { recursive: true });
  assert.equal(workspaceRootOf(join(repo, ".claude-x", "worktrees", "y")), join(repo, ".claude-x", "worktrees", "y"));

  // 不存在 / 嵌套 / 空 / 相对: 不炸
  const ghost = join(tmp, "nope", "a", "b");
  assert.equal(workspaceRootOf(ghost), ghost);
  assert.equal(workspaceRootOf(""), "");
  // 相对路径按 cwd 解析: 在 linked worktree 里跑时 cwd 会折回主仓, 断言就成了环境相关 —— 切到非 git 的 tmp 里测「原样返回」。
  const here = process.cwd();
  process.chdir(tmp);
  try { assert.equal(workspaceRootOf("relative/dir"), "relative/dir"); } finally { process.chdir(here); }
  assert.equal(workspaceRootOf(join(repo, ".claude", "worktrees", "gone", "x")), join(repo, "x"), "约定位置但目录已被删: 仍按路径折回 (只是 key)");
  // 嵌套: worktree 里再套一层普通 git 仓 (.git 是目录) —— 它自己是个仓, 不折
  const nested = join(conv, "vendor", "lib");
  mkdirSync(nested, { recursive: true });
  git(nested, "init", "-q");
  assert.equal(workspaceRootOf(nested), join(repo, "vendor", "lib"), "约定位置规则按路径, 嵌套仓在 worktree 内同样折回");

  // 手写 fixture: 读不出 commondir 的 .git 文件 (submodule / 坏文件 / 裸仓) 原样返回
  const mk = (name: string, dotGit: string, extra?: (d: string) => void) => {
    const d = join(tmp, name);
    mkdirSync(d);
    writeFileSync(join(d, ".git"), dotGit);
    extra?.(d);
    return d;
  };
  const sub = mk("submod", `gitdir: ${join(tmp, "super", ".git", "modules", "m")}\n`, () => mkdirSync(join(tmp, "super", ".git", "modules", "m"), { recursive: true }));
  assert.equal(workspaceRootOf(sub), sub, "submodule (gitdir 下没有 commondir) 不折");
  const junk = mk("junk", "not a gitdir pointer\n");
  assert.equal(workspaceRootOf(junk), junk, "坏 .git 文件原样");
  const dangling = mk("dangling", `gitdir: ${join(tmp, "missing")}\n`);
  assert.equal(workspaceRootOf(dangling), dangling, "gitdir 指向不存在");
  const bare = join(tmp, "bare.git");
  mkdirSync(join(bare, "worktrees", "w"), { recursive: true });
  writeFileSync(join(bare, "worktrees", "w", "commondir"), "../..\n");
  const bareWt = mk("bare-wt", `gitdir: ${join(bare, "worktrees", "w")}\n`);
  assert.equal(workspaceRootOf(bareWt), bareWt, "裸仓的 linked worktree (commondir 不叫 .git) 不折");
  // 相对 gitdir 也认
  const rel = join(tmp, "relmain");
  mkdirSync(join(rel, ".git", "worktrees", "r"), { recursive: true });
  writeFileSync(join(rel, ".git", "worktrees", "r", "commondir"), "../..\n");
  const relWt = mk("rel-wt", `gitdir: ../relmain/.git/worktrees/r\n`);
  assert.equal(workspaceRootOf(relWt), rel, "gitdir 相对路径");

  console.log("workspace-root: worktree→主仓 / 普通目录 / 非 worktree .claude / 不存在 / submodule / 裸仓 all passed");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
