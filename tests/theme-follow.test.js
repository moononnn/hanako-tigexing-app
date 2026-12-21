// ui/assets/theme-follow.js：把宿主主题表的 :root 变量接进 App 页面。
//
// 验证：初始 hana-css 拉得到就挂上变量、主题表里 body/.sidebar 这类结构规则不搬、
// 宿主发 hana.theme.changed 时按新 cssUrl 与 appearance 更新；
// 另外守住设置页与导航页都接了这份脚本、都改读宿主主题变量。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const SCRIPT = fs.readFileSync(new URL("../ui/assets/theme-follow.js", import.meta.url), "utf8");

function fakeRule(selectorText, decls) {
  const names = Object.keys(decls);
  return {
    selectorText,
    style: {
      length: names.length,
      item(i) { return names[i]; },
      getPropertyValue(n) { return decls[n]; },
    },
  };
}

function runPage(search, cssByUrl) {
  const attrs = {};
  const appended = [];
  const listeners = [];
  const doc = {
    documentElement: {
      getAttribute(k) { return attrs[k] || null; },
      setAttribute(k, v) { attrs[k] = v; },
    },
    referrer: "http://127.0.0.1:21000/",
    head: {
      appendChild(el) { appended.push(el); return el; },
    },
    querySelector() { return null; },
    createElement(tag) {
      return {
        tagName: tag.toUpperCase(),
        media: "",
        _text: "",
        attrs: {},
        setAttribute(k, v) { this.attrs[k] = v; },
        set textContent(v) { this._text = v; },
        get textContent() { return this._text; },
        get sheet() {
          // 第一个 style 是读完即删的临时解析器；里面塞模拟主题表的两条规则
          if (appended[appended.length - 1] !== this) return null;
          const rules = [];
          const bg = (this._text.match(/--bg:\s*([^;}]+)/) || [])[1] || "#F8F4ED";
          if (this._text.includes(":root")) rules.push(fakeRule(":root", { "--bg": bg.trim(), "--bg-card": "#FCFAF5", "--accent": "#537D96", "--text": "#3B3D3F", "--border": "rgba(0,0,0,.18)", "--on-accent": "#fff" }));
          if (this._text.includes("body")) rules.push(fakeRule(":root body", { "background-color": "transparent !important", "--not-root": "#000" }));
          return { cssRules: rules };
        },
        remove() { const i = appended.indexOf(this); if (i >= 0) appended.splice(i, 1); },
      };
    },
  };
  const fetched = [];
  const win = {
    location: { search, origin: "http://127.0.0.1:21000" },
    document: doc,
    URLSearchParams,
    fetch(url) {
      fetched.push(url);
      return Promise.resolve({ ok: true, text: () => Promise.resolve(cssByUrl[url] || "") });
    },
    addEventListener(type, cb) { if (type === "message") listeners.push(cb); },
  };
  win.parent = win;
  win.window = win;
  vm.runInNewContext(SCRIPT, { window: win, document: doc, location: win.location, URLSearchParams, fetch: win.fetch });
  return { attrs, appended, listeners, fetched, win };
}

async function settle() {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
}

test("theme-follow：初始读 hana-css / appearance，只挑 :root 的变量", async () => {
  const url = "/api/apps/theme.css?theme=warm-paper";
  const { attrs, appended, fetched } = runPage(`?hana-css=${encodeURIComponent(url)}&hana-theme-appearance=light`, { [url]: ":root{--bg:#F8F4ED} body{background:red}" });
  await settle();
  assert.deepEqual(fetched, [url]);
  assert.equal(attrs["data-appearance"], "light");
  const hostStyle = appended.find((el) => el.tagName === "STYLE");
  assert.ok(hostStyle, "没挂主题变量 style");
  assert.match(hostStyle.textContent, /--bg:#F8F4ED/);
  assert.match(hostStyle.textContent, /--bg-card:#FCFAF5/);
  assert.doesNotMatch(hostStyle.textContent, /background-color|--not-root/);
});

test("theme-follow：宿主换主题时按 hana.theme.changed 更新", async () => {
  const url = "/api/apps/theme.css?theme=warm-paper";
  const dark = "/api/apps/theme.css?theme=midnight";
  const page = runPage(`?hana-css=${encodeURIComponent(url)}`, { [url]: ":root{--bg:#F8F4ED}", [dark]: ":root{--bg:#383E43}" });
  await settle();
  assert.equal(page.listeners.length, 1);
  const listener = page.listeners[0];
  // 事件源必须是 parent window，origin 要跟宿主一致
  listener({ source: page.win, origin: "http://127.0.0.1:21000", data: { kind: "event", type: "hana.theme.changed", payload: { appearance: "dark", cssUrl: dark } } });
  await settle();
  assert.ok(page.fetched.includes(dark));
  assert.equal(page.attrs["data-appearance"], "dark");
  const hostStyle = page.appended.find((el) => el.tagName === "STYLE");
  assert.match(hostStyle.textContent, /--bg:#383E43/);
});

test("settings / nav 都接了 theme-follow.js，且改读宿主主题变量", () => {
  const settings = fs.readFileSync(new URL("../ui/settings.html", import.meta.url), "utf8");
  const nav = fs.readFileSync(new URL("../ui/nav.html", import.meta.url), "utf8");
  assert.match(settings, /<script src="\.\/assets\/theme-follow\.js"><\/script>/);
  assert.match(nav, /<script src="\.\/assets\/theme-follow\.js"><\/script>/);
  assert.match(settings, /--tx-bg: var\(--bg, /);
  assert.match(settings, /--tx-card: var\(--bg-card, /);
  assert.match(settings, /--tx-accent: var\(--accent, /);
  assert.match(nav, /--paper: var\(--bg, /);
  assert.match(nav, /--surface: var\(--bg-card, /);
});
