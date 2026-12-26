// Declarative config: schema (zod) + loader. Pure transforms, file IO at boundary.
// `.describe()` on a field is the prose config_get shows a model — keep it one
// sentence of "what"; the "why" stays in source comments. `knob` (config-meta.ts)
// marks who may change a subtree (`gate`) and whether a change bites without a
// reload (`apply`); both are inherited downward.
import { parseInstanceKey, validAccountName } from "./account-ns.js";
import { readFileSync, existsSync } from "node:fs";
import { parse as parseJsonc } from "jsonc-parser";
import { z } from "zod";
import { expandHome } from "./paths.js";
import { resolveCliBackend, type CliBackendName } from "./cli-backends.js";
import { EFFORTS } from "./effort.js";
import { knob } from "./config-meta.js";
import { envOf, homeRef } from "./home.js";
import { MCP_ALLOW_RULES } from "./brand-ids.js";

// 守护进程每次用时都现读 `cfg.x` 的项 —— 逐个核实过, 没核实的一律留默认 reload。
const hot = <T extends z.ZodTypeAny>(s: T): T => knob(s, { apply: "hot" });

const CLI_NAMES = ["claude", "claude-internal", "tclaude", "codebuddy", "codex"] as const;
const LOG_LEVELS = ["trace", "debug", "info", "warn", "error"] as const;

// ── Schema ──────────────────────────────────────────────────────────
const Bot = z.object({
  // 缺省空 = 没接企业微信 (只接飞书 / Slack / 微信): daemon 照常起, 企微长连接不建 (daemon/ws.ts dormant)。
  botId: z.string().default("").describe("企微智能机器人 botId; 空 = 不接企业微信"),
  secret: z.string().default("").describe("企微智能机器人 secret; 空 = 不接企业微信"),
  websocketUrl: z.string().url().default("wss://openws.work.weixin.qq.com").describe("企微长连接地址"),
});

const Daemon = z.object({
  // 控制面是 unix socket (只挡得住别的 uid, TCP 回环挡不住); host/port 退成浏览器视图的只读监听。
  socket: knob(z.string().default("").describe("守护进程控制面 unix socket 路径; 空 = <stateDir>/run/daemon.sock (路径须 ≤103 字节, 所在目录须是自己的)"), { gate: "card" }),
  host: knob(z.string().default("127.0.0.1").describe("浏览器视图 (rolepage / 详情页) 只读监听地址"), { gate: "card" }),
  port: knob(z.number().int().min(0).max(65535).default(17890).describe("浏览器视图 (rolepage / 详情页) 只读监听端口; 0 = 不开视图监听 (控制面不走它, 被占用也只告警)"), { gate: "card" }),
  portSpan: knob(z.number().int().min(0).max(1000).default(20).describe("视图端口被占时从 port 起逐个 +1 再试的次数 (0 = 只试 port); 实际口写进 <stateDir>/run/ports.json, 链接跟着它走; 全被占只告警"), { gate: "card" }),
  // 每个 pane 一个全量 MCP server 子进程是多余的一份注册表 (本机实测 RssAnon ≈ 33MB/pane);
  // relay 只用 node 内建模块把 stdio 转成 daemon socket 上的 POST /mcp (≈ 7~9MB/pane),
  // 身份走请求头, 口令不出本 uid。旧值 http (直连 TCP /mcp) 已随控制面迁走, 读成 relay。
  mcpTransport: knob(
    z.preprocess(
      (v) => (v === "http" ? "relay" : v),
      z.enum(["relay", "stdio"]).default("relay").describe("agent CLI 接 corps MCP 的方式: relay=每 pane 一个只用 node 内建模块的小进程, 把 stdio 转发到 daemon 的 unix socket (默认), stdio=每 pane 一个全量 mcp/server.js (排障用); 旧值 http 已废弃, 自动当 relay"),
    ),
    { gate: "card" },
  ),
  stateDir: z.string().default(() => homeRef("state")).describe("守护进程状态目录"),
  logFile: z.string().default(() => homeRef("daemon.log")).describe("守护进程日志文件"),
  logMaxMb: z.number().int().min(0).default(50).describe("日志文件超过多少 MB 就轮转 (daemon.log → daemon.log.1 …); 0 = 不轮转。启动时生效"),
  logKeep: z.number().int().min(0).max(20).default(2).describe("轮转后留几份旧日志 (daemon.log.1 最新); 0 = 轮转时直接丢掉旧的"),
  logLevel: z.enum(LOG_LEVELS).default("info").describe("日志级别"),
  // 想让手机 WeCom 也能点开, 需要在反向代理后填外网地址。桌面端用回环即可。
  detailPublicBase: knob(z.string().default("").describe("工具调用 / 授权详情页链接的根 URL; 空 = http://<host>:<port> 回环"), { gate: "card", apply: "hot" }),
  // 多个入口 (局域网 / 公网 …): 就是一串 URL, 各条一视同仁; 气泡尾部按序全挂 (第一条 ✦, 往后依次换别的 emoji)。
  // 第一条是主链接 (卡片 / 气泡头 / 身份识别都用它)。非空时取代 detailPublicBase; 空 = 老的单值行为。
  detailLinks: knob(z.array(z.string()).default([]).describe("详情 / rolepage 链接的根 URL 列表, 气泡尾部按序同时展示 (第一条主链接); 空 = 只用 detailPublicBase 一条"), { gate: "card", apply: "hot" }),
  // 每次 record*() 后 fire-and-forget POST 到 <base>/d 存到远端 store, 链接根也换成 <base>。
  // 用这条路径解决 daemon (公司内网) 和 chat 用户 (移动网络) 不同网段的场景。
  detailRemoteBase: knob(z.string().default("").describe("远端 detail svr (corps svr) 地址; 空 = 不转发, 详情走本机"), { gate: "card" }),
  detailRemoteToken: knob(z.string().default("").describe("远端 detail svr 的口令"), { gate: "hidden" }),
  detailLinksInMirror: hot(z.boolean().default(true).describe("镜像消息里把每个 tool_use 行包成指向详情页的链接")),
});

