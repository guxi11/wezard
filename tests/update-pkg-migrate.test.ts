// `wezard update` 包名收口: npm 包名 corps-cli + 旧全局包 (wezard / agentcorps / squadchat) 迁移。
// 运行: npx tsx tests/update-pkg-migrate.test.ts
//
// 用假的 `npm` 可执行文件 (PATH 最前) 驱动真的 cli/wezard.sh update, 把每条 npm 调用记进日志,
// 断言「调了哪些命令、什么顺序」。假 npm 在 <fake-root> 里真的增删包目录, 所以 update 的
// re-exec (__update-finish, 跑装好的那份脚本) 也是真跑 —— HOME 指向空目录, 于是 daemon 没装、
// 收尾只打印并退出 0。
//
// 钉住的点:
//   ① 只装了旧 wezard → 「需要更新」, 且 **先 uninstall 旧包, 再 install corps-cli** (同名 bin 会 EEXIST;
//      先 install --force 再卸旧会把新包的 bin 链一起删掉, 见 cli/wezard.sh 注释)。
//   ② corps-cli 已是最新、没旧包 → 只做 `npm view` / `npm root -g`, 不装不卸。
//   ③ 旧版 corps-cli → 直接 install, 不卸任何东西。
//   ④ 装新包失败 → 把旧包装回去 (best effort) 且退出非 0。
//   ⑤ corps-cli 已最新但旁边残留旧包 → 仍清理 (连 corps-cli 一起卸, 重装重建 bin 链)。
//   ⑥ __update-finish 认得旧包目录 (daemon 的 unit 指向 …/node_modules/wezard → repoint 到新目录, 不当 dev 检出)。
import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REAL_SCRIPT = join(REPO, "cli", "wezard.sh");
const LATEST = "3.0.24";

let passed = 0;
let failed = 0;
const t = (name: string, fn: () => void): void => {
  try {
    fn();
    passed++;
    console.log(`ok    ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name}\n      ${(e as Error).message}`);
  }
};

// 假 npm: 只实现 update 会用到的四条 (view / root -g / uninstall -g / i -g), 其余记日志后失败。
// FAKE_FAIL_INSTALL=1 → 装 corps-cli 失败 (已卸的包不会回来, 除非脚本自己装回去)。
const FAKE_NPM = `#!/bin/bash
echo "$*" >> "$FAKE_LOG"
mkpkg() { # <name> <version>: 装一个带真 wezard.sh 的包目录
  mkdir -p "$FAKE_ROOT/$1/cli"
  printf '{"name":"%s","version":"%s"}' "$1" "$2" > "$FAKE_ROOT/$1/package.json"
  cp "$FAKE_SCRIPT" "$FAKE_ROOT/$1/cli/wezard.sh"
}
case "$1" in
  view) [ "$2" = corps-cli ] && [ "$3" = version ] && { echo "$FAKE_LATEST"; exit 0; }; exit 1 ;;
  root) echo "$FAKE_ROOT" ;;
  uninstall) shift 2; for n in "$@"; do rm -rf "$FAKE_ROOT/$n"; done ;;
  i|install)
    spec="$3"; name="\${spec%@*}"; ver="\${spec##*@}"
    [ "$name" = corps-cli ] && [ -n "$FAKE_FAIL_INSTALL" ] && exit 1
    mkpkg "$name" "$ver" ;;
  *) exit 1 ;;
esac
`;

type Run = { code: number; out: string; npm: string[]; root: string };
const run = (opts: { pkgs: Record<string, string>; failInstall?: boolean; unit?: string; fromPkg?: string }): Run => {
  const dir = mkdtempSync(join(tmpdir(), "update-pkg-"));
  const root = join(dir, "lib", "node_modules");
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  const log = join(dir, "npm.log");
  mkdirSync(root, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(log, "");
  writeFileSync(join(bin, "npm"), FAKE_NPM);
  chmodSync(join(bin, "npm"), 0o755);
  for (const [name, ver] of Object.entries(opts.pkgs)) {
    mkdirSync(join(root, name, "cli"), { recursive: true });
    writeFileSync(join(root, name, "package.json"), JSON.stringify({ name, version: ver }));
    copyFileSync(REAL_SCRIPT, join(root, name, "cli", "wezard.sh"));
  }
  if (opts.unit) {
    // Linux 的 daemon unit (macOS 读的是 plist, 该用例只在 Linux 跑)。
    mkdirSync(join(home, ".config", "systemd", "user"), { recursive: true });
    writeFileSync(join(home, ".config", "systemd", "user", "agentteam.service"), `[Service]\nWorkingDirectory=${opts.unit}\n`);
  }
  // fromPkg: 从装在全局目录里的那份脚本跑 (真实场景: 旧包里的 wezard.sh 在卸自己的包目录)。
  const script = opts.fromPkg ? join(root, opts.fromPkg, "cli", "wezard.sh") : REAL_SCRIPT;
  const r = spawnSync("bash", [script, "update"], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: home,
      FAKE_LOG: log,
      FAKE_ROOT: root,
      FAKE_LATEST: LATEST,
      FAKE_SCRIPT: REAL_SCRIPT,
      ...(opts.failInstall ? { FAKE_FAIL_INSTALL: "1" } : {}),
    },
  });
  const npm = readFileSync(log, "utf8").split("\n").filter(Boolean);
  const res = { code: r.status ?? -1, out: `${r.stdout}${r.stderr}`, npm, root };
  return res;
};
const cleanup = (r: Run): void => rmSync(dirname(dirname(r.root)), { recursive: true, force: true });

