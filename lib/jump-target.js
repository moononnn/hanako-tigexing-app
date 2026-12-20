// 提个醒 · 点通知后跳到哪里
//
// 三类去处，都从 runtime/pending-open.json 读出来（由 lib/open-bridge.ps1 落盘）：
//   session    ：宿主聊天 / Code 会话（原有链路，带 sessionId）
//   casual     ：某个伙伴的闲聊页（page-casual:<agentId>）
//   automation ：自动化页（可带要选中的任务 jobId 与该任务的伙伴 agentId）

// 超过这么久的待办不再跳：关了页面很久以后再打开，不该突然蹦到一条旧会话。
export const PENDING_OPEN_TTL_MS = 10 * 60 * 1000;

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * 解析 pending-open.json 的内容，给出规范化后的待跳转目标。
 * 旧版桥脚本写的没有 kind 字段：只认 sessionId，按会话跳。
 *
 * @param {object} data 文件里的 JSON 对象
 * @param {number} [now] 当前时刻（测试可传）
 * @returns {{ok:true, kind:("session"|"casual"|"automation"|null), sessionId?:string|null, sessionPath?:string, agentId?:string, jobId?:string, ts:number}}
 */
export function parsePendingOpen(data, now = Date.now()) {
  const empty = { ok: true, kind: null, sessionId: null, ts: 0 };
  if (!data || typeof data !== "object") return empty;
  const ts = Number(data.ts) || 0;
  if (!ts || now - ts > PENDING_OPEN_TTL_MS) return empty;

  const sessionId = text(data.sessionId);
  const sessionPath = text(data.sessionPath);
  const agentId = text(data.agentId);
  const jobId = text(data.jobId);
  const kind = text(data.kind).toLowerCase() || (sessionId ? "session" : "");

  if (kind === "session") {
    if (!sessionId) return empty;
    return { ok: true, kind, sessionId, sessionPath, agentId, ts };
  }
  if (kind === "casual") {
    if (!agentId) return empty;
    return { ok: true, kind, agentId, ts };
  }
  if (kind === "automation") {
    return { ok: true, kind, jobId, agentId, ts };
  }
  return empty;
}

/**
 * 通知点开时要传给 notify.ps1 的跳转环境变量字段。
 * 会话跳转不走这里（还是原来的 TXS_SESSION_ID 那条链路）。
 *
 * @param {{kind:string, agentId?:string, jobId?:string}} [jump]
 * @returns {{TXS_JUMP_KIND?:string, TXS_JUMP_AGENT?:string, TXS_JUMP_JOB?:string}}
 */
export function jumpEnvFields(jump) {
  if (!jump || typeof jump !== "object") return {};
  const kind = text(jump.kind).toLowerCase();
  if (kind === "casual") {
    const agentId = text(jump.agentId);
    if (!agentId) return {};
    return { TXS_JUMP_KIND: "casual", TXS_JUMP_AGENT: agentId, TXS_JUMP_JOB: "" };
  }
  if (kind === "automation") {
    return {
      TXS_JUMP_KIND: "automation",
      TXS_JUMP_AGENT: text(jump.agentId),
      TXS_JUMP_JOB: text(jump.jobId)
    };
  }
  return {};
}