const Mirror = z.object({
  // An escape hatch for a nonstandard location. Other installed backends always
  // use their own built-in roots; the mirror probes all of them, so setting this
  // does not narrow which CLIs can be mirrored.
  projectsDir: z.string().default("").describe("默认 CLI 的 transcript 根目录; 空 = 按 defaultCli 自动推导"),
  sessionId: z.string().default("").describe("钉死要镜像的会话 id; 空 = 取工作区下最新的 .jsonl"),
  pushChat: hot(z.string().default("").describe("实时输出推往哪个聊天; 空 = defaultChat")),
  // WeCom markdown caps `content` at 4096 UTF-8 bytes; shared/md-chunk measures
  // in bytes too — CJK is 3 bytes/char.
  chunkBytes: hot(z.number().int().positive().default(3800).describe("单条推送的字节上限, 长回复按此分页")),
  // Off by default: WeCom-sourced inbounds get dedup'd anyway, and local CLI typing
  // is rare in the bot-driven flow — keeping it on mostly produced echo noise.
  includeUser: z.boolean().default(false).describe("镜像人在 CLI 里敲的 prompt"),
  includeTools: z.boolean().default(true).describe("镜像 tool_use (Bash/Edit/Read…)"),
  includeToolResults: z.boolean().default(false).describe("镜像 tool_result (通常很吵)"),
  toolResultMaxChars: z.number().int().positive().default(400).describe("每条 tool_result 截断到多少字符"),
  // 旧值 40 太窄, 长 bash / 长 file_path 直接被截掉; 抬到 120 兼顾可读与单行。
  toolUseInlineMaxChars: z.number().int().positive().default(120).describe("工具调用气泡里 compact 一行的最大字符数"),
  // Files persist — claude reads them by absolute path.
  inboxDir: z.string().default(() => homeRef("inbox")).describe("企微发来的图片 / 文件落盘目录"),
  // Restored on daemon boot + lazily on first inbound after reload — so reloading
  // the daemon doesn't re-spawn a fresh claude for an already-bound chat.
  attachmentsFile: z.string().default(() => homeRef("mirror-attachments.json")).describe("镜像绑定 (聊天 → 会话/jsonl/tmux) 的持久化文件"),
  // 运行时状态 (会话生生死死), 所以落在 state 目录而不是 config.jsonc —— 与 chats 的
  // 名字表相反: 那是人手写的长期配置。
  wizardsFile: z.string().default(() => homeRef("wizards.json")).describe("成员名册 (名字/职责/记忆/家谱) 文件"),
  // 与 wizard 身份、receiver 消息账分开存储。
  plansFile: z.string().default(() => homeRef("plans.jsonl")).describe("成员 DAG 计划账本文件"),
  // 同理扛 reload: 落在「杀了旧 pane、还没贴回简报」之间, 纯内存的话新会话就空着
  // 醒来, 简报跟着旧进程没了。
  handoffsFile: z.string().default(() => homeRef("handoffs.json")).describe("在飞交接 (handoff) 的登记文件"),
  // 同理扛 reload: 纯内存的话 reload 之后每个 pane 头一条注入又把整段说明挂一遍。
  noticeSeenFile: z.string().default(() => homeRef("notice-seen.json")).describe("每个成员近几次注入尾巴上挂过哪些提示 (去重用)"),
  // 不是能力上限, 是"忘了收"的刹车: 克隆能递归生克隆, 而每个都是一个 tmux pane +
  // 一份上下文, 一次跑飞的编排足以把 fd 吃光 (见 launchd plist 的 NumberOfFiles)。
  cloneMax: hot(z.number().int().positive().default(8).describe("一个成员名下同时活着的克隆上限")),
  // liveStream 仍活时不受影响——直接走 typewriter。
  standaloneDebounceMs: hot(z.number().int().nonnegative().default(30000).describe("非流式推送的防抖聚合窗口 (ms), 窗口内多条合并; 0 = 关闭")),
  // 窗口内 item 累积:
  //   • 出现 needs-approval tool_use → 立刻把 buffer 聚合成单条 standalone 推出 (赶在
  //     授权卡之前), 切到 AWAITING_APPR 等点击; 点击后再开 stream 续 tool_result+回复。
  //   • 窗口内 turn_end (纯文本快回复) → buffer 整体作为一条 standalone, 不开 stream。
  //   • 窗口超时 → 正常开 stream, 重放 buffer。
  outboundDeferMs: hot(z.number().int().nonnegative().default(3000).describe("派发后延迟开流的窗口 (ms); 0 = 立即 ack")),
  // Claude Code 的 assistant 行写盘相对 PreToolUse hook fire 有 tens-to-hundreds ms 异步
  // 抖动, 没等到的话 drain 抓空, 卡先到、思考过程后到。轮询步进 50ms。
  flushBeforeCardWaitMs: hot(z.number().int().nonnegative().default(800).describe("发卡前等目标 tool_use 落盘的最长时间 (ms); 0 = 不等")),
  // codebuddy 对 AskUserQuestion 不在提问时触发 PreToolUse hook (先弹本地面板),
  // mirror 从 jsonl 提前探测到 function_call 后直接下发 vote 卡。该卡与本地面板
  // 竞争 — 面板本就无限期阻塞 turn, 卡对齐 longPollSec 的 12h; 本地先答会作废它。
  askqVoteTimeoutSec: hot(z.number().int().positive().default(43200).describe("codebuddy 提问卡的等待上限 (s)")),
  // 必要性: Claude Code 把以 tool_use 收尾的整个 turn 攒着, 等工具 resolve 才 flush
  // 到 jsonl —— 而工具正卡在这张授权卡上, 于是前言在发卡时点既不在 jsonl 也不在
  // hook 的 transcript_tail 里, 唯一存在处是 pane。抠不到时静默退回「只发卡」(无回归)。
  panePreamble: hot(z.boolean().default(true).describe("发授权卡前先从 pane 抠出 assistant 前言推一条")),
  // 中间 tool_use / tool_result / thinking / 非 final text 全部只写进详情页, 不发气泡。
  // 授权卡照常发群 (交互无法替代)。
  brief: hot(z.boolean().default(true).describe("Brief 模式: 一轮在群里只发「本轮详情」链接 + 最终回复")),
  // 值越大越不容易误收 (model 思考时间长), 但用户等最终结论的延迟也越大。不设则按
  // 后端自动: codebuddy 1s (派发子 agent 期间由 openAgents guard 拦截), claude 4s。
  softTurnEndMs: hot(z.number().int().positive().optional().describe("软收口静默期 (ms): 多久没有新输出算一轮结束; 不设 = 按后端自动")),
  // 只收 pane, 保留 store 绑定 (sessionId/jsonl), 下一条消息走 dead-pane `--resume` 自愈
  // 复活, 对话不丢。与 /kill 的分界线就是那行 store.drop: reap 是"睡着", kill 是"死了"。
  // 名下有定时任务 / 挂着审批 / 正忙 / 人正盯着的不收, 所以实际数量可能暂时高于上限。
  maxPanes: z.number().int().nonnegative().default(20).describe("活着的会话 pane 上限, 超出从最久没动的收起; 0 = 关闭"),
  paneSweepSec: z.number().int().nonnegative().default(600).describe("pane 上限定时清扫间隔 (秒), 含孤儿 pane; 0 = 只在新建成员时扫"),
  // 按空闲时间收 (与 maxPanes 互补: 数量没超, 但几个 pane 一直闲着照样每个吃 250~340MB)。
  // 同样只收 pane 不收绑定/身份, 豁免与 maxPanes 一致。daemon 每 5 分钟现读一次, 所以热生效;
  // 「空闲」= 本进程见到的最后一次注入 / 转录条目 / 轮结束与 transcript mtime 取晚者。
  idleReapMin: hot(z.number().int().nonnegative().default(60).describe("会话 pane 空闲超过多少分钟就收起 (保留绑定, 下一条消息自动 resume); 0 = 关闭")),
});

const Channel = z.object({
  // room 感知器 perceptron (2026-11-24 起, 键名沿用 channel.monitor; 概念上取代原 monitor):
  // 门控 = room 里存在 wizard 成员 (含单领主, 人二次拍板 9e7dbc47.9) 即建 —— 频道 / 帖子 / 群一致,
  // 单聊与 .me 除外。人话落进 room 只唤醒它, 由它给一份应回应名单 (perceive op, 空判决不落记录)。
  monitor: z.object({
    enabled: z.boolean().default(true).describe("为需要感知的 room 自动建一个 perceptron (没点名的人话由它判该谁回应)"),
    tier: z.string().default("light").describe("perceptron 使用的模型档位 (读账本 + 一次判断, 轻档够)"),
  }).default({}),
  // 频道历史的本地缓存 (daemon/channel-store.ts) 与「给 wizard 看多少」的口径
  // (daemon/channel-context.ts)。官方接口仍是事实来源: 本地只做最近上下文与回填,
  // 搜索走官方索引; 关掉 history 就退回「每条消息现打接口」。
  history: z.object({
    enabled: z.boolean().default(true).describe("把频道消息存一份本地缓存 (stateDir/channels/*.jsonl), perceptron 与主成员的上下文优先读它"),
    keepDays: z.number().int().min(1).max(3650).default(30).describe("本地缓存保留多少天"),
    maxMessages: z.number().int().min(100).max(200000).default(5000).describe("单个频道本地最多留多少条"),
    mainPosts: z.number().int().min(2).max(50).default(12).describe("主成员上下文里带最近多少条帖子"),
    mainReplies: z.number().int().min(0).max(50).default(6).describe("主成员上下文里带当前线程最近多少条评论"),
    contextChars: z.number().int().min(500).max(50000).default(6000).describe("一次注入的频道上下文预算 (字符), 超出时先丢搜索命中再丢最旧的帖子"),
    searchLimit: z.number().int().min(0).max(10).default(3).describe("消息里有指代 / 错误码 / 路径时搜历史, 带前几条命中; 0 = 不搜"),
    backfillOnBoot: z.boolean().default(true).describe("第一次见到一个频道时用 aibot_topic_get_post_list 回填最近 mainPosts 条 (补 reload / 断线空窗)"),
  }).default({}),
  // v3 §6 频道领主 (与群聊的 chatPolicy.<chat>.steward 是两张互不覆盖的表):
  // 频道也是「组团里的一个群」, 接待解析 = 本表 > 频道现存的默认会话 > 全局领主,
  // perceptron 放行后的消息走同一条解析。键是裸 topic_id (频道缓存/事件都用它, 不带 chat: 前缀)。
  steward: hot(z.record(z.string(), z.string()).default({}).describe("频道领主表: 裸 topic_id → 成员身份名 (参数写裸名)。频道专用的绑定键, 不写 chatPolicy (那是群聊/单聊的); 绑定后该频道裸消息路由到这个身份在频道的化身 (没有就自动开一个, 目录 = 身份的工作区), 领主手闸跟随绑定。缺省 = 频道现存默认会话; 新频道由全局领主接待。热生效")),
  // 频道名 (与 steward 表同形): rolepage 的频道框标题 / 帖子 room 兜底名里的「频道名」。
  // 缺省回落到存量冻结标签 chats["…"]=chat:<topic_id> (channelNameOf), 都没有 = topic_id 前 8 位。
  name: hot(z.record(z.string(), z.string()).default({}).describe("频道名表: 裸 topic_id → 频道显示名 (rolepage 频道框标题; 帖子 room 没有自己的名字时的兜底前缀)。不写 = 回落到 chats 里旧的 chat:<topic_id> 标签, 再没有 = topic_id 前 8 位。不进宪章, 改名不需要 handoff。热生效")),
}).default({});

