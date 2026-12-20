/*
 * 提个醒 · 通知跳转的宿主侧接收器（本机补丁，不属于 Hana 官方）
 *
 * 为什么要有它：点通知 → tigexing:// 协议 → open-bridge.ps1 写 runtime/pending-open.json。
 * 原来靠「提个醒」设置页里的脚本轮询待办再调 hana.sessions.focus，可设置页一切走就被宿主卸载，
 * 人不在那页就没人接。宿主主窗口是一直在的：根组件用 gs(window, vs()) 登记了一个会话导航器，
 * 本补丁把那句改成同时挂到 window.__hanaSessionNavigator（见 assets/main-cSDbXvdY.js），
 * 这里轮询「提个醒」的 /api/pending-open，拿到待办就调导航器切过去。
 *
 * 三类去处：
 *   session    查 window.__hanaSessionNavigator.focus（原有链路），focus 后再把页面切到
 *              这条会话所在的页：Code 会话切 page-code，其余 page-chat。宿主原生的 focus
 *              总是切 page-chat，而且补丁把它的切页关掉了（skipTab），人停在闲聊页 / 自动化页时
 *              光切会话他们看不见；只切到该去的那一页，人在 Code 页点 Code 通知就不会被拉走。
 *   casual     闲聊页 page-casual:<agentId>，调宿主 store 的 activateChalkboardCasualPage
 *   automation 自动化页 page-home:automation（带 jobId 时选中那条任务），调
 *              activateChalkboardHomeManagerPage / setAutomationSelectedJobId
 * 后两类要读宿主 store：store 没挂在 window 上，安装脚本会在导航器工厂里补一句
 * window.__hanaStore=<store hook>（见 assets/install-jump-patch.ps1）。
 *
 * 依赖（宿主补丁）：
 *   - assets/main-cSDbXvdY.js: gs(window,vs()) → (window.__hanaSessionNavigator=vs(),gs(window,window.__hanaSessionNavigator))
 *   - assets/MediaPlaybackControls-*.js: 导航器工厂开头加 window.__hanaStore=<store>;
 *   - index.html: <script src="modules/tigexing-jump.js"></script>
 * 备份：同目录下 *.bak-tigexing*
 */
