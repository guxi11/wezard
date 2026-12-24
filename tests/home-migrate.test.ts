import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { envBoth, envOf, envPairs, homeDir, migrateHome } from "../shared/home.js";
import { bindControlSocket } from "../daemon/control-socket.js";
import { daemonRequest } from "../shared/daemon-client.js";
import { socketFromEnv } from "../shared/daemon-addr.js";
import { codexHookCommand, isWezardCodexHook } from "../shared/codex-hooks.js";

// 状态目录改名 wezard → agentteam: 迁移 / 派生 / 环境变量的新旧两套。
const roots: string[] = [];
const fresh = (): string => { const r = mkdtempSync(join(tmpdir(), "at-home-")); roots.push(r); return r; };
const seedLegacy = (h: string): void => {
  mkdirSync(join(h, ".wezard", "state", "run"), { recursive: true });
  writeFileSync(join(h, ".wezard", "config.jsonc"), "{}\n");
};
const noEnv = {} as NodeJS.ProcessEnv;

try {
  // ── ① 只有旧目录 → 原子迁移 + 软链 ────────────────────────────────────────
  const a = fresh();
  seedLegacy(a);
  const r = migrateHome(noEnv, a);
  assert.equal(r.status, "migrated");
  assert.equal(lstatSync(join(a, ".agentteam")).isDirectory(), true);
  assert.equal(lstatSync(join(a, ".wezard")).isSymbolicLink(), true);
  assert.equal(readlinkSync(join(a, ".wezard")), join(a, ".agentteam"));
  assert.equal(readFileSync(join(a, ".wezard", "config.jsonc"), "utf8"), "{}\n", "旧路径经软链照常读到数据");
  assert.equal(readFileSync(join(a, ".agentteam", "config.jsonc"), "utf8"), "{}\n");
  assert.equal(migrateHome(noEnv, a).status, "noop", "幂等: 第二次不动");
  assert.equal(homeDir(noEnv, a), join(a, ".agentteam"));

  // ── ② 两者都在 → 不动 ────────────────────────────────────────────────────
  const b = fresh();
  seedLegacy(b);
  mkdirSync(join(b, ".agentteam"));
  writeFileSync(join(b, ".agentteam", "mark"), "new");
  assert.equal(migrateHome(noEnv, b).status, "noop");
  assert.equal(lstatSync(join(b, ".wezard")).isDirectory() && !lstatSync(join(b, ".wezard")).isSymbolicLink(), true);
  assert.equal(readFileSync(join(b, ".agentteam", "mark"), "utf8"), "new");
  assert.equal(existsSync(join(b, ".agentteam", "config.jsonc")), false, "不合并、不覆盖");
  assert.equal(homeDir(noEnv, b), join(b, ".agentteam"));

  // ── ③ ~/.wezard 已是软链 → 不动 ───────────────────────────────────────────
  const c = fresh();
  mkdirSync(join(c, "elsewhere"));
  symlinkSync(join(c, "elsewhere"), join(c, ".wezard"));
  assert.equal(migrateHome(noEnv, c).status, "noop");
  assert.equal(existsSync(join(c, ".agentteam")), false);
  assert.equal(readlinkSync(join(c, ".wezard")), join(c, "elsewhere"));

  // ── ④ 什么都没有 (全新机器) / 显式指定 home → 不动 ─────────────────────────
  const d = fresh();
  assert.equal(migrateHome(noEnv, d).status, "noop");
  assert.equal(homeDir(noEnv, d), join(d, ".agentteam"), "全新机器落在 ~/.agentteam");
  const e = fresh();
  seedLegacy(e);
  assert.equal(migrateHome({ AGENTTEAM_HOME: "/x/y" }, e).status, "noop", "显式 home 不迁");
  assert.equal(migrateHome({ WEZARD_HOME: "/x/y" }, e).status, "noop");
  assert.equal(existsSync(join(e, ".agentteam")), false);

  // ── ⑤ 迁移前 / 迁移失败: 还在用 ~/.wezard, 不掉进空目录 ────────────────────
  assert.equal(homeDir(noEnv, e), join(e, ".wezard"), "只有旧目录时回落旧目录");

  // ── ⑥ home 优先级: AGENTTEAM_HOME → WEZARD_HOME → 默认 ─────────────────────
  assert.equal(homeDir({ AGENTTEAM_HOME: "/a", WEZARD_HOME: "/b" }, e), "/a");
  assert.equal(homeDir({ WEZARD_HOME: "/b" }, e), "/b");
  assert.equal(homeDir({ AGENTTEAM_HOME: "", WEZARD_HOME: "/b" }, e), "/b", "空串视为未设");

  // ── ⑦ 环境变量: 新前缀优先, 旧前缀回落, 写侧两套 ───────────────────────────
  assert.equal(envOf("WEZARD_FOO", { AGENTTEAM_FOO: "n", WEZARD_FOO: "o" }), "n");
  assert.equal(envOf("WEZARD_FOO", { WEZARD_FOO: "o" }), "o");
  assert.equal(envOf("WEZARD_FOO", { AGENTTEAM_FOO: "", WEZARD_FOO: "o" }), "o");
  assert.equal(envOf("AGENTTEAM_FOO", { WEZARD_FOO: "o" }), "o", "两种前缀传哪个都行");
  assert.equal(envOf("WEZARD_FOO", {}), undefined);
  assert.deepEqual(envBoth("WEZARD_FOO", "v"), { AGENTTEAM_FOO: "v", WEZARD_FOO: "v" });
  assert.deepEqual(envPairs("WEZARD_FOO", "'v'"), ["AGENTTEAM_FOO='v'", "WEZARD_FOO='v'"]);
  assert.equal(socketFromEnv({ AGENTTEAM_DAEMON_SOCK: "/n.sock", WEZARD_DAEMON_SOCK: "/o.sock" }), "/n.sock");
  assert.equal(socketFromEnv({ WEZARD_DAEMON_SOCK: "/o.sock" }), "/o.sock", "旧 pane 只有旧变量");
  assert.equal(socketFromEnv({ AGENTTEAM_STATE_DIR: "/s" }), "/s/run/daemon.sock");

  // codex hook 命令两套都写, 且新旧形态都认得 (sync 清理 / 替换)。
  const cmd = codexHookCommand("/c/config.jsonc", "/s/d.sock", "/p/dist/cli/codex-hook.js");
  for (const k of ["WEZARD_CONFIG=", "AGENTTEAM_CONFIG=", "WEZARD_DAEMON_SOCK=", "AGENTTEAM_DAEMON_SOCK="]) assert.ok(cmd.includes(k), k);
  assert.ok(isWezardCodexHook(cmd));
  assert.ok(isWezardCodexHook("env AGENTTEAM_CONFIG='/c' AGENTTEAM_DAEMON_SOCK='/s' node '/p/dist/cli/codex-hook.js'"), "只有新前缀也认");

  // ── ⑧ 控制 socket 走软链祖先: 目录检查不误伤, 两种写法的客户端都连得上 ────────
  const f = fresh();
  seedLegacy(f);
  assert.equal(migrateHome(noEnv, f).status, "migrated");
  const viaLink = join(f, ".wezard", "state", "run", "daemon.sock");
  const real = join(f, ".agentteam", "state", "run", "daemon.sock");
  const server = createServer((_q, res) => { res.end("pong"); });
  const bound = await bindControlSocket(server, viaLink); // 老 config 写死 ~/.wezard/... 的 daemon 路径
  try {
    assert.equal((await daemonRequest("GET", "/ping", { socketPath: viaLink })).status, 200);
    assert.equal((await daemonRequest("GET", "/ping", { socketPath: real })).status, 200);
  } finally {
    server.close();
    bound && rmSync(real, { force: true });
  }

  // ── ⑨ shell 侧同语义: wezard.sh 起手迁移, hook 的 home 回落 ────────────────
  const g = fresh();
  seedLegacy(g);
  const sh = spawnSync("bash", [join(process.cwd(), "cli", "wezard.sh"), "help"], {
    encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: g }, timeout: 30_000,
  });
  assert.equal(sh.status, 0, sh.stderr);
  assert.equal(lstatSync(join(g, ".wezard")).isSymbolicLink(), true, "wezard.sh 迁移并留软链");
  assert.equal(existsSync(join(g, ".agentteam", "config.jsonc")), true);
  const sh2 = spawnSync("bash", [join(process.cwd(), "cli", "wezard.sh"), "help"], {
    encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: g, AGENTTEAM_HOME: join(g, "custom") }, timeout: 30_000,
  });
  assert.equal(sh2.status, 0);
  const h = fresh();
  seedLegacy(h);
  spawnSync("bash", [join(process.cwd(), "cli", "wezard.sh"), "help"], {
    encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: h, WEZARD_HOME: join(h, "pinned") },
  });
  assert.equal(lstatSync(join(h, ".wezard")).isSymbolicLink(), false, "显式 home 时 shell 也不迁");

  // hook: 没有 STATE_DIR 变量时 home 派生与 TS 一致 (旧目录回落 / 新目录 / 新前缀变量优先)。
  const script = join(process.cwd(), "hooks", "pre-tool-use.sh");
  const payload = JSON.stringify({ session_id: "s1", tool_name: "Bash", tool_input: { command: "echo hi" }, cwd: process.cwd(), permission_mode: "bypassPermissions" });
  const hook = (home: string, env: Record<string, string>): void => {
    const r = spawnSync("bash", [script], {
      input: payload, encoding: "utf8", timeout: 30_000,
      env: { PATH: process.env.PATH ?? "", HOME: home, TMUX_PANE: "", ...env },
    });
    assert.equal(r.status, 0, r.stderr);
  };
  const legacyOnly = fresh();
  seedLegacy(legacyOnly);
  writeFileSync(join(legacyOnly, ".wezard", "state", "approval-mode"), "cli\n");
  hook(legacyOnly, { WEZARD_MANAGED: "1" });
  assert.equal(readFileSync(join(legacyOnly, ".wezard", "state", "modes", "s1"), "utf8").trim(), "bypassPermissions", "未迁移时 hook 仍写旧目录");

  const migrated = fresh();
  seedLegacy(migrated);
  migrateHome(noEnv, migrated);
  writeFileSync(join(migrated, ".agentteam", "state", "approval-mode"), "cli\n");
  hook(migrated, { AGENTTEAM_MANAGED: "1" });
  assert.equal(existsSync(join(migrated, ".agentteam", "state", "modes", "s1")), true, "迁移后 hook 写 ~/.agentteam, 且新前缀的 MANAGED 也放行");

  const pinned = fresh();
  mkdirSync(join(pinned, "n"), { recursive: true });
  mkdirSync(join(pinned, "o"), { recursive: true });
  writeFileSync(join(pinned, "n", "approval-mode"), "cli\n");
  writeFileSync(join(pinned, "o", "approval-mode"), "cli\n");
  hook(pinned, { WEZARD_MANAGED: "1", AGENTTEAM_STATE_DIR: join(pinned, "n"), WEZARD_STATE_DIR: join(pinned, "o") });
  assert.equal(existsSync(join(pinned, "n", "modes", "s1")), true, "AGENTTEAM_STATE_DIR 优先");
  assert.equal(existsSync(join(pinned, "o", "modes", "s1")), false);

  // ── ⑩ 代码里不许再写死 "~/.wezard…" 字符串字面量 (一律走 homeRef / homeDir) ──
  const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith(".ts") ? [join(d, e.name)] : []);
  const offenders = ["shared", "cli", "daemon", "mcp", "svr"].flatMap((d) => walk(join(process.cwd(), d))).filter((f) => !f.endsWith("shared/home.ts"))
    .filter((f) => readFileSync(f, "utf8").split("\n").some((l) =>
      /^\s*(\/\/|\*|\/\*)/.test(l) ? false : /["']~\/\.wezard/.test(l.replace(/`[^`]*`/g, ""))));
  assert.deepEqual(offenders, [], "这些文件还写死了 ~/.wezard 字面量");

  console.log("home-migrate.test: ok");
} finally {
  roots.forEach((r) => rmSync(r, { recursive: true, force: true }));
}
