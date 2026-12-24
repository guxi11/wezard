// 状态目录 (home) 与环境变量前缀的单一派生。
//
// 改名 wezard → agentteam 的「线上数据层」只做两件事:
//   1. home 只在这里算: `$AGENTTEAM_HOME` → `$WEZARD_HOME` → `~/.agentteam`
//      (还没迁的老机器: `~/.agentteam` 不存在而 `~/.wezard` 是目录时, 继续用 `~/.wezard`,
//      所以迁移失败 / 还没发生都不会让进程掉进一个空目录);
//   2. 环境变量读侧 `AGENTTEAM_*` 优先、`WEZARD_*` 回落 (`envOf`), 写侧两套都写 (`envBoth`)。
//
// 只依赖 node 内建模块: mcp/relay.ts 每个 pane 一个进程, 不能为这点逻辑拖进 zod / SDK。
import { lstatSync, renameSync, statSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const LEGACY_PREFIX = "WEZARD_";
const PREFIX = "AGENTTEAM_";
export const HOME_DIRNAME = ".agentteam";
export const LEGACY_HOME_DIRNAME = ".wezard";

/** `WEZARD_FOO` → `AGENTTEAM_FOO`; 传哪个前缀都行 (grep `WEZARD_` 仍能找到全部读点)。 */
export const newEnvName = (name: string): string =>
  name.startsWith(LEGACY_PREFIX) ? PREFIX + name.slice(LEGACY_PREFIX.length) : name;
export const legacyEnvName = (name: string): string =>
  name.startsWith(PREFIX) ? LEGACY_PREFIX + name.slice(PREFIX.length) : name;

/** 读环境变量: 新前缀 (非空) 优先, 回落旧前缀; 都没有 → undefined。 */
export const envOf = (name: string, env: NodeJS.ProcessEnv = process.env): string | undefined => {
  const fresh = env[newEnvName(name)];
  return fresh !== undefined && fresh !== "" ? fresh : env[legacyEnvName(name)] || undefined;
};

/** 写环境变量: 新旧两套同值 (新旧 hook / relay 脚本都认)。 */
export const envBoth = (name: string, value: string): Record<string, string> => ({
  [newEnvName(name)]: value,
  [legacyEnvName(name)]: value,
});

/** 写启动行: `NEW=v OLD=v` 两条 (值由调用方先 shell 引好)。 */
export const envPairs = (name: string, value: string): string[] => [`${newEnvName(name)}=${value}`, `${legacyEnvName(name)}=${value}`];

const expand = (p: string): string =>
  p.startsWith("~") ? resolve(homedir(), p.slice(p.startsWith("~/") ? 2 : 1)) : resolve(p);

/** 跟随软链的 isDirectory。 */
const isDir = (p: string): boolean => { try { return statSync(p).isDirectory(); } catch { return false; } };
const present = (p: string): boolean => { try { lstatSync(p); return true; } catch { return false; } };

/** 状态目录绝对路径。每次现算 (迁移可能发生在进程启动之后), 只有几次 lstat。 */
export const homeDir = (env: NodeJS.ProcessEnv = process.env, userHome: string = homedir()): string => {
  const explicit = envOf("WEZARD_HOME", env)?.trim();
  if (explicit) return expand(explicit);
  const fresh = join(userHome, HOME_DIRNAME);
  const legacy = join(userHome, LEGACY_HOME_DIRNAME);
  return !present(fresh) && isDir(legacy) ? legacy : fresh;
};

/** `<home>/<rel…>` 绝对路径。 */
export const homePath = (...rel: string[]): string => join(homeDir(), ...rel);

/** 给 config 缺省值 / 展示用的写法: 在用户家目录之下就写成 `~/…`, 否则绝对路径。 */
export const homeRef = (...rel: string[]): string => {
  const abs = homePath(...rel);
  const base = homedir();
  return abs.startsWith(base + "/") ? `~${abs.slice(base.length)}` : abs;
};

export type MigrateResult =
  | { status: "migrated"; from: string; to: string }
  | { status: "noop"; reason: string }
  | { status: "failed"; reason: string };

/**
 * 首次启动的目录迁移: 只有 `~/.wezard` (真目录) 存在而 `~/.agentteam` 不存在时,
 * 原子 `rename` 成 `~/.agentteam` 并留软链 `~/.wezard → ~/.agentteam` —— config 里写死的
 * 绝对路径、task 文件、在跑 pane 的启动行、旧 hook 都靠这条软链继续可用。
 * 其余一律不动 (两者都在 / 旧的已是软链 / 显式设了 $AGENTTEAM_HOME·$WEZARD_HOME / 失败),
 * 绝不删数据; 软链没建成就把 rename 回滚。
 */
export const migrateHome = (
  env: NodeJS.ProcessEnv = process.env,
  userHome: string = homedir(),
): MigrateResult => {
  if (envOf("WEZARD_HOME", env)?.trim()) return { status: "noop", reason: "state dir pinned by $AGENTTEAM_HOME / $WEZARD_HOME" };
  const legacy = join(userHome, LEGACY_HOME_DIRNAME);
  const fresh = join(userHome, HOME_DIRNAME);
  let st;
  try { st = lstatSync(legacy); } catch { return { status: "noop", reason: "no legacy ~/.wezard" }; }
  if (st.isSymbolicLink()) return { status: "noop", reason: "~/.wezard is already a symlink" };
  if (!st.isDirectory()) return { status: "noop", reason: "~/.wezard is not a directory" };
  if (present(fresh)) return { status: "noop", reason: "~/.agentteam already exists" };
  try {
    renameSync(legacy, fresh);
  } catch (e) {
    return { status: "failed", reason: `rename failed: ${(e as Error).message}` };
  }
  try {
    symlinkSync(fresh, legacy, "dir");
  } catch (e) {
    try { renameSync(fresh, legacy); } catch { /* 回滚也失败: homeDir() 的回落规则仍能找到 ~/.agentteam 之外的那份 */ }
    return { status: "failed", reason: `symlink failed, rolled back: ${(e as Error).message}` };
  }
  return { status: "migrated", from: legacy, to: fresh };
};
