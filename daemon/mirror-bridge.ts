import type { ClearAttempt } from "./handoff.js";
import { envelopeFor, parseEnvelope, renderTail } from "../shared/reminder.js";
import { isCliRetryNotice, isCliStateReceipt } from "../shared/cli-local-status.js";
import { turnOpening } from "./turn-opening.js";
import { charterInContext, charterPreamble, charterToRearm } from "../shared/charter-rearm.js";
import { codexSessions, codexSessionForPane, recordCodexPaneSession } from "../shared/codex.js";
import { codexHookLaunchArgs, codexHookCommand, inspectCodexHooks, trustCodexHookSet, type CodexHook } from "../shared/codex-hooks.js";
import { fileURLToPath } from "node:url";
import { envBoth, envOf } from "../shared/home.js";
// Mirror-mode bridge.
//
// Strategy: a running interactive `claude` exposes no local IPC. Its only
// shared surface is the append-only transcript at
//   ~/.claude/projects/<encoded(cwd)>/<session-id>.jsonl
// So:
//   • Inbound (WeCom → claude): spawn `claude --resume <sid> -p <text>` —
//     writes a new user/assistant turn into the SAME jsonl. Serialized per
//     session to avoid concurrent writers stomping each other.
//   • Outbound (claude → WeCom): tail that jsonl from the current EOF; every
//     new `assistant` line gets pushed to a configured WeCom chat.
//
// Caveat: the user shouldn't be hammering the same session in their local TTY
// while a `--resume` injection is in flight; Claude Code locks aren't strict.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { pasteTmuxBuffer } from "./tmux-buffer.js";
import { existsSync, readdirSync, readFileSync, statSync, watch, openSync, readSync, closeSync, type FSWatcher } from "node:fs";
import { basename, join, dirname } from "node:path";
import type { WSClient, WsFrameHeaders } from "@wecom/aibot-node-sdk";
import type { Card, CardAction, ReplyHandle, SendResult, Transport } from "../shared/transport.js";
import { pickedIds } from "../shared/transport.js";
import type { TransportRegistry } from "./transports.js";
import { cardActionOf, createWecomTransport, renderTemplateCard, type RenderLimits } from "./transport/wecom/index.js";
import type { Logger } from "pino";
import type { Config } from "../shared/config.js";
import { newStewardSpec, resumedStewardSpec } from "./steward-model.js";
import { daemonSocketPath } from "../shared/daemon-addr.js";
import { expandHome, sanitizeId } from "../shared/paths.js";
import { augmentedPath } from "../shared/exec-path.js";
import { sleep, truncateWithCount, mapLimit, clipLine } from "../shared/std.js";
import { withImageClipboard, pasteVerifiedImage } from "./image-input.js";
import { createKeyedScheduler } from "../shared/keyed-scheduler.js";
import { PaneInputError, withPaneInput } from "./pane-input.js";
import {
  activeBackends,
  resolveCliBackend,
  backendForPath,
  type CliBackend,
  type CliBackendName,
  projectDirFor,
  projectDirsFor,
  isClaudeFamily,
  type NormalizedTranscriptLine,
} from "../shared/cli-backends.js";
import { isModalPane, isCodexHookReviewPane, isAskqSubmitPage, parseModalOptions, pickModalAnswer, pickAutoAllowAnswer, parseConfirmContext, modalFingerprint, modalCallFingerprint, looksLikePicker, type ModalPaneVerdict } from "../shared/modal-pane.js";
import { loadJsonMap } from "../shared/json-map-store.js";
import { paneIdentityMatches, paneReclaimMatches, type MirrorAttachment, type MirrorStore } from "./mirror-store.js";
import { makeClickGuard } from "./card-port.js";
import { hasMirrorAskq, mootMirrorAskq, runMirrorAskqFlow, hasMirrorPlan, mootMirrorPlan, runMirrorPlanFlow, hasMirrorPicker, mootMirrorPicker, runMirrorPickerFlow, type PickerPress } from "./approval.js";
import { replAskqInput } from "../shared/repl-script.js";
import { isAutoWindowActive } from "./session-cache.js";
import { noticeCommitFor, noticeSuffixFor, type WakeTail } from "./notices.js";
import { dispatchPickerPolicy, pickerPolicy, pressNoticeOf } from "./picker-policy.js";
import { idleSkipReason, lastActiveOf, paneBornAt } from "./idle-reap.js";
import { markManagedPane, renameWindow, runTmux, sparePoolFencedSids, spawnTmuxClaude } from "./spawn-tmux.js";
import { createSpawnBreaker } from "./spawn-breaker.js";
import { prepareSessionHooks, sessionHookArgs } from "../shared/session-hooks.js";
import { prepareSessionSkills, sessionSkillArgs } from "../shared/session-skills.js";
import { selectEffort, selectModel, type EffortSelectResult, type ModelScope, type ModelSelectResult } from "./model-select.js";
import { parseEffort, type Effort } from "../shared/effort.js";
import { hasRegistry, liveSessionPids, markTranscript, pidAlive, probeOf, readRegistry, registrySnapshot, sessionBySid, sessionOfPid, sessionOnPane, submittedSince, submittedEventSince, watchRegistry, type LiveSession, type TranscriptMark } from "./wezard-session.js";
import { waitForIdle, type IdleResult } from "./wait-idle.js";
import { manifestationOf, wizardStore } from "./wizard.js";
import { startSubagentWatch, type SubagentItem, type SubagentWatchHandle } from "./subagent-tail.js";
import { getDetail, knowsToolUse, recordTool, recordToolResult, recordMark, recordTurnStart, recordTurnQuery, recordTurnInject, recordTurnItem, recordTurnUsage, recordTurnClose, recordCloseOpenTurns, recordStatsLine, lastChannelOf, openTurnsOf, buildDetailUrl, buildChatUrl, publicBaseOf, roleUniq, markTurnTextFinal } from "./detail.js";
import type { Asker } from "../shared/detail-store.js";
import type { CtxCut, TurnFrom, TurnUsage } from "./detail.js";
import { errText } from "./last-response.js";
import { labelFor, tagOfKey, baseOfKey, stripSigil, displayName, createdAck, windowLabel, withTagHeader, withLinkedTagHeader, chatHead, headed, tagBadge, parseTagHeader, MAX_BODY_LINKS, isInternalKey } from "../shared/session-label.js";
import { splitMarkdown } from "../shared/md-chunk.js";
import { transportOfRoomId } from "../shared/room-kind.js";
import { readHookMode } from "../shared/hook-mode.js";
import { chatNameOf, listChatNames, peerAddress } from "./chat-name.js";
import { stripAnsi, paneIsBusy, lastRecordMs, codexTurnBusy, summarizeTail, lastAssistantText, lastReply, replyToPeer as replyToPeerIn, unwrapPasted, lastContextTokens, lastModel, lastUserTurn, talkRounds, openToolUses, turnClosed, renderDialog, type PeerInfo, type PeerReply } from "./peers.js";

// PATH augmentation: launchd / systemd start the daemon
// with a stripped PATH that often lacks nvm / homebrew, breaking spawn(claudeBin).

// Backend resolution is per-transcript, not global: `backendForPath` recovers
// which CLI wrote a jsonl from its projects root, so claude / claude-internal /
// codebuddy sessions can be mirrored side by side. `projectDirFor` re-encodes a
// cwd under that same backend's dialect (Claude: leading `-`, CodeBuddy: none)
// so pane-drift comparisons stay apples-to-apples.

// Pull the bound session's actual project cwd from its transcript head. Each
// jsonl line carries a `cwd` field; the encoded directory name is lossy (both
// `/` and `.` collapse to `-`) so it can't be reversed — reading the file is
// the only faithful path. Used as the middle tier in attach()'s cwd resolution
// so sessions attached without an explicit cwd (switch / restore) reflect their real project in /pwd, /clear, /new,
// instead of falling back to the global cfg.wrc.cwd.
const readCwdFromJsonl = (path: string): string => {
  try {
    if (!existsSync(path)) return "";
    const size = statSync(path).size;
    if (size === 0) return "";
    const fd = openSync(path, "r");
    const cap = Math.min(size, 64 * 1024);
    const buf = Buffer.alloc(cap);
    readSync(fd, buf, 0, cap, 0);
    closeSync(fd);
    for (const line of buf.toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const j = JSON.parse(line) as { cwd?: unknown };
        if (typeof j.cwd === "string" && j.cwd.trim()) return j.cwd.trim();
      } catch { /* partial / non-JSON line — skip */ }
    }
  } catch { /* unreadable — fall through */ }
  return "";
};

interface ResolvedSession {
  sessionId: string;
  jsonlPath: string;
}

// Every *.jsonl under `cwd`'s project dir, ranked newest-mtime first. A cwd can
// hold transcripts from more than one CLI (same project opened in claude and in
// codebuddy), so the default is the union across all active backends — that is
// what lets a fresh session be discovered regardless of which binary wrote it.
//
// `only` narrows to a single backend. Every path that RE-BINDS an existing
// attachment must pass it: healing a claude chat onto the codebuddy transcript
// that merely happens to be newer in the same directory would hand the chat to
// a session it can neither resume (`claude --resume` wouldn't find the sid) nor
// parse (wrong jsonl dialect). Only genuine discovery searches the union.
const rankedJsonlsForCwd = (
  cwd: string,
  only?: CliBackend,
  exclude?: Set<string>,
): Array<{ sessionId: string; jsonlPath: string; mtime: number }> =>
  projectDirsFor(expandHome(cwd))
    .filter(({ backend }) => !only || backend.name === only.name)
    .flatMap(({ backend, dir }) => {
      if (backend.name === "codex") return codexSessions(dir, expandHome(cwd)).filter((x) => !exclude?.has(x.sessionId)).map((x) => ({ ...x, mtime: statSync(x.jsonlPath).mtimeMs }));
      let names: string[];
      try { names = readdirSync(dir).filter((n) => n.endsWith(".jsonl")); } catch { return []; }
      return names.flatMap((n) => {
        const sid = n.replace(/\.jsonl$/, "");
        if (exclude?.has(sid)) return []; // already bound to another chat/peer — never steal it
        const p = join(dir, n);
        try { return [{ sessionId: sid, jsonlPath: p, mtime: statSync(p).mtimeMs }]; }
        catch { return []; }
      });
    })
    .sort((a, b) => b.mtime - a.mtime);

// Newest-mtime *.jsonl in the project dir(s) for `cwd`. A `/clear` (or a native
// `/new`) rotation always leaves a fresh jsonl here, so this is how the mirror
// re-finds the live session after a rotation it didn't itself record — used by
// resolveSession's auto-pick and by restoreFromStore's heal path.
const latestJsonlForCwd = (cwd: string, only?: CliBackend, exclude?: Set<string>): ResolvedSession | undefined => {
  const top = rankedJsonlsForCwd(cwd, only, exclude)[0];
  return top ? { sessionId: top.sessionId, jsonlPath: top.jsonlPath } : undefined;
};

// Locate a transcript by sessionId across every sibling project dir of every
// active backend. Claude Code's EnterWorktree/ExitWorktree relocate the SAME-sid
// jsonl between <cwd> and <cwd>/.claude/worktrees/<name> — each cwd encodes to
// its own project dir, so the path moves but the sid doesn't. It's a rename
// (byte prefix preserved), so a tail can follow it with a continuous offset.
// Newest-mtime wins if a stale sibling lingers.
const findJsonlBySid = (sid: string, only?: CliBackend): string | undefined => {
  const sidFile = `${sid}.jsonl`;
  return (only ? [only] : activeBackends())
    .flatMap((b) => {
      const root = expandHome(b.projectsDir);
      if (b.name === "codex") return codexSessions(root).filter((x) => x.sessionId === sid).map((x) => x.jsonlPath);
      try { return readdirSync(root).map((d) => join(root, d, sidFile)); } catch { return []; }
    })
    .flatMap((p) => { const st = statSync(p, { throwIfNoEntry: false }); return st ? [{ p, m: st.mtimeMs }] : []; })
    .sort((a, b) => b.m - a.m)[0]?.p;
};

// Backend-agnostic line adapter for the raw-jsonl predicates below. They were
// written against Claude's schema (type:"user", isMeta, string content) —
// codebuddy persists message/function_call records instead, so route every
// parsed line through the owning backend's adapter first (identity for claude).
const normalizeForPath = (path: string, raw: unknown): TranscriptLine | null =>
  backendForPath(path).normalizeTranscriptLine(raw) as TranscriptLine | null;

// /model、/effort、/login 的本地回执是 CLI 自己的操作痕迹, 不是聊天内容 —— 不镜像、
// 不进详情页。原文按后端/版本变 (见 shared/cli-local-status.ts), 判据在那里一处维护。

// Local-command noise on user lines: Claude marks the caveat / command-stdout
// records isMeta; codebuddy persists them as PLAIN user messages (no isMeta
// field at all). Predicates looking for the first REAL user line must skip
// both forms explicitly.
const isLocalCommandNoise = (content: unknown): boolean =>
  typeof content === "string" &&
  (content.includes('data-role="command-caveat"') || content.includes("<local-command-stdout>"));

// True if `path` holds at least one real (non-meta, non-sidechain) user line —
// i.e. it's a live session, not an empty just-touched jsonl. Bounded head read.
const jsonlHasUserLine = (path: string): boolean => {
  try {
    const size = statSync(path).size;
    const cap = Math.min(size, 256 * 1024);
    const fd = openSync(path, "r");
    const buf = Buffer.alloc(cap);
    readSync(fd, buf, 0, cap, 0);
    closeSync(fd);
    for (const line of buf.toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const j = normalizeForPath(path, JSON.parse(line));
        if (j?.type === "user" && !j.isMeta && !j.isSidechain) return true;
      } catch { /* partial line */ }
    }
  } catch { /* unreadable */ }
  return false;
};

// Search a jsonl's tail for a just-injected message fingerprint; return the
// byte offset of the START of the line containing it, or undefined. Used to
// rebind onto a same-dir fork that swallowed our inject (see armSilentForkRebind)
// — matching the exact text is what makes cross-session rebind safe when many
// sessions share one project dir. Bounded tail read (the inject is near EOF).
const findInjectOffset = (path: string, fp: string): number | undefined => {
  try {
    const size = statSync(path).size;
    const readLen = Math.min(size, 256 * 1024);
    const start = size - readLen;
    const fd = openSync(path, "r");
    const buf = Buffer.alloc(readLen);
    try { readSync(fd, buf, 0, readLen, start); } finally { closeSync(fd); }
    const chunk = buf.toString("utf8");
    const idx = chunk.lastIndexOf(fp);
    if (idx === -1) return undefined;
    const lineStart = chunk.lastIndexOf("\n", idx) + 1; // -1 → 0 (chunk head)
    return start + Buffer.byteLength(chunk.slice(0, lineStart), "utf8");
  } catch { return undefined; }
};

// Newest-mtime *.jsonl WITH user content in cwd's project dir(s), across all
// active backends. The content gate skips an empty just-touched file so we bind
// the real session. Reliable for worktree dirs (one session lives there);
// restore + the drift follower only consult it on cross-dir moves, where that
// assumption holds.
const liveSessionForCwd = (cwd: string, only?: CliBackend, exclude?: Set<string>): ResolvedSession | undefined => {
  for (const c of rankedJsonlsForCwd(cwd, only, exclude)) {
    if (jsonlHasUserLine(c.jsonlPath)) return { sessionId: c.sessionId, jsonlPath: c.jsonlPath };
  }
  return undefined;
};

const resolveSession = (cfg: Config, log: Logger): ResolvedSession | undefined => {
  const cwd = expandHome(cfg.wrc.cwd);
  const dirs = projectDirsFor(cwd).map(({ dir }) => dir).filter((d) => existsSync(d));
  if (dirs.length === 0) {
    log.error({ probed: projectDirsFor(cwd).map(({ dir }) => dir) }, "mirror: project dir not found (no CLI session ever ran in cwd?)");
    return undefined;
  }
  const pinned = cfg.wrc.mirror.sessionId.trim();
  if (pinned) {
    const p = dirs.map((d) => join(d, `${pinned}.jsonl`)).find((x) => existsSync(x));
    if (!p) {
      log.error({ pinned, dirs }, "mirror: pinned sessionId jsonl missing");
      return undefined;
    }
    return { sessionId: pinned, jsonlPath: p };
  }
  const top = latestJsonlForCwd(cwd);
  if (!top) {
    log.error({ dirs }, "mirror: no .jsonl in project dir");
    return undefined;
  }
  return top;
};

// ── Tail logic ────────────────────────────────────────────────────────
interface TailDeps {
  jsonlPath: string;
  log: Logger;
  /** 读到一条 `compact_boundary` (/compact 或自动压缩)。 */
  onCompact?: () => void;
  includeUser: boolean;
  includeTools: boolean;
  includeToolResults: boolean;
  toolResultMaxChars: number;
  toolUseInlineMaxChars: number;
  isOwnInject: (text: string) => boolean;
  /** True when this assistant text was already pushed early from a pane capture
   *  (pre-card preamble). CC flushes a tool-terminated turn to the jsonl only
   *  after the tool resolves, so the tail re-emits text we already mirrored;
   *  suppress that one echo. One-shot — a genuine later re-say still streams. */
  isOwnAssistantSend?: (text: string) => boolean;
  onItem: (item: RenderItem) => void;
  /** 每条 user / assistant 行 (已解析 + 后端归一化) 原样喂给统计日志 —— 只读, 不影响渲染。 */
  onStatsLine?: (line: unknown) => void;
  /** Build a click-to-detail URL for a tool_use id; returns "" when disabled
   *  (cfg.daemon.detailLinksInMirror=false) so the tail can skip wrapping the
   *  bubble in a markdown link. `principal` is the originating chat key, used
   *  as ww_uniq so all detail links from one chat share one WeCom window. */
  detailUrlFor: (toolUseId: string, principal?: string) => string;
  /** Originating session/target for the detail page header. */
  sessionId: string;
  target: string;
  /** Backend-specific jsonl normalizer. Converts a parsed line from the
   *  active CLI's transcript schema into the Claude Code TranscriptLine shape
   *  that renderLine consumes. Returns null to drop the line. Claude backends
   *  are identity; codebuddy maps message/function_call/function_call_result
   *  records into the nested message.content shape. */
  normalizeLine?: (raw: unknown) => NormalizedTranscriptLine | null;
  /** Override the initial read offset. Default: current EOF (or 0 if missing).
   *  Used by /clear migration to replay the freshly-rotated jsonl from start —
   *  the user line dedupes via isOwnInject, assistant lines stream normally. */
  startOffset?: number;
}

interface ContentBlock {
  type?: string;
  text?: string;
  // thinking block ({type:"thinking", thinking:"..."})
  thinking?: string;
  // tool_use
  id?: string;
  name?: string;
  input?: unknown;
  // tool_result
  tool_use_id?: string;
  content?: string | Array<{ type?: string; text?: string; tool_name?: string }>;
}

// TUI 给粘进来的图留的指代; 落盘文本里有它, 注入时记下的原文里没有。
const IMAGE_REF_RE = /\[Image #\d+\]\s*/g;

const hasImages = (c: readonly ContentBlock[]): boolean => c.some((b) => b?.type === "image");

interface TranscriptLine {
  type?: string;
  /** `type:"attachment"` 行的载荷 —— 这里只读 `queued_command` (一轮中途被吃进去的排队输入)。 */
  attachment?: { type?: string; prompt?: unknown };
  timestamp?: string;
  /** Present on `type:"system"` lines — e.g. "local_command" for slash-command
   *  invocation records. */
  subtype?: string;
  /** Top-level content for `type:"system"` lines (distinct from message.content
   *  used on user/assistant lines). Slash-command invocation lands here as
   *  `<command-name>/foo</command-name>...`. */
  content?: string;
  uuid?: string;
  /** Reasoning effort the CLI ran this assistant line at (top-level, not in
   *  `message`) — what the session is really on, ahead of anything recorded. */
  effort?: string;
  message?: {
    role?: string;
    content?: string | ContentBlock[];
    /** Anthropic Messages API stop_reason — present on assistant turns. We
     *  treat `end_turn` / `stop_sequence` / `max_tokens` as "turn truly done"
     *  signals to immediately finalize the live WeCom bubble (so it's
     *  quotable without waiting for the next inbound or the 6-min hard
     *  timeout). `tool_use` is NOT terminal — more turns will follow. */
    stop_reason?: string;
    /** Anthropic message id — used to dedupe usage accounting: one API response
     *  can be split into multiple assistant lines (e.g. thinking + tool_use),
     *  each carrying the same usage snapshot. Same id ⇒ same API call. */
    id?: string;
    /** Model name (e.g. "claude-4.7-opus") on assistant lines. Extracted into
     *  turn store so the detail page can display it as a muted chip. */
    model?: string;
    /** Per-API-call usage snapshot on assistant lines. Each assistant line has
     *  its own independent counts; a multi-tool turn spans several lines and
     *  needs field-level accumulation in the turn store. */
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
      service_tier?: string;
    };
  };
  isMeta?: boolean;
  isSidechain?: boolean;
  /** 见 NormalizedTranscriptLine.softTurnEnd —— 后端只能确认"这条消息写完了"。 */
  softTurnEnd?: boolean;
  awaitTurnEnd?: boolean;
  mid?: boolean;
}

// Target keys are `user:xxx[#tag]` / `chat:xxx[#tag]`. Strip the principal
// prefix AND the `#tag` suffix so WeCom's sendMessage receives just the bare
// chatid/userid. Tag survives only inside the daemon's byTarget/store keys.
const stripPrincipalPrefix = (s: string): string => {
  const i = s.indexOf(":");
  const rest = i >= 0 ? s.slice(i + 1) : s;
  const h = rest.indexOf("#");
  return h >= 0 ? rest.slice(0, h) : rest;
};

// ── 中立卡片 builder (纯函数, 无 IO): 产出 shared/transport.ts 的 Card, 渲染成企微 template_card / 微信编号菜单等
// 是传输适配器的事。字面与迁出前 MirrorBridge 闭包里的私有 builder 逐字一致 (tests/transport-wecom.test.ts 用真调用比对)。
// 截断: 这几张卡今天都不自己截断 (标题 / 副标题天然很短, 唯独 tool 详情卡的标题带 `🧙 .name` 徽标), 所以 builder 不截;
// 企微适配器的 RenderLimits 默认 titleMax=26 会截, 本文件自建的企微传输 (MIRROR_CARD_LIMITS) 放宽到不截以保持线上形态。

/** 「查看详情」按钮的 key 前缀: `TOOL_DETAIL|<turnId>`。 */
export const TOOL_DETAIL_PREFIX = "TOOL_DETAIL|";
/** 本文件自建的企微传输的卡片截断口径: 这几张卡今天都不截断 (见上)。 */
const MIRROR_CARD_LIMITS: Partial<RenderLimits> = { titleMax: Infinity, subtitleMax: Infinity, buttonMax: Infinity };

/** 本轮工具调用卡: 一个「查看详情」按钮 (点击只回 markdown, 不改卡)。badge = tagBadge(target) (可空)。 */
export const toolDetailCard = (turnId: string, toolCount: number, badge: string): Card => {
  const b = badge.trim();
  return {
    id: turnId,
    title: `${b ? `${b} · ` : ""}本轮工具调用`,
    subtitle: `共 ${toolCount} 次调用，点击查看详情`,
    buttons: [{ key: `${TOOL_DETAIL_PREFIX}${turnId}`, label: "查看详情", tone: "primary" }],
  };
};

/** Codex hook 信任审查卡 (单选 + 提交); status 是提交按钮上的状态文案。 */
export const hookReviewCard = (id: string, hookCount: number, status = "选择操作"): Card => ({
  id,
  from: { label: "Codex hook 信任审查" },
  title: `${hookCount} 个 Codex hooks 需要审查`,
  choice: {
    name: "action", multi: false,
    submit: { key: `codex-hook-review:${id}:submit`, label: status },
    options: [
      { id: "review", label: "查看 hooks" },
      { id: "trust", label: "精确授信并继续" },
      { id: "skip", label: "不授信并继续" },
    ],
  },
});

/** Codex hook 审查的「处理中」卡 (点击后原卡重置成它); status 是标题。 */
export const hookReviewProgressCard = (id: string, status: string): Card => ({
  id,
  from: { label: "Codex hook 信任审查" },
  title: status,
  choice: {
    name: "status", multi: false,
    submit: { key: `codex-hook-review:${id}:pending`, label: "处理中…" },
    options: [{ id: "pending", label: "请稍候" }],
  },
});

// Claude Code wraps slash-command invocations into the user message as
//   <command-message>name</command-message>
//   <command-name>/name</command-name>
//   <command-args>...</command-args>
// plus assorted <local-command-stdout>, <local-command-caveat>,
// <system-reminder> blocks. Rendering those raw to WeCom is pure noise.
//
// Strategy: extract /cmd + args into a single styled line; strip the rest.
// Returns "" when the message is purely meta — caller filters.
// Opening tag tolerates attributes: codebuddy emits e.g.
// `<system-reminder data-role="command-caveat">` (verified 100+ on disk) —
// a bare `<tag>` match lets the whole caveat leak into the WeCom bubble.
const SLASH_TAG_RE = /<command-name>([\s\S]*?)<\/command-name>/;
const SLASH_ARGS_RE = /<command-args>([\s\S]*?)<\/command-args>/;
const META_TAG_RE = /<(command-message|command-name|command-args|local-command-stdout|local-command-caveat|system-reminder|task-notification)(\s[^>]*)?>[\s\S]*?<\/\1>/g;
const TASK_NOTIF_RE = /<task-notification>([\s\S]*?)<\/task-notification>/;

// Claude Code's `/goal` installs a session-scoped Stop hook and injects this
// marker (type:"user", plain string content) telling the model to self-drive
// toward the condition. Crucially the model then NEVER emits a terminal
// stop_reason — every assistant line stays stop_reason:"tool_use" until the goal
// auto-clears — so `turn_end` (and thus brief-mode's closeBriefTurn / any
// per-turn flush) never fires, and the entire run goes silent on WeCom. Detect
// the marker on a stable English substring so the mirror can enter a
// progress-streaming mode for the goal's duration.
const GOAL_START_RE = /session-scoped Stop hook is now active with condition:\s*"?([^"\n]*)"?/;

// Pure: goal marker → goal_start item. The marker line ships as `type:"user",
// isMeta:true, content:string` (verified against real /goal transcripts), so
// detection MUST run before renderLine's isMeta gate — behind it the signal is
// dropped and the whole goal adaptation never engages.
const goalStartOf = (c: unknown): RenderItem | undefined => {
  if (typeof c !== "string") return undefined;
  const m = c.match(GOAL_START_RE);
  return m ? { kind: "goal_start", condition: (m[1] ?? "").trim() } : undefined;
};

// Background task completion notification (Claude Code emits these into the
// user channel when a backgrounded Bash/Agent task finishes). Render the
// summary + status as a single styled line; drop the noisy tool-use-id /
// output-file fields.
const renderTaskNotification = (block: string): string => {
  const summary = block.match(/<summary>([\s\S]*?)<\/summary>/)?.[1]?.trim() ?? "";
  const status = block.match(/<status>([\s\S]*?)<\/status>/)?.[1]?.trim() ?? "";
  const icon = status === "completed" ? "✅" : status === "failed" || status === "error" ? "❌" : "🏁";
  return `${icon} ${summary || `后台任务 ${status || "完成"}`}`;
};

const cleanUserText = (wrapped: string): string => {
  // 多行注入落盘时被 CLI 包了一层 `<pasted_content>` (见 peers.unwrapPasted) —— 先剥,
  // 否则回显去重对不上, 我们自己注入的那一行会被认成「人在 CLI 里敲的」, 整轮回复
  // 因此被 出处门 挡在群外 (公开的 chat_ask / 定时任务的多行提示全中)。
  const raw = unwrapPasted(wrapped);
  const nameMatch = raw.match(SLASH_TAG_RE);
  const slashCmd = nameMatch?.[1]?.trim() ?? "";
  const argsMatch = raw.match(SLASH_ARGS_RE);
  const slashArgs = argsMatch?.[1]?.trim() ?? "";
  const stripped = raw.replace(META_TAG_RE, "").trim();
  if (slashCmd) {
    const head = `\`${slashCmd}${slashArgs ? ` ${slashArgs}` : ""}\``;
    return stripped ? `${head}\n${stripped}` : head;
  }
  return stripped;
};


// 后台子agent 完成通知的无标签形态 —— codebuddy 平台在子agent 跑完后注入
// `[Framework Auto-Notification] <agent> completed` 的纯文本 user 行 (不套
// <task-notification>)。只认"整条消息以它开头", 免得把正文里提到它的消息吞掉。
const AGENT_NOTICE_RE = /^\s*(\[(?:Framework )?Auto-Notification\][^\n]*)/;

// Agent/Task 派发是不是后台的。后台派发的 result 是 spawn 句柄 (300ms 就回),
// 不代表子agent 结束 —— in-flight 记账必须按这个标志分流。
const isBackgroundAgentCall = (input: unknown): boolean => {
  const i = input as Record<string, unknown> | undefined;
  return i?.run_in_background === true || i?.runInBackground === true;
};

// 派发的可辨识名 —— 完成通知里没有 callId, 只有 agent 名/描述, 用它对账。
const agentCallLabel = (input: unknown): string => {
  const i = input as { name?: unknown; subagent_type?: unknown; description?: unknown } | undefined;
  const v = [i?.name, i?.subagent_type, i?.description].find((x) => typeof x === "string" && x.trim());
  return typeof v === "string" ? v.trim() : "";
};

// 4-gram Jaccard。中文按字符切窗即可, 无需分词; 只服务一个判断: 这两份终稿是不是
// 同一份答案 (平台把"子agent 完成"展开成结果 + 通知两条注入时, 模型会被唤醒两次,
// 各写一遍内容几乎相同的终稿 —— 逐字相等的比较拦不住)。
const shinglesOf = (s: string): Set<string> => {
  const t = s.replace(/\s+/g, "");
  const out = new Set<string>();
  for (let i = 0; i + 4 <= t.length; i += 1) out.add(t.slice(i, i + 4));
  return out;
};

const textSimilarity = (x: string, y: string): number => {
  const a = shinglesOf(x);
  const b = shinglesOf(y);
  if (a.size === 0 || b.size === 0) return x.replace(/\s+/g, "") === y.replace(/\s+/g, "") ? 1 : 0;
  const ratio = a.size / b.size;
  if (ratio > 2 || ratio < 0.5) return 0; // 长度差一倍以上不可能是同一份答案
  const inter = [...a].reduce((n, g) => (b.has(g) ? n + 1 : n), 0);
  return inter / (a.size + b.size - inter);
};

const renderToolInput = (input: unknown): string => {
  try {
    const json = JSON.stringify(input ?? {}, null, 0);
    return truncateWithCount(json, 600);
  } catch {
    return "{}";
  }
};

const extractToolResultText = (block: ContentBlock): string => {
  const c = block.content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c
    .map((b) => (typeof b?.text === "string" ? b.text : b?.tool_name ? `→ ${b.tool_name}` : ""))
    .filter(Boolean)
    .join("\n");
};

// detail 页用的存储上限 — 远大于聊天气泡的 toolResultMaxChars(默认 400),
// 确保点开"详情"能看到工具调用的完整 result, 不再受气泡截断的影响。
const DETAIL_RESULT_MAX = 64 * 1024;

// Tagged render output: items append in-order into the live replyStream. Tool
// items render as plain body lines; the full input/result is carried out
// of band on the item so the caller can register them for click-to-detail.
type RenderItem =
  | { kind: "text"; body: string; final?: boolean }
  // 只驱动 brief 气泡的 CoT 进度行 —— 正文/standalone/detail 所有通道都不收它。
  | { kind: "thinking"; body: string }
  // CLI-side user line (not a WeCom inject). Marks a turn boundary that did
  // NOT originate from the still-open WeCom liveStream — onItem uses this to
  // finalize the prior bubble so the new conversation gets its own bubble.
  // `quiet` = includeUser 关 (默认): 这一条只当边界信号用 (销前台派发的账 /
  // 推进 query 轮次), 不渲染。边界语义不能挂在一个显示开关上 ——
  // 以前 includeUser=false 时整条 user 行在 renderLine 就被丢掉, 于是"对话边界清账"
  // 那段在默认配置下是死代码。
  // `ts` = 这一行落盘的时刻 (CLI 真正开始处理这句话的那一刻), 读不出就没有。
  | { kind: "user_text"; body: string; quiet?: boolean; ts?: number; eventId?: string }
  // 我们自己注入的那一行真正落盘的样子 (带图时 TUI 会插进 `[Image #N]`)。onItem 拿它
  // 覆盖这一轮的问话 —— 详情页该给的是 session 真正收到的那句, 不是注入前的原文。
  // `said` = 去掉占位符与信封后的那句话, 用来确认它确实是这一轮的问话。
  | { kind: "user_query"; body: string; said: string; ts?: number; eventId?: string }
  // 一轮跑着时被 CLI 吃进去的排队输入 (`attachment.queued_command`, 不写 user 行): 插话。
  // `said` 同 user_query (去信封后的那句), `ts` = 那一行的时刻。
  | { kind: "user_inject"; said: string; ts: number; eventId?: string }
  // Claude Code's /goal command was activated (session-scoped Stop hook marker
  // detected in the transcript). Carries the goal condition. onItem switches the
  // attachment into goal-progress mode — see handleGoalItem. Emitted regardless
  // of includeUser, because a goal run never emits a terminal stop_reason and
  // brief-mode's turn_end-gated flush would otherwise swallow the whole run.
  | { kind: "goal_start"; condition: string }
  // Skill stdout (e.g. /model). Always emitted as a standalone bubble — bypasses
  // deferred-state filtering so the user sees /model output even when no
  // assistant turn is active. `quiet` 例外: subagent/后台任务完成通知 —— 主 agent
  // 随后自己会把结论说进本轮答复里, 单独再推一条只是重复噪声。只记进 turn/detail,
  // 不发气泡。
  // `agentDone` = 这条其实是"某个后台派发跑完了"的平台通知原文 (<task-notification>
  // 或无标签的 `[Framework Auto-Notification] …`)。后台 Agent 的 function_call_result
  // 只是 spawn 句柄, 真正的结束信号就是它 —— onItem 拿它给 openAgents 销账。
  | { kind: "skill_output"; body: string; quiet?: boolean; agentDone?: string }
  | {
      kind: "tool_use";
      body: string;
      // calls.length === 1 是普通工具调用; > 1 是同一 assistant 行里连续相同
      // tool name 的批量调用 (e.g. 并行 3 个 Bash) 聚合后的结果。
      calls: Array<{ toolUseId: string; name: string; input: unknown }>;
    }
  | { kind: "tool_result"; body: string; toolUseId: string; full: string }
  // Assistant turn ended. Emitted AFTER any text/tool_use items from the same
  // line so onItem can finalize the bubble once the content has been appended.
  // Pure signal — no body to render.
  //   • 硬信号 (soft 缺省): stop_reason==="end_turn" 的终态行, 或 system/turn_duration。
  //   • soft:true: 后端只能说"这条消息写完了" (codebuddy), 需静默期确认才作数。
  | { kind: "turn_end"; soft?: boolean }
  // Per-assistant-line usage snapshot (model + token counts). Consumed only in
  // brief mode where it's fed into the turn store for aggregate chip display.
  // Non-brief onItem drops it silently — no bubble, no stream side effect.
  | { kind: "turn_usage"; model?: string; effort?: string; messageId?: string; usage?: TurnUsage };

const oneLineSummary = (s: string, max = 40): string => {
  const flat = s.replace(/\s+/g, " ").trim();
  return truncateWithCount(flat, max);
};

// WeCom's markdown sanitizer strips HTML-like `<...>` runs even inside inline
// code spans — so a Bash command containing `<<'EOF'` (heredoc), `<file>`,
// `<noreply@x>` etc. silently swallows the rest of the line plus the closing
// backtick, eating subsequent items. A literal backtick inside `compact` also
// closes the surrounding inline-code prematurely; `[`/`]` break the
// enclosing `[text](url)` link by re-anchoring the text span.
// Replace with full-width / similar glyphs: visually close, harmless to the
// renderer. Applied to the user-controlled part only — surrounding markdown
// structure (the wrapping ``…``, `[…](…)` and `> ↩ ` prefix) stays literal.
const safeForMarkdown = (s: string): string =>
  s
    .replace(/`/g, "ʼ")
    .replace(/</g, "＜")
    .replace(/>/g, "＞")
    .replace(/\[/g, "［")
    .replace(/\]/g, "］")
    // \( \) is LaTeX inline-math in WeCom desktop renderer → contents render
    // italic and the link span breaks. Keep the backslash for fidelity, swap
    // to full-width parens so the math tokenizer no longer recognizes it.
    // (\[ \] is already neutralized above by the [/] replacement.)
    .replace(/\\\(/g, "\\（")
    .replace(/\\\)/g, "\\）");

const renderToolInputCompact = (input: unknown, max: number): string => {
  // Heuristic: prefer command/file_path/pattern-like keys for the inline summary.
  if (input && typeof input === "object") {
    const o = input as Record<string, unknown>;
    const pick = o.command ?? o.file_path ?? o.path ?? o.pattern ?? o.url ?? o.query ?? o.prompt;
    if (typeof pick === "string") return oneLineSummary(pick, max);
  }
  return oneLineSummary(renderToolInput(input), max);
};

// 渲染一组同名 tool_use:
//   • 单次  → `🔧 [Name compact](url)`            (与原行为一致)
//   • 多次  → 聚合为一个 markdown 块:
//       🔧 Name × N
//       [• compact1](url1)
//       [• compact2](url2)
// 多次的每条仍是独立 link, 各自指向自己的 detail URL。
const renderToolUseGroupBody = (
  calls: Array<{ toolUseId: string; name: string; input: unknown }>,
  deps: TailDeps,
): string => {
  const renderOne = (c: { toolUseId: string; input: unknown }): { compact: string; url: string } => ({
    compact: safeForMarkdown(renderToolInputCompact(c.input, deps.toolUseInlineMaxChars)),
    url: deps.detailUrlFor(c.toolUseId, deps.target),
  });
  if (calls.length === 1) {
    const c = calls[0]!;
    const { compact, url } = renderOne(c);
    return url ? `🔧 [${c.name} ${compact}](${url})` : `🔧 ${c.name} ${compact}`;
  }
  const header = `🔧 ${calls[0]!.name} × ${calls.length}`;
  const lines = calls.map((c) => {
    const { compact, url } = renderOne(c);
    return url ? `[• ${compact}](${url})` : `• ${compact}`;
  });
  return [header, ...lines].join("\n");
};



// 从尾往前, 逐个产出含 needle 的整行 —— 只切命中的那几行, 不把整份 transcript 拆成数组。
function* linesWithFromEnd(text: string, needle: string): Generator<string> {
  let at = text.lastIndexOf(needle);
  while (at >= 0) {
    const s = text.lastIndexOf("\n", at) + 1;
    const e = text.indexOf("\n", at);
    yield text.slice(s, e < 0 ? undefined : e);
    at = s > 0 ? text.lastIndexOf(needle, s - 1) : -1;
  }
}

type ToolCall = { toolUseId: string; name: string; input: unknown };

// tail 漏看了某次 tool_use (daemon 停机窗口里落盘的行 —— 恢复后的 tail 从 EOF 起读;
// 一个挂了几小时的审批最常撞上), 结果却到了: 回 transcript 按 id 把调用本身捞回来。
const recoverToolUse = (toolUseId: string, deps: TailDeps): ToolCall | undefined => {
  let text: string;
  try { text = readFileSync(deps.jsonlPath, "utf8"); } catch { return undefined; }
  for (const raw of linesWithFromEnd(text, toolUseId)) {
    let line: TranscriptLine | null;
    try { line = JSON.parse(raw) as TranscriptLine; } catch { continue; }
    if (deps.normalizeLine) line = deps.normalizeLine(line) as TranscriptLine | null;
    const blocks = line?.type === "assistant" ? line.message?.content : undefined;
    const b = Array.isArray(blocks) ? blocks.find((x) => x?.type === "tool_use" && x.id === toolUseId) : undefined;
    if (b) return { toolUseId, name: b.name ?? "tool", input: b.input };
  }
  return undefined;
};

const lineTs = (line: TranscriptLine): number | undefined => {
  const ts = Date.parse(line.timestamp ?? "");
  return Number.isNaN(ts) ? undefined : ts;
};

// 统计只读旁路: 解析 + 后端归一化后把行交给 onStatsLine; 任何一步出错都不许碰渲染。
const feedStats = (raw: string, deps: TailDeps): void => {
  try {
    const parsed: unknown = JSON.parse(raw);
    const line = deps.normalizeLine ? deps.normalizeLine(parsed) : parsed;
    if (line) deps.onStatsLine?.(line);
  } catch { /* 坏行: renderLine 自己会丢 */ }
};

// Render one transcript line into tagged items. Caller decides batching.
const renderLine = (raw: string, deps: TailDeps): RenderItem[] => {
  let line: TranscriptLine;
  try {
    line = JSON.parse(raw) as TranscriptLine;
  } catch {
    return [];
  }
  // Phase 3: normalize backend-specific jsonl (codebuddy splits tool_use /
  // tool_result into independent top-level records; Claude is identity). Done
  // AFTER JSON.parse so the adapter works on structured data, BEFORE the
  // isMeta/isSidechain gates so backend-mapped fields flow through.
  if (deps.normalizeLine) {
    const normalized = deps.normalizeLine(line);
    if (!normalized) return [];
    line = normalized as TranscriptLine;
  }
  if (line.isSidechain) return [];
  if (line.isMeta) {
    // isMeta 行整体丢弃, 唯一例外是 /goal 的激活 marker (isMeta:true 的 user
    // 行) — 它是 goal 模式的进入信号, 吞掉它 = 整个 goal run 在 WeCom 静默。
    const goal = line.type === "user" ? goalStartOf(line.message?.content) : undefined;
    return goal ? [goal] : [];
  }

  // 插话: 正在跑的这一轮中途吃进去的那句, CLI 只落这一行 attachment, 没有 user 行 ——
  // 不报到的话, 它的印章没人认领, 这句话在详情里就不存在。
  if (line.type === "attachment" && line.attachment?.type === "queued_command" && typeof line.attachment.prompt === "string") {
    const said = cleanUserText(line.attachment.prompt);
    const ts = Date.parse(line.timestamp ?? "");
    return said ? [{ kind: "user_inject", said, eventId: parseEnvelope(line.attachment.prompt)?.eventId, ts: Number.isNaN(ts) ? Date.now() : ts }] : [];
  }

  const out: RenderItem[] = [];

  if (line.type === "user") {
    const c = line.message?.content;
    if (typeof c === "string") {
      // Skill/system feedback (e.g. `/model`'s "Set model to …", background
      // task completions) is emitted REGARDLESS of includeUser — it's system
      // output, not the user's own chatter, so the includeUser=false default
      // (which suppresses echoing user lines) must not swallow it.
      // Match against raw content BEFORE cleanUserText strips the tag.
      const stdoutMatch = c.match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/);
      if (stdoutMatch && stdoutMatch[1]) {
        const skillOutput = stdoutMatch[1].replace(/\[[0-9;]*m/g, "").trim();
        if (isCliStateReceipt(skillOutput)) return out;
        if (skillOutput) {
          out.push({ kind: "skill_output", body: `⚙️ ${skillOutput}` });
        }
        return out;
      }

      // Background task completion — strip the raw tag soup and render
      // a single styled line. quiet: 这是 subagent 的回执, 不单独推给聊天。
      const taskMatch = c.match(TASK_NOTIF_RE);
      if (taskMatch && taskMatch[1]) {
        out.push({ kind: "skill_output", body: renderTaskNotification(taskMatch[1]), quiet: true, agentDone: taskMatch[1] });
        return out;
      }

      // 同一语义的无标签形态 (codebuddy 平台注入)。必须绕开下面的 includeUser 门 ——
      // 它是后台派发唯一的结束信号, 被丢掉 openAgents 就永远等不到销账。
      const notice = c.match(AGENT_NOTICE_RE)?.[1];
      if (notice) {
        out.push({ kind: "skill_output", body: `🏁 ${notice.trim()}`, quiet: true, agentDone: notice });
        return out;
      }

      // /goal activation — non-isMeta 形态兜底 (marker 格式漂移防御), emit
      // REGARDLESS of includeUser; isMeta 形态已在上方 isMeta 门截获。
      const goal = goalStartOf(c);
      if (goal) return [goal];

      const text = cleanUserText(c);
      if (!text) return []; // pure slash-command meta / stdout — drop
      // 自己注入的那一行不回显, 但要报个到: 它的印章 (谁说的、回复去哪) 在这一刻认领。
      // 注入事件 id 从信封 `msg` 读取; 无信封输入由 carriesMsg 单独识别。
      const eventId = parseEnvelope(c)?.eventId;
      if (eventId || deps.isOwnInject(text)) return [{ kind: "user_query", eventId, body: unwrapPasted(c).trim(), said: text, ts: lineTs(line) }];
      const quoted = text.split("\n").map((l) => `> ${l}`).join("\n");
      // includeUser 只决定"渲不渲染", 不决定"算不算边界" —— quiet 的这一条照样发出,
      // onItem 消费完边界语义后自己丢掉。
      out.push({ kind: "user_text", body: quoted, quiet: !deps.includeUser, ts: lineTs(line) });
    } else if (Array.isArray(c) && hasImages(c) && !c.some((b) => b?.type === "tool_result")) {
      // 带图的一句话: [text "[Image #1]…", image, …]。去掉占位符才与注入时记下的原文同形,
      // 回显去重对得上; 记进详情页的则是带占位符的原样文本, 图本身不画。
      const raw = c.filter((b) => b?.type === "text").map((b) => b.text ?? "").join("\n");
      const text = cleanUserText(raw.replace(IMAGE_REF_RE, ""));
      if (text && !parseEnvelope(raw)?.eventId && !deps.isOwnInject(text)) {
        out.push({ kind: "user_text", body: cleanUserText(raw).split("\n").map((l) => `> ${l}`).join("\n"), quiet: !deps.includeUser, ts: lineTs(line) });
      } else {
        out.push({ kind: "user_query", eventId: parseEnvelope(raw)?.eventId, body: unwrapPasted(raw).trim(), said: text, ts: lineTs(line) });
      }
    } else if (Array.isArray(c)) {
      for (const b of c) {
        if (b?.type !== "tool_result") continue;
        const raw = extractToolResultText(b);
        if (!raw) continue;
        const toolUseId = b.tool_use_id ?? "";
        const full = truncateWithCount(raw, DETAIL_RESULT_MAX);
        // 孤儿 result: 先补发它的调用, 下游 (turn store / 气泡) 就和 tail 当场看到时一样配对。
        const lost = toolUseId && deps.includeTools && !knowsToolUse(toolUseId) ? recoverToolUse(toolUseId, deps) : undefined;
        if (lost) {
          recordTool({ id: lost.toolUseId, toolName: lost.name, toolInput: lost.input, sessionId: deps.sessionId, target: deps.target });
          out.push({ kind: "tool_use", calls: [lost], body: renderToolUseGroupBody([lost], deps) });
        }
        // 始终把完整 result 落 detail 库 + 作为 tool_result item 发出 — 与
        // includeToolResults(气泡推送开关)彻底解耦: 关掉气泡时 detail 页与 brief
        // turn 页(handleBriefItem 消费本 item 写 turn store)都仍要看到 result。
        // 气泡推送的 gate 挪到非-brief 消费端 (onItem), 见下方 includeToolResults 判断。
        if (toolUseId) recordToolResult(toolUseId, full);
        const compact = safeForMarkdown(oneLineSummary(full, 40));
        const url = deps.detailUrlFor(toolUseId, deps.target);
        out.push({
          kind: "tool_result",
          toolUseId,
          full,
          body: url ? `[↩ ${compact}](${url})` : `↩ ${compact}`,
        });
      }
    }
    return out;
  }

  if (line.type === "assistant") {
    const blocks = line.message?.content;
    if (!Array.isArray(blocks)) return [];
    // Mark text items emitted from a terminal-stop_reason line as `final`.
    // Per Anthropic protocol, an `end_turn` line contains only text blocks
    // (tool_use → stop_reason="tool_use"),
    // so these texts ARE the agent's final answer for the turn. Downstream uses
    // `final` to decide bubble splits — mid-turn text appends; only final text
    // after tools peels out into its own standalone (preview = real answer).
    // 只认 end_turn。另两个终态在 CC 落盘语义里都不是"这一轮说完了":
    //   • stop_sequence —— 实测 152 次里 ~150 次是 CC 合成的错误/限额行
    //     ("API Error: …" / "You've hit your session limit" / "No response
    //     requested."), 其中可重试的那种 (stalled mid-stream / ECONNRESET) CC 会
    //     自动续跑同一轮, 在它上面收口 = turn 中途断掉。真正终止的那些后面必跟
    //     system/turn_duration, 由下方权威信号兜住, 不会漏收。
    //   • max_tokens —— 语义是"消息被截断", CC 继续同一轮; 全量 transcript 0 命中。
    const sr = line.message?.stop_reason;
    const isFinal = sr === "end_turn";
    // final 是三态: true=终句, false=已知的中途输出, undefined=后端说不清 (软收口)。
    // 软后端不能填 false —— 那会让每句叙述都被当成中途输出标记上 briefHadTool, 一句
    // 话答完的 turn 也要被当成"有工具"处理。
    const textFinal = isFinal ? true : line.softTurnEnd ? undefined : false;
    let pending: Array<{ toolUseId: string; name: string; input: unknown }> = [];
    const flushPending = (): void => {
      if (pending.length === 0) return;
      const calls = pending;
      pending = [];
      // 每个 tool_use 都要单独 recordTool, 这样点击-查看-详情可以按 id 命中。
      for (const c of calls) {
        if (c.toolUseId) {
          recordTool({
            id: c.toolUseId,
            toolName: c.name,
            toolInput: c.input,
            sessionId: deps.sessionId,
            target: deps.target,
          });
        }
      }
      out.push({
        kind: "tool_use",
        calls,
        body: renderToolUseGroupBody(calls, deps),
      });
    };
    for (const b of blocks) {
      if (b?.type === "text" && typeof b.text === "string") {
        flushPending();
        const t = b.text.trim();
        // CLI 自己的自动重试提示不是模型发言: 重试成功时它是噪声, 失败时 CLI 会再写一句真失败。
        if (t && !isCliRetryNotice(t) && !deps.isOwnAssistantSend?.(t)) out.push({ kind: "text", body: t, final: textFinal });
      } else if (b?.type === "tool_use" && deps.includeTools) {
        const name = b.name ?? "tool";
        const toolUseId = b.id ?? "";
        // 同名扩展当前 group; 不同名先 flush 再起新组。
        if (pending.length > 0 && pending[0]!.name !== name) flushPending();
        pending.push({ toolUseId, name, input: b.input });
      } else if (b?.type === "thinking" && typeof b.thinking === "string") {
        // codebuddy 的 reasoning 记录已被 normalizeLine 归一成这个形状。
        // 只作为 CoT 进度源发出: onItem 里它唯一的下游是 brief 进度行, 不进正文。
        const thought = b.thinking.trim();
        if (thought) out.push({ kind: "thinking", body: thought });
      }
    }
    flushPending();
    // Emit per-line usage snapshot BEFORE turn_end so brief store gets the last
    // increment before the turn closes. Non-brief onItem drops it silently.
    const u = line.message?.usage;
    if (u) {
      const model = typeof line.message?.model === "string" ? line.message.model : undefined;
      const effort = typeof line.effort === "string" && line.effort ? line.effort : undefined;
      const messageId = typeof line.message?.id === "string" ? line.message.id : undefined;
      const rawIn = u.input_tokens ?? 0;
      const cr = u.cache_read_input_tokens ?? 0;
      const cw = u.cache_creation_input_tokens ?? 0;
      // 网关把 input_tokens 报成 cr+cw+fresh 的总和 (claude-4.7-opus, deepseek-v4-flash),
      // 而 Anthropic 官方 input_tokens 只含 fresh (与 cache_creation/cache_read disjoint)。
      // 判据用数据本身: input_tokens 是否已覆盖两个 cache 档 —— 覆盖即网关口径, 反推 fresh;
      // 否则按原生口径 (input 即 fresh) 原样保留。不按模型名风格猜, deepseek 无点号版本。
      const isTotalized = rawIn >= cr + cw;
      const input = isTotalized ? rawIn - cr - cw : rawIn;
      out.push({
        kind: "turn_usage",
        model,
        effort,
        messageId,
        usage: {
          input,
          output: u.output_tokens ?? 0,
          cacheRead: cr,
          cacheWrite: cw,
          serviceTier: u.service_tier,
          calls: 1,
        },
      });
    }
    // Codex turn_context reports the real tier before any token usage.
    // Forward metadata without inventing an API call or resetting context counts.
    if (!u && (line.message?.model || line.effort)) {
      out.push({ kind: "turn_usage", model: line.message?.model, effort: line.effort });
    }
    // Terminal stop_reason → emit turn_end so onItem closes the live bubble.
    // `tool_use` is intentionally excluded — more turns will follow once the
    // tool result lands; finalizing now would split a single logical reply.
    //
    // 但 stop_reason 是 **消息级** 字段, 而 CC 把同一个 message.id 拆成多行落盘
    // (thinking / text / tool_use 各占一行), 每行都原样带着这个 stop_reason ——
    // 终态消息的 thinking 行先落盘, 就已经是 end_turn 了。在它上面收口 = turn 提前
    // 结束: 紧随其后的真正答案(text 行)落在已关闭的 turn 之外, 只能走 standalone,
    // 且此后整轮的 tool/text 全部退化成散装气泡。终态消息里必然有 text 块 (含
    // tool_use 的消息 stop_reason 恒为 "tool_use"), 且实测终态消息从不拆出第二个
    // text 行 —— 所以"本行带 text 块"精确等价于"本消息的最后一行"。
    if (isFinal && !line.awaitTurnEnd && blocks.some((b) => b?.type === "text")) out.push({ kind: "turn_end" });
    // 软收口 (codebuddy): 这条消息写完了, 但说不出后面还有没有 function_call。
    else if (line.softTurnEnd) out.push({ kind: "turn_end", soft: true });
    return out;
  }

  // CC (≥2.1.198) 在一轮真正跑完后写一行 `system/turn_duration` —— 权威收口信号。
  // 补上 stop_reason 路径覆盖不到的场景: 被 esc 打断的 turn 只剩 thinking 行, 永远
  // 没有终态 text 行, 否则 brief turn 会一直挂到 hardTimer。与 stop_reason 收口重复
  // 时无害 —— closeBriefTurn / finalizeStream 都是幂等的。goal 模式下 Stop hook 拦住
  // 了收尾, CC 不写这一行, 所以不会把自主执行提前踢出 goal 模式。
  if (line.type === "system" && line.subtype === "turn_duration") return [{ kind: "turn_end" }];

  // Slash-command records for TUI-only commands land here as `type:"system"`,
  // `subtype:"local_command"` — the invocation itself and, if present, a
  // sibling `<local-command-stdout>` line carrying the rendered panel.
  //   • /context (2.1.139+): dumps the full panel as ANSI-decorated text.
  //   • /model on Claude Code 2.1.139 still lands under `type:"user"`, so this
  //     branch is currently /context-focused; other future TUI-only commands
  //     that follow the same shape will fall through the same anchoring.
  if (line.type === "system" && line.subtype === "local_command" && typeof line.content === "string") {
    const stdout = line.content.match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/)?.[1] ?? "";
    if (!stdout.trim()) return []; // pure invocation record or empty stdout
    const cleaned = stripAnsi(stdout);
    // 同一种回执也走这条记录 (别的 CLI 版本把 /model 落在 system/local_command 下)。
    if (isCliStateReceipt(cleaned)) return [];
    const anchored = anchorSkillOutput(cleaned);
    if (!anchored) return [];
    // Fenced code block so WeCom renders the aligned /context panel monospaced
    // (the bar-chart columns only line up in a fixed-width bubble).
    return [{ kind: "skill_output", body: "⚙️\n```\n" + anchored + "\n```" }];
  }

  return [];
};

// Block-wise packing (shared/md-chunk): never cuts mid-line, and never cuts a
// fenced block or table in a way that breaks rendering — see splitMarkdown.
// Room reserved in every chunk for the signed `🧙 name` / `2/5` header line and
// the chat-detail links linkTags hangs on it and on up to MAX_BODY_LINKS body
// mentions — each `(url)` runs ~200-250 bytes. 头里最多两条: 自己的, 以及公开 peer 轮
// 的 `→ 🧙 对方`。v3 起头从 `.name` 换成 `🧙 name` (每条约 +13 字节, ZWJ 序列 12
// 字节 + 空格), 预算加 64 字帖余量; md-chunk 按行块切, 不会把序列切成两半。
const TAG_HEADER_BUDGET = 256 * (2 + MAX_BODY_LINKS) + 64;

interface TailHandle {
  stop: () => void;
  /** Synchronously pull and emit any newly-appended jsonl lines. fs.watch
   *  usually fires fast enough but the approval card path needs a hard barrier
   *  before sending: callers can force the tail to catch up so any pending
   *  assistant text is queued onto the mirror's outbound paths first. */
  drain: () => void;
  /** 主 jsonl 当前的实时路径 (worktree 迁移后随之变化)。subagent watch 用它
   *  定位 `<projectDir>/<sid>/subagents/` 目录。 */
  livePath: () => string | undefined;
}

export const startMirrorTail = (deps: TailDeps): TailHandle => {
  const { log } = deps;

  // Codex records model/effort separately from per-response usage. Keep that
  // context local to this tail (never share it between sessions/normalizers).
  if (backendForPath(deps.jsonlPath).name === "codex" && deps.normalizeLine) {
    const normalize = deps.normalizeLine;
    let model = deps.startOffset === 0 ? "" : lastModel(deps.jsonlPath);
    let effort: string | undefined;
    deps = { ...deps, normalizeLine: (raw) => {
      const line = normalize(raw);
      if (line?.message?.model) { model = line.message.model; effort = line.effort; }
      return line?.message?.usage
        ? { ...line, effort, message: { ...line.message, model } }
        : line;
    } };
  }

  // A single logical tail follows ONE sessionId whose transcript file may move
  // between sibling project dirs — Claude Code's EnterWorktree/ExitWorktree
  // rename <sid>.jsonl into/out of <cwd>/.claude/worktrees/<name>, each cwd
  // encoding to its own project dir. We keep a candidate path list (seeded with
  // the attach-time path, grown lazily by sid on first miss) and ONE shared
  // offset. Because the move is a rename (byte prefix preserved), the offset
  // stays continuous across enter→work→exit: no re-dump, no missed lines, and
  // switching back to the original path just resumes on the same offset.
  // The sid search is scoped to the backend owning this transcript — a sid from
  // another CLI is never ours, however recently it was written.
  const candidates: string[] = [deps.jsonlPath];

  // Newest-mtime candidate that currently exists (the move can briefly leave a
  // stale sibling behind under copy-then-delete semantics; the destination wins).
  const existing = (): string | undefined =>
    candidates
      .flatMap((p) => { const st = statSync(p, { throwIfNoEntry: false }); return st ? [{ p, m: st.mtimeMs }] : []; })
      .sort((a, b) => b.m - a.m)[0]?.p;

  // Live path: a known candidate if one exists; else the file relocated — find
  // it by sid and cache so subsequent round-trips are a pure stat pick (no rescan).
  // Sid 重搜退避 (2026-11-27): 整体 miss 时每秒全目录重扫 (readdir + stat × 项目目录数)
  // 曾是 daemon CPU 的大头 —— 退避到 SID_RESEARCH_BACKOFF_MS 一次。候选路径的 stat 照旧
  // 每秒 (drain 直调 existing), 文件回原路径 1s 内即发现; 搬去别的目录本发生在文件存在
  // 期间, 只是重定位的发现最多晚一个退避窗, 行不丢 (offset 连续)。
  const SID_RESEARCH_BACKOFF_MS = 30_000;
  let lastSidResearchAt = 0;
  const resolveLive = (): string | undefined => {
    const known = existing();
    if (known) return known;
    if (Date.now() - lastSidResearchAt < SID_RESEARCH_BACKOFF_MS) return undefined;
    lastSidResearchAt = Date.now();
    const found = findJsonlBySid(deps.sessionId, backendForPath(deps.jsonlPath));
    if (found && !candidates.includes(found)) candidates.push(found);
    return existing();
  };

  // Start at EOF — don't re-emit history. File may not exist yet (auto-spawn
  // path: claude doesn't create the jsonl until it processes the first input);
  // start at 0 in that case so we capture everything once it appears.
  // Caller-provided startOffset wins (used by /clear migration to replay the
  // already-written user line + any early assistant lines from offset 0).
  let offset = deps.startOffset !== undefined
    ? deps.startOffset
    : (() => { const p = resolveLive(); return p ? statSync(p).size : 0; })();
  let buffer = "";
  let stopped = false;

  // fs.watch binds one path; re-arm it on the live path whenever the file
  // relocates. The 1s poll is the correctness floor either way.
  let watcher: FSWatcher | undefined;
  let watchedPath = "";
  const armWatch = (path: string): void => {
    if (path === watchedPath) return;
    watcher?.close();
    watchedPath = path;
    try {
      watcher = watch(path, { persistent: false }, () => drain());
      const active = watcher;
      active.on("error", (err) => {
        active.close();
        log.warn({ err: err.message }, "fs.watch failed; relying on poll");
      });
    } catch (e) {
      watcher = undefined;
      log.warn({ err: (e as Error).message }, "fs.watch failed; relying on poll");
    }
  };

  const drain = (): void => {
    if (stopped) return;
    const jsonlPath = resolveLive();
    if (!jsonlPath) return;
    armWatch(jsonlPath);
    let size: number;
    try {
      size = statSync(jsonlPath).size;
    } catch {
      return;
    }
    if (size < offset) {
      // file truncated/rotated — reset to new EOF
      offset = size;
      buffer = "";
      return;
    }
    if (size === offset) return;
    const fd = openSync(jsonlPath, "r");
    try {
      const len = size - offset;
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, offset);
      offset = size;
      buffer += buf.toString("utf8");
    } finally {
      closeSync(fd);
    }
    let nl: number;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (!line.trim()) continue;
      // 压缩边界: 对话被摘要替换, 系统提示 (宪章) 不变 —— 同 /clear 一样要补记忆。
      if (deps.onCompact && line.includes('"compact_boundary"')) deps.onCompact();
      if (deps.onStatsLine && (line.includes('"type":"assistant"') || line.includes('"type":"user"'))) feedStats(line, deps);
      for (const item of renderLine(line, deps)) deps.onItem(item);
    }
  };

  const live0 = resolveLive();
  if (live0) armWatch(live0);
  const poll = setInterval(drain, 1000);

  log.info({ jsonlPath: deps.jsonlPath, startOffset: offset }, "mirror tail started");

  return {
    stop: () => {
      stopped = true;
      watcher?.close();
      clearInterval(poll);
    },
    drain,
    livePath: resolveLive,
  };
};

// ── Inject (WeCom → claude) ───────────────────────────────────────────
// Two strategies:
//  • spawn  — `claude --resume <sid> -p <text>`. Writes a turn into the jsonl,
//             but the live interactive TTY claude (a different process) won't
//             observe it. Outbound tail still picks it up → user sees response
//             in WeCom only.
//  • tmux   — paste into the live TTY via tmux. Indistinguishable from the
//             user typing; claude processes normally → response visible in BOTH
//             the CLI and (via outbound tail) WeCom. Required for true mirror.
// No phase is a read-only permission check; physical phases mark exposure.
type InputIdentity = { sessionId?: string; transcript?: string };
type DispatchGuard = (phase?: "paste" | "submit", identity?: InputIdentity) => boolean;
type PhysicalInputGuard = (phase: "paste" | "submit") => Promise<boolean>;
type InjectResult = { ok: boolean; reason?: string; uncertain?: boolean; retryable?: boolean; gone?: boolean; modal?: boolean };
interface InjectArgs {
  guard?: DispatchGuard;
  physicalGuard?: PhysicalInputGuard;
  /** Called under the pane lock and again before its first physical input. */
  requireIdle?: () => boolean | Promise<boolean>;
  /** Defer destructive notice rendering until the lane grants delivery. */
  prepareText?: () => string;
  /** Attribution must exist before input can appear in the transcript. */
  beforeInput?: () => void;
  text: string;
  /** Image absolute paths. injectViaTmux pumps each via clipboard+Ctrl+V before
   *  the text paste; injectViaSpawn prepends `@<path>` to text. */
  images?: string[];
  cfg: Config;
  log: Logger;
  sessionId: string;
  eventId?: string;
  /** Bound transcript path. Identifies which CLI owns the session, so the
   *  spawn-mode inject resumes it with THAT binary — resuming a codebuddy
   *  session with `claude` (or vice versa) just errors "session not found". */
  jsonlPath: string;
  /** tmux pane (e.g. `%5`) auto-discovered from caller's $TMUX_PANE at attach time. Empty → spawn-mode inject (writes to jsonl only, not the live TTY). */
  tmuxTarget?: string;
  /** Set when this inject runs immediately after a `claude --resume` respawn:
   *  the TUI is still loading the transcript and bracketed-paste end can take
   *  several extra seconds to be processed, so the verifier uses extended
   *  timeouts. False (default) keeps warm-pane behavior untouched. */
  freshSpawn?: boolean;
  /** 有意往 modal 面板里贴文本时置 true —— askq「聊聊这个」要把引导语贴进
   *  AskUserQuestion 面板的自定义文本行, 面板本身就是 modal, 不豁免会被
   *  injectViaTmux 的 modal guard 拒掉 (talk-about-this 卡死根因)。 */
  bypassModalGuard?: boolean;
}

// Run a tmux subcommand, capturing stdout/stderr. Delegates to spawn-tmux's
// runTmux so there is exactly ONE tmux exec path in the daemon — and therefore
// exactly one place where the hard timeout lives. (Two hand-rolled copies used
// to exist here; both could hang forever, which is how a wedged tmux server
// silently killed a whole chat. See TMUX_TIMEOUT_MS.)

// 一次 tmux 往返描述所有活着的 pane: paneId → {cwd, 窗口名, pane pid}。boot 恢复要对
// 几百个绑定各问两次 (还活着吗 / cwd 在哪), 那是 2N 个 client 排在同一台 server
// 上; 换成一张快照, N 再大也只是一次。窗口名/pid 是绑定核对用的 (pane id 在 server
// 重启后会重编号、可能指到别人身上 —— 见 mirror-store 的 paneIdentityMatches)。
interface PaneMeta { cwd: string; window: string; pid: string }
type PaneSnapshot = ReadonlyMap<string, PaneMeta>;

const parsePaneList = (out: string): PaneSnapshot =>
  new Map(
    out.split("\n").flatMap((line) => {
      const [id, cwd = "", window = "", pid = ""] = line.trim().split("\t");
      return id?.startsWith("%") ? ([[id, { cwd, window, pid }]] as Array<[string, PaneMeta]>) : [];
    }),
  );

// Stable JSON: sort object keys recursively. Used to fingerprint a tool_use's
// `input` so the hook-side and the jsonl-side compute the same signature even
// when the model emits keys in arbitrary order.
const stableStringify = (v: unknown): string => {
  if (v === null || v === undefined) return JSON.stringify(v);
  if (typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const obj = v as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
};
const toolUseSig = (name: string, input: unknown): string => `${name}|${stableStringify(input)}`;
const RECENT_SIGS_MAX = 64;

// macOS clipboard image inject. Claude Code's TUI handles Ctrl+V by reading the
// system clipboard for image data and attaching it as an image content block in
// the next user turn — no Read tool call, no permission prompt. To trigger that
// path we (a) put image bytes onto the clipboard with the right AppleScript
// pasteboard class, (b) send a literal C-v keystroke to the live tmux pane.
//
// Pasteboard class per source format:
//   .png         → «class PNGf»
//   .jpg/.jpeg   → JPEG picture
//   .gif         → «class GIFf»
//   .tiff/.tif   → «class TIFF»
// Anything else (webp/heic/...) we transcode to PNG via `sips` first; sips ships
// with macOS so no extra dep. Files are cached next to the original; cleanup is
// left to the inbox dir's regular eviction.
//
// 注入策略 —— JXA 主路径 + AppleScript 兜底：
//   codebuddy v2.72.0 的 release note 明确说"macOS 图片粘贴新增 JXA NSPasteboard
//   后备方案，兼容企业微信等第三方截图工具"——说明 codebuddy 的 TUI 在主路径
//   (AppleScript «class PNGf») 读不到图时，会走 JXA `$.NSPasteboard.generalPasteboard`
//   后备。我们显式用 JXA 写一份 `NSPasteboardTypePNG` flavor，保证 codebuddy 的
//   后备路径一定能读到；同时 `NSPasteboardTypePNG` 和 `«class PNGf»` 在系统层是
//   同一个 UTI (public.png)，Claude Code 的主路径读 JXA 写入的 flavor 也没问题。
//   JXA 失败（极少见，比如 AppKit 框架加载失败）才回退到纯 AppleScript。
const PB_CLASS_BY_EXT: Record<string, string> = {
  png: "«class PNGf»",
  jpg: "JPEG picture",
  jpeg: "JPEG picture",
  gif: "«class GIFf»",
  tif: "«class TIFF»",
  tiff: "«class TIFF»",
};

// Same no-unbounded-await rule as runTmux: this sits on the inject path (image
// pump), and `osascript` in particular can block indefinitely if macOS decides
// to raise an automation-permission prompt nobody is there to answer. 30s is
// generous for a sips transcode of a large screenshot.
const PROC_TIMEOUT_MS = 30_000;

const runProc = (cmd: string, args: string[]): Promise<{ ok: boolean; stderr: string }> =>
  new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    let settled = false;
    const finish = (r: { ok: boolean; stderr: string }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      p.kill("SIGKILL");
      finish({ ok: false, stderr: `${cmd} timeout after ${PROC_TIMEOUT_MS}ms` });
    }, PROC_TIMEOUT_MS);
    p.stderr?.on("data", (c: Buffer) => (err += c.toString("utf8")));
    p.on("error", (e) => finish({ ok: false, stderr: e.message }));
    p.on("close", (code) => finish({ ok: code === 0, stderr: err }));
  });

const setMacClipboardImage = async (imgPath: string): Promise<{ ok: boolean; reason?: string }> => {
  const ext = (imgPath.split(".").pop() ?? "").toLowerCase();
  let pbClass = PB_CLASS_BY_EXT[ext];
  let pathToUse = imgPath;
  if (!pbClass) {
    // Transcode to PNG so AppleScript can pull it onto the pasteboard.
    const tmp = `${imgPath}.cb.png`;
    const r = await runProc("sips", ["-s", "format", "png", imgPath, "--out", tmp]);
    if (!r.ok) return { ok: false, reason: `sips ${ext}→png failed: ${r.stderr.slice(-200)}` };
    pathToUse = tmp;
    pbClass = "«class PNGf»";
  }
  // POSIX path quoting: backslash-escape `\` and `"` for both AppleScript and
  // JXA string literals (二者转义规则一致)。
  const escaped = pathToUse.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

  // 主路径：JXA 直接写 NSPasteboardTypePNG。clearContents 后单 flavor 写入，
  // 同时覆盖 codebuddy v2.72.0 JXA 后备读路径和 Claude Code 主路径。
  // (public.png UTI 与 «class PNGf» 同一，Claude Code 读这份不会回归。)
  const jxa = [
    "ObjC.import('AppKit');",
    "const pb = $.NSPasteboard.generalPasteboard;",
    "pb.clearContents();",
    `const data = $.NSData.dataWithContentsOfFile("${escaped}");`,
    "if (data.isNil()) $.abort('read failed');",
    "pb.setData(data, forType: $.NSPasteboardTypePNG);",
  ].join(" ");
  const rJxa = await runProc("osascript", ["-l", "JavaScript", "-e", jxa]);
  if (rJxa.ok) return { ok: true };

  // 兜底：JXA 失败才回退纯 AppleScript（用原 pbClass，可能是 JPEG/GIF/TIFF，
  // 不强转 PNG —— 这条路径本来就是 Claude Code 历史验证过的）。
  const script = `set the clipboard to (read POSIX file "${escaped}" as ${pbClass})`;
  const rApple = await runProc("osascript", ["-e", script]);
  if (!rApple.ok) {
    return {
      ok: false,
      reason: `clipboard set failed: jxa=${rJxa.stderr.slice(-120)}; applescript=${rApple.stderr.slice(-120)}`,
    };
  }
  return { ok: true };
};

// Pane fingerprint for verifying paste/submit. `rows` controls how far back
// from the bottom to capture: a wide window (12) for paste-landed (lenient,
// catches wrapped content / hint lines), a narrow window (5) for input-box-
// cleared. The narrow window matters after `/clear`: the buffer is almost
// empty, so claude's echo of the just-submitted message sits directly above
// the input box and would otherwise re-trigger the fingerprint, falsely
// flagging "Enter not honored".
const capturePaneTail = async (target: string, rows = 12): Promise<string> => {
  const r = await runTmux(["capture-pane", "-t", target, "-p", "-S", `-${rows}`]);
  return r.ok ? r.stdout : "";
};

// Trim slash-command stdout to the useful section. TUI panels prepend a run
// of leading whitespace / bar-chart glyph rows before the human-readable
// title; we anchor at the first title line and drop everything above. The
// anchors here are the known /context titles — extend when new commands
// route through this branch.
const SKILL_ANCHORS = ["Context Usage"];
const anchorSkillOutput = (raw: string): string => {
  const lines = raw.split("\n");
  const idx = lines.findIndex((l) => SKILL_ANCHORS.some((a) => l.includes(a)));
  const sliced = idx >= 0 ? lines.slice(idx) : lines;
  return sliced.join("\n").replace(/^\s+|\s+$/g, "");
};

// How far back to capture when recovering a pre-card preamble. Preambles before
// AskUserQuestion/ExitPlanMode are short; 40 rows covers wrap + the pending
// tool/picker below it without dragging in the previous turn.
const PANE_PREAMBLE_ROWS = 40;
const BULLET = "⏺"; // ⏺ — Claude Code's assistant/tool bullet
// Indented lines that are tool-execution summaries, not prose wrap. Filtered out
// when they sandwich between prose and the pending tool.
const TOOL_SUMMARY_RE =
  /^(⎿|… ?\+?\d|Ran |Read |Wrote |Edited |Listed |Searched |Found |Fetched |Called |Committed |Pushed |Pulled |Rebased |Staged |Updated )/u;
// After `⏺ `: a tool call (`Bash(…`) or a collapsed summary → not prose.
const isToolBullet = (afterBullet: string): boolean =>
  /^[A-Za-z_][\w.-]*\(/u.test(afterBullet) || TOOL_SUMMARY_RE.test(afterBullet);

// Pull the most recent assistant PROSE block out of a Claude Code TUI capture —
// the "why" that precedes a pending approval tool. CC renders prose as
// `⏺ <text>` + 2-space-indented wrapped lines; tool calls as `⏺ Name(…)` and
// summaries as indented `Ran…/Read…/⎿…`. Walk up from the bottom past the
// pending tool region to the last prose bullet, then collect its block.
// Best-effort: returns "" when nothing confident is found (caller sends the
// card alone — status-quo, no regression).
const extractPaneAssistantTail = (pane: string): string => {
  const lines = pane.replace(/[\s﻿]+$/u, "").split("\n");
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const ln = lines[i]!;
    if (/^❯\s+\S/u.test(ln)) return ""; // a user-message echo above → no preamble between it and here
    // note: the empty input-box prompt (`❯ ` + NBSP, nothing after) is NOT a boundary — skip it
    if (ln.startsWith(BULLET + " ")) {
      if (!isToolBullet(ln.slice(2).trimStart())) { start = i; break; }
      // tool bullet (the gating tool) — keep scanning up for the prose above it
    }
  }
  if (start === -1) return "";
  const out: string[] = [lines[start]!.slice(2).trimStart()];
  for (let i = start + 1; i < lines.length; i++) {
    const ln = lines[i]!;
    if (ln.trim() === "") { out.push(""); continue; }
    if (ln.startsWith(BULLET)) break;        // next block starts
    if (!/^\s{2}\S/u.test(ln)) break;        // not a 2-space continuation
    if (/[│┌┐└┘├┤┬┴┼◯○●☐☑▪▸▹]/u.test(ln)) break; // picker/table chrome
    const body = ln.trimStart();
    if (TOOL_SUMMARY_RE.test(body)) continue; // sandwiched tool summary
    out.push(body);
  }
  while (out.length && out[out.length - 1] === "") out.pop();
  const text = out.join("\n").trim();
  return text.length >= 12 ? text : "";
};

// Is the pane sitting on a modal picker that would eat an injection?
//
// Deliberately NOT capturePaneTail: that one passes `-S -N`, which reaches
// into the scrollback. A confirm the user already answered lives in the
// scrollback forever, so a scrollback-inclusive capture would keep matching it
// long after the pane went back to accepting input — wedging the mirror shut
// permanently. Bare `-p` captures only what is currently on screen.
//
// Trim trailing blank rows so the bottom 15 rows locate the active picker.
// Keep the full current screen from that same capture for operation context;
// a second capture might already be a different invocation. -J joins terminal
// wraps without reading scrollback or dropping long command arguments.
const detectModalPicker = async (target: string): Promise<ModalPaneVerdict & { screen: string }> => {
  const r = await runTmux(["capture-pane", "-t", target, "-p", "-J"]);
  if (!r.ok) return { modal: false, screen: "" };
  const lines = r.stdout.replace(/\s+$/u, "").split("\n");
  const screen = lines.join("\n");
  // Only the bottom picker may block input. Earlier completed pickers on the
  // current screen remain useful context, but must not look like a live modal.
  return { ...isModalPane(lines.slice(-15).join("\n")), screen };
};

// 按下确认框的第 index 号选项。Claude Code 的 picker 数字键即选即确认; CodeBuddy
// 的框数字键不一定生效, 且高亮可能停在别的选项上 (实测见过默认高亮在 "Yes, and
// don't ask again…" 上) —— 盲补 Enter 会把**高亮项**确认下去, 可能恰是那条放宽
// 权限的选项。所以补 Enter 前必须核对高亮就在目标项; 不在就用方向键挪过去、复核
// 后再按; 高亮读不出 / 挪不动 / 标题变了 (已是另一个框) 一律罢手, 交调用方兜底。
// 返回按完后的屏面 verdict, 由调用方裁决成败。
const MODAL_PRESS_SETTLE_MS = 400;
const MODAL_ARROW_SETTLE_MS = 150;
const highlightedIndex = (screen: string): number | undefined =>
  parseModalOptions(screen).find((o) => o.selected)?.index;
const pressModalIndex = async (
  pane: string,
  before: ModalPaneVerdict & { screen: string },
  index: number,
  live: () => boolean = () => true,
): Promise<ModalPaneVerdict & { screen: string }> => {
  // 比的是「还是同一只框里的同一个调用」, 不是整屏原文: 屏上的进度行/计时/spinner
  // 每拍都在变, 拿原文比会让每一次多拍等待都判成「换了框」而停手 —— 按数字键本来
  // 就是在这同一只框里选的 (身份认不出时才退回整屏, 保持原来的保守口径)。
  const identityOf = (screen: string): string => modalCallFingerprint(screen) ?? modalFingerprint(screen);
  const fingerprint = identityOf(before.screen);
  const current = await detectModalPicker(pane);
  if (!live() || !current.modal || identityOf(current.screen) !== fingerprint) return current;
  await runTmux(["send-keys", "-t", pane, String(index)]);
  await sleep(MODAL_PRESS_SETTLE_MS);
  let after = await detectModalPicker(pane);
  if (!after.modal || identityOf(after.screen) !== fingerprint) return after;
  // 数字键没关掉框: 把高亮挪到目标项。guard 上限盖过任何确认框的选项数。
  for (let guard = 0; guard < 8; guard++) {
    if (!live()) return after;
    const cur = highlightedIndex(after.screen);
    if (cur === undefined || cur === index) break;
    await runTmux(["send-keys", "-t", pane, cur < index ? "Down" : "Up"]);
    await sleep(MODAL_ARROW_SETTLE_MS);
    after = await detectModalPicker(pane);
    if (!after.modal || identityOf(after.screen) !== fingerprint) return after;
  }
  if (!live() || highlightedIndex(after.screen) !== index) return after; // 核不准, 绝不盲按
  await runTmux(["send-keys", "-t", pane, "Enter"]);
  await sleep(MODAL_PRESS_SETTLE_MS);
  return detectModalPicker(pane);
};

// 「聊聊这个」收尾: 文本 inject 已把引导语贴进自定义文本行 (❯ N. <text>)。codebuddy
// 的 AskUserQuestion 面板把自定义行和 Submit 行做成两个独立行, 光标此刻停在自定义
// 行, 直接 Enter 只是在文本里换行, 提交不了。这里读屏确认 Submit 行已渲染
// (isAskqSubmitPage) → Down 落到 Submit 行 → Enter 收工 → 确认面板关闭 (!isModalPane)。
// 全程 bare `-p` (仅当前屏, 不碰 scrollback 里的旧面板残影)。最多重试
// ASKQ_CONFIRM_ENTERS 次, 仍在面板里则判失败, 交回上层告警兜底。
const ASKQ_CONFIRM_ENTERS = 3;
const ASKQ_CONFIRM_POLL_MS = 150;
const ASKQ_CONFIRM_STAGE_MS = 2500; // 每阶段 (到提交页 / 面板关闭) 的轮询上限
// 二次确认: 提交 Enter 后 codebuddy 还会立一个复核框 (自定义文本答案的确认),
// 需要再按 Enter。复核框布局未知、读屏解析不可靠, 采取「盲按一次 → 轮询面板
// 关闭 → 没关再按」的有界循环, 上限 ASKQ_SECONDARY_ENTERS 防失控。
const ASKQ_SECONDARY_ENTERS = 3;
const confirmAskqSubmit = async (
  target: string,
  paneAlive: () => Promise<boolean>,
): Promise<{ ok: boolean; reason?: string }> => {
  const capture = async (): Promise<string> => {
    const r = await runTmux(["capture-pane", "-t", target, "-p"]);
    return r.ok ? r.stdout.replace(/\s+$/u, "") : "";
  };
  // 轮询到 pred 为真; 期间 pane 死了立即失败。
  const pollUntil = async (pred: (pane: string) => boolean, timeoutMs: number): Promise<boolean> => {
    const t0 = Date.now();
    for (;;) {
      if (!(await paneAlive())) return false;
      if (pred(await capture())) return true;
      if (Date.now() - t0 >= timeoutMs) return false;
      await sleep(ASKQ_CONFIRM_POLL_MS);
    }
  };
  const sendKey = (key: string) => runTmux(["send-keys", "-t", target, key]);

  for (let attempt = 0; attempt < ASKQ_CONFIRM_ENTERS; attempt++) {
    if (!(await paneAlive())) return { ok: false, reason: "pane_dead" };
    const cur = await capture();
    // 面板已经不在了 = 已成功收工。
    if (!isModalPane(cur).modal) return { ok: true };
    // 还没出现 Submit 行则等它渲染 (文本刚落下 / TUI 重绘)。
    if (!isAskqSubmitPage(cur) && !(await pollUntil(isAskqSubmitPage, ASKQ_CONFIRM_STAGE_MS))) {
      // 连 Submit 行都没有 —— 可能文本没落下, 兜底按一次 Enter 试推进。
      const e = await sendKey("Enter");
      if (!e.ok) return { ok: false, reason: `send-keys Enter: ${e.stderr.slice(-200) || e.code}` };
      continue;
    }
    // Submit 行已出现, 但光标停在自定义文本行 (❯ N. <text>) —— 面板结构是
    // 「自定义行 + 独立 Submit 行」, 直接 Enter 只会在自定义行换行。先 Down 落到
    // Submit 行, 再 Enter 收工。
    const d = await sendKey("Down");
    if (!d.ok) return { ok: false, reason: `send-keys Down: ${d.stderr.slice(-200) || d.code}` };
    await sleep(ASKQ_CONFIRM_POLL_MS); // 等光标移动重绘
    const e = await sendKey("Enter");
    if (!e.ok) return { ok: false, reason: `send-keys Enter: ${e.stderr.slice(-200) || e.code}` };
    if (await pollUntil((p) => !isModalPane(p).modal, ASKQ_CONFIRM_STAGE_MS)) return { ok: true };
    // 面板没关 → 多半是二次确认框立起来了: 补 Enter 直到关闭 (用户实测需要)。
    for (let s = 0; s < ASKQ_SECONDARY_ENTERS; s++) {
      const se = await sendKey("Enter");
      if (!se.ok) return { ok: false, reason: `send-keys Enter: ${se.stderr.slice(-200) || se.code}` };
      if (await pollUntil((p) => !isModalPane(p).modal, ASKQ_CONFIRM_STAGE_MS)) return { ok: true };
    }
  }
  return { ok: false, reason: "面板未在确认后关闭 (可能停在提交页/自定义行)" };
};

// Two fingerprints, derived from different ends of `text`:
//   headFp — first 8 non-ws chars; used for "did paste land" against a wide
//     window because long pastes wrap and the head sits near the top of the
//     input box, possibly outside a tight tail capture.
//   tailFp — last 8 non-ws chars; sits right above the cursor (bottom of the
//     input box). Used for "did input box clear" against a narrow window:
//     after Enter, claude echoes the user message ABOVE the input box, so a
//     wide capture stays "dirty" forever; a tight 5-row capture sees only
//     the input box itself, which DOES clear.
const fingerprints = (text: string): { headFp: string; tailFp: string } => {
  const stripped = text.replace(/\s+/gu, "").trim();
  return { headFp: stripped.slice(0, 8), tailFp: stripped.slice(-8) };
};

// 输入框本体 = 两条 ruler 之间那几行, 首行以 `❯ `/`> ` 打头:
//
//   ────────────────────────
//   ❯ [Pasted text #1 +5 lines]
//   ────────────────────────
//     <cwd>            <status>
//
// 读整块、跟「贴之前」的快照比对, 判据就与文本内容无关了 —— 这恰恰是指纹法的
// 盲区: Claude Code 把多行粘贴折叠成 `[Pasted text #N +M lines]`, headFp/tailFp
// 双双不在屏上, 于是「没贴进去」被误判 → 盲目重贴 → 两份提示叠在一个输入框里
// (实测第三次粘贴渲染成 `…OMEGATAIL[Pasted text #2 +5 lines]`)。同一个盲区也让
// 回车后的「框清空了吗」永远立刻为真, 等于根本没校验过提交。
const BOX_RULER_RE = /^[\u2500-\u257F\u2014-]{8,}\s*$/u;
const BOX_PROMPT_RE = /^\s*[❯>]\s?/u;
/** 底 ruler 之下只该剩 cwd/模式两行状态; 多于此说明框到的不是输入框。 */
const BOX_FOOTER_ROWS = 6;

export interface InputBox {
  /** 布局没认出来 (非 Claude Code 系 TUI / 被模态框顶掉) —— 调用方须退回指纹法。 */
  known: boolean;
  body: string;
}
const UNKNOWN_BOX: InputBox = { known: false, body: "" };

export const parseInputBox = (cap: string, styledLayout = cap): InputBox => {
  // Codex has no rulers. Anchor the composer to its bottom shortcuts footer,
  // then use the LAST › prompt: earlier prompts belong to the transcript.
  // Requiring a status row and a blank separator avoids treating arbitrary
  // output containing › as editable input. Collapsed pastes remain visible
  // as a body change even though the original text fingerprints disappear.
  const styledLines = styledLayout.split("\n");
  const layout = styledLines.map((line) => line.replace(/\x1b\[[0-9;:]*m/gu, "").replace(OTHER_ESC_RE, ""));
  while (layout.length && !layout[layout.length - 1]!.trim()) layout.pop();
  const footer = layout.length - 1;
  // A populated Codex composer replaces shortcuts with "tab to queue message"
  // and may have no background SGR. Its footer still anchors the editable box;
  // missing it sends collapsed pastes through the 15s late-landing window.
  const inputHint = /(?:^|\s)(?:\? for shortcuts|tab to queue message)(?:\s|$)/u.test(layout[footer] ?? "");
  // Idle Codex hides the left hint after a paste but keeps a right-aligned
  // warnings footer. Its middle dot is not the status row's separator.
  const warnings = /^\s*⚠\s*\d+\s+warnings?\s*·\s*f2 to view\s*$/u.test(layout[footer] ?? "");
  // --no-alt-screen 的 composer 没有背景 SGR; warnings footer 在原生 status 下方,
  // 所以先按底部 footer 定位 status, 再校验 Context + cwd。warning 自身的 · 不可信。
  let status = inputHint || warnings ? footer - 1 : footer;
  while (status >= 0 && !layout[status]!.trim()) status--;
  const inlineStatus = status >= 0
    && /\bContext\s+\d+%\s+used\b/u.test(layout[status] ?? "")
    && /·\s+(?:\/|~\/)/u.test(layout[status] ?? "");
  if (inputHint || warnings || (layout[footer] ?? "").includes("·")) {
    if (status >= 0 && footer - status <= BOX_FOOTER_ROWS && layout[status]!.includes("·") && status > 0 && !layout[status - 1]!.trim()) {
      let prompt = status - 2;
      // Only contiguous, indented continuation rows belong to this composer.
      // Crossing a blank/output row can otherwise select a historical user
      // prompt (which may carry the same background SGR as the live box).
      while (prompt >= 0 && /^\s{2,}\S/u.test(layout[prompt]!)) prompt--;
      if (prompt >= 0 && /^›(?:\s|$)/u.test(layout[prompt]!)
        && (prompt === 0 || !layout[prompt - 1]!.trim())
        && (inputHint || inlineStatus || /\x1b\[[0-9;:]*48[;:]/u.test(styledLines[prompt]!))) {
        const body = dropDim(styledLines.slice(prompt, status).join("\n"))
          .replace(/^\s*›\s?/u, "").replace(/[\s\u200b\ufeff]+/gu, " ").trim();
        return { known: true, body };
      }
    }
  }
  // Dim is presentation, not layout: removing it before locating rulers also
  // removes dim borders/prompts, leaving collapsed pastes unverifiable.
  const rulers = layout.reduce<number[]>((acc, l, i) => (BOX_RULER_RE.test(l) ? [...acc, i] : acc), []);
  const bottom = rulers[rulers.length - 1];
  const top = rulers[rulers.length - 2];
  if (top === undefined || bottom === undefined || bottom - top < 1) return UNKNOWN_BOX;
  if (layout.length - bottom > BOX_FOOTER_ROWS) return UNKNOWN_BOX;
  const rows = layout.slice(top + 1, bottom);
  if (!rows.length || !BOX_PROMPT_RE.test(rows[0]!)) return UNKNOWN_BOX;
  const body = dropDim(styledLines.slice(top + 1, bottom).join("\n"))
    .replace(BOX_PROMPT_RE, "").replace(/[\s\u200b\ufeff]+/gu, " ").trim();
  return { known: true, body };
};

// CodeBuddy 忙时回车不落盘: 那句挂进输入框上方的待发队列, 一条一行
//   Messages to be submitted after next tool call (…)
//    ↳ <整段压成一行, 过长以 … 截断>
// 直到出队才写进 transcript —— 这期间「框清空了、transcript 里没有」是正常的排队态, 不是丢了。
const QUEUED_ROW_RE = /^\s*↳\s?(.+)$/u;
const QUEUED_HEAD_CHARS = 24;
/** 队列里有几行是这段文本 (按去空白后的开头比对; 截断的行只比它露出的那截)。 */
export const queuedCopies = (cap: string, text: string): number => {
  const head = text.replace(/\s+/gu, "").slice(0, QUEUED_HEAD_CHARS);
  if (!head) return 0;
  return cap.split("\n")
    .map((l) => QUEUED_ROW_RE.exec(l)?.[1]?.replace(/\s+/gu, "").replace(/…$/u, "") ?? "")
    .filter((row) => row.length >= Math.min(8, head.length) && (row.startsWith(head) || head.startsWith(row)))
    .length;
};

// 空框里的灰字不是输入: 幽灵提示 (`Try "…"`) 和 CC 预测的下一句 (prompt suggestion,
// 回车不采纳) 都以 SGR 2 (dim) 渲染。纯文本 capture 看不出区别 —— 预测句
// `commit 这次改动…` 曾让一条 `commit` 被判成「已在框里」, 于是没贴, 只按了三下
// 空回车, 消息就此消失。所以框一律带样式读, dim 段整段丢掉, 其余转义剥净。
const SGR_SPLIT_RE = /\x1b\[([0-9;:]*)m/u;
const OTHER_ESC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[A-Za-z]/gu;

/** 一段 SGR 参数走完后 dim 的开关; 38/48/58 的颜色参数整段跳过, 免得 `38;5;2` 里的 2 被当成 dim。 */
const dimAfter = (dim: boolean, ps: readonly string[]): boolean => {
  if (!ps.length) return dim;
  const [p, ...rest] = ps;
  if (p === "38" || p === "48" || p === "58") return dimAfter(dim, rest[0] === "5" ? rest.slice(2) : rest[0] === "2" ? rest.slice(4) : rest);
  return dimAfter(p === "" || p === "0" || p === "22" ? false : p === "2" ? true : dim, rest);
};

export const dropDim = (styled: string): string => {
  // split 带捕获组: 偶数位是正文, 奇数位是 SGR 参数。
  const parts = styled.split(new RegExp(SGR_SPLIT_RE, "gu"));
  return parts
    .reduce<{ dim: boolean; out: string }>(
      (acc, part, i) => (i % 2 ? { ...acc, dim: dimAfter(acc.dim, part.split(/[;:]/u)) } : acc.dim ? acc : { ...acc, out: acc.out + part }),
      { dim: false, out: "" },
    )
    .out.replace(OTHER_ESC_RE, "");
};

const captureUndimmed = async (target: string, rows: number): Promise<string> => {
  const r = await runTmux(["capture-pane", "-t", target, "-p", "-e", "-S", `-${rows}`]);
  // Negative -S includes scrollback plus the entire visible pane, not its
  // last N rows. Crop before removing dim text so row boundaries survive.
  return r.ok ? dropDim(r.stdout.replace(/\n$/u, "").split("\n").slice(-rows).join("\n")) : "";
};

// 24 行足够容纳展开后的多行粘贴 (折叠态只占一行)。
const readPaneInput = async (target: string): Promise<{ cap: string; box: InputBox }> => {
  const r = await runTmux(["capture-pane", "-t", target, "-p", "-e", "-S", "-24"]);
  const raw = r.ok ? r.stdout : "";
  const cap = dropDim(raw);
  return { cap, box: parseInputBox(cap, raw) };
};
const readInputBox = async (target: string): Promise<InputBox> => (await readPaneInput(target)).box;

// ── 注入门控的会话证人 (wezard-session) ──────────────────────────────
// 能从会话自己写的 json 读到的判据, 就不读 pane: 就绪看注册表的 status, 提交看
// 注册表的 busy 翻转或 jsonl 里新落的那一行。输入框里「贴进去没有」是唯一只有
// pane 知道的事 (未提交的输入不落任何盘), 那一段仍旧 capture。

const SHELL_RE = /^-?(zsh|bash|sh|fish|dash|ksh|tcsh|csh)$/;
/** pane 前台是个 shell = 里面的 AI 会话已经退出 (或从没起来)。只读 tmux 元数据, 不读屏。 */
const paneRunsShell = async (target: string): Promise<boolean> => {
  const r = await runTmux(["display-message", "-p", "-t", target, "#{pane_current_command}"]);
  return r.ok && SHELL_RE.test(r.stdout.trim());
};

/** 没有绑定时 injectText 的判词。gone = 「重试也贴不进去」(会话真没了): 只有既没有绑定、
 *  也不在出生窗口时才算。出生窗口 (newSession / cloneSession 还没 attach) 里稍后就有绑定,
 *  报 gone 会让 room 泵给提问者写一条假的「没有会话 (已被结束)」—— 新群引导现场踩过。 */
export const unattachedVerdict = (hasBinding: boolean, birthing: boolean): { ok: false; retryable: true; reason: string; gone?: true } =>
  ({ ok: false, retryable: true, reason: "no mirror attached for target", ...(hasBinding || birthing ? {} : { gone: true as const }) });

/** pane 还在吗 —— 三态。tmux 明确报「没有这个 pane / 没有 server」才算 `gone`; 超时
 *  (server 卡住) 和「问不出来」一律 `unknown`。把后者当 `gone` 就会凭空重生一个 pane ——
 *  而重生要换掉整个会话, 代价远大于「这一条晚一点到」: 2026-10-14 实测 7 分钟内重生 3 次,
 *  每次都是 display-message 超时被当成 pane 死了。 */
type PaneLiveness = "alive" | "gone" | "unknown";
const paneLiveness = async (paneId: string): Promise<PaneLiveness> => {
  if (!paneId) return "gone";
  const r = await runTmux(["display-message", "-p", "-t", paneId, "#{pane_id}"]);
  if (r.timedOut || r.code === null) return "unknown";
  if (r.code === 0) {
    const out = r.stdout.trim();
    if (out === paneId) return "alive";
    // tmux 3.6a 实测 (2026-11-19): 解析不到的目标仍退 0, 只把格式串展开成空, 而旧版报
    // "can't find pane" 退 1。活着的 pane 上 #{pane_id} 永远有值 —— 空回答 = 没这个
    // pane, 回了别的 id 才是「问不出定论」。判成 unknown 会让死 pane 永远不重生。
    return out ? "unknown" : "gone";
  }
  return "gone"; // "can't find pane: %N" / "no server running" —— 两条都等于它没了
};

/** 现查一块 pane 的窗口名 + shell pid (restore 的懒路径; boot 走 list-panes 快照)。
 *  空输出 = 问不出来 (死 pane / 解析不到) → undefined, 调用方按「对不上」处理。 */
const paneIdentityOf = async (paneId: string): Promise<{ window: string; pid: string } | undefined> => {
  const r = await runTmux(["display-message", "-p", "-t", paneId, "#{window_name}\t#{pane_pid}"]);
  if (!r.ok) return undefined;
  const [window = "", pid = ""] = r.stdout.trim().split("\t");
  return window && pid ? { window, pid } : undefined;
};

/** 沿 ps 快照从某个 pid 往下找「会话注册表登记过、进程还活着」的那个 pid。注册表没有
 *  `tmux` 字段的后端 (codebuddy) 只能这样把 pane 和进程对上: pane_pid 是 shell, CLI 是
 *  它的子孙。认不出返回 undefined。 */
const registeredPidUnder = (root: number, livePids: ReadonlySet<number>, kids: ReadonlyMap<number, number[]>): number | undefined => {
  const stack = [root];
  const seen = new Set<number>();
  while (stack.length) {
    const p = stack.pop() ?? 0;
    if (!p || seen.has(p)) continue;
    if (livePids.has(p)) return p;
    seen.add(p);
    for (const k of kids.get(p) ?? []) stack.push(k);
  }
  return undefined;
};

/** codebuddy 交互进程的 remote-control 端口 (注册表 `sessions/<pid>.json` 里的 url)。
 *  注册行没有 tmux/status, 但它带每个进程自己的 HTTP 服务地址 —— 端口按 pid 一份,
 *  所以从端口问出来的答案能落到具体 pane 上。 */
const codebuddyEndpointOf = (homeDir: string, pid: number): string | undefined => {
  const row = sessionOfPid(homeDir, pid);
  return row?.endpoint ? row.endpoint.replace(/\/+$/u, "") : undefined;
};

/** 这个 codebuddy 进程此刻在写哪份转录 —— 只有它自己说得准。
 *  注册表的 sessionId 是进程启动时那一个, /clear 之后**不更新** (2026-10-28 实测 2.172.1:
 *  连清两次仍报最初那个 id), 所以一切拿注册表比对会话的做法对 codebuddy 都是错的。
 *  `GET /api/v1/sessions/live` (头 x-codebuddy-request 必须存在, 值随意) 才是每进程的真话:
 *  /clear 提交后约 1.2s 翻成新 sid, 同时同目录多出一份 `<newSid>.jsonl`。
 *  端点不答 / 这个版本没有这条路由 → undefined; 调用方据此拒绝清空, 绝不猜。 */
const codebuddyLiveSid = async (endpoint: string): Promise<string | undefined> => {
  try {
    const res = await fetch(`${endpoint}/api/v1/sessions/live`, {
      headers: { "x-codebuddy-request": "wezard" },
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return undefined;
    const body = await res.json() as { data?: { sessionId?: unknown } };
    const sid = body.data?.sessionId;
    return typeof sid === "string" && sid ? sid : undefined;
  } catch { return undefined; }
};

const panePidOf = async (paneId: string): Promise<number> => {
  const r = await runTmux(["display-message", "-p", "-t", paneId, "#{pane_pid}"]);
  return r.ok ? Number(r.stdout.trim()) || 0 : 0;
};

/** pane 里有没有活着的 CLI 会话进程。注册表带 `tmux` 字段的后端按 pane 直接认; codebuddy
 *  不写那个字段, 只能沿 pane 的进程树找到注册表登记过的 pid。
 *  **它只证明「里面有活的 CLI」, 不证明「里面是哪份转录」** —— codebuddy 的注册行里
 *  sessionId 是续接链的根, 会话换过 sid 之后不更新 (2026-10-14 实测: pid 84679 报
 *  3d51b76b, 而那个进程实际在写 01a13ae5)。要认会话得另找权威来源, 别拿这个 sid 用。 */
const paneHasLiveSession = async (paneId: string, homeDir: string, panePid?: number, ps?: PsSnap): Promise<boolean> => {
  if (sessionOnPane(homeDir, paneId)) return true;
  const root = panePid ?? (await panePidOf(paneId));
  if (!root) return false;
  const snapshot = ps ?? (await psSnap());
  // Codex runs under a foreground bash wrapper and has no Claude registry.
  const codexPids = codexSessionForPane(paneId)
    ? [...snapshot.commands].filter(([, command]) => basename(command) === "codex").map(([pid]) => pid)
    : [];
  return registeredPidUnder(root, new Set([...liveSessionPids(homeDir), ...codexPids]), snapshot.kids) !== undefined;
};

type PaneProbe = { state: PaneLiveness | "shell" | "session" };
/** 注入前问 pane 一句话: 还在吗 / 里面还有 AI 会话吗。
 *  `unknown` 必须由调用方按「不知道」处理 —— 不许当 pane 死了去重生。 */
/** A resume respawn whose transcript is gone can only die at the CLI's
 *  "No conversation found" — after opening a pane, which, as the shared
 *  session's lone window, takes the whole `wezard` session down with it. The
 *  binding is kept on purpose (f113e25: only a human /new replaces a session),
 *  so every retry would replay that; answer it here instead, non-retryable.
 *  Codex rollouts are prepared by its own app-server, not resumed by path. */
const resumeTranscriptMissing = (jsonlPath: string, cli: string): string | undefined =>
  cli !== "codex" && jsonlPath && !existsSync(jsonlPath)
    ? `会话转录已不存在 (${basename(jsonlPath)}), 无法 resume; 发 /new 开新会话`
    : undefined;

const probePane = async (paneId: string, jsonlPath: string): Promise<PaneProbe> => {
  const live = await paneLiveness(paneId);
  if (live !== "alive") return { state: live };
  if (await paneHasLiveSession(paneId, backendForPath(jsonlPath).homeDir)) return { state: "session" };
  // 认不出会话进程 (注册表缺席 / 进程不在 tmux 里记的行) 不能被当成会话不在: 只有前台确实
  // 退回 shell 才判否。而这一次探问自己也可能是超时 —— 那仍旧只能算 unknown。
  const cmd = await runTmux(["display-message", "-p", "-t", paneId, "#{pane_current_command}"]);
  if (cmd.timedOut || !cmd.ok) return { state: "unknown" };
  return SHELL_RE.test(cmd.stdout.trim()) ? { state: "shell" } : { state: "session" };
};

/** respawn 起来新 pane 之后收掉旧的: 旧 pane 的 CLI 已退回 shell (probe `shell`) 而绑定已改指
 *  新 pane, 没人再认领这具空壳 —— 不收的话每次重生泄漏一个 pty, 崩退循环里很快占满本机
 *  (僵尸回收要等 6h 空闲)。只收带 `@wezard_managed` 且前台仍是 shell 的: 用户手开的 pane、
 *  又被人用起来的 pane 都不碰。 */
const retireShellPane = async (pane: string): Promise<void> => {
  if (!pane) return;
  const r = await runTmux(["display-message", "-p", "-t", pane, "#{@wezard_managed}\t#{pane_current_command}"]);
  const [managed = "", cmd = ""] = r.ok ? r.stdout.trim().split("\t") : [];
  if (managed === "1" && SHELL_RE.test(cmd)) await runTmux(["kill-pane", "-t", pane]);
};

// Recover only an exact SessionStart transcript match; a shared cwd is not identity.
const codexPaneForTranscript = async (jsonlPath: string): Promise<string> => {
  if (backendForPath(jsonlPath).name !== "codex") return "";
  const panes = await runTmux(["list-panes", "-a", "-F", "#{pane_id}"]);
  if (!panes.ok) return "";
  for (const pane of panes.stdout.trim().split("\n")) {
    if (codexSessionForPane(pane)?.jsonlPath === jsonlPath && (await probePane(pane, jsonlPath)).state === "session") return pane;
  }
  return "";
};

/** 注册表没有 tmux 字段的后端 (codebuddy): pane 里住着谁只能沿 pane 的进程树往下找
 *  注册表登记过、还活着的 pid。冷 pane 的注册行晚于进程出生, `waitMs` 内轮询。 */
const hostPidOnPane = async (target: string, homeDir: string, waitMs: number): Promise<number | undefined> => {
  const deadline = Date.now() + waitMs;
  const probe = async (): Promise<number | undefined> => {
    const r = await runTmux(["display-message", "-p", "-t", target, "#{pane_pid}"]);
    const root = r.ok ? Number(r.stdout.trim()) : 0;
    if (!root) return undefined;
    const reg = liveSessionPids(homeDir);
    const { kids } = await psSnap();
    return registeredPidUnder(root, reg, kids);
  };
  const poll = async (): Promise<number | undefined> => {
    const pid = await probe();
    if (pid || Date.now() >= deadline) return pid;
    await sleep(300);
    return poll();
  };
  return poll();
};

const SESSION_READY_TIMEOUT_MS = 15_000;
/** 冷 pane 等注册表报 idle (会话建好、输入框等人); 热 pane 只核一次会话还在 —— 忙也照贴,
 *  CC 会把它排进队列。等不到 idle 不算失败 (贴后校验会兜), 前台退回 shell 才算:
 *  往 shell 里贴 = 把用户的话当命令执行。 */
const awaitSession = async (target: string, homeDir: string, fresh: boolean, log: Logger): Promise<{ ok: true; live?: LiveSession } | { ok: false; reason: string }> => {
  if (!hasRegistry(homeDir)) return { ok: true };
  const deadline = Date.now() + (fresh ? SESSION_READY_TIMEOUT_MS : 0);
  const poll = async (): Promise<LiveSession | undefined> => {
    const s = sessionOnPane(homeDir, target);
    if ((s && (!fresh || s.status === "idle")) || Date.now() >= deadline) return s;
    await sleep(200);
    return poll();
  };
  const live = await poll();
  if (live) {
    if (fresh && live.status !== "idle") log.warn({ target, status: live.status }, "mirror inject: 会话未报 idle, 按贴后校验兜底继续");
    return { ok: true, live };
  }
  if (await paneRunsShell(target)) {
    log.warn({ target }, "mirror inject: pane 前台是 shell, AI 会话不在, 拒绝注入");
    return { ok: false, reason: "目标 pane 里的 AI 会话已退出 (前台是 shell), 消息未送达。重发即会在新 pane 里恢复该会话。" };
  }
  return { ok: true };
};

interface SubmitWitness {
  /** 贴之前会话的 status; "" = 注册表不认识 (此时 submitted 恒为 false, 全靠 pane)。 */
  status: string;
  /** 这段文本已被会话收下: 注册表 idle→busy 翻转在 `enterAt` 之后, 或 jsonl 落了带探针的提交。 */
  submitted: (probe: string, since: number, enterAt: number) => boolean;
  submittedEvent: (eventId: string, since: number) => boolean;
}
const NO_WITNESS: SubmitWitness = { status: "", submitted: () => false, submittedEvent: () => false };

/** 贴之前给会话可能落盘的 jsonl 打书签: 绑定的那份, 加上注册表报的当前 sid 那份
 *  (resume / fork 会换 sid)。提交后 sid 若又变了, 新文件从 0 读 —— 时间门挡掉 fork 里的旧话。 */
const witnessFor = (target: string, homeDir: string, jsonlPath: string, live: LiveSession | undefined, actualTranscript?: string): SubmitWitness => {
  const dir = dirname(jsonlPath);
  const marks = new Map<string, TranscriptMark>(
    [...new Set([jsonlPath, actualTranscript, ...(live ? [join(dir, `${live.sessionId}.jsonl`)] : [])].filter((p): p is string => !!p))]
      .map((p) => [p, markTranscript(p)] as const),
  );
  return {
    status: live?.status ?? "",
    submitted: (probe, since, enterAt) => {
      const now = sessionOnPane(homeDir, target);
      if (live && now && live.status !== "busy" && now.status === "busy" && now.statusUpdatedAt >= enterAt) return true;
      const p = now && join(dir, `${now.sessionId}.jsonl`);
      if (p && !marks.has(p)) marks.set(p, { path: p, offset: 0 });
      return submittedSince([...marks.values()], probe, since);
    },
    submittedEvent: (eventId, since) => submittedEventSince([...marks.values()], eventId, since),
  };
};

// Self-verifying inject. The cold-spawn race we guard against: paste lands
// but the trailing Enter is eaten while the TUI is still initializing, so
// the prompt sits typed-but-unsent. 校验策略见 injectViaTmuxText —— 以输入框
// 整块为判据, 粘贴只在「确凿看见框仍是空的」时才重来。
const injectViaTmux = async (target: string, text: string, images: string[], log: Logger, freshSpawn: boolean, backend: CliBackend, jsonlPath: string, bypassModalGuard = false, guard?: DispatchGuard, eventId?: string, expectedSessionId?: string, physicalGuard?: PhysicalInputGuard): Promise<InjectResult> => {
  const backendName = backend.name;
  log.info({ target, eventId, len: text.length, images: images.length, freshSpawn, backendName }, "mirror inject (tmux)");

  // 就绪门: pane 里得真有一个进入了交互态的 AI 会话, 才轮得到贴。先于 modal guard ——
  // 这一步只读注册表, 会话都不在时也就不必去 capture pane 找对话框了。
  const gate = await awaitSession(target, backend.homeDir, freshSpawn, log);
  if (!gate.ok) return gate;
  const tmuxRegistry = hasRegistry(backend.homeDir);
  const eventNeedsIdentity = !!eventId && !text.trimStart().startsWith("/");
  // codebuddy 的注册行有 pid/sessionId 却没有 tmux, 而且 sessionId 在会话内换 sid
  // (handoff / 续接) 后不更新 —— 只能证明「pane 里住着一个活的 CLI 进程」, 收件的
  // 会话以 mirror 自己绑定的那份为准 (expectedSessionId / jsonlPath)。
  const hostPid = !tmuxRegistry && backendName !== "codex" && eventNeedsIdentity
    ? await hostPidOnPane(target, backend.homeDir, freshSpawn ? SESSION_READY_TIMEOUT_MS : 0)
    : undefined;
  const paneIdentity = (): InputIdentity | undefined => {
    // A readable live-session registry is the physical pane authority. Codex's
    // SessionStart map is the fallback on installations without that registry.
    if (tmuxRegistry) {
      const session = sessionOnPane(backend.homeDir, target);
      return session ? { sessionId: session.sessionId, transcript: join(dirname(jsonlPath), `${session.sessionId}.jsonl`) } : undefined;
    }
    if (backendName === "codex") {
      const session = codexSessionForPane(target);
      return session ? { sessionId: session.sessionId, transcript: session.jsonlPath } : undefined;
    }
    if (hostPid && sessionOfPid(backend.homeDir, hostPid)) {
      const sessionId = expectedSessionId || basename(jsonlPath, ".jsonl");
      return { sessionId, transcript: jsonlPath };
    }
    return undefined;
  };
  const observedIdentity = paneIdentity();
  if (eventNeedsIdentity && (!observedIdentity?.sessionId || !observedIdentity.transcript)) {
    const reason = backendName === "codebuddy"
      ? "CodeBuddy pane hosts no live registered CLI process; refusing event injection before input exposure"
      : backendName === "codex"
        ? "Codex SessionStart pane identity is unavailable; refusing event injection before input exposure"
        : "Claude pane session identity is unavailable; refusing event injection before input exposure because the receiving session/transcript cannot be verified";
    return { ok: false, retryable: true, reason };
  }
  const initialIdentity = observedIdentity ?? (gate.live
    ? { sessionId: gate.live.sessionId, transcript: join(dirname(jsonlPath), `${gate.live.sessionId}.jsonl`) }
    : { transcript: jsonlPath });
  const witness = witnessFor(target, backend.homeDir, jsonlPath, gate.live, initialIdentity.transcript);
  let guardFailureReason = "dispatch guard rejected input";
  let inputGuardRejected = false;
  const boundGuard: DispatchGuard = (phase) => {
    // Resolve again at each physical paste/submit boundary. The mapping can
    // change after awaitSession or while an image is being staged.
    const current = paneIdentity();
    if (eventNeedsIdentity && (!current?.sessionId || !current.transcript)) {
      guardFailureReason = "receiving pane session identity became unavailable before input";
      inputGuardRejected = true;
      return false;
    }
    if (!current) return !eventNeedsIdentity && (!guard || guard(phase, { transcript: jsonlPath }));
    if (current.sessionId !== initialIdentity.sessionId || current.transcript !== initialIdentity.transcript) {
      guardFailureReason = "receiving pane session changed before input; refusing to attach event to a different session";
      inputGuardRejected = true;
      return false;
    }
    if (expectedSessionId && current.sessionId && current.sessionId !== expectedSessionId) {
      guardFailureReason = "receiving pane session no longer matches the queued event target";
      inputGuardRejected = true;
      return false;
    }
    const allowed = !guard || guard(phase, current);
    if (!allowed) {
      guardFailureReason = "dispatch guard withdrew permission before input";
      inputGuardRejected = true;
    }
    return allowed;
  };

  // Never type into a modal picker (see detectModalPicker). Checked before the
  // image pump too — a C-v into a picker is just as destructive as a paste.
  // 必须在按后端分流之前: 每个后端都有自己的原生确认框, 往任何一个里打字都会
  // 替用户点掉框并吞掉这条消息。放到 codebuddy 早退之后就等于只保护了 claude。
  // Escape hatch: WEZARD_MODAL_GUARD=0, in case a future TUI layout trips it.
  // askq「聊聊这个」的 text 动作带 bypassModalGuard —— 贴入目标就是这只面板。
  if (envOf("WEZARD_MODAL_GUARD") !== "0" && !bypassModalGuard) {
    const modal = await detectModalPicker(target);
    if (modal.modal) {
      log.warn({ target, title: modal.title, backendName }, "mirror inject: modal picker on pane, refusing to inject");
      const what = modal.title ? `「${modal.title}」` : "原生确认框";
      return {
        ok: false, modal: true,
        reason: `目标会话停在 CLI ${what} 等待确认,消息未送达。`
          + `(强行注入会替你点掉确认框并吞掉这条消息)`
          + `请到 tmux 里处理该确认框,或发 /stop 取消当前操作后重发。`,
      };
    }
  }

  // 图片注入策略按后端分流：
  //   claude / claude-internal —— 走 macOS 剪贴板 + Ctrl+V，TUI 收到 \x16 后
  //     直接读系统剪贴板的 PNGf flavor，附加为 image content block。
  //   codebuddy —— 它的 TUI 在 TMUX 环境下收到 C-v 后会先调
  //     syncTmuxToSystemClipboard()（执行 `tmux save-buffer - | pbcopy`），
  //     这会用 tmux buffer 的文本内容覆盖系统剪贴板，把 daemon 刚写入的
  //     PNGf flavor 冲掉（pbcopy 只写 public.utf8-plain-text，NSImage 读不到）。
  //     所以 codebuddy 走 C-v 必然失败 —— 改走 @<path> 文本提及，让 LLM
  //     调 Read 工具读图（Read 支持图片，见 codebuddy tools-reference.md）。
  //     v2.52.4 之后 @<path> 不自动转 image block，但 LLM 看到路径会 Read。
  // dispatch 已对 codebuddy 把 refs 合进 text (images 传空), 这里的
  // withImageRefs 是其它调用方直传 images 时的兜底 —— 幂等, 不会贴两份。
  if (backendName === "codebuddy") {
    return injectViaTmuxText(target, withImageRefs(text, images), log, freshSpawn, witness, boundGuard, eventId, bypassModalGuard, physicalGuard);
  }

  // Pump images first via clipboard+C-v so each one is attached as a separate
  // image content block. Each C-v needs a brief settle for Claude Code's TUI
  // to read the clipboard before the next overwrite. Fresh spawn extends.
  const IMG_SETTLE_MS = freshSpawn ? 700 : 350;
  let imagePasteMayHaveExposed = false;
  const pumped = images.length ? await withImageClipboard(async () => {
    for (const imgPath of images) {
      const paste = async (): Promise<{ ok: boolean; reason?: string }> => {
        const cb = await setMacClipboardImage(imgPath);
        if (!cb.ok) return cb;
        if (!boundGuard("paste")) return { ok: false, reason: guardFailureReason };
        // Once send-keys starts, a failed client result cannot prove C-v was
        // not delivered; preserve uncertainty to prevent duplicate attachments.
        imagePasteMayHaveExposed = true;
        const cv = await runTmux(["send-keys", "-t", target, "C-v"]);
        return cv.ok ? { ok: true } : { ok: false, reason: `tmux send-keys C-v failed: ${cv.stderr.slice(-200)}` };
      };
      // Cold Codex can ignore C-v before its composer exists. Do not submit
      // the text until the composer proves this attachment has landed.
      const result = backendName === "codex"
        ? await pasteVerifiedImage({ read: () => readInputBox(target), paste, valid: () => boundGuard("paste") })
        : await paste();
      if (!result.ok) {
        log.warn({ target, imgPath, reason: result.reason }, "mirror inject: image not confirmed, refusing text submission");
        return result;
      }
      // Attachment rendering can precede the TUI finishing its paste handler.
      // Preserve the key settle interval before another C-v or text paste.
      await sleep(IMG_SETTLE_MS);
      log.info({ target, imgPath, verified: backendName === "codex" }, "mirror inject: image attached");
    }
    return { ok: true };
  }) : { ok: true };
  if (!pumped.ok) return imagePasteMayHaveExposed
    ? { ...pumped, ...(inputGuardRejected ? { reason: guardFailureReason } : {}), uncertain: true, retryable: false }
    : { ...pumped, ...(inputGuardRejected ? { reason: guardFailureReason } : {}), uncertain: false, retryable: true };

  // Image-only message: TUI input box now holds the attached images; press
  // Enter and we're done. No fingerprint to verify (the input itself is binary
  // image refs, not text).
  if (!text) {
    if (images.length === 0) return { ok: true };
    if (!boundGuard("submit")) return { ok: false, reason: "submit canceled by dispatch guard" };
    const e = await runTmux(["send-keys", "-t", target, "Enter"]);
    return e.ok ? { ok: true } : { ok: false, reason: `tmux send-keys Enter failed: ${e.stderr.slice(-200)}` };
  }

  return injectViaTmuxText(target, text, log, freshSpawn, witness, boundGuard, eventId, bypassModalGuard, physicalGuard);
};

// 图片以 @<path> 文本提及的形式进会话 (codebuddy 的 tmux 路径、一切 spawn 路径)。
// 提升为共享 helper: dispatch 侧的印章 / 回显去重 / turn 记录必须拿到与 inject
// 完全相同的字符串, 否则落盘行认不出是自己注入的。
const withImageRefs = (text: string, images: readonly string[]): string => {
  const refs = images.map((p) => `@${p}`).join("\n");
  return refs ? (text ? `${refs}\n${text}` : refs) : text;
};

// 文本 paste + Enter 提交 + 自校验。从 injectViaTmux 抽出来，让 codebuddy
// 后端的 @<path> 回退路径也能复用同样的 paste-verify 逻辑。
//
// 贴 —— 只有 pane 知道 (未提交的输入不落任何盘), 以**输入框整块**为准 (parseInputBox),
// 指纹只是认不出布局时的退路:
//   1. 框里已经躺着这段文本 (上一次注入回车被吞 / 被 watchdog 掐断) → 不再贴第二份, 直接提交。
//   2. 贴完轮询「框变了」→ 粘贴已被 TUI 消化 (折叠成占位符也算)。这是个**正**信号,
//      只有确凿看见框仍是贴之前的样子、且会话也没收到这段话, 才重贴 —— 存疑一律不重贴,
//      多贴一次的代价 (两份提示叠进同一个输入框) 远高于少贴一次。
// 交 —— 先问会话证人 (注册表 busy 翻转 / jsonl 新落的提交行), 确认了就完事, 不碰 pane;
// 证人不作声 (忙时排队、slash 命令、无注册表的后端) 才看框回没回到贴之前的样子。
// 框认得出来时这条判据可信, 于是允许多补回车 (空框上的回车在 CLI 里是 no-op);
// 每次补之前再问一遍证人, 已提交就不补。
const injectViaTmuxText = async (target: string, text: string, log: Logger, freshSpawn: boolean, witness: SubmitWitness = NO_WITNESS, guard?: DispatchGuard, eventId?: string, bypassModalGuard = false, physicalGuard?: PhysicalInputGuard): Promise<InjectResult> => {
  // Warm pane: tight timings, low latency. Fresh spawn (claude --resume just
  // started, transcript still loading): extended timings — bracketed-paste
  // end can take 4-7s to be honored on a cold TUI. Only the fresh-spawn path
  // pays the latency cost.
  const PASTE_VERIFY_MS = freshSpawn ? 6000 : 2500;
  // 粘贴落定的等待**上限**, 不是固定 sleep: 框认得出来时按 SETTLE_POLL_MS 轮询
  // 「内容已落进输入框且不再变」, 一满足就回车 (见 pasteSettled)。
  const POST_PASTE_SETTLE_MS = freshSpawn ? 1500 : 400;
  const SETTLE_POLL_MS = 50;
  const POST_PASTE_SETTLE_FALLBACK_MS = freshSpawn ? 2500 : 700;
  const CLEARED_TIMEOUT_MS = freshSpawn ? 4000 : 1500;
  const RETRY_SETTLE_MS = freshSpawn ? 1500 : 800;
  // 回车后先只问证人这么久: CC 提交即落盘, 通常 <200ms。证人注定不作声的场合
  // (会话正忙 → 只是排队; slash 命令 → 不一定落 user 行) 不空等, 直接看框。
  const witnessQuiet = witness.status === "" || witness.status === "busy" || text.trimStart().startsWith("/");
  const WITNESS_ONLY_MS = witnessQuiet ? 0 : freshSpawn ? 2500 : 1000;
  const requireEventEvidence = !!eventId && !text.trimStart().startsWith("/");
  // 粘贴迟到的追加观察窗: 只走在「本来就要判 uncertain」的那条路上, 正常注入不付这笔。
  const LATE_LAND_MS = 15_000;
  const LATE_POLL_MS = 250;

  const { headFp, tailFp } = fingerprints(text);
  const probe = probeOf(text);
  const POLL_MS = 100;
  const stripWs = (s: string): string => s.replace(/\s+/gu, "");
  // 时间门往前放 1s: jsonl 的 timestamp 与本机时钟同源, 只差写盘的毫秒。
  const since = Date.now() - 1000;
  let enterAt = Number.POSITIVE_INFINITY;
  let confirmed = false;
  const submitted = (): boolean => {
    const yes = requireEventEvidence
      ? witness.submittedEvent(eventId!, since) : witness.submitted(probe, since, enterAt);
    if (yes && !confirmed) {
      confirmed = true;
      log.info({ target, eventId, enterToEvidenceMs: Number.isFinite(enterAt) ? Date.now() - enterAt : undefined }, "mirror inject: submission confirmed");
    }
    return yes;
  };

  // 贴之前框里是什么: 空框、幽灵提示 (`Try "how do I log an error?"`)、甚至用户
  // 自己敲了一半的字 —— 一律作为基线, 免得去维护一张「哪些文案算空」的清单。
  const pre = await readPaneInput(target);
  const preBox = pre.box;
  // 贴之前队列里已有几份同样开头的 (同一段文本上次排进去了 / 兄弟回执同开头): 只认新增的。
  const preQueued = queuedCopies(pre.cap, text);
  // 基线读不出来 (框被模态顶掉 / 正在重绘) 就整条退回指纹法: 没有基线,「框变了」
  // 无从谈起, 而把幽灵提示 (`Try "…"`) 误当成「贴进去了」会让这条消息静静消失。
  const boxVerify = preBox.known;
  // 去重: 框里已经是这段文本 —— 上一次注入贴上了却没交出去。再贴就是两份。
  const alreadyTyped = boxVerify && Boolean(probe) && stripWs(preBox.body).includes(probe);
  // 提交后框该回到的样子: 正常是贴之前的基线; 文本本就在框里时基线就是它, 只能以「空」为准。
  const baseBody = alreadyTyped ? "" : preBox.body;
  let landedBody: string | undefined = alreadyTyped ? preBox.body : undefined;
  /** 框里还是贴之前那样 (或彻底空了) = 我们的文本不在框里。 */
  const boxIntact = (b: InputBox): boolean => boxVerify && b.known && (b.body === "" || b.body === baseBody);

  const loadAndPaste = async (): Promise<InjectResult> => {
    const start = Date.now();
    const result = await pasteTmuxBuffer(target, text, async () => (!physicalGuard || await physicalGuard("paste")) && (!guard || guard("paste")));
    log.info({ target, eventId, tmuxPasteMs: Date.now() - start, boxVerify, ok: result.ok }, "mirror inject: paste completed");
    return result;
  };
  const landed = (cap: string, box: InputBox): boolean => {
    const seen = box.known ? (boxVerify ? !boxIntact(box) : box.body !== "") : Boolean(headFp) && stripWs(cap).includes(headFp);
    // Bind recovery to the first observed paste, not arbitrary contents found
    // after settling: another writer may have replaced the draft meanwhile.
    if (seen && box.known && landedBody === undefined) landedBody = box.body;
    return seen;
  };

  // 框认得出来 → 看它变没变; 认不出来 → 退回宽窗口找 headFp (长文本会换行,
  // 头部可能在框顶, 所以窗口要宽)。
  const sawLanded = async (timeoutMs: number): Promise<boolean> => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const { cap, box } = await readPaneInput(target);
      // A redraw can hide the baseline. Once the composer reappears, its
      // nonempty body also proves landing of a collapsed paste.
      if (landed(cap, box)) return true;
      await sleep(POLL_MS);
    }
    return false;
  };

  /** 粘贴过了 PASTE_VERIFY_MS 还没露面, 再盯一阵, 直到四者之一: 会话已收下 / 框变了 (迟到落地) /
   *  到点时框认得出且原样 (确实没进框) / 到点时框仍认不出 (无从判断)。 */
  const lateLanding = async (timeoutMs: number, t0 = Date.now()): Promise<"submitted" | "landed" | "intact" | "unknown"> => {
    if (submitted()) return "submitted";
    const { cap, box } = await readPaneInput(target);
    if (landed(cap, box)) return "landed";
    if (Date.now() - t0 >= timeoutMs) return box.known ? "intact" : "unknown";
    await sleep(LATE_POLL_MS);
    return lateLanding(timeoutMs, t0);
  };

  /** 回车后它进了 CodeBuddy 的待发队列 (见 queuedCopies) —— 提交已确凿, 只是还没落盘。 */
  const queued = async (): Promise<boolean> => queuedCopies((await readPaneInput(target)).cap, text) > preQueued;

  // 窄窗口 = 只有输入框本身。tailFp 紧挨光标, 提交前必在窗内、提交后消失。
  // 仅用于 parseInputBox 认不出布局的后端。
  const inputBoxStillHasTail = async (): Promise<boolean> => {
    const pane = await captureUndimmed(target, 5);
    return Boolean(tailFp) && stripWs(pane).includes(tailFp);
  };

  let pasteSeen = alreadyTyped;
  let pastedAt = Date.now();
  if (alreadyTyped) {
    // Existing text is already exposed, even if permission was just withdrawn.
    if (physicalGuard && !(await physicalGuard("submit"))) return { ok: false, uncertain: true, reason: "original handoff CLI identity changed before existing input submission" };
    if (guard && !guard("paste")) return { ok: false, uncertain: true, reason: "existing input submission canceled by dispatch guard" };
    log.warn({ target, headFp }, "mirror inject: 输入框里已有这段文本 (上次未提交) — 不重贴, 直接提交");
  } else {
    const r = await loadAndPaste();
    if (!r.ok) return r;
    pastedAt = Date.now();
    // An unknown layout cannot verify collapsed text by fingerprint. Bound
    // that inconclusive probe by the catch-up budget instead of waiting 6s
    // and then sleeping another 2.5s before the first Enter.
    pasteSeen = await sawLanded(boxVerify ? PASTE_VERIFY_MS : POST_PASTE_SETTLE_FALLBACK_MS);
  }
  if (!pasteSeen && requireEventEvidence) {
    // 事件注入不重贴, 但也绝不能把一份可能已进框的粘贴撂下不交: CodeBuddy 在轮次交接 (提交 /
    // 收尾的 hook、摘要) 时会把粘贴的渲染拖过 PASTE_VERIFY_MS, 撂下的那份等 TUI 缓过来才冒出,
    // 被下一次注入接在后面一起回车 —— 两件事并成一行提交 (2026-10-14 两起: 人话 + 回执)。
    // 所以先多等它一阵; 认不出框 ≠ 框是空的, 那种情况照样回车, 交给证人判。
    const late = await lateLanding(LATE_LAND_MS);
    if (late === "submitted") return { ok: true };
    if (late === "intact") {
      log.warn({ target, headFp, waitedMs: Date.now() - pastedAt }, "mirror inject: 粘贴始终没进框, 事件不重贴");
      return { ok: false, uncertain: true, reason: "composer is empty but this event is absent from the transcript; delivery remains uncertain and will not be pasted again" };
    }
    pasteSeen = late === "landed";
    log.warn({ target, headFp, late, waitedMs: Date.now() - pastedAt }, "mirror inject: 粘贴迟到, 按迟到结果继续提交");
  } else if (!pasteSeen) {
    const box = await readInputBox(target);
    const empty = boxVerify && box.known ? boxIntact(box) : !(await inputBoxStillHasTail());
    if (submitted()) {
      // 框看着空, 是因为粘贴连同某次回车一起被收下了 —— 再贴就是第二份。
      log.info({ target }, "mirror inject: 会话已收到这段文本, 不重贴");
      return { ok: true };
    }
    if (!empty) {
      log.warn({ target, headFp, boxKnown: box.known }, "mirror inject: 粘贴未验证但输入框非空 — 首次粘贴已落地, 不重贴");
      pasteSeen = true;
    } else if (boxVerify && box.known) {
      log.warn({ target, headFp, boxKnown: box.known }, "mirror inject: 输入框确认为空, 重贴一次");
      await sleep(RETRY_SETTLE_MS);
      if (submitted()) return { ok: true };
      const r = await loadAndPaste();
      if (!r.ok) return r;
      pastedAt = Date.now();
      pasteSeen = await sawLanded(PASTE_VERIFY_MS);
    } else {
      // Missing fingerprints are not proof of an empty composer: other TUIs
      // may collapse pasted text. Never duplicate a paste on that evidence.
      log.warn({ target, headFp }, "mirror inject: 输入框布局未知, 不重贴未确认的粘贴");
    }
  }

  // 粘贴落定 = 框里是我们的内容, 且连续两次读到同一个样子 —— TUI 已把整段粘贴
  // (bracketed-paste end 在内) 消化完, 紧跟的回车不会被并进粘贴。实测冷启动的
  // pane 上粘贴 40–210ms 即落定, 此前这里固定睡 1500ms。到上限仍没等到就照旧
  // 回车 (与原先睡满等价), 回车被吞由下面的证人 + 补回车兜底。
  const pasteSettled = async (maxMs: number, prev?: string, t0 = Date.now()): Promise<boolean> => {
    if (Date.now() - t0 >= maxMs) return false;
    const box = await readInputBox(target);
    const body = box.known && !boxIntact(box) ? box.body : undefined;
    if (body !== undefined && body === prev) return true;
    await sleep(SETTLE_POLL_MS);
    return pasteSettled(maxMs, body, t0);
  };

  // Bracketed-paste end + TUI catch-up. 框认不出来 / 粘贴没被看见时没有条件可查,
  // 维持固定等待 (fresh respawn: claude --resume is still loading the transcript)。
  if (!alreadyTyped) {
    if (pasteSeen) await pasteSettled(POST_PASTE_SETTLE_MS);
    else await sleep(Math.max(0, POST_PASTE_SETTLE_FALLBACK_MS - (Date.now() - pastedAt)));
  }

  const sendEnter = async (): Promise<{ ok: boolean; reason?: string; transport?: boolean }> => {
    // A picker can open after the pre-paste gate, especially during a delayed
    // render. Check again before every Enter; askq text entry keeps its bypass.
    if (envOf("WEZARD_MODAL_GUARD") !== "0" && !bypassModalGuard) {
      const modal = await detectModalPicker(target);
      if (modal.modal || !modal.screen.trim())
        return { ok: false, reason: "native picker or unreadable pane before submission; refusing Enter" };
    }
    if (submitted()) return { ok: true };
    if (landedBody !== undefined) {
      const box = await readInputBox(target);
      if (!box.known || box.body !== landedBody)
        return { ok: false, reason: "composer changed after paste verification; refusing Enter" };
    }
    if (physicalGuard && !(await physicalGuard("submit"))) return { ok: false, reason: "original handoff CLI identity changed before submit" };
    if (guard && !guard("submit")) return { ok: false, reason: "submit canceled by dispatch guard" };
    if (tailFp && !Number.isFinite(enterAt)) {
      enterAt = Date.now();
      log.info({ target, eventId, pasteToEnterMs: enterAt - pastedAt, pasteSeen, boxTrusted, freshSpawn }, "mirror inject: first Enter");
    }
    const e = await runTmux(["send-keys", "-t", target, "Enter"]);
    if (e.ok) return { ok: true };
    // tmux 卡住 (timeout) 时这记回车可能已被服务端收下、只是迟到落地 —— 与「提交未证实」
    // 同路处理 (证人/框核验决定补不补), 不能立刻判不确定把整条注入打成 ✗ (2026-11-12:
    // wedged server 一口气打死了 /new 和一批注入)。其他失败 (pane 没了等) 维持立即返回。
    return e.timedOut
      ? { ok: false, transport: true, reason: `tmux send-keys timed out: ${e.stderr.slice(-200)}` }
      : { ok: false, reason: `tmux send-keys failed: ${e.stderr.slice(-200)}` };
  };
  const cleared = async (): Promise<boolean> => {
    const box = await readInputBox(target);
    return box.known ? (boxVerify ? boxIntact(box) : box.body === "") : !(await inputBoxStillHasTail());
  };
  /** 证人先答; 它的窗口过了还不作声, 才每轮加看一眼框。 */
  const waitForSubmit = async (timeoutMs: number): Promise<boolean> => {
    const t0 = Date.now();
    const budget = Math.max(timeoutMs, WITNESS_ONLY_MS + 500);
    while (Date.now() - t0 < budget) {
      await sleep(POLL_MS);
      if (submitted()) return true;
      if (Date.now() - t0 < WITNESS_ONLY_MS) continue;
      if (await queued()) return true;
      // An unchanged empty composer proves submission only after we actually
      // saw this paste land. Otherwise a swallowed paste produces a false ACK.
      if (!requireEventEvidence && pasteSeen && (await cleared())) return true;
    }
    return false;
  };
  /** 回车后的证据也是会迟到的 —— 粘贴有迟到窗, 提交同样要有。
   *  CodeBuddy 的 user 行按「接受输入的时刻」打时间戳、却要等 TUI 把这一轮消化完才落盘: 忙时
   *  能晚好几秒 (2026-10-14 h687c3a5 实测: 标记 23:06:50.834 写进转录, 但 CLEARED_TIMEOUT_MS 的
   *  1.5s 窗内读不到, 于是判成「框空了却没有这一笔」, 往群里发了一条 ✗ —— 消息其实到了, 还被并进
   *  同一秒另一条注入的提交里)。判据是「宽限到 LATE_LAND_MS 仍没有」, 不是「1.5s 内还没看到」。 */
  const lateEvidence = async (timeoutMs: number, t0 = Date.now()): Promise<boolean> => {
    if (submitted()) return true;
    if (await queued()) return true;
    if (Date.now() - t0 >= timeoutMs) return false;
    await sleep(LATE_POLL_MS);
    return lateEvidence(timeoutMs, t0);
  };

  if (!pasteSeen) log.warn({ target }, "mirror inject: paste unverified, requiring session submission evidence");
  if (!tailFp) {
    // empty/whitespace text — nothing to verify, fire once and go.
    const e = await sendEnter();
    return e.ok ? { ok: true } : e;
  }

  // 回车可能被冷启动中的 TUI 吞掉 (框里躺着没提交的提示)。框认得出来时判据可信,
  // 多补一次; 认不出来时维持原来的「只补一次」, 免得判据出错往真实对话里灌回车。
  const pendingBox = await readInputBox(target);
  const boxTrusted = boxVerify && pendingBox.known;
  // An event may retry Enter only while the very same landed composer remains.
  // Empty/unknown/changed boxes need transcript evidence, never another paste
  // or a blind Enter that could confirm a newly opened native picker.
  const pendingBody = pasteSeen && pendingBox.known && pendingBox.body === landedBody
    ? landedBody : undefined;
  const attempts = requireEventEvidence ? pendingBody ? 3 : 1 : boxTrusted ? 3 : 2;
  for (let i = 0; i < attempts; i++) {
    if (i > 0) {
      await sleep(RETRY_SETTLE_MS);
      if (submitted()) return { ok: true }; // 迟到的确认 —— 补的这一下会落在空框上, 省了
      if (requireEventEvidence) {
        const box = await readInputBox(target);
        if (!box.known || box.body !== pendingBody) break;
      }
      log.warn({ target, tailFp, attempt: i + 1 }, "mirror inject: 回车后输入框未清空, 再补一次");
    }
    const e = await sendEnter();
    if (!e.ok) {
      if (!e.transport) return e;
      // Enter 超时 (tmux wedged): 可能迟到落地。迟到窗口内只认证据; 没证据就继续循环 ——
      // 下一轮先核实框里仍是同一段文本再补回车 (与未证实提交同一条防重复约束)。
      log.warn({ target, tailFp, attempt: i + 1, reason: e.reason }, "mirror inject: Enter 超时, 先等迟到证据再决定补不补");
      if (await lateEvidence(LATE_LAND_MS)) return { ok: true };
      continue;
    }
    if (await waitForSubmit(CLEARED_TIMEOUT_MS)) return { ok: true };
    if (requireEventEvidence && await cleared()) {
      if (await lateEvidence(LATE_LAND_MS)) return { ok: true };
      // 宽限用完仍没有这一笔的证据才是真不确定 —— 这条会以 `[mirror] ✗` 的面目出现在
      // 问话的那个群里, 所以留一行日志, 免得事后只剩群里那句话可查。
      log.warn({ target, eventId, freshSpawn, boxTrusted, witness: witness.status }, "mirror inject: 框空了且转录里始终没有这一笔, 判不确定并停止重贴");
      return { ok: false, uncertain: true, reason: "composer cleared without this event's transcript marker; delivery remains uncertain and will not be resubmitted" };
    }
  }
  if (submitted() || await queued()) return { ok: true };

  if (requireEventEvidence && await cleared()) {
    if (await lateEvidence(LATE_LAND_MS)) return { ok: true };
    log.warn({ target, eventId, freshSpawn, boxTrusted, witness: witness.status }, "mirror inject: 框空了且转录里始终没有这一笔, 判不确定并停止重贴");
    return { ok: false, uncertain: true, reason: "composer cleared without this event's transcript marker; delivery remains uncertain and will not be resubmitted" };
  }

  // 补到头仍没证据: 可能只是渲染/落盘迟到, 也可能根本没提交。
  // 保留 uncertain 阻止重贴, 但不能让只看 ok 的调用方把它当成已送达。
  // 冷 TUI 的框布局未知时也可能已经提交；同样等原生事件见证，期间不再输入。
  if (requireEventEvidence && await lateEvidence(LATE_LAND_MS)) return { ok: true };
  log.warn({ target, tailFp, freshSpawn, boxTrusted, witness: witness.status }, "mirror inject: submission unconfirmed, stopping input");
  return { ok: false, uncertain: true, reason: "暂时无法确认目标会话是否收到消息，已停止继续输入；为避免重复执行，不会自动重发" };
};

const injectViaSpawn = async (args: InjectArgs): Promise<InjectResult> => {
  const { text, images = [], cfg, log, sessionId, jsonlPath } = args;
  const backend = backendForPath(jsonlPath);
  const bin = backend.bin;
  let cwd = expandHome(cfg.wrc.cwd);
  let codexArgs: string[] = [];
  if (backend.name === "codex") {
    try {
      const fd = openSync(jsonlPath, "r");
      let head: string;
      try { const buf = Buffer.alloc(256 * 1024); head = buf.subarray(0, readSync(fd, buf, 0, buf.length, 0)).toString("utf8"); }
      finally { closeSync(fd); }
      const meta = JSON.parse(head.split("\n", 1)[0]!).payload;
      if (typeof meta?.cwd === "string") cwd = meta.cwd;
      const hookEntry = fileURLToPath(new URL("../cli/codex-hook.js", import.meta.url));
      const { loadConfig } = await import("../shared/config.js");
      const command = codexHookCommand(loadConfig().sourcePath, daemonSocketPath(cfg), hookEntry);
      codexArgs = await codexHookLaunchArgs(bin, cwd, command, cfg.approval.hookTimeoutSec + 10, cfg.approval.enabled);
    } catch (e) { return { ok: false, reason: `Codex resume setup failed: ${(e as Error).message}` }; }
  }
  // Spawn-mode (no live TTY) can't do clipboard+C-v — fall back to `@<path>`,
  // which Claude parses at submit time and inlines as image content blocks
  // without a model-decided Read tool turn.
  const finalText = withImageRefs(text, images);
  const eventMark = args.eventId && !text.trimStart().startsWith("/") ? markTranscript(jsonlPath) : undefined;
  const eventSince = Date.now() - 1000;
  // 没有活 pane 的会话按会话注入 hook (不再靠全机注册): 这里的工具调用同样要出卡。
  const hookArgs = (() => {
    if (backend.name === "codex") return [];
    try { return sessionHookArgs(backend.name, prepareSessionHooks(expandHome(cfg.daemon.stateDir), cfg.approval.hookTimeoutSec)); }
    catch (e) { log.warn({ err: (e as Error).message }, "mirror inject: session hook injection failed — falls back to the CLI's own permission flow"); return []; }
  })();
  // 没有活 pane 的一次性注入也是 wezard 的会话: skill 同样按会话挂上, 不留全局痕迹。
  const skillArgs = (() => {
    if (backend.name === "codex") return [];
    try {
      const spec = prepareSessionSkills(expandHome(cfg.daemon.stateDir));
      return spec ? sessionSkillArgs(backend.name, spec) : [];
    } catch (e) {
      log.warn({ err: (e as Error).message }, "mirror inject: session skill injection failed");
      return [];
    }
  })();
  const cliArgs = backend.name === "codex" ? ["exec", "resume", "--json", ...codexArgs,
    ...cfg.wrc.extraArgs.filter((arg) => !arg.startsWith("--disallowedTools")),
    ...images.flatMap((path) => ["--image", path]), sessionId, text] : [
    "-p",
    finalText,
    ...hookArgs,
    ...skillArgs,
    "--resume",
    sessionId,
    "--output-format",
    "stream-json",
    "--verbose",
    ...cfg.wrc.extraArgs,
  ];
  log.info({ sessionId, bin, len: text.length }, "mirror inject");
  if (args.guard && !args.guard("submit", { sessionId, transcript: jsonlPath })) return { ok: false, reason: "spawn canceled by dispatch guard" };
  return new Promise((resolve) => {
    const proc = spawn(bin, cliArgs, {
      cwd,
      // headless 这条也是 wezard 发起的会话: 带上归属标记, 它的工具调用才走 IM
      // 审批 (缺了它 hook 会当成别人的会话交回本地 CLI —— 而这里根本没有 TTY 可点)。
      env: {
        ...process.env, PATH: augmentedPath(process.env.PATH),
        ...envBoth("WEZARD_MANAGED", "1"),
        ...envBoth("WEZARD_DAEMON_SOCK", daemonSocketPath(cfg)),
        ...envBoth("WEZARD_STATE_DIR", expandHome(cfg.daemon.stateDir)),
        ...envBoth("WEZARD_HOOK_TIMEOUT", String(cfg.approval.hookTimeoutSec)),
        // tclaude 的更新检查 / 提示只属于人手交互会话, wezard 的一次性注入不参与。
        ...(backend.name === "tclaude" ? { TCLAUDE_SKIP_UPDATE: "1" } : {}),
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderrTail = "";
    let spawnError: Error | undefined;
    proc.on("error", (err) => {
      spawnError = err;
    });
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-1500);
    });
    proc.on("close", (code) => {
      if (spawnError) {
        log.error({ err: spawnError.message }, "mirror spawn error");
        resolve({ ok: false, reason: `spawn ${bin}: ${spawnError.message}` });
        return;
      }
      if (code !== 0) {
        log.error({ code, stderrTail: stderrTail.slice(-400) }, "mirror inject non-zero");
        resolve({ ok: false, reason: `${bin} exited ${code}: ${stderrTail.slice(-300)}` });
        return;
      }
      if (eventMark && args.eventId && !submittedEventSince([eventMark], args.eventId, eventSince)) {
        resolve({ ok: false, uncertain: true, reason: "CLI exited successfully but this event's transcript marker is absent; delivery remains uncertain" });
        return;
      }
      resolve({ ok: true });
    });
  });
};

const inject = async (args: InjectArgs): Promise<InjectResult> => {
  const target = (args.tmuxTarget ?? "").trim();
  if (!target) {
    if (args.requireIdle) return { ok: false, retryable: true, reason: "idle delivery requires a live pane" };
    try {
      if (args.guard && !args.guard()) return { ok: false, retryable: true, reason: "spawn permission withdrawn" };
      const text = args.prepareText?.() ?? args.text;
      let activated = false;
      const result = await injectViaSpawn({ ...args, text, guard: (phase, identity) => {
        if (args.guard && !args.guard(phase, identity)) return false;
        if (phase && !activated) { activated = true; args.beforeInput?.(); }
        return true;
      } });
      return result.ok ? result : { ...result, uncertain: true };
    } catch (error) { return { ok: false, uncertain: true, reason: String(error) }; }
  }
  let exposed = false;
  const classify = (result: InjectResult): InjectResult => result.ok ? result
    : result.uncertain || exposed ? { ...result, uncertain: true, retryable: false }
      : { ...result, retryable: true };
  try {
    return classify(await withPaneInput(target, async (live) => {
      // Busy and unknown are both a deferred delivery. Never hold the input
      // lock while waiting for a model's whole turn to finish.
      const idleApproved = !args.requireIdle || await args.requireIdle();
      if (!idleApproved) return { ok: false, reason: "target has no confirmed idle evidence" };
      const text = args.prepareText?.() ?? args.text;
      const guard: DispatchGuard = (phase, identity) => {
        if (!live() || (!exposed && !idleApproved) || (args.guard && !args.guard(phase, identity))) return false;
        if (phase && !exposed) { exposed = true; args.beforeInput?.(); }
        return true;
      };
      const physicalGuard: PhysicalInputGuard = async (phase) =>
        (!args.requireIdle || phase !== "paste" || await args.requireIdle())
        && (!args.physicalGuard || await args.physicalGuard(phase));
      return injectViaTmux(target, text, args.images ?? [], args.log, args.freshSpawn ?? false, backendForPath(args.jsonlPath), args.jsonlPath, args.bypassModalGuard ?? false, guard, args.eventId, args.sessionId, physicalGuard);
    }, { guard: args.guard }));
  } catch (error) {
    return classify({ ok: false, reason: String(error) });
  }
};

// ── Per-session injection queue ───────────────────────────────────────
type Job = () => Promise<void>;
const queues = new Map<string, Promise<void>>();
/** Ceiling for one whole inject job (respawn + paste + submit verification).
 *  Worst legitimate case is a cold `--resume` respawn (~8s) plus a fresh-spawn
 *  inject with both paste re-try and both cleared-polls (~30s), so 90s is ~2.5x
 *  headroom. Past that the job is wedged, and holding the queue is strictly
 *  worse than dropping the turn: every later message in that chat would queue
 *  behind it forever. Well under brief's 350s bubble ceiling so the user still
 *  gets an error bubble rather than a silent stream timeout. */
const INJECT_JOB_TIMEOUT_MS = 90_000;
/** 没有绑定的 pane 静默多久才算孤儿。刚 spawn、还没 attach 的 pane (并发 fan-out 时
 *  别人的 sweep 会撞见它) 在这段时间里一直有输出, 远大于一次 spawn → attach 的耗时。 */
const ORPHAN_GRACE_MS = 10 * 60_000;
/** pane 上限回收里「最近有人说过话」的口径: transcript 一天内动过的 target 只 detach
 *  不 kill —— pane 和 CLI 留着 (绑定也没动), 下一条消息 / 下次 reload 按 %N 或窗口名+pid
 *  直接认回; 为省内存把活会话整个换代码, 代价是 --resume fork 一代新 jsonl。 */
const RECENT_TALK_MS = 24 * 3600_000;
// 投递等一个出生落定的上限 (boundOrRestored): 盖住 spawnTmux 等 TUI 就绪的那段, 卡死的出生不挂住投递。
const BIRTH_WAIT_MS = 90_000;
/** ps 的 `etime` ([[dd-]hh:]mm:ss) → 秒; 认不出 = NaN。 */
const etimeSec = (s: string): number => {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(s);
  if (!m) return Number.NaN;
  const [d = 0, h = 0, mi = 0, se = 0] = m.slice(1).map((x) => Number(x ?? 0));
  return ((d * 24 + h) * 60 + mi) * 60 + se;
};
/** `ps -axo pid,ppid,etime` 快照: parent→children 表 + 每个进程的已运行秒数。
 *  pane_pid 是 shell, CLI 是它的子孙, 「pane 里住着活会话吗」要沿进程树往下认;
 *  etimes 给孤儿宽限用 —— codebuddy 的 TUI 空闲也持续重绘, window_activity 永远是
 *  「刚动过」, 只有进程年龄分得清「刚 spawn 还没 attach」和「攒了几周的尸体」。
 *  用 `etime` 不用 `etimes`: macOS 的 BSD ps 没有 etimes (`keyword not found`, 整表空,
 *  宽限随之失效、新生 pane 生出就被当孤儿杀), etime 是 BSD/GNU 都认的。
 *  ps 失败 = 空表, 孤儿判定随之全 miss: 认不出就不收, 永远朝不杀的方向失败。 */
interface PsSnap { kids: Map<number, number[]>; etimes: Map<number, number>; commands: Map<number, string> }
const psSnap = (): Promise<PsSnap> =>
  new Promise((resolve) => {
    const p = spawn("ps", ["-axo", "pid=,ppid=,etime=,comm="], { env: { ...process.env, PATH: augmentedPath(process.env.PATH) }, stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    p.stdout?.on("data", (c: Buffer) => (out += c.toString("utf8")));
    const done = (): void => {
      const kids = new Map<number, number[]>();
      const etimes = new Map<number, number>();
      const commands = new Map<number, string>();
      for (const line of out.split("\n")) {
        const [pidS = "", ppidS = "", etS = "", ...command] = line.trim().split(/\s+/);
        const pid = Number(pidS), ppid = Number(ppidS), et = etimeSec(etS);
        if (!pid || !ppid) continue;
        commands.set(pid, command.join(" "));
        const arr = kids.get(ppid);
        if (arr) arr.push(pid); else kids.set(ppid, [pid]);
        if (!Number.isNaN(et)) etimes.set(pid, et);
      }
      resolve({ kids, etimes, commands });
    };
    p.on("close", done);
    p.on("error", () => resolve({ kids: new Map(), etimes: new Map(), commands: new Map() }));
  });
/** Drop a session's queue chain. A hung job can't be cancelled (it's parked in a
 *  tmux read), but detaching the chain means the NEXT message doesn't inherit
 *  its deadlock. Pair with an injectGen bump so the zombie can't act when it
 *  eventually returns. */
const abortInjectQueue = (key: string): void => {
  queues.delete(key);
};
const enqueue = (key: string, job: Job): Promise<void> => {
  const prev = queues.get(key) ?? Promise.resolve();
  const next = prev.then(job, job).catch(() => undefined);
  queues.set(
    key,
    next.finally(() => {
      if (queues.get(key) === next) queues.delete(key);
    }),
  );
  return next;
};

// ── Public bridge API ─────────────────────────────────────────────────
export interface MirrorDeps {
  cfg: Config;
  log: Logger;
  /** 企微 client: 只剩两类过渡用法 —— ① 非 brief 的 typewriter 流 (replyStream 非终态 / replyStreamWithCard, 契约 Placeholder 表达不了),
   *  ② 没注入 `transports` 时拿它包一个企微 Transport (接线前的企微路径)。integrate 接线后只剩 ①。 */
  client: WSClient;
  /** 传输入口 (registry 的 of(room))。省略 = 接线前: 用 createWecomTransport 包上面的 client, 微信等企微不认的 room 退回 client 补丁栈。 */
  transports?: Pick<TransportRegistry, "of">;
  store: MirrorStore;
  /** 轮终事件 (非 soft turn_end, 同 target 同轮一次): room 侧据此 hub.onIdle (wiring C)。 */
  onTurnEnd?: (target: string) => void;
  /** 身份级工作区 (新群引导给管家落的 workspace; "" = 没记)。newSession 在这个 target 还没有
   *  任何会话 / 绑定记录时用它, 压过聊天兜底与 cfg.wrc.cwd —— 哪条入口起的首个会话都一样。 */
  identityWorkspace?: (target: string) => string;
  /** 注入头 #hash8 → room 全 id (reload 接回一轮的频道; room 块创建晚于 bridge, 用惰性口)。 */
  roomOfHash?: (hash: string) => string | undefined;
  sendFrozen?: (channel: string, content: string, stream?: { frame: WsFrameHeaders; id: string }) => Promise<unknown>;
}

export interface MirrorDispatchArgs {
  eventId?: string;
  identity?: string;
  originalAt?: number;
  guard?: DispatchGuard;
  onSubmitted?: (r: InjectResult) => void;
  principal: string;
  text: string;
  /** Absolute paths to image files. Tmux mode pumps each via macOS clipboard +
   *  Ctrl+V (matches Claude Code's documented image paste path → image content
   *  block, NO Read tool turn). Spawn-mode falls back to `@<path>` prepended
   *  to text so the headless `claude --resume -p` reads the file at submit. */
  images?: string[];
  frame: WsFrameHeaders;
  streamId: string;
  /** 入站句柄 (HumanLine.handle): 占位气泡由它 open。省略 = 由 frame 现推 (接线前 inbound 还只递帧, 见 legacyHandleOf)。 */
  handle?: ReplyHandle;
  /** 人是在哪个公开频道 (群 / 单聊 base) 说的这句话。名字全局可达, 它不一定是
   *  target 的 home —— 本轮回复与卡片都回到这里。省略 = target 的 home。 */
  channel?: string;
  /** 发话人 `user:<userid>`。 */
  speaker?: string;
  /** P7-S3c ②: 信封/提醒尾部之前的原文 —— 与账本 human 行同一文本; strict 群的
   *  rolepage 入消息按它渲染 (口径与出气泡同源: 账本)。 */
  rawText?: string;
  /** 人引用了哪段话 (企微的引用只带文字): 剥掉名字头后的净正文; 人话行据它对回账本里被引用的那一行 (re)。 */
  quoted?: string;
  /** 人这句 @ 了机器人 (inbound 的 atBot 判据): 账本行记 mention:"bot" —— @ 了机器人的人话已有
   *  确定的接待者 (host / 被点名者), 不再交给 room 的 monitor 判决。 */
  mentionBot?: boolean;
  /** 这句从哪个信息源进来 (multi-source-binding §3.3): 落进承载 room 的行上写死; 缺省 = 本 room 主源。 */
  src?: string;
  /** 频道 room 的行所属帖子 id (与 src 正交)。 */
  post?: string;
}

export interface AttachArgs {
  sessionId: string;
  jsonlPath: string;
  target?: string; // optional override; falls back to cfg.wrc.mirror.pushChat || cfg.defaultChat
  /** tmux pane (e.g. `%5`); usually auto-discovered from caller's $TMUX_PANE. Empty → spawn-mode inject. */
  tmuxPane?: string;
  /** tmux session name (e.g. `wezard-xxx`). Persisted so a reload can re-derive a fresh paneId for the same session. */
  tmuxSession?: string;
  /** Cwd the live pane is running in. Persisted so /pwd can show truth and
   *  /clear can detect mismatch. Empty → cfg.wrc.cwd. */
  cwd?: string;
  /** `--model` the pane was spawned with. `undefined` = carry over from the
   *  previous binding (a bare re-attach has no way to know it); `""` =
   *  explicitly the CLI's default, which is what a fresh `/new` means. */
  model?: string;
  /** `--effort` the pane was spawned with. Same carry rule as `model`, except
   *  that `/new` carries it too — effort is the wizard's, not the session's. */
  effort?: string;
  /** User-requested next cwd (carry-over on re-attach). */
  pendingCwd?: string;
}

export interface AttachResult {
  ok: boolean;
  reason?: string;
  sessionId?: string;
  jsonlPath?: string;
  target?: string;
}

/** 代按原生确认框的结果。answered 之外的一切都要求调用方走兜底(取消 + 告知)。 */
export type NativeModalAnswer =
  | { status: "answered"; title?: string; index: number; label: string }
  | { status: "no_modal" }
  | { status: "no_pane"; reason: string }
  | { status: "unparsable"; title?: string; screen: string }
  | { status: "still_modal"; title?: string; index: number; label: string };

export interface MirrorBridge {
  dispatch: (args: MirrorDispatchArgs) => Promise<void>;
  shutdown: () => void;
  attach: (args: AttachArgs) => AttachResult;
  status: () => {
    attached: boolean;
    mirrors: Array<{ sessionId: string; jsonlPath: string; target: string }>;
  };
  /** True if `principal` (e.g. "chat:xxx" / "user:xxx") is currently a mirror target — used by inbound gating to implicitly authorize talkback. */
  hasMirrorTarget: (principal: string) => boolean;
  /** Look up the mirror target (e.g. "chat:xxx") bound to a Claude sessionId. Used by approval to route cards to the originating WeCom chat. */
  targetForSession: (sessionId: string) => string | undefined;
  /** Look up the mirror target bound to a tmux pane id (e.g. "%20"). Pane id is
   *  stable across `/clear` (which rotates sessionId), so MCP tools whose env
   *  sessionId went stale after a clear can still resolve their own chat. */
  targetForPane: (tmuxPane: string) => string | undefined;
  /** 卡片点击 (neutral CardAction): 「查看详情」推工具详情 markdown; Codex hook 审查卡的 查看 / 授信 / 跳过。
   *  不认的 key 直接忽略。接线后由 registry 的 sink.action 调; 接线前由 installMirrorEventListener 把企微点击帧翻成 CardAction 喂进来。 */
  onCardAction: (a: CardAction) => Promise<void>;
  /** Returns full tool detail markdown for a turnId, or undefined if expired/unknown. */
  resolveToolDetail: (turnId: string) => { target: string; markdown: string[] } | undefined;
  /** Approval-click hook: finalize any open liveStream for this Claude sessionId
   *  so subsequent tool_use / tool_result items fall through to the debounced
   *  standalone path instead of growing the same bubble. No-op when no live
   *  stream exists. */
  terminateLiveStream: (sessionId: string) => void;
  /** Pre-card hook: drain any pending assistant text/tool markdown for this
   *  session and await the per-attachment FIFO so the card race never lets the
   *  vote/approval card overtake the "thinking" bubble. Resolves once all
   *  outbound mirror sends queued so far have hit WeCom. No-op when no
   *  attachment exists for the session. When `expect` is provided, polls
   *  `tail.drain()` until the assistant message containing that tool_use is
   *  observed in the jsonl (closes the race where Claude Code's flush trails
   *  the hook fire by tens-to-hundreds of ms). */
  flushBeforeCard: (
    sessionId: string,
    expect?: { toolName: string; toolInput: unknown },
  ) => Promise<void>;
  /** Inject text into an attached mirror without an originating WeCom frame.
   *  Used by `wezard init` to fire a demo prompt right after auto-spawn so
   *  the user sees the full PreToolUse → approval card → assistant mirror
   *  loop end-to-end. Skips the live-stream/replyStream machinery — the tail
   *  pushes assistant output via the standalone path. */
  /** `channel`: 这一轮的回复发去哪个公开频道 (base); "" = 私聊, 回复不进任何群,
   *  只落 turn 记录; 省略 = target 的 home。 */
  injectText: (target: string, text: string, opts?: { from?: TurnFrom; speaker?: string; channel?: string; envelope?: string; eventId?: string; guard?: DispatchGuard; requireIdle?: boolean; noRespawn?: boolean; handoff?: ClearAttempt;
    /** 唤醒时才挂的提醒尾巴 (room-hub 按触发行算): 与名册增量同一道边界, pane 放行之后才渲染 / 记去重。 */
    tail?: WakeTail }) => Promise<InjectResult>;
  /** 原 pane 的原生清空事务; 已暴露的尝试只核验, 不重发。 */
  verifyClearContext: (target: string, clear: ClearAttempt) => Promise<boolean>;
  /** pane + 里面 CLI 进程的身份串 (`%0:<panePid>:<pid>`); 认不出 undefined。handoff 用它在 sid 抖动时确认仍是同一个进程。 */
  processIdentity: (target: string) => Promise<string | undefined>;
  clearContext: (target: string, attempt: ClearAttempt | undefined, submitted: (attempt: ClearAttempt) => void, guard?: () => boolean) => Promise<{ ok: boolean; reason?: string }>;
  /** 原地清空这件事在这个后端做不做得到、核验得了核验不了。做不到就在入口拒绝 (409,
   *  不落交接记录) —— 一次按下去却认不出结果的 /clear 只会留下一条假「restarting」墓碑。 */
  nativeClearSupport: (target: string) => Promise<{ ok: boolean; reason?: string }>;
  /** 这个 wizard 当前这一轮的频道: 人从哪个群叫的它 / 公开 peer 轮的频道;
   *  私聊轮 ""; 还没有过轮次 → home base。 */
  currentChannel: (target: string) => string;
  currentAsker: (target: string) => Asker | undefined;
  /** Send Esc to the live tmux pane bound to `target` — interrupts whatever
   *  Claude is currently doing (active generation / open prompt). No-op for
   *  spawn-mode attachments (no live TTY to interrupt).
   *
   *  `teardown: true` (what `/stop` passes) additionally does the tmux-free part
   *  FIRST: bump injectGen, drop the inject queue, and force-close every hanging
   *  bubble/stream. That path stays useful when tmux is the thing that's wedged,
   *  and reports `torndown` (bubbles closed) plus whether the Esc landed. */
  interruptPane: (
    target: string,
    opts?: { teardown?: boolean; guard?: () => boolean },
  ) => Promise<{ ok: boolean; reason?: string; torndown?: number; escOk?: boolean; escReason?: string }>;
  /** Tear the session down: Esc the pane, kill it, detach, and drop the
   *  persisted binding so nothing resurrects it. The chat auto-spawns a fresh
   *  session on its next message. */
  killPane: (target: string) => Promise<{ ok: boolean; reason?: string }>;
  /** Put a session to sleep: kill its pane but KEEP the persisted binding, like
   *  the pane cap's reap — the next inbound resurrects it via the dead-pane
   *  `--resume` path with its whole context (reap = asleep, /kill = dead). */
  sleepPane: (target: string) => Promise<{ ok: boolean; reason?: string }>;
  /** 会话最后一次真活跃的时刻: transcript 最后一条带 timestamp 的记录, 没有 (刚起) 才回落
   *  文件 mtime; 0 = 没有会话 / 读不到。不要直接用 mtime —— 闲置会话的 jsonl 会被外部碰新
   *  (见 peers.ts `lastRecordMs`)。 */
  lastActivity: (target: string) => number;
  /** Transcript 里最后一条真记录 (带 timestamp) 的时刻; 0 = 没有会话 / 还没写过 / 读不到。
   *  这是「这一轮还在前进」的判据 (room-hub 判忙升级); 不要改用 mtime —— 闲置会话的 jsonl
   *  会被外部碰新 (见 peers.ts `lastRecordMs`)。 */
  lastRecordAt: (target: string) => number;
  /** Pane cap: when more than `max` session panes are alive, kill the least
   *  recently active ones (transcript mtime) until the count fits, but KEEP
   *  the persisted binding — the next inbound resurrects it via the dead-pane
   *  `--resume` path (reap = asleep, /kill = dead). One `list-panes` answers
   *  both "alive" and "watched"; under the cap nothing else is touched. `skip`
   *  vetoes a target with a reason (task owners, pending approvals). Busy
   *  panes and windows a human is watching right now are passed over — so the
   *  count can stay above `max` when everything old is exempt. Panes in the
   *  daemon's own tmux session that NO binding points at (`orphans`) are
   *  unreachable leftovers: killed on sight, outside the count. */
  /** Idle reap (`wrc.mirror.idleReapMin`): kill every live session pane whose
   *  last activity — max(inject / tail item / turn end seen by this process,
   *  transcript mtime) — is older than `idleMs`, KEEPING the binding (same
   *  asleep-not-dead contract as `reapOverflow`). Same exemptions: `skip`
   *  vetoes (task owners, pending approvals), a window a human is watching, a
   *  pane mid-spawn or with an injection queued, and a busy pane (spinner
   *  footer). `idleMs <= 0` = off. Orphans are `reapOverflow`'s job. */
  reapIdle: (
    idleMs: number,
    skip?: (target: string, sessionId: string) => string | undefined,
  ) => Promise<{ reaped: string[]; skipped: Record<string, string> }>;
  reapOverflow: (
    max: number,
    skip?: (target: string, sessionId: string) => string | undefined,
  ) => Promise<{ reaped: string[]; orphans: string[]; skipped: Record<string, string> }>;
  /** Kill the panes of windows named after a wizard whose spawn never finished
   *  (a reload landed mid-spawn): in the daemon's own tmux session, window name
   *  `name` / `.name`, NO binding points at the pane, and the pane predates this
   *  process (anything younger is one of our own spawns, possibly reusing the
   *  freed name). No grace period otherwise — unlike `reapOverflow`'s orphans these
   *  are known-dead by name, so callers must only pass names nobody has re-claimed
   *  since. Returns the killed pane ids. */
  reapUnborn: (names: readonly string[]) => Promise<string[]>;
  /** Send a bare Enter to the live tmux pane bound to `target` — confirms a
   *  prompt / press-enter-to-continue, or submits the input box as-is. No-op
   *  for spawn-mode attachments (no live TTY). */
  submitPane: (target: string) => Promise<{ ok: boolean; reason?: string }>;
  /** Switch the most-recently-active attached tmux client to this session's
   *  pane (session + window + pane all selected) — the WeCom-side "show me
   *  the terminal" escape hatch. Fails with an attach hint when no tmux
   *  client is attached anywhere. */
  revealPane: (target: string) => Promise<{ ok: boolean; reason?: string }>;
  /** Relabel this session's tmux window to its current name (after a wizard rename),
   *  in the same `displayName` form the spawn/respawn paths label it with. */
  retitlePane: (target: string) => Promise<{ ok: boolean; reason?: string }>;
  /** Does this Claude sessionId have a live tmux pane we could answer a native
   *  confirm on? Sync (map lookup only) — the aliveness probe happens in
   *  `answerNativeModal`. Approval uses it to decide whether the `.claude/**`
   *  guard can promise "card → we press the confirm for you". */
  hasLivePane: (sessionId: string) => boolean;
  /** Answer the native (non-hookable) permission confirm Claude Code raises
   *  after the hook returned allow — see shared/modal-pane.ts for why this is
   *  scoped to a just-approved call only. Polls up to `waitMs` for the confirm
   *  to appear, then presses the parsed one-shot "Yes". */
  answerNativeModal: (
    sessionId: string,
    opts: { waitMs: number },
  ) => Promise<NativeModalAnswer>;
  /** Cwd lifecycle for the chat-bound project path. `getCwd` returns
   *  `{ runningCwd, pendingCwd, defaultCwd }` so /pwd can render all three
   *  truthfully. `setPendingCwd` writes the user-requested next cwd into the
   *  store; `clearPendingCwd` is called by the bridge after a /new spawn lands. */
  getCwd: (target: string) => { runningCwd: string; pendingCwd: string; defaultCwd: string };
  /** 同 getCwd 的链路, 但**不回落默认目录**: 无附着 / 无记录 / 聊天级也没有 running → ""。
   *  迁移、盘点这类「推不出就是推不出」的调用方用它 —— 兜底目录被当成事实时, 一堆没附着
   *  过的身份会全被算成同一个 workspace。pendingCwd / defaultCwd 与 getCwd 同义。 */
  knownCwd: (target: string) => { runningCwd: string; pendingCwd: string; defaultCwd: string };
  setPendingCwd: (target: string, cwd: string) => { ok: boolean; reason?: string; runningCwd: string; pendingCwd: string };
  /** Detach + respawn a target's pane in `cfg.wrc.cwd` or its pendingCwd
   *  override. Used by /new to give the user a fresh claude in the bound
   *  project. Returns the new attachment result. */
  newSession: (target: string, windowName?: string, opts?: { model?: string; effort?: Effort; cwd?: string; silent?: boolean; systemPrompt?: string; guard?: () => boolean; preservePrevious?: boolean; sessionId?: string }) => Promise<{ ok: boolean; reason?: string; sessionId?: string; cwd?: string; model?: string; modelWarning?: string; effort?: Effort }>;
  /** Spawn `target` as a CLONE of `parent`: a fresh pane launched with
   *  `--resume <parent sid>`, which the CLI forks — the child starts holding
   *  everything the parent had read, the parent is untouched. `inherit: false`
   *  (or a different cwd, which `--resume` cannot honor) degrades to a plain
   *  `newSession`; the reply says which happened via `inherited`. */
  cloneSession: (args: { parent: string; target: string; windowName?: string; cli?: CliBackendName; model?: string; effort?: Effort; cwd?: string; systemPrompt?: string; inherit?: boolean; bootstrap?: string; bootstrapFrom?: { from: TurnFrom; query: string }; guard?: DispatchGuard }) => Promise<{ ok: boolean; reason?: string; sessionId?: string; cwd?: string; inherited: boolean; model?: string; modelWarning?: string; effort?: Effort }>;
  /** Install the wizard-identity provider. Every spawn path (`/new`, a dead-pane
   *  respawn, a clone) asks it for the target's charter and presses the result
   *  into the new process's system prompt, so identity is a property of the
   *  session rather than of the one code path that happened to create it. */
  setCharterProvider: (fn: (target: string, ctx?: { cwd?: string; cli?: CliBackendName }) => string) => void;
  /** 把宪章挂到 target 的首条注入上 (见 AttachState.charterPending): index.ts 的
   *  init 自动建会话在 attach 之后调它; /clear 与压缩后的记忆重挂也走它
   *  (现渲染, 带上此后的 roster / 记忆增量)。false = 这个 target 还没有附着。 */
  armCharter: (target: string, charter?: string) => boolean;
  /** Install the hook fired after a new session pane is up and attached
   *  (`newSession` / `cloneSession`). index.ts hangs the pane-cap sweep on it:
   *  the count only grows at a birth, so that is the only moment worth
   *  counting. Fire-and-forget — it never delays or fails the spawn. */
  onSpawn: (fn: () => void) => void;
  /** The session's conversation was cut while its charter (system prompt) stayed
   *  the birth-time one: `clear` = a true `/clear` (injected or typed in the TUI),
   *  `compact` = `/compact` or auto-compaction (a `compact_boundary` line in the
   *  transcript). index.ts hangs the self-memory catch-up on it. Fire-and-forget. */
  onContextCut: (fn: (target: string, cut: "clear" | "compact") => void) => void;
  /** Hard facts about one session — sessionId, transcript, cwd, backend, pane,
   *  and how full its context window is (prompt tokens of the last turn). */
  sessionInfo: (target: string) => { sessionId: string; jsonlPath: string; cwd: string; cli: CliBackendName; model: string; effort: string; tmuxPane: string; contextTokens: number } | undefined;
  /** 此刻是否有活的 attach (本进程正镜像它的 pane)。`sessionInfo().tmuxPane` 无 attach 时会回落到 store 里的旧 pane id
   *  (idle-reap / sleep 不碰 store), 只想知道「pane 还该不该在」的调用方 (room 看门狗) 要先问这个。 */
  hasAttach: (target: string) => boolean;
  /** Identity read from the session actually attached to the current input pane. */
  inputSessionInfo: (target: string) => { sessionId: string; jsonlPath: string } | undefined;
  /** Every target key of `target`'s chat (default + every `#tag`), live or
   *  merely persisted. Sync and cheap — the `peers` probe shells out to tmux,
   *  far too much for answering "is this tag taken". */
  chatTargets: (target: string) => string[];
  /** Sibling sessions of `target`'s chat (default + every `#tag`), each with
   *  liveness / busy / last-activity so an agent can see who else is working. */
  peers: (target: string) => Promise<PeerInfo[]>;
  /** Sessions in OTHER chats addressable by global wizard name or canonical target key. */
  foreignPeers: (target: string) => Promise<PeerInfo[]>;
  /** 每一个 wizard, 不分聊天、不问叫不叫得动 —— peers ∪ foreignPeers 再加上那些
   *  既没起名、tag 又不唯一因而**寻址不到**的会话。关系图要画的是这个世界的全貌,
   *  而"叫不动"是一种关系状态, 不是一条把它从图上抹掉的理由。 */
  worldPeers: (self: string) => Promise<PeerInfo[]>;
  /** Resolve a peer address to a target key. `""` → self's chat default;
   *  otherwise accept a global wizard name or complete canonical target key. */
  resolvePeerTag: (
    self: string,
    ref: string,
  ) => { ok: true; target: string; foreign: boolean } | { ok: false; reason: string; candidates?: string[] };
  /** Every chat the daemon knows — named ones plus any with a live/persisted
   *  session — with the target keys living in each. The cross-chat directory. */
  chatRoster: (self: string) => Array<{ base: string; name: string; self: boolean; targets: string[] }>;
  /** Last `n` rounds of `target`'s conversation (each = the ask + its newest
   *  answer text), read from its transcript — the only way a peer is read; the terminal
   *  is never scraped for content. `waiting` = tool calls left hanging while the
   *  session is idle, i.e. it is parked on an approval card / local prompt. */
  peekTurns: (target: string, n?: number) => Promise<{ ok: boolean; reason?: string; dialog?: string; busy?: boolean; waiting?: string[] }>;
  /** Mid-turn check for one target. False for cold/dead panes (nothing running). */
  isBusy: (target: string) => Promise<boolean>;
  /** Ready to take a new turn: its last turn has ended and it isn't parked on an
   *  approval prompt. Registry-first, pane as fallback. True for dead panes. */
  idleNow: (target: string) => Promise<boolean>;
  /** 这个 target 现在有没有活着的 pane。冷 (没绑定 / pane 已死) = false —— 那不是一个
   *  「忙」的会话, injectText 会为它重生; room hub 靠这条区分「等它闲」与「直接贴 (会重生)」。 */
  paneAliveFor: (target: string) => Promise<boolean>;
  /** 此刻停在审批卡 / 本地弹窗上 (注册表说闲、transcript 悬着工具调用)。认不得的后端 = false。 */
  parkedNow: (target: string) => boolean;
  /** 此刻有在飞的工具调用 (tool_use 无 tool_result) —— 不关心会话状态: 工具执行期间
   *  transcript 不写行, room-hub 的判忙升级靠它区分「长工具调用」与「真卡住」。 */
  inFlight: (target: string) => boolean;
  /** 同步的忙闲: 只问注册表, 不抓 pane —— 给注入尾巴这种不能等的地方。认不得 = undefined。 */
  idleVerdict: (target: string) => boolean | undefined;
  /** Resolves the moment `target` turns idle (registry-event driven; pane polling
   *  only for backends without a registry). `aborted` is polled with the safety
   *  tick — a watcher whose reason went away must not hold timers for an hour.
   *  `confirm` = consecutive idle pane samples on the no-registry fallback (default 2). */
  untilIdle: (target: string, timeoutMs: number, opts?: { aborted?: () => boolean; confirm?: number }) => Promise<IdleResult>;
  /** Switch `target`'s live pane onto the model closest to `wanted` by driving
   *  its `/model` picker (see `model-select.ts`) — the same path a spawn takes.
   *  What landed is recorded on the attachment and in the store, so a respawn
   *  of this wizard comes back on it. `scope: "default"` additionally makes it
   *  the model every new session of that CLI starts on. */
  setModel: (target: string, wanted: string, scope?: ModelScope) => Promise<ModelSelectResult>;
  /** Same for reasoning effort, via the `/effort` slider's session-only key —
   *  never the user's default. Recorded so every respawn relaunches with it. */
  setEffort: (target: string, effort: Effort) => Promise<EffortSelectResult>;
  /** Every bound session's transcript, with its mtime (0 = not written yet).
   *  No tmux — a stat each. room_read folds a chat's history out of these. */
  transcripts: () => Array<{ target: string; jsonlPath: string; mtime: number }>;
  /** Latest assistant message of `target` — the handoff payload between agents. */
  lastText: (target: string) => string;
  /** `target` 在 `sinceMs` 之后最新的一条回复 (全文、保留换行); 没有 = ""。 */
  lastReply: (target: string, sinceMs?: number) => string;
  /** `target` 答 `fromName` 那一句的那段话 —— 按信封定位, 比 lastReply 严一档
   *  (见 peers.replyToPeer)。自动回执靠它分清「答我的」和「答上一件事的」。 */
  replyToPeer: (target: string, fromName: string, sinceMs?: number, turn?: string) => PeerReply | undefined;
  /** 这个 wizard 此刻有没有一个能用的 pane。回执投递前要问一句: 已经收工的
   *  wizard 不该为了接一份结论被重新拉起来。 */
  paneLive: (target: string) => Promise<boolean>;
  paneState: (target: string) => Promise<"live" | "missing" | "unknown">;
  /** Settles once the eager boot restore has re-attached every persisted binding —
   *  anything resumed across a reload (receipts) must not read targets before it. */
  restored: Promise<void>;
  /** Is the inbound `quoted` text a snapshot of `target`'s still-open outbound
   *  bubble (unfinished last stream)? Such a quote carries only transient
   *  chrome — the detail-link URL plus the latest real-time CoT/tool line —
   *  so the caller must keep just the routing tag and drop the body. */
  isOpenBubbleQuote: (target: string, quoted: string) => boolean;
}

interface ToolEntry {
  toolUseId: string;
  name: string;
  input: unknown;
  result?: string;
}

/** Brief turn 的气泡 —— ack 时就把 `tag 详情链接 …` 写进去 (finish=false, 不关闭),
 *  所以从收消息那一刻起群里就有可点的详情页入口, 而不是一个纯文本占位。后续:
 *  正文到位 → 以 `链接 正文` 覆盖收口; 一直没正文 → hardTimer 兜底以
 *  `链接 仍在处理中…` 的中间结束语收口 (turn 已被顶替则纯链接)。
 *  hardTimer 兜底传输的占位窗口 (caps.placeholder.windowMs: 企微 ~6min stream, 到点强制收口; 微信「不需要到点收口」由它的 24h 表达)。
 *  气泡不再持有企微帧: `handle` 是传输 placeholder.open 回的可 JSON 往返句柄 (内容只有适配器懂); 开不了 (频道帖 / 窗口外 / 传输没有占位) = undefined,
 *  此后的刷新静默跳过、收口退回普通消息。 */
interface BriefBubble {
  /** The injected round that currently owns this reply stream (changes on transfer). */
  owner?: string;
  source?: ActiveStream;
  expires?: number;
  pending?: Promise<unknown>;
  handle?: ReplyHandle;
  /** 开这个气泡的传输所在的 room (占位窗口 / cover / update 都问它的传输)。 */
  room: string;
  hardTimer?: NodeJS.Timeout;
  done: boolean;
}

/** turn 记录已建好、气泡已 ack 的 turn 载体 (turnId / 气泡 / slash 标记)。 */
interface QueuedTurn {
  turnId: string;
  bubble: BriefBubble;
  isSlash: boolean;
}

/** 一次注入的印章 —— 这一行是谁说的、在哪个频道说的 (回复就去那里)。按行记, 在那一行
 *  真的出现在 transcript 里时才认领 (bindLine): 一个格子里先后盖章, 后一枚会顶掉前一枚,
 *  人在别人排着的回执之后开口就会把回执的出处偷走 —— 回复因此标给了错的人、发错了地方。 */
interface Seal {
  eventId?: string;
  /** 那一行落盘后剥掉信封的样子 (cleanUserText, 同回显去重); 斜杠命令另有反引号形。 */
  keys: string[];
  at: number;
  /** 这一轮的问话 (不带信封的原话)。 */
  query: string;
  /** P7-S3c ②: 信封/提醒尾部之前的原文 (账本 human 行的 text) —— 激活排队印章建轮时带上。 */
  rawQuery?: string;
  from?: TurnFrom;
  channel?: string;
  speaker?: string;
  /** 贴进去那一刻对方闲着 —— 这一行必定开新的一轮; 忙时贴进去的可能插进了正在跑的那一轮。 */
  fresh: boolean;
  /** 人从聊天里说的那一句: dispatch 预建的 turn 与气泡, 行一露面就接成活跃 turn。 */
  turn?: QueuedTurn;
  /** 那一轮已经接上了 (dispatch 时对方闲着就当场接) —— 行露面时不再接第二次。 */
  activated?: boolean;
}

interface ActiveStream {
  eventId?: string;
  pending?: Promise<unknown>;
  turnId: string;
  frame: WsFrameHeaders;
  streamId: string;
  /** Target key of the owning attachment. Duplicated onto the stream so
   *  flush/finalize can prefix outbound content with `.name` without
   *  threading `a` through every call site. */
  target: string;
  /** 本轮的频道 (AttachState.channel 的快照): 默认 wizard 在 home 不写头, 在别的群写。 */
  dest?: string;
  acc: string;
  lastSent: string;
  capped: boolean;
  closed: boolean;
  dead: boolean; // server rejected; subsequent items go to standalone
  flushTimer?: NodeJS.Timeout;
  idleTimer?: NodeJS.Timeout;
  hardTimer?: NodeJS.Timeout;
  cardSent: boolean;
  tools: ToolEntry[];
  /** 本流内已追加过 tool_use/tool_result。规则 1: tool 之后的首个 text item
   *  截断当前 stream, 让最终文本回复落到独立 standalone 气泡。 */
  sawTool: boolean;
}

interface AttachState {
  activeEventId?: string;
  openingOffset?: number;
  sessionId: string;
  jsonlPath: string;
  target: string;
  /** tmux pane (e.g. `%5`) of the live claude process; auto-discovered from $TMUX_PANE on attach. Empty → fall back to spawn-mode inject. */
  tmuxPane: string;
  /** tmux session name; kept so we can re-derive `tmuxPane` after a daemon reload (pane ids aren't stable across the daemon process). */
  tmuxSession: string;
  /** Cwd the live pane was actually spawned/respawned in (post-expandHome).
   *  Diverges from `pendingCwd` when the user has requested a switch but
   *  hasn't yet hit /new — /clear bridges the gap by upgrading to /new. */
  runningCwd: string;
  /** User-requested next cwd (set via the `set_workspace` MCP tool). Applied at
   *  next /new (or /clear → upgraded to /new). Cleared after the spawn. */
  pendingCwd: string;
  /** `--model` slug this pane runs on; "" = the CLI's default. Carried into
   *  every `--resume` respawn, so a wizard put on a model stays on it through
   *  a pane death — a fresh `/new` is the only thing that resets it. */
  model: string;
  /** `--effort` level this wizard runs at; "" = the CLI's default. Carried
   *  into every respawn, `/new` included. */
  effort: string;
  tail: TailHandle;
  liveStream?: ActiveStream;
  /** Per-attachment FIFO so standalone pushes from the same mirror stay ordered. */
  standalonePending: Promise<void>;
  /** Debounce buffer for the standalone fallback path. liveStream 活时为 undefined,
   *  fallback 落入时累积 item.body, debounce 窗口结束统一发出, 抑制工具调用刷屏。 */
  standaloneBuf?: { parts: string[]; timer: NodeJS.Timeout };
  /** 刚由 newSession 铸出的 pane —— TUI 只有 TUI_SETTLE_MS 那么大。首条 inject
   *  必须用冷启动时序,否则 paste 校验会在 TUI 抓到 pty 之前超时并重贴一次,
   *  两次 paste 最终都落进输入框 = 提示词重复。一次性,由第一次 dispatch 消费。 */
  justSpawned?: boolean;
  /** Inject generation. Bumped by `/stop` and by the inject watchdog. A job that
   *  hung inside tmux and wakes up minutes later compares its snapshot against
   *  this and bails — otherwise a recovering tmux server would suddenly paste a
   *  long-abandoned message into the pane. */
  injectGen?: number;
  /** 新 spawn 的 pane 在首次 inject 落地前会产出初始输出 (greeting / system),
   *  设为 true 时 onItem 全部吞掉, inject 成功后清除。 */
  muteUntilInject?: boolean;
  /** 待发的宪章 preamble: claude/codebuddy 的 spawn 不再 --append-system-prompt
   *  (冷启动实测 +1.4s), 宪章改由这个 pane 的**首条注入**顶在最前面带进去
   *  (`<system-reminder wezard="charter">…</system-reminder>`, 见 charterPreamble)。
   *  挂上它的时机 = 一切「pane 里住进了一个还没读过宪章的会话」的时刻: newSession、
   *  死 pane 重生、/clear 与压缩后的重挂 (armCharter), 以及 reload 后按 transcript
   *  判据重建绑定 (attach → shared/charter-rearm.ts)。注入确认 ok 后由注入方清除;
   *  失败可重试的路径不清 —— 重投的下一条接着带。它同时落盘 (MirrorRecord.charterOwed,
   *  见 setCharterPending), 否则这个状态活不过一次 daemon reload。codex 不用: 它的
   *  宪章仍在 developer_instructions 里, 再贴一份是重复。 */
  charterPending?: string;
  /** Waits for the injected line to appear before attributing the turn to a peer. */
  pendingFrom?: { from: TurnFrom; at: number };
  /** 待记账的频道 (行露面时由 bindLine 从它的印章落下, 下一轮开 turn 时消费, 同一套一次性语义)。 */
  pendingChannel?: { channel: string; speaker?: string; at: number };
  /** 注入了、还没在 transcript 里露面的那些行, 各带各的印章 (见 Seal)。 */
  seals?: Seal[];
  /** 本轮 (或最近一轮) 的频道 —— 回复推到哪个群。undefined = home (target 的 base);
   *  "" = 私聊, 本轮一个字都不进群。与 turnFromChat 一样收口不清零: 收口后补写的
   *  零星 item 属于同一场对话。 */
  channel?: string;
  speaker?: string;
  /** 本轮是同伴公开派来的 (bound room 的 chat_ask) —— 那个同伴的 target。回复进群时头
   *  写成 `🧙 me： 🧙 它`, 否则群里看不出这段话是答给谁的。与 channel 同生同灭。 */
  replyTo?: string;
  /** 这场对话的出处 —— 与 channel 同生同灭。续写轮 (没有新的印章) 沿用它: 私聊里的
   *  续写没有 from, rolepage 就认不出对面是谁, 整段往来掉出那段私聊。 */
  convFrom?: TurnFrom;
  /** Set only when a peer's input is activated by bindLine, never by a queued injection. */
  /** 本进程里 channel 是否已经定过 —— 没定过的续写轮从 turn store 接回上一轮的频道。 */
  channelSeeded?: boolean;
  /** Set when `/clear` was injected: the next user prompt will land in a fresh
   *  jsonl with a new sessionId. A watcher polls the project dir to migrate
   *  this attachment onto the new file. Cleared once migration completes or
   *  the watcher times out. */
  migrationWatcher?: { cancel: () => void };
  /** Armed alongside the `/clear` migration watcher. The dir-scan can only
   *  identify a rotation by "new transcript whose first user line is /clear",
   *  a signature EVERY chat's /clear produces — so when it can't attribute the
   *  file to this pane it stands down and leaves the rebind to the next
   *  inject's text fingerprint, which is pane-certain. `baseline` is the
   *  pre-clear file list, so the fingerprint search only considers transcripts
   *  born from that rotation. One-shot: consumed by the next inject. */
  clearRebind?: { baseline: Set<string> };
  /** Per-turn outbound state machine. undefined ≡ IDLE (no active turn)
   *  / STREAMING (a.liveStream is the source of truth in that phase).
   *  Set on dispatch when outboundDeferMs > 0; cleared on promote/exit. */
  outbound?: OutboundState;
  /** Recent tool_use signatures observed via onItem — `${name}|${stableJSON(input)}`.
   *  flushBeforeCard polls drain() until the to-be-approved tool's sig appears
   *  here, closing the race where the hook fires before Claude Code has
   *  finished flushing the assistant message (with its preceding text) to disk.
   *  Bounded ring; insertion order via Map iteration. */
  recentToolSigs: Map<string, number>;
  /** Brief 模式当前 turn 的 id (由 newTurnId 生成)。空 = 没有活跃 turn。
   *  brief 模式下所有 tool_use / tool_result / 中间 text 只写入 detail store,
   *  不发气泡; final text / turn_end 触发关闭 + finish 消息。 */
  briefTurnId?: string;
  /** Brief turn 的 loading 气泡 —— 起始以 "…" (finish=false) 挂住不关闭。turn 收口
   *  时才定最终内容: 无工具→直接把结论写进这个气泡; 有工具→写详情链接 (结论另发
   *  standalone)。hardTimer 兜底 WeCom ~6min stream 窗口, 到点强制收口。 */
  briefBubble?: BriefBubble;
  /** 本 turn 是否出现过工具调用 / 非 final 文本 —— 决定 skill_output 是当答案写进气泡
   *  还是当中间反馈独立发。详情链接本身与它无关: 气泡从 ack 起就带着链接。 */
  briefHadTool?: boolean;
  /** 本 turn 由 slash 命令 (/context…) 触发 —— 其 skill_output 即答案, 写进气泡而非 standalone。 */
  briefIsSlash?: boolean;
  /** 本 turn 的结论是否已经落地 (写进气泡或发了 standalone), 防止软收口重复推送。 */
  briefConcluded?: boolean;
  /** 本 turn 最近一条 assistant text。软收口没有"终句"标记, 收口时拿它当结论。 */
  briefLastText?: string;
  /** brief 气泡的 CoT 进度 —— 最新一条 thinking / 工具调用, 已压成单行。只在正文落地前
   *  覆盖气泡: 结论一到, 气泡被 `链接 正文` 整条替换掉, 进度不会残留在最终气泡里。 */
  cotText?: string;
  /** brief 气泡 CoT 进度的 tool 槽 —— 最新一条 tool_use 单行。展示优先级低于 cotText:
   *  flush 先取 cotText (assistant text/thinking), 没有新 text 才落它。 */
  cotTool?: string;
  /** CoT 进度的节流计时器 —— 每次刷新都是整条内容重发, 高频 thinking 不能 1:1 打上去。 */
  cotTimer?: NodeJS.Timeout;
  /** 最近一条已发上气泡的 CoT 进度行。cotText 是"待发"; 引用比对要看"已发" ——
   *  用户引用的是屏幕上定格的那行, 而非节流窗口里积压的下一条。 */
  cotLastSent?: string;
  /** 软收口的静默期计时器 —— 父 agent 自己的新产出到达即撤销 (见 SOFT_END_CANCELLERS)。 */
  softEnd?: NodeJS.Timeout;
  /** 欠着一次软收口: 最后一条 assistant 消息自称"写完了", 但还没确认这一轮结束。
   *  与 softEnd 分开记, 因为计时器会被各种**非父侧发言**的 item (tool_result /
   *  完成通知 / 平台注入的 user 行) 撤掉重排 —— 欠账不能跟着一起被抹掉, 否则
   *  子agent 一返回, 独白就永远等不到收口 (CLI 侧 turn 没有 hardTimer 兜底)。 */
  softOwed?: boolean;
  /** 上一次软收口尝试因账上有未返回的派发而被推迟。只有它为真时才用宽限窗口重排,
   *  普通一轮仍是 softTurnEndMsFor 的静默期。 */
  softDeferred?: boolean;
  /** query 轮次 —— 每条真实用户输入 (CLI 侧 user 行 / WeCom 侧新一轮) +1。平台注入的
   *  完成通知不计。重复终稿抑制以它为界: 同一轮次内的第二份近似终稿是重复投递。 */
  queryEpoch?: number;
  /** 最近一次真正投递出去的终稿正文 + 它所属的轮次/时刻。 */
  lastConcludedBody?: string;
  lastConcludedEpoch?: number;
  lastConcludedAt?: number;
  /** CLI 侧最近一条用户输入, 用作下一个"无气泡 turn"(ensureBriefTurn) 的 userQuery。
   *  WeCom 发起的 turn 直接从 dispatch 拿到原文, 用不到它。 */
  pendingBriefQuery?: string;
  /** 那一句在 transcript 里落盘的时刻 = 它那一轮的起点 (排队的话要等前一轮跑完才落盘)。 */
  pendingBriefAt?: number;
  /** 刚到达一条真人 CLI 输入行, 还没被任何 turn 认领。ensureBriefTurn 消费它来判
   *  出处 —— 我们自己的注入在 tail 侧就被 isOwnInject 吃掉了, 所以能走到这里的
   *  user 行必然来自键盘 (或平台回灌)。 */
  pendingFromCli?: boolean;
  /** 本轮 (或最近一轮) 的出处: true = WeCom 发起, false = CLI 手敲。CLI 轮只写
   *  chat 详情页, 不占聊天消息 (出处门)。收口不清零 —— 收口后补写进来的
   *  零星 item 属于同一场对话, 沿用上一轮的出处。 */
  turnFromChat?: boolean;
  /** Subagent (Task/Agent 工具) 转录观察器 — tail `<sid>/subagents/agent-*.jsonl`,
   *  把子 agent 的执行过程记成带 agent 标记的 turn (chat detail 内联展示) 并驱动
   *  brief 气泡的实时进度行。随 attach/migrate 创建, detach/migrate 时停掉。 */
  subagentWatch?: SubagentWatchHandle;
  /** 本 attachment 已见的 subagent run。key = agentId (文件名去前缀)。 */
  subagents?: Map<string, { turnId: string; label: string; closed: boolean }>;
  /** 最近的 Task/Agent 工具调用入参 (prompt/type/description), 用于给 subagent
   *  turn 归属类型 — codebuddy 的 agent 文件没有 meta.json, 只能从父侧匹配。 */
  agentCalls?: Array<{ prompt: string; type?: string; description?: string; at: number }>;
  /** 父转录里已派发、尚未确认结束的 Agent/Task 调用 —— callId → 派发记录。软收口
   *  (fireSoftTurnEnd) 期间非空 = 有子agent 调用中, 不得把上一段文本当 final 正文收口。
   *
   *  结束信号按前台/后台分流 —— 这是本账本唯一的要害:
   *   • 前台 (默认): function_call_result 落回父转录 = 控制权回到主会话。codebuddy
   *     子转录文件没有结束标记, 这是唯一硬信号。
   *   • 后台 (run_in_background): result 是 spawn 句柄, 派发后 ~300ms 就回, 它**不是**
   *     结束信号。真正的结束是平台随后注入的完成通知 (skill_output.agentDone), 或
   *     OPEN_AGENT_TTL_MS 到期兜底。按 result 销账会让 guard 在它唯一被设计来防的
   *     场景里 100% 失效 —— 派发后的独白被当成终稿投出去。 */
  openAgents?: Map<string, { at: number; background: boolean; label: string; turnId?: string }>;
  /** True while a `/goal` is active (session-scoped Stop hook self-driving the
   *  model). Goal runs never emit a terminal stop_reason, so brief-mode's
   *  turn_end-gated flush would swallow the whole run into the turn store while
   *  WeCom stays silent. While set, onItem streams assistant text as progress
   *  standalone and drops per-tool bubbles (kept in the detail store). Set on the
   *  goal marker, cleared on the completing turn's turn_end. */
  goalActive?: boolean;
  /** 原生 picker 哨兵的去重指纹 = 上一次已处理 (代按后仍未消失 / 判为不可按 /
   *  已转审批卡) 的那一屏。屏幕内容一变自动重新评估; picker 消失时清除。审批卡
   *  在途期间的防重由 hasMirrorPicker 槽位负责, 不靠这枚指纹。 */
  pickerSentinelFp?: string;
}

// Mirror outbound state machine. See plan: defer stream open by N ms; flush
// buffered items as one standalone if a needs-approval tool_use shows up
// (so it lands BEFORE the approval card); resume with a fresh stream after
// the user clicks. Pure-text turns that complete inside the window collapse
// to a single standalone bubble — no typewriter wasted on a finished reply.
type OutboundState =
  | {
      kind: "deferred";
      eventId?: string;
      buf: RenderItem[];
      frame: WsFrameHeaders;
      streamId: string;
      timer: NodeJS.Timeout;
    }
  | {
      kind: "awaiting_appr";
      eventId?: string;
      frame: WsFrameHeaders;
      streamId: string;
    };

export const startMirror = (deps: MirrorDeps): MirrorBridge => {
  const { cfg, log, client } = deps;
  // ── 传输入口 ──────────────────────────────────────────────────────────
  // 注入了 registry 就问它; 没有 (接线前) 就用企微适配器包 client。企微适配器 owns 宽松、addrOf 只认 chat:/user:/topic: —— 微信 (`chat:wx_…`)
  // 与遗留 `group:` 前缀它回 undefined, 这类 room 在接线前退回 client 补丁栈 (weixin-port 把 client.sendMessage 改成走微信), 接线后由 registry 里的微信传输认领。
  const wecomFallback: Transport | undefined = deps.transports ? undefined
    : createWecomTransport({ client, cfg, log, cardLimits: MIRROR_CARD_LIMITS });
  const transportOf = (room: string): Transport | undefined => (deps.transports ? deps.transports.of(room) : wecomFallback);
  /** 一个 target / 频道 principal 对应的 room id (剥掉 `#slot`)。 */
  const roomOfPrincipal = (p: string): string => baseOfKey(p);
  /** 发一段中立 md 到 room。传输认不得这个 room: 接线前退回 client (过渡), 接线后就是 no transport。 */
  const sendMd = async (room: string, md: string): Promise<SendResult> => {
    const t = transportOf(room);
    const addr = t?.addrOf(room);
    if (t && addr) return t.send(addr, { md });
    if (deps.transports) return { ok: false, reason: `no transport for room ${room}`, retryable: false };
    try { await client.sendMessage(stripPrincipalPrefix(room), { msgtype: "markdown", markdown: { content: md } }); return { ok: true }; }
    catch (e) { return { ok: false, reason: errText(e), retryable: true }; }
  };
  /** 在入站那条消息的气泡上答一句 (终态): open 再 cover; 传输没有占位 / 开不了 (频道帖 / 过窗口) 就当普通消息发到原 room。永不抛。 */
  const replyOnInbound = async (inbound: ReplyHandle, room: string, md: string): Promise<void> => {
    try {
      const ph = transportOf(room)?.placeholder;
      const h = await ph?.open(inbound, md);
      if (h && ph && await ph.cover(h, md)) return;
      const r = await sendMd(room, md);
      if (!r.ok) log.warn({ room, reason: r.reason }, "reply on inbound failed");
    } catch (e) {
      log.warn({ room, err: errText(e) }, "reply on inbound failed");
    }
  };
  /** 占位气泡窗口 (毫秒): 取传输的 caps (企微 350s, 微信 24h); 没有占位能力 / 传输不认 = 0 (不开气泡, 不挂收口计时器)。 */
  const placeholderWindowOf = (room: string): number =>
    // 接线前微信帧走 client 补丁栈 (weixin-port), 没有企微 stream 窗口: 取微信适配器 caps 同值 (24h), 「不需要到点收口」由它表达。
    !deps.transports && transportOfRoomId(room) === "weixin" ? 24 * 3600_000 : (transportOf(room)?.caps.placeholder?.windowMs ?? 0);
  /** 接线前 inbound 只递企微帧: 由帧 + room 现推入站句柄 (内容形状是适配器的, 与它们 HumanLine.handle 同形)。inbound 改传 handle 后这条退役。 */
  const legacyHandleOf = (room: string, frame: WsFrameHeaders): ReplyHandle =>
    deps.transports?.of(room)?.id === "weixin"
      ? { transport: "weixin", data: { chatId: stripPrincipalPrefix(room) } }
      : { transport: "wecom", data: { frame } };
  // Multi-mirror: each (sessionId, target) pair is one Attachment. Same
  // sessionId reattaches → replace. Same target with different sessionId →
  // replace too (one WeCom chat can only show one mirror at a time).
  const bySessionId = new Map<string, AttachState>();
  const byTarget = new Map<string, AttachState>();
  // 本进程亲眼见到的最后一次活动 (注入落进 pane / tail 读到任何条目, 含轮结束) —— 空闲回收
  // 的时钟。不单靠 transcript mtime: 长工具调用期间它一直安静, 而注入在落盘之前就发生了。
  // 只在内存里: reload 后空着, 回落到 mtime (那时真在跑的 pane 还有截屏判忙兜着)。
  const seenAt = new Map<string, number>();
  const touch = (target: string): void => { seenAt.set(target, Date.now()); };
  /** transcript 里最后一条真记录的时刻; 没有 (刚起) 才回落 mtime; 0 = 认不出。mtime 不可信:
   *  闲置会话的 jsonl 会被外部碰新, 见 `lastRecordMs`。 */
  const transcriptActiveAt = (target: string): number => {
    const jsonl = jsonlOf(target);
    if (!jsonl) return 0;
    return lastRecordMs(jsonl) || ((): number => { try { return statSync(jsonl).mtimeMs; } catch { return 0; } })();
  };

  // Ring buffer of recently-injected user texts to suppress WeCom→CLI echo.
  const INJECT_TTL_MS = 60_000;
  const recentInjects: Array<{ text: string; ts: number }> = [];
  const rememberInject = (text: string): void => {
    // 与 tail 侧同一个规范形 (cleanUserText): 注入时挂在尾巴上的 system-reminder
    // (信封 / 名册增量 / mention hint) 在那边是被剥掉之后才来比对的。
    const t = cleanUserText(text);
    if (!t) return;
    recentInjects.push({ text: t, ts: Date.now() });
    // Slash commands land in the jsonl wrapped in <command-name>...</command-name>
    // tags; cleanUserText renders that as `/cmd args` (backticked). Push that
    // form too so the dedupe filter catches the tail's emission — without this,
    // /clear (and any other slash inject) echoes back as a quoted bubble.
    if (t.startsWith("/")) {
      const head = t.split(/\s+/, 1)[0] ?? t;
      const args = t.slice(head.length).trim();
      recentInjects.push({ text: `\`${head}${args ? ` ${args}` : ""}\``, ts: Date.now() });
    }
    if (recentInjects.length > 64) recentInjects.shift();
  };
  const isOwnInject = (text: string): boolean => {
    const now = Date.now();
    const t = text.trim();
    for (let i = recentInjects.length - 1; i >= 0; i--) {
      const e = recentInjects[i]!;
      if (now - e.ts > INJECT_TTL_MS) continue;
      if (e.text === t) return true;
    }
    return false;
  };

  // Assistant prose pushed EARLY from a pane capture (pre-card preamble). The
  // same text lands in the jsonl later — CC flushes a tool-terminated turn only
  // when the tool resolves, i.e. after the card is answered — so the tail would
  // re-send it. Match normalized (ws-stripped) so a wrapped/dedented pane copy
  // equals the clean jsonl text; boundary match covers a pane that only caught
  // part of a long preamble. findAssistantSend peeks (dup-guard for the per-
  // question flushBeforeCard re-calls); isOwnAssistantSend consumes one-shot.
  const recentAssistantSends: Array<{ sig: string; ts: number }> = [];
  const normAssistant = (s: string): string => s.replace(/\s+/gu, "");
  const findAssistantSend = (text: string): number => {
    const sig = normAssistant(text);
    if (sig.length < 12) return -1;
    const cutoff = Date.now() - INJECT_TTL_MS;
    for (let i = recentAssistantSends.length - 1; i >= 0; i--) {
      const e = recentAssistantSends[i]!;
      if (e.ts < cutoff) continue;
      if (sig === e.sig || sig.startsWith(e.sig) || e.sig.startsWith(sig) || sig.endsWith(e.sig) || e.sig.endsWith(sig)) return i;
    }
    return -1;
  };
  const rememberAssistantSend = (text: string): void => {
    const sig = normAssistant(text);
    if (sig.length < 12) return;
    recentAssistantSends.push({ sig, ts: Date.now() });
    if (recentAssistantSends.length > 32) recentAssistantSends.shift();
  };
  const isOwnAssistantSend = (text: string): boolean => {
    const i = findAssistantSend(text);
    if (i === -1) return false;
    recentAssistantSends.splice(i, 1); // one-shot: a genuine later re-say still streams
    return true;
  };

  // ── Typewriter stream lifecycle ────────────────────────────────────
  // WeCom spec: server polls us for stream refreshes for up to 6 min from the
  // original inbound. SDK queues replyStream calls per req_id, sends serially
  // (5s ack timeout each). After 6 min the server stops accepting refreshes.
  // We keep the stream open until either (a) the next inbound supersedes it,
  // (b) the hard cap fires (just under 6 min), (c) server rejects (s.dead),
  // or (d) we hit the byte cap. No idle-based close — claude can sit thinking
  // for >60s mid-turn and we don't want to drop the bubble while it's chewing.
  const FLUSH_MS = 250;
  const HARD_TIMEOUT_MS = 350_000;
  /** hard cap 到点时的中间结束语: 气泡必须 finish=true, 但 turn 还在跑 —— 明说
   *  「没完, 去链接看」, 而不是让气泡停在一句看似说完的话 / 一行过期的进度上。 */
  const STILL_WORKING = "⏳ 仍在处理中, 点击链接查看详情…";
  /** 软收口静默期。后端只能说"这条消息写完了"(codebuddy) 时, 等这么久没有新 item
   *  才认定一轮结束。取值只需盖住"叙述消息落盘 → 紧随其后的 function_call 落盘"
   *  这一段, 与模型思考/工具执行时长无关。
   *  codebuddy 默认 1s (实测叙述→function_call 间隔 4-8ms, 1s 已含 fs.watch
   *  抖动 / 落盘延迟余量; 派发子 agent 期间父 turn 本无文本产出, 若确有残留软收口
   *  会挂在 openAgents guard 上, 见 fireSoftTurnEnd);
   *  claude 默认 4s (硬信号兜底, 软收口极少触发)。可由 config 覆盖。 */
  const SOFT_TURN_END_DEFAULT_CLAUDE = 4_000;
  const SOFT_TURN_END_DEFAULT_CB = 1_000;
  const softTurnEndMsFor = (a: AttachState): number =>
    cfg.wrc.mirror.softTurnEndMs ?? (backendForPath(a.jsonlPath).name === "codebuddy" ? SOFT_TURN_END_DEFAULT_CB : SOFT_TURN_END_DEFAULT_CLAUDE);
  /** 未返回派发的挂账上限。到点即销账 —— 结束信号可能永远不来 (后台 agent 挂了 /
   *  平台没发通知 / 前台 result 因中断丢失), 而 CLI 侧起的 turn 没有 hardTimer,
   *  没有这个上限就是永久静默。 */
  const OPEN_AGENT_TTL_MS = 15 * 60_000;
  /** 子agent 刚返回后的宽限窗口。此刻立刻收口投出去的还是派发前那句独白 —— 父侧
   *  正要写真正的答复。宽限期内父侧一有产出就撤销重排, 真的没有下文才以独白兜底。 */
  const AGENT_RETURN_GRACE_MS = 15_000;
  /** 同一 query 轮次内, 与上一份终稿的近似度超过此值即判为重复投递。 */
  const DUP_CONCLUSION_RATIO = 0.8;
  /** 重复终稿抑制的时间上限 —— 轮次相同但隔了很久的答复仍算新答复。 */
  const DUP_CONCLUSION_WINDOW_MS = 10 * 60_000;
  const STREAM_SOFT_CAP = 18_000;
  const TOOL_DETAIL_TTL_MS = 24 * 60 * 60 * 1000;


  // turnId → { tools, target, expiresAt } registry for click-to-detail lookups.
  interface TurnRecord {
    tools: ToolEntry[];
    target: string;
    expiresAt: number;
  }
  const turnRegistry = new Map<string, TurnRecord>();
  const evictTurns = (): void => {
    const now = Date.now();
    for (const [k, v] of turnRegistry) if (v.expiresAt < now) turnRegistry.delete(k);
  };

  // ── 事件表已退役 (room 模型, wiring C): 这些判定只剩恒真桩, 保留调用点形状不动。 ──
  const eventOwned = (_id: string | undefined): boolean => true;
  const briefMode = (_a: AttachState): boolean => cfg.wrc.mirror.brief;
  const bubbleOwned = (_a: AttachState, _b: BriefBubble): boolean => true;
  const armBriefBubble = (a: AttachState, b: BriefBubble, turnId: string, channel?: string): void => {
    clearTimeout(b.hardTimer);
    const owner = b.owner;
    // 没有占位窗口 (传输不开占位) = 没有要到点收的气泡。
    if (placeholderWindowOf(b.room) > 0) b.hardTimer = setTimeout(() => {
      if (b.owner !== owner || !bubbleOwned(a, b)) return;
      const live = a.briefBubble === b && !a.briefConcluded;
      const rest = live ? STILL_WORKING : "";
      void finishBubble(a, b, briefLine(a, turnId, rest), true);
    }, Math.max(0, (b.expires ?? Date.now()) - Date.now()));
  };
  const newTurnId = (): string => `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const newMarkId = (): string => `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

  // typewriter 流收口时随流带的卡 (replyStreamWithCard 的 templateCard): 流 + 卡一体的写法契约表达不了, 所以这里仍要企微形态 ——
  // 但卡的内容与 brief 外一样由 toolDetailCard 产出, 经适配器的 renderTemplateCard 渲染, 不再有第二份字面。
  const detailCardFor = (s: ActiveStream, target: string): ReturnType<typeof renderTemplateCard> | undefined =>
    s.tools.length === 0 ? undefined : renderTemplateCard(toolDetailCard(s.turnId, s.tools.length, tagBadge(target)), MIRROR_CARD_LIMITS);

  const flushStream = async (s: ActiveStream): Promise<void> => {
    s.flushTimer = undefined;
    // P7-S2 严格群: 流式帧不出站; lastSent 推进避免反复重试。
    if (s.closed || s.dead || s.acc === s.lastSent || !eventOwned(s.eventId)) return;
    const content = s.acc;
    s.lastSent = content;
    try {
      await (s.pending = (s.pending ?? Promise.resolve()).catch(() => undefined).then(async () => {
        if (s.closed || s.dead || !eventOwned(s.eventId)) return;
        await client.replyStream(s.frame, s.streamId, withLinkedTagHeader(s.target, content || "…", chatTurnUrl(s.target, s.turnId)), false);
      }));
      log.debug({ turnId: s.turnId, len: content.length }, "stream flush ok");
    } catch (e) {
      log.warn({ turnId: s.turnId, err: (e as Error).message }, "stream flush failed; marking dead");
      s.dead = true;
    }
  };
  const scheduleFlush = (s: ActiveStream): void => {
    if (s.flushTimer || s.closed || s.dead) return;
    s.flushTimer = setTimeout(() => void flushStream(s), FLUSH_MS);
  };
  const finalizeStream = async (a: AttachState, s: ActiveStream, timedOut = false, stillWanted?: () => boolean): Promise<void> => {
    if (s.closed) return;
    s.closed = true;
    // 非 brief 路径的父 turn 收口 — subagent turns 一并关 (brief 路径在
    // closeBriefTurn 关, 双关幂等)。
    closeSubagentTurns(a);
    if (s.flushTimer) { clearTimeout(s.flushTimer); s.flushTimer = undefined; }
    if (s.idleTimer) { clearTimeout(s.idleTimer); s.idleTimer = undefined; }
    if (s.hardTimer) { clearTimeout(s.hardTimer); s.hardTimer = undefined; }
    // 没正文不写: finish=true 是整条覆盖, 空正文只会把 "…" ack 覆盖成光秃秃的
    // 链接头, 结束处理自己制造错发。气泡保持现有内容, 由 WeCom 6min 窗口自然
    // 到期。dead 流同理只做本地清理。
    // 例外是 hard cap 超时: turn 还在跑, 收口时缀上中间结束语 —— 这时即使没正文
    // 也有话可说, 不算空覆盖。
    const body = timedOut ? [s.acc, STILL_WORKING].filter((x) => x.trim()).join("\n\n") : s.acc;
    if (!s.dead && body.trim() && eventOwned(s.eventId)) {
      const card = detailCardFor(s, a.target);
      try {
        await s.pending?.catch(() => undefined);
        if (!eventOwned(s.eventId)) return;
        if (stillWanted?.() !== false) {
          if (card) {
            s.cardSent = true;
            await client.replyStreamWithCard(s.frame, s.streamId, withLinkedTag(a, body, undefined, s.turnId), true, { templateCard: card });
          } else {
            await client.replyStream(s.frame, s.streamId, withLinkedTag(a, body, undefined, s.turnId), true);
          }
          log.info({ sessionId: a.sessionId, turnId: s.turnId, accLen: s.acc.length, tools: s.tools.length, withCard: !!card, timedOut }, "stream finalize");
        }
      } catch (e) {
        log.warn({ sessionId: a.sessionId, turnId: s.turnId, err: (e as Error).message }, "stream finalize failed");
        s.dead = true;
      }
    } else {
      log.info({ sessionId: a.sessionId, turnId: s.turnId, accLen: s.acc.length, tools: s.tools.length, dead: s.dead }, "stream finalize (no body — not overwriting)");
    }
    if (s.tools.length > 0) {
      turnRegistry.set(s.turnId, {
        tools: s.tools,
        target: a.target,
        expiresAt: Date.now() + TOOL_DETAIL_TTL_MS,
      });
      evictTurns();
    }
    if (a.liveStream === s) a.liveStream = undefined;
  };

  const openStream = (a: AttachState, frame: WsFrameHeaders, streamId: string, eventId = a.activeEventId): ActiveStream => {
    const s: ActiveStream = {
      eventId,
      turnId: newTurnId(),
      frame, streamId,
      target: a.target,
      ...(a.channel ? { dest: a.channel } : {}),
      acc: "", lastSent: "",
      capped: false, closed: false, dead: false, cardSent: false,
      tools: [], sawTool: false,
    };
    // 微信没有 stream 窗口: 到点收口只会多发一条「仍在处理中」, 白占它那几格出站额度 —— 窗口取传输的 caps (微信 24h ≈ 不收); 传输不认的 room 按企微口径 HARD_TIMEOUT_MS。
    s.hardTimer = setTimeout(() => void finalizeStream(a, s, true), placeholderWindowOf(roomOfPrincipal(a.channel || a.target)) || HARD_TIMEOUT_MS);
    log.info({ sessionId: a.sessionId, turnId: s.turnId, streamId }, "stream open");
    return s;
  };

  // Standalone fallback (no live stream / stream dead). Per-attachment FIFO so
  // pushes from a single mirror stay ordered; different mirrors run in parallel.
  // 头挂 chat 详情页的票据: 本轮那条 turn。没有活 turn 可挂 → undefined, 头退回裸
  // `emoji #tag` (withLinkedTagHeader 自己兜)。
  const chatTurnUrl = (target: string, turnId: string | undefined): string | undefined =>
    turnId
      ? buildChatUrl(publicBaseOf(cfg.daemon), cfg.daemon.host, cfg.daemon.port, turnId, roleUniq(target), target)
      : undefined;

  // `[mirror]` / `[wezard]` 系统提示不是答给谁的话, 不标方向。
  const withLinkedTag = (a: AttachState, content: string, seq?: string, turnId?: string): string =>
    withLinkedTagHeader(a.target, content, chatTurnUrl(a.target, turnId ?? a.briefTurnId), seq,
      /^\[(mirror|wezard)\]/.test(content.trim()) ? undefined : a.replyTo);

  // 空正文一票否决 (近源拦截): 剥掉可能存在的路由头 (`.name:` / `[.name](url):`)
  // 后没有可见内容就不发。中央 chat-gate (last-response 的 SDK 包装) 是最后一道
  // 防线; 这里拦在源头 —— 空内容不进 standalonePending FIFO、不占防抖 buf、
  // 不重置计时器, 免得"空 part 入队 → flush 时 join 出空串"的死角。
  const hasVisibleBody = (content: string): boolean => parseTagHeader(content).body.length > 0;

  // 推到本轮的频道 (人从别的群叫它 → 回那个群)。私聊轮的正文 brief 下在上游
  // turnSilent 已被拦下; 非 brief 的逐条推送在这里兜一道 —— 只放 `[mirror]` /
  // `[wezard]` 系统提示 (它们回 home)。
  const sendStandalone = (a: AttachState, content: string, stillWanted?: () => boolean): void => {
    const eventId = a.activeEventId;
    if (!hasVisibleBody(content) || !eventOwned(eventId)) return;
    if (isPrivate(a) && !/^\[(mirror|wezard)\]/.test(content.trim())) return;
    // P7-S2 严格群: 系统提示照放, 模型正文一律走 chat_reply / chat_say。
    const chatId = replyChatId(a);
    const room = roomOfPrincipal(a.channel || a.target);
    const turnId = a.briefTurnId ?? a.liveStream?.turnId; // 推送是排队异步的, 到发出时 turn 早已收口
    const pieces = splitMarkdown(content, Math.max(200, cfg.wrc.mirror.chunkBytes - TAG_HEADER_BUDGET));
    const chunks = pieces.map((p, i) =>
      withLinkedTag(a, p, pieces.length > 1 ? `${i + 1}/${pieces.length}` : undefined));
    a.standalonePending = a.standalonePending
      .then(async () => {
        for (const c of chunks) {
          if (!eventOwned(eventId) || stillWanted?.() === false) return;
          try {
            const r = await sendMd(room, c);
            if (r.ok) log.info({ sessionId: a.sessionId, turnId, chatId, len: c.length }, "standalone pushed");
            else log.warn({ sessionId: a.sessionId, chatId, err: r.reason }, "standalone push failed");
          } catch (e) {
            log.warn({ sessionId: a.sessionId, chatId, err: errText(e) }, "standalone push failed");
          }
        }
      })
      .catch(() => undefined);
  };

  // Claude Code 启动期的外部 CLAUDE.md 导入确认框停在屏上、而 spawn 按授权口径没有代按
  // (该 cwd 的导入没全部落进 wrc.externalImports.allow): 一条 [mirror] 通知让人回 pane
  // 点 Yes —— 不点的话粘贴会被模态吞掉。同一个 pane 只发一次; 重生会换 pane, 那是新的
  // 一次出生, 该再说一遍。
  const externalImportNoticed = new Set<string>();
  const noticeExternalImports = (a: AttachState | undefined, target: string, blocked: "external-imports" | undefined): void => {
    if (blocked !== "external-imports") return;
    const pane = a?.tmuxPane ?? "";
    const key = `${target}\u0000${pane}`;
    if (externalImportNoticed.has(key)) return;
    externalImportNoticed.add(key);
    const text = "[mirror] ⚠ pane 停在「Allow external CLAUDE.md file imports?」确认框, 需要回 CLI 手动点 Yes 才会继续"
      + " —— wezard 未代按: 该 cwd 的外部导入没有全部落进 wrc.externalImports.allow。";
    if (a) sendStandalone(a, text);
    else log.warn({ target, blocked }, "external imports prompt waiting for a human (无附着, 只落日志)");
  };

  // Like sendStandalone but skips withTagHeader — content already contains the tag header (e.g. as a link).
  const sendRaw = (a: AttachState, content: string): void => {
    const eventId = a.activeEventId;
    if (!hasVisibleBody(content) || !eventOwned(eventId)) return;
    const chatId = replyChatId(a);
    const room = roomOfPrincipal(a.channel || a.target);
    const turnId = a.briefTurnId ?? a.liveStream?.turnId;
    a.standalonePending = a.standalonePending
      .then(async () => {
        if (!eventOwned(eventId)) return;
        try {
          const r = await sendMd(room, content);
          if (r.ok) log.info({ sessionId: a.sessionId, turnId, chatId, len: content.length }, "raw pushed");
          else log.warn({ sessionId: a.sessionId, chatId, err: r.reason }, "raw push failed");
        } catch (e) {
          log.warn({ sessionId: a.sessionId, chatId, err: errText(e) }, "raw push failed");
        }
      })
      .catch(() => undefined);
  };

  // Pre-card preamble recovery. Called right before an approval card when the
  // gating tool_use is NOT yet in the jsonl (mirror mode: CC defers the whole
  // tool-terminated turn's flush until the tool resolves — after the card is
  // answered). The "why" text is therefore only in the live pane; capture it,
  // push it ahead of the card, and remember it so the later jsonl-tailed copy
  // is dropped as a dup. Enqueues on standalonePending, which flushBeforeCard
  // awaits — so the card lands after. Fail-safe: any miss → just the card.
  const sendPanePreamble = async (a: AttachState): Promise<void> => {
    if (!cfg.wrc.mirror.panePreamble || !a.tmuxPane) return;
    try {
      const pane = await capturePaneTail(a.tmuxPane, PANE_PREAMBLE_ROWS);
      const text = extractPaneAssistantTail(pane);
      if (!text || findAssistantSend(text) !== -1) return; // nothing new / already queued
      rememberAssistantSend(text);
      sendStandalone(a, text);
      log.info({ sessionId: a.sessionId, len: text.length }, "flushBeforeCard: pushed pane preamble before card");
    } catch (e) {
      log.warn({ sessionId: a.sessionId, err: (e as Error).message }, "pane preamble capture failed");
    }
  };

  // Debounce 聚合: 仅 standalone 路径用。窗口内 onItem 多次落入 → 合并成单条 markdown。
  // 0 关闭时退化为透传。flushStandalone 也用于 detach / teardown 时的 drain。
  // parts 在 enqueue 时已过 hasVisibleBody, flush 端再过滤一遍是纵深防御 ——
  // 防的是绕过 enqueue 直写 buf 的未来代码路径。
  const flushStandalone = (a: AttachState): void => {
    const buf = a.standaloneBuf;
    if (!buf) return;
    a.standaloneBuf = undefined;
    const merged = buf.parts.filter((p) => hasVisibleBody(p)).join("\n\n");
    if (merged) sendStandalone(a, merged);
  };

  const enqueueStandalone = (a: AttachState, content: string): void => {
    if (!hasVisibleBody(content)) return;
    const ms = cfg.wrc.mirror.standaloneDebounceMs;
    if (ms <= 0) {
      sendStandalone(a, content);
      return;
    }
    if (a.standaloneBuf) {
      clearTimeout(a.standaloneBuf.timer);
      a.standaloneBuf.parts.push(content);
      a.standaloneBuf.timer = setTimeout(() => flushStandalone(a), ms);
      return;
    }
    a.standaloneBuf = {
      parts: [content],
      timer: setTimeout(() => flushStandalone(a), ms),
    };
  };

  const recordToolEntry = (s: ActiveStream, item: RenderItem): void => {
    if (item.kind === "tool_use") {
      for (const c of item.calls) {
        s.tools.push({ toolUseId: c.toolUseId, name: c.name, input: c.input });
      }
    } else if (item.kind === "tool_result") {
      // Match by toolUseId; if not found, append a standalone result entry.
      const existing = item.toolUseId
        ? s.tools.find((t) => t.toolUseId === item.toolUseId && t.result === undefined)
        : undefined;
      if (existing) existing.result = item.full;
      else s.tools.push({ toolUseId: item.toolUseId, name: "(result)", input: undefined, result: item.full });
    }
  };

  // ── Outbound deferral (DEFERRED / AWAITING_APPR state machine) ────────
  // 进入 AWAITING_APPR 的唯一触发口是 daemon 真要发卡前调的 flushBeforeCard。
  // 历史上 mirror 这边还做过一次本地 needsApproval 预判直接早闪 standalone, 但那
  // 条路无法预知 hook 会不会被 auto / bypass / 自定义 self-call 放行 — 预判错时
  // 就会出现 standalone 已经发出、随即又新开 stream 的"气泡分裂"。现在去掉,
  // 让 flushBeforeCard 作为单一信号: 发卡的真实路径 → flush as standalone,
  // 不发卡的所有路径 (auto mode、cache、bypass) → deferMs 计时器原地促进到 STREAMING。

  const renderBuf = (buf: RenderItem[]): string =>
    buf.map((i) => ("body" in i ? i.body : "")).filter(Boolean).join("\n\n");

  // Drain any pending standalone debounce so the prior turn's tail content
  // doesn't sandwich into our pre-card flush. Caller already ensured `outbound`
  // points at a deferred slot.
  const flushPendingStandalone = (a: AttachState): void => {
    if (!a.standaloneBuf) return;
    clearTimeout(a.standaloneBuf.timer);
    flushStandalone(a);
  };

  // Skill 反馈 (/model 的 "Switch model to …" 等) 是用户敲完命令正在等的回执 ——
  // 不进 standaloneDebounceMs 防抖窗 (默认 30s, 对交互回执就是纯延迟)。先清掉
  // 在途 debounce 缓冲保序 (同批 drain 里先到的 user 回显不能被反超), 再立即发。
  const sendStandaloneNow = (a: AttachState, content: string): void => {
    flushPendingStandalone(a);
    sendStandalone(a, content);
  };

  // Path A: a needs-approval tool_use just landed. Aggregate the buffer as one
  // standalone, send it BEFORE the approval card race, transition to AWAITING_APPR.
  const discardUnownedOutbound = (a: AttachState, out: OutboundState): boolean => {
    if (eventOwned(out.eventId)) return false;
    if (out.kind === "deferred") clearTimeout(out.timer);
    if (a.outbound === out) a.outbound = undefined;
    return true;
  };
  const promoteToStandalone = (a: AttachState): void => {
    const out = a.outbound;
    if (out?.kind !== "deferred" || discardUnownedOutbound(a, out)) return;
    clearTimeout(out.timer);
    const md = renderBuf(out.buf);
    a.outbound = { kind: "awaiting_appr", eventId: out.eventId, frame: out.frame, streamId: out.streamId };
    flushPendingStandalone(a);
    if (md) sendStandalone(a, md);
    log.info(
      { sessionId: a.sessionId, items: out.buf.length, mdLen: md.length },
      "outbound: DEFERRED → AWAITING_APPR (needs-approval flush)",
    );
  };

  // Path C: turn ended inside the deferral window (fast pure-text reply, or
  // an end-to-end tool turn that happened to fit in the window). The inbound's
  // streamId is already showing a "loading" bubble in WeCom (server polls us
  // for every msg.msgid; we haven't replied to this one) — sending a separate
  // standalone leaves that loading bubble dangling until WeCom's ~6-min
  // server-side timeout. Push the buffered content into the held streamId
  // with finish=true so the bubble fills + closes in one shot.
  //
  // Split mirrors the STREAMING tool→FINAL_text rule: if buf saw a tool AND
  // ends with a run of final-text items, peel that run out into a standalone
  // so the answer gets its own bubble (preview = real answer, not tool noise).
  // Pure-text turn or no trailing final text → no split, all into streamId.
  const exitDeferredAsFinalStream = (a: AttachState): void => {
    const out = a.outbound;
    if (out?.kind !== "deferred" || discardUnownedOutbound(a, out)) return;
    clearTimeout(out.timer);
    const buf = out.buf;
    const sawTool = buf.some((i) => i.kind === "tool_use" || i.kind === "tool_result");
    let bubbleEnd = buf.length;
    if (sawTool) {
      while (bubbleEnd > 0) {
        const it = buf[bubbleEnd - 1]!;
        if (it.kind === "text" && it.final === true) bubbleEnd--;
        else break;
      }
    }
    const bubbleItems = buf.slice(0, bubbleEnd);
    const trailingFinal = buf.slice(bubbleEnd);
    const bubbleMd = renderBuf(bubbleItems);
    const trailingMd = renderBuf(trailingFinal);
    a.outbound = undefined;
    flushPendingStandalone(a);
    void (async () => {
      try {
        // 有正文才写旧 streamId (收入 stream); 空缓冲一个字都不写 —— 否则
        // loading 气泡被 " " 覆盖, 结束处理自己凭空制造一条空消息。
        // P7-S2 严格群: 终句不写流 (占位保持, 交付走 chat_reply)。
        if (bubbleMd && eventOwned(out.eventId)) await client.replyStream(out.frame, out.streamId, withLinkedTag(a, bubbleMd), true);
      } catch (e) {
        log.warn(
          { sessionId: a.sessionId, err: (e as Error).message },
          "exit-deferred finalize failed; falling back to standalone",
        );
        if (bubbleMd && eventOwned(out.eventId)) sendStandalone(a, bubbleMd);
      }
      if (trailingMd && eventOwned(out.eventId)) sendStandalone(a, trailingMd);
    })();
    log.info(
      { sessionId: a.sessionId, items: buf.length, bubbleLen: bubbleMd.length, trailingLen: trailingMd.length, sawTool },
      "outbound: DEFERRED → IDLE (turn_end, finalized to streamId)",
    );
  };

  // Path B: deferral timer fired without a needs-approval tool. Open a normal
  // stream and replay the buffer through onItem — it'll flow through the
  // STREAMING branch since outbound is now undefined.
  const promoteToStream = (a: AttachState): void => {
    const out = a.outbound;
    if (out?.kind !== "deferred" || discardUnownedOutbound(a, out)) return;
    const { buf, frame, streamId } = out;
    a.outbound = undefined;
    const s = openStream(a, frame, streamId, out.eventId);
    a.liveStream = s;
    if (buf.length === 0) {
      // Empty buffer — claude still thinking. Send the "…" ack so the user
      // sees the bubble; subsequent items grow it as today.
      void (async () => {
        try {
          if (!eventOwned(s.eventId) || s.closed) return;
          await (s.pending = client.replyStream(frame, streamId, withTagHeader(a.target, "…"), false));
        } catch (e) {
          log.warn({ sessionId: a.sessionId, err: (e as Error).message }, "stream initial ack failed");
        }
      })();
    }
    log.info(
      { sessionId: a.sessionId, items: buf.length, turnId: s.turnId },
      "outbound: DEFERRED → STREAMING (timer)",
    );
    for (const item of buf) onItem(a, item);
  };

  const enterDeferred = (a: AttachState, frame: WsFrameHeaders, streamId: string): void => {
    // Safety net: if nothing ever arrives (inject stuck, claude crashed, or
    // claude went silent forever), promote-to-stream after 5 min to clean up.
    // The REAL deferral window (cfg.wrc.mirror.outboundDeferMs) is armed by
    // handleDeferredItem when the first tail item lands — measuring from "claude
    // starts producing" not from "dispatch starts", which would otherwise fire
    // during inject latency (typical 1-4s for tmux paste verify) + post-inject
    // thinking gap (often 5-15s for non-trivial prompts) and falsely promote
    // an empty buffer before any tool_use can be evaluated for approval-needs.
    const SAFETY_MS = 5 * 60_000;
    const timer = setTimeout(() => promoteToStream(a), SAFETY_MS);
    a.outbound = { kind: "deferred", eventId: a.activeEventId, buf: [], frame, streamId, timer };
    log.info({ sessionId: a.sessionId, safetyMs: SAFETY_MS }, "outbound: IDLE → DEFERRED (safety net)");
  };

  // Buffer / decide while in DEFERRED. user_text is CLI-side typing (not the
  // WeCom inbound), unrelated to this turn — drop. tool_use triggers Path A
  // when ANY parallel call needs approval. First item arms the short window;
  // subsequent items don't reset (bounded promote delay).
  const handleDeferredItem = (a: AttachState, item: RenderItem): void => {
    const out = a.outbound;
    if (out?.kind !== "deferred" || discardUnownedOutbound(a, out)) return;
    if (item.kind === "turn_end") {
      exitDeferredAsFinalStream(a);
      return;
    }
    if (item.kind === "user_text") return;
    // Skill outputs (e.g. /model) bypass deferred filtering — emit directly
    // as a standalone bubble so the user sees the result immediately.
    if (item.kind === "skill_output") {
      if (!item.quiet) sendStandaloneNow(a, item.body);
      return;
    }
    const wasEmpty = out.buf.length === 0;
    out.buf.push(item);
    if (wasEmpty) {
      // First activity from claude — swap the safety net for the short defer
      // window. flushBeforeCard 会在真要发卡前把 buf 转 AWAITING_APPR; 没卡可发
      // 时这个计时器到点就 promoteToStream, 让 bypass/auto 场景也只走一条 stream。
      clearTimeout(out.timer);
      const deferMs = cfg.wrc.mirror.outboundDeferMs;
      out.timer = setTimeout(() => promoteToStream(a), deferMs);
      log.info({ sessionId: a.sessionId, deferMs, kind: item.kind }, "outbound: first item → short defer armed");
    }
  };

  // ── Brief mode ────────────────────────────────────────────────────────
  // 每个 turn 挂一条气泡: ack 时就写进 `tag 详情链接 …` (finish=false, 不立刻关掉),
  // 让群里从收到消息那一刻起就有详情页入口。收口时:
  //   • 正文到位 → 以 `链接 正文` 覆盖这条气泡。
  //   • 始终没正文 / 过 6min 窗口 → 以最新 CoT 进度行 (没有则纯 `链接`) 收口。
  //   • 气泡已收口或无气泡 turn (CLI 侧发起) → 正文另发一条 standalone。
  // 其它所有 item 只写入 turn detail store。
  // 能证明"assistant 已经在产出"的 item —— 见到它们才补开无气泡 turn。
  const BRIEF_TURN_OPENERS = new Set<RenderItem["kind"]>(["text", "tool_use", "tool_result", "skill_output"]);
  // 父 agent 自己的发言 —— 只有这些能推翻"上一条消息说完了"的收口意图。其余 item
  // (tool_result / 完成通知 / 平台注入的 user 行) 都不是父侧产出, 只把欠着的那次
  // 软收口往后顺延, 不销欠账。见 onItem 的 softOwed 分支。
  // turn_end / goal_start 同样销欠账 —— 一个是权威收口 (软形态会在紧随其后的分支里
  // 重新记上欠账), 一个是整个 turn 交给 goal 模式接管。
  const SOFT_END_CANCELLERS = new Set<RenderItem["kind"]>(["text", "thinking", "tool_use", "turn_end", "goal_start"]);

  // ── CoT 进度行 (brief 气泡) ─────────────────────────────────────────
  // 一轮里正文要等 final text 才落地, 中间几十秒到几分钟气泡只有一个 "…"。这里把最新的
  // thinking / 工具调用覆盖进这条还没收口的气泡, 让群里看得到进展。三条硬约束:
  //   • 只写"还没收口的气泡" —— 结论一到 finishBubble 就用 `链接 正文` 整条替换, 进度
  //     不会留在最终气泡里 (这是它与已下线的 thinkStyle 的分界线: 那次是把整轮 reasoning
  //     拼进正文, 单条体积翻几倍被 md-chunk 切成多页刷屏);
  //   • 单行定长 (COT_MAX_CHARS), 无论 thinking 多长恒定一行, 不存在刷屏可能;
  //   • 节流 —— 气泡刷新是整条内容重发, 高频 thinking 不能 1:1 打到 stream 上。
  const COT_MAX_CHARS = 100;
  const COT_FLUSH_MS = 1500;

  // 压成一行的进度片段, 纯文本上气泡 (不包代码段)。safeForMarkdown 必须先于截断:
  // 进度行与链接头同行, thinking 里的 `[]`<>` 会戳破链接与排版。尾随的省略号 =
  // "还在进行中"; 截断与进行中共用同一个 …, 不叠加两个。
  const cotLine = (s: string): string => {
    const flat = safeForMarkdown(s.replace(/\s+/g, " ").trim());
    return flat ? `${flat.slice(0, COT_MAX_CHARS)}…` : "";
  };

  const cotToolLabel = (calls: Array<{ name: string; input: unknown }>): string =>
    calls.map((c) => `${c.name} ${renderToolInputCompact(c.input, 60)}`.trim()).join(" / ");

  const clearCot = (a: AttachState): void => {
    if (a.cotTimer) { clearTimeout(a.cotTimer); a.cotTimer = undefined; }
    a.cotText = undefined;
    a.cotTool = undefined;
  };

  /** 回执轮的 CoT 静默判定已随事件表退役 (room 模型): CoT 进度一律允许推进。 */
  const receiptProgress = (_a: AttachState, _text?: string): boolean => true;
  const flushCot = async (a: AttachState): Promise<void> => {
    a.cotTimer = undefined;
    // P7-S2 严格群: CoT 进度行不出站, 占位保持「…」。
    // 展示选取: assistant text (含 thinking) 优先; 没有新 text 时才落最新 tool_use。
    const text = a.cotText ?? a.cotTool;
    a.cotText = undefined;
    a.cotTool = undefined;
    const b = a.briefBubble;
    const turnId = a.briefTurnId;
    // 收口后这一路全部失效: 气泡要么已 done, 要么 turn 已经换人/清空。
    if (!text || !b || b.done || !turnId || a.briefConcluded || !bubbleOwned(a, b) || !receiptProgress(a, text)) return;
    a.cotLastSent = text;
    try {
      await (b.pending = (b.pending ?? Promise.resolve()).catch(() => undefined).then(async () => {
        if (b.done || a.briefBubble !== b || a.briefTurnId !== turnId || !bubbleOwned(a, b) || !receiptProgress(a, text)) return;
        // 非终态刷新 (进度行): 传输没有 update / 气泡没开成 = 静默跳过, 不影响收口。
        if (b.handle) await transportOf(b.room)?.placeholder?.update?.(b.handle, briefLine(a, turnId, text));
      }));
    } catch (e) {
      log.debug({ sessionId: a.sessionId, turnId, err: (e as Error).message }, "brief: cot refresh failed");
    }
  };

  /** 推进气泡里的 CoT 进度。节流窗口内到达的多条只留最后一条 —— 进度永远只展示"最新"。 */
  const updateBriefProgress = (a: AttachState, raw: string): void => {
    const b = a.briefBubble;
    if (!b || b.done || a.briefConcluded || !bubbleOwned(a, b) || !receiptProgress(a, raw)) return;
    const line = cotLine(raw);
    if (!line) return;
    a.cotText = line;
    if (a.cotTimer) return;
    a.cotTimer = setTimeout(() => void flushCot(a), COT_FLUSH_MS);
  };

  /** tool_use 进度进 tool 槽 (不顶掉待发的 assistant text): flush 时 text 优先,
   *  只有没有新 text 的窗口才把最新 tool 行刷上气泡。节流与 text 共用一个计时器。 */
  const updateBriefToolProgress = (a: AttachState, raw: string): void => {
    const b = a.briefBubble;
    if (!b || b.done || a.briefConcluded || !bubbleOwned(a, b) || !receiptProgress(a, raw)) return;
    const line = cotLine(raw);
    if (!line) return;
    a.cotTool = line;
    if (a.cotTimer) return;
    a.cotTimer = setTimeout(() => void flushCot(a), COT_FLUSH_MS);
  };

  // 链接落到 chat 视图: 默认选中本 turn 所属的 #tag, 贴底显示整条会话。turnId 依旧
  // 是凭据 (不可枚举), 只是页面从"一个 turn"扩成"这个 chat 的全部会话"。
  // wizard 名字作为 ww_uniq 传下去, 让同一个 wizard 的所有 turn 详情都复用一个 WeCom 窗口。
  // 头怎么写归 chatHead (默认 wizard 在 home 群: 企微只留名字链接, 微信不写头); 头与正文都空时留 `…`, 不发空气泡。
  const briefLine = (a: AttachState, turnId: string, rest: string): string =>
    headed(chatHead(a.target, chatTurnUrl(a.target, turnId)), rest) || "…";

  // WeCom 客户端收到 finish=true 后仍有打字机动画要播放, standalone 排队前留一小段渲染时间。
  const BUBBLE_FINISH_SETTLE_MS = 600;
  const finishBubble = async (a: AttachState, b: BriefBubble | undefined, content: string, raw = false): Promise<void> => {
    if (!b || b.done || !bubbleOwned(a, b)) return;
    const owner = b.owner;
    b.done = true;
    clearTimeout(b.hardTimer);
    if (a.briefBubble === b) a.briefBubble = undefined;
    // 气泡要定稿了 —— 排队中的 CoT 进度必须撤掉, 否则它会把 `链接 正文` 覆盖回进度行。
    clearCot(a);
    const p = (async () => {
      try {
        await b.pending?.catch(() => undefined);
        if (b.owner !== owner || !bubbleOwned(a, b)) return;
        // cover = finish=true 整条覆盖; 没成 (没句柄 / 过窗口 / 频道帖不做 stream / 被拒) 同样走下面的 standalone 兜底。
        const ph = transportOf(b.room)?.placeholder;
        if (!b.handle || !ph || !(await ph.cover(b.handle, raw ? (content || " ") : withLinkedTag(a, content || " ")))) throw new Error("placeholder cover refused");
        // 给 WeCom 客户端留一点时间完成打字机动画, 再放行 standalone 队列。
        await new Promise<void>((r) => setTimeout(r, BUBBLE_FINISH_SETTLE_MS));
      } catch (e) {
        log.warn({ sessionId: a.sessionId, err: (e as Error).message }, "brief: bubble finish failed; standalone fallback");
        if (content.trim()) raw ? sendRaw(a, content) : sendStandalone(a, content);
      }
    })();
    // 链入 standalonePending, 后续 sendStandalone/sendRaw 自然等 finish 完成。
    a.standalonePending = a.standalonePending.then(() => p).catch(() => undefined);
    return p;
  };

  const finishBriefBubble = (a: AttachState, content: string, raw = false): Promise<void> => finishBubble(a, a.briefBubble, content, raw);

  // 让一个已建好记录的 turn 成为活跃 turn。turn 级状态在这里统一归零 —— 唯一入口。
  const openBriefTurn = (a: AttachState, q: QueuedTurn): void => {
    a.briefTurnId = q.turnId;
    a.briefBubble = q.bubble;
    a.briefIsSlash = q.isSlash;
    a.briefHadTool = false;
    a.briefConcluded = false;
    a.briefLastText = undefined;
    a.cotLastSent = undefined;
    clearCot(a); // turn 级状态 —— 进度行跟着气泡走, 不能跨 turn 残留
    log.info({ sessionId: a.sessionId, turnId: q.turnId, isSlash: q.isSlash }, "brief: turn started");
  };

  // 上下文断点落一条独立记录 —— 清空/轮换发生在两轮之间, 分隔线就画在两轮之间。
  // 挂在"下一轮"上等于要等人再开口才显形, 而那一轮还可能被当成空壳 turn 丢掉。
  // sessionId 记断点之后的那个: detail-store 的轮换判定以它为基准, 免得紧随其后的
  // 第一轮又被判成一次轮换、多画一条线。
  const markCut = (target: string, sessionId: string, cut: CtxCut): void => {
    recordMark({ id: newMarkId(), target, sessionId, cut });
    log.info({ target, sessionId, cut }, "detail: context cut marked");
  };

  const PENDING_FROM_TTL_MS = 5 * 60_000;
  /** 同上, 出处那一枚印章。 */
  const consumeFrom = (a: AttachState): TurnFrom | undefined => {
    const p = a.pendingFrom;
    a.pendingFrom = undefined;
    return p && Date.now() - p.at <= PENDING_FROM_TTL_MS ? p.from : undefined;
  };

  /** 公开派活的那个同伴 —— 回复的头要标给它 (见 AttachState.replyTo)。 */
  const publicPeer = (from: TurnFrom | undefined): string | undefined =>
    from?.kind === "peer" && from.public ? from.from : undefined;

  /** reload 后 tail 从 EOF 接上: 正在跑的这一轮的开头那句已在身后, 它的印章随旧进程没了。
   *  那句话自己带着出处 —— 信封 (定时任务 / 老转录), 或 room 唤醒头 + 触发行 (见 turn-opening.ts); 都读不出 = undefined。 */
  const openingOf = (a: AttachState): { channel: string; speaker?: string; from?: TurnFrom; query: string } | undefined => {
    const t = a.jsonlPath ? lastUserTurn(a.jsonlPath, a.openingOffset) : undefined;
    a.activeEventId = t?.env?.eventId;
    return turnOpening(t, baseOfKey(a.target), (name) => wizardStore()?.byName(stripSigil(name))?.target, deps.roomOfHash);
  };

  /** 频道印章: 有新印章就换频道; 没有则 `reset` (CLI 手敲 / 人从聊天发起) 回到
   *  home, 其余续写 (收口后的补写) 沿用上一轮。`from` = 本轮的出处, 答给谁跟着频道走。
   *  返回 reload 后从 transcript 读回的开头那句 (见 openingOf), 没读到 = undefined。 */
  const consumeChannel = (a: AttachState, reset: boolean, from: TurnFrom | undefined): string | undefined => {
    const p = a.pendingChannel;
    a.pendingChannel = undefined;
    const seeded = a.channelSeeded;
    a.channelSeeded = true;
    if (p && Date.now() - p.at <= PENDING_FROM_TTL_MS) {
      a.channel = p.channel === baseOfKey(a.target) ? undefined : p.channel;
      a.speaker = p.speaker;
      a.replyTo = publicPeer(from);
      a.convFrom = from;
    } else if (reset) {
      a.channel = undefined;
      a.speaker = undefined;
      a.replyTo = undefined;
      a.convFrom = undefined;
    } else if (from) {
      a.convFrom = from;
    } else if (!seeded) {
      // reload 后的第一轮续写: 内存里的频道随进程没了, 缺省 = home 会把一段私聊的
      // 后续记成群里公开说的 (rolepage 上私聊窗口从此不再更新), 私聊的终句还会推进群。
      // 先信这一轮开头那句自带的信封; 没有 (人在 home / CLI 里说的) 才接回最近一轮的印章 ——
      // 刚出生的分身没有「最近一轮」, 只能靠信封。
      const opening = openingOf(a);
      const last = opening ?? lastChannelOf(a.target);
      if (last) {
        a.channel = last.channel === baseOfKey(a.target) ? undefined : last.channel;
        a.speaker = last.speaker;
        a.replyTo = publicPeer(last.from);
        a.convFrom = last.from;
      }
      return opening?.query;
    }
    // 私聊派来的活 (不是回执) 这一轮必是私聊, 不论印章带没带频道: 进群的只能是人问的事的
    // 交代与显式公开。带 task 的 fork 分身就只有出处、没有频道印章, 退回 home 就把私聊派的活答进了群。
    if (from?.kind === "peer" && !from.public && !from.receipt && !from.transferred) {
      a.channel = "";
      a.speaker = undefined;
      a.replyTo = undefined;
    }
    return undefined;
  };
  /** 本轮落 turn 记录的频道字段。 */
  const channelFields = (a: AttachState): { channel: string; speaker?: string; eventId?: string } =>
    ({ channel: a.channel ?? baseOfKey(a.target), speaker: a.speaker, eventId: a.activeEventId });
  /** 私聊轮: 回复只落 turn 记录。 */
  const isPrivate = (a: AttachState): boolean => a.channel === "";
  /** 本轮回复该推去的 chatId。 */
  const replyChatId = (a: AttachState): string => stripPrincipalPrefix(a.channel || a.target);


  // 详情页要按后端的名字称呼它 ("Claude 正在思考" / "CodeBuddy 正在思考") —— 后端
  // 由 transcript 落盘路径唯一确定, 所以每次开 turn 时现算, 不必额外记在 AttachState 上。
  const cliOf = (a: AttachState): CliBackendName | undefined =>
    a.jsonlPath ? backendForPath(a.jsonlPath).name : undefined;

  // ── 印章 (见 Seal) ──────────────────────────────────────────────
  // 盖在行上而不是格子里: 注入时记下, 行在 transcript 里露面时认领。比回显去重的 60s 活得久 ——
  // 排在长轮后面的那一行露面时早过了 60s, 认不出就会被当成人在 CLI 里敲的。
  const SEAL_TTL_MS = 2 * 3600_000;
  const sealKeys = (text: string): string[] => {
    const t = cleanUserText(text);
    if (!t.startsWith("/")) return t ? [t] : [];
    const head = t.split(/\s+/, 1)[0] ?? t;
    const args = t.slice(head.length).trim();
    return [t, `\`${head}${args ? ` ${args}` : ""}\``];
  };
  const pushSeal = (a: AttachState, s: Seal): void => {
    const now = Date.now();
    a.seals = [...(a.seals ?? []).filter((x) => now - x.at <= SEAL_TTL_MS), s];
  };
  /** 露面的这一行认领它的印章, 先注入的先认。CLI 把排队的几句并成一行时, 包含在里面的都算
   *  露过面, 出处取第一枚。认不出 = undefined。 */
  const takeSeal = (a: AttachState, said: string, pick: (x: Seal) => boolean = () => true, eventId?: string): Seal | undefined => {
    const t = said.trim();
    const hit = (x: Seal): boolean => pick(x) && (eventId ? x.eventId === eventId : !x.eventId && x.keys.some((k) => k === t || (k.length >= 8 && t.includes(k))));
    const seals = a.seals ?? [];
    const hits = seals.filter(hit);
    // CLI 把排队的几句并成一行, 这一轮只能有一个去向: 里面有私聊的那句就是私聊 —— 它的答复不能
    // 跟着人的话进群; 没有才轮到人从聊天说的那句 (它的轮次与气泡早已建好)。
    const first = hits.find((x) => x.channel === "") ?? hits.find((x) => !!x.turn) ?? hits[0];
    if (!first) return undefined;
    a.seals = seals.filter((x) => !hit(x));
    hits.filter((x) => x !== first && x.turn && !x.activated).forEach((x) => mergedAway(a, x.turn!));
    return first;
  };
  /** 人那句被并进了一轮私聊: 它预建的气泡与轮次收口成一个链接 —— 答复不进群, 也不让气泡挂到超时。 */
  const mergedAway = (a: AttachState, q: QueuedTurn): void => {
    void finishBubble(a, q.bubble, briefLine(a, q.turnId, "（这句和一段私聊并成了一轮, 答复只在 rolepage）"), true);
    recordTurnClose(q.turnId);
  };
  /** 人在聊天里说的那一句接成活跃 turn: 收掉在跑的那一轮, 频道与发话人取它自己的印章。
   *  `at` = 那一行落盘的时刻: 排队的那句从这一刻才开始被处理, 轮次的起点以它为准; 闲时当场接上就是投递那一刻。 */
  const activateDispatch = (a: AttachState, s: Seal, at = s.at): void => {
    const q = s.turn!;
    if (a.briefTurnId && a.briefTurnId !== q.turnId) closeBriefTurn(a);
    a.activeEventId = s.eventId;
    s.activated = true;
    a.queryEpoch = (a.queryEpoch ?? 0) + 1; // WeCom 侧的新一轮同样是 query 边界
    a.turnFromChat = true;                  // 出处确凿: 这一轮有 frame, 群里就是它的主场
    a.pendingFromCli = false;               // 人改从聊天里说话了, 之前那条 CLI 输入不再是出处
    // 人说的这一轮没有同伴出处: 别的行认领了、还没开出轮的印章被这一句接管, 一并作废。
    a.pendingFrom = undefined;
    a.pendingBriefQuery = undefined;
    a.pendingChannel = { channel: s.channel ?? baseOfKey(a.target), speaker: s.speaker, at: Date.now() };
    consumeChannel(a, true, undefined);
    recordTurnStart({ id: q.turnId, target: a.target, sessionId: a.sessionId, cli: cliOf(a), initialModel: a.model || undefined, initialEffort: a.effort || undefined, cwd: a.runningCwd || undefined, userQuery: s.query.trim() || undefined, createdAt: at, ...channelFields(a), ...(s.rawQuery?.trim() ? { rawQuery: s.rawQuery } : {}) });
    openBriefTurn(a, q);
  };
  /** 一句插话记进它插进的那一轮: 出处、频道、发话人都取它自己的印章 (没写频道 = 在 home 里开口)。 */
  const injectInto = (turnId: string, a: AttachState, s: Seal, ts: number): void =>
    recordTurnInject(turnId, { ts, body: s.query.trim(), ...(s.from ? { from: s.from } : {}), channel: s.channel ?? baseOfKey(a.target), ...(s.speaker ? { speaker: s.speaker } : {}) });
  /** `attachment.queued_command` 露面: 那句被正在跑的这一轮中途吃进去了。认领它的印章记成插话。
   *  人从聊天里说的那句 (印章带预建的轮) 不在这里认: 它已有自己的轮次记录。认不出 (人在 CLI 里
   *  忙时敲的) 不记 —— 说不清是谁、在哪个频道说的。 */
  const interject = (a: AttachState, said: string, ts: number, eventId?: string): void => {
    if (!a.briefTurnId) return;
    const s = takeSeal(a, said, (x) => !x.turn, eventId);
    if (s) injectInto(a.briefTurnId, a, s, ts);
  };
  /** 一行注入露面了: 把它的印章落成下一轮的出处 / 频道。返回认领到的印章。`ts` = 那一行落盘的时刻。 */
  const bindLine = (a: AttachState, said: string, ts?: number, eventId?: string): Seal | undefined => {
    const s = takeSeal(a, said, undefined, eventId);
    if (!s) return undefined;
    if (s.turn) {
      if (!s.activated) activateDispatch(a, s, ts);
      return s;
    }
    // 忙时贴进去、正在跑的那一轮还没出终句: 它是插进那一轮的话 (priority now), 那一轮的
    // 回复仍归原来那一方, 这句记成那一轮的一条插话。闲时贴进去的、或上一轮已经说完的, 才是新一轮的开头。
    if (a.briefTurnId && !a.briefConcluded && !s.fresh) { injectInto(a.briefTurnId, a, s, Date.now()); return s; }
    if (a.briefTurnId) closeBriefTurn(a);
    a.activeEventId = s.eventId;
    const now = Date.now();
    a.pendingFrom = s.from ? { from: s.from, at: now } : undefined;
    // 没写频道的注入等同在 home 里开口: 印章就是全部出处, 不沿用上一轮的。
    a.pendingChannel = { channel: s.channel ?? baseOfKey(a.target), speaker: s.speaker, at: now };
    a.pendingBriefQuery = s.query;
    a.pendingBriefAt = ts;
    if (!briefMode(a)) {
      consumeChannel(a, false, consumeFrom(a));
      if (a.liveStream && !a.liveStream.closed) a.liveStream.dest = s.channel ?? baseOfKey(a.target);
    }
    return s;
  };

  const startBriefTurn = async (a: AttachState, inbound: ReplyHandle, room: string, isSlash = false, userQuery = "", channel?: string, speaker?: string, eventId?: string): Promise<void> => {
    const turnId = newTurnId();
    // hardTimer 兜底: turn 若无终句 / turn_end 收口 (卡死/漏收), 到点仍收气泡。
    const bubble: BriefBubble = { room, done: false, owner: eventId, expires: Date.now() + placeholderWindowOf(room) };
    const q: QueuedTurn = { turnId, bubble, isSlash };
    armBriefBubble(a, bubble, turnId, channel);
    const seal: Seal = { eventId, keys: sealKeys(userQuery), at: Date.now(), query: userQuery, channel, speaker, fresh: true, turn: q };
    // 对方闲着 → 这一句就是下一轮, 当场接上。正忙 (在跑别人的回执 / 派活 / 上一句) 就先排着:
    // 那一轮的回复不能流进这一句的气泡, 等它在 transcript 里露面再接 (bindLine)。turn 记录
    // 先建好, ack 里的链接点得开。斜杠命令的行未必露面, 当场接。
    const queued = !isSlash && idleVerdict(a.target) === false;
    pushSeal(a, seal);
    if (queued) recordTurnStart({ id: turnId, target: a.target, sessionId: a.sessionId, cli: cliOf(a), initialModel: a.model || undefined, initialEffort: a.effort || undefined, cwd: a.runningCwd || undefined, userQuery: userQuery.trim() || undefined, eventId, channel: channel ?? baseOfKey(a.target), speaker });
    else activateDispatch(a, seal);
    // Durable normal inputs arrive only after the preceding full turn; expired bubbles use the final outbox standalone path.
    // ack 即详情链接。URL 的三个入参 (turnId / target / host) 在收消息这一刻全部已知 ——
    // turnId 是本地生成的, 详情页记录也已在 recordTurnStart 建好, 所以不必等 CLI 产出,
    // 也不必猜后端: codebuddy 那种几十秒后才落盘的轮, 入口从第一秒就在。
    // 尾随 `…` 表示"正文还没到", 正文到位时整条内容被 `链接 正文` 覆盖。
    try {
      // 句柄在 pending 链里就位: 后面的刷新 / 收口都先等 pending, 看到的一定是 open 之后的 handle。
      const ph = transportOf(room)?.placeholder;
      await (bubble.pending = (ph?.open(inbound, briefLine(a, turnId, "…")) ?? Promise.resolve(undefined)).then((h) => { bubble.handle = h; return h; }));
    } catch (e) {
      log.warn({ sessionId: a.sessionId, turnId, err: (e as Error).message }, "brief: turn ack failed");
    }
  };

  /** reload 后的第一笔产出: 那一轮多半还是旧进程开的那条记录 (内存里的 briefTurnId 随进程没了) ——
   *  另开一轮就把一件活切成几段、每段都带着开头那句。只在 transcript 最后那句问话正是它的问话时接回,
   *  频道与出处取它自己记下的; 对不上 (旧进程收口前就有了新问话) 照常开新的。 */
  const resumeOpenTurn = (a: AttachState): boolean => {
    if (a.channelSeeded) return false;
    const head = (t: string | undefined): string => (t ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
    const opening = a.jsonlPath ? lastUserTurn(a.jsonlPath, a.openingOffset) : undefined;
    const said = head(opening?.text);
    const eventId = opening?.env?.eventId;
    const r = openTurnsOf(a.target, a.sessionId).find((t) => eventId ? t.eventId === eventId : !!said && head(t.userQuery) === said);
    a.activeEventId = eventId;
    if (!r) return false;
    a.channelSeeded = true;
    a.pendingFrom = undefined;
    a.pendingChannel = undefined;
    a.channel = r.channel === undefined || r.channel === baseOfKey(a.target) ? undefined : r.channel;
    a.speaker = r.speaker;
    a.convFrom = r.from;
    a.replyTo = publicPeer(r.from);
    a.turnFromChat = a.turnFromChat ?? true;
    a.briefTurnId = r.id;
    a.briefBubble = undefined; // replyBubbles 已随事件表退役; 占位覆盖走 daemon 的 bubble-frames 表
    a.briefIsSlash = false;
    a.briefHadTool = r.items.some((it) => it.t === "tool_use");
    a.briefConcluded = false;
    a.briefLastText = undefined;
    log.info({ sessionId: a.sessionId, turnId: r.id }, "brief: turn resumed after reload");
    return true;
  };

  // 无气泡 turn。CLI 侧自己开的一轮 (WeCom 从没发过消息, 拿不到 frame/streamId), 以及
  // 收口后仍有 item 补写进来的情况, 都要有一个 turn 承接 —— 否则每条 tool/text 都掉进
  // fallback standalone, 一轮工具密集的对话能在群里刷出几十条散装气泡。这里只推一条
  // 详情链接当入口, 其余全部收进 turn 页, 与 WeCom 侧发起的 turn 表现一致。
  const ensureBriefTurn = (a: AttachState): void => {
    if (a.briefTurnId) return;
    const query = a.pendingBriefQuery?.replace(/^> ?/gm, "").trim();
    const at = a.pendingBriefAt;
    a.pendingBriefQuery = undefined;
    a.pendingBriefAt = undefined;
    if (!query && a.pendingFromCli !== true && resumeOpenTurn(a)) return;
    const turnId = newTurnId();
    // 出处继承: 有真人 CLI 输入行开头 → CLI 轮; 否则 (收口后的补写、peer 注入
    // 开出的轮) 沿用上一轮 —— 那些续写属于同一场对话, 不该改变可见性。
    const fromCli = a.pendingFromCli === true;
    a.pendingFromCli = false;
    a.turnFromChat = fromCli ? false : a.turnFromChat ?? true;
    const fresh = consumeFrom(a);
    const opened = consumeChannel(a, fromCli, fresh);
    const from = fresh ?? a.convFrom;
    recordTurnStart({ id: turnId, target: a.target, sessionId: a.sessionId, cli: cliOf(a), initialModel: a.model || undefined, initialEffort: a.effort || undefined, cwd: a.runningCwd || undefined, userQuery: query || opened || undefined, from, ...channelFields(a), ...(query && at ? { createdAt: at } : {}) });
    a.briefTurnId = turnId;
    a.briefBubble = undefined;
    a.briefIsSlash = false;
    a.briefHadTool = false;
    a.briefConcluded = false;
    a.briefLastText = undefined;
    clearCot(a);
    // 详情链接不在这里单独发 — 本轮的每条 standalone 都由 withLinkedTag 自带
    // (chatTurnUrl 读的正是 a.briefTurnId)。静默轮没有 standalone 可搭车, 那就
    // 一条都不发: 群里只该出现有正文的消息, 纯入口提示是噪音。
    log.info({ sessionId: a.sessionId, turnId, fromCli }, "brief: turn started (CLI-side, no bubble)");
  };

  // 本轮出现过工具调用 / tool_result / 非 final 文本 —— 只记状态: 详情链接从 ack 起
  // 就挂在气泡里, 无需再推一次。气泡仍然不关, 等正文到来后以 `链接 正文` 覆盖收口。
  const markBriefTool = (a: AttachState): void => {
    if (!a.briefTurnId) return;
    a.briefHadTool = true;
  };

  // 本轮结论落地, 只生效一次:
  //   • 气泡仍开 (ack 时的 `链接 …` 还在) → 以 `链接 正文` 覆盖收口; ensureBriefTurn
  //     暂存的 header 跟着 bubble 收口一并丢 (气泡内已自带链接)。
  //   • 气泡已收 (过 6min 窗口 / 已收口) 或无气泡 turn (CLI 侧发起) → 把暂存 header
  //     拼到 body 前缀一并 standalone, 一条消息含详情入口 + 正文。
  //   • body 为空 → 一个字不发, 顺手清掉 header, 不留"只有链接"的空消息。
  //   • 同一 query 轮次内的第二份近似终稿 → 只记进 turn/detail, 不再投递 (见下)。
  //
  // 重复终稿: 平台把"一个后台子agent 完成"展开成结果 + 完成通知两条独立 user 注入,
  // 模型被唤醒两次、各写一遍完整终稿。briefConcluded 只在 turn 内幂等 —— turn 一收,
  // 下一条 text 就是 BRIEF_TURN_OPENER, 补开新 turn 再投一次。判据只能跨 turn:
  // 同一 query 轮次 (queryEpoch 未推进 = 中间没有真实用户输入) + 与上一份终稿高度
  // 近似 = 重复。气泡仍开的 turn 不在此列 —— 那是 WeCom 自己发起的一轮, 必须收口。
  const isDuplicateConclusion = (a: AttachState, body: string): boolean =>
    a.lastConcludedBody !== undefined
    && a.lastConcludedEpoch === (a.queryEpoch ?? 0)
    && Date.now() - (a.lastConcludedAt ?? 0) < DUP_CONCLUSION_WINDOW_MS
    && (!a.briefBubble || a.briefBubble.done)
    && textSimilarity(a.lastConcludedBody, body) >= DUP_CONCLUSION_RATIO;

  /** 终句落地 (契约 §5 F-1: 终句零语义)。只做三件事: 防重复终稿、记 turn store、
   *  推进收口标记。不出站、不关账、不写任何投递账 —— 群里的交付只有 room 的镜像
   *  (chat_reply / chat_say 触发), 终句本身谁也送不到。 */
  const concludeBriefTurn = (a: AttachState, body: string): void => {
    const turnId = a.briefTurnId;
    if (!turnId || a.briefConcluded) return;
    if (!body.trim()) return;
    if (!a.activeEventId && isDuplicateConclusion(a, body)) {
      a.briefConcluded = true; // 本轮已"定稿"
      log.info({ sessionId: a.sessionId, turnId, epoch: a.queryEpoch ?? 0 }, "brief: duplicate conclusion suppressed");
      return;
    }
    a.briefConcluded = true;
    a.lastConcludedBody = body;
    a.lastConcludedEpoch = a.queryEpoch ?? 0;
    a.lastConcludedAt = Date.now();
    clearCot(a);
    // 只保留当前 turn: 其余仍开着的 turn 记录是漏收的 close, 一并扫掉。
    recordCloseOpenTurns({ target: a.target, sessionId: a.sessionId, exceptIds: [turnId] });
  };

  /** 收口一个 turn (软/硬/对话边界统一语义):
   *  有正文 (briefLastText) → 收入本 turn 自己的气泡 (`链接 正文`) 收口, 不另发消息;
   *  气泡已收/不在 → 正文走 standalone (有内容才有资格发)。
   *  没有正文 → 一个字都不写: finish=true 是整条覆盖, 空收口只会把 `链接 …`/CoT
   *  进度行覆盖成光秃秃的链接。气泡保持现有内容, 由 WeCom 6min 窗口自然到期。 */
  const closeBriefTurn = (a: AttachState): void => {
    if (!a.briefTurnId) return;
    concludeBriefTurn(a, a.briefLastText ?? "");
    // recoverEventFinal 的补写搬到这里 (wiring C): 终句没记进 turn store 的场合
    // (软收口竞态把 final 标记漏了 / 落盘顺序) 就地补上 —— rolepage 的正文只有这一份,
    // 不依赖任何投递账。
    {
      const rec = getDetail(a.briefTurnId);
      if (rec?.kind === "turn" && (a.briefLastText ?? "").trim()
        && !(markTurnTextFinal(a.briefTurnId, a.briefLastText!) || rec.items.some((x) => x.t === "text" && x.final)))
        recordTurnItem(a.briefTurnId, { t: "text", final: true, body: a.briefLastText!, ts: Date.now() });
    }
    recordTurnClose(a.briefTurnId);
    log.info({ sessionId: a.sessionId, turnId: a.briefTurnId }, "brief: turn closed");
    a.briefTurnId = undefined;
    a.briefBubble = undefined;
    a.briefHadTool = false;
    a.briefIsSlash = false;
    a.briefConcluded = false;
    a.briefLastText = undefined;
    // 收口 = 欠账两清。前台派发的 result 不会再落回这一轮; 后台派发跨轮存活, 由完成
    // 通知 / TTL 销账 (voidTurnAgents)。挂着的软收口计时器一并撤掉 —— 它到点会去收
    // 「当前 turn」, 那时的当前 turn 已经是下一轮了。
    if (a.softEnd) { clearTimeout(a.softEnd); a.softEnd = undefined; }
    a.softOwed = false;
    a.softDeferred = false;
    voidTurnAgents(a);
    closeSubagentTurns(a); // 父 turn 收口 = 它派出的 subagent 都已结束
    clearCot(a);
    // 它闲下来了: 收件箱里等它闲的回执 / 派活此刻就该贴, 不等下一拍定时泵。
  };

  // ── Subagent turns ─────────────────────────────────────────────────
  // Task/Agent 工具派出的子 agent 在自己的转录文件里跑 (主 jsonl 只有派发与最终
  // 总结)。subagent-tail 把过程流式吐到这里: 记成带 agent 标记的 turn (chat
  // detail 时间轴内联展示), 并在 brief 气泡里以 `🤖 label · 最新活动` 驱动 CoT
  // 进度行 —— 父 agent 阻塞在 Agent 调用上时, 子 agent 就是唯一的进度来源,
  // last-writer-wins 让"最后的消息是 agent 调用"期间气泡展示的正是 agent 内状态。

  // agent 类型归属: claude 的 meta.json 优先; codebuddy 没有 meta — 用父侧捕获的
  // Task/Agent 入参按 prompt 原文对上 (子文件首行 user 内容 == input.prompt,
  // codebuddy 实测逐字一致), 对不上再退到最近一次调用。
  // 返回值同喂两条消费方: detail 记录的 agent.type/description 与 brief 进度行的
  // label —— 二者必须同源, 否则"支持 codebuddy"时页面上叫 `🤖 subagent`、气泡里却
  // 叫解析出的类型, 自相矛盾。undefined = 无从归属 (老文件无 meta 且父侧无调用)。
  const resolveSubagentMeta = (
    a: AttachState,
    task: string,
    meta: { type?: string; description?: string },
  ): { type?: string; description?: string; label: string } | undefined => {
    if (meta.type || meta.description) return { ...meta, label: meta.type ?? meta.description!.slice(0, 24) };
    const calls = a.agentCalls ?? [];
    const hit = calls.find((c) => c.prompt && (c.prompt === task || task.startsWith(c.prompt) || c.prompt.startsWith(task)));
    const m = hit ?? [...calls].reverse().find((c) => Date.now() - c.at < 10 * 60_000);
    if (!m) return undefined;
    const { type, description } = m;
    return { type, description, label: type ?? description?.slice(0, 24) ?? "subagent" };
  };

  const closeSubagentRun = (a: AttachState, agentId: string): void => {
    const run = a.subagents?.get(agentId);
    if (!run || run.closed) return;
    run.closed = true;
    recordTurnClose(run.turnId);
  };

  // 关掉该 attachment 所有开着的 subagent turn。父 turn 收口 (closeBriefTurn /
  // finalizeStream / detach / migrate) 时调用 — subagent 必然先于父 turn 结束,
  // 父都收了, 子的开着只会让页面永远「运行中」。
  const closeSubagentTurns = (a: AttachState): void => {
    for (const id of a.subagents?.keys() ?? []) closeSubagentRun(a, id);
  };

  const handleSubagentItem = (a: AttachState, agentId: string, item: SubagentItem): void => {
    if (!a.subagents) a.subagents = new Map();
    let run = a.subagents.get(agentId);
    const now = Date.now();
    // 首个 item 懒建 turn — task 行建在开头 (userQuery=任务原文), EOF 起步的存量
    // agent 任何 item 都能建 (userQuery 缺省), 不丢过程。
    if (!run && item.kind !== "end") {
      const task = item.kind === "task" ? item.body : undefined;
      const meta = item.kind === "task" ? item.meta : {};
      const resolved = resolveSubagentMeta(a, task ?? "", meta);
      const turnId = newTurnId();
      run = { turnId, label: resolved?.label ?? "subagent", closed: false };
      a.subagents.set(agentId, run);
      recordTurnStart({
        id: turnId,
        target: a.target,
        sessionId: a.sessionId,
        cli: cliOf(a),
        cwd: a.runningCwd || undefined,
        userQuery: task,
        agent: { id: agentId, type: resolved?.type, description: resolved?.description, parentTurnId: a.briefTurnId },
      });
      log.info({ agentId, turnId, label: run.label }, "subagent: turn started");
      if (item.kind === "task") return;
    }
    if (!run || run.closed) return;
    switch (item.kind) {
      case "task":
        return; // 已在建 turn 时消费
      case "text":
        recordTurnItem(run.turnId, { t: "text", body: item.body, ts: now, final: item.final });
        break;
      case "tool_use":
        for (const c of item.calls) {
          recordTurnItem(run.turnId, { t: "tool_use", toolUseId: c.toolUseId, toolName: c.name, toolInput: c.input, ts: now });
        }
        break;
      case "tool_result":
        recordTurnItem(run.turnId, { t: "tool_result", toolUseId: item.toolUseId, body: item.full, ts: now });
        break;
      case "usage":
        recordTurnUsage(run.turnId, { model: item.model, messageId: item.messageId, usage: item.usage });
        break;
      case "end":
        closeSubagentRun(a, agentId);
        return;
    }
    // brief 气泡的实时进度: 静默窗 (新 pane 未注入) 不推;
    // updateBriefProgress 自身会检查气泡是否仍开。final text 之后的 end 会很快
    // 收口气泡, 进度行不会残留。
    if (a.muteUntilInject) return;
    const activity = item.kind === "tool_use"
      ? cotToolLabel(item.calls)
      : item.kind === "thinking" || item.kind === "text"
        ? item.body
        : "";
    // A prompt (even an exact match) is not a child/parent-call identity. Late
    // children can reuse prompts after history eviction, so their content must
    // never enter a transferred answer bubble without a verifiable ID binding.
    if (activity) updateBriefProgress(a, `🤖 ${run.label} · ${activity}`);
  };

  // (重新) 挂上 subagent watch — attach 与 migrateAttachment 共用; 会话轮换后
  // sessionId 变了, 旧 watch 的目录定位随之作废, 必须重建。
  const startSubagentsFor = (a: AttachState): void => {
    a.subagentWatch?.stop();
    closeSubagentTurns(a);
    a.subagents = new Map();
    a.openAgents = new Map(); // 新会话 (轮换/迁移) 从头跟踪未返回的 Agent/Task 派发
    a.subagentWatch = startSubagentWatch({
      log: log.child({ sub: "subagents", sessionId: a.sessionId }),
      sessionId: a.sessionId,
      liveJsonlPath: () => a.tail.livePath(),
      normalizeLine: backendForPath(a.jsonlPath).normalizeTranscriptLine,
      onAgentItem: (agentId, item) => handleSubagentItem(a, agentId, item),
    });
  };

  // 强制收口一个 attachment 的全部出站通道, 并返回收掉的气泡/流条数。
  //
  // 关键约束: **一个 tmux 调用都不许有**。它的两个调用方 (`/stop` 和 inject
  // watchdog) 恰恰是在 tmux 已经卡死时才最需要生效 —— 历史故障里 tmux 无响应
  // 导致 dispatch 静默挂死, 用户在手机上看到一条永不结束的 "…" 气泡, 发 /stop
  // 也没用 (旧 /stop 第一件事就是 tmuxPaneAlive, 一起卡死)。所以这里只做纯内存
  // 状态的清算, Esc 之类要碰 pane 的动作留给调用方在这之后自己尽力去做。
  const teardownOutbound = (a: AttachState, note?: string): number => {
    let closed = 0;
    if (a.briefTurnId) {
      closed++;
      closeBriefTurn(a);
    }
    clearCot(a); // 无 turn 也要撤: 它可能正挂在一个已被 finish 掉的气泡上
    if (a.softEnd) { clearTimeout(a.softEnd); a.softEnd = undefined; }
    closeSubagentTurns(a); // brief/liveStream 都不在的收口路径也把 subagent 关掉
    if (a.outbound) {
      if (a.outbound.kind === "deferred") clearTimeout(a.outbound.timer);
      a.outbound = undefined;
    }
    if (a.standaloneBuf) { clearTimeout(a.standaloneBuf.timer); flushStandalone(a); }
    if (a.liveStream && !a.liveStream.closed) {
      closed++;
      void finalizeStream(a, a.liveStream);
    }
    if (note) sendStandalone(a, note);
    return closed;
  };

  // Watchdog around one inject job. The failure this exists for: every await in
  // the job chain used to be unbounded, so a wedged tmux server parked the job
  // forever — no log line, no error bubble, and the per-session queue stayed
  // locked behind it, muting that chat until the daemon restarted. Now the queue
  // is released on a deadline and the user gets told.
  const withInjectWatchdog = async (a: AttachState, gen: number, job: () => Promise<void>): Promise<void> => {
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), INJECT_JOB_TIMEOUT_MS);
    });
    const outcome = await Promise.race([
      job().then(
        () => "done" as const,
        (e: unknown) => {
          log.error({ target: a.target, sessionId: a.sessionId, err: (e as Error)?.message }, "inject job threw");
          return "done" as const;
        },
      ),
      timedOut,
    ]);
    if (timer) clearTimeout(timer);
    if (outcome !== "timeout") return;
    // Racing already released the queue for the next message. The zombie is
    // still parked in tmux, so bump the generation to disarm its paste, and
    // detach the queue chain it thinks it owns.
    if ((a.injectGen ?? 0) === gen) a.injectGen = gen + 1;
    abortInjectQueue(a.sessionId);
    log.error(
      { target: a.target, sessionId: a.sessionId, gen: a.injectGen, timeoutMs: INJECT_JOB_TIMEOUT_MS },
      "inject job watchdog fired — queue released, turn abandoned",
    );
    teardownOutbound(
      a,
      `[mirror] ✗ 注入超时 ${Math.round(INJECT_JOB_TIMEOUT_MS / 1000)}s — tmux 无响应, 本轮已放弃。再发一条消息即可重试, 或 \`/new\` 换个 pane。`,
    );
  };

  // Route one RenderItem into the turn store. final text 会额外作为 standalone 发群。
  const handleBriefItem = (a: AttachState, item: RenderItem): void => {
    const turnId = a.briefTurnId;
    if (!turnId) return;
    const now = Date.now();
    if (item.kind === "tool_use") {
      markBriefTool(a);
      updateBriefToolProgress(a, cotToolLabel(item.calls));
      for (const c of item.calls) {
        // 也走单卡 detail record — turn 页里 tool_use 段可点开链到独立详情 (以后有需要时)。
        if (c.toolUseId) {
          recordTool({
            id: c.toolUseId,
            toolName: c.name,
            toolInput: c.input,
            sessionId: a.sessionId,
            target: a.target,
          });
        }
        recordTurnItem(turnId, {
          t: "tool_use",
          toolUseId: c.toolUseId,
          toolName: c.name,
          toolInput: c.input,
          ts: now,
        });
      }
      return;
    }
    if (item.kind === "tool_result") {
      markBriefTool(a);
      recordTurnItem(turnId, { t: "tool_result", toolUseId: item.toolUseId, body: item.full, ts: now });
      return;
    }
    if (item.kind === "text") {
      recordTurnItem(turnId, { t: "text", body: item.body, ts: now, final: item.final === true });
      a.briefLastText = item.body;
      if (item.final === false) markBriefTool(a);
      if (item.final === true) concludeBriefTurn(a, item.body);
      // 非终句文本 (中途叙述, 软后端含最终答案本身) 也是 CoT —— 推进进度行。
      // 终句走 conclude 直接定稿气泡, clearCot 会撤掉可能挂着的进度刷新。
      else updateBriefProgress(a, item.body);
      return;
    }
    if (item.kind === "turn_end") {
      if (!item.soft) deps.onTurnEnd?.(a.target);
      closeBriefTurn(a);
      return;
    }
    if (item.kind === "turn_usage") {
      recordTurnUsage(turnId, { model: item.model, effort: item.effort, messageId: item.messageId, usage: item.usage });
      return;
    }
    if (item.kind === "skill_output") {
      recordTurnItem(turnId, { t: "text", body: item.body, ts: now });
      // quiet (subagent 回执): 只留在 turn/detail 页, 不占一条聊天消息。
      if (item.quiet) return;
      // slash 命令 (/context…) 的 skill_output 即本轮答案 (无 final text 收口) —— 写进
      // loading 气泡。非 slash 场景的 skill_output 是用户可见的中间反馈, 走 standalone。
      if (a.briefIsSlash && !a.briefHadTool && a.briefBubble && !a.briefBubble.done) {
        void finishBriefBubble(a, item.body);
      } else {
        sendStandalone(a, item.body); // 链接前缀同上, 走 withLinkedTag
      }
      return;
    }
    // user_text (CLI 侧输入) 在 brief 下丢弃 — turn 视角不需要展示。
  };

  const goalBanner = (cond: string): string =>
    cond
      ? `🎯 目标已设置，进入自主执行：${cond}\n进度将实时推送。`
      : "🎯 进入目标自主执行模式，进度将实时推送。";

  // Enter goal-progress mode. The /goal was (usually) sent from WeCom, so a brief
  // loading bubble is open — finalize it to the goal banner and close the brief
  // turn so its turn_end-gated state doesn't dangle for the whole (never-ending)
  // run. When goal was set from the CLI there's no brief turn — just announce.
  const enterGoalMode = (a: AttachState, condition: string): void => {
    if (a.goalActive) return; // 幂等: 重放/重复 marker 不再重发 banner
    const banner = goalBanner(condition);
    if (a.briefBubble && !a.briefBubble.done) void finishBriefBubble(a, banner);
    else enqueueStandalone(a, banner);
    // 活跃 brief turn 也收掉: goal 期间所有 item 走 handleGoalItem, 它永远等不到
    // 自己的 turn_end。气泡已 done → closeBriefTurn 不会重复收口。
    if (a.briefTurnId) closeBriefTurn(a);
    a.goalActive = true;
    log.info({ sessionId: a.sessionId, target: a.target, condition }, "goal: entered progress mode");
  };

  // Route items while a goal is active. Text (the model's inter-tool narration and
  // the final answer) streams as standalone progress; tools/results stay in the
  // detail store only (renderLine already recorded them) to avoid flooding the
  // chat with hundreds of tool bubbles. turn_end = the goal auto-cleared and the
  // model finally stopped → leave goal mode; normal brief resumes next turn.
  const handleGoalItem = (a: AttachState, item: RenderItem): void => {
    if (item.kind === "text") {
      enqueueStandalone(a, item.body);
      return;
    }
    if (item.kind === "skill_output") {
      if (!item.quiet) sendStandaloneNow(a, item.body);
      return;
    }
    if (item.kind === "turn_end") {
      a.goalActive = false;
      log.info({ sessionId: a.sessionId, target: a.target }, "goal: cleared (turn ended)");
      return;
    }
    // tool_use / tool_result / user_text / turn_usage: recorded to detail store; no bubble.
  };

  // ── 未返回派发的账本 (openAgents) ───────────────────────────────────
  // 记账/销账/挂账上限。软收口的"独白 vs 正文"判据全靠它 —— 判据本身只是一个静默
  // 计时器, 分不出"我在等子agent"和"我说完了"。

  // TTL 到期的挂账作废。结束信号可能永远不来, 上限是唯一的兜底。
  const pruneOpenAgents = (a: AttachState): void => {
    const now = Date.now();
    for (const [id, v] of a.openAgents ?? []) {
      if (now - v.at < OPEN_AGENT_TTL_MS) continue;
      a.openAgents!.delete(id);
      log.info({ sessionId: a.sessionId, callId: id, label: v.label }, "open agent expired — TTL reached");
    }
  };

  // 轮次作废: 已经过去的那一轮派发的前台 Agent/Task, result 不可能再落回, 直接销账。
  // 两条边界都要按 turnId 认人 —— 平台注入的 user 行 (子agent 结果回灌) 与本轮的完成
  // 通知都会走到这里, 一刀切会把**本轮正在跑**的前台派发也销掉, guard 当场失效。
  // 后台派发与轮次无关: 只有完成通知 / TTL 有资格销它。
  const voidTurnAgents = (a: AttachState): void => {
    for (const [id, v] of a.openAgents ?? []) {
      if (!v.background && v.turnId !== a.briefTurnId) a.openAgents!.delete(id);
    }
  };

  // 后台派发销账。通知里没有 callId, 只有 agent 名/摘要: 先按派发时留的 label 命中,
  // 命中不了就销最早的一笔 —— N 次派发对 N 条通知, 账本终会归零。
  const clearBackgroundAgent = (a: AttachState, notice: string): void => {
    const open = [...(a.openAgents ?? [])].filter(([, v]) => v.background);
    if (open.length === 0) return;
    const hit = open.find(([, v]) => v.label && notice.includes(v.label))
      ?? open.reduce((oldest, e) => (e[1].at < oldest[1].at ? e : oldest));
    a.openAgents!.delete(hit[0]);
    log.info(
      { sessionId: a.sessionId, callId: hit[0], label: hit[1].label, left: a.openAgents!.size },
      "background agent done — cleared by completion notice",
    );
  };

  // 下一次软收口尝试的等待时长: 账上还有未返回的派发 → 等到最早那笔 TTL 到期
  // (期间任何信号都会重排); 账已清零 → 宽限窗口 (子agent 刚回, 父侧马上要说话)。
  const deferredSoftDelay = (a: AttachState): number => {
    const oldest = [...(a.openAgents?.values() ?? [])]
      .reduce<number | undefined>((m, v) => (m === undefined || v.at < m ? v.at : m), undefined);
    return oldest === undefined
      ? Math.max(softTurnEndMsFor(a), AGENT_RETURN_GRACE_MS)
      : Math.max(1_000, OPEN_AGENT_TTL_MS - (Date.now() - oldest));
  };

  const armSoftEnd = (a: AttachState, ms: number): void => {
    if (a.softEnd) clearTimeout(a.softEnd);
    a.softEnd = setTimeout(() => fireSoftTurnEnd(a), ms);
  };

  // 软收口到点: 静默期内没有新 item, 确认这一轮真的结束了。
  const fireSoftTurnEnd = (a: AttachState): void => {
    a.softEnd = undefined;
    pruneOpenAgents(a);
    // 子agent 调用中 (已派发、结束信号未到): 上一条文本只是普通独白, 不能当 final
    // 正文收口 —— 静默期往往正是父 turn 阻塞在子agent 上的表象。
    // 必须重挂: 后台派发的结束信号是平台注入的 user 行/通知, 它们不会让父转录再写
    // 一段文本, 光靠"下一次软收口"等不来。重挂的到点时刻见 deferredSoftDelay。
    if (a.openAgents && a.openAgents.size > 0) {
      a.softDeferred = true;
      armSoftEnd(a, deferredSoftDelay(a));
      log.info(
        { sessionId: a.sessionId, turnId: a.briefTurnId, open: [...a.openAgents.keys()] },
        "soft turn_end deferred — subagent in flight, keeping monologue",
      );
      return;
    }
    a.softOwed = false;
    a.softDeferred = false;
    log.debug({ sessionId: a.sessionId, turnId: a.briefTurnId }, "soft turn_end confirmed");
    if (a.goalActive) { handleGoalItem(a, { kind: "turn_end" }); return; }
    if (briefMode(a) && a.briefTurnId) { closeBriefTurn(a); return; }
    if (a.liveStream && !a.liveStream.closed) void finalizeStream(a, a.liveStream);
  };

  const onItem = (a: AttachState, item: RenderItem): void => {
    touch(a.target);
    // 新 spawn 的 pane 在首次 inject 落地前吞掉所有初始输出 (greeting/system)。
    if (a.muteUntilInject) return;
    if (item.kind === "user_text" || item.kind === "user_query" || item.kind === "user_inject") a.openingOffset = undefined;
    if (item.kind === "user_text") {
      // 回显去重只认 60s 内的注入: 排在长轮后面的那一行露面时已经过期, 会被当成人在 CLI 里敲的。
      // 印章认得出就仍是那次注入 —— 不回显, 也不算 CLI 轮。
      if (bindLine(a, item.body.replace(/^> ?/gm, ""), item.ts, item.eventId)) return;
      // 对话边界 = 旧 turn 清算。上一 turn 派发而未返回的前台 Agent/Task 到此作废,
      // 清掉防残留阻塞新 turn 的软收口 (guard 的 defer 判断依据)。
      voidTurnAgents(a);
      a.queryEpoch = (a.queryEpoch ?? 0) + 1;
      // 这一行是人在 CLI 里敲的 —— 它既是下一轮的 query, 也是下一轮的出处。
      // quiet (includeUser=false, 默认) 同样记: includeUser 只决定气泡渲不渲染,
      // 不决定详情页记不记 —— 聊天不再下发 CLI 轮之后, 详情页是唯一的落点。
      a.pendingBriefQuery = item.body;
      a.pendingBriefAt = item.ts;
      a.pendingFrom = undefined;
      a.pendingChannel = undefined;
      a.activeEventId = item.eventId;
      a.pendingFromCli = true;
      if (!briefMode(a)) consumeChannel(a, true, undefined);
    }
    if (item.kind === "user_inject") { interject(a, item.said, item.ts, item.eventId); return; }
    // 还有一轮等着懒建 (peer 注入先记了 pendingBriefQuery) 就换掉它; 否则这句话
    // 就是已开好的那一轮 (IM 侧说的, startBriefTurn 在注入前建好)。
    if (item.kind === "user_query") {
      // 同伴 / 定时注入的那一行: 问话就是印章里的原话 (不带信封)。
      const sealed = bindLine(a, item.said, item.ts, item.eventId);
      if (sealed && !sealed.turn) return;
      if (a.pendingBriefQuery !== undefined || !a.briefTurnId) { a.pendingBriefQuery = item.body; a.pendingBriefAt = item.ts; }
      // 只认同一句话: 轮次中途 CLI 里又粘了一张图, 不能改写正在跑的这一轮的问话。
      else recordTurnQuery(a.briefTurnId, item.body, (prev) => cleanUserText(prev ?? "") === item.said);
      return;
    }
    // 后台派发的结束信号 —— 它不是 function_call_result (那只是 spawn 句柄)。
    if (item.kind === "skill_output" && item.agentDone) clearBackgroundAgent(a, item.agentDone);
    // 父 agent 自己的新产出到达 = 上一条"消息写完了"并不代表这一轮结束 → 撤销待确认
    // 的软收口。硬信号 (end_turn / turn_duration) 的后端永远不会走到这里。
    //
    // 只有父侧发言 (SOFT_END_CANCELLERS) 才有资格推翻收口意图。tool_result / 后台完成
    // 通知 / 平台注入的 user 行都不是父侧发言 —— 它们只让欠着的那次收口往后顺延。
    // 一视同仁地抹掉欠账, 子agent 一返回独白就永远等不到收口 (CLI 侧 turn 没有
    // hardTimer 兜底 —— 那只挂在 WeCom 起的气泡上)。
    if (a.softEnd) { clearTimeout(a.softEnd); a.softEnd = undefined; }
    if (SOFT_END_CANCELLERS.has(item.kind)) { a.softOwed = false; a.softDeferred = false; }
    else if (a.softOwed) armSoftEnd(a, a.softDeferred ? deferredSoftDelay(a) : softTurnEndMsFor(a));
    // user 行只作边界信号 (上面已清账/推进轮次), 不渲染。brief 下无条件丢:
    // 有活跃 turn 时 handleBriefItem 本就丢它, 没有 turn 时 (user_text 不是
    // BRIEF_TURN_OPENERS) 它会一路穿到底部的 standalone fallback —— includeUser=true
    // 的配置下, 人在 CLI 敲的那一行就这么原样回显进了群, 正好破了 出处门。
    if (item.kind === "user_text" && (item.quiet || briefMode(a))) return;
    // thinking 唯一的出口是 brief 气泡的 CoT 进度行。必须在这里就吃掉 —— 漏到下面任何
    // 一条通道 (deferred buf → renderBuf / standalone / stream append) 都会把它写进正文,
    // 那就变回已下线的 thinkStyle 了。
    if (item.kind === "thinking") {
      if (briefMode(a) && a.briefTurnId) updateBriefProgress(a, item.body);
      return;
    }
    if (item.kind === "turn_end" && item.soft === true) {
      a.softOwed = true;
      a.softDeferred = false;
      armSoftEnd(a, softTurnEndMsFor(a));
      return;
    }
    // codebuddy: ExitPlanMode 若被本地先答, result 落盘即作废挂着的计划审批卡
    // (卡 pending 期间 model 阻塞在本地对话框, 不可能有其它 tool_result)。
    if (item.kind === "tool_result") {
      mootMirrorPlan(a.sessionId);
      mootMirrorAskq(a.sessionId, item.toolUseId);
      // 前台 Agent/Task 的 result 落回主转录 = 子agent 会话结束、控制权返回主会话。
      // 任何结果 (含非 Agent/Task 工具) 都可能恰好顶着某 callId, 只删命中项即可。
      // 后台派发例外: 它的 result 是 300ms 就回的 spawn 句柄, 销账等于把 guard 关掉。
      const open = item.toolUseId ? a.openAgents?.get(item.toolUseId) : undefined;
      if (open && !open.background) a.openAgents!.delete(item.toolUseId);
    }
    // Record tool_use signatures unconditionally (before any state branching),
    // so flushBeforeCard's poll-drain can detect that the to-be-approved tool
    // is now persisted in the jsonl regardless of DEFERRED/STREAMING/IDLE.
    if (item.kind === "tool_use") {
      for (const c of item.calls) {
        const sig = toolUseSig(c.name, c.input);
        a.recentToolSigs.delete(sig); // re-insert at tail to keep recency order
        a.recentToolSigs.set(sig, Date.now());
        while (a.recentToolSigs.size > RECENT_SIGS_MAX) {
          const oldest = a.recentToolSigs.keys().next().value;
          if (oldest === undefined) break;
          a.recentToolSigs.delete(oldest);
        }
        // Task/Agent 派发入参留档 — subagent 文件本身不带类型信息 (codebuddy),
        // subagentLabel 拿它按 prompt 匹配出 agent 类型。
        if (c.name === "Task" || c.name === "Agent") {
          const inp = c.input as { subagent_type?: unknown; description?: unknown; prompt?: unknown } | undefined;
          a.agentCalls = [...(a.agentCalls ?? []).slice(-8), {
            prompt: typeof inp?.prompt === "string" ? inp.prompt : "",
            type: typeof inp?.subagent_type === "string" && inp.subagent_type ? inp.subagent_type : undefined,
            description: typeof inp?.description === "string" && inp.description ? inp.description : undefined,
            at: Date.now(),
          }];
          // 派发即记 in-flight (key=callId)。销账路径按前后台分流, 见 openAgents 注释。
          if (c.toolUseId) {
            (a.openAgents ??= new Map()).set(c.toolUseId, {
              at: Date.now(),
              background: isBackgroundAgentCall(c.input),
              label: agentCallLabel(c.input),
              turnId: a.briefTurnId,
            });
          }
        }
        // codebuddy 的 ExitPlanMode 完全不过 PreToolUse hook (实测: 由
        // interruption-service 本地对话框裁决, HookExecutor 零调用)。mirror 从
        // jsonl 看到 function_call → 发计划审批卡; 点选后 send-keys 裁决本地
        // 对话框 (Enter=同意, 默认高亮 Yes / Escape=选项 2 标注的快捷键)。
        // claude 系 hook 即时触发, 不走此路 (否则双重发卡)。
        if (
          c.name === "ExitPlanMode"
          && backendForPath(a.jsonlPath).name === "codebuddy"
          && !hasMirrorPlan(a.sessionId)
        ) {
          void runMirrorPlanFlow({
            cfg,
            log: log.child({ sessionId: a.sessionId }),
            client,
            sessionId: a.sessionId,
            chatKey: a.target,
            cwd: a.runningCwd,
            jsonlPath: a.jsonlPath,
            voteTimeoutMs: cfg.approval.longPollSec * 1000,
            sendKey: async (key) => {
              if (!a.tmuxPane) return { ok: false, reason: "no_live_pane" };
              if (!(await tmuxPaneAlive(a.tmuxPane))) return { ok: false, reason: "pane_dead" };
              const r = await runTmux(["send-keys", "-t", a.tmuxPane, key]);
              return r.code === 0 ? { ok: true } : { ok: false, reason: `send-keys ${key} failed: ${r.stdout.slice(-200) || r.code}` };
            },
          });
        }
        // codebuddy 对 AskUserQuestion 不在提问时触发 PreToolUse hook — 先弹本地
        // 面板, hook 只在面板被提交后才到达 (实测可延迟数小时)。这里从 jsonl 提前
        // 看到 function_call, 直接驱动 vote 卡让远端可答; 点选后注入一段触发文本
        // 提交本地面板, hook 到达时以 deny+reason 覆盖答案 (claude 路径改走 allow+updatedInput)。
        // claude 系 hook 即时触发, 不走此路 (否则双重发卡)。
        // PTC (REPL) 模式下问句在脚本里, 顶层工具名是 REPL —— 只认顶层就漏整张卡,
        // 本地面板成了唯一出口 (2026-10-28 实测: 人被迫回终端作答)。脚本里的入参只能
        // 从字面量读, 读不出就按原样不发卡 (不猜)。
        const askqInput = c.name === "AskUserQuestion"
          ? c.input
          : c.name === "REPL"
            ? replAskqInput((c.input as { code?: unknown } | undefined)?.code)
            : undefined;
        if (
          askqInput
          && backendForPath(a.jsonlPath).name === "codebuddy"
          && !hasMirrorAskq(a.sessionId)
        ) {
          void runMirrorAskqFlow({
            cfg,
            log: log.child({ sessionId: a.sessionId }),
            client,
            sessionId: a.sessionId,
            chatKey: a.target,
            toolInput: askqInput,
            // 提问那次调用的 id: result 落盘 (本地作答) 时据此 moot 掉挂着的卡。
            callId: c.toolUseId,
            voteTimeoutMs: cfg.wrc.mirror.askqVoteTimeoutSec * 1000,
            drive: async (acts) => {
              // 面板只活在 TTY 里 — 无 pane 无法驱动 (spawn 注入会变成新 prompt)。
              if (!a.tmuxPane) return { ok: false, reason: "no_live_pane" };
              if (!(await tmuxPaneAlive(a.tmuxPane))) return { ok: false, reason: "pane_dead" };
              for (const act of acts) {
                if (act.kind === "text") {
                  // 贴文本到自定义输入行: 复用 inject 的 bracketed-paste + Enter。
                  // bypassModalGuard: 目标就是这只 askq 面板, 不豁免会被守卫拒掉。
                  const r = await inject({
                    text: act.text,
                    cfg,
                    log: log.child({ principal: a.target, sessionId: a.sessionId }),
                    sessionId: a.sessionId,
                    jsonlPath: a.jsonlPath,
                    tmuxTarget: a.tmuxPane,
                    freshSpawn: false,
                    bypassModalGuard: true,
                  });
                  if (!r.ok) return r;
                } else if (act.kind === "confirm_submit") {
                  // 读屏确认收尾: 到提交页 → Enter → 面板关闭, 取代盲发 Enter。
                  const r = await confirmAskqSubmit(a.tmuxPane!, () => tmuxPaneAlive(a.tmuxPane!));
                  if (!r.ok) return r;
                } else {
                  for (const key of act.keys) {
                    const r = await runTmux(["send-keys", "-t", a.tmuxPane!, key]);
                    if (r.code !== 0) return { ok: false, reason: `send-keys ${key}: ${r.stdout.slice(-200) || r.code}` };
                    await sleep(120); // 键间距 — 等 TUI 重渲染, 防吞键
                  }
                }
                await sleep(300); // 题间/阶段间隔 — 等面板翻页
              }
              return { ok: true };
            },
          });
        }
      }
    }
    // 非 brief 终句的投递已随事件表退役 (F-1 终句零语义): 文本只进 turn store。
    if (!briefMode(a) && (isPrivate(a) || !eventOwned(a.activeEventId))) return;
    // /goal mode overrides everything below: the session-scoped Stop hook
    // self-drives the model with no terminal stop_reason, so turn_end never fires
    // and brief-mode would swallow the entire run into the turn store (silent
    // WeCom for the whole goal). Enter progress-streaming on the marker; while
    // active, stream text + drop tool bubbles until the completing turn's
    // turn_end. Placed before the brief short-circuit so goal wins over brief.
    if (item.kind === "goal_start") { enterGoalMode(a, item.condition); return; }
    if (a.goalActive) { handleGoalItem(a, item); return; }
    // Brief 模式下没有活跃 turn 时, 任何 assistant 侧产出都补开一个无气泡 turn ——
    // 覆盖 CLI 侧直接开的新一轮 (WeCom 没参与, 拿不到 frame) 与收口后的零星补写。
    // user 行不开 turn (CLI 敲字 ≠ 一定有回复), 它的 query/出处已在上面记下。
    if (briefMode(a) && !a.briefTurnId && BRIEF_TURN_OPENERS.has(item.kind)) ensureBriefTurn(a);
    // Usage snapshots never flow into WeCom bubbles — brief 分支下 handleBriefItem
    // 会把它写进 turn store, 非 brief 下直接吞掉, 保持 onItem 主流程只处理有渲染
    // 输出的 item 类型。
    if (item.kind === "turn_usage" && !(briefMode(a) && a.briefTurnId)) {
      return;
    }
    // Brief mode 短路: 所有正常流/deferral/awaiting 全跳过, 只写入 turn store,
    // 唯一发到群里的是 turn 结束时的 finish text (下文 handleBriefItem 处理)。
    if (briefMode(a) && a.briefTurnId) {
      handleBriefItem(a, item);
      return;
    }
    // 到这里已经过了 brief 分支; turn_usage 若还残留(brief=false 走上面早退,
    // brief && briefTurnId 走 handleBriefItem), 逻辑上不可能, 兜底再吞一次让 TS
    // 收窄类型 —— 下方 append/standalone 分支只处理带 body 的 item。
    if (item.kind === "turn_usage") return;
    // tool_result 气泡推送开关。parseLine 现在无条件发出 tool_result (供 detail/turn
    // 页消费); 非-brief 的所有气泡消费路径(deferred/awaiting/streaming/standalone)
    // 在此统一 gate: includeToolResults=false 时不把 result 推进气泡, 与旧行为一致。
    if (item.kind === "tool_result" && !cfg.wrc.mirror.includeToolResults) return;
    // Brief mode 短路: 所有正常流/deferral/awaiting 全跳过, 只写入 turn store,
    // 唯一发到群里的是 turn 结束时的 finish text (下文 handleBriefItem 处理)。
    if (briefMode(a) && a.briefTurnId) {
      handleBriefItem(a, item);
      return;
    }
    if (a.outbound?.kind === "deferred") {
      handleDeferredItem(a, item);
      return;
    }
    // AWAITING_APPR 兜底: needsApproval 是 mirror 这一侧的预判, hook (pre-tool-use.sh)
    // 那边在 permission_mode=auto/bypassPermissions/dontAsk 时直接放行, daemon 根本
    // 收不到 /approve, 也就永远不会有 card 点击 → onApproved 永远不触发 → AWAITING_APPR
    // 卡住, 后续 tool/text 全走 standalone fallback。这里只要看到任何新 item 到达就
    // 说明 claude 已继续执行 (hook 必然已返回 / 根本没拦), 把状态提升回 STREAMING,
    // 复用原 frame/streamId 让本轮回到打字机气泡。
    if (a.outbound?.kind === "awaiting_appr") {
      if (discardUnownedOutbound(a, a.outbound)) return;
      const { frame, streamId, eventId } = a.outbound;
      a.outbound = undefined;
      const s = openStream(a, frame, streamId, eventId);
      a.liveStream = s;
      log.info(
        { sessionId: a.sessionId, kind: item.kind, turnId: s.turnId },
        "outbound: AWAITING_APPR → STREAMING (hook bypassed, item arrived)",
      );
    }
    // Skill outputs (e.g. /model) always emit as standalone — never append to
    // an active stream so the result is independently visible.
    if (item.kind === "skill_output") {
      if (!item.quiet) sendStandaloneNow(a, item.body);
      return;
    }
    // Assistant turn truly ended (stop_reason terminal). Finalize the live
    // bubble synchronously so it becomes quotable in WeCom without waiting
    // for the next inbound or the 6-min hard timeout. No body to append.
    if (item.kind === "turn_end") {
      if (a.liveStream && !a.liveStream.closed) {
        log.debug({ sessionId: a.sessionId, turnId: a.liveStream.turnId }, "turn_end → finalize");
        void finalizeStream(a, a.liveStream);
      }
      return;
    }
    // CLI-side user line marks a turn boundary that did NOT come from WeCom.
    // Close any open WeCom liveStream first so the new conversation gets its
    // own bubble — otherwise the user's CLI exchange silently mutates the
    // previous WeCom bubble (still within its 6min update window) and is
    // invisible on the chat side.
    if (item.kind === "user_text" && a.liveStream && !a.liveStream.closed) {
      void finalizeStream(a, a.liveStream);
    }
    const s = a.liveStream;
    if (s && !s.closed && !s.dead && !s.capped) {
      // 规则 1: tool→FINAL_text 截断。仅当 text 是本 turn 的终态文本(line
      // stop_reason ∈ end_turn/stop_sequence/max_tokens)且本流已出现过 tool
      // 时, 把"最终答复"切到独立 standalone — WeCom 消息列表预览看到的就是答
      // 案而不是中间 tool 噪声。中间过程的 text(final=false)保持 append, 多
      // 轮 think→tool→think 不再被切碎。
      if (item.kind === "text" && s.sawTool && item.final === true) {
        void finalizeStream(a, s);
        enqueueStandalone(a, item.body);
        return;
      }
      const sep = s.acc ? "\n\n" : "";
      const next = s.acc + sep + item.body;
      if (next.length > STREAM_SOFT_CAP) {
        s.acc = `${s.acc}${sep}…(超出 stream 容量上限，详情见"查看详情")`;
        s.capped = true;
      } else {
        s.acc = next;
      }
      if (item.kind !== "text") {
        recordToolEntry(s, item);
        s.sawTool = true;
      }
      log.debug({ sessionId: a.sessionId, turnId: s.turnId, kind: item.kind, accLen: s.acc.length }, "stream append");
      scheduleFlush(s);
      return;
    }
    log.info({ sessionId: a.sessionId, kind: item.kind, hasLive: !!s, closed: s?.closed, dead: s?.dead, capped: s?.capped }, "fallback standalone");
    enqueueStandalone(a, item.body);
  };

  const resolveTarget = (override?: string): string =>
    sanitizeId(override?.trim() || cfg.wrc.mirror.pushChat.trim() || cfg.defaultChat.trim());

  // 身份提供者。newSession / 重生 / clone / attach 全都从这里取「这个 target 是谁」, 于是
  // 无论是群里手打的 /new、pane 死了的自愈重生, 还是编排生出来的分身, 新进程一
  // 睁眼就知道自己是谁 —— 而不是只有走 wizard 路由那一条路才有身份。
  // 由 index.ts 在启动时装上 (注册表活在那边); 没装 = 退回无身份行为, 全链路无回归。
  // 声明在 attach 之前: 重启后按 pinned sessionId 直接 attach 的路径在 startMirror 的
  // 同步段里就会走到它 (const 有 TDZ, 放到后面整段初始化会直接抛)。
  let charterOf: ((target: string, ctx?: { cwd?: string; cli?: CliBackendName }) => string) | undefined;
  const setCharterProvider = (fn: (target: string, ctx?: { cwd?: string; cli?: CliBackendName }) => string): void => { charterOf = fn; };
  // `cwd` = 这个 pane 正要启动的目录。attach 在 spawn 之后才发生, 所以此刻 getCwd
  // 给的还是上一个 pane 的目录 —— 换目录重开时照它渲染, 新 wizard 会以为自己还在
  // 旧工作区里。
  const charterFor = (target: string, ctx?: { cwd?: string; cli?: CliBackendName }): string | undefined => {
    try { return charterOf?.(target, ctx); } catch { return undefined; }
  };

  // Detach an attachment: finalize any live stream, stop the tail, drop from indexes.
  const detach = (a: AttachState, reason: string): void => {
    if (a.migrationWatcher) { a.migrationWatcher.cancel(); a.migrationWatcher = undefined; }
    a.clearRebind = undefined;
    if (a.outbound?.kind === "deferred") clearTimeout(a.outbound.timer);
    a.outbound = undefined;
    if (a.softEnd) { clearTimeout(a.softEnd); a.softEnd = undefined; }
    if (a.briefTurnId) closeBriefTurn(a); // 活跃 turn 收掉 (队列已随对话边界策略移除)
    if (a.liveStream && !a.liveStream.closed) void finalizeStream(a, a.liveStream);
    if (a.standaloneBuf) { clearTimeout(a.standaloneBuf.timer); flushStandalone(a); }
    a.subagentWatch?.stop();
    a.subagentWatch = undefined;
    closeSubagentTurns(a);
    a.tail.stop();
    bySessionId.delete(a.sessionId);
    if (byTarget.get(a.target) === a) byTarget.delete(a.target);
    log.info({ sessionId: a.sessionId, target: a.target, reason }, "mirror detached");
  };

  // Click-to-detail URL for a tool_use id. Cached on the bridge so both
  // attach() and migrateAttachment() share the same closure. Returns ""
  // when disabled in config — renderLine then drops the markdown wrapping.
  // `principal` flows through to ww_uniq so all detail links from the same
  // chat reuse one WeCom inner-browser window.
  const detailUrlFor = (id: string, principal?: string): string =>
    cfg.daemon.detailLinksInMirror && id
      ? buildDetailUrl(publicBaseOf(cfg.daemon), cfg.daemon.host, cfg.daemon.port, id, principal ? stripPrincipalPrefix(principal) : undefined)
      : "";

  // 绑定补存窗口名 + pid (2026-11-19): restore 凭窗口名/shell pid 核对 pane id 有没有被
  // tmux 重新发号指到别人身上, %N 失效时再凭它们 (+注册表 sid / CLI pid) 把原 pane 认回来。
  // respawn / 重挂路径不经 attach, 各自的 store.set 会整条覆盖记录 —— 不补就丢认回凭据。
  // fire-and-forget: 结果回来时绑定已换人就丢弃; 三样都齐且 pane 没换就不重查 (boot 批量
  // 恢复靠 restore 预写快照, 不逐个 ps)。
  const refreshPaneIdentity = (target: string, pane: string, jsonlPath: string): void => {
    if (!pane) return;
    void paneIdentityOf(pane).then(async (id) => {
      if (!id) return;
      const cur = deps.store.get(target);
      if (!cur || (cur.tmuxPane ?? "") !== pane) return;
      if (cur.tmuxWindow === id.window && cur.tmuxPid === id.pid && cur.cliPid) return;
      let cliPid: number | undefined;
      try {
        const backend = backendForPath(jsonlPath);
        const { kids } = await psSnap();
        cliPid = registeredPidUnder(Number(id.pid), liveSessionPids(backend.homeDir), kids);
      } catch { /* ps 失败 = 认不出 CLI pid, 不写 */ }
      const nowRec = deps.store.get(target);
      if (!nowRec || (nowRec.tmuxPane ?? "") !== pane) return;
      deps.store.set(target, { ...nowRec, tmuxWindow: id.window, tmuxPid: id.pid, ...(cliPid ? { cliPid } : {}) });
    }).catch(() => undefined);
  };

  const attach = ({ sessionId, jsonlPath, target: targetOverride, tmuxPane, tmuxSession, cwd, model, effort, pendingCwd }: AttachArgs): AttachResult => {
    const target = resolveTarget(targetOverride);
    if (!target) return { ok: false, reason: "no target chat (set wrc.mirror.pushChat or defaultChat, or pass target)" };
    // Note: jsonlPath may not exist yet on the auto-spawn path — claude only
    // creates its transcript after the first user input. The tail tolerates a
    // missing file (existsSync gate at start, try/catch in drain) and the 1s
    // poll picks it up the moment claude writes the first line.
    // Replace any existing attach with the same sessionId or same target. The
    // sessionId clash is the "same session attached again" case; the target
    // clash is "different window steals my WeCom chat" — both end the previous.
    // Guard: if a DIFFERENT principal already owns this sessionId, refuse rather
    // than detaching it — prevents cross-wire when concurrent restoreFromStore
    // calls race or heal logic picks the same newest jsonl.
    const prevBySid = bySessionId.get(sessionId);
    if (prevBySid && prevBySid.target !== target) {
      log.warn({ sessionId, existingTarget: prevBySid.target, incomingTarget: target }, "mirror attach: sessionId already bound to another principal, refusing");
      return { ok: false, reason: `sessionId ${sessionId} already bound to ${prevBySid.target}` };
    }
    if (prevBySid) detach(prevBySid, "sessionId reattach");
    const prevByTarget = byTarget.get(target);
    // Carry over pending request only when caller didn't explicitly say
    // otherwise. `undefined` (omitted) → carry from prev (re-attach case);
    // `""` → explicit clear (newSession just consumed it); `"/foo"` → set.
    const carryPending = pendingCwd !== undefined ? pendingCwd : (prevByTarget?.pendingCwd ?? "");
    // Same carry rule as pendingCwd, and for the same reason: a spawn knows the
    // model it asked for (possibly "" = CLI default) and says so; a re-attach
    // onto an already-running pane doesn't, so it keeps what was recorded.
    const carryModel = model !== undefined ? model.trim() : (prevByTarget?.model ?? deps.store.get(target)?.model ?? "");
    const carryEffort = effort !== undefined ? effort.trim() : (prevByTarget?.effort ?? deps.store.get(target)?.effort ?? "");
    if (prevByTarget) detach(prevByTarget, "target reassigned");
    const startOffset = (() => { try { return statSync(jsonlPath).size; } catch { return 0; } })();
    // Build the attachment first so the tail's onItem closure can capture it.
    const a: AttachState = {
      sessionId,
      jsonlPath,
      target,
      // Tail starts at EOF after reload; recover ownership before its first item,
      // including non-brief output that never enters ensureBriefTurn.
      activeEventId: lastUserTurn(jsonlPath, startOffset)?.env?.eventId,
      openingOffset: startOffset,
      tmuxPane: (tmuxPane ?? "").trim(),
      tmuxSession: (tmuxSession ?? "").trim(),
      // Explicit cwd (spawn path) wins; otherwise derive from jsonl head so
      // cwd-less attaches inherit the bound session's real project dir instead of
      // collapsing to cfg.wrc.cwd (which would mislabel /pwd, /clear, /new).
      runningCwd: expandHome(((cwd ?? "").trim()) || readCwdFromJsonl(jsonlPath) || cfg.wrc.cwd),
      pendingCwd: carryPending,
      model: carryModel,
      effort: carryEffort,
      tail: { stop: () => undefined, drain: () => undefined, livePath: () => undefined }, // placeholder; replaced below
      standalonePending: Promise.resolve(),
      recentToolSigs: new Map(),
    };
    a.tail = startMirrorTail({
      jsonlPath,
      startOffset,
      log: log.child({ sub: "tail", sessionId }),
      includeUser: cfg.wrc.mirror.includeUser,
      includeTools: cfg.wrc.mirror.includeTools,
      includeToolResults: cfg.wrc.mirror.includeToolResults,
      toolResultMaxChars: cfg.wrc.mirror.toolResultMaxChars,
      toolUseInlineMaxChars: cfg.wrc.mirror.toolUseInlineMaxChars,
      isOwnInject,
      isOwnAssistantSend,
      onItem: (item) => onItem(a, item),
      onCompact: () => contextCut(a.target, "compact"),
      onStatsLine: (l) => recordStatsLine(sessionId, target, l),
      detailUrlFor,
      sessionId,
      target,
      // Dialect comes from the transcript's own root, not defaultCli — that is
      // what lets a claude session and a codebuddy session be mirrored at once.
      normalizeLine: backendForPath(jsonlPath).normalizeTranscriptLine,
    });
    startSubagentsFor(a);
    bySessionId.set(sessionId, a);
    byTarget.set(target, a);
    const cliName = backendForPath(jsonlPath).name;
    const prevRec = deps.store.get(target);
    // 宪章只在内存里 (charterPending), reload 之后就没了 —— 而所有建绑定的路径
    // (newSession / restoreFromStore / pinned / clone / 外部认领) 都汇聚在这里, 所以
    // 在这里统一按「落盘标记 + 转录里有没有 user 行」补一次。codex 的宪章在
    // developer_instructions 里, 判据对它恒 false。
    // 同一个会话在内存里还挂着就沿用它的 pending (重挂路径); 记录换过会话时那份落盘标记
    // 是上一个会话的账, 不认。
    const owedCharter =
      Boolean(prevBySid?.charterPending?.trim()) ||
      (prevRec?.sessionId === sessionId && Boolean(prevRec.charterOwed));
    a.charterPending = charterToRearm({
      cli: cliName,
      owed: owedCharter,
      jsonlPath,
      render: () => charterFor(target, { cwd: a.runningCwd, cli: cliName }),
    });
    // 同一块 pane 上重绑 (re-attach / 换 sid) 沿用已存的身份; 新 pane 为空 (死 pane 保留
    // 绑定 / spawn-mode) 也沿用 —— 那是认回原 pane 的凭据, 别在重挂时丢掉; 真换了 pane
    // 才清空, 由 refreshPaneIdentity 填新值, 绝不把上一块 pane 的窗口名/pid 记到新 pane 头上。
    const samePane = (prevRec?.tmuxPane ?? "") === (a.tmuxPane ?? "");
    const carryIdentity = samePane || !(a.tmuxPane ?? "").trim();
    deps.store.set(target, {
      sessionId,
      jsonlPath,
      tmuxSession: a.tmuxSession || undefined,
      tmuxPane: a.tmuxPane || undefined,
      ...(carryIdentity && prevRec?.tmuxWindow ? { tmuxWindow: prevRec.tmuxWindow } : {}),
      ...(carryIdentity && prevRec?.tmuxPid ? { tmuxPid: prevRec.tmuxPid } : {}),
      ...(carryIdentity && prevRec?.cliPid ? { cliPid: prevRec.cliPid } : {}),
      cwd: a.runningCwd || undefined,
      model: a.model || undefined,
      effort: a.effort || undefined,
      pendingCwd: a.pendingCwd || undefined,
      cwdConfirmed: prevRec?.cwdConfirmed,
      charterOwed: a.charterPending ? true : undefined,
    });
    // 绑定补存窗口名 + pid (2026-11-19): attach 是同步的, 异步补查一次 (见 refreshPaneIdentity)。
    if (a.tmuxPane) refreshPaneIdentity(target, a.tmuxPane, jsonlPath);
    // 这个 pane 现在归 wezard 管 (spawn / reload 恢复 / switch 认下的人自己开的终端):
    // 打上归属标记, 它的 hook 才走 IM 审批。spawn 出来的进程本身带 WEZARD_MANAGED,
    // 这一下是给「升级前就在跑的 pane」和「switch 绑进来的外部会话」补的。
    void markManagedPane(a.tmuxPane);
    log.info({ sessionId, jsonlPath, target, tmuxSession: a.tmuxSession, runningCwd: a.runningCwd, pendingCwd: a.pendingCwd, mirrors: bySessionId.size }, "mirror attached");
    return { ok: true, sessionId, jsonlPath, target };
  };

  // ── Persistence: restore-from-store (lazy + boot) ────────────────────
  // NOTE: this used to be a second hand-rolled `spawn("tmux", …)` that shadowed
  // the module-level helper — and had no timeout, so `/stop` itself could hang
  // on a wedged server. It now resolves to the same single exec path.

  // Verify a paneId still exists. `display-message -t <paneId>` succeeds iff
  // the pane is alive — and tmux pane ids monotonically increment within a
  // server lifetime, so a freed id will not be silently reused. We don't need
  // the session name, which matters because some attaches carry only a pane id.
  // 布尔形式留给只问「这个 pane 还在不在」的调用点 (submitPane / 忙闲判定): 三态里的
  // `unknown` 仍旧是 false —— 它们不动会话, 判错没有副作用。决定要不要重生 pane 的地方
  // 必须自己看 `probePane` 的三态, 见 injectText / inject job。
  const tmuxPaneAlive = async (paneId: string): Promise<boolean> => (await paneLiveness(paneId)) === "alive";
  // 注入前的存活判定要多问一句「里面还有 AI 会话吗」: pane 在、CLI 却退回了 shell,
  // 照旧往里贴就是把用户的话当 shell 命令跑。判否即走 respawn (旧 pane 不杀 —— 它可能是
  // 用户自己的终端, 经 switch 绑进来的)。
  const paneUsable = async (paneId: string, jsonlPath: string): Promise<boolean> =>
    (await probePane(paneId, jsonlPath)).state === "session";

  // Re-attach a stored binding for `principal`. Returns the resulting state, or
  // undefined if the on-disk transcript is gone (in which case the entry is
  // dropped so the next inbound flows through /new auto-spawn).
  // Every sessionId already bound to a DIFFERENT principal (live attachment or
  // persisted store). The cwd-newest heal must never hand one of these to
  // another peer: a chat's siblings all share one cwd, so "newest jsonl in cwd"
  // is a different peer's live transcript, not this one's rotation. Healing onto
  // it collapses N distinct peers onto one sessionId (attach() then dedupes by
  // sid and silently detaches all-but-one). Excluding claimed sids keeps each
  // peer on its own session.
  // 正在出生、还没 attach 的会话 sid: 新会话 (spawn 时 jsonl 就预建了) 与认下了的分叉
  // 文件。同一个 cwd 下别的 target 的迁移 / 自愈 / 分叉跟随也在扫这个目录里「新出现的
  // jsonl」, 不挡住的话它会先一步把别人的新会话认走, 正主 attach 时反撞 "already bound"。
  const inFlightSids = new Set<string>();
  // 已 spawn、还没 attach 的 pane: 分身要先说开场白、等分叉文件才能绑定, 这段里它在
  // tmux 里活着却不在任何绑定上 —— 孤儿清扫必须认得它, 不能只靠进程年龄宽限。
  const spawningPanes = new Set<string>();
  // 正在出生 (newSession / cloneSession 还没 attach) 的 target: 这段里 store 还没有绑定,
  // injectText 的「no mirror attached」不能算 gone —— gone 的语义是「重试也贴不进去」,
  // 而出生窗口只是还没生出来。room 泵会把 gone 写成一条进群的「没有会话 (已被结束)」诊断:
  // 新群引导的 guide 先落账人话再起 pane, 泵在这几百毫秒里探到 gone 就误报了 (2026-11-23 现场)。
  const birthInFlight = new Map<string, number>();
  // 等这个 target 出生落定的投递 (见 boundOrRestored): 最后一次 endBirth 时一起放行。
  const birthWaiters = new Map<string, Array<() => void>>();
  const beginBirth = (target: string): void => { birthInFlight.set(target, (birthInFlight.get(target) ?? 0) + 1); };
  const endBirth = (target: string): void => {
    const n = (birthInFlight.get(target) ?? 0) - 1;
    if (n > 0) { birthInFlight.set(target, n); return; }
    birthInFlight.delete(target);
    const waiters = birthWaiters.get(target) ?? [];
    birthWaiters.delete(target);
    for (const wake of waiters) wake();
  };
  const birthing = (target: string): boolean => (birthInFlight.get(target) ?? 0) > 0;
  /** 出生落定 (或等满 BIRTH_WAIT_MS) 才 resolve; 不在出生就立刻 resolve。永不 reject。 */
  const birthSettled = (target: string): Promise<void> => {
    if (!birthing(target)) return Promise.resolve();
    return new Promise((resolve) => {
      const wake = (): void => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => {
        const left = (birthWaiters.get(target) ?? []).filter((w) => w !== wake);
        if (left.length) birthWaiters.set(target, left); else birthWaiters.delete(target);
        resolve();
      }, BIRTH_WAIT_MS);
      birthWaiters.set(target, [...(birthWaiters.get(target) ?? []), wake]);
    });
  };
  const sidsClaimedByOthers = (principal: string): Set<string> => {
    const s = new Set<string>(inFlightSids);
    // 空白备用池里的会话 (以及刚被领走、attach 还没落定的那几秒) 同样不能认领:
    // 它们住在同一个 cwd 的 project dir 里, 却还没有任何绑定指着。
    for (const sid of sparePoolFencedSids()) s.add(sid);
    for (const [k, v] of Object.entries(deps.store.all())) if (k !== principal && v.sessionId) s.add(v.sessionId);
    for (const [k, a] of byTarget) if (k !== principal && a.sessionId) s.add(a.sessionId);
    return s;
  };

  // %N 失效 (server 重启重编号 / 陈年记录) 后, 把原来那块 pane 认回来 —— 认得回就不
  // respawn, 会话不用靠 --resume fork 换代。判据按强度排: ① 注册表里本绑定 sid 的活进程
  // 登记在哪个 pane (sid 是唯一键, 最强); ②③ 窗口名 + shell pid 等值 / CLI pid 在候选
  // pane 的进程树里 (paneReclaimMatches 钉死: 窗口名单独永远不认)。全部认不出返回 ""。
  const paneByIdentity = async (rec: MirrorAttachment, jsonlPath: string): Promise<string> => {
    const backend = backendForPath(jsonlPath);
    if (backend.name !== "codex") {
      const row = sessionBySid(backend.homeDir, rec.sessionId);
      if (row?.pane && (await probePane(row.pane, jsonlPath)).state === "session") return row.pane;
    }
    const win = (rec.tmuxWindow ?? "").trim();
    const pid = (rec.tmuxPid ?? "").trim();
    if (!win && !pid && !rec.cliPid) return "";
    const snap = await runTmux(["list-panes", "-a", "-F", "#{pane_id}\t#{window_name}\t#{pane_pid}"]);
    if (!snap.ok) return "";
    const ps = await psSnap();
    const treeHas = (root: number, want: number): boolean => {
      const seen = new Set<number>();
      const stack = [root];
      while (stack.length) {
        const p = stack.pop() ?? 0;
        if (p === want) return true;
        if (seen.has(p)) continue;
        seen.add(p);
        for (const k of ps.kids.get(p) ?? []) stack.push(k);
      }
      return false;
    };
    for (const line of snap.stdout.split("\n")) {
      if (!line.trim()) continue;
      const [pane = "", window = "", panePid = ""] = line.trim().split("\t");
      if (!pane.startsWith("%")) continue;
      if (paneReclaimMatches(rec, { window, pid: panePid }, treeHas)
        && (await probePane(pane, jsonlPath)).state === "session") return pane;
    }
    return "";
  };

  // 会话丢失的人可见提示 (去重): 同一 (target, sid) 只发一次 —— restore 每次都会重进丢失
  // 分支, 不去重就是每条消息一条告警。boot 批量恢复不发 (没人看着, WS 也未必就绪), 只在
  // 懒恢复 (下一条消息进来) 时发, 正好落在 --resume 报错旁边, 告诉人怎么办。
  const lostNoticeFile = (cfg.wrc.mirror.attachmentsFile || "").trim()
    ? join(dirname(expandHome(cfg.wrc.mirror.attachmentsFile)), "mirror-lost-notices.json") : "";
  const lostNotices = lostNoticeFile ? loadJsonMap<number>(lostNoticeFile) : undefined;
  if (lostNotices) {
    const cutoff = Date.now() - 30 * 24 * 3600_000;
    for (const [k, at] of Object.entries(lostNotices.all())) if (!at || at < cutoff) lostNotices.drop(k);
  }
  const notifySessionLost = (a: AttachState): void => {
    if (!lostNotices) return;
    const key = `${a.target}|${a.sessionId}`;
    if (lostNotices.get(key)) return;
    lostNotices.set(key, Date.now());
    sendStandalone(a, "[mirror] ⚠ 这场会话的记录已丢失 (pane 与 transcript 都不在了)。绑定原样保留: 下一条消息的 --resume 会报错, 需要发 /new 重开会话。");
  };

  // respawn 熔断 (daemon/spawn-breaker.ts): 每条入站消息与 room pump 的 30s 重投都会走到
  // 「pane 不在 → --resume 重生」, CLI 起不来 / 一起来就退时这是个无限循环。窗口内超限就
  // 不再开 pane (retryable: 窗口滑出后 pump 的下一轮自然恢复), 封堵的第一次发群里一条提示。
  const respawnBreaker = createSpawnBreaker(() => ({ maxAttempts: cfg.wrc.spawnGuard.maxRespawns, windowMs: cfg.wrc.spawnGuard.windowMin * 60_000 }));
  const respawnRefusal = (a: AttachState): string | undefined => {
    const v = respawnBreaker.gate(a.target);
    if (v.allow) return undefined;
    const min = Math.max(1, Math.ceil((v.retryAt - Date.now()) / 60_000));
    const reason = `pane 在 ${cfg.wrc.spawnGuard.windowMin} 分钟内已重生 ${v.attempts} 次仍没稳住 (CLI 起不来或一起来就退出), 暂停自动重生约 ${min} 分钟`;
    log.warn({ target: a.target, sessionId: a.sessionId, attempts: v.attempts, retryAt: v.retryAt }, "mirror: respawn 熔断, 暂停重生");
    if (v.first) sendStandalone(a, `[mirror] ⛔ ${reason}。请在本机检查 CLI 能否正常启动 (登录 / 配额 / 网络); 想立刻换新会话发 \`/new\`。`);
    return reason;
  };

  // `panes` = boot 快照; 给了就不再为每个 principal 单独问 tmux。lazy 调用方
  // 不传, 维持原来的逐个探活。
  const restoreFromStore = async (principal: string, panes?: PaneSnapshot, permitted?: () => boolean): Promise<AttachState | undefined> => {
    if (permitted && !permitted()) return undefined;
    const stored = deps.store.get(principal);
    if (!stored) return undefined;
    // 拷一份再改: 直接改 store 里的同一对象, set() 的值比较会看到「没变」, 落盘被跳过
    // (2026-12-06: 幽灵 sid 就因此一直留在 mirror-attachments.json 里)。
    const rec = { ...stored };
    let jsonlAbs = expandHome(rec.jsonlPath);
    // Prefer the stored pane id and validate via display-message. Pane ids
    // (`%N`) are monotonic per tmux server lifetime, so they're stable across
    // daemon reloads as long as the tmux server didn't restart. With the
    // shared `wezard` session hosting many chats, listing panes by session
    // name would mis-route to whichever window happens to be first — never
    // do that. If the stored pane is dead, leave tmuxPane empty and let
    // dispatch's respawn check reincarnate via `claude --resume <sid>`.
    // Resolved BEFORE the heal below: a live pane authoritatively owns
    // `rec.sessionId` (spawned as `--session-id <uuid>`), so a not-yet-written
    // jsonl means "no input yet", NOT "rotated away" — healing it onto some
    // unrelated newest-in-cwd file is exactly the cross-wire we must avoid.
    const storedPane = (rec.tmuxPane ?? "").trim();
    // 身份核对 (2026-11-19): pane id 只是 server 生命周期内的编号 —— server 重启后 %N 会
    // 重新发号, 存下来的 %N 可能落到别人的 pane 上。存过窗口名/pid 就必须对上, 对不上当它
    // 没了 (绝不按名字猜), 免得 restore 把这一群接去别人的 pane。
    const storedMeta = storedPane && panes ? panes.get(storedPane) : undefined;
    const aliveById = storedPane && (panes ? panes.has(storedPane) : await tmuxPaneAlive(storedPane));
    const identityOk = aliveById ? paneIdentityMatches(rec, storedMeta ?? (await paneIdentityOf(storedPane))) : false;
    if (aliveById && !identityOk)
      log.warn({ principal, pane: storedPane, boundWindow: rec.tmuxWindow, boundPid: rec.tmuxPid },
        "mirror restore: pane id 指向的已不是原来那块 pane (窗口名/pid 对不上), 按死 pane 处理");
    let livePane = aliveById && identityOk ? storedPane : "";
    if (!livePane) {
      // %N 认不到: 先按注册表 sid / 窗口名+pid 把原 pane 认回来 (免 respawn 换代),
      // 认不回再走原来的 codex 兜底。
      const reAdopted = await paneByIdentity(rec, jsonlAbs);
      if (permitted && !permitted()) return undefined;
      if (reAdopted) {
        log.info({ principal, sessionId: rec.sessionId, pane: reAdopted, window: rec.tmuxWindow, boundPid: rec.tmuxPid },
          "mirror restore: pane id 失效, 按注册表/窗口名+pid 认回原 pane (免 respawn 换代)");
        rec.tmuxPane = reAdopted;
        deps.store.set(principal, rec);
        livePane = reAdopted;
      }
    }
    if (!livePane) livePane = await codexPaneForTranscript(jsonlAbs);
    if (permitted && !permitted()) return undefined;
    // boot 快照里有窗口名/pid 而记录里还没有 (升级前的老记录): 先预写, attach 的沿用规则
    // 就能把它们带进新记录, refreshPaneIdentity 也不会为每个绑定各跑一次 ps。
    if (livePane && panes) {
      const meta = panes.get(livePane);
      if (meta && (!rec.tmuxWindow || !rec.tmuxPid)) {
        rec.tmuxWindow = meta.window;
        rec.tmuxPid = meta.pid;
        deps.store.set(principal, rec);
      }
    }
    let lostBinding = false;
    if (!existsSync(jsonlAbs)) {
      // First: the SAME-sid transcript may have merely relocated to a sibling
      // project dir (Claude Code EnterWorktree/ExitWorktree moved it while the
      // daemon was down). Re-home onto it WITHOUT changing the sessionId — the
      // tail then follows it natively. 仍然必须放在任何"按目录认领最新 jsonl"之前 ——
      // 那种认领会抓到原 cwd 目录里最新的会话 (通常是**另一个** chat) 并串线。restore
      // 现在不再 heal, 但先认 worktree 里的同 sid 依然是对的。
      const owner = backendForPath(expandHome(rec.jsonlPath));
      const relocated = findJsonlBySid(rec.sessionId, owner);
      if (relocated) {
        log.info({ principal, sessionId: rec.sessionId, from: rec.jsonlPath, to: relocated }, "mirror restore: sid relocated (worktree), re-homed");
        rec.jsonlPath = relocated;
        jsonlAbs = relocated;
        deps.store.set(principal, rec);
      } else if (livePane) {
        // Live pane, no transcript yet: a freshly-spawned peer that hasn't
        // received its first turn. The pane owns `rec.sessionId` and will write
        // `<sid>.jsonl` on first input; keep spawn-mode (the tail tolerates a
        // missing file). Do NOT heal — that is what made every idle sibling in a
        // shared cwd collapse onto the same newest jsonl.
        log.info({ principal, sessionId: rec.sessionId, pane: livePane }, "mirror restore: live pane, transcript not written yet — keeping spawn-mode binding");
      } else {
        // Pane dead AND transcript gone: 旧行为是"heal"到项目目录里最新、没人绑的 jsonl 上
        // (常常是别人的 sid, 2026-11-19 现场: 一秒内 5 条 heal 把镜像接到别人头上), 后来
        // 改成的「悄悄丢绑定」也只是把静默串线换成静默新开。现在 fail-visible: 绑定原样
        // 保留 (sessionId 一个字不动), 下一条消息走 --resume 由 CLI 报错 (人可见), 聊天里
        // 再补一条去重过的 [mirror] 提示 —— 换不换会话只由人 /new 说了算。
        log.warn({ principal, sessionId: rec.sessionId, jsonlPath: rec.jsonlPath },
          "mirror restore: pane gone and transcript missing — keeping binding, resume will fail visibly (no sid heal)");
        lostBinding = true;
      }
    }

    // Pane-cwd worktree re-home: the stored jsonl can EXIST yet be stale because
    // the live pane entered/selected a git worktree, switching it to a DIFFERENT
    // sessionId in a sibling project dir. Trust the pane's real cwd — if its
    // project dir differs and holds a live session under another sid, bind that.
    // Without this, two chats whose panes diverged into worktrees but still
    // carry the old shared sid collide in bySessionId (attach → replace) and one
    // is silently detached; that detached chat then never mirrors again. Runs at
    // boot; the 3s drift follower maintains it thereafter.
    if (livePane) {
      const paneCwd = panes
        ? (panes.get(livePane)?.cwd ?? "")
        : (await runTmux(["display-message", "-p", "-t", livePane, "#{pane_current_path}"])).stdout.trim();
      if (permitted && !permitted()) return undefined;
      if (paneCwd) {
        // Encode under the backend that owns the bound transcript — comparing
        // with the primary dialect would report a phantom drift for every
        // session belonging to a non-primary CLI.
        const paneDir = projectDirFor(jsonlAbs, expandHome(paneCwd));
        const codexPane = backendForPath(jsonlAbs).name === "codex" ? codexSessionForPane(livePane) : undefined;
        if (codexPane ? codexPane.sessionId !== rec.sessionId : backendForPath(jsonlAbs).name !== "codex" && paneDir !== dirname(jsonlAbs)) {
          const live = codexPane?.cwd === expandHome(paneCwd) ? codexPane : backendForPath(jsonlAbs).name === "codex" ? undefined : liveSessionForCwd(paneCwd, backendForPath(jsonlAbs), sidsClaimedByOthers(principal));
          if (live && live.sessionId !== rec.sessionId) {
            log.info({ principal, from: rec.sessionId, to: live.sessionId, paneCwd }, "mirror restore: pane in worktree, re-homed to live session");
            rec.sessionId = live.sessionId;
            rec.jsonlPath = live.jsonlPath;
            jsonlAbs = live.jsonlPath;
            rec.cwd = expandHome(paneCwd);
            deps.store.set(principal, rec);
          }
        }
      }
    }

    if (permitted && !permitted()) return undefined;
    const r = attach({
      sessionId: rec.sessionId,
      jsonlPath: jsonlAbs,
      target: principal,
      tmuxPane: livePane,
      tmuxSession: rec.tmuxSession ?? "",
      cwd: rec.cwd,
      model: rec.model,
      effort: rec.effort,
      pendingCwd: rec.pendingCwd,
    });
    if (!r.ok) {
      log.warn({ principal, reason: r.reason }, "mirror restore: re-attach failed");
      return undefined;
    }
    const restored = byTarget.get(principal);
    log.info({ principal, sessionId: rec.sessionId, livePane: livePane || "(spawn-mode)" }, "mirror restored from store");
    // 只在懒恢复 (下一条消息进来, panes 未传) 时发丢失提示: boot 批量恢复没人看着。
    if (lostBinding && restored && !panes) notifySessionLost(restored);
    return restored;
  };


  // 投递取绑定: 内存里有就用; 没有且这个 target 正在出生 (newSession / clone 起 pane 那几秒),
  // 先等它落定再取 —— 不许 restoreFromStore 把 store 里的旧 pane 认回来贴话: 新 pane 随后
  // attach 会把 target 抢走 (target reassigned), 话进了被换掉的会话, 它调工具 cannot resolve
  // (2026-11-28 现场)。serializeSpawn 只排 inbound 自己的 spawn, room 泵的投递不经过它, 所以
  // 互斥落在这里 —— injectText 与 dispatch 都经它。出生卡死不挂住投递: 等满 BIRTH_WAIT_MS 走老路。
  const boundOrRestored = async (target: string, permitted?: () => boolean): Promise<AttachState | undefined> => {
    if (!byTarget.has(target) && birthing(target)) await birthSettled(target);
    return byTarget.get(target) ?? (await restoreFromStore(target, undefined, permitted));
  };

  // We re-attach lazily on demand too (see restoreFromStore in dispatch /
  // hasMirrorTarget), but eager boot-restore makes outbound (tail → push) work
  // even before any inbound arrives — e.g. claude finishes a long-running
  // background task and writes assistant content to the jsonl while idle.
  const RESTORE_CONC = 8;
  const persisted = deps.store.all();
  const persistedKeys = Object.keys(persisted);
  let restored: Promise<void> = Promise.resolve();
  if (persistedKeys.length > 0) {
    // 裸 fan-out 会把 2N 次 tmux 同时压下去 —— 几百个绑定就是七百个 client 一起
    // 撞 10s 超时, spawn 风暴顺带把事件循环压住, 控制面 socket 要 25s 才 bind, 而 CLI 的
    // reload 探测早放弃了 (「reload issued but /status not responding」的真身)。
    // 一张快照 + 封顶并发; await 立刻让出, startHttp 先绑控制面 socket。
    restored = (async () => {
      const snap = await runTmux(["list-panes", "-a", "-F", "#{pane_id}\t#{pane_current_path}\t#{window_name}\t#{pane_pid}"]);
      const panes = snap.ok ? parsePaneList(snap.stdout) : undefined;
      // CPU (2026-11-27): 每条挂载 = 一条 1s drain 轮询; transcript 已不存在的死绑定更会
      // 每秒各触发一次 findJsonlBySid 全目录重搜 (readdir + stat × 项目目录数)。上千条
      // 全量 eager restore 曾把 daemon 打到 70~110% CPU。boot 只挂「近期写过 transcript
      // 的、或 pane 还活着的 (含 transcript 未落盘的新生 spawn)」; 其余绑定留在 store,
      // 按需 restore 照旧 (dispatch / injectText 的懒路径), hasMirrorTarget 本就把 store
      // 绑定算作 attached —— 闲置会话在下一条入站/唤醒时才重新起 tail, 连续性不变。
      const EAGER_MTIME_MS = 7 * 24 * 3600_000;
      const eagerKeys = persistedKeys.filter((principal) => {
        const rec = persisted[principal];
        if (!rec) return false;
        const st = statSync(expandHome(rec.jsonlPath), { throwIfNoEntry: false });
        if (st) return Date.now() - st.mtimeMs < EAGER_MTIME_MS;
        return !!(rec.tmuxPane && panes?.has(rec.tmuxPane));
      });
      await mapLimit(eagerKeys, RESTORE_CONC, (principal) => restoreFromStore(principal, panes));
      log.info({ restored: eagerKeys.length, dormant: persistedKeys.length - eagerKeys.length, panes: panes?.size ?? -1 }, "mirror: boot restore done");
    })().catch((e: unknown) => { log.warn({ err: (e as Error).message }, "mirror: boot restore failed"); });
  } else if (cfg.wrc.mirror.sessionId.trim()) {
    // Pinned-sessionId fallback: only honor when the store is empty (otherwise
    // the persisted bindings already cover the right sessions).
    const resolved = resolveSession(cfg, log);
    if (resolved) {
      const r = attach({ sessionId: resolved.sessionId, jsonlPath: resolved.jsonlPath });
      if (!r.ok) log.warn({ reason: r.reason }, "mirror: pinned auto-attach skipped");
    }
  } else {
    log.info("mirror: no persisted attachments and no pinned sessionId — waiting for the first inbound or /new");
  }

  // Render full tool details for a finalized turn into one-or-more markdown
  // chunks (split at chunkBytes boundaries).
  const renderToolDetails = (tools: ToolEntry[]): string[] => {
    const parts: string[] = [];
    let i = 0;
    for (const t of tools) {
      i += 1;
      const inputJson = t.input === undefined
        ? "(no input)"
        : (() => {
            try { return JSON.stringify(t.input, null, 2); } catch { return "(unrenderable)"; }
          })();
      const result = t.result ?? "(no result captured)";
      parts.push(
        `### ${i}. 🔧 ${t.name}\n\n**input**\n\`\`\`json\n${truncateWithCount(inputJson, 4000)}\n\`\`\`\n\n**result**\n\`\`\`\n${truncateWithCount(result, 4000)}\n\`\`\``,
      );
    }
    const merged = parts.join("\n\n---\n\n");
    return splitMarkdown(merged, Math.max(200, cfg.wrc.mirror.chunkBytes - TAG_HEADER_BUDGET));
  };

  const resolveToolDetail = (turnId: string): { target: string; markdown: string[] } | undefined => {
    evictTurns();
    const r = turnRegistry.get(turnId);
    if (!r) return undefined;
    return { target: r.target, markdown: renderToolDetails(r.tools) };
  };

  // 「查看详情」: 把本轮工具调用的详情 markdown 逐条推回发起它的 chat (点击只回 markdown, 不改卡)。
  const pushToolDetail = async (turnId: string): Promise<void> => {
    const detail = resolveToolDetail(turnId);
    if (!detail) {
      log.warn({ turnId }, "tool detail expired or unknown");
      return;
    }
    const room = roomOfPrincipal(detail.target);
    const n = detail.markdown.length;
    for (const [i, md] of detail.markdown.entries()) {
      try {
        const r = await sendMd(room, withTagHeader(detail.target, md, n > 1 ? `${i + 1}/${n}` : undefined));
        if (!r.ok) log.warn({ err: r.reason, turnId }, "tool detail push failed");
      } catch (e) {
        log.warn({ err: (e as Error).message, turnId }, "tool detail push failed");
      }
    }
  };
  /** 卡片点击入口: 按 key 分发 (不认的忽略, 别家的卡也会经过这里)。 */
  const onCardAction = async (act: CardAction): Promise<void> => {
    if (act.key.startsWith(TOOL_DETAIL_PREFIX)) return pushToolDetail(act.key.slice(TOOL_DETAIL_PREFIX.length));
    return onHookReviewAction(act);
  };

  // ── /clear → session migration ──────────────────────────────────────
  // After `/clear` claude rotates to a fresh sessionId on the very next user
  // input. Detect the rotation by watching the project dir for a new .jsonl
  // that didn't exist at /clear time and contains a non-empty user line, then
  // re-target this attachment onto it.
  // CLI 自己的 `/new` (codebuddy 有, 注入进 pane 时并非 daemon 的 /new) 与 /clear 同效:
  // 当场换 sid、新转录首条是 <command-name>/new —— 不当 /clear 认, 绑定就钉在旧转录上。
  const isClearCommand = (text: string): boolean => /^\/(?:clear|new)(?:\s|$)/.test(text.trim());

  /** mtime(ms), 0 when unreadable — "newest transcript wins" 的排序键。 */
  const mtimeOf = (path: string): number => {
    try { return statSync(path).mtimeMs; } catch { return 0; }
  };

  const listJsonls = (dir: string): Set<string> => {
    try {
      return new Set(readdirSync(dir).filter((n) => n.endsWith(".jsonl")));
    } catch {
      return new Set();
    }
  };

  // Every `/clear` the daemon injects, keyed by the project dir it rotates in.
  // Two chats mirroring panes in the SAME dir (the norm — one repo, many chats)
  // both produce an indistinguishable post-clear transcript; whichever watcher
  // ticks first would otherwise claim whichever file landed first and the two
  // chats stay cross-wired forever (persisted to the store). Recorded BEFORE
  // the inject so a sibling armed earlier still sees the overlap.
  const CLEAR_WINDOW_MS = 5 * 60_000; // == migration watcher TIMEOUT_MS
  const clearInjects: Array<{ dir: string; target: string; at: number }> = [];
  const noteClearInject = (a: AttachState): void => {
    const cut = Date.now() - CLEAR_WINDOW_MS;
    for (let i = clearInjects.length - 1; i >= 0; i--) if (clearInjects[i]!.at < cut) clearInjects.splice(i, 1);
    clearInjects.push({ dir: dirname(a.jsonlPath), target: a.target, at: Date.now() });
  };
  const siblingClearedSameDir = (a: AttachState): boolean => {
    const cut = Date.now() - CLEAR_WINDOW_MS;
    const dir = dirname(a.jsonlPath);
    return clearInjects.some((r) => r.at >= cut && r.dir === dir && r.target !== a.target);
  };

  // Post-/clear identification: claude rotates the session IMMEDIATELY on
  // /clear (not on next user input as the original design assumed) and writes
  // the `/clear` command itself as the first non-meta user line of the brand-
  // new jsonl. Match that signature to (a) confirm the file is a /clear-rotated
  // child, (b) avoid mis-migrating onto an unrelated jsonl that some other
  // claude process happened to create on the same cwd in our window.
  const SLASH_CLEAR_USER_RE = /<command-name>\s*\/(?:clear|new)\s*<\/command-name>/;
  const jsonlIsPostClearChild = (path: string): boolean => {
    try {
      const fd = openSync(path, "r");
      const size = statSync(path).size;
      const cap = Math.min(size, 64 * 1024);
      const buf = Buffer.alloc(cap);
      readSync(fd, buf, 0, cap, 0);
      closeSync(fd);
      const text = buf.toString("utf8");
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const j = normalizeForPath(path, JSON.parse(line));
          if (!j || j.type !== "user" || j.isMeta || j.isSidechain) continue;
          const c = j.message?.content;
          // codebuddy writes the caveat + /clear + stdout as sibling plain user
          // messages — skip the noise so the DECIDING line is the first real
          // one, same as Claude's isMeta-filtered stream.
          if (isLocalCommandNoise(c)) continue;
          // First non-meta user line decides: /clear → match; anything else → reject.
          return typeof c === "string" && SLASH_CLEAR_USER_RE.test(c);
        } catch { /* partial line */ }
      }
    } catch { /* unreadable */ }
    return false;
  };

  // First non-meta user-line uuid of a transcript. A freshly resume-forked
  // child (`claude --resume <sid>` interactive) is seeded with a copy of the
  // parent transcript, so it carries a real user line the instant it appears —
  // this distinguishes it from an empty just-touched jsonl. (We can't reuse the
  // /clear signature: a resume fork's first user line is the actual prompt, not
  // `/clear`.) Returns undefined for empty/garbled files.
  const firstUserUuid = (path: string): string | undefined => {
    try {
      const fd = openSync(path, "r");
      const size = statSync(path).size;
      const cap = Math.min(size, 256 * 1024);
      const buf = Buffer.alloc(cap);
      readSync(fd, buf, 0, cap, 0);
      closeSync(fd);
      for (const line of buf.toString("utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const j = normalizeForPath(path, JSON.parse(line));
          if (j?.type === "user" && !j.isMeta && !j.isSidechain && !isLocalCommandNoise(j.message?.content) && typeof j.uuid === "string") return j.uuid;
        } catch { /* partial line */ }
      }
    } catch { /* unreadable */ }
    return undefined;
  };

  // A resume / --fork-session copy is seeded with the origin's history, uuids
  // intact — so "its first user line is ours" is pane-certain evidence that a
  // new jsonl is OUR fork. "Has any user content" is not: a sibling spawned in
  // the same cwd a moment earlier also has some, and its sid isn't claimed yet
  // (attach lands after the spawn) — that is how a respawned .evolve got bound
  // to a haiku sibling's fresh transcript and read empty from then on.
  const forkOf = (origin: string): ((path: string) => boolean) => {
    const seed = firstUserUuid(origin);
    // origin 还没有 user 行 (没说过话就死了 / 刚开的父亲): 没有可比的种子, 退回旧判据。
    return seed === undefined ? (path) => firstUserUuid(path) !== undefined : (path) => firstUserUuid(path) === seed;
  };

  // startOffset semantics differ by caller: /clear passes 0 to replay the
  // freshly-rotated jsonl (only holds the /clear line + new content); resume
  // migration omits it (→ tail from EOF) because the fork file is seeded with
  // the FULL prior transcript and replaying from 0 would re-dump it to WeCom.
  const migrateAttachment = (a: AttachState, newSessionId: string, newJsonlPath: string, startOffset?: number, knownClear = false): void => {
    // Guard: if newSessionId is already bound to a DIFFERENT principal, abort —
    // prevents silent cross-wire (path B: /clear rotation or drift landing on
    // a sibling's live session).
    const incumbent = bySessionId.get(newSessionId);
    if (incumbent && incumbent.target !== a.target) {
      log.warn({ target: a.target, newSessionId, incumbentTarget: incumbent.target }, "migrateAttachment: target sid owned by another principal, aborting migration");
      return;
    }
    const oldSessionId = a.sessionId;
    const oldJsonlPath = a.jsonlPath;
    // 迁移是所有会话轮换的唯一漏斗 (注入的 /clear、TUI 里手打的 /clear、resume fork、
    // worktree drift)。只有目标 jsonl 首条用户行是 /clear 的那种才是真清空 —— fork /
    // drift 上下文是延续的, 画中性的 "switch"。
    const cleared = knownClear || jsonlIsPostClearChild(newJsonlPath);
    markCut(a.target, newSessionId, cleared ? "clear" : "switch");
    if (cleared) contextCut(a.target, "clear");
    a.tail.stop();
    bySessionId.delete(oldSessionId);
    a.sessionId = newSessionId;
    a.jsonlPath = newJsonlPath;
    bySessionId.set(newSessionId, a);
    a.tail = startMirrorTail({
      jsonlPath: newJsonlPath,
      log: log.child({ sub: "tail", sessionId: newSessionId }),
      includeUser: cfg.wrc.mirror.includeUser,
      includeTools: cfg.wrc.mirror.includeTools,
      includeToolResults: cfg.wrc.mirror.includeToolResults,
      toolResultMaxChars: cfg.wrc.mirror.toolResultMaxChars,
      toolUseInlineMaxChars: cfg.wrc.mirror.toolUseInlineMaxChars,
      isOwnInject,
      isOwnAssistantSend,
      onItem: (item) => onItem(a, item),
      onCompact: () => contextCut(a.target, "compact"),
      onStatsLine: (l) => recordStatsLine(newSessionId, a.target, l),
      detailUrlFor,
      sessionId: newSessionId,
      target: a.target,
      startOffset,
      // A migration can cross backends (rare, but the new jsonl is resolved by
      // path, not by CLI) — re-derive the dialect from the destination.
      normalizeLine: backendForPath(newJsonlPath).normalizeTranscriptLine,
    });
    // 会话轮换 = 新 <sid>/subagents/ 目录; 旧 run 的 turn 一并收口。
    startSubagentsFor(a);
    // pane 没换 (轮换只换会话): 窗口名/pid/cliPid 照旧带着, restore 的核对才不会失去凭据。
    const prevAtt = deps.store.get(a.target);
    const rotKeep = prevAtt?.tmuxPane === (a.tmuxPane || undefined);
    deps.store.set(a.target, {
      sessionId: newSessionId,
      jsonlPath: newJsonlPath,
      tmuxSession: a.tmuxSession || undefined,
      tmuxPane: a.tmuxPane || undefined,
      ...(rotKeep && prevAtt?.tmuxWindow ? { tmuxWindow: prevAtt.tmuxWindow } : {}),
      ...(rotKeep && prevAtt?.tmuxPid ? { tmuxPid: prevAtt.tmuxPid } : {}),
      ...(rotKeep && prevAtt?.cliPid ? { cliPid: prevAtt.cliPid } : {}),
      cwd: a.runningCwd || undefined,
      model: a.model || undefined,
      effort: a.effort || undefined,
      pendingCwd: a.pendingCwd || undefined,
      // /clear 刚挂上的那份 (contextCut → armCharter) 跟到新会话的记录上; fork/drift
      // 上下文是延续的, pending 为空, 也就不欠。
      charterOwed: a.charterPending ? true : undefined,
    });
    log.info({ target: a.target, oldSessionId, newSessionId, oldJsonlPath, newJsonlPath, startOffset }, "mirror migrated session");
  };

  // Watch the project dir for a new jsonl (not in `baseline`) that satisfies
  // `isChild`, then re-bind the attachment onto it. Used by both /clear
  // (predicate = first user line is /clear; replay from 0) and dead-pane resume
  // (predicate = file has real user content; tail from EOF — the fork is seeded
  // with full history). `startOffset` flows through to migrateAttachment.
  // `exclusive` (the /clear flavor) refuses to claim on ambiguous evidence —
  // see claimIsAttributable.
  const startMigrationWatcher = (
    a: AttachState,
    baseline: Set<string>,
    isChild: (path: string) => boolean,
    startOffset?: number,
    exclusive?: boolean,
  ): void => {
    if (backendForPath(a.jsonlPath).name === "codex") return;
    if (a.migrationWatcher) a.migrationWatcher.cancel(); // re-armed (e.g. /clear twice, or respawn during a pending watch)
    const projectDir = dirname(a.jsonlPath);
    // baseline is captured by the caller BEFORE inject/respawn runs — claude
    // creates the rotated/forked jsonl while processing it, so a baseline taken
    // here (post-inject) would already include it and migration would never fire.
    const POLL_MS = 500;
    const TIMEOUT_MS = 5 * 60_000; // generous: user may take a while to type
    const t0 = Date.now();
    const sizeOf = (f: string): number => { try { return statSync(f).size; } catch { return 0; } };
    const armedSize = sizeOf(a.jsonlPath); // 现在的 CLI resume 原地续写同一个 jsonl, 超时时靠它长没长区分「没 fork」和「真没动静」
    let stopped = false;
    let timer: NodeJS.Timeout | undefined;

    const tick = (): void => {
      if (stopped) return;
      if (Date.now() - t0 > TIMEOUT_MS) {
        if (!exclusive && sizeOf(a.jsonlPath) > armedSize) log.info({ target: a.target, sessionId: a.sessionId }, "mirror migration: resume 原地续写, 未 fork");
        else log.warn({ target: a.target, sessionId: a.sessionId }, "mirror migration: timeout, giving up");
        a.migrationWatcher = undefined;
        return;
      }
      const current = listJsonls(projectDir);
      // Exclude sids already bound to OTHER targets: when several panes in one
      // cwd fork/spawn concurrently, each
      // watcher sees ALL the new jsonls, not just its own pane's. Without this a
      // resume-fork watcher grabs a sibling's freshly-written transcript (newest
      // + has content) and two tags collapse onto one sessionId. The claimed set
      // pins each watcher off its siblings' sessions.
      const claimed = sidsClaimedByOthers(a.target);
      const candidates: string[] = [];
      for (const name of current) if (!baseline.has(name) && !claimed.has(name.replace(/\.jsonl$/, ""))) candidates.push(name);
      // Pick newest-mtime candidate that has user content. Older candidates
      // without content stay in the running until they accrue — never aborts.
      const ranked = candidates
        .map((n) => ({ n, mtime: (() => { try { return statSync(join(projectDir, n)).mtimeMs; } catch { return 0; } })() }))
        .sort((x, y) => y.mtime - x.mtime);
      const matches = ranked.filter((c) => isChild(join(projectDir, c.n)));
      // A `/clear` rotation is identified only by "first user line is /clear",
      // which every chat's /clear produces — the file carries nothing tying it
      // to a pane. So claim only on unambiguous evidence: exactly one match,
      // and no sibling attachment in this dir cleared inside the same window.
      // Otherwise stand down and let the next inject's text fingerprint decide
      // (see armSilentForkRebind + a.clearRebind) — a wrong pick here would
      // permanently wire this chat onto another chat's pane.
      if (exclusive && matches.length > 0 && (matches.length > 1 || siblingClearedSameDir(a))) {
        log.warn({ target: a.target, candidates: matches.map((c) => c.n) }, "mirror migration: ambiguous /clear rotation, deferring to inject fingerprint");
        timer = setTimeout(tick, POLL_MS);
        return;
      }
      const hit = matches[0];
      if (hit) {
        stopped = true;
        a.migrationWatcher = undefined;
        a.clearRebind = undefined;
        const newSid = hit.n.replace(/\.jsonl$/, "");
        if (newSid !== a.sessionId) migrateAttachment(a, newSid, join(projectDir, hit.n), startOffset);
        return;
      }
      timer = setTimeout(tick, POLL_MS);
    };

    a.migrationWatcher = {
      cancel: () => { stopped = true; if (timer) clearTimeout(timer); },
    };
    log.info({ target: a.target, sessionId: a.sessionId, projectDir, baselineCount: baseline.size }, "mirror migration: watcher armed");
    timer = setTimeout(tick, POLL_MS);
  };

  // A user who runs /clear (or restarts claude) directly in the live TUI forks
  // the pane onto a NEW sid in the SAME project dir — invisible to both watchers
  // above (startMigrationWatcher wants a daemon-injected new file; followPaneDrift
  // wants a cross-dir move). The tail then sits on the dead old jsonl and the "…"
  // bubble never updates. After every inject, if the bound jsonl stays silent
  // while a same-dir sibling swallowed our exact injected text, rebind onto it —
  // replaying from our message so the response is mirrored.
  //
  // The rebind is only safe because the fork lives under THIS chat's own pane.
  // Three guards keep it from mis-migrating across the many sessions that
  // legitimately share one project dir (the classic "串session"):
  //   1. pane liveness — a dead pane means the fork premise is void (the
  //      dead-pane respawn path owns that); never cross-rebind then.
  //   2. pane cwd — the pane must still sit in the bound project dir; if it
  //      drifted elsewhere, followPaneDrift is the right handler.
  //   3. ownership — never adopt a sid another live mirror is already tailing;
  //      a fingerprint hit on a concurrently-busy sibling is a false positive,
  //      not our fork. A genuine TUI fork is a brand-new, unowned session.
  // The fingerprint itself is lengthened (and its min-length raised) so short /
  // common messages can't collide onto a stranger's transcript in the first place.
  //
  // It doubles as the resolver for a `/clear` rotation the dir-scan watcher
  // refused to attribute (a.clearRebind): same mechanism, but the candidate set
  // narrows to transcripts born after the clear, which makes a short
  // fingerprint safe enough to accept.
  const armSilentForkRebind = (a: AttachState, text: string): void => {
    if (backendForPath(a.jsonlPath).name === "codex") return; // SessionStart owns exact pane identity.
    const pendingClear = a.clearRebind;
    if (pendingClear) {
      // Hand over: the fingerprint is pane-certain, the dir-scan is not.
      a.migrationWatcher?.cancel();
      a.migrationWatcher = undefined;
      a.clearRebind = undefined;                    // one-shot — this inject is the evidence
    } else if (a.migrationWatcher) {
      return;                                       // don't race an in-flight watcher
    }
    if (!a.tmuxPane) return;                         // spawn-mode: no pane to fork under
    const stripped = text.replace(/\s+/gu, "");
    if (stripped.length < (pendingClear ? 4 : 16)) return; // too short to fingerprint safely
    const fp = stripped.slice(0, 120);              // long contiguous run → collision-resistant
    const dir = dirname(a.jsonlPath);
    const boundPath = a.jsonlPath;
    let baseSize = 0; try { baseSize = statSync(boundPath).size; } catch { /* fresh */ }
    const POLL_MS = 700;
    const TIMEOUT_MS = 25_000;
    const t0 = Date.now();
    let stopped = false;
    let timer: NodeJS.Timeout | undefined;
    const reschedule = (): void => { timer = setTimeout(() => void tick(), POLL_MS); };
    const tick = async (): Promise<void> => {
      if (stopped) return;
      if (Date.now() - t0 > TIMEOUT_MS) { a.migrationWatcher = undefined; return; }
      // Bound jsonl grew → our message landed in the right session; nothing to do.
      try { if (statSync(boundPath).size > baseSize) { a.migrationWatcher = undefined; return; } } catch { /* */ }
      // Guard 1+2: pane must be alive AND still in the bound project dir. One
      // display-message gives both — it fails on a dead pane, and its cwd tells
      // us whether the pane still belongs here.
      const r = await runTmux(["display-message", "-p", "-t", a.tmuxPane, "#{pane_current_path}"]);
      if (stopped) return;
      const paneCwd = r.code === 0 ? r.stdout.trim() : "";
      if (!paneCwd) { a.migrationWatcher = undefined; return; } // pane gone → dead-pane path owns it
      const paneDir = projectDirFor(boundPath, expandHome(paneCwd));
      if (paneDir !== dir) { reschedule(); return; }            // pane drifted → followPaneDrift owns it
      let names: string[] = [];
      try { names = readdirSync(dir).filter((n) => n.endsWith(".jsonl")); } catch { /* */ }
      const boundName = boundPath.slice(dir.length + 1);
      const ranked = names
        .filter((n) => n !== boundName)
        // Post-/clear: only transcripts that didn't exist before the rotation
        // can be ours, which is what licenses the shorter fingerprint above.
        .filter((n) => !pendingClear || !pendingClear.baseline.has(n))
        // 别人的 (含还在出生、没 attach 的新会话与分叉 —— 分叉文件带着父亲注进去的原话,
        // 指纹会撞上) 不认。
        .filter((n) => !sidsClaimedByOthers(a.target).has(n.replace(/\.jsonl$/, "")))
        .map((n) => ({ n, m: (() => { try { return statSync(join(dir, n)).mtimeMs; } catch { return 0; } })() }))
        .sort((x, y) => y.m - x.m);
      for (const c of ranked) {
        const off = findInjectOffset(join(dir, c.n), fp);
        if (off === undefined) continue;
        const newSid = c.n.replace(/\.jsonl$/, "");
        // Guard 3: a sid another live mirror already tails is that chat's
        // session, not our fork — a fingerprint false positive. Skip it and
        // keep scanning; a real fork is unowned.
        const owner = bySessionId.get(newSid);
        if (owner && owner !== a) {
          log.warn({ target: a.target, newSid, ownerTarget: owner.target }, "mirror: skip fork rebind — session owned by another mirror (fingerprint false positive)");
          continue;
        }
        stopped = true;
        a.migrationWatcher = undefined;
        if (newSid !== a.sessionId) {
          log.info({ target: a.target, oldSid: a.sessionId, newSid, off }, "mirror: silent same-dir fork, rebinding onto forked session");
          migrateAttachment(a, newSid, join(dir, c.n), off);
        }
        return;
      }
      reschedule();
    };
    a.migrationWatcher = { cancel: () => { stopped = true; if (timer) clearTimeout(timer); } };
    reschedule();
  };

  // ── Worktree / session drift follow ─────────────────────────────────
  // An inject isn't the only way the live session under a pane changes:
  // entering OR selecting a git worktree makes Claude Code switch the pane to a
  // DIFFERENT sessionId in a sibling project dir (the worktree cwd encodes to
  // its own dir). That's neither a same-sid rename (findJsonlBySid follows those
  // with a continuous offset) nor an inject-triggered rotation (startMigration-
  // Watcher catches those) — the old jsonl just goes quiet and the mirror tails
  // a dead file. Poll each attached pane's real cwd; when it points at a
  // different project dir whose live session has a different sid, migrate onto
  // it. Tail from EOF (undefined startOffset): the worktree session already
  // carries full history we don't want to re-dump to WeCom.
  //
  // 同目录的轮换 (人在 TUI 里敲 `/clear`、或 CLI 自己换了会话) 走下面同一张表的 sameDir
  // 分支 —— 目录没变, 但「旧 jsonl 从此没人写」的后果一模一样, 而它比 worktree 常见得多
  // (人就在 pane 里敲命令)。
  let paneDriftTicking = false;
  const followPaneDrift = async (): Promise<void> => {
    if (paneDriftTicking) return; // skip overlapping ticks (tmux call is async)
    paneDriftTicking = true;
    try {
      const attachments = Array.from(byTarget.values()).filter((a) => a.tmuxPane);
      if (attachments.length === 0) return;
      const r = await runTmux(["list-panes", "-a", "-F", "#{pane_id}\t#{pane_current_path}"]);
      if (r.code !== 0) return;
      const paneCwd = new Map<string, string>();
      for (const line of r.stdout.split("\n")) {
        const tab = line.indexOf("\t");
        if (tab !== -1) paneCwd.set(line.slice(0, tab).trim(), line.slice(tab + 1).trim());
      }
      for (const a of attachments) {
        if (a.migrationWatcher) continue;                    // inject-driven migration in flight
        if (a.liveStream && !a.liveStream.closed) continue;  // mid typewriter — don't yank the tail
        const cwd = paneCwd.get(a.tmuxPane);
        if (!cwd) continue;                                   // pane gone
        if (backendForPath(a.jsonlPath).name === "codex") {
          const registered = codexSessionForPane(a.tmuxPane);
          if (registered && registered.cwd === expandHome(cwd) && registered.sessionId !== a.sessionId && !sidsClaimedByOthers(a.target).has(registered.sessionId)) {
            a.runningCwd = registered.cwd;
            migrateAttachment(a, registered.sessionId, registered.jsonlPath);
          }
          continue;
        }
        const paneDir = projectDirFor(a.jsonlPath, expandHome(cwd));
        const sameDir = backendForPath(a.jsonlPath).name === "codex" ? expandHome(cwd) === a.runningCwd : paneDir === dirname(a.jsonlPath);
        if (sameDir) {
          // 同一个项目目录里的会话轮换: 人在 TUI 里直接敲了 `/clear` (或 CLI 自己换了会话)。
          // 目录没变, 下面那条按目录判的漂移看不见它, 结果一样是「旧 jsonl 再没人写, 气泡
          // 永远停在最后一格」, 而每次 reload 的 boot 恢复都会把这份死绑定再恢复一遍。
          //   判据只认**注册表按 pane 报的会话** —— 只有写 `tmux` 字段的后端有这条路。
          // codebuddy 没有: 它的注册行里 sessionId 是续接链的根, 换过 sid 后不更新 (实测
          // pid 84679 报 3d51b76b 而进程实际在写 01a13ae5), 沿进程树只能认出「有活的 CLI」
          // 而不是「哪份转录」; 而「目录里最新的是谁」在共用 cwd 下会把别人的转录认到自己
          // 身上。两条都不能用, 所以这里对 codebuddy 什么都不做 —— 认不出就不动。
          const liveOnPane = sessionOnPane(backendForPath(a.jsonlPath).homeDir, a.tmuxPane);
          if (!liveOnPane || liveOnPane.sessionId === a.sessionId || sidsClaimedByOthers(a.target).has(liveOnPane.sessionId)) continue;
          // 从 EOF 起读 (不给 startOffset): 轮换之后新文件已经自己长了一段 (轮换那一刻到这一
          // tick 之间人敲进去的话), 从 0 重读等于把整段会话倒进聊天窗口。补不上接缝,
          // 但从此往后是通的 —— 比一直不通强。
          log.info({ target: a.target, pane: a.tmuxPane, from: a.sessionId, to: liveOnPane.sessionId }, "mirror: pane 里的会话轮换 (同目录), 跟随它");
          migrateAttachment(a, liveOnPane.sessionId, join(dirname(a.jsonlPath), `${liveOnPane.sessionId}.jsonl`));
          continue;
        }
        const live = liveSessionForCwd(cwd, backendForPath(a.jsonlPath), sidsClaimedByOthers(a.target));
        if (!live || live.sessionId === a.sessionId) continue; // empty dir, or same-sid rename (tail follows it)
        a.runningCwd = expandHome(cwd);                        // migrateAttachment persists this to store
        log.info({ target: a.target, pane: a.tmuxPane, fromDir: dirname(a.jsonlPath), toDir: paneDir, oldSid: a.sessionId, newSid: live.sessionId }, "mirror: pane drifted (worktree), following live session");
        migrateAttachment(a, live.sessionId, live.jsonlPath);
      }
    } catch (e) {
      log.warn({ err: (e as Error).message }, "pane-drift follow tick failed");
    } finally {
      paneDriftTicking = false;
    }
  };
  const paneDriftTimer = setInterval(() => void followPaneDrift(), 3000);

  // ── Cwd lifecycle ───────────────────────────────────────────────────
  // Per-chat project path. Stored on the attachment (live) and persisted to
  // mirror-attachments.json so /pwd survives reload. `pendingCwd` is the
  // user-requested next cwd — applied only on /new (or /clear when it differs
  // from the running cwd). Decoupling means /pwd can show truth even after
  // the AI sets a new path but the user hasn't /new'd yet.
  const expandedDefaultCwd = expandHome(cfg.wrc.cwd);

  // `header` folds the caller's ack ("created") into this same bubble — /new
  // must land as exactly ONE WeCom message, not card + separate reply.
  // 会话边界回执一律不携带 cwd 信息 (📂 项目行 / 下次切换), 需要时 `/pwd` 可查。
  const pushProjectInfo = (target: string, header?: string): void => {
    if (!header) return;
    const md = header;
    const a = byTarget.get(target);
    if (a) {
      sendStandalone(a, md);
      return;
    }
    // No attachment (rare — newSession always re-attaches before pushing).
    // Send via plain sendMessage so the user still gets the info.
    void sendMd(roomOfPrincipal(target), withTagHeader(target, md))
      .then((r) => { if (!r.ok) log.warn({ err: r.reason, target }, "pushProjectInfo (no attach) failed"); });
  };

  // Cwd is CHAT-SCOPED, not session-scoped: all sessions in the same chat
  // (default + any `#tag` siblings) share one cwd/pendingCwd, tracked on the
  // BASE principal's byTarget/store record. Tagged sessions still have their
  // own `runningCwd` (the tmux pane's actual working dir at spawn time), but
  // cwd fallbacks and `set_workspace` pendingCwd writes always resolve against the base.
  const chatCwdFallback = (target: string): { pending: string; running: string } => {
    const base = baseOfKey(target);
    const baseA = byTarget.get(base);
    const baseRec = deps.store.get(base);
    return {
      pending: (baseA?.pendingCwd?.trim()) || (baseRec?.pendingCwd?.trim()) || "",
      running: (baseA?.runningCwd?.trim()) || (baseRec?.cwd?.trim()) || "",
    };
  };

  // /new path: kill the old pane (so we don't leak orphan tmux windows) and
  // spawn a fresh claude in pendingCwd ?? runningCwd ?? default. Returns the
  // new sessionId/cwd so callers can render the user-facing reply.
  // 新 pane 落地后的钩子 —— pane 上限在这里数 (由 index.ts 装上; 没装 = 不数)。
  let afterSpawn: () => void = () => {};
  const onSpawn = (fn: () => void): void => { afterSpawn = fn; };
  let afterCut: (target: string, cut: "clear" | "compact") => void = () => {};
  const onContextCut = (fn: (target: string, cut: "clear" | "compact") => void): void => { afterCut = fn; };
  const contextCut = (target: string, cut: "clear" | "compact"): void => {
    log.info({ target, cut }, "context cut");
    try { afterCut(target, cut); } catch (e) { log.warn({ target, cut, err: (e as Error).message }, "onContextCut hook threw"); }
  };
  /** 这一条注入该带的前置宪章: 挂了 charterPending 且不是斜杠命令才有 —— preamble
   *  会把命令顶得不再是命令, 宪章留到下一条非命令消息。 */
  const charterPrefixOf = (a: AttachState, text: string): string =>
    a.charterPending?.trim() && !text.trimStart().startsWith("/") ? charterPreamble(a.charterPending) : "";
  /** 宪章 pending 的内存态写同步到绑定记录: reload 之后内存没了, 磁盘上的
   *  `charterOwed` 是 attach 重新武装它的唯一凭据。记录已被别的会话接管时不写 ——
   *  那是别人的账。 */
  const persistCharterOwed = (a: AttachState, owed: boolean): void => {
    const rec = deps.store.get(a.target);
    if (!rec || rec.sessionId !== a.sessionId) return;
    if (Boolean(rec.charterOwed) === owed) return;
    deps.store.set(a.target, { ...rec, charterOwed: owed || undefined });
  };
  /** --resume 重生后宪章该不该重挂: 已欠着就照挂; 否则上下文里已有 (最近切断之后) 就不挂。 */
  const charterOwedOnResume = (a: AttachState, charter: string | undefined): string | undefined =>
    a.charterPending?.trim() || deps.store.get(a.target)?.charterOwed || charterInContext({ cli: backendForPath(a.jsonlPath).name, jsonlPath: a.jsonlPath }) !== true
      ? charter
      : undefined;

  /** 挂/清这个 pane 的宪章 (内存 + 落盘): 除 attach 自己那次 (它紧接着整份重写记录,
   *  一并带上 charterOwed) 之外, 所有 `charterPending = …` 都走它 —— 否则 reload
   *  恢复出来的绑定分不清「欠着」与「已送达」。 */
  const setCharterPending = (a: AttachState, charter?: string): void => {
    a.charterPending = charter?.trim() || undefined;
    persistCharterOwed(a, Boolean(a.charterPending));
  };
  /** 把宪章挂到 target 的首条注入上 (见 AttachState.charterPending)。给了 `charter`
   *  就用它, 没给现渲染。codex 免: developer_instructions 已带, 不必重复。 */
  const armCharter = (target: string, charter?: string): boolean => {
    const a = byTarget.get(target);
    if (!a) return false;
    const cli = backendForPath(a.jsonlPath).name;
    const text = (charter ?? charterFor(target, { cwd: a.runningCwd, cli }) ?? "").trim();
    setCharterPending(a, cli === "codex" ? undefined : text);
    return true;
  };

  /** 死 pane 重生: 管家重新取 router 档位, 普通 wizard 沿用绑定模型。 */
  const respawnSpec = (a: { target: string; jsonlPath: string; model?: string; effort?: string }): { model?: string; effort?: Effort } => {
    return resumedStewardSpec(cfg, a.target, backendForPath(a.jsonlPath).name, a);
  };

  const newSessionOnce = async (
    target: string,
    windowName?: string,
    opts?: {
      model?: string;
      /** Omitted = carry this wizard's recorded effort (a `/new` keeps it). */
      effort?: Effort;
      cwd?: string;
      silent?: boolean;
      systemPrompt?: string;
      /** Retain the current pane until the replacement is attached successfully. */
      preservePrevious?: boolean;
      /** Stable session identity for a durable replacement transaction. */
      sessionId?: string;
      handoffId?: string;
      /** Withdraw agent-created births before replacing or binding a pane. */
      guard?: () => boolean;
    },
  ): Promise<{ ok: boolean; reason?: string; sessionId?: string; cwd?: string; info?: string; model?: string; modelWarning?: string; effort?: Effort }> => {
    if (opts?.guard && !opts.guard()) return { ok: false, reason: "spawn guard withdrew permission" };
    const prev = byTarget.get(target);
    // Resolution precedence (all chat-scoped except the running-cwd fallback):
    //   base.pending > caller.pending > target.running > base.running > default
    // A fresh tagged session inherits the chat's current cwd; re-`/new`ing a
    // live tagged session keeps its pane cwd unless the base session queued a
    // cwd switch. This keeps siblings aligned by default without forcibly clobbering
    // an already-spawned tagged pane on every base-cwd change.
    const chat = chatCwdFallback(target);
    const rec = !prev ? deps.store.get(target) : undefined;
    // An explicit caller cwd outranks every chat-scoped fallback.
    // When no base session exists (tagged-only chats), setPendingCwd writes to
    // the caller's own record — include it here so the switch isn't lost.
    const eff =
      (opts?.cwd?.trim() ? expandHome(opts.cwd.trim()) : "") ||
      chat.pending ||
      (prev?.pendingCwd?.trim()) ||
      (prev?.runningCwd?.trim()) ||
      (rec?.cwd?.trim()) ||
      // 身份有工作区 (引导建的管家、它在别的群的化身) 而这个 target 还没起过会话: 落在身份的
      // 工作区, 不落聊天兜底 / 全局默认。排在 running 之后: 已在跑的会话 (含 set_workspace
      // 换过目录的) 重开仍跟自己的 cwd 走。
      (deps.identityWorkspace?.(target)?.trim() ? expandHome(deps.identityWorkspace(target).trim()) : "") ||
      chat.running ||
      expandedDefaultCwd;
    // Fresh panes always use the configured backend, regardless of old bindings
    // or per-call / tier CLI values. Keep the old path only for model/effort reset.
    const boundPath = prev?.jsonlPath ?? rec?.jsonlPath;
    const base = baseOfKey(target);
    const effCli = resolveCliBackend(cfg.wrc).name;
    // 管家 (群的默认会话) 固定按 models.router 起, 压过显式模型及绑定里记下的 effort;
    // `/new`、换目录、交接重开都是让改过的档位生效的那一下。
    // 已在跑的管家不动 (换模型会让缓存整份重读); 死 pane 重生见 respawnSpec。
    const backendChanged = Boolean(boundPath && effCli && backendForPath(expandHome(boundPath)).name !== effCli);
    const { model: effModel, effort: effEffort } = newStewardSpec(cfg, target, effCli, opts,
      backendChanged ? undefined : prev?.effort ?? deps.store.get(target)?.effort);
    if (prev?.tmuxPane && !opts?.preservePrevious) {
      // Best-effort kill; ignore errors (pane may already be dead).
      void runTmux(["kill-pane", "-t", prev.tmuxPane]);
    }
    if (prev && !opts?.preservePrevious) detach(prev, "/new respawn");
    respawnBreaker.reset(target); // 人主动 /new = 重新计数
    // sid 由这里先定, 出生到 attach 之间挂在 inFlightSids 上 (见那里)。
    const freshSid = opts?.sessionId ?? randomUUID();
    inFlightSids.add(freshSid);
    // 宪章只用来落盘 (spawn 侧 charters/<sid>.md) 与 codex 的 developer_instructions;
    // claude/codebuddy 的身份改由首条注入带 (下面挂到新附着上)。
    const charter = opts?.systemPrompt ?? charterFor(target, { cwd: eff, cli: effCli });
    const r = await spawnTmuxClaude({
      cfg,
      log: log.child({ sub: "new-session", target }),
      sessionId: freshSid,
      handoffId: opts?.handoffId,
      windowName: windowLabel(target, windowName),
      cwdOverride: eff,
      cli: effCli,
      model: effModel,
      effort: effEffort,
      systemPrompt: charter,
    }).catch((e: unknown) => { inFlightSids.delete(freshSid); throw e; });
    if (!r.ok) { inFlightSids.delete(freshSid); return { ok: false, reason: r.reason }; }
    if (opts?.guard && !opts.guard()) {
      inFlightSids.delete(freshSid);
      if (r.tmuxPane) await runTmux(["kill-pane", "-t", r.tmuxPane]);
      return { ok: false, reason: "spawn completed after permission withdrawal; binding withheld" };
    }
    const att = attach({
      sessionId: r.sessionId!,
      jsonlPath: r.jsonlPath!,
      target,
      tmuxPane: r.tmuxPane,
      tmuxSession: r.tmuxSession,
      cwd: r.cwd,
      // Explicit "" clears any carried-over pending — it has just been applied.
      pendingCwd: "",
      // Likewise explicit: `/new` starts a NEW session, so an unnamed model
      // means this CLI's default, not the dead pane's model. Store what
      // spawnTmuxClaude actually confirmed via `/model` (r.model), not the
      // raw request — a later respawn's fast path then matches on try one.
      model: r.model ?? effModel ?? "",
      effort: r.effort ?? "",
    });
    inFlightSids.delete(freshSid);
    if (!att.ok) return { ok: false, reason: att.reason };
    // 首条注入吃冷时序(injectText 走 /mirror/spawn 时已经硬编码 freshSpawn:true,
    // dispatch 这条隐式建会话的路径此前漏了)。
    const spawned = byTarget.get(target);
    if (spawned) {
      spawned.justSpawned = true;
      spawned.muteUntilInject = true;
      // 全新的会话 = 一份它还没读过的宪章; codex 的已在 developer_instructions。
      setCharterPending(spawned, effCli === "codex" ? undefined : charter);
      // 只有换过 pane 才是断点 —— 首次建会话时 prev 为空, 那不是"不连续", 是开局。
      if (prev) markCut(target, spawned.sessionId, "new");
    }
    noticeExternalImports(spawned, target, r.blocked);
    // Clear the chat's pendingCwd on the BASE record too — the queued switch
    // has just been consumed by this respawn. Without this, a subsequent /new
    // #other would re-apply the same cd and diverge from user intent.
    if (base !== target) {
      const baseA = byTarget.get(base);
      if (baseA?.pendingCwd) {
        baseA.pendingCwd = "";
        deps.store.set(base, {
          sessionId: baseA.sessionId,
          jsonlPath: baseA.jsonlPath,
          tmuxSession: baseA.tmuxSession || undefined,
          tmuxPane: baseA.tmuxPane || undefined,
          cwd: baseA.runningCwd || undefined,
          model: baseA.model || undefined,
          effort: baseA.effort || undefined,
          cwdConfirmed: deps.store.get(base)?.cwdConfirmed,
          charterOwed: deps.store.get(base)?.charterOwed,
          pendingCwd: undefined,
        });
      } else {
        const baseRec = deps.store.get(base);
        if (baseRec?.pendingCwd) deps.store.set(base, { ...baseRec, pendingCwd: undefined });
      }
    }
    if (!opts?.silent) pushProjectInfo(target, createdAck(target));
    afterSpawn();
    return { ok: true, sessionId: r.sessionId, cwd: r.cwd, model: r.model, modelWarning: r.modelWarning, effort: r.effort };
  };
  /** 整段出生都记在 birthInFlight 上: 期间没有绑定, 但这不等于 gone (见那里的注释)。 */
  const newSession: typeof newSessionOnce = async (target, windowName, opts) => {
    beginBirth(target);
    try { return await newSessionOnce(target, windowName, opts); } finally { endBirth(target); }
  };

  // ── Clone ───────────────────────────────────────────────────────────
  // 分身 = `--resume <父 sid> --fork-session` 起的新 pane: CLI 把父亲的 transcript
  // 复制成一份新的再继续写, 于是子进程开局就带着父亲此刻读过的一切 (规范、目录、
  // 刚啃完的那份文档), 而父亲毫发无损。这正是「先把公共材料载进一个基座, 再从它
  // 身上分出 N 个干活的」所需要的语义: 材料只读一遍, 却进了 N 份上下文。
  //
  // 两件事非做不可:
  //   `--fork-session` —— 少了它, 这个 pane 会**续写父亲的 jsonl**。两个 pane 写
  //     同一个 transcript, 两个 target 指向同一个 sid, 群与群从此串线且无法回滚。
  //   先说话再 attach —— 分叉文件不是开机就有的, CLI 在收到第一条消息那一刻才写。
  //     所以 spawn 之后先注入开场白, 等分叉出现拿到它自己的 sid, 再 attach。等不到
  //     就把 pane 一起收掉: 那时唯一已知的 sid 是父亲的, 认下去就是上面那种串线
  //     (attach 也会正当地拒绝), 一个干净的失败远比一条错绑好收拾。
  const FORK_POLL_MS = 400;
  const FORK_WAIT_MS = 45_000;
  // 认下的分叉文件同样记进 inFlightSids: 同一个父亲并发克隆出几个分身时, 每个分叉的首行
  // 都与父亲相同, 不预留的话两个 awaitFork 会认下同一个文件。
  const awaitFork = async (
    projectDir: string,
    baseline: Set<string>,
    claimed: Set<string>,
    origin: string,
    probe: { homeDir: string; pane: string; parentSid: string },
  ): Promise<{ sessionId: string; jsonlPath: string } | undefined> => {
    const ours = forkOf(origin);
    const take = (sessionId: string, jsonlPath: string) => (inFlightSids.add(sessionId), { sessionId, jsonlPath });
    const start = Date.now();
    const deadline = start + FORK_WAIT_MS;
    while (Date.now() < deadline) {
      // 首选会话注册表: 它按 pane 报这个进程此刻的 sid —— 并发分叉时唯一不靠猜的来源。
      const live = probe.pane ? sessionOnPane(probe.homeDir, probe.pane) : undefined;
      if (live && live.sessionId !== probe.parentSid && !claimed.has(live.sessionId)) {
        const path = join(projectDir, `${live.sessionId}.jsonl`);
        if (existsSync(path) && ours(path)) return take(live.sessionId, path);
      }
      const born = [...listJsonls(projectDir)]
        .filter((n) => !baseline.has(n) && !claimed.has(n.replace(/\.jsonl$/, "")) && !inFlightSids.has(n.replace(/\.jsonl$/, "")))
        .map((n) => ({ n, path: join(projectDir, n) }))
        // 种子化的 fork 一落地就带着父亲的 user 行 —— 空文件 (刚 touch 出来的)
        // 还不能认, 认早了 tail 会从一个还没写完的复制过程中间开始读; 别的 pane
        // 同时新开的会话也有 user 行, 只认首行 uuid 与父亲相同的那个。
        .filter((c) => ours(c.path))
        .sort((x, y) => mtimeOf(y.path) - mtimeOf(x.path));
      // 注册表报不出 (没有注册表的后端 / 这个 pane 没登记 / 一阵子了还报着父亲的 sid)
      // 才按「新出现、首行同父」去猜, 认下即预留。
      const guess = !hasRegistry(probe.homeDir) || !live || Date.now() - start > FORK_WAIT_MS / 3;
      const hit = guess ? born[0] : undefined;
      if (hit) return take(hit.n.replace(/\.jsonl$/, ""), hit.path);
      await sleep(FORK_POLL_MS);
    }
    return undefined;
  };

  const cloneSessionOnce = async (args: {
    parent: string;
    target: string;
    windowName?: string;
    cli?: CliBackendName;
    /** 省略 = 跟被克隆者跑同一个模型、同一档 effort (空白分身则是 CLI 默认)。 */
    model?: string;
    effort?: Effort;
    cwd?: string;
    systemPrompt?: string;
    /** false = 空白分身 (只继承身份, 不继承上下文)。 */
    inherit?: boolean;
    /** 分身的第一句话。继承路径上它是**必需**的 (分叉文件要靠它才生成), 省略则用
     *  一句自我介绍兜底; 空白路径上它只是普通的首条消息。 */
    bootstrap?: string;
    /** 开场白其实是一件派下来的活时, 它的出处与原话 (不带信封) —— 同 injectText 的 from:
     *  第一轮记成「谁派的、哪件活、哪张工单」, rolepage 的工单窗口与回执跳转靠它。 */
    bootstrapFrom?: { from: TurnFrom; query: string };
    guard?: DispatchGuard;
  }): Promise<{ ok: boolean; reason?: string; sessionId?: string; cwd?: string; inherited: boolean; model?: string; modelWarning?: string; effort?: Effort }> => {
    if (args.guard && !args.guard("paste")) return { ok: false, reason: "spawn guard withdrew permission", inherited: false };
    const p = byTarget.get(args.parent) ?? (await restoreFromStore(args.parent, undefined, () => !args.guard || args.guard()));
    // 继承上下文要求父亲有一个活着的 transcript, 且分身必须待在同一个项目目录 ——
    // `--resume` 是按项目目录寻址 session 的。调用方点名换目录 = 明确放弃继承。
    const sameCwd = !args.cwd?.trim() || expandHome(args.cwd.trim()) === (p?.runningCwd ?? "");
    const canInherit = args.inherit !== false && !!p?.sessionId && !!p.jsonlPath && existsSync(p.jsonlPath) && sameCwd;
    if (!canInherit) {
      const r = await newSession(args.target, args.windowName, {
        model: args.model, effort: args.effort, cwd: args.cwd, systemPrompt: args.systemPrompt, silent: true, guard: args.guard ? () => args.guard!("paste") : undefined,
      });
      return { ...r, inherited: false };
    }
    const parent = p!;
    const projectDir = dirname(parent.jsonlPath);
    const baseline = listJsonls(projectDir);
    const lg = log.child({ sub: "clone", target: args.target });
    // 分身默认跑被克隆者此刻真在跑的那个: 记下的模型, 没记 (CLI 默认) 就取它 transcript 里的 id。
    const parentCli = backendForPath(parent.jsonlPath).name;
    const model = args.model?.trim() || parent.model || lastModel(parent.jsonlPath);
    const effort = args.effort ?? parseEffort(parent.effort);
    if (args.guard && !args.guard("paste")) return { ok: false, reason: "spawn guard withdrew permission", inherited: false };
    const r = await spawnTmuxClaude({
      cfg,
      log: lg,
      resumeSessionId: parent.sessionId,
      forkSession: true,
      windowName: windowLabel(args.target, args.windowName),
      cwdOverride: parent.runningCwd,
      cli: parentCli,
      model,
      effort,
      systemPrompt: args.systemPrompt,
    });
    if (!r.ok) return { ok: false, reason: r.reason, inherited: false };
    // 开场白 + 等分叉期间 pane 活着却没绑定: 挂上 spawningPanes, 别被孤儿清扫当尸体收掉。
    const pane = r.tmuxPane ?? "";
    spawningPanes.add(pane);
    let att: ReturnType<typeof attach>;
    let fork: { sessionId: string; jsonlPath: string };
    try {
      // 分叉文件不是开机就有的: CLI 在这个 pane **收到第一条消息**的那一刻才把父亲的
      // transcript 复制成新文件。所以必须先说一句话, 分身才会有自己的 sid —— 这句话
      // 顺便就是它的开场白 (「你是谁、继承了什么、准备接什么」)。
      const hello = args.bootstrap?.trim()
        || "（wezard 分身初始化）用一句话说明: 你是谁、从谁那里继承了哪些上下文、准备接什么活。不要复述这条指令。";
      // 子宪章随开场白一起进 pane (此刻还没有附着, 不走 charterPending): 分叉继承了
      // 父亲转录里父亲的 preamble, 子宪章必须声明取代那份继承来的身份。codex 例外 ——
      // 它的宪章仍在 developer_instructions 里。
      const pre = parentCli !== "codex" && args.systemPrompt?.trim() ? charterPreamble(args.systemPrompt) : "";
      rememberInject(hello);
      const boot = await inject({
        text: pre + hello, images: [], cfg, log: lg,
        sessionId: parentCli === "codex" ? r.sessionId! : parent.sessionId, jsonlPath: parentCli === "codex" ? r.jsonlPath! : parent.jsonlPath,
        tmuxTarget: r.tmuxPane, freshSpawn: true, guard: args.guard,
      });
      if (!boot.ok) {
        await runTmux(["kill-pane", "-t", r.tmuxPane ?? ""]);
        return { ok: false, reason: `分身开场白注入失败: ${boot.reason ?? "unknown"}`, inherited: false };
      }
      const forked = parentCli === "codex" ? { sessionId: r.sessionId!, jsonlPath: r.jsonlPath! } : await awaitFork(projectDir, baseline, sidsClaimedByOthers(args.target), parent.jsonlPath, {
        homeDir: backendForPath(parent.jsonlPath).homeDir, pane: r.tmuxPane ?? "", parentSid: parent.sessionId,
      });
      // 等不到分叉就必须收手: 此刻唯一已知的 sid 是父亲的, 认下去两个 target 会指向
      // 同一个会话 (attach 也会正当地拒绝)。留一个孤儿 pane 比留一条错绑更好收拾 ——
      // 所以连 pane 一起杀掉, 调用方拿到的是一个干净的失败。
      if (!forked) {
        await runTmux(["kill-pane", "-t", r.tmuxPane ?? ""]);
        return { ok: false, reason: "分身没能在超时内分叉出自己的会话 (CLI 可能不支持 --fork-session)", inherited: false };
      }
      fork = forked;
      if (args.guard && !args.guard("submit")) {
        inFlightSids.delete(fork.sessionId);
        // The bootstrap may already have executed; withhold binding, report the
        // unconfirmed birth to its caller instead of claiming cancellation success.
        return { ok: false, reason: "fork executed after permission withdrawal; reconcile pane manually", inherited: false };
      }
      att = attach({
        sessionId: fork.sessionId,
        jsonlPath: fork.jsonlPath,
        target: args.target,
        tmuxPane: r.tmuxPane,
        tmuxSession: r.tmuxSession,
        cwd: r.cwd,
        pendingCwd: "",
        model: r.model ?? model,
        effort: r.effort ?? "",
      });
      // 绑上 (或没绑上) 之后预留就没用了: 绑上的 sid 由 sidsClaimedByOthers 挡住别人。
      inFlightSids.delete(fork.sessionId);
    } finally {
      spawningPanes.delete(pane);
    }
    if (!att.ok) return { ok: false, reason: att.reason, inherited: false };
    const spawned = byTarget.get(args.target);
    if (spawned) {
      // muteUntilInject 是给"全新 pane 的 greeting 噪音"准备的; 分身的开场白是正经
      // 内容 (rolepage 上它的第一轮), 所以这里不静音 —— 进不进群由下面的频道印章定。
      spawned.justSpawned = true;
      // 开场白早在 attach 之前就落进分叉文件了 (tail 从 EOF 起, 读不到那一行): 第一轮懒建时
      // 才认得出它是谁派的活。印章赶在 tail 第一次 drain 之前盖上。
      if (args.bootstrapFrom) {
        spawned.pendingFrom = { from: args.bootstrapFrom.from, at: Date.now() };
        spawned.pendingBriefQuery = args.bootstrapFrom.query;
      }
      // 开场白不是谁在群里问的: 带活的是私聊派活, 不带的是守护进程让它自报家门 —— 都只进 rolepage。
      spawned.pendingChannel = { channel: "", at: Date.now() };
    }
    noticeExternalImports(spawned, args.target, r.blocked);
    lg.info({ parent: args.parent, sessionId: fork.sessionId }, "clone: forked");
    afterSpawn();
    return { ok: true, sessionId: fork.sessionId, cwd: r.cwd, inherited: true, model: r.model, modelWarning: r.modelWarning, effort: r.effort };
  };
  /** 分叉到 attach 之间同样是出生窗口 (store 里还没有这个 target 的绑定)。 */
  const cloneSession: typeof cloneSessionOnce = async (args) => {
    beginBirth(args.target);
    try { return await cloneSessionOnce(args); } finally { endBirth(args.target); }
  };

  /** 一个会话此刻的硬事实 —— whoami / 交接判断要用的那几个数。 */
  const sessionInfo = (target: string): { sessionId: string; jsonlPath: string; cwd: string; cli: CliBackendName; model: string; effort: string; tmuxPane: string; contextTokens: number } | undefined => {
    const a = byTarget.get(target);
    const rec = a ? undefined : deps.store.get(target);
    const sessionId = a?.sessionId ?? rec?.sessionId ?? "";
    const jsonlPath = a?.jsonlPath ?? (rec?.jsonlPath ? expandHome(rec.jsonlPath) : "");
    if (!sessionId || !jsonlPath) return undefined;
    return {
      sessionId,
      jsonlPath,
      cwd: a?.runningCwd || rec?.cwd || "",
      cli: backendForPath(jsonlPath).name,
      model: a?.model || rec?.model || "",
      effort: a?.effort || rec?.effort || "",
      tmuxPane: a?.tmuxPane ?? rec?.tmuxPane ?? "",
      // 惰性: 读 transcript 尾巴 (64K 起, 最多 2MB), 只要 pane / sid 的调用方 (调度器每秒逐行问) 不该替它付。
      get contextTokens() { return lastContextTokens(jsonlPath); },
    };
  };

  const getCwd = (target: string): { runningCwd: string; pendingCwd: string; defaultCwd: string } => {
    // pendingCwd is chat-scoped — a `set_workspace` from any sibling session
    // queues the switch for the whole chat. runningCwd stays per-session (each
    // pane has its own spawn dir).
    const chat = chatCwdFallback(target);
    const pending = chat.pending;
    const a = byTarget.get(target);
    if (a) return { runningCwd: a.runningCwd || expandedDefaultCwd, pendingCwd: pending, defaultCwd: expandedDefaultCwd };
    const rec = deps.store.get(target);
    if (rec) return { runningCwd: rec.cwd?.trim() || expandedDefaultCwd, pendingCwd: pending, defaultCwd: expandedDefaultCwd };
    return { runningCwd: chat.running || expandedDefaultCwd, pendingCwd: pending, defaultCwd: expandedDefaultCwd };
  };

  /** getCwd 的事实部分 (不掺默认目录): 附着的看 pane, 其次记录, 再其次聊天级 base 的 running。 */
  const knownCwd = (target: string): { runningCwd: string; pendingCwd: string; defaultCwd: string } => {
    const chat = chatCwdFallback(target);
    const a = byTarget.get(target);
    const running = a ? (a.runningCwd ?? "").trim() : (deps.store.get(target)?.cwd ?? "").trim() || chat.running;
    return { runningCwd: running, pendingCwd: chat.pending, defaultCwd: expandedDefaultCwd };
  };

  // Write `pendingCwd` to the BASE principal so the switch applies chat-wide —
  // the next /new or self-handoff in any tagged/untagged session picks it up. `set_workspace`
  // from a tagged session still writes to the shared slot, not the tagged
  // session's own record, matching "sessions share the chat's cwd".
  const setPendingCwd = (
    target: string,
    cwd: string,
  ): { ok: boolean; reason?: string; runningCwd: string; pendingCwd: string } => {
    const trimmed = (cwd ?? "").trim();
    if (!trimmed) return { ok: false, reason: "empty cwd", runningCwd: "", pendingCwd: "" };
    const expanded = expandHome(trimmed);
    if (!expanded.startsWith("/")) return { ok: false, reason: "cwd must be absolute (or start with ~)", runningCwd: "", pendingCwd: "" };
    const base = baseOfKey(target);
    const callerA = byTarget.get(target);
    const callerRunning = callerA?.runningCwd?.trim() || deps.store.get(target)?.cwd?.trim() || expandedDefaultCwd;
    const baseA = byTarget.get(base);
    if (baseA) {
      baseA.pendingCwd = expanded;
      deps.store.set(base, {
        sessionId: baseA.sessionId,
        jsonlPath: baseA.jsonlPath,
        tmuxSession: baseA.tmuxSession || undefined,
        tmuxPane: baseA.tmuxPane || undefined,
        cwd: baseA.runningCwd || undefined,
        cwdConfirmed: deps.store.get(base)?.cwdConfirmed,
        charterOwed: deps.store.get(base)?.charterOwed,
        pendingCwd: baseA.pendingCwd || undefined,
      });
      log.info({ target, base, runningCwd: callerRunning, pendingCwd: expanded }, "setPendingCwd (chat-scoped, live base)");
      return { ok: true, runningCwd: callerRunning, pendingCwd: expanded };
    }
    const baseRec = deps.store.get(base);
    if (baseRec) {
      deps.store.set(base, { ...baseRec, pendingCwd: expanded });
      log.info({ target, base, runningCwd: callerRunning, pendingCwd: expanded }, "setPendingCwd (chat-scoped, persisted base)");
      return { ok: true, runningCwd: callerRunning, pendingCwd: expanded };
    }
    // No base binding yet (caller is a tagged session created before any
    // default session existed). Fall back to writing on the caller's own
    // record so the pending switch isn't lost — the next default /new will
    // then inherit via chatCwdFallback and normalize onto the base.
    if (callerA) {
      callerA.pendingCwd = expanded;
      deps.store.set(target, {
        sessionId: callerA.sessionId,
        jsonlPath: callerA.jsonlPath,
        tmuxSession: callerA.tmuxSession || undefined,
        tmuxPane: callerA.tmuxPane || undefined,
        cwd: callerA.runningCwd || undefined,
        cwdConfirmed: deps.store.get(target)?.cwdConfirmed,
        charterOwed: deps.store.get(target)?.charterOwed,
        pendingCwd: callerA.pendingCwd || undefined,
      });
      log.info({ target, runningCwd: callerA.runningCwd, pendingCwd: callerA.pendingCwd }, "setPendingCwd (fallback: no base, wrote to caller)");
      return { ok: true, runningCwd: callerA.runningCwd, pendingCwd: callerA.pendingCwd };
    }
    const callerRec = deps.store.get(target);
    if (callerRec) {
      deps.store.set(target, { ...callerRec, pendingCwd: expanded });
      log.info({ target, runningCwd: callerRec.cwd, pendingCwd: expanded }, "setPendingCwd (fallback: no base, wrote to caller persist)");
      return { ok: true, runningCwd: callerRec.cwd?.trim() || expandedDefaultCwd, pendingCwd: expanded };
    }
    return { ok: false, reason: "no mirror binding for target — send a message in the WeCom chat first", runningCwd: "", pendingCwd: "" };
  };

  // ── Peer graph (sibling sessions of one chat) ────────────────────────
  // 关一个会话的 pane。`drop` = /kill: 连绑定一起删, 下一条消息另起白板; 否则只是睡着 (同 pane cap 的 reap), 绑定留着、`--resume` 带全上下文复活。
  const downPane = async (target: string, drop: boolean): Promise<{ ok: boolean; reason?: string }> => {
    // paneOf (not byTarget.get) so a binding surviving only in the persisted
    // store — e.g. after a reload that couldn't re-attach — is still killable.
    const a = byTarget.get(target);
    const pane = a?.tmuxPane || paneOf(target);
    const sid = a?.sessionId ?? deps.store.get(target)?.sessionId;
    const birth = wizardStore()?.get(target)?.birthToken;
    const same = (): boolean => byTarget.get(target) === a && (a?.tmuxPane || paneOf(target)) === pane
      && (a?.sessionId ?? deps.store.get(target)?.sessionId) === sid && wizardStore()?.get(target)?.birthToken === birth;
    const replaced = { ok: false, reason: "target identity changed during pane cleanup; cleanup withheld" };
    if (!a && !pane) return { ok: false, reason: "no session bound to target" };
    if (pane && (await tmuxPaneAlive(pane))) {
      if (!same()) return replaced;
      // Esc first, like /stop: a mid-generation CLI gets a beat to unwind and
      // flush its transcript before the TTY is yanked out from under it.
      await runTmux(["send-keys", "-t", pane, "Escape"]);
      await sleep(250);
      if (!same()) return replaced;
      const r = await runTmux(["kill-pane", "-t", pane]);
      if (r.code !== 0) return { ok: false, reason: `kill-pane failed: ${r.stdout.slice(-200) || r.code}` };
    }
    // A late stop must not detach a new wizard that reused this target/name.
    if (!same()) return replaced;
    if (a) detach(a, drop ? "/kill" : "sleep");
    if (!drop) {
      log.info({ target, sessionId: a?.sessionId, pane }, "mirror sleep — pane killed, binding kept");
      return { ok: true };
    }
    // Drop the persisted record too — keeping it would let the next inbound
    // resurrect this very session via the dead-pane `--resume` self-heal,
    // which is the opposite of what /kill means. The chat then auto-spawns a
    // fresh session on its next message.
    deps.store.drop(target);
    log.info({ target, sessionId: a?.sessionId, pane }, "mirror /kill — pane killed, binding dropped");
    return { ok: true };
  };

  // A chat's sessions are exactly the keys sharing its base principal: the
  // untagged default plus every `#tag`. Live attachments are the truth; the
  // persisted store fills in cold bindings so a peer nobody has talked to since
  // the last reload is still discoverable (and revivable) rather than invisible.
  const allTargets = (): string[] => {
    const keys = new Set([...byTarget.keys(), ...Object.keys(deps.store.all())]);
    return Array.from(keys).sort();
  };
  const chatTargets = (target: string): string[] => {
    const base = baseOfKey(target);
    return allTargets().filter((k) => baseOfKey(k) === base);
  };

  // peer 寻址只接受全局 wizard 名字或完整 target key。
  const resolvePeerTag = (
    self: string,
    ref: string,
  ): { ok: true; target: string; foreign: boolean } | { ok: false; reason: string; candidates?: string[] } => {
    const raw = stripSigil(ref);
    const all = allTargets();
    const hit = (target: string) => ({ ok: true as const, target, foreign: baseOfKey(target) !== baseOfKey(self) });
    if (!raw) return hit(baseOfKey(self));
    if (/^(user|chat|group|external_user):/.test(raw)) {
      return all.includes(raw) ? hit(raw) : { ok: false, reason: `no running session '${raw}'` };
    }
    // 名字属于身份 (§2): 优先落「身份在调用方本聊天的化身」(A 群里的 chat_ask 点名只找
    // A 群的化身, 不串 B 群的); 身份在本聊天没有化身时回落锚点化身 (旧世界的跨群寻址)。
    const named = manifestationOf(wizardStore(), raw, baseOfKey(self));
    if (named && all.includes(named)) return hit(named);
    if (named) return { ok: false, reason: `wizard '${raw}' exists but its session is not running — respawn it (spawn_wizard) or pick another` };
    return {
      ok: false,
      reason: `no wizard named '${raw}' — wizard_roster lists every name`,
      candidates: all.map((k) => peerAddress(cfg, k)),
    };
  };

  /** 已知的每个 chat:命名的 + 有会话在跑的。`name` 为空即"还没起名",那就是
   *  它暂时只能靠全局唯一 tag 被找到的原因。 */
  const chatRoster = (self: string): Array<{ base: string; name: string; self: boolean; targets: string[] }> => {
    const bases = new Set([
      ...listChatNames(cfg).map((c) => c.base),
      ...allTargets().map(baseOfKey),
      baseOfKey(self),
    ]);
    // 内部会话 (记忆整理者) 的 home 不是聊天: 不列、不补名。
    return [...bases].filter((b) => b && !isInternalKey(b)).sort().map((base) => ({
      base,
      name: chatNameOf(cfg, base),
      self: base === baseOfKey(self),
      targets: allTargets().filter((k) => baseOfKey(k) === base),
    }));
  };

  const paneOf = (target: string): string =>
    byTarget.get(target)?.tmuxPane || deps.store.get(target)?.tmuxPane || "";
  const jsonlOf = (target: string): string =>
    expandHome(byTarget.get(target)?.jsonlPath || deps.store.get(target)?.jsonlPath || "");
  // pane 回收 (上限 / 空闲) 共用: 一次 list-panes 同时回答「活着吗」和「有人盯着吗」——
  // 跑了几个月的机器上 allTargets 是几百个 key, 见 target 就问 tmux 会打穿 fd (同
  // worldPeers 的 WORLD_PROBE 取舍)。`watchedBy` 的键集合就是活着的 pane。
  const paneSnapshot = async (): Promise<{ rows: string[][]; watchedBy: Map<string, boolean> } | undefined> => {
    const snap = await runTmux(["list-panes", "-a", "-F", "#{pane_id}\t#{window_active}:#{session_attached}\t#{session_name}\t#{pane_pid}"]);
    if (snap.code !== 0) return undefined;
    const rows = snap.stdout.split("\n").filter(Boolean).map((l) => l.split("\t"));
    const watchedBy = new Map(rows.map(([id = "", w = ""]) => {
      const [wActive, sAttached] = w.split(":");
      return [id, wActive === "1" && sAttached !== "0"] as const;
    }));
    return { rows, watchedBy };
  };
  // 收一个 pane; 返回没收成的原因, 收掉了返回 undefined。
  const putDownPane = async (pane: string, watchedBy: Map<string, boolean>): Promise<string | undefined> => {
    // 人正盯着这个 window —— 收掉他的视野比省下那点内存更讨嫌。
    if (watchedBy.get(pane)) return "watched";
    // 截屏判忙 (TUI spinner 脚注): 长工具调用 / 停在审批里都还是这一轮, 不收。
    if (paneIsBusy(await capturePaneTail(pane, 12))) return "busy";
    // 与 killPane 同款前戏: Esc 给生成中的 CLI 一个收束落盘的机会。
    await runTmux(["send-keys", "-t", pane, "Escape"]);
    await sleep(250);
    const r = await runTmux(["kill-pane", "-t", pane]);
    return r.code === 0 ? undefined : `kill-pane failed: ${r.stdout.slice(-120) || r.code}`;
  };
  const inputSessionInfo = (target: string): { sessionId: string; jsonlPath: string } | undefined => {
    const pane = paneOf(target);
    const transcript = jsonlOf(target);
    if (!pane || !transcript) return undefined;
    if (backendForPath(transcript).name === "codex") {
      const session = codexSessionForPane(pane);
      return session && { sessionId: session.sessionId, jsonlPath: session.jsonlPath };
    }
    // 只喂调度器 (message-events 的 transcript / sessionId 适配器): 每秒逐行问, 走目录快照。
    const live = activeBackends().map((b) => sessionOnPane(b.homeDir, pane, registrySnapshot)).find((s) => s?.pane === pane);
    return live && { sessionId: live.sessionId, jsonlPath: join(dirname(transcript), `${live.sessionId}.jsonl`) };
  };

  // Busy comes from the native lifecycle or an interrupt hint. A dead/unbound pane is
  // reported idle, not busy: "nothing is running there" is the truthful answer
  // so a wait does not block forever on a session that vanished.
  const paneBusy = async (pane: string): Promise<boolean> =>
    !!pane && (await tmuxPaneAlive(pane)) && paneIsBusy(await capturePaneTail(pane, 12));

  const isBusy = async (target: string): Promise<boolean> => {
    const pane = paneOf(target);
    return !!pane && (await tmuxPaneAlive(pane)) && (idleVerdict(target) === false || await paneBusy(pane));
  };
  /** 调用方刚探过 pane 活着: 不再重复 display-message (isBusy + paneBusy 各问一遍, 一个 pane 白白多 spawn 两次)。 */
  const isBusyKnownAlive = async (target: string, pane: string): Promise<boolean> =>
    idleVerdict(target) === false || paneIsBusy(await capturePaneTail(pane, 12));

  // 「它这一轮结束了、可以投了」。注册表认得这个 pane 时以它为准: status 在整轮里
  // (工具调用之间、PreToolUse 审批 hook 挂着时) 一直是 busy, 只在轮结束那一刻翻成
  // idle —— 所以不必抽样 spinner, 也不必连数几次安静来排除工具间隙。idle 却悬着工具
  // 调用 = 停在本地审批框上等人点, 不算闲。注册表不认得 (codebuddy / 旧版 CC /
  // 会话已退出) 返回 undefined, 交给 pane 裁决。
  const idleVerdict = (target: string): boolean | undefined => {
    const path = jsonlOf(target);
    const pane = paneOf(target);
    if (path && backendForPath(path).name === "codex") {
      const session = codexSessionForPane(pane);
      const busy = codexTurnBusy(path, session?.jsonlPath === path ? session.startedAt : 0);
      if (busy !== undefined) return !busy;
    }
    const live = pane ? activeBackends().map((b) => sessionOnPane(b.homeDir, pane)).find(Boolean) : undefined;
    if (!live) return undefined;
    if (live.status === "busy") return false;
    if (live.status !== "idle") return undefined;
    return !hanging(target, live.sessionId, live.startedAt);
  };
  /** 闲着却悬着工具调用 = 停在审批卡 / 本地弹窗上。resume / fork 会换 sid: 悬着的
   *  调用记在注册表报的当前那份 transcript 里。 */
  const hanging = (target: string, sid: string, startedAt = 0): boolean => {
    const bound = jsonlOf(target);
    const jsonl = bound ? join(dirname(bound), `${sid}.jsonl`) : "";
    // 只数这个 CLI 进程启动之后发出的调用: 重生 / resume 的 pane 读到的是上一个进程被杀时
    // 留在 transcript 里的悬空调用, 它没有任何审批在等 —— 误判成「停在审批卡」会让
    // requireIdle 的唤醒永远贴不进去 (BobZane 循环的第二半)。
    return !!jsonl && existsSync(jsonl) && openToolUses(jsonl, startedAt).length > 0;
  };
  const parkedNow = (target: string): boolean => {
    const pane = paneOf(target);
    const live = pane ? activeBackends().map((b) => sessionOnPane(b.homeDir, pane)).find(Boolean) : undefined;
    return live?.status === "idle" && hanging(target, live.sessionId, live.startedAt);
  };
  /** 这一轮此刻有在飞的工具调用 (tool_use 后还没有 tool_result) —— 与 parkedNow 不同, 不看
   *  会话状态: 工具执行期间 transcript 不写行, room-hub 的判忙只看 lastRecordAt 会把长工具
   *  调用误判成卡死 (12-06 事故: 6m48s 的 run_channel_round 被 Esc)。resume 重生读到上一个
   *  进程留下的悬空调用不算 (同 hanging 的 startedAt 口径); 注册表不认这个 pane 时退回绑定
   *  transcript 直接数。 */
  const inFlightNow = (target: string): boolean => {
    const pane = paneOf(target);
    const live = pane ? activeBackends().map((b) => sessionOnPane(b.homeDir, pane)).find(Boolean) : undefined;
    if (live) return hanging(target, live.sessionId, live.startedAt);
    const jsonl = jsonlOf(target);
    return !!jsonl && existsSync(jsonl) && openToolUses(jsonl).length > 0;
  };
  /** 当前屏幕, 不含 scrollback (裸 -p, 纯文本): 弹窗/布局判据只认它 —— scrollback 里已答过的
   *  confirm 永远在那儿, 拿它判 modal 会把 pane 永久判成「停在弹窗上」焊死 (同 detectModalPicker
   *  上面 1367-1371 的警告)。 */
  const capturePaneScreen = async (target: string): Promise<string> => {
    const r = await runTmux(["capture-pane", "-t", target, "-p"]);
    return r.ok ? r.stdout : "";
  };
  const idleNow = async (target: string): Promise<boolean> => {
    // 四个否决点各留一行 debug: 判错时只看这几条就知道卡在哪 (2026-11-27 事故: 一个 pane 被判忙
    // 12 分钟, 四个分支一条日志都没有, 只能靠事后抓屏猜)。
    // An interrupt footer vetoes stale idle records; never strip its dim text.
    if (await isBusy(target)) {
      log.debug({ target, pane: paneOf(target), why: "busy" }, "idleNow: 否 — 底部 spinner/中断提示");
      return false;
    }
    const registry = idleVerdict(target);
    if (registry !== undefined) {
      if (!registry) log.debug({ target, pane: paneOf(target), why: "registry" }, "idleNow: 否 — 注册表说忙");
      return registry;
    }
    const pane = paneOf(target);
    if (!pane || !(await tmuxPaneAlive(pane))) {
      log.debug({ target, pane, why: "no-live-pane" }, "idleNow: 否 — pane 不在了");
      return false;
    }
    const { cap, box } = await readPaneInput(pane);
    if (paneIsBusy(cap)) {
      log.debug({ target, pane, why: "pane-busy" }, "idleNow: 否 — 抓屏里有 spinner/中断提示");
      return false;
    }
    // modal 只认当前屏幕: readPaneInput 带 -S -24 会读进 24 行 scrollback。
    const modal = isModalPane(await capturePaneScreen(pane));
    if (modal.modal) {
      log.debug({ target, pane, why: "modal", title: modal.title }, "idleNow: 否 — 屏上有弹窗");
      return false;
    }
    // 注册表说不出 (codebuddy 的注册表没有 status) 时, 转录里这一轮紧跟正文落了轮终记录
    // (turn-metrics) 就是确定闲了, 不必再认出输入框 —— 只读屏曾把闲了 5 分钟的 owner 一直
    // 判成不闲, 回执卡在收件箱里直到它下一轮结束。CLI 退回 shell 的 pane 照旧不算。
    const path = jsonlOf(target);
    if (path && turnClosed(path)) return !(await paneRunsShell(pane));
    if (!(cap.trim() && box.known)) {
      log.debug({ target, pane, why: "no-composer", boxKnown: box.known, capLen: cap.length }, "idleNow: 否 — 认不出输入框");
      return false;
    }
    return true;
  };

  const paneAliveFor = async (target: string): Promise<boolean> => {
    const pane = paneOf(target);
    return !!pane && (await tmuxPaneAlive(pane));
  };

  // 等到它闲下来, 事件驱动: 注册表目录一有写入就重判, 翻成 idle 的那一刻即返回。
  // 兜底轮询只防 watch 漏事件 (以及悬着的审批被点掉后 status 没再动的边角)。
  const IDLE_SAFETY_POLL_MS = 1000;
  const untilIdle = (
    target: string,
    timeoutMs: number,
    { aborted = () => false, confirm = 2 }: { aborted?: () => boolean; confirm?: number } = {},
  ): Promise<IdleResult> => {
    // A vanished pane ends a wait, but must not become eligible for injection.
    const waiting = async (t: string): Promise<boolean> =>
      !!paneOf(t) && (await tmuxPaneAlive(paneOf(t))) && !(await idleNow(t));
    if (idleVerdict(target) === undefined) return waitForIdle(target, waiting, timeoutMs, aborted, { rampMs: 0, confirm });
    return new Promise((resolve) => {
      let done = false;
      const finish = (r: IdleResult): void => {
        if (done) return;
        done = true;
        unwatch.forEach((f) => f());
        clearInterval(tick);
        clearTimeout(timer);
        resolve(r);
      };
      // 会话中途退出 (注册表不认得了): pane 也不忙就是「那里什么都没在跑」, 与 isBusy 同一口径。
      const check = async (): Promise<void> => {
        if (done) return;
        if (aborted()) { finish({ idle: false, reason: "stopped" }); return; }
        if (!(await waiting(target))) finish({ idle: true });
      };
      const unwatch = activeBackends().map((b) => watchRegistry(b.homeDir, () => void check()));
      const tick = setInterval(() => void check(), IDLE_SAFETY_POLL_MS);
      const timer = setTimeout(() => finish({ idle: false, reason: "idle wait timed out" }), timeoutMs);
      void check();
    });
  };

  const lastText = (target: string): string => {
    const p = jsonlOf(target);
    return p ? lastAssistantText(p, 4000) : "";
  };
  const replySince = (target: string, sinceMs = 0): string => {
    const p = jsonlOf(target);
    return p ? lastReply(p, sinceMs) : "";
  };
  const replyToPeerSince = (target: string, fromName: string, sinceMs = 0, turn?: string): PeerReply | undefined => {
    const p = jsonlOf(target);
    return p ? replyToPeerIn(p, fromName, sinceMs, turn) : undefined;
  };
  /** 绑着的 pane 还能用 (存在、且不是别人的窗口) —— 不重生、不猜。 */
  const paneLiveOf = async (target: string): Promise<boolean> => {
    const a = byTarget.get(target);
    return a?.tmuxPane ? paneUsable(a.tmuxPane, a.jsonlPath) : false;
  };
  const paneState = async (target: string): Promise<"live" | "missing" | "unknown"> => {
    const binding = byTarget.get(target) ?? deps.store.get(target);
    if (!binding?.tmuxPane || !binding.jsonlPath) return "missing";
    const { state } = await probePane(binding.tmuxPane, expandHome(binding.jsonlPath));
    return state === "session" ? "live" : state === "gone" || state === "shell" ? "missing" : "unknown";
  };

  // ── 未收口气泡的引用判定 ────────────────────────────────────────────
  // tag 会话的 last stream 未收口时, 群里最新那条气泡是瞬态的: 详情链接 URL +
  // 最新一条实时 CoT/工具行 (brief) 或累积中的 acc (非 brief)。引用它要的是路由,
  // 不是把这些中间态贴回 prompt —— 判定命中 ⇒ 调用方只保留 tag, 正文丢弃。
  // URL 必须先于 canon 剥掉: canonForCompare 只剩字母数字, host/path 的字符会
  // 永远卡住比对。两侧同剥, 才在同一层级上比。
  const OPEN_QUOTE_URL_RE = /https?:\/\/\S+/g;
  const quoteCanon = (s: string): string => s.replace(OPEN_QUOTE_URL_RE, " ").replace(/[^\p{L}\p{N}]/gu, "");
  const openBubbleBodies = (a: AttachState): string[] => {
    if (a.briefBubble && !a.briefBubble.done && !a.briefConcluded) {
      return [a.cotLastSent, a.cotText, a.cotTool].filter((s): s is string => !!s);
    }
    const s = a.liveStream;
    return s && !s.closed && !s.dead ? [s.acc, s.lastSent] : [];
  };
  const isOpenBubbleQuote = (target: string, quoted: string): boolean => {
    const a = byTarget.get(target);
    if (!a) return false;
    const bodies = openBubbleBodies(a);
    if (bodies.length === 0) return false;
    const qc = quoteCanon(quoted);
    // 剥掉 URL 后什么都不剩 ⇒ 引用的只是链接头 + "…" 这类纯 chrome, 直接命中。
    if (!qc) return true;
    return bodies.some((b) => quoteCanon(b).includes(qc));
  };

  // 一个 target 的完整画像。本 chat 的兄弟和外 chat 的 peer 走同一条,只有
  // `self` / `address` 因观察者而异 —— 地址本来就是相对调用方说的话。
  // `probe:false` = 不碰 tmux (alive / busy 按冷处理): 给超出探活上限的那些用, 见 foreignPeers。
  const peerInfoOf = async (t: string, self: string, probe = true): Promise<PeerInfo> => {
    const a = byTarget.get(t);
    const rec = deps.store.get(t);
    const jsonlPath = jsonlOf(t);
    const pane = paneOf(t);
    const paneAlive = pane && probe ? await tmuxPaneAlive(pane) : false;
    const tag = tagOfKey(t);
    const name = displayName(t);
    // 只认真记录, 不信外部 mtime (metadata 行 / 重写会把闲置 transcript 碰新) —— 同 transcriptActiveAt。
    let lastActivity = 0;
    try { if (jsonlPath) lastActivity = lastRecordMs(jsonlPath) || statSync(jsonlPath).mtimeMs; } catch { /* not written yet */ }
    // 摘要是惰性的: 名册 (最大的调用方) 有自己的一行摘要 (lastExchange) 不读这个, 以前每次全量 summarizeTail
    // 几百份 transcript 只为了被覆盖。真有人读 (rolepage 世界快照 / peers 列表) 才算, 且 summarizeTail 自带缓存。
    let summary: string | undefined;
    return {
      target: t,
      tag,
      chat: chatNameOf(cfg, t),
      address: peerAddress(cfg, t),
      label: name ? labelFor(name) : "🧙",
      sessionId: a?.sessionId || rec?.sessionId || "",
      jsonlPath,
      cwd: a?.runningCwd || rec?.cwd || expandedDefaultCwd,
      cli: jsonlPath ? backendForPath(jsonlPath).name : (activeBackends()[0]?.name ?? "claude"),
      model: a?.model || rec?.model || "",
      tmuxPane: pane,
      attached: !!a,
      paneAlive,
      busy: paneAlive ? await isBusyKnownAlive(t, pane) : false,
      lastActivity,
      get summary(): string {
        return (summary ??= jsonlPath ? summarizeTail(jsonlPath, 3, 80) : "(未绑定会话)");
      },
      self: t === self,
    };
  };

  const byRecent = (x: PeerInfo, y: PeerInfo): number => y.lastActivity - x.lastActivity;

  const peers = async (target: string): Promise<PeerInfo[]> =>
    (await Promise.all(chatTargets(target).map((t) => peerInfoOf(t, target)))).sort(byRecent);

  // 名册的跨 chat 补充: 其他 chat 里的 wizard。名字全局唯一, 所以它们
  // 全都叫得动 —— 地址就是 `.name`, 与住在哪个聊天无关。
  const foreignPeers = async (self: string): Promise<PeerInfo[]> => {
    const selfBase = baseOfKey(self);
    // 只列活着的 / 有身份的 —— 冷绑定可能有几百个, 每个探活是两次 tmux。
    const foreign = allTargets().filter((k) => baseOfKey(k) !== selfBase && (byTarget.has(k) || !!wizardStore()?.get(k)));
    // 与 worldPeers 同一道闸: 有 pane 的才要探活 (没 pane 的 peerInfoOf 本来就不 spawn tmux), 其中按 transcript
    // mtime 最近的前 WORLD_PROBE 个探、并发 WORLD_CONC; 其余照旧列出, 只是 alive / busy 按冷处理。
    // 以前这里是全量 Promise.all —— 几百个绑定一次几百个 tmux spawn。
    const mtimeOf = (t: string): number => {
      const jp = jsonlOf(t);
      if (!jp) return 0;
      try { return statSync(jp).mtimeMs; } catch { return 0; }
    };
    const paned = foreign.filter((t) => !!paneOf(t)).sort((a, b) => mtimeOf(b) - mtimeOf(a));
    const probed = new Set(paned.slice(0, WORLD_PROBE));
    return (await mapLimit(foreign, WORLD_CONC, (t) => peerInfoOf(t, self, !paneOf(t) || probed.has(t)))).sort(byRecent);
  };

  // peerInfoOf 每个 target 要两次 tmux (pane 存活 + capture tail)。跑了几个月的
  // 机器上 allTargets() 是几百个 —— 一次全量探活就是上千次 spawn, 足够打穿 fd
  // 上限、把 tmux server 拖垮, 守护进程跟着崩进重启循环 (CLAUDE.md 的 fd 那一条
  // 记的就是这个失效模式)。所以两道闸:
  //   1. 先用**不 spawn 的**证据排序 —— 绑定在活 pane 上的优先 (一次 list-panes
  //      拿到全部 pane id, 与 pane 回收共用), 其次 transcript 的 mtime (一次
  //      statSync); 注册表里登记过的 wizard 再往前排 (它们是有身份的那些)。
  //      pane 活着是「它现在真的在跑」最硬的证据: 只按 mtime 排时, 一份丢失 /
  //      会话轮换弄错的 jsonl 会让一个转着圈的 pane 排到 48 名之外, 关系图上
  //      被画成休眠 / 空闲 (2026-12-06 FrankAdams0 实测)。
  //   2. 探活并发封顶, 且只探前 WORLD_PROBE 个。
  // 没被探到的照旧出现在名册里, 只是 busy/alive 按冷处理 —— 图上少一盏呼吸灯,
  // 远好过把整台机器上的会话一起搞停。
  const WORLD_PROBE = 48;
  const WORLD_CONC = 6;
  const worldPeers = async (self: string): Promise<PeerInfo[]> => {
    const mtimeOf = (t: string): number => {
      const p = jsonlOf(t);
      if (!p) return 0;
      try { return statSync(p).mtimeMs; } catch { return 0; }
    };
    const named = new Set(wizardStore()?.all().map((w) => w.target) ?? []);
    const livePanes = (await paneSnapshot())?.watchedBy;
    const ranked = allTargets()
      .map((t) => ({ t, ts: mtimeOf(t), live: !!paneOf(t) && !!livePanes?.has(paneOf(t)), named: named.has(t) }))
      .sort((a, b) => (a.live !== b.live ? (a.live ? -1 : 1) : a.named !== b.named ? (a.named ? -1 : 1) : b.ts - a.ts));
    const hot = ranked.slice(0, WORLD_PROBE).map((x) => x.t);
    return (await mapLimit(hot, WORLD_CONC, (t) => peerInfoOf(t, self))).sort(byRecent);
  };

  // Reading a peer's conversation is a transcript job, not a terminal job: the
  // jsonl holds whole role-tagged messages, while a pane capture is ANSI-laden
  // and clipped at the viewport edge. Text turns only. Only
  // `busy` still comes from the pane (the spinner is the one thing a transcript
  // cannot say during a long tool call); "where is it stuck" is answered by the
  // transcript too — `waiting` = tool calls still hanging on an idle session.
  const peekTurns = async (
    target: string,
    n = 6,
  ): Promise<{ ok: boolean; reason?: string; dialog?: string; busy?: boolean; waiting?: string[] }> => {
    const jsonl = jsonlOf(target);
    const busy = await isBusy(target);
    if (!jsonl || !existsSync(jsonl)) return { ok: false, reason: "它还没有 transcript (没接过第一句话) —— 在它的 room 里 chat_ask 一句就有了", busy };
    // `n` 数的是来回: 每个来回给问话和它最新的一句 (跑完的是终句, 还在跑的是途中
    // 最近说的那句) —— 途中的其余叙述不给, 那是过程不是结论。
    const rounds = talkRounds(jsonl, n).slice(-n);
    const dialog = renderDialog(rounds.flatMap((r) => (r.length > 1 ? [r[0]!, r.at(-1)!] : r)), 800, 4000);
    const waiting = busy ? [] : openToolUses(jsonl);
    return dialog ? { ok: true, dialog, busy, waiting } : { ok: false, reason: "transcript 里还没有对话", busy, waiting };
  };

  // One pool for the picker sentinel's pane probes: slow panes do not stall
  // other panes, and scans on the same pane never overlap.
  const maintenance = createKeyedScheduler(4);
  type HookReview = {
    id: string; a: AttachState; pane: string; sid: string; gen: number; pid: number; rootPid: number;
    fingerprint: string; screen: string; hooks: CodexHook[]; busy: boolean; resultPending?: boolean; active: boolean; signal: AbortSignal;
    /** 授信 / 跳过那一下的点击 (改卡的句柄, 企微 5s 内有效): 结果消息发不出去时用它把卡改成失败态。 */
    click?: CardAction; valid: () => boolean; canNotify: () => boolean;
  };
  let hookReviewStopping = false;
  const hookReviews = new Map<string, HookReview>();
  const hookReviewBySession = new Map<string, string>();
  const hookCardFailures = new Map<string, { fingerprint: string; attempts: number; retryAt: number }>();
  const hookDetails = (hooks: CodexHook[]): string => {
    const allEnabled = hooks.every((hook) => hook.enabled);
    const items = hooks.map((hook, index) => [
      `${index + 1}. Codex hook`,
      `source: ${hook.sourcePath}`,
      `event: ${hook.eventName}`,
      `matcher: ${hook.matcher}`,
      `key: ${hook.key}`,
      `enabled: ${hook.enabled}`,
      `trust: ${hook.trustStatus}`,
      `hash: ${hook.currentHash}`,
      `command: ${hook.command}`,
    ].join("\n")).join("\n\n");
    return `Codex 待审 hooks 清单（${allEnabled ? "以下 hooks 均已启用" : "逐项审查"}）：\n\n${items}`;
  };
  /** 发失败当抛 (hook 审查的重试 / 退避都建立在「发不出就抛」上)。 */
  const mustSend = async (room: string, md: string): Promise<void> => {
    const r = await sendMd(room, md);
    if (!r.ok) throw new Error(r.reason ?? "send failed");
  };
  const hookRoomOf = (review: HookReview): string => roomOfPrincipal(review.a.channel || review.a.target);
  /** 点击改卡 (整张新卡换旧卡); 窗口外 / 传输不支持 = false。 */
  const updateHookCard = async (review: HookReview, click: CardAction, card: Card): Promise<boolean> =>
    (await transportOf(hookRoomOf(review))?.updateCard(click, card)) === true;
  const sendHookDetails = async (review: HookReview): Promise<void> => {
    const content = hookDetails(review.hooks);
    const chunks = splitMarkdown(withLinkedTag(review.a, content), Math.max(200, cfg.wrc.mirror.chunkBytes - TAG_HEADER_BUDGET));
    for (const chunk of chunks) {
      if (!review.valid()) return;
      await mustSend(hookRoomOf(review), chunk);
    }
  };
  const sendHookResult = async (review: HookReview, text: string): Promise<boolean> => {
    for (let attempt = 0; attempt <= 5; attempt++) {
      if (!review.canNotify()) return false;
      try {
        await mustSend(hookRoomOf(review), withLinkedTag(review.a, text));
        return true;
      } catch (error) {
        log.warn({ err: errText(error), id: review.id, attempt }, "Codex hook result delivery failed; retrying");
        if (attempt < 5) await sleep(Math.min(60_000, 2_000 * 2 ** attempt));
      }
    }
    if (review.canNotify() && review.click) {
      try {
        if (!(await updateHookCard(review, review.click, hookReviewProgressCard(review.id, "结果消息发送失败，请查看本机 CLI")))) throw new Error("card update refused");
      } catch (fallbackError) { log.error({ err: errText(fallbackError), id: review.id }, "Codex hook result and fallback card delivery failed"); }
    }
    return false;
  };
  const codexPid = async (pane: string): Promise<number | undefined> => {
    const root = await panePidOf(pane);
    const ps = await psSnap();
    const pids = new Set([...ps.commands].filter(([, command]) => basename(command) === "codex").map(([pid]) => pid));
    return root ? registeredPidUnder(root, pids, ps.kids) : undefined;
  };
  const chooseCodexHookOption = async (review: HookReview, v: ModalPaneVerdict & { screen: string }, index: number, live: () => Promise<boolean>): Promise<boolean> => {
    if (!isCodexHookReviewPane(v.screen) || modalFingerprint(v.screen) !== review.fingerprint) return false;
    const options = parseModalOptions(v.screen);
    const target = options.find((option) => option.index === index);
    if ((index === 2 && target?.label !== "Trust all and continue")
      || (index === 3 && !/^Continue without trusting\b/u.test(target?.label ?? ""))) return false;
    let selected = options.find((option) => option.selected)?.index;
    if (!target || selected === undefined) return false;
    for (let n = 0; selected !== index && n < options.length; n++) {
      if (!(await live())) return false;
      await runTmux(["send-keys", "-t", review.pane, selected < index ? "Down" : "Up"]);
      await sleep(MODAL_ARROW_SETTLE_MS);
      const next = await detectModalPicker(review.pane);
      if (!(await live()) || !isCodexHookReviewPane(next.screen) || modalFingerprint(next.screen) !== review.fingerprint) return false;
      selected = parseModalOptions(next.screen).find((option) => option.selected)?.index;
      if (selected === undefined) return false;
    }
    const current = await detectModalPicker(review.pane);
    if (!(await live()) || !isCodexHookReviewPane(current.screen) || modalFingerprint(current.screen) !== review.fingerprint
      || parseModalOptions(current.screen).find((option) => option.selected)?.index !== index) return false;
    if (!(await runTmux(["send-keys", "-t", review.pane, "Enter"])).ok) return false;
    for (let end = Date.now() + 3000; Date.now() < end; await sleep(100)) {
      const after = await detectModalPicker(review.pane);
      if (!(await live())) return false;
      if (!isCodexHookReviewPane(after.screen)) return Boolean(after.screen.trim());
    }
    return false;
  };
  // approvers 闸 (与审批卡同一个 makeClickGuard, 不另写): 授信 / 跳过会改状态 (trust = 给这些 hook 长期授信, 而 hook 会执行命令), 点击人不在
  // approval.approvers 里就不生效、卡不变; 「查看 hooks」只读, 不过闸。拒绝那一句回到这张审查卡所在的 room。
  const hookClickGuard = makeClickGuard(cfg, {
    replyAt: async (on, m) => {
      const review = hookReviews.get(on.card);
      return review ? sendMd(hookRoomOf(review), m.md) : { ok: false, reason: "no_review", retryable: false };
    },
  }, log);
  // 审查卡的点击 (已拆平的中立 CardAction; 企微 XML→JSON 的双层包装由适配器拆)。由 bridge.onCardAction 按 key 分发进来。
  const onHookReviewAction = async (click: CardAction): Promise<void> => {
    const match = /^codex-hook-review:([^:]+):submit$/u.exec(click.key);
    const review = match ? hookReviews.get(match[1]!) : undefined;
    if (!review || !review.valid()) return;
    const action = pickedIds(click)[0];
    if (action === "review") {
      try { if (!(await updateHookCard(review, click, hookReviewCard(review.id, review.hooks.length)))) throw new Error("card update refused"); }
      catch (error) { log.warn({ err: errText(error), id: review.id }, "Codex hook review card reset failed"); }
      try { await sendHookDetails(review); }
      catch (error) {
        log.warn({ err: errText(error), pane: review.pane }, "Codex hook detail delivery failed");
        await sendHookResult(review, "完整 hook 清单发送失败；请稍后重试查看，未执行任何授权。");
      }
      return;
    }
    if (action !== "trust" && action !== "skip") return;
    if (!(await hookClickGuard(click))) return;
    if (review.busy) return;
    review.busy = true;
    review.click = click;
    try { if (!(await updateHookCard(review, click, hookReviewProgressCard(review.id, "正在处理 Codex hooks")))) throw new Error("card update refused"); }
    catch (error) { log.warn({ err: errText(error), id: review.id }, "Codex hook processing card update failed"); }
    if (!review.valid()) { review.busy = false; return; }
    let status = "授权未完成；确认卡已失效";
    let terminal = false;
    try {
      const result = await withPaneInput(review.pane, async (live) => {
        const valid = async () => {
          if (!review.valid() || !live() || await panePidOf(review.pane) !== review.rootPid) return false;
          const currentSession = codexSessionForPane(review.pane, cfg.daemon.stateDir)?.sessionId;
          if (currentSession && currentSession !== review.sid) return false;
          return await codexPid(review.pane) === review.pid;
        };
        if (!(await valid())) return "pane 身份已变化，未执行操作";
        let before = await detectModalPicker(review.pane);
        if (!isCodexHookReviewPane(before.screen) || modalFingerprint(before.screen) !== review.fingerprint) return "弹窗已变化或已由本地处理，未执行操作";
        const backend = backendForPath(review.a.jsonlPath);
        const homeDir = expandHome(backend.homeDir);
        const current = await inspectCodexHooks(backend.bin, review.a.runningCwd, [], homeDir);
        if (!(await valid())) return "daemon 已停止或 pane 身份改变；未执行操作";
        const currentByKey = new Map(current.map((hook) => [hook.key, hook]));
        if (review.hooks.some((hook) => {
          const now = currentByKey.get(hook.key);
          return !now || !now.enabled || now.sourcePath !== hook.sourcePath || now.currentHash !== hook.currentHash
            || now.eventName !== hook.eventName || now.command !== hook.command || now.matcher !== hook.matcher;
        })) return "Codex hooks changed since review; 卡片已失效，未继续";
        const pending = current.filter((hook) => hook.enabled && hook.trustStatus !== "trusted");
        const reviewedKeys = new Set(review.hooks.map((hook) => hook.key));
        if (pending.some((hook) => !reviewedKeys.has(hook.key))) return "出现未展示的待审 hook；卡片已失效，未继续";
        // “Trust all” can authorize hooks outside this card. Exact hashes have
        // been persisted and verified above; continue via the native skip path.
        const option = 3;
        if (action === "trust") {
          if (pending.length) {
            await trustCodexHookSet(backend.bin, review.a.runningCwd, homeDir,
              pending.map(({ key, currentHash, sourcePath }) => ({ key, currentHash, sourcePath })), valid);
          }
          if (!(await valid())) return "hash 已写入，但 pane 身份改变；请在 CLI 核对继续状态";
          const verified = await inspectCodexHooks(backend.bin, review.a.runningCwd, [], homeDir);
          if (!(await valid())) return "daemon 已停止或 pane 身份改变；未继续操作";
          if (review.hooks.some((hook) => {
            const now = verified.find((item) => item.key === hook.key);
            return !now || !now.enabled || now.sourcePath !== hook.sourcePath || now.currentHash !== hook.currentHash
              || now.eventName !== hook.eventName || now.command !== hook.command || now.matcher !== hook.matcher;
          }) || verified.some((hook) => hook.enabled && hook.trustStatus !== "trusted"
            && !review.hooks.some((item) => item.key === hook.key))) {
            return "hash 验证后 hook 集发生变化；弹窗已失效，未继续";
          }
          const afterTrust = await detectModalPicker(review.pane);
          if (!afterTrust.modal) return "审查清单中的 hook 已精确授信；弹窗已消失，未代为继续";
          if (!isCodexHookReviewPane(afterTrust.screen) || modalFingerprint(afterTrust.screen) !== review.fingerprint) {
            return "hash 已验证，但弹窗已变化；请在 CLI 核对继续状态";
          }
          before = afterTrust;
        }
        const liveGuard = valid;
        const pressed = await chooseCodexHookOption(review, before, option, liveGuard);
        if (!pressed) return action === "trust"
          ? "hash 已按审查清单写入并验证；CLI 确认未完成，请在本地继续"
          : "未信任任何 hook；CLI 确认未完成，请在本地继续";
        return action === "trust"
          ? "审查清单中的 hook 已精确授信；本次启动选择了不信任继续，hooks 本次不会运行"
          : "未信任 hook，Codex 已继续；hooks 本次不会运行";
      }, { guard: review.valid });
      status = result;
      terminal = /Codex 已继续|本次启动选择了不信任继续/u.test(result);
    } catch (error) {
      status = `授权未完成：${errText(error)}`;
      log.warn({ err: errText(error), pane: review.pane }, "Codex hook trust action failed");
    }
    review.resultPending = true;
    await sendHookResult(review, status);
    review.resultPending = false;
    review.busy = false;
    if (terminal || /弹窗已变化|pane 身份已变化|卡片已失效|未展示的待审 hook|hook 集发生变化/u.test(status)) {
      review.active = false;
      hookReviews.delete(review.id);
      hookReviewBySession.delete(review.sid);
      review.valid = () => false;
    }
  };
  const maintenanceValid = (a: AttachState, pane: string, sid: string, gen: number, signal: AbortSignal): boolean =>
    !signal.aborted && byTarget.get(a.target) === a && a.tmuxPane === pane && a.sessionId === sid
    && (a.injectGen ?? 0) === gen && !a.migrationWatcher;
  const codexHookReviewOne = async (a: AttachState, pane: string, sid: string, gen: number, signal: AbortSignal): Promise<void> => {
    const v = await detectModalPicker(pane);
    if (!isCodexHookReviewPane(v.screen)) {
      const stale = hookReviewBySession.get(sid);
      if (stale) {
        const previous = hookReviews.get(stale);
        if (previous?.busy || previous?.resultPending) return;
        if (previous) previous.active = false;
        hookReviewBySession.delete(sid);
        hookReviews.delete(stale);
      }
      a.pickerSentinelFp = undefined;
      return;
    }
    if (hookReviewBySession.has(sid)) return;
    const fingerprint = modalFingerprint(v.screen);
    const failure = hookCardFailures.get(sid);
    if (failure?.fingerprint === fingerprint && Date.now() < failure.retryAt) return;
    if (failure && failure.fingerprint !== fingerprint) hookCardFailures.delete(sid);
    const rootPid = await panePidOf(pane);
    const pid = await codexPid(pane);
    const currentSession = codexSessionForPane(pane, cfg.daemon.stateDir)?.sessionId;
    if (!rootPid || !pid || (currentSession && currentSession !== sid)
      || byTarget.get(a.target) !== a || a.tmuxPane !== pane || a.sessionId !== sid || (a.injectGen ?? 0) !== gen) return;
    const backend = backendForPath(a.jsonlPath);
    let hooks: CodexHook[];
    try { hooks = await inspectCodexHooks(backend.bin, a.runningCwd, [], expandHome(backend.homeDir)); }
    catch (error) {
      log.warn({ err: errText(error), target: a.target }, "Codex hook review enumeration failed");
      return;
    }
    const pending = hooks.filter((hook) => hook.enabled && hook.trustStatus !== "trusted");
    const summary = /(?:^|\n)\s*(\d+)\s+hooks?\s+(?:is|are)\s+new or changed\./iu.exec(v.screen);
    if (!summary || Number(summary[1]) !== pending.length || !pending.length || pending.some((hook) => !hook.key || !hook.eventName || !hook.sourcePath
      || !hook.currentHash || !/^sha256:[0-9a-f]{64}$/iu.test(hook.currentHash) || !hook.command)) {
      log.info({ target: a.target, screenCount: summary?.[1], count: pending.length }, "Codex hook review not forwarded: incomplete or empty review set");
      return;
    }
    const id = randomUUID();
    const review: HookReview = {
      id, a, pane, sid, gen, pid, rootPid, fingerprint, screen: v.screen,
      hooks: pending, busy: false, active: true, signal,
      valid: () => review.active && !hookReviewStopping && !maintenance.signal.aborted && !signal.aborted
        && byTarget.get(a.target) === a && a.tmuxPane === pane && a.sessionId === sid
        && (a.injectGen ?? 0) === gen && !a.migrationWatcher,
      canNotify: () => !hookReviewStopping && !maintenance.signal.aborted && !signal.aborted,
    };
    try {
      const room = hookRoomOf(review);
      const chunks = splitMarkdown(withLinkedTag(a, hookDetails(pending)), Math.max(200, cfg.wrc.mirror.chunkBytes - TAG_HEADER_BUDGET));
      for (const content of chunks) {
        if (!review.valid()) return;
        await mustSend(room, content);
      }
      if (!review.valid()) return;
      hookReviews.set(id, review);
      hookReviewBySession.set(sid, id);
      const t = transportOf(room);
      const addr = t?.addrOf(room);
      const sent = t && addr ? await t.sendCard(t.cardTarget?.(addr) ?? addr, hookReviewCard(id, pending.length)) : { ok: false, reason: `no transport for room ${room}` };
      if (!sent.ok) throw new Error(sent.reason ?? "card send failed");
      hookCardFailures.delete(sid);
      a.pickerSentinelFp = v.screen;
      log.info({ target: a.target, sessionId: sid, id, count: pending.length }, "Codex hook review card sent");
    } catch (error) {
      review.active = false;
      hookReviews.delete(id);
      hookReviewBySession.delete(sid);
      const previous = hookCardFailures.get(sid);
      const attempts = previous?.fingerprint === fingerprint ? previous.attempts + 1 : 1;
      const retryMs = Math.min(5 * 60_000, 5_000 * 2 ** (attempts - 1));
      hookCardFailures.set(sid, { fingerprint, attempts, retryAt: Date.now() + retryMs });
      a.pickerSentinelFp = v.screen;
      log.warn({ err: errText(error), target: a.target, attempts, retryMs }, "Codex hook review card send failed; retry backed off");
    }
  };
  // ── 原生权限 picker 哨兵 ──────────────────────────────────────────────
  // CodeBuddy 对一部分调用先弹自家权限 picker、PreToolUse hook 在人点掉之后才
  // 触发 / 根本不触发 (与 AskUserQuestion 的「本地面板先行」同源; 实测命中: 子代理
  // 里经 ToolSearch→DeferExecuteTool 派发的 MCP 工具)。hook 链路对这类调用完全
  // 失明 —— daemon 零日志、无卡可发, pane 就地阻塞。解法与 askq/plan 同源:
  // mirror 读屏兜底, 按三件套形状 (pickAutoAllowAnswer) 认权限确认框:
  //   - 上下文完整且现有工具策略放行 → 只代按一次性裸 Yes;
  //   - denyRules 命中 → 拒绝; 未知参数 / askRules / 强制审批不吃窗口;
  //   - 其它 → 把框转成标准审批卡发到本 chat (runMirrorPickerFlow), 点击后代按
  //     对应选项; 本地先按掉则 moot 作废卡。代按/发卡都发 chat 回执留痕。
  // WEZARD_PICKER_SENTINEL=0 整体关闭。
  const pickerOne = async (a: AttachState, pane: string, sid: string, gen: number, signal: AbortSignal): Promise<void> => {
    // `wezard use cli` 同一票否决: 本地原生框是给人的, daemon 代按就等于审批没回退。
    const guard = () => maintenanceValid(a, pane, sid, gen, signal)
      && (cliOf(a) === "codex" || (cfg.approval.enabled && readHookMode(cfg.daemon.stateDir) === "wecom"))
      && envOf("WEZARD_PICKER_SENTINEL") !== "0";
    if (!guard()) return;
    await withPaneInput(pane, async (live) => {
      const valid = () => guard() && live();
      if (!a.tmuxPane || a.migrationWatcher) return;
      if (!(await tmuxPaneAlive(pane)) || !valid()) return;
      // Hook trust is a distinct startup gate: enumerate and display its exact
      // hash set; ordinary tool approval rules have no authority over it.
      if (cliOf(a) === "codex") {
        await codexHookReviewOne(a, pane, sid, gen, signal);
        return;
      }
      const v = await detectModalPicker(pane);
      if (!valid()) return;
      if (!v.modal) {
        // 审批卡在途而框已消失 = 本地先按掉了 → 作废卡等待 (无卡则 no-op)。
        mootMirrorPicker(a.sessionId);
        // 诊断: 屏上有高亮编号行却没判成 modal = 布局盲区候选 (askq/plan 面板
        // 也长这样, 属正常)。每屏记一次日志, 供远端排查"哨兵为何没反应"。
        if (looksLikePicker(v.screen)) {
          if (a.pickerSentinelFp !== v.screen) {
            a.pickerSentinelFp = v.screen;
            log.info({ target: a.target, tail: v.screen.split("\n").slice(-8).join("\\n").slice(-600) }, "picker sentinel: numbered picker shape on pane but not judged modal");
          }
        } else {
          a.pickerSentinelFp = undefined;
        }
        return;
      }
      if (hasMirrorPicker(a.sessionId)) return; // 审批卡在途, 等点击 / moot
      // 去重按「同一只框里的同一个调用」, 不按整屏原文: 框外的进度行每拍都在变,
      // 拿原文比等于每拍都是新屏 —— 张注定失败或已回执的卡就会被无限重发。
      const call = modalCallFingerprint(v.screen);
      // 认不出调用的框 (只剩问句与选项) 用一个固定键去重: 它本来就没有可比对的内容,
      // 每拍重来只会重复同一条日志 / 同一条告知。
      const seen = call ?? "unknown-modal";
      if (a.pickerSentinelFp === seen) return;
      a.pickerSentinelFp = seen;
      const pick = pickAutoAllowAnswer(parseModalOptions(v.screen));
      if (!pick) {
        // tail 与上面「未判成 modal」分支同款: 远端 (devcloud) 选项文案变体排查靠它,
        // 不必再守着屏抓 capture。
        log.info({ target: a.target, title: v.title, tail: v.screen.split("\n").slice(-8).join("\\n").slice(-600) }, "picker sentinel: modal on pane but not a trustworthy permission picker — leaving it");
        return;
      }
      const ctx = parseConfirmContext(v.screen);
      const policy = pickerPolicy(cfg, cliOf(a), ctx, isAutoWindowActive(a.target));
      if (policy.decision === "leave") {
        log.info({ target: a.target, reason: policy.reason }, "picker sentinel: independent approval left on CLI");
      }
      await dispatchPickerPolicy(policy, {
        deny: async () => {
          if (!valid()) return;
          const result = await pressNativePickerUnlocked(a, call, "no", valid);
          if (result.ok && valid()) a.pickerSentinelFp = undefined; // 已按掉: 同一调用再次弹出要重新发卡
          if (!valid()) return;
          log.info({ target: a.target, reason: policy.reason, result }, "picker sentinel: deny rule");
          sendStandalone(a, `[mirror] 🚫 ${policy.reason}，${result.ok ? "已拒绝 CLI 确认" : `代按失败（${result.reason ?? "未知"}），请回 CLI 处理`}`);
        },
        allow: async () => {
          if (!valid()) return;
          const after = await pressModalIndex(pane, v, pick.index, valid);
          if (!valid()) return;
          if (after.modal) {
            // 没按掉: 去重键换成「按完那只框」的调用身份 — pane 静止就不再重试, 免得往一个
            // 不认识的框里刷数字键; 内容真的变了则按下一次的身份重新判一遍策略。
            a.pickerSentinelFp = modalCallFingerprint(after.screen) ?? after.screen;
            log.warn({ target: a.target, title: after.title, pressed: pick.index }, "picker sentinel: modal still on pane after press");
            return;
          }
          a.pickerSentinelFp = undefined;
          // 默认只留日志, 不下发: danger 档 (danger_mode_skip = 危险名单没命中) /
          // skip_all / 自动窗口 / allow_rule 代按一个本就不危险的确认, 是这套设置的默认
          // 姿态 —— 每按一次贴一条就是刷屏。日志带 toolName 与命令首行, 事后可 grep。
          // 要下发只能由人显式开 approval.pressNotices ("unseen" = 只报入参没看全的,
          // 看不见的尾部判不到, 残余风险在他; "all" = 每次), 不默认逐条。
          log.info({
            target: a.target, title: v.title, via: policy.reason,
            pressed: `${pick.index}. ${pick.label}`,
            toolName: ctx.toolName,
            call: ctx.complete ? undefined : clipLine(ctx.body ?? "", 200),
          }, "picker sentinel: native permission picker auto-allowed");
          if (pressNoticeOf(cfg.approval.pressNotices, ctx, policy.reason)) {
            const unseen = ctx.complete ? "" : "（入参未看全，只按可见正文判档）";
            sendStandalone(a, `[mirror] 🔓 ${policy.reason} 代按了 CLI 原生权限确认${unseen}${v.title ? `「${v.title}」` : ""} → ${pick.index}. ${pick.label}`);
          }
        },
        manual: () => {
          if (!valid()) return;
          if (call === undefined) {
            // 正文里没有任何随调用变化的行 → 人点了也无从核对是不是同一只框。发卡只会
            // 让他反复点到一个注定失败的回执, 所以只告知一次 (去重键在 pickerSentinelFp)。
            log.info({ target: a.target, title: v.title }, "picker sentinel: modal without call identity — not carded");
            sendStandalone(a, `[mirror] 🔒 屏上的确认框认不出调用内容${v.title ? `（${v.title}）` : ""}，请在 CLI 中确认。`);
            return;
          }
          // 卡片路径: fire-and-forget — 长轮询在 flow 里, 哨兵循环不能被一张卡挂住;
          // 防重靠 hasMirrorPicker 槽位 (含代按窗口期, 见 flow 内 finally)。
          log.info({ target: a.target, toolName: ctx.toolName, agent: ctx.agent, reason: policy.reason }, "picker sentinel: forwarding native picker as approval card");
          runMirrorPickerFlow({
            log: log.child({ target: a.target, sessionId: a.sessionId, sub: "picker-card" }),
            client,
            cfg,
            sessionId: a.sessionId,
            chatKey: a.target,
            cwd: a.runningCwd,
            jsonlPath: a.jsonlPath,
            toolName: ctx.toolName,
            toolInput: ctx.toolInput,
            agent: ctx.agent,
            danger: policy.danger,
            singleNote: policy.note,
            voteTimeoutMs: cfg.approval.longPollSec * 1000,
            // Human waiting is outside the lock; the eventual press obtains a new transaction.
            // 按掉的这一只框已经了结: 同一份调用下次再弹出 (比如命令重试) 必须重新发卡,
            // 不能让「这张调用已经发过」的去重键把它静默掉。代按失败则保留去重键 ——
            // 失败说明人已经被告知回 CLI 处理, 重发一张同样的卡只会让他再点一次。
            press: async (what) => {
              const res = await pressNativePicker(a, call, what, guard);
              if (res.ok && guard()) a.pickerSentinelFp = undefined;
              return res;
            },
          }).then((sent) => {
            // 卡没发出去 (WS 断/发送失败): 清指纹, 让下一 tick 对同屏重试发卡,
            // 否则这只框会被指纹永久静默。
            if (!sent && guard()) a.pickerSentinelFp = undefined;
          }).catch((e) => {
            if (guard()) a.pickerSentinelFp = undefined;
            log.warn({ err: (e as Error).message, target: a.target }, "mirror picker flow failed");
          });
        },
      });
    }, { guard });
  };
  const pickerTick = (): void => {
    if (envOf("WEZARD_PICKER_SENTINEL") === "0") return;
    for (const a of byTarget.values()) {
      if (!a.tmuxPane || (cliOf(a) !== "codex" && (!cfg.approval.enabled || readHookMode(cfg.daemon.stateDir) === "cli"))) continue;
      const pane = a.tmuxPane, sid = a.sessionId, gen = a.injectGen ?? 0;
      void maintenance.schedule(`picker:${a.target}`, pane, (signal) => pickerOne(a, pane, sid, gen, signal))
        ?.catch((e: unknown) => {
          if (maintenanceValid(a, pane, sid, gen, maintenance.signal)) a.pickerSentinelFp = undefined;
          // 真实输入抢占维护任务是预期行为 (pane-input canceled), 不是故障。
          const preempted = e instanceof PaneInputError && e.code === "canceled";
          (preempted ? log.debug : log.warn).call(log, { target: a.target, err: (e as Error).message }, "picker sentinel tick failed");
        });
    }
  };
  const pickerTimer = setInterval(() => void pickerTick(), 5_000);

  // 审批卡点击后的代按回调。点击与本地按键之间隔着人的反应时间, 必须重读屏并
  // 校验仍是**同一个调用**的确认框 —— 期间本地按掉旧框又弹了新框的话, 盲按就是
  // 替用户批准了他没看过的东西。比对按调用指纹 (modalCallFingerprint): 框外的
  // 实时进度行/状态栏变化不算变更; 任一侧认不出调用 (undefined) 也不按。
  const pressNativePickerUnlocked = async (
    a: AttachState,
    expectCall: string | undefined,
    what: PickerPress,
    live: () => boolean,
  ): Promise<{ ok: boolean; reason?: string; label?: string }> => {
    if (!live() || !a.tmuxPane || !(await tmuxPaneAlive(a.tmuxPane))) return { ok: false, reason: "pane 已不在" };
    if (cliOf(a) === "codex") return { ok: false, reason: "Codex 原生沙箱审批必须单独处理" };
    const v = await detectModalPicker(a.tmuxPane);
    if (!live()) return { ok: false, reason: "pane 事务已撤回" };
    if (!v.modal) return { ok: false, reason: "确认框已不在（可能已在本地处理）" };
    if (pickerPolicy(cfg, cliOf(a), parseConfirmContext(v.screen), false).decision === "leave") {
      return { ok: false, reason: "独立原生或交互审批，请在 CLI 中处理" };
    }
    // 按调用比对: 认不出就不按 (undefined 也不等), 换框绝不盲按。两种失败要分开说 ——
    // 「认不出」是我们自己核对不了, 「已变更」是屏上的调用真的换了, 给人的处置不同。
    const call = modalCallFingerprint(v.screen);
    if (call === undefined) return { ok: false, reason: "屏上的确认框认不出调用内容，无法核对还是不是同一件事" };
    if (call !== expectCall) return { ok: false, reason: "当前确认框的操作或参数与卡片上那份不同" };
    if (what === "no") {
      await runTmux(["send-keys", "-t", a.tmuxPane, "Escape"]);
      await sleep(MODAL_PRESS_SETTLE_MS);
      const after = await detectModalPicker(a.tmuxPane);
      return after.modal ? { ok: false, reason: "Escape 后确认框仍在" } : { ok: true, label: "Escape" };
    }
    const opts = parseModalOptions(v.screen);
    const bare = opts.find((o) => /^yes\s*$/iu.test(o.label));
    const sess = what === "yes_session" ? opts.find((o) => /^yes,\s/iu.test(o.label)) : undefined;
    const pick = sess ?? bare;
    if (!pick) return { ok: false, reason: "确认框上找不到可按的 Yes 选项" };
    const after = await pressModalIndex(a.tmuxPane, v, pick.index, live);
    return after.modal
      ? { ok: false, reason: `按下 ${pick.index} 后确认框仍在` }
      : { ok: true, label: `${pick.index}. ${pick.label}` };
  };
  const pressNativePicker = async (a: AttachState, call: string | undefined, what: PickerPress, guard: () => boolean) =>
    withPaneInput(a.tmuxPane, (live) => pressNativePickerUnlocked(a, call, what, live), { guard });

  // 调用方持有 pane 输入锁; clear 与 carry 的原生身份探测共用同一条 slash 提交流程。
  const nativeCommands = (target: string, pane: string, codex: boolean, sameProcess: () => Promise<boolean>, sameSession: () => boolean | Promise<boolean>, allowed: () => boolean = () => true) => {
    // 每次 slash 都在同一个物理输入锁里核对空框、idle 与进程; 不借用有补 Enter 的通用注入器。
    const command = async (text: string, before?: () => void): Promise<boolean> => {
      if (!allowed() || !(await sameProcess()) || !(await idleNow(target))) return false;
      const input = await readPaneInput(pane);
      if (!input.box.known || input.box.body || paneIsBusy(input.cap) || isModalPane(input.cap).modal) return false;
      if (!(await sameSession())) return false;
      if (!(await sameProcess())) return false;
      if (!allowed()) return false;
      before?.();
      if (!allowed()) return false;
      if (!(await runTmux(["send-keys", "-t", pane, "-l", text])).ok) return false;
      for (const end = Date.now() + 3000; Date.now() < end; await sleep(50)) {
        const typed = await readPaneInput(pane);
        if (!(await sameProcess()) || await isBusy(target)) return false;
        if (!(await sameSession())) return false;
        // Codex 的 slash 菜单会暂时藏掉 model/cwd 状态行, 只留精确命令框与 queue footer。
        const rows = typed.cap.trimEnd().split("\n");
        const end = rows.length - 1;
        const slashBox = codex && /^\s*tab to queue message(?:\s|$)/u.test(rows[end] ?? "")
          && !rows[end - 1]?.trim() && !rows[end - 3]?.trim() && rows[end - 2]?.trim() === `› ${text}`;
        if (((typed.box.known && typed.box.body === text) || slashBox) && !paneIsBusy(typed.cap)) {
          if (!allowed()) return false;
          return (await runTmux(["send-keys", "-t", pane, "Enter"])).ok;
        }
      }
      return false;
    };
    const emptyComposer = async (): Promise<boolean> => {
      const input = await readPaneInput(pane);
      return input.box.known && !input.box.body && !paneIsBusy(input.cap) && !isModalPane(input.cap).modal;
    };
    const statusId = async (): Promise<string | undefined> => {
      const before = await runTmux(["capture-pane", "-t", pane, "-p", "-J", "-S", "-200"]);
      if (!before.ok || !(await command("/status"))) return undefined;
      for (const end = Date.now() + 5000; Date.now() < end; await sleep(100)) {
        const screen = await runTmux(["capture-pane", "-t", pane, "-p", "-J", "-S", "-200"]);
        if (!screen.ok || !(await sameProcess())) return undefined;
        const lastStatus = [...screen.stdout.matchAll(/(?:^|\n)(?:›\s*)?\/status\s*\n/gu)].at(-1);
        const id = [...screen.stdout.matchAll(/\bSession:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gu)].at(-1);
        if (screen.stdout !== before.stdout && lastStatus && id && id.index! > lastStatus.index! && await emptyComposer()) return id[1];
      }
      return undefined;
    };
    return { command, emptyComposer, statusId };
  };

  const verifyClearContext: MirrorBridge["verifyClearContext"] = async (target, clear) => {
    const a = byTarget.get(target);
    if (!a || !clear.nextSid || !clear.panePid || a.tmuxPane !== clear.pane || a.sessionId !== clear.nextSid || await panePidOf(clear.pane) !== clear.panePid) return false;
    const backend = backendForPath(a.jsonlPath);
    if (isClaudeFamily(backend.name)) {
      const actual = sessionOnPane(backend.homeDir, clear.pane);
      return actual?.pid === clear.pid && actual.sessionId === clear.nextSid;
    }
    if (backend.name === "codex" && codexSessionForPane(clear.pane)?.sessionId !== clear.nextSid) return false;
    const ps = await psSnap();
    if (backend.name === "codebuddy") {
      // 进程还是那个进程 + 它自己报的会话仍是清空后那个 —— 注册表的 sid 在 /clear 之后
      // 永远停在进程启动时那一个, 不能拿它比对。
      if (registeredPidUnder(clear.panePid, liveSessionPids(backend.homeDir), ps.kids) !== clear.pid) return false;
      const endpoint = codebuddyEndpointOf(backend.homeDir, clear.pid);
      return !!endpoint && await codebuddyLiveSid(endpoint) === clear.nextSid;
    }
    const executable = backend.name === "codex" ? "codex" : basename(backend.bin);
    const pids = new Set([...ps.commands].filter(([, command]) => basename(command) === executable).map(([pid]) => pid));
    return registeredPidUnder(clear.panePid, pids, ps.kids) === clear.pid;
  };

  const verifyClearInput = async (target: string, clear: ClearAttempt, phase: "paste" | "submit", allowed: () => boolean): Promise<boolean> => {
    if (!allowed() || !(await verifyClearContext(target, clear))) return false;
    const a = byTarget.get(target)!;
    if (phase === "paste" && backendForPath(a.jsonlPath).name === "codex") {
      // 本机 Codex 不触发 SessionStart; 同 PID 原生 /new 也会让旧映射失真。
      // brief 尚未粘贴时用 /status 重取当前 ID; submit 阶段由原进程 + 原框内容核验保护。
      const { statusId } = nativeCommands(target, clear.pane, true, () => verifyClearContext(target, clear), () => true, allowed);
      return await statusId() === clear.nextSid && await verifyClearContext(target, clear) && allowed();
    }
    return true;
  };

  /** 原地 /clear 的准入: 只回答「这个后端清完之后我们认不认得出来」。claude/codex 一直
   *  认得; codebuddy 的注册表在 /clear 之后不更新 sid, 只有它自己的控制端点能作证 ——
   *  端点不在 (版本偏旧) 或它说的会话跟绑定对不上, 就不能清。 */
  const nativeClearSupport: MirrorBridge["nativeClearSupport"] = async (target) => {
    const a = byTarget.get(target);
    const backend = a ? backendForPath(a.jsonlPath) : undefined;
    // 其它后端沿用原判据 (清完认得出), 这里一个字都不改。
    if (!backend || backend.name !== "codebuddy") return { ok: true };
    // pane 还没起来 (睡着 / 还没 spawn): 没有进程可问, 也就没有结论可下 —— 交接自己会先把
    // 它叫醒, 真正的判据在 clearContext 里 (那时端点已在)。
    if (!a?.tmuxPane || !(await tmuxPaneAlive(a.tmuxPane))) return { ok: true };
    const panePid = await panePidOf(a.tmuxPane);
    const ps = await psSnap();
    const pid = panePid ? registeredPidUnder(panePid, liveSessionPids(backend.homeDir), ps.kids) : undefined;
    if (!pid) return { ok: false, reason: "认不出 pane 里的 codebuddy 进程" };
    const endpoint = codebuddyEndpointOf(backend.homeDir, pid);
    if (!endpoint) return { ok: false, reason: "这个 codebuddy 进程没有本地控制端点 — 无法核验 /clear 是否完成" };
    const live = await codebuddyLiveSid(endpoint);
    if (!live) return { ok: false, reason: "codebuddy 的本地端点没有报出当前会话 — 无法核验 /clear 是否完成" };
    if (live !== a.sessionId) return { ok: false, reason: `pane 里跑的是会话 ${live}, 绑定的是 ${a.sessionId} — 原生切过会话, 拒绝凭错的现场清空` };
    return { ok: true };
  };

  const processIdentity: MirrorBridge["processIdentity"] = async (target) => {
    const a = byTarget.get(target);
    if (!a?.tmuxPane) return undefined;
    const panePid = await panePidOf(a.tmuxPane);
    if (!panePid) return undefined;
    const backend = backendForPath(a.jsonlPath);
    const pid = isClaudeFamily(backend.name) ? sessionOnPane(backend.homeDir, a.tmuxPane)?.pid : undefined;
    return `${a.tmuxPane}:${panePid}:${pid ?? ""}`;
  };
  const clearContext: MirrorBridge["clearContext"] = async (target, attempt, submitted, guard = () => true) => {
    if (!guard()) return { ok: false, reason: "handoff continuation authority withdrawn; no input" };
    const a = byTarget.get(target);
    if (!a?.tmuxPane) return { ok: false, reason: "handoff requires the original live pane; no respawn" };
    const backend = backendForPath(a.jsonlPath);
    const pane = a.tmuxPane;
    const valid = (): boolean => guard() && byTarget.get(target) === a && a.tmuxPane === pane;
    try {
      return await withPaneInput(pane, async (live) => {
        const codex = backend.name === "codex";
        const nativePid = async (): Promise<number | undefined> => {
          const root = await panePidOf(pane);
          if (!root) return undefined;
          if (isClaudeFamily(backend.name)) return sessionOnPane(backend.homeDir, pane)?.pid;
          const ps = await psSnap();
          if (backend.name === "codebuddy") return registeredPidUnder(root, liveSessionPids(backend.homeDir), ps.kids);
          const executable = codex ? "codex" : basename(backend.bin);
          return registeredPidUnder(root, new Set([...ps.commands].filter(([, command]) => basename(command) === executable).map(([pid]) => pid)), ps.kids);
        };
        const pid = await nativePid();
        const panePid = await panePidOf(pane);
        if (!pid || !panePid || !(await tmuxPaneAlive(pane))) return { ok: false, reason: "original CLI process identity is unavailable" };
        const original = sessionOnPane(backend.homeDir, pane);
        // codebuddy 的会话身份不在注册表 (它 /clear 之后不更新), 只在这个进程自己的控制端点上。
        const cbEndpoint = backend.name === "codebuddy" ? codebuddyEndpointOf(backend.homeDir, pid) : undefined;
        const cbLive = async (): Promise<string | undefined> => (cbEndpoint ? codebuddyLiveSid(cbEndpoint) : undefined);
        const queuedCwd = chatCwdFallback(target).pending || a.pendingCwd;
        const pendingCwd = queuedCwd || attempt?.workspaceCwd || "";
        const workspaceStillNeedsHandoff = pendingCwd && (expandHome(pendingCwd) !== expandHome(a.runningCwd) || (!!attempt && a.sessionId !== attempt.sid));
        if (workspaceStillNeedsHandoff) {
          const prior = attempt ?? { pane, pid, panePid, sid: a.sessionId, at: Date.now(), workspaceCwd: pendingCwd };
          const actualCwd = (binding: typeof a): string => expandHome(binding.runningCwd.trim());
          const processEvidence = async (binding: typeof a): Promise<ClearAttempt | undefined> => {
            if (!binding.tmuxPane || !binding.sessionId || actualCwd(binding) !== expandHome(pendingCwd)) return undefined;
            const nextPanePid = await panePidOf(binding.tmuxPane);
            if (!nextPanePid) return undefined;
            const nextBackend = backendForPath(binding.jsonlPath);
            let nextPid: number | undefined;
            if (isClaudeFamily(nextBackend.name)) {
              const session = sessionOnPane(nextBackend.homeDir, binding.tmuxPane);
              if (session?.sessionId === binding.sessionId) nextPid = session.pid;
            }
            if (!isClaudeFamily(nextBackend.name)) {
              const ps = await psSnap();
              const executable = nextBackend.name === "codex" ? "codex" : basename(nextBackend.bin);
              const processIds = nextBackend.name === "codebuddy"
                ? liveSessionPids(nextBackend.homeDir)
                : new Set([...ps.commands].filter(([, command]) => basename(command) === executable).map(([childPid]) => childPid));
              nextPid = registeredPidUnder(nextPanePid, processIds, ps.kids);
              if (nextBackend.name === "codex" && codexSessionForPane(binding.tmuxPane)?.sessionId !== binding.sessionId) nextPid = undefined;
            }
            return nextPid ? { ...prior, pane: binding.tmuxPane, pid: nextPid, panePid: nextPanePid, nextSid: binding.sessionId } : undefined;
          };

          // A queued workspace switch must replace the CLI process, not clear its
          // context in place. Persist the old process identity before spawning so
          // a daemon reload can distinguish an unapplied switch from a completed one.
          if (attempt?.nextSid) {
            return await verifyClearContext(target, attempt)
              ? { ok: true }
              : { ok: false, reason: "new workspace handoff process/session changed; refusing brief replay" };
          }
          const current = byTarget.get(target);
          if (!current) return { ok: false, reason: "workspace handoff attachment disappeared" };
          if (current.sessionId !== prior.sid) {
            const recovered = await processEvidence(current);
            if (!recovered) return { ok: false, reason: "workspace handoff changed session without a verifiable pending-cwd process" };
            submitted(recovered);
            if (prior.pane !== recovered.pane) await runTmux(["kill-pane", "-t", prior.pane]);
            return { ok: true };
          }
          if (current.tmuxPane !== prior.pane || pid !== prior.pid || panePid !== prior.panePid) {
            return { ok: false, reason: "original pane/CLI process changed before workspace handoff" };
          }
          let durable = attempt ?? prior;
          if (!attempt || !attempt.workspaceCwd || !attempt.spawnSid) {
            const actualSid = codex ? codexSessionForPane(pane)?.sessionId : original?.sessionId;
            if ((isClaudeFamily(backend.name) || codex) && actualSid !== prior.sid) return { ok: false, reason: "original session changed before workspace handoff" };
            durable = { ...prior, workspaceCwd: pendingCwd, spawnSid: attempt?.spawnSid ?? prior.spawnSid ?? randomUUID() };
            submitted(durable);
          }
          const spawnSid = durable.spawnSid ?? randomUUID();
          if (!durable.spawnSid) { durable = { ...durable, spawnSid }; submitted(durable); }
          if (!live() || !valid() || !guard()) return { ok: false, reason: "workspace handoff permission withdrawn before respawn" };
          // A daemon may have died after tmux launched the stable session but
          // before attach() persisted it. Recover that pane by its durable SID.
          const backendForSpawn = resolveCliBackend(cfg.wrc);
          const orphan = isClaudeFamily(backendForSpawn.name)
            ? readRegistry(backendForSpawn.homeDir).find((s) => s.sessionId === spawnSid && s.pane && s.pid > 0)
            : undefined;
          const codexOrphan = backendForSpawn.name === "codex" ? await (async () => {
            const panes = await runTmux(["list-panes", "-a", "-F", "#{pane_id}"]);
            if (!panes.ok) return undefined;
            for (const candidate of panes.stdout.split("\n").map((s) => s.trim()).filter(Boolean)) {
              const [tag, session] = await Promise.all([
                runTmux(["show-options", "-p", "-t", candidate, "-v", "@wezard_handoff_id"]),
                Promise.resolve(codexSessionForPane(candidate)),
              ]);
              if (tag.ok && tag.stdout.trim() === spawnSid && session?.sessionId) return session;
            }
            return undefined;
          })() : undefined;
          const recovery = orphan ? { pane: orphan.pane, sessionId: orphan.sessionId,
            jsonlPath: join(projectDirFor(a.jsonlPath, expandHome(pendingCwd)), `${orphan.sessionId}.jsonl`) } : codexOrphan;
          let launchedCwd = "";
          if (recovery && await tmuxPaneAlive(recovery.pane)) {
            const session = await runTmux(["display-message", "-p", "-t", recovery.pane, "#{session_name}"]);
            const attached = attach({ sessionId: recovery.sessionId, jsonlPath: recovery.jsonlPath, target, tmuxPane: recovery.pane,
              tmuxSession: session.ok ? session.stdout.trim() : "", cwd: pendingCwd, model: "", effort: "", pendingCwd: "" });
            if (!attached.ok) return { ok: false, reason: `recovered workspace pane could not bind: ${attached.reason}` };
            launchedCwd = pendingCwd;
          } else {
            let spawned: Awaited<ReturnType<typeof newSession>> | undefined;
            for (let retry = 0; retry < 3; retry++) {
              spawned = await newSession(target, displayName(target) || target, {
                cwd: pendingCwd, guard, preservePrevious: true, sessionId: spawnSid, handoffId: spawnSid,
              });
              if (spawned.ok || !guard()) break;
              if (retry < 2) await sleep(500 * (retry + 1));
            }
            if (!spawned?.ok) return { ok: false, reason: `new workspace CLI failed to start: ${spawned?.reason ?? "unknown"}` };
            launchedCwd = spawned.cwd ?? "";
          }
          const next = byTarget.get(target);
          const evidence = next && launchedCwd && expandHome(launchedCwd) === expandHome(pendingCwd)
            ? await processEvidence(next)
            : undefined;
          if (!evidence) return { ok: false, reason: "new CLI did not confirm the requested workspace and session" };
          submitted(evidence);
          if (prior.pane !== evidence.pane) {
            // attach() replaced the target binding; kill the former pane only
            // after the replacement process and binding have both been verified.
            await runTmux(["kill-pane", "-t", prior.pane]);
          }
          log.info({ target, oldSessionId: prior.sid, sessionId: evidence.nextSid, cwd: launchedCwd }, "handoff: pending workspace applied in fresh CLI process");
          return { ok: true };
        }
        // Native /clear is separately restricted to backends with verified
        // completion; pending workspace switches use fresh-process evidence above.
        if (!(isClaudeFamily(backend.name) || backend.name === "codex" || backend.name === "codebuddy")) return { ok: false, reason: `${backend.name} native /clear completion is not verified; pane unchanged` };
        // 没有端点就没有 codebuddy 的完成核验 —— 一个按下去却认不出结果的 /clear 是纯破坏。
        if (backend.name === "codebuddy" && !cbEndpoint) return { ok: false, reason: "codebuddy process endpoint unavailable; native /clear not verifiable; pane unchanged" };
        let transaction = attempt ?? { pane, pid, panePid, sid: a.sessionId, at: Date.now() };
        if (transaction.pane !== pane || transaction.pid !== pid || (transaction.panePid && transaction.panePid !== panePid)) return { ok: false, reason: "original pane/CLI process changed; refusing /clear" };
        const sameProcess = async (): Promise<boolean> => live() && valid() && await nativePid() === transaction.pid && await panePidOf(pane) === panePid;
        // codebuddy 的「同一个会话」也由端点回答: 注册表认不出 pane, 读了也是 undefined。
        const sameSession = async (): Promise<boolean> => codex
          ? true
          : backend.name === "codebuddy" ? await cbLive() === transaction.sid
          : (sessionOnPane(backend.homeDir, pane)?.sessionId === transaction.sid && sessionOnPane(backend.homeDir, pane)?.status === "idle");
        const { command, emptyComposer, statusId } = nativeCommands(target, pane, codex, sameProcess, sameSession, guard);
        if (!attempt) {
          const actualSid = codex ? await statusId() : backend.name === "codebuddy" ? await cbLive() : original?.sessionId;
          if (actualSid !== transaction.sid) return { ok: false, reason: "native pane session changed/unconfirmed before /clear; refusing to clear an unbound context" };
          // 凭证先于第一下 /clear 按键落盘; reload 只核验原生状态, 绝不再次清空。
          if (!(await command("/clear", () => submitted(transaction)))) return { ok: false, reason: "native /clear submission unconfirmed; no retry" };
        }
        if (codex) {
          let empty = false;
          for (const end = Date.now() + 5000; Date.now() < end; await sleep(100)) {
            if (!(await sameProcess())) return { ok: false, reason: "Codex CLI process changed during /clear" };
            if (await emptyComposer()) { empty = true; break; }
          }
          const nextSid = empty ? await statusId() : undefined;
          if (!nextSid || nextSid === transaction.sid || (transaction.nextSid && transaction.nextSid !== nextSid)) return { ok: false, reason: "Codex native /status did not confirm the cleared thread; no retry" };
          if (sidsClaimedByOthers(target).has(nextSid)) return { ok: false, reason: "native Codex thread belongs to another wizard" };
          transaction = { ...transaction, nextSid };
          submitted(transaction);
          const actualRollout = () => codexSessions(expandHome(backend.projectsDir), expandHome(a.runningCwd)).find((s) => s.sessionId === nextSid);
          // 空 thread 不会先写 rollout; /rename 原生持久化当前 thread, 不发模型消息、不另起 thread。
          if (!actualRollout() && !(await command(`/rename ${displayName(target).replace(/[\r\n]/gu, " ") || "wezard"}`))) return { ok: false, reason: "Codex /rename persistence unconfirmed; thread preserved" };
          let rollout = actualRollout();
          for (const end = Date.now() + 5000; !rollout && Date.now() < end; await sleep(100)) rollout = actualRollout();
          // rename 和 metadata 扫描之间仍可能有人原生切 thread; 最后再读当前 ID, 不绑错现场。
          if (!rollout || await statusId() !== nextSid || !(await sameProcess())) return { ok: false, reason: "Codex current thread/actual rollout metadata not confirmed; refusing binding" };
          recordCodexPaneSession({ sessionId: nextSid, jsonlPath: rollout.jsonlPath, cwd: a.runningCwd, pane, startedAt: transaction.at }, cfg.daemon.stateDir);
          if (a.sessionId !== nextSid) migrateAttachment(a, nextSid, rollout.jsonlPath, 0, true);
          log.info({ target, pane, pid, panePid, oldSessionId: transaction.sid, sessionId: nextSid, jsonlPath: rollout.jsonlPath }, "handoff: Codex native clear/status/rename confirmed in original CLI process");
          return { ok: true };
        }
        if (backend.name === "codebuddy") {
          // 完成只有这个进程自己说得准: /clear 之后端点上的会话换成新的, 同目录同时多出
          // 一份 <newSid>.jsonl (首条是人类行被 /clear 顶掉的那几条兄弟记录)。注册表在这
          // 里一个字都不会变 —— 别拿它当判据。
          for (const end = Date.now() + 20_000; Date.now() < end; await sleep(250)) {
            if (!(await sameProcess())) return { ok: false, reason: "codebuddy CLI process changed during /clear" };
            const nextSid = await cbLive();
            if (!nextSid || nextSid === transaction.sid) continue;
            const nextPath = join(dirname(a.jsonlPath), `${nextSid}.jsonl`);
            // 绑定要 tail 的文件必须已经落盘; 还没写出来就接着等, 不先绑一个空壳。
            if (!existsSync(nextPath)) continue;
            if (sidsClaimedByOthers(target).has(nextSid)) return { ok: false, reason: "codebuddy native session belongs to another wizard" };
            if (transaction.nextSid && transaction.nextSid !== nextSid) return { ok: false, reason: "codebuddy native session changed after clear confirmation" };
            transaction = { ...transaction, nextSid };
            submitted(transaction);
            if (a.sessionId !== nextSid) migrateAttachment(a, nextSid, nextPath, 0, true);
            log.info({ target, pane, pid, panePid, oldSessionId: transaction.sid, sessionId: nextSid, jsonlPath: nextPath }, "handoff: codebuddy native /clear confirmed by process endpoint");
            return { ok: true };
          }
          return { ok: false, reason: "codebuddy native /clear completion unconfirmed; original pane preserved, brief retained, no retry" };
        }
        for (const end = Date.now() + 20_000; Date.now() < end; await sleep(200)) {
          if (!(await sameProcess())) return { ok: false, reason: "CLI process changed during /clear" };
          const current = sessionOnPane(backend.homeDir, pane);
          if (!current || current.sessionId === transaction.sid || current.status !== "idle" || !(await emptyComposer())) continue;
          if (sidsClaimedByOthers(target).has(current.sessionId)) return { ok: false, reason: "native session identity belongs to another wizard" };
          if (transaction.nextSid && transaction.nextSid !== current.sessionId) return { ok: false, reason: "Claude native session changed after clear confirmation" };
          transaction = { ...transaction, nextSid: current.sessionId };
          submitted(transaction);
          if (a.sessionId !== current.sessionId) migrateAttachment(a, current.sessionId, join(dirname(a.jsonlPath), `${current.sessionId}.jsonl`), 0, true);
          log.info({ target, pane, pid, panePid, oldSessionId: transaction.sid, sessionId: current.sessionId }, "handoff: native /clear confirmed in original CLI process");
          return { ok: true };
        }
        return { ok: false, reason: "native /clear completion unconfirmed; original pane preserved, brief retained, no retry" };
      }, { guard: valid, timeoutMs: 60_000 });
    } catch (e) { return { ok: false, reason: String(e) }; }
  };

  return {
    attach,
    processIdentity,
    clearContext,
    nativeClearSupport,
    verifyClearContext,
    chatTargets,
    peers,
    foreignPeers,
    worldPeers,
    resolvePeerTag,
    chatRoster,
    peekTurns,
    isBusy,
    idleNow,
    paneAliveFor,
    parkedNow,
    inFlight: inFlightNow,
    idleVerdict,
    untilIdle,
    setModel: async (target, wanted, scope) => {
      const a = byTarget.get(target);
      if (!a?.tmuxPane || !(await tmuxPaneAlive(a.tmuxPane))) return { ok: false, reason: "它没有活着的 pane —— 模型是在 pane 里切的, 先叫醒它" };
      if (backendForPath(a.jsonlPath).name === "codex") return { ok: false, reason: "Codex 运行中的模型请在终端 /model 切换；新开会话可指定 model" };
      const r = await selectModel(a.tmuxPane, wanted, log.child({ sub: "set-model", target }), scope);
      if (r.ok && r.applied) {
        a.model = r.applied;
        const rec = deps.store.get(target);
        if (rec) deps.store.set(target, { ...rec, model: r.applied });
      }
      return r;
    },
    setEffort: async (target, effort) => {
      const a = byTarget.get(target);
      if (!a?.tmuxPane || !(await tmuxPaneAlive(a.tmuxPane))) return { ok: false, reason: "它没有活着的 pane —— 档位是在 pane 里切的, 先叫醒它" };
      if (backendForPath(a.jsonlPath).name === "codex") return { ok: false, reason: "Codex 运行中的推理强度请在终端 /model 切换；新开会话可指定 effort" };
      const r = await selectEffort(a.tmuxPane, effort, log.child({ sub: "set-effort", target }));
      if (r.ok && r.applied) {
        a.effort = r.applied;
        const rec = deps.store.get(target);
        if (rec) deps.store.set(target, { ...rec, effort: r.applied });
      }
      return r;
    },
    transcripts: () =>
      allTargets().flatMap((target) => {
        const jsonlPath = jsonlOf(target);
        if (!jsonlPath) return [];
        let mtime = 0;
        try { mtime = statSync(jsonlPath).mtimeMs; } catch { /* not written yet */ }
        return [{ target, jsonlPath, mtime }];
      }),
    lastText,
    lastReply: replySince,
    replyToPeer: replyToPeerSince,
    paneLive: paneLiveOf,
    paneState,
    restored,
    isOpenBubbleQuote,
    status: () => {
      const list = Array.from(bySessionId.values()).map((a) => ({
        sessionId: a.sessionId,
        jsonlPath: a.jsonlPath,
        target: a.target,
      }));
      return { attached: list.length > 0, mirrors: list };
    },
    resolveToolDetail,
    onCardAction,
    hasMirrorTarget: (principal) => {
      if (byTarget.has(principal)) return true;
      // 出生中 (newSession / clone 还没 attach): 已经有一个在路上了, 问的人别再起第二个 ——
      // 投递经 boundOrRestored 等它落定。
      if (birthing(principal)) return true;
      // Lazy: a persisted binding counts as "attached" if its transcript is
      // still on disk. The actual re-attach happens on dispatch (async).
      const rec = deps.store.get(principal);
      if (!rec) return false;
      if (existsSync(expandHome(rec.jsonlPath))) return true;
      // 还没写 transcript (刚起、没收到第一句话) 但 pane 还活着: 那块 pane 拥有 rec.sessionId,
      // 下一条消息由 restore 认回 ("live pane, transcript not written yet")。只看 transcript
      // 会判无 → 门再起一个 pane, 旧会话被换掉 (2026-11-28 现场)。同步问不了 tmux, 用绑定时
      // 补存的 shell pid / CLI pid 探活; pid 复用的误判由 restore 的窗口名+pid 核对兜住。
      if (!(rec.tmuxPane ?? "").trim()) return false;
      return [Number(rec.tmuxPid), Number(rec.cliPid)].some((pid) => Number.isInteger(pid) && pid > 1 && pidAlive(pid));
    },
    targetForSession: (sessionId) => {
      // Live attach is the fast path. Fall back to scanning persisted store:
      // an MCP tool (e.g. `set_workspace`) called from a claude that isn't mirror-attached
      // would otherwise miss here and silently retarget to defaultChat — that
      // bug stranded pendingCwd on the wrong principal. Store keeps each
      // target's sessionId in sync via migrate/attach/setPendingCwd writes.
      const live = bySessionId.get(sessionId)?.target;
      if (live) return live;
      const all = deps.store.all();
      for (const [target, rec] of Object.entries(all)) {
        if (rec.sessionId === sessionId) return target;
      }
      return undefined;
    },
    targetForPane: (tmuxPane) => {
      const pane = (tmuxPane ?? "").trim();
      if (!pane) return undefined;
      for (const a of bySessionId.values()) {
        if (a.tmuxPane === pane) return a.target;
      }
      for (const [target, rec] of Object.entries(deps.store.all())) {
        if ((rec.tmuxPane ?? "") === pane) return target;
      }
      return undefined;
    },
    terminateLiveStream: (sessionId) => {
      const a = bySessionId.get(sessionId);
      if (!a) return;
      if (a.liveStream && !a.liveStream.closed) {
        log.info({ sessionId, turnId: a.liveStream.turnId }, "approval click — terminating liveStream");
        void finalizeStream(a, a.liveStream);
      }
      // Promote AWAITING_APPR → STREAMING on any approval click (allow / deny /
      // allow_window — claude resumes after each, producing tool_result + text
      // that need a stream destination). If frame is stale (>~6min from inbound),
      // the first flushStream will reject, mark s.dead=true, and subsequent items
      // route to standalone via the existing :1206 fall-through. Self-healing.
      if (a.outbound?.kind === "awaiting_appr") {
        if (discardUnownedOutbound(a, a.outbound)) return;
        const { frame, streamId, eventId } = a.outbound;
        a.outbound = undefined;
        const s = openStream(a, frame, streamId, eventId);
        a.liveStream = s;
        log.info({ sessionId, turnId: s.turnId }, "outbound: AWAITING_APPR → STREAMING (approved)");
      }
    },
    // 解决"卡片先于思考过程到达 WeCom"的赛跑: hook 触发的 /approve 直接走
    // client.sendMessage 发卡, 而 mirror 这条管道里同一 turn 的 text/tool_use 还
    // 可能卡在三处 — DEFERRED 的 buf、standaloneBuf 的 3s 防抖、liveStream 的
    // 250ms flush。逐一强制 drain, 再 await standalonePending FIFO, 让发卡前 mirror
    // 已经把"为什么发这张卡"推完。
    flushBeforeCard: async (sessionId, expect) => {
      const a = bySessionId.get(sessionId);
      if (!a) return;
      // 1) fs.watch 通常即时, 但本调用是发卡前最后一道屏障 — 主动拽一次 tail,
      //    把刚落盘的 assistant 行(可能含 text + tool_use)立刻喂给 onItem。
      //    若 caller 给了 expect, 进一步轮询 drain 直到对应 tool_use 落盘 —
      //    Claude Code 的 jsonl 写入相对 hook fire 有 tens-to-hundreds ms 的
      //    异步抖动, 单次 drain 经常抓空, 最终用户先看到卡再看到为什么。
      const expectSig = expect ? toolUseSig(expect.toolName, expect.toolInput) : "";
      if (expectSig) {
        const deadline = Date.now() + cfg.wrc.mirror.flushBeforeCardWaitMs;
        let polls = 0;
        while (Date.now() < deadline) {
          try { a.tail.drain(); } catch (e) { log.warn({ sessionId, err: (e as Error).message }, "flushBeforeCard tail drain failed"); }
          if (a.recentToolSigs.has(expectSig)) break;
          polls++;
          await sleep(50);
        }
        if (!a.recentToolSigs.has(expectSig)) {
          log.warn({ sessionId, polls, toolName: expect?.toolName }, "flushBeforeCard wait timed out — sending card without sig confirm");
        } else if (polls > 0) {
          log.info({ sessionId, polls, toolName: expect?.toolName }, "flushBeforeCard waited for tool_use to materialize");
        }
      } else {
        try { a.tail.drain(); } catch (e) { log.warn({ sessionId, err: (e as Error).message }, "flushBeforeCard tail drain failed"); }
      }
      // 1.5) 门控 tool_use 始终没在 jsonl 落盘 → CC 把整条 tool-terminated turn 攒着
      //     等工具 resolve 才 flush(而工具正卡在这张卡上), 前言此刻既不在 jsonl 也
      //     不在 hook 的 transcript_tail 里, 只剩活着的 pane 有。抠出来先推, 稍后
      //     jsonl 落盘 tail 出来的同一条由 isOwnAssistantSend 抑制。
      const sigConfirmed = expectSig !== "" && a.recentToolSigs.has(expectSig);
      if (expect && !sigConfirmed) {
        await sendPanePreamble(a);
      }
      // 2) DEFERRED 状态如果还在 buffering(needsApproval 因任何原因没触发就走到这),
      //    这里手动提升 → 立刻把 buf 当 standalone 推出, 进入 AWAITING_APPR。
      if (a.outbound?.kind === "deferred" && a.outbound.buf.length > 0) {
        promoteToStandalone(a);
      }
      // 3) standalone 防抖里 (3s 默认) 还压着的合并文案 — 强制立刻发。
      if (a.standaloneBuf) {
        clearTimeout(a.standaloneBuf.timer);
        flushStandalone(a);
      }
      // 4) liveStream 半成品: 当前 acc 里有内容但还没 flush 出去 — 同步刷一刀,
      //    保留 stream 不 finalize (后续 tool_result 还要继续 append 同一气泡)。
      const ls = a.liveStream;
      if (ls && !ls.closed && !ls.dead && ls.acc && ls.acc !== ls.lastSent) {
        if (ls.flushTimer) {
          clearTimeout(ls.flushTimer);
          ls.flushTimer = undefined;
        }
        await flushStream(ls);
      }
      // 5) 上面的 sendStandalone 都串在 standalonePending FIFO 上, 等它把 WeCom
      //    投递落地, 才算前奏到位 — 这步是关键, 确保返回时卡片可以安心发。
      try {
        await a.standalonePending;
      } catch {
        // 队列内单条失败已在 sendStandalone 里 warn 过, 这里吞掉, 不阻塞发卡。
      }
    },
    injectText: async (target, text, opts) => {
      // Lazy restore, same as dispatch: a peer session that hasn't been talked
      // to in this process lifetime (or any session after a reload) has an empty
      // in-memory slot but a perfectly good persisted binding. Without this, an
      // agent driving a cold sibling gets "not attached" for a live pane.
      const permission = (): boolean => !opts?.guard || opts.guard();
      const denied = { ok: false as const, retryable: true, reason: "inject permission withdrawn before respawn/binding" };
      if (!text.trim()) return { ok: false, retryable: true, reason: "empty text" };
      if (!permission()) return denied;
      const a = await boundOrRestored(target, permission);
      if (!permission()) return denied;
      // A missing binding cannot recover on retry; let receipts escalate. 出生窗口例外 (unattachedVerdict)。
      if (!a) return unattachedVerdict(!!deps.store.get(target), birthing(target));
      if (opts?.handoff && !(await verifyClearContext(target, opts.handoff))) return { ok: false, retryable: false, reason: "original cleared CLI process/session changed; handoff carry withheld" };
      const sid = a.sessionId;
      const generation = a.injectGen ?? 0;
      const permitted = (): boolean => permission() && byTarget.get(target) === a && a.sessionId === sid && (a.injectGen ?? 0) === generation;
      if (!a.tmuxPane) {
        const recovered = await codexPaneForTranscript(a.jsonlPath);
        if (!permitted()) return denied;
        if (!a.tmuxPane) a.tmuxPane = recovered;
      }
      const probedPane = a.tmuxPane;
      const probe = a.tmuxPane ? await probePane(a.tmuxPane, a.jsonlPath) : ({ state: "gone" } as const);
      if (!permitted() || a.tmuxPane !== probedPane) return denied;
      // tmux 没给出定论 (server 卡住时 display-message 会超时): 既不能贴 (不知道往哪贴),
      // 也不能重生 —— pane 很可能好端端的。按「稍后重发」交回去: 超时是分钟级的偶发, 重发
      // 几乎总能落地, 而重生的代价是这个会话被整个换掉。
      if (probe.state === "unknown") {
        log.warn({ target, sessionId: sid, pane: a.tmuxPane }, "injectText: pane 探活无定论 (tmux 无响应), 不重生");
        return { ok: false, retryable: true, reason: "tmux 探活无定论 (server 可能卡住), 未重生 pane, 稍后重发即可" };
      }
      // 同 dispatch: 只有刚生 / 刚重生的 pane 才要冷启动的宽限 —— 对一个热着、正忙的 pane 贴 `now`
      // 也按冷启动等 idle 至多 15s, 「不等不打断」就成了「晚 15–20s 才进」(handoff-owe 的竞态即此)。
      let fresh = a.justSpawned === true;
      if (probe.state !== "session") {
        if (opts?.noRespawn) return { ok: false, retryable: false, reason: "original CLI is unavailable; handoff never respawns" };
        const respawnCli = backendForPath(a.jsonlPath).name;
        // Checked before the warn: callers like the room pump retry every 30s,
        // and a "respawning" line per round for a pane that will never be born
        // reads as churn that isn't happening.
        const missing = resumeTranscriptMissing(a.jsonlPath, respawnCli);
        if (missing) return { ok: false, retryable: false, reason: `respawn skipped: ${missing}` };
        const refusal = respawnRefusal(a);
        if (refusal) return { ok: false, retryable: true, reason: `respawn 已熔断: ${refusal}` };
        log.warn({ target, sessionId: sid, oldPane: a.tmuxPane, why: probe.state }, "injectText: pane not alive, respawning");
        // Same resume-fork hazard as dispatch: snapshot before spawn, re-bind
        // onto the forked jsonl once it appears (EOF offset — fork is seeded).
        const resumeBaseline = listJsonls(dirname(a.jsonlPath));
        const charter = charterFor(target, { cwd: a.runningCwd, cli: respawnCli });
        const r = await spawnTmuxClaude({ cfg, log: log.child({ sub: "respawn-init", sessionId: sid }), resumeSessionId: sid, windowName: displayName(target) || target, cwdOverride: a.runningCwd, cli: respawnCli, ...respawnSpec(a), systemPrompt: charter });
        if (!r.ok || !r.tmuxPane) return { ok: false, retryable: r.retryable !== false, reason: `respawn failed: ${r.reason ?? "unknown"}` };
        if (!permitted() || a.tmuxPane !== probedPane) {
          // This pane was born for an unsubmitted injection. Never kill the old
          // executor or bind the withdrawn birth. A failed cleanup is explicitly
          // uncertain and must be reconciled; it is not proof execution stopped.
          const cleanup = await runTmux(["kill-pane", "-t", r.tmuxPane]).catch(() => undefined);
          return { ...denied, ...(cleanup?.ok ? {} : { uncertain: true, retryable: false }), reason: cleanup?.ok
            ? "respawn permission withdrawn; new pane removed before injection, binding withheld"
            : `respawn permission withdrawn; binding withheld, reconcile new pane ${r.tmuxPane}` };
        }
        const deadPane = probe.state === "shell" ? probedPane : "";
        a.tmuxPane = r.tmuxPane;
        a.tmuxSession = r.tmuxSession ?? a.tmuxSession;
        noticeExternalImports(a, target, r.blocked);
        if (r.cwd) a.runningCwd = r.cwd;
        void retireShellPane(deadPane);
        // What the pane really landed on: a recorded string the CLI refused was
        // relaunched past, and must not cost the same extra launch next time.
        if (r.model !== undefined) a.model = r.model;
        deps.store.set(target, { sessionId: sid, jsonlPath: a.jsonlPath, tmuxSession: a.tmuxSession, tmuxPane: a.tmuxPane, cwd: a.runningCwd || undefined, model: a.model || undefined, effort: a.effort || undefined, pendingCwd: a.pendingCwd || undefined });
        refreshPaneIdentity(target, a.tmuxPane, a.jsonlPath);
        startMigrationWatcher(a, resumeBaseline, forkOf(a.jsonlPath));
        // 重生出的 pane 里是同一份会话, 但宪章要重挂: --resume 读的是 CLI 自己的
        // 系统提示, 我们的宪章只跟着消息走。下面的注入 (本函数尾部) 会带上它。
        // 同一个会话 --resume 回来, 上下文里已有宪章 (最近一次切断之后) 就不再挂;
        // 欠着 / 读不到转录 / 被压缩压掉了才挂。
        setCharterPending(a, respawnCli === "codex" ? undefined : charterOwedOnResume(a, charter));
        fresh = true;
      }
      if (!permitted()) return denied;
      // Busy/queued retries must not consume notices or stamp a future turn.
      // Render only after the pane lane grants delivery, then stamp exactly at
      // the first permitted input.
      const envelope = envelopeFor(text, opts?.envelope, opts?.eventId);
      // 首条注入带上宪章 preamble (newSession/重生/清空后挂上的那份)。印章与回显
      // 去重都记纯正文 —— cleanUserText 两侧都会剥掉 preamble, 认出的仍是同一句。
      const pre = charterPrefixOf(a, text);
      let full = pre + text + renderTail(envelope);
      const beforeInput = (): void => {
        a.pendingFromCli = false;
        a.turnFromChat = true;
        touch(target);
        rememberInject(full);
        pushSeal(a, { eventId: parseEnvelope(full)?.eventId, keys: sealKeys(full), at: Date.now(), query: text, from: opts?.from, speaker: opts?.speaker, channel: opts?.channel, fresh: idleVerdict(target) === true });
        a.muteUntilInject = false;
        a.justSpawned = false;
      };
      // 同 dispatch 的 /clear 与静默分叉跟随: self-handoff / 同伴 / 定时任务也走这里注入,
      // 漏了它 tail 就钉在旧 jsonl 上, 直到下一条人话经 dispatch 才把它拽回来。
      const clearing = isClearCommand(text);
      const preClearBaseline = clearing ? listJsonls(dirname(a.jsonlPath)) : undefined;
      const injectPane = a.tmuxPane;
      let pinRejected = false;
      const r = await inject({
        text: full, images: [], cfg, guard: (phase, identity) => permitted() && a.tmuxPane === injectPane && (!opts?.guard || opts.guard(phase, identity)), log: log.child({ principal: target, sessionId: sid, sub: "init-demo" }),
        sessionId: sid, eventId: opts?.eventId, jsonlPath: a.jsonlPath, tmuxTarget: a.tmuxPane, freshSpawn: fresh,
        physicalGuard: opts?.handoff ? async (phase) => { const ok = permission() && await verifyClearInput(target, opts.handoff!, phase, permission) && permission(); if (!ok) pinRejected = true; return ok; } : undefined,
        requireIdle: opts?.requireIdle ? () => idleNow(target) : undefined,
        // 交给尾巴的是 pre + text: 类公告据此跳过宪章 preamble 里已带的行 (斜杠判定不变, 见 noticeSuffixFor)。
        prepareText: () => (full = pre + text + renderTail(envelope, noticeSuffixFor(target, pre + text, opts?.tail?.via, opts?.tail?.lead))),
        beforeInput,
      });
      if (pinRejected) return { ...r, ok: false, retryable: false, reason: "handoff process/session or continuation authority changed at physical input; carry withheld" };
      // 带进去的宪章随这一条落定; 失败可重试 (r.ok=false) 的不清 —— 重投的下一条接着带。
      if (r.ok) setCharterPending(a, undefined);
      // 要确认才推进的提示 (类公告游标) 按真正贴进去的整段推进; 失败的这一次下次照挂。
      if (r.ok) noticeCommitFor(target, full);
      if (r.ok && a.tmuxPane && permitted()) {
        if (preClearBaseline) {
          a.clearRebind = { baseline: preClearBaseline };
          startMigrationWatcher(a, preClearBaseline, jsonlIsPostClearChild, 0, true);
        } else armSilentForkRebind(a, full);
      }
      return r;
    },
    interruptPane: async (target, opts) => {
      if (opts?.guard && !opts.guard()) return { ok: false, reason: "interrupt authority changed" };
      const a = byTarget.get(target);
      if (!a) return { ok: false, reason: "no mirror attached for target" };
      const interruptedEvent = a.activeEventId;
      const interruptedPane = a.tmuxPane;
      // `/stop` (teardown: true) must work when tmux itself is the problem, so
      // the order is: local state first, pane second. The old implementation
      // probed the pane FIRST and returned early on failure — meaning a wedged
      // tmux server left the user with a "…" bubble that /stop could not close
      // and an inject queue no message could get past. Callers that only want
      // an Esc (the `.claude/**` guard's cancel) pass no opts and keep the old
      // pane-only behavior, bubbles untouched.
      let torndown = 0;
      if (opts?.teardown) {
        a.injectGen = (a.injectGen ?? 0) + 1; // disarm a zombie inject's paste
        abortInjectQueue(a.sessionId);        // unblock the next message
        torndown = teardownOutbound(a);       // close every hanging bubble/stream
      } else if (!a.tmuxPane) {
        return { ok: false, reason: "no live tmux pane (spawn-mode attachment)" };
      }
      // Best-effort Esc. Every failure mode here is reported, never fatal: the
      // teardown above already gave the user their chat back.
      let escOk = false;
      let escReason = "";
      if (!a.tmuxPane) {
        escReason = "spawn-mode attachment (no live tmux pane)";
      } else if (!(await tmuxPaneAlive(a.tmuxPane))) {
        escReason = "tmux pane no longer alive";
      } else {
        if (byTarget.get(target) !== a || a.tmuxPane !== interruptedPane || a.activeEventId !== interruptedEvent || (opts?.guard && !opts.guard()))
          return { ok: false, reason: "turn changed during interrupt probe; Escape withheld" };
        const r = await withPaneInput(interruptedPane, async (live) => {
          if (!live() || a.activeEventId !== interruptedEvent || a.tmuxPane !== interruptedPane || (opts?.guard && !opts.guard()))
            return { ok: false, stderr: "turn changed before Escape", stdout: "", code: 1 };
          return runTmux(["send-keys", "-t", interruptedPane, "Escape"]);
        });
        escOk = r.ok;
        if (!r.ok) escReason = `send-keys Escape failed: ${(r.stderr || r.stdout).slice(-200) || r.code}`;
      }
      // Any in-flight ping's quiet window + detail turn are left to close on their
      // own turn_end (or the 60s fail-safe), so the interrupted pong stays out of chat.
      log.info({ target, sessionId: a.sessionId, pane: a.tmuxPane, torndown, escOk, escReason, gen: a.injectGen }, "mirror /stop — teardown + Esc");
      // Esc failure is not an overall failure when we tore down: the user asked
      // for quiet and got it. Without teardown there's nothing else to report,
      // so keep the old strict contract.
      if (!opts?.teardown && !escOk) return { ok: false, reason: escReason };
      return { ok: true, torndown, escOk, escReason: escReason || undefined };
    },
    killPane: async (target) => {
      const r = await downPane(target, true);
      return r;
    },
    sleepPane: (target) => downPane(target, false),
    lastActivity: (target) => transcriptActiveAt(target),
    lastRecordAt: (target) => {
      const jsonl = jsonlOf(target);
      if (!jsonl) return 0;
      try { return lastRecordMs(jsonl); } catch { return 0; }
    },
    reapIdle: async (idleMs, skip) => {
      const now = Date.now();
      const reaped: string[] = [];
      const skipped: Record<string, string> = {};
      if (idleMs <= 0) return { reaped, skipped };
      const snap = await paneSnapshot();
      if (!snap) return { reaped, skipped };
      // pane 里 shell 的年龄 = 这个 pane 被本进程 (或更早) spawn / respawn 出来的时刻。resume
      // 出来的 pane 不会写新的 transcript 记录, 只信 transcript 会让刚重生的 pane 下一轮就被收。
      const ps = await psSnap();
      const bornAtOf = new Map(snap.rows.map(([id = "", , , pid = ""]) => [id, paneBornAt(now, ps.etimes.get(Number(pid)))] as const));
      for (const target of allTargets()) {
        const pane = paneOf(target);
        // 没活 pane 的绑定 (已经睡着的 / spawn-mode) 不是候选。
        if (!pane || !snap.watchedBy.has(pane)) continue;
        const a = byTarget.get(target);
        const sessionId = a?.sessionId || deps.store.get(target)?.sessionId || "";
        const lastActiveAt = lastActiveOf({ seenAt: seenAt.get(target), transcriptAt: transcriptActiveAt(target), paneBornAt: bornAtOf.get(pane) });
        const why = idleSkipReason({
          lastActiveAt,
          watched: !!snap.watchedBy.get(pane),
          inFlight: spawningPanes.has(pane) || (!!sessionId && queues.has(sessionId)),
          veto: skip?.(target, sessionId),
        }, now, idleMs);
        if (why) { if (why !== "recent") skipped[target] = why; continue; }
        const down = await putDownPane(pane, snap.watchedBy);
        if (down) { skipped[target] = down; continue; }
        if (a) detach(a, "idle reap");
        // 不碰 store —— 绑定 / 身份留着, 下一条 inbound 走 dead-pane `--resume` 复活。
        reaped.push(target);
        log.info({ target, sessionId, pane, idleMin: Math.round((now - lastActiveAt) / 60_000), thresholdMin: Math.round(idleMs / 60_000) }, "mirror idle reap — pane killed, binding kept");
      }
      return { reaped, skipped };
    },
    reapUnborn: async (names) => {
      const want = new Set(names.flatMap((n) => [n, `.${n}`]));
      if (!want.size) return [];
      const snap = await runTmux(["list-panes", "-a", "-F", "#{pane_id}\t#{session_name}\t#{window_name}\t#{pane_pid}"]);
      if (snap.code !== 0) return [];
      // 「生到一半」只可能是上一个进程留下的: 本进程自己 spawn 的 pane (名字被 sweepUnborn
      // 腾出后同名重生、或 spawnTmux 等 TUI 就绪那十几秒里还没回 pane id 的) 一律不碰 ——
      // pane 的 shell 比本进程年轻就是本进程生的。拿不到年龄 = 认不出, 不收。
      const ps = await psSnap();
      const bornBeforeUs = (pid: string): boolean => (ps.etimes.get(Number(pid)) ?? 0) > process.uptime();
      const doomed = snap.stdout.split("\n").filter(Boolean).map((l) => l.split("\t"))
        .filter(([, session, win = "", pid = ""]) => session === cfg.wrc.tmuxPrefix && want.has(win) && bornBeforeUs(pid))
        .map(([pane = ""]) => pane);
      const killed: string[] = [];
      for (const pane of doomed) {
        // 绑定现查: 逐个收的 await 期间别人可能刚 attach 上。
        if (spawningPanes.has(pane) || allTargets().some((t) => paneOf(t) === pane)) continue;
        // 与 killPane 同款前戏: Esc 给可能已起来的 CLI 一个收束落盘的机会。
        await runTmux(["send-keys", "-t", pane, "Escape"]);
        await sleep(250);
        if ((await runTmux(["kill-pane", "-t", pane])).code === 0) killed.push(pane);
      }
      return killed;
    },
    reapOverflow: async (max, skip) => {
      const now = Date.now();
      const reaped: string[] = [];
      const skipped: Record<string, string> = {};
      const orphans: string[] = [];
      // 一次 list-panes 同时回答「活着吗」和「有人盯着吗」(见 paneSnapshot)。
      const snap = await paneSnapshot();
      if (!snap) return { reaped, orphans, skipped };
      const { rows, watchedBy } = snap;
      const putDown = (pane: string): Promise<string | undefined> => putDownPane(pane, watchedBy);
      const targets = allTargets();
      // 孤儿: 住在 daemon 自己的 tmux session 里、却没有任何绑定指着它的 pane —— 绑定
      // 丢了 pane id (restore 认不出 → 下一条消息另起新 pane, 旧 pane 不杀) 之后留下的。
      // 没有地址能再叫到它, 却不在下面 `live` 的账上, 攒多少都触不到上限; 所以不占
      // 名额、不等超限, 见到就收。刚起的 pane 在 attach 之前也长这样 (并发 spawn),
      // 用 window_activity 留一段宽限。只收会话 pane: pane 的进程树里有注册表登记且
      // 还活着的 CLI 进程才算 (pane_pid 是 shell, CLI 是它的子孙, 所以沿 ps 快照往下
      // 找)。不看注册表的 `tmux` 字段 —— codebuddy 的注册表没有它, 那条路对 codebuddy
      // 全盲。普通 pane (人自己开的 shell / ssh / 编辑器, 会话已退回 shell 的) 树里
      // 没有注册表 pid, 一律跳过 —— 认不出就不动。
      const regPids = new Set(activeBackends().flatMap((b) => [...liveSessionPids(b.homeDir)]));
      // store 里还指着它的绑定 (detach-only 回收 / 死 pane 保留的绑定): 这些 pane 不是孤儿,
      // 孤儿清扫不许收 —— 否则「只 detach 不 kill」的保护马上被自己拆掉。
      const storeBoundPanes = new Set(Object.values(deps.store.all()).map((r) => (r.tmuxPane ?? "").trim()).filter(Boolean));
      const ps = await psSnap();
      // 沿进程树找注册表 pid; 找到返回那个 pid (它的 etimes 供宽限判), 找不到返回 0。
      const hostedBy = (pid: number): number => {
        const seen = new Set<number>();
        const stack = [pid];
        while (stack.length) {
          const p = stack.pop() ?? 0;
          if (regPids.has(p)) return p;
          if (seen.has(p)) continue;
          seen.add(p);
          for (const k of ps.kids.get(p) ?? []) stack.push(k);
        }
        return 0;
      };
      for (const [pane = "", , session, pid] of rows) {
        // 绑定现查而非用开头的快照: 前面几轮 putDown 的 await 期间别人可能刚 attach 上。
        if (session !== cfg.wrc.tmuxPrefix || spawningPanes.has(pane) || storeBoundPanes.has(pane) || allTargets().some((t) => paneOf(t) === pane)) continue;
        const cliPid = hostedBy(Number(pid) || 0);
        if (!cliPid) continue;
        // 宽限按 CLI 进程年龄, 不按 window_activity: TUI 重绘会让它永远「刚动过」。
        // 拿不到年龄按刚生算 (跳过): 认不出就不收。
        if ((ps.etimes.get(cliPid) ?? 0) * 1000 < ORPHAN_GRACE_MS) continue;
        const why = await putDown(pane);
        if (why) { skipped[pane] = why; continue; }
        orphans.push(pane);
        log.info({ pane, cliPid, cliAgeHours: Math.round((ps.etimes.get(cliPid) ?? 0) / 3600) }, "mirror pane cap — orphan pane killed (no binding)");
      }
      const live = targets.filter((t) => watchedBy.has(paneOf(t)));
      let over = live.length - max;
      if (over <= 0) return { reaped, orphans, skipped };
      // 超了才 stat: 最久没动的先收。还没写过 transcript 的是刚起的 pane, 按"此刻"算。
      const mtimeOf = (target: string): number => transcriptActiveAt(target) || now;
      const oldestFirst = live.map((target) => ({ target, mtime: mtimeOf(target) })).sort((x, y) => x.mtime - y.mtime);
      for (const { target, mtime } of oldestFirst) {
        if (over <= 0) break;
        const a = byTarget.get(target);
        const sessionId = a?.sessionId || deps.store.get(target)?.sessionId || "";
        const veto = skip?.(target, sessionId);
        if (veto) { skipped[target] = veto; continue; }
        // 最近有人说过话: 不 kill, 也不 detach (pane/CLI/绑定全留着), 不占回收名额 —— 宁可
        // 暂时超上限, 不把活会话换代码。曾经在这里 detach: pane 仍活着, 上限一个也没腾出来,
        // 却把内存绑定拆了 —— 而且 recent 不减 over, 一轮把所有 recent 都拆光。刚 attach、
        // 还没写 transcript 的新会话 (mtime 按此刻算, 必落这里) 被拆后 hasMirrorTarget 判无,
        // 下一条消息再起一个 pane、旧会话被换掉, 它调工具就 cannot resolve (2026-11-28 现场)。
        if (now - mtime < RECENT_TALK_MS) {
          skipped[target] = `recent (<${Math.round(RECENT_TALK_MS / 3.6e6)}h): kept attached`;
          log.info({ target, sessionId, idleHours: Math.round((now - mtime) / 3.6e6), max }, "mirror pane cap — recent target kept (over cap)");
          continue;
        }
        const pane = paneOf(target);
        const why = await putDown(pane);
        if (why) { skipped[target] = why; continue; }
        if (a) detach(a, "pane cap");
        // 不碰 store —— 绑定留着, 下一条 inbound 走 dead-pane `--resume` 复活。
        reaped.push(target);
        over -= 1;
        log.info({ target, sessionId, pane, idleHours: Math.round((now - mtime) / 3.6e6), max }, "mirror pane cap — pane killed, binding kept");
      }
      return { reaped, orphans, skipped };
    },
    submitPane: async (target) => {
      const a = byTarget.get(target);
      if (!a) return { ok: false, reason: "no mirror attached for target" };
      if (!a.tmuxPane) return { ok: false, reason: "no live tmux pane (spawn-mode attachment)" };
      const alive = await tmuxPaneAlive(a.tmuxPane);
      if (!alive) return { ok: false, reason: "tmux pane no longer alive" };
      const r = await runTmux(["send-keys", "-t", a.tmuxPane, "Enter"]);
      if (r.code !== 0) return { ok: false, reason: `send-keys Enter failed: ${r.stdout.slice(-200) || r.code}` };
      log.info({ target, sessionId: a.sessionId, pane: a.tmuxPane }, "mirror /n — Enter sent to pane");
      return { ok: true };
    },
    retitlePane: async (target) => {
      const pane = paneOf(target);
      if (!pane) return { ok: false, reason: "no tmux pane bound for target" };
      const r = await renameWindow(pane, displayName(target) || target);
      return r.code === 0 ? { ok: true } : { ok: false, reason: `rename-window failed: ${r.stderr.trim() || r.code}` };
    },
    revealPane: async (target) => {
      // paneOf (not byTarget.get) so a cold binding surviving only in the
      // persisted store can still be revealed after a daemon reload.
      const pane = paneOf(target);
      if (!pane) {
        log.warn({ target, attached: byTarget.has(target), stored: !!deps.store.get(target) }, "mirror /reveal — no pane bound for target");
        return { ok: false, reason: "no tmux pane bound for target" };
      }
      if (!(await tmuxPaneAlive(pane))) return { ok: false, reason: "tmux pane no longer alive — the session needs /new or a respawn" };
      // Only clients already attached to the pane's OWN session are candidates:
      // switching a client that sits on an unrelated session would yank the
      // user's other terminal window into wezard. Most-recently-active wins —
      // switch-client with no -c is ambiguous under multiple clients.
      const s = await runTmux(["display-message", "-p", "-t", pane, "#{session_name}"]);
      const sess = s.stdout.trim() || cfg.wrc.tmuxPrefix;
      const clients = await runTmux(["list-clients", "-t", sess, "-F", "#{client_activity} #{client_name}"]);
      const best = clients.stdout.split("\n").filter(Boolean)
        .map((l) => { const i = l.indexOf(" "); return { act: Number(l.slice(0, i)), name: l.slice(i + 1) }; })
        .sort((x, y) => y.act - x.act)[0]?.name;
      if (!best) {
        // Nothing to switch; tell the user how to get a client onto the session.
        return { ok: false, reason: `没有 attach 到 \`${sess}\` 的 tmux 客户端。先在终端执行: \`tmux attach -t ${sess}\`` };
      }
      // A pane target pulls session + window selection along with it.
      const r = await runTmux(["switch-client", "-c", best, "-t", pane]);
      if (r.code !== 0) return { ok: false, reason: `switch-client failed: ${r.stdout.slice(-200) || r.code}` };
      log.info({ target, pane, client: best }, "mirror /reveal — tmux client switched");
      return { ok: true };
    },
    hasLivePane: (sessionId) => Boolean(bySessionId.get(sessionId)?.tmuxPane),
    answerNativeModal: async (sessionId, opts) => {
      const a = bySessionId.get(sessionId);
      if (a && cliOf(a) === "codex") return { status: "no_modal", reason: "Codex native approval is independent" };
      if (!a?.tmuxPane) return { status: "no_pane", reason: "no live tmux pane for session" };
      if (!(await tmuxPaneAlive(a.tmuxPane))) return { status: "no_pane", reason: "tmux pane no longer alive" };
      const pane = a.tmuxPane;
      const lg = log.child({ sessionId, pane, sub: "native-modal" });

      // CC 在 hook 返回**之后**才渲染这个框, 所以进来时它通常还没出现 —— 轮询等它。
      const POLL_MS = 200;
      const deadline = Date.now() + Math.max(0, opts.waitMs);
      let v = await detectModalPicker(pane);
      while (!v.modal && Date.now() < deadline) {
        await sleep(POLL_MS);
        v = await detectModalPicker(pane);
      }
      // 没等到: 这次 CC 没弹框(会话内已授权过 / 命中盲点判断失误)。无事可做。
      if (!v.modal) return { status: "no_modal" };
      if (pickerPolicy(cfg, cliOf(a), parseConfirmContext(v.screen), false).decision === "leave") {
        return { status: "no_modal", reason: "independent native approval left on CLI" };
      }

      const pick = pickModalAnswer(parseModalOptions(v.screen), v.title);
      if (!pick) {
        lg.warn({ title: v.title }, "native modal: no trustworthy one-shot option, not pressing");
        return { status: "unparsable", title: v.title, screen: v.screen };
      }

      // 数字键在 CC 的 picker 里即选即确认; 补 Enter 与"标题没变才按"的守卫在
      // pressModalIndex 里 —— 按不掉交给兜底路径, 免得替用户确认了他没看过的东西。
      const after = await pressModalIndex(pane, v, pick.index);
      if (after.modal) {
        lg.warn({ title: after.title, pressed: pick.index }, "native modal: still on pane after answer");
        return { status: "still_modal", title: after.title, index: pick.index, label: pick.label };
      }
      lg.info({ title: v.title, pressed: `${pick.index}. ${pick.label}` }, "native modal answered");
      return { status: "answered", title: v.title, index: pick.index, label: pick.label };
    },
    getCwd,
    knownCwd,
    setPendingCwd,
    newSession,
    cloneSession,
    sessionInfo,
    hasAttach: (target) => byTarget.has(target),
    inputSessionInfo,
    setCharterProvider,
    armCharter,
    onSpawn,
    onContextCut,
    shutdown: () => {
      hookReviewStopping = true;
      clearInterval(paneDriftTimer);
      clearInterval(pickerTimer);
      maintenance.stop();
      for (const review of hookReviews.values()) review.active = false;
      hookReviews.clear();
      hookReviewBySession.clear();
      hookCardFailures.clear();
      for (const a of bySessionId.values()) {
        if (a.outbound?.kind === "deferred") clearTimeout(a.outbound.timer);
        a.outbound = undefined;
        if (a.liveStream && !a.liveStream.closed) void finalizeStream(a, a.liveStream);
        a.tail.stop();
      }
      bySessionId.clear();
      byTarget.clear();
    },
    currentAsker: (target) => {
      const a = byTarget.get(target);
      if (a?.convFrom) return a.convFrom.asker;
      return a?.speaker ? { who: a.speaker, chat: a.channel ?? baseOfKey(target) } : undefined;
    },
    currentChannel: (target) => {
      const a = byTarget.get(target);
      return a?.channel ?? baseOfKey(target);
    },
    dispatch: async ({ principal, text, images, frame, streamId, handle, channel, speaker, eventId, guard, onSubmitted }) => {
      // 这句人话说在哪个 room、用哪个入站句柄开占位 / 回话 (句柄缺省由帧现推)。
      const inRoom = roomOfPrincipal(channel ?? principal);
      const inbound = handle ?? legacyHandleOf(inRoom, frame);
      // Route by inbound principal — the WeCom chat the user just messaged us
      // from is the same string we registered as `target` on attach. After a
      // daemon reload the in-memory map is empty; restore from the persisted
      // store before giving up so the conversation continues in the prior
      // claude session instead of getting "not attached".
      const a = await boundOrRestored(principal);
      if (!a) {
        await replyOnInbound(inbound, inRoom, withTagHeader(principal, "[wezard] 本聊天还没有会话 — 发 `/new` 开一个"));
        return;
      }
      // 人说的普通消息不再问「你现在忙不忙」: 忙就贴进去, 顺序交给 CLI 自己的输入队列 ——
      // 贴进运行中的一轮会由 startBriefTurn 记成 queued 轮, 等它在 transcript 里露面再 bindLine,
      // 终句照样归到这条 event。只有 slash 命令仍旧等它闲: /clear、/model 这些要改会话状态,
      // 落在运行中的一轮上会跟 armMigration / 原生 picker 抢 pane。(modal 那一层守卫在
      // injectViaTmux 里照旧管着: 停在确认框上时既不贴也不吞。)
      const slashCmd = /^\/[a-z]/i.test(text.trim());
      if (eventId && slashCmd && a.tmuxPane && await tmuxPaneAlive(a.tmuxPane) && !(await idleNow(principal))) {
        onSubmitted?.({ ok: false, retryable: true, reason: "target became busy before opening the slash command turn" });
        return;
      }
      // 频道印章要早于任何开 turn 的路径 (startBriefTurn 同步消费)。
      // brief 模式下频道随这一句的印章走 (startBriefTurn); 其余路径仍是开 turn 时消费的格子。
      if (!cfg.wrc.mirror.brief || isClearCommand(text)) a.pendingChannel = { channel: channel ?? baseOfKey(principal), speaker, at: Date.now() };
      // Finalize prior live stream (if any) so this new turn renders into its
      // own message bubble. Then open a fresh stream tied to the new frame and
      // ack immediately so WeCom doesn't time out while inject queues.
      const armMigration = isClearCommand(text);
      // `/model <arg>` opens the TUI picker preselected on the match — the
      // switch only lands after a confirm Enter. Bare `/model` is excluded:
      // auto-confirming it would just re-pick the current model.
      const isModelSwitch = /^\/model\s+\S/.test(text.trim());
      // 任意 slash 命令 (/context, /cost, /status…): 产物走 skill_output standalone,
      // 详情链接是纯噪声 —— brief 起 turn 时不推链接。
      const isSlash = slashCmd;
      // codebuddy 没有可用的剪贴板图片通道 (tmux 里 C-v 会被它自己的
      // syncTmuxToSystemClipboard 冲掉, 见 injectViaTmux 分流注释) —— 图片只能以
      // @<path> 文本进会话。既然如此, 问话 / 印章 / 回显去重 / 静默分叉跟随都按这个
      // 最终落盘形态记 (与 inject 拿到的同一个字符串); 否则落盘的 `@<path>` 行认不出
      // 是自己注入的: 被当成 CLI 手敲另开幽灵轮、触发 出处门 吞回复, 而 IM 侧
      // 预建的 turn 永远等不到问话改写, rolepage 的入消息丢了图 (rolepage 一律按 CLI
      // 最终展示的那条消息渲染)。slash / /clear 判定仍用原始 text —— 命令不带图。
      const refsFirst = backendForPath(a.jsonlPath).name === "codebuddy" && (images?.length ?? 0) > 0;
      const effText = refsFirst ? withImageRefs(text, images ?? []) : text;
      const effImages = refsFirst ? [] : images;
      // Auto-upgrade /clear → /new when the user has queued a project switch:
      // a plain /clear would only rotate sessionId in the same pane, which sits
      // in the OLD cwd. Killing+respawning is the only way to honor the switch.
      // pendingCwd is chat-scoped on the base principal; fall back to the
      // caller's own record when no base exists (tagged-only chats).
      const pending = chatCwdFallback(a.target).pending || a.pendingCwd;
      if (armMigration && pending && pending !== a.runningCwd) {
        if (a.liveStream && !a.liveStream.closed) await finalizeStream(a, a.liveStream);
        log.info({ target: a.target, runningCwd: a.runningCwd, pendingCwd: pending }, "/clear upgraded to /new (cwd switch)");
        // The wizard's global name is the tmux window name (matches /new).
        const r = await newSession(a.target, displayName(a.target) || a.target);
        if (!r.ok) {
          await replyOnInbound(inbound, inRoom, withTagHeader(a.target, `[mirror] 切换失败: ${r.reason ?? "unknown"}`));
        }
        return;
      }
      // Snapshot the project dir BEFORE inject runs. Claude rotates the session
      // synchronously while processing /clear and writes the rotated jsonl
      // immediately — capturing baseline post-inject would already include it,
      // and the watcher would never see a "new" candidate (the bug this fixes).
      const preClearBaseline = armMigration ? listJsonls(dirname(a.jsonlPath)) : undefined;
      // Registered here, not after the inject: the inject's paste verification
      // can take ~10s, and a sibling chat's watcher armed earlier must already
      // see this clear as an overlap by the time it evaluates a candidate.
      if (armMigration) noteClearInject(a);
      // 新消息 = 对话边界: 上一 turn 的出站状态在此清算。softEnd 是旧 turn 的
      // 静默期收口判决, 残留到新 turn 会在中途开火、提前收掉新气泡/新流;
      // deferred 缓冲里是已从 tail 消费但还没下发的 item, 收入旧 streamId 收口
      // (exitDeferredAsFinalStream): 正文进流关掉 loading 气泡, 只有 trailing 终句
      // 才走 standalone, 空缓冲一个字都不写 —— 不再整体另发 standalone。旧 frame
      // 就此作废; 用户之后点旧审批卡, terminateLiveStream 找不到 outbound 槽位会
      // 优雅 no-op。
      if (a.softEnd) { clearTimeout(a.softEnd); a.softEnd = undefined; }
      if (a.outbound) {
        if (a.outbound.kind === "deferred") {
          exitDeferredAsFinalStream(a);
        } else {
          a.outbound = undefined;
        }
      }
      // Drain any pending standalone debounce so a prior turn's tail tail
      // doesn't get sandwiched into this turn's pre-card flush (Path A) or
      // race against the new stream's first content (Path B).
      if (a.standaloneBuf) { clearTimeout(a.standaloneBuf.timer); flushStandalone(a); }
      // /clear produces no assistant output; opening a stream would leave a
      // stale "…" + quoted-user bubble in WeCom. Skip the stream entirely on
      // success path; only surface a terse "clean" if inject fails.
      if (a.liveStream && !a.liveStream.closed) {
        await finalizeStream(a, a.liveStream);
      }
      // Three paths from here:
      //  • armMigration → s undefined, no defer (existing /clear behavior)
      //  • outboundDeferMs > 0 → DEFERRED slot; stream opens later via promote
      //  • outboundDeferMs === 0 → eager openStream + "…" ack (legacy behavior)
      const brief = cfg.wrc.mirror.brief && !armMigration;
      const eagerOpen = !armMigration && !brief && cfg.wrc.mirror.outboundDeferMs <= 0;
      const s = eagerOpen ? openStream(a, frame, streamId, eventId) : undefined;
      if (s) {
        a.liveStream = s;
        try {
          if (!eventOwned(s.eventId) || s.closed) return;
          await (s.pending = client.replyStream(frame, streamId, withTagHeader(a.target, "…"), false));
        } catch (e) {
          log.warn({ sessionId: a.sessionId, err: (e as Error).message }, "stream initial ack failed");
        }
      }
      if (!brief) a.activeEventId = eventId;
      if (brief) {
        // 挂 loading 气泡并起新 turn —— 上一 turn 若还在跑, startBriefTurn 内部
        // 会立刻把它收掉 (对话边界策略), 本轮直接成为活跃 turn。
        // 后续 onItem 走 handleBriefItem, 不再走 stream / defer 路径。
        await startBriefTurn(a, inbound, inRoom, isSlash, effText, channel ?? baseOfKey(principal), speaker, eventId);
      } else if (!armMigration && !eagerOpen) {
        enterDeferred(a, frame, streamId);
      }
      const sid = a.sessionId;
      const myGen = a.injectGen ?? 0;
      await enqueue(sid, () => withInjectWatchdog(a, myGen, async () => {
        if (s && s.closed) return; // (eager path) superseded by a newer dispatch
        // Always reincarnate when no live pane: covers (a) pane closed between
        // turns, (b) daemon reload restored a binding without a live pane, AND
        // (c) a binding made from a non-tmux context (no tmuxSession ever stored) —
        // that last case used to permanently lock the chat into spawn-mode.
        // If respawn fails, fall through to spawn-mode inject for THIS turn
        // but DON'T erase tmuxSession from store — next inbound will retry,
        // making the system self-healing instead of one-failure-permanent.
        // First step of the job and the historical hang point — log BEFORE the
        // probe so a stall is attributable to it next time, not invisible.
        log.info({ target: a.target, sessionId: sid, pane: a.tmuxPane, gen: myGen }, "inject job start");
        if (!a.tmuxPane) {
          const recovered = await codexPaneForTranscript(a.jsonlPath);
          if (byTarget.get(a.target) !== a || (a.injectGen ?? 0) !== myGen || (guard && !guard())) {
            onSubmitted?.({ ok: false, retryable: true, reason: "pane recovery permission withdrawn" });
            return;
          }
          if (!a.tmuxPane) a.tmuxPane = recovered;
        }
        const probe = a.tmuxPane ? await probePane(a.tmuxPane, a.jsonlPath) : ({ state: "gone" } as const);
        let freshSpawn = a.justSpawned === true;
        a.justSpawned = false;
        // tmux 没给出定论: 不重生 (同 injectText)。turn 已经开了头 (气泡可能已挂), 所以
        // 报一个可重试的失败让调用方收口 —— 比换掉整个会话温和得多。
        if (probe.state === "unknown") {
          log.warn({ target: a.target, sessionId: sid, pane: a.tmuxPane }, "mirror: pane 探活无定论 (tmux 无响应), 不重生");
          onSubmitted?.({ ok: false, retryable: true, reason: "tmux 探活无定论 (server 可能卡住), 未重生 pane" });
          return;
        }
        if (probe.state !== "session") {
          log.warn({ target: a.target, sessionId: sid, oldPane: a.tmuxPane, oldSession: a.tmuxSession, why: probe.state }, "mirror: no live tmux pane, respawning");
          // Interactive `claude --resume <sid>` does NOT keep appending to the
          // same <sid>.jsonl — it FORKS to a fresh <newSid>.jsonl seeded with a
          // copy of the transcript. Our tail stays bound to the OLD, now-frozen
          // jsonl, so the chat would go silent after respawn. Snapshot the
          // project dir BEFORE spawn so the fork surfaces as a new file the
          // watcher can re-bind onto. Skip when /clear already owns a watcher
          // for this turn (its migration supersedes the fork).
          const resumeBaseline = !armMigration ? listJsonls(dirname(a.jsonlPath)) : undefined;
          // Respawn in the binding's runningCwd (pendingCwd doesn't apply to a
          // mid-turn reincarnation — only /new and /clear-with-pending swap cwd).
          const respawnCli = backendForPath(a.jsonlPath).name;
          const charter = charterFor(a.target, { cwd: a.runningCwd, cli: respawnCli });
          const missing = resumeTranscriptMissing(a.jsonlPath, respawnCli);
          const refusal = missing ? undefined : respawnRefusal(a);
          const r = missing || refusal
            ? { ok: false as const, retryable: !missing, reason: missing ?? `respawn 已熔断: ${refusal}`, tmuxPane: undefined, tmuxSession: undefined, cwd: undefined, model: undefined }
            : await spawnTmuxClaude({ cfg, log: log.child({ sub: "respawn", sessionId: sid }), resumeSessionId: sid, windowName: displayName(a.target) || a.target, cwdOverride: a.runningCwd, cli: respawnCli, ...respawnSpec(a), systemPrompt: charter });
          if (byTarget.get(a.target) !== a || a.sessionId !== sid || (a.injectGen ?? 0) !== myGen || (guard && !guard())) {
            // A stop or replacement during startup revokes this birth before binding.
            if (r.tmuxPane) await runTmux(["kill-pane", "-t", r.tmuxPane]);
            onSubmitted?.({ ok: false, retryable: false, reason: "respawn permission withdrawn; binding withheld" });
            return;
          }
          if (r.ok && r.tmuxPane && r.tmuxSession) {
            const deadPane = probe.state === "shell" ? a.tmuxPane : "";
            a.tmuxPane = r.tmuxPane;
            a.tmuxSession = r.tmuxSession;
            noticeExternalImports(a, a.target, r.blocked);
            void retireShellPane(deadPane);
            if (r.cwd) a.runningCwd = r.cwd;
            freshSpawn = true;
            if (r.model !== undefined) a.model = r.model; // 同 respawn-init: 记真落地的模型
            deps.store.set(a.target, {
              sessionId: sid,
              jsonlPath: a.jsonlPath,
              tmuxSession: a.tmuxSession,
              tmuxPane: a.tmuxPane,
              cwd: a.runningCwd || undefined,
              model: a.model || undefined,
              effort: a.effort || undefined,
              pendingCwd: a.pendingCwd || undefined,
            });
            refreshPaneIdentity(a.target, a.tmuxPane, a.jsonlPath);
            log.info({ target: a.target, sessionId: sid, newPane: a.tmuxPane, newSession: a.tmuxSession }, "mirror: tmux respawned");
            // 重挂宪章 (同 injectText 的 respawn-init): --resume 只带回对话内容,
            // 我们的宪章跟着消息走。本条注入 (下面) 会带上它。
            setCharterPending(a, respawnCli === "codex" ? undefined : charterOwedOnResume(a, charter));
            // Re-bind onto the resume fork once it appears (EOF offset: the fork
            // already holds the full prior transcript — replaying from 0 would
            // re-dump it). If --resume happens to keep the same jsonl, no new
            // file appears, the watcher times out harmlessly, and the existing
            // tail keeps working — safe under either behavior.
            if (resumeBaseline) startMigrationWatcher(a, resumeBaseline, forkOf(a.jsonlPath));
          } else {
            // Drop only the stale pane id; keep tmuxSession (if any) so the
            // store still reflects "user wanted tmux" — next turn retries.
            log.error({ reason: r.reason }, "mirror: tmux respawn failed");
            if (eventId) {
              onSubmitted?.({ ok: false, retryable: r.retryable !== false, reason: `respawn failed: ${r.reason ?? "unknown"}` });
              if (s) await finalizeStream(a, s);
              if (a.outbound?.kind === "deferred") clearTimeout(a.outbound.timer);
              a.outbound = undefined;
              return;
            }
            a.tmuxPane = "";
          }
        }
        // Remember BEFORE inject (not after success): a fresh-spawn paste can
        // submit late, after our verifier reports failure. The tail still
        // surfaces the user's text, and without a pre-recorded entry the
        // dedupe filter wouldn't suppress it — user's chat msg gets echoed
        // back as a quoted bubble. Recording up front fixes that.
        // Last checkpoint before we touch the pane: a `/stop` (or a watchdog
        // fire) during the respawn above means this text is no longer wanted.
        // Without this, a tmux server that unwedges after the user gave up would
        // paste a minutes-old message into a session that has moved on.
        if ((a.injectGen ?? 0) !== myGen) {
          // Lift the spawn mute here too: this inject will never land, so the
          // pane's output (including whatever /stop interrupted) would otherwise
          // stay swallowed by onItem until some later message injects cleanly.
          a.muteUntilInject = false;
          log.warn({ target: a.target, sessionId: sid, myGen, gen: a.injectGen }, "inject aborted — superseded by /stop or watchdog");
          return;
        }
        if (!brief) pushSeal(a, { eventId: a.activeEventId, keys: sealKeys(effText), at: Date.now(), query: effText, channel: channel ?? baseOfKey(principal), speaker, fresh: true });
        touch(a.target);
        rememberInject(effText);
        // 首条注入带上宪章 preamble (印章/去重/轮次问话都记纯正文 —— cleanUserText
        // 在两侧剥掉 preamble, 认出的仍是同一句, 回执链的认领不受影响)。
        // 解除静默必须在 inject 之前: inject 内部的 freshSpawn 验证循环可达 10+s
        // (paste-verify + settle + waitForCleared + retry), 而 LLM 的回复可能在 Enter
        // 发出后 2-3s 就落盘 —— tail 在 mute 期间读到的 item 会被 onItem 永久丢弃,
        // 导致 turn_end 丢失, brief turn 无法收口, 后续消息全部错位 (off-by-one)。
        // 安全性: newSession 的 fresh pane 在 inject 前只写过 system/init (→ 无 item),
        // 用户行有 isOwnInject 过滤 —— 提前解除不会泄漏脏数据。
        a.muteUntilInject = false;
        const injectPane = a.tmuxPane;
        // 人话不再等 pane 闲 (§人话直入): `requireIdle` 在这一层只剩一个作用 —— 必须有 pane,
        // 不许退化成 spawn-mode (`--resume -p`) 的无窗口注入。忙闲交给 CLI 自己的输入队列:
        // 贴进运行中的一轮会被记成 queued 轮, 等它在 transcript 露面再接上这条 event。
        // slash 命令要等闲, 那一道在上面 (dispatch 开头) 已经拦过了。
        let r = await inject({
          text: charterPrefixOf(a, effText) + effText, images: effImages, cfg, log: log.child({ principal, sessionId: sid }),
          sessionId: sid, eventId, jsonlPath: a.jsonlPath, tmuxTarget: a.tmuxPane, freshSpawn,
          requireIdle: eventId ? () => true : undefined,
          guard: (phase, identity) => byTarget.get(a.target) === a && a.tmuxPane === injectPane && (a.injectGen ?? 0) === myGen && (!guard || guard(phase, identity)),
        });
        // 注入失败可以迟于转录消费；只认这一笔在原绑定转录里的标记，不用别轮产出猜 ACK。
        // 宪章已随这一条进了 pane; 失败可重试的 (消息事件层会重投) 不清 —— 重投接着带。
        // /clear 例外: 它自己不带 preamble, 而 tail 认出会话轮换 → contextCut → armCharter
        // 可能先于这里的返回发生, 清了就会把刚挂上的下一份宪章抹掉。
        if (r.ok && !armMigration) setCharterPending(a, undefined);
        onSubmitted?.(r);
        if (!r.ok) {
          // retryable = 一个字都没进输入框, 消息事件层会稍后重投 —— 不是失败, 别报 ✗
          // (每次退避重试都会走到这里, 报 ✗ 就是一串假警报)。
          if (r.retryable && eventId) {
            if (s) await finalizeStream(a, s);
            if (a.outbound?.kind === "deferred") clearTimeout(a.outbound.timer);
            a.outbound = undefined;
            return;
          }
          const note = r.uncertain
            ? "[mirror] ⚠ 暂时无法确认目标会话是否收到消息，已停止继续输入；为避免重复执行，不会自动重发"
            : `[mirror] ✗ ${r.reason ?? "failed"}`;
          const stillWanted = (): boolean => true;
          if (s) {
            s.acc = s.acc ? `${s.acc}\n\n${note}` : note;
            await finalizeStream(a, s, false, stillWanted);
          } else if (armMigration) {
            // /clear path has no live stream — surface failure as a one-shot
            // terse reply ("clean" per project convention).
            await replyOnInbound(inbound, inRoom, withTagHeader(a.target, "clean"));
          } else {
            // Deferred path: tear down outbound, surface error as standalone.
            // promote* may have already cleared the slot if a tail item raced
            // ahead of inject completion — in that case just send the error.
            if (a.outbound?.kind === "deferred") clearTimeout(a.outbound.timer);
            a.outbound = undefined;
            sendStandalone(a, note, stillWanted);
          }
          return;
        }
        // Inject "succeeded" but the input box never cleared — the target
        // session may be busy / not consuming input (long task, full context).
        // Hint the user once so a silently-dropped message isn't mistaken for a
        // wezard bug. Skip on the /clear path (armMigration), which has its
        // own "cleared" feedback below.
        //
        // OFF by default: the clear-check has a structural false-positive (the
        // tailFp can match the message's own echo line just above the input box
        // when it falls in the 5-row capture window), so in the common mirror
        // case this fires on essentially every message even though it landed
        // fine — pure noise. A genuinely dropped message still surfaces as the
        // `[mirror] ✗` hard failure above. Opt back in with
        // WEZARD_WARN_UNCERTAIN_INJECT=1 if you want the (noisy) heads-up.
        if (r.uncertain && !armMigration && envOf("WEZARD_WARN_UNCERTAIN_INJECT") === "1") {
          sendStandalone(a, `[mirror] ⚠️ 消息已发送,但目标会话似乎正忙或未响应(输入框未清空),可能未被处理。可稍后重试,或用 \`/sessions\` 切到其它会话。`);
        }
        // Follow a user-initiated same-dir fork (/clear or manual restart in the
        // live TUI) that would otherwise leave the tail — and the "…" bubble —
        // stuck on the dead old jsonl. /clear via WeCom (armMigration) has its
        // own watcher; skip spawn-mode (no shared pane to fork under us).
        if (!armMigration && a.tmuxPane) armSilentForkRebind(a, effText);
        // Confirm the /model picker. Early Enter (before the picker renders)
        // would leave it unconfirmed, so settle first; a late Enter is a
        // harmless no-op in the empty input box. On confirm, claude writes
        // "Set model to …" as <local-command-stdout> — that receipt is CLI-local
        // state and stays out of the chat (shared/cli-local-status.ts); the caller
        // reads it off the pane through model-select, not from WeCom.
        if (isModelSwitch && a.tmuxPane) {
          await sleep(1000);
          const e = await runTmux(["send-keys", "-t", a.tmuxPane, "Enter"]);
          if (e.code !== 0) log.warn({ pane: a.tmuxPane, reason: e.stdout.slice(-200) || e.code }, "/model confirm Enter failed — user can send /n manually");
        }
        // /clear was just injected — claude rotates sessionId on the next user
        // input. Arm a watcher to migrate the attachment onto the new jsonl,
        // and surface a standalone "cleared" so the user gets explicit
        // feedback (the skip-stream path otherwise leaves WeCom silent).
        if (armMigration) {
          // room 口径: 出站门已废, 确认就是一条普通 standalone (裸 "cleared"),
          // 不再加 [wezard] 前缀 —— 系统行前缀的写法只留 daemon 系统行那一处。
          sendStandalone(a, "cleared");
          a.clearRebind = { baseline: preClearBaseline! };
          startMigrationWatcher(a, preClearBaseline!, jsonlIsPostClearChild, 0, true);
        }
        // Don't await the stream's lifetime — it stays open until next inbound
        // or hard timeout. Releasing the inject queue here lets the next
        // dispatch start its inject promptly while tail content keeps flowing
        // into the (still-open) stream until superseded.
      }));
    },
  };
};

// 接线前的过渡订阅: 把企微点击帧经适配器的 cardActionOf 拆成中立 CardAction 喂给 bridge.onCardAction。
// 接线后 registry 的 sink.action 直接调 bridge.onCardAction, 这个函数连同 index.ts 里的那一行退役。
export const installMirrorEventListener = (
  client: WSClient,
  bridge: MirrorBridge,
  log: Logger,
): void => {
  client.on("event.template_card_event", (frame) => {
    const act = cardActionOf(frame as Parameters<typeof cardActionOf>[0], Date.now());
    if (!act) return;
    void bridge.onCardAction(act).catch((e: unknown) => log.warn({ err: errText(e), key: act.key }, "mirror card action failed"));
  });
};
