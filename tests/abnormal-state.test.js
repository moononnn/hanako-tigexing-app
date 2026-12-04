// 提个醒 · 异常回合状态机测试
import { test } from "node:test";
import assert from "node:assert/strict";
import { AbnormalTurnTracker } from "../lib/abnormal-state.js";

function fixture() {
  const pending = new Map();
  const alerts = [];
  let nextId = 0;
  const tracker = new AbnormalTurnTracker({
    graceMs: 2500,
    schedule: (fn) => {
      const id = ++nextId;
      pending.set(id, fn);
      return id;
    },
    cancel: (id) => pending.delete(id),
    onAlert: (alert) => alerts.push(alert)
  });
  return { tracker, pending, alerts };
}

const failure = (extra = {}) => ({
  sessionId: "s1",
  agentId: "hanako",
  sessionPath: "C:/agents/hanako/sessions/s1.jsonl",
  text: "已经收到一半",
  errorMessage: "WebSocket error",
  ...extra
});

test("自动重试耗尽：只提醒一次，并保留失败回合内容", () => {
  const { tracker, pending, alerts } = fixture();
  tracker.beginUserTurn("s1");
  tracker.onTurnFailure(failure());
  assert.equal(pending.size, 1);
  tracker.onRetryStart("s1");
  assert.equal(pending.size, 0);
  tracker.onRetryEnd({ sessionId: "s1", agentId: "hanako", success: false, finalError: "fetch failed" });
  tracker.onRetryEnd({ sessionId: "s1", agentId: "hanako", success: false, finalError: "fetch failed" });
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].source, "retry_exhausted");
  assert.equal(alerts[0].text, "已经收到一半");
});

test("较晚到达的 provider error 不覆盖已收到的部分正文或具体原因", () => {
  const { tracker, alerts } = fixture();
  tracker.beginUserTurn("s1");
  tracker.onTurnFailure(failure({ text: "已经收到的片段", errorMessage: "402 Token Plan 用量上限" }));
  tracker.onTurnFailure(failure({ text: "", errorMessage: "Unknown error" }));
  assert.equal(tracker.flush("s1"), true);
  assert.equal(alerts[0].text, "已经收到的片段");
  assert.equal(alerts[0].errorMessage, "402 Token Plan 用量上限");
});

test("forget 会清理失败计时和会话状态", () => {
  const { tracker, pending, alerts } = fixture();
  tracker.beginUserTurn("s1");
  tracker.onTurnFailure(failure());
  assert.equal(pending.size, 1);
  assert.equal(tracker.forget("s1"), true);
  assert.equal(pending.size, 0);
  assert.equal(tracker.flush("s1"), false);
  assert.equal(alerts.length, 0);
});

test("自动重试成功：清掉失败候选，不误报", () => {
  const { tracker, pending, alerts } = fixture();
  tracker.beginUserTurn("s1");
  tracker.onTurnFailure(failure());
  tracker.onRetryStart("s1");
  tracker.onRetryEnd({ sessionId: "s1", success: true, attempt: 1 });
  assert.equal(pending.size, 0);
  assert.equal(alerts.length, 0);
});

test("正常最终回合：清掉 provider error 兜底计时", () => {
  const { tracker, pending, alerts } = fixture();
  tracker.beginUserTurn("s1");
  tracker.onTurnFailure(failure());
  tracker.onTurnSuccess("s1");
  assert.equal(pending.size, 0);
  assert.equal(alerts.length, 0);
});

test("没有进入自动重试：宽限期后兜底提醒，新回合可再次提醒", () => {
  const { tracker, alerts } = fixture();
  tracker.beginUserTurn("s1");
  tracker.onTurnFailure(failure({ text: "" }));
  assert.equal(tracker.flush("s1"), true);
  assert.equal(tracker.flush("s1"), false);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].source, "turn_failure");

  tracker.beginUserTurn("s1");
  tracker.onTurnFailure(failure({ errorMessage: "fetch failed" }));
  assert.equal(tracker.flush("s1"), true);
  assert.equal(alerts.length, 2);
});

test("用户主动取消重试：不弹异常提醒", () => {
  const { tracker, alerts } = fixture();
  tracker.beginUserTurn("s1");
  tracker.onTurnFailure(failure());
  tracker.onRetryStart("s1");
  tracker.onRetryEnd({ sessionId: "s1", success: false, finalError: "Retry cancelled" });
  assert.equal(alerts.length, 0);
});

test("会话不健康：同一周期去重，新回合重新允许提醒", () => {
  const { tracker, alerts } = fixture();
  tracker.beginUserTurn("s1");
  assert.equal(tracker.onSessionUnhealthy({ sessionId: "s1", recentErrors: 4, totalChecked: 4 }), true);
  assert.equal(tracker.onSessionUnhealthy({ sessionId: "s1", recentErrors: 4, totalChecked: 4 }), false);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].kind, "unhealthy");

  tracker.beginUserTurn("s1");
  assert.equal(tracker.onSessionUnhealthy({ sessionId: "s1", recentErrors: 3, totalChecked: 3 }), true);
  assert.equal(alerts.length, 2);
});

test("宿主重启这一轮：失败候选作废，不报断联", () => {
  const { tracker, pending, alerts } = fixture();
  tracker.beginUserTurn("s1");
  tracker.onTurnFailure(failure());
  assert.equal(pending.size, 1, "失败候选应先记下并计时");

  assert.equal(tracker.onHostRestart("s1"), true, "有候选在等，这一轮被宿主接过去了");
  assert.equal(pending.size, 0, "候选作废后不该再计时");
  assert.equal(tracker.flush("s1"), false, "不能再报出来");
  assert.equal(alerts.length, 0, "不该有断联提醒");
});

test("没有失败候选时宿主重启：不报错，也不影响后续提醒", () => {
  const { tracker, pending, alerts } = fixture();
  assert.equal(tracker.onHostRestart("s1"), false, "本来就没有候选");
  assert.equal(pending.size, 0);
  assert.equal(alerts.length, 0);

  tracker.beginUserTurn("s1");
  tracker.onTurnFailure(failure());
  assert.equal(tracker.flush("s1"), true, "后续真失败仍要能提醒");
  assert.equal(alerts.length, 1);
});

test("宿主重启后这一轮又失败：仍然要报断联", () => {
  const { tracker, pending, alerts } = fixture();
  tracker.beginUserTurn("s1");
  tracker.onTurnFailure(failure());
  tracker.onHostRestart("s1");
  assert.equal(pending.size, 0);

  tracker.onTurnFailure(failure({ errorMessage: "WebSocket error" }));
  assert.equal(tracker.flush("s1"), true, "重启后又失败，该报还是要报");
  assert.equal(alerts.length, 1);
});