const Wrc = z.object({
  allowFrom: knob(z.array(z.string()).default([]).describe("允许驱动本机的聊天 / 用户 (principal)"), { gate: "card", apply: "hot" }),
  // NOT exclusive: the daemon mirrors sessions from every installed CLI
  // concurrently, resolving each attachment's binary + jsonl dialect from its own
  // transcript path (shared/cli-backends.ts bindCliBackends / backendForPath).
  defaultCli: z.enum(CLI_NAMES).optional().describe("所有新建 pane 使用哪个 CLI; 不设 = claude"),
  cliBackends: knob(z
    .object({
      codex: z.object({
        disableSandbox: z.boolean().default(false).describe("Codex 不使用沙箱: true = danger-full-access; false / 不设 = 不覆盖 Codex 原生沙箱配置; 不改变审批; reload 后仅对新启动/恢复/克隆的 pane 生效"),
      }).default({}),
    })
    .default({})
    .describe("各 CLI 后端的配置"), { gate: "card" }),
  // 预置「允许外部 CLAUDE.md 导入」: Claude Code 的许可键是 per-project 的布尔
  // (hasClaudeMdExternalIncludesApproved, 没有路径粒度), 所以这里用 allow 白名单
  // 当闸: spawn 时扫描该 cwd 会读到的 CLAUDE.md / rules 及其 @import, 只有全部落
  // 在 allow 根目录里才替人点 Yes; 任何一处在外或解析不到都保留确认框。
  externalImports: knob(z.object({
    allow: z.array(z.string()).default([]).describe("允许自动确认外部 CLAUDE.md 导入的根目录 (realpath 前缀); 空 = 从不自动确认, 每个新会话仍弹确认框"),
  }).default({}).describe("外部 CLAUDE.md 导入白名单 (只对白名单内的导入自动允许)"), { gate: "card" }),
  cwd: z.string().default(() => homeRef("workspace")).describe("新会话的默认工作区"),
  // 默认摘掉 wizard 用不上、每个会话首轮白占 ~18k token 的工具 (Artifact 11.3k · Workflow/SendFeedback/ScheduleWakeup 5.6k · claude.ai Docs/Drive 1.0k)。
  // 显式写了 extraArgs 的 config 整份覆盖它, 不合并 —— 要留某个工具就把整串抄过去删掉那一项。
  extraArgs: knob(z.array(z.string()).default(["--disallowedTools=Artifact,Workflow,SendFeedback,ScheduleWakeup"]).describe("启动 CLI 时追加的参数"), { gate: "card", apply: "hot" }),
  mirror: Mirror.default({}).describe("会话镜像: 推送、分页、详情页、pane 上限"),
  // Auto-spawn fires when an authorized inbound finds no mirror attached for that
  // chat — allowFrom IS the authorization.
  tmuxPrefix: z.string().optional().describe("自动起的 tmux 主会话名 (缺省 = 现行品牌名 `corps`; 没写时 daemon 还认旧代名 agentteam / wezard 的 session 里的 pane 是自己的 —— 升级用户的老 pane 住那里; 显式写了就只认这一个名字, 精确匹配。见 shared/tmux-session.ts)"),
  // 空白备用池 (daemon/spawn-tmux.ts): 一个会话的输入 (cwd / 后端 / model / effort) 在启
  // 动前就定了, 所以可以提前按这四个值冷启动好空白 CLI 白养着, 新会话直接领 —— 省掉冷启
  // 动的 2.4–2.9s。一条备用常驻 0.3GB 起步 (CLI 本体), 本机实测 ~1.3GB —— MCP 子进程
  // 占大头 (npx shim + 每个 server 一份), 所以默认上限压得低: 这是内存预算, 不是能力上限。
  sparePool: knob(z
    .object({
      enabled: z.boolean().default(true).describe("养空白备用 CLI, 同键的新会话直接领用 (另可用 CORPS_SPARE_POOL=0 关掉)"),
      perKey: z.number().int().positive().default(2).describe("同一个 (cwd, 后端, model, effort) 最多养几条备用"),
      maxTotal: z.number().int().nonnegative().default(2).describe("全机备用总上限; 超出按最久未用跨键淘汰。默认 2: 每个备用连 MCP 子进程实测常驻 ~1.27GB, 本机无 swap, 4 个就是 ~5GB"),
      ttlMin: z.number().int().positive().default(60).describe("一条备用最多养多少分钟, 到点收掉且不补"),
    })
    .default({})
    .describe("空白备用池: 冷启动好的 CLI 先养着, 新会话直接领"), { gate: "card" }),
  // 无 swap 的小内存机上连着起 CLI 会把整机推进抖动 (事件循环停摆、MCP 调用超时、最后
  // 整机重启), 而不是干净地 OOM。起之前看一眼 MemAvailable, 不够就明说。仅 Linux 生效。
  memoryGuard: knob(z
    .object({
      spawnMinMb: z.number().int().nonnegative().default(600).describe("spawn_wizard / clone_wizard / delegate 新建前主机至少要剩多少 MB 可用内存 (MemAvailable); 不足则 503 拒绝; 0 = 不设防"),
      spareMinMb: z.number().int().nonnegative().default(1500).describe("补一条空白备用 CLI 前至少要剩多少 MB 可用内存; 备用只是提速, 门槛比新建高; 0 = 不设防"),
    })
    .default({})
    .describe("主机内存闸 (仅 Linux): 可用内存不足时不再起新的 CLI"), { gate: "card", apply: "hot" }),
  // CLI 一起来就退 / 起不来时, respawn 会被每条入站消息和 room pump 的 30s 重投反复触发,
  // 每轮一块新 pane (一个 pty) —— macOS 默认只有 511 个 pty, 被占满后 iTerm 新窗口一开就退。
  spawnGuard: knob(z
    .object({
      maxRespawns: z.number().int().nonnegative().default(4).describe("同一个成员在 windowMin 分钟内最多 respawn (--resume 重生 pane) 几次; 超出暂停重生、群里提示一次, 窗口滑出后自动恢复; 0 = 不设防"),
      windowMin: z.number().int().positive().default(10).describe("respawn 熔断的滑动窗口 (分钟)"),
      hardMaxPanes: z.number().int().nonnegative().default(120).describe("tmux 全机 pane 总数 (list-panes -a) 达到此值就不再新建 pane (领暖 shell / 备用不受限); 0 = 不设防"),
    })
    .default({})
    .describe("pane 启动失败 / 崩退循环的熔断: 限 respawn 频率与 pane 总数, 保护本机 pty"), { gate: "card", apply: "hot" }),
  // 机器人显示名由建机器人的人自己取, 我们无法从消息里读到。群里 @ 它 / 引用它的
  // 气泡时, WeCom 会把 `@<显示名>` 塞进正文; 配上真名才能把它从 prompt 里剥干净。
  botNames: z.array(z.string()).default([]).describe("机器人在企微里的显示名 (可多个业务别名), 用于剥掉 @; 内置 corps (旧名 agentteam / wezard) 恒生效"),
  channel: Channel.default({}).describe("频道: 频道 / 帖子 room 的传输与感知 (monitor = 为需要感知的 room 建 perceptron, 没点名的人话由它判该谁回应; history = 本地缓存)"),
  // v3 §7 学徒: 每 bot 实例唯一、代表人、连续唯一会话 (不是每群一个化身)。
  apprentice: z.object({
    name: z.string().min(1).default("学徒").describe("学徒的名字 (人定; 点名 / 派活 / 定时都用它)。"),
    workspace: z.string().default("~").describe("学徒的工作区; 它唯一的会话起在这里"),
    patrol: z.object({
      enabled: z.boolean().default(false).describe("学徒自主巡检: 到点向学徒会话注入一条有界巡检指令 (quiet, 不进群)"),
      everyMin: z.number().int().min(30).max(1440).default(240).describe("巡检间隔 (分钟); 30 为下限, 不许无界自转"),
      maxItems: z.number().int().min(1).max(20).default(5).describe("每轮巡检最多整理几条发现"),
    }).default({}),
  }).default({}),
}).transform((v) => {
  // Pin the active backend so downstream readers see a concrete value.
  const backend = resolveCliBackend(v);
  if (!v.defaultCli) v.defaultCli = backend.name;
  // Auto-derive projectsDir from the resolved backend when not explicitly
  // set. The backend name determines its projects root (claude → ~/.claude/projects, claude-internal →
  // ~/.claude-internal/projects), plus now supports codebuddy →
  // ~/.codebuddy/projects. Explicit projectsDir still wins.
  if (!v.mirror.projectsDir) {
    v.mirror.projectsDir = backend.projectsDir;
  }
  return v;
});

// 危险操作名单 (daemon/danger.ts)。命中者强制单次审批: 不吃 auto-window、
// 不吃 session cache、不参与批量合流、卡上没有「全过」按钮、超时不静默放行。
// patterns 都是 JS 正则源码串, 大小写不敏感; allowPatterns 优先级最高。
const Danger = z.object({
  builtin: z.boolean().default(true).describe("用内置危险名单; false = 只用下面的自定义规则"),
  commandPatterns: z.array(z.string()).default([]).describe("危险 Bash 命令正则 (大小写不敏感)"),
  toolPatterns: z.array(z.string()).default([]).describe("危险工具名正则"),
  pathPatterns: z.array(z.string()).default([]).describe("危险路径正则"),
  workspaceAllow: z.boolean().default(true).describe(
    "workspace 内放行 (默认开): 「批量删除 find -delete / -exec rm」与「清空文件 truncate」的目标都能静态解析到该会话工作目录 (cwd) 之内时不弹危险卡。"
    + "判定口径 (任一过不了就照旧发卡): 相对路径 / ~ / $HOME 先展开, `..` 先归一再比, 再 realpath (软链指到 workspace 外不算); 带 $VAR / $(…) / 通配 / 子 shell / cd 之后的相对路径解不出, 不算; "
    + "workspace 根本身 (truncate .)、任何 `.git` 内目标、workspace 外的绝对路径不放行; find 须带筛选条件 (-name / -path / -newer / -mtime …), 无筛选的 `find . -delete` 照拦, -L / -follow / -fprint* / 非 rm 的 -exec 照拦。"
    + "只摘这两条规则 —— 同一条命令里的别的危险动作 (sudo / 强杀 / 凭据文件 …) 不受影响; rm / git 丢弃改动本来就不在危险名单里。false = 关掉, 回到只按命令文本判。"
    + "仅对带会话 cwd 的 hook 调用生效 (CodeBuddy 原生框代按没有 cwd, 不适用)。热生效: 经 config_set 改立即生效。",
  ),
  allowPatterns: z.array(z.string()).default([]).describe("豁免正则, 优先级最高 (整条调用放行, 粗粒度: 任一命令匹配则这次调用的所有危险规则一并豁免 —— 只想放行凭据文件的读 / 拷贝请用 credentialAllow)"),
  credentialAllow: z.array(z.union([
    z.string(),
    z.object({
      path: z.string().describe("路径 glob"),
      verbs: z.array(z.enum(["copy", "read-masked", "list"])).optional().describe("只放行这几类操作; 省略 = 三类全放"),
    }),
  ])).default([]).describe(
    "凭据文件白名单 (默认空): 只豁免内置「凭据文件」这一条规则, SSH 密钥 / 提权 / 强杀 / 删除等其他规则不受影响; 写入 (重定向 / tee / sed -i / cp 到凭据文件)、外发 (scp / curl -d @ / nc / host:) 与脚本直读永远照拦。"
    + "条目 = 路径 glob 字符串 (支持 ~ 与 $HOME; ** 跨目录, * 不跨 /; 相对路径按该次调用的会话 cwd 解析; 命令里带 $VAR / $(…) 的路径解析不出, 不命中), 如 \"**/.wt/*/.env\"; 或对象 {path, verbs}, verbs ⊆ copy (cp / mv 到任意本机位置, 含改名与 /tmp, 不含 host:) / read-masked (cat·grep 等读出内容, 但须接 cut·sed·awk·wc 等下游或赋给变量, 不原样回显; 守护进程验证不了下游参数) / list (元数据类, 默认已放行, 此值只为显式声明)。"
    + "优先级: denyRules > askRules > 内置危险规则 > credentialAllow (命中 askRules / denyRules 的调用不因白名单而免卡); allowPatterns 仍是整条放行。"
    + "热生效: 经 config_set 改立即生效; 手改配置文件要 reload 才被守护进程读到。Read / Write / Edit 工具直接碰凭据文件不受白名单影响。改它属放权项, 走人点卡。"
  ),
});

