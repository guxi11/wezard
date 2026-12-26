# 多账号接入层 阶段 2: WeCom 多 bot —— 分解与估算

> **状态 (0.3.0): 已按精简口径落地** —— 命名企微账号 `kind:"wecom"` 走 registry (独立 WSClient + 适配器实例), **没有**做下文 W3 的「把 71 处直调全部收口」: 默认 bot 继续走旧补丁栈 (行为 / id / 注册键一字不变), 命名 bot 只走 registry, 不支持频道 / topic / 微信, footer / 空消息 gate / 记账由 registry 出站中间件覆盖。实现入口: `daemon/wecom-accounts.ts` (起 / 摘实例)、`daemon/transport/wecom/*` (account 化的适配器)、`shared/account-ns.ts` (`wecom@<名>:` 前缀)、`daemon/inbound.ts` (`isDefaultWecomLine`)。用户向说明见 `docs/transports.md`「企业微信的第二个及更多 bot」。下面是当时的分解稿 (原文保留)。
>
> 与原稿的差异: ① 同群归属把**默认 bot 也算一个 bot** (只在配了命名企微时才检查); ② 命名实例的占位气泡用句柄项 (`bubble-table` 的 HandleBubble, 句柄带 `account` 落盘), 默认 bot 仍是 frame 表; ③ 命名实例 fatal 只摘该实例 (`detachOnFatal`), 默认 bot 沿旧语义 fatalExit。

> 前置: 阶段 1 (docs/evolve/multi-account-transport.md) 合并。admin 979 拍板「多个 bot 共享同一个 corps 团队」, 与 2026-11-25 删除的旧多 bot 栈 (`bots[]` + `~<bot>` 会话键后缀 + `sameBot` 隔离闸, CHANGELOG 3.0.x「多机器人整体删除」) 的取向相反: 旧栈把 bot 当**隔离维度**, 新栈把 bot 只当**接入口**, 团队 (名册 / 计划 / 日程 / 类表) 共享, 所以不复活 `sameBot` 闸, 也不复活 `~bot` 后缀。

## 1. 形状
- 配置: `transports.accounts.<name> = { kind: "wecom", botId, secret, websocketUrl?, approvers?, allowFrom? }`; 顶层 `bot` 仍是默认实例 (account `default`)。secrets 照旧按名深合并。
- id: 默认实例的 id 一字不变 (`chat:wr…` / `user:x`); 命名实例 `wecom@b2:chat:wr…` / `wecom@b2:user:x` / `wecom@b2:x` (人)。`shared/account-ns.ts` 的 `NS_KINDS` 加 `wecom`, 且 **wecom 默认账号无前缀** (与 feishu/slack 的 `feishu:` 不同: 老 id 不带前缀, 所以 `parseNs("chat:wr1")` 仍是 undefined, 由 `transportOfRoomId` 的兜底落企微 default)。
- 企微 chatid 是**企业级** (两个 bot 在同一群看到同一个 chatid), 同群冲突沿用阶段 1 §4 的「先到先得 + 一次提示」规则 (`stripAccount` 比较)。
- 范围外 (保持默认实例独有): 频道 / topic (`channel.ts`, 18 处直调 + 3s 帧配对)、微信 (ilink, 另一传输)、`@wecom/aibot-node-sdk` 的 handleFrame monkey patch 仅对每个 WSClient 各打一次。

## 2. 为什么比阶段 1 大: 企微不是「适配器」, 是「补丁栈」
飞书 / Slack 从第一天就是 `Transport`; 企微的 `WSClient` 是全 daemon 共享的单例, 约 **71 处**直调 `client.sendMessage / replyStream / updateTemplateCard / sendMediaMessage / uploadMedia / downloadFile` 分布在 17 个文件 (index.ts 36 · channel.ts 18 · approval.ts 11 · card-port.ts 8 · ask.ts 7 · aibot-media.ts 5 · claim / inbound 各 4 · outbound / tasks 各 3 ...)。多 bot = 这些调用点都得知道「走哪个 bot 的连接」。持久化的入站帧 (`bubble-frames.json`) 与卡片点击帧的改卡窗口 (5s, **必须用推卡的那个 bot**) 也要带 account。