const INSTALL = `i -g corps-cli@${LATEST} --prefer-online --no-audit --no-fund`;

t("① 只装了旧 wezard: 先 uninstall 旧包, 再 install corps-cli (不用 --force)", () => {
  const r = run({ pkgs: { wezard: "3.0.22" } });
  try {
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(r.npm, [`view corps-cli version`, `root -g`, `uninstall -g wezard`, INSTALL]);
    assert.ok(!r.npm.some((c) => c.includes("--force")), "不该用 --force");
    assert.match(r.out, /global wezard@3\.0\.22 → 3\.0\.24/);
    assert.match(r.out, /installed wezard@3\.0\.22 → 3\.0\.24/, "re-exec 的 __update-finish 真跑了");
  } finally { cleanup(r); }
});

t("① 同上, 但脚本本身就跑在被卸的旧包目录里: 卸掉自己后仍能 exec 新副本收尾", () => {
  const r = run({ pkgs: { wezard: "3.0.22" }, fromPkg: "wezard" });
  try {
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(r.npm, [`view corps-cli version`, `root -g`, `uninstall -g wezard`, INSTALL]);
    assert.match(r.out, /installed wezard@3\.0\.22 → 3\.0\.24/);
  } finally { cleanup(r); }
});

t("① 旧 wezard + 占位包 agentcorps / squadchat: 一条 uninstall 全卸, 再装", () => {
  const r = run({ pkgs: { wezard: "3.0.22", agentcorps: "3.0.20", squadchat: "0.0.1" } });
  try {
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(r.npm, [`view corps-cli version`, `root -g`, `uninstall -g wezard agentcorps squadchat`, INSTALL]);
  } finally { cleanup(r); }
});

t("② corps-cli 已是最新: 只查不装不卸", () => {
  const r = run({ pkgs: { "corps-cli": LATEST } });
  try {
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(r.npm, [`view corps-cli version`, `root -g`]);
    assert.match(r.out, /already latest \(3\.0\.24\)/);
  } finally { cleanup(r); }
});

t("③ 装了旧版 corps-cli: 直接 install, 不卸任何包", () => {
  const r = run({ pkgs: { "corps-cli": "3.0.23" } });
  try {
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(r.npm, [`view corps-cli version`, `root -g`, INSTALL]);
    assert.match(r.out, /global 3\.0\.23 → 3\.0\.24/);
  } finally { cleanup(r); }
});

t("④ 装新包失败: 把旧 wezard 装回去, 退出非 0", () => {
  const r = run({ pkgs: { wezard: "3.0.22" }, failInstall: true });
  try {
    assert.notEqual(r.code, 0);
    assert.deepEqual(r.npm, [
      `view corps-cli version`, `root -g`, `uninstall -g wezard`, INSTALL,
      `i -g wezard@3.0.22 --no-audit --no-fund`,
    ]);
    assert.match(r.out, /restoring previous install/);
  } finally { cleanup(r); }
});

t("⑤ corps-cli 已最新但残留旧 wezard: 连 corps-cli 一起卸再装 (重建 bin 链)", () => {
  const r = run({ pkgs: { "corps-cli": LATEST, wezard: "3.0.22" } });
  try {
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(r.npm, [`view corps-cli version`, `root -g`, `uninstall -g corps-cli wezard`, INSTALL]);
  } finally { cleanup(r); }
});

if (process.platform === "linux") t("⑥ __update-finish: daemon 指向旧包目录 → 认出并 repoint (不当 dev 检出)", () => {
  // 旧目录里留一个 tsconfig.json: 若按「像 dev 检出」判会走 reload-only 分支, 不 repoint。
  const probe = mkdtempSync(join(tmpdir(), "update-legacy-"));
  const legacyDir = join(probe, "lib", "node_modules", "wezard");
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(join(legacyDir, "tsconfig.json"), "{}");
  const r = run({ pkgs: { "corps-cli": "3.0.23" }, unit: legacyDir });
  try {
    assert.equal(r.code, 1, "install.sh 在假包里不存在 → 走到 repoint 并在此失败");
    assert.match(r.out, /daemon still points at the pre-rename package/);
    assert.doesNotMatch(r.out, /daemon runs from source/);
  } finally { cleanup(r); rmSync(probe, { recursive: true, force: true }); }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