// skip_all 下「仍然发卡」的命令清单默认值。每条 ≤ 120 字符的 JSON 形态: /config/get 渲染数组项时
// 在 120 处截断, lisct 的 push 门 (lisct-remote bin/pretool-guard.mjs, `KEEPCARD_FORCE_PATTERN`) 要读回
// 整条逐字比对 —— 改这里的第一条, 那边的常量与 docs/审批配置.md 同步改, 否则门读不到就 fail closed (deny)。
// 口径与 danger.ts 内置「git 强推 / git 删远程分支」同类, 只是写短了 (不展开 git 全局选项): 宁可多发一张卡。
export const KEEP_CARD_FORCE_PUSH = String.raw`\bgit\b[^\n;&|)]*\bpush\b[^\n;&|)]*\s(?:--force|-[a-zA-Z]*f[a-zA-Z]*(?=\s|$)|["']?\+\S)`;
export const KEEP_CARD_DELETE_REMOTE = String.raw`\bgit\b[^\n;&|)]*\bpush\b[^\n;&|)]*\s(?:--delete|-d)\b`;

const SkipAll = z.object({
  keepCardPatterns: z.array(z.string()).default([KEEP_CARD_FORCE_PUSH, KEEP_CARD_DELETE_REMOTE]).describe(
    "mode=skip_all 时仍然发审批卡的命令正则 (Bash 命令原文, 大小写不敏感; 复用 danger 的出卡与点击链路: 单次确认、无「⏱全过 / 总是」、approvers 点击校验照旧)。"
    + "默认 = git 强推 (--force* / -f / +refspec) 与删远程分支 (--delete / -d); 普通 push 不在其内。"
    + "只在 skip_all 下起作用 (danger / all 档本来就按各自规则发卡); 不受 danger.allowPatterns 豁免; denyRules 仍先拒。写 [] = 全放。"
    + "改它属放权项, 走人点卡; 热生效。",
  ),
});

const Approval = z.object({
  enabled: z.boolean().default(true).describe("审批总开关"),
  // 一个枚举表达全部审批粒度 (2026-10-28 收敛: 原 danger.enabled/skip/skipAll 三个
  // 布尔并入 mode, 迁移见 migrateApprovalMode —— 未显式写 mode 时 skip/skipAll=true
  // 或 enabled=false 映射为 "skip_all", 其余落默认; 老 key 留在盘上不报错也不写回)。
  // 注意与顶层 approval.enabled (总开关) 的区别: enabled=false 是整个审批子系统下线,
  // hook 一律回 ask 交回本地 CLI 的权限流; skip_all 是 corps 主动放行 (allow)。
  mode: z.enum(["all", "danger", "skip_all"]).default("danger").describe("审批粒度: danger (默认) = 只有危险名单命中才发卡, 其余自动放行 (按 windowMinutes 窗口记账); all = 每个命中 matcher 的调用都发卡; skip_all = 一律放行不发权限卡 (denyRules 仍拒, AskUserQuestion/ExitPlanMode 交互卡与原生权限代按照常)"),
  matcher: z.string().default(".*").describe("哪些工具名进入审批 (正则)"),
  approvers: z.array(z.string()).default([]).describe("可以点审批 / 提问 / 计划 / 确认卡的人; 空 = 不限 (点击人不在名单里: 点击不生效、卡不变、回一句拒绝)。值带传输前缀: 企微 `user:<userid>` (裸 userid / `wecom:` 视同), 飞书 `feishu:<open_id>`, Slack `slack:<U…>`; `chat:` 之类群目的地不是人, 名单里一个「人」都没有也算不限。名单第一项同时是没有镜像会话时的卡片去处; 注意: 它既是发卡目的地也是点击名单, 旧配置里只当目的地写的值升级后会拦掉别的人"),
  // 必须严格大于 longPollSec, 否则 daemon 还在等点击时 hook 已经返回 ask。
  hookTimeoutSec: knob(z.number().int().positive().default(43210).describe("hook curl 的超时 (s), 须大于 longPollSec; 由 `corps sync` 写进 hook 环境"), { apply: "reload" }),
  longPollSec: z.number().int().positive().default(43200).describe("审批卡等待点击的上限 (s)"),
  sessionCacheMinutes: z.number().int().nonnegative().default(30).describe("同一会话重复调用沿用上次决定的分钟数"),
  windowMinutes: z.number().int().nonnegative().default(600).describe("点「⏱ 窗口」后该会话自动放行的分钟数"),
  // 原生权限框代按成功后要不要逐条贴进聊天。默认 "off": 代按一个本来就判为非危险的确认
  // 是这套设置的默认姿态, 每按一次贴一条只是刷屏 (真危险走 manual 发红卡, 到不了代按)。
  // "unseen" = 只报屏面没看全入参的那类 (看不见的尾部判不到, 残余风险在人);
  // "all" = 每次成功代按都报。日志 ("picker sentinel: native permission picker
  // auto-allowed") 三种取值下都写, 事后可 grep。
  pressNotices: z.enum(["off", "unseen", "all"]).default("off").describe("原生权限框代按成功后的聊天通知: off (默认, 只留日志) / unseen (只报入参没看全的) / all (每次)"),
  sensitiveArgRedact: z.boolean().default(true).describe("发卡前脱敏参数里的敏感值"),
  fallbackOnError: z.enum(["ask", "allow", "deny"]).default("ask").describe("审批链路出错时 hook 的回答"),
  // 单次到达走单卡路径, 仅多了一次性的延迟。
  batchCoalesceMs: z.number().int().nonnegative().default(250).describe("同会话同工具并发调用合成一张批量卡的等待窗口 (ms); 0 = 关闭"),
  // 用户仍可在本地 Shift+Tab 手动进 plan mode (那条路径不过 hook)。
  blockAutoPlanMode: z.boolean().default(true).describe("拦截模型主动调用的 EnterPlanMode"),
  danger: Danger.default({}).describe("危险操作名单: 命中者强制单次审批"),
  skipAll: SkipAll.default({}).describe("skip_all 档的例外: keepCardPatterns 命中的命令仍然发卡"),
  // 语法子集见 shared/allow-rules.ts。matcher 决定哪些工具进入审批, allowRules 在其中
  // 再挖细粒度豁免 (对 Bash 可按命令前缀区分, matcher 只认工具名做不到)。
  // 默认放行 ToolSearch: 它只是 deferred 工具的 schema 查询 (本身无执行能力,
  // 真正的执行走 DeferExecuteTool, hook 侧会下钻成内层工具再按内层工具判定),
  // 每次查 schema 都发卡是纯噪声。默认还放行 mcp__corps / 旧名 mcp__agentteam / mcp__wezard (自家 MCP server
  // 的全部工具 —— 协同指令没有执行面); 即使本默认被下面的整份覆盖丢掉,
  // shared/allow-rules.ts 的判定层对自家 server 仍内置短路 (mcp__<server>__* / mcp_<server>.*,
  // server = corps / agentteam / wezard, 含 REPL 内层), deny/ask/危险名单照常压过它。
  // config 里显式写了 allowRules 的整份覆盖, 不合并。
  allowRules: z.array(z.string()).default(["ToolSearch", ...MCP_ALLOW_RULES]).describe("Claude Code 风格的放行规则, 如 \"Bash(git log *)\""),
  // Bash 复合命令任一段命中即拒。优先级最高: deny > ask > allow。
  denyRules: z.array(z.string()).default([]).describe("同语法的拒绝规则: 命中直接 deny"),
  // 用于给危险前缀 (如 "Bash(rm *)", "Bash(git push *)") 兜底 — 即使 ⏱ 窗口开着
  // 也逐条确认, 语义对齐 Claude Code 的 permissions.ask。
  askRules: z.array(z.string()).default([]).describe("同语法的强制审批规则: 命中必发卡"),
  // 这类改动会触发 Claude Code 自己的原生确认框, 而那个框**不经过 PreToolUse hook** ——
  // 规则一放行就是"不发卡 + pane 无限期阻塞"的静默死锁。开启后命中的调用必发卡, 用户
  // 点「允许」后 daemon 去 pane 上把那个框按掉; 按不掉则 Esc 取消并把原因注入会话。
  // 仅对有活 tmux pane 的镜像会话生效 —— 本地会话用户自己按掉即可。
  claudeConfigGuard: z.boolean().default(true).describe("`.claude/**` 写守卫: 必发卡, 批准后替人按掉 CC 原生确认框"),
  // CC 在 hook 返回后才渲染它, 轮询步进 200ms。太短会误判成 no_modal (框随后才
  // 出现, 于是没人按, 退回死锁), 4s 覆盖实测抖动。
  claudeConfigModalWaitMs: z.number().int().nonnegative().default(4000).describe("批准后等 CC 原生确认框出现的最长时间 (ms)"),
  // WeCom 未公开该字段上限, 发送失败会自动缩到 600 重试一次 (见 approval.ts), 所以
  // 可以放心调大。手机端只渲染 quote 区前 2~3 行, 看全命令靠「展开完整命令」。
  cardQuoteMaxChars: knob(z.number().int().positive().default(1200).describe("审批卡引用区命令/参数体的最大字符数"), { apply: "reload" }),
  // 默认关闭 —— 长命令由卡片自己承载: 引用区可点进详情页, 「⋯」菜单有「📄 展开完整
  // 命令」按需发全文。客户端不渲染 action_menu、或就是要全文落在群里时设成正数。
  fullCommandPreludeChars: z.number().int().nonnegative().default(0).describe("长 Bash 命令发卡前先推全文的字数上限; 0 = 关闭"),
});

