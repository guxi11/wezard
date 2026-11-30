import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import type { CliBackendName } from "./cli-backends.js";
import { previewPatch } from "./config-writer.js";
import { isModalPane } from "./modal-pane.js";

const linesOf = (screen: string): string[] => screen.split("\n").map((line) =>
  line.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, "").replace(/^\s*[│┃]/u, "").replace(/[│┃]\s*$/u, "").trim());

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Patch only cwd trust/onboarding; extra includes remain separately authorized. */
const within = (p: string, root: string): boolean => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
const realOrUndefined = (p: string): string | undefined => { try { return realpathSync(p); } catch { return undefined; } };
const mdFilesUnder = (dir: string): string[] => {
  try {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? mdFilesUnder(join(dir, e.name)) : e.name.endsWith(".md") ? [join(dir, e.name)] : []);
  } catch { return []; }
};

/** 这个 cwd 的外部 CLAUDE.md 导入是否**全部**落在 allow 根目录里。
 *  只用于预置「允许外部导入」: 任何一处解析不到 / 落在 allow 之外 → false, 留给人点。
 *  扫描范围: cwd 向上的 CLAUDE.md、cwd/.claude/rules、CLI home 的 rules/, 以及它们
 *  @import 递归到的文件; 来源文件自己若在 cwd 外也必须落在 allow 里 (用户级 rules 常是
 *  指进配置仓的软链)。allow 空 = 永不自动放行。 */
