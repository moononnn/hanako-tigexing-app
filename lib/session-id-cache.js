// 提个醒 · 宿主 sessionId 的记忆
//
// 事件里给的 sessionId 是会话文件名（时间戳_UUID），拿它问 session:get 必然 404
// （2026-12-03 实测：日志里 19 次同一种 404，一次都没成）。宿主的 sess_xxx 只藏在
// session:get 的成功回包里，所以每次判 Code 都要先按路径兜一圈。
//
// 这里把成功回包里的 sess_xxx 连同路径记下来，下一回合直接用它查：既不 404，
// 也不靠一次 2.5 秒的请求赌运气。落一份盘，App 重启（也就是宿主重启）之后还在。
//
// 记的东西只当提示用：会话删了、路径换了，那条 sessionId 会查不到，调用方照旧
// 退回按路径查，查到再覆盖回来。所以这里不做任何强一致保证，也不抛错。

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** 记多久算数。太长不敢信：会话会删、路径会搬。 */
export const SESSION_ID_TTL_MS = 14 * 24 * 60 * 60 * 1000;
/** 最多记多少条，超了先扔最旧的。 */
const MAX_ENTRIES = 400;
/** 落盘合并窗口：一轮里连着记几条也只写一次。 */
const FLUSH_DELAY_MS = 800;

function pathKey(sessionPath) {
  const raw = String(sessionPath || '').trim();
  if (!raw) return '';
  return path.win32.normalize(raw.replace(/\//g, '\\')).replace(/^\\\\\?\\/, '').toLowerCase();
}

/**
 * 建一个会话 id 记忆器。
 * @param {string} dataDir 应用数据目录
 * @param {{log?:(line:string)=>void}} opts
 */
export function createSessionIdCache(dataDir, { log } = {}) {
  const file = path.join(String(dataDir || ''), 'tigexing', 'session-ids.json');
  const entries = new Map();
  let loaded = false;
  let flushTimer = null;
  let flushChain = Promise.resolve();

  /** 读盘。第一次调用算数，之后直接返回；读坏或没文件都当空账本。 */
  async function load() {
    if (loaded) return;
    loaded = true;
    if (!dataDir) return;
    try {
      const raw = await readFile(file, 'utf8');
      const parsed = JSON.parse(raw);
      const now = Date.now();
      for (const [key, value] of Object.entries(parsed || {})) {
        if (!value || typeof value !== 'object') continue;
        const sessionId = String(value.sessionId || '').trim();
        if (!sessionId) continue;
        const at = Number(value.at) || 0;
        if (!at || now - at > SESSION_ID_TTL_MS) continue;
        entries.set(key, {
          sessionId,
          namespace: String(value.namespace || '').trim(),
          title: String(value.title || '').trim(),
          at
        });
      }
    } catch {
      /* 第一次跑没有这个文件，正常。读坏了也不妨碍提醒，下次查到了自己会重写。 */
    }
  }

  /** 按会话路径取记忆；过期或没有都返回 null。 */
  function get(sessionPath) {
    const key = pathKey(sessionPath);
    if (!key) return null;
    const hit = entries.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at > SESSION_ID_TTL_MS) {
      entries.delete(key);
      return null;
    }
    return hit;
  }

  /** 记一条。没有 sessionId 或没有路径就不记（没有路径就当不了键）。 */
  function set(sessionPath, meta) {
    const key = pathKey(sessionPath);
    const sessionId = String(meta?.sessionId || '').trim();
    if (!key || !sessionId) return;
    entries.set(key, {
      sessionId,
      namespace: String(meta?.namespace || '').trim(),
      title: String(meta?.title || '').trim(),
      at: Date.now()
    });
    if (entries.size > MAX_ENTRIES) {
      let oldestKey = null;
      let oldestAt = Infinity;
      for (const [k, v] of entries) {
        if (v.at < oldestAt) {
          oldestAt = v.at;
          oldestKey = k;
        }
      }
      if (oldestKey) entries.delete(oldestKey);
    }
    scheduleFlush();
  }

  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void flush();
    }, FLUSH_DELAY_MS);
    flushTimer.unref?.();
  }

  /** 立刻落盘（排在前一次写后面，不并发覆盖）。 */
  function flush() {
    const payload = {};
    for (const [key, value] of entries) payload[key] = value;
    flushChain = flushChain.then(async () => {
      if (!dataDir) return;
      const tmp = file + '.tmp';
      try {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(tmp, JSON.stringify(payload), 'utf8');
        await rename(tmp, file);
      } catch (error) {
        log?.('会话 id 记忆落盘失败：' + (error?.message || error));
      }
    });
    return flushChain;
  }

  return { load, get, set, flush };
}
