// 提个醒 · 会话分区判断（普通窗口 / Code 页窗口）
//
// 为什么必须单查：Code 页的会话不在 session:list 的名单里 —— 宿主实现里写死了
// `namespace: ["home", "app"]`（2026-12-03 在宿主 bundle 里核到），schema 也没有
// namespace 入参，App 拿不到 Code 名单。只有 session:get 查得到，而且只有它返回的
// namespace 带分区标记（home / code / app）。session:list 的字段里没有任何一项能
// 区分 Code 窗口：普通会话的 kind 一律为空，cwd 两边都可能指向同一个工作台。
//
// 顺带解决一个老问题：Code 会话的标题以前查不到（它不在 session:list 名单里），
// 标题前缀是空的。同一个 session:get 就带着 title，一次请求两件事一起拿。
//
// 判不出来时一律当普通窗口：宁可少标一个记号，也不能把普通提醒误标成代码窗口。
//
// ── 2026-12-03 修的三件事（起因：16:14 那条 Code 提醒被当成了普通窗口）──
// 1) 路径缓存以前只写不读：缓存的 key 是「sessionId || 路径」，而事件里的 sessionId
//    永远是会话文件名，于是 key 永远是文件名；成功时顺手记下的路径那条永远查不到。
//    结果每回合都得真发两次请求，一次必然 404。
// 2) 文件名形态的 sessionId 直接不问：日志里这种请求 19 次全错，白花一次往返。
// 3) 超时不算结论：以前任何失败都按 60 秒保鲜，一次 2.5 秒超时就把后面那一整轮
//    都按普通窗口处理了。现在只有「宿主明确说不认识这个 id」才长保鲜，超时只记几秒，
//    并把「这是空结果」告诉调用方，让它决定要不要补查一次。

const CACHE_MAX = 200;
// 会话落在哪个分区是创建时定死的，中途不会变，所以缓存可以一直用；
// 留一个保鲜期，宿主重启后 session 对象重造时能自然失效。
const CACHE_TTL_MS = 30 * 60 * 1000;
// 宿主明确说不认识这个 id（404）：确定性结论，可以记久一点。
// 会话刚建时 manifest 可能还没落盘，所以也不能太久，60 秒后会自己再试。
export const NEGATIVE_TTL_MS = 60 * 1000;
// 超时 / 其他错误：这不是结论，只是这一次没问到。只记几秒，别拿它堵住后面的查询。
export const TRANSIENT_TTL_MS = 5 * 1000;
// 单次请求的默认超时。宿主忙起来一个请求能卡 1 到 2 秒（2026-12-03 实测 loop stall），
// 2.5 秒等于把判断押在宿主不卡上。
export const DEFAULT_QUERY_TIMEOUT_MS = 6000;
// 判 Code 存在与否的快速探路（settle 检查用）：短一点，免得拖住回合收尾。
export const PROBE_QUERY_TIMEOUT_MS = 2500;

const EMPTY = Object.freeze({ namespace: "", title: "" });

// 事件里的 sessionId 是会话文件名：2026-12-03T08-32-09-653Z_01a235e1-f1b5-7133-8bb3-5ceb4839e4f0
const SESSION_FILE_ID = /^\d{4}-\d{2}-\d{2}[T-][\d:-]*Z_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 这个 id 是不是会话文件名（也就是宿主的 sessionId 之外的那种）。 */
export function looksLikeSessionFileId(value) {
  return SESSION_FILE_ID.test(String(value || "").trim());
}

/**
 * 创建会话信息解析器。
 * @param {{bus?:object,debug?:(line:string)=>void,negativeTtlMs?:number,
 *          transientTtlMs?:number,timeoutMs?:number}} opts
 *   negativeTtlMs：宿主明确说不认识时，这个结论保鲜多久（0 = 不缓存）。
 *   transientTtlMs：超时这类「没问到」的结果保鲜多久（0 = 不缓存）。
 * @returns {(input:{sessionId?:string,sessionPath?:string,knownSessionId?:string,
 *   timeoutMs?:number,force?:boolean}) => Promise<{
 *   namespace:string,title:string,sessionId?:string,empty?:boolean,cached?:boolean}>}
 *   namespace 为 'home' / 'code' / 'app'，判不出来是空字符串。
 *   empty 为真表示「这次没问到」，调用方可以 force 再补一次。
 */
