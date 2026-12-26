// 单测: transcript 项目目录按 realpath 编码 + 新群引导丢会话不再让人 /new (2026-12-26)
// 运行: npx tsx tests/project-dir-symlink.test.ts
//
// 现场: `~/.wezard` 是指向 `~/.agentteam` 的软链, 引导 pane 的 cwd 写成 `~/.wezard/workspace`。
// Claude Code 按 realpath 起项目目录, daemon 却按字面路径编码 → 记在绑定里的 jsonlPath 永远不存在,
// 漂移跟随把它当成「进了 worktree」认领了目录里一份无关旧会话, pane cap 又按那份旧文件的 mtime
// 判「闲置 25h」把刚起的引导 pane 收了, 随后人收到「会话记录已丢失, 请发 /new」。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeProjectDir, projectDirFor, resolveCliBackend, spawnProjectDir } from "../shared/cli-backends.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "symlink-enc-")));
mkdirSync(join(root, "real", "workspace"), { recursive: true });
symlinkSync(join(root, "real"), join(root, "link"));

const viaLink = join(root, "link", "workspace");
const real = join(root, "real", "workspace");
const backend = resolveCliBackend({});
const projects = (cwd: string): string => spawnProjectDir(backend, cwd);
assert.equal(projects(viaLink), projects(real), "软链路径与真实路径预测到同一个项目目录");
assert.ok(projects(viaLink).endsWith(real.replace(/[/.]/g, "-")), "预测的是 realpath 编码");
// 读侧编码仍是字面的: project-links 靠它给别名目录算名字, 不能被 realpath 吞掉。
assert.notEqual(encodeProjectDir(viaLink), encodeProjectDir(real), "encodeProjectDir 仍按字面编码");
assert.equal(projectDirFor("/nonexistent/projects/x.jsonl", viaLink) === projectDirFor("/nonexistent/projects/x.jsonl", real), false);

// 目录不存在 (还没建 / 已删): 按字面编码, 不抛。
const ghost = join(root, "gone", "dir.x");
assert.ok(projects(ghost).endsWith(ghost.replace(/[/.]/g, "-")), "不存在的路径按字面编码");

// spawn 两处都走它。
const spawn = readFileSync(new URL("../daemon/spawn-tmux.ts", import.meta.url), "utf8");
assert.equal(spawn.split("spawnProjectDir(").length - 1, 2, "buildSpare 与 spawnTmuxInner 都按 realpath 预测 transcript 目录");

// 丢会话分支: 引导化身放掉绑定而不是保留一个必然 --resume 失败的绑定。
const src = readFileSync(new URL("../daemon/mirror-bridge.ts", import.meta.url), "utf8");
const helper = src.indexOf("const releaseLostGuide");
assert.ok(helper > 0, "有 releaseLostGuide");
assert.match(src.slice(helper, helper + 500), /isGuideManifestation\(wizardStore\(\)\?\.get\(principal\)\)\) return false[\s\S]*deps\.store\.drop\(principal\)[\s\S]*return true/,
  "只有引导化身才 drop 绑定, 其余返回 false 走 fail-visible");
assert.match(src, /if \(releaseLostGuide\(principal, rec\)\) return undefined;/, "restore 在丢失分支调用它");

console.log("project-dir-symlink: ok");
