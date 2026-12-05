// 注入门控的确定性信号源 —— 能从 AI 会话自己写的 json 里读到的, 就不去读 tmux pane。
//
//   1. 活跃会话注册表 `<homeDir>/sessions/<pid>.json`: 交互式 CC 进程一起来就写,
//      带 `tmux: "wezard:@56.%56"` (→ 它住在哪个 pane)、`sessionId`、`status`
//      (idle / busy / shell) 与 `statusUpdatedAt`。于是「pane 里的会话建好并进入了
//      吗」「回车后它开始干活了吗」都是读一个小 json 的事。
//   2. transcript jsonl: 提交落盘后会出现一条 `type:"user"` 行; 会话正忙时回车只是
//      排队, 被消费时落成 `attachment.queued_command`。两者都带 timestamp。
//
// jsonl 在首条消息之前根本不存在 (`--session-id` 新建与 `--fork-session` 都一样),
// 所以「就绪」只能靠注册表; 「已提交」则注册表 (busy 翻转) 与 jsonl 任一确认即可。
// 没有可用注册表的后端一律返回 undefined, 由调用方退回读 pane。注意目录在 ≠
// 注册表可用: codebuddy 2.143+ 也写 sessions/<pid>.json, 但 schema 不同 (无
// tmux/status 字段) —— 有没有 tmux 字段才是「这个注册表我们读得懂」的判据。
import { normalizeCodex } from "../shared/codex.js";
import { carriesMsg } from "../shared/reminder.js";
import { augmentedPath } from "../shared/exec-path.js";
import { execFileSync } from "node:child_process";
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync, watch } from "node:fs";
import { join } from "node:path";
import { expandHome } from "../shared/paths.js";

export interface LiveSession {
  pid: number;
  sessionId: string;
  /** `idle` = 输入框等人; `busy` = 正在跑一轮; 其它值原样透传。 */
  status: string;
  statusUpdatedAt: number;
  /** 这个 CLI 进程启动的时刻 (epoch ms); 注册表没写 = 0。 */
  startedAt: number;
  /** `%N`; 进程不在 tmux 里时为 ""。 */
  pane: string;
  name: string;
  /** codebuddy 的每进程 remote-control 端口 (`http://127.0.0.1:<port>`): 它自己说得出
   *  「这个进程此刻在写哪份转录」(见 mirror-bridge 的 codebuddyLiveSid)。别的后端为 ""。 */
  endpoint: string;
}

export const registryDirOf = (homeDir: string): string => join(expandHome(homeDir), "sessions");

/** 这个后端写的注册表我们读得懂吗 —— 目录在不算数 (codebuddy 也写 sessions/,
 *  但行里没有 tmux/status), 得至少有一行解析成功且带 `tmux` 字段 (不看值: 不在
 *  tmux 里的进程会写空串)。半写/解析失败的行跳过; 目录很小, 不缓存。 */
export const hasRegistry = (homeDir: string): boolean => {
  let files: string[];
  try { files = readdirSync(registryDirOf(homeDir)); } catch { return false; }
  return files
    .filter((f) => f.endsWith(".json"))
    .some((f) => {
      try {
        const r = JSON.parse(readFileSync(join(registryDirOf(homeDir), f), "utf8")) as Record<string, unknown>;
        return "tmux" in r;
      } catch { return false; }
    });
};

// 崩掉的进程会留下 pid 文件, 而 tmux server 重启后 `%N` 从头编号 —— 不核对 pid,
// 一份陈年文件就能冒充新 pane 上的会话。EPERM = 进程在, 只是不归我们管。
export const pidAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
};

