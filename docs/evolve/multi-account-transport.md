# 多账号接入层: 同一平台多个 bot + 多平台并存 (阶段 1 契约)

> 来源: admin 群 7aeb85fc 消息 979 拍板「多个 bot 共享同一个 wezard 团队」= 单 config · 一个 daemon · transports 命名实例 (不是多 daemon)。lead `.CarolXu0`。
> 阶段 1 = 飞书 / Slack 多实例; WeCom 多 bot 是阶段 2 (只出分解, 见 §8)。基线 wt/corps-merge b1f1dce。

## 1. 一句话
一个实例 = (kind, account)。kind 仍是 `TransportId` (feishu / slack ...), 新增的只是 account (账号名)。老配置 `bot` / `transports.feishu|slack` 原样 = 默认实例 (account `default`), **默认实例的 room id / 人 id / 注册键与现在一字不变, 无数据迁移**。

## 2. 契约 (已落代码: shared/account-ns.ts, shared/transport.ts, shared/config.ts)
- **命名空间前缀**: 默认 `feishu:` ; 命名账号 `feishu@sales:`。room id `feishu@sales:chat:oc_x` / `feishu@sales:thread:oc_x/om_y` / `feishu@sales:user:ou_x`; 人 id `feishu@sales:ou_x`。账号名 `^[a-z][a-z0-9_-]{0,19}$`, 不能叫 `default`。
- **唯一读写前缀的地方** 是 `shared/account-ns.ts` (`parseNs` / `nsPrefix` / `NS_RE` / `instanceKey` / `withAccount` / `stripAccount`)。其它文件不得再手写 `/^(feishu|slack):/`; 现有手写点 (§6) 全部改走它。
- **注册键** `instanceKey(kind, account)`: 默认 = `feishu`, 命名 = `feishu#sales`。`Transport` 加 `readonly account?: string` (缺 = default); `HumanLine` / `CardAction` / `ReplyHandle` / lifecycle 事件加可选 `account` (缺 = default), registry 靠它把入站 / 回复句柄找回实例。
- **配置**: `transports.accounts: { <name>: { kind: "feishu"|"slack", ...该平台凭据, approvers?, allowFrom? } }`。老 `transports.feishu|slack` 也可带 `approvers` / `allowFrom`。凭据照旧放 secrets.json: `loadConfig` 的 deepMerge 对 record 按键递归, 所以 `accounts.sales.appSecret` 按名合并 (需有测试钉住)。
- **registry** (`daemon/transports.ts`): `register` 以 instanceKey 去重; `byId(kind, account?)` 缺省 default; 新增 `byKey(key)`; `of(room)` = 先问非企微实例的 `owns(room)` (owns 按前缀+账号段, 互斥), 都不认才企微; `roomOfLine` / `status()` / `start` 的 `only|except` 都按实例; `status()` 的键是 instanceKey。
- **适配器**: `createFeishuTransport` / `createSlackTransport` 的 opts 加 `account?: string`; 内部 `ROOM_PREFIX = nsPrefix(kind, account)`; `owns(room)` = `parseNs(room)` 的 kind+account 都等于自己 (默认账号只认无 `@` 的前缀); 所有入站 `HumanLine` / `CardAction` / `ReplyHandle` / lifecycle 盖上 `account`; 人 id = `nsPrefix + open_id`; 日志 child 带 `account`。

## 3. 准入与发卡去处 (待 admin 确认的默认 ⚠)
- allowFrom: 全局 `wrc.allowFrom` ∪ 该实例 `allowFrom` (值带本实例前缀)。命名账号来的人 id 带 `feishu@sales:` 前缀, 因此全局名单里的老 `feishu:ou_x` 不会误放行别的 bot 来的同名 open_id —— 飞书 open_id 是**应用级**的, 同一个人在两个 app 下 open_id 不同。
- 审批 / 提问卡的去处与点击名单: 该实例 `approvers` (缺省 → 回落全局 `approval.approvers[0]` / `defaultChat`)。⚠ **admin 还没答「审批卡发给谁」, 按这条默认执行, 交代里单列。**
- claim / defaultChat: `defaultChat` 仍是全局一个值 (企微首个认领人); 新实例不自动 claim (多 bot 下谁是 owner 要人定): 命名账号的人话永不自动认领, 默认实例 (含企微) 判「allowFrom 为空」时把所有实例 (transports.feishu|slack 与 accounts.*) 的 allowFrom 也算进去, 任一非空就不自动认领, 由 `transports.accounts.<n>.approvers` 显式给。