## 3. 工作包 (按依赖)
| 包 | 内容 | 写集 (主要) | 依赖 | 估算 (standard 执行者) |
|---|---|---|---|---|
| W1 命名空间扩展 | NS_KINDS += wecom (默认无前缀); room-kind / topic-room / session-label / chat-name / needsOnboarding 里 `chat:` 前缀判断改走 `parseNs`; `transportOfRoomId` / `accountOfRoomId` | shared/account-ns.ts, room-kind.ts, session-label.ts, chat-name.ts, onboarding.ts | 阶段 1 | 0.5 天 |
| W2 WS 工厂 | `ws.ts` 单例 → `createWsClient(botCfg)`, 每 bot 一条长连 (保留 fatal → exit / 重连 / 握手超时护栏, **一个 bot 认证失败不应拖死别的**: 命名实例 fatal 只摘该实例, 默认实例沿旧语义); 内存: 每连接 + 每 bot 的 mirror 无新增 pane | daemon/ws.ts, transport/wecom/* | W1 | 1 天 |
| W3 补丁栈迁进 registry (**大头 + 风险**) | 把 71 处直调收口成 `registry.send / sendCard / updateCard / download / createThread`: index.ts `notifyChat` / `roomMirror` / 气泡 cover、approval / ask / card-port 的发卡与改卡、claim 的 ack、tasks / outbound / aibot-media / last-response / reach; 句柄与持久化帧带 `account`; `reach.ts` 的 `connFor` 按 account | index.ts, approval.ts, ask.ts, card-port.ts, claim.ts, outbound.ts, aibot-media.ts, last-response.ts, reach.ts, tasks.ts, mirror-bridge.ts | W2 | 3–4 天 (分 2–3 个按文件分组的执行者, 但 index.ts 是共享热点, 必须串行合并) |
| W4 入站与准入 | 每 bot 各自 handleFrame → HumanLine(account); allowFrom ∪ 实例 allowFrom, claim / defaultChat / approvers 回落 (同阶段 1 §3), 同群归属; 命名 bot 的 `/new` 等斜杠与引导走同一 guideGate | inbound.ts, claim.ts, approval.ts | W3 | 1 天 |
| W5 验收 | fake wecom client 的多 bot 契约测 (同群冲突 / 改卡必走原 bot / bubble 帧 reload 后仍回原 bot / 默认 id 不变) + 独立 review | tests/ | W4 | 1 天 |
合计约 **6.5–7.5 执行者-天**, 关键路径 W1→W2→W3→W4→W5 基本串行 (W3 内可 2 路并行), 日历 ≈ 5–6 天; 内存紧 (3.7GB) 限制同时 ≤2 执行者, 不会更快。

## 4. 风险
1. 改卡窗口 5s + 点击帧不能被动回复: 命名 bot 的卡片点击必须回到推卡的那条连接 (W3 的 handle.account 是硬要求, 漏一处 = 卡片静默失效)。
2. W3 动 index.ts / approval.ts 这类全局热点: 与其它在飞行的分支冲突概率高, 建议阶段 2 开工前 corps 线停止别的 index.ts 大改。
3. 真机验证需要第二个企微智能机器人 (botId + secret) 与一个测试群; 没有则只能 fake client 测。
4. 回滚: 只配 `bot` 时行为必须与现状逐字相同 (W5 的回归测试钉住), 命名实例整段可删。

## 5. 待 admin 拍板
- 同一个人私聊两个 bot 是共享一个 wizard 会话还是各一个 (阶段 1 取「按 room id 分」= 各一个 room, wizard 共享团队); 与旧栈「各一套 wizard」不同, 需确认。
- 命名 bot 要不要支持频道 / topic (默认不支持)。