export const externalIncludesWithin = (cwd: string, allow: readonly string[], homes: readonly string[] = []): boolean => {
  const root = realOrUndefined(cwd);
  const allowed = allow
    .map((a) => realOrUndefined(a.trim().replace(/^~(?=$|[\\/])/u, homedir())))
    .filter((a): a is string => !!a);
  if (!root || !allowed.length) return false;
  const files: string[] = [];
  for (let d = root; ; d = dirname(d)) {
    files.push(join(d, "CLAUDE.md"));
    if (d === dirname(d)) break;
  }
  files.push(...mdFilesUnder(join(root, ".claude", "rules")));
  for (const h of new Set([join(homedir(), ".claude"), ...homes.map((h) => h.replace(/^~(?=$|[\\/])/u, homedir()))])) {
    files.push(...mdFilesUnder(join(h, "rules")));
  }
  const seen = new Set<string>();
  const queue = files.filter((f) => existsSync(f));
  for (let n = 0; queue.length && n < 500; n++) {
    const file = queue.shift()!;
    const real = realOrUndefined(file);
    if (!real || seen.has(real)) continue;
    seen.add(real);
    if (!within(real, root) && !allowed.some((a) => within(real, a))) return false;
    let text: string;
    try { text = readFileSync(real, "utf8"); } catch { return false; }
    for (const m of text.matchAll(/(?:^|\s)@([^\s"'`)]+)/gu)) {
      let p = (m[1] ?? "").trim();
      if (!p) continue;
      if (p.startsWith("~/")) p = join(homedir(), p.slice(2));
      else if (!isAbsolute(p)) p = resolve(dirname(real), p);
      const target = realOrUndefined(p);
      if (!target) return false;
      if (!within(target, root) && !allowed.some((a) => within(target, a))) return false;
      try {
        if (statSync(target).isDirectory()) queue.push(...mdFilesUnder(target));
        else queue.push(target);
      } catch { return false; }
    }
  }
  return true;
};

export const workspaceTrustConfig = (original: string, cwd: string, approveExternalIncludes = false): string => {
  const config: unknown = JSON.parse(original);
  if (!object(config) || (config.projects !== undefined && !object(config.projects))) throw new Error("invalid project config");
  const project = (config.projects as Record<string, unknown> | undefined)?.[cwd];
  if (project !== undefined && !object(project)) throw new Error("invalid project metadata");
  const count = object(project) ? project.projectOnboardingSeenCount : undefined;
  if (count !== undefined && (typeof count !== "number" || !Number.isFinite(count))) throw new Error("invalid onboarding count");
  return previewPatch(original, [
    { path: ["projects", cwd, "hasTrustDialogAccepted"], value: true },
    { path: ["projects", cwd, "projectOnboardingSeenCount"], value: Math.max(Number(count ?? 0), 1) },
    ...(approveExternalIncludes ? [
      { path: ["projects", cwd, "hasClaudeMdExternalIncludesApproved"], value: true },
      { path: ["projects", cwd, "hasClaudeMdExternalIncludesWarningShown"], value: true },
    ] : []),
  ]);
};

export interface WorkspaceTrustPrompt {
  directory: string;
  /** Position in the displayed options, independent of hidden numeric shortcuts. */
  choice: number;
  selected: number;
  labels: string[];
}

/** 「另需授权」的语义一概不让目录信任的代按沾边 (workspaceTrustPrompt 与
 *  codebuddyTrustPrompt 共用): repo 根授权 / 预开权限 / 沙箱豁免都要人自己点。 */
const EXTRA_GRANT_RE = /(?:Trusting will apply to the repository root|This folder (?:pre-approves|adds|runs commands)|without these permissions|full access|bypass permissions|dangerously|sandbox approval|Would you like to proceed\?|Do you want to proceed\?)/iu;

/** 屏上真有一只等人点的框 —— 通知与就绪判定都用它, 而不是 startupConfirmation 单用。
 *
 *  贴进 pane 的文本在转录里渲染成 "> 1. …" 的引用行, 会命中 startupConfirmation 的数字
 *  选项一臂 (2026-11-19 会话重生时屏上明明是刚贴进去的任务文本, 却连发两条「需要本地手动
 *  确认」, 人: 这是正常的, 没有卡点; 就绪判定还被压满 15s 窗口)。框有自己的光标字形
 *  (❯ / ›) 或保守的模态形状 (选项行 + footer / 权限三件套), 引用行只有 ">"。 */
export const startupDialog = (screen: string): boolean =>
  startupConfirmation(screen) && (isModalPane(screen).modal || /[❯›]/u.test(screen));

/** Startup questions must never receive an unscoped retry Enter. */
export const startupConfirmation = (screen: string): boolean =>
  /(?:Accessing workspace:|Trust this folder\?|Do you trust the contents of this directory\?|Folder access|Esc to cancel|Enter to confirm|Would you like to proceed\?|Do you want to proceed\?)/iu.test(screen)
  || /^\s*[❯›>]\s*\d+[.)]\s+\S/mu.test(screen);

/** Recognize only a complete directory-trust picker for the exact authorized cwd. */
export const workspaceTrustPrompt = (
  screen: string,
  backend: CliBackendName,
  cwd: string,
  canonicalize: (path: string) => string = normalize,
): WorkspaceTrustPrompt | undefined => {
  const lines = linesOf(screen);
  const codex = backend === "codex";
  const header = codex
    ? /^(?:Trust this folder\?(?: Codex .*)?|Do you trust the contents of this directory\?|Folder access)$/u
    : /^(?:Accessing workspace:|Do you trust the files in this folder\?|Do you trust this folder\?)$/u;
  if (!lines.some((line) => header.test(line))) return undefined;
  // Folder access can apply to a repository root or pre-approve extra directories/tools.
  // Those grants need their own authorization, even when the visible cwd matches.
  if (EXTRA_GRANT_RE.test(screen)) return undefined;
  const directories = lines.filter((line) => isAbsolute(line));
  if (directories.length !== 1 || !isAbsolute(cwd)) return undefined;
  const directory = directories[0]!;
  try { if (canonicalize(directory) !== canonicalize(cwd)) return undefined; }
  catch { return undefined; }
  const yes = codex ? /^(?:Yes, continue|Trust and continue)$/u : /^Yes, I trust this folder$/u;
  const no = codex ? /^(?:No, quit|Quit|Open restricted)$/u : /^No, exit$/u;
  const options = lines.flatMap((line) => {
    const match = /^(?:([❯›>])\s*)?(?:\d+[.)]\s*)?(.*)$/u.exec(line)!;
    const label = match[2]!;
    return yes.test(label) || no.test(label) ? [{ label, selected: Boolean(match[1]) }] : [];
  });
  if (options.length !== 2 || options.filter((option) => yes.test(option.label)).length !== 1
    || options.filter((option) => option.selected).length !== 1) return undefined;
  // A numeric/highlighted row outside this exact two-option picker is ambiguous.
  if (lines.some((line) => /^(?:[❯›>]\s*)?\d+[.)]\s+/u.test(line)
    && !options.some((option) => line.endsWith(option.label)))) return undefined;
  return {
    directory,
    choice: options.findIndex((option) => yes.test(option.label)),
    selected: options.findIndex((option) => option.selected),
    labels: options.map((option) => option.label),
  };
};

