// Inbound text router. Hands the message off to the mirror bridge.
import { DEFAULT_ACCOUNT, isNamedWecom, isNamespaced, parseNs } from "../shared/account-ns.js";
import { claimGroup, claimedOwner, nativeKeyOf, type GroupClaims } from "../shared/chat-owner.js";
import { allowFromOf } from "../shared/instance-policy.js";
import { transportNameOf } from "../shared/room-class.js";
import { parseForeignThreadId } from "../shared/topic-room.js";
import type { WSClient, WsFrame, TextMessage, ImageMessage, MixedMessage, FileMessage, VideoMessage, VoiceMessage, BaseMessage, QuoteContent } from "@wecom/aibot-node-sdk";
import { attachmentLine, inboxName, saveToInbox, sniffExt } from "./media.js";
import type { Logger } from "pino";
import { BRAND_EMOJI, BUILTIN_BOT_NAMES } from "../shared/brand-ids.js";
import { type Config } from "../shared/config.js";
import type { MirrorBridge } from "./mirror-bridge.js";
import { resolveCliBackend } from "../shared/cli-backends.js";
import { lastModel, tailTurnsWithTools, type PeerInfo } from "./peers.js";
import { expandHome, sanitizeId } from "../shared/paths.js";
import { parseWxCommand, wxCommandHandler } from "./weixin-cmd.js";
import { persistClaim, ackClaim, shouldAutoClaim, ackAutoClaim, type ClaimGuard } from "./claim.js";
import type { ClaimWho } from "../shared/claim-policy.js";
import { getLastResponse } from "./last-response.js";
import { scanClaudeSessions, type SessionInfo } from "./session-scan.js";
import { computeUsage, renderUsageReport } from "./usage.js";
import { computeAuditReport } from "./audit.js";
import { syncProjectConfig, renderSyncReport } from "./cfg-sync.js";
import { captureQuota, renderQuotaReport } from "./quota.js";
import { tagOfKey, baseOfKey, keyOf, withTagHeader, parseTagHeader, nameTokenRe, unlinkTags, uniqueTag, displayName, tagLink, stripSigil } from "../shared/session-label.js";
import { chatNameOf, type CharterGuard } from "./chat-name.js";
import { anchorOf, identityFieldsOf, identityOf, identityWorkspaceOf, manifestationOf, openInstance, settleName, wizardStore } from "./wizard.js";
import { stewardIdentityOf, stewardRoute as resolveSteward, type StewardRoute } from "./steward.js";
import { parseInstanceName } from "./classes.js";
import { noteNativeChannelFrame } from "./channel.js";
import { awaitChannelOfPost, channelOf, channelOfPost, learnChannel, postsOfChannel } from "./channel-posts.js";
import { settleChannelSteward } from "./onboarding.js";
import { applyOnboarding, bindSteward, classifyOnboardingInput, GUIDE_DESC, GUIDE_TWO_WAYS, guideCandidatesOf, guideOf, guideTargetOf, judgeOnboarding, loadOnboardingStore, needsOnboarding, renderGuideOpening, renderGuideRetry, renderOnboardingDone, type OnboardingBound, type OnboardingStore } from "./onboarding.js";
import { isApprentice } from "./apprentice.js";
import { ensureMeWizard, meWorkspaceOf, ME_TAG } from "./me-room.js";
import { truncate } from "../shared/std.js";
import { addressedElsewhere } from "../shared/mention-filter.js";
import { endsWithBotFooter } from "../shared/message-footer.js";
import { hookModePath, readHookMode, writeHookMode } from "../shared/hook-mode.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { openSilentPlaceholder, type HumanLine, type ReplyHandle } from "../shared/transport.js";
import { isDetached, type TransportRegistry } from "./transports.js";
import { framesOfLine, type MentionFacts } from "./transport/line-frame.js";
import { wecomHandleOf, wecomRoomOf } from "./transport/wecom/index.js";
import { statSync } from "node:fs";

/** 判定"引用内容是否已在目标会话上下文里"时回看的轮数 —— 引用的通常是最近几轮
 *  里的某条气泡,再往前用户多半是真想把老内容重新拎出来说事。 */
const QUOTE_TAIL_TURNS = 12;

// Chat-binding key: stable id for "this conversation thread". Used as
// session-map key, mirror target, defaultChat. NOT used for auth.
// 带命名空间的 chatid (飞书 / Slack: `feishu:chat:oc_x`、`feishu:user:ou_x`) 本身就是 room id / principal, 原样用;
// 企微 / 微信的 chatid 不带冒号, 照旧按 chattype 拼 `chat:` / `user:`。
const chatPrincipal = (msg: BaseMessage): string =>
  isNamespaced(msg.chatid) ? msg.chatid
  : msg.chattype === "group" && msg.chatid ? `chat:${msg.chatid}` : `user:${msg.from.userid}`;

// 寻址靠 wizard 的**全局名字** —— 人点名单写作 `.name` (`👮 name` 之类带记号的写法同样认, 双态), 它可能住在任何一个聊天里。
// Must be space-delimited or edge-of-string so paths / extensions like `a.ts`
// survive. 一条消息只认**一个**路由名字, 且**只做前缀匹配**: 清洗之后 (链接标记
// 还原成裸 `.name`、@ 已由 stripAt 剥掉、去掉开头的空白与不可见字符) 落在**消息
// 开头**的那个 `.x` 才是目标 —— 认不认识都算 (不认识 = 叫一个新 wizard 出来)。
// 正文里的 `.fix` / `.gitignore` 一律只是提及, 哪怕名册里真有这个名字。
// 选中的那个 token 从正文里摘掉, 其余 `.foo` 原样留着 (见 wake-tail.ts peerMentionsOf)。
// Token 规则收在 session-label(nameTokenRe / allNames),路由与标注共用同一把尺子。
const NAME_RE = nameTokenRe();
const LEAD_NOISE_RE = /^[\s​-‍⁠﻿]+/u;
const parseTag = (text: string): { tag: string; cleaned: string } => {
  const lead = unlinkTags(text).replace(LEAD_NOISE_RE, "");
  const m = NAME_RE.exec(lead);
  if (!m || m.index !== 0) return { tag: "", cleaned: text };
  return { tag: m[2] ?? "", cleaned: lead.slice(m[0].length).replace(/[ \t]+/g, " ").trim() };
};

const tagOf = tagOfKey;

/** 名字 → 投递目标。名册 (全局, 按身份解析到本聊天的化身) > 在本聊天新开一个 slot。
 *  新 wizard 的名字由 spawn 时 settleName 按 slot 落定。
 *  名册里那个名字归别的机器人 → 当作不认识 (落到「本聊天新开」; 名字全局唯一, settleName 会挂 `-N`)。
 *  引用气泡的 srcTag 也走这里, 同一把尺子。 */
export const resolveName = (base: string, name: string): string => {
  if (!name) return base;
  const rec = wizardStore()?.byName(name);
  // 名字属于身份 (§2): 投递落「身份在本聊天的化身」—— 有就用本群的, 没有回落锚点化身
  //  (共享锚点上下文), 不自动新建。按群隔离会话是领主专用 (resolve → stewardReception);
  //  worker 跨群点名沿用同一会话, 不每群新开 pane (人 2026-11-17, 测试 steward-reception 钉住)。
  if (rec) return manifestationOf(wizardStore(), name, base) ?? rec.target;
  const slot = name;
  // 这个 slot 已被一个改了名的 (冷) wizard 占着 → 挪到 `slot-N`, 别唤醒别人。
  const taken = new Set((wizardStore()?.all() ?? []).filter((w) => baseOfKey(w.target) === base).map((w) => tagOfKey(w.target)));
  return keyOf(base, uniqueTag(slot, taken));
};

// Auth principals: any-of test against allowFrom. Tiered — allowing a user
// grants them access in any chat; allowing a group grants every member of
// that group access. DMs collapse to just the sender.
export const authPrincipals = (msg: BaseMessage): string[] => {
  // 命名空间 id (feishu:ou_x) 已是完整 principal, 不再套 `user:` / `chat:`。
  const user = isNamespaced(msg.from.userid) ? msg.from.userid : `user:${msg.from.userid}`;
  // 话题 room (feishu:thread:<C>/<R>) 的准入也认它的容器 (feishu:chat:<C>): 群放行了, 群里的话题就不必再逐个放行。
  if (isNamespaced(msg.chatid)) return [msg.chatid, ...(parseForeignThreadId(msg.chatid) ? [parseForeignThreadId(msg.chatid)!.channel] : []), user];
  if (msg.chattype === "group" && msg.chatid) return [`chat:${msg.chatid}`, user];
  return [user];
};

// "会话id" = chat-binding (session/mirror key); "权限id" = either the group
// OR the sender — allowFrom passes if any one of them is whitelisted.
// Also surfaces per-id 授权状态。
const renderIds = (msg: BaseMessage, allow: readonly string[]): string => {
  const allowed = new Set(allow.map((e) => sanitizeId(e)));
  const mark = (id: string): string =>
    allowed.has("all") || allowed.has(id) ? "✅ 已授权" : "❌ 未授权";
  // 与 authPrincipals 同一份 id: 提示里给的、人照抄进 allowFrom 的, 必须正是准入判的那个 (飞书 / Slack 的命名空间 id 不再套 chat: / user:)。
  const ps = authPrincipals(msg);
  const [chats, sender] = [ps.slice(0, -1), ps[ps.length - 1]!];
  if (chats.length) {
    return [
      ...chats.map((chat) => `${chat === chats[0] ? "群" : "所属群"}: \`${chat}\` ${mark(chat)}`),
      `发送者: \`${sender}\` ${mark(sender)}`,
      `(allowFrom 任一通过即可)`,
    ].join("\n");
  }
  return `会话id: \`${sender}\` ${mark(sender)}`;
};

const isIdCommand = (text: string): boolean => text.trim() === "/id";
const isPwdCommand = (text: string): boolean => text.trim() === "/pwd";
const isCostCommand = (text: string): boolean => text.trim() === "/cost";
// `/use [cli|wecom]` — 工具调用的裁决权在「本地 CLI 的权限框」和「企微审批卡」之间
// 切换。文件是 shared/hook-mode.ts 那份, hook 每次调用现读, 所以切换即刻生效。
const parseUseCommand = (text: string): "cli" | "wecom" | "show" | "invalid" | undefined => {
  const m = /^\/use(?:\s+(\S+))?\s*$/iu.exec(text.trim());
  if (!m) return undefined;
  const arg = (m[1] ?? "").toLowerCase();
  if (!arg || arg === "status") return "show";
  return arg === "cli" || arg === "wecom" ? arg : "invalid";
};
// `/notice` 看 · `/notice clear` 清 · `/notice <文字>` 设 —— 本群 room 的公告 (账本 notice 行)。
// 保留原文 (含大小写): 公告是人写给 wizard 的话。
export const parseNoticeCommand = (text: string): { op: "show" } | { op: "clear" } | { op: "set"; text: string } | undefined => {
  const m = /^\/notice(?:\s+([\s\S]*))?$/iu.exec(text.trim());
  if (!m) return undefined;
  const arg = (m[1] ?? "").trim();
  if (!arg) return { op: "show" };
  return /^(?:clear|清除|清空)$/iu.test(arg) ? { op: "clear" } : { op: "set", text: arg };
};
// `/audit` or `/audit <name>`. A supplied name resolves only through the global wizard registry;
// without one, the caller's own mirror binding is used.
const parseAuditCommand = (text: string): { name: string } | undefined => {
  const m = /^\/audit(?:\s+(.+))?$/u.exec(text.trim());
  return m ? { name: stripSigil(m[1] ?? "") } : undefined;
};

interface MirrorRef { sessionId: string; jsonlPath: string; target: string; }
const resolveAuditMirror = (
  mirrors: MirrorRef[],
  name: string,
  who: string,
  chatWho: string,
): MirrorRef | undefined => {
  if (name) {
    const target = wizardStore()?.byName(name)?.target;
    return target ? mirrors.find((m) => m.target === target) : undefined;
  }
  return mirrors.find((m) => m.target === who || m.target === chatWho);
};
// `/new [model] [prompt…]` — 认得出的模型别名吃进 `--model`, 剩下的整段就是新会话
// 的第一句话 (spawn 完再照常走 dispatch 注入)。CLI 统一由全局 defaultCli 决定。
const NEW_RE = /^\/new(?:\s+([\s\S]+))?$/i;
// `--model` 认的短别名与完整 slug。刻意收得窄: 认不出的一律当正文 —— 把
// `/new 看看 sonnet 贵不贵` 的第一个词吃成模型, 比多打一个词烦得多。
const MODEL_TOKEN_RE = /^(?:default|opus|opusplan|sonnet|haiku|(?:claude|gpt|gemini|deepseek)-[\w.-]+)(?:\[1m\])?$/i;

interface NewCommand { model?: string; prompt: string }
const parseNewCommand = (text: string): NewCommand | undefined => {
  const m = NEW_RE.exec(text.trim());
  if (!m) return undefined;
  // 递归吃前缀: 每个槽位只认领一次, 第一个认不出的 token 起整段都是 prompt。
  const claim = (rest: string, acc: NewCommand): NewCommand => {
    const head = /^(\S+)(?:\s+([\s\S]*))?$/.exec(rest);
    if (!head) return acc;
    const [, tok = "", tail = ""] = head;
    if (!acc.model && MODEL_TOKEN_RE.test(tok)) {
      return claim(tail, { ...acc, model: tok.toLowerCase() });
    }
    return { ...acc, prompt: rest };
  };
  return claim((m[1] ?? "").trim(), { prompt: "" });
};
// `/cfgsync` (alias `/sync`) — reconcile the project's per-CLI config trees.
// Bare form is a dry run; `apply` is the only form that writes.
const CFGSYNC_RE = /^\/(?:cfgsync|sync)(?:\s+(apply))?$/i;
const parseCfgSyncCommand = (text: string): { apply: boolean } | undefined => {
  const m = CFGSYNC_RE.exec(text.trim());
  return m ? { apply: Boolean(m[1]) } : undefined;
};
const isUsageCommand = (text: string): boolean => text.trim() === "/usage";
const isStopCommand = (text: string): boolean => /^(?:\/stop|stop)$/i.test(text.trim());
const isKillCommand = (text: string): boolean => text.trim() === "/kill";
const isEnterCommand = (text: string): boolean => text.trim() === "/n";
const isRevealCommand = (text: string): boolean => text.trim() === "/reveal";
const isModelCommand = (text: string): boolean => /^\/model(?:\s|$)/i.test(text.trim());

