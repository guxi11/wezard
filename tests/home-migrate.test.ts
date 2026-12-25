import assert from "node:assert/strict";
import { createServer } from "node:http";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { envFor, envNames, envOf, envPair, homeDir, migrateHome, realFs, treeStats, type MigrateFs } from "../shared/home.js";
import { bindControlSocket } from "../daemon/control-socket.js";
import { daemonRequest } from "../shared/daemon-client.js";
import { socketFromEnv } from "../shared/daemon-addr.js";
import { codexHookCommand, isWezardCodexHook } from "../shared/codex-hooks.js";

// 状态目录 wezard → agentteam → corps: 迁移 / 派生 / 环境变量的三代回落。
const SH = "wezard.sh"; // cli/<SH>: 重命名文件时只改这一处
const roots: string[] = [];
const fresh = (): string => { const r = mkdtempSync(join(tmpdir(), "at-home-")); roots.push(r); return r; };
/** 一份带代表性内容的状态目录: secrets / config / 账本 / 名册 / socket 目录。 */
const seed = (h: string, dir: string): void => {
  mkdirSync(join(h, dir, "state", "rooms"), { recursive: true });
  mkdirSync(join(h, dir, "state", "run"), { recursive: true });
  writeFileSync(join(h, dir, "config.jsonc"), "{}\n");
  writeFileSync(join(h, dir, "secrets.json"), '{"bot":{"secret":"s3"}}\n');
  writeFileSync(join(h, dir, "wizards.json"), '{"a":1}\n');
  writeFileSync(join(h, dir, "state", "rooms", "x.jsonl"), '{"op":"msg"}\n{"op":"msg"}\n');
};
const seedLegacy = (h: string): void => seed(h, ".wezard");
const noEnv = {} as NodeJS.ProcessEnv;
const isLink = (p: string): boolean => lstatSync(p).isSymbolicLink();
const snapshot = (root: string): Record<string, string> => {
  const walk = (d: string, rel: string): Array<[string, string]> => readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(d, e.name), `${rel}${e.name}/`) : [[`${rel}${e.name}`, readFileSync(join(d, e.name), "utf8")] as [string, string]]);
  return Object.fromEntries(walk(root, ""));
};
/** 迁完后: ~/.corps 是真目录, ~/.agentteam / ~/.wezard 都是指向它的软链, 数据一致。 */
const expectMigrated = (h: string, before: Record<string, string>): void => {
  assert.equal(lstatSync(join(h, ".corps")).isDirectory() && !isLink(join(h, ".corps")), true);
  for (const old of [".agentteam", ".wezard"]) {
    assert.equal(isLink(join(h, old)), true, `${old} 是软链`);
    assert.equal(readlinkSync(join(h, old)), join(h, ".corps"), `${old} 指向 ~/.corps`);
  }
  assert.deepEqual(snapshot(join(h, ".corps")), before, "内容一致");
  assert.deepEqual(snapshot(join(h, ".agentteam")), before, "旧路径经软链读到同样的数据");
  assert.equal(homeDir(noEnv, h), join(h, ".corps"));
  assert.equal(migrateHome(noEnv, h).status, "noop", "幂等: 第二次不动");
  assert.deepEqual(snapshot(join(h, ".corps")), before);
};

