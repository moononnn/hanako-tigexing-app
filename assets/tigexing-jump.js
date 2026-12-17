/*
 * 提个醒 · 通知跳会话的宿主侧接收器（本机补丁，不属于 Hana 官方）
 *
 * 为什么要有它：点通知 → tigexing:// 协议 → open-bridge.ps1 写 runtime/pending-open.json。
 * 原来靠「提个醒」设置页里的脚本轮询待办再调 hana.sessions.focus，可设置页一切走就被宿主卸载，
 * 人不在那页就没人接。宿主主窗口是一直在的：根组件用 gs(window, vs()) 登记了一个会话导航器，
 * 本补丁把那句改成同时挂到 window.__hanaSessionNavigator（见 assets/main-cSDbXvdY.js），
 * 这里轮询「提个醒」的 /api/pending-open，拿到待办就调导航器切过去。
 *
 * 依赖（宿主补丁）：
 *   - assets/main-cSDbXvdY.js: gs(window,vs()) → (window.__hanaSessionNavigator=vs(),gs(window,window.__hanaSessionNavigator))
 *   - index.html: <script src="modules/tigexing-jump.js"></script>
 * 备份：同目录下 *.bak-tigexing-1.6.60-beta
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
          callFocus(p).then(function () { log('reassert-ok', p.sessionId); })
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
        guardFocus(p);
      }).catch(function (e) {
        log('focus-failed', (e && (e.code || e.message)) || String(e));
      });
    } catch (e) {
      log('focus-threw', e && e.message || String(e));
    }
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
          var sid = d && d.sessionId;
          if (!sid || !ts || ts <= lastTs) return;
          if (lastTs === 0 && ts < bootAt - 30000) { lastTs = ts; return; }
          lastTs = ts;
          focusSession(d);
        });
    }).catch(function (e) {
      if (!poll._warned) { poll._warned = true; log('poll-failed', e && e.message || e); }
      auth = null; // port/token 可能换了，下次重新取
    }).then(function () { busy = false; });
  }

  setInterval(poll, 1000);
  setTimeout(poll, 1500);
})();
