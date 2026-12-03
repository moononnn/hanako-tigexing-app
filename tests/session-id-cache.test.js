// 提个醒 · 宿主会话 id 的记忆（lib/session-id-cache.js）
//
// 守三件事：
//   1) 记过的 sess_xxx 能按会话路径取回来，并且真的落盘（重启后还在）；
//   2) 过期的记忆不能拿来用（会话会删、路径会搬）；
//   3) 账本读坏了不能连累提醒 —— 大不了当没记过，下次查到了自己重写。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createSessionIdCache, SESSION_ID_TTL_MS } from "../lib/session-id-cache.js";

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "tigexing-sid-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const SAMPLE_PATH = "C:\\Users\\someone\\.hanako\\agents\\hanako\\sessions\\a.jsonl";

test("记了就能取回来，并且写进了盘上的账本", async () => {
  await withTempDir(async (dir) => {
    const cache = createSessionIdCache(dir);
    await cache.load();
    cache.set(SAMPLE_PATH, { sessionId: "sess_a", namespace: "code", title: "改代码" });
    assert.equal(cache.get(SAMPLE_PATH).sessionId, "sess_a");

    await cache.flush();
    const raw = JSON.parse(await readFile(path.join(dir, "tigexing", "session-ids.json"), "utf8"));
    const stored = Object.values(raw)[0];
    assert.equal(stored.sessionId, "sess_a");
    assert.equal(stored.namespace, "code");
    assert.equal(stored.title, "改代码");
  });
});

test("路径大小写和斜杠不一样也算同一个会话", async () => {
  await withTempDir(async (dir) => {
    const cache = createSessionIdCache(dir);
    await cache.load();
    cache.set("C:/Users/Someone/.hanako/agents/hanako/sessions/A.jsonl", { sessionId: "sess_a" });
    assert.equal(cache.get(SAMPLE_PATH).sessionId, "sess_a");
  });
});

test("调过的记忆重启后还在", async () => {
  await withTempDir(async (dir) => {
    const first = createSessionIdCache(dir);
    await first.load();
    first.set(SAMPLE_PATH, { sessionId: "sess_a", namespace: "code" });
    await first.flush();

    const second = createSessionIdCache(dir);
    await second.load();
    assert.equal(second.get(SAMPLE_PATH).sessionId, "sess_a");
  });
});

test("过期的记忆不能拿来用", async () => {
  await withTempDir(async (dir) => {
    await mkdir(path.join(dir, "tigexing"), { recursive: true });
    const key = SAMPLE_PATH.toLowerCase();
    const stale = { [key]: { sessionId: "sess_old", at: Date.now() - SESSION_ID_TTL_MS - 1000 } };
    await writeFile(path.join(dir, "tigexing", "session-ids.json"), JSON.stringify(stale), "utf8");

    const cache = createSessionIdCache(dir);
    await cache.load();
    assert.equal(cache.get(SAMPLE_PATH), null, "过期的不该再信");
  });
});

test("账本读坏或没文件时当空账本，不抛错", async () => {
  await withTempDir(async (dir) => {
    await mkdir(path.join(dir, "tigexing"), { recursive: true });
    await writeFile(path.join(dir, "tigexing", "session-ids.json"), "{不是 JSON", "utf8");
    const cache = createSessionIdCache(dir);
    await cache.load();
    assert.equal(cache.get(SAMPLE_PATH), null);
    cache.set(SAMPLE_PATH, { sessionId: "sess_new" });
    assert.equal(cache.get(SAMPLE_PATH).sessionId, "sess_new");
  });
});

test("没有 sessionId 或没有路径就不记", async () => {
  await withTempDir(async (dir) => {
    const cache = createSessionIdCache(dir);
    await cache.load();
    cache.set(SAMPLE_PATH, { sessionId: "" });
    cache.set("", { sessionId: "sess_a" });
    assert.equal(cache.get(SAMPLE_PATH), null);
    assert.equal(cache.get(""), null);
  });
});