const SyncTarget = z.object({
  // 仅用于 sync 日志; 真正决定写入位置的是 settingsPath。
  kind: z.enum(["claude", "codebuddy", "codex"]).default("claude").describe("CLI 家族标签"),
  settingsPath: z.string().describe("要写入 MCP / hook 注册的 settings.json 路径"),
  scope: z.enum(["user", "project", "local"]).default("user").describe("settings 的作用域"),
});
const Sync = z.object({
  targets: z.array(SyncTarget).default([]).describe("`corps sync` 要写入的 settings.json 列表"),
});

// 放在 top-level 而不是塞进 daemon: svr 是独立进程, 与 daemon 生命周期解耦。CLI 参数
// (--host/--port/…) 仍可覆盖, 空则退回硬编码默认 (0.0.0.0:17891)。
const Svr = z.object({
  host: knob(z.string().default("0.0.0.0").describe("svr 监听地址"), { gate: "card" }),
  port: knob(z.number().int().min(1).max(65535).default(17891).describe("svr 监听端口"), { gate: "card" }),
  portSpan: knob(z.number().int().min(0).max(1000).default(20).describe("svr 端口被占时从 port 起逐个 +1 再试的次数 (0 = 只试 port); 实际口写进 <svr.stateDir>/run/ports.json; 全被占以退出码 78 退出 (单元不再重拉)"), { gate: "card" }),
  stateDir: z.string().default(() => homeRef("svr")).describe("svr 状态目录"),
  roomsDir: knob(z.string().default("").describe("svr 只读的 room 账本目录 (同机部署); 空 = 同一份配置的 daemon.stateDir 下的 rooms; 环境变量 CORPS_ROOMS_DIR / --rooms 优先"), { gate: "card" }),
  statsDir: knob(z.string().default("").describe("svr 只读的统计目录 (同机部署); 空 = 同一份配置的 daemon.stateDir 下的 stats; 环境变量 CORPS_STATS_DIR / --stats 优先"), { gate: "card" }),
  tokenFile: knob(z.string().default(() => homeRef("svr-token")).describe("svr 口令文件"), { gate: "hidden" }),
  token: knob(z.string().default("").describe("svr 口令"), { gate: "hidden" }),
  logLevel: z.enum(LOG_LEVELS).default("info").describe("svr 日志级别"),
});

// 微信 ClawBot 通道 (daemon/weixin.ts)。每个扫码绑定的微信用户 = 一个群聊 `chat:wx_…`。
// 送达约束全是社区实测、互相矛盾的数字 (context_token 时效、每份 token 的条数、~8 分钟 4 条
// 频控), 所以账本的每个阈值都可调, 默认取保守值。账号凭据不进这里 (会进 dotfile 仓库),
// 只在 stateFile (0600)。
const Weixin = z.object({
  // 放权: 开了才有 `/wx bind` 入口, 一次扫码 = 一个微信号能驱动本机。
  enabled: knob(z.boolean().default(false).describe("开启微信 ClawBot 通道 (扫码绑定的微信用户各成一个群聊)"), { gate: "card" }),
  maxAccounts: knob(z.number().int().min(1).max(64).default(8).describe("最多同时绑定几个微信号 (= 几个微信群聊)"), { gate: "card", apply: "hot" }),
  sendCap: hot(z.number().int().min(1).default(3).describe("人每说一句 (一份 context_token) 之后最多发几条; 超出的压着, 等人再说话时取回")),
  minGapSec: hot(z.number().int().min(0).default(15).describe("同一微信号两条出站至少隔几秒, 期间的待发合并成一条")),
  ratePauseMin: hot(z.number().int().min(1).default(10).describe("被频控 (rate limited) 后暂停出站几分钟")),
  // 真机 (2026-10-08): 人说话后 ~10 分钟的定时提醒 sendmessage 照样 ret=0 带 message_id, 微信里却收不到;
  // 人刚开口十几秒内发的都到了。社区 #286 实测 73s 能发、135s 不行。所以默认只信 2 分钟内的 token —— 更老的
  // 压着, 等人下次开口时补发, 并往企微报一声, 而不是发出去石沉大海、还回「已发送」。
  ctxTtlSec: hot(z.number().int().positive().default(120).describe("人说完话之后多少秒内才直接发 (更久的 context_token 微信会静默丢弃, 压着等人下次开口)")),
  fallbackChat: hot(z.string().default("").describe("微信发不出 / 掉线时往哪个企微聊天报; 空 = 发起绑定的那个人")),
  typing: hot(z.boolean().default(true).describe("回复生成中在微信里显示「对方正在输入」")),
  baseUrl: z.string().default("https://ilinkai.weixin.qq.com").describe("iLink API 地址 (登录后以服务端给的为准)"),
  cdnBaseUrl: hot(z.string().default("https://novac2c.cdn.weixin.qq.com/c2c").describe("iLink 媒体 CDN 地址")),
  stateFile: z.string().default(() => homeRef("weixin.json")).describe("已绑定账号与收发游标 (含凭据, 0600)"),
});

// 可替换接入层 (shared/transport.ts): 企微 / 微信仍各自读 `bot.*` / `weixin.*`, 这里只收新增的传输。
// 整节 gate hidden (同 bot): 开一个新传输 = 多一个能驱动本机的入口, 凭据走 secrets.json 的既有 deep-merge。
const Feishu = z.object({
  appId: z.string().min(1).describe("飞书自建应用 App ID"),
  appSecret: z.string().min(1).describe("飞书自建应用 App Secret"),
  encryptKey: z.string().optional().describe("事件加密 Encrypt Key (长连接模式可不填)"),
  verificationToken: z.string().optional().describe("事件校验 Verification Token (长连接模式可不填)"),
  domain: z.enum(["feishu", "lark"]).default("feishu").describe("feishu = 飞书国内版, lark = 国际版"),
  botName: z.string().default("").describe("机器人在群里被 @ 时的显示名 (用来剥掉文本里的 @机器人); 空 = 按事件里的 mention 判"),
});
const Slack = z.object({
  botToken: z.string().min(1).describe("Slack Bot User OAuth Token (xoxb-…)"),
  appToken: z.string().min(1).describe("Slack App-Level Token (xapp-…, Socket Mode 用)"),
  signingSecret: z.string().optional().describe("Signing Secret (Socket Mode 可不填)"),
  botName: z.string().default("").describe("机器人被 @ 时的显示名; 空 = 按 auth.test 取的 bot user id 判"),
});
// 每个实例 (默认 / 命名) 自己的准入与发卡去处: 缺省回落全局 approval.approvers / allowFrom / defaultChat。
const PerAccount = z.object({
  approvers: z.array(z.string()).optional().describe("本实例审批卡的去处 + 点击名单 (值带本实例前缀, 如 `feishu@sales:ou_x`); 缺省 = 回落全局 approval.approvers[0] / defaultChat"),
  allowFrom: z.array(z.string()).optional().describe("本实例额外放行的人 / 群 (与全局 allowFrom 取并集); 值带本实例前缀"),
  defaultChat: z.string().optional().describe("本实例的默认会话 (暗号认领写入; 值带本实例前缀): 没配 approvers 时审批卡的去处, 缺省回落全局 defaultChat"),
});
const FeishuAcct = Feishu.merge(PerAccount).extend({ kind: z.literal("feishu") });
const SlackAcct = Slack.merge(PerAccount).extend({ kind: z.literal("slack") });
// 命名企微 bot: 另一个智能机器人 (botId + secret, 各自一条长连接); 默认 bot 仍是顶层 `bot`。只支持私聊 + 普通群 (没有频道 / topic / 微信)。
const WecomAcct = z.object({
  kind: z.literal("wecom"),
  botId: z.string().min(1).describe("企微智能机器人 botId (每个命名 bot 各自一个, 全局唯一: 同一个 bot 两处连会互相踢下线)"),
  secret: z.string().min(1).describe("企微智能机器人 secret"),
  websocketUrl: z.string().url().default("wss://openws.work.weixin.qq.com").describe("企微长连接地址"),
}).merge(PerAccount);
const Account = z.discriminatedUnion("kind", [FeishuAcct, SlackAcct, WecomAcct]);
const Transports = z.object({
  feishu: Feishu.merge(PerAccount).optional().describe("飞书传输 (默认实例, 账号名 default; 老形状); 缺省 = 不启用"),
  slack: Slack.merge(PerAccount).optional().describe("Slack 传输 (默认实例, 账号名 default; 老形状); 缺省 = 不启用"),
  accounts: z.record(Account).default({}).describe("命名实例: {<账号名>: {kind: feishu|slack|wecom, ...凭据}}, 同一平台可多个 bot。账号名见 shared/account-ns.ts (小写字母开头, ≤20, 不能叫 default); room / 人 id 带 `<kind>@<账号>:` 前缀, 默认实例的 id 与老版本一字不变")
    .superRefine((v, ctx) => {
      for (const k of Object.keys(v)) if (!validAccountName(k)) ctx.addIssue({ code: "custom", path: [k], message: "账号名要求小写字母开头、≤20 字符的 [a-z0-9_-], 且不能叫 default" });
    }),
});

