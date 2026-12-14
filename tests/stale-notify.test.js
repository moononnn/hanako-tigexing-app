// 提个醒 · 通知「现在忙不忙」的复检与暂缓补发
//
// 锁的是 2026-10-26 实机故障：会话跑完一轮（stop），提个醒判定「说完了」，
// 但从判定到真正发出去中间走了分区查询 + 文案润色，整整 61 秒；
// 这期间窗口已经进了下一轮，通知才慢吞吞弹出来，看着就是「明明还在干活却报了回你啦」。
//
// 规则：发送前发现窗口还忙着，这条不丢——先扣在手里，等它闲下来补发；
// 窗口一直静不下来（Code 页长任务就是），扣到上限就作废，不再硬塞一句「等太久了」。

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { apply, toastDependencies } from "../index.js";

function blockedSpawn() {
  const child = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  child.stdout = stdout;
  child.stderr = stderr;
  child.kill = () => {};
  child.unref = () => {};
  setImmediate(() => {
    child.emit("error", new Error("测试环境不启动 PowerShell"));
    stdout.destroy();
    stderr.destroy();
  });
  return child;
}

const SESSION_PATH = "C:/fake/.hanako/agents/hanako/sessions/stale-1.jsonl";
const SESSION_ID = "stale-1";
// 会话查询要拖一点：真实环境里就是这段时间让「判定」和「发送」分了家。
const SLOW_QUERY_MS = 40;
// 测试里把回看间隔压短，不用真等 15 秒 × 20 次。
const RETRY_MS = 50;
const MAX_TRIES = 3; // 50ms × 3 = 150ms 后作废，不硬发

function makeCtx(dataDir, meta = {}) {
  const seen = { subscribed: null, notified: [] };
  const ctx = {
    dataDir,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    bus: {
      subscribe(callback, filter) {
        seen.subscribed = { callback, filter };
        return () => {};
      },
      async request(verb) {
        if (verb === "agent:list") return { agents: [{ id: "hanako", name: "小花" }] };
        if (verb === "session:list") {
          await new Promise((resolve) => setTimeout(resolve, SLOW_QUERY_MS));
          return { sessions: [{ path: SESSION_PATH, sessionId: SESSION_ID, title: "暂缓提醒测试" }] };
        }
        if (verb === "session:get") {
          await new Promise((resolve) => setTimeout(resolve, SLOW_QUERY_MS));
          return { session: { path: SESSION_PATH, sessionId: SESSION_ID, title: "暂缓提醒测试", ...meta } };
        }
        // 宿主对 App 开放的运行时状态只有这一处：isStreaming。
        if (verb === "session:context") {
          return { context: { isStreaming: meta.contextStreaming === true } };
        }
        return {};
      }
    },
    notifications: {
      async show(input) {
        seen.notified.push(input);
        // 模拟两条腿都断：送不出去，但不是没有内容
        if (seen.failNotify) throw new Error("测试环境不弹窗");
        return { shown: true };
      }
    },
    routes: { register() {} }
  };
  return { ctx, seen };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(5);
  }
  return false;
}

const userMessage = () => ({ type: "session_user_message", sessionId: SESSION_ID });
const turnStart = () => ({ type: "turn_start", sessionId: SESSION_ID });
// 宿主宣告这一整轮跑完了：Code 窗口的完成提醒要等它。
const agentSettled = () => ({ type: "agent_settled" });
const turnEnd = (text) => ({
  type: "turn_end",
  agentId: "hanako",
  message: { stopReason: "stop", content: [{ type: "text", text }] }
});
const backgroundTask = (action, taskId) => ({
  type: "session_background_task",
  action,
  taskId,
  sessionId: SESSION_ID,
  task: { status: "running" }
});