(function () {
  if (window.__tigexingJumpInstalled) return;
  window.__tigexingJumpInstalled = true;
  // 常驻：只要装着本补丁，focus 就不切页面。"提个醒"设置页旧轮询也走同一个出口，
  // 临时开只有在宿主脚本调的时候生效，会跟它打架，把人带去聊天页（10:39 实机）。
  window.__tigexingSkipTab = true;
  var bootAt = Date.now();
  var lastTs = 0;
  var busy = false;
  var auth = null;
  var pollOkLogged = false;

  function bridge() { return window.hana || window.platform || null; }

  function refreshAuth() {
    var b = bridge();
    if (!b || typeof b.getServerPort !== 'function' || typeof b.getServerToken !== 'function') return Promise.resolve(null);
    return Promise.resolve().then(function () {
      return Promise.all([b.getServerPort(), b.getServerToken()]);
    }).then(function (v) {
      var origin;
      if (typeof v[0] === 'string' && /^https?:\/\//.test(v[0])) {
        var u = new URL(v[0]);
        if (!/^(127\.0\.0\.1|localhost|\[::1\])$/.test(u.hostname)) return null;
        origin = u.origin;
      } else {
        var port = Number(v[0]);
        if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
        origin = 'http://127.0.0.1:' + port;
      }
      if (typeof v[1] !== 'string' || !v[1]) return null;
      auth = { origin: origin, headers: { Authorization: 'Bearer ' + v[1] } };
      return auth;
    }).catch(function () { return null; });
  }

  function ensureAuth() {
    if (auth) return Promise.resolve(auth);
    return refreshAuth();
  }

  function log(stage, detail) {
    try {
      ensureAuth().then(function (a) {
        if (!a) return;
        var headers = Object.assign({ 'Content-Type': 'application/json' }, a.headers);
        return fetch(a.origin + '/api/apps/tigexing-app/routes/api/jump-log', {
          method: 'POST', headers: headers,
          body: JSON.stringify({ stage: 'host-' + stage, detail: String(detail || '').slice(0, 300) })
        });
      }).catch(function () {});
    } catch (e) { /* 诊断不能影响主流程 */ }
  }

  function callFocus(p) {
    var nav = window.__hanaSessionNavigator;
    if (!nav || typeof nav.focus !== 'function') return Promise.reject(new Error('no session navigator'));
    // 宿主原生 focus 成功后会顺手把页面切到「聊天页」（setCurrentTab("chat") / setChalkboardActivePage）。
    // 人在 Code 页时那就是「刚跳回又马上跑去聊天页」。补丁过的 focus 靠 window.__tigexingSkipTab 跳过切页，
    // 那个开关在脚本启动时就常驻设好了（见文件开头），只切会话、不切页面。
    return Promise.resolve(nav.focus({
      sessionId: p.sessionId,
      sessionPath: p.sessionPath || undefined,
      agentId: p.agentId || undefined
    }, function () { return true; }));
  }

  // 抬窗口会让 Hana 自己的"窗口焦点上报"（pane lease reporter）把旧的 draft 绑定也报一次，
  // 把刚跳好的会话又顶掉（10:22:46 的 focus_timing draft:true 就是它）。
  // 所以跳完之后的几秒里看一眼：还在目标会话就不动，被顶走了就再拉回来。
  function guardFocus(p) {
    [900, 1800, 3200, 5200].forEach(function (ms) {
      setTimeout(function () {
        try {
          var nav = window.__hanaSessionNavigator;
          if (!nav || typeof nav.getActive !== 'function') return;
          var cur = null;
          try { cur = nav.getActive(); } catch (e) { cur = null; }
          if (cur && cur.sessionId === p.sessionId) return;
          log('reassert', p.sessionId + ' was=' + (cur && cur.sessionId));
          callFocus(p).then(function () { ensureSessionPage(p); log('reassert-ok', p.sessionId); })
            .catch(function (e) { log('reassert-failed', (e && (e.code || e.message)) || String(e)); });
        } catch (e) { /* 守卫失败不影响主流程 */ }
      }, ms);
    });
  }

  function focusSession(p) {
    var nav = window.__hanaSessionNavigator;
    if (!nav || typeof nav.focus !== 'function') { log('no-nav', ''); return; }
    log('focus-call', String(p.sessionId || '') + ' path=' + (p.sessionPath ? 'yes' : 'no'));
    try {
      callFocus(p).then(function (r) {
        log('focus-ok', JSON.stringify(r || {}).slice(0, 200));
        ensureSessionPage(p);
        guardFocus(p);
      }).catch(function (e) {
        log('focus-failed', (e && (e.code || e.message)) || String(e));
      });
    } catch (e) {
      log('focus-threw', e && e.message || String(e));
    }
  }

  // ── 会话跳完把页面切到位 ──
  // 宿主自己的 focus 只在 uiSurfaceMode 那行里 setChalkboardActivePage("page-chat")（被 skipTab 关掉了），
  // 所以停在闲聊页 / 自动化页 / 其他页时点了通知只换会话、不换页，肉眼看着像没反应。
  // 这里按宿主自己的判法找页面：先看 committedFocus 绑的是哪个 pane，再用 session 的 namespace 兜底。
  function normPath(value) {
    return String(value || '').replace(/\\/g, '/').toLowerCase();
  }

  function targetPageForSession(st, p) {
    var cf = st && st.committedFocus;
    var b = cf && cf.binding;
    if (b && b.kind === 'session') {
      var hit = (p.sessionId && b.sessionId === p.sessionId)
        || (p.sessionPath && b.sessionPath && normPath(b.sessionPath) === normPath(p.sessionPath));
      if (hit) {
        if (cf.paneId === 'page:code') return 'page-code';
        if (cf.paneId === 'page:chat') return 'page-chat';
      }
    }
    var list = (st && st.sessions) || [];
    for (var i = 0; i < list.length; i++) {
      var s = list[i];
      if (!s) continue;
      var same = (p.sessionId && s.sessionId === p.sessionId)
        || (p.sessionPath && s.path && normPath(s.path) === normPath(p.sessionPath));
      if (same && s.namespace === 'code') return 'page-code';
    }
    return 'page-chat';
  }

  function ensureSessionPage(p) {
    var st = storeState();
    if (!st || typeof st.setChalkboardActivePage !== 'function') return;
    try {
      var target = targetPageForSession(st, p);
      if (st.chalkboardActivePageId !== target) {
        // 那一页记得的上次会话也改成这条：切页时宿主会按它去恢复会话，不改就可能落到别条上。
        if (p.sessionId && typeof st.hydratePageSessionMemory === 'function') {
          st.hydratePageSessionMemory(target === 'page-code' ? 'code' : 'chat', p.sessionId);
        }
        st.setChalkboardActivePage(target);
        log('page-switch', target + ' ' + String(p.sessionId || ''));
      }
    } catch (e) {
      log('page-switch-failed', (e && (e.code || e.message)) || String(e));
    }
  }

  // ── 闲聊页 / 自动化页 ──
  // 这两处不是「会话」，导航器管不到，只能读宿主 store 调它自己的页面动作。
  function storeState() {
    try {
      var hook = window.__hanaStore;
      if (hook && typeof hook.getState === 'function') return hook.getState();
    } catch (e) { /* 读不到就当没有 */ }
    return null;
  }

  function focusCasual(p) {
    var st = storeState();
    if (!st) { log('no-store', 'casual ' + (p.agentId || '')); return; }
    try {
      if (st.uiSurfaceMode === 'infinity') {
        if (typeof st.activateChalkboardCasualPage !== 'function') { log('no-casual-api', ''); return; }
        st.activateChalkboardCasualPage(p.agentId);
      } else if (typeof st.setCasualPanelAgentId === 'function') {
        // 经典界面的闲聊面板挂在 chat 页上
        st.setCasualPanelAgentId(p.agentId);
        if (typeof st.setCurrentTab === 'function') st.setCurrentTab('chat');
      } else {
        log('no-casual-api', '');
        return;
      }
      log('casual-ok', p.agentId);
    } catch (e) {
      log('casual-failed', (e && (e.code || e.message)) || String(e));
    }
  }

  function focusAutomation(p) {
    var st = storeState();
    if (!st) { log('no-store', 'automation ' + (p.jobId || '')); return; }
    try {
      // 自动化页按「助手」筛选任务；筛的是别人时这条任务会被筛掉，先把筛选切到任务的助手。
      if (p.agentId && st.panelAgentId && st.panelAgentId !== p.agentId && typeof st.setPanelAgentId === 'function') {
        st.setPanelAgentId(p.agentId);
      }
      if (p.jobId && typeof st.setAutomationSelectedJobId === 'function') st.setAutomationSelectedJobId(p.jobId);
      if (typeof st.activateChalkboardHomeManagerPage !== 'function') { log('no-automation-api', ''); return; }
      // toggleIfActive:false —— 已经停在自动化页时别把人切走（宿主默认是再点一下退出）
      st.activateChalkboardHomeManagerPage('automation', { toggleIfActive: false });
      log('automation-ok', String(p.jobId || '') + ' agent=' + String(p.agentId || ''));
    } catch (e) {
      log('automation-failed', (e && (e.code || e.message)) || String(e));
    }
  }

  function dispatchPending(d, kind) {
    if (kind === 'casual') { focusCasual(d); return; }
    if (kind === 'automation') { focusAutomation(d); return; }
    focusSession(d);
  }

  function poll() {
    if (busy) return;
    busy = true;
    ensureAuth().then(function (a) {
      if (!a) return;
      return fetch(a.origin + '/api/apps/tigexing-app/routes/api/pending-open', { headers: a.headers })
        .then(function (r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.json();
        })
        .then(function (d) {
          if (!pollOkLogged) { pollOkLogged = true; log('poll-ok', 'route reachable'); }
          var ts = Number(d && d.ts) || 0;
          if (!ts || ts <= lastTs) return;
          if (lastTs === 0 && ts < bootAt - 30000) { lastTs = ts; return; }
          var kind = String((d && d.kind) || '').toLowerCase();
          if (!kind && d && d.sessionId) kind = 'session';
          if (kind === 'session' && !(d && d.sessionId)) return;
          if (kind === 'casual' && !(d && d.agentId)) return;
          if (kind !== 'session' && kind !== 'casual' && kind !== 'automation') { log('unknown-kind', kind); return; }
          lastTs = ts;
          dispatchPending(d, kind);
        });
    }).catch(function (e) {
      if (!poll._warned) { poll._warned = true; log('poll-failed', e && e.message || e); }
      auth = null; // port/token 可能换了，下次重新取
    }).then(function () { busy = false; });
  }

  setInterval(poll, 1000);
  setTimeout(poll, 1500);
})();
