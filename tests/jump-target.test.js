// 提个醒 · 点通知跳哪里的约定
//
// 锁四件事：
//   1. pending-open.json 能分出三类去处：会话 / 闲聊页 / 自动化页（旧数据没有 kind 时按会话跳）；
//   2. 过了 10 分钟的待办不跳；缺必要字段的不跳；
//   3. 通知脚本的环境变量：闲聊带伙伴 id，自动化带任务 id 与伙伴 id，会话不走进来的新字段；
//   4. 通知脚本、桥脚本、跳转模块三边的协议串对得上。

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parsePendingOpen, jumpEnvFields, PENDING_OPEN_TTL_MS } from "../lib/jump-target.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), "utf8");

test("pending-open：旧版没有 kind 的会话待办照样按会话跳", () => {
  const now = 1_000_000;
  const r = parsePendingOpen({ sessionId: "sess_a", sessionPath: "C:/x/s.jsonl", agentId: "hanako", ts: now - 1000 }, now);
  assert.equal(r.kind, "session");
  assert.equal(r.sessionId, "sess_a");
  assert.equal(r.sessionPath, "C:/x/s.jsonl");
  assert.equal(r.agentId, "hanako");
  assert.equal(r.ts, now - 1000);
});

test("pending-open：闲聊页只认 agentId", () => {
  const now = 1_000_000;
  const r = parsePendingOpen({ kind: "casual", agentId: " hanako ", ts: now }, now);
  assert.deepEqual(r, { ok: true, kind: "casual", agentId: "hanako", ts: now });
  assert.equal(parsePendingOpen({ kind: "casual", ts: now }, now).kind, null);
});

test("pending-open：自动化页带 jobId 与 agentId（巡检没有 jobId 也能开页）", () => {
  const now = 1_000_000;
  const cron = parsePendingOpen({ kind: "automation", jobId: "job_1", agentId: "hanako", ts: now }, now);
  assert.deepEqual(cron, { ok: true, kind: "automation", jobId: "job_1", agentId: "hanako", ts: now });
  const patrol = parsePendingOpen({ kind: "automation", agentId: "hanako", ts: now }, now);
  assert.equal(patrol.kind, "automation");
  assert.equal(patrol.jobId, "");
});

test("pending-open：过期的、缺字段的、不认识的 kind 都不跳", () => {
  const now = 1_000_000;
  assert.equal(parsePendingOpen({ kind: "casual", agentId: "hanako", ts: now - PENDING_OPEN_TTL_MS - 1 }, now).kind, null);
  assert.equal(parsePendingOpen({ kind: "session", ts: now }, now).kind, null);
  assert.equal(parsePendingOpen({ kind: "wat", agentId: "hanako", ts: now }, now).kind, null);
  assert.equal(parsePendingOpen({ agentId: "hanako", ts: now }, now).kind, null);
  assert.equal(parsePendingOpen(null, now).kind, null);
  assert.equal(parsePendingOpen({ ts: 0 }, now).kind, null);
});

test("环境变量：闲聊只带伙伴，自动化带任务与伙伴，缺伙伴的闲聊不挂激活", () => {
  assert.deepEqual(jumpEnvFields({ kind: "casual", agentId: "hanako" }), {
    TXS_JUMP_KIND: "casual", TXS_JUMP_AGENT: "hanako", TXS_JUMP_JOB: ""
  });
  assert.deepEqual(jumpEnvFields({ kind: "automation", jobId: "job_1", agentId: "hanako" }), {
    TXS_JUMP_KIND: "automation", TXS_JUMP_AGENT: "hanako", TXS_JUMP_JOB: "job_1"
  });
  assert.deepEqual(jumpEnvFields({ kind: "casual" }), {});
  assert.deepEqual(jumpEnvFields(null), {});
  assert.deepEqual(jumpEnvFields({ kind: "session", agentId: "hanako" }), {});
});

test("三边协议串对得上：脚本拼 URL、桥脚本认 URL、跳转模块认 kind", () => {
  const notify = read("lib", "notify.ps1");
  const bridge = read("lib", "open-bridge.ps1");
  const jump = read("assets", "tigexing-jump.js");
  const toast = read("lib", "toast.js");

  assert.match(notify, /TXS_JUMP_KIND/);
  assert.match(notify, /tigexing:\/\/casual\//);
  assert.match(notify, /tigexing:\/\/automation\//);

  assert.match(bridge, /casual\/\(\[\^\/\?#\]\+\)/);
  assert.match(bridge, /automation\/\(\[\^\/\?#\]\*\)/);
  assert.match(bridge, /'\{"kind":"' \+ \$kind/);
  assert.match(bridge, /"jobId"/);

  assert.match(toast, /\.\.\.jumpEnvFields\(jump\)/);

  assert.match(jump, /activateChalkboardCasualPage/);
  assert.match(jump, /activateChalkboardHomeManagerPage\('automation', \{ toggleIfActive: false \}\)/);
  assert.match(jump, /setAutomationSelectedJobId/);
  assert.match(jump, /window\.__hanaStore/);
});

test("会话跳转后要把页面切到位：Code 会话到 page-code，其余到 page-chat", () => {
  const jump = read("assets", "tigexing-jump.js");
  assert.match(jump, /focus-ok.*\n.*ensureSessionPage\(p\)/);
  assert.match(jump, /ensureSessionPage\(p\); log\('reassert-ok'/);
  assert.match(jump, /function targetPageForSession\(st, p\)/);
  assert.match(jump, /cf\.paneId === 'page:code'\) return 'page-code'/);
  assert.match(jump, /s\.namespace === 'code'\) return 'page-code'/);
  assert.match(jump, /setChalkboardActivePage\(target\)/);
});

test("安装脚本负责把宿主 store 挂到 window 上（闲聊 / 自动化跳转要用）", () => {
  const install = read("assets", "install-jump-patch.ps1");
  assert.match(install, /\$STORE_MARK = 'window\.__hanaStore'/);
  assert.match(install, /window\.__hanaStore=' \+ \$param \+ ';'/);
  assert.match(install, /store = \$store\.patched/);
});