// 首次授权的一次性暗号 (daemon/claim.ts, 契约见 docs/claim.md): 每个接入层实例各一条, 键 = instanceKey
// (`wecom` / `weixin` / `feishu` / `slack` / `feishu#sales` / `wecom#b2`)。整节 gate hidden: 暗号就是准入, 不许模型改。
const CLAIM_KINDS = ["wecom", "weixin", "feishu", "slack"];
const Claim = z.object({
  phrases: z.record(z.string().min(8, "暗号至少 8 个字符 (它是首次授权的唯一凭据)")).default({})
    .describe("暗号表: {<实例键>: 暗号}。没写的实例: 全局名单为空时首次启动随机生成并写进 secrets.json (只在那里 / 启动日志出现一次)")
    .superRefine((v, ctx) => {
      for (const k of Object.keys(v)) {
        const { kind, account } = parseInstanceKey(k);
        const named = k.includes("#");
        const ok = CLAIM_KINDS.includes(kind) && (!named || ((kind === "feishu" || kind === "slack" || kind === "wecom") && validAccountName(account)));
        if (!ok) ctx.addIssue({ code: "custom", path: [k], message: "实例键形如 wecom / weixin / feishu / slack / feishu#<账号名> / wecom#<账号名>" });
      }
    }),
  allowWhenNonEmpty: z.boolean().default(false)
    .describe("该实例已有人在 allowFrom 里时, 暗号是否仍可用 (默认关: 暗号只管「第一个人」; 开了就是随时能凭暗号加人, 暗号泄露 = 加人)"),
  autoFirstDm: z.boolean().default(false)
    .describe("旧行为: 全部 allowFrom 为空时第一个单聊的人自动成为管理员, 不要暗号 (默认关; 开了 = 谁先发第一句谁拿准入)"),
});

// 按难度分档: 显式 model / effort 压过档位; CLI 统一由 wrc.defaultCli 决定。
const Tier = z.object({
  model: z.string().default("").describe("当前后端的模型名或 ID; Claude 可用 haiku / sonnet / opus; 空 = CLI 默认"),
  effort: z.enum(EFFORTS).optional().describe("推理档位; 省略 = CLI 默认"),
});
export const TIERS = ["mini", "light", "standard", "hard", "ultra"] as const;
export type TierName = (typeof TIERS)[number];
// ultra 只为真正复杂 / 重要 / 策略性的事存在: 不亲自执行 / 发版 / 常规 coding, 另配 standard 执行。
const ULTRA_TIER_DESC = "最难: 只给真正复杂 / 重要 / 策略性的架构取舍、疑难排障与关键决策; 不亲自执行 / 发版 / 常规 coding (另配 standard 执行)";
const ClaudeTiers = z.object({
  mini: Tier.default({ model: "haiku", effort: "low" }).describe("机械一步: 照单执行、不用判断"),
  light: Tier.default({ model: "sonnet", effort: "medium" }).describe("跑腿: 查找、搬运、跑命令"),
  standard: Tier.default({ model: "sonnet", effort: "medium" }).describe("常规实现"),
  hard: Tier.default({ model: "opus", effort: "high" }).describe("要判断: 设计、排障、审查"),
  ultra: Tier.default({ model: "opus", effort: "max" }).describe(ULTRA_TIER_DESC),
}).default({});
// 模型目录按部署而变的后端 (codebuddy 各家一套 id) 不能继承 Claude 的别名: 它不认
// haiku / sonnet / opus, `--model sonnet` 会被原样回显、首轮 400 —— spawn 于是每次都要
// 多一次空启动再走 `/model` 选择器, 同键的空白备用也必然建成即废。默认留空 = 用 CLI
// 自己的默认; 要点名就按本环境的真实 id 写进 backends.codebuddy.tiers。
const CodebuddyTiers = z.object({
  mini: Tier.default({ model: "", effort: "low" }).describe("机械一步: 照单执行、不用判断"),
  light: Tier.default({ model: "", effort: "medium" }).describe("跑腿: 查找、搬运、跑命令"),
  standard: Tier.default({ model: "", effort: "medium" }).describe("常规实现"),
  hard: Tier.default({ model: "", effort: "high" }).describe("要判断: 设计、排障、审查"),
  ultra: Tier.default({ model: "", effort: "max" }).describe(ULTRA_TIER_DESC),
}).default({});
const CodexTiers = z.object({
  mini: Tier.default({ model: "", effort: "low" }).describe("机械一步"),
  light: Tier.default({ model: "", effort: "medium" }).describe("跑腿"),
  standard: Tier.default({ model: "", effort: "medium" }).describe("常规实现"),
  hard: Tier.default({ model: "", effort: "high" }).describe("设计、排障、审查"),
  ultra: Tier.default({ model: "", effort: "xhigh" }).describe(ULTRA_TIER_DESC),
}).default({});
const Models = z.object({
  router: z.enum(TIERS).default("standard").describe("群领主 (router) 创建时固定使用的档位; model / effort 按实际 backend 的档位表解析。首建、/new、交接、冷恢复均采用此档, 已在跑的会话不自动切换"),
  backends: z.object({
    claude: z.object({ tiers: ClaudeTiers }).default({}),
    "claude-internal": z.object({ tiers: ClaudeTiers }).optional(),
    // tclaude: claude 的包装器, 同一套档位别名 (haiku / sonnet / opus 实测可用)。
    tclaude: z.object({ tiers: ClaudeTiers }).default({}),
    codebuddy: z.object({ tiers: CodebuddyTiers }).default({}),
    codex: z.object({ tiers: CodexTiers }).default({}),
  }).default({}).describe("各 backend 独立的五档模型配置; 按 wrc.defaultCli 取值"),
});

// 外部 agent (CoC) 接入 (docs/evolve/external-gateway.md): 每个调用方一个名字 + 一个接待 wizard。
// 口令不在这里 (在 <corps home>/external/<名字>.token, 0600), 配置只决定谁能进、进多少; 登记免审批 (首连凭 daemon 口令自动登记, 见 external-gateway.md 第 4 步)。
const ExternalPrincipal = z.object({
  name: z.string().regex(/^[\w.-]+$/, "只许字母数字 _ - .").describe("调用方名字 (账本里的作者 = ext:<名字>, 也是口令文件名)"),
  reception: z.string().min(1).describe("接待成员的名字: 外部请求只在这一个成员名下开 duty, 它再自己 delegate"),
  owner: z.string().default("").describe("调用方的归属 room id (绑定 room, 如主群 chat:…): 逾期与额度告警发到这里; 空 = 不通知"),
  enabled: z.boolean().default(true).describe("关掉 = 这个调用方一律 403, 不影响别的"),
  perMinute: z.number().int().min(1).default(10).describe("每分钟最多新请求数 (超出 429)"),
  perDay: z.number().int().min(1).default(50).describe("自然日最多新请求数 (超出 429)"),
  maxOpen: z.number().int().min(1).default(5).describe("同时未结 (open / need) 的请求上限 (超出 429)"),
});
const External = z.object({
  enabled: z.boolean().default(true).describe("外部接入总开关 (缺省开): daemon 起来后外部调用方首次连接即自动登记 (凭 daemon 口令), 不需要人点卡; 关 = 所有 /external 路由 403 (口令 / 索引 / 登记表保留)"),
  principals: z.array(ExternalPrincipal).default([]).describe("手写名单 (可选): 平时留空, 走首连自动登记; 写了就压过登记表里的同名项 —— 把某个调用方 enabled 设为 false 即停用它"),
}).superRefine((v, ctx) => {
  const names = v.principals.map((x) => x.name);
  names.forEach((n, i) => { if (names.indexOf(n) !== i) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["principals", i, "name"], message: "调用方名字重复: " + n }); });
});

