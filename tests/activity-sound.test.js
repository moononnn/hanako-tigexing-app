// 提个醒 · 任务完成（计划任务 / 巡检）音效那一栏。
//
// 守四件事：
//   1. agentActivitySounds 走和 Code / 闲聊同一套白名单，脏值不落盘；
//   2. 旧配置没有这个字段时补成空对象 = 跟随聊天窗口，不做迁移；
//   3. 选音效的口径：任务完成自己那栏优先，没配就回退聊天那栏，再不行 default；
//   4. mode=task 写的是 agentActivitySounds，不串到聊天 / Code / 闲聊任何一栏。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { normalizeConfig } from "../lib/config.js";
import { pickSoundId } from "../lib/session-kind.js";

// HANA_HOME 必须在 import 路由之前定好：routes/api.js 在模块顶层就把安装目录算成常量。
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "tigexing-activity-home-"));
fs.mkdirSync(path.join(HOME, "user"), { recursive: true });
fs.mkdirSync(path.join(HOME, "agents", "hanako"), { recursive: true });
fs.writeFileSync(path.join(HOME, "agents", "hanako", "config.yaml"), "agent:\n  name: 小花\n");
fs.writeFileSync(path.join(HOME, "user", "preferences.json"), JSON.stringify({ primaryAgent: "hanako" }));
process.env.HANA_HOME = HOME;

const { default: registerRoutes } = await import("../routes/api.js");

test("任务完成音效走白名单：只认 default / silent / 文件名，空值与超长丢掉", () => {
  const cfg = normalizeConfig({
    agentActivitySounds: {
      hanako: "my.wav",
      agent_b: "silent",
      agent_c: "default",
      agent_d: "",
      agent_f: "x".repeat(201)
    }
  });
  assert.deepEqual(cfg.agentActivitySounds, { hanako: "my.wav", agent_b: "silent", agent_c: "default" });
});

test("老配置没有这一栏时补成空对象（跟随聊天窗口），传数组/字符串也不炸", () => {
  const legacy = normalizeConfig({ agentSounds: { hanako: "a.wav" } });
  assert.deepEqual(legacy.agentActivitySounds, {});
  for (const bad of [[], "task", 42, null]) {
    const c = normalizeConfig({ agentActivitySounds: bad });
    assert.deepEqual(c.agentActivitySounds, {});
  }
});

test("选音效：任务完成那栏优先，没配回退聊天窗口，再不行 default", () => {
  const sounds = { hanako: "chat.wav" };
  const activitySounds = { hanako: "task.wav" };
  const codeSounds = { hanako: "code.wav" };
  const casualSounds = { hanako: "casual.wav" };

  // 自己那栏有值就用它，不被别的窗口串掉
  assert.equal(pickSoundId({
    inActivity: true, agentId: "hanako", activitySounds, codeSounds, casualSounds, sounds
  }), "task.wav");
  // 没配 → 跟随聊天窗口
  assert.equal(pickSoundId({ inActivity: true, agentId: "hanako", activitySounds: {}, sounds }), "chat.wav");
  // 两个都没配 → default
  assert.equal(pickSoundId({ inActivity: true, agentId: "agent_z", activitySounds, sounds }), "default");
  // 静音这种明确选择要留下
  assert.equal(pickSoundId({ inActivity: true, agentId: "hanako", activitySounds: { hanako: "silent" }, sounds }), "silent");
  // 聊天窗口那一路永远不看任务完成这栏
  assert.equal(pickSoundId({ agentId: "hanako", activitySounds, sounds }), "chat.wav");
});