// 注册行的 `tmux` 字段来自进程环境 (TMUX / TMUX_PANE), 子进程原样继承 —— Bash 工具里起的
// CLI 会带着父会话的 TMUX_PANE 登记, 同一个 pane 上于是并列着好几行「活会话」, 而
// 「按 pane 认会话」只留得下一个。真正住在这个 pane 里的是那个 tty 的**前台进程组**:
// 它自己的 pgid 就是 tty 的 tpgid (>0)。游离进程 (无 ctty 时 tpgid=0) 与后台任务都过不了
// 这一关 —— 2026-12-06 的 FrankAdams0 就是被验证框架每起一个 `-p` 子进程就甩走一次。
const fgCache = new Map<number, { at: number; fg: boolean }>();
const FG_TTL_MS = 2000;
const foregroundOnTty = (pid: number): boolean => {
  const hit = fgCache.get(pid);
  if (hit && Date.now() - hit.at < FG_TTL_MS) return hit.fg;
  let fg = true; // ps 起不来 (非预期环境) 时退回旧行为, 不把一切判死
  try {
    const out = execFileSync("ps", ["-o", "pgid=,tpgid=", "-p", String(pid)], { encoding: "utf8", timeout: 1000, env: { ...process.env, PATH: augmentedPath(process.env.PATH) } }).trim();
    const [pgid, tpgid] = out.split(/\s+/).map(Number);
    fg = pgid !== undefined && tpgid !== undefined && Number.isInteger(pgid) && Number.isInteger(tpgid) && tpgid > 0 && pgid === tpgid;
  } catch (e) {
    // ps 说得清 (退出码/无输出) = 进程已经不在; ps 本身找不到才算环境不支持。
    fg = (e as NodeJS.ErrnoException).code === "ENOENT";
  }
  if (fgCache.size > 512) fgCache.clear();
  fgCache.set(pid, { at: Date.now(), fg });
  return fg;
};

const paneOf = (tmux: unknown): string => (typeof tmux === "string" ? tmux.slice(tmux.lastIndexOf(".") + 1) : "");

const parseRow = (raw: string): LiveSession | undefined => {
  try {
    const r = JSON.parse(raw) as Record<string, unknown>;
    if (typeof r.pid !== "number" || typeof r.sessionId !== "string") return undefined;
    return {
      pid: r.pid,
      sessionId: r.sessionId,
      status: typeof r.status === "string" ? r.status : "",
      statusUpdatedAt: typeof r.statusUpdatedAt === "number" ? r.statusUpdatedAt : 0,
      startedAt: typeof r.startedAt === "number" ? r.startedAt : 0,
      pane: paneOf(r.tmux),
      name: typeof r.name === "string" ? r.name : "",
      endpoint: typeof r.endpoint === "string" ? r.endpoint : typeof r.url === "string" ? r.url : "",
    };
  } catch {
    return undefined; // 半写状态的文件
  }
};

/** 注册表全量 (目录很小: 每个活着的交互式进程一份)。不核对 pid —— 只要名字的调用方不在乎。 */
export const readRegistry = (homeDir: string): LiveSession[] => {
  const dir = registryDirOf(homeDir);
  let files: string[];
  try { files = readdirSync(dir); } catch { return []; }
  return files
    .filter((f) => f.endsWith(".json"))
    .map((f) => { try { return parseRow(readFileSync(join(dir, f), "utf8")); } catch { return undefined; } })
    .filter((r): r is LiveSession => r !== undefined);
};

/** 注册表目录快照: 目录一有写入就作废 (fs.watch, 不拖住进程), 无论如何最多活 `ttlMs`
 *  (watch 起不来时就靠它)。给每秒扫一遍事件表的调度器用 —— 每行现读整个目录是 O(R) 次
 *  open。只存解析后的行, pid 存活仍在查询时核对。注入闸门的忙闲判断 (idleVerdict) 不走这里。 */