## 4. 同一个群被两个 bot 加入 (room 归属)
飞书 `chat_id` 是**租户级**, 两个 app 在同一个群里看到的是同一个 chat_id, 因此两个账号都会收到同群的消息。规则 **先到先得, 后者只读/拒绝**: 一个原生群 (`stripAccount(roomId)`) 的主人 = 账本里最早建立的那个 bound room 所属账号 (读账本, 不加新状态, 不迁移); 另一个账号收到该群的人话 → 丢弃 (不落账、不唤醒), 并在该账号的该群里发**一次**提示「本群已由 bot <主人> 接待」(去重, 不刷屏)。**主人固定** = 账本里最早 bound room 的账号; 要换主人目前需人工处理账本 (阶段 2 再设计接管)。提示只发给**通过了准入**的非主人 (未授权的人既不占位也不触发提示)。账本里还没有该群的 room 时 (room 要到处理链末尾才建), 进程内按原生群键做同步占位 (先通过准入的账号占位, TTL 60s, 账本有主人即以账本为准), 免得两路首句并发各建一个 room。DM (`user:`) 不冲突 (open_id 本就应用级)。

## 5. 不变的东西 (别碰)
`bot` (企微) / `weixin` 的配置与 id; `wecom` 兜底语义; room 账本格式; `transportOfRoomId` 返回 kind (新增 `accountOfRoomId`); 默认实例的所有现有 id。

## 6. 现有手写前缀点 (节点 N3 全部改走 account-ns)
shared/topic-room.ts:39,47,48,71 · shared/room-view.ts:80 · shared/detail-render.ts:952 · shared/session-label.ts:99 · shared/room-kind.ts:96,97,116,117 (+ `accountOfRoomId`) · daemon/card-port.ts:95 · daemon/inbound.ts:49 (+ `chatPrincipal`/准入) · daemon/chat-name.ts:50,51 · daemon/index.ts 注册循环 (:391-392) · mcp/tools.ts (若有 room 前缀判断)。room-class.ts 的 `TRANSPORT_NAME` 展示要带账号 (「飞书·sales」)。

## 7. 阶段 1 节点 (plan 同名)
| 节点 | 写集 | 内容 | 档 |
|---|---|---|---|
| N0 contract (lead, 已完) | shared/account-ns.ts, shared/transport.ts, shared/config.ts, tests/account-ns.test.ts, 本文档 | 前缀 / 键 / 配置形状 | — |
| N1 registry+wiring | daemon/transports.ts, daemon/index.ts (注册循环), tests/transport-registry*.test.ts, tests/support/fake-transport.ts | instanceKey 注册 / byId(kind, account) / roomOfLine / status 键 / 按 `accounts` 起实例 / secrets 按名合并测试 | standard |
| N2 adapters | daemon/transport/feishu/*, daemon/transport/slack/*, tests/transport-feishu.test.ts, transport-slack.test.ts | opts.account, 前缀 / owns / 盖 account / 人 id | standard |
| N3 policy | §6 的 shared/* 与 daemon/{inbound,card-port,chat-name}.ts, shared/room-kind.ts, room-class.ts, approval 去处解析, §4 归属规则, tests | 手写正则收口 / 准入 / approvers 回落 / 同群归属 | standard |
N1 与 N2 写集不相交, 先并行 (≤2 执行者同时); N3 依赖 N1/N2 合并后开。验收: typecheck + 全部相关 `tests/*.test.ts` + 一条跨实例集成测 (两个 fake feishu 账号 + 一个 fake slack, 同群冲突, 默认实例 id 不变)。