// 方向选 name→principal 而不是反过来: 名字是寻址用的 key, 这个方向天然保证唯一, 手写
// 也更顺。聊天目录用 name → principal 映射, 供跨 chat 寻址和开会话时解析。见 daemon/chat-name.ts。
const Chats = z.record(z.string(), z.string().describe("base principal (`chat:wr…` / `user:…`)"));

// 群聊级策略, 键是 base principal (确定的聊天 id) —— 聊天名会改, 拿它当键一改名策略就悄悄失效;
// config_set 收名字, 落盘前换成它此刻指向的 principal。会进宪章 (系统提示): 已在跑的 wizard 要 handoff
// 才换上新规矩 —— config_set 落盘时按宪章前后对比点名受影响的那些。
export const ChatPolicy = z.object({
  stewardBudget: z.number().int().min(-1).default(4).describe("群领主的手闸: 每轮自己跑命令 / 外部工具的次数上限 (读文件类命令不计), 用完拒并叫它 delegate; 改文件、开子代理一律拒, 读代码放行。-1 = 不设闸"),
  steward: z.string().optional().describe("这个聊天的领主: 成员身份名 (参数写裸名)。绑定后该群裸消息路由到这个身份在本群的化身 (没有化身就自动开一个, 目录 = 身份的工作区), 领主手闸跟随绑定。缺省 = 该聊天现存的默认会话; 还没有任何会话的新聊天由全局领主接待。换领主 = config_set 这一项, 热生效。群聊/单聊专用 —— 频道 (topic) 的领主写 wrc.channel.steward"),
}).passthrough(); // room 模型 (契约 §7): 旧出站门键已废 —— 忽略 (boot 时 warn), 不拒启动
export type ChatPolicy = z.infer<typeof ChatPolicy>;

// gate 的分界线是「放权」: 谁能驱动本机 (allowFrom)、审批怎么判 (approval.*)、跑哪个
// 二进制带什么参数 (cliBackends / extraArgs —— 一个 --dangerously-skip-permissions
// 就绕过了整个审批)、往哪写别的 settings (sync)、把什么暴露到哪 (监听地址 / 详情外送 /
// 出站默认聊天) —— 这些要人点卡; 口令一律 hidden; 其余 wizard 直接改。
export const ConfigSchema = z.object({
  bot: knob(Bot.default({}).describe("企微机器人凭据 (可省: 只接飞书 / Slack 时不写)"), { gate: "hidden" }),
  defaultChat: knob(z.string().default("").describe("出站默认聊天 (没有更具体去向时推往这里)"), { gate: "card", apply: "hot" }),
  chats: hot(Chats.default({}).describe("聊天名 (已冻结, 2026-11-16 起不再写入): 名字 → base principal, 仅作存量显示标签; 新聊天一律用 principal 标识, 聊天命名路径 (/name / name_chat / 自动补名) 已下线")),
  chatPolicy: hot(z.record(z.string(), ChatPolicy).default({ corps: { stewardBudget: 4 } }).describe("群聊级策略: base principal (`chat:wr…` / `user:…`) → 领主绑定与手闸预算 (room 模型后只剩这两项); config_set 写聊天名会换成它的 principal 落盘")),
  rooms: hot(z.object({
    watchdog: z.object({
      intervalSec: z.number().int().min(10).default(60).describe("room 看门狗的扫描间隔 (秒); 正常轮终走 turn_end 事件, 看门狗只兜漏事件与 pane 消失"),
      staleMin: z.number().int().min(1).default(5).describe("成员距最后一次事件 (turn_end / 注入) 超过这么多分钟且仍有未结 duty, 才进看门狗的视野"),
    }).default({}).describe("room 看门狗 (boot 读一次)"),
    overdue: z.object({
      remindMin: z.number().int().min(0).default(60).describe("duty 距最后一次活动超过这么多分钟仍未关: daemon 提醒处理人一次 (它必须交代); 0 = 关这一级"),
      groupMin: z.number().int().min(0).default(120).describe("超过这么多分钟仍无动静: 在 duty 所在 room 记一行, 非绑定 room 再通知处理人 (退到提问者) 的 home 群让人看见; 0 = 关这一级"),
      backoff: z.number().min(1).default(2).describe("提醒退避倍数: 同一条 duty 自上一条非 progress 实质行以来, 每催一次只换来 progress, 下一次提醒的间隔 = remindMin × backoff^已催次数 (60→120→240); 人名下 duty 的重复提醒同用这个倍数 (120→240→480); 1 = 不退避"),
      maxReminds: z.number().int().min(0).default(2).describe("连续催了这么多次仍只换来 progress 后, 不再唤醒处理人, 改在 room 记一次「球可能不在 .X 手里」(非绑定 room 同样转 home 群); 0 = 不设上限"),
      humanMaxReminds: z.number().int().min(0).default(3).describe("人名下的 duty (成员的 need / 点名人的 ask) 最多提醒几次: 首次过 groupMin 落一行, 之后按 backoff 翻倍间隔再落, 每行标「第 k 次」, 人 / 提问者说一句新话即重新计数; 只落 system 行、不唤醒谁; 0 = 不设上限"),
      humanCloseMin: z.number().int().min(0).default(1440).describe("人名下的 duty 到 humanMaxReminds 之后, 再过这么多分钟仍无任何新活动就自动收账 (daemon 写 canceled, 唤醒提问的成员让它改派 / 重问 / 自己做完), 并在原 room 记一行; 这是「问了一个不理的人」那条永远开着的账的出口; 0 = 不自动收"),
      zombieMin: z.number().int().min(0).default(1440).describe("成员名下 duty 空闲超过这么多分钟仍没有任何活动: 除普通 group 外再落一行「疑似僵尸账」(sys overdue-zombie@<uid>, 不唤醒, 按同间隔重复, 不再永久静默), 提示用 room_duty_cancel / corps rooms gc 收掉; 0 = 关"),
    }).default({}).describe("duty 逾期两级提醒 + 僵尸账升级 + 人名下到顶自动收账 (每次看门狗间隔现读)"),
    staleGc: z.object({
      minIdleMin: z.number().int().min(0).default(1440).describe("陈旧 duty 批量清理 (corps rooms gc / POST /rooms/stale-gc) 的空闲阈值: 距最后一次活动超过这么多分钟的账才算候选; 0 = 关整条通路"),
      humanWaitMin: z.number().int().min(0).default(1440).describe("陈旧清理对「人问的账」的下限: 提问者是人时至少要空闲这么多分钟 (与 minIdleMin 取大)"),
      autoRunMin: z.number().int().min(0).default(60).describe("定时兜底清理间隔 (分钟): 每隔这么久自动跑一轮 stale-gc (dryRun:false, 跳过正忙的 holder, 与显式 CLI 同一套判据), 长期无人动的账自动收掉; 0 = 关 (只由显式 CLI / HTTP 触发)"),
    }).default({}).describe("陈旧 duty 批量清理的判据 (显式 CLI / HTTP 触发; autoRunMin > 0 时按看门狗节拍自动兜底; 血缘有未关子件 / 活跃 plan / 人在等 (need) 的一律不收)"),
    longTurn: z.number().int().min(0).default(60).describe("长回合中途升级 (P1-1): 同一成员连续忙且仍持有未结 duty 超过这么多分钟 → 给它排一条「回一条 progress, 不用停手」的提醒, 并在安全时 (没有在飞工具调用 / 挂起审批卡) 按一次 Esc; 0 = 关。只看这一场连续忙, 轮终清零"),
    replyHint: z.object({
      window: z.number().int().min(0).default(10).describe("唤醒文本里「你要交代: <id> (…)」后面那半句用法提示 (「—— 用 chat_reply({re, text, status}) 交代。」) 的节流窗口, 单位 = 该成员最近成功投递的唤醒批次数 (跨 room 同批算一次): 窗口内它写过任何 chat_reply 就不再附; 批次不足该数 (新成员) 或窗口内没写过就附; 0 = 每次都附。id 短形始终保留; 不影响轮终 / Stop hook 的欠账提醒"),
    }).default({}).describe("「你要交代」用法提示节流 (每次唤醒现读)"),
    binding: z.object({
      simMin: z.number().min(0).max(1).default(0.3).describe("room_bind dry-run 的证据阈值: 入站正文与候选 room 近期行正文的 trigram 重叠率 (0-1) 达到它才算「正文相关」"),
      busyWindowMin: z.number().min(0).default(1440).describe("room_bind dry-run 的活跃窗 (分钟): 候选 room 在这段时间内没有任何行、且没有未结 duty = 死 room (veto); 同 asker 的「近期」也按它; 0 = 不看活跃度"),
    }).passthrough().default({}).describe("群源 ↔ room 多对一绑定 (docs/room/multi-source-binding.md §5.2); 旧键 decideTimeoutMin 已删 (频道帖子每帖一个 room, 没有首触判定) —— 忽略, boot 时 warn, 不拒启动"),
    archive: z.object({
      idleDays: z.number().min(0).default(30).describe("冷 room 归档 (docs/room/contract.md §1a): 未绑定 (dm: / adhoc:)、没有开着的 duty、成员都没有未读、且这么多天没写的 room, 整份账本 gzip 挪进 <stateDir>/rooms-archive/ 并记索引, 不再被 boot 载入 / 唤醒泵扫描; 按 id 访问时透明恢复。绑定 room 一律不归档。0 = 关"),
      perScan: z.number().int().min(1).max(200).default(20).describe("每轮扫描最多归档几个 room (逐个异步, 不堵事件循环)"),
      scanMin: z.number().int().min(1).default(10).describe("归档扫描的最小间隔 (分钟); 搭看门狗的节拍跑, boot 后第一轮也要等满这么久"),
    }).default({}).describe("冷 room 归档 (每次扫描现读)"),
    tidy: z.object({
      settleMin: z.number().int().min(0).default(360).describe("room 成员自动清退 (daemon/room-tidy.ts): 非绑定 room (dm / adhoc) 里的 agent 成员不是 host / dm 两端、名下没有未结 duty、没有自己开出去未关的 duty、没订阅、游标之后没有叫它的行, 且这么多分钟没动静 (说话 / 刚入群), 由 daemon 写 leave (「交差退群」); 退了的人被 room_invite / spawn|delegate 带 room 点名照常回来。名册里已无此身份的 uid 不看这个值, 任何 room 都退。0 = 只清名册已无的, 不清闲置"),
      perScan: z.number().int().min(1).max(200).default(20).describe("每拍 (看门狗节拍) 最多处理几个 room"),
    }).default({}).describe("room 成员自动清退 (每拍现读)"),
    zombiePanes: z.object({
      idleMin: z.number().int().min(0).default(360).describe("僵尸 pane 回收 (daemon/zombie-panes.ts): 主 tmux session 里带 @corps_managed (或旧代 @agentteam_managed / @wezard_managed)、前台是 shell 且没有任何子进程、窗口独占、没人 attach、没有任何绑定认领 (pane id / shell pid / CLI pid)、窗口已空闲这么多分钟的裸 bash 壳 (earlyoom 杀掉 claude 后的遗留), 连续两拍都满足才 kill-pane; 回收前先追加 <stateDir>/reclaimed-panes.jsonl。0 = 关"),
      perScan: z.number().int().min(1).max(100).default(10).describe("每拍 (看门狗节拍) 最多回收几块"),
    }).default({}).describe("僵尸 pane 回收 (每拍现读)"),
  }).default({}).describe("room 账本相关 (磁盘护栏 / 看门狗 / 归档 / 僵尸 pane)")),
  daemon: Daemon.default({}).describe("守护进程: 监听、日志、详情页"),
  wrc: Wrc.default({}).describe("远程驱动: 授权名单、CLI 后端、工作区、镜像"),
  approval: knob(Approval.default({}).describe("工具调用审批: 粒度、规则、危险名单、窗口"), { gate: "card", apply: "hot" }),
  models: hot(Models.default({}).describe("按任务难度分档的模型 / effort, 以及领主档位")),
  sync: knob(Sync.default({ targets: [] }).describe("把 MCP / hook 注册写进各 CLI 的 settings.json; 改完跑 `corps sync` 才生效"), { gate: "card" }),
  weixin: Weixin.default({}).describe("微信 ClawBot 通道: 扫码绑定、收发节流"),
  transports: knob(Transports.default({}).describe("新增 IM 传输 (飞书 / Slack / 命名企微 bot) 的凭据与开关; 默认企微 bot / 微信仍用 bot / weixin"), { gate: "hidden" }),
  claim: knob(Claim.default({}).describe("首次授权暗号: 每个接入层各一条一次性暗号 (docs/claim.md)"), { gate: "hidden" }),
  external: knob(External.default({}).describe("外部 agent 接入 (CoC): 总开关 + 调用方与接待成员; 口令在 <corps home>/external/"), { gate: "card", apply: "hot" }),
  svr: Svr.default({}).describe("独立详情中转服务 (corps svr); svr 自己启动时读, 改完重启 svr 才生效"),
});

