// corps 介绍页脚本: 顶栏 / 进场 / 复制命令 / 「它怎么工作」演示。无依赖、无网络请求。
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;

  // ── 顶栏: 滚动后出现分隔线 ──
  const top = $("#top");
  const onScroll = () => top.classList.toggle("stuck", scrollY > 8);
  addEventListener("scroll", onScroll, { passive: true }); onScroll();

  // ── 进场: 进入视口时淡入 (reduce 时直接可见) ──
  const rvs = $$(".rv");
  if (reduce || !("IntersectionObserver" in window)) rvs.forEach((e) => e.classList.add("in"));
  else {
    const io = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); } }), { threshold: 0.12, rootMargin: "0px 0px -6% 0px" });
    rvs.forEach((e) => io.observe(e));
  }

  // ── 复制命令: 失败就选中文字, 让人手动复制 ──
  const bindCopy = (btn, code) => btn.addEventListener("click", async () => {
    const status = $("#copy-status");
    try {
      if (!navigator.clipboard?.writeText) throw 0;
      await navigator.clipboard.writeText(code.textContent.trim());
      btn.textContent = "已复制"; btn.classList.add("ok"); if (status) status.textContent = "已复制命令。";
    } catch {
      const r = document.createRange(); r.selectNodeContents(code);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      btn.textContent = "请手动复制"; if (status) status.textContent = "未能自动复制，已选中命令。";
    }
    setTimeout(() => { btn.textContent = "复制"; btn.classList.remove("ok"); }, 1600);
  });
  [["#copy", "#cmd"], ["#copy2", "#cmd2"]].forEach(([b, c]) => $(b) && bindCopy($(b), $(c)));

  // ── 演示 ──
  const demo = $("#demo");
  if (!demo) return;
  const msgs = $("#msgs"), chat = $("#chat"), ledger = $("#ledger"), sum = $("#sum"), pp = $("#pp");
  const stepBtns = $$(".step", demo);
  const edges = { hs: $("#e-hs"), sf: $("#e-sf"), st: $("#e-st") };
  const nodes = { h: $("#n-h"), s: $("#n-s"), f: $("#n-f"), t: $("#n-t") };
  let token = 0, paused = false;

  // 可暂停、可取消的等待: 重播 / 跳步时 token 自增, 旧时间线醒来发现不是自己就退出。
  const wait = async (ms, t) => {
    for (let n = 0; n < ms; ) {
      if (t !== token) return false;
      await new Promise((r) => setTimeout(r, 40));
      if (!paused) n += 40;
    }
    return t === token;
  };

  const AV = { me: ["me", "你"], st: ["st", "A"], fix: ["fix", "F"], test: ["test", "T"] };
  const NAME = { st: "Ada", fix: "fix", test: "test" };
  const push = (el) => { msgs.appendChild(el); chat.scrollTop = chat.scrollHeight; return el; };
  const msg = (who, html) => {
    const el = document.createElement("div");
    el.className = "m" + (who === "me" ? " me" : "");
    const [c, l] = AV[who];
    el.innerHTML = `<div class="av ${c}">${l}</div><div class="bubble">${who === "me" ? "" : `<div class="who">${NAME[who]} <span class="bot">机器人</span></div>`}${html}</div>`;
    return push(el);
  };
  // 先出「正在输入」再换成正文; instant (跳步重建状态) 时直接出正文。
  const say = async (who, html, t, instant, typingMs = 1100) => {
    if (!instant) {
      const ty = msg(who, '<span class="typing"><i></i><i></i><i></i></span>');
      const ok = await wait(typingMs, t);
      ty.remove(); if (!ok) return false;
    }
    msg(who, html); return true;
  };
  const light = (es, ns) => {
    Object.values(edges).forEach((e) => e.classList.remove("on"));
    Object.values(nodes).forEach((n) => n.classList.remove("on"));
    es.forEach((k) => edges[k].classList.add("on")); ns.forEach((k) => nodes[k].classList.add("on"));
  };
  const S = { open: ["", "待交代"], wait: ["wait", "等前置"], done: ["done", "已交代 ✓"] };
  const duty = (id, to, text, st) => {
    $(".empty", ledger)?.remove();
    const el = document.createElement("div");
    el.id = "d-" + id; el.className = "duty " + S[st][0];
    el.innerHTML = `<b>Ada → ${to}</b><span class="t">${text}</span><span class="s">${S[st][1]}</span>`;
    ledger.appendChild(el);
  };
  const setDuty = (id, st) => { const el = $("#d-" + id); el.className = "duty " + S[st][0]; $(".s", el).textContent = S[st][1]; };
  let card = null;
  const showCard = () => {
    card = document.createElement("div"); card.className = "m";
    card.innerHTML = '<div class="av fix">F</div><div class="acard"><h4>⚠️ 危险操作 · 需要确认</h4><div class="src">🫡 .fix 想要执行</div><pre>git push --force origin fix/export</pre><div class="btns"><span>❌ 拒绝</span><span class="ok">✅ 确认执行</span></div></div>';
    push(card);
  };
  const resolveCard = (hit) => {
    if (hit) $(".ok", card).classList.add("hit");
    return () => { $(".acard", card).classList.add("done"); $("h4", card).textContent = "✅ 已由你确认执行"; };
  };

  const A = (c) => `<span class="at">${c}</span>`;
  // 时间线: s = 所属步骤; wait = 事件前的停顿; run(t, instant) 返回 false 表示被取消。
  const EV = [
    { s: 0, wait: 700, run: async () => { msg("me", `${A("@corps")} 订单页的「导出」按钮点了没反应，帮我修掉，再补个测试。`); light(["hs"], ["h", "s"]); return true; } },
    { s: 1, wait: 900, run: async (t, i) => { light(["hs"], ["s"]); if (!await say("st", `🫡 收到。我派 ${A(".fix")} 去查原因，${A(".test")} 等它修完再补用例，不用你盯着。`, t, i)) return false; light(["sf", "st"], ["s", "f", "t"]); duty("f", ".fix", "查「导出」无响应并修掉", "open"); return true; } },
    { s: 1, wait: 600, run: async () => { duty("t", ".test", "补用例（等 .fix 交代后开工）", "wait"); return true; } },
    { s: 2, wait: 1300, run: async (t, i) => { light(["sf"], ["f"]); return say("fix", "找到了：<code>export.ts</code> 里漏了一个 <code>await</code>，已改。分支要强推清理历史。", t, i, 1400); } },
    { s: 2, wait: 900, run: async (t, i) => { light([], ["f", "h"]); showCard(); return true; } },
    { s: 2, wait: 2100, run: async (t, i) => { const done = resolveCard(!i); if (!i) { if (!await wait(550, t)) return false; } done(); return true; } },
    { s: 3, wait: 900, run: async (t, i) => { light(["sf"], ["f"]); if (!await say("fix", "已修复并推送，commit <code>a1b2c3d</code>。", t, i)) return false; setDuty("f", "done"); setDuty("t", "open"); light(["st"], ["s", "t"]); return true; } },
    { s: 3, wait: 1200, run: async (t, i) => { light(["st"], ["t"]); if (!await say("test", "补了 2 个用例，全绿。", t, i, 1300)) return false; setDuty("t", "done"); return true; } },
    { s: 4, wait: 1000, run: async (t, i) => { light(["hs"], ["s"]); if (!await say("st", "🫡 两件都交代了：修复 <code>a1b2c3d</code>，用例已补。每一步怎么做的，在各自的页面里。", t, i)) return false; light(["hs"], ["h", "s"]); sum.textContent = "✓ 账本清零：派出去的活，都有交代。"; return true; } },
  ];
  // 每步展示时长 (给进度条): 事件停顿 + 打字停留 (几个事件内含打字)
  const DUR = EV.reduce((a, e) => { a[e.s] = (a[e.s] || 0) + e.wait + (e.run.toString().includes("say(") ? 1100 : 0); return a; }, []);

  const reset = () => { msgs.innerHTML = ""; ledger.innerHTML = '<div class="empty">还没有人欠着什么。</div>'; sum.textContent = ""; light([], []); card = null; };
  const mark = (k, done) => stepBtns.forEach((b, i) => {
    b.classList.toggle("on", !done && i === k); b.classList.toggle("past", done || i < k);
    b.setAttribute("aria-current", !done && i === k ? "step" : "false");
    if (i === k) {
      b.style.setProperty("--dur", (DUR[k] || 3000) + "ms");
      // 窄屏步骤条是横向滚动的: 只滚它自己, 不带动整页。
      const bar = b.parentElement; bar.scrollTo({ left: b.offsetLeft - (bar.clientWidth - b.offsetWidth) / 2, behavior: reduce ? "auto" : "smooth" });
    }
  });

  // 从第 k 步开始播: 先把之前的步骤瞬间重建出来, 再按时间线演下去。
  const play = async (k = 0) => {
    const t = ++token; paused = false; pp.textContent = "⏸ 暂停"; demo.style.setProperty("--play", "running");
    reset();
    for (const e of EV.filter((e) => e.s < k)) await e.run(t, true);
    for (const e of EV.filter((e) => e.s >= k)) {
      mark(e.s, false);
      if (!await wait(e.wait, t)) return;
      if (!await e.run(t, false)) return;
    }
    if (t === token) mark(EV.at(-1).s, true);
  };
  // reduce: 不播放, 只把状态摆到某一步结束时。
  const showThrough = async (k) => { const t = ++token; reset(); for (const e of EV.filter((e) => e.s <= k)) await e.run(t, true); mark(k, k === 4); };

  stepBtns.forEach((b) => b.addEventListener("click", () => (reduce ? showThrough(+b.dataset.s) : play(+b.dataset.s))));
  $("#rp").addEventListener("click", () => (reduce ? showThrough(4) : play(0)));
  pp.addEventListener("click", () => {
    paused = !paused; pp.textContent = paused ? "▶ 继续" : "⏸ 暂停";
    demo.style.setProperty("--play", paused ? "paused" : "running");
  });

  if (reduce) { pp.hidden = true; showThrough(4); }
  else {
    // 滚到视口再开演, 否则用户看不到开头。
    new IntersectionObserver((es, ob) => { if (es.some((e) => e.isIntersecting)) { ob.disconnect(); play(0); } }, { threshold: 0.35 }).observe($(".stage", demo));
  }
})();
