// Rolepage SPA —— room 模型之后的一页 IM。
//
//   左栏  力导向图: room 胶囊 ↔ 参与者圆点 (点 room 看历史, 点 wizard 看它说的 + 指向它的);
//         家谱 (谁生的谁) 是可切换的一层虚线。
//   右栏  room 历史 (author / to / re / status 都是账本行上的显式字段, 点一条消息可以展开
//         产出它的那一轮的过程框), 或一个 wizard 与它相关的消息 (它说的 / 点名它的 / 回它那几条的)。
//
// 数据面 (全部 GET, ?id= 是票据): /api/world · /api/room · /api/wizard · /api/turn · /api/tool
// 左栏两种视图可切换 (人 2026-11-20): 列表 = room 按「群聊」(有人参与) /「会话」(只有 wizard)
// 两组, 图 = 上面的二部图; 名片下是搜索入口 (⌘K: room 名 / 成员 / 消息)。
// 视角状态 (room / role / all) 全在 URL 里; 左栏视图记在 localStorage。
//
// 无构建步骤: 保持 var / function 写法, 直接被浏览器加载。
(function () {
  var qs = new URLSearchParams(location.search);
  var TOKEN = qs.get('id') || '';
  var ROOM = qs.get('room') || '';
  var ROLE = qs.get('role') || '';
  var TICK_MS = 4000, WORLD_MS = 6000;

  var $ = function (s) { return document.querySelector(s); };
  var convsEl = $('#convs'), thread = $('#thread'), inner = $('#thread-in');
  var gside = $('#gside'), chWho = $('#ch-who'), chActs = $('#ch-acts');

  var W = { at: 0, rooms: [], nodes: [], channels: [], uidTargets: {}, chatNames: {}, names: {}, degraded: false };
  var D = { mode: '', roomId: '', role: '', uid: '', at: 0, msgs: [], notes: [], total: 0, earlier: '', room: null, label: '', members: [], duties: [], verdicts: {}, wizard: null, sessions: [], session: 'all', ledger: true, plans: [], schedules: [], charterBrief: null, stream: null, streamOld: [], streamMore: false, streamSess: '', streamSig: '', stats: null };
  var S = { openTurns: {}, charter: null, sim: null, gsig: '', gmap: null, elById: null, lines: null, view: 'list' };
  var SIDE_KEY = 'corps.role.side';
  try { if (localStorage.getItem(SIDE_KEY) === 'graph') S.view = 'graph'; } catch (e) { /* 隐私模式 */ }
  // 时间范围 (列表与图共用, 见 roomInScope): 只按 room 的最后动静切 —— 有未决 duty / 有未读的 room 与正在看的 room 照旧总在; 成员不单独过窗口, 跟着 room 走。
  // 图上另有自己的口径 (见 renderGraph): 只看 room 最后一条消息是否在窗口内, 不带未读 / duty 例外。
  // 选中的那档与左栏视图开关一样记在 localStorage, 默认 2d。
  var WIN_KEY = 'corps.role.winMin';
  var WINS = [[60, '1h'], [120, '2h'], [360, '6h'], [720, '12h'], [1440, '1d'], [2880, '2d'], [0, '全部']];
  var WIN = 2880;
  try {
    var winSaved = localStorage.getItem(WIN_KEY);
    if (winSaved !== null && WINS.some(function (w) { return String(w[0]) === winSaved; })) WIN = +winSaved;
  } catch (e) { /* 隐私模式 */ }
  var winLabel = function () {
    for (var i = 0; i < WINS.length; i++) if (WINS[i][0] === WIN) return WINS[i][1];
    return '2d';
  };
  var winCut = function () { return WIN ? srvNow() - WIN * 60000 : 0; };
  var inWin = function (ts) { return !WIN || (!!ts && ts >= winCut()); };
  // 列表与图「画哪些 room」的唯一口径: 窗口内有动静 / 正在看的那个 (滑出窗口也不能从眼前消失) / 视角有未读 / 留着未决 duty。
  // 成员不单独过窗口: 成员跟着 room 走 (见 participants), 否则 room 的成员边画不出来。未读 = 与列表角标 / 图上红点同一个数, 见 unreadOf。
  var roomInScope = function (r) {
    return !WIN || inWin(r.last && r.last.at) || (!!D.roomId && D.roomId === r.id) || unreadOf(r) > 0 || r.openDuties > 0;
  };
  var scopedRooms = function () {
    return (W.rooms || []).slice().sort(function (a, b) { return (b.last ? b.last.at : 0) - (a.last ? a.last.at : 0); }).filter(roomInScope);
  };

  var esc = function (s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };
  var api = function (path, params, signal) {
    var p = new URLSearchParams();
    if (TOKEN) p.set('id', TOKEN);
    Object.keys(params || {}).forEach(function (k) { if (params[k] !== undefined && params[k] !== null && params[k] !== '') p.set(k, params[k]); });
    return fetch(path + '?' + p.toString(), { cache: 'no-store', signal: signal }).then(function (r) { return r.json(); });
  };
  var syncUrl = function () {
    // role (视角) 只要已知就写; room (选中态) 永远写, 没选中写空串: 缺省 = 用票据落点, 空 = 明确不选 (刷新后不会被落点重新选中)。
    var p = new URLSearchParams(location.search);
    if (D.role) p.set('role', D.role);
    p.set('room', D.roomId || '');
    p.delete('all');   // 「全部消息」已删: 老链接里的 all=1 在第一次同步时抹掉
    history.replaceState(null, '', location.pathname + '?' + p.toString());
  };
  // 站在谁的位置上: 这个 id 是不是当前视角 (规范身份 / uid 形态都认; 名片还没跟上新 role 时不拿旧名片的 id 充数)。
  var isRoleId = function (id) {
    if (!id || !D.role) return false;
    if (id === D.role) return true;
    if (D.wizard && D.cardRole === D.role && id === D.wizard.id) return true;
    if (!D.uid || D.cardRole !== D.role) return false;
    // role 是 uid 形态 (只在 room 里露过面的 wizard) 时, 别处的节点 id 是它的注册 target: 经名册对回 uid 再比。
    return id === 'uid:' + D.uid || (id.indexOf('uid:') !== 0 && id.indexOf('human:') !== 0 && nodeOf(id).uid === D.uid);
  };
  var pad = function (n) { return n < 10 ? '0' + n : '' + n; };
  var fmtDay = function (ts) {
    if (!ts) return '';
    var d = new Date(ts), t = new Date();
    var hm = pad(d.getHours()) + ':' + pad(d.getMinutes());
    return d.toDateString() === t.toDateString() ? hm : pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + hm;
  };
  var fmtClock = function (ts) {
    var d = new Date(ts);
    return pad(d.getHours()) + ':' + pad(d.getMinutes());
  };
  var fmtAgo = function (ts) {
    if (!ts) return '';
    var s = Math.max(0, (Date.now() - ts) / 1000);
    if (s < 60) return '刚刚';
    if (s < 3600) return Math.floor(s / 60) + ' 分钟前';
    if (s < 86400) return Math.floor(s / 3600) + ' 小时前';
    return Math.floor(s / 86400) + ' 天前';
  };
  var fmtTok = function (n) {
    if (!n) return '0';
    if (n < 1000) return String(n);
    if (n < 1e6) { var v = n / 1000; return (v >= 10 ? v.toFixed(0) : v.toFixed(1).replace(/\.0$/, '')) + 'k'; }
    return (n / 1e6).toFixed(2).replace(/\.?0+$/, '') + 'M';
  };
  var shortCwd = function (p) {
    var seg = String(p || '').split('/').filter(Boolean);
    return seg.length <= 2 ? (p || '') : '…/' + seg.slice(-2).join('/');
  };
  var copyText = function (t) {
    try { if (navigator.clipboard) navigator.clipboard.writeText(t); } catch (e) { /* 忽略: 复制失败不影响看 */ }
  };
  var mdInst = function () {
    if (!window.markdownit) return null;
    if (!mdInst._i) {
      mdInst._i = window.markdownit({ html: false, linkify: true, breaks: true,
        highlight: function (str, lang) {
          if (window.hljs) {
            try {
              return lang
                ? window.hljs.highlight(str, { language: lang, ignoreIllegals: true }).value
                : window.hljs.highlightAuto(str).value;
            } catch (e) { /* 退回落语言的高亮 */ }
          }
          return '';
        } });
    }
    return mdInst._i;
  };
  var md = function (text) {
    var i = null;
    try { i = mdInst(); } catch (e) { /* 退回纯文本 */ }
    if (i) return i.render(String(text || ''));
    return '<p>' + esc(text).replace(/\n/g, '<br>') + '</p>';
  };
  // 服务端渲染的 turn 片段把正文原文放在 <script class=md-src> 里 (免转义歧义),
  // 由页面填进 .md-body —— 711353b 换读侧时把这一步丢了, 气泡只剩空壳。
  var fillMd = function (scope) {
    var i = null;
    try { i = mdInst(); } catch (e) { return; }
    if (!i || !scope) return;
    scope.querySelectorAll('.bubble').forEach(function (b) {
      var src = b.querySelector('script.md-src'), body = b.querySelector('.md-body');
      if (!src || !body || body.dataset.rendered === '1') return;
      var lead = body.querySelector(':scope > .to-in');
      body.innerHTML = i.render(src.textContent || '');
      if (lead) {
        var p = body.firstElementChild;
        (p && p.tagName === 'P' ? p : body).prepend(lead, ' ');
      }
      body.dataset.rendered = '1';
    });
  };

  // ── 名字 / 节点 ────────────────────────────────────────────────────
  var nodeIdOf = function (who) {
    if (!who) return '';
    if (who.kind === 'wizard') return W.uidTargets[who.id] || ('uid:' + who.id);
    if (who.kind === 'human') return 'human:' + who.id;
    return '';
  };
  // 名册还没到 (svr 刚重启, 下一次推送最长 30s 才来) / 名字取不到时, 服务端会拿 id 当名字: 会话 key、uid、room id 永远不是名字。
  // 与 shared/session-label.ts 的 displayName 同一条回落: 有 `#slot` 就用 slot, 否则宁可显示省略号占位也不露 id。
  var ID_LIKE = /^(?:uid|user|chat|group|wezard|dm|adhoc):|^w[0-9a-f]{12}$/;
  var safeName = function (s) {
    s = String(s == null ? '' : s);
    if (!ID_LIKE.test(s)) return s;
    var h = s.indexOf('#');
    return h >= 0 && h < s.length - 1 ? s.slice(h + 1) : '…';
  };
  // W.nodes 一次拉一份新数组: 按引用建一张 target → node 表, 列表 31 行 × 4 头像不再各扫一遍 57 个节点。
  var nodeIdx = null, nodeIdxOf = null;
  var nodeOf = function (id) {
    if (nodeIdxOf !== W.nodes) { nodeIdxOf = W.nodes; nodeIdx = {}; W.nodes.forEach(function (n) { if (!(n.target in nodeIdx)) nodeIdx[n.target] = n; }); }
    if (nodeIdx[id]) return nodeIdx[id];
    var uid = id.indexOf('uid:') === 0 ? id.slice(4) : '';
    var human = id.indexOf('human:') === 0;
    var name = uid ? (W.names[uid] || uid) : human ? (W.names[id.slice(6)] || id.slice(6)) : id;
    return { target: id, kind: human ? 'human' : 'wizard', name: safeName(name), label: human ? '👤' : WZ.tierEmoji(), rels: [] };
  };
  // room 的名字 = 它的显示名 (host 起的 title > 聊天名 > 没起名的 dm / adhoc 用成员名 > 一个短代号)。
  // 不再有「私聊」「临时 room」兜底: 认不出是哪件事。成员名拼法与 shared/room-label.ts 同口径。
  var memberNames = function (r) {
    var ns = (r && r.members || []).map(function (m) { return m.name; }).filter(Boolean);
    if (ns.length <= 1) return ns[0] || '';
    if (ns.length === 2) return ns.join(' ↔ ');
    return ns.slice(0, 3).join('·') + (ns.length > 3 ? ' 等' + ns.length + '人' : '');
  };
  // 图上的频道名四级: 服务端真名 (channels[].name / 频道 room 的人起 title) > chatNames['chat:<id>']
  // 的兜底名 (cwd 仓目录名, 有信息量: 频道就是这个项目) > id 前 8 位。写 wrc.channel.name 就落在第一级。
  var channelName = function (id, name) {
    var real = name && name !== 'chat:' + id ? name : '';
    var auto = W.chatNames['chat:' + id] || '';
    return real || (auto && auto !== 'chat:' + id ? auto : String(id).slice(0, 8));
  };
  // room 的种类 / 传输 / 种类词全由服务端下发 (shared/room-class.ts): kind = group | direct | thread | container | me | dm | adhoc,
  // transport = wecom | weixin | feishu | slack (dm / adhoc 没有), kindLabel = 给人看的种类词; 前端不从 id 前缀猜。
  var isThread = function (r) { return !!r && r.kind === 'thread'; };
  var isContainer = function (r) { return !!r && r.kind === 'container'; };
  var isPrivateRoom = function (r) { return !!r && (r.kind === 'dm' || r.kind === 'adhoc'); };
  // 帖子 room 的帖号尾 6 位: 服务端给 rootPost (新 / 旧帖子 room 都带); 没有就取 id 末 6 位 (新 id `topic:<T>/<P>` 末段正是帖号)。
  var postTail = function (r) { return String(r.rootPost || r.id).slice(-6); };
  // 帖子 room 的可读名: 频道名已在频道框标题 / 侧栏分组上, 这里不再重复「频道名 · 帖 xxxxxx」。
  // 优先级 = 显式 title > 领主总结的自动短名 alias > 首条人话缩略 firstAsk (服务端, 读账本算) > 旧的聊天名 > 「帖 xxxxxx」。
  // firstAsk 排在自动聊天名之前: 帖子 room 的 chatNames 是从频道 / 工作目录派生的自动名 (形如「cc-wecom」), 会把首条人话挡住。
  var topicBase = function (r) { return r.title || r.alias || r.firstAsk || W.chatNames[r.id] || ('帖 ' + postTail(r)); };
  // 同一频道里两个帖子撞名 (比如同一句话开了两帖) 时追加「· 帖xxxxxx」消歧; 不撞名不追加。
  var topicName = function (r) {
    var b = topicBase(r);
    var dup = (W.rooms || []).some(function (o) { return o.id !== r.id && isThread(o) && o.channel && r.channel && o.channel.id === r.channel.id && topicBase(o) === b; });
    // 撞名时只追加帖号, 正文原样保留 (不压到 8 字): 首条人话开头若是日志名 / 文件名这种长 token,
    // 8 字截断后 (「wecom-ag…」) 读起来就像个自动名, 正是「名字不是用户说的第一句」的观感。
    return dup ? b + ' · 帖' + postTail(r) : b;
  };
  // 没名字可显时的短代号: 「群 …abc123」; 种类短词 (群 / 单聊 / 帖子 / 微信 / room) 由服务端给 (kindShort), 没有 room 数据就只剩 id 尾。
  var shortRoom = function (id, r) {
    var s = String(id || '');
    var kind = (r && r.kindShort) || 'room';
    var tail = s.replace(/^[a-z-]+:/, '').slice(-6);
    return tail ? kind + ' …' + tail : (s || 'room');
  };
  // 「关联」只有一个口径 —— room 的成员表 (图上的边就是照它连的): role 在 room 里 = 有关联, 否则没有。图的选中规则 (graphToggleRoom / goRole) 与侧栏都问它。
  var roomHasRole = function (r, isRole) {
    return !!r && (r.members || []).some(function (m) { return isRole(nodeIdOf(m.who), m.who); });
  };
  var roomById = function (id) {
    for (var i = 0; i < W.rooms.length; i++) if (W.rooms[i].id === id) return W.rooms[i];
    return null;
  };
  /** 没有 room 数据 (只剩消息上带的 label) 才认服务端 label; 有就按 title > 聊天名 > 成员名 > 短代号。
   *  绑定的群没起名也没有聊天名时不拿成员拼 (成员是侧栏的事), 只给短代号。 */
  var roomNameOf = function (r, fallback) {
    if (!r) return fallback || shortRoom(fallback);
    if (isThread(r) && r.channel) return topicName(r);
    if (r.title) return r.title;
    if (W.chatNames[r.id]) return W.chatNames[r.id];
    return (isPrivateRoom(r) && memberNames(r)) || shortRoom(r.id, r);
  };
  var roomLabelOf = function (r) {
    return r ? roomNameOf(r, r.label) : '';
  };
  // 帖子 (thread) 的图标: 全站单一来源 (roomIcon / roomIconOf / 图例), 换图标只改这里。
  var POST_ICON = '📄';
  // room 图标: 多人群聊 👥 / 人与 wizard 的单聊 💬 / 频道 #️⃣ / 帖子 📄 / 只有 wizard 的 room 用 standard 档的人物 emoji (WZ.tierEmoji(), 与 wizard 默认头像同一个)。
  // 先分「有没有人参与」(isPeopleRoom, 与列表的「群聊 / 会话」分组、搜索的 group 同一口径: 绑定传输的 room (群 / 单聊 / 帖子) 不管有没有人发过话都算有人);
  // 频道 (container) 与帖子 (thread) 各有一个专属图标, 与群聊 / 单聊一眼分开 —— 它们是传输形态, 比成员数更能说明「这是什么 room」。
  // 其余有人的再分单聊 / 群聊: 单聊 = 恰好两位参与者、其中一位是人、且不是群 / 帖子 (即绑定的 direct 那种: 一个人 + 一个 wizard) —— 这是唯一保留 💬 的特例;
  // 剩下有人的 (群 / 多人 adhoc / 人 + 多个 wizard …) 一律 👥。类型文字仍在 tooltip (服务端的 kindLabel)。
  var isSoloChat = function (r) {
    var ms = r.members || [];
    return ms.length === 2 && ms.filter(function (m) { return m.who && m.who.kind === 'human'; }).length === 1 &&
      r.kind !== 'group' && r.kind !== 'thread';
  };
  var roomIcon = function (r) {
    if (!isPeopleRoom(r)) return WZ.tierEmoji();
    if (isContainer(r)) return '#️⃣';
    if (isThread(r)) return POST_ICON;
    return isSoloChat(r) ? '💬' : '👥';
  };
  // 搜索命中带 id + group (+ kind): 能在 W.rooms 里找到就走同一套, 找不到 (没拉到的老 room) 按 kind / group 退回。
  var roomIconOf = function (id, group, kind) {
    var r = roomById(id);
    if (r) return roomIcon(r);
    return kind === 'container' ? '#️⃣' : kind === 'thread' ? POST_ICON : group ? '👥' : WZ.tierEmoji();
  };
  var roomKindWord = function (r) { return (isPeopleRoom(r) ? '群聊' : '会话') + ' · ' + (r.kindLabel || r.kind || ''); };
  var cssEsc = function (s) { return String(s).replace(/(["\\])/g, '\\$1'); };

  // ── 二部图 ─────────────────────────────────────────────────────────
  var participants = function (rooms) {
    var seen = {};
    (rooms || []).forEach(function (r) {
      (r.members || []).forEach(function (m) {
        if (m.role === 'monitor') return;   // monitor 不上图: 只在频道框标题的 👁 chip 里露面 (侧栏成员列表照旧列出)
        var id = nodeIdOf(m.who);
        if (id) seen[id] = true;
      });
    });
    // 画在图上的 room, 它的成员一个都不能缺: 以前这里按活跃度 / 时间窗再筛一遍成员,
    // 被筛掉的成员没有节点, room 的成员边画不出来, 两人 dm 就剩一个孤零零的 room 胶囊。
    // room 本身已经按时间窗 / 未决 duty 取舍过, 成员跟着 room 走。
    return Object.keys(seen).map(nodeOf);
  };
  // ── 力导向图 ───────────────────────────────────────────────────────
  //  room = 胶囊, 人 = 方块, wizard = 圆点 (填色 / 外圈示意 working · idle · warm · cold)。
  //  边三种: 成员 (细灰) / host → room (橙色加粗) / 两个 wizard 的 dm 收成的直连线 (点线 = 打开那个 room)。
  //  布局 = stress majorization (无依赖, 见 gStep): 初次出图从径向树起点一次排到收敛,
  //  之后在帧循环里继续松弛; 拖节点会升温, 邻居跟着走, 松手后放开它继续排布。
  //  数据刷新只做增量: 节点对象 (坐标 / 速度) 常驻在 S.gnodes, 新来的落在邻居旁, 没了的删掉,
  //  其余只改样式 / 文字 —— 不整图重建、不重排; 只有节点或边真的增减才给模拟补一点热量。
  // 有人 (human) 的 room 始终画 room 节点; 只有恰好两个 wizard 才收成直连线。
  var directPair = function (r, people) {
    if (r.channel) return null;   // 频道名下的 room (帖子 / 存档) 必须留成 room 节点: 它要被画进频道框, 收成直连线就出框了
    var ids = {}, human = false;
    (r.members || []).forEach(function (m) {
      if (m.role === 'monitor') return;   // monitor 不是图上节点, 也就不参与「两人 wizard 收成直连线」的判断
      var id = nodeIdOf(m.who);
      if (!id) return;
      ids[id] = true;
      if (m.who.kind !== 'wizard') human = true;
    });
    var ks = Object.keys(ids);
    if (human || ks.length !== 2) return null;
    var have = {};
    people.forEach(function (p) { have[p.target] = true; });
    return have[ks[0]] && have[ks[1]] ? ks : null;
  };
  // 节点状态 (wizard), 四选一 + 一个叠加属性:
  //  asleep  pane 不在 —— 休眠, 下一句话会由 daemon 重新拉起。
  //  blocked 轮没结束却停在审批上等人点 —— 本地审批框 / 弹窗 (服务端 parked) 或企微审批卡 (服务端 waiting): 在等人, 不在干活。
  //  working 真在跑。有注册表事实的 (known) 只认服务端的 busy (registry status / pane 转圈, 已排除 parked);
  //          只有没有事实的 (只在 room / 轮次里露过面的) 才退回转录推算的 runningUntil —— 它静默久了会误熄、也会因悬着的轮误亮。
  //  idle    pane 在、没在跑。
  //  冷 (coldOfNode) 不是状态而是叠加在 idle / asleep 上的属性: 提示缓存已超 TTL, 下一句要整段重写缓存 —— 节点填充变白 (空闲且冷 = 白底实线, 休眠且冷 = 白底虚线);
  //          working / blocked 不受影响 (它们正在用缓存 / 刚用过)。
  var stateOfNode = function (n) {
    if (n.kind === 'human') return '';
    if (!n.alive) return 'asleep';
    // parked 只认「registry idle + 悬着工具调用」(本地弹窗); 企微审批卡挂着 PreToolUse hook, registry 一直报 busy,
    // 那种只能看 daemon 手里的 pending (waiting) —— 漏了它, 卡在审批卡上的节点就画成「工作中」。
    if (n.parked || (n.waiting && n.waiting.length)) return 'blocked';
    var busy = n.known ? n.busy : (n.busy || (n.runningUntil && n.runningUntil > Date.now()));
    return busy ? 'working' : 'idle';
  };
  // 与 wizard_roster / chat_ask 冷门控同一口径 (服务端 cacheCold)。服务端只给 pane 在的 wizard 报 cacheCold; 休眠的没有这个事实,
  // 退回前端估计: 最近动静 (lastTs) 超过 5 分钟 (提示缓存最短的 TTL) 或根本没有动静记录 = 冷。
  var COLD_MS = 5 * 60000;
  var coldOfNode = function (n) {
    var st = stateOfNode(n);
    if (st !== 'idle' && st !== 'asleep') return false;
    if (n.cacheCold !== undefined) return !!n.cacheCold;
    return st === 'asleep' && (!n.lastTs || Date.now() - n.lastTs > COLD_MS);
  };
  // 刚结束: 空闲 (busy→idle) 后 FADE_MS 内, 节点从醒目色渐变回常态色。结束时刻 = 名册的 lastTs (空闲时它就是最后一次写盘, 即那一轮收口),
  // 所以页面重载 / 晚开页也能按「已过多久」补算剩余 fade, 不重播满程; 不另记状态、不给每个节点挂 JS 定时器 ——
  // 动画是 CSS (负 animation-delay 对齐进度), 世界视图 6s 一拍的重画顺带摘掉过期的 class。只认有注册表事实的 (known): 占位节点的 lastTs 是 room 动静, 不是收口。
  var FADE_MS = 180000;
  var fadeAtOf = function (n) {
    if (n.kind === 'human' || !n.known || !n.lastTs || stateOfNode(n) !== 'idle') return 0;
    var el = srvNow() - n.lastTs;
    return el >= 0 && el < FADE_MS ? n.lastTs : 0;
  };
  var ST_WORD = { working: '工作中', blocked: '等人审批 (停在审批框)', idle: '空闲', asleep: '休眠 (pane 不在, 下一句会重新拉起)' };
  var COLD_WORD = '缓存已冷 (下一句要重写缓存)';
  // 未读 = 服务端按当前查看 role 在该 room 的游标算的条数 (r.unread), 点开该 room 后在本机清零 (seenSeq 记下当时的 seq),
  // 之后只数点开之后新来的。正开着的 room 恒为 0。
  var SEEN_KEY = 'corps.role.seenSeq';
  var seenSeq = (function () { try { return JSON.parse(localStorage.getItem(SEEN_KEY) || '{}') || {}; } catch (e) { return {}; } })();
  var markSeen = function (id) {
    var r = roomById(id), q = r && r.last ? r.last.seq : 0;
    if (q > (seenSeq[id] || 0)) { seenSeq[id] = q; try { localStorage.setItem(SEEN_KEY, JSON.stringify(seenSeq)); } catch (e) { /* 无痕 */ } }
  };
  // 视角不在这间 room 里就没有「未读」: 服务端对非成员的游标是 0, 会把整本账都数成未读 (别人的 dm 也一屏红点), 前端只认视角自己是成员的 room。
  var viewerIn = function (r) {
    return (r.members || []).some(function (m) { return isRoleId(nodeIdOf(m.who)); });
  };
  var unreadOf = function (r) {
    if (D.roomId === r.id) { markSeen(r.id); return 0; }
    if (!viewerIn(r)) return 0;
    var n = r.unread || 0;
    return n ? Math.max(0, Math.min(n, (r.last ? r.last.seq : 0) - (seenSeq[r.id] || 0))) : 0;
  };
  var SVGNS = 'http://www.w3.org/2000/svg';
  // 节点统一大小 (外接圆半径 NODE_R), 聪明程度不再靠大小, 改用多边形边数 (见 polySides / polyPts): 半径进力模拟 (rOf) 与帽子的落点。
  var NODE_R = 10;
  var nodeR = function (p) { return NODE_R; };
  // 聪明程度 (服务端 shared/smarts.ts 按档位 tier 折好的 1~5 级) → 边数: 1 级三角形 · 2 级四边形 · 3 级五边形 · 4 级六边形 · 5 级 (ultra) 圆 = 边数的极限 (0 = 画圆)。
  // 没有档位 (老快照 / 模型不在档位表里) = 五边形 (中号, 与以前「都没有 = 中号」同口径); 聪明度不看模型家族。
  var polySides = function (p) {
    var lv = p.smarts && p.smarts.level;
    return lv >= 1 && lv <= 4 ? lv + 2 : lv === 5 ? 0 : 5;
  };
  // 正 n 边形顶点串: 奇数边尖朝上, 偶数边平顶朝上 (四边形 = 正放的方块, 不是菱形), 外接圆半径 r。
  var polyPts = function (n, r) {
    var off = n % 2 ? -90 : -90 + 180 / n;
    return Array.apply(null, Array(n)).map(function (_, i) {
      var a = (off + 360 * i / n) * Math.PI / 180;
      return (r * Math.cos(a)).toFixed(1) + ',' + (r * Math.sin(a)).toFixed(1);
    }).join(' ');
  };
  // 帽子要戴的「头顶」半径: 奇数边是尖 (外接圆半径), 偶数边是平顶 (内切圆半径 = r·cos(π/n)), 圆就是圆。
  var topR = function (n, r) { return n && n % 2 === 0 ? r * Math.cos(Math.PI / n) : r; };
  // 多边形元素串 (图 / 图例 / profile / 成员栏共用): sides=0 画圆; cls 可空。
  var polyEl = function (sides, r, cls) {
    var c = cls ? ' class="' + cls + '"' : '';
    return sides ? '<polygon' + c + ' points="' + polyPts(sides, r) + '"/>' : '<circle' + c + ' r="' + r + '"/>';
  };
  // 行内小图标: 聪明程度 = 边数, 无 smarts 同图规则画五边形; 档位文字 (+ 状态文字) 进 title。
  // 与关系图节点同一几何 (半径 NODE_R 的 .sh 多边形, viewBox 按节点坐标系, 20px ≈ 节点原尺寸) 且同一份 CSS 规则 (.rv-person.wizard.st-* .sh 与 .smi.st-* .sh 共用选择器): 休眠虚线 / 填充 / 描边随比例一致。st / cold 给了就着色: 成员栏用它取代原来的状态点; 不给 (profile facts 行) 就是中性灰。
  var smartsIcon = function (sm, st, cold, extra) {
    var t = [extra, smartsWord(sm)].filter(Boolean).join(' · ');
    var cls = 'smi' + (st ? ' st-' + st : '') + (cold ? ' cold' : '') + (st === 'working' ? ' go' : '');
    return '<svg class="' + cls + '" viewBox="-11.5 -11.5 23 23" width="20" height="20" role="img"' + (t ? ' aria-label="' + esc(t) + '"' : '') + '>' + (t ? '<title>' + esc(t) + '</title>' : '') + polyEl(polySides({ smarts: sm }), NODE_R, 'sh') + '</svg>';
  };
  // 聪明程度 1~5 用学历梯度表达 (小学生 … 专家教授), 不再露 `3/5`; 档位定义仍在 shared/smarts.ts, 这里只管展示。
  var EDU = { 1: ['🧒', '小学生'], 2: ['🎒', '初中生'], 3: ['🎓', '大学生'], 4: ['🔬', '研究生'], 5: ['👨‍🏫', '专家教授'] };
  var eduOf = function (sm) { return sm && EDU[sm.level] ? EDU[sm.level] : null; };
  // 聪明度只认档位 tier; 实际模型 (sm.note, 服务端附上) 只作附注, 不参与定级。
  var smartsWord = function (sm) { var e = eduOf(sm); return e ? e[0] + ' ' + e[1] + ' · 档位 ' + sm.tier + (sm.note ? ' · 模型 ' + sm.note : '') : ''; };
  // 没有档位就说「档位未知」并带上实际模型 —— 不猜档位。
  var smartsTip = function (nd) { return smartsWord(nd && nd.smarts) || (nd && nd.model ? '档位未知 · 模型 ' + nd.model : '档位未知'); };
  // 图上 room 胶囊里的字: 帖子 room 在频道框里, 名字本来就不带频道名 (见 topicName); 完整名在 tooltip。
  // 旧的频道 room (kind=channel) 现在只是只读存档, 名字前冠「存档 · 」(再配 .arch 的弱化样式)。
  var graphLabel = function (r) {
    var l = roomLabelOf(r);
    return isContainer(r) ? '存档 · ' + l : l;
  };
  // ── 频道框 ──
  // 频道不是 room, 但图上要把它名下的 room (topic room / 旧帖子 room / 存档频道 room) 框在一起。框 = 每个在**这个窗口里真有 room** 的频道一个
  // (窗口内一个 room 都没有的频道整框不出, 连标题一起隐藏); 里面只装「窗口内画出来的」room; 人 (wizard / 用户) 不进框, 布局时被推到框外。框不是节点: 它由一个看不见的 hub 节点 (id `c:<topic_id>`, 用虚拟边连着框内每个 room) 把
  // 一个频道的 room 聚在一起, 再按框内 room 的包围盒现算矩形 (gFrameBox); hub 不画、不参与碰撞, 虚拟边 (virt) 不画、不参与交叉 / 让点。
  var channelFrames = function (rooms) {
    var by = {}, order = [];
    var touch = function (id, name, host) {
      if (!by[id]) { by[id] = { id: 'c:' + id, cid: id, name: '', host: null, rooms: [] }; order.push(id); }
      var f = by[id];
      // 服务端的原始占位 (`chat:<id>`) 不算名字: 后面哪个来源有真名就用它。
      if (name && name !== 'chat:' + id && (!f.name || f.name === 'chat:' + id)) f.name = name;
      if (host && !f.host) f.host = host;
      return f;
    };
    (W.channels || []).forEach(function (c) { touch(c.id, c.name, c.host); });
    // room.channel.name 是读时算的 (可能已掺进 chatNames 的 cwd 自动名): 只把频道**自己那个 room 的人起 title**
    // 当名字用 (room_name 过的才算人起的名字); 帖子 room 的 title 是帖子名, 不能拿来命名频道。
    rooms.forEach(function (r) { if (r.channel && r.channel.id) touch(r.channel.id, isContainer(r) ? r.title : '', r.channel.host).rooms.push(r.id); });
    return order.filter(function (id) { return by[id].rooms.length; }).sort().map(function (id) {
      var f = by[id]; f.name = channelName(f.cid, f.name);
      // 框标题里的 👁 monitor: 框内各 room 的 perceptron 成员 (role=monitor), 按 target 去重 —— 同一个 monitor 服务本频道多个帖也只出现一次。
      var seen = {};
      f.mons = [];
      f.rooms.forEach(function (rid) {
        var r = roomById(rid);
        ((r && r.members) || []).forEach(function (m) {
          if (m.role !== 'monitor' || !m.who) return;
          var t = nodeIdOf(m.who);
          if (!t || seen[t]) return;
          seen[t] = true;
          f.mons.push({ target: t, name: m.name || nodeOf(t).name });
        });
      });
      return f;
    });
  };
  // 文字宽的估值 (12px 粗体): 汉字 / 全角 12.5, emoji 15, 其余 7。
  var textW = function (t) {
    return Array.from(String(t)).reduce(function (w, ch) { var c = ch.codePointAt(0); return w + (c > 0xffff ? 15 : c >= 0x2e80 ? 12.5 : 7); }, 0);
  };
  // 胶囊里 13px 字的宽度 (px): 汉字 / 全角 13, emoji 15, 其余 7.2。
  var gCharW = function (ch) { var c = ch.codePointAt(0); return c > 0xffff ? 15 : c >= 0x2e80 ? 13 : 7.2; };
  var gTextW = function (t) {
    return Array.from(String(t == null ? '' : t)).reduce(function (w, ch) { return w + gCharW(ch); }, 0);
  };
  // 胶囊每行名字的像素预算 (不含图标): 窄屏 ~9 个汉字, 宽屏 ~12 个汉字; 折两行合计比原来的单行上限更长。
  var gRoomLineW = function () { return (panelBox().w || 332) <= 420 ? 122 : 170; };
  // 名字折成至多两行 (按真字宽折断): 放得下一行就一行, 否则找让较长一行最短的折点 (两行尽量均衡,
  // 胶囊不会为第一行撑到满宽); 两行还放不下就第二行末尾截断加省略号。完整名留在 tooltip (<title>)。
  var roomLabelLines = function (label) {
    var maxW = gRoomLineW();
    var cs = Array.from(String(label == null ? '' : label));
    var totalW = gTextW(cs.join(''));
    if (totalW <= maxW || cs.length < 2) return [cs.join('')];
    var best = 0, bestMax = Infinity, w1 = 0;
    for (var k = 1; k < cs.length; k++) {
      w1 += gCharW(cs[k - 1]);
      if (w1 > maxW) break;
      var w2 = totalW - w1, mm = Math.max(w1, w2);
      if (w2 <= maxW && mm < bestMax) { bestMax = mm; best = k; }
    }
    if (best) return [cs.slice(0, best).join(''), cs.slice(best).join('')];
    var line = '', w = 0, i = 0;
    while (i < cs.length) { var cw = gCharW(cs[i]); if (w + cw > maxW && line) break; line += cs[i]; w += cw; i++; }
    var l2 = [], w2 = 0, ew = gCharW('…');
    while (i < cs.length) { var c2 = gCharW(cs[i]); if (w2 + c2 + ew > maxW) break; l2.push(cs[i]); w2 += c2; i++; }
    return [line, l2.join('') + '…'];
  };
  var clipText = function (t, n) { t = String(t); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
  // 框的标题: 频道名 + 领主冠 + 「领主」名 (频道绑的 host 身份就是领主; 没绑显示「未绑领主」; 冠是 FT_CROWN 占位字的位置上叠的小 svg, 见 syncFrameCrown) + 👁 monitor 名 (框内 room 的 perceptron, 去重; 没有就不出这段); 窄屏截得更短。w = 标题像素宽 (含 monitor 段, 框宽 minW 按它兜底)。
  var FT_CROWN = '\u3000';   // 全角空格: 标题文字里给领主冠留的位置 (测它的起点放冠)
  var frameTitle = function (f) {
    var narrow = (panelBox().w || 332) <= 420;
    var name = clipText(f.name, narrow ? 8 : 14);
    var host = f.host && f.host.name ? clipText(f.host.name, narrow ? 7 : 12) : '';
    var tail = host ? ' · ' + FT_CROWN + ' 领主 ' + host : ' · 未绑领主';
    var mons = (f.mons || []).map(function (m) { return { target: m.target, text: ' · 👁 ' + clipText(m.name, narrow ? 7 : 12) }; });
    return { name: name, tail: tail, bound: !!host, mons: mons, w: textW(name + tail + mons.map(function (m) { return m.text; }).join('')) };
  };
  var FR_PAD = 12, FR_HEAD = 26;   // 框离框内 room 的边距 / 顶部标题条高
  // 框的矩形: 框内 room 的包围盒 (胶囊 ±3 / ±16) 外扩 FR_PAD, 顶上多留标题条, 宽不小于标题 (框一定有 room: 空频道不出框)。
  // X / Y 把布局坐标映成屏幕坐标 (布局里传恒等), 边距是固定像素, 不随视野缩放。
  var gFrameBox = function (f, X, Y) {
    var minW = frameTitle(f).w + 24;
    var x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
    f.nodes.forEach(function (p) {
      var hh = (p.h || 26) / 2 + 3, hw = p.w / 2 + 3, x = X(p), y = Y(p);
      x0 = Math.min(x0, x - hw); x1 = Math.max(x1, x + hw); y0 = Math.min(y0, y - hh); y1 = Math.max(y1, y + hh);
    });
    x0 -= FR_PAD; x1 += FR_PAD; y0 -= FR_PAD + FR_HEAD; y1 += FR_PAD;
    return { x0: x0, x1: Math.max(x1, x0 + minW), y0: y0, y1: y1 };
  };
  // 这一轮想画的图 (纯数据, 不碰坐标): 节点 + 边, 边按身份去重。
  var graphModel = function (rooms, people, directs) {
    var nodes = [], links = [], seen = {}, have = {};
    rooms.forEach(function (r) {
      // 胶囊按真实字宽估 (13px: 汉字 13 / emoji 15 / ASCII 7.2), 名字折两行 (见 roomLabelLines);
      // 选中的 room 名字加粗 (见 CSS .rv-room.on > text), 字宽再 ×1.14, 胶囊跟着撑开, 免得字溢出边框 / 压到两侧 chevron.
      // 图标 (emoji / #️⃣) + 空格按 ~22px 估, 实际图标在 nodeHtml 里画。
      var label = graphLabel(r);
      var lines = roomLabelLines(label);
      var sel = !!D.roomId && D.roomId === r.id;
      var lineW = lines.reduce(function (m, l) { return Math.max(m, gTextW(l)); }, 0) * (sel ? 1.14 : 1);
      var w = Math.max(64, 8 + 22 + lineW + 10);
      var h = lines.length > 1 ? 40 : 26;
      nodes.push({ id: 'r:' + r.id, ref: r, label: label, lines: lines, isRoom: true, w: w, h: h, r: Math.max(w, 22) / 2 });
    });
    people.forEach(function (p) {
      have['p:' + p.target] = true;
      nodes.push({ id: 'p:' + p.target, ref: p, isRoom: false, w: 0, r: nodeR(p) });
    });
    var add = function (l) { if (!seen[l.key]) { seen[l.key] = true; links.push(l); } };
    rooms.forEach(function (r) {
      (r.members || []).forEach(function (m) {
        var pid = 'p:' + nodeIdOf(m.who);
        // host 边方向 = room → host (线从 room 出发, 箭头落在 host 的圆点边上); 普通成员边无向、同样粗细。
        // monitor 没有节点 (见 participants), 这里也就画不出它的边。
        if (have[pid]) add({ key: 'm|' + r.id + '|' + pid, a: 'r:' + r.id, b: pid, room: r.id, host: !!m.host });
      });
    });
    // 频道框: 每个频道一个 hub + 连向框内各 room 的虚拟边 (不画)。归属由框表达, 不再有「帖子 → 频道 room」的弱连线。
    var frames = channelFrames(rooms);
    frames.forEach(function (f) {
      nodes.push({ id: f.id, hub: true, ref: f, isRoom: false, w: 0, r: 0 });
      f.rooms.forEach(function (rid) { add({ key: 'f|' + f.id + '|' + rid, a: f.id, b: 'r:' + rid, room: rid, virt: true }); });
    });
    // 框与框之间再串一条虚拟边: 否则没有真实边连着的框 (只有孤立 host 的频道) 会被当成不连通块甩到图的远处。
    frames.forEach(function (f, i) { if (i) add({ key: 'f|' + frames[i - 1].id + '|' + f.id, a: frames[i - 1].id, b: f.id, room: '', virt: true }); });
    // 节点级 host: 在任一 room 里是 host 就戴礼帽 (边上不再有箭头)。
    var hostIds = {};
    links.forEach(function (l) { if (l.host) hostIds[l.b] = true; });
    nodes.forEach(function (n) { if (hostIds[n.id]) n.host = true; });
    (directs || []).forEach(function (d) {
      add({ key: 'd|' + d.room.id, a: 'p:' + d.pair[0], b: 'p:' + d.pair[1], room: d.room.id, direct: true, unread: unreadOf(d.room) > 0 });
    });
    return { nodes: nodes, links: links, frames: frames };
  };
  // 把 model 并进常驻节点表: 已有的沿用对象 (坐标 / 速度 / 钉子都在), 新的落在已就位邻居的旁边。
  // 图所在面板的尺寸: 每次 reconcile / viewBox 都现读 clientWidth 会把刚改的 DOM 强制同步排版一遍 (点 room 一次两趟, 24~116ms)。
  // 缓存一份, 由 ResizeObserver (尺寸真变了才触发) 刷新; 还没有缓存时读一次。
  var panelBox = function () {
    if (!S.panelBox) S.panelBox = { w: convsEl.clientWidth, h: convsEl.clientHeight };
    return S.panelBox;
  };
  // 图例的高度: 窄屏上它折成两行, 写死的余量会让第二行 (lead / 大小) 被压到底栏下面。量一次缓存, 面板尺寸变了 (panelBox 作废) 再量。
  var legendH = function () {
    if (S.lgBox !== S.panelBox || !S.lgH) {
      var e = convsEl.querySelector('.rv-legend');
      S.lgH = e ? e.offsetHeight : 0; S.lgBox = S.panelBox;
    }
    return S.lgH || 24;
  };
  var reconcileGraph = function (model) {
    var old = S.gnodes || {}, next = {}, fresh = [];
    var nb = {};
    model.links.forEach(function (l) { (nb[l.a] = nb[l.a] || []).push(l.b); (nb[l.b] = nb[l.b] || []).push(l.a); });
    model.nodes.forEach(function (n) {
      var o = old[n.id];
      if (o) { o.ref = n.ref; o.label = n.label; o.lines = n.lines; o.w = n.w; o.h = n.h; o.r = n.r; next[n.id] = o; } else { next[n.id] = n; fresh.push(n); }
    });
    var panelW = Math.max(240, (panelBox().w || 332) - 12);
    var panelH = Math.max(300, (panelBox().h || 620) - 30);
    var hw = Math.max(104, Math.min(panelW * 0.46, Math.sqrt(model.nodes.length) * 26));
    var hh = hw * Math.max(1.4, Math.min(2.2, panelH / panelW));
    fresh.forEach(function (n, i) {
      var ps = (nb[n.id] || []).map(function (id) { return next[id]; }).filter(function (p) { return p && p.x !== undefined; });
      var ang = (Object.keys(old).length + i) * 2.39996;
      if (ps.length) {
        var cx = 0, cy = 0;
        ps.forEach(function (p) { cx += p.x; cy += p.y; });
        n.x = cx / ps.length + Math.cos(ang) * 42; n.y = cy / ps.length + Math.sin(ang) * 42;
      } else { n.x = Math.cos(ang) * hw * 0.85; n.y = Math.sin(ang) * hh * 0.85; }
    });
    var gone = Object.keys(old).filter(function (id) { return !next[id]; }).length;
    S.gnodes = next;
    var links = model.links.map(function (l) { l.s = next[l.a]; l.t = next[l.b]; return l; });
    var lsig = links.map(function (l) { return l.key; }).sort().join(',');
    var changed = fresh.length > 0 || gone > 0 || lsig !== S.glsig;
    S.glsig = lsig;
    // 框: 每轮的 frame 对象是新的, 把 hub / 框内 room 解析成常驻节点 (坐标在节点上)。
    var frames = (model.frames || []).map(function (f) {
      f.hub = next[f.id];
      f.nodes = f.rooms.map(function (rid) { return next['r:' + rid]; }).filter(Boolean);
      f.set = {};
      f.nodes.forEach(function (n) { f.set[n.id] = true; });
      return f;
    });
    return { g: { nodes: model.nodes.map(function (n) { return next[n.id]; }), links: links, frames: frames, hw: hw, hh: hh }, changed: changed };
  };
  // 布局 = stress majorization (局部 SMACOF, 即 Graphviz neato 的做法): 任意两点的目标距离 = 图上的带权最短路,
  // 每一步把每个点挪到「让它与所有点的距离最接近目标」的位置 (权 1/d², 近处的关系说了算)。比之前的
  // 斥力 + 弹簧 + 交叉力 + 椭圆墙 + 随机多起点 (几项互相打架, 真实拓扑上 10~30 条交叉、叶子叠成一团、每次增量整图挪动)
  // 少了所有调不平的魔数: 一份确定的起点 (径向树) 跑到收敛就是结果, 增量从当前位置接着收敛, 只动该动的。
  // 节点不重叠由一个包围盒碰撞项单独负责 (含名字标签, 按缩放后的字号算)。
  var GK = 70;   // 一条普通边的目标长度 (像素, 间距倍数 S.gs = 1 时): 名字是 16px 字, 一个名字 ~70~100px 宽, 边要比它长一截
  var gDeg = function (g) {
    if (g._deg) return g._deg;
    var d = {};
    g.links.forEach(function (l) { if (l.virt) return; d[l.s.id] = (d[l.s.id] || 0) + 1; d[l.t.id] = (d[l.t.id] || 0) + 1; });
    return (g._deg = d);
  };
  // 边的目标长度: 枢纽的边要长到一圈放得下它所有的邻居 (每个邻居约占 44px 弧长, 名字上下错开), 否则叶子只能叠在一起;
  // room 胶囊比圆点宽, 边从胶囊中心出发, 补上胶囊的半宽; host 边略短, 让 host 贴着自己的 room。
  var gLen = function (g, l) {
    // 框内 room 到 hub 的虚拟边: 短, 让一个频道的 room 聚成一团 (不随间距倍数放大, 框才紧凑)。
    if (l.virt) return l.s.isRoom || l.t.isRoom ? (l.s.isRoom ? l.s : l.t).w * 0.3 + 28 : 120;
    var dg = gDeg(g), m = Math.max(dg[l.s.id] || 1, dg[l.t.id] || 1);
    var ex = (l.s.isRoom ? l.s.w / 2 - 10 : 0) + (l.t.isRoom ? l.t.w / 2 - 10 : 0);
    return (Math.max(GK, m * 44 / (2 * Math.PI)) * (l.host ? 0.85 : 1) + ex) * (S.gs || 1);
  };
  // 目标距离矩阵 (Floyd, n ≤ 一两百时几毫秒): 拓扑或 room 宽度没变就沿用上一份。不连通的块按「比最远还远一点」摆在旁边。
  var gPrep = function (g) {
    if (g._D) return g._D;
    var ns = g.nodes, n = ns.length, ix = {}, i, j, k;
    var key = ns.map(function (p) { return p.id + ':' + (p.w || 0) + ':' + (p.h || 0); }).join('|') + '#' + S.glsig + '@' + (S.gs || 1);
    if (S.gD && S.gD.key === key) return (g._D = S.gD.D);
    var D = new Float64Array(n * n).fill(Infinity);
    ns.forEach(function (p, i) { ix[p.id] = i; D[i * n + i] = 0; });
    g.links.forEach(function (l) {
      var a = ix[l.s.id], b = ix[l.t.id], L = gLen(g, l);
      if (a !== b && L < D[a * n + b]) { D[a * n + b] = L; D[b * n + a] = L; }
    });
    var E = D.slice();   // 直接相连的两点
    for (k = 0; k < n; k++) for (i = 0; i < n; i++) {
      var dik = D[i * n + k];
      if (dik === Infinity) continue;
      for (j = 0; j < n; j++) { var v = dik + D[k * n + j]; if (v < D[i * n + j]) D[i * n + j] = v; }
    }
    // 相连的两点按自己那条边的长度, 不让最短路改短: 否则 A–B 的边比 A–C–B 绕路还长时, 目标距离会被压成
    // 「C 正好在 A、B 连线上」, 三角形塌成一条线, 两条边叠在第三条上。
    for (i = 0; i < n * n; i++) if (E[i] !== Infinity && E[i] > D[i]) D[i] = E[i];
    var mx = 0;
    for (i = 0; i < n * n; i++) if (D[i] !== Infinity && D[i] > mx) mx = D[i];
    for (i = 0; i < n * n; i++) if (D[i] === Infinity) D[i] = mx * 0.6 + GK * 2;
    S.gD = { key: key, D: D };
    return (g._D = D);
  };
  // 布局坐标就是屏幕像素 (视野缩放 k = 1 时): 节点半径、名字字号都是固定像素 (人 / wizard 名字 GFS = 12px, room 胶囊 13px, 字号在 CSS .rv-nm / .rv-room text, 名字基线 y 见 nodeHtml),
  // 不随画布缩放; 画布大小只改变间距 —— 首排按面板大小把目标边长整体乘 S.gs (gFitScale)。
  var GFS = 12;
  var gNameMax = function () { return (panelBox().w || 332) <= 420 ? 9 : 11; };   // 名字最多几个字, 再长省略号 (窄屏更短)
  // 包围盒 [半宽, 半高, 中心下移] (像素): 人 = 圆点 + 下方名字, 圆点上方留 4 (选中环 / 视角箭头在左右); room = 胶囊 (单行 26 高 / 两行 40 高)。
  var gBox = function (p) {
    if (p.hub) return [0, 0, 0];
    if (p.isRoom) return [p.w / 2 + 3, (p.h || 26) / 2 + 3, 0];
    var hw = Math.max(p.r + 12, Math.min(gNameMax(), String((p.ref && p.ref.name) || '').length) * 0.29 * GFS + 3);
    var top = p.r + 4, bot = p.r + 5 + GFS;
    return [hw, (top + bot) / 2, (bot - top) / 2];
  };
  // 碰撞: 两个包围盒相交就沿穿透最浅的轴各退一半 (被钉住的不动, 另一个退全程)。
  var gCollide = function (g, s) {
    var ns = g.nodes, n = ns.length;
    var bs = ns.map(gBox);
    for (var a = 0; a < n; a++) for (var b = a + 1; b < n; b++) {
      var p = ns[a], q = ns[b], A = bs[a], B = bs[b];
      var dx = q.x - p.x, dy = (q.y + B[2]) - (p.y + A[2]);
      var ox = A[0] + B[0] - Math.abs(dx), oy = A[1] + B[1] - Math.abs(dy);
      if (ox <= 0 || oy <= 0) continue;
      var fp = p.fx == null, fq = q.fx == null;
      if (!fp && !fq) continue;
      var wp = fp && fq ? 0.5 : fp ? 1 : 0;
      if (ox < oy) { var mx = ox * s * (dx < 0 ? -1 : 1); p.x -= mx * wp; q.x += mx * (1 - wp); }
      else { var my = oy * s * (dy < 0 ? -1 : 1); p.y -= my * wp; q.y += my * (1 - wp); }
    }
  };
  // 框的碰撞 (只在有频道框时): ① 不属于某框的节点 (别的 room / 人 / wizard) 的包围盒压进了这个框, 沿「出框最近」的方向推出去 (被钉住的不动);
  // ② 两个框的矩形相交, 沿穿透最浅的轴把两边框内的 room 各退一半。框没有自己的坐标, 矩形每步由框内 room 现算 (gFrameBox)。
  var gFrameCollide = function (g, s) {
    var fs = g.frames;
    if (!fs || !fs.length) return;
    var ix = function (p) { return p.x; }, iy = function (p) { return p.y; };
    var rs = fs.map(function (f) { return gFrameBox(f, ix, iy); });
    // 视野缩到 1 以下 (窄屏塞频道框) 时, 节点形状 (圆的半径 / 名字宽度) 不跟着缩: 判「压进框」要按屏幕尺寸
    // 把节点包围盒放大 1/k, 否则框边会切掉一点圆点 (图上看是人贴/压在虚线上)。
    var vk = Math.max(0.5, Math.min(1, (S.gvNow && S.gvNow.k) || 1)), ik = 1 / vk;
    fs.forEach(function (f, i) {
      var R = rs[i];
      g.nodes.forEach(function (p) {
        if (p.hub || p.fx != null || f.set[p.id]) return;
        var b = gBox(p), cy = p.y + b[2], l = p.x - b[0] * ik, r = p.x + b[0] * ik, t = cy - b[1] * ik, d = cy + b[1] * ik;
        if (r <= R.x0 || l >= R.x1 || d <= R.y0 || t >= R.y1) return;
        // 只推到框边 (m = 穿透), 不额外加固定 10px 空隙: 加了它会每帧过冲 —— 这一帧被推出框 10px, 下一帧 gCollide
        // 把邻居推回来又被整段推出 20px, 60fps 下就是 +-10~20px 的抖动 (拖动时最明显)。不阻尼: 阻尼会让被两个
        // 约束夹住的人停在框内十几到几十像素 (实测 q50 12px), 全推反而每帧停在框边上 (实测 q50 1px)。
        var ex = [r - R.x0, R.x1 - l, d - R.y0, R.y1 - t], k = ex.indexOf(Math.min.apply(null, ex)), m = ex[k] * s;
        if (k === 0) p.x -= m; else if (k === 1) p.x += m; else if (k === 2) p.y -= m; else p.y += m;
      });
    });
    for (var a = 0; a < fs.length; a++) for (var c = a + 1; c < fs.length; c++) {
      var A = rs[a], B = rs[c];
      var ox = Math.min(A.x1, B.x1) - Math.max(A.x0, B.x0), oy = Math.min(A.y1, B.y1) - Math.max(A.y0, B.y0);
      if (ox <= 0 || oy <= 0) continue;
      // 窄长的面板 (手机 / 左栏) 优先上下错开、宽面板优先左右错开: 框很大, 沿面板的短边排会把图撑出画布。
      var horiz = g.hh >= g.hw ? ox < oy * 0.4 : ox < oy * 2.5, sg = horiz ? ((A.x0 + A.x1) < (B.x0 + B.x1) ? -1 : 1) : ((A.y0 + A.y1) < (B.y0 + B.y1) ? -1 : 1), m2 = (horiz ? ox : oy) * s / 2;
      var mv = function (f, dir) {
        f.nodes.forEach(function (p) { if (p.fx == null) { if (horiz) p.x += dir * m2; else p.y += dir * m2; } });
      };
      mv(fs[a], sg); mv(fs[c], -sg);
    }
  };
  // 边让点: 一个点离一条不以它为端点的边太近 (投影在线段内部) 就沿法线推到够远 —— stress 只管点对点的距离,
  // 不管点压在边上; 三角形挤扁时第三个点会躺在对边上, 边和点完全重叠看不出连着谁。只推点, 不动边的两端:
  // 枢纽是几十条边的端点, 每条都让它退一点会把整张图推着走。正好共线 (距离 0) 时按点的序号奇偶定往哪边推, 保持确定性。
  // 推离一条边可能又推到另一条边上 (点夹在两条边之间): 最多来回三遍, 直到一遍里没人再动。
  var gEdgeClear = function (g) {
    var ns = g.nodes, ls = g.links, moved = true;
    for (var pass = 0; pass < 3 && moved; pass++) {
      moved = false;
      for (var li = 0; li < ls.length; li++) {
        var l = ls[li], A = l.s, B = l.t, vx = B.x - A.x, vy = B.y - A.y, L2 = vx * vx + vy * vy;
        if (l.virt || L2 < 1) continue;
        var Ln = Math.sqrt(L2), nx = -vy / Ln, ny = vx / Ln;
        for (var i = 0; i < ns.length; i++) {
          var p = ns[i];
          if (p === A || p === B || p.fx != null || p.hub) continue;
          var t = ((p.x - A.x) * vx + (p.y - A.y) * vy) / L2;
          if (t <= 0.03 || t >= 0.97) continue;
          var d = (p.x - A.x - t * vx) * nx + (p.y - A.y - t * vy) * ny;
          var gap = (p.isRoom ? (p.h || 26) / 2 : p.r) + 6 - Math.abs(d);
          if (gap <= 0) continue;
          var m = gap * (d > 0.01 ? 1 : d < -0.01 ? -1 : (i % 2 ? 1 : -1));
          p.x += nx * m; p.y += ny * m; moved = true;
        }
      }
    }
  };
  // 一步: 每个点一次局部 SMACOF 更新 (Gauss–Seidel, 就地), alpha 决定这一步走多远; 被钉住 (拖动中) 的 fx/fy 不动。
  // g.anchor (拖动时): 每个点额外拴在拖动开始时的位置上, 权重 = 它全部 stress 权重 —— 离被拖点越远越不动;
  // 不拴的话 stress 只认相对距离, 拖一个点整张图会跟着平移。cs = 碰撞力度 (缺省随 alpha); rough = 不做边让点 (首排的粗排阶段, 先让 stress 把大形状排开, 早推会把点推过别的边)。返回这一步最大的位移, 供收敛判断。
  var gStep = function (g, alpha, cs, rough) {
    var ns = g.nodes, n = ns.length, mv = 0;
    if (n < 2) return 0;
    var D = gPrep(g), t = Math.min(1, alpha * 2.5), an = g.anchor;
    for (var i = 0; i < n; i++) {
      var p = ns[i];
      if (p.fx != null) { p.x = p.fx; p.y = p.fy; continue; }
      var sx = 0, sy = 0, sw = 0;
      for (var j = 0; j < n; j++) {
        if (j === i) continue;
        var q = ns[j], d = D[i * n + j], w = 1 / (d * d);
        var dx = p.x - q.x, dy = p.y - q.y, e = Math.sqrt(dx * dx + dy * dy);
        if (e < 0.01) { dx = 0.5 - Math.random(); dy = 0.5 - Math.random(); e = Math.sqrt(dx * dx + dy * dy); }
        sx += w * (q.x + d * dx / e); sy += w * (q.y + d * dy / e); sw += w;
      }
      if (an && an[p.id]) { sx += sw * an[p.id][0]; sy += sw * an[p.id][1]; sw *= 2; }
      var mx = (sx / sw - p.x) * t, my = (sy / sw - p.y) * t;
      p.x += mx; p.y += my;
      mv = Math.max(mv, Math.abs(mx), Math.abs(my));
    }
    gCollide(g, cs == null ? 1 : cs);
    gFrameCollide(g, cs == null ? 1 : cs);
    // 边让点是硬约束 (每步把压边的点整段推出去), 不随热量衰减: 软的话热量小时 stress 每帧往回拉一点, 又慢慢压回边上。
    if (!rough) gEdgeClear(g);
    return mv;
  };
  // 径向树起点: 每个连通块从度数最大的点 BFS, 子树按叶子数分扇区、按目标边长外推 —— 树上零交叉, stress 只需微调。
  var gRadialInit = function (g) {
    var ns = g.nodes, dg = gDeg(g), adj = {}, done = {}, offX = 0;
    g.links.forEach(function (l) { (adj[l.s.id] = adj[l.s.id] || []).push(l); (adj[l.t.id] = adj[l.t.id] || []).push(l); });
    var other = function (l, u) { return l.s === u ? l.t : l.s; };
    ns.slice().sort(function (a, b) { return (dg[b.id] || 0) - (dg[a.id] || 0) || (a.id < b.id ? -1 : 1); }).forEach(function (root) {
      if (done[root.id]) return;
      var kids = {}, q = [root], comp = [], leaves = {}, R = 0;
      done[root.id] = true;
      while (q.length) {
        var u = q.shift();
        comp.push(u); kids[u.id] = [];
        (adj[u.id] || []).slice().sort(function (a, b) { return (dg[other(a, u).id] || 0) - (dg[other(b, u).id] || 0); }).forEach(function (l) {
          var v = other(l, u);
          if (done[v.id]) return;
          done[v.id] = true; kids[u.id].push({ v: v, len: gLen(g, l) }); q.push(v);
        });
      }
      var count = function (u) { var k = kids[u.id]; return (leaves[u.id] = k.length ? k.reduce(function (s, c) { return s + count(c.v); }, 0) : 1); };
      var place = function (u, a0, a1, rad) {
        var at = a0;
        kids[u.id].forEach(function (c) {
          var w = (a1 - a0) * leaves[c.v.id] / leaves[u.id], mid = at + w / 2, r = rad + c.len;
          c.v.x = Math.cos(mid) * r; c.v.y = Math.sin(mid) * r; R = Math.max(R, r);
          place(c.v, at, at + w, r); at += w;
        });
      };
      count(root);
      root.x = 0; root.y = 0;
      place(root, -Math.PI, Math.PI, 0);
      comp.forEach(function (p) { p.x += offX + R; });
      offX += 2 * R + GK * 2;
    });
    var cx = 0;
    ns.forEach(function (p) { cx += p.x; });
    cx /= ns.length || 1;
    ns.forEach(function (p) { p.x -= cx; });
  };
  // 主轴转到面板的长边方向: 只转不缩, 距离一概不变 (左栏竖条 / 宽屏都填得满)。
  var gAlign = function (g) {
    var ns = g.nodes, n = ns.length;
    if (n < 3) return;
    var cx = 0, cy = 0, sxx = 0, syy = 0, sxy = 0;
    ns.forEach(function (p) { cx += p.x; cy += p.y; });
    cx /= n; cy /= n;
    ns.forEach(function (p) { var x = p.x - cx, y = p.y - cy; sxx += x * x; syy += y * y; sxy += x * y; });
    var rot = (g.hh >= g.hw ? Math.PI / 2 : 0) - 0.5 * Math.atan2(2 * sxy, sxx - syy), c = Math.cos(rot), s = Math.sin(rot);
    ns.forEach(function (p) { var x = p.x - cx, y = p.y - cy; p.x = x * c - y * s; p.y = x * s + y * c; });
  };
  // 图的画布 (像素): 面板减去标题行与图例 (legendH 量图例实际高度: 窄屏折两行时第二行不被压到底栏下)。
  var gPanel = function () {
    return { w: Math.max(240, (panelBox().w || 332) - 12), h: Math.max(260, (panelBox().h || 620) - 38 - legendH()) };
  };
  // 要多大的缩放才能把整张图 (节点中心 ± 各自的像素包围盒) 放进画布: 节点大小不缩, 只缩中心之间的距离。
  var gFitK = function (g, pn) {
    var x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9, el = 0, er = 0, et = 0, eb = 0;
    g.nodes.forEach(function (p) {
      var b = gBox(p);
      x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y);
      el = Math.max(el, b[0]); er = el; et = Math.max(et, b[1] - b[2]); eb = Math.max(eb, b[1] + b[2]);
    });
    if (!g.nodes.length) return { k: 1, cx: 0, cy: 0 };
    // 有频道框时按「节点包围盒 + 框矩形」的真实外框来定中心与缩放 (框在节点之外还有一圈边距和标题条, 只按节点中心算会让框被画布边切掉)。
    if ((g.frames || []).length) {
      var X0 = 1e9, X1 = -1e9, Y0 = 1e9, Y1 = -1e9, ix = function (p) { return p.x; }, iy = function (p) { return p.y; };
      g.nodes.forEach(function (p) {
        var b = gBox(p);
        X0 = Math.min(X0, p.x - b[0]); X1 = Math.max(X1, p.x + b[0]); Y0 = Math.min(Y0, p.y + b[2] - b[1]); Y1 = Math.max(Y1, p.y + b[2] + b[1]);
      });
      g.frames.forEach(function (f) { var b = gFrameBox(f, ix, iy); X0 = Math.min(X0, b.x0); X1 = Math.max(X1, b.x1); Y0 = Math.min(Y0, b.y0); Y1 = Math.max(Y1, b.y1); });
      return { k: Math.max(0.05, Math.min((pn.w - 28) / Math.max(1, X1 - X0), (pn.h - 28) / Math.max(1, Y1 - Y0))), cx: (X0 + X1) / 2, cy: (Y0 + Y1) / 2 };
    }
    var pad = 14, kx = (pn.w - 2 * pad - el - er) / Math.max(1, x1 - x0), ky = (pn.h - 2 * pad - et - eb) / Math.max(1, y1 - y0);
    return { k: Math.max(0.05, Math.min(kx, ky)), cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 };
  };
  // 间距随画布: 把整张图 (连同目标边长) 按「恰好放满画布」等比缩放, 夹在 0.8~2 倍之间 —— 再小就宁可让图溢出画布 (拖背景平移),
  // 也不把点挤到名字压在一起; 节点本身不缩放。
  var gFitScale = function (g) {
    var f = gFitK(g, gPanel()), s0 = S.gs || 1, s1 = Math.max(0.8, Math.min(2, s0 * f.k)), r = s1 / s0;
    if (Math.abs(r - 1) < 0.02) return false;
    g.nodes.forEach(function (p) { p.x = f.cx + (p.x - f.cx) * r; p.y = f.cy + (p.y - f.cy) * r; });
    S.gs = s1; g._D = null;
    return true;
  };
  // 首次出图: 径向树起点 → stress 跑到收敛 → 主轴对齐面板 → 按估计的标签尺寸再收一段 (碰撞跟上)。确定性, 同一张图每次一样。
  var gLayout = function (g) {
    if (g.nodes.length < 2) { g.nodes.forEach(function (p) { p.x = 0; p.y = 0; }); return; }
    S.gs = 1; g._D = null;
    gRadialInit(g);
    for (var i = 0; i < 300; i++) if (gStep(g, 0.4, undefined, true) < 0.05 && i > 20) break;
    gAlign(g);
    // 按画布定间距: 缩放 → 带碰撞排一段 (碰撞会把图撑大) → 再按画布缩放, 来回三轮, 让「放满画布」时名字不压在一起。
    for (var it = 0; it < 3; it++) {
      gFitScale(g);
      for (var k = 0; k < 60; k++) gStep(g, 0.4 * Math.pow(0.95, k), 0.5);
    }
    // 收尾: stress 步子逐渐收小, 碰撞保持全力 —— 最后由碰撞说了算, 名字标签不压在一起。
    for (var j = 0; j < 80; j++) gStep(g, 0.4 * Math.pow(0.95, j), 0.5);
  };
  // 常驻循环: alpha 逐帧衰减, 衰减到几乎为 0 就停帧; 拖动时 gtarget 把热量吊在 0.3 上。
  // 视野是否还是「整张图」(没缩放 / 平移过): 是的话 drawPos 每帧让视野跟着内容走 (见 gView)。
  var gUntouched = function () { return (S.gzoom || 1) === 1 && !S.gpx && !S.gpy; };
  var gLoop = function () {
    S.graf = 0;
    var g = S.g;
    if (!g || !S.gdom) return;
    gStep(g, Math.max(S.galpha || 0, S.gtarget || 0));
    S.galpha = (S.galpha || 0) * 0.97;
    drawPos(g);
    if (S.galpha > 0.012 || S.gtarget) S.graf = requestAnimationFrame(gLoop);
  };
  var gKick = function (alpha, hold) {
    S.galpha = Math.max(S.galpha || 0, alpha);
    if (hold) S.gtarget = alpha;
    if (!S.graf && S.gdom) S.graf = requestAnimationFrame(gLoop);
  };
  // 换到列表 / 离开图: 停帧, DOM 引用作废; 节点坐标留在 S.gnodes, 回到图时接着用。
  var gStop = function () {
    if (S.graf) cancelAnimationFrame(S.graf);
    S.graf = 0; S.gtarget = 0; S.gdom = null; S.gdrag = '';
  };
  var nodeOn = function (n) {
    if (n.hub) return false;
    return n.isRoom ? (!!D.roomId && D.roomId === n.ref.id) : isRoleId(n.ref.target);
  };
  var nodeCls = function (n) {
    if (n.isRoom) return 'rv-node rv-room' + (isContainer(n.ref) ? ' arch' : '') + (nodeOn(n) ? ' on' : '');
    var human = n.ref.kind === 'human';
    return 'rv-node rv-person ' + (human ? 'human' : 'wizard st-' + stateOfNode(n.ref) + (coldOfNode(n.ref) ? ' cold' : '') + (fadeAtOf(n.ref) ? ' fade' : '')) + (nodeOn(n) ? ' on' : '') + (n.ref.ghost ? ' ghost' : '');
  };
  // 名字过长用省略号收尾 (全名在节点 <title> 悬停里), 不再硬截成 `DavidDavi` 这种半截词。
  var clipName = function (t, n) { t = String(t); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
  // 帽子底边 y: 戴在「节点圆本身」(不是选中环) 头上 —— 底边两角落在圆弧上 (x = 半宽, 夹在 0.8r 内防小圆开方为负), 中段略陷进圆里, 所以按每个节点自己的半径算、无缝隙。
  var gearY = function (rr, hw) {
    var x = Math.min(hw, rr * 0.8);
    return -Math.sqrt(rr * rr - x * x);
  };
  // 一个节点只戴一顶: 领主冠 (steward) 优先, 否则 host / lead 都是「队长」戴队长帽, 都不是 = 光头。
  var gearOf = function (steward, host, lead) { return steward ? 'lord' : host || lead ? 'captain' : ''; };
  // 身份全集 (tooltip / 侧栏 / 名片共用一句): 领主 · 队长 (host / lead) —— 帽子只画一顶, 兼有的身份靠这行说清。
  var rankTip = function (steward, host, lead) {
    var cap = [host ? 'host' : '', lead ? 'lead' : ''].filter(Boolean).join(' / ');
    return [steward ? '👑 领主' : '', cap ? '队长 (' + cap + ')' : ''].filter(Boolean).join(' · ');
  };
  // 帽子素材 (hat-lord.svg / hat-captain.svg, viewBox 0 0 64 64) 内联成 path, 颜色全在 CSS class 里 (lb/lj/lr = 领主冠 · cd/cs/cb/cv/cg/cx = 队长帽)。
  // 领主冠: 金色皇冠 + 三颗珠 + 红宝石; 队长帽: 制帽 (绿帽身 / 高光 / 深绿帽带 / 深色帽檐 / 金徽章 + 星)。
  var CROWN_PARTS = '<path class="lb" d="M10 46L7 20L21 31L32 12L43 31L57 20L54 46Z"/><rect class="lb" x="9" y="46" width="46" height="9" rx="2.5"/><circle class="lj" cx="7" cy="18" r="3.4"/><circle class="lj" cx="32" cy="10" r="3.8"/><circle class="lj" cx="57" cy="18" r="3.4"/><circle class="lr" cx="32" cy="50.5" r="2.4"/>';
  var CAP_PARTS = '<path class="cd" d="M9 38C9 19 20 12 32 12C44 12 55 19 55 38Z"/><path class="cs" d="M16 30C17 22 23 18 30 17"/><rect class="cb" x="8" y="36" width="48" height="9" rx="2"/><path class="cv" d="M14 45H50C53 45 54 47 54 49.5C54 55 44 57 32 57C20 57 10 55 10 49.5C10 47 11 45 14 45Z"/><circle class="cg" cx="32" cy="29" r="6.4"/><polygon class="cx" points="32,24.4 33.1,27.5 36.4,27.6 33.8,29.6 34.7,32.7 32,30.9 29.3,32.7 30.2,29.6 27.6,27.6 30.9,27.5"/>';
  // bottom = 帽子最低点 (含描边) 在素材坐标里的 y, s = 图上的缩放 (帽宽约 12~13px, 固定像素), hw = 素材半宽 (算帽底两角落在圆弧哪里), vb = 小图标的裁切框。
  var HATS = {
    lord: { cls: 'rv-lord', parts: CROWN_PARTS, bottom: 56.2, s: 0.22, hw: 29.4, vb: '2 4 60 53' },
    captain: { cls: 'rv-captain', parts: CAP_PARTS, bottom: 58, s: 0.24, hw: 25.2, vb: '6 10 52 49' },
  };
  // 一顶帽子的 <g>: 底边中点落在 (x, y) —— 素材先平移到自己的底边中点, 再缩放。
  var hatAt = function (kind, x, y, s) {
    var h = HATS[kind];
    return '<g class="' + h.cls + '" transform="translate(' + x.toFixed(1) + ' ' + y.toFixed(1) + ') scale(' + (s || h.s) + ') translate(-32 -' + h.bottom + ')">' + h.parts + '</g>';
  };
  // 节点头顶: 底边贴圆上沿 (gearY), 略陷进圆里 .6px 无缝; 画在 .rv-body 外面, 不跟呼吸动画缩放。
  var headGear = function (rr, steward, host, lead) {
    var g = gearOf(steward, host, lead);
    return g ? hatAt(g, 0, gearY(rr, HATS[g].hw * HATS[g].s) + 0.6) : '';
  };
  // 小图标 (图例 / 侧栏 / 名片): 同一套素材的行内 svg, 与图上的帽子永远一致; h = 高 (px)。
  var gearIcon = function (kind, cls, h) {
    var t = HATS[kind], v = t.vb.split(' ').map(Number), hh = h || 11;
    return '<svg class="' + cls + ' ' + t.cls + '" viewBox="' + t.vb + '" width="' + (hh * v[2] / v[3]).toFixed(1) + '" height="' + hh + '" aria-hidden="true">' + t.parts + '</svg>';
  };
  // 成员栏的身份角标: 与图一致, 一顶帽子 (领主冠 > 队长帽), 全集进 title; host 时带 .gs-host 供样式 / 测试定位。
  var gearBadge = function (steward, host, lead) {
    var g = gearOf(steward, host, lead);
    return g ? '<span class="gs-gear' + (host ? ' gs-host' : '') + '" title="' + esc(rankTip(steward, host, lead) + (host ? ' — host: 本 room 里加入序最小的成员; 没点名的人话先唤醒它' : '')) + '">' + gearIcon(g, 'gs-ico', 11) + '</span>' : '';
  };
  var nodeHtml = function (n) {
    if (n.isRoom) {
      var r = n.ref;
      var un = unreadOf(r);
      var lines = n.lines && n.lines.length ? n.lines : [String(n.label != null ? n.label : roomLabelOf(r))];
      var h = n.h || 26, top = -h / 2, left = -n.w / 2 + 8;
      var icon = roomIcon(r);
      var iconW = gTextW(icon + ' ');
      var two = lines.length > 1;
      var spans = lines.map(function (line, i) {
        var x = i === 0 ? left : left + iconW;
        var y = two ? (i === 0 ? -3.5 : 12.5) : 4.7;
        return '<tspan x="' + x.toFixed(1) + '" y="' + y + '">' + esc((i === 0 ? icon + ' ' : '') + line) + '</tspan>';
      }).join(' ');
      var dot = un ? '<g class="rv-un"><circle cx="' + (n.w / 2 - 2).toFixed(1) + '" cy="' + top.toFixed(1) + '" r="' + (un > 9 ? 8 : 7) + '"/><text x="' + (n.w / 2 - 2).toFixed(1) + '" y="' + (top + 3).toFixed(1) + '" text-anchor="middle">' + (un > 99 ? '99+' : un) + '</text></g>' : '';
      return '<title>' + esc(roomLabelOf(r) + ' · ' + roomKindWord(r) + (isContainer(r) ? ' · 旧频道 room (只读存档)' : '') + (r.channel ? ' · 频道 ' + channelName(r.channel.id, r.channel.name) : '') + (un ? ' · 未读 ' + un + ' 条' : '') + (r.openDuties ? ' · 未决 duty ' + r.openDuties + ' 件' : '')) + '</title>' +
        '<rect x="' + (-n.w / 2).toFixed(1) + '" y="' + top.toFixed(1) + '" width="' + n.w.toFixed(1) + '" height="' + h.toFixed(1) + '" rx="9"/>' +
        '<text x="' + left.toFixed(1) + '" y="' + (two ? -3.5 : 4.7) + '">' + spans + '</text>' + dot;
    }
    var p = n.ref, human = p.kind === 'human', st = stateOfNode(p), rr = n.r;
    var sides = human ? 0 : polySides(p);
    // 本体 (sh) 按聪明程度画 n 边形 (n=0 → 圆), 填色 / 虚线 / 白底都走同一个 .sh 样式, 与形状无关; 选中不再有圆环也不改描边, 只靠名字蓝色加粗 (.on)。
    var shape = function (cls, grow) {
      return polyEl(sides, rr + grow, cls);
    };
    // 命中区: 形状本身只有 14~20px, 用户按的是「这个节点」而不是那个小多边形 —— 再垫一个透明圆,
    // 否则点在图形与名字之间的空隙只落到 svg 上 (被当成拖背景), 看着就是「点不动」。
    var tap = '<circle class="rv-tap" r="' + (rr + 8) + '"/>';
    // 用户不画圆: 一个 👤 emoji + 名字 (多位用户靠名字分辨); 选中与否只靠名字蓝色加粗 (.on)。
    if (human) return '<title>' + esc(p.name + ' · 用户') + '</title>' + tap +
      '<g class="rv-body"><text class="rv-emo" y="5.5" text-anchor="middle">👤</text></g>' +
      '<text class="rv-nm" y="' + (rr + 13) + '" text-anchor="middle">' + esc(clipName(p.name, gNameMax())) + '</text>';
    var tip = [p.name, ST_WORD[st], coldOfNode(p) ? COLD_WORD : '', fadeAtOf(p) ? '刚结束 (' + Math.ceil((FADE_MS - (srvNow() - fadeAtOf(p))) / 60000) + ' 分钟内渐隐)' : '', rankTip(p.steward, n.host, p.lead), smartsTip(p)].filter(Boolean).join(' · ');
    return '<title>' + esc(tip) + '</title>' + tap +
      '<g class="rv-body">' + shape('sh', 0) + '</g>' + headGear(topR(sides, rr), p.steward, n.host, p.lead) +
      '<text class="rv-nm" y="' + (rr + 13) + '" text-anchor="middle">' + esc(clipName(p.name, gNameMax())) + '</text>';
  };
  // 选中 room 时只有「当前 role → 该 room」那条 (直连线则是它自己) 是 .on.sel; 该 room 的其余成员边保持普通灰, 不抢「哪条是选中的 edge」。
  // role 不是成员 (旧链接) 时没有这条边, 只有 room 节点 .on。
  var edgeCls = function (l) {
    var sel = !!D.roomId && D.roomId === l.room && (l.direct || isRoleId(String(l.b).slice(2)));
    return 'rv-edge' + (l.host ? ' host' : '') + (l.direct ? ' direct' : '') + (l.direct && l.unread ? ' unread' : '') +
      (sel ? ' on sel' : '');
  };
  // 频道框配色: 对频道 id 做稳定 hash 取色相 —— 同一频道每次加载颜色不变, 不同频道可辨;
  // 填充压到 7% 不压住框内胶囊与虚线, 描边 50% 够分辨。
  var channelTint = function (cid) {
    var h = 0;
    for (var i = 0; i < cid.length; i++) h = (h * 31 + cid.charCodeAt(i)) >>> 0;
    // 黄金角散布: 相近的 id 也会落到相隔很远的色相上 (直接取模会挤在相邻的绿/黄)。
    var hue = Math.round((h * 137.508) % 360);
    return { fill: 'hsla(' + hue + ', 62%, 62%, .07)', stroke: 'hsla(' + hue + ', 46%, 52%, .5)' };
  };
  // 频道框的 tooltip 与矩形 (标题文字在上层, 见 syncGraphDom); 矩形的坐标每帧由 drawPos 设。
  var frameHtml = function (f) {
    return '<title>' + esc('频道 ' + f.name + (f.host && f.host.name ? ' · 领主 ' + f.host.name : ' · 未绑领主') + ' · ' + f.nodes.length + ' 个 room') + '</title>' +
      '<rect rx="14"/>';
  };
  // 增量同步 DOM: 没了的删, 新的建, 其余只在内容 / class 变了时才写。
  var syncGraphDom = function (svg, g) {
    var dom = S.gdom;
    var layer = function (c) { return svg.querySelector('.' + c); };
    var ids = {}, ks = {}, fids = {};
    // hub 节点与虚拟边只参与布局, 不进 DOM; 频道框单独一层 (rv-gframes), 画在最底下。
    var nodes = g.nodes.filter(function (n) { return !n.hub; }), links = g.links.filter(function (l) { return !l.virt; });
    nodes.forEach(function (n) { ids[n.id] = true; });
    links.forEach(function (l) { ks[l.key] = true; });
    (g.frames || []).forEach(function (f) { fids[f.id] = true; });
    Object.keys(dom.frames).forEach(function (id) { if (!fids[id]) { dom.frames[id].remove(); dom.frames[id]._tx.remove(); if (dom.frames[id]._cr) dom.frames[id]._cr.remove(); delete dom.frames[id]; } });
    // 框 = 底层的一个 <g> (矩形 + tooltip) + 标题文字另放在边的上面一层 (rv-gftl): 边穿过标题时字不被线划掉, 字带一圈底色描边。
    (g.frames || []).forEach(function (f) {
      var e = dom.frames[f.id];
      if (!e) {
        e = document.createElementNS(SVGNS, 'g');
        e.setAttribute('data-channel', f.cid);
        var tint = channelTint(f.cid);
        e.style.setProperty('--cf', tint.fill);
        e.style.setProperty('--cs', tint.stroke);
        e._tx = document.createElementNS(SVGNS, 'text');
        layer('rv-gframes').appendChild(e);
        layer('rv-gftl').appendChild(e._tx);
        dom.frames[f.id] = e;
      }
      if (e.getAttribute('class') !== 'rv-frame') e.setAttribute('class', 'rv-frame');
      var h = frameHtml(f), t = frameTitle(f);
      if (e._h !== h) { e._h = h; e.innerHTML = h; e._rc = e.querySelector('rect'); }
      var th = '<tspan class="fn">' + esc(t.name) + '</tspan><tspan class="fh' + (t.bound ? '' : ' none') + '">' + esc(t.tail) + '</tspan>' +
        (t.mons || []).map(function (m) { return '<tspan class="fm" data-mon="' + esc(m.target) + '">' + esc(m.text) + '</tspan>'; }).join('');
      if (e._tx._h !== th) { e._tx._h = th; e._tx.setAttribute('class', 'rv-ftl'); e._tx.innerHTML = th; }
      // 领主冠: 绑了领主才有; 与标题文字同层, 位置每帧跟着文字走 (见 drawPos)。
      if (t.bound && !e._cr) { e._cr = document.createElementNS(SVGNS, 'g'); e._cr.setAttribute('class', 'rv-ftcrown'); e._cr.innerHTML = hatAt('lord', 0, 0, 0.2); layer('rv-gftl').appendChild(e._cr); }
      if (!t.bound && e._cr) { e._cr.remove(); e._cr = null; }
      if (!e._tx.onclick) e._tx.onclick = function (ev) {
        var el = ev.target && ev.target.closest ? ev.target.closest('[data-mon]') : null;
        if (!el || S.gmoved) return;
        // 这一下已经由 pointerup 处理过了 (按下时的那颗 chip): 别再切一次, pushNav 会多压一层历史。
        if (Date.now() - (S.gchipAt || 0) < 500) return;
        ev.stopPropagation();
        goRole(el.getAttribute('data-mon'));   // 与点击图里那个 monitor 节点同一个动作
      };
    });
    Object.keys(dom.nodes).forEach(function (id) { if (!ids[id]) { dom.nodes[id].remove(); delete dom.nodes[id]; } });
    Object.keys(dom.edges).forEach(function (k) {
      if (ks[k]) return;
      dom.edges[k].ln.remove(); if (dom.edges[k].hit) dom.edges[k].hit.remove();
      delete dom.edges[k];
    });
    links.forEach(function (l) {
      var d = dom.edges[l.key];
      if (!d) {
        d = { ln: document.createElementNS(SVGNS, 'line'), hit: null };
        layer('rv-gedges').appendChild(d.ln);
        // 每条边 (成员边 / 直连线) 都叠一条透明粗线当点击区: 点边 = 切换这个 room 的选中 (选中的再点 = 取消选中)。
        d.hit = document.createElementNS(SVGNS, 'line');
        d.hit.setAttribute('class', 'rv-hit');
        d.hit.setAttribute('data-link', l.room);
        d.hit.setAttribute('data-edge', l.key);
        d.hit.onclick = function () { if (S.gmoved) return; graphToggleRoom(l.room); };
        layer('rv-ghits').appendChild(d.hit);
        dom.edges[l.key] = d;
      }
      d.l = l;
      var c = edgeCls(l);
      if (d.ln.getAttribute('class') !== c) d.ln.setAttribute('class', c);
    });
    nodes.forEach(function (n) {
      var e = dom.nodes[n.id];
      if (!e) {
        e = document.createElementNS(SVGNS, 'g');
        if (n.isRoom) { e.setAttribute('data-room', n.ref.id); e.onclick = function () { if (S.gmoved) return; graphToggleRoom(n.ref.id); }; }
        else { e.setAttribute('data-node', n.ref.target); e.onclick = function () { if (S.gmoved) return; goRole(n.ref.target); }; }
        layer('rv-gnodes').appendChild(e);
        dom.nodes[n.id] = e;
      }
      var c = nodeCls(n);
      if (e.getAttribute('class') !== c) e.setAttribute('class', c);
      // fade 的进度 = 结束时刻到现在已过多久 (负 delay); 新一轮收口 (fadeAt 变了) 才重设, 平时不碰样式。
      var fa = n.isRoom ? 0 : fadeAtOf(n.ref);
      if (e._fa !== fa) {
        e._fa = fa;
        if (fa) e.style.setProperty('--fd', '-' + Math.max(0, srvNow() - fa) + 'ms'); else e.style.removeProperty('--fd');
      }
      var h = nodeHtml(n);
      if (e._h !== h) { e._h = h; e.innerHTML = h; }
    });
    // 选中的节点 (含它两侧的 < >) 提到最上层: 邻近节点名字的白色描边 (paint-order: stroke) 否则会盖住 chevron 的一截。
    // 只在有选中节点后面还跟着别的节点时才挪 (新节点按创建顺序排在后面), 平时不动 DOM。
    var nodesLayer = layer('rv-gnodes'), picked = nodes.filter(nodeOn).map(function (n) { return dom.nodes[n.id]; }).filter(Boolean);
    var buried = picked.some(function (e) { var nx = e.nextElementSibling; return !!nx && picked.indexOf(nx) < 0; });
    if (buried) picked.forEach(function (e) { nodesLayer.appendChild(e); });
  };
  var bindGraph = function (svg) {
    if (!svg) return;
    // 指针 → 布局坐标: drawPos 的逆 (viewBox 与像素 1:1, 只需扣掉 svg 的位置)。
    var toWorld = function (e) {
      var v = S.gvNow, rc = svg.getBoundingClientRect();
      if (!v) return { x: 0, y: 0 };
      return { x: (e.clientX - rc.left - v.ox) / v.k + v.cx, y: (e.clientY - rc.top - v.oy) / v.k + v.cy };
    };
    var start = null;
    svg.onpointerdown = function (e) {
      // 频道框标题里的 👁 chip 只认「点」, 不从它起手拖动: 以前它走通用路径, 手抖 4px 就被判成拖背景 (S.gmoved),
      // 随后的 click 被吞掉 —— 真人点 chip 手都会抖几像素, 看着就是「点不动」。这里直接不起拖, click 照常触发。
      var chipEl = e.target.closest ? e.target.closest('[data-mon]') : null;
      if (chipEl) {
        // 记下按下时的那颗 chip: 图很可能还在收敛 (坐标在动), 到 pointerup 时 chip 已经挪开、click 落空 ——
        // 所以判定放在 pointerup, 按「按下的那颗 chip」走, 不按抬起处命中的元素走。
        start = null; S.gmoved = false; S.gdrag = '';
        S.gchip = { mon: chipEl.getAttribute('data-mon'), x: e.clientX, y: e.clientY };
        return;
      }
      S.gchip = null;
      var el = e.target.closest ? e.target.closest('[data-node],[data-room]') : null;
      var node = el && el.getAttribute('data-node'), room = el && el.getAttribute('data-room');
      start = { id: node ? 'p:' + node : room ? 'r:' + room : '', el: el,
        x: e.clientX, y: e.clientY, px: S.gpx || 0, py: S.gpy || 0 };
      S.gmoved = false;
      S.gdrag = start.id;
      // 不能在这里 capture: 指针捕获会把随后的 click 改派给 svg, 节点上的点开就失灵了。
      // 等真的开始拖了再捕获。
    };
    svg.onpointermove = function (e) {
      if (!start) return;
      var dx = e.clientX - start.x, dy = e.clientY - start.y;
      if (!S.gmoved && dx * dx + dy * dy < 16) return;
      if (!S.gmoved) {
        try { svg.setPointerCapture(e.pointerId); } catch (err) { /* 老浏览器 */ }
        // 拖节点: 其余点拴在此刻的位置上 (见 gStep 的 anchor), 只有近邻被带着走。
        if (start.id && S.g) { var an = {}; S.g.nodes.forEach(function (p) { an[p.id] = [p.x, p.y]; }); S.g.anchor = an; }
      }
      S.gmoved = true;
      // 拖动期间只改这一处, 不重建 DOM —— 重建会把指针捕获和这次拖拽一起丢掉。
      if (start.id) {
        var w = toWorld(e);
        // 抓住的节点钉在指针上, 热量吊在 0.3: 邻居被弹簧 / 斥力带着走; 松手后放开它继续松弛。
        var node = S.gnodes && S.gnodes[start.id];
        if (node) {
          node.x = w.x; node.y = w.y; node.fx = w.x; node.fy = w.y;
          gKick(0.3, true);
        }
      } else {
        // 平移: 像素直接加到平移量上 (viewBox 与像素 1:1)。
        S.gpx = start.px + dx || 0.001;   // 拖回原点也算动过 (0 会被当成「没平移」, 视野又开始跟内容)
        S.gpy = start.py + dy;
        if (S.g) drawPos(S.g);
      }
    };
    var stop = function (e) {
      // 按下的是一颗 👁 chip: 抬起时离按下处 24px 以内就算点它 (图在动也点得中)。
      if (S.gchip) {
        var ch = S.gchip; S.gchip = null;
        var cdx = (e.clientX || 0) - ch.x, cdy = (e.clientY || 0) - ch.y;
        if (e.type !== 'pointercancel' && cdx * cdx + cdy * cdy < 576) {
          S.gchipAt = Date.now();
          goRole(ch.mon);
        }
      }
      var held = start && start.id && S.gnodes && S.gnodes[start.id];
      start = null;
      S.gdrag = '';
      try { svg.releasePointerCapture(e.pointerId); } catch (err) { /* 已释放 */ }
      // 放开钉子, 热量不再吊着: 它和邻居在力的作用下自然落定。
      if (held) { held.fx = null; held.fy = null; }
      if (S.g) S.g.anchor = null;
      S.gtarget = 0;
      gKick(0.15);
    };
    svg.onpointerup = stop;
    svg.onpointercancel = stop;
    svg.onwheel = function (e) {
      e.preventDefault();
      var z = Math.max(0.35, Math.min(4, (S.gzoom || 1) * (e.deltaY < 0 ? 1.12 : 0.89)));
      // 以画布中点为不动点缩放: 平移量跟着同比缩放。只缩放中心之间的距离, 节点 / 字号不变。
      var f = z / (S.gzoom || 1);
      S.gzoom = z; S.gpx = (S.gpx || 0) * f; S.gpy = (S.gpy || 0) * f;
      if (S.g) drawPos(S.g);
    };
    // 双击 = 复位视野并整图重排 (拖乱了 / 增量攒多了时回到确定的那一份)。
    svg.ondblclick = function () { S.gzoom = 1; S.gpx = 0; S.gpy = 0; S.gfit = true; S.grelayout = true; renderGraph(); };
    svg.onclick = function () { setTimeout(function () { S.gmoved = false; }, 0); };
  };
  // 视野: svg 的 viewBox 恒等于它的像素尺寸 (1 单位 = 1 像素), 节点半径 / 名字字号 / 线宽 / 箭头都是固定像素;
  // 视野缩放 (k) 与平移只作用在节点中心的坐标上 —— 屏幕坐标 = (布局坐标 − 中心) × k + 画布中点 + 平移。
  // 取景只在首次出图 / 双击重排 / 画布尺寸变化时算一次, 之后不再跟着内容跑 (否则谁动一下整张图就重新居中, 看着像自己往左滑)。
  // k 夹在 0.95~1: 不放大, 也几乎不缩 ——
  // 节点和字是固定像素, 再缩只会把名字压到一起; 画布实在放不下 (手机上三十几个节点) 就溢出, 拖背景平移看其余部分;
  // 例外: 有频道框时下限放到 0.8 —— 一个框刚好比画布宽一点时宁可按比例缩进画布, 也别把虚线框切在画布边上 (框是频道边界, 切一半看着像少个频道);

  // 视野 = 取景 (v0) 叠加用户的缩放 (S.gzoom) 与平移 (S.gpx / S.gpy, 像素): 平移永远由用户拖背景决定, 图不会自己滑。
  // 以前是「没缩放/平移过就每帧按内容重算」: 布局还在收敛时包围盒每帧都变 → 中心与缩放跟着变, 整张图自己在滑。
  var gViewFit = function (f, pn, frames, rescue) {
    // 窄屏 (手机 / 左栏) 上的频道框: 宁可缩到 0.8 也要整个框进画布 (不让虚线框被画布边切掉); 宽屏不变。
    // rescue = 兜底修正 (见 gRescueView): 内容确实放不下时允许再缩一些, 也要让框 (和它的标题条) 整个进画布。
    var kmin = rescue ? 0.55 : ((frames || []).length && pn.w < 420 ? 0.8 : 0.95);
    return { k: Math.max(kmin, Math.min(1, f.k)), cx: f.cx, cy: f.cy };
  };
  // 取景只做一次 (首次出图 / 双击重排 / 画布尺寸变了): 不再按内容每帧重算 —— 以前谁动一下 (拖节点、来一条新消息)
  // 整张图就跟着重新居中/缩放, 看起来就是自己在往左滑。现在视野由用户拖背景平移 (S.gpx / S.gpy) 与滚轮缩放控制。
  var gView = function (g) {
    var pn = gPanel();
    if (!S.gv0) S.gv0 = gViewFit(gFitK(g, pn), pn, g.frames);
    var v0 = S.gv0;
    return { w: pn.w, h: pn.h, k: v0.k * (S.gzoom || 1), cx: v0.cx, cy: v0.cy, ox: pn.w / 2 + (S.gpx || 0), oy: pn.h / 2 + (S.gpy || 0) };
  };
  // 取景兜底: 首帧取的景是那一刻的包围盒, 之后布局还在收敛 / 又来了 room 或频道框, 内容就长出了画布 ——
  // 最上面那个框的标题条 (连着 👁 chip) 被推到画布上边界之外, 既看不见也点不到。
  // 这里只做一次性修正: 发现框出了画布就按当前内容重新取一次景; 用户自己平移 / 缩放过就完全不动 (视野归用户)。
  // 不动「每帧按内容重算视野」—— 那会让整张图自己在滑 (见 gViewFit 上面的注释)。
  var gRescueView = function (g) {
    if (S.gpx || S.gpy || (S.gzoom || 1) !== 1) return false;
    var pn = gPanel(), v = gView(g);
    var X = function (p) { return (p.x - v.cx) * v.k + v.ox; }, Y = function (p) { return (p.y - v.cy) * v.k + v.oy; };
    var cut = false;
    (g.frames || []).forEach(function (f) {
      var b = gFrameBox(f, X, Y);
      if (b.x0 < -1 || b.y0 < -1 || b.x1 > v.w + 1 || b.y1 > v.h + 1) cut = true;
    });
    if (!cut) return false;
    S.gv0 = gViewFit(gFitK(g, pn), pn, g.frames, true);
    return true;
  };
  var drawPos = function (g) {
    var dom = S.gdom, svg = convsEl.querySelector('.rv-graph');
    if (!dom || !svg) return;
    if (!S.gdrag) gRescueView(g);   // 正在拖节点时不动视野
    var v = gView(g), box = '0 0 ' + v.w + ' ' + v.h;
    if (svg.getAttribute('width') !== String(v.w)) svg.setAttribute('width', v.w);
    if (svg.getAttribute('height') !== String(v.h)) svg.setAttribute('height', v.h);
    if (svg.getAttribute('viewBox') !== box) svg.setAttribute('viewBox', box);
    S.gvNow = v;
    var X = function (p) { return (p.x - v.cx) * v.k + v.ox; }, Y = function (p) { return (p.y - v.cy) * v.k + v.oy; };
    g.nodes.forEach(function (p) {
      var e = dom.nodes[p.id];
      if (e) e.setAttribute('transform', 'translate(' + X(p).toFixed(1) + ' ' + Y(p).toFixed(1) + ')');
    });
    (g.frames || []).forEach(function (f) {
      var e = dom.frames[f.id];
      if (!e || !e._rc) return;
      var b = gFrameBox(f, X, Y);
      e._rc.setAttribute('x', b.x0.toFixed(1)); e._rc.setAttribute('y', b.y0.toFixed(1));
      e._rc.setAttribute('width', (b.x1 - b.x0).toFixed(1)); e._rc.setAttribute('height', (b.y1 - b.y0).toFixed(1));
      e._tx.setAttribute('x', (b.x0 + 11).toFixed(1)); e._tx.setAttribute('y', (b.y0 + 18).toFixed(1));
      if (e._cr) {
        // 冠落在占位字的位置上: 量占位字的起点 (字体 / 缩放不同, 量比估准); 量不到 (还没排版) 就先藏起来。
        var at = e._tx.textContent.indexOf(FT_CROWN), pos = null;
        try { pos = at >= 0 ? e._tx.getStartPositionOfChar(at) : null; } catch (er) { pos = null; }
        if (pos) { e._cr.removeAttribute('display'); e._cr.setAttribute('transform', 'translate(' + (pos.x + 6.5).toFixed(1) + ' ' + (b.y0 + 19).toFixed(1) + ')'); }
        else e._cr.setAttribute('display', 'none');
      }
    });
    Object.keys(dom.edges).forEach(function (k) {
      var d = dom.edges[k], l = d.l;
      if (!l || !l.s || !l.t) return;
      var sx = X(l.s), sy = Y(l.s), ex = X(l.t), ey = Y(l.t);
      [d.ln, d.hit].forEach(function (ln) {
        if (!ln) return;
        ln.setAttribute('x1', sx.toFixed(1)); ln.setAttribute('y1', sy.toFixed(1));
        ln.setAttribute('x2', ex.toFixed(1)); ln.setAttribute('y2', ey.toFixed(1));
      });
    });
  };
  // 面板尺寸变了 (窗口缩放 / 旋转屏 / 左栏宽度变): 画布跟着撑满, 间距按新画布重定 (gFitScale, 节点大小不变),
  // 补一点热量让碰撞 / 边让点重新落定; 不重排、不重建。
  var fitToPanel = function (g) {
    var pn = gPanel(), key = pn.w + 'x' + pn.h;
    if (S.gpanel === key) return false;
    var had = !!S.gpanel;
    S.gpanel = key;
    S.gv0 = null;   // 画布尺寸变了: 取景重算一次 (唯一的「自己动」的合法时机之外, 视野不跟着内容跑)
    if (had && gFitScale(g)) gKick(0.2);
    return true;
  };
  var GRAPH_LEGEND = '<div class="rv-legend">' +
    '<span><i class="lg wz working"></i>工作中</span><span title="停在审批框 / 弹窗上等人点"><i class="lg wz blocked"></i>等审批</span>' +
    '<span><i class="lg wz idle"></i>空闲</span><span title="工作刚结束 (busy→idle): 3 分钟内从橙色渐变回空闲色"><i class="lg wz fresh"></i>刚结束</span><span title="pane 不在, 下一句话会重新拉起"><i class="lg wz asleep"></i>休眠</span>' +
    '<span title="叠加属性: 提示缓存已超 TTL, 下一句要重写缓存。空闲 / 休眠的节点都会变白 (休眠的服务端不报缓存, 按最近动静超过 5 分钟估); 工作中 / 等审批不受影响"><i class="lg wz cold"></i>缓存冷</span>' +
    '<span><span class="lgemo">👤</span>用户</span><span title="room 图标: 多人群聊 (绑定的群 / 多人 room, 有人参与)"><span class="lgemo">👥</span>群聊</span><span title="room 图标: 人与 agent 的单聊 (绑定的单聊)"><span class="lgemo">💬</span>单聊</span><span title="虚线框 = 一个频道: 框住它名下的 room (帖子 room / 存档频道 room); 标题 = 频道名 + 领主冠 + 领主 (频道没有自己的 room, 只绑一个领主身份)"><i class="lg frm"></i>频道</span><span title="room 图标: 帖子 (频道下某个 topic 帖的评论区, 一帖一个 room)"><span class="lgemo">' + POST_ICON + '</span>帖子</span><span title="旧频道 room: 改造前的频道 room, 现为只读存档 (淡色虚线胶囊), 画在频道框里"><span class="lgemo">#️⃣</span>存档</span><span title="room 图标: 只有 agent 的 room (dm / 临时多人)"><span class="lgemo">' + WZ.tierEmoji() + '</span>agent room</span><span title="领主冠: 绑定一块领地 (项目目录) 的那一位 —— 所在聊天此刻的领主分身; 一个节点只戴一顶, 领主优先 (即使它同时是队长)">' + gearIcon('lord', 'lglord') + '领主</span>' +
    '<span title="队长帽: 本 room 的 host (加入序最小的 agent; 没点名的人话先唤醒它) 或被派来领一件复杂活的 lead (daemon 在 lead 派活时记下, 不能自封); 两者兼有也只戴这一顶">' + gearIcon('captain', 'lgcap') + '队长 (room host / lead)</span>' +
    '<span title="host 边: room → 它的 host 那条线画成粗线 (host = 本 room 里加入序最小的 agent); 领主兼 host 时, 节点上只戴领主冠, room 胶囊上不画帽子"><svg class="lgedge" viewBox="0 0 22 8" width="22" height="8" aria-hidden="true"><line class="rv-edge host" x1="1" y1="4" x2="21" y2="4"/></svg>host 边</span>' +
    '<span title="聪明程度 = 档位 (tier): 三角形 🧒小学生 mini · 四边形 🎒初中生 light · 五边形 🎓大学生 standard · 六边形 🔬研究生 hard · 圆 👨‍🏫专家教授 ultra; 档位记在名册里 (出生时按 spawn 的档位, set_model 换模型后按档位表反查更新), 实际模型只作附注; 没有档位 = 五边形"><svg class="lgpoly" viewBox="-6 -6 12 12" width="12" height="12" aria-hidden="true">'+polyEl(3,5.2)+'</svg><svg class="lgpoly" viewBox="-6 -6 12 12" width="12" height="12" aria-hidden="true">'+polyEl(0,5.2)+'</svg>边数 = 聪明程度</span>' +
    '</div>';
  // 选中的 role 不在任何可见 room 里 (时间范围把它所有 room 都筛掉了, 或点进了一个只在隐藏 room 里的人 / 只剩一间过期两人 dm 的 wizard) 时,
  // 图里仍要有它 —— 视角总得在图上看得见 (👁 标记照常按 isRoleId 画): 作为没有任何边的孤立节点补进 people。
  // 只补名册里有的 (W.nodes) 或 human: / uid: 形态的 id; 认不出的 id 不凭空造节点。
  var povLoneNode = function (people) {
    if (!D.role || people.some(function (p) { return isRoleId(p.target); })) return null;
    var hit = (W.nodes || []).filter(function (n) { return isRoleId(n.target); })[0];
    if (hit) return hit;
    return /^(human|uid):/.test(D.role) ? nodeOf(D.role) : null;
  };
  var renderGraph = function () {
    if (S.gdrag) return;    // 正在拖: 定时刷新别来动节点
    var rooms = (W.rooms || []).filter(function (r) { return !WIN || inWin(r.last && r.last.at) || (!!D.roomId && D.roomId === r.id); });
    // 谁出现在图上 (admin: 「时间范围筛选有消息的 room, 并展示 room 中成员」): 一条规则 —— 窗口内有消息的 room (最后一条消息在窗口内; 「全部」= 所有 room) → 它的成员 (wizard + 人) 及连线。
    // 不在任何这种 room 里的会话不显示, 没有「活跃 / 在跑 / 未读 / 未决 duty」的例外; 唯一保留的是正在看的那个 room (滑出窗口也不能从眼前消失, 与列表同口径), 视角自己不在图里时由 povLoneNode 补孤立节点。
    var people = participants(rooms).sort(function (a, b) { return (b.lastTs || 0) - (a.lastTs || 0) || (a.name < b.name ? -1 : 1); });
    var lone = povLoneNode(people);
    if (lone) people.push(lone);
    var directs = [];
    rooms = rooms.filter(function (r) {
      var pair = directPair(r, people);
      if (pair) directs.push({ room: r, pair: pair });
      return !pair;
    });
    var rec = reconcileGraph(graphModel(rooms, people, directs));
    var g = rec.g;
    S.g = g;
    var head = sideHead((rooms.length + directs.length) + ' 个 room · ' + people.length + ' 位参与者' + (WIN ? ' (' + winLabel() + ')' : ''));
    var svg = convsEl.querySelector('.rv-graph');
    var first = !svg || !S.gdom;
    if (first) {
      convsEl.innerHTML = head +
        // 层序 (下 → 上): 框 < 边 < 命中线 < 节点 < 标题。标题必须在节点之上 —— 标题里的 👁 monitor chip 是唯一可点的,
        // 节点层在上时, 挨着的节点名 / 透明命中圆会盖住它, 点下去命中的是节点 (看着就是 chip 点不动)。
        '<svg class="rv-graph"><g class="rv-gframes"></g><g class="rv-gedges"></g><g class="rv-ghits"></g><g class="rv-gnodes"></g><g class="rv-gftl"></g></svg>' + GRAPH_LEGEND;
      convsEl._html = ''; convsEl._gh = head;
      svg = convsEl.querySelector('.rv-graph');
      S.gdom = { nodes: {}, edges: {}, frames: {} };
      bindHead();
      bindGraph(svg);
    } else if (convsEl._gh !== head) {
      // 只换标题行 (时间窗 / 计数变了), 图原样不动。
      convsEl._gh = head;
      var h = convsEl.querySelector('.convs-h');
      if (h) { h.outerHTML = head; bindHead(); }
    }
    syncGraphDom(svg, g);
    // 整图排一次只在还没排过时 (首次出图 / 双击重排); 从列表切回图沿用常驻坐标, 拖过的位置不丢。
    var lay = first && !S.glaid || S.grelayout;
    if (lay) { gLayout(g); S.glaid = true; S.grelayout = false; S.gpanel = gPanel().w + 'x' + gPanel().h; }
    else fitToPanel(g);
    if (first || S.gfit) { S.gv0 = null; S.gfit = false; }
    drawPos(g);
    if (lay) gKick(0.02);
    else if (rec.changed) gKick(0.35);
    else if (first) gKick(0.05);
  };

  // ── 左栏: 列表 / 图 ─────────────────────────────────────────────────
  // 有人参与 = 群聊: 绑定传输的群 / 单聊 / 帖子, 或账本里有人发过话 (人从不 join, 发过话才进成员);
  // 只有 wizard 的 dm / adhoc = 会话。与服务端 room-search 的 isPeopleRoom 同一口径。
  var isDirectRoom = function (r) { return !isPeopleRoom(r) && (r.members || []).length === 2; };
  var isPeopleRoom = function (r) {
    return !!r.bound || !isPrivateRoom(r) ||
      (r.members || []).some(function (m) { return m.who && m.who.kind === 'human'; });
  };
  // 视图开关照 main 的「聊天 / 关系」小开关 (.vt): 列表下挂在第一个分组标题右端, 图下挂在图的标题行。
  // 一对图标: 同一套 14px 线描 (stroke 1.5, 圆头), 列表 = 三行带点的条目, 图 = 三个节点连成一张网。
  var LIST_SVG = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="3" cy="4" r=".9" fill="currentColor" stroke="none"/><circle cx="3" cy="8" r=".9" fill="currentColor" stroke="none"/><circle cx="3" cy="12" r=".9" fill="currentColor" stroke="none"/><path d="M6.5 4H14M6.5 8H14M6.5 12H14"/></svg>';
  var TREE_SVG = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M8 5.2 4.6 10.8M8 5.2l3.4 5.6M5.6 12.4h4.8"/><circle cx="8" cy="4" r="2" fill="var(--card)"/><circle cx="3.8" cy="12.4" r="2" fill="var(--card)"/><circle cx="12.2" cy="12.4" r="2" fill="var(--card)"/></svg>';
  // 时间范围下拉: 列表与图共用 (main 的 .sp 小下拉), 挂在标题行右端、视图开关左边。
  var winSelect = function () {
    return dropdown('win', {
      ic: '⏱', end: true, title: '时间范围: 只列这段时间内有动静的 room (正在看的 room、有未读的 room、留着待交代 duty 的 room 照常显示); 图上只画这段时间内有消息的 room 及其成员',
      label: winLabel(),
      items: WINS.map(function (w) { return { v: String(w[0]), on: w[0] === WIN, html: '<span class="id">' + w[1] + '</span>' }; }),
    });
  };
  var BOARD_SVG = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="3.2" height="10" rx="1"/><rect x="6.4" y="3" width="3.2" height="6.5" rx="1"/><rect x="10.8" y="3" width="3.2" height="8.2" rx="1"/></svg>';
  var sideTools = function () {
    var graph = S.view === 'graph';
    return winSelect() +
      '<button class="vt" data-side="' + (graph ? 'list' : 'graph') + '" title="' + (graph ? '换成聊天列表' : '换成关系图') + '">' +
      (graph ? LIST_SVG + '列表' : TREE_SVG + '图') + '</button>' +
      '<button class="vt' + (S.pane === 'board' ? ' on' : '') + '" data-board="1" title="duty 看板: 按状态与时间范围看每一条账 (开着 / 已超时 / 已完成 / 已取消)">' + BOARD_SVG + '看板</button>' +
      '<button class="vt' + (S.pane === 'stats' ? ' on' : '') + '" data-stats="1" title="统计: 按模型的用量 (tokens/分钟)、调用耗时与 tok/s、并行数">' + STATS_SVG + '统计</button>';
  };
  var sideHead = function (label) {
    return '<div class="convs-h"><h2><span>' + esc(label) + '</span>' + sideTools() + '</h2></div>';
  };
  var bindHead = function () {
    convsEl.querySelectorAll('[data-side]').forEach(function (b) { b.onclick = function () { setSide(b.getAttribute('data-side')); }; });
    convsEl.querySelectorAll('[data-stats]').forEach(function (b) { b.onclick = function () { setReading(true); setPane(S.pane === 'stats' ? 'msgs' : 'stats'); }; });
    convsEl.querySelectorAll('[data-board]').forEach(function (b) { b.onclick = function () { setReading(true); setPane(S.pane === 'board' ? 'msgs' : 'board'); }; });
    bindDropdown(convsEl, 'win', function (v) {
      WIN = +v;
      try { localStorage.setItem(WIN_KEY, String(WIN)); } catch (e) { /* 隐私模式 */ }
      convsEl._html = '';   // 列表的「没变就不碰 DOM」缓存里还留着旧范围
      renderSide();
      renderGraphSide();   // 成员栏的「窗口外淡灰」跟着范围走
      if (S.pane === 'board') bdRefetch();   // 看板的时间范围就是这个窗
    });
  };
  var setSide = function (v) {
    if (v === S.view) return;
    S.view = v === 'graph' ? 'graph' : 'list';
    try { localStorage.setItem(SIDE_KEY, S.view); } catch (e) { /* 隐私模式 */ }
    renderSide();
  };
  // 头像照 main 的群头像: 前 4 位成员的头像拼成一块 (单人 room 就是那一位)。
  // 例外: 频道 / 帖子是传输形态, 列表里也要一眼认出 —— 头像换成它们自己的图标 (成员拼块认不出「这是频道还是群」)。
  var memberLabel = function (m) { return m.who && m.who.kind === 'human' ? '👤' : (nodeOf(nodeIdOf(m.who)).label || WZ.tierEmoji()); };
  var roomAvatar = function (r) {
    if (isContainer(r) || isThread(r)) return '<span class="av">' + esc(roomIcon(r)) + '</span>';
    var ms = (r.members || []).slice(0, 4);
    if (!ms.length) return '<span class="av">' + esc(roomIcon(r)) + '</span>';
    return '<span class="av mosaic n' + ms.length + '" aria-hidden="true">' + ms.map(function (m) { return '<i>' + esc(memberLabel(m)) + '</i>'; }).join('') + '</span>';
  };
  var roomItem = function (r) {
    // 选中态不进 HTML (切 room 时整张列表因此重建 ~25-80ms): 由 syncListSel 单独切 class。
    var pv = r.last ? (r.last.authorName ? r.last.authorName + ': ' : '') + r.last.preview : '';
    var nm = isPrivateRoom(r) ? 'wizard' : 'chat';
    // 角标 = 未读数 (与图上红点同一个数, 见 unreadOf); 原来角标上的「未决 duty 数」挪进悬停提示, 成员栏的「待交代」仍在。
    var un = unreadOf(r);
    return '<button class="ci" data-room="' + esc(r.id) + '" title="' + esc(roomTitle(r) + ' · ' + roomKindWord(r) + ' · ' + (r.members || []).length + ' 人' + (un ? ' · 未读 ' + un + ' 条' : '') + (r.openDuties ? ' · 未决 duty ' + r.openDuties + ' 件' : '')) + '">' +
      roomAvatar(r) + '<span class="b">' +
      '<span class="l1"><span class="t"><span class="nm ' + nm + '">' + esc(roomTitle(r)) + '</span></span>' +
        '<span class="ts">' + esc(r.last ? fmtAgo(r.last.at) : '') + '</span></span>' +
      '<span class="l2"><span class="pv">' + esc(pv) + '</span>' +
        (un ? '<b class="ub" title="' + esc('未读 ' + un + ' 条' + (r.openDuties ? ' · 未决 duty ' + r.openDuties + ' 件' : '')) + '">' + (un > 99 ? '99+' : un) + '</b>' : '') + '</span>' +
      '</span></button>';
  };
  var bindRoomItem = function (e) { e.onclick = function () { toggleRoom(e.getAttribute('data-room')); }; };
  var renderList = function () {
    gStop();
    var rooms = scopedRooms();
    var groups = rooms.filter(isPeopleRoom), convs = rooms.filter(function (r) { return !isPeopleRoom(r); });
    var its = {};
    rooms.forEach(function (r) { its[r.id] = roomItem(r); });
    // 照 main: 分组标题「群聊 N」「会话 N」, 开关挂在第一个标题的右端; 空着的那一组不画。
    var sec = function (title, tip, list, item) {
      return list.length ? '<h2 title="' + esc(tip) + '"><span>' + title + '</span><span>' + list.length + '</span></h2>' + list.map(item).join('') : '';
    };
    var wrap = function (item) {
      var body = sec('群聊', '有人参与: 绑定传输的群 / 单聊 / 帖子, 或有人发过话的 room', groups, item) +
        sec('会话', '只有 agent: dm / adhoc', convs, item) || '<h2><span>群聊</span><span>0</span></h2>';
      return '<div class="rv-list">' + body.replace('</h2>', sideTools() + '</h2>') + '</div>';
    };
    var html = wrap(function (r) { return its[r.id]; });
    // 骨架 = 标题 / 开关 / room 的顺序, 条目内容留空: 骨架没变时只有个别条目的内容 (未读角标 / 预览 / 时间) 变了。
    var skel = wrap(function (r) { return '\u0001' + r.id + '\u0002'; });
    // 没变就不碰 DOM: 定时刷新会把列表的滚动与焦点蹭掉。
    if (convsEl._html !== html) {
      if (convsEl._html && convsEl._skel === skel && convsEl._its) {
        // 换视角时未读数跟着换, 但只波及几个 room: 逐条换掉变了的, 不整张重建 (整张重建 + 读 scrollTop 的强制布局在 100+ 个 room 上 130~200ms)。
        rooms.forEach(function (r) {
          if (convsEl._its[r.id] === its[r.id]) return;
          var el = convsEl.querySelector('.ci[data-room="' + cssEsc(r.id) + '"]');
          if (!el) return;
          el.outerHTML = its[r.id];
          var ne = convsEl.querySelector('.ci[data-room="' + cssEsc(r.id) + '"]');
          if (ne) bindRoomItem(ne);
        });
      } else {
        var top = convsEl.querySelector('.rv-list') ? convsEl.scrollTop : 0;
        convsEl.innerHTML = html;
        convsEl.scrollTop = top;
        bindHead();
        convsEl.querySelectorAll('[data-room]').forEach(bindRoomItem);
      }
      convsEl._html = html; convsEl._skel = skel; convsEl._its = its;
    }
    syncListSel();
  };
  var syncListSel = function () {
    var cur = D.roomId;
    convsEl.querySelectorAll('.ci').forEach(function (e) {
      var on = !!cur && e.getAttribute('data-room') === cur;
      if (e.classList.contains('on') !== on) e.classList.toggle('on', on);
    });
  };
  // 列表不需要图那么宽: 左栏收窄, 把宽度还给 chat detail (图仍占半屏, 力导向要地方)。
  // ── 侧栏宽度: 拖右缘调, 「列表」与「图」两种视角各记各的 (localStorage wz.sbw.list / wz.sbw.graph); 双击恢复默认; 窄屏不启用。
  var narrow = function () { return !!(window.matchMedia && window.matchMedia('(max-width: 760px)').matches); };
  var SBW_MIN = 220, SBW_MAX = 0.7;
  var sbwKey = function () { return 'wz.sbw.' + (S.view === 'graph' ? 'graph' : 'list'); };
  var sbwClamp = function (w) { return Math.round(Math.max(SBW_MIN, Math.min(w, window.innerWidth * SBW_MAX))); };
  var sbwStored = function () { try { return Number(localStorage.getItem(sbwKey())) || 0; } catch (e) { return 0; } };
  var sideEl = document.querySelector('.side');
  var applySbw = function () {
    if (!sideEl) return;
    var w = sbwStored();
    sideEl.style.width = w && !narrow() ? sbwClamp(w) + 'px' : '';
  };
  if (sideEl && !sideEl.querySelector('.sb-rs')) {
    var rs = document.createElement('div');
    rs.className = 'sb-rs'; rs.title = '拖动调整宽度 · 双击恢复默认'; rs.setAttribute('role', 'separator'); rs.setAttribute('aria-orientation', 'vertical');
    sideEl.appendChild(rs);
    rs.onpointerdown = function (e) {
      if (narrow()) return;
      e.preventDefault();
      var x0 = e.clientX, w0 = sideEl.getBoundingClientRect().width;
      rs.setPointerCapture(e.pointerId); rs.classList.add('drag'); document.body.classList.add('sb-dragging');
      rs.onpointermove = function (ev) { sideEl.style.width = sbwClamp(w0 + ev.clientX - x0) + 'px'; };
      var done = function () {
        rs.onpointermove = rs.onpointerup = rs.onpointercancel = null;
        rs.classList.remove('drag'); document.body.classList.remove('sb-dragging');
        try { localStorage.setItem(sbwKey(), String(Math.round(sideEl.getBoundingClientRect().width))); } catch (er) { /* 无痕 */ }
      };
      rs.onpointerup = rs.onpointercancel = done;
    };
    rs.ondblclick = function () { try { localStorage.removeItem(sbwKey()); } catch (e) { /* 无痕 */ } applySbw(); };
    window.addEventListener('resize', applySbw);
  }
  var renderSide = function () {
    var app = $('#app');
    if (app) app.classList.toggle('side-list', S.view !== 'graph');
    applySbw();
    if (S.pbView !== S.view) { S.pbView = S.view; S.panelBox = null; }   // 列表 / 图两种视角的侧栏宽度不同: 换视角后重读一次面板尺寸
    if (S.view === 'graph') renderGraph(); else renderList();
  };

  // ── 右侧 ───────────────────────────────────────────────────────────
  var chip = function (text, cls) { return text ? '<span class="rv-chip' + (cls ? ' ' + cls : '') + '">' + esc(text) + '</span>' : ''; };
  var ST_CLS = { done: 'ok', passed: 'ok', canceled: 'warn', need: 'ask', progress: 'go', error: 'bad' };
  var KIND_TAG = { ask: '问', task: '派', reply: '答', file: '文件', 'join-req': '申请入群', system: '系统', trigger: '定时' };

  // ── 账的两端互指 + 过程摘要条 ──
  // 派活行说「开着 / 已交代」, 回复行说「交代了哪件事」: 数据是服务端从 duty 事实读出来挂在消息上的 (m.duties / m.closed), 不进账本。
  // 过程摘要 (m.dg) 是一行人话: 几次调用 / 改了哪些文件 / commit / 耗时 —— 收起态就看得出做了什么, 点开才是原始日志。
  var DT_ICON = { done: '✓', passed: '✓', canceled: '⊘' };
  var DT_WORD = { done: '已交代', passed: 'passed', canceled: '已取消' };
  var dtChip = function (cls, text, title, attrs) {
    return '<' + (attrs ? 'button type="button"' : 'span') + ' class="rv-chip dt ' + cls + '" title="' + esc(title) + '"' + (attrs || '') + '>' + esc(text) + '</' + (attrs ? 'button' : 'span') + '>';
  };
  var dutyTail = function (m) {
    var out = '', ds = m.duties || [], now = srvNow();
    var open = ds.filter(function (d) { return d.open; }), closed = ds.filter(function (d) { return !d.open; });
    var nm = function (d) { return safeName(d.holderName || '?'); };
    if (ds.length === 1) {
      var d = ds[0];
      out += d.open
        ? dtChip('open' + (now - d.at > 3600000 ? ' late' : ''), '○ 欠 ' + nm(d) + ' · 已 ' + bdDur(now - d.at), '这条账还开着: ' + nm(d) + ' 还没交代')
        : dtChip(d.status === 'done' || d.status === 'passed' ? 'ok' : 'warn', (DT_ICON[d.status] || '✓') + ' ' + nm(d) + ' ' + (DT_WORD[d.status] || d.status) + ' · 用时 ' + bdDur((d.closedAt || d.at) - d.at), '这条账已关: ' + nm(d) + ' ' + (DT_WORD[d.status] || d.status));
    } else if (ds.length > 1) {
      if (closed.length) out += dtChip('ok', '✓ ' + closed.length + '/' + ds.length + ' 已交代', closed.map(nm).join(', ') + ' 已交代');
      if (open.length) out += dtChip('open' + (now - Math.min.apply(null, open.map(function (d) { return d.at; })) > 3600000 ? ' late' : ''),
        '○ 欠 ' + open.slice(0, 2).map(nm).join(', ') + (open.length > 2 ? ' 等 ' + open.length + ' 人' : ''), open.map(nm).join(', ') + ' 还没交代');
    }
    (m.closed || []).forEach(function (c) {
      var ok = c.status === 'done' || c.status === 'passed';
      out += dtChip((ok ? 'ok' : 'warn') + ' dt-jump', (ok ? '✓ 交代' : '⊘ 取消') + (c.title ? ' ← ' + clipText(c.title, 22) : '') + ' · 用时 ' + bdDur(c.closedAt - c.at),
        '关掉的是 ' + (c.askerName || '?') + ' 派的这件事 · 点击跳到派活那一行', ' data-qid="' + esc(c.ask) + '" data-qroom="' + esc(m.room || '') + '"');
    });
    return out;
  };
  var dgLine = function (m) {
    return m.dg && m.turn ? '<button type="button" class="rv-open rv-dg" data-turn="' + esc(m.turn) + '" aria-expanded="false" title="展开 / 收起这一轮的过程"><span class="rv-dgt">' + esc(m.dg) + '</span><i class="rv-och" aria-hidden="true"></i></button>' : '';
  };

  // 右栏头只管「这是哪个窗口」: detail = f(选中的 room, 当前 role)。
  //   只有 role   → 「<role 名> 的全部聊天记录」;
  //   选中 room   → room 名; 有 role 时同一行写成「room 名 × 👁 role 名」: × 夹在两者之间, 语义是「消除前者」(只清掉 room、保留 role), 淡色「👁 role 名」是视角的体现 (不另起副行);
  // 属于这个 role 的入口 (宪章 / 会话) 都在左上名片。取消选中 room 的入口: 这个 ×, 以及再点一次选中的 room (列表 / 图节点 / 图上的边)。
  var CLR_SVG = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
  var header = function (title, sub, acts, clearRoomBtn, pov) {
    chWho.innerHTML = '<div class="rv-trow"><div class="rv-ttl">' + title + '</div>' +
      (clearRoomBtn ? '<button type="button" class="rv-clr" id="rv-clr" title="取消选择 room" aria-label="取消选择 room">' + CLR_SVG + '</button>' : '') + (pov || '') + '</div>' +
      (sub ? '<div class="rv-sub">' + sub + '</div>' : '');
    chActs.innerHTML = acts || '';
    var b = $('#rv-back'); if (b) b.onclick = function () { setPane('msgs'); };
    var x = $('#rv-clr'); if (x) x.onclick = function () { if (D.roomId) toggleRoom(D.roomId); };
  };
  var nodeNameOf = function (who) {
    if (!who) return '';
    for (var i = 0; i < D.members.length; i++) if (D.members[i].id === who.id) return D.members[i].name;
    return nodeOf(nodeIdOf(who)).name || who.id;
  };
  var viaText = function (m) {
    var via = { founder: '建群', invite: '被邀请', approve: '批准入群', mention: '被点名', spawn: '派生', transfer: '移交', inbound: '从聊天加入', migrate: '迁移' }[m.via] || m.via;
    return m.name + ' · ' + via + ' · ' + fmtDay(m.since) + (m.className ? ' · ' + m.className : '');
  };
  // 点开一个 room: 整页最右 (chat detail 右边) 多一列成员。
  // 只有 room 视图有成员表; 看某个 wizard 时整列收起, 把宽度还给 chat detail。
  // 每成员: 名字 · 角色 (领主冠 / 队长帽 / 人 / 成员) · 状态 (忙 / 闲 / 冷 / 等审批, 色同关系图) ; 下一行 聪明度 · 最近发言;
  // 名下有「待交代」(= 本 room 账本里 chat_ask / 派活 / 人话开出、他还没 chat_reply done|passed|canceled 的 duty) 的挂一枚可展开的红标。
  // 窄屏 (≤760px) 没有第三列的位置: detail 头右侧一个「成员 N」入口, 把同一份 HTML 当底部抽屉铺出来。
  var GS_ST = { working: '忙', blocked: '等审批', idle: '闲', asleep: '休眠' };
  var DUTY_KIND = { ask: '问', task: '派', human: '人话', need: '反问', 'join-req': '入群申请' };
  S.gsOpen = S.gsOpen || {}; S.gsNotice = S.gsNotice || {}; S.gsSheet = false;
  var memberKey = function (m) { return m.kind + ':' + m.id; };
  // 状态与图同口径 (stateOfNode); 名册还没到的占位节点没有 alive, 退回成员视图自带的 alive / busy。
  var memberState = function (m, nd) {
    if (m.kind === 'human') return '';
    if (nd && nd.alive !== undefined) return stateOfNode(nd);
    return m.busy ? 'working' : m.alive ? 'idle' : 'asleep';
  };
  var memberCold = function (m, nd) { return m.kind !== 'human' && !!nd && nd.alive !== undefined && coldOfNode(nd); };
  var dutyHTML = function (d) {
    return '<button type="button" class="gs-dt" data-jump-msg="' + esc(d.msg) + '" title="' + esc('#' + d.seq + ' · ' + (d.askerName || '?') + ' · ' + (DUTY_KIND[d.kind] || d.kind) + (d.last ? ' · 对方回过 ' + d.last.status : '') + '\n' + (d.summary || '') + '\n点击定位到这条') + '">' +
      '<span class="gs-dq"><b>#' + d.seq + '</b> ' + esc(safeName(d.askerName || '?')) + ' · ' + esc(DUTY_KIND[d.kind] || d.kind) + (d.last ? ' · ' + esc(d.last.status) : '') + ' · ' + esc(fmtAgo(d.at)) + '</span>' +
      (d.summary ? '<span class="gs-ds">' + esc(d.summary) + '</span>' : '') + '</button>';
  };
  // <group-break>: 成员栏 human / wizard 两组之间的分割线落在哪一行 (= 第一个 wizard 的下标); 两组有一组为空就没有分割线 (-1)。
  // 人在前、wizard 在后 (见排序), 所以只要首位是人、且后面有 wizard, 才有「两侧」。
  var groupBreak = function (ordered) {
    var firstWz = -1;
    ordered.forEach(function (m, i) { if (firstWz < 0 && m.kind !== 'human') firstWz = i; });
    return firstWz > 0 ? firstWz : -1;
  };
  // </group-break>
  var renderGraphSide = function () {
    if (!gside) return;
    if (!D.roomId || S.pane === 'plan' || S.pane === 'board' || S.pane === 'stats' || !(D.members || []).length) { gside.hidden = true; gside.innerHTML = ''; S.gsSheet = false; gside.classList.remove('sheet'); return; }
    gside.hidden = false;
    var duties = D.duties || [], byHolder = {};
    duties.forEach(function (d) { if (d.holder) (byHolder[d.holder.kind + ':' + d.holder.id] = byHolder[d.holder.kind + ':' + d.holder.id] || []).push(d); });
    var held = 0;
    // 排序: 人在前; wizard 按 host → 在干活 (忙 / 等审批) → 最近发言 → 名字。人与 wizard 之间一条细线分组, 不另写组标题。
    var wzRank = function (m) {
      var st = memberState(m, nodeOf(nodeIdOf({ kind: m.kind, id: m.id })));
      return (m.host ? 0 : 4) + (st === 'working' || st === 'blocked' ? 0 : 2);
    };
    var ordered = D.members.slice().sort(function (a, b) {
      if ((a.kind === 'human') !== (b.kind === 'human')) return a.kind === 'human' ? -1 : 1;
      if (a.kind === 'human') return (b.lastAt || 0) - (a.lastAt || 0) || (a.name < b.name ? -1 : 1);
      return wzRank(a) - wzRank(b) || (b.lastAt || 0) - (a.lastAt || 0) || (a.name < b.name ? -1 : 1);
    });
    var firstWz = groupBreak(ordered);
    var rows = ordered.map(function (m, idx) {
      // 成员视图里的 id 是 uid / userid; 视角与点击用的是节点 id (target / uid:… / human:…)。
      var nid = nodeIdOf({ kind: m.kind, id: m.id }), me = isRoleId(nid), nd = nodeOf(nid), st = memberState(m, nd), cold = memberCold(m, nd);
      var mine = byHolder[memberKey(m)] || [], open = !!S.gsOpen[memberKey(m)] && mine.length;
      held += mine.length;
      var cls = 'gs-mem ' + m.kind + (m.busy ? ' busy' : m.alive ? ' alive' : '') + (m.host ? ' host' : '') + (me ? ' me' : '') + (m.gone ? ' gone' : '');
      // 一行: 状态点 · 名字 · 视角 / host / lead 图标 · (待交代) · 最近发言。学历 / 后端 / 入群方式进 tooltip; 「成员」这种默认值不写。
      var badges = (me ? '<span class="gs-pov" title="当前视角">👁</span>' : '') +
        gearBadge(nd.steward, m.host, nd.lead);
      // 最左边的图标: 人 = 👤; wizard = 按状态着色的聪明程度多边形 (与关系图节点同一套 fill / 虚线), 状态文字进 hover。
      var stWord = st ? (ST_WORD[st] || '') + (cold ? ' · ' + COLD_WORD : '') : '';
      var lead = m.kind === 'human' ? '<span class="gs-role" title="人">👤</span>' : smartsIcon(nd.smarts, st, cold, stWord) + (st === 'blocked' ? '<b class="gs-blk">等审批</b>' : '');
      var tip = [(ST_WORD[st] || '') + (cold ? ' · ' + COLD_WORD : ''), smartsTip(nd)].filter(Boolean).join(' · ');
      var tipAll = viaText(m) + (tip ? '\n' + tip : '') + (me ? '\n当前视角' : '');
      var ago = m.lastAt ? '<span class="gs-ago" data-node="' + esc(nid) + '" title="本 room 最近一条发言: ' + esc(fmtDay(m.lastAt)) + '">' + esc(fmtAgo(m.lastAt).replace(' ', '')) + '</span>' : '<span class="gs-ago none" data-node="' + esc(nid) + '" title="还没发言">—</span>';
      var due = mine.length
        ? '<button type="button" class="gs-due' + (open ? ' on' : '') + '" data-due="' + esc(memberKey(m)) + '" aria-expanded="' + (open ? 'true' : 'false') + '" title="本 room 里开给 ta、ta 还没 chat_reply 交代 (done / passed / canceled) 的 duty">待交代 ' + mine.length + '<i class="gs-ch"></i></button>' : '';
      // 时间范围 A: 本 room 里最近一次发言落在所选范围之外 (含还没发言) 的成员, 整行文字淡灰 —— 只是提示「这位在窗口里没动静」, 图不动。
      var quiet = !!WIN && !inWin(m.lastAt);
      return '<div class="gs-item' + (quiet ? ' out' : '') + (idx === firstWz ? ' grp' : '') + '"' + (quiet ? ' title="' + esc('窗口 (' + winLabel() + ') 内没有发言') + '"' : '') + '>' +
        '<div class="gs-row"><button class="' + cls + '" data-node="' + esc(nid) + '" title="' + esc(tipAll) + '">' + lead +
        '<span class="nm">' + esc(m.name) + (m.foreign ? ' ↗' : '') + '</span>' + badges + '</button>' + due + ago + '</div>' +
        (open ? '<div class="gs-duties">' + mine.map(dutyHTML).join('') + '</div>' : '') + '</div>';
    }).join('');
    var orphan = duties.length - held;
    // 群公告 (host / 人 /notice 写的): 默认最多两行, 点开展开全文; 空的不显示。
    var rf = roomById(D.roomId), notice = String((D.room && D.room.notice) || (rf && rf.notice) || '').trim();
    var noticeOpen = !!S.gsNotice[D.roomId];
    // 绑定 (multi-source-binding): 本 room 承载的副源 (群 / 频道帖)。解绑后账本不再折出它们, 这里自然消失。
    var srcs = (D.room && D.room.sources) || (rf && rf.sources) || [];
    var srcEl = srcs.length ? '<div class="gs-srcs" title="本 room 绑定的信息源: 它们的消息落这本账, 回话按源回出去">' +
      '<span class="gs-sbt">绑定 ' + srcs.length + '</span>' +
      srcs.map(function (s) {
        var post = s.kind === 'post', known = !!roomById(s.id), tag = known ? 'button' : 'span';
        return '<' + tag + (known ? ' type="button"' : '') + ' class="gs-src' + (post ? ' post' : '') + '"' + (known ? ' data-src-room="' + esc(s.id) + '"' : '') +
          ' title="' + esc((post ? '频道帖' : '群') + ' · ' + s.id + (known ? ' · 点击打开' : '')) + '">' +
          (post ? '📝' : '💬') + ' ' + esc(s.name) + '</' + tag + '>';
      }).join('') + '</div>' : '';
    var noticeEl = notice ? '<button type="button" class="gs-notice' + (noticeOpen ? ' on' : '') + '" id="gs-notice" aria-expanded="' + (noticeOpen ? 'true' : 'false') + '" title="群公告 · 点击' + (noticeOpen ? '收起' : '展开全文') + '"><span class="gs-np">📌</span><span class="gs-nt">' + esc(notice) + '</span></button>' : '';
    gside.innerHTML = noticeEl + '<div class="gs-head"><span class="gs-hl"' + (D.createdAt ? ' title="' + esc('建于 ' + fmtDay(D.createdAt)) + '"' : '') + '>成员 <b>' + D.members.length + '</b>' +
      (duties.length ? ' · <span class="gs-duty" title="本 room 里还开着的 duty 总数: chat_ask / 派活 / 人话开出、处理人还没 chat_reply done · passed · canceled">待交代 ' + duties.length + '</span>' : '') + '</span>' +
      '<button type="button" class="gs-x" id="gs-x" aria-label="关闭成员栏">✕</button></div>' +
      (orphan > 0 ? '<div class="gs-meta"><span>另有 ' + orphan + ' 条在已离开的成员名下</span></div>' : '') +
      srcEl +
      '<div class="gs-list">' + rows + '</div>';
    gside.classList.toggle('sheet', S.gsSheet);
    gside.querySelectorAll('[data-node]').forEach(function (el) { el.onclick = function () { setGsSheet(false); goRole(el.getAttribute('data-node')); }; });
    gside.querySelectorAll('[data-due]').forEach(function (el) { el.onclick = function () { var k = el.getAttribute('data-due'); S.gsOpen[k] = !S.gsOpen[k]; renderGraphSide(); }; });
    gside.querySelectorAll('[data-jump-msg]').forEach(function (el) { el.onclick = function () { setGsSheet(false); jumpRow({ id: el.getAttribute('data-jump-msg'), room: D.roomId }); }; });
    gside.querySelectorAll('[data-src-room]').forEach(function (el) { el.onclick = function () { setGsSheet(false); goRoom(el.getAttribute('data-src-room')); }; });
    var gx = $('#gs-x'); if (gx) gx.onclick = function () { setGsSheet(false); };
    var gn = $('#gs-notice'); if (gn) gn.onclick = function () { S.gsNotice[D.roomId] = !S.gsNotice[D.roomId]; renderGraphSide(); };
  };
  var setGsSheet = function (on) { S.gsSheet = !!on; if (gside) gside.classList.toggle('sheet', S.gsSheet); };
  // 窄屏入口: detail 头右侧「成员 N」(有待交代时带红点); 宽屏 CSS 把它藏起来。
  var membersBtn = function () {
    var n = (D.members || []).length;
    return n ? '<button type="button" class="rv-act gs-open" id="gs-open" aria-label="成员栏">👥 ' + n + ((D.duties || []).length ? '<i class="gs-pip"></i>' : '') + '</button>' : '';
  };
  // 一条消息 = 气泡外的一行头 (谁 → 谁 · 哪个 room · 状态 · 时刻) + 一颗气泡。
  // 头在外面是历史方案: 气泡只装正文, 身份与路由不跟着正文一起被染色。
  // 说给谁: 显式 to; 没写 to 的 reply 就是答它 re 的那几行的作者 (服务端按账本补的 reTo)。
  // 显式 to → 服务端按 re 补的 reTo → 人话的 wakeTo (账本行 wake: 这一行当时唤醒了谁); 都空才只画 `发送人 —room→`。
  var recipientsOf = function (m) { return m.to && m.to.length ? m.to : (m.reTo && m.reTo.length ? m.reTo : (m.wakeTo || [])); };
  var whoTags = function (list) {
    var seen = {};
    return (list || []).filter(function (w) { var k = w.kind + ':' + w.id; if (seen[k]) return false; seen[k] = 1; return true; })
      .map(function (t) { return '<span class="rv-tag" data-node="' + esc(nodeIdOf(t)) + '">' + esc(nodeNameOf(t)) + '</span>'; }).join(', ');
  };
  // 气泡: 正文 (markdown) + 附件 + 折叠成标签的 reminder (<envelope · x> / <roster> …, 点开看原文)。
  // 引用块: 这条消息答的是哪一条 (re) —— 发话人 + 首行摘要, 点击跳到原消息。取代头部的「答」小标与裸 id; 只在 chat detail 里, 企微侧不变。
  // 多个 re 只画第一条, 其余收成「+N」(点开看全); 服务端 lookup 不到的 (较早已裁掉) 降级成「↩ 较早的消息」。
  var quoteItem = function (q) {
    var who = q.missing ? '' : '<span class="rq-who ' + (q.author && q.author.kind === 'human' ? 'human' : 'wizard') + '">' + esc(safeName(q.authorName || '')) + '</span>';
    var tx = q.missing ? '<span class="rq-tx rq-gone">↩ 较早的消息</span>' : '<span class="rq-tx">' + esc(q.snippet || '(无正文)') + '</span>';
    return '<button type="button" class="rq-it" data-qid="' + esc(q.id) + '" data-qroom="' + esc(q.room || '') + '"' + (q.missing ? ' data-qgone="1"' : '') + '>' + who + tx + '</button>';
  };
  var quoteHTML = function (m) {
    var qs = m.reQuote;
    if (!qs || !qs.length) return '';
    var rest = qs.slice(1);
    return '<div class="rv-quote' + (m.closed && m.closed.length ? ' one' : '') + '">' + quoteItem(qs[0]) +
      (rest.length ? '<button type="button" class="rq-more" aria-expanded="false" title="还引用了另外 ' + rest.length + ' 条">+' + rest.length + '</button>' : '') +
      (rest.length ? '<div class="rq-rest" hidden>' + rest.map(quoteItem).join('') + '</div>' : '') + '</div>';
  };
  // 头部尾巴: 「答」「done」是引用块 / 常态本身已说明的, 不再画小标; 留有语义的状态 (progress / need / error / canceled / passed) 与其它 kind (问 / 派 / 系统 …)。
  var kindStatusTail = function (m) {
    var k = m.kind === 'reply' ? '' : (KIND_TAG[m.kind] || '');
    var st = m.status && m.status !== 'done' ? chip(m.status, 'st ' + (ST_CLS[m.status] || '')) : '';
    return chip(k, 'kind') + st;
  };
  // 感知判决 (perceive op): 这条人话被 perceptron 判给了谁、为什么 —— 只在人话行头部露一枚 chip。
  var verdictTail = function (m) {
    var v = D.verdicts[m.id];
    if (!v) return '';
    return chip('感知 → ' + (v.toNames || []).join(', ') + (v.why ? ' · ' + v.why : ''), 'kind');
  };
  var bubbleHTML = function (m) {
    var quote = quoteHTML(m);
    var files = (m.files || []).map(function (f) { return chip('📎 ' + f.name, 'file'); }).join('');
    var body = m.text && m.text.trim() ? md(m.text) : '';
    if (!body && !files && !m.rems && !quote) return '';
    return '<div class="rv-bub">' + quote + (body ? '<div class="rv-tx">' + body + '</div>' : '') +
      (files ? '<div class="rv-files">' + files + '</div>' : '') + (m.rems || '') + '</div>';
  };
  // 消息头 = 一条「去向」, 整条只有一个箭头: 私聊 `发送人 → 收件人`; 群聊 `发送人 —room→ 收件人`, room 名朴素地嵌在箭头线上 (可点跳转)。
  // 缺收件人时群聊只画 `发送人 —room→`。DOM 永远按阅读顺序排, 靠 CSS 镜像:
  // .me (气泡靠右) 整行 row-reverse + 箭头翻成 ←, 发送人总是贴着气泡的那一侧; 窄屏折行而不是溢出。
  var routeHead = function (o) {
    var arrow = o.room ? '<span class="rv-arr rv-via">' + o.room + '</span>' : '<span class="rv-arr" aria-hidden="true"></span>';
    var path = [o.au, o.to].filter(Boolean).join(arrow);
    if (!o.to && o.room) path += arrow;
    return '<div class="rv-mh' + (o.cls ? ' ' + o.cls : '') + '"><span class="rv-path">' + path + '</span>' + (o.tail || '') + '</div>';
  };
  var msgHTML = function (m, ctx) {
    var author = nodeIdOf(m.author);
    // 「我」= 当前视角 (role): 它说的行靠右, 其余靠左 —— room 选中与否都一样。
    var me = m.author.kind === 'human' ? author === D.role
      : m.author.kind === 'wizard' && (isRoleId(author) || (!!D.uid && m.author.id === D.uid));
    var to = whoTags(recipientsOf(m));
    // 有引用块时不再画裸 id 小标 (↩ 166); 没有 reQuote (老回包) 才退回。
    var re = m.reQuote ? '' : (m.re || []).map(function (id) { return chip('↩ ' + String(id).split('.').pop(), 're'); }).join('');
    var room = ctx && m.roomLabel ? roomTagOf(m.room, m.roomLabel) : '';
    var turn = m.turn && !m.dg ? '<button class="rv-open" data-turn="' + esc(m.turn) + '" aria-expanded="false" title="展开 / 收起这一轮的过程">过程<i class="rv-och" aria-hidden="true"></i></button>' : '';
    var bub = bubbleHTML(m) || '<div class="rv-bub"><p class="rv-empty">(无正文)</p></div>';
    return '<article class="rv-msg ' + (me ? 'me' : 'them') + ' k-' + esc(m.kind) + '" data-id="' + esc(m.id) + '">' +
      // 过程发生在这句话之前: 过程框排在头与气泡之上 (框 → 头 → 气泡), 与一轮里「先过程、后回复」的时间顺序一致。
      '<div class="rv-box" hidden></div>' + dgLine(m) +
      routeHead({
        au: '<span class="rv-au ' + esc(m.author.kind) + '" data-node="' + esc(author) + '">' + esc(m.authorName) + '</span>',
        room: room, to: to,
        tail: '<time>' + esc(fmtDay(m.at)) + '</time>' + turn + kindStatusTail(m) + dutyTail(m) + re + verdictTail(m)
      }) + bub +
      '</article>';
  };
  // 成员进出 = 居中的小号灰色系统通知 (服务端已把同类连续变动折成一条, 文案也是它写好的)。
  var noteHTML = function (n) {
    return '<div class="rv-sys ' + esc(n.note || n.kind || '') + '" data-id="' + esc(n.id) + '"><span>' + esc(n.text) +
      (n.roomLabel ? ' · ' + esc(n.roomLabel) : '') + '</span><time>' + esc(fmtDay(n.at || n.ts)) + '</time></div>';
  };
  // <notes-merge>: 通知按 at 插进已加载的那一段消息里; 还有更早的页 (earlier) 时, 早于最早一条已加载消息的通知先不画 (翻到那一页才出现)。
  var mergeNotes = function (msgs, notes, earlier) {
    var from = earlier && msgs.length ? msgs[0].at : 0;
    var ns = (notes || []).filter(function (n) { return n.at >= from; });
    var out = [], i = 0;
    msgs.forEach(function (m) {
      while (i < ns.length && ns[i].at <= m.at) out.push({ note: ns[i++] });
      out.push({ msg: m });
    });
    while (i < ns.length) out.push({ note: ns[i++] });
    return out;
  };
  // </notes-merge>
  var listHTML = function (msgs, ctx, notes, earlier) {
    if (!msgs.length) return '<div class="rv-none">这里还没有消息。</div>';
    return mergeNotes(msgs, notes, earlier).map(function (x) { return x.note ? noteHTML(x.note) : msgHTML(x.msg, ctx); }).join('');
  };
  // ── wizard 时间轴: 轮次为主线 (入 = 问的那句, 出 = 回复 + 过程框), 账本行挂在轮上 ──
  // 出消息的正文/工具调用是服务端渲染好的 HTML (renderTurnGroup), 直接注入 —— 工具正文
  // 仍是空壳, 展开时由 loadTool 去 /api/tool 取。
  // 私聊 (dm / adhoc, 不绑定传输) 在任何页面都只画单箭头 `A → B`, 不带 room 名; 只有绑定传输的群才把 room 嵌进箭头线。
  var roomTagOf = function (room, label) {
    if (isPrivateRoom(roomById(room))) return '';
    return '<span class="rv-roomtag" data-jump-room="' + esc(room) + '">' + esc(roomNameOf(roomById(room), label)) + '</span>';
  };
  // 一轮写进账本的那几行 = 这一轮说出去的话, 一行一颗气泡 (CLI 终句只在上面的过程框里)。
  // 每颗气泡头顶自带「我 → 群 → 收件人」: 过程框里发消息的调用不再重复这些, 所以一行也不省。
  // 这一轮的耗时 / token 统计 (f.meta) 只挂在第一颗的头上。
  var spokenHTML = function (list, f) {
    return list.map(function (m, i) {
      var to = whoTags(recipientsOf(m)) || toTagOf(f);
      var head = routeHead({
        cls: 'rv-smh', au: auOf(f), room: roomTagOf(m.room, m.roomLabel || m.room), to: to,
        tail: kindStatusTail(m) + dutyTail(m) +
          '<time>' + esc(fmtDay(m.at)) + '</time>' + (i === 0 && f.meta ? '<span class="mstat">' + f.meta + '</span>' : '')
      });
      return '<div class="rv-spk" data-said="' + esc(m.id) + '">' + head + (bubbleHTML(m) || '<div class="rv-bub"><p class="rv-empty">(无正文)</p></div>') + '</div>';
    }).join('');
  };
  var toTagOf = function (f) {
    return f.to ? '<span class="rv-tag" data-node="' + esc(f.to) + '">' + esc(f.toName || f.to) + '</span>' : '';
  };
  var auOf = function (f) {
    return '<span class="rv-au wizard" data-node="' + esc(f.from || '') + '">' + esc(f.fromLabel || WZ.tierEmoji()) + ' ' + esc(f.fromName || D.role) + '</span>';
  };
  var streamHTML = function (rows) {
    if (!rows.length) return '<div class="rv-none">这里还没有消息。</div>';
    return rows.map(function (f) {
      if (f.kind === 'mark') return '<div class="rv-mark" data-id="' + esc(f.id) + '">' + f.html + '</div>';
      if (f.kind === 'ledger') return msgHTML(f.row, true);
      if (f.kind === 'note') return noteHTML(f);
      var room = f.roomLabel ? roomTagOf(f.room, f.roomLabel) : '';
      if (f.kind === 'in') {
        var inj = f.inj || null;
        var tags = (f.tags || []).map(function (t) { return chip(t, 'kind'); }).join('');
        // 注入拆出来的行: 账本行 id / 答的哪几行 / 交代状态都在头上一眼看到。
        var injchips = inj
          ? '<span class="rv-chip re" title="账本行">' + esc(inj.id) + '</span>' +
            (inj.re && inj.re.length ? '<span class="rv-chip re" title="答的是">↩ ' + esc(inj.re.join(', ')) + '</span>' : '') +
            (inj.status ? chip(inj.status, 'st ' + (ST_CLS[inj.status] || '')) : '')
          : '';
        // 注入原文一个字节没动: 头部末尾一个小 icon, 点它整条 (头部 + 气泡) 切到原文, 再点切回。
        var raw = inj && inj.raw
          ? '<button type="button" class="rv-rawbtn" data-raw-toggle title="' + esc('注入原文' + (inj.note ? ' · ' + inj.note : '')) + '">⟨/⟩</button>'
          : '';
        var rawBody = inj && inj.raw ? '<pre class="rv-rawpre">' + esc(inj.raw) + '</pre>' : '';
        return '<article class="rv-msg them" data-id="' + esc(f.id) + '">' +
          routeHead({
            au: '<span class="rv-au' + (f.from === 'system:' ? ' daemon' : /^human:/.test(f.from || '') ? ' human' : '') + '" data-node="' + esc(f.from === 'system:' ? '' : f.from) + '">' +
              esc(f.fromLabel || '👤') + ' ' + esc(f.fromName || f.from) + '</span>',
            room: room, to: toTagOf(f),
            tail: '<time>' + esc(fmtDay(f.ts)) + '</time>' + injchips + tags + raw
          }) +
          bubbleHTML({ text: f.text, rems: f.rems }) + rawBody + '</article>';
      }
      // 出一侧: 过程框在上, 写进账本的气泡在下, 每颗气泡头顶自带「我 → 群 → 说给谁」(见 spokenHTML)。
      // 过程框本身不挂头; 只有这一轮什么都没说出去时才在框上留一行头 (去向 = 私聊 / 谁), 否则框就无主了。
      var said = f.said || [];
      // 同一轮摊开成多段 (工具调用块 / 终句 / 气泡) 时, 轮次头只在最早那段画一次。
      var head = said.length || f.headless ? '' : routeHead({
        au: auOf(f), room: room, to: toTagOf(f),
        tail: '<time>' + esc(fmtDay(f.ts)) + '</time>' + (f.era && !f.staleAt ? chip('未发言', '') : '') +
          (f.meta ? '<span class="mstat">' + f.meta + '</span>' : '')
      });
      return '<article class="rv-msg me" data-id="' + esc(f.id) + '">' + head +
        (f.html ? '<div class="rv-box rv-turn">' + f.html + '</div>' : '') + spokenHTML(said, f) + '</article>';
    }).join('');
  };
  // 轮询每 4s 重画一次; 时间轴没变就别动 DOM (展开的工具正文 / 滚动位置都会被打断)。
  var streamSig = function (rows) {
    return (rows || []).map(function (f) { return f.id + ':' + (f.sig || f.ts); }).join('|');
  };
  // 真重画时把已展开的工具正文按 (turn, use) 记下来, 重画后重新打开并取正文。
  var openTools = function () {
    var out = [];
    inner.querySelectorAll('details.tool-call[open]').forEach(function (d) {
      var b = d.querySelector('.tool-body');
      if (b && b.hasAttribute('data-lazy-turn')) out.push([b.getAttribute('data-lazy-turn'), b.getAttribute('data-lazy-use')]);
    });
    return out;
  };
  var reopenTools = function (list) {
    list.forEach(function (p) {
      var d = inner.querySelector('details.tool-call > .tool-body[data-lazy-turn="' + cssEsc(p[0]) + '"][data-lazy-use="' + cssEsc(p[1]) + '"]');
      if (!d) return;
      var det = d.closest('details');
      if (det) { det.open = true; loadTool(det); }
    });
  };
  // ── 下拉 (main 的那一份): 小号文字触发器 + 浮层列表 ──────────────────
  // 名片里的 session 切换用它 —— 不用原生 <select>, 样式跟着页面走; 展开的是哪一个按 id 记,
  // 宿主每次轮询都重画也不会被收起。
  var DD_OPEN = '';
  var dropdown = function (id, o) {
    var open = DD_OPEN === id;
    return '<span class="sp' + (o.end ? ' end' : '') + (open ? ' open' : '') + '" data-dd="' + id + '">' +
      (o.ic ? '<span class="sp-ic" aria-hidden="true">' + o.ic + '</span>' : '') +
      '<button class="sp-btn" aria-haspopup="listbox" aria-expanded="' + open + '" title="' + esc(o.title) + '">' +
        esc(o.label) + '<span class="car" aria-hidden="true"></span></button>' +
      '<span class="sp-list" role="listbox">' + o.items.map(function (it) {
        return '<button class="sp-it' + (it.cls ? ' ' + it.cls : '') + (it.on ? ' on' : '') + '" role="option" aria-selected="' + !!it.on + '" data-v="' + esc(it.v) + '"' +
          (it.tip ? ' title="' + esc(it.tip) + '"' : '') + '>' + it.html + '</button>';
      }).join('') + '</span></span>';
  };
  var setDdOpen = function (id) {
    DD_OPEN = id;
    document.querySelectorAll('.sp[data-dd]').forEach(function (sp) {
      var on = sp.getAttribute('data-dd') === id;
      sp.classList.toggle('open', on);
      sp.querySelector('.sp-btn').setAttribute('aria-expanded', on);
    });
  };
  var bindDropdown = function (root, id, pick) {
    var sp = root && root.querySelector('.sp[data-dd="' + id + '"]');
    if (!sp) return;
    sp.querySelector('.sp-btn').onclick = function () { setDdOpen(DD_OPEN === id ? '' : id); };
    sp.querySelectorAll('.sp-it').forEach(function (it) {
      it.onclick = function () { setDdOpen(''); pick(it.getAttribute('data-v')); };
    });
  };
  document.addEventListener('click', function (e) {
    if (DD_OPEN && !e.target.closest('.sp[data-dd="' + DD_OPEN + '"]')) setDdOpen('');
  });
  document.addEventListener('keydown', function (e) {
    if (DD_OPEN && e.key === 'Escape') setDdOpen('');
  });

  // session 切换: name 右边那个下拉。最新那段直接叫「最新」, 其余写开始时刻; 每项带轮数。
  var latestSess = function () { return (D.sessions || [])[D.sessions.length - 1]; };
  var sessWhen = function (s) { return s.start ? fmtDay(s.start) : '(无时刻)'; };
  var sessItem = function (s, on) {
    return { v: s.key, on: on, tip: s.sessionId || '',
      html: '<span class="id">' + (s === latestSess() ? '最新 · ' : '') + esc(sessWhen(s)) + '</span><span class="n">' + s.turns + ' 轮</span>' };
  };
  var sessPicker = function () {
    var cur = (D.sessions || []).filter(function (s) { return s.key === D.session; })[0];
    return dropdown('sess', {
      title: '切换 session',
      label: !cur ? '全部' : cur === latestSess() ? '最新' : sessWhen(cur),
      items: [{ v: 'all', on: !cur, cls: 'all', html: '<span class="id">全部</span><span class="n">' + D.sessions.length + ' 段</span>' }]
        .concat(D.sessions.slice().reverse().map(function (s) { return sessItem(s, s.key === D.session); })),
    });
  };
  var bindSessPicker = function () {
    bindDropdown($('#rb-sp'), 'sess', function (v) { D.session = v || 'all'; loadWizard(D.role, true); });
  };

  // ── 左上名片的「日程与计划」──
  // 名片上那一行 📅 点开就是它 (main 的老交互: 同一个入口再点一次回到对话)。
  // 数据全是当前 role 名下的, 只读; 左栏 (room 列表) 不动, 只换右栏。
  var planEl = $('#plan-in');
  var srvNow = function () { return D.at ? D.at + (Date.now() - (D.recvAt || Date.now())) : Date.now(); };
  var fmtHM = function (ts) { var x = new Date(ts); return pad(x.getHours()) + ':' + pad(x.getMinutes()); };
  var roleNodeName = function () { return (D.wizard && D.cardRole === D.role && D.wizard.name) || (nodeOf(D.role) || {}).name || D.role; };
  var canOpen = function (n) { return !!n; };
  var openNode = function (target) { if (target) goRole(target); };
  // 两处数据源都认: 名册快照 (world, 每 6s 一次) 与这一页刚取的名片 (api/wizard)。
  // 同一份 plan 取 revision 大的那版 —— 免得晚到的旧回包把新状态盖回去。
  var plansForRole = function () {
    var by = {};
    (W.plans || []).filter(function (p) { return isRoleId(p.owner); }).forEach(function (p) { by[p.id] = p; });
    (D.plans || []).forEach(function (p) {
      var old = by[p.id];
      if (!old || (p.revision || 0) >= (old.revision || 0)) by[p.id] = p;
    });
    return Object.keys(by).map(function (id) { return by[id]; }).sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); });
  };
  // world 快照里有全量定时任务 (带 gate / 出错); 它还没到手时才退回名片里那几列。
  var schedulesForRole = function () {
    var pool = (W.schedules || []).length ? W.schedules : (D.schedules || []);
    return pool.filter(function (x) { return isRoleId(x.owner || x.createdBy || x.target); })
      .sort(function (a, b) { return (a.nextAt || 0) - (b.nextAt || 0); });
  };
  // 名片那一行字: 下一枪几点 / 几个计划; 定时出错就改写成出错数 (染红)。
  var planFact = function () {
    var ss = schedulesForRole(), ps = plansForRole();
    var bad = ss.filter(broken);
    var txt = [bad.length ? '日程 ⚠ ' + bad.length + ' 出错' : ss.length ? '日程 ' + fmtDayClock(ss[0].nextAt).replace(/^今天 /, '') : '',
      ps.length ? ps.length + ' 个计划' : ''].filter(Boolean).join(' · ') || '日程与计划';
    var detail = [ss.length ? ss.length + ' 条定时' : '', ps.length ? ps.length + ' 个计划' : ''].filter(Boolean).join(' · ');
    return ['📅', txt, (detail ? detail + ' · ' : '') + '点开看日程与计划', 'plan', bad.length ? 'bad' : ''];
  };
  // 对话 / 日程两栏互斥: 日程是当前 role 的另一面, 左栏 (room 列表) 留着。
  var resetPane = function () {
    S.pane = 'msgs';
    thread.hidden = false;
    if (planEl && planEl.parentNode) planEl.parentNode.hidden = true;
    if (boardEl && boardEl.parentNode) boardEl.parentNode.hidden = true;
    if (statsEl && statsEl.parentNode) statsEl.parentNode.hidden = true;
    if (taskDetail && taskDetail.classList.contains('on')) hideTaskDetail();
  };
  var setPane = function (v) {
    if (v === 'plan' || v === 'board' || v === 'stats') {
      S.pane = v; thread.hidden = true;
      if (planEl && planEl.parentNode) planEl.parentNode.hidden = v !== 'plan';
      if (boardEl && boardEl.parentNode) boardEl.parentNode.hidden = v !== 'board';
      if (statsEl && statsEl.parentNode) statsEl.parentNode.hidden = v !== 'stats';
    } else resetPane();
    if (S.pane === 'board') renderBoardPane();
    else if (S.pane === 'stats') renderStatsPane();
    else if (D.roomId && S.pane !== 'plan') renderRoom(); else renderWizard(true);
    try { history.replaceState(null, '', location.pathname + location.search + (S.pane === 'stats' ? '#stats' : '')); } catch (e) { /* 忽略 */ }
    renderSide();   // 侧栏标题行的「看板」开关跟着亮灭
  };
  if (planEl) planEl.parentNode.hidden = true;
  var boardEl = $('#board-in');
  if (boardEl) boardEl.parentNode.hidden = true;

  // ══ duty 看板 ═════════════════════════════════════════════════════
  // 房账本里的 duty 分四列 (已超时 / 开着 / 已完成 / 已取消·passed): 一张卡 = 一条 duty, 不新增任何账本语义。
  // 数据 /api/duties (服务端 shared/duty-board.ts 分列; 「已超时」与 daemon 催办同口径); 前端只管范围 / 过滤控件与绘制。
  // 时间范围不再自带: 跟随左栏标题行的时间窗 (WIN, 1h … 2d / 全部), 换窗即重取; 按「开账或关账落在范围内」收已关的,
  // 开着的 (含超时) 无论多久都在, 开账早于范围起点的标「跨期」。
  // 范围缺省只看当前 role 相关 (它是 asker 或 holder), 一键切「全部」。冷归档 room 服务端不载入, 页脚只报个数。
  var BD_REFRESH_MS = 15000;
  // 有在跑的节点 (「正在: …」实时行) 时快一点; 页面不可见时 tick 本来就不取。取的是同一个 /api/duties, 整棵树一次回包, 不逐节点打接口。
  var BD_LIVE_MS = 6000;
  var bdHasLive = function () {
    var d = B.data;
    if (!d) return false;
    var walk = function (n) { return !!n.card.live || n.children.some(walk); };
    return !!(d.tree && d.tree.roots.some(walk)) || Object.keys(d.columns || {}).some(function (k) { return d.columns[k].cards.some(function (c) { return !!c.live; }); });
  };
  var bdRefreshMs = function () { return bdHasLive() ? BD_LIVE_MS : BD_REFRESH_MS; };
  var BD_COLS = [
    ['overdue', '已超时', '开着, 且距最后一次活动超过催办阈值 (与 daemon 的催办同口径)'],
    ['open', '开着', '开着, 没到超时'],
    ['done', '已完成', '处理人以 done 关账'],
    ['dropped', '已取消 / passed', '处理人以 canceled / passed 关账 (没做, 不算交付)'],
  ];
  var BD_CLOSE = { canceled: '已取消', passed: 'passed', done: '已完成' };
  // view: 'tree' = 进展树 (按 for 把一件事的人话 / 派 / 子派串起来) | 'cols' = 四列账 + 陈年折叠条; blk = 树的 chip 过滤 (空 = 不滤); showStale = 展开陈年。
  var BD_VIEW_KEY = 'corps.role.boardView';
  var B = { who: '', win: -1, scope: 'role', room: '', channel: '', limit: 30, data: null, err: '', loading: false, gen: 0, at: 0,
    view: (function () { try { return localStorage.getItem(BD_VIEW_KEY) === 'cols' ? 'cols' : 'tree'; } catch (e) { return 'tree'; } })(), blk: '', showStale: false };
  // 一张卡此刻「卡在谁」(服务端 blockerOf 的结果): [词, 色, 说明]
  var BK = {
    human: ['等人', '#cf222e', '球在人手里: 人话还没回, 或成员反问了人'],
    approval: ['卡审批', '#e8743b', '停在审批卡 / 提问卡上, 等人点'],
    cold: ['休眠', '#9a6700', '持有人的 pane 不在 (下一句才会重新拉起), 没人在跑它'],
    idle: ['闲着', '#bf8700', '持有人在线但没在跑, 名下这条账没有进展'],
    peer: ['等同伴', '#0969da', '在等同伴: 反问了提问者, 或它派出的子活还开着'],
    running: ['在跑', '#2da44e', '持有人正在生成'],
    stale: ['陈年', '#8c959f', '静默超过 24 小时, 或持有人已不在名册 (只折叠显示, 账仍开着)'],
    done: ['已完成', '#1a7f3c', '处理人以 done 关账'],
    dropped: ['已放弃', '#b9c0ca', '以 canceled / passed 关账'],
  };
  // 顶部 chip: 一个 chip 可并几种 blocker (「没人在跑」= 休眠 + 闲着)。
  var BK_CHIPS = [['human', '等人', ['human']], ['approval', '卡审批', ['approval']], ['stall', '没人在跑', ['cold', 'idle']], ['peer', '等同伴', ['peer']], ['running', '在跑', ['running']], ['stale', '陈年', ['stale']]];
  var bkChip = function (k) { return BK_CHIPS.filter(function (c) { return c[0] === k; })[0]; };
  // 范围起点 = 左栏时间窗 (WIN 分钟; 0 = 全部 = 不设下界); 终点恒开。
  var bdSpan = function () { return { since: WIN ? srvNow() - WIN * 60000 : 0, until: 0 }; };
  // 当前 role 的账本身份: wizard = uid, 人 = human:<id>; 认不出 (名册还没到) 就没有「仅我相关」。
  var bdWho = function () { return D.uid || (/^human:/.test(D.role || '') ? D.role : ''); };
  var bdDur = function (ms) {
    var m = Math.floor(Math.max(0, ms) / 60000);
    if (m < 1) return '不到 1 分钟';
    if (m < 60) return m + ' 分钟';
    if (m < 1440) return Math.floor(m / 60) + ' 小时';
    return Math.floor(m / 1440) + ' 天' + (Math.floor((m % 1440) / 60) ? ' ' + Math.floor((m % 1440) / 60) + ' 小时' : '');
  };
  var loadBoard = function (quiet) {
    var sp = bdSpan(), gen = ++B.gen, who = B.scope === 'role' ? bdWho() : '';
    B.at = Date.now(); B.who = who; B.win = WIN;
    if (!quiet) { B.loading = true; paintBoard(); }
    return api('api/duties', { since: sp.since || '', until: sp.until || '', who: who, room: B.room, channel: B.channel, limit: B.limit, tree: B.view === 'tree' ? '1' : '' }).then(function (r) {
      if (gen !== B.gen) return;
      B.loading = false;
      if (r && r.ok) { B.data = r; B.err = ''; } else { B.data = null; B.err = (r && r.error) || '看板加载失败'; }
      paintBoard();
    }).catch(function () { if (gen === B.gen) { B.loading = false; B.err = '看板加载失败 (网络)'; paintBoard(); } });
  };
  var bdWhen = function (c, now) {
    return c.closedAt
      ? (c.blocker === 'done' ? '✓ ' : '✕ ') + esc((BD_CLOSE[c.closeStatus] || c.closeStatus || '') + ' ' + fmtDay(c.closedAt)) + ' · 用时 ' + esc(bdDur(c.closedAt - c.openedAt))
      : '开了 ' + esc(bdDur(now - c.openedAt)) + (c.idleMs >= 60000 ? ' · 静默 ' + esc(bdDur(c.idleMs)) : '');
  };
  // 三段卡的后两段: 「做」= 过程摘要 (在跑的账换成「正在: 工具 对象 · 多久前」), 「交代」= 关账行说了什么 + commit / 产物。服务端一次随看板给齐, 不逐节点取。
  var bdBase = function (p) { return String(p).split('/').pop(); };
  var bdDo = function (c) {
    if (c.live) return '<span class="bt-do live"><i class="bt-pulse" aria-hidden="true"></i>正在 <b>' + esc(c.live.tool) + '</b>' + (c.live.target ? ' <code>' + esc(c.live.target) + '</code>' : '') + ' · ' + esc(fmtAgo(c.live.at)) + (c.dg ? ' · ' + esc(c.dg) : '') + '</span>';
    return c.dg ? '<span class="bt-do"><em>做</em>' + esc(c.dg) + '</span>' : '';
  };
  var bdFin = function (c) {
    var b = c.brief;
    if (!c.closedAt || !b || !(b.line || (b.commits || []).length || (b.artifacts || []).length)) return '';
    return '<span class="bt-fin ' + (c.blocker === 'done' ? 'ok' : 'drop') + '"><em>交代</em>' + (b.line ? esc(b.line) : '') +
      (b.commits || []).filter(function (h) { return (b.line || '').indexOf(h) < 0; }).map(function (h) { return ' <code class="bt-sha">' + esc(h) + '</code>'; }).join('') +
      (b.artifacts || []).map(function (a) { return ' <span class="bt-art" title="' + esc(a) + '">📎 ' + esc(bdBase(a)) + '</span>'; }).join('') + '</span>';
  };
  // 派的材料: 带了几个附件 / 要等几项前置账交代才开工 (只给个数, 点节点跳到派活那一行看原文)。
  var bdMat = function (c) {
    return (c.files ? '<span class="rv-chip" title="派活时带了 ' + c.files + ' 个附件">📎 ' + c.files + '</span>' : '') +
      (c.after ? '<span class="rv-chip" title="要等 ' + c.after + ' 项前置账交代后才开工">⏳ 等 ' + c.after + ' 项</span>' : '');
  };
  var bdWho2 = function (c) { return esc(safeName(c.askerName || '?')) + ' <span class="bd-arr">→</span> ' + esc(safeName(c.holderName || '?')); };
  var bkTag = function (b) { var k = BK[b]; return k ? '<span class="bd-bk" style="--bk:' + k[1] + '" title="' + esc(k[2]) + '">' + k[0] + '</span>' : ''; };
  var bdCard = function (c, now) {
    var who = bdWho2(c);
    var when = bdWhen(c, now);
    var tip = '#' + c.seq + ' · ' + (DUTY_KIND[c.kind] || c.kind) + ' · 开于 ' + fmtDay(c.openedAt) + ' · ' + c.roomLabel + ' · 点击跳到这条消息';
    return '<button type="button" class="bd-card ' + c.column + '" data-room="' + esc(c.room) + '" data-msg="' + esc(c.msg) + '" title="' + esc(tip) + '">' +
      '<span class="bd-t">' + (esc(c.title || c.summary) || '<i>(无正文)</i>') + '</span>' +
      '<span class="bd-who">' + who + '<span class="bd-kind">' + esc(DUTY_KIND[c.kind] || c.kind) + '</span></span>' +
      bdDo(c) + bdFin(c) +
      '<span class="bd-meta">' + (c.closedAt ? '' : bkTag(c.blocker)) + bdMat(c) + '<span class="rv-chip">' + esc(c.roomLabel) + '</span>' +
      (c.channel ? '<span class="rv-chip go">' + esc(c.channel.name) + '</span>' : '') +
      (c.carried ? '<span class="rv-chip warn" title="开账早于所选时间范围, 只因还开着才在 (开着的账不受时间范围约束)">跨期</span>' : '') +
      '<span class="bd-age' + (c.column === 'overdue' ? ' bad' : '') + '">' + when + '</span></span></button>';
  };
  var bdBar = function () {
    var segs = '<span class="bd-win" title="看板的时间范围跟随左栏标题行的时间窗 (⏱ 下拉): 开账或关账落在窗内的已关账 + 所有还开着的账">⏱ ' + esc(WIN ? winLabel() : '全部') + ' <i>(跟随左栏)</i></span>';
    var custom = '';
    var me = bdWho();
    var scope = me ? '<span class="bd-seg" role="group" aria-label="范围">' +
      '<button type="button" data-bd-scope="role"' + (B.scope === 'role' ? ' class="on"' : '') + ' title="只看 ' + esc(roleNodeName()) + ' 当 asker 或 holder 的账">仅 ' + esc(roleNodeName()) + '</button>' +
      '<button type="button" data-bd-scope="all"' + (B.scope === 'all' ? ' class="on"' : '') + '>全部</button></span>' : '';
    var sp = bdSpan(), rooms = (W.rooms || []).filter(function (r) { return r.openDuties > 0 || !sp.since || (r.last && r.last.at >= sp.since); })
      .sort(function (a, b) { return (b.last ? b.last.at : 0) - (a.last ? a.last.at : 0); }).slice(0, 80);
    if (B.room && !rooms.some(function (r) { return r.id === B.room; })) { var cur = roomById(B.room); if (cur) rooms.unshift(cur); }
    var roomDd = dropdown('bdroom', {
      ic: '💬', title: '只看一个 room 里的账', label: B.room ? (roomTitle(roomById(B.room)) || B.room) : '全部 room',
      items: [{ v: '', on: !B.room, html: '<span class="id">全部 room</span>' }].concat(rooms.map(function (r) {
        return { v: r.id, on: r.id === B.room, html: '<span class="id">' + esc(roomTitle(r)) + '</span>' + (r.openDuties ? '<span class="n">' + r.openDuties + ' 开</span>' : '') };
      })),
    });
    var chs = (W.channels || []);
    var chDd = chs.length ? dropdown('bdch', {
      ic: '📣', title: '只看一个频道名下 (帖子 room) 的账', label: B.channel ? ((chs.filter(function (c) { return c.id === B.channel; })[0] || {}).name || B.channel) : '全部频道',
      items: [{ v: '', on: !B.channel, html: '<span class="id">全部频道</span>' }].concat(chs.map(function (c) {
        return { v: c.id, on: c.id === B.channel, html: '<span class="id">' + esc(c.name || c.id) + '</span>' };
      })),
    }) : '';
    var view = '<span class="bd-seg" role="group" aria-label="视图">' +
      '<button type="button" data-bd-view="tree"' + (B.view === 'tree' ? ' class="on"' : '') + ' title="按事看: 把一件事的人话 / 派活 / 子派活按血缘 (for) 串成树, 每个节点标出卡在谁">树</button>' +
      '<button type="button" data-bd-view="cols"' + (B.view === 'cols' ? ' class="on"' : '') + ' title="按账本状态分列看">列</button></span>';
    return '<div class="bd-bar">' + view + segs + custom + scope + roomDd + chDd + '</div>';
  };
  // ── 进展树 ──
  // 服务端 (shared/duty-tree.ts) 已按 for 串好森林并给出每个节点的 blocker 与子树汇总; 这里只画: 顶部 chip (计数 + 过滤) + 缩进列表。
  // 陈年节点默认不画 (父节点上留一句「+N 条陈年」), 整棵都陈年的树收进底部折叠条; 点节点跳到开这条账的那一行。
  var bkMatch = function (c) {
    var chip = B.blk && bkChip(B.blk);
    return !!chip && chip[2].indexOf(c.blocker) >= 0;
  };
  var btCount = function (n) { return 1 + n.children.reduce(function (a, k) { return a + btCount(k); }, 0); };
  var btHas = function (n) { return bkMatch(n.card) || n.children.some(btHas); };
  var btNode = function (n, now, root) {
    var c = n.card, kids = n.children.filter(function (k) { return B.showStale || k.card.blocker !== 'stale'; });
    var folded = n.children.filter(function (k) { return !(B.showStale || k.card.blocker !== 'stale'); }).reduce(function (a, k) { return a + btCount(k); }, 0);
    var k0 = BK[c.blocker] || BK.idle;
    // 视觉层级: 在跑 (run) 与球在别人手上 (wait: 等人/卡审批/等同伴) 突出; 终态 done/dropped (closed) 弱化收紧; 休眠/闲着/陈年保持中性。
    var st = c.blocker === 'running' ? ' run'
      : c.blocker === 'human' || c.blocker === 'approval' || c.blocker === 'peer' ? ' wait'
      : c.blocker === 'done' || c.blocker === 'dropped' ? ' closed' : '';
    var sum = root && n.descendants ? '<span class="bt-sum" title="这件事名下一共 ' + n.descendants + ' 条下游账, 其中 ' + n.closed + ' 条已关账">' + n.closed + '/' + n.descendants + ' 已交代' +
      (n.summary !== c.blocker ? ' · 整体 ' + bkTag(n.summary) : '') + '</span>' : '';
    var tip = (st === ' closed' && c.summary ? c.summary + ' · ' : '') + '#' + c.seq + ' · ' + (DUTY_KIND[c.kind] || c.kind) + ' · 开于 ' + fmtDay(c.openedAt) + ' · ' + c.roomLabel + ' · ' + k0[2] + ' · 点击跳到这条消息';
    return '<li class="bt-li">' +
      '<button type="button" class="bt-n' + st + (bkMatch(c) ? ' hit' : '') + (root ? ' root' : '') + '" style="--bk:' + k0[1] + '" data-room="' + esc(c.room) + '" data-msg="' + esc(c.msg) + '" title="' + esc(tip) + '">' +
        '<span class="bt-dot"></span>' +
        '<span class="bt-body"><span class="bt-t">' + (esc(c.title || c.summary) || '<i>(无正文)</i>') + '</span>' +
        '<span class="bt-meta">' + bdWho2(c) + '<span class="bd-kind">' + esc(DUTY_KIND[c.kind] || c.kind) + '</span>' + bkTag(c.blocker) + sum + bdMat(c) +
        '<span class="rv-chip">' + esc(c.roomLabel) + '</span><span class="bd-age' + (c.column === 'overdue' ? ' bad' : '') + '">' + bdWhen(c, now) + '</span></span>' +
        bdDo(c) + bdFin(c) + '</span></button>' +
      (kids.length ? '<ul class="bt-ul">' + kids.map(function (k) { return btNode(k, now, false); }).join('') + '</ul>' : '') +
      (folded ? '<div class="bt-fold">+' + folded + ' 条陈年已折叠</div>' : '') + '</li>';
  };
  var btChips = function (counts) {
    return '<div class="bt-chips" role="group" aria-label="按卡在谁过滤">' + BK_CHIPS.map(function (c) {
      var n = c[2].reduce(function (a, b) { return a + ((counts || {})[b] || 0); }, 0), k = BK[c[2][0]];
      return '<button type="button" class="bt-chip' + (B.blk === c[0] ? ' on' : '') + (n ? '' : ' zero') + '" data-bt-chip="' + c[0] + '" style="--bk:' + k[1] + '" title="' + esc(k[2]) + '"><i></i>' + c[1] + ' <b>' + n + '</b></button>';
    }).join('') + (B.blk ? '<button type="button" class="bt-chip clr" data-bt-chip="">清除过滤</button>' : '') + '</div>';
  };
  var treeHTML = function (d, now) {
    var t = d.tree;
    if (!t) return '<div class="rv-note">这个 daemon 还没有进展树 (老版本)。切到「列」看账。</div>';
    var roots = t.roots.filter(function (r) { return !B.blk || btHas(r); });
    var live = roots.filter(function (r) { return r.summary !== 'stale'; });
    var stale = roots.filter(function (r) { return r.summary === 'stale'; });
    var more = t.total > t.roots.length ? '<div class="bd-foot">只显示最靠前的 ' + t.roots.length + ' 棵 (共 ' + t.total + ' 棵)</div>' : '';
    var staleBox = stale.length ? '<section class="bd-stale"><button type="button" class="bd-stale-h" data-bd-stale="1">' + (B.showStale ? '▾' : '▸') + ' 陈年 <b>' + stale.length + '</b> 棵 <i>整棵都静默超过 24 小时或持有人已不在名册, 默认折叠</i></button>' +
      (B.showStale ? '<ul class="bt-ul bt-top">' + stale.map(function (r) { return btNode(r, now, true); }).join('') + '</ul>' : '') + '</section>' : '';
    var body = live.length ? '<ul class="bt-ul bt-top">' + live.map(function (r) { return btNode(r, now, true); }).join('') + '</ul>'
      : '<div class="bd-none">' + (B.blk ? '没有符合过滤的事' : '没有在办的事') + '</div>';
    var foot = '<div class="bd-foot">已载入 ' + d.loaded + ' 个 room' + (d.archived ? ' · 另有 ' + d.archived + ' 个冷归档 room 未载入' : '') + (B.loading ? ' · 刷新中…' : '') + '</div>';
    return btChips(t.counts) + '<div class="bt-wrap">' + body + staleBox + more + '</div>' + foot;
  };
  var staleStrip = function (d, now) {
    var v = d.columns.stale || { total: 0, cards: [] };
    if (!v.total) return '';
    var more = v.total > v.cards.length ? '<button type="button" class="rv-older bd-more" data-bd-more="1">显示更多 (还有 ' + (v.total - v.cards.length) + ')</button>' : '';
    return '<section class="bd-stale"><button type="button" class="bd-stale-h" data-bd-stale="1">' + (B.showStale ? '▾' : '▸') + ' 陈年 <b>' + v.total + '</b> <i>静默超过 24 小时或持有人已不在名册, 默认折叠</i></button>' +
      (B.showStale ? '<div class="bd-stale-cards">' + v.cards.map(function (x) { return bdCard(x, now); }).join('') + more + '</div>' : '') + '</section>';
  };
  var paintBoard = function () {
    if (!boardEl || S.pane !== 'board') return;
    var d = B.data, now = srvNow();
    var body;
    if (B.err) body = '<div class="rv-note">' + esc(B.err) + '</div>';
    else if (!d) body = LOADING_HTML;
    else {
      var cols = BD_COLS.map(function (c) {
        var v = d.columns[c[0]] || { total: 0, cards: [] };
        var more = v.total > v.cards.length ? '<button type="button" class="rv-older bd-more" data-bd-more="1">显示更多 (还有 ' + (v.total - v.cards.length) + ')</button>' : '';
        return '<section class="bd-col ' + c[0] + '"><h3 title="' + esc(c[2]) + '"><span>' + c[1] + '</span><b>' + v.total + '</b></h3>' +
          '<div class="bd-cards">' + (v.cards.length ? v.cards.map(function (x) { return bdCard(x, now); }).join('') : '<div class="bd-none">没有</div>') + more + '</div></section>';
      }).join('');
      var foot = '<div class="bd-foot">已载入 ' + d.loaded + ' 个 room' + (d.archived ? ' · 另有 ' + d.archived + ' 个冷归档 room 未载入 (其中的账已不在看板里)' : '') +
        (B.loading ? ' · 刷新中…' : '') + '</div>';
      body = B.view === 'tree' ? treeHTML(d, now) : '<div class="bd-cols">' + cols + '</div>' + staleStrip(d, now) + foot;
    }
    var html = bdBar() + body;
    if (boardEl._html === html) return;
    // 重画会蹭掉滚动: 外层与每一列各记一份, 画完补回。
    var tops = Array.prototype.map.call(boardEl.querySelectorAll('.bd-cards'), function (e) { return e.scrollTop; });
    var top = boardEl.scrollTop;
    boardEl._html = html;
    boardEl.innerHTML = html;
    boardEl.scrollTop = top;
    Array.prototype.forEach.call(boardEl.querySelectorAll('.bd-cards'), function (e, i) { if (tops[i]) e.scrollTop = tops[i]; });
    bindBoard();
  };
  var bdRefetch = function () { B.limit = 30; B.data = null; boardEl._html = ''; loadBoard(); };
  var bindBoard = function () {
    boardEl.querySelectorAll('[data-bd-scope]').forEach(function (b) { b.onclick = function () { B.scope = b.getAttribute('data-bd-scope'); bdRefetch(); }; });
    boardEl.querySelectorAll('[data-bd-view]').forEach(function (b) {
      b.onclick = function () {
        var v = b.getAttribute('data-bd-view');
        if (v === B.view) return;
        B.view = v; try { localStorage.setItem(BD_VIEW_KEY, v); } catch (e) { /* 忽略 */ }
        bdRefetch();
      };
    });
    boardEl.querySelectorAll('[data-bt-chip]').forEach(function (b) { b.onclick = function () { var k = b.getAttribute('data-bt-chip'); B.blk = B.blk === k ? '' : k; if (k === 'stale' && B.blk) B.showStale = true; paintBoard(); }; });
    boardEl.querySelectorAll('[data-bd-stale]').forEach(function (b) { b.onclick = function () { B.showStale = !B.showStale; paintBoard(); }; });
    bindDropdown(boardEl, 'bdroom', function (v) { B.room = v; bdRefetch(); });
    bindDropdown(boardEl, 'bdch', function (v) { B.channel = v; bdRefetch(); });
    boardEl.querySelectorAll('.bd-more').forEach(function (b) { b.onclick = function () { B.limit += 30; loadBoard(true); }; });
    boardEl.querySelectorAll('.bd-card, .bt-n').forEach(function (b) {
      b.onclick = function () { jumpRow({ id: b.getAttribute('data-msg'), room: b.getAttribute('data-room') }); };
    });
  };
  var renderBoardPane = function () {
    var me = B.scope === 'role' && bdWho();
    header('<span class="rv-lb">📋</span> duty 看板',
      me ? esc(roleNodeName()) + ' 相关的账' : '全部 room 的账',
      '<button class="rv-act" id="rv-back">‹ 对话</button>');
    rolebar();
    renderGraphSide();
    renderUsage();
    paintBoard();
    // 名片 (D.uid) 比第一次取数晚到: 当事人变了就按新的取, 不拿「全部」冒充「仅我相关」。
    if ((B.scope === 'role' ? bdWho() : '') !== B.who || B.win !== WIN) bdRefetch();
    else if (!B.data && !B.loading) loadBoard();
    else if (Date.now() - B.at > bdRefreshMs()) loadBoard(true);
  };

  // ══ 统计视图 ══════════════════════════════════════════════════════
  // 数据 /api/stats (shared/stats.ts 把事件日志折成 5 分钟桶, 再并成窗口步长); 前端只画: 数字表 + 三张共用时间轴的图
  // (用量 / 延迟 / 并行), 鼠标十字线联动。不引图表库 —— 手写 SVG。URL 用 #stats 可分享。
  var ST_KEY = 'corps.role.statsWin';
  var ST_REFRESH_MS = 60000;
  var ST_WINS = [['6h', '6 小时'], ['24h', '24 小时'], ['7d', '7 天'], ['30d', '30 天']];
  var ST_METRICS = [['out', '输出'], ['in', '输入'], ['cr', '缓存读'], ['cw', '缓存写'], ['all', '合计'], ['calls', '调用数']];
  // 分类色: 色盲友好的一组, 按模型出现顺序稳定分配 (换窗口颜色不变)。
  var ST_COLORS = ['#2f6fed', '#e8743b', '#19a98b', '#a64dd6', '#d9a600', '#c2417a', '#7a869a'];
  var ST_KIND = [['out', '输出', '#2f6fed'], ['in', '输入 (新鲜)', '#e8743b'], ['cr', '缓存读', '#19a98b'], ['cw', '缓存写', '#a64dd6']];
  // 并行图的桶宽: '' = 窗口自带的步长 (其余几张图的同一把尺); 其余按名。窗口的跨度是上限, 细于 5 分钟的要读原始行 (只有 6h / 24h), 实时只有 6h —— 与后端 parBucketOk 同一条规则。
  var ST_PAR_KEY = 'corps.role.statsPar', ST_DEPS_KEY = 'corps.role.statsDeps';
  var ST_PARS = [['', '默认', 0], ['live', '实时', 15000], ['1m', '1 分', 60000], ['30m', '30 分', 1800000], ['1h', '1 小时', 3600000], ['3h', '3 小时', 10800000], ['6h', '6 小时', 21600000], ['24h', '24 小时', 86400000]];
  var ST_WIN_MS = { '6h': 21600000, '24h': 86400000, '7d': 604800000, '30d': 2592000000 };
  var stParOk = function (b, win) {
    var e = ST_PARS.filter(function (x) { return x[0] === b; })[0];
    return !!e && (e[0] === '' || (e[2] <= ST_WIN_MS[win] && (e[2] >= 300000 || ((win === '6h' || win === '24h') && (e[0] !== 'live' || win === '6h')))));
  };
  var ST = { win: '24h', metric: 'out', by: 'model', lat: 'dur', par: '', deps: true, data: null, err: '', loading: false, at: 0, colors: {}, ro: {} };
  try { var stw = localStorage.getItem(ST_KEY); if (stw && ST_WINS.some(function (w) { return w[0] === stw; })) ST.win = stw; } catch (e) { /* 隐私模式 */ }
  try { var stp = localStorage.getItem(ST_PAR_KEY); if (stp && ST_PARS.some(function (x) { return x[0] === stp; })) ST.par = stp; ST.deps = localStorage.getItem(ST_DEPS_KEY) !== '0'; } catch (e) { /* 隐私模式 */ }
  var statsEl = $('#stats-in');
  if (statsEl) statsEl.parentNode.hidden = true;
  var STATS_SVG = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 13.5h11M3.5 11l3-4 2.5 2.5L13 4"/></svg>';
  var stColor = function (m) {
    if (m === 'other') return '#9aa3b2';
    if (!(m in ST.colors)) ST.colors[m] = ST_COLORS[Object.keys(ST.colors).length % ST_COLORS.length];
    return ST.colors[m];
  };
  var stShortModel = function (m) { return String(m).replace(/^claude-/, ''); };
  var stNum = function (v) {
    if (v == null) return '–';
    var a = Math.abs(v);
    if (a >= 1e9) return (v / 1e9).toFixed(a >= 1e10 ? 0 : 1) + 'G';
    if (a >= 1e6) return (v / 1e6).toFixed(a >= 1e7 ? 0 : 1) + 'M';
    if (a >= 1e4) return Math.round(v / 1e3) + 'k';
    if (a >= 1e3) return (v / 1e3).toFixed(1) + 'k';
    return a >= 100 || v === Math.round(v) ? String(Math.round(v)) : v.toFixed(1);
  };
  var stSec = function (ms) { return ms == null ? '–' : ms >= 60000 ? (ms / 60000).toFixed(1) + 'm' : (ms / 1000).toFixed(ms >= 10000 ? 0 : 1) + 's'; };
  var stDelta = function (cur, prev, goodDown) {
    if (cur == null || prev == null || !prev) return '';
    var p = Math.round((cur - prev) / prev * 100);
    if (!p) return '<i class="st-d">±0%</i>';
    var bad = goodDown ? p > 0 : p < 0;
    return '<i class="st-d ' + (Math.abs(p) < 10 ? '' : bad ? 'bad' : 'ok') + '">' + (p > 0 ? '+' : '') + p + '%</i>';
  };
  var stTime = function (t, win) {
    var d = new Date(t), p = function (n) { return (n < 10 ? '0' : '') + n; };
    return win === '7d' || win === '30d' ? (d.getMonth() + 1) + '/' + d.getDate() + (win === '7d' ? ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) : '') : p(d.getHours()) + ':' + p(d.getMinutes());
  };
  var stNice = function (max) {
    if (!(max > 0)) return 1;
    var e = Math.pow(10, Math.floor(Math.log(max) / Math.LN10)), f = max / e;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * e;
  };

  // 一张图: series = [{name, color, vals, dash?}]; kind = 'bars' (堆叠) | 'lines' | 'area' (阶梯面积 + 折线)。
  // 返回 html; 十字线靠 .st-cur 与外层的 data-n / data-id 在 bindStats 里联动。
  var stChart = function (id, d, o) {
    var W = Math.max(300, (statsEl ? statsEl.clientWidth : 800) - 34), H = o.h || 150;
    var L = 44, R = o.right ? 42 : 8, T = 8, B = 20, pw = W - L - R, ph = H - T - B, n = d.n;
    var stack = o.kind === 'bars';
    // 纵轴上限: 堆叠 = 每格各系列之和的最大值, 其余 = 各系列最大值; 取「好看」的整数刻度。
    var colTop = function (i) { return stack ? o.series.reduce(function (acc, sr) { return acc + (sr.vals[i] || 0); }, 0) : o.series.reduce(function (m, sr) { return Math.max(m, sr.vals[i] || 0); }, 0); };
    // 折线图的纵轴按第 97 百分位封顶 (一两个超长调用不该把整张图压扁); 超出的点贴在顶上。
    var capOf = function () {
      var all = o.series.reduce(function (a, sr) { return a.concat(sr.vals.filter(function (v) { return v != null; })); }, []).sort(function (x, y) { return x - y; });
      return all.length ? all[Math.min(all.length - 1, Math.floor(all.length * 0.97))] * 1.15 : 0;
    };
    var max = o.max != null ? o.max : o.kind === 'lines' ? stNice(capOf()) : stNice(Array.apply(null, { length: n }).reduce(function (m, _, i) { return Math.max(m, colTop(i)); }, 0));
    // yint: 纵轴只出整数刻度 (并行 wizard 数) —— 上限取 4 的倍数, 4 等分后每个刻度都是整数。
    var yfmt = o.yfmt;
    if (o.yint) { max = Math.max(4, Math.ceil(max / 4) * 4); yfmt = function (v) { return String(Math.round(v)); }; }
    var clip = function (v) { return Math.min(v, max); };
    var X = function (i) { return L + (i + 0.5) * pw / n; };
    var Y = function (v) { return T + ph - (v / max) * ph; };
    var out = ['<svg class="st-svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '">'];
    for (var g = 0; g <= 4; g++) {
      var gv = max * g / 4, gy = Y(gv);
      out.push('<line class="st-grid" x1="' + L + '" x2="' + (W - R) + '" y1="' + gy + '" y2="' + gy + '"/><text class="st-ax" x="' + (L - 5) + '" y="' + (gy + 3.5) + '" text-anchor="end">' + esc(yfmt(gv)) + '</text>');
    }
    var ticks = Math.max(2, Math.floor(pw / (d.win === '7d' ? 140 : 100)));
    for (var k = 0; k <= ticks; k++) {
      var ti = Math.min(n - 1, Math.round(k * (n - 1) / ticks));
      out.push('<text class="st-ax" x="' + X(ti) + '" y="' + (H - 5) + '" text-anchor="' + (k === 0 ? 'start' : k === ticks ? 'end' : 'middle') + '">' + stTime(d.from + ti * d.step, d.win) + '</text>');
    }
    if (o.kind === 'steps') {
      // 阶梯堆叠面积: 每格一段平台, 各系列自下而上叠; null (没采样) 按 0 画。lines = 叠在上面的阶梯折线 (同一纵轴); right = 另一把尺的细线 (如 MemAvailable)。
      var base = Array.apply(null, { length: n }).map(function () { return 0; });
      o.series.forEach(function (sr) {
        var top = base.map(function (b0, i) { return b0 + (sr.vals[i] || 0); }), up = [], dn = [];
        top.forEach(function (v, i) { var x0 = L + i * pw / n, x1 = L + (i + 1) * pw / n; up.push(x0.toFixed(1) + ',' + Y(v).toFixed(1), x1.toFixed(1) + ',' + Y(v).toFixed(1)); });
        base.forEach(function (v, i) { var x0 = L + i * pw / n, x1 = L + (i + 1) * pw / n; dn.unshift(x1.toFixed(1) + ',' + Y(v).toFixed(1), x0.toFixed(1) + ',' + Y(v).toFixed(1)); });
        out.push('<polygon points="' + up.join(' ') + ' ' + dn.join(' ') + '" fill="' + sr.color + '" fill-opacity=".78"/>');
        base = top;
      });
      (o.lines || []).forEach(function (ln) {
        var lp = [];
        ln.vals.forEach(function (v, i) { var y = Y(v || 0); lp.push((L + i * pw / n).toFixed(1) + ',' + y.toFixed(1), (L + (i + 1) * pw / n).toFixed(1) + ',' + y.toFixed(1)); });
        out.push('<polyline points="' + lp.join(' ') + '" fill="none" stroke="' + ln.color + '" stroke-width="1.3"' + (ln.dash ? ' stroke-dasharray="' + ln.dash + '"' : '') + '/>');
      });
      if (o.right) {
        var rm = o.right.max, ry = function (v) { return T + ph - (v / rm) * ph; }, rp = [];
        o.right.vals.forEach(function (v, i) { if (v != null) rp.push(X(i).toFixed(1) + ',' + ry(v).toFixed(1)); });
        if (rp.length > 1) out.push('<polyline points="' + rp.join(' ') + '" fill="none" stroke="' + o.right.color + '" stroke-width="1"/>');
        for (var rg = 0; rg <= 4; rg += 2) out.push('<text class="st-ax" x="' + (W - R + 4) + '" y="' + (ry(rm * rg / 4) + 3.5) + '" fill="' + o.right.color + '">' + esc(o.right.fmt(rm * rg / 4)) + '</text>');
      }
    } else if (o.kind === 'bars') {
      var bw = Math.max(1, pw / n * 0.86);
      for (var i = 0; i < n; i++) {
        var acc = 0;
        o.series.forEach(function (s) {
          var v = s.vals[i] || 0;
          if (v <= 0) return;
          out.push('<rect x="' + (X(i) - bw / 2).toFixed(1) + '" y="' + Y(acc + v).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.max(0.5, Y(acc) - Y(acc + v)).toFixed(1) + '" fill="' + s.color + '"/>');
          acc += v;
        });
      }
    } else if (o.kind === 'area') {
      var s0 = o.series[0], pts = [];
      s0.vals.forEach(function (v, i) { var x0 = L + i * pw / n, x1 = L + (i + 1) * pw / n, y = Y(v || 0); pts.push(x0.toFixed(1) + ',' + y.toFixed(1), x1.toFixed(1) + ',' + y.toFixed(1)); });
      out.push('<polygon points="' + L + ',' + Y(0) + ' ' + pts.join(' ') + ' ' + (W - R) + ',' + Y(0) + '" fill="' + s0.color + '" fill-opacity=".22"/>');
      o.series.slice(1).forEach(function (s) {
        var lp = [];
        s.vals.forEach(function (v, i) { var y = Y(v || 0); lp.push((L + i * pw / n).toFixed(1) + ',' + y.toFixed(1), (L + (i + 1) * pw / n).toFixed(1) + ',' + y.toFixed(1)); });
        out.push('<polyline points="' + lp.join(' ') + '" fill="none" stroke="' + s.color + '" stroke-width="1.4"' + (s.dash ? ' stroke-dasharray="' + s.dash + '"' : '') + '/>');
      });
    } else {
      o.series.forEach(function (s) {
        // null = 这一桶没有数据: 断线, 不连成 0。
        var seg = [], flush = function () { if (seg.length > 1) out.push('<polyline points="' + seg.join(' ') + '" fill="none" stroke="' + s.color + '" stroke-width="1.6"' + (s.dash ? ' stroke-dasharray="' + s.dash + '"' : '') + '/>'); else if (seg.length === 1) { var q = seg[0].split(','); out.push('<circle cx="' + q[0] + '" cy="' + q[1] + '" r="1.8" fill="' + s.color + '"/>'); } seg = []; };
        s.vals.forEach(function (v, i) { if (v == null) flush(); else seg.push(X(i).toFixed(1) + ',' + Y(clip(v)).toFixed(1)); });
        flush();
      });
      if (o.marks) o.marks.forEach(function (c, i) { if (c > 0) out.push('<circle cx="' + X(i).toFixed(1) + '" cy="' + (T + ph - 3) + '" r="3" fill="#cf222e"><title>' + c + ' 条 &lt;synthetic&gt; (CLI 自己写的 API 报错 / 占位)</title></circle>'); });
    }
    out.push('<line class="st-cur" x1="0" x2="0" y1="' + T + '" y2="' + (T + ph) + '" style="display:none"/></svg>');
    return '<div class="st-chart" data-id="' + id + '" data-n="' + n + '" data-l="' + L + '" data-pw="' + pw + '">' + out.join('') + '</div>';
  };
  var stLegend = function (items) {
    return '<div class="st-lg">' + items.map(function (it) {
      return '<span><i class="st-sw' + (it.dash ? ' dash' : '') + '" style="' + (it.dash ? 'border-top-color:' : 'background:') + it.color + '"></i>' + esc(it.name) + '</span>';
    }).join('') + '</div>';
  };

  var stRows = function (d) {
    return d.models.map(function (m) {
      var t = d.totals[m] || {}, p = d.prev[m] || {};
      return '<tr><td><i class="st-sw" style="background:' + stColor(m) + '"></i>' + esc(stShortModel(m)) + '</td>' +
        '<td>' + stNum(t.calls) + '</td><td>' + stNum(t.out) + '</td><td>' + stNum(t.in + t.cacheRead + t.cacheWrite) + '</td>' +
        '<td>' + (t.hit == null ? '–' : Math.round(t.hit * 100) + '%') + '</td>' +
        '<td>' + stSec(t.p50) + stDelta(t.p50, p.p50, true) + '</td><td>' + stSec(t.p90) + stDelta(t.p90, p.p90, true) + '</td>' +
        '<td>' + (t.tps50 == null ? '–' : Math.round(t.tps50)) + stDelta(t.tps50, p.tps50, false) + '</td><td>' + (t.tps10 == null ? '–' : Math.round(t.tps10)) + '</td></tr>';
    }).join('');
  };
  var stFix = function (v) { return v == null ? '–' : Math.round(v) + ''; };
  // P = 并行图自己的一份数据 {n, from, step, win, avg, max, dist, states}: 选了桶宽 = 后端给的 parallel, 没选 = 窗口自带的步长 (d.par / d.states)。
  var stParOf = function (d) {
    var p = ST.par && stParOk(ST.par, d.win) && d.parallel && d.parallel.bucket === ST.par ? d.parallel : null;
    return p ? { n: p.n, from: p.from, step: p.step, win: d.win, avg: p.avg, max: p.max, dist: p.dist, states: p.states, bucket: p.bucket }
      : { n: d.n, from: d.from, step: d.step, win: d.win, avg: d.par.avg, max: d.par.max, dist: d.par.dist, states: d.states, bucket: '' };
  };
  var stStepText = function (ms) { return ms >= 3600000 ? ms / 3600000 + ' 小时' : ms >= 60000 ? ms / 60000 + ' 分钟' : ms / 1000 + ' 秒'; };
  var stParSummary = function (P) {
    var dist = P.dist, keys = Object.keys(dist), tot = keys.reduce(function (a, k) { return a + dist[k]; }, 0);
    var avgAll = P.avg.reduce(function (a, v) { return a + v; }, 0) / (P.n || 1);
    var parts = keys.sort().map(function (k) { return k + (k === '9' ? '+' : '') + ' 个 ' + Math.round(dist[k] / tot * 100) + '%'; });
    return '平均 ' + Math.round(avgAll * 10) / 10 + ' 个成员 · 峰值 ' + Math.max.apply(null, P.max.concat(0)) + (tot ? ' · 有成员在跑的时间里: ' + parts.join(' / ') : '');
  };


  // 停滞泳道 (6h / 24h): 一行一个 wizard, 轮画成绿段; 名下有账却闲着的时段铺橙底, 球在人手里 (等人回话) 的铺蓝底,
  // 停在审批卡的时段铺红底; 账本事件打标记; 账本里 duty 的 for 血缘 (父账 → 子账) 画成泳道间的连线。橙 = 该干没干; 蓝是客观等待, 不该混成一类。
  // 图例分两组, 不让「底色」和「标记」混着说: 底色 = 条带背景 (状态, 淡色方块), 标记 = 账本事件 (饱和色的形状, 图例里画的就是图上那个形状)。
  // 底色与标记各有橙 / 红 / 蓝, 所以文字里不再写「橙底 / 红底」这种颜色词当含义, 含义只写在对应的图例项上。
  // 采样是 60s 一次, 红 / 蓝 / 橙底的精度 ±1 分钟; 采样出现之前的历史只有轮与事件。窄屏换成「最长的 10 次停滞」列表。
  var ST_MARK = { 'overdue-remind': ['催办', '#e8743b', 'tri'], 'overdue-group': ['群通报', '#cf222e', 'dia'], 'undelivered': ['投不到', '#7c4dcc', 'sq'], 'pane-revive': ['pane 重建', '#7a869a', 'dot'], 'wake': ['叫醒慢', '#2f6fed', 'ring'] };
  var ST_BG = [['欠账闲着', '#fff0db', '#f0cf9a', '名下有开着的账, 却没在跑 (该干没干)'], ['等人回话', '#eaf2ff', '#b6cff5', '球在人手里: 它在等人答 (客观等待)'], ['停在审批卡', '#fdecec', '#f3c6c6', '工具调用挂在审批卡上, 没人点']];
  var stMarkSvg = function (shape, color) {
    var body = shape === 'tri' ? '<polygon points="6,1 10.5,10 1.5,10" fill="' + color + '"/>'
      : shape === 'dia' ? '<polygon points="6,1 11,6 6,11 1,6" fill="' + color + '"/>'
      : shape === 'sq' ? '<rect x="2" y="2" width="8" height="8" fill="' + color + '"/>'
      : shape === 'ring' ? '<circle cx="6" cy="6" r="4" fill="#fff" stroke="' + color + '" stroke-width="2"/>'
      : '<circle cx="6" cy="6" r="3.5" fill="' + color + '"/>';
    return '<svg class="st-mk" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">' + body + '</svg>';
  };
  // 泳道图例: 三组 —— 条带 (绿条 + 三种底色) / 事件标记 (形状) / 依赖连线。每项文字就是它的含义, 不靠颜色词互相指代。
  var stLaneLegend = function (sampled, depN, depKnown) {
    var bg = '<span title="一轮的起止"><i class="st-sw" style="background:#2da44e"></i>绿条 = 在跑的轮</span>' + (sampled ? ST_BG.map(function (b) {
      return '<span title="' + esc(b[3]) + '"><i class="st-sw st-bgsw" style="background:' + b[1] + ';border-color:' + b[2] + '"></i>' + b[0] + '</span>';
    }).join('') : '');
    var mk = Object.keys(ST_MARK).map(function (k) { return '<span>' + stMarkSvg(ST_MARK[k][2], ST_MARK[k][1]) + ST_MARK[k][0] + '</span>'; }).join('');
    var dep = depKnown ? '<label class="st-tg" title="账本里 duty 的 for 血缘: 父账的处理人把活派给子账的处理人; 线落在子账开出来的那一刻, 箭头指向接活的人"><input type="checkbox" data-st-deps="1"' + (ST.deps ? ' checked' : '') + '>依赖连线 (' + depN + ')</label>' +
      '<svg class="st-mk" width="30" height="12" viewBox="0 0 30 12" aria-hidden="true"><path d="M2 2 C14 2 14 10 24 10" fill="none" stroke="#57606a" stroke-opacity=".7" stroke-width="1.3"/><polygon points="28,10 22,7 22,13" fill="#57606a" fill-opacity=".7"/></svg><span>父账 → 子账 (派活)</span>' : '<span class="st-sub">(这个部署读不到账本, 没有依赖连线)</span>';
    return '<div class="st-lgs">' +
      '<div class="st-lgg"><b>条带 · 状态</b>' + bg + '</div>' +
      '<div class="st-lgg"><b>标记 · 账本事件</b>' + mk + '</div>' +
      '<div class="st-lgg"><b>连线 · 依赖</b>' + dep + '</div></div>';
  };
  var stLaneName = function (w) { var n = nodeOf(w); return (n && n.name) || String(w).replace(/^chat:/, '').slice(-10); };
  var stMin = function (ms) { return ms >= 3600000 ? (ms / 3600000).toFixed(1) + ' 小时' : Math.max(1, Math.round(ms / 60000)) + ' 分钟'; };
  var stLanesSection = function (d) {
    var L = d.lanes;
    if (d.win !== '6h' && d.win !== '24h') return '';
    var head = '<section class="st-sec"><div class="st-h"><h3>停滞泳道 <small>一行一个成员 · 条带 = 它此刻的状态 · 形状标记 = 账本里发生的事 · 连线 = 谁把活派给了谁 (各项含义见下方图例)</small></h3></div>';
    if (!L || !L.lanes.length) return head + '<div class="bd-none">这段时间没有可画的泳道。</div></section>';
    var note = L.sampled ? '' : '<div class="st-sub">这段时间没有 60s 状态采样, 只有轮与账本事件, 没有「欠账闲着 / 等人 / 停在审批卡」的底色。</div>';
    var deps = (d.deps || []).filter(function (e) { return L.lanes.some(function (l) { return l.w === e.a; }) && L.lanes.some(function (l) { return l.w === e.b; }); });
    var legend = stLaneLegend(L.sampled, deps.length, !!d.deps);
    var W = Math.max(300, (statsEl ? statsEl.clientWidth : 800) - 34);
    if (W < 520) {   // 窄屏: 列表
      var stalls = [];
      L.lanes.forEach(function (ln) {
        ln.owe.forEach(function (sp) { stalls.push([sp[1] - sp[0], sp[0], ln.w, '欠账闲着']); });
        (ln.wait || []).forEach(function (sp) { stalls.push([sp[1] - sp[0], sp[0], ln.w, '等人回话']); });
        ln.park.forEach(function (sp) { stalls.push([sp[1] - sp[0], sp[0], ln.w, '停在审批卡']); });
      });
      stalls.sort(function (a, b) { return b[0] - a[0]; });
      return head + note + (stalls.length ? '<ol class="st-stalls">' + stalls.slice(0, 10).map(function (x) {
        return '<li><button class="st-who" data-node="' + esc(x[2]) + '">' + esc(stLaneName(x[2])) + '</button> ' + x[3] + ' ' + stMin(x[0]) + ' <i class="st-d">' + stTime(x[1], d.win) + '</i></li>';
      }).join('') + '</ol>' : '<div class="bd-none">没有停滞时段。</div>') + '</section>';
    }
    var lab = 118, pw = W - lab - 8, rh = 20, T = 4, H = L.lanes.length * rh + T + 20;
    var X = function (t) { return lab + Math.min(1, Math.max(0, (t - L.from) / (L.to - L.from))) * pw; };
    var o = ['<svg class="st-svg st-lanes" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '">'];
    var ticks = Math.max(2, Math.floor(pw / 100));
    for (var k = 0; k <= ticks; k++) {
      var tt = L.from + k * (L.to - L.from) / ticks;
      o.push('<line class="st-grid" x1="' + X(tt) + '" x2="' + X(tt) + '" y1="' + T + '" y2="' + (H - 18) + '"/><text class="st-ax" x="' + X(tt) + '" y="' + (H - 5) + '" text-anchor="' + (k === 0 ? 'start' : k === ticks ? 'end' : 'middle') + '">' + stTime(tt, d.win) + '</text>');
    }
    L.lanes.forEach(function (ln, i) {
      var y = T + i * rh;
      o.push('<text class="st-lane-nm" x="' + (lab - 6) + '" y="' + (y + 13) + '" text-anchor="end" data-node="' + esc(ln.w) + '">' + esc(stLaneName(ln.w).slice(0, 14)) + '</text>');
      ln.owe.forEach(function (sp) { o.push('<rect x="' + X(sp[0]).toFixed(1) + '" y="' + y + '" width="' + Math.max(2, X(sp[1]) - X(sp[0])).toFixed(1) + '" height="' + (rh - 2) + '" fill="#fff0db" stroke="#f0cf9a"><title>' + esc(stLaneName(ln.w)) + ' 欠账闲着 ' + stMin(sp[1] - sp[0]) + ' · ' + stTime(sp[0], d.win) + '</title></rect>'); });
      (ln.wait || []).forEach(function (sp) { o.push('<rect x="' + X(sp[0]).toFixed(1) + '" y="' + y + '" width="' + Math.max(2, X(sp[1]) - X(sp[0])).toFixed(1) + '" height="' + (rh - 2) + '" fill="#eaf2ff" stroke="#b6cff5"><title>' + esc(stLaneName(ln.w)) + ' 在等人回话 ' + stMin(sp[1] - sp[0]) + ' · ' + stTime(sp[0], d.win) + '</title></rect>'); });
      ln.park.forEach(function (sp) { o.push('<rect x="' + X(sp[0]).toFixed(1) + '" y="' + y + '" width="' + Math.max(2, X(sp[1]) - X(sp[0])).toFixed(1) + '" height="' + (rh - 2) + '" fill="#fdecec" stroke="#f3c6c6"><title>' + esc(stLaneName(ln.w)) + ' 停在审批卡 ' + stMin(sp[1] - sp[0]) + ' · ' + stTime(sp[0], d.win) + '</title></rect>'); });
      ln.turns.forEach(function (t) { o.push('<rect x="' + X(t[0]).toFixed(1) + '" y="' + (y + 4) + '" width="' + Math.max(1.5, X(t[1]) - X(t[0])).toFixed(1) + '" height="10" rx="2" fill="#2da44e" fill-opacity=".85"><title>' + stTime(t[0], d.win) + ' · 一轮 ' + stMin(t[1] - t[0]) + (t[2] ? ' · ' + t[2] + ' 次调用' : '') + '</title></rect>'); });
      ln.marks.forEach(function (m) {
        var mk = ST_MARK[m[1]], cx = X(m[0]).toFixed(1), cy = y + 9, ttl = '<title>' + esc(mk[0]) + (m[2] ? ' ' + stSec(m[2]) : '') + ' · ' + stTime(m[0], d.win) + '</title>';
        o.push(mk[2] === 'tri' ? '<polygon points="' + cx + ',' + (cy - 6) + ' ' + (+cx - 4.5) + ',' + (cy + 3) + ' ' + (+cx + 4.5) + ',' + (cy + 3) + '" fill="' + mk[1] + '">' + ttl + '</polygon>'
          : mk[2] === 'dia' ? '<polygon points="' + cx + ',' + (cy - 5) + ' ' + (+cx + 5) + ',' + cy + ' ' + cx + ',' + (cy + 5) + ' ' + (+cx - 5) + ',' + cy + '" fill="' + mk[1] + '">' + ttl + '</polygon>'
          : mk[2] === 'sq' ? '<rect x="' + (+cx - 4) + '" y="' + (cy - 4) + '" width="8" height="8" fill="' + mk[1] + '">' + ttl + '</rect>'
          : mk[2] === 'ring' ? '<circle cx="' + cx + '" cy="' + cy + '" r="4" fill="#fff" stroke="' + mk[1] + '" stroke-width="2">' + ttl + '</circle>'
          : '<circle cx="' + cx + '" cy="' + cy + '" r="3.5" fill="' + mk[1] + '">' + ttl + '</circle>');
      });
    });
    // 依赖连线: 从父账处理人那条泳道, 在子账开出来的那一刻, 弯到子账处理人那条泳道 (箭头指向接活的人)。淡灰半透明画在最上面: 不挡底色与标记, 悬停加粗。
    if (ST.deps) {
      var idxOf = {};
      L.lanes.forEach(function (ln, i) { idxOf[ln.w] = i; });
      deps.forEach(function (e) {
        var ia = idxOf[e.a], ib = idxOf[e.b], x = +X(e.t).toFixed(1), dir = ib > ia ? 1 : -1;
        var y1 = T + ia * rh + 9 + dir * 6, tip = T + ib * rh + 9 - dir * 5, bulge = 10 + Math.min(18, Math.abs(ib - ia) * 2);
        // 箭头自己画 (不用 marker): 曲线的终点切线是斜的, marker 会把头歪着插在泳道上; 这里头始终竖直指向接活那一行。
        o.push('<g class="st-dep"><title>' + esc(stLaneName(e.a) + ' → ' + stLaneName(e.b)) + ' · 派活 ' + stTime(e.t, d.win) + ' · 子账 ' + (e.end ? (e.st || '已关') + ' ' + stTime(e.end, d.win) : '进行中') + '</title>' +
          '<path d="M' + x + ' ' + y1 + ' Q' + (x + bulge) + ' ' + ((y1 + tip) / 2).toFixed(1) + ' ' + x + ' ' + (tip - dir * 6) + '"/>' +
          '<polygon points="' + x + ',' + tip + ' ' + (x - 3.5) + ',' + (tip - dir * 7) + ' ' + (x + 3.5) + ',' + (tip - dir * 7) + '"/></g>');
      });
    }
    o.push('</svg>');
    return head + legend + note + '<div class="st-lanes-w">' + o.join('') + '</div></section>';
  };

  var stRender = function () {
    var d = ST.data;
    if (ST.err) return '<div class="rv-note">' + esc(ST.err) + '</div>';
    if (!d) return LOADING_HTML;
    if (d.available === false) return '<div class="rv-note">这个部署读不到统计 (没有统计目录, 或它不属于这张票据对应的 daemon)。</div>';
    var win = '<div class="bd-bar"><span class="bd-seg">' + ST_WINS.map(function (w) { return '<button data-st-win="' + w[0] + '"' + (ST.win === w[0] ? ' class="on"' : '') + '>' + w[1] + '</button>'; }).join('') + '</span>' +
      '<span class="st-sub">每格 ' + (d.step >= 3600000 ? d.step / 3600000 + ' 小时' : d.step / 60000 + ' 分钟') + ' · 同一时间轴, 鼠标移上去三张图联动 · 耗时 = 上一条 user 行 → 该次调用最后一行 (含排队 / thinking), tok/s 只算输出 ≥ 300 tok 的调用 (短调用耗时全在排队 / 首字)</span></div>';
    if (!d.models.length) return win + '<div class="bd-none">这段时间没有调用记录 (统计日志从部署起才有, 更早的要跑 <code>cli/stats-backfill.ts</code> 回填)。</div>';
    var table = '<div class="st-tblw"><table class="st-tbl"><thead><tr><th>模型</th><th>调用</th><th>输出 tok</th><th>总 tok (含缓存)</th><th>缓存命中</th><th>耗时 p50</th><th>p90</th><th>tok/s p50</th><th>p10</th></tr></thead><tbody>' + stRows(d) + '</tbody></table></div>';
    var mins = d.step / 60000, per = function (v) { return v == null ? null : v / mins; };
    var fmtRate = function (v) { return stNum(v) + '/分'; };
    // ① 用量
    var usageSeries, usageFmt = fmtRate, usageLg;
    if (ST.by === 'kind') {
      usageSeries = ST_KIND.map(function (k) { return { name: k[1], color: k[2], vals: d.series[d.models[0]].calls.map(function (_, i) { return d.models.reduce(function (a, m) { return a + per(d.series[m][k[0]][i]); }, 0); }) }; });
    } else {
      usageSeries = d.models.map(function (m) {
        var s = d.series[m];
        return { name: stShortModel(m), color: stColor(m), vals: s.calls.map(function (_, i) { return ST.metric === 'calls' ? s.calls[i] / mins : per(ST.metric === 'all' ? s.out[i] + s.in[i] + s.cr[i] + s.cw[i] : s[ST.metric][i]); }) };
      });
    }
    var unit = ST.by === 'model' && ST.metric === 'calls' ? '次调用/分钟' : 'tokens/分钟';
    var usage = stChart('use', d, { kind: 'bars', series: usageSeries, yfmt: stNum });
    ST.ro.use = function (i) { return stTime(d.from + i * d.step, d.win) + ' · ' + usageSeries.map(function (s) { return s.name + ' ' + stNum(s.vals[i]); }).join(' · ') + ' ' + unit; };
    // ② 延迟 / tok/s
    var lat = ST.lat === 'tps';
    var latSeries = d.models.reduce(function (a, m) {
      var s = d.series[m];
      return a.concat([{ name: stShortModel(m) + (lat ? ' p50' : ' p50'), color: stColor(m), vals: lat ? s.tps50 : s.p50 }, { name: stShortModel(m) + (lat ? ' p10' : ' p90'), color: stColor(m), dash: '4 3', vals: lat ? s.tps10 : s.p90 }]);
    }, []);
    var latChart = stChart('lat', d, { kind: 'lines', series: latSeries, yfmt: lat ? stNum : stSec, marks: lat ? null : d.synthetic, h: 160 });
    ST.ro.lat = function (i) { return stTime(d.from + i * d.step, d.win) + ' · ' + latSeries.map(function (s) { return s.name + ' ' + (lat ? (s.vals[i] == null ? '–' : Math.round(s.vals[i])) : stSec(s.vals[i])); }).join(' · '); };
    // ③ 并行: 有 60s 采样 → 分状态阶梯面积 (工作中 / 停在审批卡 / 闲着但欠账) + 同时在跑的 wizard 数的峰值线 + MemAvailable 细线; 没有采样的历史 → 只有 wizard 数的时间加权平均 + 峰值。
    // 桶宽可选 (ST.par): 并行图用自己的一份 P (n / from / step), 不再和另外几张图共用格子; 十字线按横向比例对位。
    var P = stParOf(d);
    var hasS = P.states.wk.some(function (v) { return v !== null; });
    var parSeries, parChart;
    if (hasS) {
      parSeries = [{ name: '工作中', color: '#2da44e', vals: P.states.wk }, { name: '停在审批卡', color: '#e5484d', vals: P.states.pk }, { name: '闲着但欠账', color: '#f0a23b', vals: P.states.ow }];
      var parTop = Math.max.apply(null, P.max.concat(P.states.wk.map(function (v, i) { return (v || 0) + (P.states.pk[i] || 0) + (P.states.ow[i] || 0); }), [2]));
      var memMax = Math.max.apply(null, P.states.mem.map(function (v) { return v || 0; }).concat(1));
      parChart = stChart('par', P, { kind: 'steps', series: parSeries, lines: [{ vals: P.max, color: '#1f2328', dash: '4 3' }], right: { vals: P.states.mem, max: stNice(memMax), color: '#7a869a', fmt: function (v) { return v >= 1000 ? (v / 1000).toFixed(1) + 'GB' : Math.round(v) + 'MB'; } }, yfmt: stNum, yint: true, h: 140, max: parTop });
    } else {
      parSeries = [{ name: '在跑的成员 (时间加权平均)', color: '#2da44e', vals: P.avg }, { name: '峰值', color: '#1a7f37', dash: '', vals: P.max }];
      parChart = stChart('par', P, { kind: 'area', series: parSeries, yfmt: stNum, yint: true, h: 120, max: Math.max.apply(null, P.max.concat(0)) });
    }
    ST.ro.par = function (i) {
      return stTime(P.from + i * P.step, d.win) + ' · ' + (hasS ? '工作 ' + stFix(P.states.wk[i]) + ' · 审批 ' + stFix(P.states.pk[i]) + ' · 欠账闲着 ' + stFix(P.states.ow[i]) + ' · 内存 ' + (P.states.mem[i] == null ? '–' : P.states.mem[i] + 'MB') + ' · ' : '') + '在跑成员平均 ' + (P.avg[i] == null ? '–' : Math.round(P.avg[i] * 10) / 10) + ' · 峰值 ' + P.max[i];
    };
    // 桶宽选择: 不合窗口的 (比窗口还宽 / 需要原始行而这个窗口不给) 灰掉, 悬停说明为什么。
    var parBar = '<span class="bd-seg" title="并行图的桶宽 (每格多宽); 上限 = 顶部选中的时间窗">' + ST_PARS.map(function (x) {
      var ok = stParOk(x[0], d.win), why = ok ? '' : x[2] > ST_WIN_MS[d.win] ? '桶宽不能大于所选时间窗' : x[0] === 'live' ? '实时 (15 秒一格) 只在 6 小时窗口给' : '细于 5 分钟要读原始行, 只在 6 小时 / 24 小时窗口给';
      return '<button data-st-par="' + x[0] + '"' + (ST.par === x[0] || (!ok && x[0] === '' && ST.par !== '') ? ' class="on"' : '') + (ok ? '' : ' disabled title="' + why + '"') + '>' + x[1] + '</button>';
    }).join('') + '</span>';
    var parNote = P.bucket === 'live' ? '实时: 15 秒一格, 并行数取轮区间的精确值; 状态采样每 60s 一次, 格内沿用最近一次采样。' : P.bucket && P.step >= 86400000 ? '24 小时一格按 UTC 日对齐, 最右一格是今天已过去的部分。' : '';
    // ④ 停滞事件 (账本里的 sys 行) + 叫醒延迟
    var EVS = [['overdue-remind', '催办', '#e8743b'], ['overdue-group', '群通报', '#cf222e'], ['undelivered', '投不到', '#7c4dcc'], ['pane-revive', 'pane 重建', '#7a869a']];
    var evSeries = EVS.map(function (e) { return { name: e[1], color: e[2], vals: d.events[e[0]] || [] }; });
    var evTotal = EVS.reduce(function (a, e) { return a + (d.eventTotals[e[0]] || 0); }, 0);
    var evChart = evTotal ? stChart('ev', d, { kind: 'bars', series: evSeries, yfmt: stNum, h: 100 }) : '';
    ST.ro.ev = function (i) { return stTime(d.from + i * d.step, d.win) + ' · ' + evSeries.map(function (x) { return x.name + ' ' + (x.vals[i] || 0); }).join(' · ') + ' · 叫醒 p50 ' + stSec(d.wake.p50[i]) + ' / p90 ' + stSec(d.wake.p90[i]); };
    var wk = d.wake.total;
    var evSub = '叫醒延迟 (账本行落账 → 贴进输入框) p50 ' + stSec(wk.p50) + ' / p90 ' + stSec(wk.p90) + ' · ' + wk.n + ' 次';
    var seg = function (key, opts, cur) { return '<span class="bd-seg">' + opts.map(function (o) { return '<button data-st-' + key + '="' + o[0] + '"' + (cur === o[0] ? ' class="on"' : '') + '>' + o[1] + '</button>'; }).join('') + '</span>'; };
    return win + table +
      '<section class="st-sec"><div class="st-h"><h3>用量 <small>' + unit + '</small></h3>' + seg('by', [['model', '按模型'], ['kind', '按类型']], ST.by) + (ST.by === 'model' ? seg('metric', ST_METRICS, ST.metric) : '') + '<span class="st-ro" data-ro="use"></span></div>' +
      stLegend(usageSeries) + usage + '</section>' +
      '<section class="st-sec"><div class="st-h"><h3>' + (lat ? '生成速度 <small>输出 tok / 秒</small>' : '调用耗时 <small>虚线 p90 / 红点 = 报错行; 纵轴按 p97 封顶</small>') + '</h3>' + seg('lat', [['dur', '耗时 p50 / p90'], ['tps', 'tok/s p50 / p10']], ST.lat) + '<span class="st-ro" data-ro="lat"></span></div>' +
      stLegend(d.models.map(function (m) { return { name: stShortModel(m), color: stColor(m) }; }).concat([{ name: '实线 ' + (lat ? 'p50' : 'p50') + ' · 虚线 ' + (lat ? 'p10 (慢的一端)' : 'p90'), color: '#7a869a', dash: '4 3' }]).concat(lat ? [] : [{ name: '红点 = <synthetic> 报错行 (CLI 自己写的 API 报错 / 占位)', color: '#cf222e' }])) + latChart + '</section>' +
      '<section class="st-sec"><div class="st-h"><h3>并行成员数 <small>同时有轮在跑的不同会话数 · 每格 ' + stStepText(P.step) + '</small></h3>' + parBar + '<span class="st-sub">' + esc(stParSummary(P)) + '</span><span class="st-ro" data-ro="par"></span></div>' +
      stLegend(parSeries.map(function (s) { return { name: s.name, color: s.color }; }).concat(hasS ? [{ name: '虚线 = 同时在跑的成员数 (峰值)', color: '#1f2328', dash: '4 3' }, { name: '灰线 = 可用内存 (右轴)', color: '#7a869a' }] : [])) +
      (parNote ? '<div class="st-sub">' + esc(parNote) + '</div>' : '') + (hasS ? '' : '<div class="st-sub">这段时间没有 60s 状态采样 (采样从 daemon 带着统计代码跑起来才有, 更早的历史只有「在跑的成员数」)</div>') + parChart + '</section>' +
      '<section class="st-sec"><div class="st-h"><h3>停滞事件 <small>账本里的催办 / 通报 / 投不到 / pane 重建</small></h3><span class="st-sub">' + esc(evSub) + '</span><span class="st-ro" data-ro="ev"></span></div>' +
      (evTotal ? stLegend(evSeries.map(function (x) { return { name: x.name + ' ' + (d.eventTotals[EVS[evSeries.indexOf(x)][0]] || 0), color: x.color }; })) + evChart : '<div class="bd-none">这段时间账本里没有停滞事件。</div>') + '</section>' +
      stLanesSection(d);
  };

  var bindStats = function () {
    statsEl.querySelectorAll('[data-st-win]').forEach(function (b) { b.onclick = function () { ST.win = b.getAttribute('data-st-win'); try { localStorage.setItem(ST_KEY, ST.win); } catch (e) { /* 忽略 */ } ST.data = null; paintStats(); loadStats(); }; });
    statsEl.querySelectorAll('[data-st-by]').forEach(function (b) { b.onclick = function () { ST.by = b.getAttribute('data-st-by'); paintStats(); }; });
    statsEl.querySelectorAll('[data-st-metric]').forEach(function (b) { b.onclick = function () { ST.metric = b.getAttribute('data-st-metric'); paintStats(); }; });
    statsEl.querySelectorAll('[data-st-par]').forEach(function (b) { b.onclick = function () { ST.par = b.getAttribute('data-st-par'); try { localStorage.setItem(ST_PAR_KEY, ST.par); } catch (e) { /* 忽略 */ } paintStats(); if (ST.par && !(ST.data && ST.data.parallel && ST.data.parallel.bucket === ST.par)) loadStats(); }; });
    statsEl.querySelectorAll('[data-st-deps]').forEach(function (b) { b.onchange = function () { ST.deps = b.checked; try { localStorage.setItem(ST_DEPS_KEY, ST.deps ? '1' : '0'); } catch (e) { /* 忽略 */ } paintStats(); }; });
    statsEl.querySelectorAll('[data-st-lat]').forEach(function (b) { b.onclick = function () { ST.lat = b.getAttribute('data-st-lat'); paintStats(); }; });
    statsEl.querySelectorAll('[data-node]').forEach(function (e) { e.onclick = function () { var t = e.getAttribute('data-node'); setPane('msgs'); openNode(t); }; });
    var charts = statsEl.querySelectorAll('.st-chart');
    // 十字线按横向比例 (0..1) 对位: 各张图的格数可以不同 (并行图的桶宽是自选的), 每张图自己换算成格号。
    var show = function (frac) {
      var idx = {};
      charts.forEach(function (c) {
        var l = +c.getAttribute('data-l'), pw = +c.getAttribute('data-pw'), n = +c.getAttribute('data-n') || ST.data.n, cur = c.querySelector('.st-cur');
        var i = frac < 0 || frac >= 1 ? -1 : Math.floor(frac * n);
        idx[c.getAttribute('data-id')] = i;
        if (!cur) return;
        cur.style.display = i < 0 ? 'none' : '';
        if (i >= 0) { var x = l + (i + 0.5) * pw / n; cur.setAttribute('x1', x); cur.setAttribute('x2', x); }
      });
      statsEl.querySelectorAll('[data-ro]').forEach(function (ro) { var id = ro.getAttribute('data-ro'), f = ST.ro[id], i = idx[id]; ro.textContent = i >= 0 && f ? f(i) : ""; ro.title = ro.textContent; });
    };
    charts.forEach(function (c) {
      c.onmousemove = function (e) {
        var r = c.getBoundingClientRect(), l = +c.getAttribute('data-l'), pw = +c.getAttribute('data-pw');
        show((e.clientX - r.left - l) / pw);
      };
      c.onmouseleave = function () { show(-1); };
    });
  };
  var paintStats = function () {
    if (!statsEl || S.pane !== 'stats') return;
    var html = stRender() + '|' + (statsEl.clientWidth >> 4);
    if (statsEl._html === html) return;
    statsEl._html = html;
    var top = statsEl.scrollTop;
    statsEl.innerHTML = html.replace(/\|\d+$/, '');
    statsEl.scrollTop = top;
    if (ST.data && ST.data.available !== false && ST.data.models && ST.data.models.length) bindStats();
    else statsEl.querySelectorAll('[data-st-win]').forEach(function (b) { b.onclick = function () { ST.win = b.getAttribute('data-st-win'); ST.data = null; paintStats(); loadStats(); }; });
  };
  var loadStats = function () {
    if (ST.loading) return;
    ST.loading = true;
    var win = ST.win;
    var par = ST.par && stParOk(ST.par, win) ? ST.par : '';
    return api('api/stats', { win: win, lanes: win === '6h' || win === '24h' ? '1' : '', bucket: par }).then(function (r) {
      ST.loading = false; ST.at = Date.now();
      if (win !== ST.win) return loadStats();
      if (!r || r.ok === false) { ST.err = (r && r.error) || '统计取不到'; ST.data = null; } else { ST.err = ''; ST.data = r; }
      paintStats();
    }).catch(function () { ST.loading = false; ST.at = Date.now(); ST.err = '统计取不到 (网络)'; paintStats(); });
  };
  var renderStatsPane = function () {
    header('<span class="rv-lb">📈</span> 统计', '模型用量 · 延迟 · 并行 (来自 daemon 的统计事件日志)', '<button class="rv-act" id="rv-back">‹ 对话</button>');
    rolebar();
    renderGraphSide();
    renderUsage();
    paintStats();
    if (!ST.data && !ST.loading) loadStats();
    else if (Date.now() - ST.at > ST_REFRESH_MS && (ST.win === '6h' || ST.win === '24h')) loadStats();
  };
  var stResize = null;
  window.addEventListener('resize', function () {
    if (S.pane !== 'stats') return;
    clearTimeout(stResize);
    stResize = setTimeout(paintStats, 150);
  });

  // ══ 日程视图 ═══════════════════════════════════════════════════════
  // 定时任务与 plans 提供各自 owner 的只读状态。
  var fmtDayClock = function (ts) {
    if (!ts) return '—';
    var d = new Date(ts), p = function (n) { return n < 10 ? '0' + n : '' + n; };
    var today = new Date(srvNow());
    var sameDay = d.toDateString() === today.toDateString();
    return (sameDay ? '今天 ' : (p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ')) + p(d.getHours()) + ':' + p(d.getMinutes());
  };
  var fmtIn = function (ts) {
    var d = ts - srvNow();
    if (d <= 0) return '即将';
    if (d < 3600000) return Math.max(1, Math.round(d / 60000)) + ' 分钟后';
    if (d < 86400000) return Math.round(d / 3600000) + ' 小时后';
    return Math.round(d / 86400000) + ' 天后';
  };

  var wizChip = function (target) {
    var n = nodeOf(target);
    return '<span class="wchip' + (canOpen(n) ? ' go' : '') + '" data-t="' + esc(target) + '">' +
      esc((n && n.label) || WZ.tierEmoji()) + ' ' + esc(nodeOf(target).name) + '</span>';
  };

  // 未来 12 小时的刻度条: 哪几个钟点会有任务醒来, 一眼看完。超出 12h 的排进下面
  // 的列表但不占刻度 —— 把 24h 压进这么窄的一条, 刻度会密到读不出。
  var HORIZON_H = 12;
  var broken = function (x) { return x.lastGate === 'error' || !!x.loadError; };
  var renderStrip = function (list) {
    var now = srvNow(), span = HORIZON_H * 3600000;
    var soon = list.filter(function (x) { return x.nextAt - now < span; });
    var ticks = [];
    for (var i = 0; i <= HORIZON_H; i += 3) {
      var t = new Date(now + i * 3600000);
      ticks.push('<span class="tk" style="left:' + (i / HORIZON_H * 100) + '%">' +
        (i ? pad(t.getHours()) + ':00' : '现在') + '</span>');
    }
    var pins = soon.map(function (x) {
      var pct = Math.max(0, Math.min(100, (x.nextAt - now) / span * 100));
      return '<button class="pin' + (broken(x) ? ' bad' : '') + '" style="left:' + pct.toFixed(2) + '%" data-id="' + esc(x.id) + '" ' +
        'title="' + esc(fmtDayClock(x.nextAt) + ' · ' + (x.note || x.id) + ' · ' + x.when) + '"><span>' + esc(fmtHM(x.nextAt)) + '</span></button>';
    }).join('');
    return '<div class="strip"><div class="axis">' + ticks.join('') + '</div>' +
      '<div class="rail">' + pins + '</div>' +
      '<div class="cap">' + (soon.length ? '未来 ' + HORIZON_H + ' 小时内 ' + soon.length + ' 次触发 · 点刻度跳到那条' : '未来 ' + HORIZON_H + ' 小时内没有定时任务') + '</div></div>';
  };

  // 触发规则 = describeTrigger 的人话, 各段以 ` · ` 相接: 第一段是时钟 (什么时候响), 其余是闸 (什么时候不响)。
  var ruleHTML = function (when) {
    return String(when || '').split(' · ').filter(Boolean).map(function (part, i) {
      return '<span class="rl' + (i ? ' guard' : ' clock') + '">' + (i ? '' : '⏱ ') + esc(part) + '</span>';
    }).join('');
  };
  var gateHTML = function (x) {
    if (!x.hasGate) return '<span class="gt none" title="没有 gate: 到点就放">无 gate</span>';
    var at = x.lastGateAt ? ' · ' + fmtAgo(x.lastGateAt) : '';
    return x.lastGate === 'go' ? '<span class="gt go" title="上一轮 gate 放行">gate 放行' + esc(at) + '</span>'
      : x.lastGate === 'skip' ? '<span class="gt skip" title="上一轮 gate 判定没活, 没放枪 (不出声)">gate 挡下' + esc(at) + '</span>'
      : x.lastGate === 'error' ? '<span class="gt err">gate 出错' + esc(at) + '</span>'
      : '<span class="gt none">gate 未跑过</span>';
  };
  var flowHTML = function (x) {
    var own = x.owner || x.createdBy;
    return '<div class="pflow">' +
      (own && own !== x.target ? '<span class="fl">排班</span>' + wizChip(own) + '<span class="ar">→</span>' : '') +
      (x.fresh
        ? '<span class="fl">执行</span><span class="fresh" title="每次到点新起一个白板成员, 跑完自动回收">✦ 新起白板</span><span class="fl">在</span>' + wizChip(x.target) + '<span class="fl">名下</span>'
        : '<span class="fl">执行</span>' + wizChip(x.target) + '<span class="fl">注入已有会话</span>') +
    '</div>';
  };
  var PLAN_OPEN = {};
  // plan 节点状态徽标的字形: ○ 未动 / ◔ 进行 / ✓ 完 / ✕ 取消 —— 形状先分态, 颜色只是加强 (色弱可辨)。
  var TASK_BADGE = { pending: '○', in_progress: '◔', completed: '✓', canceled: '✕' };
  var TASK_WORD = { pending: '待处理', in_progress: '进行中', completed: '已完成', canceled: '已取消' };
  var planOwnerNode = function (p) {
    return (W.nodes || []).filter(function (n) { return n.target === p.owner; })[0] || null;
  };
  // 执行者解析: task.executor (wizard 全局名字, 带不带点都行, 大小写不敏感) → world 节点;
  // 没写 → plan owner (owner: true, 展示时淡一档并标 owner); 写了但名册里认不出 → 保留名字纯文本, 不造头像。
  var executorOf = function (t, ownerNode) {
    if (!t.executor) return { node: ownerNode, owner: true, name: '' };
    var want = String(t.executor).replace(/^\./, '').toLowerCase();
    var hit = (W.nodes || []).filter(function (n) { return String(n.name || '').replace(/^\./, '').toLowerCase() === want; })[0] || null;
    return { node: hit, owner: false, name: String(t.executor).replace(/^\./, '') };
  };
  var taskHTML = function (x) {
    var lines = String(x.prompt || '').split('\n');
    var head = x.note || lines[0];
    var errs = [
      x.loadError ? '<div class="perr"><b>任务文件加载失败</b> · 仍在跑上一版<code>' + esc(x.loadError.split('\n')[0].slice(0, 240)) + '</code></div>' : '',
      x.lastGate === 'error' ? '<div class="perr"><b>gate 出错</b>' + (x.lastGateAt ? ' · ' + esc(fmtAgo(x.lastGateAt)) : '') +
        ' · 本轮未放枪, 下次照常重试' + (x.lastError ? '<code>' + esc(x.lastError.split('\n')[0].slice(0, 240)) + '</code>' : '') + '</div>' : '',
    ].join('');
    return '<article class="tcard' + (broken(x) ? ' bad' : '') + '" data-id="' + esc(x.id) + '">' +
      '<div class="tc-time"><b>' + esc(fmtHM(x.nextAt)) + '</b><span>' + esc(fmtDayClock(x.nextAt).replace(/ \d\d:\d\d$/, '')) + '</span>' +
        '<em>' + esc(fmtIn(x.nextAt)) + '</em></div>' +
      '<div class="tc-main">' +
        errs +
        '<div class="prule">' + ruleHTML(x.when) + '</div>' +
        '<div class="ptitle">' + esc(head.slice(0, 120)) + '</div>' +
        flowHTML(x) +
        '<details class="pprompt" data-id="' + esc(x.id) + '"' + (PLAN_OPEN[x.id] ? ' open' : '') + '>' +
          '<summary>prompt<span>' + esc((x.note ? lines[0] : lines.slice(1).join(' ')).slice(0, 90)) + '</span></summary>' +
          '<pre>' + esc(x.prompt) + '</pre></details>' +
        '<div class="pfoot">' + gateHTML(x) +
          '<span>' + (x.lastFired ? '上次触发 ' + esc(fmtAgo(x.lastFired)) : '还没跑过') + '</span>' +
          '<span class="pid" title="' + esc(x.file || '') + '">' + esc(x.id) + '</span></div>' +
      '</div>' +
    '</article>';
  };

  var drawPlanEdges = function (innerGraph) {
    if (!innerGraph) return;
    var svg = innerGraph.querySelector('.plan-edges');
    var nodes = innerGraph.querySelectorAll('.plan-node');
    if (!svg) return;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    var byId = Object.create(null), bounds = innerGraph.getBoundingClientRect();
    Array.prototype.forEach.call(nodes, function (node) {
      var box = node.getBoundingClientRect();
      // 自上而下: 锚点是节点的下沿/上沿中点 —— 边从上游底部垂到下游顶部。
      byId[node.getAttribute('data-task-id')] = {
        cx: box.left + box.width / 2 - bounds.left,
        bottom: box.bottom - bounds.top,
        top: box.top - bounds.top
      };
    });
    // 尺寸只看 inner 自身 (clientWidth/Height 已含 padding, 且 width:max-content 时就是内容宽):
    // 不能用 scrollWidth —— svg 是 inner 的绝对定位子元素, 它自己的溢出会反过来把 scrollWidth 撑住,
    // 缩窗后 svg 就粘在旧宽度上, 图盒出现一段滚不到底的空白。
    var width = innerGraph.clientWidth;
    var height = innerGraph.clientHeight;
    svg.setAttribute('width', width); svg.setAttribute('height', height); svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
    var markerId = 'plan-arrow-' + Array.prototype.indexOf.call(planEl.querySelectorAll('.plan-graph-inner'), innerGraph);
    var defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
    var marker = document.createElementNS('http://www.w3.org/2000/svg', 'marker');
    marker.setAttribute('id', markerId); marker.setAttribute('viewBox', '0 0 8 8'); marker.setAttribute('refX', '7'); marker.setAttribute('refY', '4'); marker.setAttribute('markerWidth', '5.5'); marker.setAttribute('markerHeight', '5.5'); marker.setAttribute('orient', 'auto');
    var tip = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    tip.setAttribute('d', 'M0 0L8 4L0 8Z'); tip.setAttribute('class', 'plan-arrow-tip'); marker.appendChild(tip); defs.appendChild(marker); svg.appendChild(defs);
    Array.prototype.forEach.call(nodes, function (node) {
      var target = byId[node.getAttribute('data-task-id')];
      var dependencies = [];
      try { dependencies = JSON.parse(node.getAttribute('data-depends-on') || '[]'); } catch (e) { }
      dependencies.forEach(function (dependency) {
        var source = byId[dependency];
        if (!source || !target) return;
        var x1 = source.cx, x2 = target.cx, y1 = source.bottom, y2 = target.top, bend = Math.max(18, (y2 - y1) * 0.42);
        var path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', 'M' + x1 + ' ' + y1 + ' C' + x1 + ' ' + (y1 + bend) + ' ' + x2 + ' ' + (y2 - bend) + ' ' + x2 + ' ' + y2);
        path.setAttribute('class', 'plan-edge'); path.setAttribute('marker-end', 'url(#' + markerId + ')'); svg.appendChild(path);
      });
    });
  };
  var planResizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(function (entries) {
    entries.forEach(function (entry) { drawPlanEdges(entry.target.querySelector('.plan-graph-inner')); });
  });
  var redrawPlanEdges = function () {
    if (!planEl) return;   // 没有日程栏的壳 (测试 fixture) 里窗口缩放也不该抛错
    planEl.querySelectorAll('.plan-graph-inner').forEach(drawPlanEdges);
  };
  window.addEventListener('resize', redrawPlanEdges);

  // ── 任务详情浮层: 卡片被压到一眼可扫, 详尽信息 (描述/依赖/进度/结果/执行者/计划账) 都在这里。
  //    每一节都有真实数据才渲染; 没有的字段整节不出。backdrop / ✕ / Esc 三种关法。 ──
  var taskDetail = null;
  var hideTaskDetail = function () {
    if (!taskDetail || !taskDetail.classList.contains('on')) return;
    taskDetail.classList.remove('on');
    document.removeEventListener('keydown', taskDetail._esc);
  };
  var showTaskDetail = function (p, t) {
    if (!taskDetail) {
      taskDetail = document.createElement('div');
      taskDetail.className = 'task-detail';
      taskDetail.innerHTML = '<div class="td-backdrop"></div><div class="td-card" role="dialog" aria-modal="true" aria-label="任务详情"></div>';
      taskDetail.querySelector('.td-backdrop').onclick = hideTaskDetail;
      document.body.appendChild(taskDetail);
    }
    var badge = function (s) {
      return '<span class="task-badge tb-' + esc(s) + '">' + esc(TASK_BADGE[s] || '•') + ' ' + esc(TASK_WORD[s] || s) + '</span>';
    };
    var tasksById = Object.create(null);
    (p.tasks || []).forEach(function (x) { tasksById[x.id] = x; });
    var known = function (id) { return Object.prototype.hasOwnProperty.call(tasksById, id); };
    var li = function (x) { return '<li>' + badge(x.status) + '<span title="' + esc(x.title) + '">' + esc(x.title) + '</span></li>'; };
    var ups = (t.dependsOn || []).filter(known).map(function (id) { return li(tasksById[id]); });
    var downs = (p.tasks || []).filter(function (x) { return (x.dependsOn || []).indexOf(t.id) >= 0; }).map(li);
    var ex = executorOf(t, planOwnerNode(p));
    var planState = { active: '进行中', paused: '已暂停', completed: '已完成', canceled: '已取消' }[p.state] || p.state;
    var exBody = ex.node
      ? '<div class="td-ex">' + wizChip(ex.node.target) + (ex.owner ? '<i class="ex-mark" title="未指派执行者, 显示 plan owner">· owner</i>' : '') + '</div>' +
        '<div class="td-ex-meta">' + [
          ex.node.model ? '<span title="模型 ' + esc(ex.node.model) + '">' + esc(ex.node.model) + '</span>' : '',
          ex.node.ctx ? '<span title="上下文 — 最近一次请求送入的 input + 缓存">📄 ' + esc(fmtTok(ex.node.ctx)) + '</span>' : '',
        ].filter(Boolean).join('<i class="pn-dot">·</i>') + '</div>'
      : (ex.name ? '<div class="td-ex-plain" title="执行者名字此刻不在 world 名册">' + esc(ex.name) + '</div>' : '');
    var sec = function (h, body) { return body ? '<div class="td-sec"><h5>' + h + '</h5>' + body + '</div>' : ''; };
    taskDetail.querySelector('.td-card').innerHTML =
      '<button class="td-close" aria-label="关闭详情">✕</button>' +
      '<h4 title="' + esc(t.title) + '">' + esc(t.title) + '</h4>' +
      '<div class="td-row">' + badge(t.status) +
        (p.state === 'paused' ? '<span class="td-pause" title="整个 plan 暂停中">计划已暂停' + (p.reason ? ' · ' + esc(p.reason) : '') + '</span>' : '') + '</div>' +
      sec('执行者', exBody) +
      sec('上游依赖', ups.length ? '<ul>' + ups.join('') + '</ul>' : '') +
      sec('下游任务', downs.length ? '<ul>' + downs.join('') + '</ul>' : '') +
      sec('描述', t.description ? '<p>' + esc(t.description) + '</p>' : '') +
      sec('进度', t.progress ? '<p>' + esc(t.progress) + '</p>' : '') +
      sec('结果', t.result ? '<p>' + esc(t.result) + '</p>' : '') +
      '<div class="td-foot" title="task 本身不记时间, 这里是 plan 一级的账">计划 ' + esc(p.title) + ' · ' + esc(planState) + ' · r' + esc(p.revision) +
        ' · 更新 ' + esc(fmtDayClock(p.updatedAt)) + ' · 创建 ' + esc(fmtDayClock(p.createdAt)) + '</div>';
    var card = taskDetail.querySelector('.td-card');
    card.querySelector('.td-close').onclick = hideTaskDetail;
    card.querySelectorAll('.wchip.go').forEach(function (c) {
      c.onclick = function (ev) { ev.stopPropagation(); hideTaskDetail(); openNode(c.getAttribute('data-t')); };
    });
    taskDetail._esc = function (e) { if (e.key === 'Escape') hideTaskDetail(); };
    document.addEventListener('keydown', taskDetail._esc);
    taskDetail.classList.add('on');
  };

  // 日程与只读 plans 跟着 wizard owner 走。
  var renderPlan = function () {
    var ss = schedulesForRole();
    var ps = plansForRole();
    var bad = ss.filter(broken);
    var next = ss[0];
    var stat = function (k, v, sub, tone) {
      return '<div class="pst' + (tone ? ' ' + tone : '') + '"><span class="k">' + k + '</span><b>' + v + '</b><span class="s">' + sub + '</span></div>';
    };
    var stats = '<div class="pstats">' +
      stat('下一次', next ? esc(fmtHM(next.nextAt)) : '—', next ? esc(fmtIn(next.nextAt) + ' · ' + (next.note || next.id)) : '没有排期') +
      stat('定时任务', ss.length, ss.length ? esc(ss.filter(function (x) { return x.hasGate; }).length + ' 条带 gate') : '—') +
      (bad.length ? stat('出错', bad.length, '见下方红色卡片', 'bad') : '') +
    '</div>';

    var planCards = ps.length ? ps.map(function (p) {
      var state = { active: '进行中', paused: '已暂停', completed: '已完成', canceled: '已取消' }[p.state] || p.state;
      var tasks = p.tasks || [];
      var taskTitles = Object.create(null);
      tasks.forEach(function (task) { taskTitles[task.id] = task.title; });
      var completed = tasks.filter(function (task) { return task.status === 'completed'; }).length;
      var canceled = tasks.filter(function (task) { return task.status === 'canceled'; }).length;
      var pending = tasks.filter(function (task) { return task.status === 'pending'; }).length;
      var inProgress = tasks.filter(function (task) { return task.status === 'in_progress'; }).length;
      var outgoing = Object.create(null), degree = Object.create(null), rank = Object.create(null);
      tasks.forEach(function (task) { outgoing[task.id] = []; degree[task.id] = 0; rank[task.id] = 0; });
      tasks.forEach(function (task) {
        (task.dependsOn || []).forEach(function (id) {
          if (!Object.prototype.hasOwnProperty.call(degree, id)) return;
          outgoing[id].push(task.id); degree[task.id]++;
        });
      });
      var ready = tasks.filter(function (task) { return degree[task.id] === 0; }).map(function (task) { return task.id; });
      for (var qi = 0; qi < ready.length; qi++) {
        var id = ready[qi];
        outgoing[id].forEach(function (next) {
          rank[next] = Math.max(rank[next], rank[id] + 1);
          degree[next]--;
          if (!degree[next]) ready.push(next);
        });
      }
      var layers = [];
      tasks.forEach(function (task) { (layers[rank[task.id]] || (layers[rank[task.id]] = [])).push(task); });
      // 节点上的 model / ctx 与执行者: task.executor 优先 (executorOf), 没写 / 解不出退 plan owner;
      // world 节点里没有它、或它没有带 usage 的轮次, 对应项就不渲染, 不造假值。
      var ownerNode = planOwnerNode(p);
      // 同层排序 (barycenter): 节点尽量落在它的上游正下方 —— 边更接近竖直、少交叉少穿字。
      var above = Object.create(null);
      layers.forEach(function (items, li) {
        if (li) {
          var idx = Object.create(null);
          items.forEach(function (t, i) { idx[t.id] = i; });
          var bar = function (t) {
            var ds = (t.dependsOn || []).filter(function (d) { return above[d] !== undefined; });
            return ds.length ? ds.reduce(function (s, d) { return s + above[d]; }, 0) / ds.length : idx[t.id];
          };
          items.sort(function (a, b) { return bar(a) - bar(b) || idx[a.id] - idx[b.id]; });
        }
        items.forEach(function (t, i) { above[t.id] = i; });
      });
      var graph = tasks.length ? '<div class="plan-graph" data-plan="' + esc(p.id) + '" role="region" aria-label="' + esc(p.title) + ' 任务依赖图，可滚动">' +
        '<div class="plan-graph-inner"><svg class="plan-edges" aria-hidden="true"></svg><div class="plan-layers">' +
        layers.map(function (items) {
          return '<div class="plan-layer">' + items.map(function (t) {
            var status = TASK_WORD[t.status] || t.status;
            var glyph = TASK_BADGE[t.status] || '•';
            var deps = (t.dependsOn || []).filter(function (dep) { return Object.prototype.hasOwnProperty.call(taskTitles, dep); });
            var ex = executorOf(t, ownerNode);
            // 第一行 meta: 徽标 | 执行者 | model·ctx (右对齐, 弹性收缩); 第二行: 标题 (两行截断)。
            var exEl = ex.node
              ? wizChip(ex.node.target) + (ex.owner ? '<i class="ex-mark" title="未指派执行者, 显示 plan owner">· owner</i>' : '')
              : (ex.name ? '<span class="pn-ex-plain" title="执行者名字此刻不在 world 名册">' + esc(ex.name) + '</span>' : '');
            var mcParts = ex.node ? [
              ex.node.model ? '<span class="pn-model">' + esc(ex.node.model) + '</span>' : '',
              ex.node.ctx ? '<span class="pn-ctx">ctx ' + esc(fmtTok(ex.node.ctx)) + '</span>' : '',
            ].filter(Boolean) : [];
            var mcTitle = ex.node ? [
              ex.node.model ? '模型 ' + ex.node.model : '',
              ex.node.ctx ? '上下文 ' + fmtTok(ex.node.ctx) + ' (最近一次请求送入的 input + 缓存)' : '',
            ].filter(Boolean).join(' · ') : '';
            // 卡片只留一眼可扫的两行 —— 其余 (描述/依赖/进度/结果/时间) 在详情浮层。
            return '<article class="plan-node task-' + esc(t.status) + '" data-task-id="' + esc(t.id) + '" data-plan="' + esc(p.id) + '" data-depends-on="' + esc(JSON.stringify(deps)) + '" tabindex="0" role="button" aria-label="查看任务 ' + esc(t.title) + ' 详情">' +
              '<div class="pn-meta">' +
                '<span class="task-badge tb-' + esc(t.status) + '" title="' + esc(status) + '">' + esc(glyph) + ' ' + esc(status) + '</span>' +
                (exEl ? '<span class="pn-ex' + (ex.owner ? ' is-owner' : '') + '">' + exEl + '</span>' : '') +
              '</div>' +
              '<b class="pn-title" title="' + esc(t.title) + '">' + esc(t.title) + '</b>' +
              // footer 永远渲染: 没有 model/ctx 就留空行 —— 空行仍占位 (min-height), 保证同层卡片等高、
              // 注脚分隔线在同层各卡同一高度; 不编占位值。
              '<div class="pn-foot"' + (mcTitle ? ' title="' + esc(mcTitle) + '"' : '') + '>' + (mcParts.length ? mcParts.join('<i class="pn-sep">·</i>') : '') + '</div>' +
            '</article>';
          }).join('') + '</div>';
        }).join('') + '</div></div></div>' : '<div class="pempty plan-graph-empty">任务图为空 · 完成 0 / 0 · 取消 0</div>';
      return '<article class="tcard plan-state-' + esc(p.state) + '"><div class="plan-main"><h3>' + esc(p.title) + '<span class="tag plan-state-tag">' + esc(state) + ' · r' + esc(p.revision) + '</span></h3>' +
        '<div class="pid">' + esc(p.id) + '</div>' +
        (p.description ? '<p>' + esc(p.description) + '</p>' : '') +
        (p.state === 'paused' && p.reason ? '<p class="plan-reason">暂停原因：' + esc(p.reason) + '</p>' : '') +
        '<div class="plan-counts">完成 ' + completed + ' / ' + tasks.length + ' · 取消 ' + canceled + ' · 进行中 ' + inProgress + ' · 待处理 ' + pending + '</div>' +
        '<div class="plan-graph-note">箭头从前置任务指向依赖它的任务 · 根在上、依赖逐层向下 · 点击节点看详情</div>' + graph + '</div></article>';
    }).join('') : '<div class="pempty">' + esc(roleNodeName()) + ' 名下没有 plans</div>';
    var html = stats + '<section class="psec"><h3>Plans<span>' + ps.length + '</span></h3>' + planCards + '</section>' +
      '<section class="psec">' +
        '<h3>定时任务<span>' + ss.length + '</span></h3>' +
        (ss.length ? renderStrip(ss) + bad.concat(ss.filter(function (x) { return !broken(x); })).map(taskHTML).join('')
          : '<div class="pempty">' + esc(roleNodeName()) + ' 名下没有定时任务 —— 让它 schedule_task 排一个</div>') +
      '</section>';
    // 心跳每 3s 重画一次 —— 没变就不碰 DOM (展开着的 prompt、悬停的提示都留着)。
    if (planEl._html === html) return;
    planEl._html = html;
    // 整块替换会连滚动位置一起丢掉: 节点上的 ctx / 「几分钟前」这类值下一拍就可能变, html 一变就重建,
    // 用户滚到一半的 DAG (或整页) 被拽回顶部 —— 看起来就是图每轮都在自己漂。节点位置本身由层级 CSS 决定,
    // 同一份 plan 的 id / 依赖不变时布局不会变, 所以这里只把两份滚动偏移原样放回去; 换 plan 或新增节点才从头上看。
    var pageScroll = planEl.scrollTop;
    var graphScroll = {};
    planEl.querySelectorAll('.plan-graph').forEach(function (gg) {
      graphScroll[gg.getAttribute('data-plan') || ''] = [gg.scrollLeft, gg.scrollTop];
    });
    planEl.innerHTML = html;
    planEl.scrollTop = pageScroll;
    planEl.querySelectorAll('.plan-graph').forEach(function (gg) {
      var s = graphScroll[gg.getAttribute('data-plan') || ''];
      if (s) { gg.scrollLeft = s[0]; gg.scrollTop = s[1]; }
    });
    if (planResizeObserver) {
      planResizeObserver.disconnect();
      planEl.querySelectorAll('.plan-graph').forEach(function (graph) { planResizeObserver.observe(graph); });
    }
    // 边按节点的实际盒位置现画; 重建后同步画一次, 不等 ResizeObserver 的那一拍 (否则中间有一帧没有箭头)。
    redrawPlanEdges();
    planEl.querySelectorAll('.wchip.go').forEach(function (c) {
      c.onclick = function (ev) { ev.stopPropagation(); openNode(c.getAttribute('data-t')); };
    });
    planEl.querySelectorAll('.plan-node').forEach(function (n) {
      n.onclick = function () {
        var p = ps.filter(function (x) { return x.id === n.getAttribute('data-plan'); })[0];
        var t = p && (p.tasks || []).filter(function (x) { return x.id === n.getAttribute('data-task-id'); })[0];
        if (p && t) showTaskDetail(p, t);
      };
    });
    redrawPlanEdges();
    planEl.querySelectorAll('.pprompt').forEach(function (d) {
      d.ontoggle = function () { PLAN_OPEN[d.getAttribute('data-id')] = d.open; planEl._html = ''; };
    });
    planEl.querySelectorAll('.strip .pin').forEach(function (p) {
      p.onclick = function () {
        var card = planEl.querySelector('.tcard[data-id="' + cssEsc(p.getAttribute('data-id')) + '"]');
        if (!card) return;
        card.scrollIntoView({ block: 'center', behavior: 'smooth' });
        card.classList.remove('flash'); void card.offsetWidth; card.classList.add('flash');
      };
    });
  };
  // ── 载入 / 渲染 ────────────────────────────────────────────────────
  // 滚动状态 = 贴底? + scrollTop + 视口里第一条可见行的 id 与它相对 thread 顶的偏移。
  // 重绘后按这一行对齐而不是只写回 scrollTop: 轮询回包窗口滑动 / 上方块折叠展开都会让内容高度变,
  // 只恢复数字 scrollTop 时正在看的那一截会整体上移 (闪走)。
  var scrollState = function () {
    var boxTop = thread.getBoundingClientRect().top;
    var anchor = null;
    for (var i = 0; i < inner.children.length; i++) {
      var c = inner.children[i], id = c.getAttribute('data-id');
      if (!id) continue;
      var rc = c.getBoundingClientRect();
      if (rc.bottom > boxTop + 1) { anchor = { id: id, top: rc.top - boxTop }; break; }
    }
    return { top: thread.scrollTop, pinned: thread.scrollHeight - thread.scrollTop - thread.clientHeight < 90, anchor: anchor };
  };
  var restore = function (st) {
    if (st.pinned) { thread.scrollTop = thread.scrollHeight; return; }
    if (st.anchor) {
      for (var i = 0; i < inner.children.length; i++) {
        var c = inner.children[i];
        if (c.getAttribute('data-id') !== st.anchor.id) continue;
        thread.scrollTop = st.top + (c.getBoundingClientRect().top - thread.getBoundingClientRect().top) - st.anchor.top;
        return;
      }
    }
    thread.scrollTop = st.top;
  };
  var scrollBottom = function () { thread.scrollTop = thread.scrollHeight; };
  // 左上角 = 这一页的主张: 站在谁的位置上 (role, 视角), 它一睁眼背着什么 (宪章), 家在哪、什么时候出生。
  // 永远是 role 的名片: 选中 room 只换右侧的 detail, 不换名片。
  var fact = function (ic, txt, tip, attr, tone) {
    var cls = 'fx' + (attr === 'charter' && S.charter ? ' on' : '') + (attr === 'plan' && S.pane === 'plan' ? ' on' : '') + (tone ? ' ' + tone : '');
    return '<span' + (attr ? ' class="' + cls + '" data-rb="' + attr + '"' : '') + ' title="' + esc(tip || txt) + '">' + ic + ' ' + esc(txt) + '</span>';
  };
  var roomTitle = function (r) {
    return r ? roomNameOf(r, '') : D.roomId;
  };
  // 🏠 = 这个 wizard 的主群: target key 的 base principal 那个聊天 (不是创建者 —— 创建者另起「👤 创建者」)。
  // 名字取 room 列表里显示的那个 (host 起的别名优先), 没有才用服务端给的聊天名; 都没有就不画, 不拿 id 凑数。
  var homeFact = function (w) {
    var hr = w.chatId ? roomById(w.chatId) : null, nm = hr ? roomNameOf(hr, w.chat) : w.chat;
    return nm ? fact('🏠', '主群 ' + nm, '主群: ' + nm + ' (这个成员常驻的聊天; ' + (w.chatId || '') + ')') : '';
  };
  // 名片底部三行: 现在在做什么 (只在跑时有) / 它欠谁什么 / 谁欠它什么 —— 数据随名片来 (debts / doing), 点一条跳到开这笔账的那一行。
  var WZ_SHOW = 3;
  var wzDebts = function (label, cls, items, total, arrow) {
    if (!total) return '';
    var now = srvNow();
    return '<div class="wz-row ' + cls + '"><span class="wz-h">' + label + ' <b>' + total + '</b></span>' + items.slice(0, WZ_SHOW).map(function (x) {
      return '<button type="button" class="wz-d" data-room="' + esc(x.room) + '" data-msg="' + esc(x.msg) + '" title="' + esc(x.roomLabel + ' · 点击跳到这条消息') + '"><span class="wz-t">' + esc(clipText(x.title, 26)) + '</span>' +
        '<span class="wz-o">' + arrow + ' ' + esc(clipText(safeName(x.other || '?'), 18)) + ' · ' + esc(bdDur(now - x.at)) + '</span></button>';
    }).join('') + (total > WZ_SHOW ? '<span class="wz-more">另 ' + (total - WZ_SHOW) + ' 条 · 看板里看全部</span>' : '') + '</div>';
  };
  var wzNow = function () {
    var d = D.doing, ds = D.debts;
    var doing = d ? '<div class="wz-row live"><i class="bt-pulse" aria-hidden="true"></i><span>正在 <b>' + esc(d.tool) + '</b>' + (d.target ? ' <code>' + esc(d.target) + '</code>' : '') + ' · ' + esc(fmtAgo(d.at)) + (d.dg ? ' · ' + esc(d.dg) : '') + '</span></div>' : '';
    var debts = ds ? wzDebts('欠', 'owes', ds.owes, ds.owesTotal, '→') + wzDebts('被欠', 'owed', ds.owed, ds.owedTotal, '←') : '';
    return doing || debts ? '<div class="wz-now">' + doing + debts + '</div>' : '';
  };
  var rolebar = function () {
    var el = $('#rb-who');
    if (!el) return;
    var w = D.wizard;
    // 名片还是上一个 role 的 (刚换 role、新名片在路上 / 取失败): 不画旧人, 先用名册里的名字占位 —— 否则顶栏已是「新人的视角」名片却还是旧人。
    if (!w || D.cardRole !== D.role) {
      if (!D.role) { el.innerHTML = ''; return; }
      var ph = nodeOf(D.role);
      document.title = (ph.label ? ph.label + ' ' : '') + (ph.name || D.role) + ' 的视角';
      el.innerHTML = '<div class="id"><span class="av">' + esc(ph.label || WZ.tierEmoji()) + '</span><span class="l"><span class="nl"><span class="nm">' + esc(ph.name || D.role) + '</span></span></span></div>';
      return;
    }
    var born = w.bornAt || (D.sessions || []).reduce(function (m, s) { return s.start && (!m || s.start < m) ? s.start : m; }, 0);
    var cb = D.charterBrief;
    // 日程排最后, 可点: 名下排了什么 (main 的口径 —— 名片是这一栏唯一的入口)。
    var pf = schedulesForRole().length || plansForRole().length ? planFact() : null;
    // lead / 聪明程度在名册快照 (world) 的节点上; 快照还没到 (svr 刚重启) 时 nodeOf 给的占位没有这两项, 名片就不画。
    var nd = nodeOf(w.id);
    var facts = [
      homeFact(w),
      w.parent && w.parent.name ? fact('👤', '创建者 ' + w.parent.name, '创建者: ' + w.parent.name + ' (spawn / clone 出它的成员, 管理上的 parent)') : '',
      born ? fact('🐣', fmtAgo(born), '出生于 ' + fmtDay(born)) : '',
      nd.kind !== 'human' ? '<span class="fx-smi" title="' + esc(smartsTip(nd)) + '">' + smartsIcon(nd.smarts) + '</span>' : '',
      cb ? fact('📜', '≈' + fmtTok(cb.tokens), '宪章 ≈' + fmtTok(cb.tokens) + ' token · ' + fmtClock(cb.at) + ' 压进系统提示 · 点开看全文', 'charter') : '',
      w.cwd ? fact('🗂️', shortCwd(w.cwd), w.cwd) : '',
      pf ? fact(pf[0], pf[1], pf[2], pf[3], pf[4]) : '',
      nd.steward ? '<span class="lord" title="领主: 它是所在聊天此刻的领主分身 (绑定一块领地的那一位)">' + gearIcon('lord', 'fx-gear') + ' 领主</span>' : '',
      nd.lead ? '<span class="lead" title="队长 (lead): 被派来领一件复杂活 (daemon 在 lead 派活时记下, 不能自封)">' + gearIcon('captain', 'fx-gear') + ' 队长 · lead</span>' : '',
    ].filter(Boolean).join('');
    var st = w.busy ? '<span class="rv-chip go">执行中</span>'
      : w.waiting && w.waiting.length ? '<span class="rv-chip warn">等审批 ' + esc(w.waiting.join(',')) + '</span>'
      : w.alive ? '<span class="rv-chip ok">在线</span>' : '<span class="rv-chip">冷</span>';
    // 会话切换属于「这个角色」: 放在左上的名片里, 不占右栏头。
    // 会话切换 = main 的那个下拉 (name 右边): 只有一段就没什么可选, 不挂。
    // 选中 room 时不挂: session 只作用于「全部记录」那一页。
    var sess = !D.roomId && (D.sessions || []).length > 1 ? sessPicker() : '';
    el.innerHTML = '<div class="id"><span class="av">' + esc(w.label || WZ.tierEmoji()) + '</span><span class="l">' +
      '<span class="nl"><span class="cp" title="' + esc('点击复制 ' + (w.name || w.id)) + '"><span class="nm">' + esc(w.name || w.id) + '</span></span>' +
      '<span id="rb-st">' + st + '</span><span id="rb-sp">' + sess + '</span></span>' +
      (facts ? '<span class="facts">' + facts + '</span>' : '') +
      '</span></div>' + (w.description ? '<p class="job">' + esc(w.description) + '</p>' : '') + wzNow();
    el.querySelectorAll('.wz-d').forEach(function (b) { b.onclick = function () { jumpRow({ id: b.getAttribute('data-msg'), room: b.getAttribute('data-room') }); }; });
    var jb = el.querySelector('.job');
    if (jb) {
      if (jb.scrollHeight > jb.clientHeight + 1) { jb.classList.add('more'); jb.title = '点击展开 / 收起'; }
      jb.onclick = function () { if (jb.classList.contains('more')) jb.classList.toggle('open'); };
    }
    var cp = el.querySelector('.cp');
    bindSessPicker();
    if (cp) cp.onclick = function () { copyText(w.name || w.id); };
    el.querySelectorAll('[data-rb]').forEach(function (x) {
      var a = x.getAttribute('data-rb');
      x.onclick = a === 'charter' ? function () { toggleCharter(); }
        : function () { setPane(S.pane === 'plan' ? 'msgs' : 'plan'); };
    });
    document.title = (w.label ? w.label + ' ' : '') + (w.name || w.id) + ' 的视角';
    setFavicon(w.label);
  };
  var renderRoom = function () {
    if (S.pane === 'board') return renderBoardPane();
    if (S.pane === 'stats') return renderStatsPane();
    if (S.pane === 'plan') return renderWizard(true);   // 日程是 role 的另一面: 选中着 room 也照样画它
    var r = D.room || { id: D.roomId, kind: 'group', members: [], openDuties: 0 };
    var label = roomTitle(r);
    // 顶栏 = room 名 (+ 有 role 时一枚「👁 role 名」与 ×): 视角的详情在左上名片; host / 成员 / 绑定在成员侧栏。
    header(esc(label), '', membersBtn(), !!D.role,
      D.role ? '<span class="rv-pov-tag" title="' + esc('当前视角: ' + roleNodeName() + ' (消息按 ta 的位置排左右, 自己说的靠右)') + '">👁 ' + esc(roleNodeName()) + '</span>' : '');
    var gso = $('#gs-open'); if (gso) gso.onclick = function () { setGsSheet(!S.gsSheet); };
    rolebar();
    renderUsage();
    renderGraphSide();
    var older = D.earlier ? '<button class="rv-older" id="rv-older">‹ 更早</button>' : '';
    inner.innerHTML = older + listHTML(D.msgs, false, D.notes, D.earlier) + (S.charter ? '<section class="rv-charter">' + S.charter + '</section>' : '');
    if (S.hit && S.hit.until > Date.now()) { var hr = inner.querySelector('.rv-msg[data-id="' + cssEsc(S.hit.id) + '"]'); if (hr) hr.classList.add('hit'); }
    var o = $('#rv-older'); if (o) o.onclick = function () { olderPage(); };
    restoreOpen();
    renderSide();
  };
  var LOADING_HTML = '<div class="rv-none rv-loading">加载中…</div>';
  var renderWizard = function (skipBody) {
    if (S.pane === 'board') return renderBoardPane();
    if (S.pane === 'stats') return renderStatsPane();
    var w = D.wizard || { name: D.role, label: WZ.tierEmoji() };
    var plan = S.pane === 'plan';
    // 顶栏只有标题与视角切换: 模型 / 在线 / 职责都属于这个 role, 在左上名片 (模型在底部用量条上)。
    // 日程是同一个窗口的另一面 —— 标题改成「谁的日程」, 右上角回对话。
    // 没选中 room 时标题 =「<role 名> 的全部聊天记录」: 这一页 = 这个 role 在所有 room 里的记录 (不写「视角」)。
    header(plan ? '<span class="rv-lb">📅</span> 日程与计划' : esc(roleNodeName()) + ' 的全部聊天记录',
      plan ? esc(roleNodeName()) + ' 名下的定时任务与计划' : '',
      plan ? '<button class="rv-act" id="rv-back">‹ 对话</button>' : '');
    rolebar();
    renderGraphSide();
    renderUsage();
    if (plan) { renderPlan(); return; }  // 正文在日程栏里, 时间轴的 DOM 原样留着
    if (skipBody) return;  // 时间轴没变: 头更新了, 正文留给 DOM (展开态 / 滚动位置不受打扰)
    var older = D.stream && D.streamMore ? '<button class="rv-older" id="rv-older">‹ 更早</button>' : '';
    var note = D.ledger ? '' : '<div class="rv-note">这个部署没有 room 账本 — 只能看名片, 看不到消息 (要历史请打开 daemon 的 rolepage)。</div>';
    var ot = openTools();
    inner.innerHTML = note + older + (D.wizLoading ? LOADING_HTML : D.stream ? streamHTML(D.streamOld.concat(D.stream)) : listHTML(D.msgs, true)) + (S.charter ? '<section class="rv-charter">' + S.charter + '</section>' : '');
    var ob = $('#rv-older'); if (ob) ob.onclick = function () { olderPage(); };
    fillMd(inner);
    applyFold(inner);
    reopenTools(ot);
    restoreOpen();
    renderSide();
  };
  // 服务端回包 → D: 名册缺席时拿 id 当名字 (成员 / 发话人), 一律过一遍 safeName, 名册到了下一轮取回来就是真名。
  var applyRoom = function (r) {
    // 名册里已没有的 wizard (退役 / 被顶替, 账本里还挂着): 服务端拿 uid 当名字 → 显示「已退役 · 尾号」并标 gone 灰显, 不留省略号。
    var RETIRED_UID = /^w[0-9a-f]{12}$/;
    var fixM = function (ms) { return (ms || []).map(function (m) {
      if (!m || !m.name || !ID_LIKE.test(m.name)) return m;
      return RETIRED_UID.test(m.name) ? Object.assign({}, m, { name: '已退役 · ' + m.name.slice(-4), gone: true }) : Object.assign({}, m, { name: safeName(m.name) });
    }); };
    if (r.room && r.room.members) r.room = Object.assign({}, r.room, { members: fixM(r.room.members) });
    D.room = r.room; D.label = r.label || ''; D.members = fixM(r.members); D.duties = r.duties || []; D.createdAt = r.createdAt || 0;
    D.verdicts = {}; (r.verdicts || []).forEach(function (v) { D.verdicts[v.msg] = v; });
    D.msgs = (r.msgs || []).map(function (m) { return m && m.authorName && ID_LIKE.test(m.authorName) ? Object.assign({}, m, { authorName: safeName(m.authorName) }) : m; });
    D.notes = r.notes || [];
    D.total = r.total || 0; D.earlier = r.earlier || ''; D.at = r.at;
  };
  // 每个 room 最近一次的回包: 点开时先用它即时渲染 (不等网络), 后台照常取新的盖上去。只存 60 条的首页, 最多 12 个 room。
  var roomCache = {}, roomCacheOrder = [];
  var cacheRoom = function (id, r) {
    if (!roomCache[id]) { roomCacheOrder.push(id); if (roomCacheOrder.length > 12) delete roomCache[roomCacheOrder.shift()]; }
    roomCache[id] = r;
  };
  // 服务端一页只回最近的 limit 条: 新消息进来会把最老的几条挤出窗口。轮询时把上一份里被挤掉的
  // 头部接回前面 (像 wizard 时间轴那样只增不减), 否则 scrollTop 写回去了、正在看的内容却整体上移。
  // 新旧窗口没有交集 (一次进来 ≥ limit 条, 如页面隐藏很久后恢复) 就不接: 中间缺一段不如整页换掉。
  var ROOM_KEEP_MAX = 500;
  var keepPrevHead = function (prev, prevEarlier) {
    var ms = D.msgs;
    if (!prev.length || !ms.length) return;
    var firstSeq = ms[0].seq;
    if (prev[prev.length - 1].seq < firstSeq) return;
    var kept = prev.filter(function (m) { return m.seq < firstSeq; });
    if (!kept.length) return;
    D.msgs = kept.concat(ms);
    D.earlier = prevEarlier;
    if (D.msgs.length > ROOM_KEEP_MAX) { D.msgs = D.msgs.slice(-ROOM_KEEP_MAX); D.earlier = D.msgs[0].id; }
  };
  // poll = 定时刷新 (tick), 区别于人点开: 回包与上一份没有差别就一个字也不碰 DOM; 有差别时滚动位置在「替换 innerHTML 的那一刻」现取现还
  // (旧写法在发请求前取、回包后还: 请求在路上时用户滚过的距离被拽回去 —— 远端 svr 上每 4s 一次、可见), 只有贴底才跟随新内容。
  var loadRoom = function (id, limit, instant, poll) {
    // room = 选中态, role 不动 (名片 / 宪章属于 role); 名片没跟上这个 role 就补取一次。
    if (!poll) { D.mode = 'room'; D.roomId = id; D.mode0 = 'room'; resetPane(); syncUrl(); if (D.cardRole !== D.role) loadCard(); }
    // 后发先至: 定时刷新的那一发晚于点开 / 搜索跳转回来时, 丢掉它 (不然会把视图拽回旧 room / 拽回底部)。
    var gen = poll ? S.roomGen : (S.roomGen = (S.roomGen || 0) + 1);
    var shown = false;
    if (instant && roomCache[id] && roomCache[id].ok) { applyRoom(roomCache[id]); renderRoom(); scrollBottom(); shown = true; S.roomSig = ''; }
    return api('api/room', { room: id, limit: limit || 60 }).then(function (r) {
      if (gen !== S.roomGen || D.roomId !== id) return false;
      if (!r.ok) { inner.innerHTML = '<div class="rv-none">' + esc(r.error || '加载失败') + '</div>'; if (gside) gside.hidden = true; return; }
      if (!limit || limit <= 60) cacheRoom(id, r);
      var sig = id + '|' + JSON.stringify(Object.assign({}, r, { at: 0 }));
      if (poll && sig === S.roomSig) { D.at = r.at; return false; }
      S.roomSig = sig;
      var st = scrollState();
      var prevMsgs = D.msgs, prevEarlier = D.earlier;
      applyRoom(r);
      if (poll) keepPrevHead(prevMsgs, prevEarlier);
      renderRoom();
      if (poll || shown) {
        var hr = S.hit && S.hit.until > Date.now() && rowEl(S.hit.id);
        if (hr) hr.scrollIntoView({ block: 'center' }); else restore(st);
      } else scrollBottom();
    });
  };
  // 名片 (api/wizard?card=1): role 的身份 / 用量 / 日程 / 宪章摘要, 不带消息与时间轴。两种视角共用: 全部记录由 loadWizard 带回同一份,
  // 选中 room 时消息来自 /api/room, 名片仍要 role 的 —— 只取这一份。D.cardRole = 这份名片属于哪个 role。
  var applyCard = function (r) {
    D.wizard = r.role; D.uid = r.uid || ''; D.ledger = r.ledger !== false;
    D.plans = r.plans || []; D.schedules = r.schedules || []; D.charterBrief = r.charter || null; D.stats = r.stats || null;
    D.debts = r.debts || null; D.doing = r.doing || null;
    D.sessions = r.sessions || []; D.at = r.at; D.recvAt = Date.now(); D.cardRole = D.role; S.cardAt = Date.now();
  };
  var loadCard = function () {
    var role = D.role;
    if (!role) return Promise.resolve(false);
    return api('api/wizard', { role: role, card: '1' }).then(function (r) {
      if (!r.ok || role !== D.role) return false;
      var fresh = D.cardRole !== ((r.role && r.role.id) || role);
      if (r.role && r.role.id && r.role.id !== D.role) { D.role = r.role.id; syncUrl(); }
      applyCard(r);
      // 看某个 role 的全部记录时: 名片 (/api/wizard?card=1, ~20ms) 比时间轴先到, 先把页头 / 名片 / 用量画出来, 正文等它自己的回包。
      if (D.mode === 'wizard' && !D.roomId) { renderWizard(true); return true; }
      if (D.roomId && D.mode === 'room') {
        // 名片到手: 「我」(D.uid) 与顶栏的视角名才算得准, 第一次到要把 room 重画一遍 (滚动位置不动); 之后 6s 一刷只换名片与用量, 不碰消息。
        rolebar(); renderUsage();
        if (fresh) { var st = scrollState(); renderRoom(); restore(st); }
      }
      return true;
    }).catch(function () { return false; });
  };
  var loadWizard = function (role, keepScroll, poll) {
    // 换一个人 = 换一段对话: 日程栏 / 宪章只属于刚才那个人, 收回对话面。
    if (role && role !== D.role) { S.charter = null; resetPane(); }
    D.mode = 'wizard'; D.role = role || D.role; D.roomId = ''; syncUrl();
    // 后发先至: 新的一发 (人点的 / 轮询) 取消还在路上的旧请求, 旧视角晚回来的响应既不会渲染也不白占带宽。
    if (S.wizAbort) S.wizAbort.abort();
    var ac = window.AbortController ? new AbortController() : null;
    S.wizAbort = ac; S.wizBusy = true;
    return api('api/wizard', { role: role, session: D.session === 'all' ? '' : D.session, limit: 60, msgs: '0' }, ac && ac.signal).then(function (r) {
      if (!r.ok) { D.wizLoading = false; inner.innerHTML = '<div class="rv-none">' + esc(r.error || '加载失败') + '</div>'; return false; }
      // 回包回来时已经换成选中 room / 换了别人: 这一份作废 (定时刷新的那一发常这样迟到)。
      if (D.mode !== 'wizard' || (role && D.role !== role && !(r.role && D.role === r.role.id))) return false;
      var rid = (r.role && r.role.id) || D.role;
      // 同一个人 / 同一段会话的轮询: 已翻出来的更早页留着。服务端每次只回尾页, 上一份里滑出尾页的行并进 streamOld (不留缺口)。
      var keepOld = D.mode0 === 'wizard' && D.role0 === rid && D.streamSess === (r.session || 'all');
      var same = keepOld && !!D.stream && D.streamSig === streamSig(r.stream);
      D.mode0 = 'wizard'; D.role0 = rid;
      // 没在 URL 里指定视角的老链接 / 只有 id 的票据 / 用名字点进来的: 认下规范身份并回写 URL。
      if (rid !== D.role) { D.role = rid; syncUrl(); }
      D.msgs = r.msgs || []; D.total = r.total || 0; D.earlier = r.earlier || '';
      var tail = r.stream || null;
      if (keepOld && D.stream && tail && tail.length) {
        var cut = tail[0].ts;
        D.streamOld = D.streamOld.concat(D.stream.filter(function (x) { return x.ts < cut; }));
      } else if (!keepOld) { D.streamOld = []; D.streamMore = !!r.streamEarlier; }
      D.wizLoading = false;
      D.stream = tail; D.streamSig = streamSig(tail); D.streamSess = r.session || 'all';
      D.session = r.session || 'all'; applyCard(r);
      D.members = []; D.duties = []; D.verdicts = {}; D.createdAt = 0;
      var st = scrollState();   // 替换 DOM 的那一刻现取, 不是发请求前
      renderWizard(same);
      if (!same) { if (keepScroll) restore(st); else scrollBottom(); }
      return true;
    }).catch(function (e) {
      // 被新的一发取消 = 正常; 其余失败: 人点开的那次给个落点, 轮询失败不打扰 (下一拍再来)。
      if (!ac || ac.signal.aborted || poll || !D.wizLoading) return false;
      D.wizLoading = false; inner.innerHTML = '<div class="rv-none">加载失败, 稍后会自动重试</div>';
      return false;
    }).then(function (v) { if (S.wizAbort === ac) S.wizBusy = false; return v; });
  };
  // 点击的同一帧就把视角切过去: 页头 / 名片 / 用量 / 图高亮按名册里已有的数据画, 正文先放「加载中」, 不让上一个人的内容留着冒充新的;
  // 重数据 (时间轴 /api/wizard、名片 card=1、名册 /api/world) 由调用方同时发出, 谁先回谁先画。
  var showSwitching = function () {
    D.mode0 = ''; D.role0 = ''; D.stream = null; D.streamOld = []; D.streamMore = false; D.streamSig = '';
    D.msgs = []; D.earlier = ''; D.members = []; D.duties = []; D.verdicts = {}; D.wizLoading = true;
    renderWizard();
    thread.scrollTop = 0;
  };
  // 窄屏 (≤760px) 是「列表 / 图」与「chat detail」二选一的两页: CSS 默认只显示 .side, 加了 .app.reading 才换成 .main。
  // 这个 class 曾经没有任何代码会加 —— 窄屏点进聊天后 detail 一直被 display:none, 只看得到列表 / 图。
  // 人主动点开 (列表 / 图 / 搜索 / 成员 / 深链) 才进 detail; 定时刷新直接调 loadRoom / loadWizard, 不翻页。
  var appEl = $('#app');
  var setReading = function (on) { if (appEl) appEl.classList.toggle('reading', !!on); };
  // ── 返回栈: detail 里点进别的 role / room 时压一格 (连同滚动位置), 顶栏出 ← 回去; 同时压一条浏览器历史,
  // 手机的系统返回手势 / 浏览器后退走同一条路 (popstate)。窄屏从列表 / 图点进 detail 也压一格 'list', 返回 = 回列表。
  // 只有「从 detail 区里发起」的跳转才压 view 格 —— 侧栏 / 图里点来点去是平级切换, 不堆栈。
  S.stack = []; S.fromMain = false;
  document.addEventListener('click', function (e) { S.fromMain = !!(e.target && e.target.closest && e.target.closest('.main')); }, true);
  var chatheadEl = $('#chathead');
  var BACK_SVG = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3 5 8l5 5"/></svg>';
  var tbb = $('#tb-back');
  if (tbb && !tbb.querySelector('svg')) tbb.innerHTML = BACK_SVG;
  var syncJb = function () {
    if (!chatheadEl) return;
    var top = S.stack[S.stack.length - 1], on = !!top && top.k === 'view', jb = chatheadEl.querySelector('#tb-jb');
    if (!on) { if (jb) jb.remove(); return; }
    if (!jb) {
      jb = document.createElement('button');
      jb.className = 'back jb'; jb.id = 'tb-jb'; jb.setAttribute('aria-label', '返回上一个视图'); jb.title = '返回'; jb.innerHTML = BACK_SVG;
      jb.onclick = function () { history.back(); };
      chatheadEl.insertBefore(jb, chatheadEl.firstChild);
    }
  };
  var pushNav = function () {
    if (S.fromMain && D.mode) S.stack.push({ k: 'view', role: D.role, room: D.roomId, top: thread.scrollTop });
    else if (narrow() && !(appEl && appEl.classList.contains('reading'))) S.stack.push({ k: 'list' });
    else return;
    history.pushState({ nav: S.stack.length }, '', location.href);
    syncJb();
  };
  window.addEventListener('popstate', function () {
    var e = S.stack.pop();
    if (!e) return;
    syncJb();
    // 返回回列表: 浏览器退到的那一格 URL 是压栈时的旧 URL, 而选中态没变 —— 把 URL 改回与当前 role / room 一致, 复制 / 刷新才不丢选中。
    if (e.k === 'list') { setReading(false); syncUrl(); return; }
    S.fromMain = false;
    // 视角与选中态一起恢复: role 先落定 (名片按它取), 再按 room 有无选画哪一页。
    var moved = adoptRole(e.role);
    var back = e.room ? loadRoom(e.room, 60) : loadWizard(e.role, true);
    if (!e.room && (moved || D.mode0 !== 'wizard')) { loadCard(); showSwitching(); }
    Promise.resolve(back).then(function () { thread.scrollTop = e.top; });
  });
  // 换 role: 宪章 / 日程栏 / 旧名片都属于上一个人, 清掉; 世界视图的未读 / 计划按新 role 重算。
  var adoptRole = function (role) {
    if (!role || role === D.role || (D.wizard && D.cardRole === D.role && role === D.wizard.id)) return false;
    S.charter = null; resetPane();
    D.role = role; D.plans = []; D.schedules = []; D.stats = null;
    loadWorld();
    rolebar(); renderUsage();   // 名片 (rolebar) 还是旧人的 → 按名册先画新人的名字占位
    return true;
  };
  var isMemberOf = function (roomId, target) {
    return roomHasRole(roomById(roomId), function (nid, who) { return nid === target || ('uid:' + (who && who.id)) === target; });
  };
  // 选中 room (role 不变); 先 loadRoom (同步改选中态) 再重画图一次, 之前先画再 load, 取回来 renderRoom 又画一遍。
  var goRoom = function (id, limit) { pushNav(); setReading(true); markSeen(id); var p = loadRoom(id, limit, true); if (S.view === 'graph' && S.gdom) renderGraph(); return p; };
  // 清选中: 看当前 role 在所有 room 的记录。列表高亮 / 图的 on·sel 立即同步, detail 等 wizard 回包再换。
  var clearRoom = function () {
    if (!D.roomId) return Promise.resolve(false);
    S.roomGen = (S.roomGen || 0) + 1;   // 在路上的 room 刷新作废
    var p = loadWizard(D.role);
    if (gside) { gside.hidden = true; gside.innerHTML = ''; }
    showSwitching();   // 里头 renderSide 已把列表 / 图的选中同步掉
    return p;
  };
  // 列表 / 图里点 room: 没选中 = 选中, 已选中 = 取消 (取消选中的唯一入口)。窄屏也一样: 点已选中的 = 取消并进入 detail 看 role 的全部记录。
  var toggleRoom = function (id) {
    if (D.roomId !== id) return goRoom(id);
    pushNav(); setReading(true);
    return clearRoom();
  };
  // 换视角: 新 role 还是选中 room 的成员 → 选中保留, 用新 role 重画这个 room (「我」换人); 否则清选中, 看它的全部记录。
  var goRole = function (target, keepScroll) {
    if (!target) return loadWizard('', keepScroll);
    pushNav(); setReading(true);
    var room = D.roomId, keep = !!room && isMemberOf(room, target);
    adoptRole(target);
    if (keep) { var p = loadRoom(room, 60, true); if (S.view === 'graph' && S.gdom) renderGraph(); return p; }
    // 重数据同时发 (互不依赖): 时间轴 / 名片 / 名册 (adoptRole 里已发), 然后立刻画骨架。
    var q = loadWizard(target, keepScroll);
    loadCard();
    showSwitching();
    return q;
  };
  // 图里点 room (节点 / 边): 当前视角 role 在这个 room 里 → 关联, 只加上 room 选中、role 保留; 不在 → 无关联, 清掉旧的 role 选中,
  // 视角换成这个 room 自己的成员 (host → 第一个 wizard → 第一个 human, 同 pickRoleForRoom: 页面总得有个人站着看)。已选中的再点 = 取消选中, 不受此规则。
  var graphToggleRoom = function (id) {
    if (D.roomId !== id && D.role && !roomHasRole(roomById(id), isRoleId)) adoptRole(pickRoleForRoom(id, { id: D.role, uid: D.uid }));
    return toggleRoom(id);
  };
  var tbBack = $('#tb-back');
  if (tbBack) tbBack.onclick = function () {
    var top = S.stack[S.stack.length - 1];
    if (top && top.k === 'list') history.back(); else setReading(false);
  };
  // wizard 视图的「更早」: 时间轴服务端只回最近一页 (shared/stream-page.ts), 往前翻按已加载那段最早一行的 ts 取上一页。
  var olderStream = function () {
    var all = D.streamOld.concat(D.stream || []);
    if (!D.streamMore || !all.length || S.streamBusy) return Promise.resolve();
    var role = D.role, prevH = thread.scrollHeight, prevTop = thread.scrollTop;
    S.streamBusy = true;
    return api('api/wizard', { role: role, session: D.session === 'all' ? '' : D.session, sbefore: all[0].ts }).then(function (r) {
      if (!r.ok || D.mode !== 'wizard' || D.role !== role) return;
      D.streamOld = (r.stream || []).concat(D.streamOld);
      D.streamMore = !!r.streamEarlier;
      redraw();
      thread.scrollTop = prevTop + (thread.scrollHeight - prevH);
    }).catch(function () { /* 下次再点 */ }).then(function () { S.streamBusy = false; });
  };
  var olderPage = function () {
    if (!D.roomId && D.stream) return olderStream();
    if (!D.earlier) return;
    var before = D.earlier, prevH = thread.scrollHeight, prevTop = thread.scrollTop;
    var p = D.roomId
      ? api('api/room', { room: D.roomId, before: before, limit: 60 })
      : api('api/wizard', { role: D.role, before: before, session: D.session === 'all' ? '' : D.session, limit: 60 });
    return p.then(function (r) {
      if (!r.ok) return;
      D.msgs = (r.msgs || []).concat(D.msgs);
      D.earlier = r.earlier || '';
      redraw();
      thread.scrollTop = prevTop + (thread.scrollHeight - prevH);
    });
  };

  // ── 过程框 ─────────────────────────────────────────────────────────
  // 「过程」按钮的开合态: 高亮底 + 箭头转向 + aria-expanded, 手机上也一眼分得清。
  var syncOpenBtn = function (a, open) {
    var b = a && a.querySelector('.rv-open');
    if (!b) return;
    b.classList.toggle('on', !!open);
    b.setAttribute('aria-expanded', open ? 'true' : 'false');
  };
  // 过程框在头之上: 在它里面展开 / 收起会把下面的头和气泡推走。以按钮为锚, 把它在视口里的位置补回来, 人眼不用追。
  var holdY = function (a, fn) {
    var b = a.querySelector('.rv-open'), y0 = b ? b.getBoundingClientRect().top : 0;
    fn();
    if (b) thread.scrollTop += b.getBoundingClientRect().top - y0;
  };
  var restoreOpen = function () {
    Object.keys(S.openTurns).forEach(function (id) {
      var a = inner.querySelector('.rv-msg[data-id="' + cssEsc(id) + '"]');
      if (!a) return;
      var box = a.querySelector('.rv-box');
      if (!box) return;
      box.hidden = false;
      box.innerHTML = S.openTurns[id];
      fillMd(box);
      applyFold(box);
      syncOpenBtn(a, true);
    });
  };
  // 展开态按消息 id 记在 S.openTurns 里, 每次重画都按它回填 —— 4s 的轮询会把 innerHTML
  // 整个换掉, 只写 DOM 的话展开会闪一下就被收起。
  var setBox = function (id, html) {
    S.openTurns[id] = html;
    var a = inner.querySelector('.rv-msg[data-id="' + cssEsc(id) + '"]');
    if (!a) return;
    var box = a.querySelector('.rv-box');
    if (!box) return;
    box.hidden = false;
    box.innerHTML = html;
    fillMd(box);
    applyFold(box);
    syncOpenBtn(a, true);
  };
  /** id = 消息 id (定位那一条的盒子), turnId = 产出它的那一轮 (取过程框)。 */
  var toggleTurn = function (id, turnId) {
    var a = inner.querySelector('.rv-msg[data-id="' + cssEsc(id) + '"]');
    if (!a) return;
    var box = a.querySelector('.rv-box');
    if (!box) return;
    if (!box.hidden) { holdY(a, function () { box.hidden = true; delete S.openTurns[id]; syncOpenBtn(a, false); }); return; }
    if (S.openTurns[id]) { holdY(a, function () { setBox(id, S.openTurns[id]); }); return; }
    holdY(a, function () { setBox(id, '<div class="rv-none">加载中…</div>'); });
    api('api/turn', { turn: turnId }).then(function (r) {
      var a2 = inner.querySelector('.rv-msg[data-id="' + cssEsc(id) + '"]');
      var html = r.ok ? r.html : '<div class="rv-none">' + esc(r.error || '取不到这一轮') + '</div>';
      if (a2) holdY(a2, function () { setBox(id, html); }); else setBox(id, html);
    });
  };
  // 工具调用正文: 过程框里的 .tool-body 是空壳 (data-lazy-turn / data-lazy-use), 展开那一刻才取。
  var loadTool = function (d) {
    var body = d.querySelector('.tool-body');
    if (!body || !body.hasAttribute('data-lazy-turn') || body._busy || body.firstChild) return;
    body._busy = true;
    api('api/tool', { turn: body.getAttribute('data-lazy-turn'), use: body.getAttribute('data-lazy-use') }).then(function (r) {
      body.innerHTML = r.ok ? r.html : esc(r.error || '取不到');
      fillMd(body);
    }).catch(function () { body.setAttribute('data-err', '1'); }).then(function () { body._busy = false; });
  };
  inner.addEventListener('toggle', function (e) {
    var d = e.target;
    if (d.open && d.classList && d.classList.contains('tool-call')) loadTool(d);
  }, true);

  // 过程框的收起: 框头与框内空白是开关; 落在某一行工具上的点击归那一行自己。
  // 人手点过的框按 data-key 记下 —— 4s 轮询整段重画后按它回填, 不会被收回去。
  var FOLD = {};
  var childBy = function (el, cls) {
    for (var i = 0; i < el.children.length; i++) if (el.children[i].classList.contains(cls)) return el.children[i];
    return null;
  };
  var applyFold = function (root) {
    root.querySelectorAll('.steps[data-key]').forEach(function (s) {
      var v = FOLD[s.getAttribute('data-key')];
      if (v !== undefined) s.classList.toggle('folded', v);
    });
  };
  inner.addEventListener('click', function (e) {
    var s = e.target.closest && e.target.closest('.steps');
    if (s && (e.target.closest('.steps-head') || e.target === s || e.target === childBy(s, 'bubbles'))) {
      FOLD[s.getAttribute('data-key')] = s.classList.toggle('folded');
      return;
    }
    // reminder 标签: 摘要 ⇄ 原文。刚划选了一段原文的那次松手不算点击。
    var r = e.target.closest && e.target.closest('.rem');
    if (r && !String(window.getSelection() || '')) r.classList.toggle('raw');
  });

  // ── 用量条: 一组轮次的总账 (wizard 的整页页脚; 选了会话段就只算那一段) ──
  // 按单价从省到贵排: 缓存读 (边线色) → 新输入 → 输出 → 缓存写。
  var SEGS = [
    ['cacheRead', '缓存读', 'var(--line)', 'cr'], ['input', '新输入 (未走缓存)', 'var(--accent)', 'in'],
    ['output', '输出', 'var(--human)', 'out'], ['cacheWrite', '缓存写', 'var(--priv)', 'cw'],
  ];
  var TIP = { turns: '对话轮数', tools: '工具调用次数', api: 'API 请求次数', ctx: '上下文 — 最近一次请求送入的 input + 缓存' };
  var ICON = { cost: '💰', turns: '💬', tools: '🛠️', api: '⇄', ctx: '📄' };
  var fmtUsd = function (n) { return n < .01 ? '<$0.01' : '$' + (n < 10 ? n.toFixed(2) : n < 1000 ? n.toFixed(1) : Math.round(n)); };
  var BILL = [['input', 'in', 'in'], ['output', 'out', 'out'], ['cacheWrite', 'cw', 'cacheWrite'], ['cacheRead', 'cr', 'cacheRead']];
  var usd4 = function (n) { return '$' + (n >= 100 ? n.toFixed(2) : n.toFixed(4)); };
  var billLines = function (b) {
    var head = b.label + (b.model && b.model !== b.label ? ' (' + b.model + ')' : '') + ' · ' + b.calls + ' 次请求';
    if (!b.price) return [head, '  价格表里认不出, 未计入'];
    return [head, '  单价 $/百万: ' + BILL.map(function (k) { return k[1] + ' ' + b.price[k[2]]; }).join(' · ')]
      .concat(BILL.filter(function (k) { return b[k[0]] > 0; }).map(function (k) {
        return '  ' + k[1] + ' ' + b[k[0]].toLocaleString('en-US') + ' × $' + b.price[k[2]] + ' / 1M = ' + usd4(b[k[0]] * b.price[k[2]] / 1e6);
      }))
      .concat(['  小计 ' + usd4(b.cost)]);
  };
  var costKv = function (u) {
    if (!u.cost) return '';
    var txt = (u.unpriced ? '≥' : '') + fmtUsd(u.cost);
    var bill = u.bill || [];
    var priced = bill.filter(function (b) { return b.price; });
    var tip = ['估算费用 ' + usd4(u.cost) + ' — 按模型单价 (LiteLLM 价格表快照, USD / 百万 token) 逐项累加', '']
      .concat(bill.reduce(function (a, b) { return a.concat(billLines(b), ['']); }, []))
      .concat(priced.length > 1 ? ['合计 ' + priced.map(function (b) { return usd4(b.cost); }).join(' + ') + ' = ' + usd4(u.cost)] : [])
      .concat(u.unpriced ? ['另有 ' + u.unpriced + ' 次 API 请求的模型不在价格表里, 未计入'] : [])
      .join('\n').replace(/\n+$/, '');
    return '<span class="kv kv-cost" title="' + esc(tip) + '" data-tip="' + esc(ICON.cost + ' ' + txt) + '"><i class="u-ic">' + ICON.cost + '</i><b>' + esc(txt) + '</b></span>';
  };
  var usageHTML = function (t, who) {
    var u = t.usage || {};
    var segs = SEGS.filter(function (s) { return u[s[0]] > 0; });
    var total = segs.reduce(function (a, s) { return a + u[s[0]]; }, 0);
    var kv = function (k, n, text) {
      return n ? '<span class="kv kv-' + k + '" title="' + esc(TIP[k] || k) + '" data-tip="' + esc(ICON[k] + ' ' + text) +
        '"><i class="u-ic">' + ICON[k] + '</i><b>' + esc(text) + '</b></span>' : '';
    };
    var pct = function (n) {
      var p = n / total * 100;
      return p < .1 ? '<0.1%' : (p < 1 || p > 99 ? p.toFixed(1) : Math.round(p)) + '%';
    };
    var io = total > 0
      ? '<span class="bar" title="' + esc(['累计 token I/O · 共 ' + fmtTok(total),
          '送入合计 (in + cr + cw) ' + fmtTok((u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0))].concat(segs.map(function (s) {
          return s[1] + ' ' + fmtTok(u[s[0]]) + ' · ' + pct(u[s[0]]);
        })).join('\n')) + '">' + segs.map(function (s) {
          return '<span class="seg" style="flex-grow:' + u[s[0]] + ';background:' + s[2] + '" title="' + s[1] + ' ' + fmtTok(u[s[0]]) + ' · ' + pct(u[s[0]]) + '"></span>';
        }).join('') + '</span>' +
        '<span class="leg" data-tip="' + esc(segs.map(function (s) { return s[3] + ' ' + fmtTok(u[s[0]]); }).join(' · ')) + '">' +
        segs.map(function (s) {
          return '<span class="lg" title="' + s[1] + ' ' + fmtTok(u[s[0]]) + ' · ' + pct(u[s[0]]) + '"><i style="background:' + s[2] + '"></i>' + s[3] + '<b>' + fmtTok(u[s[0]]) + '</b></span>';
        }).join('') + '</span>'
      : '';
    // 条首是账的主人 (头像 + 名字), 再是模型: 这本账是谁、拿什么跑出来的。
    return '<span class="u-who" title="' + esc(who.name) + '">' + esc(who.label || WZ.tierEmoji()) +
        '<span class="u-nm" data-tip="' + esc(who.name) + '">' + esc(who.name) + '</span></span>' +
      '<span class="u-lb" title="' + esc(t.model || '') + '">' + esc(t.modelLabel || t.model || '用量') + '</span>' +
      (t.effort ? '<span class="u-ef" title="effort 档位">' + esc(t.effort) + '</span>' : '') +
      '<span class="u-kvs">' + costKv(u) + kv('turns', t.turns, t.turns) + kv('tools', u.tools, u.tools) + kv('api', u.calls, u.calls) +
        kv('ctx', u.ctx, fmtTok(u.ctx)) + '</span>' + io;
  };
  // 永远单行: 排不下就一级级藏 (计数 → 分布文字 → 名字), 宽度回来再放出来; 藏起来的进整条的 title。
  var UFOLD = ['f-cnt', 'f-leg', 'f-nm'];
  var UFOLDED = { 'f-cnt': '.kv-turns, .kv-tools, .kv-api', 'f-leg': '.leg', 'f-nm': '.u-nm' };
  var fitUsage = function (el) {
    if (el.hidden) return;
    var over = function () { return el.scrollWidth > el.clientWidth; };
    UFOLD.forEach(function (c) { el.classList.remove(c); });
    var n = 0;
    while (n < UFOLD.length && over()) el.classList.add(UFOLD[n++]);
    el.title = UFOLD.slice(0, n).reduce(function (a, c) {
      return a.concat([].map.call(el.querySelectorAll(UFOLDED[c]), function (x) { return x.getAttribute('data-tip'); }));
    }, []).filter(Boolean).join('\n');
  };
  var watchUsage = function (el) {
    if (el._ro || typeof ResizeObserver === 'undefined') return;
    var w = -1;
    el._ro = new ResizeObserver(function (es) {
      var cw = Math.round(es[0].contentRect.width);
      if (cw !== w) { w = cw; fitUsage(el); }
    });
    el._ro.observe(el);
  };
  // 没变就不碰 DOM: 轮询每 4s 来一次, 重建会把悬停中的 tooltip 蹭掉。
  var putUsage = function (el, t, who) {
    var html = t ? usageHTML(t, who) : '';
    if (!el || el._html === html) return;
    var pinned = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 90;
    el._html = html; el.innerHTML = html; el.hidden = !html;
    watchUsage(el); fitUsage(el);
    if (pinned) scrollBottom();   // 条的高度挤的是消息区: 原本贴底的继续贴底
  };
  // 账属于 role: 选中 room 与否都显示它的账。
  var renderUsage = function () {
    var w = D.cardRole === D.role ? D.wizard : null;   // 名片还是上一个人的 (刚换视角): 用量区先空着, 不画旧人
    putUsage($('#pg-usage'), w && w.kind === 'wizard' ? D.stats : null, { name: w ? w.name || w.id : '', label: w ? w.label : '' });
  };
  // 进行中那一轮的耗时: 服务端只给开始时刻, 这里每秒按它走表 (与服务端 fmtDuration 同一写法)。
  var fmtDur = function (ms) {
    if (ms < 1000) return ms + 'ms';
    var s = Math.round(ms / 100) / 10;
    if (s < 60) return s + 's';
    var m = Math.floor(s / 60);
    return m + 'm' + Math.round(s - m * 60) + 's';
  };
  setInterval(function () {
    var off = D.at ? D.at - (D.recvAt || Date.now()) : 0;
    document.querySelectorAll('.tg-dur.live[data-since]').forEach(function (el) {
      el.textContent = fmtDur(Math.floor(Math.max(0, Date.now() + off - Number(el.getAttribute('data-since'))) / 1000) * 1000);
    });
  }, 1000);
  // favicon = 当前 role 的头像 emoji。
  var setFavicon = function (emoji) {
    if (!emoji) return;
    var link = document.querySelector('link[rel="icon"]') || document.head.appendChild(Object.assign(document.createElement('link'), { rel: 'icon' }));
    link.type = 'image/svg+xml';
    link.href = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text x="50" y="50" font-size="86" text-anchor="middle" dominant-baseline="central">' + esc(emoji) + '</text></svg>');
  };

  // ── 宪章 ───────────────────────────────────────────────────────────
  // 按当前选中态重画 detail: 选中 room → 它的账本, 否则 role 的全部记录。
  var redraw = function () { if (D.roomId) renderRoom(); else renderWizard(); };
  var toggleCharter = function () {
    if (S.charter) { S.charter = null; redraw(); return; }
    api('api/charter', { role: D.role }).then(function (r) {
      if (!r.ok) S.charter = '<div class="rv-none">' + esc(r.error || '取不到宪章') + '</div>';
      else if (r.none) S.charter = '<div class="rv-none">这个成员没有留下宪章记录。</div>';
      else S.charter = '<h4>宪章 · ' + esc(r.tokens) + ' tokens · ' + esc(fmtDay(r.at)) + '</h4>' +
        (r.sections || []).map(function (s) { return '<h5>' + esc(s.title || '') + ' · ' + esc(s.tokens) + ' tokens</h5><pre>' + esc(s.body || '') + '</pre>'; }).join('');
      redraw();
    });
  };

  // ── 世界 ───────────────────────────────────────────────────────────
  var worldReq = null;
  var worldRetry = 0;
  var scheduleWorldRetry = function () {
    if (worldRetry) return;
    worldRetry = setTimeout(function () { worldRetry = 0; loadWorld(); }, 2000);
  };
  var loadWorld = function () {
    var wrole = D.role || ROLE || '';
    // 在路上的那发是替旧视角取的 (未读数按 role 算): 换了人就重发, 旧的回包丢掉。
    if (worldReq && S.worldRole === wrole) return worldReq;
    S.worldRole = wrole;
    var wgen = S.worldGen = (S.worldGen || 0) + 1;
    worldReq = api('api/world', { role: wrole }).then(function (r) {
      if (wgen !== S.worldGen) return r;
      worldReq = null;
      if (!r.ok) { convsEl.innerHTML = '<div class="rv-none">' + esc(r.error || '世界视图加载失败') + '</div>'; return; }
      // 名册缺席 (svr 刚重启, 还没收到 daemon 推来的快照): 这份回包里的名字全是 id。已有一份好的就原样留着, 不拿 id 覆盖;
      // 没有好的 (首屏) 就用占位名先画, 2s 后重取, 名册一到立刻补上 —— 不让 id 当名字露出来。
      if (r.degraded && W.good) { W.degraded = true; scheduleWorldRetry(); return r; }
      W.at = r.at; W.rooms = r.rooms || []; W.nodes = (r.nodes || []).map(function (n) { return n.name && ID_LIKE.test(n.name) ? Object.assign({}, n, { name: safeName(n.name) }) : n; });
      W.channels = r.channels || []; W.uidTargets = r.uidTargets || {}; W.chatNames = r.chatNames || {}; W.names = r.names || {}; W.degraded = !!r.degraded;
      if (!r.degraded) W.good = true; else scheduleWorldRetry();
      // 日程栏要的 plans / 定时任务: 名册快照里就是全量 (带 gate 与出错), 每 6s 一次, 开着就看得到最新。
      W.plans = r.plans || []; W.schedules = r.schedules || [];
      renderSide();
      // 选中 room 时名片不随 /api/wizard 轮询: 跟着 world 这一拍刷新, 但名片本身不常变 (card=1 服务端要算名录 / 用量 / 宪章), 30s 一次足够; 换 role 时由 loadRoom 即时补取。
      if (D.roomId && D.role && Date.now() - (S.cardAt || 0) > 30000) loadCard();
      if (S.pane === 'plan') { renderPlan(); return r; }
      return r;
    }).catch(function () { if (wgen === S.worldGen) worldReq = null; });
    return worldReq;
  };

  // ── 事件 / 轮询 ────────────────────────────────────────────────────
  inner.addEventListener('click', function (e) {
    var t = e.target;
    if (!t.closest) return;
    // 行尾 chevron 只管展开原文; 提示行 (<summary>) 上的名字 / 整行点了换到那个 wizard, 不顺带展开。
    if (t.closest('.ho-chev')) return;
    var g = t.closest('[data-node]');
    if (g) { var id = g.getAttribute('data-node'); if (id) { if (t.closest('summary')) e.preventDefault(); goRole(id); return; } }
    var j = t.closest('[data-jump-room]');
    if (j) { goRoom(j.getAttribute('data-jump-room')); return; }
    var qm = t.closest('.rq-more');
    if (qm) { var qr = qm.parentNode.querySelector('.rq-rest'); if (qr) { qr.hidden = !qr.hidden; qm.setAttribute('aria-expanded', qr.hidden ? 'false' : 'true'); qm.classList.toggle('on', !qr.hidden); } return; }
    var qi = t.closest('.rq-it, .dt-jump');
    if (qi) {
      if (qi.getAttribute('data-qgone')) return;
      var qid = qi.getAttribute('data-qid'), qroom = qi.getAttribute('data-qroom') || D.roomId;
      // 同 room 且已在页上: 直接定位; 否则走搜索跳转的同一条路 (jumpRow: 先打开那个 room, 必要时往前翻页再落点)。
      if (D.mode === 'room' && D.roomId === qroom && rowEl(qid)) landRow(qid); else jumpRow({ id: qid, room: qroom });
      return;
    }
    var rb = t.closest('[data-raw-toggle]');
    if (rb) { var ra = rb.closest('.rv-msg'); if (ra) { ra.classList.toggle('raw'); rb.classList.toggle('on'); } return; }
    var b = t.closest('.rv-open');
    if (b) {
      var msg = t.closest('.rv-msg');
      toggleTurn(msg.getAttribute('data-id'), b.getAttribute('data-turn'));
      return;
    }
  });
  // room 账本没有订阅口子 (daemon 的 store 只管落盘), 页面自己定时取。
  // 用户正在滚 (最近 1.2s 内有 scroll) 就让这一轮刷新过去: 下一轮 4s 后再来, 不在手指 / 滚轮底下换 DOM。
  var scrollAt = 0;
  thread.addEventListener('scroll', function () { scrollAt = Date.now(); }, { passive: true });
  // 「scroll to bottom」: 离底超过 80px 才显示。只读 scroll 位置、不改它, 所以不碰分页补历史 / 贴底跟随的逻辑;
  // 内容变高 (新消息、展开过程框) 不触发 scroll 事件, 靠 ResizeObserver 补一次。rAF 合并, 一帧只算一次。
  var toBottom = $('#to-bottom'), tbRaf = 0;
  var syncToBottom = function () {
    tbRaf = 0;
    if (toBottom) toBottom.hidden = thread.scrollHeight - thread.scrollTop - thread.clientHeight <= 80;
  };
  var askSyncToBottom = function () { if (!tbRaf) tbRaf = requestAnimationFrame(syncToBottom); };
  if (toBottom) {
    thread.addEventListener('scroll', askSyncToBottom, { passive: true });
    window.addEventListener('resize', askSyncToBottom);
    if (window.ResizeObserver) { var tbRo = new ResizeObserver(askSyncToBottom); tbRo.observe(inner); tbRo.observe(thread); }
    toBottom.addEventListener('click', function () { thread.scrollTo({ top: thread.scrollHeight, behavior: 'smooth' }); });
  }
  var tick = function () {
    if (document.hidden || Date.now() - scrollAt < 1200) return;
    if (S.pane === 'stats') { if ((ST.win === '6h' || ST.win === '24h') && Date.now() - ST.at > ST_REFRESH_MS) loadStats(); return; }
    if (S.pane === 'board') { if (Date.now() - (B.at || 0) > bdRefreshMs() || (B.scope === 'role' ? bdWho() : '') !== B.who) renderBoardPane(); return; }
    // 轮询只取最新 60 条 (固定大小, 别随已加载条数涨成每拍重传一份长历史): 被挤掉的旧头由 keepPrevHead 接回来。
    if (D.mode === 'room') loadRoom(D.roomId, 60, false, true);
    else if (D.mode === 'wizard' && !S.wizBusy) loadWizard(D.role, true, true);
  };
  setInterval(tick, TICK_MS);
  var rzTimer = 0;
  window.addEventListener('resize', function () {
    clearTimeout(rzTimer);
    rzTimer = setTimeout(function () { if (W.rooms.length && S.view === 'graph') renderGraph(); }, 120);
  });
  // 窗口之外的尺寸变化 (旋转屏 / 左栏宽度随视图切换 / 移动端地址栏收放) 也要跟: 盯着图所在的面板本身。
  if (window.ResizeObserver) {
    var roTimer = 0;
    new ResizeObserver(function () {
      S.panelBox = { w: convsEl.clientWidth, h: convsEl.clientHeight };
      clearTimeout(roTimer);
      roTimer = setTimeout(function () { if (S.view === 'graph' && S.gdom && S.g) renderGraph(); }, 80);
    }).observe(convsEl);
  }
  setInterval(function () { if (!document.hidden) loadWorld(); }, WORLD_MS);

  // ══ 搜索 (⌘K / Ctrl+K) ═══════════════════════════════════════════════
  // 照 main 的行为: 名片下一个入口, 点开 / ⌘K 弹居中面板; 一次搜三样 —— room 名 (→ 打开)、成员 (→ 它的视角)、
  // 消息正文 (→ 打开那个 room 并定位到那一句)。空查询列最近的 room, 面板本身就是键盘快速切换器。
  var MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  var KBD = MAC ? '⌘K' : 'Ctrl K';
  var SEARCH_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.6"/><path d="m10.4 10.4 3.6 3.6"/></svg>';
  var sbox = document.createElement('button');
  sbox.className = 'sbox'; sbox.type = 'button'; sbox.id = 'sbox';
  sbox.innerHTML = '<span class="ic">' + SEARCH_SVG + '</span><span class="lb">搜索 room、成员、消息</span><kbd>' + KBD + '</kbd>';
  sbox.onclick = function () { openSearch(); };
  if ($('#rolebar')) $('#rolebar').parentNode.insertBefore(sbox, $('#rolebar').nextSibling);

  var Q = { open: false, q: '', done: null, enter: false, items: [], sel: 0, gen: 0, timer: 0 };
  var sk = document.body.appendChild(document.createElement('div'));
  sk.className = 'sk'; sk.hidden = true;
  sk.innerHTML = '<div class="sk-panel" role="dialog" aria-label="搜索">' +
      '<div class="sk-in"><span class="ic">' + SEARCH_SVG + '</span>' +
        '<input id="sk-q" type="search" autocomplete="off" spellcheck="false" placeholder="搜索 room、成员、消息…" aria-controls="sk-list">' +
        '<kbd>esc</kbd></div>' +
      '<div class="sk-list" id="sk-list" role="listbox"></div>' +
      '<div class="sk-foot"><span><kbd>↑</kbd><kbd>↓</kbd> 选择</span><span><kbd>↵</kbd> 打开</span><span><kbd>esc</kbd> 关闭</span></div>' +
    '</div>';
  var skQ = sk.querySelector('#sk-q'), skList = sk.querySelector('#sk-list');

  var reEsc = function (x) { return x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); };
  // 先切再转义: 命中段包 <mark>, 其余照常 esc。
  var hl = function (text, q) {
    var ts = String(q || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (!ts.length) return esc(text);
    var re = new RegExp('(' + ts.map(reEsc).join('|') + ')', 'ig');
    return String(text).split(re).map(function (p, i) { return i % 2 ? '<mark>' + esc(p) + '</mark>' : esc(p); }).join('');
  };
  var skTs = function (ts) { return ts ? '<time class="ts" title="' + esc(fmtDay(ts)) + '">' + esc(fmtAgo(ts)) + '</time>' : ''; };
  var groupTag = function (group) { return '<span class="tag">' + (group ? '群聊' : '会话') + '</span>'; };
  // 一项 = { kind, html, go }: 画什么、回车做什么。
  var roomHitItem = function (r, q) {
    return {
      kind: 'conv',
      html: '<span class="av">' + esc(roomIconOf(r.id, r.group, r.kind)) + '</span><span class="b"><span class="l1">' +
        '<span class="nm chat">' + hl(r.name, q) + '</span>' + groupTag(r.group) + skTs(r.lastAt) + '</span>' +
        (r.preview ? '<span class="pv">' + esc(r.preview) + '</span>' : '') + '</span>',
      go: function () { goRoom(r.id); },
    };
  };
  var memberItem = function (m, q) {
    var human = m.who.kind === 'human';
    return {
      kind: 'role',
      html: '<span class="av">' + (human ? '👤' : esc(nodeOf(nodeIdOf(m.who)).label || WZ.tierEmoji())) + '</span><span class="b"><span class="l1">' +
        '<span class="nm ' + (human ? 'human' : 'wizard') + '">' + hl(m.name, q) + '</span><span class="k">切到视角</span></span>' +
        '<span class="pv">在 ' + m.rooms + ' 个 room' + (m.lastAt ? ' · 最近 ' + esc(fmtAgo(m.lastAt)) : '') + '</span></span>',
      go: function () { goRole(nodeIdOf(m.who)); },
    };
  };
  // 三层: 谁 → 对谁 · 何时 / 命中的那一截 / 在哪个 room。
  var msgItem = function (h, q) {
    var human = h.author.kind === 'human';
    var to = (h.toNames || []).length ? ' → <span class="nm">' + esc(h.toNames.join('、')) + '</span>' : '';
    return {
      kind: 'msg',
      html: '<span class="av">' + (human ? '👤' : esc(nodeOf(nodeIdOf(h.author)).label || WZ.tierEmoji())) + '</span><span class="b"><span class="l1">' +
        '<span class="said"><span class="nm ' + (human ? 'human' : 'wizard') + '">' + esc(h.authorName) + '</span>' + to + '</span>' + skTs(h.at) + '</span>' +
        '<span class="sn">' + hl(h.snippet, q) + '</span>' +
        '<span class="l3"><span class="where' + (h.group ? '' : ' priv') + '"><i>' + esc(roomIconOf(h.room, h.group, h.roomKind)) + '</i>' +
          (h.group ? '群聊' : '会话') + ' · ' + esc(h.roomName) + '</span>' +
          (h.hits > 1 ? '<span class="cnt">' + h.hits + ' 处命中</span>' : '') + '</span></span>',
      go: function () { jumpRow(h); },
    };
  };
  // 定位一行: 打开它的 room; 不在已取的那一截里就往前翻页 (最多 20 页), 滚到中间闪一下。
  var rowEl = function (id) { return inner.querySelector('.rv-msg[data-id="' + cssEsc(id) + '"]'); };
  var landRow = function (id) {
    var row = rowEl(id);
    if (!row) return false;
    // 比半屏还高的一条: 居中会把它的开头推出视口, 改成顶对齐。
    row.scrollIntoView({ block: row.offsetHeight > thread.clientHeight * 0.6 ? 'start' : 'center' });
    row.classList.remove('hit'); void row.offsetWidth; row.classList.add('hit');
    // 定时刷新会整段重画 room —— 记住落点, 重画后补回 (闪完为止)。
    S.hit = { id: id, until: Date.now() + 2000 };
    return true;
  };
  var jumpRow = function (h) {
    var land = function (left) {
      if (landRow(h.id)) return;
      if (left > 0 && D.roomId === h.room && D.earlier) olderPage().then(function () { land(left - 1); });
    };
    goRoom(h.room).then(function () { land(20); });
  };

  var paintSearch = function (sections) {
    Q.items = sections.reduce(function (a, x) { return a.concat(x.items); }, []);
    Q.sel = Math.min(Q.sel, Math.max(0, Q.items.length - 1));
    var n = 0;
    skList.innerHTML = sections.filter(function (x) { return x.items.length || x.empty; }).map(function (x) {
      return '<h3>' + esc(x.title) + (x.count ? '<span>' + x.count + '</span>' : '') + '</h3>' +
        (x.items.length
          ? x.items.map(function (it) {
              var i = n++;
              return '<button class="sk-it ' + it.kind + (i === Q.sel ? ' on' : '') + '" role="option" data-i="' + i + '" aria-selected="' + (i === Q.sel) + '">' + it.html + '</button>';
            }).join('')
          : '<div class="sk-empty">' + esc(x.empty) + '</div>');
    }).join('');
  };
  var moveSel = function (d) {
    if (!Q.items.length) return;
    Q.sel = (Q.sel + d + Q.items.length) % Q.items.length;
    skList.querySelectorAll('.sk-it').forEach(function (b) {
      var on = Number(b.getAttribute('data-i')) === Q.sel;
      b.classList.toggle('on', on); b.setAttribute('aria-selected', on);
      if (on) b.scrollIntoView({ block: 'nearest' });
    });
  };
  var pick = function (i) {
    var it = Q.items[i];
    if (!it) return;
    closeSearch();
    it.go();
  };
  var recent = function () {
    Q.done = '';
    var rooms = (W.rooms || []).slice().sort(function (a, b) { return (b.last ? b.last.at : 0) - (a.last ? a.last.at : 0); }).slice(0, 8);
    paintSearch([{ title: '最近的 room', empty: '还没有 room', items: rooms.map(function (r) {
      return roomHitItem({ id: r.id, kind: r.kind, name: roomTitle(r), group: isPeopleRoom(r), lastAt: r.last ? r.last.at : 0,
        preview: r.last ? (r.last.authorName ? r.last.authorName + ': ' : '') + r.last.preview : '' }, '');
    }) }]);
  };
  var runSearch = function () {
    var q = skQ.value.trim(), gen = ++Q.gen;
    Q.q = q; Q.sel = 0; Q.done = null;
    if (!q) return recent();
    api('api/search', { q: q }).then(function (d) {
      if (!d.ok || gen !== Q.gen) return;
      var sections = [
        { title: 'Room', items: d.rooms.map(function (r) { return roomHitItem(r, q); }) },
        { title: '成员', items: d.members.map(function (m) { return memberItem(m, q); }) },
        { title: '消息', count: d.msgTotal > d.msgs.length ? d.msgs.length + ' / ' + d.msgTotal : d.msgs.length,
          items: d.msgs.map(function (h) { return msgItem(h, q); }) },
      ];
      if (!d.rooms.length && !d.members.length && !d.msgs.length) sections = [{ title: '结果', items: [], empty: '没有找到「' + q + '」' }];
      paintSearch(sections);
      Q.done = q;
      // 结果还没回来时按下的回车, 落在回来的第一项上。
      if (Q.enter) { Q.enter = false; pick(Q.sel); }
    }).catch(function () { });
  };
  var openSearch = function () {
    if (Q.open) { skQ.select(); return; }
    Q.open = true; sk.hidden = false;
    skQ.value = Q.q; skQ.focus(); skQ.select();
    runSearch();
  };
  var closeSearch = function () {
    if (!Q.open) return;
    Q.open = false; sk.hidden = true; Q.enter = false;
    clearTimeout(Q.timer);
  };
  skQ.addEventListener('input', function () { clearTimeout(Q.timer); Q.timer = setTimeout(runSearch, 140); });
  skQ.addEventListener('keydown', function (e) {
    if (e.isComposing) return;   // 输入法选词时的回车 / 方向键归输入法
    if (e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n')) { e.preventDefault(); moveSel(1); }
    else if (e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p')) { e.preventDefault(); moveSel(-1); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      var v = skQ.value.trim();
      if (Q.done === v) return pick(Q.sel);
      Q.enter = true;
      if (Q.q !== v) { clearTimeout(Q.timer); runSearch(); }
    }
  });
  skList.addEventListener('click', function (e) {
    var b = e.target.closest('.sk-it');
    if (b) pick(Number(b.getAttribute('data-i')));
  });
  skList.addEventListener('mousemove', function (e) {
    var b = e.target.closest('.sk-it');
    if (b && Number(b.getAttribute('data-i')) !== Q.sel) moveSel(Number(b.getAttribute('data-i')) - Q.sel);
  });
  sk.addEventListener('mousedown', function (e) { if (e.target === sk) closeSearch(); });
  document.addEventListener('keydown', function (e) {
    if ((MAC ? e.metaKey : e.ctrlKey) && !e.altKey && !e.shiftKey && (e.key === 'k' || e.key === 'K')) {
      e.preventDefault();
      if (Q.open) closeSearch(); else openSearch();
    } else if (Q.open && e.key === 'Escape') { e.preventDefault(); closeSearch(); }
  });

  // ── 启动 ───────────────────────────────────────────────────────────
  // 没指定 room 的链接选哪个人当视角: 票据落点那位若是该 room 的成员就用它, 否则 host → 第一个 wizard 成员 → 第一个 human 成员 → 落点本人。
  var pickRoleForRoom = function (roomId, landing) {
    var r = roomById(roomId), ms = (r && r.members) || [];
    var inRoom = ms.some(function (m) { return nodeIdOf(m.who) === landing.id || (landing.uid && m.who.kind === 'wizard' && m.who.id === landing.uid); });
    if (inRoom) return landing.id;
    var first = function (pred) { for (var i = 0; i < ms.length; i++) if (pred(ms[i]) && nodeIdOf(ms[i].who)) return nodeIdOf(ms[i].who); return ''; };
    return (r && r.host && nodeIdOf(r.host)) || first(function (m) { return m.who.kind === 'wizard'; }) || first(function (m) { return m.who.kind === 'human'; }) || landing.id;
  };
  // 启动: URL 的 role (视角) 与 room (选中) 各自解析, 老链接兜底:
  //  · role 形如 room (dm: / adhoc:) → 当 room, role 另选; 有 room 没 role → pickRoleForRoom;
  //  · room 参数缺省 (detail link) → 用票据落点 landingRoom (role 是它的成员才选中); room= 空 → 明确不选。落点只在这里用一次。
  var bootMain = function () {
    return loadWorld().then(function () {
      var role = ROLE, room = ROOM, hasRoom = qs.has('room');
      if (/^(dm|adhoc):/.test(role)) { room = role; hasRoom = true; role = ''; }
      if (!TOKEN) {   // 没有票据取不到名片: 照旧按 URL 直开
        if (room) return goRoom(room);
        if (role) return goRole(role);
        return showFirstRoom();
      }
      return api('api/wizard', { role: role, card: '1' }).then(function (c) {
        if (!c.ok || !c.role || !c.role.id) { if (room) return goRoom(room); return showFirstRoom(); }
        var landing = { id: c.role.id, uid: c.uid || '' };
        var pick = room ? (role ? c.role.id : pickRoleForRoom(room, landing)) : c.role.id;
        if (!room && !hasRoom && c.landingRoom && roomById(c.landingRoom) && isMemberOf(c.landingRoom, pick)) room = c.landingRoom;
        D.role = pick;
        if (pick === c.role.id) applyCard(c);
        if (room) return goRoom(room);
        return goRole(pick);
      }).catch(function () { return showFirstRoom(); });
    });
  };
  var boot = function () {
    return bootMain().then(function () { if (location.hash === '#stats') { setReading(true); setPane('stats'); } });
  };
  var showFirstRoom = function () {
      var first = (W.rooms || [])[0];
      if (first) { D.role = pickRoleForRoom(first.id, { id: '', uid: '' }); return loadRoom(first.id); }
      inner.innerHTML = '<div class="rv-none">还没有 room —— 说一句话, 或者在群里 .name 点名一个成员。</div>';
  };
  // ── 样式: 本页新加的 DOM 只在 chat.js 里, 样式也一并带上 (不改 web/chat.css, 无构建) ──
  var CSS = ".side-body { flex: 1; min-height: 0; display: flex }\n.convs { flex: 1; min-width: 0; overflow: auto; padding: 0 }\n.rv-list { padding: 2px 8px 16px }\n.convs-h { padding: 2px 8px 0 }\n.convs-h h2 { margin-top: 6px }\n.convs h2 > span:nth-of-type(2) { flex: none }\n.convs h2 .vt + .vt { margin-left: 0 }\n.convs h2 .vt.on { color: var(--accent) }\n.convs h2 .vt svg { flex: none }\n@media (min-width: 761px) { .app.side-list .side { width: max(332px, 25vw) } }\n/* 滚动条: 支持 ::-webkit-scrollbar 的 (Chrome / Safari) 走伪元素; 其余 (Firefox) 走标准属性。不能两套并设: Chrome 121+ / Safari 18.2+ 见到 scrollbar-width / scrollbar-color 就让 ::-webkit-scrollbar 整个失效。 */\n@supports not selector(::-webkit-scrollbar) { * { scrollbar-width: thin; scrollbar-color: var(--line) transparent } }\n::-webkit-scrollbar { width: 8px; height: 8px }\n::-webkit-scrollbar-track { background: transparent }\n::-webkit-scrollbar-thumb { background: var(--line); border-radius: 8px; border: 2px solid transparent; background-clip: padding-box }\n::-webkit-scrollbar-thumb:hover { background-color: var(--faint) }\n::-webkit-scrollbar-corner { background: transparent }\n.thread-in, .gside, .rolebar, .rv-mh { overflow-wrap: anywhere }\n.rv-bub { min-width: 0; overflow-wrap: anywhere }\n.rv-files { min-width: 0 }\n.rv-files .rv-chip { white-space: normal; overflow-wrap: anywhere; max-width: 100%; line-height: 1.45; padding: 1px 7px }\n.rv-mh > * { min-width: 0 }\n.gs-mem .nm { white-space: normal; overflow-wrap: anywhere }\n.gs-cls { min-width: 0; overflow-wrap: anywhere }\n.rv-list .ci .l2 .rv-chip { flex: none }\n.rv-msg.hit .rv-bub { animation: hit 1.6s ease-out }\n.rv-graph { display: block; font: 11.5px/1 -apple-system, BlinkMacSystemFont, sans-serif; cursor: grab; touch-action: none; user-select: none }\n.rv-edge { stroke: #c9d2df; stroke-width: 1 }\n.rv-edge.unread { stroke: #f2a7ad; stroke-width: 1.6 }\n.rv-edge.on { stroke: var(--accent); stroke-width: 1.6 }\n.rv-hit { stroke: transparent; stroke-width: 12; cursor: pointer }\n.rv-node { cursor: grab }\n.rv-tap { fill: transparent; stroke: none; pointer-events: all }\n.rv-room rect { fill: var(--them); stroke: var(--line) }\n.rv-room text { fill: var(--ink) }\n.rv-room.on > text { fill: var(--accent); font-weight: 700 }\n.rv-person .sh, .smi .sh { fill: var(--card); stroke: var(--mute); stroke-width: 1.6 }\n.rv-person .rv-emo { font-size: 17px; fill: initial }\n.rv-person.human .rv-nm { fill: var(--human); font-weight: 600 }\n.rv-person.wizard.st-working .sh, .smi.st-working .sh { fill: #2da44e; stroke: #1a7f37 }\n.rv-body { transform-box: fill-box; transform-origin: center }\n.rv-person.wizard.st-working .rv-body { animation: rvbreath 1.8s ease-in-out infinite }\n@keyframes rvbreath { 0%, 100% { transform: scale(.88) } 50% { transform: scale(1.14) } }\n.rv-person.wizard.st-blocked .sh, .smi.st-blocked .sh { fill: #e8336d; stroke: #b3124a }\n.rv-person.wizard.st-idle .sh, .smi.st-idle .sh { fill: #e4e7ec; stroke: #7d8795 }\n.rv-person.wizard.fade .sh { animation: rvfade 180s linear var(--fd, 0ms) 1 }\n@keyframes rvfade { from { fill: #ffb020; stroke: #d97706 } to { fill: #e4e7ec; stroke: #7d8795 } }\n.rv-legend .wz.fresh { background: #ffb020; border-color: #d97706 }\n.rv-person.wizard.st-asleep .sh, .smi.st-asleep .sh { fill: #f6f7f9; stroke: #b9c0ca; stroke-dasharray: 3 2.5 }\n.rv-person.wizard.cold .sh, .smi.cold .sh { fill: #fff; stroke: #c9d0da; stroke-width: 1 }\n.rv-person.wizard.st-asleep text { fill: var(--faint) }\n.rv-lord .lb { fill: #f5b301; stroke: #6b4a00; stroke-width: 2.4; stroke-linejoin: round }\n.rv-lord .lj { fill: #f5b301; stroke: #6b4a00; stroke-width: 2 }\n.rv-lord .lr { fill: #c9372c }\n.rv-captain .cd { fill: #1f8f4f; stroke: #0a3d26; stroke-width: 2.4; stroke-linejoin: round }\n.rv-captain .cs { fill: none; stroke: #fff; stroke-opacity: .3; stroke-width: 2.4; stroke-linecap: round }\n.rv-captain .cb { fill: #0f5a38; stroke: #0a3d26; stroke-width: 2.4; stroke-linejoin: round }\n.rv-captain .cv { fill: #0a3d26; stroke: #0a3d26; stroke-width: 2; stroke-linejoin: round }\n.rv-captain .cg { fill: #f5b301; stroke: #6b4a00; stroke-width: 1.8 }\n.rv-captain .cx { fill: #fff6d6 }\ng.rv-lord, g.rv-captain { pointer-events: none }\n.rv-legend .lgcap, .rv-legend .lglord, .rv-legend .lgedge { flex: none }\n.rv-edge.host { stroke-width: 3 }\n.rv-edge.host:not(.on):not(.unread) { stroke: #7b8798 }\n.rv-ftcrown { pointer-events: none }\n.rv-room .rv-un circle { fill: #cf222e }\n.rv-room .rv-un text { fill: #fff; font-size: 9px; font-weight: 600 }\n.rv-edge.direct { stroke: #9aa7ba; stroke-width: 1.4 }\n.rv-frame rect { fill: var(--cf, #7c4dcc10); stroke: var(--cs, #b9a6e0); stroke-width: 1.1; stroke-dasharray: 6 4 }\n.rv-ftl { font-size: 12px; font-weight: 600; fill: #5b3f8f; pointer-events: none; paint-order: stroke; stroke: #f7f4fd; stroke-width: 3.5px; stroke-linejoin: round }\n.rv-ftl .fh { font-weight: 400; fill: #7c6aa6 }\n.rv-ftl .fh.none { fill: var(--faint); font-style: italic }\n.rv-ftl .fm { pointer-events: all; cursor: pointer; fill: var(--accent) }\n.rv-ftl .fm:hover { text-decoration: underline; text-underline-offset: 2px }\n.rv-room.arch { opacity: .6 }\n.rv-room.arch rect { stroke-dasharray: 3 2.5; fill: var(--card) }\n.rv-legend .lg.frm { width: 13px; height: 9px; border: 1.2px dashed #b9a6e0; background: #7c4dcc10; border-radius: 3px }\n.rv-edge.sel { stroke: var(--accent); stroke-width: 3 }\n.rv-person.wizard.on .rv-nm, .rv-person.human.on .rv-nm { fill: var(--accent); font-weight: 700 }\n.rv-legend { display: flex; flex-wrap: wrap; gap: 3px 10px; padding: 4px 10px 8px; font-size: 11px; color: var(--faint) }\n.rv-legend span { display: inline-flex; align-items: center; gap: 4px }\n.rv-legend .lg { display: inline-block; width: 9px; height: 9px; border: 1.6px solid var(--mute); box-sizing: border-box }\n.rv-legend .wz { border-radius: 50% }\n.rv-legend .wz.working { background: #2da44e; border-color: #1a7f37 }\n.rv-legend .wz.idle { background: #e4e7ec; border-color: #7d8795 }\n.rv-legend .wz.blocked { background: #e8336d; border-color: #b3124a }\n.rv-legend .wz.cold { background: #fff; border: 1px solid #c9d0da }\n.rv-legend .wz.asleep { background: #f6f7f9; border-style: dashed; border-color: #b9c0ca }\n.rv-legend .lgemo { font-size: 11px; line-height: 1 }\n.rv-legend .lgpoly { flex: none }\n.rv-legend .lgpoly polygon, .rv-legend .lgpoly circle { fill: #e4e7ec; stroke: #7d8795; stroke-width: 1.4; stroke-linejoin: round }\n.smi { flex: none; vertical-align: -4px }\n.smi:not([class*=st-]) .sh { fill: #e4e7ec; stroke: #8a93a0 }\n.rolebar .facts .fx-smi { display: inline-flex; align-items: center; cursor: help }\n.rolebar .facts .lord { color: #b07d00 }\n.rolebar .facts .lead { color: #1c6b40 }\n.rolebar .facts .fx-gear { vertical-align: -2px }\n.rv-person text { fill: var(--ink); font-size: 12px }\n.rv-person text.rv-nm { font-size: 12px; paint-order: stroke; stroke: var(--card); stroke-width: 3.5px; stroke-linejoin: round }\n.rv-room text { font-size: 13px; line-height: 16px }\n.rv-person.ghost .sh { fill: #f6f7f9; stroke: #c9d0da; stroke-dasharray: 3 2.5 }\n.rv-person.ghost text { fill: var(--faint) }\n.rv-ttl { font-size: 15.5px; line-height: 22px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap }\n.rv-sub { display: flex; flex-wrap: wrap; gap: 4px 6px; align-items: center; margin-top: 3px; font-size: 11.5px; color: var(--mute) }\n.rv-lb { font-size: 15px }\n.rv-chip { display: inline-flex; align-items: center; padding: 0 6px; border-radius: 999px; background: var(--them); color: var(--mute); font-size: 11px; line-height: 17px; white-space: nowrap }\n.rv-chip.ok { background: #e8f5ee; color: #1a7f3c }\n.rv-chip.warn { background: #fdf1e3; color: #9a5b10 }\n.rv-chip.ask, .rv-chip.bad { background: #fdecec; color: #b42318 }\n.rv-chip.go { background: var(--mine); color: var(--accent) }\n.rv-chip.file { background: var(--them-soft) }\n.rv-chip.re { background: transparent; color: var(--faint); border: 1px solid var(--line) }\n.rv-act { border: 1px solid var(--line); background: var(--card); border-radius: 7px; padding: 2px 9px; font-size: 12px; cursor: pointer; color: var(--mute) }\n.rv-act:hover, .rv-act.on { color: var(--accent); border-color: var(--accent) }\n/* 图右侧的成员列: 点开一个 room 才有, 看 wizard 时收起。 */\n.gside { flex: none; width: 252px; min-height: 0; overflow: auto; border-left: 1px solid var(--line); background: var(--card); padding: 8px }\n.gs-gear { flex: none; display: inline-flex; align-items: center; line-height: 1 }\n.gside[hidden] { display: none }\n.gs-head { display: flex; align-items: center; gap: 8px; padding: 0 2px 4px; color: var(--faint); font-size: 12px; line-height: 20px }\n.gs-hl { min-width: 0 }\n.gs-hn { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-left: auto }\n.gs-x { display: none; flex: none; margin-left: auto; width: 32px; height: 32px; border: 0; background: none; color: var(--mute); font-size: 15px; cursor: pointer }\n.gs-hn + .gs-x { margin-left: 0 }\n.gs-meta { display: flex; flex-wrap: wrap; gap: 0 8px; padding: 0 2px 4px; color: var(--faint); font-size: 11px; line-height: 1.6 }\n.gs-notice { display: flex; align-items: flex-start; gap: 5px; width: 100%; margin: 0 0 6px; padding: 5px 8px; border: 0; border-radius: 8px; background: #fff8e1; color: #6b4a00; font: inherit; font-size: 11.5px; line-height: 1.5; text-align: left; cursor: pointer }\n.gs-notice:hover { background: #fff3cd }\n.gs-np { flex: none; font-size: 11px }\n.gs-nt { min-width: 0; overflow-wrap: anywhere; white-space: pre-wrap; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical }\n.gs-notice.on .gs-nt { display: block; -webkit-line-clamp: unset; overflow: visible }\n.gs-srcs { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; margin: 0 0 6px; padding: 4px 6px; border-radius: 8px; background: var(--paper); font-size: 11.5px; line-height: 1.5 }\n.gs-sbt { flex: none; color: var(--faint); font-size: 10.5px }\n.gs-src { display: inline-flex; align-items: center; gap: 3px; max-width: 100%; border: 1px solid var(--line); border-radius: 999px; padding: 0 7px; background: var(--card); color: var(--mute); font: inherit; font-size: 11px; line-height: 17px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap }\n.gs-src.post { border-color: #cbb7ea; color: #5b3f8f; background: #f6f1fd }\nbutton.gs-src { cursor: pointer }\nbutton.gs-src:hover { color: var(--accent); border-color: var(--accent) }\n.gs-head b { color: var(--mute); font-weight: 600 }\n.gs-duty { color: #b42318; font-weight: 600 }\n.gs-list { padding-top: 2px }\n.gs-item { border-radius: 6px }\n.gs-item.grp { margin-top: 4px; padding-top: 4px; border-top: 1px solid var(--paper) }\n.gs-row { display: flex; align-items: center; gap: 4px; min-width: 0; border-radius: 6px; padding-right: 6px }\n.gs-row:hover { background: var(--paper) }\n.gs-ago { flex: none; min-width: 2.6em; text-align: right; color: var(--faint); font-size: 10.5px; white-space: nowrap; cursor: pointer }\n.gs-ago.none { opacity: .6 }\n.gs-role { flex: none; font-size: 11px; line-height: 1; width: 10px; text-align: center; opacity: .8 }\n.gs-blk { margin-left: -2px; font-weight: 600; font-size: 10.5px; color: #b3124a }\n.gs-due.on { background: #b42318; color: #fff }\n.gs-ch { width: 0; height: 0; border-left: 3.5px solid currentColor; border-top: 3px solid transparent; border-bottom: 3px solid transparent; transition: transform .12s }\n.gs-due.on .gs-ch { transform: rotate(90deg) }\n.gs-duties { display: flex; flex-direction: column; gap: 2px; margin: 2px 4px 4px 10px; padding-left: 6px; border-left: 2px solid #f3c6c6 }\n.gs-dt { display: flex; flex-direction: column; gap: 0; text-align: left; border: 0; border-radius: 5px; padding: 2px 6px; background: none; cursor: pointer; font: inherit; color: inherit }\n.gs-dt:hover { background: var(--paper) }\n.gs-dq { font-size: 10.5px; color: var(--mute) }\n.gs-dq b { color: #b42318; font-weight: 600 }\n.gs-ds { font-size: 11px; line-height: 1.45; color: var(--ink); overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical }\n.gs-open { display: none }\n.gs-pip { display: inline-block; width: 6px; height: 6px; margin-left: 4px; border-radius: 50%; background: #cf222e; vertical-align: 2px }\n.gs-list { display: flex; flex-direction: column; gap: 2px }\n.gs-mem { display: flex; align-items: center; gap: 5px; flex: 1; min-width: 0; padding: 5px 6px; border: 0; border-radius: 6px; background: none; color: var(--ink); text-align: left; cursor: pointer }\n.gs-mem .nm { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px }\n.gs-mem.human .nm { color: var(--human) }\n.gs-mem.busy .nm { color: var(--accent) }\n.gs-mem.gone .nm { color: var(--faint); font-style: italic }\n.gs-item:has(.gs-mem.gone) .gs-ago { opacity: .6 }\n.gs-cls { flex: none; color: var(--faint); font-size: 10.5px }\n.gs-row:has(.gs-mem.me), .gs-row:has(.gs-mem.me):hover { background: var(--mine) }\n.gs-item.out .gs-mem .nm, .gs-item.out .gs-mem.human .nm, .gs-item.out .gs-mem.busy .nm { color: var(--faint) }\n.gs-item.out .gs-ago, .gs-item.out .gs-role, .gs-item.out .gs-gear, .gs-item.out .smi { opacity: .6 }\n.gs-pov { flex: none; font-size: 11px; line-height: 1 }\n.gs-due { flex: none; display: inline-flex; align-items: center; gap: 3px; border: 0; border-radius: 999px; padding: 0 6px; background: #fdecec; color: #b42318; font-size: 10.5px; line-height: 17px; cursor: pointer }\n@media (max-width: 760px) { .gside { display: none } .gs-open { display: inline-flex; align-items: center } .gside.sheet:not([hidden]) { display: block; position: fixed; left: 0; right: 0; bottom: 0; width: auto; max-height: 72vh; z-index: 30; border-left: 0; border-top: 1px solid var(--line); border-radius: 14px 14px 0 0; box-shadow: 0 -10px 32px #0003; padding: 8px 12px calc(10px + env(safe-area-inset-bottom)) } .gside.sheet .gs-x { display: inline-block } .gside.sheet .gs-mem { padding: 10px 6px } .gside.sheet .gs-dt { padding: 5px 6px } .gside.sheet .gs-due { padding: 3px 10px } .gside.sheet .gs-ago { font-size: 11.5px } .gside.sheet .gs-row { gap: 8px } }\n.rv-older { display: block; margin: 8px auto; border: 1px solid var(--line); background: var(--card); border-radius: 999px; padding: 2px 12px; font-size: 12px; color: var(--mute); cursor: pointer }\n/* 一条消息: 头在气泡外 (谁 → 谁 · room · 时刻), 气泡只装正文。 */\n.rv-msg { display: flex; flex-direction: column; gap: 3px; margin: 10px 0; min-width: 0 }\n.rv-msg > .rv-mh { padding: 0 2px }\n.rv-bub { align-self: flex-start; max-width: min(88%, 720px); padding: 8px 13px; background: var(--them); border: 0; border-radius: 14px }\n.rv-msg.me .rv-bub { align-self: flex-end; background: var(--mine) }\n.rv-msg.k-system .rv-bub { background: var(--them-soft, var(--them)) }\n.rv-msg.me .rv-turn .bubbles > .say { align-self: flex-end }\n.rv-mh { display: flex; flex-wrap: wrap; gap: 3px 8px; align-items: center; font-size: 11.5px; color: var(--mute) }\n.rv-path { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 2px 5px; min-width: 0 }\n.rv-arr { color: var(--faint); white-space: nowrap }\n.rv-arr::before { content: '→' }\n.rv-via::before { content: '—' }\n.rv-via::after { content: '→' }\n.rv-msg.me > .rv-mh, .rv-msg.me .rv-spk > .rv-mh { flex-direction: row-reverse }\n.rv-msg.me .rv-path { flex-direction: row-reverse }\n.rv-msg.me .rv-arr::before { content: '←' }\n.rv-msg.me .rv-via::before { content: '←' }\n.rv-msg.me .rv-via::after { content: '—' }\n.rv-msg.me .rv-rawbtn { margin-left: 0 }\n.rv-au { font-weight: 600; color: var(--ink); cursor: pointer }\n.rv-au:hover { text-decoration: underline dotted var(--faint); text-underline-offset: 3px }\n.rv-au.human { color: var(--human) }\n.rv-au.daemon { color: var(--corps) }\n.rv-tag { color: var(--accent); cursor: pointer }\n.rv-roomtag { color: var(--chat); cursor: pointer; font-size: 11px; margin: 0 1px }\n.rv-roomtag:hover { text-decoration: underline dotted; text-underline-offset: 3px }\n.rv-mh time { color: var(--faint) }\n.rv-open { border: 1px solid var(--line); background: transparent; border-radius: 6px; padding: 0 6px; font-size: 11px; color: var(--faint); cursor: pointer }\n.rv-open:hover { color: var(--accent); border-color: var(--accent) }\n.rv-quote { margin: 0 0 6px; display: flex; flex-wrap: wrap; align-items: flex-start; gap: 4px; min-width: 0 }\n.rv-quote .rq-it { flex: 1; min-width: 0; max-width: 100%; box-sizing: border-box; overflow: hidden; display: flex; flex-direction: column; gap: 1px; text-align: left; border: 0; border-radius: 8px; padding: 4px 8px; background: #0000000a; font: inherit; cursor: pointer; color: inherit }\n.rv-quote .rq-it:hover { background: #00000012 }\n.rv-quote .rq-who { min-width: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11.5px; font-weight: 600; color: var(--accent) }\n.rv-quote .rq-who.human { color: var(--human) }\n.rv-quote .rq-tx { display: block; min-width: 0; max-width: 100%; font-size: 12px; line-height: 1.45; color: var(--mute); overflow: hidden; text-overflow: ellipsis; white-space: nowrap }\n.rv-quote .rq-gone { font-style: italic; color: var(--faint); cursor: default }\n.rv-quote .rq-more { flex: none; align-self: center; border: 0; border-radius: 999px; padding: 0 7px; font-size: 11px; line-height: 18px; background: #0000000a; color: var(--mute); cursor: pointer }\n.rv-quote .rq-more.on { color: var(--accent); background: var(--mine) }\n.rv-quote .rq-rest { flex-basis: 100%; display: flex; flex-direction: column; gap: 4px }\n.rv-quote .rq-rest[hidden] { display: none }\n.rv-open { display: inline-flex; align-items: center; gap: 4px }\n.rv-och { width: 0; height: 0; border-left: 4px solid currentColor; border-top: 3.5px solid transparent; border-bottom: 3.5px solid transparent; transition: transform .12s }\n.rv-open.on { background: var(--mine); color: var(--accent); border-color: var(--accent); font-weight: 600 }\n.rv-open.on .rv-och { transform: rotate(90deg) }\n.rv-tx { font-size: 14px; line-height: 1.65; overflow-wrap: anywhere; color: #1f2328 }\n.rv-tx > :first-child { margin-top: 0 }\n.rv-tx > :last-child { margin-bottom: 0 }\n.rv-tx p { margin: .6em 0 }\n.rv-tx h1, .rv-tx h2, .rv-tx h3, .rv-tx h4 { margin: 1em 0 .4em; font-weight: 600; line-height: 1.35 }\n.rv-tx h1 { font-size: 1.4em }\n.rv-tx h2 { font-size: 1.2em }\n.rv-tx h3 { font-size: 1.05em }\n.rv-tx h4 { font-size: 1em }\n.rv-tx ul, .rv-tx ol { margin: .6em 0; padding-left: 1.6em }\n.rv-tx li { margin: .2em 0 }\n.rv-tx li > p { margin: .2em 0 }\n.rv-tx code { background: #0000000d; border-radius: 4px; padding: 1px 5px; font-size: .9em; font-family: ui-monospace, Menlo, monospace }\n.rv-tx pre { background: #ffffffb3; border-radius: 8px; padding: 8px 10px; margin: .6em 0; overflow: auto; font-size: 12.5px; line-height: 1.5 }\n.rv-tx pre code { background: transparent; padding: 0; font-size: inherit }\n.rv-tx blockquote { margin: .6em 0; padding: .1em 1em; border-left: 3px solid #0000001f; color: #656d76 }\n.rv-tx table { border-collapse: collapse; margin: .7em 0; display: block; overflow: auto; max-width: 100% }\n.rv-tx th, .rv-tx td { border: 1px solid #0000001a; padding: 5px 10px }\n.rv-tx th { background: #0000000a; font-weight: 600 }\n.rv-tx hr { border: 0; border-top: 1px solid #0000001a; margin: .9em 0 }\n.rv-tx a { color: #0969da; text-decoration: none }\n.rv-tx a:hover { text-decoration: underline }\n.rv-empty { color: var(--faint); font-size: 12px; margin: 0 }\n.rv-box { margin-top: 4px; padding: 8px 10px; border: 1px dashed var(--line); border-radius: 10px; background: var(--card) }\n.rv-box[hidden] { display: none }\n.rv-turn { margin: 0; padding: 0; border: 0; background: none }\n.rv-turn .turn-group { margin: 0 }\n.rv-mark { margin: 10px 12px; display: flex; justify-content: center }\n.rv-box .turn-group { margin: 0 }\n.rv-none { padding: 14px; color: var(--faint); font-size: 12.5px }\n.rv-note { margin: 8px 12px; padding: 7px 10px; border-radius: 8px; background: #fdf1e3; color: #9a5b10; font-size: 12px }\n.rv-charter { margin: 12px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 10px; background: var(--card); font-size: 12px }\n.rv-charter h4 { margin: 6px 0 2px; font-size: 11.5px; color: var(--faint); font-weight: 600 }\n.rv-charter h5 { margin: 8px 0 2px; font-size: 11.5px; color: var(--faint) }\n.rv-charter pre { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 11.5px; color: var(--mute) }\n/* 一轮写进账本的气泡: 过程框下面, 靠自己那一侧; 多颗时各带一行小头 (去处 / 定论)。 */\n.rv-spk { display: flex; flex-direction: column; gap: 2px; margin-top: 4px; min-width: 0 }\n.rv-msg.me .rv-spk { align-items: flex-end }\n.rv-smh { font-size: 11px }\n.rv-smh time { margin-left: 6px }\n.rv-files { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px }\n/* reminder 标签收在气泡底: 默认只露种类, 点开看原文。 */\n.rv-bub .rems { padding: 4px 0 0 }\n.rv-bub .rem-raw { max-height: 360px; overflow: auto }\n.rv-mh .mstat { display: inline-flex; gap: 6px; align-items: center; color: var(--faint) }\n.ho-who[data-node], .ho-line[data-node] { cursor: pointer }\n/* 标题行: room 名 × 👁 role 名 —— ×「取消选择 room」夹在两者之间, 消除的是前者。× 触控区 32px (窄屏不挤标题: 标题先让位 min-width:0), 字形 14px, 与返回键 chevron 同一套线描。 */\n.rv-trow { display: flex; align-items: center; gap: 2px; min-width: 0 }\n.rv-trow .rv-ttl { min-width: 0; flex: 0 1 auto }\n.rv-pov-tag { flex: 0 1 auto; min-width: 4.2em; max-width: 45%; margin-left: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; font-weight: 400; color: var(--faint) }\n.rv-clr { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px; margin: -5px 0; padding: 0; border: 0; border-radius: 8px; background: none; color: var(--mute); cursor: pointer }\n.rv-clr:hover, .rv-clr:focus-visible { color: var(--ink); background: var(--paper) }\n.rv-clr svg { display: block }\n.rv-sys { display: flex; flex-wrap: wrap; justify-content: center; align-items: baseline; gap: 0 8px; margin: 8px 12px; padding: 0 4px; min-width: 0; color: var(--faint); font-size: 11.5px; line-height: 1.6; text-align: center; overflow-wrap: anywhere }\n.rv-sys time { flex: none; font-size: 10.5px; opacity: .8 }\n.rv-sys.remove > span { color: var(--mute) }";
  var injectStyle = function () {
    if (document.getElementById('rv-style')) return;
    var s = document.createElement('style');
    s.id = 'rv-style';
    s.textContent = CSS;
    document.head.appendChild(s);
  };
  injectStyle();
  boot();
})();
