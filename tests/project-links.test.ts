// 状态目录迁移后的转录目录软链 (shared/project-links.ts) + sameProjectDir。
//   纯规划 / 假 fs 驱动 (首次建链 · 二次幂等 · 真目录不覆盖 · 无旧 home 不动 · 失败不抛) / 真 fs 临时目录端到端。
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeProjectDir, sameProjectDir } from "../shared/cli-backends.js";
import { linkLegacyProjects, planProjectLinks, realLinkFs, type LinkFs, type ProjectRoot } from "../shared/project-links.js";

const ok = (what: string): void => console.log(`  ✓ ${what}`);
const claude = (root: string): ProjectRoot => ({ root, encode: (p) => p.replace(/[/.]/g, "-") });
const codebuddy = (root: string): ProjectRoot => ({ root, encode: (p) => p.replace(/^[/]+/, "").replace(/[/.]/g, "-") });

// ── 纯规划 ────────────────────────────────────────────────────────
{
  const entries = [
    "-home-u--agentteam", "-home-u--agentteam-workspace", "-home-u--agentteam-workspace--claude-worktrees-x",
    "-home-u--agentteam2-other", "-home-u--wezard-workspace", "-home-u-proj", "-home-u--corps-workspace",
  ];
  const plan = planProjectLinks(["/home/u/.agentteam", "/home/u/.wezard"], "/home/u/.corps", claude("/p"), entries);
  assert.deepEqual(plan.map((l) => [l.name, l.target]), [
    ["-home-u--corps", "-home-u--agentteam"],
    ["-home-u--corps-workspace--claude-worktrees-x", "-home-u--agentteam-workspace--claude-worktrees-x"],
  ], "-home-u--corps-workspace 已存在 (agentteam / wezard 两条都撞上它) → 跳过");
  assert.ok(!plan.some((l) => l.target === "-home-u--agentteam2-other"), "前缀要整段匹配: .agentteam2 不是 .agentteam 的子路径");
  assert.ok(!plan.some((l) => l.name === "-home-u--corps-workspace"), "已存在的名字不重建");
  const cb = planProjectLinks(["/home/u/.agentteam"], "/home/u/.corps", codebuddy("/cb"), ["home-u--agentteam-workspace", "home-u-x"]);
  assert.deepEqual(cb.map((l) => [l.name, l.target]), [["home-u--corps-workspace", "home-u--agentteam-workspace"]], "codebuddy 编码无前导 -");
  const twice = planProjectLinks(["/home/u/.agentteam", "/home/u/.agentteam"], "/home/u/.corps", claude("/p"), ["-home-u--agentteam-a"]);
  assert.equal(twice.length, 1, "同一旧 home 重复给也只规划一次");
  ok("纯规划: 整段前缀 / 已有名字跳过 / codebuddy 编码 / 去重");
}

