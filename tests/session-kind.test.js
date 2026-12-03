// 会话分区（普通窗口 / Code 页窗口）与 Code 专用文案音效。
//
// 这组用例守两件事：
//   1) 只有 session:get 返回的 namespace 能区分 Code 窗口，判不出来时必须退回普通窗口；
//   2) Code 窗口没单独配置时，必须跟普通窗口完全一样（默认状态不能变味）。
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  codeMarker,
  createSessionMetaResolver,
  isCodeSession,
  pickSoundId,
  pickStyleId
} from "../lib/session-kind.js";
import { normalizeConfig } from "../lib/config.js";

function fakeBus(reply) {
  const calls = [];
  return {
    calls,
    async request(name, payload) {
      calls.push({ name, payload });
      if (typeof reply === "function") return reply(name, payload);
      return reply;
    }
  };
}

test("session:get 的 namespace=code 认作 Code 窗口", async () => {
  const bus = fakeBus({ session: { namespace: "code", title: "改个提醒" } });
  const resolve = createSessionMetaResolver({ bus });
  const meta = await resolve({ sessionId: "sess_code" });
  assert.equal(meta.namespace, "code");
  assert.equal(meta.title, "改个提醒");
  assert.equal(isCodeSession(meta.namespace), true);
  assert.equal(codeMarker(meta.namespace), "〔Code〕");
  assert.equal(bus.calls[0].name, "session:get");
  assert.equal(bus.calls[0].payload.sessionId, "sess_code");
});

test("没有 sessionId 时退回按会话路径查", async () => {
  const bus = fakeBus({ session: { namespace: "code" } });
  const resolve = createSessionMetaResolver({ bus });
  const meta = await resolve({ sessionPath: "D:\\hana\\agents\\hanako\\sessions\\x.jsonl" });
  assert.equal(meta.namespace, "code");
  assert.equal(bus.calls[0].payload.legacySessionPath, "D:\\hana\\agents\\hanako\\sessions\\x.jsonl");
});

test("事件里的 sessionId 是会话文件名时直接按路径问，不白敲一次必错的请求", async () => {
  const legacyId = "2026-10-25T01-36-23-921Z_01a170b3-a571-7407-be32-a2239789a733";
  const sessionPath = "D:\\hana\\agents\\hanako\\sessions\\" + legacyId + ".jsonl";
  const bus = fakeBus({ session: { namespace: "code", title: "改代码" } });
  const resolve = createSessionMetaResolver({ bus });
  const meta = await resolve({ sessionId: legacyId, sessionPath });
  assert.equal(meta.namespace, "code");
  assert.equal(meta.title, "改代码");
  // 文件名形态的 id 在日志里 20 次全错，一次往返都不该花。
  assert.equal(bus.calls.length, 1);
  assert.equal(bus.calls[0].payload.sessionId, undefined);
  assert.equal(bus.calls[0].payload.legacySessionPath, sessionPath);
});

test("记过的宿主 sess id 先用它查，文件名 id 不进队列", async () => {
  const legacyId = "2026-10-25T01-36-23-921Z_01a170b3-a571-7407-be32-a2239789a733";
  const sessionPath = "D:\\hana\\agents\\hanako\\sessions\\" + legacyId + ".jsonl";
  const bus = fakeBus({ session: { namespace: "code", title: "改代码", sessionId: "sess_real" } });
  const resolve = createSessionMetaResolver({ bus });
  await resolve({ sessionId: legacyId, sessionPath, knownSessionId: "sess_real" });
  assert.equal(bus.calls.length, 1);
  assert.equal(bus.calls[0].payload.sessionId, "sess_real");
  // 成功回包里的宿主 id 要带出来，调用方拿它落盘
  const meta = await resolve({ sessionId: legacyId, sessionPath, knownSessionId: "sess_real" });
  assert.equal(meta.sessionId, "sess_real");
});

