// 提个醒 · 事件解析测试
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseTurnEnd,
  parseTurnFailure,
  parseSilentTurn,
  parseProviderError,
  parseSessionAbort,
  isUserInitiatedAbortReason,
  parseAutoRetryStart,
  parseAutoRetryEnd,
  parseSessionUnhealthyWarning,
  parseActivityUpdate,
  parseSessionBackgroundTask,
  parseWaitTaskSettled,
  sessionIdFromPath,
  agentIdFromSessionPath,
  extractAssistantText,
  stripMetaBlocks,
  isFinalTurn,
  isIntermediateToolTurn,
  shouldNotifyCompletedTurn
} from "../lib/event-parse.js";

test("非 turn_end 事件返回 null", () => {
  assert.equal(parseTurnEnd({ type: "turn_start", agentId: "hanako" }, null), null);
  assert.equal(parseTurnEnd(null, null), null);
  assert.equal(parseTurnEnd("str", null), null);
});

// ── session_background_task（子 agent 完成门） ──

test("session_background_task：解析开始/结束及会话路径", () => {
  const sp = "C:/agentdata/x/.hanako/agents/hanako/sessions/main.jsonl";
  assert.deepEqual(parseSessionBackgroundTask({
    type: "session_background_task",
    action: "upsert",
    taskId: "child-a",
    sessionId: "logical-main"
  }, sp), { action: "upsert", taskId: "child-a", sessionId: "main", sessionPath: sp, status: "" });
  assert.deepEqual(parseSessionBackgroundTask({
    type: "session_background_task",
    action: "remove",
    taskId: "child-a",
    sessionPath: sp
  }, null), { action: "remove", taskId: "child-a", sessionId: "main", sessionPath: sp, status: "" });
  assert.equal(parseSessionBackgroundTask({ type: "session_background_task", action: "upsert" }, sp), null);
  assert.equal(parseSessionBackgroundTask({ type: "turn_end", action: "remove", taskId: "x" }, sp), null);
});

// ── wait_task_settled（等待组里单条任务已终态） ──

test("wait_task_settled：按点名任务解析，会话键和 turn_end 一致", () => {
  const sp = "C:/agentdata/x/.hanako/agents/hanako/sessions/main.jsonl";
  assert.deepEqual(parseWaitTaskSettled({
    type: "wait_task_settled",
    waitId: "wait:1",
    taskId: "subagent-1",
    registration: { sessionId: "logical-main" }
  }, sp), { sessionId: "main", sessionPath: sp, taskId: "subagent-1" });
});

test("wait_task_settled：回调没给路径时用等待登记里的，缺 taskId 不认", () => {
  const sp = "C:/agentdata/x/.hanako/agents/hanako/sessions/main.jsonl";
  assert.deepEqual(parseWaitTaskSettled({
    type: "wait_task_settled",
    taskId: "child-a",
    registration: { sessionPath: sp }
  }, null), { sessionId: "main", sessionPath: sp, taskId: "child-a" });
  assert.equal(parseWaitTaskSettled({ type: "wait_task_settled", waitId: "wait:1" }, sp), null);
  assert.equal(parseWaitTaskSettled({ type: "wait_finished", taskId: "child-a" }, sp), null);
  assert.equal(parseWaitTaskSettled(null, sp), null);
});

// ── activity_update（计划任务/巡检完成） ──

test("activity_update：cron 解析为计划任务完成", () => {
  const ev = {
    type: "activity_update",
    activity: {
      id: "cron_123",
      type: "cron",
      label: "每日备份",
      agentId: "hanako",
      agentName: "小花",
      summary: "每日备份 执行成功",
      status: "done",
      sessionFile: "cron_123.jsonl",
      sessionId: "sess_abc123",
      namespace: "home",
      jobId: "job_abc"
    }
  };
  const r = parseActivityUpdate(ev);
  assert.equal(r.kind, "scheduled");
  assert.equal(r.jobId, "job_abc");
  assert.equal(r.agentId, "hanako");
  assert.equal(r.agentName, "小花");
  assert.equal(r.label, "每日备份");
  assert.equal(r.status, "done");
  assert.equal(r.sessionFile, "cron_123.jsonl");
  assert.equal(r.sessionId, "sess_abc123");
  assert.equal(r.namespace, "home");
});