function makeHarness(dataDir) {
  const routes = new Map();
  const app = {
    get(route, handler) { routes.set(`GET ${route}`, handler); },
    post(route, handler) { routes.set(`POST ${route}`, handler); }
  };
  const ctx = {
    dataDir,
    pluginId: "tigexing-app",
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    bus: {
      async request() {
        return { agents: [{ id: "hanako", name: "小花" }, { id: "agent_b", name: "助手乙" }] };
      }
    },
    resources: {
      async read({ path: target }) { return { content: fs.readFileSync(target) }; },
      async stat({ path: target }) {
        try {
          const st = fs.statSync(target);
          return { exists: true, isDirectory: st.isDirectory() };
        } catch {
          return { exists: false, isDirectory: false };
        }
      },
      async list({ path: target }) {
        try {
          return fs.readdirSync(target, { withFileTypes: true })
            .map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory() }));
        } catch {
          return [];
        }
      }
    },
    notifications: { async show() { return { shown: true }; } }
  };
  registerRoutes(app, ctx);
  const call = async (key, body) => {
    const handler = routes.get(key);
    assert.ok(handler, `路由没注册：${key}`);
    const c = {
      req: {
        async json() { return body || {}; },
        query() { return {}; }
      },
      json(payload, status) { return { ...payload, __status: status }; }
    };
    return handler(c);
  };
  return { call };
}

// 配置保存是串行写队列，路由 return 时文件可能还没落盘（CI 上吃过这个亏）。
async function readPrefs(dataDir) {
  const file = path.join(dataDir, "tigexing-app", "preferences.json");
  const deadline = Date.now() + 1000;
  for (;;) {
    try {
      return JSON.parse(fs.readFileSync(file, "utf-8"));
    } catch (error) {
      if (error.code !== "ENOENT" || Date.now() > deadline) throw error;
      await new Promise((done) => setTimeout(done, 10));
    }
  }
}

test("mode=task 写进任务完成那栏，不串到聊天 / Code / 闲聊", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tigexing-activity-"));
  try {
    const { call } = makeHarness(dir);
    const saved = await call("POST /api/sounds/assign", { agentId: "hanako", value: "silent", mode: "task" });
    assert.equal(saved.ok, true);
    assert.deepEqual(saved.assignments, { hanako: "silent" });

    const prefs = await readPrefs(dir);
    assert.deepEqual(prefs.agentActivitySounds, { hanako: "silent" });
    assert.deepEqual(prefs.agentSounds, {});
    assert.deepEqual(prefs.agentCodeSounds, {});
    assert.deepEqual(prefs.agentCasualSounds, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("任务完成那栏选「跟随聊天窗口」（空串）就把该助手自己的设置删掉", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tigexing-activity-"));
  try {
    const { call } = makeHarness(dir);
    await call("POST /api/sounds/assign", { agentId: "hanako", value: "default", mode: "task" });
    const back = await call("POST /api/sounds/assign", { agentId: "hanako", value: "", mode: "task" });
    assert.equal(back.ok, true);
    assert.deepEqual(back.assignments, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("设置页能读到刚存下的任务完成音效", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tigexing-activity-"));
  try {
    const { call } = makeHarness(dir);
    const empty = await call("GET /api/sounds");
    // 老配置 = 空对象，页面据此渲染「跟随聊天窗口」
    assert.deepEqual(empty.taskAssignments, {});

    await call("POST /api/sounds/assign", { agentId: "agent_b", value: "silent", mode: "task" });
    const latest = await call("GET /api/sounds");
    assert.deepEqual(latest.taskAssignments, { agent_b: "silent" });
    // 别的栏不受影响
    assert.deepEqual(latest.assignments, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("任务完成那屏的试听能跑通（mode=task 不报错，音效按页面传来的值走）", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tigexing-activity-"));
  try {
    const { call } = makeHarness(dir);
    await call("POST /api/sounds/assign", { agentId: "hanako", value: "silent", mode: "task" });
    const r = await call("POST /api/sound/preview", { agentId: "hanako", file: "silent", mode: "task" });
    // 弹没弹出去取决于宿主通知接口，这里只守路由能跑通、mode 认得
    assert.equal(typeof r.ok, "boolean");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