test("路径缓存要真的读得到：同一个文件换个 id 问也不再发请求", async () => {
  const sessionPath = "D:\\hana\\agents\\hanako\\sessions\\p.jsonl";
  const bus = fakeBus({ session: { namespace: "code" } });
  const resolve = createSessionMetaResolver({ bus });
  assert.equal((await resolve({ sessionId: "sess_p", sessionPath })).namespace, "code");
  const before = bus.calls.length;
  // 同一个会话文件，这回带的是文件名 id：路径那条缓存该命中，别再问宿主
  const again = await resolve({ sessionId: "2026-10-25T01-36-23-921Z_01a170b3-a571-7407-be32-a2239789a733", sessionPath });
  assert.equal(again.namespace, "code");
  assert.equal(again.cached, true);
  assert.equal(bus.calls.length, before, "路径缓存命中就不该再发请求");
});

test("查不到时告诉调用方这是空结果，方便它补查一次", async () => {
  const bus = fakeBus(() => {
    throw new Error('Request "session:get" timeout after 6000ms');
  });
  const resolve = createSessionMetaResolver({ bus });
  const first = await resolve({ sessionPath: "D:\\hana\\agents\\hanako\\sessions\\q.jsonl" });
  assert.equal(first.namespace, "");
  assert.equal(first.empty, true);
  assert.equal(first.cached, false);
  const cached = await resolve({ sessionPath: "D:\\hana\\agents\\hanako\\sessions\\q.jsonl" });
  assert.equal(cached.empty, true);
  assert.equal(cached.cached, true);
});

test("force 能绕过负缓存重查", async () => {
  let fail = true;
  const bus = fakeBus(() => {
    if (fail) throw new Error("bus timeout");
    return { session: { namespace: "code" } };
  });
  const resolve = createSessionMetaResolver({ bus });
  const sessionPath = "D:\\hana\\agents\\hanako\\sessions\\f.jsonl";
  assert.equal((await resolve({ sessionPath })).namespace, "");
  fail = false;
  assert.equal((await resolve({ sessionPath })).namespace, "", "保鲜期内照旧按普通窗口");
  assert.equal((await resolve({ sessionPath, force: true })).namespace, "code", "force 要真的再问一次");
});

test("普通窗口不加记号", async () => {
  const bus = fakeBus({ session: { namespace: "home", title: "闲聊" } });
  const resolve = createSessionMetaResolver({ bus });
  const meta = await resolve({ sessionId: "sess_home" });
  assert.equal(meta.namespace, "home");
  assert.equal(isCodeSession(meta.namespace), false);
  assert.equal(codeMarker(meta.namespace), "");
  assert.equal(codeMarker(""), "");
  assert.equal(codeMarker(undefined), "");
  assert.equal(isCodeSession("app"), false);
});

test("查询失败不抛错，按普通窗口处理，失败只短暂缓存", async () => {
  let attempt = 0;
  const bus = fakeBus(() => {
    attempt += 1;
    if (attempt <= 2) throw new Error("bus timeout");
    return { session: { namespace: "code" } };
  });
  const resolve = createSessionMetaResolver({ bus });
  const sessionPath = "D:\\hana\\agents\\hanako\\sessions\\y.jsonl";
  const first = await resolve({ sessionId: "sess_retry", sessionPath });
  assert.equal(first.namespace, "", "两条路都失败就当作普通窗口");
  assert.equal(first.title, "");
  // 负结果保鲜期内不再白问：同一会话两次调用只打一轮请求（sessionId + 路径各一次）。
  const second = await resolve({ sessionId: "sess_retry", sessionPath });
  assert.equal(second.namespace, "", "保鲜期内仍按普通窗口处理");
  assert.equal(bus.calls.length, 2, "失败结果要缓存，别每回合重问");
});