test("activity_update：heartbeat 解析为巡检", () => {
  const ev = {
    type: "activity_update",
    activity: {
      type: "heartbeat",
      agentId: "hanako",
      agentName: "小花",
      summary: "日常巡检 执行成功",
      status: "done"
    }
  };
  const r = parseActivityUpdate(ev);
  assert.equal(r.kind, "patrol");
  assert.equal(r.status, "done");
  assert.equal(r.jobId, "", "巡检没有定时任务 id");
});

test("activity_update：error 状态透传", () => {
  const ev = {
    type: "activity_update",
    activity: { type: "cron", agentId: "x", agentName: "X", status: "error", error: "boom" }
  };
  const r = parseActivityUpdate(ev);
  assert.equal(r.status, "error");
});

test("activity_update：非 cron/heartbeat 返回 null", () => {
  assert.equal(parseActivityUpdate({ type: "activity_update", activity: { type: "other" } }), null);
  assert.equal(parseActivityUpdate({ type: "activity_update" }), null);
  assert.equal(parseActivityUpdate({ type: "turn_end" }), null);
  assert.equal(parseActivityUpdate(null), null);
});

test("turn_end 解析 agentId / sessionId / sessionPath", () => {
  const ev = { type: "turn_end", agentId: "hanako", message: { role: "assistant", content: [] } };
  const sp = "C:/agentdata/x/.hanako/agents/hanako/sessions/2026-01-01T00-00-00Z_abc.jsonl";
  const r = parseTurnEnd(ev, sp);
  assert.equal(r.agentId, "hanako");
  assert.equal(r.sessionId, "2026-01-01T00-00-00Z_abc");
  assert.equal(r.sessionPath, sp);
  assert.equal(r.hasToolCall, false);
});

test("turn_end 缺 agentId 兜底 unknown", () => {
  const r = parseTurnEnd({ type: "turn_end", message: {} }, null);
  assert.equal(r.agentId, "unknown");
  assert.equal(r.sessionId, "unknown");
});

test("提取文本：text 拼接，跳过 thinking", () => {
  const msg = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "内部思考不展示" },
      { type: "text", text: "  第一段  " },
      { type: "text", text: "第二段" }
    ]
  };
  assert.equal(extractAssistantText(msg), "第一段\n第二段");
});

test("提取文本：滤掉 <mood> 元信息块", () => {
  const msg = {
    role: "assistant",
    content: [
      { type: "text", text: "<mood>\nVibe: 羽毛来打招呼啦\nSparks: ...\n</mood>\n\n这才是真正想说的话" }
    ]
  };
  assert.equal(extractAssistantText(msg), "这才是真正想说的话");
});

test("提取文本：mood 块在中间也能滤掉", () => {
  const msg = {
    role: "assistant",
    content: [{ type: "text", text: "开头正文 <mood>Vibe: 内心戏</mood> 结尾正文" }]
  };
  assert.equal(extractAssistantText(msg), "开头正文结尾正文");
});

test("stripMetaBlocks：未闭合 mood 开头残留被清掉", () => {
  assert.equal(stripMetaBlocks("<mood>Vibe: 没写完的内心戏"), "");
  assert.equal(stripMetaBlocks("  正常正文"), "正常正文");
  assert.equal(stripMetaBlocks("<mood>Vibe: 内心戏</mood>正文"), "正文");
  assert.equal(stripMetaBlocks(""), "");
});

test("stripMetaBlocks：带属性或异常引号的 mood 标签也要剥离", () => {
  assert.equal(stripMetaBlocks('<mood">Vibe: 内心戏</mood">正文'), "正文");
  assert.equal(stripMetaBlocks('<mood type="internal">Vibe: 内心戏</mood>正文'), "正文");
  assert.equal(stripMetaBlocks('<mood">Vibe: 未闭合内心戏'), "");
});

test("stripMetaBlocks：方括号 [mood] 开头也能滤掉（DSv4 混搭格式）", () => {
  // 方括号开头 + 尖括号收尾（实测案例：DSv4 输出 [mood]…</mood>）
  assert.equal(stripMetaBlocks("[mood]\nVibe: 内心戏\n</mood>\n\n这才是正文"), "这才是正文");
  // 方括号完整闭合
  assert.equal(stripMetaBlocks("[mood]Vibe: 内心戏[/mood]正文"), "正文");
  // 正文中间混搭块（真实形态：方括号开 + 尖括号闭）
  assert.equal(stripMetaBlocks("开头正文 [mood]Vibe: 内心戏</mood> 结尾正文"), "开头正文结尾正文");
  // 未闭合方括号开头残留
  assert.equal(stripMetaBlocks("[mood]Vibe: 没写完的内心戏"), "");
  // 正常正文不受影响
  assert.equal(stripMetaBlocks("正常正文，没有花括号"), "正常正文，没有花括号");
});

