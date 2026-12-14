// 提个醒 · 「这个会话此刻还在出字吗」的权威查询
//
// 宿主对 App 开放的运行时状态只有 session:context 这一处（2026-12-08 在宿主 bundle
// 350852 行核到）。session:list / session:get 都是白名单投影，连 isStreaming 都不给，
// 更拿不到 hasActiveBackgroundWork。
//
// session:context 返回：systemPrompt / model / thinkingLevel / isStreaming /
// isCompacting / pendingMessageCount / contextUsage。
//
// 所以这里只拿一件事：isStreaming。我们自己靠 session_status 事件推的流式状态
// 漏一条就会误判，发提醒前用宿主的口径再问一次，能挡掉那一类误报。
//
// 查不到不等于出了错：返回 null，调用方维持原来的判断，不因为一次查询失败就
// 把提醒压住或者抢着放出去。

const CACHE_MAX = 200;
// 同一个会话短时间内会被问两遍（发送前一次、补发前一次），别为它开两次往返。
const CACHE_TTL_MS = 5000;
// 单次查询默认超时。它挂在发提醒的路径上，宁可问不到也不能把提醒拖住。
export const DEFAULT_PROBE_TIMEOUT_MS = 1500;

/**
 * 创建一个流式状态查询器。
 * @param {{bus?:object,debug?:(line:string)=>void,timeoutMs?:number,ttlMs?:number}} opts
 * @returns {(input:{sessionId?:string,sessionPath?:string,knownSessionId?:string}) =>
 *   Promise<boolean|null>} true=还在出字，false=没在出字，null=没问到
 */
export function createStreamingProbe({
  bus,
  debug,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  ttlMs = CACHE_TTL_MS
} = {}) {
  const cache = new Map();

  function read(key) {
    if (!key) return undefined;
    const hit = cache.get(key);
    if (!hit) return undefined;
    if (Date.now() - hit.at < ttlMs) return hit.value;
    cache.delete(key);
    return undefined;
  }

  function remember(key, value) {
    if (!key) return;
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(key, { value, at: Date.now() });
  }

  return async function probeStreaming({ sessionId, sessionPath, knownSessionId } = {}) {
    const id = String(sessionId || '').trim();
    const file = String(sessionPath || '').trim();
    const hint = String(knownSessionId || '').trim();
    const key = id || file;
    if (!key) return null;

    const cached = read(key);
    if (cached !== undefined) return cached;

    if (typeof bus?.request !== 'function') return null;

    const attempts = [];
    const seen = new Set();
    const push = (payload) => {
      if (!payload) return;
      const signature = JSON.stringify(payload);
      if (seen.has(signature)) return;
      seen.add(signature);
      attempts.push(payload);
    };
    if (hint) push({ sessionId: hint, scope: 'all' });
    if (id && id !== 'unknown' && id !== hint) push({ sessionId: id, scope: 'all' });
    if (file) {
      push({ sessionPath: file, scope: 'all' });
      push({ legacySessionPath: file, scope: 'all' });
    }

    for (const payload of attempts) {
      try {
        const result = await bus.request('session:context', payload, { timeout: timeoutMs });
        const ctx = result?.context || result;
        if (typeof ctx?.isStreaming === 'boolean') {
          remember(key, ctx.isStreaming);
          // 只在真问到的时候记一行：日志里能直接看到 session:context 到底跑通没有。
          debug?.('流式状态查询：isStreaming=' + ctx.isStreaming + ' session=' + key);
          return ctx.isStreaming;
        }
      } catch (error) {
        debug?.('流式状态查询失败：' + String(error?.message || error));
      }
    }

    // 没问到：短记一笔，免得同一轮里反复试；5 秒后自然失效。
    remember(key, null);
    return null;
  };
}