test("超时只短保鲜，不会把后面一整轮都带成普通窗口；404 才长保鲜", async () => {
  // 超时：宿主没回话，不是结论
  const timeoutBus = fakeBus(() => {
    throw new Error('Request "session:get" timeout after 6000ms');
  });
  const shortTtl = createSessionMetaResolver({ bus: timeoutBus, transientTtlMs: 5 * 1000, negativeTtlMs: 60 * 1000 });
  const pathA = "D:\\hana\\agents\\hanako\\sessions\\t1.jsonl";
  await shortTtl({ sessionPath: pathA });
  await shortTtl({ sessionPath: pathA });
  assert.equal(timeoutBus.calls.length, 1, "保鲜期内不再问");

  // 404：宿主明确说不认识这个 id，结论是确定的
  const notFoundBus = fakeBus(() => {
    throw new Error("Session manifest not found for sessionId=sess_x");
  });
  const resolver = createSessionMetaResolver({ bus: notFoundBus, transientTtlMs: 1, negativeTtlMs: 60 * 1000 });
  const pathB = "D:\\hana\\agents\\hanako\\sessions\\t2.jsonl";
  await resolver({ sessionPath: pathB });
  await new Promise((done) => setTimeout(done, 10));
  await resolver({ sessionPath: pathB });
  assert.equal(notFoundBus.calls.length, 1, "404 的结论要记久一点，别每回合重问");
});

test("超时的负缓存过期后会重新查，能自己恢复", async () => {
  let attempt = 0;
  const bus = fakeBus(() => {
    attempt += 1;
    if (attempt <= 2) throw new Error("bus timeout");
    return { session: { namespace: "code" } };
  });
  const resolve = createSessionMetaResolver({ bus, transientTtlMs: 1 });
  const sessionPath = "D:\\hana\\agents\\hanako\\sessions\\z.jsonl";
  assert.equal((await resolve({ sessionId: "sess_expire", sessionPath })).namespace, "");
  await new Promise((done) => setTimeout(done, 10));
  assert.equal((await resolve({ sessionId: "sess_expire", sessionPath })).namespace, "code", "过期后要能查到");
});

test("transientTtlMs=0 时完全不缓存超时", async () => {
  let attempt = 0;
  const bus = fakeBus(() => {
    attempt += 1;
    if (attempt <= 2) throw new Error("bus timeout");
    return { session: { namespace: "code" } };
  });
  const resolve = createSessionMetaResolver({ bus, transientTtlMs: 0 });
  const sessionPath = "D:\\hana\\agents\\hanako\\sessions\\w.jsonl";
  assert.equal((await resolve({ sessionId: "sess_nocache", sessionPath })).namespace, "");
  assert.equal((await resolve({ sessionId: "sess_nocache", sessionPath })).namespace, "code");
});

test("同一会话只查一次", async () => {
  const bus = fakeBus({ session: { namespace: "code", title: "同名" } });
  const resolve = createSessionMetaResolver({ bus });
  await resolve({ sessionId: "sess_cache" });
  await resolve({ sessionId: "sess_cache" });
  assert.equal(bus.calls.length, 1);
});

test("没有 bus 时不炸，直接返回空", async () => {
  const resolve = createSessionMetaResolver({});
  const meta = await resolve({ sessionId: "sess_nobus" });
  assert.deepEqual(meta, { namespace: "", title: "" });
});

test("Code 窗口的风格音效：配了用自己的，没配跟随普通", () => {
  const styles = { hanako: "gentle" };
  const codeStyles = { hanako: "plain" };
  const sounds = { hanako: "a.wav" };
  const codeSounds = { hanako: "b.wav" };

  // 配了 → 用自己的
  assert.equal(pickStyleId({ inCode: true, agentId: "hanako", codeStyles, styles }), "plain");
  assert.equal(pickSoundId({ inCode: true, agentId: "hanako", codeSounds, sounds }), "b.wav");

  // 没配 → 跟普通一样
  assert.equal(pickStyleId({ inCode: true, agentId: "agent_b", codeStyles, styles }), "default");
  assert.equal(pickSoundId({ inCode: true, agentId: "agent_b", codeSounds, sounds }), "default");

  // 普通窗口永远不看 Code 那栏
  assert.equal(pickStyleId({ inCode: false, agentId: "hanako", codeStyles, styles }), "gentle");
  assert.equal(pickSoundId({ inCode: false, agentId: "hanako", codeSounds, sounds }), "a.wav");
});