test("提取文本：纯工具调用时给提示", () => {
  const msg = {
    role: "assistant",
    content: [{ type: "toolCall", id: "c1", name: "exec_command", arguments: "{}" }]
  };
  assert.equal(extractAssistantText(msg), "[调用了 exec_command]");
});

test("提取文本：空内容返回空串", () => {
  assert.equal(extractAssistantText({ content: [] }), "");
  assert.equal(extractAssistantText(null), "");
  assert.equal(extractAssistantText({}), "");
});

test("sessionIdFromPath 兼容反斜杠与大小写", () => {
  assert.equal(sessionIdFromPath("C:\\agentdata\\x\\.hanako\\agents\\hanako\\sessions\\abc.jsonl"), "abc");
  assert.equal(sessionIdFromPath(".../sessions/ABC.JSONL"), "ABC");
  assert.equal(sessionIdFromPath(null), "");
  assert.equal(sessionIdFromPath(""), "");
});

test("stopReason 缺失但含 toolCall：识别为工具循环中间回合", () => {
  const r = parseTurnEnd({
    type: "turn_end",
    message: { role: "assistant", content: [{ type: "toolCall", name: "subagent" }] }
  }, "C:/sessions/main.jsonl");
  assert.equal(r.stopReason, null);
  assert.equal(r.hasToolCall, true);
  assert.equal(isFinalTurn(r.stopReason), true);
  assert.equal(isIntermediateToolTurn(r), true);
});

test("toolCall 中间回合不会进入异常失败解析", () => {
  const r = parseTurnFailure({
    type: "turn_end",
    wasSuccessful: false,
    message: { content: [{ type: "toolCall", name: "subagent" }] }
  }, "C:/sessions/main.jsonl");
  assert.equal(r, null);
});

test("isFinalTurn：只认 stop 或缺失", () => {
  assert.equal(isFinalTurn("stop"), true);
  assert.equal(isFinalTurn(null), true);
  assert.equal(isFinalTurn(undefined), true);
  assert.equal(isFinalTurn(""), true);
  assert.equal(isFinalTurn("toolUse"), false);
  assert.equal(isFinalTurn("length"), false);
});

test("普通完成提醒只发送未中断的最终回合", () => {
  assert.equal(shouldNotifyCompletedTurn({ stopReason: "stop", aborted: false }), true);
  assert.equal(shouldNotifyCompletedTurn({ stopReason: "stop", aborted: true, reason: "abort" }), false);
  assert.equal(shouldNotifyCompletedTurn({ stopReason: "toolUse", aborted: false }), false);
});

// ── 异常回合事件（只观察，不续接） ──

const sessionPath = "C:/agentdata/x/.hanako/agents/hanako/sessions/turn-1.jsonl";

test("异常事件：从 sessionPath 推导助手和会话", () => {
  assert.equal(agentIdFromSessionPath(sessionPath), "hanako");
  const r = parseTurnFailure({
    type: "turn_end",
    message: {
      stopReason: "error",
      errorMessage: "WebSocket error",
      content: [{ type: "text", text: "已经收到一半" }]
    }
  }, sessionPath);
  assert.equal(r.agentId, "hanako");
  assert.equal(r.sessionId, "turn-1");
  assert.equal(r.text, "已经收到一半");
  assert.equal(r.errorMessage, "WebSocket error");
});

test("异常事件：正常 stop 和工具中间轮不进入失败解析", () => {
  assert.equal(parseTurnFailure({ type: "turn_end", message: { stopReason: "stop", content: [] } }, sessionPath), null);
  assert.equal(parseTurnFailure({ type: "turn_end", message: { stopReason: "toolUse", content: [] } }, sessionPath), null);
});

// ── 静默收尾（2026-10-17 实机：MiniMax 跑完但一个字没吐）──
// 这类回合 stopReason=stop、content=[]、没有工具调用，完成提醒当它「没内容」跳过，
// 失败判据又只认 error/未成功/中断，于是两边一起哑掉，用户完全不知道发生过什么。