const snaps = new Map<string, { at: number; rows: LiveSession[] }>();
const watching = new Set<string>();
export const registrySnapshot = (homeDir: string, ttlMs = 1000): LiveSession[] => {
  if (!watching.has(homeDir)) {
    watching.add(homeDir);
    try {
      const w = watch(registryDirOf(homeDir), { persistent: false }, () => snaps.delete(homeDir));
      w.on("error", () => { w.close(); snaps.delete(homeDir); });
    } catch { /* 目录还不在: 只剩 TTL 兜底 */ }
  }
  const hit = snaps.get(homeDir);
  if (hit && Date.now() - hit.at < ttlMs) return hit.rows;
  const rows = readRegistry(homeDir);
  snaps.set(homeDir, { at: Date.now(), rows });
  return rows;
};

/** 住在 `pane` 里、进程还活着的那个会话。同一 pane 先后起过几个进程时取最近更新的。
 *  `read` 换成 `registrySnapshot` 即走快照。只认**前台**会话 (见 foregroundOnTty) ——
 *  继承了 TMUX_PANE 的子进程也写在同一个 pane 名下, 但它们不是这个 pane 的会话。
 *  `foreground` 可换掉 (测试); 生产别传。 */
export const sessionOnPane = (homeDir: string, pane: string, read: (homeDir: string) => LiveSession[] = readRegistry, foreground: (pid: number) => boolean = foregroundOnTty): LiveSession | undefined =>
  read(homeDir)
    .filter((r) => r.pane === pane && pidAlive(r.pid) && foreground(r.pid))
    .sort((a, b) => b.statusUpdatedAt - a.statusUpdatedAt)[0];

/** 注册表里这个 pid 那一行, 只读它那一个文件 —— 注入的每个物理边界都要复核一次,
 *  全量扫目录太贵。行里没有 `tmux` 字段的后端 (codebuddy) 只拿它当「这一个登记过
 *  的 CLI 进程还活着」的证据: 那行的 sessionId 是续接链的根, 会话换过 sid 之后
 *  不更新, 说不出这个 pane 此刻在写哪份转录 (那份以 mirror 自己的绑定为准)。
 *  进程死了就作废: 崩溃的进程会留下陈年的 pid 文件, 而 tmux server 重启后 `%N`
 *  从头编号 —— 不核对 pid, 一个旧文件就能冒充 pane 上的会话。 */
export const sessionOfPid = (homeDir: string, pid: number): LiveSession | undefined => {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    const row = parseRow(readFileSync(join(registryDirOf(homeDir), `${pid}.json`), "utf8"));
    return row && row.pid === pid && pidAlive(row.pid) ? row : undefined;
  } catch { return undefined; }
};

/** 注册表目录一有写入就回调 —— status 翻转的事件源, 省得按固定间隔去抽样。
 *  CC 以整文件改写 (可能是 rename) 落盘, 所以看目录而不是单个文件。返回撤销函数;
 *  目录不在 / watch 起不来时是空操作, 调用方自带的兜底轮询照样能收尾。 */
export const watchRegistry = (homeDir: string, onChange: () => void): (() => void) => {
  try {
    const w = watch(registryDirOf(homeDir), () => onChange());
    w.on("error", () => w.close());
    return () => w.close();
  } catch {
    return () => {};
  }
};

/** 注册表里这个 sessionId 对应、进程还活着的行 (最近更新优先) —— mirror 认回 pane 用:
 *  sid 是唯一键, 比「目录里最新 jsonl」的猜测强得多。不在 tmux 里 (pane 为空) 的行不算。 */
export const sessionBySid = (homeDir: string, sessionId: string): LiveSession | undefined =>
  readRegistry(homeDir)
    .filter((r) => r.sessionId === sessionId && r.pane && pidAlive(r.pid))
    .sort((a, b) => b.statusUpdatedAt - a.statusUpdatedAt)[0];


/** 注册表里进程还活着的会话 pid —— 不要求注册表带 `tmux` 字段 (codebuddy 的没有),
 *  「这个 pane 里住着活会话吗」用它对 pane 的进程树认, 而不是对 pane id 认。 */
export const liveSessionPids = (homeDir: string): Set<number> =>
  new Set(readRegistry(homeDir).filter((r) => pidAlive(r.pid)).map((r) => r.pid));

