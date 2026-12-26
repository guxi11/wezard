# 首次授权暗号 (claim)

新装的 corps 谁都不认识: `allowFrom` 是空的, 没有人能驱动本机。**暗号**是让第一个人合法进门的唯一一条路 —— 管理员把一句只有自己知道的话发给机器人, 发这句话的人就成为这个接入层的第一位授权者。

> 实现: [`daemon/claim.ts`](../daemon/claim.ts) (IO 与状态) · [`shared/claim-policy.ts`](../shared/claim-policy.ts) (纯判定) · 入口 [`daemon/inbound.ts`](../daemon/inbound.ts) `gate` · 测试 [`tests/claim-per-transport.test.ts`](../tests/claim-per-transport.test.ts)

## 规则一览

| 规则 | 说明 |
| --- | --- |
| **每个接入层实例一条** | 实例键 = `wecom` · `weixin` · `feishu` · `slack` · 命名账号 `feishu#sales` / `slack#ops` / `wecom#b2`。A 实例的暗号对 B 实例**无效** (飞书暗号开不了企微, 默认飞书的暗号也开不了 `feishu@sales`)。 |
| **只在单聊里认** | 群里贴暗号不生效 (全群都看得见, principal 还会变成整个群)。微信只有一对一, 算单聊。 |
| **精确匹配** | 去首尾空白后整句相等; 前缀 / 包含 / 差一个字都不算。 |
| **一次性** | 用掉的暗号摘要落 `<stateDir>/claim-state.json` (0600), 重启也不复活。想再用: 换一条新暗号 (摘要变了就重新武装)。 |
| **只管「第一个人」** | 该实例的名单里已经有人时, 配置里的暗号**默认失效**。要让它在非空名单时仍可用, 显式开 `claim.allowWhenNonEmpty` (见下)。 |
| **不自动放行** | 没有「第一个发话的人自动成为管理员」。旧行为要显式开 `claim.autoFirstDm`, 默认关。 |
| **命名账号永不自动认领** | 即使开了 `autoFirstDm`, 命名账号的人话也不会被自动认领 (多 bot 下谁是 owner 要人定); 命名账号只能走暗号。 |

## 认领之后写了什么

| 实例 | allowFrom (写入值) | defaultChat |
| --- | --- | --- |
| `wecom` | 全局 `wrc.allowFrom` += `user:<userid>` | 全局 `defaultChat` = 该单聊 (老行为, 覆盖) |
| `weixin` | 全局 `wrc.allowFrom` += `chat:wx_…` (与 `/wx` 绑定同写法) | 全局 `defaultChat` 为空时补 |
| `feishu` / `slack` (默认实例) | `transports.<kind>.allowFrom` += `feishu:ou_x` / `slack:U1` | `transports.<kind>.defaultChat` = 该单聊; 全局 `defaultChat` 为空时顺手补 |
| 命名账号 `feishu#sales` | `transports.accounts.sales.allowFrom` += `feishu@sales:ou_x` | `transports.accounts.sales.defaultChat` = `feishu@sales:user:ou_x`; 全局 `defaultChat` 为空时补 |
| 命名账号 `wecom#b2` | `transports.accounts.b2.allowFrom` += `wecom@b2:<userid>` | `transports.accounts.b2.defaultChat` = `wecom@b2:user:<userid>`; 全局 `defaultChat` 为空时补 (与飞书一致, 不为空不动) |

- 写的是**这个实例**自己的名单 (全局名单只有企微 / 微信用), 所以一次飞书认领不会让这个人在 Slack / 企微上也被放行。
- 前缀与 [`shared/account-ns.ts`](../shared/account-ns.ts) 的 `NS_RE` 一致: 默认账号 `feishu:`, 命名账号 `feishu@<账号>:`。
- 实例的 `defaultChat` 是审批卡没有镜像会话时的去处 (`approvers[0]` 之后、全局 `defaultChat` 之前, 见 `approverDestOf`)。
- 先落盘 (`config.jsonc`), 成功后才改内存名单; 写盘失败 = 不放人, 暗号仍可再试。

## 暗号从哪来

1. **配置**: `claim.phrases.<实例键>` (至少 8 个字符)。
   ```jsonc
   // ~/.corps/secrets.json —— 暗号是准入凭据, 放这里别入库
   { "claim": { "phrases": { "wecom": "…", "feishu": "…", "feishu#sales": "…" } } }
   ```
2. **自动生成**: 某实例的名单为空、没配暗号、也没用过时, daemon 启动会为它随机生成一条 (128 bit, `claim-xxxxxxxx-…`), **只写进 `secrets.json` (0600)**, 并在启动日志里提示一次 (`mod: claim`); 主配置 (可能进 dotfiles 仓库) 不动。已有人 / 已用过的实例不再生成。微信不自动生成 (微信号本就由已授权的人经 `/wx` 绑定), 要用就显式配 `claim.phrases.weixin`。
3. **`corps init`**: 引导时现生成一条限时 (10 分钟) 的暗号只武装企微, 通过 `POST /claim/start` (要 daemon 口令) 武装; 它不看名单是否为空 (是人显式发起的), 同样一次性。