test("静默收尾：最终回合无正文无工具调用，识别为异常候选", () => {
  const r = parseSilentTurn({
    type: "turn_end",
    agentId: "hanako",
    message: { role: "assistant", content: [], stopReason: "stop" }
  }, sessionPath);
  assert.ok(r, "空返回应该被认出来");
  assert.equal(r.silent, true);
  assert.equal(r.sessionId, "turn-1");
  assert.equal(r.agentId, "hanako");
  assert.equal(r.errorMessage, "", "它不是报错，不该编一个错误原因");
});

test("静默收尾：只有空白文字也算没说", () => {
  const r = parseSilentTurn({
    type: "turn_end",
    message: { content: [{ type: "text", text: "   \n  " }], stopReason: "stop" }
  }, sessionPath);
  assert.equal(r?.silent, true);
});

test("静默收尾：说了话、调了工具、或标准失败都不算", () => {
  // 说了话 = 正常回合
  assert.equal(parseSilentTurn({
    type: "turn_end",
    message: { content: [{ type: "text", text: "说完了" }], stopReason: "stop" }
  }, sessionPath), null);
  // 调了工具 = 还能接着干，不是收尾
  assert.equal(parseSilentTurn({
    type: "turn_end",
    message: { content: [{ type: "toolCall", name: "read" }], stopReason: "toolUse" }
  }, sessionPath), null);
  // 只有工具调用、还没 stop：仍是工具循环中间轮
  assert.equal(parseSilentTurn({
    type: "turn_end",
    message: { content: [{ type: "toolCall", name: "read" }] }
  }, sessionPath), null);
  // 标准失败有自己的路，别在这里重复认领
  assert.equal(parseSilentTurn({
    type: "turn_end",
    message: { content: [], stopReason: "error", errorMessage: "fetch failed" }
  }, sessionPath), null);
  assert.equal(parseSilentTurn({ type: "turn_end", wasSuccessful: false, message: { content: [] } }, sessionPath), null);
});

test("静默收尾：用户主动打断、截断、非 turn_end 都不算", () => {
  assert.equal(parseSilentTurn({ type: "turn_end", aborted: true, reason: "abort", message: { content: [] } }, sessionPath), null);
  // 输出被长度截断：stopReason=length 不是收尾
  assert.equal(parseSilentTurn({
    type: "turn_end",
    message: { content: [], stopReason: "length" }
  }, sessionPath), null);
  assert.equal(parseSilentTurn({ type: "message", message: { content: [] } }, sessionPath), null);
  assert.equal(parseSilentTurn(null, sessionPath), null);
});

test("异常事件：兼容 event 顶层 stopReason", () => {
  const failure = parseTurnFailure({
    type: "turn_end",
    stopReason: "error",
    errorMessage: "Token Plan usage limit",
    message: { content: [] }
  }, sessionPath);
  assert.equal(failure.stopReason, "error");
  assert.equal(failure.errorMessage, "Token Plan usage limit");
});

test("异常事件：非主动超时释放进入失败解析，主动停止过滤", () => {
  const timeout = parseTurnFailure({ type: "turn_end", aborted: true, reason: "turn_stall_timeout" }, sessionPath);
  assert.equal(timeout.reason, "turn_stall_timeout");
  assert.equal(timeout.errorMessage, "turn_stall_timeout");
  assert.equal(parseTurnFailure({ type: "turn_end", aborted: true, reason: "abort" }, sessionPath), null);
  assert.equal(parseTurnFailure({
    type: "turn_end",
    aborted: true,
    reason: "user_abort",
    message: { stopReason: "error", errorMessage: "request aborted" }
  }, sessionPath), null);
  assert.equal(isUserInitiatedAbortReason("close_all"), true);
});

test("异常事件：error 和 session_status 释放可作为兜底", () => {
  const provider = parseProviderError({ type: "error", message: "fetch failed" }, sessionPath);
  assert.equal(provider.sessionId, "turn-1");
  assert.equal(provider.errorMessage, "fetch failed");
  const structured = parseProviderError({
    type: "error",
    message: { http_code: 402, error: { message: "Token Plan usage limit" } }
  }, sessionPath);
  assert.equal(structured.errorMessage, "402: Token Plan usage limit");
  const abort = parseSessionAbort({ type: "session_status", isStreaming: false, aborted: true, reason: "turn_stall_timeout" }, sessionPath);
  assert.equal(abort.reason, "turn_stall_timeout");
  assert.equal(parseSessionAbort({ type: "session_status", isStreaming: false }, sessionPath), null);
  assert.equal(parseSessionAbort({ type: "session_status", isStreaming: false, aborted: true, reason: "abort_all" }, sessionPath), null);
  assert.equal(parseSessionAbort({ type: "session_status", isStreaming: false, aborted: true, reason: "user_cancelled" }, sessionPath), null);
});