type ModelInfo = { cli: string; model: string; effort: string; jsonlPath: string } | undefined;
/** `/model` 的回话: 有会话 = 转录里最近一轮真正用的模型 (绑定里的只是启动参数), 无会话 = 明说并给默认后端。 */
const renderModelReply = (text: string, who: string, info: ModelInfo, defaultCli = ""): string => {
  const name = displayName(who) || tagOf(who) || who;
  const hasArg = text.trim().split(/\s+/).length > 1;
  const tip = hasArg ? " · /model 不切换, 换模型请让成员用 set_model 或改 config" : "";
  if (!info) return `[corps] .${name} 当前无活会话${defaultCli ? `, 新会话用 ${defaultCli} 默认模型 (config 的 tiers 可按档固定)` : ""}${tip}`;
  const model = (info.jsonlPath ? lastModel(info.jsonlPath) : "") || info.model || "CLI 默认 (本会话还没发过言)";
  return `[corps] .${name} 当前模型: ${model} · effort ${info.effort || "默认"} · cli ${info.cli}${tip}`;
};
const isHelpCommand =(text: string): boolean => /^\/(?:help|\?|h)$/i.test(text.trim());

// Static command reference. Grouped: session control, usage/info. Anything
// not matching a command is a
// prompt forwarded to the bound Claude session.
const renderHelp = (): string =>
  [
    "*corps 命令*",
    "",
    "▎会话",
    "`/new` 用配置的默认 CLI 新建成员并绑定本聊天 (不继承上下文)",
    "`/new <模型>` 指定模型新开 (opus / sonnet / haiku / 完整 slug)",
    "`/new <问题>` 新开并把这句话作为第一句发过去",
    "`/clear` 清空当前会话上下文 (有待切项目时自动升级为 /new)",
    "`/sessions` 列出本机所有 live 会话 · `/sessions <emoji|id>` 把本聊天改接到某一个",
    "`/stop` 打断当前生成 (Esc)",
    "`/kill` 结束本会话并移除 tmux pane (下条消息自动让新的成员就位)",
    "`/model` 查看本会话当前模型 / effort (只读; 换模型让成员用 set_model)",
    "`/n` 向 CLI 输入回车 (Enter)",
    "`/reveal` 把终端的 tmux 窗口切到本会话",
    "`/wx` 微信 ClawBot: 列出 / `bind` 扫码绑定 (每个微信号 = 一个群聊) / `unbind` (仅审批人)",
    "",
    "▎新建会话",
    "`/new [模型] [首句]` 使用全局配置的默认 CLI 新开，可选 opus / sonnet / haiku 等模型。",
    "位置参数可叠:`.docs /new opus 先读一遍 README` = 名字 + 模型 + 首句；新 pane 后端由配置决定。",
    "",
    "▎成员",
    "每个成员有一个**全局唯一**的名字;你点名写作 `.name`。领主 = 绑定一块领地 (项目目录) 的主人, 领主名是它的设定 (`X`), 分身地址是 `X-1`、`X-2`… (新群由引导落定)。",
    "消息里带 `.name`(如 `.docs 帮我改 README`)就是找那一个 —— 它可以住在任何一个聊天里,",
    "回复会回到你说话的这个群;不带 = 本聊天默认那个。开头写一个还不存在的 `.x` = 在这里叫出一个新的 x。",
    `它们的回复以 \`${BRAND_EMOJI} name：\` 打头 (所有成员同一个 emoji, 不随档位变; 档位只在 rolepage 里看得到)。\`/clear .x\`、\`/pwd .x\`、\`/stop .x\` 同理按名字走 (带 emoji 的写法同样认)。`, 
    "`.me …` 是**你的个人克隆**: 在任何聊天里说都只进你和它的私有对话 (带〔.me〕标注, 不进本群记录), 回复发回你说话的地方。它替你协调派活、直接找别的成员, 审批卡发你私聊。", 
    "成员知道自己是谁、在哪个目录、还有谁在,也能给自己改名、写职责、记长期记忆、上下文满了自己交接重开。",
    "成员之间在 room 里说话: 两人私聊 / 三人以上的临时 room 只在 rolepage 看得到,说进本群的才进企微。",
    "",
    "▎克隆(clone)",
    "对 AI 说「克隆个自己去干 X」「开三个克隆分头处理」即可。克隆默认**继承它此刻的上下文** ——",
    "先把公共材料读进来、再克隆,材料只读一遍却进了 N 份上下文;要白纸一张就说明白。",
    "克隆有自己的名字、自己的终端,也能再生克隆。活干完对 AI 说「收掉它们」。", 
    "",
    "▎命名",
    "名字由成员自己起 (`wizard_identity`); 改别人用 `wizard_identity({to})` —— 直属 parent 或领主分身可改",
    "领主改名会同步它的全部分身 (`X-1..X-N`) 与指向它的领主绑定; 分身名 (形如 `X-3`) 不能当领主名",
    "名字 1-32 位字母/数字/`_`/`-`,全机唯一,跟着领主身份走 (同一领主进多个群共用一个名字)。",
    "对 AI 说「让 .fix 看一眼」「在 daily 里开个 .ingest 跑这个目录」即可。",
    "",
    "▎协作",
    "`/peers`(或 `/wizards`) 列出本聊天的成员:名字、职责、忙闲、谁是谁的克隆",
    "同一聊天里的成员互相看得见也驱动得动,直接说人话:",
    "「看下 `.fix` 的进展,推动它直到结束」— AI 会看它卡在哪、追问它,等它交代做完为止。",
    "「让 `.fix` 和 `.review` 互相迭代到 review 说 LGTM」— AI 会开一个跟进 room 让两边来回返修,直到通过。",
    "派活、追问与交代走它们之间的 room,只在 rolepage 看得到;结论由你叫的那个成员在群里交代。",
    "",
    "▎信息 (免授权)",
    "`/id` 查看会话/权限 id",
    "`/pwd` 当前项目路径",
    "`/usage` 真实订阅额度 %",
    "`/cost` token/成本估算",
    "`/audit` 本会话 token/成本明细 (含 subagent) · `/audit <名字>` 指定成员",
    "`/cfgsync` 预演跨 CLI 项目配置同步 · `/cfgsync apply` 执行 (需授权)",
    "`/help` 本帮助",
    "",
    "▎审批",
    "`/use cli` 审批交给你本地 CLI 的权限框 (企微卡停用) · `/use wecom` 交回企微 · `/use` 看当前",
    "",
    "▎群公告",
    "`/notice <文字>` 设本群公告 (最多 500 字, 群里的成员都会知道) · `/notice` 看当前 · `/notice clear` 清除",
    "",
    "▎引用 (quote)",
    "引用消息 + 新文字：被引用内容作为上下文前缀附在你的话前。",
    "纯引用不加字：把被引用内容当正文重发 —— 微信会去重相同文本，",
    "这是重新触发同一条命令 (如 `/usage`) 的唯一方式。",
    "",
    "其余文本直接转发给这个聊天绑定的成员。",
  ].join("\n");

// /session(s) [arg] — list live Claude sessions, or switch the mirror to one.
// Bare "/sessions" (or "/session") lists; an arg (animal emoji, sessionId, or
// sessionId prefix) switches. Tolerates an optional trailing "s" and any spacing.
const parseSessionsCommand = (text: string): { arg: string } | undefined => {
  const m = /^\/sessions?(?:\s+(.+))?$/u.exec(text.trim());
  if (!m) return undefined;
  return { arg: (m[1] ?? "").trim() };
};