test("闲聊窗口的风格音效：配了用自己的，没配跟随聊天窗口", () => {
  const styles = { hanako: "gentle" };
  const casualStyles = { hanako: "cheerful" };
  const sounds = { hanako: "a.wav" };
  const casualSounds = { hanako: "c.wav" };

  assert.equal(pickStyleId({ inCasual: true, agentId: "hanako", casualStyles, styles }), "cheerful");
  assert.equal(pickSoundId({ inCasual: true, agentId: "hanako", casualSounds, sounds }), "c.wav");

  // 没配 → 跟聊天窗口一样
  assert.equal(pickStyleId({ inCasual: true, agentId: "agent_b", casualStyles, styles }), "default");
  assert.equal(pickSoundId({ inCasual: true, agentId: "agent_b", casualSounds, sounds }), "default");

  // 聊天窗口永远不看闲聊那栏
  assert.equal(pickStyleId({ agentId: "hanako", casualStyles, styles }), "gentle");
  assert.equal(pickSoundId({ agentId: "hanako", casualSounds, sounds }), "a.wav");
});

test("闲聊那两栏同样走白名单，且老配置补成空对象", () => {
  const cfg = normalizeConfig({
    agentCasualStyles: { hanako: "default", agent_b: "not_a_style" },
    agentCasualSounds: { hanako: "my.wav", agent_b: "silent", agent_c: "default" }
  });
  assert.deepEqual(cfg.agentCasualStyles, { hanako: "default" });
  assert.deepEqual(cfg.agentCasualSounds, { hanako: "my.wav", agent_b: "silent", agent_c: "default" });

  const legacy = normalizeConfig({ agentStyles: { hanako: "default" } });
  assert.deepEqual(legacy.agentCasualStyles, {});
  assert.deepEqual(legacy.agentCasualSounds, {});

  for (const bad of [[], "casual", 42, null]) {
    const c = normalizeConfig({ agentCasualStyles: bad, agentCasualSounds: bad });
    assert.deepEqual(c.agentCasualStyles, {});
    assert.deepEqual(c.agentCasualSounds, {});
  }
});

test("Code 那两栏的配置走白名单，脏值不落盘", () => {
  const cfg = normalizeConfig({
    agentCodeStyles: { hanako: "default", agent_b: "not_a_style", "" : "default" },
    agentCodeSounds: { hanako: "my.wav", agent_b: "silent", agent_c: "default" }
  });
  assert.deepEqual(cfg.agentCodeStyles, { hanako: "default" });
  assert.deepEqual(cfg.agentCodeSounds, { hanako: "my.wav", agent_b: "silent", agent_c: "default" });
});

test("老配置没有 Code 字段时补成空对象（全部跟随普通）", () => {
  const cfg = normalizeConfig({ agentStyles: { hanako: "default" }, agentSounds: { hanako: "default" } });
  assert.deepEqual(cfg.agentCodeStyles, {});
  assert.deepEqual(cfg.agentCodeSounds, {});
});

test("Code 字段传成数组或字符串时忽略，不破坏配置", () => {
  for (const bad of [[], "code", 42, null]) {
    const cfg = normalizeConfig({ agentCodeStyles: bad, agentCodeSounds: bad });
    assert.deepEqual(cfg.agentCodeStyles, {});
    assert.deepEqual(cfg.agentCodeSounds, {});
  }
});

test("音效四栏只收字符串值：数字、对象、数组、空值一律不落盘", () => {
  // 这几样以前会被 String() 兜底成 "42" / "[object Object]" / "a,wav" 这种假文件名存进去，
  // 存了也选不中，白占一条脏数据。
  const dirty = { hanako: { a: 1 }, agent_b: 42, agent_c: ["a.wav"], agent_d: "", agent_e: "   " };
  for (const field of ["agentSounds", "agentCodeSounds", "agentCasualSounds", "agentActivitySounds"]) {
    const cfg = normalizeConfig({ [field]: dirty });
    assert.deepEqual(cfg[field], {}, `${field} 应把非字符串值全部丢掉`);
  }
  // 正常文件名两边的空格照旧 trim 后收下
  const ok = normalizeConfig({ agentActivitySounds: { hanako: " my.wav ", agent_b: "silent", agent_c: "default" } });
  assert.deepEqual(ok.agentActivitySounds, { hanako: "my.wav", agent_b: "silent", agent_c: "default" });
});