async function withHarness(fn, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tigexing-stale-"));
  fs.mkdirSync(path.join(dir, "tigexing-app"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "tigexing-app", "preferences.json"),
    JSON.stringify({ mergeWindowMs: 1, ...(options.prefs || {}) }),
    "utf8"
  );
  const { ctx, seen } = makeCtx(dir, options.meta);
  seen.failNotify = Boolean(options.failNotify);
  toastDependencies.dependencies = { spawnProcess: blockedSpawn, timeoutMs: 200 };
  toastDependencies.heldRetryMs = options.heldRetryMs || RETRY_MS;
  toastDependencies.heldMaxTries = options.heldMaxTries || MAX_TRIES;
  toastDependencies.deferredFlushGraceMs = options.deferredFlushGraceMs || null;
  toastDependencies.settleFallbackMs = options.settleFallbackMs || null;
  try {
    await apply(ctx);
    assert.ok(seen.subscribed, "应该订阅了总线");
    const send = (event) => seen.subscribed.callback(event, SESSION_PATH);
    send(userMessage());
    await sleep(50);
    await fn({ send, notified: seen.notified });
  } finally {
    toastDependencies.dependencies = undefined;
    toastDependencies.backgroundTasks = null;
    toastDependencies.heldRetryMs = null;
    toastDependencies.heldMaxTries = null;
    toastDependencies.deferredFlushGraceMs = null;
    toastDependencies.settleFallbackMs = null;
    // 设 TIGEXING_KEEP_LOGS=1 可以留下临时目录，查日志用。
    if (!process.env.TIGEXING_KEEP_LOGS) fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("判定之后窗口又开工：当下不弹，一直忙下去就作废", async () => {
  await withHarness(async ({ send, notified }) => {
    send(turnEnd("第二轮的中间汇报"));
    // 发送链路还在查会话、拼文案，这时候窗口已经进了下一轮
    send(turnStart());
    await sleep(60);
    assert.equal(notified.length, 0, "还忙着的时候不该弹「回你啦」");

    // 一直没等到收工：这条已经过时，作废，不硬塞
    await sleep(400);
    assert.equal(notified.length, 0, "窗口一直忙着，过时的进度话不该补弹");
  });
});

test("判定之后又起后台任务：先扣住，后台任务不结就不弹过时的", async () => {
  await withHarness(async ({ send, notified }) => {
    send(turnEnd("先把话说完"));
    send(backgroundTask("upsert", "child-b"));
    await sleep(60);
    assert.equal(notified.length, 0, "后台任务又跑起来了，现在弹就是打断人");
    await sleep(400);
    assert.equal(notified.length, 0, "后台任务还在跑，过时的进度话不该弹");
  });
});

test("界面还在出字：turn_end 到了也不弹，等 isStreaming=false 再补", async () => {
  await withHarness(async ({ send, notified }) => {
    // 后端把这条消息写完了（turn_end 到了），界面上还在一个字一个字地吐。
    send({ type: "session_status", isStreaming: true });
    send(turnEnd("这段还没吐完"));
    await sleep(80);
    assert.equal(notified.length, 0, "界面还在出字，这时候弹就是提前报完成");

    send({ type: "session_status", isStreaming: false });
    const arrived = await waitFor(() => notified.length > 0, 2000);
    assert.equal(arrived, true, "渲染结束之后要补上，不能丢");
    assert.match(String(notified[0].body || ""), /还没吐完/);
  });
});

test("对照：没报过 isStreaming 的会话照旧立刻提醒", async () => {
  await withHarness(async ({ send, notified }) => {
    send(turnEnd("没有流式状态这一说"));
    const arrived = await waitFor(() => notified.length > 0, 1000);
    assert.equal(arrived, true, "缺信号时不能把提醒压死");
  });
});

test("Code 窗口：后端写完先等屏幕吐完，不抢在字还在蹦的时候弹", async () => {
  await withHarness(
    async ({ send, notified }) => {
      send(turnEnd("这段还在一个字一个字地蹦"));
      send(agentSettled());
      await sleep(60);
      assert.equal(notified.length, 0, "后端写完了但屏幕还没吐完，这时候弹就是提前报完成");
      const arrived = await waitFor(() => notified.length > 0, 2000);
      assert.equal(arrived, true, "等完要补上，不能丢");
      assert.match(String(notified[0].body || ""), /蹦/);
    },
    { prefs: { codeSettleMs: 200 }, meta: { namespace: "code" } }
  );
});

test("对照：普通聊天窗口不等落字，后端写完就提醒", async () => {
  await withHarness(
    async ({ send, notified }) => {
      send(turnEnd("普通窗口不等"));
      const arrived = await waitFor(() => notified.length > 0, 400);
      assert.equal(arrived, true, "普通窗口没这回事，不该被拖慢");
    },
    { prefs: { codeSettleMs: 20000 }, meta: { namespace: "home" } }
  );
});

// 2026-12-07 实机：21:27:37 那句「首个结论回来啦」被压住后，
// 21:30:37 撞进两节活之间的空档就补发出去了——那时活还有一半，文案也早过期三分钟。
// turn_end 只管这一条消息写完，工具循环里每条都发；到底这一整轮停没停，看 agent_settled。
test("Code 窗口：没等到 agent_settled 就不算收工，进度话不补发", async () => {
  await withHarness(
    async ({ send, notified }) => {
      send(turnEnd("首个结论回来啦（进度）"));
      await sleep(200);
      assert.equal(notified.length, 0, "没 settled 就不是收工，不该把进度话发出去");

      // 下一节开工：坐实上一句只是过程
      send(turnStart());
      send(turnEnd("真正收尾的那句"));
      await sleep(50);
      assert.equal(notified.length, 0, "还是要等这一轮 settled");

      send(agentSettled());
      assert.equal(await waitFor(() => notified.length > 0, 2000), true, "settled 之后要立刻补上，不能拖");
      const text = `${notified[0].title || ""} ${notified[0].body || ""}`;
      assert.match(text, /真正收尾/);
      assert.doesNotMatch(text, /首个结论/);
    },
    { prefs: { codeSettleMs: 0 }, meta: { namespace: "code" }, heldMaxTries: 30 }
  );
});

test("扣着的时候会话改了名：补发用的是新标题，不再报旧名字", async () => {
  await withHarness(async ({ send, notified }) => {
    // 屏幕还在吐字，这条先扣着（短时间的忙，后面会静下来）
    send({ type: "session_status", isStreaming: true });
    send(turnEnd("中间汇报"));
    await sleep(60);
    assert.equal(notified.length, 0, "先扣着");

    // 等它扣着的那会儿，窗口被改了名
    send({ type: "session_metadata_updated", metadata: { title: "改过名的会话" } });
    // 吐字结束，窗口静了，该补发了
    send({ type: "session_status", isStreaming: false });

    const arrived = await waitFor(() => notified.length > 0, 2000);
    assert.equal(arrived, true, "改名不该把提醒卡死");
    const title = String(notified[0].title || "");
    assert.match(title, /改过名的会话/, "标题该用改名后的那个");
    assert.doesNotMatch(title, /暂缓提醒测试/, "不该还把旧名字报一遍");
  });
});

// session:list / session:get 都是白名单投影，连 isStreaming 都不给；
// 唯一能看到运行时状态的是 session:context。它说还在出字，就不能拿事件里那份「没在出字」当准。
test("宿主说还在出字：事件没报也压住，不抢着弹", async () => {
  await withHarness(
    async ({ send, notified }) => {
      send(turnEnd("其实屏幕上还在一个字一个字地蹦"));
      await sleep(200);
      assert.equal(notified.length, 0, "宿主的权威状态说还在出字，不该弹");
    },
    { meta: { namespace: "home", contextStreaming: true } }
  );
});

// 查不到不等于出了错：问不到就按原来的判据走，不能把提醒压死。
test("session:context 问不到：照旧按事件判据发，不拖", async () => {
  await withHarness(
    async ({ send, notified }) => {
      send(turnEnd("问不到也别压着"));
      const arrived = await waitFor(() => notified.length > 0, 1500);
      assert.equal(arrived, true, "查不到时要照常提醒");
    },
    { prefs: { codeSettleMs: 20000 }, meta: { namespace: "home" } }
  );
});

test("对照：判定之后没有新动静，立刻提醒且不带久等说明", async () => {
  await withHarness(async ({ send, notified }) => {
    send(turnEnd("这回真说完了"));
    const ok = await waitFor(() => notified.length > 0, 1000);
    assert.equal(ok, true, "会话确实闲着，通知该马上弹");
    const body = String(notified[0].body || "");
    assert.doesNotMatch(body, /等太久了/);
    assert.match(`${notified[0].title || ""}`, /暂缓提醒测试/, "标题带会话名");
  });
});

test("开工后那一轮自己说完：弹新的那条，旧的不重复弹", async () => {
  await withHarness(async ({ send, notified }) => {
    send(turnEnd("中间汇报"));
    send(turnStart());
    await sleep(40);
    assert.equal(notified.length, 0, "第一条先扣着");
    send(turnEnd("这才是结论"));
    const ok = await waitFor(() => notified.length > 0, 1500);
    assert.equal(ok, true, "真结论要弹出来");
    // 断言弹出来的是「真结论」那条，而不是扣着的「中间汇报」——
    // 不按数组下标断言：机器忙时，扣着的那条可能在等待里就补发了，
    // 那时 notified[0] 装的是它，按下标断言就成了测机器快慢。
    const bodies = notified.map((n) => String(n.body || ""));
    assert.equal(bodies.length, 1, "只该弹一条");
    assert.match(bodies[0], /这才是结论/);
    const waited = await sleep(300).then(() => notified.length);
    assert.equal(waited, 1, "扣着的那条已被新回响接替，不该再冒一条");
  });
});

test("新回合那条送不出去：让位的旧提醒要被接回来，不能两个一起消失", async () => {
  await withHarness(
    async ({ send, notified }) => {
      // 第一轮：判定时窗口又开工，这条先扣在手里
      send(turnEnd("中间汇报"));
      send(turnStart());
      await sleep(80);
      assert.equal(notified.length, 0, "第一条先扣着");

      // 第二轮说完：这条要真去发了，旧的在此时让位——但它两条腿都断
      send(turnEnd("这才是结论"));

      // 让位的那条被接回来，下一轮再试一次
      const arrived = await waitFor(
        () => notified.some((n) => /中间汇报/.test(String(n.body || ""))),
        2000
      );
      assert.equal(arrived, true, "新那条送不出去时，旧的必须回来补，不能一声不响");
    },
    { heldRetryMs: 150, heldMaxTries: 20, failNotify: true }
  );
});

test("Code 窗口等落字时又开工：那条已过时，不补弹", async () => {
  await withHarness(
    async ({ send, notified }) => {
      // Code 窗口的最终回合：还在等屏幕落字，紧接着窗口又开工了
      send(turnEnd("这一轮的话"));
      await sleep(80); // 等它真正排上「落字等待」，这一段才是要验的
      send(turnStart());

      // 被接回暂缓之后，窗口一直在干：旧那条是过程句，扣满就作废
      await sleep(600);
      assert.equal(notified.length, 0, "窗口又开工后，旧那条不该再弹出来");
    },
    { prefs: { codeSettleMs: 300 }, meta: { namespace: "code" } }
  );
});

// 有新一轮已经在排队等补发（Code 窗口的落字等待、后台任务收齐后的静默期），
// 上一轮扣着的那条不能在空档里先冒出来——那段空档里窗口看着「不忙」，
// 但真正该说的是排队的那条。2026-12-02 16:39 实机：同一个 Code 窗口
// 16:39:43 先弹上一轮的「🎉」，16:39:59 又弹这轮的「✨」。
test("排队中的新回合未发之前：上一轮扣着的那条不能先弹", async () => {
  await withHarness(
    async ({ send, notified }) => {
      // 第一轮：判定时又起了后台任务，这条先扣在手里
      send(turnEnd("中间汇报"));
      send(backgroundTask("upsert", "child-b"));
      await sleep(80);
      assert.equal(notified.length, 0, "第一条先扣着");

      // 第二轮说完，但后台任务还没收工，这条先攒在暂存里
      send(turnEnd("这才是结论"));
      await sleep(60);
      // 后台任务收工，上一句排进静默期，静默期到点才发
      send(backgroundTask("remove", "child-b"));

      const arrived = await waitFor(() => notified.length > 0, 2000);
      assert.equal(arrived, true, "新结论要弹出来");
      const bodies = notified.map((n) => String(n.body || ""));
      assert.equal(bodies.length, 1, "同一个窗口只该弹一条");
      assert.match(bodies[0], /这才是结论/);
      const waited = await sleep(400).then(() => notified.length);
      assert.equal(waited, 1, "扣着的那条不该抢在排队的新回合前面先冒出来");
    },
    { heldRetryMs: 150, heldMaxTries: 20, deferredFlushGraceMs: 300 }
  );
});