test("异常事件：自动重试开始/结束解析", () => {
  const start = parseAutoRetryStart({ type: "auto_retry_start", attempt: 2, maxAttempts: 3, errorMessage: "fetch failed" }, sessionPath);
  assert.equal(start.agentId, "hanako");
  assert.equal(start.attempt, 2);
  assert.equal(start.maxAttempts, 3);
  assert.equal(start.errorMessage, "fetch failed");

  const failed = parseAutoRetryEnd({ type: "auto_retry_end", success: false, attempt: 3, finalError: "WebSocket error" }, sessionPath);
  assert.equal(failed.success, false);
  assert.equal(failed.attempt, 3);
  assert.equal(failed.finalError, "WebSocket error");

  const success = parseAutoRetryEnd({ type: "auto_retry_end", success: true, attempt: 1 }, sessionPath);
  assert.equal(success.success, true);
});

test("异常事件：会话不健康警告保留计数", () => {
  const r = parseSessionUnhealthyWarning({ type: "session_unhealthy_warning", recentErrors: 4, totalChecked: 4 }, sessionPath);
  assert.equal(r.agentId, "hanako");
  assert.equal(r.recentErrors, 4);
  assert.equal(r.totalChecked, 4);
  assert.equal(parseSessionUnhealthyWarning({ type: "session_status" }, sessionPath), null);
});


// ── 思考链块剥离（v0.4.11 新增修复：通知文案漏思考链） ──

test("stripMetaBlocks：剥离反引号 think 块（MiniMax-M3 默认，闭标签带斜杠）", () => {
  const ml = "好的\x60think\x3e哦，用户在看视频\n\x60\x2fthink\x3e这条弹幕不错";
  assert.equal(stripMetaBlocks(ml), "好的这条弹幕不错");
  const inline = "前\x60think\x3e思考\x60\x2fthink\x3e后";
  assert.equal(stripMetaBlocks(inline), "前后");
});

test("stripMetaBlocks：剥离 <thinking>...</thinking> 块（Anthropic / 通用 XML）", () => {
  assert.equal(stripMetaBlocks("前\x3cthinking\x3e内部思考\x3c\x2fthinking\x3e后"), "前后");
  assert.equal(stripMetaBlocks("\x3cthinking\x3e多行\n思考\x3c\x2fthinking\x3e\n正文"), "正文");
  assert.equal(stripMetaBlocks("<mood>Vibe: 内心戏</mood>\x3cthinking\x3e思考\x3c\x2fthinking\x3e真想说"), "真想说");
});

test("stripMetaBlocks：think 块开头未闭合残留被清掉", () => {
  assert.equal(stripMetaBlocks("\x60think\x3eVibe: 还没想完"), "");
  assert.equal(stripMetaBlocks("\x3cthinking\x3e思考被打断"), "");
  assert.equal(stripMetaBlocks("  正常正文"), "正常正文");
});

test("提取文本：含 think 块的 text part 也能清掉（关键回归）", () => {
  const msg = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "独立 thinking part 直接跳过" },
      { type: "text", text: "\x60think\x3e哦，问用户选择的面板弹不出来——解…\x60\x2fthink\x3e这是真想说" }
    ]
  };
  assert.equal(extractAssistantText(msg), "这是真想说");
});

test("提取文本：仅含 think 块的纯思考回复返回空串（兜底）", () => {
  const msg = {
    role: "assistant",
    content: [
      { type: "text", text: "\x60think\x3e纯粹思考\x60\x2fthink\x3e" }
    ]
  };
  assert.equal(extractAssistantText(msg), "");
});

test("提取文本：think 块 + mood 块混搭都剥离", () => {
  const msg = {
    role: "assistant",
    content: [
      { type: "text", text: "<mood>\nVibe: 内心戏\n</mood>\n\n\x60think\x3e思考\x60\x2fthink\x3e\n真正的回复" }
    ]
  };
  assert.equal(extractAssistantText(msg), "真正的回复");
});
