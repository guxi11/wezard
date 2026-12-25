// 状态目录 (home) 与环境变量前缀的单一派生。
//
// 品牌名走过三代: wezard → agentteam → corps。线上数据层只做三件事:
//   1. home 只在这里算: `$CORPS_HOME` → `$AGENTTEAM_HOME` → `$WEZARD_HOME` → `~/.corps`
//      (还没迁的老机器: `~/.corps` 不存在时依次回落仍在用的 `~/.agentteam` / `~/.wezard`,
//      所以迁移失败 / 还没发生都不会让进程掉进一个空目录);
//   2. 环境变量读侧 `CORPS_*` → `AGENTTEAM_*` → `WEZARD_*` 依次回落 (`envOf`), 写侧只写 `CORPS_*`
//      (升级前就在跑的 pane 的 env 里只有旧名, 读侧回落就是为它们; 回滚到旧 daemon 时新 pane 的 env 旧版不认, 已接受);
//   3. 首次启动把真目录迁到 `~/.corps` 并留软链 (`migrateHome`)。
//
// 只依赖 node 内建模块: mcp/relay.ts 每个 pane 一个进程, 不能为这点逻辑拖进 zod / SDK。
import { cpSync, lstatSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** 环境变量前缀, 新名在前 (读侧按此序回落, 写侧只取 [0])。 */
export const ENV_PREFIXES: readonly string[] = ["CORPS_", "AGENTTEAM_", "WEZARD_"];
/** 状态目录名, 新名在前; [0] 是现行, 其余是旧代 (读侧回落 + 迁移来源 + 留软链的位置)。 */
export const HOME_DIRNAMES: readonly string[] = [".corps", ".agentteam", ".wezard"];
export const HOME_DIRNAME = HOME_DIRNAMES[0]!;
export const LEGACY_HOME_DIRNAMES: readonly string[] = HOME_DIRNAMES.slice(1);

const prefixOf = (name: string): string | undefined => ENV_PREFIXES.find((p) => name.startsWith(p));

/** 某个环境变量名的全部拼写 (新名在前); 传哪一代前缀都行 (grep 任一前缀仍能找到全部读点)。无前缀的名字原样返回。 */
export const envNames = (name: string): string[] => {
  const p = prefixOf(name);
  return p === undefined ? [name] : ENV_PREFIXES.map((q) => q + name.slice(p.length));
};
/** 现行拼写 (`WEZARD_FOO` → `CORPS_FOO`)。 */
export const newEnvName = (name: string): string => envNames(name)[0]!;

/** 读环境变量: 新前缀 (非空) 优先, 依次回落旧前缀; 都没有 → undefined。 */
export const envOf = (name: string, env: NodeJS.ProcessEnv = process.env): string | undefined =>
  envNames(name).map((n) => env[n]).find((v) => v !== undefined && v !== "") || undefined;

/** 写环境变量: 只写新名 (旧名只读不写)。 */
export const envFor = (name: string, value: string): Record<string, string> => ({ [newEnvName(name)]: value });

/** 写启动行: `CORPS_X=v` (值由调用方先 shell 引好)。 */
export const envPair = (name: string, value: string): string => `${newEnvName(name)}=${value}`;

const expand = (p: string, userHome: string): string =>
  p.startsWith("~") ? resolve(userHome, p.slice(p.startsWith("~/") ? 2 : 1)) : resolve(p);

/** 跟随软链的 isDirectory。 */
const isDir = (p: string): boolean => { try { return statSync(p).isDirectory(); } catch { return false; } };
const present = (p: string): boolean => { try { lstatSync(p); return true; } catch { return false; } };
/** 不跟随软链: 是不是真目录。 */
const isRealDir = (p: string): boolean => { try { const s = lstatSync(p); return s.isDirectory() && !s.isSymbolicLink(); } catch { return false; } };

/** 状态目录绝对路径。每次现算 (迁移可能发生在进程启动之后), 只有几次 lstat。 */
export const homeDir = (env: NodeJS.ProcessEnv = process.env, userHome: string = homedir()): string => {
  const explicit = envOf("CORPS_HOME", env)?.trim();
  if (explicit) return expand(explicit, userHome);
  const [fresh, ...legacy] = HOME_DIRNAMES.map((d) => join(userHome, d));
  // 现行目录在 (含悬空软链) 就用它; 否则回落第一个仍可用的旧目录 (agentteam 优先于 wezard)。
  return present(fresh!) ? fresh! : (legacy.find(isDir) ?? fresh!);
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
  | { status: "migrated"; from: string; to: string; how: "rename" | "copy" }
  | { status: "noop"; reason: string }
  | { status: "failed"; reason: string };

/** 迁移用到的文件系统口子: 测试注入失败 (跨设备 rename / 拷贝漏文件 / symlink 失败)。 */
export type MigrateFs = {
  rename: (from: string, to: string) => void;
  symlink: (target: string, path: string) => void;
  copyDir: (from: string, to: string) => void;
  remove: (path: string) => void;
};
export const realFs: MigrateFs = {
  rename: renameSync,
  symlink: (target, path) => symlinkSync(target, path, "dir"),
  copyDir: (from, to) => cpSync(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true }),
  remove: (path) => rmSync(path, { recursive: true, force: true }),
};

/** 目录树的 (文件数, 总字节, 条目数): 拷贝后校验用。软链按条目计、不跟随。 */
export const treeStats = (root: string): { files: number; bytes: number; entries: number } => {
  const walk = (dir: string): { files: number; bytes: number; entries: number } =>
    readdirSync(dir).reduce((acc, name) => {
      const p = join(dir, name);
      const st = lstatSync(p);
      const sub = st.isDirectory() ? walk(p) : { files: 0, bytes: 0, entries: 0 };
      return {
        files: acc.files + (st.isDirectory() ? 0 : 1) + sub.files,
        bytes: acc.bytes + (st.isDirectory() || st.isSymbolicLink() ? 0 : st.size) + sub.bytes,
        entries: acc.entries + 1 + sub.entries,
      };
    }, { files: 0, bytes: 0, entries: 0 });
  return walk(root);
};

const errCode = (e: unknown): string => String((e as NodeJS.ErrnoException)?.code ?? "");

/** 把 src 搬成 dst: 先原子 rename; 跨设备 (EXDEV) 等 rename 不了就拷到同目录的临时名、校验文件数 / 字节后再 rename 到位,
 *  再清掉源。校验不过 → 删掉我们自己的临时拷贝, 源原样保留 (绝不删源)。 */
const moveDir = (src: string, dst: string, fs: MigrateFs): { ok: true; how: "rename" | "copy" } | { ok: false; reason: string } => {
  try { fs.rename(src, dst); return { ok: true, how: "rename" }; } catch (e) {
    if (errCode(e) !== "EXDEV") return { ok: false, reason: `rename failed: ${(e as Error).message}` };
  }
  const tmp = `${dst}.migrating-${process.pid}`;
  try {
    fs.remove(tmp);
    fs.copyDir(src, tmp);
    const a = treeStats(src);
    const b = treeStats(tmp);
    if (a.files !== b.files || a.bytes !== b.bytes || a.entries !== b.entries) {
      fs.remove(tmp);
      return { ok: false, reason: `copy verify failed (${a.files} files/${a.bytes}B vs ${b.files}/${b.bytes}); source kept` };
    }
    fs.rename(tmp, dst);
  } catch (e) {
    try { fs.remove(tmp); } catch { /* 临时拷贝删不掉也只是残留, 不影响源 */ }
    return { ok: false, reason: `copy failed: ${(e as Error).message}; source kept` };
  }
  try { fs.remove(src); } catch (e) {
    return { ok: false, reason: `copied to ${dst} but could not remove ${src}: ${(e as Error).message}` };
  }
  return { ok: true, how: "copy" };
};

/** 旧位置 → 软链指向新目录: 不存在就建; 已是软链 (不管指哪) 就改指; 真目录 (用户另有一份) 不碰。返回撤销动作。 */
const linkLegacy = (link: string, target: string, fs: MigrateFs): (() => void) => {
  if (isRealDir(link)) return () => {};
  const prev = (() => { try { return lstatSync(link).isSymbolicLink() ? readlinkSync(link) : undefined; } catch { return undefined; } })();
  if (prev === target) return () => {};
  const tmp = `${link}.tmp-${process.pid}`;
  fs.remove(tmp);
  fs.symlink(target, tmp);
  try { fs.rename(tmp, link); } catch (e) { fs.remove(tmp); throw e; }
  return () => {
    try { unlinkSync(link); } catch { /* 已不在 */ }
    if (prev !== undefined) { try { symlinkSync(prev, link, "dir"); } catch { /* 尽力还原 */ } }
  };
};

/**
 * 首次启动的目录迁移: `~/.corps` 不存在, 而 `~/.agentteam` (优先) 或 `~/.wezard` 是真目录时, 原子 `rename` 成
 * `~/.corps` (跨设备失败则拷贝 + 校验后再换), 并把 `~/.agentteam` / `~/.wezard` 都留成指向 `~/.corps` 的软链 ——
 * config 里写死的绝对路径、task 文件、在跑 pane 的启动行 (`WEZARD_DAEMON_SOCK=~/.agentteam/…`)、旧 hook 都靠软链继续可用;
 * 原来指向 `~/.agentteam` 的旧 `~/.wezard` 软链改指 `~/.corps`。
 * 其余一律不动 (`~/.corps` 已在 / 没有可迁的真目录 / 显式设了 $CORPS_HOME·$AGENTTEAM_HOME·$WEZARD_HOME / 失败),
 * 绝不删数据; 任一软链没建成就整体回滚。幂等。
 */
export const migrateHome = (
  env: NodeJS.ProcessEnv = process.env,
  userHome: string = homedir(),
  fs: MigrateFs = realFs,
): MigrateResult => {
  if (envOf("CORPS_HOME", env)?.trim()) return { status: "noop", reason: "state dir pinned by $CORPS_HOME / $AGENTTEAM_HOME / $WEZARD_HOME" };
  const [fresh, ...legacy] = HOME_DIRNAMES.map((d) => join(userHome, d));
  if (present(fresh!)) return { status: "noop", reason: "~/.corps already exists" };
  const src = legacy.find(isRealDir);
  if (src === undefined) return { status: "noop", reason: "no legacy ~/.agentteam / ~/.wezard real directory" };
  const moved = moveDir(src, fresh!, fs);
  if (!moved.ok) return { status: "failed", reason: moved.reason };
  const undo: Array<() => void> = [];
  try {
    // 搬走的那个位置先链 (最关键), 再链另一个旧名。
    [src, ...legacy.filter((l) => l !== src)].forEach((l) => undo.push(linkLegacy(l, fresh!, fs)));
  } catch (e) {
    [...undo].reverse().forEach((u) => u());
    if (moved.how === "rename") {
      try { fs.rename(fresh!, src); } catch { /* 回滚也失败: homeDir() 的回落规则找不到旧目录时仍落在 ~/.corps (数据都在), 不会掉进空目录 */ }
      return { status: "failed", reason: `symlink failed, rolled back: ${(e as Error).message}` };
    }
    return { status: "failed", reason: `symlink failed after copy; data is in ${fresh}: ${(e as Error).message}` };
  }
  return { status: "migrated", from: src, to: fresh!, how: moved.how };
};