// ── 提交确认 ──────────────────────────────────────────────────────────

const normalize = (s: string): string => s.replace(/\s+/gu, "");

/** 取文本的归一化探针: 去空白后的前 48 字 —— 足以区分, 又不会被 CC 对长文的处理截掉。 */
export const probeOf = (text: string): string => normalize(text).slice(0, 48);

/** 一个 jsonl 的「从这里往后看」书签。文件还不存在时 offset=0 (首条消息 / fork 会新建它)。 */
export interface TranscriptMark { path: string; offset: number }
export const markTranscript = (path: string): TranscriptMark => {
  try { return { path, offset: statSync(path).size }; } catch { return { path, offset: 0 }; }
};

const readFrom = (path: string, offset: number): string => {
  let fd: number | undefined;
  try {
    const size = statSync(path).size;
    if (size <= offset) return "";
    const buf = Buffer.allocUnsafe(size - offset);
    fd = openSync(path, "r");
    const n = readSync(fd, buf, 0, buf.length, offset);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
  }
};

const textOfContent = (c: unknown): string =>
  typeof c === "string"
    ? c
    : Array.isArray(c)
      ? c.map((b) => (b && (b as { type?: string }).type === "text" ? String((b as { text?: unknown }).text ?? "") : "")).join("")
      : "";

/** codebuddy 的 timestamp 是 epoch-ms 数字, CC / codex 是 ISO 串 —— 两态都认。 */
const msOf = (t: unknown): number => (typeof t === "number" ? t : Date.parse(String(t ?? "")));

/** 一行 jsonl 若是一次人类提交 (直接落成 user 行, 或忙时排队后落成 queued_command), 返回它的文本与时刻。 */
const submissionOf = (line: string): { text: string; at: number } | undefined => {
  if (!line.includes('"user"') && !line.includes("queued_command")) return undefined; // 便宜的预过滤
  try {
    const raw = JSON.parse(line) as Record<string, unknown>;
    const r = (raw.type === "response_item" ? normalizeCodex(raw) : raw) as Record<string, unknown> | null;
    if (!r) return undefined;
    const at = msOf(r.timestamp);
    if (r.type === "user" && r.isMeta !== true) return { text: textOfContent((r.message as { content?: unknown } | undefined)?.content), at };
    // codebuddy: `{type:"message", role:"user", content:[{type:"input_text", text}]}`
    if (r.type === "message" && r.role === "user" && Array.isArray(r.content))
      return { text: (r.content as { text?: unknown }[]).map((b) => (typeof b?.text === "string" ? b.text : "")).join(""), at };
    const att = r.attachment as { type?: string; prompt?: unknown } | undefined;
    if (r.type === "attachment" && att?.type === "queued_command") return { text: textOfContent(att.prompt), at };
  } catch { /* 写到一半的行 */ }
  return undefined;
};

/** 书签之后有没有出现一条带着 `probe`、且不早于 `since` 的提交。
 *  时间门挡的是 fork: 新建的 fork 文件从 0 读, 里面整段是父会话的旧对话,
 *  一条内容相同的旧消息不能冒充这次的提交。 */
export const submittedSince = (marks: readonly TranscriptMark[], probe: string, since: number): boolean =>
  Boolean(probe) && marks.some((m) =>
    readFrom(m.path, m.offset)
      .split("\n")
      .map(submissionOf)
      .some((s) => s !== undefined && !(s.at < since) && normalize(s.text).includes(probe)));

/** A message event is submitted only when its own event marker lands in a user transcript row
 *  (the envelope's `msg`, or the current standalone message-event block for injections without an envelope). */
export const submittedEventSince = (marks: readonly TranscriptMark[], eventId: string, since: number): boolean =>
  Boolean(eventId) && marks.some((m) =>
    readFrom(m.path, m.offset)
      .split("\n")
      .map(submissionOf)
      .some((submission) => submission !== undefined && !(submission.at < since)
        && carriesMsg(submission.text, eventId)));