`GET /claim/status` 只回「武装了没 / 谁认领了」, **不回暗号本身**。

## 名单非空时

默认: 配置里的暗号**不再生效** —— 暗号只用来迈出第一步, 不是一条常驻的加人通道。

要保留它作加人通道: `claim.allowWhenNonEmpty: true`。此时每条暗号仍是一次性的 (用过即作废, 换新暗号才能再加一个人), 但**暗号泄露 = 有人能加自己进名单**, 所以建议用完即改。想加人的更稳妥做法仍是改 `allowFrom` (`config_set wrc.allowFrom` 会推确认卡)。

微信与企微共用全局老名单: 企微名单有人后, 微信暗号同样按「非空」处理。

## BREAKING

- **自动认领默认关** (`claim.autoFirstDm: false`)。以前全部 `allowFrom` 为空时, 第一个单聊的人不用暗号就成了管理员; 现在他会被回「未授权」。想要旧行为: `claim.autoFirstDm: true`。已有名单的存量部署不受影响。
- **暗号只在单聊里认**。以前在群里发 `corps init` 的暗号也会认领 (principal 是整个群)。
- `corps init` 的暗号每次现生成 (原先是写死在代码里的公开字符串)。
- 暗号按实例隔离: 以前一条暗号可以被任何接入层的任何人用掉。

## 谁能绕过暗号拿到 allowFrom (审查结论)

下列是除暗号外**所有**能让一个陌生人进入名单 / 获得驱动权的路径, 以及它们的前提:

| 路径 | 能否绕过暗号 | 说明 |
| --- | --- | --- |
| 陌生人在单聊里发第一句 | 否 (默认) | `autoFirstDm` 默认关; 开了才是「谁先来谁拿」。 |
| 在群里贴暗号 / 贴别的实例的暗号 / 错暗号 | 否 | 单聊限定 + 实例隔离 + 精确匹配, 回「未授权」, 名单不动。 |
| 复用已用过的暗号 | 否 | 摘要落盘, 重启后仍失效。 |
| 两人同时发同一条暗号 | 否 | `consume` 在内存里同步占位, 第二个拿不到; 落盘失败才 `release` 让下一个人重试。 |
| 模型 `config_set` 改 `claim.*` / `transports.*` | 否 | 这两节 gate = hidden, 模型读不到也写不了。`wrc.allowFrom` 的写入要人点确认卡。 |
| 模型调 `POST /claim/start` 自己武装一条暗号 | 否 (需口令) | 路由要 `x-corps-token`, 模型拿不到 (见 [技术说明](../技术说明.md) 口令一节)。同 uid 下直接读 `secrets.json` 的暗号是同一信任域, 与读 bot secret 无异。 |
| 暗号泄露 (日志 / 聊天记录 / 肩窥) | **是** | 暗号就是凭据。缓解: 随机 128 bit、一次性、只在单聊里认、首次生成后启动日志不再重复打印、用过即废。自配的短暗号可被猜 (没有错误次数限制) —— 请用长随机串。 |
| `isMirrorTarget` (已绑定镜像会话的聊天) | 是, 但不是进名单 | `gate` 里 `isAllowed || isMirrorTarget`: 一个已经绑了会话的聊天里的人不需要在 allowFrom 里就能说话。这是既有的「会话绑定即授权」语义, 本改动不碰; 它只能在聊天已被一个已授权的人绑定后出现。 |
| `/id` `/help` `/pwd` `/cost` `/audit` | 否 | 这几条在准入之前只读回显 (不写名单、不驱动会话); `/audit` / `/cost` 会读本机用量, 是既有的只读信息面。 |
| 微信 `/wx` 绑定 | 否 | 只有审批人能发起, 绑定写入的是**绑定者**授权的号。 |
| 同机别的用户 / 同 uid 直接改 `config.jsonc` | 不在暗号的威胁模型里 | 控制面 socket 0600 / 目录 0700; 改配置文件需要本人权限。 |

## 运维

- 找暗号: `grep claim ~/.corps/secrets.json` (或首次启动日志 `./cli/corps.sh logs | grep 首次授权暗号`)。
- 重新武装某个实例: 往 `claim.phrases.<实例键>` 写一条新暗号 (摘要变了即重新武装), 并确保该实例名单为空或开了 `allowWhenNonEmpty`。
- 看现在哪些实例武装着: `GET /claim/status` 的 `armedInstances` (不含暗号)。