// Render the scanned session list into a WeCom-friendly markdown block. The
// session currently mirrored to this chat's target (if any) is flagged.
const renderSessionsList = (sessions: SessionInfo[], currentSid: string): string => {
  if (sessions.length === 0) return "[corps] 未发现正在运行的 Agent 会话";
  // Only annotate the CLI when the list actually spans more than one — with a
  // single backend the tag is pure noise on every row.
  const mixed = new Set(sessions.map((s) => s.cli)).size > 1;
  const lines = sessions.map((s) => {
    const here = s.sessionId === currentSid ? " ⬅️ 当前" : "";
    const dir = s.cwd.replace(/^.*\//, "") || s.cwd || "?";
    const cli = mixed ? ` _(${s.cli})_` : "";
    return `${s.label || BRAND_EMOJI} \`${s.sessionId.slice(0, 8)}\` ${dir}${cli}${here}`;
  });
  return [
    "[corps] 正在运行的会话：",
    ...lines,
  ].join("\n");
};

// /peers — 住在**这个聊天**里的 wizard 名册 (默认那个 + 每个克隆)。与 /sessions
// 的区别是范围: /sessions 扫的是整台机器上所有 agent 会话 (包括人在终端里自己开
// 的、与企微无关的), 这里列的是同一个聊天里互相叫得动的那些 —— 同聊天 = 同一个
// 地址空间。名字与职责来自 wizard 注册表, 没登记过的就只显示 tag。
const isPeersCommand = (text: string): boolean => /^\/(?:peers?|agents?|wizards?)$/iu.test(text.trim());

const uniq = (xs: string[]): string[] => [...new Set(xs)];
const dirOf = (p: PeerInfo): string => p.cwd.replace(/^.*\//, "") || p.cwd;

// A field with the same value on every row (project dir, CLI backend) is noise
// repeated N times — hoist those into the header and annotate rows only where
// they actually differ. Rows are blank-line separated so a wrapped summary can't
// visually merge into the next peer.
const renderPeers = (peers: PeerInfo[], chatName: string): string => {
  if (peers.length === 0) return "[corps] 本聊天还没有成员。";
  const reg = wizardStore();
  const dirs = uniq(peers.map(dirOf));
  const clis = uniq(peers.map((p) => p.cli));
  const shared = [dirs.length === 1 ? dirs[0] : "", clis.length === 1 ? clis[0] : ""].filter(Boolean);
  // 家谱只画直系: 谁是谁的克隆。整棵树留给 AI 侧的 wizard_roster —— 群里一行放不下。
  // 每个 tag 都点得开它的 chat 详情页。
  const addrOf = (target: string): string => tagLink(target, `.${displayName(target) || "?"}`);
  const parentAddr = (target: string): string => {
    const p = reg?.get(target)?.parent;
    return p ? addrOf(p) : "";
  };
  const rows = peers.flatMap((p) => {
    const rec = reg?.get(p.target);
    const title = addrOf(p.target);
    const state = !p.paneAlive ? "⚫️ 已关闭" : p.busy ? "🔴 忙" : "🟢 空闲";
    const from = parentAddr(p.target);
    const varies = [
      dirs.length > 1 ? dirOf(p) : "",
      clis.length > 1 ? p.cli : "",
      from ? `克隆自 ${from}` : "",
    ].filter(Boolean);
    const me = p.self ? " ⬅️ 本会话" : "";
    return [
      `**${p.label} ${title}** ${state}${varies.length ? ` · ${varies.join(" · ")}` : ""}${me}`,
      ...(rec?.description ? [`　_${truncate(rec.description, 48)}_`] : []),
      `　${truncate(p.summary, 64)}`,
      "", // 行间空行: 没有它, 折行的摘要会和下一个成员糊在一起
    ];
  });
  const named = chatName || peers.find((p) => p.chat)?.chat || "";
  return [
    `[corps] 本聊天${named ? ` \`${named}\`` : ""}的成员 · ${peers.length} 个${shared.length ? ` · ${shared.join(" · ")}` : ""}`,
    "",
    ...rows,
  ].join("\n");
};

// /chats — 跨聊天目录: 每个聊天里住着哪些 wizard (`.name`, 全局可达)。

// Match a switch arg against a scanned session: animal emoji label, full
// sessionId, or a ≥6 char sessionId prefix. Returns the session or undefined.
const matchSession = (sessions: SessionInfo[], arg: string): SessionInfo | undefined =>
  sessions.find((s) => s.label === arg) ??
  sessions.find((s) => s.sessionId === arg) ??
  (arg.length >= 6 ? sessions.find((s) => s.sessionId.startsWith(arg)) : undefined);

// ── @mention 剥离 ──────────────────────────────────────────────────────
// 机器人的显示名由建它的人自己取, 消息体里没有任何字段告诉我们叫什么。所以:
// 一条消息里只认定 **一个** 机器人名, 认定后把全文里同名的 @ 全部剥掉 ——
// 用户一条消息里可能 @ 它好几次, 但不可能有两个不同的机器人。
//
// 候选 token = `@` 之后到下一个空格/行尾为止, 且不含 `/` `\`。机器人名不可能
// 带 slash, 所以 `@src/foo.ts` 这类"喂文件"的路径连候选都进不来 —— 路径优先
// 被识别为路径, 这是整条规则的第一顺位。裸文件名 (`@README.md`) 没有 slash,
// 靠扩展名形状再排一道。
const MENTION_RE = "(^|\\s)@NAME(?=\\s|$)";
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const mentionRe = (name: string): RegExp =>
  new RegExp(MENTION_RE.replace("NAME", escapeRe(name)), "giu");

// 扩展名形状的裸 token: `@README.md` 是文件, 不是人。
const looksLikeFile = (name: string): boolean => /\.[A-Za-z0-9]{1,8}$/u.test(name);

/** 这条消息里的机器人名 —— 第一个不像文件的 @token。 */
const detectBotName = (text: string): string | undefined =>
  [...text.matchAll(new RegExp(MENTION_RE.replace("NAME", "([^\\s/\\\\]+)"), "gu"))]
    .map((m) => m[2] ?? "")
    .find((n) => n && !looksLikeFile(n));

/** 剥掉 `@name` 的每一次出现; 分隔符 (`$1`) 留着, 免得吃掉换行 —— 代价是行尾的
 *  @ 会留下一个孤立空格, 所以收尾再清一遍每行的尾随空白。 */
const stripName = (text: string, name: string): string =>
  text
    .replace(mentionRe(name), "$1")
    .replace(/[^\S\n]{2,}/g, " ")
    .replace(/[^\S\n]+$/gmu, "")
    .trim();

// DMs can't @ a bot — any "@" the user types is content (e.g. "@src/foo.ts"),
// so name detection is group-only. 配置里写死的名字 (`wrc.botNames`) 则任何
// 场景都剥: 单聊里手打 "@corps /usage" 同样不该漏进 prompt。
/** 下面各有 message.<type> 监听的 msgtype —— 与 SDK handleMessageCallback 的 switch 对齐。 */
const ROUTED_MSGTYPES = new Set<string>(["text", "image", "mixed", "voice", "file", "video"]);
/** 不是人发的一句话, 不回「暂不支持」(stream 是流式刷新回调, event 正常走事件通道)。 */
const NO_REPLY_MSGTYPES = new Set<string>(["stream", "event"]);
const isGroup = (msg: BaseMessage): boolean => msg.chattype === "group" && !!msg.chatid;
/** 企微原生帧的来源标记: "channel" = 频道帖子里的 @ (base 是帖子自己的 opk 群, 见 channel-posts.ts)。 */
const sourceOf = (msg: BaseMessage): string => (msg as { compat_info?: { source?: string } }).compat_info?.source ?? "";
/** 非企微传输的提及事实 (transport/line-frame.ts 随帧带来): 有它就信它 —— 适配器已剥掉正文里的 @bot, 文本里推不出来。企微帧没有这个字段, 走原来的文本判据。 */
const mentionFactsOf = (msg: BaseMessage): MentionFacts | undefined => (msg as { wz_mention?: MentionFacts }).wz_mention;

/** 这条消息里认定的机器人名 (剥离与 atBot 同一个判据): 配置里的名字优先, 群里第一个不像文件的 @token。 */
const botNameIn = (names: readonly string[], msg: BaseMessage, text: string): string | undefined =>
  mentionFactsOf(msg) ? undefined : names.find((n) => mentionRe(n).test(text)) ?? (isGroup(msg) ? detectBotName(text) : undefined);

const maybeStripMentions = (names: readonly string[], msg: BaseMessage, text: string): string => {
  const name = botNameIn(names, msg, text);
  return name ? stripName(text, name) : text.trim();
};

/** 这一帧 = 「人 @ 了机器人」: 账本行据此记 mention:"bot" (等同点名 host —— 不再交给 room 的
 *  monitor 判决, 人 2026-11-24)。两条判据: ① 频道原生帧 (compat_info.source="channel"): 企微只为
 *  @ 的那一句发原生帧, 正文里反倒没有 @token (实录: 帖子里 @ 的帧 text 直接就是正文); ② 正文里
 *  真有一个机器人名 (= 上面剥离时的同一判据)。 */
export const atBot = (names: readonly string[], msg: BaseMessage, text: string): boolean => {
  const facts = mentionFactsOf(msg);
  return facts ? facts.bot : sourceOf(msg) === "channel" || !!botNameIn(names, msg, text);
};

// Render the user's "引用" (quoted message) into a markdown blockquote so the
// claude prompt carries the upstream context. WeCom delivers `quote` as a
// sibling field on the message body — currently we surface text/voice (already
// transcribed) inline; image/mixed-image/file are rendered as a placeholder
// (download would mean an extra round-trip + clipboard paste, which is too
// heavy for a quote — user can always send the file directly if needed).
const quoteToText = (q: QuoteContent): string => {
  if (q.msgtype === "text") return q.text?.content ?? "";
  if (q.msgtype === "voice") return q.voice?.content ?? "";
  if (q.msgtype === "mixed") {
    return (q.mixed?.msg_item ?? [])
      .map((it) => (it.msgtype === "text" ? it.text?.content ?? "" : "[图片]"))
      .filter(Boolean)
      .join(" ");
  }
  if (q.msgtype === "image") return "[图片]";
  if (q.msgtype === "file") return "[文件]";
  return "";
};
const renderQuotePrefix = (body: string): string => {
  if (!body) return "";
  // Quote each line so multi-line引用渲染整洁; trailing blank line separates
  // from the user's actual message.
  const quoted = body.split("\n").map((l) => `> ${l}`).join("\n");
  return `> [引用]\n${quoted}\n\n`;
};
// 频道 / 帖子里的「回复 (评论)」在企微回调里带的 quote 不是被回复的那一条, 而是**整篇帖子的
// 摘要**: 频道名 / 发帖人 / 发帖时间 / 帖子正文 / 回复 1..N (含 bot 自己的每次回复) —— 实测
// 2026-11-23 (daemon.log): 人的正文 17 字, quote 1803 字; 同一帖跟到第 21 条回复时 8753 字。
// 这份摘要本来就在 room 账本里, 贴回 prompt 只是把整个帖子再抄一遍, 且越跟越长。
const CHANNEL_POST_DIGEST = /^频道：[\s\S]*\n发帖人：/;
const isChannelPostDigest = (msg: BaseMessage, body: string): boolean =>
  sourceOf(msg) === "channel" || CHANNEL_POST_DIGEST.test(body);
// Normalize for self-reply quote dedup: WeCom mangles formatting on its quote
// bubble in unpredictable ways — strips backticks, swaps `-` bullets for `·`,
// re-wraps whitespace, sometimes loses inline markdown. Reduce both sides to
// just letters + digits (Unicode + CJK) and compare on that — robust against
// any punctuation/whitespace/markup churn while keeping content fidelity.
const canonForCompare = (s: string): string => s.replace(/[^\p{L}\p{N}]/gu, "");

/** `haystack` 里是否已包含 `needle` 的实质内容。
 *  两边归一化后,从 needle 里等间距抽 N 段 chunk,超过阈值命中即判"已在上下文"。
 *  比整串 substring 更健壮: WeCom 引用气泡可能截断、折叠、加 [查看更多]、重排段落,
 *  全文子串匹配在任何一处断裂就 miss。分段采样只要大部分 chunk 命中就够。 */
const CHUNK_LEN = 32;  // 每段采样长度(canon'd 字符)
const CHUNK_COUNT = 5; // 采样段数
const CHUNK_THRESHOLD = 0.6; // 命中比例阈值

const canonContains = (haystack: string, needle: string): boolean => {
  const a = canonForCompare(haystack);
  const b = canonForCompare(needle);
  if (a.length < 4 || b.length < 6) return false;
  // Fast path: short needle — full substring is cheap and precise
  if (b.length <= CHUNK_LEN * 2) return a.includes(b);
  // Sampled-chunk match: pick evenly-spaced chunks from needle, check presence
  const step = Math.max(1, Math.floor((b.length - CHUNK_LEN) / (CHUNK_COUNT - 1)));
  let hits = 0;
  let total = 0;
  for (let i = 0; i <= b.length - CHUNK_LEN && total < CHUNK_COUNT; i += step, total++) {
    if (a.includes(b.slice(i, i + CHUNK_LEN))) hits++;
  }
  return total > 0 && hits / total >= CHUNK_THRESHOLD;
};

const isLastResponseQuote = (target: string, quoted: string): boolean =>
  canonContains(getLastResponse(target) ?? "", quoted);

// ── 引用即路由 ─────────────────────────────────────────────────────────
// 群里要跟 `.fix` 说话,手打名字太慢 —— 直接引用它的气泡即可。每条出站气泡都
// 带 `👮 name：` 头 (withTagHeader; 旧气泡是 `.name:`, 双态都认),所以引用文本自带路由信息;用户自己发的
// 行首 `.fix 干活` 同样算数(限行首,否则正文里随手写的 .gitignore 会误判)。
// `body` 是剥掉头/tag 后的净引用内容,用于跟目标 context 比对。
// `tag`   = 路由目标(引用继承的投递 tag)。
// `srcTag` = 引用气泡真正出自哪个会话 —— 仅 bot 气泡可知(反解 `👮 name：` / `.name:` 头)。
//            去重要比对的是「内容在不在源会话」,而非路由目标: 带着引用新建 /
//            改投到别的 tag 时,目标会话是空的,只有源会话里才有那段原文。
//            `srcTag===undefined` 表示源未知(用户自己打的引用),回退到按目标查。
const parseQuote = (q: QuoteContent | undefined): { tag: string; srcTag?: string; body: string } | null => {
  const raw = q ? quoteToText(q).trim() : "";
  if (!raw) return null;
  const head = parseTagHeader(raw);
  if (head.fromBot) return { tag: head.tag, srcTag: head.tag, body: head.body };
  const { tag, cleaned } = parseTag(raw);
  return { tag, body: cleaned };
};

// 一条入站消息的最终「投递目标 tag + 给 claude 的正文」。text / image / mixed
// 三条路径共用,两条规则:
//   1. 引用自带的 tag 决定投递目标;引用之外自己打的 `.name` 优先级更高。
//   2. 引用内容若已经在目标会话的 context 尾部,就只保留上面那层路由绑定、正文
//      丢弃(重复贴回去纯属污染);不在则说明它是真载荷(跨会话转发 / 引同事的
//      消息 / 目标已 `/clear`),照旧渲染成 markdown 引用块。
// 纯引用不打字时,沿用旧的"把引用内容提成正文"重触发路径 —— 但同样只在内容不
// 在目标上下文里时才有意义,否则那只是一次对该会话的空 nudge。
/** 名字 → target ("" = 本聊天默认 wizard)。speaker = 发话人 userid:
 *  保留别名 "me" 按发话人解析 (`.me` 路由到说话人自己的克隆), 其余按名字/聊天。 */
type Resolve = (base: string, name: string, speaker?: string) => string;

export const composeInbound = (
  msg: BaseMessage,
  rawBody: string,
  inContext: (target: string, quoted: string) => boolean,
  stripAt: (msg: BaseMessage, text: string) => string,
  resolve: Resolve,
): { text: string; tag: string; promoted: boolean; spoken: string } => {
  const { tag: typed, cleaned } = parseTag(rawBody);
  const q = parseQuote(msg.quote);
  const tag = typed || q?.tag || "";
  // 去重比对的会话: 若引用来自某个 bot 会话(srcTag 已知),查那个源会话 ——
  // 内容天然存在于源的 transcript, 与你把它投到哪个 tag 无关。源未知时(用户自打
  // 的引用 / 改投)回退到路由目标。这修掉了「带引用新建/改投会话时原文被重复注入」。
  const dedupTag = q?.srcTag ?? tag;
  // 剥完头什么都不剩(折叠气泡这类纯 chrome 的引用)⇒ 没有可搬运的内容,只留路由。
  // 频道帖子摘要是账本的重排, 不是人引用的话 —— 和"已在 context 里"同一个处置: 不贴回。
  const speaker = String(msg.from?.userid ?? "");
  const consumed = !q || !q.body.trim() || isChannelPostDigest(msg, q.body)
    || inContext(resolve(chatPrincipal(msg), dedupTag, speaker), q.body);
  // spoken = 人自己打的那部分 (不含引用/摘要): 账本人话行只存它, 进 prompt 的 text 才带引用。
  if (cleaned.trim()) {
    return { text: consumed ? cleaned : `${renderQuotePrefix(q.body)}${cleaned}`, tag, promoted: false, spoken: cleaned };
  }
  if (q && !consumed) {
    // 提成正文时也剥一次 @mention,让 "@corps /usage" → "/usage" 命中命令路径。
    const p = parseTag(stripAt(msg, q.body).trim());
    return { text: p.cleaned, tag: p.tag || tag, promoted: true, spoken: "" };
  }
  return { text: cleaned, tag, promoted: false, spoken: cleaned };
};

const isAllowed = (allow: readonly string[], principals: string[]): boolean => {
  if (allow.length === 0) return false;
  // Tolerate invisible chars sneaking into hand-edited config (paste artifacts).
  const allowed = new Set(allow.map((e) => sanitizeId(e)));
  // "all" is an explicit opt-in wildcard — anyone can talk to the bot.
  if (allowed.has("all")) return true;
  return principals.some((p) => allowed.has(p));
};

// Mirror mode grants implicit talkback: any chat that's currently a mirror
// target can post back without being in `allowFrom`. A session bound to that
// chat is the authorization signal.
const isMirrorTarget = (bridge: MirrorBridge, who: string): boolean => bridge.hasMirrorTarget(who);

interface DownloadDeps {
  client: WSClient;
  log: Logger;
  inboxDir: string;
  /** 这条人话不是企微的: 返回走传输下载的 Promise (已落盘的路径); 企微的返回 undefined, 照旧 client.downloadFile 解密。 */
  foreign?: (url: string) => Promise<{ path: string; bytes: number } | undefined> | undefined;
}

/** 下载并解密到 inbox; 落盘名留着原文件名 (没有就按魔数补扩展名) —— agent 靠它认类型。 */
const downloadToInbox = async (
  deps: DownloadDeps,
  url: string,
  aesKey: string | undefined,
  msgid: string,
  index: number,
  attempt = 0,
): Promise<{ path: string; bytes: number } | undefined> => {
  try {
    const foreign = deps.foreign?.(url);
    if (foreign) return await foreign;
    const { buffer, filename } = await deps.client.downloadFile(url, aesKey);
    const saved = saveToInbox(deps.inboxDir, inboxName(msgid, index, filename || `media${sniffExt(buffer)}`), buffer);
    if ("reason" in saved) {
      deps.log.warn({ bytes: buffer.length, reason: saved.reason }, "media not saved");
      return undefined;
    }
    deps.log.info({ url: url.slice(0, 80), bytes: buffer.length, abs: saved.path }, "media saved");
    return { path: saved.path, bytes: buffer.length };
  } catch (e) {
    deps.log.error({ err: (e as Error).message, attempt }, "media download failed");
    // 一次瞬时超时不该让图凭空消失 —— 再试一次。
    return attempt < 1 ? downloadToInbox(deps, url, aesKey, msgid, index, attempt + 1) : undefined;
  }
};

/** 新群引导在 room 模型里的两个接线点 (实现都在 index.ts 的 room 块: 只有它持有 hub)。
 *  缺省 (启动竞态 / 测试) = room 还没装上, 引导路径回一句「稍后再发」。 */
export interface InboundOpts {
  /** 首次授权暗号 (daemon/claim.ts): 每个接入层实例各一条。缺省 = 没有暗号路径 (老接线 / 测试); daemon 传一份共享实例。 */
  claims?: ClaimGuard;
  /** 传输 registry: 非企微的人话 (微信 / 飞书 / Slack) 的回话、附件下载经它找回那条传输。缺省 = 只有企微 (旧测试 / 接线前)。 */
  transports?: Pick<TransportRegistry, "byId" | "send">;
  /** 同群归属 (契约 §4): 原生群键 (`feishu:chat:C`, 账号段去掉) → 账本里最早建立该群 room 的账号 (默认账号 = "default"); 没有 = undefined。
   *  缺省 = 不设闸 (老接线 / 单账号测试)。 */
  chatOwnerOf?: (nativeKey: string, alive?: (account: string) => boolean) => string | undefined;
  /** 引导在途状态 (onboarding.json)。daemon 传一份共享实例 —— 否则 /onboarding/bind 那边
   *  finish 的是一份自己现读的盘, 与这里的在途表各算各的。缺省 = 自己读。 */
  onboarding?: OnboardingStore;
  /** 人这句落进本群 room (guide 作 founder, ord=1) 并唤醒它。room = 频道原生 @ 帧所在帖子的 topic room
   *  (频道没有 room, 引导住人说话的那个帖子 room); 群引导不给, 落 base 本身。 */
  guideInbound?: (a: { base: string; guide: string; text: string; from: string; streamId: string; frame: WsFrame<BaseMessage>; handle?: ReplyHandle; room?: string }) => Promise<{ ok: boolean; reason?: string }>;
  /** 引导落定: 引导在 room 里时 join 领主 / 转 duty / leave / 系统行。false = 没得交 (不在 room 里)。 */
  guideSettle?: (base: string, bound: OnboardingBound) => boolean;
  /** 本群 room 的群公告 (`/notice` 读)。 */
  getNotice?: (base: string) => string | undefined;
  /** 人改本群公告 (`/notice` 写; 空串 = 清除); 行落账本、群里发系统行、在跑的 wizard 收提示都在 daemon 那头。 */
  setNotice?: (base: string, text: string, by: { kind: "human"; id: string }) => { ok: true; notice: string; changed: boolean } | { ok: false; reason: string };
  /** multi-source-binding §4.1: 这个入口源 (群 / 帖子群 / 频道) 该落哪本账、谁是接待人。
   *  源已绑 / 帖子源还没诞生 (落频道接待) 时给结论; 恒等路径 = undefined (走 stewardReception)。
   *  src / post = 账本行要写死的入口源与频道帖子 id (重放不推断)。 */
  sourceRoute?: (base: string, o?: { bare?: boolean }) => { room: string; target: string; src?: string; post?: string } | undefined;
  /** 频道原生 @ 帧 (base = 帖子自己的 chat:opk…, 已配上频道): 这个帖子的 topic room id (不开 room);
   *  没配上 = undefined。频道引导用它决定引导化身入座哪个 room。 */
  channelRoom?: (base: string) => string | undefined;
  /** 原生帧等 topic_at_bot 配对的上限 (ms); 缺省 2000, 测试注入短值。 */
  channelPairWaitMs?: number;
  /** true = 人话由 registry 的入站 sink 喂进来 (返回的 port.message), 不再自己订 `client.on("message.<type>")`:
   *  企微帧经适配器 humanLineOf 归一成 HumanLine 之后才到这里。缺省 false = 订 client 事件 (老接线 / 一批只喂假 client 的测试)。 */
  viaSink?: boolean;
}

/** 入站口: registry 的 sink.message 把适配器归一好的人话交给它。 */
export interface InboundPort {
  message(line: HumanLine): void;
}

/** 这条人话来自默认企微 bot (直连 client 的老路径: 流式回话 / 原帧 / 默认 allowFrom)? 命名企微与飞书 / Slack 一样走 registry (翻成同形帧, 回话经 registry.send)。
 *  没有人话上下文 (老调用方直连 client.on) = 按默认企微。 */
const isDefaultWecomLine = (l: HumanLine | undefined): boolean => !l || (l.transport === "wecom" && !isNamedWecom(l));

/** 正在处理的这条人话 (异步链上取): sourceRoute 等落 room 的决定要用它 (适配器的遗留钩子吃的是整条 line, 不是 base 字符串)。 */
const currentLine = new AsyncLocalStorage<HumanLine>();
export const inboundLine = (): HumanLine | undefined => currentLine.getStore();

export type GuideInbound = NonNullable<InboundOpts["guideInbound"]>;

export const installInboundRouter = (
  client: WSClient,
  cfg: Config,
  log: Logger,
  bridge: MirrorBridge,
  sourcePath: string,
  guardCharter: CharterGuard,
  opts: InboundOpts = {},
): InboundPort => {
  const inboxDir = expandHome(cfg.wrc.mirror.inboxDir);
  const dl: DownloadDeps = {
    client, log, inboxDir,
    // 非企微的人话: 附件 url 就是 MediaRef.ref, 交回那条传输下载 (它落进自己的 inboxDir, 即同一个目录)。
    foreign: (url) => {
      const line = currentLine.getStore();
      if (isDefaultWecomLine(line) || !line) return undefined;
      const ref = line.files.find((f) => f.ref === url);
      const t = opts.transports?.byId(line.transport, line.account);
      if (!ref || !t) return Promise.resolve(undefined);
      return t.download(ref).then((r) => {
        if (!r.ok) { log.warn({ transport: line.transport, kind: ref.kind, reason: r.reason }, "inbound: 附件下载失败"); return undefined; }
        return { path: r.path, bytes: statSync(r.path).size };
      });
    },
  };
  /** 这条人话的回话句柄: 经 sink 来的用适配器给的 (HumanLine.handle); 直连 client.on 的老路径没有 HumanLine, 按企微帧现包一个。 */
  const handleOfFrame = (frame: WsFrame<BaseMessage>): ReplyHandle => currentLine.getStore()?.handle ?? wecomHandleOf(frame as never);
  // 已知的机器人名只随配置变; 下面所有入站路径共用这一个剥离器。
  const botNames = [...BUILTIN_BOT_NAMES, ...cfg.wrc.botNames.filter(Boolean)];
  const stripAt = (msg: BaseMessage, text: string): string => maybeStripMentions(botNames, msg, text);
  /** 群里这句 @ 了别人而没 @ 本机器人 → 不是说给我们的, 在任何 gate / room / monitor 之前丢掉 (只记一条 info,
   *  不回话、不开 room)。判据见 shared/mention-filter.ts。三种情形放行: ① 机器人名没配 (`wrc.botNames` 空 ——
   *  本机器人叫什么消息里没有字段, 认不出「是不是我」就不拦, 否则 @ 真名的话会被当成别人); ② 频道原生
   *  帧 (企微只为 @ 机器人的那句发, 本就冲着我们); ③ 开头点了 `.name` (显式寻址 wizard, 正文里 @ 谁只是提及)。 */
  const addressesOthersOnly = (msg: BaseMessage, raw: string): boolean => {
    if (!isGroup(msg) || sourceOf(msg) === "channel") return false;
    const facts = mentionFactsOf(msg);
    // 非企微: 适配器给的事实 —— @ 了别人且没 @ 本机器人才拦; 开头点了 `.name` (显式寻址 wizard) 照旧放行。
    const others = facts ? (facts.bot || parseTag(raw).tag ? [] : [...facts.others]) : addressedElsewhere(cfg.wrc.botNames, raw);
    if (!others.length) return false;
    log.info({ msgid: msg.msgid, chat: chatPrincipal(msg), from: msg.from?.userid, others }, "inbound: @ 了别人而非本机器人, 不进 monitor (丢弃)");
    return true;
  };

  // Render /pwd output from the live attachment + persisted store (bridge.getCwd).
  const renderPwd = (who: string): string => bridge.getCwd(who).runningCwd;

  // Auto-spawn / /new helper. Routes through bridge.newSession
  // which kills the old pane, spawns fresh in pendingCwd ?? runningCwd ??
  // default, attaches, and pushes "📂 当前项目" info to the chat. Returns
  // the user-facing one-line ack. The wizard's global name doubles as the
  // tmux window name so the pane shows readably in the status bar (e.g.
  // `.docs` → window `docs`, not the principal slug).
  // On success there is NO reply: newSession already pushed the single
  // "created + cwd" bubble. Only failures produce user-facing text.
  const spawnSession = async (who: string, silent?: boolean, model?: string, cwd?: string): Promise<{ err?: string }> => {
    const r = await bridge.newSession(who, displayName(who) || tagOf(who) || who, { silent, model, ...(cwd ? { cwd } : {}) });
    return r.ok ? {} : { err: `[corps] /new failed: ${r.reason ?? "unknown"}` };
  };

  // 同一 wizard 的两条消息会并发落进 gate,双双判定「未附着」→ 双 spawn,后者
  // newSession 会 kill 掉前者的 pane,前者的 dispatch 再 `--resume` 重生出孤儿
  // pane,消息乱序。spawn 窗口有 3s+(TUI_SETTLE_MS),所以必须按会话串行。
  const spawnQ = new Map<string, Promise<unknown>>();
  const serializeSpawn = <T>(key: string, job: () => Promise<T>): Promise<T> => {
    const next = (spawnQ.get(key) ?? Promise.resolve()).then(job, job);
    spawnQ.set(key, next.catch(() => undefined).finally(() => {
      if (spawnQ.get(key) === next) spawnQ.delete(key);
    }));
    return next;
  };

  // 显式 /new:排队但仍强制重开(用户就是要换一个)。
  // 新开的 slot 先按人写的名字落名: slot 只是内部 id, 被一个改过名的冷 wizard 占着
  // 时会挪成 `foo-N` —— 名字不该跟着它退避。已有名字的 wizard 不受影响 (claim 不改)。
  // 聊天名已冻结为显示标签 (2026-11-16): 名字不再跟着聊天名走 —— 名册有就用名册的,
  // 没有留给新群引导 / wizard_identity 去起。
  // 新化身的会话起成功了: 它不再「新」—— 清掉 freshSteward。不清的话这张进程内的表只增不减,
  // 之后每当绑定一时不在内存里 (transcript 还没写就被拆 / reload 之后), 门都按「新化身首条」
  // 再起一个 pane, 旧会话被换掉 (2026-11-28 现场)。之后的 cwd 由 store 的 rec.cwd 接着记。
  const settleFresh = (who: string, r: { err?: string }): { err?: string } => {
    if (!r.err) freshSteward.delete(who);
    return r;
  };
  const claimAsked = (who: string, asked: string): void => {
    if (asked) wizardStore()?.claim(who, asked);
  };
  const autoSpawnAndAttach = (who: string, asked: string, model?: string): Promise<{ err?: string }> =>
    serializeSpawn(who, async () => {
      claimAsked(who, asked);
      settleName(wizardStore(), chatNameOf(cfg, who), who);
      // 领主化身 (/new 或裸消息首条) 落在身份的工作区 (引导落的身份级 workspace,
      // 或锚点会话的 live cwd), 不落兜底目录。
      return settleFresh(who, await spawnSession(who, false, model, freshSteward.get(who) || identityWorkspaceOf(wizardStore(), who) || undefined));
    });

  // 隐式建会话(新 `.name` 的第一条消息):轮到自己时若前一条已经把会话建好,直接
  // 复用,不再 respawn —— 否则先到的消息会被注入进一个刚被杀掉的 pane。
  const ensureSession = (who: string, asked: string, cwd?: string): Promise<{ err?: string }> =>
    serializeSpawn(who, async () => {
      if (bridge.hasMirrorTarget(who)) return {};
      claimAsked(who, asked);
      return settleFresh(who, await spawnSession(who, true, undefined, cwd));
    });

  // Prefix user-visible daemon replies with `<emoji> .name`, so a chat hosting
  // several wizards stays visually disambiguated. Emoji is derived from the
  // name (not sessionId) so it stays stable across /clear cycles.
  const withTagPrefix = withTagHeader;
  /** 就地回一句: 企微 = 在入站帧的流上 (finish 覆盖 / 非 finish 是进度帧); 别的传输 = 经 registry 往同一个 room 发 (非 finish 只亮占位, 没有就无声)。 */
  const say = async (frame: WsFrame<BaseMessage>, msg: BaseMessage, text: string, finish: boolean): Promise<void> => {
    const line = currentLine.getStore();
    if (isDefaultWecomLine(line) || !line) { await client.replyStream(frame, msg.msgid, text, finish); return; }
    if (finish) { await opts.transports?.send(chatPrincipal(msg), { md: text }); return; }
    // 非 finish = 进度帧: 只有「open 不落消息」的传输 (caps.placeholder.silent) 才亮; 会落真消息的 (飞书卡 / Slack ⏳) 没人收口, 不开。
    await openSilentPlaceholder(opts.transports?.byId(line.transport, line.account), line.handle);
  };
  /** 非企微人话的认领回执出口 (企微 = undefined: 照旧 client.sendMessage)。 */
  const foreignVia = (frame: WsFrame<BaseMessage>, msg: BaseMessage): ((md: string) => Promise<unknown>) | undefined => {
    const line = currentLine.getStore();
    return line && !isDefaultWecomLine(line) ? (md) => say(frame, msg, md, true) : undefined;
  };
  const replyText = async (frame: WsFrame<BaseMessage>, msg: BaseMessage, who: string, text: string): Promise<void> => {
    try { await say(frame, msg, withTagPrefix(who, text), true); } catch { /* ignore */ }
  };

  // daemon 自己的系统行 (会话边界确认 / 失败回执): 不署名头, 以 `[corps]` 起头。
  // 那个前缀不是装饰 —— 严格群的出站门 (mirror-bridge 的 sendStandalone) 只放行
  // `[corps]`/`[mirror]` 系统提示, 所以这条既是给人看的来源记号, 也是「这不是
  // 模型发言」的判据。直发 replyStream, 与 /help /pwd 同一条不经门的口子。
  const replySystem = async (frame: WsFrame<BaseMessage>, msg: BaseMessage, text: string): Promise<void> => {
    try { await say(frame, msg, text, true); } catch { /* ignore */ }
  };
  /** 准入名单: 全局 wrc.allowFrom ∪ 正在处理的这条人话所属实例的 allowFrom (企微 / 微信 / 没有人话上下文 = 只有全局)。 */
  const allowNow = (): string[] => {
    const line = currentLine.getStore();
    return line && !isDefaultWecomLine(line) ? allowFromOf(cfg, line.transport, line.account) : [...cfg.wrc.allowFrom];
  };
  // Common gating: claim bootstrap + allowFrom check. Returns true if the
  // caller should stop (claim consumed or message rejected).
  const gate = async (frame: WsFrame<BaseMessage>, msg: BaseMessage, text: string, who: string, asked = ""): Promise<{ stop: boolean }> => {
    const auths = authPrincipals(msg);
    // 每条现算: 全局名单是热配置 (认领 / config_set 会改它); 外传输再并上这条人话所属实例的 allowFrom。
    let allow = allowNow();
    // Bootstrap / allowFrom operations are chat-scoped, not session-scoped;
    // use the chat principal, not the routed wizard — a first-time user typing
    // `.foo hello` still promotes them as `user:xxx` (not `user:xxx#foo`).
    const basePrincipal = chatPrincipal(msg);
    // /id — bypass allowFrom so users can discover their ids before configuring.
    if (isIdCommand(text)) {
      await replyText(frame, msg, who, renderIds(msg, allow));
      return { stop: true };
    }
    // /help — static command reference. Bypasses allowFrom like /id so a new
    // user can discover the command surface before being authorized.
    if (isHelpCommand(text)) {
      await replyText(frame, msg, who, renderHelp());
      return { stop: true };
    }
    // /pwd — bypass allowFrom too. Read-only project-path lookup.
    if (isPwdCommand(text)) {
      await replyText(frame, msg, who, renderPwd(who));
      return { stop: true };
    }
    // /cost — token / cost ESTIMATE pulled from ~/.claude(-internal)?/projects
    // jsonl transcripts (ccusage-style). Read-only, no session state, so it
    // bypasses allowFrom like /id and /pwd. Real subscription %: use /usage.
    if (isCostCommand(text)) {
      let body: string;
      try {
        body = renderUsageReport(computeUsage());
      } catch (e) {
        body = `[corps] /cost failed: ${(e as Error).message}`;
      }
      await replyText(frame, msg, who, body);
      return { stop: true };
    }
    // /audit [name] — per-session cost/token breakdown (main + subagents). We
    // handle it here instead of paste-forwarding to the Claude REPL because
    // (a) tmux paste + Enter is racy for slash commands and often fails to
    // submit, and (b) even when it does, the LLM turn adds 30-40s over what
    // is really just a jsonl read. Read-only, no state — bypasses allowFrom.
    //
    // Name routing: `/audit <name>` resolves only to that wizard's exact target;
    // it never guesses from an internal slot id.
    // Name-less form falls back to the caller's own mirror binding.
    const audit = parseAuditCommand(text);
    if (audit) {
      // 别的机器人名下的会话不进候选: `/audit .x` 点到那边的名字 = 不认识。
      const mirror = resolveAuditMirror(bridge.status().mirrors, audit.name, who, chatPrincipal(msg));
      let body: string;
      if (!mirror) {
        body = audit.name
          ? `[corps] /audit: 未找到 \`.${audit.name}\` 对应的 Agent 会话。`
          : `[corps] /audit: 未找到 ${who} 绑定的 Agent 会话。先 \`/new\` 或用 \`corps mirror\` 绑定后再试。`;
      } else {
        try {
          body = computeAuditReport({
            sessionId: mirror.sessionId,
            jsonlPath: mirror.jsonlPath,
          });
        } catch (e) {
          body = `[corps] /audit failed: ${(e as Error).message}`;
        }
      }
      await replyText(frame, msg, who, body);
      return { stop: true };
    }
    // 暗号认领: 每个接入层实例各一条一次性暗号 (docs/claim.md); 只在单聊里认, 写进**这个实例**的 allowFrom。
    const isDm = !(msg.chattype === "group" && msg.chatid);
    const line = currentLine.getStore();
    const claimWho: ClaimWho = {
      transport: line?.transport ?? "wecom",
      ...(line?.account ? { account: line.account } : {}),
      isDm,
      // 微信沿用 /wx 绑定的写法 (chat:wx_…); 其余写人的规范 id (企微 user:x / 飞书 feishu:ou_x / 命名账号 feishu@sales:ou_x)。
      sender: line?.transport === "weixin" ? basePrincipal : isNamespaced(msg.from.userid) ? msg.from.userid : `user:${msg.from.userid}`,
      chat: basePrincipal,
    };
    const hit = opts.claims?.consume(text, claimWho);
    if (hit) {
      try {
        opts.claims!.commit(hit, sourcePath);
      } catch (e) {
        opts.claims!.release(hit);
        log.error({ instance: hit.key, err: (e as Error).message }, "claim persist failed — not granted");
        await replyText(frame, msg, who, "❌ 认领没有生效 (配置写入失败), 暗号仍可再试");
        return { stop: true };
      }
      log.info({ instance: hit.key, who: hit.who.sender }, "claim consumed — allowFrom + defaultChat written for this instance");
      await ackClaim(client, basePrincipal, log, foreignVia(frame, msg));
      await replyText(frame, msg, who, "✅ done");
      return { stop: true };
    }
    // 旧行为 (默认关, claim.autoFirstDm): 全空名单 + 单聊 ⇒ 第一个发话的人自动成为管理员, 不要暗号。
    // Falls through so the same message is also dispatched as a real prompt.
    if (cfg.claim.autoFirstDm && shouldAutoClaim(cfg, isDm, line?.account)) {
      log.info({ who: basePrincipal }, "auto-claim — empty allowFrom, first DM sender promoted (claim.autoFirstDm)");
      try { persistClaim(cfg, sourcePath, claimWho); } catch (e) {
        log.error({ err: (e as Error).message }, "auto-claim persistClaim failed");
      }
      await ackAutoClaim(client, basePrincipal, log, foreignVia(frame, msg));
      // 认领写的是活的内存 cfg —— 下面的准入不能看认领前的旧快照, 否则首条消息会被判未授权吞掉。
      allow = allowNow();
      // fall through to dispatch
    }
    if (!isAllowed(allow, auths) && !isMirrorTarget(bridge, who)) {
      log.warn({ from: who, auths }, "drop: not in allowFrom");
      try {
        await say(frame, msg, `未授权\n${renderIds(msg, allow)}\n请将上述任一权限id加入 config 的 wrc.allowFrom 数组`, true);
      } catch { /* ignore */ }
      return { stop: true };
    }
    // Authorized `/notice [clear|<文字>]` — 本群 room 的公告; 人在绑定 room 里改的就是这个 room 的。
    const notice = parseNoticeCommand(text);
    if (notice) {
      const base = baseOfKey(who);
      if (notice.op === "show") {
        const cur = opts.getNotice?.(base);
        await replyText(frame, msg, who, cur ? `📌 群公告: ${cur}` : "📌 本群还没有公告 · `/notice <文字>` 设置");
        return { stop: true };
      }
      const r = opts.setNotice
        ? opts.setNotice(base, notice.op === "clear" ? "" : notice.text, { kind: "human", id: String(msg.from.userid) })
        : { ok: false as const, reason: "room 接线还没就绪, 稍后再试" };
      log.info({ who, op: notice.op, ok: r.ok }, "/notice");
      // 成功时群里已有 daemon 的系统行 (📌 群公告…), 不再另回; 没变化 / 失败才答一句。
      if (!r.ok) await replyText(frame, msg, who, `[corps] /notice 没生效: ${r.reason}`);
      else if (!r.changed) await replyText(frame, msg, who, notice.op === "clear" ? "📌 本群本来就没有公告" : "📌 公告没变");
      return { stop: true };
    }
    // Authorized `/use [cli|wecom]` — 审批 hook 的裁决权在企微卡片与本地 CLI 之间
    // 切换。写一个状态文件, 不改 hook 注册, 对已在跑的会话即刻生效。
    const use = parseUseCommand(text);
    if (use) {
      if (use === "invalid") {
        await replyText(frame, msg, who, "用法: `/use cli` 交给本地 CLI · `/use wecom` 交回企微卡片 · `/use` 看当前");
        return { stop: true };
      }
      if (use !== "show") writeHookMode(cfg.daemon.stateDir, use);
      const now = readHookMode(cfg.daemon.stateDir);
      const body = now === "cli"
        ? "审批 hook: cli — 工具调用交给本地 CLI 自己的权限框\n· 企微审批卡、AskUserQuestion 投票卡、原生 picker 代按一并停用\n· Shift+Tab / 权限模式切换不受影响 (hook 不再答复)\n/use wecom 切回企微"
        : "审批 hook: wecom — 审批卡发到企微\n/use cli 改为本地 CLI 自己弹框";
      log.info({ who, mode: now }, "/use: approval hook mode");
      await replyText(frame, msg, who, `${body}\n(${hookModePath(cfg.daemon.stateDir)})`);
      return { stop: true };
    }
    // Authorized `/wx …` — 微信 ClawBot 绑定管理 (weixin-cmd.ts; 只有审批人、绑定只在单聊)。
    const wxc = parseWxCommand(text);
    const wxh = wxc && wxCommandHandler();
    if (wxc && wxh) {
      await wxh({ sender: `user:${msg.from.userid}`, chat: basePrincipal, reply: (t) => replyText(frame, msg, who, t) }, wxc);
      return { stop: true };
    }
    // Authorized `/usage` — real subscription rate-limit %, scraped from Claude
    // Code's own `/usage` TUI (/cost can only estimate cost/tokens; the true
    // limit % is server-side). Drives a throwaway isolated pane (~10s) → interim
    // ack, then replace with the result.
    if (isUsageCommand(text)) {
      log.info({ who }, "/usage panel: start");
      try { await say(frame, msg, withTagPrefix(who, "⏳ 正在拉起 /usage 面板查询真实额度…"), false); } catch (e) { log.warn({ err: (e as Error).message }, "/usage: interim ack failed"); }
      let body: string;
      try {
        const report = await captureQuota(cfg, log);
        // Wrap in a fenced code block so WeCom renders the aligned panel in a
        // monospace bubble (columns stay lined up).
        body = "```\n" + renderQuotaReport(report) + "\n```";
        log.info({ who, limits: report.limits.length }, "/usage panel: done");
      } catch (e) {
        body = `[corps] /usage failed: ${(e as Error).message}`;
        log.error({ who, err: (e as Error).message }, "/usage panel: failed");
      }
      await replyText(frame, msg, who, body);
      return { stop: true };
    }
    // Authorized `/new` — spawn a tmux+claude pair and attach it to this chat.
    // Runs BEFORE the mirror-not-attached short-circuit so it works as the
    // very first message from a fresh user. When routed with a `.name`, it
    // picks which wizard (re)spawns; the name is also the tmux window name.
    const nu = parseNewCommand(text);
    if (nu) {
      // 学徒 (§7) 是连续身份、唯一会话: /new 不换会话, 改为「整理记忆 + 原会话继续」。
      if (isApprentice(wizardStore(), who)) {
        const { err } = await ensureSession(who, asked, cfg.wrc.apprentice.workspace);
        if (err) { await replyText(frame, msg, who, err); return { stop: true }; }
        await send(frame, msg, who, "[系统] /new 已拦: 学徒是连续身份、唯一会话, 不换会话。请整理记忆 (值得跨会话留下的用 wizard_remember 记下) 后在原会话继续; 上下文紧张用 handoff 压简报, 会话与身份不变。");
        return { stop: true };
      }
      const { err } = await autoSpawnAndAttach(who, asked, nu.model);
      if (err) {
        await replyText(frame, msg, who, err);
        return { stop: true };
      }
      // room 口径 (fix-task §8.3): /new 的会话边界确认只有一种形态, 由 mirror 的
      // pushProjectInfo 发 (createdAck, 不带系统前缀); daemon 这里不再补发 —— 出站门
      // 已废, 老的「严格群被静音要补一条」的前提不存在了。
      // 带正文的 `/new`: 这段就是新会话的第一句。走和「隐式建会话后 fall through」
      // 完全相同的 dispatch 路径 —— freshSpawn 的冷时序、peer 提示都在那里。
      if (nu.prompt) await send(frame, msg, who, nu.prompt);
      return { stop: true };
    }
    // Authorized `/stop` — Esc the live pane to interrupt whatever Claude is
    // currently doing. Bails cleanly when no attachment.
    if (isStopCommand(text)) {
      // teardown: /stop is the user's "shut this up" button, so it must also
      // close hanging bubbles and free the inject queue — not just press Esc.
      // Stay silent on a clean stop (the pane going quiet IS the receipt);
      // only speak up when a half actually failed — a live pane that refuses
      // Esc is a very different situation from a chat merely stuck on a bubble.
      const r = await bridge.interruptPane(who, { teardown: true });
      if (!r.ok) {
        await replyText(frame, msg, who, `[corps] /stop failed: ${r.reason ?? "unknown"}`);
      } else if (!r.escOk) {
        const torndown = r.torndown ? ` · 已收口 ${r.torndown} 个挂起气泡` : "";
        await replyText(frame, msg, who, `⚠️ Esc 未送达（${r.escReason ?? "unknown"}）${torndown} · 保活已暂停`);
      }
      return { stop: true };
    }
    // Authorized `/kill` — end this session for good: Esc the pane, kill it,
    // and drop the binding (no `--resume` resurrection). Routed by `.name` like
    // /stop, so `/kill #docs` only takes down that sibling.
    if (isKillCommand(text)) {
      // 学徒 (§7) 不可退役: /kill 会去掉绑定且不复活, 对学徒是身份谋杀。
      if (isApprentice(wizardStore(), who)) {
        await replyText(frame, msg, who, "学徒是连续身份, 不可 /kill —— pane 死了会带着记忆同身份重生; 要停它这一轮用 /stop。");
        return { stop: true };
      }
      const r = await bridge.killPane(who);
      await replyText(frame, msg, who, r.ok ? "🗑️ 会话已结束，pane 已移除" : `[corps] /kill failed: ${r.reason ?? "unknown"}`);
      return { stop: true };
    }
    // `/model`: 原样注入 pane 会让 TUI 弹出交互式模型选择器, 把 pane 卡死 —— 所以绝不注入。
    // 由 daemon 自己查「接待 wizard」(who = 这条消息会路由到的会话) 此刻真正在跑的模型回一行;
    // 带参数不切换, 换模型走 MCP set_model / config (内部能力不变)。
    if (isModelCommand(text)) {
      await replyText(frame, msg, who, renderModelReply(text, who, bridge.sessionInfo(who), resolveCliBackend(cfg.wrc).name));
      return { stop: true };
    }
    // Authorized `/n` — send a bare Enter to the live pane. Confirms a prompt /
    // dismisses a "press enter to continue", or submits whatever's already in
    // the input box. Bails cleanly when no attachment.
    if (isEnterCommand(text)) {
      const r = await bridge.submitPane(who);
      await replyText(frame, msg, who, r.ok ? "Enter sent" : `[corps] /n failed: ${r.reason ?? "unknown"}`);
      return { stop: true };
    }
    // Authorized `/reveal` — switch the attached tmux client to this session's
    // pane so the user lands in the terminal showing the live TUI. Routed by
    // `.name` like any other session command.
    if (isRevealCommand(text)) {
      const r = await bridge.revealPane(who);
      await replyText(frame, msg, who, r.ok ? "✅ 已切到本会话的 tmux 窗口" : `[corps] /reveal failed: ${r.reason ?? "unknown"}`);
      return { stop: true };
    }
    // /cfgsync [apply] — 3-way merge of the bound project's per-CLI config
    // trees (CLAUDE.md ⇄ CODEBUDDY.md, .claude/{skills,commands,agents} ⇄
    // .codebuddy/...). Writes files, so it sits AFTER the allowFrom gate.
    const cs = parseCfgSyncCommand(text);
    if (cs) {
      const cwd = bridge.getCwd(who).runningCwd;
      let body: string;
      try {
        body = renderSyncReport(await syncProjectConfig(cwd, cs.apply));
      } catch (e) {
        body = `[corps] /cfgsync failed: ${(e as Error).message}`;
      }
      log.info({ who, cwd, apply: cs.apply }, "/cfgsync");
      await replyText(frame, msg, who, body);
      return { stop: true };
    }
    // /peers — this chat's own wizard roster (default + siblings), with
    // live busy state. Read-only.
    if (isPeersCommand(text)) {
      let body: string;
      try {
        body = renderPeers(await bridge.peers(who), chatNameOf(cfg, who));
      } catch (e) {
        body = `[corps] /peers failed: ${(e as Error).message}`;
      }
      await replyText(frame, msg, who, body);
      return { stop: true };
    }
    // /sessions [arg] — list live Claude sessions, or switch the mirror to one.
    // Bare lists; with an arg (emoji / sessionId / ≥6-char prefix) it re-points
    // THIS chat's mirror at the matched session. Reuses the same scan+attach
    // path as the /sessions/switch route so IM and MCP behave identically.
    const sc = parseSessionsCommand(text);
    if (sc) {
      let sessions: SessionInfo[] = [];
      try {
        sessions = await scanClaudeSessions();
      } catch (e) {
        log.error({ err: (e as Error).message }, "/sessions scan failed");
      }
      // Resolve which session is currently mirrored to THIS chat.
      const currentSid = bridge.status().mirrors.find((mm) => mm.target === who)?.sessionId ?? "";
      if (!sc.arg) {
        await replyText(frame, msg, who, renderSessionsList(sessions, currentSid));
        return { stop: true };
      }
      const hit = matchSession(sessions, sc.arg);
      if (!hit) {
        const avail = sessions.map((s) => `${s.label || BRAND_EMOJI} ${s.sessionId.slice(0, 8)}`).join("、") || "无";
        await replyText(frame, msg, who, `[corps] 未找到会话 \`${sc.arg}\`。可用：${avail}`);
        return { stop: true };
      }
      if (hit.sessionId === currentSid) {
        await replyText(frame, msg, who, `[corps] 已经在该会话 ${hit.label} \`${hit.sessionId.slice(0, 8)}\``);
        return { stop: true };
      }
      const att = bridge.attach({ sessionId: hit.sessionId, jsonlPath: hit.jsonlPath, target: who, tmuxPane: hit.tmuxPane, tmuxSession: hit.tmuxSession, cwd: hit.cwd });
      await replyText(
        frame, msg, who,
        att.ok
          ? `✅ 已切到 ${hit.label} \`${hit.sessionId.slice(0, 8)}\` (${hit.cwd})`
          : `[corps] 切换失败: ${att.reason ?? "unknown"}`,
      );
      return { stop: true };
    }
    // No Claude session attached for this chat yet. Since the
    // sender is already in allowFrom, we treat that authorization as license
    // to auto-spawn: this inbound becomes both the binding signal and the
    // first prompt — attach, then fall through to dispatch.
    // v3 §3: 领主接待的新化身与 slash 命令同权 —— 裸消息也是该聊天的第一条消息,
    // 直接在身份的工作区里起 pane, 不再回「还没有会话 — 发 /new」。其余 named slot
    // 照旧 (点一个名字 ≠ 创建它, 创建走 spawn 的 409-clash 路径)。
    // 学徒的首触同样在这里起 pane (工作区 = wrc.apprentice.workspace) —— 之后 pane 死亡由
    // dispatch 的 --resume 自动同身份重生 (§7), 不再走这条。
    const apprenticeHere = isApprentice(wizardStore(), who);
    if (!bridge.hasMirrorTarget(who) && (text.trimStart().startsWith("/") || freshSteward.has(who) || apprenticeHere)) {
      const { err } = await ensureSession(who, asked, freshSteward.get(who) || identityWorkspaceOf(wizardStore(), who) || (apprenticeHere ? cfg.wrc.apprentice.workspace : undefined));
      if (err) {
        await replyText(frame, msg, who, err);
        return { stop: true };
      }
      // attached — fall through to dispatch
    }
    return { stop: false };
  };

  // 「引用内容是否已经在目标会话的 context 里」。两级:先查刚发出去的最后一条
  // 气泡(内存);miss 再读目标会话 transcript 的尾部若干轮
  // —— 引用的往往是几轮之前的气泡,只比对最后一条会漏。目标未挂载(尚未 attach)
  // 时读不到 transcript,退化成"保留引用",宁可多给上下文。
  const quoteInContext = (target: string, quoted: string): boolean => {
    if (isLastResponseQuote(baseOfKey(target), quoted)) {
      log.info({ target, reason: "lastResponse" }, "quoteInContext: hit");
      return true;
    }
    // 源会话的 last stream 还没收口 ⇒ 引用的是实时中间态 (URL + 最新 CoT/工具行),
    // 只保留路由 tag, 不把瞬态内容贴回 prompt。
    if (bridge.isOpenBubbleQuote(target, quoted)) {
      log.info({ target, reason: "openBubble" }, "quoteInContext: hit");
      return true;
    }
    const mirrors = bridge.status().mirrors;
    const jsonl = mirrors.find((m) => m.target === target)?.jsonlPath;
    if (!jsonl) {
      log.info({ target, mirrorCount: mirrors.length, mirrorTargets: mirrors.map((m) => m.target) }, "quoteInContext: no jsonl for target");
      return false;
    }
    const tail = tailTurnsWithTools(jsonl, QUOTE_TAIL_TURNS);
    const hit = canonContains(tail, quoted);
    log.info({ target, jsonl, tailLen: tail.length, quotedLen: quoted.length, hit }, "quoteInContext: tail check");
    return hit;
  };

  // 名字 → 它指向谁。哪个 `.x` 是路由不在这里定: parseTag 只认消息开头那一个。
  // 裸消息 (name = "") 走领主接待 (§3): 绑定的领主身份在本群的化身; 解析要新开化身时先落记录
  // (名字/身份/种类来自身份锚点), 会话由 gate 的 ensureSession 在身份的工作区里起。
  const freshSteward = new Map<string, string>(); // target → 新化身的工作区 (identity workspace)
  /** 在 base 新开一条身份化身 —— 领主接待与「点领主名」走同一条路 (人 2026-11-18):
   *  身份有领主 → 领一个序号 (allocOrdinal, 永不复用), 名字 `<领主名>-<N>`, target 用分身名
   *  (uniqueTag 防撞), 记录带 identity=领主 id / ordinal, 并继承领主的字段;
   *  没有领主 → 旧行为 (锚点的名字 + 身份级字段)。返回落定的 target。 */
  const openManifestation = (base: string, fresh: NonNullable<StewardRoute["fresh"]>, wantTarget: string): string => {
    const store = wizardStore();
    if (!store) return wantTarget;
    const cls = fresh.classId ? store.classes?.get(fresh.classId) : undefined;
    if (cls) {
      // 领号 / 落名 / 继承领主字段都在 wizard.openInstance 里 (同一把尺子给「点领主名」复用)。
      const target = openInstance(store, base, cls.id, fresh.kind ?? "steward");
      if (target) {
        freshSteward.set(target, cls.workspace);
        log.info({ base, target, classId: cls.id }, "class: new instance registered");
        return target;
      }
    }
    // 身份级字段 (职责 / 专长 / 记忆 / 角色) 从锚点带过来: 新化身是同一个身份在不同群的
    // 又一条记录, 不是一张白纸。
    const inherited = identityFieldsOf(anchorOf(store, fresh.identity));
    store.upsert(wantTarget, { ...inherited, identity: fresh.identity, name: fresh.name, ...(fresh.kind ? { kind: fresh.kind } : {}) });
    freshSteward.set(wantTarget, fresh.workspace ?? "");
    log.info({ base, target: wantTarget, identity: fresh.identity }, "steward reception: new manifestation registered");
    return wantTarget;
  };
  const stewardReception = (base: string): string => {
    // §4.1: 源已绑进 room R → 接待 = R 的 host (stewardRoute 的第一道; resolve 里的
    // sourceRoute 已经先答过, 这里是无 sourceRoute 注入时的兜底, 比如测试 / 老接线)。
    const bound = (b: string) => {
      const t = opts.sourceRoute?.(b)?.target;
      return t ? { target: t } : undefined;
    };
    const r = resolveSteward(cfg, wizardStore(), base, (t) => ((c) => c.runningCwd || c.defaultCwd)(bridge.getCwd(t)), bound);
    if (r.fresh && !freshSteward.has(r.target)) return openManifestation(base, r.fresh, r.target);
    return r.target;
  };
  // 点名: 已绑定的群里点本群领主 → 仍走接待 (落本群化身, 没有就新开), 不回落锚点 ——
  // 否则点名会与别的群共享那条会话, 而它明确是指「本群的领主」。这是「按群隔离会话」
  // 的唯一入口: 其余点名 (worker、别群的领主) 都走 resolveName, 跨群共享同一会话。
  const resolve: Resolve = (base, name, speaker) => {
    // 保留别名 "me": 按发话人解析/惰性落他自己的克隆 (me-room 的落账/回发在 wiring B 分流)。
    if (name === ME_TAG && speaker) return ensureMeWizard(wizardStore(), speaker, meWorkspaceOf(sourcePath));
    // §4.1: 源已绑 / 帖子源首触时, 裸消息的接待对象是承载 room 的 host, 不是源自己的领主绑定化身
    // (后者会给首触开一个新分身 —— 正是 P3 要停掉的行为)。
    // bare: 人没点名 —— 普通群里 room 已有 live host 而接待人不在 room 时, 接待 = host (点名走下面, 不吃这条)。
    if (!name) return opts.sourceRoute?.(base, { bare: true })?.target ?? stewardReception(base);
    const store = wizardStore();
    const rec = store?.byName(name);
    if (store && rec) {
      const id = identityOf(rec);
      // 分身名 (`<领主名>-<N>`) 是精确地址: 那一条就是那一条 (跨群也直接投它, 回复回本群)。
      if (rec.ordinal !== undefined && parseInstanceName(name)) return rec.target;
      if (id === stewardIdentityOf(cfg, store, base)) return stewardReception(base);
      // 领主名: 本群有该领主的分身就用它; 没有就在本群新建一个 (与领主接待同一路径)。
      const cls = store.classes?.get(id);
      if (cls) {
        const hit = store.all().find((w) => identityOf(w) === id && baseOfKey(w.target) === base);
        if (hit) return hit.target;
        const kind = anchorOf(store, id)?.kind;
        return openManifestation(base, {
          identity: id, name: cls.name, classId: cls.id, workspace: cls.workspace, ...(kind ? { kind } : {}),
        }, keyOf(base, cls.name));
      }
    }
    return resolveName(base, name);
  };
  const route = (msg: BaseMessage, raw: string): { text: string; tag: string; promoted: boolean; who: string; spoken: string } => {
    const c = composeInbound(msg, raw, quoteInContext, stripAt, resolve);
    return { ...c, who: resolve(chatPrincipal(msg), c.tag, String(msg.from?.userid ?? "")) };
  };

  // ── 新群引导 (onboarding.ts) ──────────────────────────────────────
  // 人 2026-11-17 改口径: 引导要一个**真实的引导会话** (对话式比系统行友好), 且「工作区
  // 设置以后就等同于绑定了领主, 就该退出引导」。daemon 是状态机主人 —— 判定/校验/落盘/
  // 强制全在这里 (模型跳不了步、落不了错盘); 引导化身 (base#guide, 不占 untagged —— 那是
  // 领主锚点的保留位) 只把 daemon 的指令转成人话回群, 没有工具面 (见 guideRefusal)。
  // 绑定即收: 目录 / 已有领主名一落定, 完成确认走 daemon 系统行, 引导化身当场 kill + drop
  // —— 不再留告别窗口与定时器 (reload 丢定时器 = 群里残留一个「等指令」的会话)。兜底:
  // 绑定已在 (人手改 config、上个进程死在半路) 而引导化身还挂着, 下一条群消息进门时收尸。
  const onboarding = opts.onboarding ?? loadOnboardingStore(cfg);
  /** 频道原生帧等 topic_at_bot 配对的上限 (实测事件先到 0.3–0.8s; 只有没配过的帖子会等)。 */
  const CHANNEL_PAIR_WAIT_MS = 2000;
  const reapGuide = async (base: string, why: string): Promise<void> => {
    const guide = guideOf(wizardStore(), base);
    if (!guide) return;
    const r = await bridge.killPane(guide);
    wizardStore()?.drop(guide);
    log.info({ base, guide, why, killed: r.ok, reason: r.reason }, "onboarding: guide reaped");
  };
  // 频道 (人 2026-11-17 拍板: 整个频道一个领主, 每个帖子复用): 原生帧的 base 是帖子群, 先等它与
  // 同句 topic_at_bot 配上对拿到频道键 (原生帧可能先到), 再把散落的帖子级绑定收口成频道一条。
  const settleChannelPost = async (base: string): Promise<void> => {
    const topicId = channelOfPost(cfg, base) || await awaitChannelOfPost(cfg, base, opts.channelPairWaitMs ?? CHANNEL_PAIR_WAIT_MS);
    if (!topicId) { log.info({ base }, "channel post: 未配上频道 (没有同句 topic_at_bot), 不是普通群 — 丢弃不引导"); return; }
    const { r } = guardCharter(() => settleChannelSteward(cfg, wizardStore(), sourcePath, base),
      (s) => (s ? { what: "频道 " + s.topicId + " 的领主收口为 " + s.name + " (清掉帖子级绑定 " + s.cleared.join(", ") + ")", byHuman: false } : undefined));
    if (r) log.info({ base, ...r }, "channel post: steward settled at channel level");
  };
  // 频道级绑定落定: 同频道其余帖子的在途引导一并收掉 —— 它们从此复用这个领主。
  const reapChannelSiblings = async (base: string): Promise<void> => {
    const topicId = channelOf(cfg, base);
    if (!topicId) return;
    for (const b of postsOfChannel(cfg, topicId).filter((p) => p !== base)) {
      onboarding.finish(b);
      await reapGuide(b, "channel bound");
    }
  };
  const guideGate = async (frame: WsFrame<BaseMessage>, msg: BaseMessage, raw: string): Promise<boolean> => {
    if (!isGroup(msg)) return false;
    let base = chatPrincipal(msg);
    let guideRoom = "";
    if (sourceOf(msg) === "channel") {
      await settleChannelPost(base);
      // §4.1: 这个源已绑进某个 room / 帖子 room 已有 host → 接待在 room 里, 不走频道引导
      // (绑定优先于「频道还没绑定领主」—— 一个帖子可以绑进别处, 不该被频道引导截走)。
      if (opts.sourceRoute?.(base)) return false;
      // 频道: 绑定与引导的粒度都是频道 (人 2026-11-23: 一个频道一个领主、一条引导)。原生帧的
      // base 是**帖子**群 (chat:opk…), 配上频道就换成频道键 (引导的状态键, 不是 room); 引导化身
      // 住人说话的那个帖子 room (guideRoom) —— 频道自己没有 room (2026-11-27)。
      const topicId = channelOfPost(cfg, base);
      if (topicId) { guideRoom = opts.channelRoom?.(base) ?? ""; base = "chat:" + topicId; }
      // 帖子专属群 (chat:opk…) 的原生帧配对超时: 绝不按普通群走引导/onboarding —— 那会在 chat:opk…
      // 误生一个 wecom-group 幽灵房 (同一句的 topic_at_bot 事件会正常落它自己的 topic room)。
      // 丢弃这一帧 (事件路径是兜底/正路)。
      if (!topicId) return true;
    }
    // 飞书 / Slack 话题群: 话题 room (feishu:thread:<C>/<R>) 不是群键, 引导与绑定的粒度是容器 (feishu:chat:<C>),
    // 与企微频道同一口径 —— 引导状态键 = 容器键, 引导化身住人说话的那个话题 room (guideRoom)。
    // 容器已绑 (频道表 / chatPolicy) → needsOnboarding 为 false, 下面直接短路, 新话题不再进引导。
    const thread = parseForeignThreadId(base);
    if (thread) { guideRoom = base; base = thread.channel; }
    const store = wizardStore();
    if (!needsOnboarding(cfg, store, base)) {
      // 绑定已在 (含同频道别的帖子绑的): 在途引导状态 (出站豁免) 与引导化身一并收掉。
      onboarding.finish(base);
      if (guideOf(store, base)) await reapGuide(base, "already bound");
      return false;
    }
    // 与 gate 同一把 allowFrom 尺子: 陌生人交给老路 (gate 回未授权), 引导不搭理。
    const allow = allowNow();
    if (!isAllowed(allow, authPrincipals(msg))) return false;
    // 话题群的容器要先认成「频道」, bindSteward 才会落频道表 (chatPolicy 的读侧读不到话题键); 只在确要引导时学, 已绑的群不沾。
    if (thread) learnChannel(cfg, base);
    const text = raw.trim();
    // 引导期每条消息落一行: 「人说了但没反应」时要先分清是没进 daemon 还是判定没走通 —— 这条
    // 路径原本一个日志都没有, 空正文那条回复也只走 replySystem (不落日志)。
    log.info({ base, len: text.length, guide: guideOf(store, base) }, "onboarding: guideGate");
    if (!text) { await replySystem(frame, msg, "[corps] 本群还在初始化引导中 — 请发文字: " + GUIDE_TWO_WAYS + "。"); return true; }
    // 点名 .x / 👮 x 的消息不拦: 人在明确找某个 wizard (或叫一个新的), 与本群初始化无关。
    if (parseTag(text).tag) return false;
    // 免授权的发现面 (/id /help) 引导期照样给 —— 直接答, 不走 route (那会顺手注册领主化身)。
    if (isIdCommand(text)) { await replySystem(frame, msg, renderIds(msg, allow)); return true; }
    if (isHelpCommand(text)) { await replySystem(frame, msg, renderHelp()); return true; }
    const input = classifyOnboardingInput(text);
    if (input.kind === "command") {
      await replySystem(frame, msg, "[corps] 本群还没完成初始化 — 先" + GUIDE_TWO_WAYS + ", 命令引导完成后可用。");
      return true;
    }
    const first = !onboarding.get(base);
    onboarding.begin(base);
    // ① 快路径 (2026-11-20 收窄): **整句**就是一个路径 / 一个名字才一步绑定。含路径但还有别的
    // 话、相对路径、认不出的 —— 全部下面交给引导化身, 不再从长句里抽第一个路径 (实录: 「在
    // ~/develop/Tencent 下建 dhtpm 并绑定」被绑成父目录, 人真正要的事全丢)。
    let retryReason = "";
    if (input.kind !== "sentence") {
      const verdict = judgeOnboarding(store, base, input, (t) => bridge.sessionInfo(t)?.cwd ?? "");
      if (verdict.kind !== "retry") {
        const bound = applyOnboarding(store!, onboarding, base, verdict,
          (name) => guardCharter(() => bindSteward(cfg, sourcePath, base, name), () => ({ what: verdict.kind === "bind-new" ? "新群引导新建领主 " + name + " (工作区 " + verdict.workspace + ") 并绑到 " + base : "新群引导把 " + name + " 绑为 " + base + " 的领主", byHuman: true })),
          (t) => identityWorkspaceOf(store, t) || ((c) => c.runningCwd || c.defaultCwd)(bridge.getCwd(t)),
          undefined, guideRoom || base);
        log.info({ base, ...bound }, "onboarding: steward bound (fast path)");
        // 引导化身在 room 里 (上一句已经交给它了): 领主接进 room、duty 连原话一起转过去,
        // 完成确认由 room 的系统行发; 否则照旧回一条 daemon 系统行。
        if (!(opts.guideSettle?.(base, bound) ?? false)) await replySystem(frame, msg, renderOnboardingDone(bound));
        await reapGuide(base, "bound");
        await reapChannelSiblings(base);
        return true;
      }
      retryReason = verdict.reason;
    }
    // ② 别的都是引导化身的事: 起/续引导会话, 把这轮的话术挂到它下一次注入上 (它就是引导的宪章),
    // 人这句由 inbound 端口落进本群 room (guide 作 founder) 并唤醒它 —— 绑定后 duty 连原话交给领主。
    // 引导化身自己的工作区 = 全局默认 (cfg.wrc.cwd) —— 要绑的 workspace 是领主的。
    const guide = guideTargetOf(store, base);
    if (!bridge.hasMirrorTarget(guide)) {
      store?.upsert(guide, { identity: guide, kind: "worker", description: GUIDE_DESC, workspace: expandHome(cfg.wrc.cwd) });
      log.info({ base, guide }, "onboarding: guide session spawned");
    }
    const { err } = await ensureSession(guide, "guide", expandHome(cfg.wrc.cwd));
    if (err) { await replySystem(frame, msg, "[corps] 引导会话起不来: " + err + " — 稍后再发一句试试。"); return true; }
    const candidates = guideCandidatesOf(store?.classes?.all() ?? []);
    bridge.armCharter(guide, first ? renderGuideOpening(candidates) : renderGuideRetry(retryReason, candidates));
    const sent = opts.guideInbound
      ? await opts.guideInbound({ base, guide, text, from: msg.from.userid, streamId: msg.msgid, frame, handle: handleOfFrame(frame), ...(guideRoom ? { room: guideRoom } : {}) })
      : { ok: false, reason: "room 接线还没就绪" };
    if (sent.ok) return true;
    log.warn({ base, guide, reason: sent.reason }, "onboarding: 人这句没能进 room");
    await replySystem(frame, msg, "[corps] 引导没接上 (" + (sent.reason ?? "未知原因") + ") — 稍后再发一句。");
    return true;
  };
  /** `text` 进 prompt (可带引用前缀); `spoken` = 人自己打的那部分, 账本人话行只存它;
   *  `mentionBot` = 这句 @ 了机器人 (见 atBot) —— 账本行记 mention:"bot", 不再交给 monitor 判决。 */
  const send = async (frame: WsFrame<BaseMessage>, msg: BaseMessage, who: string, text: string, images: string[] = [], spoken = "", mentionBot = false, named?: boolean): Promise<void> => {
    // 账本行只存人的原话: 信封已删 (谁说的 = 行作者, 哪个群 = 行所在 room), 领主自查 / 点名提示 /
    // 名册增量这些提醒尾巴也不在这里拼 —— 它们在唤醒渲染那一刻才挂 (wake-tail.ts / room-hub)。
    // §4.1: 入口源已绑 / 帖子源首触 → 落承载 room (不是入口 base), 行上写死 src / post。
    const sr = opts.sourceRoute?.(chatPrincipal(msg));
    const channel = sr?.room ?? chatPrincipal(msg);
    // P7-S1 只记录不动行为: 人话 dispatch 前落一行 human (同步内存记账, 落盘在后台)。
    // room 模型: 人话行的去重键 = 企微 msgid (账本行 ext), 事件表已退役。
    try {
      // 回复回到发话的这个群 —— `who` 可能住在别的聊天 (名字全局可达)。
      await bridge.dispatch({ eventId: undefined, identity: JSON.stringify(msg), originalAt: msg.create_time ? (msg.create_time < 1e12 ? msg.create_time * 1000 : msg.create_time) : Date.now(), principal: who, text, rawText: spoken || text, images, frame, streamId: msg.msgid, handle: handleOfFrame(frame), channel, speaker: `user:${msg.from.userid}`, quoted: parseQuote(msg.quote)?.body, ...(mentionBot ? { mentionBot: true } : {}), ...(named !== undefined ? { named } : {}), ...(sr?.src && sr.room !== sr.src ? { src: sr.src } : {}), ...(sr?.post ? { post: sr.post } : {}) });
    } catch (e) {
      log.error({ err: (e as Error).message }, "bridge dispatch failed");
      try { await say(frame, msg, withTagHeader(who, `[corps] error: ${(e as Error).message}`), true); } catch { /* ignore */ }
    }
  };

  // 入站最外层: SDK 对每条消息回调先 emit "message" 再按 msgtype 分发 —— 在这里落一行, 「人说了
  // 没反应」才分得清是帧没到 daemon (企微没推), 还是到了被后面的门吃掉 (guideGate 的日志在拿到
  // text 之后才落, 证明不了「没到」)。SDK 不认的 msgtype 只 logger.debug 一句就丢, daemon 是 info
  // 级永远看不见: 这里落 warn 带原帧, 并明确回一句 —— 人的话不能静默消失。
  client.on("message", (frame: WsFrame<BaseMessage>) => {
    const msg = frame.body;
    if (!msg) return;
    const source = (msg as { compat_info?: { source?: string } }).compat_info?.source;
    log.info({ msgid: msg.msgid, msgtype: msg.msgtype, chattype: msg.chattype, chat: chatPrincipal(msg), from: msg.from?.userid, hasQuote: !!msg.quote, ...(source ? { source } : {}) }, "rx frame");
    // 频道里 @ 机器人的原生帧 (chatid = 帖子群): 记一笔, 同一句的 topic_at_bot 桥接就不再重投 (channel.ts)。
    if (source === "channel") noteNativeChannelFrame(msg.from?.userid ?? "", chatPrincipal(msg), { msgid: msg.msgid });
    if (ROUTED_MSGTYPES.has(msg.msgtype) || NO_REPLY_MSGTYPES.has(msg.msgtype)) return;
    log.warn({ body: msg }, "rx frame — unhandled msgtype, not routed to any wizard");
    void replySystem(frame, msg, "[corps] 收到一条暂不支持的消息 (类型 " + msg.msgtype + "), 没有转给任何成员 — 请改发文字。");
  });

  const onText = async (frame: WsFrame<TextMessage>): Promise<void> => {
    const msg = frame.body;
    if (!msg) return;
    const raw = msg.text?.content ?? "";
    // 别的 corps 机器人的回复 (出站气泡一律以 `[✦](…/role?id=…)` 收尾) 不是人说的话: 不落行、不激活任何 wizard。
    if (endsWithBotFooter(raw)) {
      log.info({ msgid: msg.msgid, chat: chatPrincipal(msg), from: msg.from?.userid }, "inbound: 其他机器人的回复 (corps 出站收尾), 不激活任何 wizard");
      return;
    }
    if (addressesOthersOnly(msg, raw)) return;
    if (await guideGate(frame, msg, stripAt(msg, raw))) return;
    const { text, tag, promoted, who, spoken } = route(msg, stripAt(msg, raw));
    const known = bridge.hasMirrorTarget(who);
    log.info({ msgid: msg.msgid, len: text.length, tag, hasQuote: !!msg.quote, promoted, chat: chatPrincipal(msg), who, known }, "rx text");
    // 落到一个没有任何会话的聊天时, 把原始回调也记一笔: 频道 / 群 / 单聊的 chatid
    // 形状不同, 认错了就会像 /reveal 那样 "no tmux pane bound"。
    if (!known) log.info({ body: msg }, "rx text — unknown chat (raw)");
    const { stop } = await gate(frame, msg, text, who, tag);
    if (stop) return;
    await send(frame, msg, who, text, [], spoken, atBot(botNames, msg, raw), tag !== "");
  };

  const onImage = async (frame: WsFrame<ImageMessage>): Promise<void> => {
    const msg = frame.body;
    if (!msg) return;
    log.info({ msgid: msg.msgid, hasQuote: !!msg.quote }, "rx image");
    if (await guideGate(frame, msg, "")) return;
    // Images carry no text of their own — the quote (if any) is the only
    // routing signal; without it they land on the chat's default session.
    const { text, tag, who } = route(msg, "");
    const { stop } = await gate(frame, msg, "", who, tag);
    if (stop) return;
    const path = (await downloadToInbox(dl, msg.image.url, msg.image.aeskey, msg.msgid, 0))?.path;
    if (!path) {
      try { await say(frame, msg, "[corps] 图片下载失败", true); } catch { /* ignore */ }
      return;
    }
    // Pass the path through the bridge's `images` channel — mirror mode pumps
    // each via macOS clipboard + Ctrl+V into the live TTY (matches Claude
    // Code's documented image paste flow → image content block, no Read tool
    // turn). Spawn-mode falls back to `@<path>` automatically.
    await send(frame, msg, who, text, [path], "", atBot(botNames, msg, ""), tag !== "");
  };

  const onMixed = async (frame: WsFrame<MixedMessage>): Promise<void> => {
    const msg = frame.body;
    if (!msg) return;
    log.info({ msgid: msg.msgid, items: msg.mixed?.msg_item?.length, hasQuote: !!msg.quote }, "rx mixed");
    // Concatenate all text items to sniff a routing `.name`, then strip it from
    // the effective body before forwarding to Claude.
    const rawText = (msg.mixed?.msg_item ?? [])
      .filter((it) => it.msgtype === "text")
      .map((it) => (it as { text?: { content?: string } }).text?.content ?? "")
      .join("\n");
    if (endsWithBotFooter(rawText)) {
      log.info({ msgid: msg.msgid, chat: chatPrincipal(msg), from: msg.from?.userid }, "inbound: 其他机器人的回复 (corps 出站收尾), 不激活任何 wizard");
      return;
    }
    if (addressesOthersOnly(msg, rawText)) return;
    if (await guideGate(frame, msg, stripAt(msg, rawText))) return;
    const { tag, who } = route(msg, stripAt(msg, rawText));
    const { stop } = await gate(frame, msg, "", who, tag);
    if (stop) return;
    const texts: string[] = [];
    const images: string[] = [];
    let imgIdx = 0;
    let lost = 0;
    for (const item of msg.mixed?.msg_item ?? []) {
      if (item.msgtype === "text" && item.text?.content) {
        const t = stripAt(msg, item.text.content);
        if (t) texts.push(t);
      } else if (item.msgtype === "image" && item.image?.url) {
        const path = (await downloadToInbox(
          dl,
          item.image.url,
          item.image.aeskey,
          msg.msgid,
          imgIdx++,
        ))?.path;
        if (path) images.push(path); else lost++;
      }
    }
    // 丢图不能静默: agent 得知道它少看了东西 (回复里会带给人)。不另开 replyStream ——
    // 那条流 (msgid) 留给 bridge 回这一轮, 提前 finish 会把它掐掉。
    if (lost) texts.push(`[${lost} 张图片下载失败, 未能附上 —— 请让发送者重发]`);
    if (texts.length === 0 && images.length === 0 && !msg.quote) return;
    // Re-compose on the per-item stripped text: drops the routing `.name` (it was
    // consumed above; leaving it in would leak into Claude) and attaches the
    // quote only when it isn't already in the target's context.
    const composed = composeInbound(msg, texts.join("\n"), quoteInContext, stripAt, resolve);
    await send(frame, msg, who, composed.text, images, composed.spoken, atBot(botNames, msg, rawText), tag !== "");
  };

  // 文件 / 视频 (企微只在单聊里推): 落进 inbox, 以一行 `[文件: 路径 (大小)]` 注入 —— 不走剪贴板,
  // agent 按需用 Read / Bash 去读。路由与 image 同理: 没有正文, 只有引用能带 `.name`。
  const onAttachment = (kind: "file" | "video", pick: (m: FileMessage | VideoMessage) => { url: string; aeskey?: string }) =>
    async (frame: WsFrame<FileMessage | VideoMessage>): Promise<void> => {
      const msg = frame.body;
      if (!msg) return;
      log.info({ msgid: msg.msgid, kind, hasQuote: !!msg.quote }, `rx ${kind}`);
      const { text, tag, who } = route(msg, "");
      const { stop } = await gate(frame, msg, "", who, tag);
      if (stop) return;
      const { url, aeskey } = pick(msg);
      const got = await downloadToInbox(dl, url, aeskey, msg.msgid, 0);
      // 丢了也照样告诉 agent (同 mixed): 那条流留给 bridge 回这一轮。
      const line = got ? attachmentLine(kind, got.path, got.bytes) : `[对方发来一个${kind === "file" ? "文件" : "视频"}, 下载失败 —— 请让发送者重发]`;
      await send(frame, msg, who, [text, line].filter(Boolean).join("\n"), [], "", atBot(botNames, msg, ""), tag !== "");
    };
  const onFile = onAttachment("file", (m) => (m as FileMessage).file);
  const onVideo = onAttachment("video", (m) => (m as VideoMessage).video);

  // 语音: 企微只给转写文本, 拿不到音频 —— 当文字走, 标明是转写 (可能有错字)。
  const onVoice = async (frame: WsFrame<VoiceMessage>): Promise<void> => {
    const msg = frame.body;
    if (!msg) return;
    const heard = (msg.voice?.content ?? "").trim();
    log.info({ msgid: msg.msgid, len: heard.length }, "rx voice");
    const { text, tag, who } = route(msg, heard);
    const { stop } = await gate(frame, msg, text, who, tag);
    if (stop) return;
    await send(frame, msg, who, text ? `[语音转写] ${text}` : "[对方发来一段语音, 没有转写文本]", [], "", atBot(botNames, msg, heard), tag !== "");
  };

  // template_card_event is handled in approval module; no listener here.

  // 按 msgtype 分发 (与 SDK 的 `message.<type>` 事件同一张表)。
  const byType: Readonly<Record<string, (frame: WsFrame<never>) => Promise<void>>> = {
    text: onText as never, image: onImage as never, mixed: onMixed as never, file: onFile as never, video: onVideo as never, voice: onVoice as never,
  };
  if (!opts.viaSink) for (const [t, h] of Object.entries(byType)) client.on(`message.${t}` as never, h as never);
  /** 同一个原生群被两个 bot 加入: 主人 (账本里最早建立该群 room 的账号; 账本还没有时是空窗里先通过准入的那个账号) 之外的账号收到的人话丢弃
   *  (不落账、不唤醒); 通过了准入的非主人再在它那边的该群里提示一次 (进程内去重) —— 未授权的人既不占位也不触发提示, 走老路收「未授权」。
   *  没有 chatOwnerOf (老接线 / 单账号测试) = 不设闸。 */
  const hasNamedWecom = (): boolean => Object.values(cfg.transports.accounts).some((a) => a.kind === "wecom");
  const toldNotOwner = new Set<string>();
  const groupClaims: GroupClaims = new Map();
  const ownsChat = (line: HumanLine, room: string, msg: BaseMessage): boolean => {
    const native = nativeKeyOf(room);
    if (!native || !opts.chatOwnerOf) return true;
    const mine = line.account ?? DEFAULT_ACCOUNT;
    const now = Date.now();
    // 主人实例已不在 registry (账号被删 / 被拒) 或被摘 (认证失败 / 被踢 / 已停) = 它不再占主人位: 账本里只数还活着的实例的 room, 当前 bot 照常接待并照先到先得重新落主。
    // 默认企微永远算活着 (它的 fatal 是整个 daemon 退出, 不会出现「默认 bot 被摘」)。
    const kind = parseNs(native)?.kind ?? "wecom";
    const alive = (acct: string): boolean => {
      if (!opts.transports) return true;
      if (kind === "wecom" && acct === DEFAULT_ACCOUNT) return true;
      const t = opts.transports.byId(kind, acct);
      return !!t && !isDetached(t);
    };
    const ledger = opts.chatOwnerOf(native, alive);
    if (ledger) groupClaims.delete(native);
    const authorized = isAllowed(allowFromOf(cfg, line.transport, line.account), authPrincipals(msg));
    const owner = ledger ?? claimedOwner(groupClaims, native, now) ?? (authorized ? claimGroup(groupClaims, native, mine, now) : undefined);
    if (!owner || owner === mine) return true;
    log.info({ msgid: line.msgId, room, owner, account: mine, authorized }, "inbound: 本群已由另一个 bot 接待, 人话丢弃");
    const told = `${mine}|${native}`;
    if (authorized && !toldNotOwner.has(told)) {
      toldNotOwner.add(told);
      void opts.transports?.send(room, { md: `[corps] 本群已由 bot ${transportNameOf(line.transport, owner)} 接待, 这个 bot 在本群不会回应。` })
        .catch((e: unknown) => log.warn({ room, err: (e as Error).message }, "inbound: 同群归属提示发送失败"));
    }
    return false;
  };
  return {
    message: (line) => {
      const run = (frame: WsFrame<BaseMessage> | undefined): void => {
        const h = byType[frame?.body?.msgtype ?? ""];
        if (!frame || !h) { log.warn({ msgid: line.msgId, transport: line.transport }, "inbound: 人话没有可分发的帧, 丢弃"); return; }
        void currentLine.run(line, () => h(frame as never)).catch((e: unknown) => log.error({ msgid: line.msgId, err: (e as Error).message }, "inbound handler failed"));
      };
      // 企微: 适配器给的 raw 就是原帧 (gate / 回执在 cut-bridge 之前仍要它)。别的传输: 翻成同形的帧, 同一套处理器照读 (见 transport/line-frame.ts)。
      if (isDefaultWecomLine(line)) {
        const raw = line.raw as WsFrame<BaseMessage> | undefined;
        // 配了命名企微 bot 才有「同一个企业群被两个 bot 加入」的问题: 默认 bot 也要过先到先得的闸 (没配命名 bot = 不进这个分支, 与老版本逐字相同)。
        // 频道帧 (compat_info.source=channel) 与单聊不参与。
        if (hasNamedWecom() && raw?.body && line.addr.kind === "group" && sourceOf(raw.body) !== "channel" && !ownsChat(line, wecomRoomOf(line.addr), raw.body)) return;
        run(raw);
        return;
      }
      log.info({ msgid: line.msgId, transport: line.transport, chat: line.addr.kind === "thread" ? line.addr.container : line.addr.chat, from: line.sender.id, files: line.files.length, mentionsBot: line.mentionsBot }, "rx line");
      const room = opts.transports?.byId(line.transport, line.account)?.roomOf(line.addr);
      if (!room) { log.warn({ msgid: line.msgId, transport: line.transport }, "inbound: 传输没注册, 人话丢弃"); return; }
      const frames = framesOfLine(line, room) as WsFrame<BaseMessage>[];
      const first = frames[0]?.body;
      if (!first || !ownsChat(line, room, first)) return;
      frames.forEach(run);
    },
  };
};
