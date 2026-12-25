// 状态目录迁移之后, 让旧 workspace 的 CLI 转录继续找得到。
//
// 为什么: Claude Code / codebuddy 把 cwd 的**真实路径**编码成转录目录名 (`<projectsDir>/<encoded(cwd)>/<sid>.jsonl`,
// 编码规则见 shared/cli-backends.ts encodeClaude / encodeCodebuddy: `/` 与 `.` → `-`)。`migrateHome` 把真目录
// `~/.agentteam` 改名成 `~/.corps` 并留软链, 之后放在状态目录里的 workspace (`~/.agentteam/workspace`) 的真实路径变成
// `~/.corps/workspace`, `--resume <旧 sid>` 去 `-home-u--corps-workspace` 找, 而旧转录在 `-home-u--agentteam-workspace`。
//
// 做法: 每个后端的 projects 根里, 凡是以 encode(旧 home 真路径) 开头 (整段或接 `-`) 的目录, 补一条以 encode(新 home 真路径) 为前缀的
// 同名软链 → 旧目录 (相对链, 同目录内, 搬 `~/.claude` 也不断)。幂等、每次 daemon 启动都跑 (cli/corps.sh 可能先于 daemon 迁过),
// 已存在的名字 (软链或真目录) 一律不碰, 失败只汇报不抛。
//
// 纯的部分 (算出要建哪些链) 与 IO (列目录 / 判软链 / 建链) 分开: IO 经 `LinkFs` 注入, 与 shared/home.ts 的 MigrateFs 同一做法。
import { lstatSync, readdirSync, realpathSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { HOME_DIRNAME, LEGACY_HOME_DIRNAMES } from "./home.js";

export interface ProjectRoot {
  /** 后端的 projects 目录 (已展开 ~)。 */
  root: string;
  /** 该后端把 cwd 编成目录名的规则 (CliBackend.encodeProjectDir)。 */
  encode: (absCwd: string) => string;
}

export interface ProjectLink {
  root: string;
  /** 新名字 (要建的软链, 在 root 下)。 */
  name: string;
  /** 旧目录名 (软链指向它, 相对链)。 */
  target: string;
}

/** 纯: 一个 projects 根下该补哪些链。entries = 根下现有的全部名字 (含软链 / 悬空链): 已有的名字一律跳过, 不覆盖。
 *  前缀必须整段匹配 (等于它, 或后面紧接 `-`): `-home-u--agentteam2` 不是 `-home-u--agentteam` 的子路径。 */
export const planProjectLinks = (
  oldHomes: readonly string[], newHome: string, root: ProjectRoot, entries: readonly string[],
): ProjectLink[] => {
  const taken = new Set(entries);
  const to = root.encode(newHome);
  const seen = new Set<string>();
  return oldHomes.flatMap((oldHome) => {
    const from = root.encode(oldHome);
    return entries
      .filter((e) => e === from || e.startsWith(from + "-"))
      .map((e) => ({ root: root.root, name: to + e.slice(from.length), target: e }))
      .filter((l) => !taken.has(l.name) && !seen.has(l.name) && !!seen.add(l.name));
  });
};

/** 链接用到的文件系统口子 (测试注入失败 / 假目录)。 */
export interface LinkFs {
  /** 真实路径; 不存在 → 抛。 */
  realpath: (p: string) => string;
  isSymlink: (p: string) => boolean;
  /** 目录下的名字; 目录不存在 → []。 */
  readdir: (dir: string) => string[];
  /** 在 path 建一条指向 target 的软链 (已存在 → 抛 EEXIST)。 */
  symlink: (target: string, path: string) => void;
}
export const realLinkFs: LinkFs = {
  realpath: (p) => realpathSync(p),
  isSymlink: (p) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } },
  readdir: (d) => { try { return readdirSync(d); } catch { return []; } },
  symlink: (target, path) => symlinkSync(target, path, "dir"),
};

export type ProjectLinkResult =
  | { status: "noop"; reason: string }
  | { status: "done"; linked: ProjectLink[]; failed: Array<ProjectLink & { reason: string }> };

const errCode = (e: unknown): string => String((e as NodeJS.ErrnoException)?.code ?? "");

/** 每次启动调: 没有「指向 ~/.corps 的旧名软链」就什么都不做; 否则按各后端补链。永不抛 —— 链不上的进 failed, 由调用方打一行 warn。 */
export const linkLegacyProjects = (
  roots: readonly ProjectRoot[],
  userHome: string = homedir(),
  fs: LinkFs = realLinkFs,
): ProjectLinkResult => {
  const real = (p: string): string | undefined => { try { return fs.realpath(p); } catch { return undefined; } };
  // cwd 编码用的是真实路径 (getcwd): 家目录自己若在软链后面, 两头都按真实家目录算
  const base = real(userHome) ?? userHome;
  const newHome = real(join(userHome, HOME_DIRNAME));
  if (newHome === undefined) return { status: "noop", reason: "no ~/.corps" };
  const oldHomes = LEGACY_HOME_DIRNAMES
    .map((d) => join(userHome, d))
    .filter((p) => fs.isSymlink(p) && real(p) === newHome)
    .map((p) => join(base, p.slice(userHome.length + 1)));
  if (!oldHomes.length) return { status: "noop", reason: "no legacy home symlink pointing at ~/.corps" };
  const plan = roots.flatMap((r) => planProjectLinks(oldHomes, newHome, r, fs.readdir(r.root)));
  const failed: Array<ProjectLink & { reason: string }> = [];
  const linked = plan.filter((l) => {
    try { fs.symlink(l.target, join(l.root, l.name)); return true; } catch (e) {
      if (errCode(e) !== "EEXIST") failed.push({ ...l, reason: (e as Error).message });
      return false;
    }
  });
  return { status: "done", linked, failed };
};
