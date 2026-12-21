/* theme-follow.js — 把 Hana 当前主题的 CSS 变量接进这个 App 的页面。
 *
 * 宿主给 App 页面（设置页 / 功能面板）的地址带上 hana-css（当前主题样式表）
 * 和 hana-theme-appearance（light / dark）；主题一换还会发 hana.theme.changed。
 * 这里只取主题表里 :root 的 CSS 变量（--bg / --bg-card / --accent / --text …），
 * 不搬主题表里的 body、.sidebar 这类宿主结构样式，免得花样主题盖掉本页自己的排版。
 * 拿不到（单独打开、老宿主不给参数）就什么都不做，页面退回自己写好的默认配色。
 */
(function () {
  'use strict';
  var root = document.documentElement;
  var styleEl = null;
  var loadedUrl = '';

  function hostOrigin() {
    try {
      var explicit = new URLSearchParams(location.search).get('hana-host-origin');
      if (explicit) return explicit;
    } catch (e) {}
    try { return new URL(document.referrer).origin; } catch (e) { return '*'; }
  }

  function applyAppearance(mode) {
    if (mode !== 'light' && mode !== 'dark') return;
    if (root.getAttribute('data-appearance') !== mode) root.setAttribute('data-appearance', mode);
  }

  /* 用浏览器自己的 CSS 解析器把主题表里的 :root 变量拣出来，省得手写字符串解析
     （主题表里有带分号的 data URL）。只认整条选择器全是 :root / html 的规则。 */
  function readRootVars(cssText) {
    var scratch = document.createElement('style');
    scratch.media = 'not all';
    scratch.textContent = cssText;
    document.head.appendChild(scratch);
    var vars = [];
    try {
      var rules = scratch.sheet ? scratch.sheet.cssRules : [];
      for (var i = 0; i < rules.length; i++) {
        var rule = rules[i];
        if (!rule.selectorText || !rule.style) continue;
        var selectors = rule.selectorText.split(',');
        var isRoot = false;
        for (var j = 0; j < selectors.length; j++) {
          var sel = selectors[j].trim();
          if (sel === ':root' || sel === 'html') { isRoot = true; break; }
        }
        if (!isRoot) continue;
        for (var k = 0; k < rule.style.length; k++) {
          var name = rule.style.item(k);
          if (name.indexOf('--') !== 0) continue;
          vars.push([name, rule.style.getPropertyValue(name)]);
        }
      }
    } catch (e) {
      vars = [];
    }
    scratch.remove();
    return vars;
  }

  function applyCss(cssText) {
    var vars = readRootVars(cssText);
    if (!vars.length) return;
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.setAttribute('data-hana-theme-vars', '');
      document.head.appendChild(styleEl);
    }
    var body = '';
    for (var i = 0; i < vars.length; i++) body += vars[i][0] + ':' + vars[i][1] + ';';
    styleEl.textContent = ':root{' + body + '}';
  }

  function fetchCss(url) {
    if (!url || url === loadedUrl) return;
    loadedUrl = url;
    fetch(url, { credentials: 'same-origin' })
      .then(function (response) {
        if (!response.ok) throw new Error('theme css ' + response.status);
        return response.text();
      })
      .then(function (text) {
        if (loadedUrl === url) applyCss(text);
      })
      .catch(function () {
        if (loadedUrl === url) loadedUrl = '';
      });
  }

  var params = null;
  try { params = new URLSearchParams(location.search); } catch (e) {}
  if (params) {
    applyAppearance(params.get('hana-theme-appearance'));
    fetchCss(params.get('hana-css') || '');
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window.parent) return;
    var origin = hostOrigin();
    if (origin !== '*' && event.origin !== origin) return;
    var data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.kind && data.kind !== 'event') return;
    if (data.type !== 'hana.theme.changed') return;
    var payload = data.payload || {};
    if (payload.appearance) applyAppearance(payload.appearance);
    var url = typeof payload.cssUrl === 'string' && payload.cssUrl ? payload.cssUrl : '';
    if (!url && payload.palettes && payload.appearance && payload.palettes[payload.appearance]) {
      url = payload.palettes[payload.appearance].cssUrl || '';
    }
    if (url) fetchCss(url);
  });
})();