export type Config = z.infer<typeof ConfigSchema>;

/** Claude 系 fork (claude-internal) 共用 Claude 档位; 其他后端各有自己的默认或配置。 */
export const tiersForBackend = (cfg: Pick<Config, "models" | "wrc">, backend: CliBackendName = resolveCliBackend(cfg.wrc).name): z.infer<typeof ClaudeTiers> | z.infer<typeof CodexTiers> =>
  cfg.models.backends[backend]?.tiers
  ?? cfg.models.backends.claude.tiers;

// ── Loader ──────────────────────────────────────────────────────────
// home 每次现算 (daemon 在 loadConfig 之前才迁移目录), 所以这里是函数不是常量。
const defaultConfigPaths = (): string[] => [homeRef("config.jsonc"), homeRef("config.json")];
export const secretsPath = (): string => homeRef("secrets.json");
/** daemon/external.ts 按常量比对路径, 进程内值不变即可 (迁移前后都是同一个真目录的两条写法)。 */
export const SECRETS_PATH = secretsPath();

const readJsoncIfExists = (p: string): unknown | undefined => {
  const abs = expandHome(p);
  if (!existsSync(abs)) return undefined;
  const text = readFileSync(abs, "utf8");
  return parseJsonc(text);
};

export const deepMerge = <T extends Record<string, unknown>>(a: T, b: Partial<T>): T => {
  const out: Record<string, unknown> = { ...a };
  for (const [k, v] of Object.entries(b ?? {})) {
    const av = out[k];
    if (v && typeof v === "object" && !Array.isArray(v) && av && typeof av === "object" && !Array.isArray(av)) {
      out[k] = deepMerge(av as Record<string, unknown>, v as Record<string, unknown>);
    } else if (v !== undefined && v !== "") {
      out[k] = v;
    }
  }
  return out as T;
};

/** Resolve config path: explicit > $CORPS_CONFIG (旧代 $AGENTTEAM_CONFIG / $WEZARD_CONFIG 仍读) > defaults. */
const resolveConfigPath = (explicit?: string): string | undefined => {
  if (explicit) return explicit;
  const fromEnv = envOf("CORPS_CONFIG");
  if (fromEnv) return fromEnv;
  for (const p of defaultConfigPaths()) {
    if (existsSync(expandHome(p))) return p;
  }
  return undefined;
};

export interface LoadResult {
  config: Config;
  sourcePath: string;
}

/** 老 danger 开关 (enabled/skip/skipAll, 2026-10-28 收敛进 mode) → 新枚举的迁移。
 *  仅当未显式写 approval.mode 时生效 (显式 mode 优先, 老 key 忽略); 老 key 留在
 *  盘上: zod 忽略未知键不报错, 也不写回。skip/skipAll=true 或 enabled=false 都映射
 *  "skip_all" —— 它们在只有 danger 才发卡的新模型下语义相同 (连危险卡也不发)。 */
export const migrateApprovalMode = (raw: unknown): { mode?: "all" | "danger" | "skip_all"; note?: string } => {
  if (!raw || typeof raw !== "object") return {};
  const approval = (raw as Record<string, unknown>).approval;
  if (!approval || typeof approval !== "object" || (approval as Record<string, unknown>).mode !== undefined) return {};
  const danger = (approval as Record<string, unknown>).danger;
  if (!danger || typeof danger !== "object") return {};
  const d = danger as Record<string, unknown>;
  if (d.skipAll === true || d.skip === true) {
    return { mode: "skip_all", note: 'config: approval.danger.skip/skipAll=true 已按 2026-10-28 收敛映射为 mode:"skip_all" (连危险卡也放行; 建议改写为 mode 字段)' };
  }
  if (d.enabled === false) {
    return { mode: "skip_all", note: 'config: approval.danger.enabled=false 已按 2026-10-28 收敛映射为 mode:"skip_all" (名单关闭即不再发卡; 建议改写为 mode 字段)' };
  }
  return {};
};

export const loadConfig = (explicitPath?: string): LoadResult => {
  const sourcePath = resolveConfigPath(explicitPath);
  if (!sourcePath) {
    throw new Error(
      `corps config not found. Create ${homeRef("config.jsonc")} (see config.example.jsonc) or set $CORPS_CONFIG.`,
    );
  }
  const base = (readJsoncIfExists(sourcePath) ?? {}) as Record<string, unknown>;
  const parsed = parseWithSecrets(base);
  if (!parsed.success) throw new Error(`corps config invalid (${sourcePath}):\n${configIssues(parsed.error)}`);
  return { config: parsed.data, sourcePath: expandHome(sourcePath) };
};

/** config_get 用: 按当前配置文件重算老 key → mode 的迁移 (供渲染「迁移成了什么」)。 */
export const approvalModeMigrationOf = (sourcePath: string): { mode?: "all" | "danger" | "skip_all"; note?: string } =>
  migrateApprovalMode(readJsoncIfExists(sourcePath) ?? {});

/** secrets.json 的原样内容 —— config_get / config_set 据此把来自它的路径一律藏起来。 */
export const readSecrets = (): Record<string, unknown> =>
  (readJsoncIfExists(secretsPath()) ?? {}) as Record<string, unknown>;

const parseWithSecrets = (base: Record<string, unknown>) => {
  let merged = deepMerge(base, readSecrets());
  // 老 danger 布尔 → mode 枚举 (仅在未显式写 mode 时), 说明进 stderr/daemon 日志。
  const mig = migrateApprovalMode(merged);
  if (mig.mode) {
    merged = { ...merged, approval: { ...(merged.approval as object), mode: mig.mode } };
    if (mig.note) console.warn(`[corps] ${mig.note}`);
  }
  return ConfigSchema.safeParse(merged);
};

/** Validate proposed writes with secrets merged. */
export const parseConfigText = (text: string) =>
  parseWithSecrets((parseJsonc(text) ?? {}) as Record<string, unknown>);

export const configIssues = (e: z.ZodError): string =>
  e.issues.map((i) => `  - ${i.path.join(".") || "<root>"}: ${i.message}`).join("\n");
