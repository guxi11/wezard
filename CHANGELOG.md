# Changelog

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### Changed
- **README 摘掉 rolepage 私聊 room 截图 (人 a519e283.310)** — `images/rolepage-room.png` 脱离上下文不好懂, 等 rolepage 改版后再换新图; 图片文件保留, `docs/rolepage.md` 的四张截图不动。

## [0.3.6] - 2026-12-26

### Changed
- **README 精简重写 (人 a519e283.294)** — 656 行 → 86 行, 目标是一屏看懂「是什么 / 怎么装 / 怎么用」: 删顶部 banner 引用 (`images/banner.svg` 文件保留) 与档位 emoji 一行; 接入步骤与示例全换成飞书 (企业微信 / Slack / 多账号只留一行指向 `docs/transports.md`); 个人微信不再出现在 README; 去掉镜像 / tmux / 守护进程等机制细节; 结构改为 标语 → 特点 → 快速开始 (建应用 / 安装 / 认领 / 开聊) → 文档索引 → 贡献。npm 页上的图片 / 链接仍用 `corps` 分支绝对 URL。
- **原 README 的详细内容拆进 docs/** — `docs/members.md` (成员 / room / duty / 领主 / 派活 / 新群引导 / 话题群 / `.me`)、`docs/rolepage.md`、`docs/usage.md` (镜像 / 定时任务 / 配置 / 文件 / 外部 agent / 多 CLI / 部署 / 命令速查 / 常见问题)、`docs/weixin.md` (个人微信, 彩蛋级, 不再从 README 链); 非交互 `corps init --endpoint …` 与企业微信文档 skill 并进 `docs/transports.md`, 其开头改为飞书优先, `config.example.jsonc` 与技术说明里指向 README 旧章节的引用同步改指新位置。`.gitignore` 白名单加入新文档。
- **wezard / agentteam → corps 迁移说明抽成 `docs/migrate-from-wezard.md`** — README 只留一行链接。
- **`images/banner.svg` 移出 npm 包 `files`** — 新 README 不再引用 banner (0.3.2 为 npm 页 banner 加进来的); `docs/` 与 `site/` 不进包, README 里的文档链接都指向 GitHub `corps` 分支。

### Added
- **介绍页 `site/` (线上 https://guxi11.com/corps/)** — 产品官网级: 首屏 (标语 + 一键复制安装命令 + 群聊 / 账本 / 审批卡拼贴) → 「它怎么工作」五步交互演示 (人提需求 → 领主派活 → 审批卡 → 成员交代 → 账本清零, 可点步骤跳转 / 暂停 / 重播) → 四个价值段 (人的协作 / agent 的协作 / rolepage / 审批, 各配一张 HTML/CSS 示意图) → 三步上手 → 页脚。与 guxi11.com/modeck 同一风格家族; 深浅色、`prefers-reduced-motion`、窄屏、skip-link / focus、OG / canonical 齐全; 无外部依赖, 全站 ~220KB。**示意图全部用 HTML/CSS 重做, 不含任何真实成员名或群内容。**
- **`scripts/sync-site.sh`** — 把 `site/` 镜像到 `guxi11.github.io` 仓库的 `corps/` 子目录; 默认 dry-run (只摆文件并打印 diff), 加 `--push` 才提交推送。

## [0.3.5] - 2026-12-26

### Fixed
- **飞书话题帖的「处理中」卡头写成已退出的分身 (人 a519e283.291)** — 卡头名字原先取入站路由出的接待 target: 话题 room 的 sourceRoute 不认 `feishu:thread:`, 回落到按领主选分身, 选中了早已 `room_leave` 的分身 (名册记录还在), 而真被唤醒、回话的是 host。现在卡头取「真会回话的人」: 点名者 > room 的 host > 接待 target (`daemon/bare-route.ts` `replierTargetOf`, 不看 `row.wake` —— 没点名的人话 wake 的是 perceptron)。同一处「冷目标先起会话」也改用它: 原先已退出分身的绑定被 `/kill` / `stop_wizard end` 丢掉后, 每条话题人话都会白起一个没人用的会话。测试 `tests/bubble-replier.test.ts`。

## [0.3.4] - 2026-12-26

### Changed
- **定位改写: 不再强调远程控制, 改讲「人的协作」与「agent 的协作」(人 a519e283.288)** — README 标语改为「把本机的 AI 编程 agent 编成一支队伍, 放进你和同事已经在用的群聊 …」, 特性列表以「人的协作」「agent 的协作」打头, 「遥控」改为「随时接手」; 章节「远程控制与双向镜像」→「群聊与 CLI 双向镜像」、「远程审批」→「审批」(目录与站内链接同步); 微信一节、审批配置.md 开头同步。`package.json` description / keywords (去掉 `remote-control`, 加 `multi-agent` / `collaboration` / `feishu` / `slack` / `codex`)、`.claude-plugin` 的 plugin / marketplace 描述、systemd 单元 Description 同口径。
- **`package.json` homepage 指向 `corps` 分支的 README** — 原先指向仓库默认分支 `main` 的旧 README。

### Fixed
- **技术说明「引用即路由」一条过时** — 改为现行: 出站署名头统一 `🫡 名字：` (档位只在 rolepage 展示), 读侧仍认 `.name:`、档位 emoji 头与 🧙 头。

## [0.3.3] - 2026-12-26

### Fixed
- **npm 页上 README 的 banner / 截图 / 文档链接显示的是旧版或打不开 (人 a519e283.285)** — npmjs.com 把 README 里的相对路径按仓库默认分支 `main` 解析, 而 corps 线在 `corps` 分支, 所以 banner 显示 `main` 上的旧图, 文档链接指向旧内容。README 里的相对图片改成 `https://raw.githubusercontent.com/guxi11/wezard/corps/…`, 相对文档 / 文件链接改成 `https://github.com/guxi11/wezard/blob/corps/…` (共 33 处)。

## [0.3.2] - 2026-12-26

### Changed
- **rolepage 关系图换帽子: 领主戴领主冠, 队长 (room host / lead) 戴队长帽 (人 a519e283.256 / .264)** — 取代原来的紫色礼帽 (host) 与金色皇冠 (lead)。一个节点只戴一顶, 领主优先 (领主兼 host / lead 也只戴领主冠, 兼有的身份写进 tooltip); room 胶囊上不画帽子。领主兼某 room 的 host 时, room → 领主的 host 边画粗边 (`.rv-edge.host`)。频道框标题与频道图例的 🎩 host 改为领主冠 +「领主 名字」(未绑显示「未绑领主」)。图例 (领主 / 队长 / host 边)、成员栏角标、名片同步用同一套帽子素材 (内联 path, 颜色走 CSS class)。
  - `WorldNode` 新增 `steward` 字段 (取自 `WorldFactWizard.steward`); 不带该字段的老快照按非领主画。
- **README banner 重做 (人 a519e283.274)** — `images/banner.svg` 改成「接入端 → 领主 / 成员 / room」的关系图画法, 领主戴金冠、队长戴制帽, 与 rolepage 新帽子一致; README 顶部 alt 同步; `images/banner.svg` 加进 npm 包 `files`, npm 页面的 banner 随包走。

## [0.3.1] - 2026-12-26

### Changed
- **术语: 「管家」→「领主」(人 a519e283.222 / .226)** — 0.2.2 把「类」统一叫「管家」后, 「管家」同时指绑定项目目录的那一位和它在群 / 话题里当 host 的角色; 两层是同一个东西, 统一改叫「领主」: 全局管家 → 全局领主, 群管家 → 群领主, 管家名 → 领主名, 管家手闸 → 领主手闸, 管家公告 → 领主公告 等。「领地」只在定义处引入 (宪章领主分身身份行、`/help` 成员一节、README「领主与分派」): 领主 = 绑定一块领地 (项目目录) 的主人; 其余「工作区 / 项目目录」不换。范围: 宪章、MCP 工具描述、daemon 回包 / 系统行 / `[mirror]` 通知、onboarding 话术、`/help`、`shared/config.ts` describe、README / 技术说明 / 审批配置 / CLAUDE.md / 现行 docs。「分身」「克隆」「成员」「agent」不变。
  - **标识符不改** (`steward` / `classes` / `className`、`chatPolicy.*.steward`、`wrc.channel.steward.*`、文件名 `steward-*.ts` / `classes.ts`、工具名与参数名)。没有读侧按「管家」字面解析, 不需要新旧都认。测试 `tests/charter.test.ts` 新增各种渲染不含作术语的「管家」、领主章写出「领地」定义。

### Fixed
- **0.2.2「类→管家」误伤了几处量词 / 分类义的「类」** — 还原为「类」: `daemon/danger.ts`「脚本类入参」、`daemon/onboarding.ts`「(… 之类)」、`daemon/mirror-bridge.ts`「首条是人类行」、`docs/room/channel-monitor.md`「发言类工具」。

## [0.3.0] - 2026-12-26

### Added
- **同时接多个企业微信智能机器人: 命名企微账号 `transports.accounts.<名> = {kind:"wecom", botId, secret}`** — 复用飞书 / Slack 的命名账号抽象: id 前缀 `wecom@<名>:` (`wecom@b2:chat:…` / `wecom@b2:user:…`, 人 `wecom@b2:<userid>`), 注册键 `wecom#<名>`, 凭据可放 `secrets.json`。每个命名 bot 一条独立长连接 (`daemon/wecom-accounts.ts`); 收发文本 / markdown、审批卡与 5s 改卡 (点击句柄带 account, 只回原 bot)、占位气泡 (句柄带 account 落 `bubble-frames.json`, reload 后回原 bot)、媒体上传 / 下载都走自己的连接; 补丁栈 (footer / 空消息 gate / 分页 / 记账) 经 registry 出站中间件对命名实例同样生效。
  - **准入 / 审批按实例**: 准入 = 全局 ∪ 实例 `allowFrom`, 点卡名单 = 实例 `approvers` (没有才用全局, 全局裸 id 对不上命名实例, 要写带前缀的 id); 每实例一条暗号 `claim.phrases.wecom#<名>`, 认领人进该实例 `allowFrom` / `defaultChat` (全局 `defaultChat` 为空时同时写成首个认领人的私聊, 与飞书一致); 别的实例的暗号无效, 命名账号永不自动认领。botId 与默认 bot 或其它命名 bot 重复 (trim 后比较) 的账号整条拒绝。
  - **同群两 bot 先到先得**: 同一企微群里默认 bot 与命名 bot 共存时, 先接待的 bot 当主人, 后来者不落账、不唤醒、只给已准入的人提示一次; 主人实例被删 / 被摘 (stopped / failed / kicked) 时让出主人位, 当前 bot 照常接待并重新落主。同一个人私聊两个 bot = 两个 room。
  - **故障隔离**: 命名实例认证失败 / 重连耗尽 / 被踢只摘该实例 (不 `process.exit`、不 unhandled rejection), 被摘实例不再随切网重连、出站立即失败 (不等满 30s); 默认 bot 的 fatal 行为不变。
  - `corps init` 可「再加一个企业微信账号」(非交互 `--endpoint wecom --account <名>`); `/status.transports` 按实例报。
  - 默认企微 bot (`bot.botId/secret`) 的 room id / 人 id / 注册键 / 行为逐字不变, 无需迁移。文档: README「接入平台与多账号」、`docs/transports.md`「企业微信的第二个及更多 bot」、`docs/claim.md`、`config.example.jsonc`。测试 `tests/wecom-multi*.test.ts` (fake WSClient)。

### Fixed
- **带命名空间但没有实例认领的 room 不再退回默认企微 bot 发出** — `/message`、`/card`、`deliverToChat` 遇到 `wecom@old:…` / `feishu@gone:…` / 未配置的 `feishu:` `slack:` 等 room 直接 404「账号 X 未配置或未连接」; 原先会剥掉第一段前缀、发给默认 bot 里同名的人。`registry.of()` 对这类 room 也返回 undefined, 不兜底。
- **命名账号的「上一条回复」键读写不一致** — 命名飞书写 `oc_x`、读 `chat:oc_x`, 入站引用去重读不到; 现在带命名空间的 room 整串当键 (默认飞书 / Slack 同), 默认企微仍是裸 id, 两个 bot 的同名 userid 不再互相覆盖。

### Known limitations
- 命名企微回话非流式; 不支持频道 / topic 帖; 定时任务的预告 (announce) 直连默认 client, 目标是命名企微 / 飞书时预告被拒 (任务本身照常触发); 改 `transports` 要 `corps reload` (`config_set` 动不了)。
- **真机待验** (单测全是 fake WSClient, 第二个企微 bot 待人提供): 第二 bot 认证 / 重连 / 被踢; 真 SDK 帧形状与群里 @ 判定; 同一群在两个 bot 下 chatid 是否一致 (先到先得依赖它); 占位流收口; 5s 改卡; 媒体大文件; 暗号认领; `corps init` 交互流程。

## [0.2.2] - 2026-12-26

### Changed
- **回复头统一为 `🫡 名字：`, 不再按档位换 emoji (人 a519e283.182 / .194)** — 进 IM 的每一处 (回复头 / 链接头 / peer 轮头、卡片徽标、审批卡 Source 行 `🫡 .name`、`created` 回执、`/help` 说明、会话列表兜底、宪章「回复头自动带 …」) 都用 `shared/brand-ids.ts` 的 `BRAND_EMOJI` (全仓唯一写 🫡 的地方); 所有成员同一个。档位 emoji (`TIER_EMOJI` / `tierEmoji`) 只留给 rolepage (头像 / 图例 / role-render)。读侧 `SIGIL_SRC` 认 🫡 + 旧五档 🤴🧑‍✈️👮🤠👷 + 旧 🧙 (带不带 VS16), 旧 transcript / 账本行的发话人照常解析; 不认无前缀的 `名字：` 头 (从未发布, 认了会把人话「张三：…」误剥)。测试 `tests/tier-emoji.test.ts` 重写 (各档写侧都是 🫡、写读往返、旧 6 种头 + 🫡 头解析剥离、人话不被当头、源码扫描 🫡 只出现在 brand-ids.ts), `charter` / `strict-new-ack` / `message-format` / `message-footer` / `cut-room-chunks` / `transport-wecom` 期望值同步。
- **术语: 「类」/「管家类」→「管家」, 「类实例」→「分身」, 原「分身」(clone_wizard 复制已读上下文的新会话) →「克隆」(人 a519e283.171)** — 宪章 (出身行、名册行「管家 X」「克隆 …」、「## 本管家公告」、工具清单)、MCP 工具描述 (`clone_wizard` / `wizard_whoami` / `wizard_identity` / `wizard_roster` / `wizard_remember` / `onboard_bind`)、daemon 回包与系统行、`/help` / `/peers`、`.me` 改称「个人克隆」、`shared/config.ts` describe、README / 技术说明 / dev-guide / transports / room 契约等文档。传输层的「实例」(暗号实例键、命名账号实例) 是另一个概念, 不改。
  - **标识符不改** (`clone_wizard`、`classes` 参数、`classes.json`、`className` 等配置键与字段), 理由同 0.2.0。
  - 读侧新旧都认: 出身行 `BORN_LINE` 认「的克隆」与老宪章「的分身」, 定时任务「建 agent」意图认克隆 / 分身。测试 `tests/charter.test.ts` 新增 7 种渲染, 断言不含「类实例」与作术语的「类」、克隆出身行写「的克隆」。

### Fixed
- **daemon 重启时的自愈会把人 / 成员邀请、点名入座的外来管家分身踢出 room, 再把本 room 的分身补成 host** (飞书话题帖里 lisct-1 被换成 -8) — `daemon/steward-repair.ts` `foreignClassMembers` 原先不看成员是怎么进来的; 现在只把 daemon 自己落的座位 (`by` = daemon 且 `via` 为 invite / founder, 即旧 bind-existing 的写法) 当坏数据, 人 / 成员邀请、点名、批准、spawn 入座的一律保留, 也不为它补本 room 分身。测试 `tests/steward-instance.test.ts` ④b (四种明确入座不踢不补不写) + 原坏数据场景仍被修。遗留: 已被踢掉的分身不会自动回来, 要人重新邀请。

## [0.2.1] - 2026-12-26

### Added
- **`corps init` 先选端点: 企业微信 / 飞书 / 微信 / Slack 多选, 一个 corps 接多个端点 (admin 原话「在 init 的时候要支持选择端点」)** — 已配置的端点标「已配置」、默认不动 (显式选「修改」才改); 飞书 / Slack 可循环「再加一个账号」= 命名账号 `transports.accounts.<名>` + `kind` (名字规则同 `ACCOUNT_RE`, 不能叫 `default`); 每个实例问带前缀的 `allowFrom` / `approvers` (缺前缀提示用 `/id` 取); 飞书 App ID 校验 `^cli_[0-9a-fA-F]{16}$`, Slack 校验 `xoxb-` / `xapp-` 前缀; 凭据进 `secrets.json`, 其余进 `config.jsonc`, 只经 `config-writer` (保留注释)。纯核心 `shared/init-plan.ts` + `tests/init-plan.test.ts` (多选 / 已配置跳过 / 命名账号 / 非法名与 App ID / 幂等重跑 / 按实例准入)。
  - **首次准入按实例暗号** (与 0.2.0 的 claim 机制一致): 名单里没人的实例各生成一条限时暗号、`POST /claim/start` 带 `transport` / `account` 武装, 打印「在 <端点 · 账号> 的单聊里发送: <暗号>」, 并发轮询各实例 `/claim/status`; 超时时只要有一个认领成功就继续, 没认领的单独告警并给补救 (daemon 生成在 `secrets.json` 的 `claim.phrases.<实例键>` / 手写 `allowFrom`)。名单有人但没审批卡去处的实例多提示一行。
  - **非交互** `corps init --endpoint wecom|feishu|slack|weixin [--app-id …] [--domain feishu|lark] [--account <名>] [--allow-from a,b] [--approvers a,b] [--overwrite]`: 每次一个端点, 只写配置 (不装 daemon / 不认领 / 不拉 pane), 写完提示 `corps reload`; 幂等, 不覆盖已有凭据除非 `--overwrite`。secret 只认环境变量 (`CORPS_WECOM_SECRET` / `CORPS_FEISHU_APP_SECRET` / `CORPS_SLACK_BOT_TOKEN` / `CORPS_SLACK_APP_TOKEN`, 旧前缀也读), 命令行传 `--secret` / `--app-secret` 等直接拒绝 (exit 2)。
- **`/status.transports` 与 `corps status` 按端点报连接** — 键 = 注册键 (含命名账号 `feishu#sales`), 每项 `{kind, account, configured, up}`; 没配的企微 / 微信标 `configured:false` (不算故障); `wsConnected` 保留。`corps status` 把各端点「已连接 / 未连接 / 未配置」写 stderr, stdout 仍是纯 JSON。daemon 启动 10s 后记一行 `transports summary`。

### Changed
- **企业微信凭据可省: 只接飞书 / Slack 也能起 daemon** — `bot.botId` / `bot.secret` 缺省空; 为空时 `daemon/ws.ts` 进 dormant (不建长连接、`ready` 立即成立、phase `unconfigured`, 出站失败由原有 try/catch 吞), 原先会校验失败 / 认证失败 `process.exit`。填了凭据的行为不变。测试 `tests/ws-dormant.test.ts`。
- **重跑 `corps init` 不再清掉已认领的人** — 原先每次写 `defaultChat: ""` 与 `wrc.allowFrom: []`; 现在只在缺省时初始化, 所有端点都已有人时跳过认领与拉 pane。就绪判据从「企微 `wsConnected`」改成「任一已配置端点 up」(老 daemon 无 `transports` 时退回 `wsConnected`)。
- 文档: README 快速开始改「先选端点」、非交互参数 / 环境变量表、放行人两条路; `docs/transports.md`、`config.example.jsonc` (`bot` 块可整段省略)、CLAUDE.md 同步。
- 遗留: 交互流程 (inquirer) 无自动化测试, 只测了纯核心与非交互; 企微仍只支持一个 bot (多企微 bot 见后续版本); 微信不能单独使用 (`/wx bind` 要在已能说话的端点里发); 真飞书 / Slack 连接未联网验证。

## [0.2.0] - 2026-12-26

### Changed
- **BREAKING — 首次授权按接入层各用一条一次性暗号, 不再「谁先来谁拿准入」(admin 1009「按推荐」, 对应 948)** — 复用 `daemon/claim.ts`, 但按 transport 实例分: 实例键 `wecom` / `weixin` / `feishu` / `slack` / 命名账号 `feishu#sales`; 配置键 `claim.phrases.<实例键>` (≥ 8 字符, 整节 gate hidden), 没配且该实例名单为空时首次启动随机生成 (128 bit) 并**只写进 `secrets.json` (0600)** + 启动日志提示一次, 不进主配置。精确匹配; 该实例单聊里第一个发出暗号的人写进**该实例**自己的 allowFrom (企微 / 微信 = 全局 `wrc.allowFrom`; 飞书 / Slack = `transports.<kind>.allowFrom`; 命名账号 = `transports.accounts.<名>.allowFrom`, 值带 `feishu@sales:` 前缀, 不破坏 `NS_RE`) 并成为该实例 `defaultChat` (新增 `transports.*.defaultChat`, `approverDestOf` 在 approvers 之后、全局 defaultChat 之前用它); 暗号一次性, 用后摘要落 `<stateDir>/claim-state.json`, 重启不复活, 换新暗号即重新武装。
  - **行为变化 (BREAKING)**: ① 全空名单时「第一个单聊的人自动成管理员」默认**关** (`claim.autoFirstDm`, 想要旧行为显式开; 命名账号无论如何不自动认领); ② 暗号只在**单聊**里认 (原先群里发也认, principal 是整个群); ③ 暗号按实例隔离 (原先任何接入层的人都能用掉 `corps init` 的那条); ④ `corps init` 的暗号每次现生成 (原先是写死在代码里的公开字符串); ⑤ `GET /claim/status` 不再回 `phrase`, 新增 `armedInstances`; `POST /claim/start` / `POST /claim/reset` 可带 `transport` / `account` (缺省 = 企微, 老调用形状不变)。
  - 名单非空时: 配置里的暗号默认失效 (`claim.allowWhenNonEmpty` 显式开才可用, 仍一次性); 运行时暗号 (`corps init`, 限时, 要口令) 不受此限。
  - 认领先落盘后改内存, 写盘失败 = 不放人且暗号可再试; 并发两人发同一暗号只有一个拿到。
  - 文档: 新 `docs/claim.md` (规则 / 写入表 / 暗号来源 / 非空名单 / 「谁能绕过暗号」审查表); README 快速开始、技术说明、CLAUDE.md、`config.example.jsonc` 同步。
  - 测试: `tests/claim-per-transport.test.ts` (新: 各实例独立暗号 · 一次性含重启 · 错暗号 / 跨实例 / 群里不放行 · 命名账号前缀 · 非空名单默认失效 / 显式开启 · 运行时暗号限时 · 写盘失败回滚 · 启动生成只进 secrets · 真 inbound 路由 + fake 飞书 / Slack 端到端: 未授权者不被自动认领); `claim-autoclaim` · `account-ns` · `multi-account-*` · `transport-registry-accounts` 回归全绿。
  - 遗留: 自配的短暗号没有错误次数限制 (用长随机串); 微信与企微共用全局老名单, 企微有人后微信暗号按「非空」处理, 微信不自动生成暗号; 非企微实例的「未授权」提示仍写「加入 wrc.allowFrom」(没指到实例名单); 实例 `defaultChat` 目前只被审批卡去向读, 其它出站默认去向仍读全局 `defaultChat`。
- **面向人与模型的文案: 「wizard」改称「成员」, 泛指 / 撞义处用「agent」; 新文案不再出现旧品牌 wezard** — 宪章 (`renderCharter` 全章节、lead / host / ultra 章)、MCP 工具描述与参数说明、`said` 人话、daemon 回包 / 系统行 / `[mirror]` 通知 / 命令帮助、`shared/config.ts` 的 describe、`corps` CLI 输出、rolepage 前端 (图例 / 统计面板 / 日程 chip / 空态)、README / 技术说明 / 审批配置与仍在用的 docs。
  - **标识符不改**: 工具名 (`spawn_wizard` / `wizard_roster` …)、路由、配置键 (`wrc.mirror.wizardsFile`)、状态文件 `wizards.json`、`kind:"wizard"`、空名兜底 `wizard-N`。理由: 工具名在 ≥8 处按名匹配 (工具面、提示、读历史 transcript、allowRules、统计、管家手刹、plan 形态), 用户自己的 approval allowRules 与 Claude Code permissions 按旧名写, 改名会让 deny / ask 静默失配 (= 放权回退), 运行中会话上下文里也是旧名。日后要改的前置: tools/call 隐藏别名表、统一的工具名归一函数、规则新旧双认。
  - 读侧新旧都认: 出生名册章名 (`VOLATILE_SECTIONS`)、出身行 (`shared/world.ts` `BORN_LINE`)、定时任务「建 agent」意图正则、`mcp/output.ts` 的「没有哪个已有成员」—— 存量 `charters/*.md` 与旧 transcript 照常解析。
  - 测试: `tests/charter.test.ts` 新增 7 种宪章渲染 (普通 / 子成员 / 分身 / host+lead+ultra / perceptron / 学徒 / lead 打法), 断言除标识符引用外不含 wizard / wezard。

### Added
- **用户文档「接入平台与多账号」** — README 新一节 + 新 `docs/transports.md`: 企微 / 飞书 / Slack / 微信各自怎么接、各能接几个; `secrets.json` 深合并; 命名账号 `transports.accounts.<名>` (名字规则、不能叫 `default`、`kind`、`feishu@sales:` 前缀); 准入 / 审批人按账号各写各的; `chatPolicy` 键带前缀; 改 `transports` 要 `corps reload`; 同群先到先得; 飞书自建应用清单 (长连接、机器人能力、`im.message.receive_v1`、`card.action.trigger`, 权限名以开放平台提示为准) 与 Slack 清单 (来自设计稿, 未联网核对); 已知限制 (无会话的审批卡发全局 `approvers[0]` / `defaultChat`、换群主人要人工处理账本、企微多 bot 未实现、微信多号靠多次 `/wx bind`)。`config.example.jsonc` 补 `weixin` 块与 `transports` / `accounts` / secrets 注释示例 (经 `parseConfigText` 校验)。

### Fixed
- **飞书话题群里发「@corps bind workspace to …」后, 引导在话题里回「[mirror] ⚠ 这场会话的记录已丢失 … 需要发 /new」** — 根因两层: ① `~/.wezard` 是指向 `~/.agentteam` 的软链, 引导 pane 的 cwd 写成 `~/.wezard/workspace`; Claude Code 按 realpath 起项目目录, spawn 却按字面路径预测 transcript (`-home-ubuntu--wezard-workspace`, 永不存在), 3s 漂移跟随拿 tmux 报的真实 cwd 一比误判成「进了 worktree」, 认领了目录里一份无关的旧会话 (0fd255c9, 25h 前), pane cap 随即按那份旧文件的 mtime 判「闲置 25h」, 把刚起、还没写过 transcript 的引导 pane 收了; ② 引导化身绑定因此留成「pane 没了 + transcript 没了」, 通用 fail-visible 分支让人去发 `/new`。现在: `spawnProjectDir` (`shared/cli-backends.ts`) 按 realpath 预测写路径, `spawn-tmux` 两处 (正常 spawn / 备用池) 走它; 读侧 `encodeProjectDir` 仍按字面 (project-links 靠它算别名目录名); 一次性的新群引导化身丢会话时 `releaseLostGuide` 直接放掉绑定、不发提示, `guideGate` 见无绑定起新引导 (其余化身仍保留绑定 + 提示, 换不换会话只由人说了算)。测试: 新 `tests/project-dir-symlink.test.ts`, `mirror-restore-identity` 源码钉更新。
- **飞书话题群里「处理中」占位卡刚出就被撤回 (飞书显示 recalled a message)** — 交给 monitor 的人话行判决前本身不开 duty, `rowOpen` 把「duty 为空」读成已了结, sweep 立刻以 `settled` 撤卡。抽出纯函数 `rowOpenIn`: 未判的 monitor 行算挂着, 判不回应 / 没人判由卡自己的 `expires` 兜底 (`daemon/bubble-table.ts`)。
- **成员用 `chat_say` (不带 `re`) 答复人话时占位气泡盖不上, 「处理中」/ 企微「…」挂到 duty 关账或 hardTimer** — `shared/room.ts` `coversBubble` 按账本序重放: 没人 `re` 时, 成员带正文的 say 盖它此刻持有未关 duty 的、最近一条还没盖过的带气泡人话行 (非持有者 / 无正文 / 已盖过 / 关账后的 say 不盖); 只重放未过期气泡, duty 按候选气泡建索引, 长 room 里每条镜像行的开销不随历史增长。帖子 / 频道 room 仍不盖。测试: `tests/room-duty.test.ts` 新增 10 个场景, `tests/bubble-table.test.ts`。

## [0.1.2] - 2026-12-26

### Fixed
- **飞书点了确认 / 审批 / 提问卡后 UI 不刷新, 人以为没点上又点一次 (admin 点确认卡 1e7e5e26: 第一次点击 3ms 内 `confirm event resolved ok:true`, 4s 后重复点 → ok:false)** — 根因: `card.action.trigger` 的长连接处理器一直 `return undefined` (`sdk.ts`), 回调响应是空的, 卡只靠事后 `PATCH /im/v1/messages/:id` 改; 飞书官方要求卡片交互回调在 **3 秒内**的响应体 `{toast?, card?:{type:"raw", data}}` 里直接带新卡 (https://open.feishu.cn/document/feishu-cards/card-callback-communication), SDK 长连接下会把处理器返回值 base64 回给飞书 (`node-sdk lib/index.js handleEventData`), 客户端拿不到响应里的卡就只能等异步 PATCH 推送。现在: ① 点击事件开一个「回调响应槽」(`transport.ts` `clickSlots`, 按事件 id), 各处理器对这次点击的**第一次 `updateCard`** 把那张卡 (2.0 raw, 与 PATCH 同一份 `renderLarkCard`) 直接作回调响应返回, 之后同一点击的 `updateCard` 与 PATCH 兜底照旧 (先回响应再 PATCH, 官方说并行 / 抢先的异步更新会被回调响应盖回去); ② 处理器全收口没人改卡 (展开完整命令等) 立刻回空响应, 不拖; 处理器慢 > 2s 也先回空 (飞书 3s 超时留 1s 余量), 卡靠 PATCH 追上; ③ `InboundSink.action` 可返回 promise (= 各处理器收口), `daemon/index.ts` `onCardAction` 返回三路 `Promise.all`, 企微 / 微信 / Slack 忽略返回值, 行为不变; ④ 新计时日志 `feishu card click: callback response` (`respondMs`, `response: card|idle|timeout`) 与 `feishu card click: patch done` (`patchMs`, `offeredToCallback`); ⑤ 点击 handle 带 `clickId` (事件 id)。审批卡 / askq / 计划 / 确认 / picker (codex hook 审查) 都经同一个 `updateCard`, 一并覆盖。「处理中」占位卡 (`markdownCardJson`) 本就带 `config.update_multi:true`, PATCH 前提已满足, 无需改。
  - 取舍 / 遗留: 回调响应拿到的卡与 PATCH 是同一张, 飞书若拒收响应 (200672/200673) 仍靠 PATCH; 真机未验证 (本机无法点飞书卡) —— 见交付说明的检查点清单。
  - 测试: `tests/feishu-card-response.test.ts` (新: 回调响应取第一张卡 / PATCH 在响应后兜底 / 没人改卡立刻空响应 / 无 promise 的 sink 2s 上限 / 慢处理器 / 重复事件 / 计时日志 / 端到端 registry + 真 approval 处理器 + requestConfirm); `tests/transport-feishu.test.ts` handle 断言带 clickId。

## [0.1.1] - 2026-12-26

### Added
- **飞书 / 企微单聊 (DM) 绑管家类: 名册暴露类名 + 列类入口 + 宪章覆盖单聊 (admin a519e283, UmaPrice0 查实)** — 单聊设计上不走引导 (`needsOnboarding` 要 `isGroupBase`), 人在单聊里说「绑定 xx 项目 / 身份」只能靠全局管家自己写 `config_set chatPolicy.<单聊全 id>.steward = 类名`, 但它既查不到类名也没被告知单聊同样能绑。① `wizard_roster` 名册行新增「类 X」(`RosterRow.className`, 身份在类表里就有; whoami 也带) —— 宪章里一直写的「类名查 wizard_roster」此前根本查不到; ② `wizard_roster({classes:true})` = 管家类目录 (类名 · 工作区 · 简述 · 已有实例, 复用 `guideCandidatesOf`, `renderClassCatalog`), MCP 工具参数与 `POST /wizard/roster` 同步; ③ 宪章的 config_set 一行改成同时覆盖单聊: 单聊 (`user:` base, 不走引导) 同样写 `chatPolicy.<单聊全 id>.steward = 类名`、目录上已有管家类时**不要 `set_workspace`** 改绑类、解绑 = 删这一项; ④ `config_set` 写 `chatPolicy.*.steward` / `wrc.channel.steward.*` 时校验值是已知类名或身份 / 实例名 (`stewardBindingError`), 写错一个字符不再静默变成「绑了但没生效」, 拒绝信息带现有管家类候选 (空串 / unset 照放行)。
  - 测试: `tests/dm-steward.test.ts` (roster 类名 / 列类入口 / 宪章 / 校验 / 绑定换座 / 解绑回落 / 群·话题不动)。
- **多账号接入层 (阶段 1): 同一平台多个 bot (飞书 / Slack 命名账号) + 多平台并存, 共享同一个 corps 团队 (admin 7aeb85fc.979)** — 单 config、一个 daemon: 新增 `transports.accounts.<名>: {kind: "feishu"|"slack", ...凭据, approvers?, allowFrom?}` (账号名 `^[a-z][a-z0-9_-]{0,19}$`, 不能叫 `default`; 凭据照旧可放 secrets.json, 按名深合并); 老形状 `bot` / `transports.feishu|slack` 原样 = 默认实例, **默认实例的 room id / 人 id / 注册键与改前一字不变, 无数据迁移**。命名账号的 id 带 `feishu@sales:` 前缀 (room `feishu@sales:chat:oc_x`、人 `feishu@sales:ou_x`), registry 键 `feishu#sales`; 前缀的读写收口在 `shared/account-ns.ts`, `Transport.account` / `HumanLine.account` / `CardAction.account` / `ReplyHandle.account` 贯穿入站 → 句柄 → 改卡 / 回话。准入 `allowFrom` = 全局 ∪ 实例 (`shared/instance-policy.ts`), 点击名单按点击所在实例取 `approvers` (没写回落全局); 老全局名单里的 `feishu:ou_x` 不放行 `feishu@sales:ou_x`。同一个群被两个 bot 加入 (飞书 chat_id 是租户级): **先到先得, 主人固定** (账本里最早 bound room 的账号, 加进程内同步占位防首句并发), 另一账号的人话不落账不唤醒, 并在该群提示一次; 命名账号的人话永不自动认领 (`shouldAutoClaim`), 默认实例判空时把所有实例名单也算进去。设计 `docs/evolve/multi-account-transport.md`, WeCom 多 bot (阶段 2, 约 6.5–7.5 执行者-天) 分解见 `docs/evolve/multi-account-wecom-phase2.md`。
  - 已知限制: 换群主人目前需人工处理账本; 没有会话的审批请求按全局 `approvers[0]` / `defaultChat` 发卡 (实例 `approvers` 只管点击名单); 首句并发的占位是进程内的, 重启后以账本为准。显式写出的 `feishu@default:` 不再是合法前缀 (`NS_RE` 拒); `principalOf` 对带账号的 id 原样当规范形。
  - 测试: `tests/account-ns` · `multi-account-policy` · `multi-account-integration` (3 个 fake 飞书账号 + fake Slack 经真 registry / 真 inbound / 真账本) · `transport-registry-accounts` · `transport-{feishu,slack}-account` · `claim-autoclaim`。
- **飞书话题群按企微频道的模型走 (admin 7aeb85fc.954 第一问: 飞书 chat 与 topic 两类群在 agentteam 里是「同一个概念」)** — 「容器 + 每个话题一个 room」收成传输无关的一条规则, 差异只在适配器与 `shared/topic-room.ts` / `room-kind.ts` 一处。① **id 不改**: 话题 room 仍是 `feishu:thread:<chat_id>/<根消息 id>` (不复用 `topic:` —— `transportOfRoomId` 会把它判给企微适配器); 新增命名空间感知 helper `parseForeignThreadId` / `parseThreadRoomId` / `channelBaseOf` / `topicOfChannelBase` / `foreignThreadRoomId` (`parseTopicRoomId` / `isTopicRoomId` 一字未动, 出站规划 `planOutbound` 靠它把企微帖子与飞书话题分开: 飞书话题仍 `via:"group"` → `registry.send` 回评根话题)。**容器的「频道键」= 容器自己的 room id** (`feishu:chat:<chat_id>`), 与企微的 `chat:<topic_id>` 同一角色: `wrc.channel.steward.<频道键>` 绑管家、引导 / 开新话题的虚地址、rolepage 频道框都用它; 全仓 11 处 `"chat:" + topic` 收进 `channelBaseOf`。② **管家按容器绑定**: `channelOf` 认外传输话题 room → 容器键, 于是 `appointedChannelSteward` / `stewardIdentityOf` / `repairStewardInstances` / 绑定落定补座 (`topicRoomsOf` 新增 `threadRefOf` 口径) / `ensureBoundRoom` 的 founder 不改一行就对飞书话题群生效 (一个话题群一个管家类, 每个话题 room 一个实例); 没绑 = 现状不变。③ **适配器**: 事件 `chat_type=topic_group` 的消息一律是话题消息 (没 `thread_id` 的第一条 = 新话题, 根是它自己); 新 `api.chatInfo` (`GET /im/v1/chats/:id`) 判话题类群 (`chat_mode=topic`, 或 `chat_mode=group` 且 `group_message_type=thread`), 带缓存; 契约新增可选 `Transport.isContainer(room)`。④ **`chat_say` 到容器 id 开新话题**: `/room/say` 认已绑 / `isContainer` 的飞书群 → 新 `registry.createThread` (与 `send` 同一套出站中间件, 按话题口径署名) → `channelNewPost(roomOf)` 先发后记, 开 `feishu:thread:<chat>/<root>` room (硬门同企微: 须是该容器 host 类 / 其话题 room 成员)。⑤ **话题历史改 `container_id_type=thread`**: 适配器 `history` 认话题 room id (thread_id 先从事件里记, 没见过的 `GET /im/v1/messages/:id` 查一次; 根消息不属于话题才退成按群拉), `read_channel({topic})` 的 `topic` 现在也收飞书容器 id / 话题 room id, 唤醒头的 `topic=` 对飞书话题 room 也带。⑥ **准入**: 话题 room 的 `allowFrom` 额外认容器群 (`feishu:chat:<C>`) —— 群放行后群里的话题不必逐个放行 (此前飞书话题里只有发言人在名单里才过); `/id` 一并列出所属群。
  - 遗留 (本次不做): 飞书容器没有新群引导 (`needsOnboarding` 只认 `chat:`), 绑管家用 `config_set wrc.channel.steward.<feishu:chat:…>`; 话题自动短名 (`maybeTriggerPostName`) 仍只对企微帖子; 飞书 `.me` 在话题里被点名回不了原话题 (落普通回落)。真机没测 (本机无飞书应用), `GET /im/v1/chats/:id` / `container_id_type=thread` 的字段形状照官方文档, 未联网验证。
  - 测试: `tests/feishu-topic-container.test.ts` (新: helper / 按容器绑管家 / 开新话题 + registry.createThread / 出站规划不被带偏 / 准入 / room-kind); `tests/transport-feishu.test.ts` 追加 (topic_group 入站、话题历史走 thread、isContainer 缓存与 createThread); 假 client 加 `chatInfo` / `threadOf` / `listCalls`。

### Fixed
- **改名后升级用户的老 pane 被孤儿清扫 / 僵尸回收 / reveal 当成「别人的」 (admin 切换 cutover 前验证, .AliceUnderwood0)** — `wrc.tmuxPrefix` 的缺省值随品牌改成了 `corps`, 而升级用户的 pane 都住在 tmux session `wezard` / `agentteam` 里; `mirror-bridge` 的 reapUnborn / 孤儿清扫 (`session === tmuxPrefix`) 与 `zombie-panes` 的 `mainSession` 判据于是再也看不见它们, 新 wizard 另开一个 `corps` session。现在 `tmuxPrefix` 在 schema 里不再带 `.default` (zod 的 default 一落地就分不出「没写」与「显式写成缺省值」), 由新的 `shared/tmux-session.ts` 统一: **没写** → 写 (新建主 / `-warm` / `-usage` session) 用现行名 (`BRAND`), 认 (这块 pane 是不是我们的) 现行名 + 旧代名 (`BRANDS`, 来自 `shared/brand-ids.ts`); **显式写了** → 写与认都是它, 精确匹配 (本机 cutover 钉 `tmuxPrefix: "wezard"` 仍只认 `wezard`)。改动点: `mirror-bridge` 两处清扫 + reveal 兜底名、`zombie-panes` (`mainSession` → `mainSessions`)、`spawn-tmux` / `quota` 的写名。pane 总数闸 (`hardMaxPanes`) 数的是 `list-panes -a` 全机 pane, 本来就不看 session 名, 无需改。
  - 同批: `package.json` `files` 补 `dist/cli/hook-mode.js` (+ .map) —— `cli/corps.sh` 的 hook 模式命令要用它, 漏了 npm 包里就没有; `cli/corps.sh` 头部注释被机械改名成「`$CORPS_HOME → $CORPS_HOME → $CORPS_HOME`」, 恢复成三代 (`$CORPS_HOME → $AGENTTEAM_HOME → $WEZARD_HOME`)。
  - 遗留: 旧名的 `<旧名>-warm` / `-usage` session (升级前遗留) 不在主 session 判据内, 没人认领也没人回收; 缺省配置下新 wizard 仍建在现行名 session, 所以老 pane 与新 pane 会分住两个 session (清扫 / 回收两边都看得见)。
  - 测试: `tests/tmux-session.test.ts` (新: 缺省写现行名·认现行+旧代名·不认别人的与 `-warm`; 显式精确匹配含显式钉旧名; schema 分得清没写与显式写; zombie-panes 按 mainSessions 判); `tests/zombie-panes.test.ts` / `tests/fresh-session-rebind.test.ts` 跟着改了注入形状。
- **新群引导没给名字: 新管家类名取目录名 (admin a519e283, FrankBrown0-1 的由来)** — `applyOnboarding` 新建类时 `want || store.nextName()` 改成 `want || autoClassName(store, workspace)` (`daemon/onboarding.ts`): `basename(workspace)` 经 `pickName(…, 已占名字, 类名字空间)` 去重 / 规整, 再过 `validClassName`; 空 (根目录) / 过长 / 去重退到 `x-2` 这种形如实例名 / 它的 `-1` 实例名已被占 → 退回 `nextName()` 自动中性名。人给了 `name` 照旧。已有的自动名 (如 FrankBrown0) 不自动改名。`channel-rebind` 的频道换绑自动名 (`rebindChannel`) 仍走 `nextName()`, 未动。
  - 测试: `tests/onboarding.test.ts` (改: 只给目录的新管家取目录名; 新增 `autoClassName` 各分支 + `applyOnboarding` 端到端)。
- **飞书单聊绑定管家类后接待不换人 (admin a519e283)** — 根因: 单聊是 bound room, 未点名的人话唤醒 room 的 host (`shared/room.ts` `wakeTargets`), host = 最早入座的 wizard 成员, 仍是全局管家 `workspace`; `chatPolicy.<单聊>.steward` 写入后只有 `stewardRoute` 算出了新类的接待人, 而它不在 room 里, `bareDefersToHost` (`daemon/index.ts` dispatch) 又把裸话「交给现任 host」, 于是新实例 `.corps-3` 开出来了、话还是 workspace 接。话题群阶段 A 的 `reseatChannelHosts` 只认 `wrc.channel.steward`, 单聊没有对应的换座。修: ① 新 `reseatDmHost` (`daemon/channel-rebind.ts`), `/config/set` 落盘后对 `chatPolicy.<单聊 base>.steward` (及整条 `chatPolicy.<单聊>` 被删) 补座位: host 换成「此刻接待身份」在本单聊的实例 (绑 = 类的化身, 没有就领号新开, 有就复用; 解绑 = 回落全局管家, `dmReceptionIdentity` = stewardRoute ①②③ 折成身份); 旧管家不离开 room, 游标 / 账 / transcript / 历史都不动, 解绑后再绑复用同一个实例; ② `JoinOp` 新增可选 `reseat: true` —— 已在座成员也改序号 (老语义「重复 join 保留原序号」不变; 只改序号, `seen` 游标不重置, 所以被让位的 wizard 不会被重投已读的行), 解绑时全局管家要挪回最前靠它; ③ 群 / 话题群 / 频道表路径一律不走这里 (`isDmBase` 只认 `user:` / `feishu:user:` / 命名账号), 现有行为不变。热生效, 不需要 reload 才对新写入生效 (但这次改动本身要 reload 守护进程才加载)。
  - 测试: `tests/dm-steward.test.ts` (含复现: 不换座位时人话仍唤醒旧 host; 换座后下一条人话唤醒新实例、旧管家游标 / 序号不变、幂等、解绑回落、再绑复用同实例、群 room 座位一个字节不动、`bareDefersToHost` 不再旁路)。
- **状态目录迁到 `~/.corps` 后, 放在里面的旧 workspace `--resume` 找不到转录 (.TessOwen0 推断; 本机 338 条绑定里 68 条受影响, 0.1.0 升级用户同样)** — Claude Code / codebuddy 把 cwd 的**真实路径**编成转录目录名 (`shared/cli-backends.ts` `encodeClaude`: `/` 与 `.` → `-`; `encodeCodebuddy` 另去前导 `/`), `migrateHome` 把真目录 `~/.agentteam` 改名后, `/home/u/.agentteam/workspace` 的真实路径成了 `/home/u/.corps/workspace`, 去 `-home-u--corps-workspace` 找, 旧转录却在 `-home-u--agentteam-workspace`。现在 daemon **每次启动** (cli/corps.sh 可能先迁过) 在各后端 (claude / claude-internal / codebuddy; codex 的转录不按 cwd 分目录) 的 projects 根里, 为每个以 encode(旧 home 真路径) 开头的目录补一条 encode(新 home 真路径) 同名的相对软链指向它; 已存在的名字 (软链 / 真目录) 一律不碰, 链不上的汇总成一行 warn、不挡启动; 只在「旧名是指向 `~/.corps` 的软链」时才动。纯规划 (`planProjectLinks`) 与 IO (`LinkFs` 注入) 分开, 在新文件 `shared/project-links.ts`。同时把 mirror 三处「pane cwd 编出的目录 vs 绑定 jsonl 所在目录」的字符串比较换成 `sameProjectDir` (相等或 realpath 相等) —— 否则同一份转录有了两个名字后, 每个受影响的 pane 都会被当成「漂移」(漂移跟随 / 迁移监视每 3 秒判一次)。
  - 遗留: 迁移**之前**用户已在新路径下跑过 CLI、新名是真目录的 workspace 不会被覆盖 (旧转录仍在旧目录, 需人手并); 绑定里存的 jsonlPath / cwd 仍是旧路径字符串, 经旧软链 (`~/.agentteam` → `~/.corps`) 照常可读, 没有按 realpath 比对会误判的其他地方 (见 spawn-tmux 的 warmKey / sameDir, 两边都先 realpath)。
  - 测试: `tests/project-links.test.ts` (新: 纯规划 / 假 fs: 首次建链·二次幂等·真目录不覆盖·无旧 home 不动·失败不抛 / 真 fs 临时目录端到端 / `sameProjectDir`)。
- **飞书人话真的挂上「处理中」占位卡 (admin 真机: 看不到处理中卡 / 进度 / 详情链接头; 8fcb0a2 的 A 档 `placeholder.open(h, md)` / `update` 一直没被调用)** — 根因: 人话现在一律先进 room 账本再由 wake pump 唤醒, 开轮走 mirror 的「CLI-side, no bubble」; 企微的占位在入站落行时由 `bubbleFrames` + `coverBubble` 挂 / 收, 飞书没有对应路径, 而飞书 / Slack 的 open 会落一条真消息、无人持句柄就收不了口, 所以 `typingOn` 一律不开。现在: 传输声明 `caps.placeholder.hold` (只飞书; Slack 的 close 只改字不撤回, 暂不声明) → 人话**落行成功后**开卡 (首帧 = `.name` 的 rolepage 链接头 + 「⏳ 处理中…」), 句柄连同 room / 人话行 id / 到期 (`windowMs` 30 分钟) 记进持久化表; 第一条 `re` 这行人话的 reply 走 `coverBubble` 把卡整卡 PATCH 成正文 (经出站中间件补页脚 / 分页, 成功就不另发, 与企微一致)。**防孤儿**: 到期没人 cover / 这行人话的 duty 关了却没有 re 它的 reply (`chat_say` 答的) / reload 后表里的过期项 → `placeholder.close` 撤回卡并清表, 搭既有 `onClosed` 与 room-watchdog 的一拍, 不新开定时器; cover 被拒也撤卡再走普通发送。诊断日志: 开 / 盖 / 撤的成功 (info) 与失败 (warn, 带 room / msgid / row, 不带 token); 飞书适配器的 open / update / cover / close 被拒不再静默。企微 frame 项与微信 typing 行为不变。
  - 实现: 新 `daemon/bubble-table.ts` (表 + 时机, 依赖全注入) 取代 `index.ts` 里的 `bubbleFrames` / `coverBubble` 本体 (企微 frame 项同一张 `bubble-frames.json`, 落盘形状不变; 句柄项 gc 不丢, 由 sweep 撤完才清); `registry.coverPlaceholder(room, handle, msg)` 走出站中间件后盖卡。
  - 遗留: 进度刷新 (轮里工具调用 → `placeholder.update`) 未做 —— 要把 mirror 的轮与人话行 / 句柄接起来, 动轮模型; 卡上也还没有「本轮」详情链接 (开卡时轮还不存在), 只有 wizard 的 rolepage 链接头。
  - 测试: `tests/bubble-table.test.ts` (新)。
- **飞书话题群走新群引导 (admin a519e283.80, 阶段 B)** — 话题群每条话的 base 是 `feishu:thread:<C>/<R>`, `needsOnboarding` / `guideGate` 都只认群键, 所以未绑的话题群永远进不了引导, 一律落给全局管家, 管家又没有绑定路径。现在 `guideGate` 对飞书 / Slack 话题照企微频道那套: 引导状态键 = 容器键 `feishu:chat:<C>`, 引导化身住人说话的那个话题 room (一个容器一条引导, 可同住多个话题 room); 要引导时先 `learnChannel` 把容器认成频道, `bindSteward` 才落频道表。容器已绑 (频道表 / chatPolicy) → `needsOnboarding` 为 false, 新话题短路不进引导。`/onboarding/bind` 找座位的 `postRefOf` 换成认外传输的 `threadRefOf`; `settleBoundChannel` 改用 `reseatChannelHosts` 并先于引导交接执行, 引导上线前就由全局管家 founder 的话题 room 也能把 host 换给新管家。
  - 测试: `tests/feishu-thread-guide.test.ts` (由 `feishu-thread-no-guide` 改名并反转断言: 未绑容器的话题进引导 (键=容器, room=话题) / 同容器第二个话题共用一条引导 / `/help` 照答 / 绑定后新话题短路 / chatPolicy 已绑容器短路 / 别的未绑容器仍引导 / 顶层群消息照旧 / 点名不拦)。
  - 遗留: chatPolicy 绑定的容器里, 话题 (thread) 的接待读不到容器的 chatPolicy 绑定 (只认频道表), 与本次无关、未动。
- **飞书话题群「bind 身份为 X」没有路径 (admin a519e283.80, 阶段 A)** — 话题群的话 base 是 `feishu:thread:<C>/<R>`, `chatPolicy.<话题键>` 被 `chatBaseOf` 拒、容器键又读不到; 真正生效的是频道表 `wrc.channel.steward.<容器键>`, 却没有入口。① `pinChatKeys` 把 `chatPolicy.<话题 room 键 | 有话题 room 的容器键>.steward` 改写到频道表 (`daemon/config-api.ts`); ② `/config/set` 落盘后对频道表路径补座位 (`reseatChannelHosts`, 抽自 `rebindChannel` 的「坐最前」逻辑): 该容器每个话题 room 的 host 立刻换成新绑类在本 room 的实例, 旧 host 不离开; ③ 全局管家宪章的 config_set 一行补上「人要绑管家类就写 chatPolicy.<本 room 全 id>.steward」。纯 `appendLast` 的 `seatChannelRoom` 换不了 host (founder ord 1 仍最小), 所以不复用它。
  - 测试: `tests/channel-steward-set.test.ts` (新: 键改写 / planSet 认冒号键 / 两个话题 room host 换成 lisct 实例 / 旧 host 在座 / 别的容器·普通群不动 / 幂等 / 解绑不动)。
- **飞书 / Slack 群: chatPolicy 键、新群引导、裸消息接待 (admin 飞书群消息 26)** — ① `chatBaseOf` 认可选的 `feishu:` / `slack:` 命名空间前缀, `config_set chatPolicy."feishu:chat:oc_…".steward` 不再被「认不出聊天」拒掉 (`config_get` 同路); 新增 `isGroupBase` (`shared/session-label.ts`) 作「这是个群」的唯一判据。② `needsOnboarding` / `sourceRouteHook` / `room/prune` 默认范围 / `bindableSource` / `isGroupChat` 及 rolepage 的群名回落改认 `isGroupBase`, 飞书 / Slack 新群走引导并绑管家 (引导话术经 `say` → registry 发出); 频道 / 帖子 / ghost-room / 微信 / 企微 chatid 前缀处仍只认 `chat:` (企微专有, 未改)。③ 裸消息 (没显式点名): 普通群 room 已有 live host 而 stewardRoute 的接待人不在 room 里 → 投 host, 不再把已退群的接待人自动 join 回来 (`daemon/bare-route.ts`; inbound 把 `named` 传给 dispatch, `sourceRoute(base, {bare})` 只对裸话生效); 点名 `.name` 仍自动入群, 接待人仍在 room 里时路径不变。
  - 测试: `tests/feishu-chatpolicy-key.test.ts`、`tests/feishu-onboard.test.ts` (新)。

### Changed
- **品牌 emoji 🧙 → 按 wizard 档位取的人物 emoji (admin 983 的 icon 件, e1b80546.2~.4)** — 回复头 `🧙 名字：` 改成 `<emoji> 名字：`, emoji 由 `WizardRecord.tier` 决定, 像军人按军阶戴不同的帽子: ultra 🤴 · hard 🧑‍✈️ · standard 👮 · light 🤠 · mini 👷; 档位未知 / 老记录 / 人 / 系统一律回落 standard 的 👮。wizard 作为角色名词的概念不变, 状态类 emoji (✅❌⏱⛔ 等) 不动。
  - **单一来源**: `shared/brand-ids.ts` 的 `TIER_EMOJI` / `tierEmoji(tier?)` (写侧) 与 `SIGIL_SRC` (读侧正则片段, 全仓只此一处写这些 emoji 字面量); `shared/session-label.ts` 的 `tagHead` 经 `TagLinker.tierOf` (daemon 绑成 `wizardStore().get(t).tier`, 不新增存储字段) 取档位, 气泡头 / 卡片徽标 / created 确认 / 审批卡身份位 / charter 里「回复头自动带 …」那句都走它; 浏览器端 (`web/chat.js`) 经 `chat-render` 注入的 `WZ.tierEmoji` 取同一份表 (回落 / 默认头像 / 图例 / 页签), 不再写死 emoji。`WIZARD_MARK` / `MAGE_SRC` 删除。
  - **读侧新旧都认**: 回复头 / 链接头 / 点名 (`allNames` / `nameTokenRe`) / 提及链接 / `stripSigil` / 引用气泡反解 / 存量 charter 里的名字行 / `.me` 别名, 都认「五个新 emoji + 旧 🧙 (含更旧的 🧙‍♂️ man-mage 全序列)」; 🧑‍✈️ 是 ZWJ 序列 (🧑 + U+200D + ✈ + VS16), 按序列整体匹配 (VS16 可缺, 不会被拆成 🧑 + ✈)。旧账本 / transcript 里已落的 `🧙 名字：` 原样可读, 不改写。上一版草案的 🎖️ 🫡 💂 本分支没发布过, 不认。在没有 emoji 字体 / 老系统上 🧑‍✈️ 会退化成「🧑 + ✈」两个字形 (其余四个都是 Unicode ≤ 9 的单码点), 此时头仍能被解析。
  - **logo / banner / icon**: `images/logo.svg`、`images/banner.svg` 重画成「人物 + 军帽」(绿底白图, 深浅主题都清楚), 横幅字标 wezard → corps; `images/icon.png` 由 logo 用 chromium 渲染导出 (512×512 RGBA)。rolepage 静态页签 `👮 对话现场` + 同款 SVG favicon (进了具体 role 后仍是该 role 的头像)。
  - 测试: `tests/tier-emoji.test.ts` (新: 五档映射与回落 (含 `constructor` / `__proto__` 等原型链键)、`SIGIL_SRC` 带 / 不带 `u` 旗标的整体匹配、每个 emoji 的回复头 / 链接头 / 分片头 / peer / 点名 / 提及 / stripSigil / 旧 🧙 与 🧙‍♂️、不认 🎖️🫡💂、写读往返 (含 🧑‍✈️)、浏览器端 `WZ.tierEmoji` 与 shared 逐档一致、页签 / favicon); 原来断言写侧 🧙 的测试 (message-format / message-footer / cut-room-chunks / strict-new-ack / transport-* / slash-replies / room-graph.dom) 改按新口径, 作为旧输入的 (旧头解析、旧 transcript fixture、`.me` 旧记号) 保留。
- **BREAKING · 全线改名 agentteam (更老 wezard) → corps / corps-cli (admin 983)** — 现行名只有一份: npm 包 `corps-cli`; 命令 `corps-cli` / `corps` (→ `cli/corps.sh`), `corps-daemon` / `corps-mcp` / `corps-init` / `corps-svr`; **旧 `agentteam*` / `wezard*` bin 全部移除**。读侧认三代 (corps → agentteam → wezard), 写侧只写 corps (不再双写), 这些「有序名单」只在两处: `shared/home.ts` (目录 + 环境变量前缀: `envOf` / `envNames` / `envFor` / `envPair` / `migrateHome`) 与 `shared/brand-ids.ts` (`BRANDS` → MCP server 名 / 工具拼写 / reminder 属性 / 系统作者与 `[corps]` 系统行头 / pane 标记 / 请求头 / skill 命名空间 / 自家 CLI 名; `isOurMcpTool`、`canonServer`、`kindOf`、`isSystemAuthor`、`systemHeadRe`、`PANE_MARK_FORMAT`、`headerFrom`、`skillIsOurs`、`isSelfCliCommand`…); shell 侧同一份规则在 `scripts/home-lib.sh` (`cli/corps.sh` 与 `scripts/install.sh` source 它, hooks 内联同一回落)。
  - **BREAKING 清单 (写侧新名)**: ① 状态目录 `~/.corps` (config.jsonc / secrets.json / wizards.json / state/rooms / classes.json / tasks / memory 全在其下, 路径只经 `shared/home.ts` 派生; `config.example.jsonc` 与 schema 缺省值 / `homeRef` 展示均 `~/.corps`); ② 环境变量 `CORPS_*` (`CORPS_HOME` / `CORPS_CONFIG` / `CORPS_DAEMON_SOCK` / `CORPS_STATE_DIR` / `CORPS_MANAGED` …); ③ MCP server `corps`, 工具全名 `mcp__corps__*` (REPL `mcp.corps.x` / `mcp_corps.x`), `allowRules` 缺省 `["ToolSearch","mcp__corps","mcp__agentteam","mcp__wezard"]`; ④ 插件 / marketplace `corps@corps-local`, skill 命名空间 `/corps:*` (init 装新插件前尽力卸掉旧 `wezard@wezard-local`); ⑤ reminder 属性 `<system-reminder corps="<kind>">`; ⑥ 账本系统作者 `corps` 与系统行正文头 `[corps]`; ⑦ tmux pane 标记 `@corps_managed` (及 `@corps_handoff_id`), tmux 会话名前缀缺省 `corps` (`wrc.tmuxPrefix`: 已有 pane 留在旧的 `wezard` 会话里照常绑定, 新 pane 起在 `corps` 会话); ⑧ 请求头 `x-corps-token` / `-pane` / `-session` / `-relay` / `-ext` / `-ext-token` (daemon 读侧现行优先、旧两代回落; relay / CLI 只发新头); ⑨ systemd `corps.service` / `corps-svr.service`, launchd `com.corps.daemon` / `com.corps.svr`, 模板文件随之改名 (`systemd/corps*.service.template`, `launchd/com.corps.*.plist.template`); `cli/wezard.sh` → `cli/corps.sh`、`daemon/wezard-session.ts` → `daemon/corps-session.ts`、`tests/wezard-sh-pid.test.sh` → `tests/corps-sh-pid.test.sh`; ⑩ 技能物化 stamp `.corps-skills.json` (旧 `.wezard-skills.json` / `.agentteam-skills.json` 读侧回落, 写新文件后清旧, 已物化的 skill 不会被误判成用户自己的); rolepage 的 localStorage 键 `corps.role.*` (界面偏好重置一次); 截图依赖缓存 `~/.cache/corps-shot-libs` (旧 `wezard-shot-libs` 读侧回落)。
  - **自动迁移 (一处语义, 三处实现: `shared/home.ts` `migrateHome` ← `daemon/index.ts` 在 `loadConfig` 之前调用 · `cli/corps.sh` 起手 · `scripts/install.sh`, 后两者共用 `scripts/home-lib.sh`)**: `~/.corps` 不存在, 而 `~/.agentteam` (优先) 或 `~/.wezard` 是真目录 → 原子 `rename` 成 `~/.corps`; 跨设备 (EXDEV 等) 则拷到同目录临时名、校验文件数 / 字节 / 条目数后再换, **校验不过绝不删源**; 然后 `~/.agentteam` 与 `~/.wezard` 都留成指向 `~/.corps` 的软链 (原来指向 `~/.agentteam` 的旧 `~/.wezard` 软链改指 `~/.corps`; 另一份真目录不碰) —— config 里写死的 `~/.agentteam/…` / `~/.wezard/…` 绝对路径与在跑 pane 的 `WEZARD_DAEMON_SOCK` 靠它继续可用 (config 文件迁移时不改写); 幂等; 任一软链没建成就整体回滚; 显式设了 `$CORPS_HOME` / `$AGENTTEAM_HOME` / `$WEZARD_HOME` 则不动; 没迁成时 `homeDir()` 回落仍在用的旧目录 (agentteam 优先于 wezard), 不会掉进空目录。`uninstall --purge` 一并清三个名字的软链。
  - **旧 pane / 旧数据 / 回滚**: 升级前就在跑的 pane (env 里是 `WEZARD_*` / `AGENTTEAM_*`, 工具名 `mcp__agentteam__*` / `mcp__wezard__*`, 标记 `@agentteam_managed` / `@wezard_managed`, relay 发旧请求头) 全部继续被 daemon / hook 认出, 直到下次 respawn / `/new` 才换成新名 (charter 里写死的旧工具名同理, 要新 charter 须 `/new` 或 respawn); 旧 transcript 里的工具名 / reminder 属性、旧账本行的系统作者 (`agentteam` / `wezard`) 与 `[agentteam]` / `[wezard]` 系统头原样可读, 不改写。**回滚到旧版 daemon**: 写侧不再双写, 新起 pane 的 `@corps_managed` 标记 / `x-corps-*` 头 / `CORPS_*` env 旧版不认 (旧 hook 会把新 pane 当成非托管会话), 回滚前先让这些 pane 收掉或回滚后 `/new`。
  - **旧 unit / label 清理**: `install.sh` / `uninstall.sh` / `cli/corps.sh` 识别 `corps*` / `agentteam*` / `wezard*` 与 `com.corps.*` / `com.agentteam.*` / `com.wezard.*` 三代: 装新单元时停用并删掉旧的, 旧 unit 的 `<unit>.d/` drop-in 目录 (手配) 一律不碰、只在输出里提示; 升级后还没重装时 `corps reload` / `stop` 仍按实际存在的旧名工作。
  - **不改**: `feishu` / `slack` 平台前缀与 `shared/account-ns.ts` 的 `NS_RE` (命名账号 `feishu@sales:…` 的账号键 / room id 解析与改名前一致); GitHub 仓库 URL (`guxi11/wezard`) 与磁盘仓库目录名; 持久化的内部会话 key `wezard:internal` (`INTERNAL_BASE`, 写在 wizards.json / 账本里); `docs/evolve/*` 历史设计文档与本文件的历史条目; `docs/room/*` 等一次性设计 / 验证记录; 一次性「清旧」代码里的旧名 (`cli/sync.ts` 的各代 `_managedBy` / env 键、`daemon/legacy-panes.ts` 的 TCP 时代 argv)。
  - **切换步骤 (本机)**: ① 在 corps-merge 之上合入本分支; ② 重写 `~/.config/systemd/user/{wezard,wezard-svr}.service.d/corps-merge.conf` → `{corps,corps-svr}.service.d/` (WorkingDirectory / ExecStart 指向合并后的 dist); ③ `bash scripts/install.sh daemon` 与 `bash scripts/install.sh svr` (装新 unit、停掉并删掉旧 `wezard*.service`, 旧 drop-in 目录原样留着可手删), `systemctl --user daemon-reload`; ④ `./cli/corps.sh status` 确认 pid 换了 (见 `wezard.sh reload` 可能不真重启的坑); ⑤ 在跑的 wizard 用 `/new` 或等 respawn 换成新工具名 / 新 charter。
  - 测试: `tests/home-migrate.test.ts` (重写: 只有 `~/.agentteam` / 只有 `~/.wezard` / `~/.wezard` 软链 → `~/.agentteam` (本机现状) / `~/.corps` 并存 / 两份旧目录并存 / 跨设备拷贝 + 校验失败不删源 / 软链失败回滚并还原旧软链 / 环境变量三代回落 / 控制 socket 走三种软链路径 / shell 侧 `home-lib.sh` 同组用例 (含 mv / cp / ln 垫片) / hook 的 home 与 MANAGED 回落); `tests/brand-ids.test.ts` (重写: 三代 server 名 / 工具拼写 / reminder 属性 / 系统作者与头 / pane 标记 (真 tmux) / 请求头 / skill 命名空间 / 自家 CLI 名 / 规则 server 段归一); `tests/skill-sync.test.ts` 补旧 stamp 回落; `tests/legacy-panes.test.ts` 补 agentteam 代 / 上一代 socket 形态。
- **新群引导话术带候选管家类 + 讲清两条路 (admin 飞书群 31 「做吧」)** — `renderGuideOpening` / `renderGuideRetry` 新增候选入参 (`guideCandidatesOf(classes.all())`: 只列 steward 类, 类名 + 工作区 + 一行简述, 最多 8 个): 回复已有管家名 = 本群新开一个同类实例, 给目录 (可再给新管家名) = 新建管家; `inbound.ts` guideGate、频道引导 (`index.ts`) 与引导化身宪章都传候选, 空目录 / 命令兜底话术改用同一句 `GUIDE_TWO_WAYS`。引导仍只有三件工具, 硬限不变; 没有候选时整段省略。
  - 测试: `tests/onboarding.test.ts` 补候选过滤 / 简述压行 / 开场与重试带候选 / 无候选省略。

## [0.1.0] - 2026-12-25

### Added
- **`approval.skipAll.keepCardPatterns`: skip_all 下命中的命令仍出审批卡 (admin 7aeb85fc.918 「force push 等 danger 操作 skip_all 也要给我发卡」)** — 新配置 (`gate: card`, 热生效): Bash 命令原文的正则数组, `mode=skip_all` 时命中者当 danger 走同一条出卡链路 (单次确认、无「⏱全过 / 总是」、不进合流 / 窗口 / 缓存, approvers 点击校验照旧, 不吃 `danger.allowPatterns`, `denyRules` 仍先拒); hook 路径 (`approval.ts`) 与 CodeBuddy 原生框 (`picker-policy.ts`, 含「解不出结构」的正文) 都遵守; `releaseForSkipAll` 不放行这类已挂着的卡 (`PendingMeta.hardCard`)。**默认** = git 强推 (`--force*` / `-f` / `+refspec`) 与删远程分支 (`--delete` / `-d`), 普通 push 不在内, 写 `[]` = 全放; 默认值放 `shared/config.ts` (`KEEP_CARD_FORCE_PUSH` / `KEEP_CARD_DELETE_REMOTE`, 每条 JSON ≤120 字符以便 lisct 的 push 门经 `/config/get` 逐字读回)。判定 `danger.ts` `keepCardOf`。
  - 测试: `tests/skip-all-keepcard.test.ts` (新: 默认值与长度、11 条命中 / 8 条不命中的纯判定、picker 路径、`/approve` 命中发卡并挂起 / 点允许放行 / 点拒绝 deny / 不命中 skip_all 放行 / allowPatterns 不豁免 / `[]` 与自定义清单热生效 / danger 档挂起的强推卡在切 skip_all 时不被放行); `tests/skip-all-release.test.ts` 与 `tests/picker-policy.test.ts` 的 skip_all 用例改用非强推的危险样例并补默认断言。文档 `审批配置.md`「skip_all 的边界」。

### Changed
- **`wezard update` / `uninstall` 跟上 npm 包名 `corps-cli`, 并迁走旧全局包** — `cli/wezard.sh update` 的 `npm view` / `npm root -g` 下的目录 / `npm i -g` / 各条提示全部改为 `corps-cli` (命令名 `agentteam` / `wezard*`、状态目录、插件与 marketplace 名 `wezard@wezard-local` 不变); `uninstall` 末尾提示、重装提示、帮助行同步。机器上全局装的还是旧包 `wezard` (或占位包 `agentcorps` / `squadchat`) 时, 它们与 corps-cli 提供同名 bin, 直接 `npm i -g corps-cli` 会 `EEXIST`: 现在「已是最新」只按 corps-cli 的全局目录判, 有旧包 (哪怕 corps-cli 已最新) 一律算需要更新, 并**先 `npm uninstall -g` 旧包 (有 corps-cli 则一并卸, 让重装重建 bin 链), 再 `npm i -g corps-cli@<ver>`**, 不用 `--force` —— 实测先 `--force` 装新包、再卸旧包会把新包的 `agentteam` / `wezard` bin 链一并删掉。update 本身可能就跑在旧包目录里的脚本上: bash 已把整段 `case` 解析进内存、被 unlink 的文件靠已打开的 fd 照读, 之后只 `exec` 新副本的 `__update-finish`; 装新包失败则尽力把原先那个包装回去并退出非 0。`__update-finish` 认得 daemon 的 unit / plist 仍指向 `…/node_modules/{wezard,agentcorps,squadchat}`, 打印专门提示并 repoint 到新目录 (这类路径不再可能被误判成 dev 检出); 若 Claude 的 `wezard-local` marketplace (目录源, 绝对路径) 仍指向旧包目录, 打印重新注册的命令 (只提示不自动改)。`scripts/postinstall.sh` / `install.sh` / `uninstall.sh` 不含包名或全局目录名依赖, 未改。
  - 测试: `tests/update-pkg-migrate.test.ts` (新: 假 `npm` 放进 PATH 驱动真的 `wezard.sh update`, 断言 npm 调用及顺序 —— 只装旧 `wezard` / 已是最新 corps-cli / 旧版 corps-cli, 另含脚本跑在被卸的旧包目录里、装新包失败回装、corps-cli 旁残留旧包、`__update-finish` 认旧目录)。

[Unreleased]: https://github.com/guxi11/wezard/compare/corps-v0.3.6...HEAD
[0.3.6]: https://github.com/guxi11/wezard/compare/corps-v0.3.5...corps-v0.3.6
[0.3.5]: https://github.com/guxi11/wezard/compare/corps-v0.3.4...corps-v0.3.5
[0.3.4]: https://github.com/guxi11/wezard/compare/corps-v0.3.3...corps-v0.3.4
[0.3.3]: https://github.com/guxi11/wezard/compare/corps-v0.3.2...corps-v0.3.3
[0.3.2]: https://github.com/guxi11/wezard/compare/corps-v0.3.1...corps-v0.3.2
[0.3.1]: https://github.com/guxi11/wezard/compare/corps-v0.3.0...corps-v0.3.1
[0.3.0]: https://github.com/guxi11/wezard/compare/corps-v0.2.2...corps-v0.3.0
[0.2.2]: https://github.com/guxi11/wezard/compare/corps-v0.2.1...corps-v0.2.2
[0.2.1]: https://github.com/guxi11/wezard/compare/corps-v0.2.0...corps-v0.2.1
[0.2.0]: https://github.com/guxi11/wezard/compare/corps-v0.1.2...corps-v0.2.0
[0.1.2]: https://github.com/guxi11/wezard/compare/corps-v0.1.1...corps-v0.1.2
[0.1.1]: https://github.com/guxi11/wezard/compare/corps-v0.1.0...corps-v0.1.1
[0.1.0]: https://github.com/guxi11/wezard/releases/tag/corps-v0.1.0