try {
  // ── ① 只有 ~/.agentteam (真目录) ───────────────────────────────────────────
  const a = fresh();
  seed(a, ".agentteam");
  const beforeA = snapshot(join(a, ".agentteam"));
  assert.equal(homeDir(noEnv, a), join(a, ".agentteam"), "迁移前回落旧目录, 不掉进空目录");
  const r = migrateHome(noEnv, a);
  assert.deepEqual(r, { status: "migrated", from: join(a, ".agentteam"), to: join(a, ".corps"), how: "rename" });
  expectMigrated(a, beforeA);

  // ── ② 只有 ~/.wezard (真目录) ──────────────────────────────────────────────
  const b = fresh();
  seedLegacy(b);
  const beforeB = snapshot(join(b, ".wezard"));
  assert.equal(homeDir(noEnv, b), join(b, ".wezard"));
  assert.equal(migrateHome(noEnv, b).status, "migrated");
  expectMigrated(b, beforeB);

  // ── ③ ~/.wezard 软链 → ~/.agentteam (真目录): 当前本机的形状 ────────────────
  const c = fresh();
  seed(c, ".agentteam");
  symlinkSync(join(c, ".agentteam"), join(c, ".wezard"));
  const beforeC = snapshot(join(c, ".agentteam"));
  assert.equal(homeDir(noEnv, c), join(c, ".agentteam"));
  assert.equal(migrateHome(noEnv, c).status, "migrated");
  expectMigrated(c, beforeC); // 旧软链改指 ~/.corps (不再链到 ~/.agentteam 软链上)

  // ── ④ ~/.corps 与旧目录并存 → 不动 (不合并、不覆盖) ──────────────────────────
  const d = fresh();
  seedLegacy(d);
  seed(d, ".agentteam");
  mkdirSync(join(d, ".corps"));
  writeFileSync(join(d, ".corps", "mark"), "new");
  const beforeD = [snapshot(join(d, ".wezard")), snapshot(join(d, ".agentteam"))];
  assert.equal(migrateHome(noEnv, d).status, "noop");
  assert.equal(readFileSync(join(d, ".corps", "mark"), "utf8"), "new");
  assert.equal(existsSync(join(d, ".corps", "config.jsonc")), false);
  assert.deepEqual([snapshot(join(d, ".wezard")), snapshot(join(d, ".agentteam"))], beforeD);
  assert.equal(isLink(join(d, ".wezard")) || isLink(join(d, ".agentteam")), false);
  assert.equal(homeDir(noEnv, d), join(d, ".corps"));

  // 两份旧目录都是真目录、~/.corps 没有: 迁较新的 ~/.agentteam, 不碰 ~/.wezard 那份
  const d2 = fresh();
  seedLegacy(d2);
  seed(d2, ".agentteam");
  writeFileSync(join(d2, ".agentteam", "who"), "agentteam");
  assert.equal(migrateHome(noEnv, d2).status, "migrated");
  assert.equal(readFileSync(join(d2, ".corps", "who"), "utf8"), "agentteam");
  assert.equal(isLink(join(d2, ".agentteam")), true);
  assert.equal(isLink(join(d2, ".wezard")), false, "另一份真目录原样留着");
  assert.equal(existsSync(join(d2, ".wezard", "config.jsonc")), true);

  // 全新机器 / 悬空软链 ~/.corps / 显式指定 home → 不动
  const e0 = fresh();
  assert.equal(migrateHome(noEnv, e0).status, "noop");
  assert.equal(homeDir(noEnv, e0), join(e0, ".corps"), "全新机器落在 ~/.corps");
  const e = fresh();
  seedLegacy(e);
  for (const k of ["CORPS_HOME", "AGENTTEAM_HOME", "WEZARD_HOME"]) {
    assert.equal(migrateHome({ [k]: "/x/y" }, e).status, "noop", `${k} 显式 home 不迁`);
  }
  assert.equal(existsSync(join(e, ".corps")), false);

  // ── ⑤ 跨设备: rename 报 EXDEV → 拷贝 + 校验 ─────────────────────────────────
  const exdev: MigrateFs = { ...realFs, rename: (from, to) => {
    if (to.endsWith(".corps") && !from.includes("migrating")) throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
    realFs.rename(from, to);
  } };
  const f1 = fresh();
  seed(f1, ".agentteam");
  const beforeF1 = snapshot(join(f1, ".agentteam"));
  const rf = migrateHome(noEnv, f1, exdev);
  assert.equal(rf.status, "migrated", JSON.stringify(rf));
  assert.equal(rf.status === "migrated" && rf.how, "copy");
  expectMigrated(f1, beforeF1);
  assert.deepEqual(readdirSync(f1).filter((n) => n.includes("migrating")), [], "临时拷贝已换位, 不残留");

  // 校验不过 (拷漏一个文件): 源原样在, 没有 ~/.corps, 临时拷贝已清
  const f2 = fresh();
  seed(f2, ".agentteam");
  const beforeF2 = snapshot(join(f2, ".agentteam"));
  const lossy: MigrateFs = { ...exdev, copyDir: (from, to) => { cpSync(from, to, { recursive: true }); rmSync(join(to, "wizards.json")); } };
  const rl = migrateHome(noEnv, f2, lossy);
  assert.equal(rl.status, "failed");
  assert.match(rl.status === "failed" ? rl.reason : "", /verify failed/);
  assert.deepEqual(snapshot(join(f2, ".agentteam")), beforeF2, "校验失败绝不动源");
  assert.equal(isLink(join(f2, ".agentteam")), false);
  assert.equal(existsSync(join(f2, ".corps")), false);
  assert.deepEqual(readdirSync(f2).filter((n) => n.includes("migrating")), []);
  assert.equal(homeDir(noEnv, f2), join(f2, ".agentteam"), "失败后仍用旧目录");

  // 字节数不符也算校验失败 (截断一个文件)
  const f3 = fresh();
  seed(f3, ".wezard");
  const trunc: MigrateFs = { ...exdev, copyDir: (from, to) => { cpSync(from, to, { recursive: true }); writeFileSync(join(to, "config.jsonc"), ""); } };
  assert.equal(migrateHome(noEnv, f3, trunc).status, "failed");
  assert.equal(readFileSync(join(f3, ".wezard", "config.jsonc"), "utf8"), "{}\n");
  assert.equal(treeStats(join(f3, ".wezard")).files, 4);

  // 软链没建成: rename 回滚, 原样回到旧位置
  const f4 = fresh();
  seed(f4, ".agentteam");
  const beforeF4 = snapshot(join(f4, ".agentteam"));
  const noLink: MigrateFs = { ...realFs, symlink: () => { throw new Error("EPERM"); } };
  const rn = migrateHome(noEnv, f4, noLink);
  assert.equal(rn.status, "failed");
  assert.match(rn.status === "failed" ? rn.reason : "", /rolled back/);
  assert.equal(existsSync(join(f4, ".corps")), false);
  assert.deepEqual(snapshot(join(f4, ".agentteam")), beforeF4);
  assert.equal(isLink(join(f4, ".agentteam")), false);
  // 回滚也要还原本来就在的旧软链 (~/.wezard → ~/.agentteam)
  const f5 = fresh();
  seed(f5, ".agentteam");
  symlinkSync(join(f5, ".agentteam"), join(f5, ".wezard"));
  let n = 0;
  const failSecond: MigrateFs = { ...realFs, symlink: (t, p) => { if (++n === 2) throw new Error("EPERM"); realFs.symlink(t, p); } };
  assert.equal(migrateHome(noEnv, f5, failSecond).status, "failed");
  assert.equal(isLink(join(f5, ".agentteam")), false);
  assert.equal(readlinkSync(join(f5, ".wezard")), join(f5, ".agentteam"), "旧软链还原");
  assert.equal(existsSync(join(f5, ".corps")), false);

  // ── ⑥ home 优先级与环境变量三代回落 ────────────────────────────────────────
  assert.equal(homeDir({ CORPS_HOME: "/c", AGENTTEAM_HOME: "/a", WEZARD_HOME: "/b" }, e), "/c");
  assert.equal(homeDir({ AGENTTEAM_HOME: "/a", WEZARD_HOME: "/b" }, e), "/a");
  assert.equal(homeDir({ WEZARD_HOME: "/b" }, e), "/b");
  assert.equal(homeDir({ CORPS_HOME: "", AGENTTEAM_HOME: "", WEZARD_HOME: "/b" }, e), "/b", "空串视为未设");
  assert.deepEqual(envNames("WEZARD_FOO"), ["CORPS_FOO", "AGENTTEAM_FOO", "WEZARD_FOO"]);
  assert.deepEqual(envNames("CORPS_FOO"), ["CORPS_FOO", "AGENTTEAM_FOO", "WEZARD_FOO"], "传哪一代前缀都行");
  assert.deepEqual(envNames("PATH"), ["PATH"]);
  assert.equal(envOf("WEZARD_FOO", { CORPS_FOO: "c", AGENTTEAM_FOO: "n", WEZARD_FOO: "o" }), "c");
  assert.equal(envOf("WEZARD_FOO", { AGENTTEAM_FOO: "n", WEZARD_FOO: "o" }), "n");
  assert.equal(envOf("WEZARD_FOO", { WEZARD_FOO: "o" }), "o");
  assert.equal(envOf("CORPS_FOO", { CORPS_FOO: "", AGENTTEAM_FOO: "", WEZARD_FOO: "o" }), "o");
  assert.equal(envOf("AGENTTEAM_FOO", { WEZARD_FOO: "o" }), "o");
  assert.equal(envOf("WEZARD_FOO", {}), undefined);
  assert.deepEqual(envFor("WEZARD_FOO", "v"), { CORPS_FOO: "v" }, "写侧只写现行前缀");
  assert.equal(envPair("AGENTTEAM_FOO", "'v'"), "CORPS_FOO='v'");
  assert.equal(socketFromEnv({ CORPS_DAEMON_SOCK: "/c.sock", AGENTTEAM_DAEMON_SOCK: "/n.sock", WEZARD_DAEMON_SOCK: "/o.sock" }), "/c.sock");
  assert.equal(socketFromEnv({ AGENTTEAM_DAEMON_SOCK: "/n.sock", WEZARD_DAEMON_SOCK: "/o.sock" }), "/n.sock");
  assert.equal(socketFromEnv({ WEZARD_DAEMON_SOCK: "/o.sock" }), "/o.sock", "升级前的 pane 只有旧变量");
  assert.equal(socketFromEnv({ AGENTTEAM_STATE_DIR: "/s" }), "/s/run/daemon.sock");
  assert.equal(socketFromEnv({ CORPS_STATE_DIR: "/s" }), "/s/run/daemon.sock");

  // codex hook 命令只写现行前缀, 三代形态都认得 (sync 清理 / 替换)。
  const cmd = codexHookCommand("/c/config.jsonc", "/s/d.sock", "/p/dist/cli/codex-hook.js");
  for (const k of ["CORPS_CONFIG=", "CORPS_DAEMON_SOCK="]) assert.ok(cmd.includes(k), k);
  assert.ok(!cmd.includes("WEZARD_") && !cmd.includes("AGENTTEAM_"));
  assert.ok(isWezardCodexHook(cmd));
  for (const p of ["AGENTTEAM", "WEZARD"]) {
    assert.ok(isWezardCodexHook(`env ${p}_CONFIG='/c' ${p}_DAEMON_SOCK='/s' node '/p/dist/cli/codex-hook.js'`), `${p} 前缀也认`);
  }
  assert.ok(isWezardCodexHook("env WEZARD_CONFIG='/c' WEZARD_DAEMON_BASE='http://x' node '/p/dist/cli/codex-hook.js'"), "TCP 时代的形态也认");

  // ── ⑦ 控制 socket 走软链祖先: 目录检查不误伤, 三种写法的客户端都连得上 ────────
  const f = fresh();
  seedLegacy(f);
  assert.equal(migrateHome(noEnv, f).status, "migrated");
  const viaWezard = join(f, ".wezard", "state", "run", "daemon.sock");
  const viaAgentteam = join(f, ".agentteam", "state", "run", "daemon.sock");
  const real = join(f, ".corps", "state", "run", "daemon.sock");
  const server = createServer((_q, res) => { res.end("pong"); });
  const bound = await bindControlSocket(server, viaWezard); // 老 config / 老 pane 写死 ~/.wezard/... 的 daemon 路径
  try {
    for (const sock of [viaWezard, viaAgentteam, real]) assert.equal((await daemonRequest("GET", "/ping", { socketPath: sock })).status, 200, sock);
  } finally {
    server.close();
    bound && rmSync(real, { force: true });
  }

  // ── ⑧ shell 侧同语义 (scripts/home-lib.sh): 解析 / 迁移 / 跨设备 / 回滚 ────────
  const lib = join(process.cwd(), "scripts", "home-lib.sh");
  const shell = (home: string, script: string, env: Record<string, string> = {}, path = process.env.PATH ?? "") =>
    spawnSync("bash", ["-c", `HOME_DIR="$HOME"; source '${lib}'; ${script}`], { encoding: "utf8", env: { PATH: path, HOME: home, ...env }, timeout: 30_000 });
  const migrateSh = (home: string, env: Record<string, string> = {}, path?: string) => shell(home, "corps_migrate_home; corps_resolve_home", env, path);
  for (const [dir, label] of [[".agentteam", "agentteam"], [".wezard", "wezard"]] as const) {
    const g = fresh();
    seed(g, dir);
    const before = snapshot(join(g, dir));
    const out = migrateSh(g);
    assert.equal(out.status, 0, out.stderr);
    assert.equal(out.stdout, join(g, ".corps"), label);
    expectMigratedSh(g, before);
    assert.equal(migrateSh(g).stderr, "", `${label}: 重跑幂等、不再打日志`);
  }
  function expectMigratedSh(h: string, before: Record<string, string>): void {
    assert.deepEqual(snapshot(join(h, ".corps")), before);
    for (const old of [".agentteam", ".wezard"]) assert.equal(readlinkSync(join(h, old)), join(h, ".corps"), old);
  }
  // 当前本机的形状: ~/.wezard 软链 → ~/.agentteam
  const g3 = fresh();
  seed(g3, ".agentteam");
  symlinkSync(join(g3, ".agentteam"), join(g3, ".wezard"));
  const before3 = snapshot(join(g3, ".agentteam"));
  assert.equal(migrateSh(g3).status, 0);
  expectMigratedSh(g3, before3);
  // ~/.corps 并存 → 不动; 显式 home → 不动; 解析优先级
  const g4 = fresh();
  seedLegacy(g4);
  mkdirSync(join(g4, ".corps"));
  assert.equal(migrateSh(g4).stdout, join(g4, ".corps"));
  assert.equal(isLink(join(g4, ".wezard")), false);
  const g5 = fresh();
  seedLegacy(g5);
  for (const k of ["CORPS_HOME", "AGENTTEAM_HOME", "WEZARD_HOME"]) {
    const o = migrateSh(g5, { [k]: join(g5, "pinned") });
    assert.equal(o.stdout, join(g5, "pinned"), k);
    assert.equal(existsSync(join(g5, ".corps")), false, `${k}: shell 也不迁`);
  }
  assert.equal(shell(g5, "corps_resolve_home", { CORPS_HOME: "~/p" }).stdout, join(g5, "p"), "~ 展开");
  assert.equal(shell(g5, "corps_resolve_home").stdout, join(g5, ".wezard"), "只有旧目录时回落旧目录");
  // 跨设备 (mv 垫片: 搬到 ~/.corps 一律失败, 拷贝用的临时名放行) → cp -a + 校验
  const shim = fresh();
  writeFileSync(join(shim, "mv"), '#!/bin/bash\n[[ "$2" == */.corps && "$1" != *migrating* ]] && exit 1\nexec /bin/mv "$@"\n', { mode: 0o755 });
  const g6 = fresh();
  seed(g6, ".agentteam");
  const before6 = snapshot(join(g6, ".agentteam"));
  const o6 = migrateSh(g6, {}, `${shim}:${process.env.PATH}`);
  assert.equal(o6.status, 0, o6.stderr);
  expectMigratedSh(g6, before6);
  // 拷贝校验不过 (cp 垫片漏一个文件) → 源原样在
  const shim2 = fresh();
  writeFileSync(join(shim2, "mv"), '#!/bin/bash\n[[ "$2" == */.corps && "$1" != *migrating* ]] && exit 1\nexec /bin/mv "$@"\n', { mode: 0o755 });
  writeFileSync(join(shim2, "cp"), '#!/bin/bash\n/bin/cp "$@" || exit 1\nrm -f "${@: -1}/wizards.json"\n', { mode: 0o755 });
  const g7 = fresh();
  seed(g7, ".agentteam");
  const before7 = snapshot(join(g7, ".agentteam"));
  const o7 = migrateSh(g7, {}, `${shim2}:${process.env.PATH}`);
  assert.match(o7.stderr, /not verified/);
  assert.deepEqual(snapshot(join(g7, ".agentteam")), before7, "校验失败绝不动源");
  assert.equal(existsSync(join(g7, ".corps")), false);
  assert.deepEqual(readdirSync(g7).filter((n) => n.includes("migrating")), []);
  assert.equal(o7.stdout, join(g7, ".agentteam"), "失败后仍用旧目录");
  // 软链建不成 (ln 垫片) → mv 回滚
  const shim3 = fresh();
  writeFileSync(join(shim3, "ln"), "#!/bin/bash\nexit 1\n", { mode: 0o755 });
  const g8 = fresh();
  seed(g8, ".agentteam");
  const before8 = snapshot(join(g8, ".agentteam"));
  const o8 = migrateSh(g8, {}, `${shim3}:${process.env.PATH}`);
  assert.match(o8.stderr, /rolled back/);
  assert.deepEqual(snapshot(join(g8, ".agentteam")), before8);
  assert.equal(existsSync(join(g8, ".corps")), false);

  // ── ⑨ cli 入口起手迁移; 显式 home 不迁 ─────────────────────────────────────
  const cli = join(process.cwd(), "cli", SH);
  const g9 = fresh();
  seedLegacy(g9);
  const sh = spawnSync("bash", [cli, "help"], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: g9 }, timeout: 30_000 });
  assert.equal(sh.status, 0, sh.stderr);
  assert.equal(isLink(join(g9, ".wezard")), true, "入口脚本迁移并留软链");
  assert.equal(isLink(join(g9, ".agentteam")), true);
  assert.equal(existsSync(join(g9, ".corps", "config.jsonc")), true);
  const h = fresh();
  seedLegacy(h);
  spawnSync("bash", [cli, "help"], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: h, WEZARD_HOME: join(h, "pinned") } });
  assert.equal(isLink(join(h, ".wezard")), false, "显式 home 时 shell 也不迁");

  // hook: 没有 STATE_DIR 变量时 home 派生与 TS 一致 (旧目录回落 / 新目录 / 现行前缀变量优先)。
  const script = join(process.cwd(), "hooks", "pre-tool-use.sh");
  const payload = JSON.stringify({ session_id: "s1", tool_name: "Bash", tool_input: { command: "echo hi" }, cwd: process.cwd(), permission_mode: "bypassPermissions" });
  const hook = (home: string, env: Record<string, string>): void => {
    const r = spawnSync("bash", [script], {
      input: payload, encoding: "utf8", timeout: 30_000,
      env: { PATH: process.env.PATH ?? "", HOME: home, TMUX_PANE: "", ...env },
    });
    assert.equal(r.status, 0, r.stderr);
  };
  for (const [dir, managed] of [[".wezard", "WEZARD_MANAGED"], [".agentteam", "AGENTTEAM_MANAGED"]] as const) {
    const legacyOnly = fresh();
    seed(legacyOnly, dir);
    writeFileSync(join(legacyOnly, dir, "state", "approval-mode"), "cli\n");
    hook(legacyOnly, { [managed]: "1" });
    assert.equal(readFileSync(join(legacyOnly, dir, "state", "modes", "s1"), "utf8").trim(), "bypassPermissions", `未迁移时 hook 仍写 ${dir} (旧前缀的 MANAGED 也放行)`);
  }

  const migrated = fresh();
  seedLegacy(migrated);
  migrateHome(noEnv, migrated);
  writeFileSync(join(migrated, ".corps", "state", "approval-mode"), "cli\n");
  hook(migrated, { CORPS_MANAGED: "1" });
  assert.equal(existsSync(join(migrated, ".corps", "state", "modes", "s1")), true, "迁移后 hook 写 ~/.corps, 且现行前缀的 MANAGED 放行");

  const pinned = fresh();
  for (const d of ["c", "n", "o"]) { mkdirSync(join(pinned, d), { recursive: true }); writeFileSync(join(pinned, d, "approval-mode"), "cli\n"); }
  hook(pinned, { CORPS_MANAGED: "1", CORPS_STATE_DIR: join(pinned, "c"), AGENTTEAM_STATE_DIR: join(pinned, "n"), WEZARD_STATE_DIR: join(pinned, "o") });
  assert.equal(existsSync(join(pinned, "c", "modes", "s1")), true, "CORPS_STATE_DIR 优先");
  assert.equal(existsSync(join(pinned, "n", "modes", "s1")), false);
  assert.equal(existsSync(join(pinned, "o", "modes", "s1")), false);

  // ── ⑩ 代码里不许再写死 "~/.wezard…" / "~/.agentteam…" 字符串字面量 (一律走 homeRef / homeDir) ──
  const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith(".ts") ? [join(d, e.name)] : []);
  const offenders = ["shared", "cli", "daemon", "mcp", "svr"].flatMap((d) => walk(join(process.cwd(), d))).filter((f) => !f.endsWith("shared/home.ts"))
    .filter((f) => readFileSync(f, "utf8").split("\n").some((l) =>
      /^\s*(\/\/|\*|\/\*)/.test(l) ? false : /["']~\/\.(wezard|agentteam)/.test(l.replace(/`[^`]*`/g, ""))));
  assert.deepEqual(offenders, [], "这些文件还写死了旧 home 字面量");

  console.log("home-migrate.test: ok");
} finally {
  roots.forEach((r) => rmSync(r, { recursive: true, force: true }));
}
