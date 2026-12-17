// 提个醒 · 系统通知时长接线回归
// 保护设置页、Node→PowerShell 环境变量和 WinRT toast 属性不会被后续改动拆开。

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// App 版：后端路由代码放 server/（顶层 routes/ 目录与 ctx.routes.register 互斥，不能用）
// 设置页现在是 App 自己的静态页（ui/settings.html）
const ROUTE = fs.readFileSync(path.join(ROOT, "ui", "settings.html"), "utf8");
const TOAST = fs.readFileSync(path.join(ROOT, "lib", "toast.js"), "utf8");
const NOTIFY_PS1 = fs.readFileSync(path.join(ROOT, "lib", "notify.ps1"), "utf8");


test("系统通知时长：设置页提供默认 / 长时长两档", () => {
  assert.match(ROUTE, /id="seg-duration"/);
  assert.match(ROUTE, /data-duration="default"/);
  assert.match(ROUTE, /data-duration="long"/);
  assert.match(ROUTE, /toastDuration/);
});

test("系统通知时长：Node 只允许把 long 传给 PowerShell", () => {
  assert.match(TOAST, /TXS_DURATION: duration === "long" \? "long" : ""/);
});

test("系统通知时长：PowerShell 将 long 写入 toast duration 属性", () => {
  assert.match(NOTIFY_PS1, /TXS_DURATION/);
  assert.match(NOTIFY_PS1, /duration='long'/);
  assert.match(NOTIFY_PS1, /<toast\$durationAttr\$activationAttr>/);
});

test("点通知跳会话：会话号经环境变量写成协议激活，页面再用 focus 落地", () => {
  assert.match(TOAST, /TXS_SESSION_ID: sessionId \? String\(sessionId\) : ""/);
  assert.match(NOTIFY_PS1, /TXS_SESSION_ID/);
  assert.match(NOTIFY_PS1, /activationType='protocol'/);
  assert.match(NOTIFY_PS1, /tigexing:\/\/session\//);
  // 没有会话号时必须退回原来的行为，不能给试听、测试通知也挂上激活
  assert.match(NOTIFY_PS1, /if \(\$sid\) \{/);
  // 桥脚本被点起来后落盘，页面轮询到就跳
  assert.match(ROUTE, /\/api\/pending-open/);
  assert.match(ROUTE, /hana\.sessions/);
});