// ── 假 fs 驱动 ────────────────────────────────────────────────────
interface Fake { fs: LinkFs; links: Map<string, string>; dirs: Map<string, string[]>; fail: Set<string> }
const fake = (init: { home: string; corps?: boolean; legacy?: Record<string, "link" | "real">; entries: Record<string, string[]> }): Fake => {
  const links = new Map<string, string>();
  const dirs = new Map<string, string[]>(Object.entries(init.entries));
  const fail = new Set<string>();
  const paths = new Map<string, string>(); // 路径 → 真实路径
  paths.set(init.home, init.home);
  if (init.corps !== false) paths.set(`${init.home}/.corps`, `${init.home}/.corps`);
  for (const [name, kind] of Object.entries(init.legacy ?? {})) {
    paths.set(`${init.home}/${name}`, kind === "link" ? `${init.home}/.corps` : `${init.home}/${name}`);
    if (kind === "link") links.set(`${init.home}/${name}`, `${init.home}/.corps`);
  }
  const fs: LinkFs = {
    realpath: (p) => { const r = paths.get(p); if (!r) throw new Error("ENOENT " + p); return r; },
    isSymlink: (p) => links.has(p),
    readdir: (d) => dirs.get(d) ?? [],
    symlink: (target, path) => {
      const dir = path.slice(0, path.lastIndexOf("/"));
      const name = path.slice(dir.length + 1);
      if (fail.has(name)) throw Object.assign(new Error("EACCES: " + name), { code: "EACCES" });
      if ((dirs.get(dir) ?? []).includes(name)) throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
      dirs.set(dir, [...(dirs.get(dir) ?? []), name]);
      links.set(path, target);
    },
  };
  return { fs, links, dirs, fail };
};
const H = "/home/u";
{
  const f = fake({ home: H, legacy: { ".agentteam": "link", ".wezard": "link" }, entries: { "/p": ["-home-u--agentteam-workspace", "-home-u--agentteam-memory", "-home-u--wezard-workspace"] } });
  const r = linkLegacyProjects([claude("/p")], H, f.fs);
  assert.equal(r.status, "done");
  if (r.status !== "done") throw new Error();
  assert.deepEqual(r.linked.map((l) => l.name).sort(), ["-home-u--corps-memory", "-home-u--corps-workspace"].sort(), "agentteam 与 wezard 两代都补; 撞名的 workspace 只建一条");
  assert.equal(f.links.get("/p/-home-u--corps-workspace"), "-home-u--agentteam-workspace", "相对链指旧目录 (先到先得: agentteam 在 wezard 前)");
  assert.deepEqual(r.failed, []);
  const again = linkLegacyProjects([claude("/p")], H, f.fs);
  assert.deepEqual(again.status === "done" && again.linked, [], "第二次: 什么都不再建 (幂等)");
  ok("首次启动补链, 再跑一次幂等");
}
{
  const f = fake({ home: H, legacy: { ".agentteam": "link" }, entries: { "/p": ["-home-u--agentteam-workspace", "-home-u--corps-workspace"] } });
  const r = linkLegacyProjects([claude("/p")], H, f.fs);
  assert.deepEqual(r.status === "done" && r.linked, [], "新名已是真目录 (CLI 已在新路径下建过): 不覆盖");
  assert.equal(f.links.size, 1, "只有 legacy 软链本身, 没多出链");
  ok("已存在的真目录不被覆盖");
}
{
  assert.equal(linkLegacyProjects([claude("/p")], H, fake({ home: H, entries: { "/p": ["-home-u--agentteam-x"] } }).fs).status, "noop", "没有旧名软链 = noop");
  assert.equal(linkLegacyProjects([claude("/p")], H, fake({ home: H, legacy: { ".agentteam": "real" }, entries: { "/p": ["-home-u--agentteam-x"] } }).fs).status, "noop", "旧名是真目录 (没迁移) = noop");
  assert.equal(linkLegacyProjects([claude("/p")], H, fake({ home: H, corps: false, legacy: { ".agentteam": "link" }, entries: {} }).fs).status, "noop", "没有 ~/.corps = noop");
  const lone = fake({ home: H, legacy: { ".agentteam": "link" }, entries: {} });
  assert.deepEqual(linkLegacyProjects([claude("/missing")], H, lone.fs), { status: "done", linked: [], failed: [] }, "projects 根不存在 = 没事做");
  ok("无旧 home / 没迁移 / 无 ~/.corps / 无 projects 根: noop");
}
{
  const f = fake({ home: H, legacy: { ".agentteam": "link" }, entries: { "/p": ["-home-u--agentteam-a", "-home-u--agentteam-b"], "/q": ["home-u--agentteam-c"] } });
  f.fail.add("-home-u--corps-a");
  const r = linkLegacyProjects([claude("/p"), codebuddy("/q")], H, f.fs);
  assert.equal(r.status, "done");
  if (r.status !== "done") throw new Error();
  assert.deepEqual(r.linked.map((l) => l.name).sort(), ["-home-u--corps-b", "home-u--corps-c"], "一条失败不挡别的");
  assert.equal(r.failed.length, 1);
  assert.match(r.failed[0]!.reason, /EACCES/);
  ok("链不上的进 failed, 其余照建, 不抛");
}
{
  // 家目录自己在软链后面: 编码按真实家目录算
  const f = fake({ home: "/data/u", entries: { "/p": ["-data-u--agentteam-w"] }, legacy: { ".agentteam": "link" } });
  const real: LinkFs = { ...f.fs, realpath: (p) => (p === "/link/u" ? "/data/u" : p === "/link/u/.corps" ? "/data/u/.corps" : p === "/link/u/.agentteam" ? "/data/u/.corps" : f.fs.realpath(p)), isSymlink: (p) => p === "/link/u/.agentteam", readdir: f.fs.readdir };
  const r = linkLegacyProjects([claude("/p")], "/link/u", real);
  assert.deepEqual(r.status === "done" && r.linked.map((l) => l.name), ["-data-u--corps-w"]);
  ok("家目录在软链后面: 按真实路径编码");
}

// ── 真 fs 端到端 (临时目录) ───────────────────────────────────────
{
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plink-")));
  try {
    const home = join(root, "home");
    mkdirSync(join(home, ".corps", "workspace"), { recursive: true });
    symlinkSync(join(home, ".corps"), join(home, ".agentteam"), "dir");
    const projects = join(root, "projects");
    const oldName = encodeProjectDir(join(home, ".agentteam", "workspace"));
    mkdirSync(join(projects, oldName), { recursive: true });
    writeFileSync(join(projects, oldName, "sid1.jsonl"), '{"type":"user"}\n');
    const r = linkLegacyProjects([{ root: projects, encode: encodeProjectDir }], home, realLinkFs);
    assert.equal(r.status === "done" && r.linked.length, 1);
    const newName = encodeProjectDir(join(home, ".corps", "workspace"));
    assert.equal(lstatSync(join(projects, newName)).isSymbolicLink(), true);
    assert.equal(readlinkSync(join(projects, newName)), oldName, "相对链");
    assert.equal(readFileSync(join(projects, newName, "sid1.jsonl"), "utf8"), '{"type":"user"}\n', "新名下读得到旧转录 (--resume 的查找路径)");
    assert.equal(lstatSync(join(projects, oldName)).isDirectory(), true, "旧目录原样");
    const again = linkLegacyProjects([{ root: projects, encode: encodeProjectDir }], home, realLinkFs);
    assert.deepEqual(again.status === "done" && again.linked, []);
    // sameProjectDir: 两个名字 = 同一个目录
    assert.equal(sameProjectDir(join(projects, newName), join(projects, oldName)), true);
    assert.equal(sameProjectDir(join(projects, newName), join(projects, "nope")), false);
    assert.equal(sameProjectDir("/a/b", "/a/b"), true, "字符串相等不碰盘");
    assert.equal(sameProjectDir("/not/there/a", "/not/there/b"), false);
    ok("真 fs: 新名下读到旧转录 / 幂等 / sameProjectDir 认同一目录的两个名字");
  } finally { rmSync(root, { recursive: true, force: true }); }
}
console.log("project-links: ok");