export function createSessionMetaResolver({
  bus,
  debug,
  negativeTtlMs = NEGATIVE_TTL_MS,
  transientTtlMs = TRANSIENT_TTL_MS,
  timeoutMs = DEFAULT_QUERY_TIMEOUT_MS
} = {}) {
  const cache = new Map();

  function remember(key, value, ttl) {
    if (!key) return;
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(key, { value, at: Date.now(), ttl });
  }

  function readCache(key) {
    if (!key) return null;
    const hit = cache.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at < hit.ttl) return hit.value;
    return null;
  }

  return async function resolveSessionMeta({
    sessionId,
    sessionPath,
    knownSessionId,
    timeoutMs: callTimeoutMs,
    force = false
  } = {}) {
    const id = String(sessionId || "").trim();
    const file = String(sessionPath || "").trim();
    const hint = String(knownSessionId || "").trim();
    const key = id || file;
    if (!key) return EMPTY;

    if (!force) {
      // 先查路径，再查 id：路径这条是成功查询时按会话文件记的，比文件名 id 稳。
      for (const probe of [file, id]) {
        const hit = readCache(probe);
        if (!hit) continue;
        if (hit.empty) return { namespace: "", title: "", empty: true, cached: true };
        return { ...hit, cached: true };
      }
    }

    if (typeof bus?.request !== "function") return EMPTY;

    const wait = Number.isFinite(callTimeoutMs) && callTimeoutMs > 0 ? callTimeoutMs : timeoutMs;
    const attempts = [];
    const seen = new Set();
    const push = (payload) => {
      if (!payload) return;
      const signature = JSON.stringify(payload);
      if (seen.has(signature)) return;
      seen.add(signature);
      attempts.push(payload);
    };

    // 记过的宿主 sess_xxx 最短也最稳，先用它；它失效了（会话删了）下面还有路径兜着。
    if (hint) push({ sessionId: hint, scope: "all" });
    // 文件名形态的 id 每次都 404，别再拿它敲门。
    if (id && id !== "unknown" && !looksLikeSessionFileId(id) && id !== hint) {
      push({ sessionId: id, scope: "all" });
    }
    if (file) push({ legacySessionPath: file, scope: "all" });

    let sawTimeout = false;
    let sawNotFound = false;
    let sawOther = false;

    for (const payload of attempts) {
      try {
        const result = await bus.request("session:get", payload, { timeout: wait });
        const session = result?.session || result;
        const meta = {
          namespace: String(session?.namespace || "").trim(),
          title: typeof session?.title === "string" ? session.title.trim() : "",
          sessionId: String(session?.sessionId || "").trim()
        };
        if (meta.namespace || meta.title) {
          remember(key, meta, CACHE_TTL_MS);
          if (file && file !== key) remember(file, meta, CACHE_TTL_MS);
          return meta;
        }
        // 回包既没有 namespace 也没有 title：等于没问到，接着试下一条路。
        sawOther = true;
      } catch (error) {
        const message = String(error?.message || error);
        // 失败原因分开记：排查时靠这一句就能分清「宿主不认识这个 id」和「宿主没回」。
        if (/timeout|超时/i.test(message)) {
          sawTimeout = true;
          debug?.("会话分区判断失败(超时)：" + message);
        } else if (/manifest not found|not\s*found|NOT_FOUND|404/i.test(message)) {
          sawNotFound = true;
          debug?.("会话分区判断失败(不认识该 id)：" + message);
        } else {
          sawOther = true;
          debug?.("会话分区判断失败(其他)：" + message);
        }
      }
    }

    // 查不到不等于出了错：提醒照旧弹，只是按普通窗口处理。
    // 但只有「宿主明确说不认识」才值得记久，超时只记几秒，免得把下一次也带沟里。
    const onlyNotFound = sawNotFound && !sawTimeout && !sawOther;
    const ttl = onlyNotFound ? negativeTtlMs : transientTtlMs;
    if (ttl > 0) {
      const emptyValue = Object.freeze({ namespace: "", title: "", empty: true });
      remember(key, emptyValue, ttl);
      if (file && file !== key) remember(file, emptyValue, ttl);
    }
    return { namespace: "", title: "", empty: true, cached: false };
  };
}

/** 是否是 Code 页窗口。 */
export function isCodeSession(namespace) {
  return String(namespace || "").trim() === "code";
}

/**
 * 选文案风格：Code 窗口 / 闲聊窗口优先用各自的设置，没配就跟随普通窗口。
 * 都没配 → 'default'。
 */
export function pickStyleId({ inCode, inCasual, agentId, codeStyles, casualStyles, styles } = {}) {
  const id = String(agentId || "");
  if (inCode) {
    const own = (codeStyles || {})[id];
    if (own) return own;
  }
  if (inCasual) {
    const own = (casualStyles || {})[id];
    if (own) return own;
  }
  return (styles || {})[id] || "default";
}

/** 选音效：口径同风格，Code / 闲聊窗口没单独配就跟普通窗口一样。 */
export function pickSoundId({ inCode, inCasual, inActivity, agentId, codeSounds, casualSounds, activitySounds, sounds } = {}) {
  const id = String(agentId || "");
  // 任务完成（计划任务 / 巡检）：跟窗口类型无关，先看自己那一栏
  if (inActivity) {
    const own = (activitySounds || {})[id];
    if (own) return own;
  }
  if (inCode) {
    const own = (codeSounds || {})[id];
    if (own) return own;
  }
  if (inCasual) {
    const own = (casualSounds || {})[id];
    if (own) return own;
  }
  return (sounds || {})[id] || "default";
}

/**
 * Code 窗口的标题标记。放在会话标题前面，让人一眼看出这条提醒来自代码窗口。
 * @param {string} namespace session:get 返回的分区
 */
export function codeMarker(namespace) {
  return isCodeSession(namespace) ? "〔Code〕" : "";
}