export interface CodebuddyTrustPicker {
  /** 屏上唯一的绝对路径 (canonicalize 后 = 本次 spawn 的 cwd)。 */
  directory: string;
  /** 高亮停在第几项 (0 起)。只做形状证据, 按键策略见 spawn-tmux 的 answerCodebuddyTrust。 */
  selected: number;
  labels: string[];
}

/** CodeBuddy 的四选项目录信任选择器 (实测 v2.167, 200x60): 只认完整已知形状 ——
 *  标题行 + 唯一绝对路径 (= cwd) + 四个与 cwd 逐字对得上的选项行 (Trust folder only /
 *  Trust parent folder / Trust folder and all subdirectories / No, exit) + Enter 尾行。
 *  屏上出现别的数字选项行、或「另需授权」语义 (EXTRA_GRANT_RE) 即拒认 —— 任一不符
 *  返回 undefined, 调用方退回「只通知」路径, 绝不盲发键。 */
export const codebuddyTrustPrompt = (
  screen: string,
  cwd: string,
  canonicalize: (path: string) => string = normalize,
): CodebuddyTrustPicker | undefined => {
  const lines = linesOf(screen);
  if (!lines.some((line) => /^Do you trust the files in this folder\?$/u.test(line))) return undefined;
  if (EXTRA_GRANT_RE.test(screen)) return undefined;
  const directories = lines.filter((line) => isAbsolute(line));
  if (directories.length !== 1 || !isAbsolute(cwd)) return undefined;
  const directory = directories[0]!;
  try { if (canonicalize(directory) !== canonicalize(cwd)) return undefined; }
  catch { return undefined; }
  const want = [
    `Trust folder only (${basename(directory)})`,
    `Trust parent folder (${basename(dirname(directory))}/**)`,
    `Trust folder and all subdirectories (${basename(directory)}/**)`,
  ];
  // 选项行 = 带数字前缀的行; 文本 (去掉前缀与高亮标记) 必须与 want 逐字一致, 顺序也是形状。
  const options: { label: string; selected: boolean }[] = [];
  for (const line of lines) {
    if (!/^(?:[❯›>]\s*)?\d+[.)]\s+/u.test(line)) continue;
    const match = /^(?:([❯›>])\s*)?(?:\d+[.)]\s*)?(.*)$/u.exec(line)!;
    if (!match[2]) return undefined;
    options.push({ label: match[2]!, selected: Boolean(match[1]) });
  }
  const labels = options.map((option) => option.label);
  if (labels.length !== 4
    || labels[0] !== want[0] || labels[1] !== want[1] || labels[2] !== want[2]
    || !/^No, exit(?: \(escape\))?$/u.test(labels[3] ?? "")) return undefined;
  if (options.filter((option) => option.selected).length !== 1) return undefined;
  // 尾行也是形状的一部分 (圆点见过 • 与 · 两种, devcloud 变体是 (escape) 而非 Esc to cancel)。
  if (!lines.some((line) => /^Enter to confirm [•·] Esc to (?:exit|cancel)(?: \(escape\))?$/u.test(line))) return undefined;
  return { directory, selected: options.findIndex((option) => option.selected), labels };
};
