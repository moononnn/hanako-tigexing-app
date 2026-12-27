// 提个醒 · App 版入口（核心链路）
//
// 从 legacy 插件迁过来。这一版包含核心链路：
//   订阅总线 → 判断该不该提醒 → 组装文案 → 弹通知
//
// 弹窗走两条腿：先自己拉 PowerShell（保住伙伴头像、专属音效、自定义来源名），
// 脚本未确认提交时退回宿主通知；提交成功仍不保证 Windows 显示横幅。
//
// 还没搬的：子伙伴提醒门的细粒度。

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Notifier, isInQuietHours, resolveChatTrigger, makeSnippet } from './lib/policy.js';
import { createConfigManager } from './lib/config.js';
import { deliverToast, ensureRegistration } from './lib/toast.js';
import { toastStatusFilePath } from './lib/toast-status.js';
import {
  parseTurnEnd,
  parseTurnFailure,
  parseSilentTurn,
  parseProviderError,
  parseSessionAbort,
  parseAutoRetryStart,
  parseAutoRetryEnd,
  parseActivityUpdate,
  parseSessionBackgroundTask,
  parseWaitTaskSettled,
  sessionIdFromPath,
  shouldNotifyCompletedTurn,
  isUserInitiatedAbortReason
} from './lib/event-parse.js';
import { AbnormalTurnTracker } from './lib/abnormal-state.js';
import { buildAbnormalCopy, isRetryCancelled } from './lib/abnormal-copy.js';
import {
  ActivityNotificationTracker,
  AgentNoticeWindow,
  buildActivityNotification,
  resolveActivitySessionPath,
  resolveActivityRunSessionPath
} from './lib/activity-notify.js';
import { isHanaFocused } from './lib/window-focus.js';
import { getStyle, sessionPrefix } from './lib/style.js';
import { BackgroundTaskTracker } from './lib/background-tasks.js';
import { DeferredTurns } from './lib/deferred-turns.js';
import { WaitDebtTracker, parseWaitDebt } from './lib/wait-debt.js';
import { resolveAgentAvatar } from './lib/agent-avatar.js';
import { listSounds, resolveSound } from './lib/sounds.js';
import { normalizeSessionPath, parseSessionIdentity, resolveSessionTitleWithRetry } from './lib/session-title.js';
import {
  codeMarker,
  createSessionMetaResolver,
  isCodeSession,
  pickSoundId,
  pickStyleId,
  DEFAULT_QUERY_TIMEOUT_MS,
  PROBE_QUERY_TIMEOUT_MS
} from './lib/session-kind.js';
import { createSessionIdCache } from './lib/session-id-cache.js';
import { createStreamingProbe } from './lib/session-context-probe.js';
import { createRefineModelConfig } from './lib/refine-model.js';
import { buildNotificationCopy, buildCasualCopy } from './lib/notification-copy.js';
import { clipCodePoints } from './lib/text-clip.js';
import { createFocusNotificationHandler, FOCUS_NOTIFY_SERVICE } from './lib/focus-notify.js';
import { appendDebugLog, isDebugNoisyEvent } from './lib/debug-log.js';
import { SessionParticipation } from './lib/session-participation.js';
import {
  parseCasualEntry,
  isAgentCasualMessage,
  casualEntryText,
  CasualTurnTracker,
  decideCasualNotify,
  HostNoticeMemory,
  CasualUnreadTracker,
  CasualEntryMemory,
  CASUAL_ENTRY_STALE_MS,
  CASUAL_MARKER,
  CASUAL_SETTLE_MS
} from './lib/casual-notify.js';

export const name = 'tigexing-app';

const APP_ID = 'tigexing-app';
const ACTIVITY_NOTIFICATION_GRACE_MS = 1500;
// 后台任务收齐后不立即补发，先静置这么久：收齐几乎总是「要接着干」的前一秒
// （实测：收齐到新回合开工只隔 95 毫秒），立刻弹就是提前报完成。
// 这段时间里窗口又开工，就说明那不是收尾，补发作废——伙伴接下来自己会产出真结论。
const DEFERRED_FLUSH_GRACE_MS = 5000;
// 发一条完成提醒之前，整个窗口要先安静这么久。
// Code 窗口里的活是拆成一节一节干的：说一句、调一次工具、再说一句，
// 每两节之间都会有一次 turn_end，下一节开工前那段空档从事件上看就是「闲着」。
// 只看「工人忙不忙」会被这种空档骗过去，把中间那句进度话当成收工弹出去
// （2026-12-07 实机：21:27:37 那句「首个结论回来啦」一路被压，21:30:37 撞进两节中间的空档补发了，
// 那时活还有一半，文案也早过期三分钟）。
// 要的是「整个窗口停下来」，不是「这一轮说完」。
// turn_end 只管这一条消息写完，工具循环里每条都发；
// 真正「这一整轮跑完了、不会再自己接着干」是 agent_settled。
// 所以 Code 窗口等这一轮的 agent_settled 再发，它通常比文案润色还先到，几乎不拖；
// 宿主万一没发（异常中断、老版本），等满 SETTLE_FALLBACK_MS 照发，不把提醒压死。
// 只对 Code 窗口要：聊天页一段话就是全部。
const SETTLE_FALLBACK_MS = 90000;
// 宿主把「这一轮还在流式输出」明确报出来（session_status.isStreaming）。
// turn_end 只说明后端把这条消息写完了，界面上可能还在一个字一个字地吐：
// 长回复渲染慢时，通知会比最后一个字还早到。
// 这个状态超过这么久没再刷新就作废，免得漏收一次 false 把提醒永久压住。
const STREAM_BUSY_STALE_MS = 120000;
// 安装目录从模块自身位置推：入口就在应用根，lib/notify.ps1 在它下面。
const INSTALL_DIR = path.dirname(fileURLToPath(import.meta.url));
// 找不到伙伴头像时的兜底脸（notify.ps1 里也有一份同样的兜底）
const APP_ICON = path.join(INSTALL_DIR, 'assets', 'icon.png');

// 通知落地的依赖注入点。生产环境留空 = 直接 spawn PowerShell；
// 端到端测试注入假 spawn，避免单测真的弹系统通知。
export const toastDependencies = {
  dependencies: undefined,
  // 注入一个自定义 tracker（自定义 TTL）用于测兜底路径；为空即默认 10 分钟。
  backgroundTasks: null,
  // 同上：注入自定义「叫醒欠账」tracker（自定义 TTL）用于测它的兵底路径。
  waitDebt: null,
  // 补发静默期（毫秒）。null/未设=默认；测试可注入短值。
  deferredFlushGraceMs: null,
  // 闲聊一轮气泡的结算窗口（毫秒）。null/未设=默认；测试可注入短值。
  casualSettleMs: null,
  // 暂缓通知的回看间隔（毫秒）。null/未设=默认 15 秒；测试可注入短值。
  heldRetryMs: null,
  // 暂缓通知最多等几次；等超了带实情照样发，绝不丢。
  heldMaxTries: null,
  // Code 窗口发完成提醒前的兜底等待（毫秒）。null/未设=默认 90 秒；测试可注入短值。
  settleFallbackMs: null,
};

/**
 * HANA_HOME 在 App 里取不到环境变量。优先用宿主提供的 dataDir 回推，
 * 安装目录作为没有 dataDir 时的兜底；这里只拼资源路径，盘外读取必须走 ResourceIO。
 */
export function resolveHanaHome(dataDir, installDir = INSTALL_DIR) {
  if (process.env.HANA_HOME) return path.resolve(process.env.HANA_HOME);
  if (dataDir) return path.resolve(dataDir, '..', '..');
  return path.resolve(installDir, '..', '..');
}

export async function apply(ctx) {
  if (!ctx?.dataDir) throw new Error('提个醒需要宿主提供应用数据目录');

  // 把注入的依赖快照进本次实例的局部变量。
  // 原来直接读模块级 toastDependencies：测试并行跑时，一个文件把依赖置空，
  // 另一个文件正在跑就跟着失灵（表现为通知莫名不弹）。
  const deps = { ...toastDependencies };

  const dataDir = ctx.dataDir;
  const log = ctx.logger;
  const dbg = (line) => appendDebugLog(dataDir, line);

  // 伙伴头像的资源路径从 HANA_HOME 推算，盘外读取走 ResourceIO。
  const hanaHome = resolveHanaHome(dataDir);
  const agentsHome = path.join(hanaHome, 'agents');

  dbg('应用版启动，dataDir=' + dataDir);
  dbg('HANA_HOME 推算为 ' + hanaHome);

  // ── 方言风格联动 ──
  // 装了独立的「说方言」应用，就挂上它的方言风格和「学我说话」；
  // 没装就空注册，其他内置风格照常。赶在路由注册前挂好，设置页打开就能看到。
  try {
    const { setupExtraStyles } = await import('./lib/dialect-links.js');
    const extra = await setupExtraStyles(hanaHome, {
      resources: ctx.resources,
      onWarn: (message) => dbg('方言联动：' + message)
    });
    dbg(extra ? `方言风格已挂载：${extra.styles.length} 套` : '未检测到「说方言」应用，方言风格不挂载');
  } catch (error) {
    dbg('方言风格挂载失败：' + (error?.message || error));
  }

  // 宿主 sess_xxx 的记忆。事件里给的 sessionId 是会话文件名，按它问 session:get 必然 404；
  // 真正的 sess_xxx 只藏在成功回包里。记下来之后下一回合直接用它查，重启也还在。
  const sessionIdCache = createSessionIdCache(dataDir, { log: dbg });
  void sessionIdCache.load();

  // 开发期状态观测：lib/state-probe.js 不进正式包（云端打包时被剔除），
  // 缺文件就跳过，不影响提醒。开关是 dataDir/tigexing/probe.flag。
  // 它在记「一个会话到底什么时候真的停下来」：session_status 的 isStreaming、
  // agent_start/agent_end/agent_settled、turn_end 这些边界事件都落盘。
  let stateProbe = null;
  try {
    const probeModule = await import('./lib/state-probe.js');
    if (probeModule.isProbeEnabled(dataDir)) {
      stateProbe = new probeModule.StateProbe(dataDir);
      dbg('状态探针已挂 → ' + path.join(dataDir, 'tigexing', 'probe-state.jsonl'));
    }
  } catch (error) {
    if (String(error?.code) !== 'ERR_MODULE_NOT_FOUND') {
      dbg('状态探针未挂：' + (error?.message || error));
    }
  }

  // ── 伙伴显示名 ──
  // 应用读不到 Hana 的目录，走总线请求；漏 scope 会静默返空，必须带。
  let agentNames = {};
  let agentRoster = [];
  async function readAgentRoster() {
    const res = await ctx.bus.request('agent:list', { scope: 'all' }, { timeout: 5000 });
    const rows = Array.isArray(res?.agents) ? res.agents.filter((row) => row && typeof row.id === 'string' && row.id.trim()) : [];
    agentRoster = rows;
    const map = {};
    for (const row of rows) map[row.id] = row.name || row.id;
    if (Object.keys(map).length) agentNames = map;
    return rows;
  }
  async function refreshAgents() {
    try {
      return await readAgentRoster();
    } catch (error) {
      dbg('伙伴名单拉取失败：' + (error?.message || error));
      return null;
    }
  }
  const agentName = (id) => agentNames[id] || id;

  /**
   * 取伙伴显示名，拿不到名单时先把名单补上再取。
   *
   * 闲聊消息可能在名单拉回来之前就到（应用装载后才预热名单）：
   * 那时直接取名字只会拿到原始 id（标题里出现「hanako」而不是「小花」）。
   * 这里等一次名单，读完还是拿不到才退回 id。
   */
  async function agentNameFor(id) {
    const known = agentNames[id];
    if (known) return known;
    await refreshAgents();
    return agentNames[id] || id;
  }

  // ── 运行时状态 ──
  const timers = new Map();
  const participation = new SessionParticipation({
    dataDir,
    onError: (error) => dbg('参与记录保存/恢复失败：' + (error?.message || error))
  });
  dbg(`真实用户参与记录恢复 count=${participation.sessions.size}`);
  const backgroundTasks = deps.backgroundTasks || new BackgroundTaskTracker();
  const deferredTurns = new DeferredTurns();
  // 「叫醒还欠着」单独记账与暂存：它和后台任务的收齐时机完全不同，混用会互相误取。
  const waitDebt = deps.waitDebt || new WaitDebtTracker();
  // 待补发的回合：会话 id -> { timer, info }。静默期内开工则取消并丢弃。
  const pendingFlushes = new Map();

  // 每个会话最近一次开工 / 收工的时间戳。开工晚于收工 = 现在正忙着。
  // 判定「说完了」到真正发出去之间隔着分区查询、文案润色、头像与音效读取，
  // 慢的时候能拖一分钟；这期间窗口又开工了，那条「回你啦」就不该现在弹
  // （2026-10-26 实机：判定后 61 秒才发出，窗口早进了下一轮）。
  // 不用「判定之后有没有开过工」：那样一旦开过工就永远判忙，缓下的通知再也发不出去。
  const turnStarts = new Map();
  const turnEnds = new Map();
  // 会话级的「还在流式输出」时刻：session_status 报 isStreaming=true 记一笔，
  // 报 false 清掉。它比 turn_end 更贴近「这个窗口眼下还在动」。
  const streamingSessions = new Map();
  // 每个会话最新一次「完成回合」的序号。
  // 用来判暂缓的那条是不是已经被更新的回响顶掉了：
  // 补发要走会话查询和文案润色，慢的时候这中间会来新回响，
  // 光看「暂存表里还有没有」不够——新回响要等它自己走到发送那一步才会来清表。
  const turnSeqBySession = new Map();
  let turnSeq = 0;
  // 每个会话最后一次「有任何动静」的时刻：回合开工/收工、界面出字、后台任务、
  // 用户发言都算。只用于诊断，不再当发提醒的门槛。
  const lastActivityAt = new Map();
  // 每个会话最后一次 agent_settled：宿主宣告「这一整轮跑完了」。
  // Code 窗口靠它判「整个窗口停下」，比「安静了多少秒」准得多。
  const lastSettledAt = new Map();
  // 缓命发提醒前的两道判据：Code 窗口要等 agent_settled；测试可注入短兜底时长。
  const settleFallbackMs = Number(deps.settleFallbackMs) > 0
    ? Number(deps.settleFallbackMs)
    : SETTLE_FALLBACK_MS;

  /** 记一笔「这个会话刚动过」 */
  function noteSessionActivity(sessionId) {
    const sid = String(sessionId || '').trim();
    if (sid) lastActivityAt.set(sid, Date.now());
  }

  /** 离上一次动静隔了多久；没记录过返回 Infinity（当它一直很安静） */
  function quietFor(sessionId) {
    const at = lastActivityAt.get(String(sessionId || '').trim()) || 0;
    return at ? Date.now() - at : Infinity;
  }

  /**
   * Code 窗口这一轮到底收束了没有。
   * 收工之后拿到过 agent_settled = 真完了；一直没拿到就等兜底时长，不把提醒压死。
   */
  function settledAfterTurnEnd(sessionId, endedAt) {
    if (!endedAt) return true; // 没有收工记录（异常链路），别多管
    if ((lastSettledAt.get(String(sessionId || '').trim()) || 0) >= endedAt) return true;
    return Date.now() - endedAt >= settleFallbackMs;
  }

  /** 记下这个会话完成了一轮，返回这轮的序号 */
  function noteTurnEnd(sessionId) {
    const seq = ++turnSeq;
    if (sessionId) turnSeqBySession.set(sessionId, seq);
    return seq;
  }
  /** 这个会话现在是不是还忙着；返回原因，空串表示闲着 */
  function sessionBusyReason(sessionId) {
    const start = turnStarts.get(sessionId) || 0;
    const end = turnEnds.get(sessionId) || 0;
    const streamedAt = streamingSessions.get(sessionId) || 0;
    if (streamedAt && Date.now() - streamedAt > STREAM_BUSY_STALE_MS) {
      streamingSessions.delete(sessionId);
      dbg(`流式状态太久没刷新，作废 session=${sessionId}`);
    }
    dbg(`忙闲判定 session=${sessionId} start=${start} end=${end} streaming=${streamedAt ? 'yes' : 'no'}`);
    if (start > end) return '窗口又开工';
    if (streamedAt) return '界面还在出字';
    if (backgroundTasks.has(sessionId)) return '后台任务又开始';
    if (waitDebt.has(sessionId)) return '又在等后台结果';
    return '';
  }

  // 暂缓发出的通知。判定过时不能丢——每个回合都得有回响；
  // 成品（标题/正文/头像/音效）先缓在这里，等会话真正安静了再发。
  // 窗口一直静不下来（Code 页长任务就是这样）：扣到上限直接作废，不硬塞一句「等太久了」。
  // 那种硬发出去的多半是过时的进度话，比不发还烦（2026-12-05 实机同一个窗口连弹两次）。
  const heldToasts = new Map();
  const HELD_RETRY_MS = 15000;
  const HELD_MAX_TRIES = 20; // 15 秒 × 20 约 5 分钟，到点作废
  // 测试可以注入更短的回看间隔与更少的尝试次数，不必真等五分钟。
  const heldRetryMs = Number(deps.heldRetryMs) > 0
    ? Number(deps.heldRetryMs)
    : HELD_RETRY_MS;
  const heldMaxTries = Number(deps.heldMaxTries) > 0
    ? Number(deps.heldMaxTries)
    : HELD_MAX_TRIES;
  // 排队中的新回合最长让位几次。15 秒一次，三次 ≫ 落字等待（默认 15 秒），
  // 但总有上限：等再久也得自己出声，不能因为对方一直排着队就永远不会弹。
  const HELD_YIELD_MAX_TRIES = 3;

  function holdStaleToast({ sessionId, sessionPath, payload, reason, kind, turnSeq, sessionKey, sessionTitle, endedAt, needSettle }) {
    const previous = heldToasts.get(sessionId);
    if (previous?.timer) clearTimeout(previous.timer);
    if (previous) dbg(`暂缓的通知被后一条接替 session=${sessionId}`);
    const hold = {
      sessionId, payload, reason, kind, tries: 0, yieldTries: 0, timer: null, turnSeq: turnSeq ?? 0,
      // 补发前还要问一次宿主「现在还在出字吗」，得留着会话路径。
      sessionPath: String(sessionPath || ''),
      // 补发前要不要等 agent_settled：Code 窗口要，聊天窗口不要。
      needSettle: needSettle === true,
      endedAt: Number(endedAt) || 0,
      // 扣着的时候会话可能改了名：记下当时用的标题，补发前换最新的。
      sessionKey, sessionTitle
    };
    heldToasts.set(sessionId, hold);
    dbg(`通知暂缓（${reason}），等窗口静下来再补 session=${sessionId} kind=${kind}`);
    scheduleHeldRetry(sessionId);
    return hold;
  }

  function scheduleHeldRetry(sessionId) {
    const hold = heldToasts.get(sessionId);
    if (!hold || hold.timer) return;
    hold.timer = setTimeout(() => {
      hold.timer = null;
      void releaseHeldToast(sessionId);
    }, heldRetryMs);
    hold.timer.unref?.();
  }

  /**
   * 丢弃暂缓通知。
   * kind 给了就只丢那一种：失败提醒（kind=failure）和完成提醒（first/append）不能混着丢。
   */
  function dropHeldToast(sessionId, reason, kind) {
    const hold = heldToasts.get(sessionId);
    if (!hold) return null;
    if (kind && hold.kind !== kind) return null;
    if (hold.timer) clearTimeout(hold.timer);
    hold.timer = null;
    heldToasts.delete(sessionId);
    dbg(`丢弃暂缓通知（${reason}）session=${sessionId}`);
    return hold;
  }

  /** 新那条没送出去：把刚让位的旧提醒接回来，等下一轮再试，不让两个一起消失 */
  function restoreHeldToast(hold) {
    if (!hold) return;
    if (heldToasts.has(hold.sessionId)) return; // 已有别的在等，别盖掉
    // 新那条没送成，这条顶上来代表最新这次回响：序号跟着走，
    // 否则下一轮回看会把它当成「已经被顶掉」再丢一次（实机日志里就是这个下场）。
    hold.turnSeq = turnSeqBySession.get(hold.sessionId) || hold.turnSeq;
    heldToasts.set(hold.sessionId, hold);
    dbg(`新提醒没送出去，接回暂缓的那条 session=${hold.sessionId}`);
    scheduleHeldRetry(hold.sessionId);
  }

  /** 扣着的时候会话可能改了名：补发前把标题里的旧前缀换成最新的，别把旧名字又报一遍 */
  function withLatestSessionTitle(hold) {
    const key = hold.sessionKey;
    const latest = key ? sessionTitlesByPath.get(key) : '';
    if (!latest || latest === hold.sessionTitle) return hold.payload;
    const oldPrefix = sessionPrefix(hold.sessionTitle || '');
    if (!oldPrefix) return hold.payload;
    const at = hold.payload.title.indexOf(oldPrefix);
    if (at < 0) return hold.payload;
    return {
      ...hold.payload,
      title: hold.payload.title.slice(0, at) + sessionPrefix(latest) + hold.payload.title.slice(at + oldPrefix.length)
    };
  }

  /** 到点回看：还忙着就继续等；静了才发；一直静不下来就作废，不硬塞过时的话 */
  async function releaseHeldToast(sessionId) {
    const hold = heldToasts.get(sessionId);
    if (!hold) return;
    hold.tries += 1;
    // 「这一轮说完了」不等于「整个窗口停下了」：Code 窗口等 agent_settled。
    let stale = sessionBusyReason(sessionId);
    if (!stale && hold.needSettle && !settledAfterTurnEnd(sessionId, hold.endedAt)) {
      stale = `还没等到 agent_settled（收工后 ${Math.round((Date.now() - hold.endedAt) / 1000)}s）`;
    }
    if (!stale && hold.sessionPath) {
      const known = knownHostSessionId(hold.sessionPath);
      const streaming = await probeStreaming({ sessionPath: hold.sessionPath, knownSessionId: known });
      if (streaming === true) stale = '宿主说还在出字';
    }
    if (stale) {
      if (hold.tries < heldMaxTries) {
        scheduleHeldRetry(sessionId);
        return;
      }
      // 扣到上限还没静：这条已经过时了。窗口还在动，说明后面一定还有真结论，
      // 与其把半句进度话塞出去，不如作废，等真收尾那轮自己弹。
      if (hold.timer) clearTimeout(hold.timer);
      heldToasts.delete(sessionId);
      dbg(`暂缓通知扣太久，作废 session=${sessionId} tries=${hold.tries} reason=${stale}`);
      return;
    }
    const payload = withLatestSessionTitle(hold);
    try {
      // 发送前再确认一次：这轮是不是已经被更新的回响顶掉了。
      // 之前只查「暂存表里还有没有」，但新回响要等它自己走到发送那一步才会来清表，
      // 那之前旧条目就补发出去了 —— 结果两条都弹，
      // 而且先弹的是上一轮的话（「中间汇报」），把「这才是结论」挤掉。
      // 现在用完成回合的序号来判：序号比暂缓时新，说明有新回响，旧的让位。
      // 新一轮已经确认是收尾、正排着队等补发（Code 窗口的落字等待、后台任务收齐后的静默期）：
      // 先让位，但票不撕——它真发出去了，那边会顺手把这条清掉；
      // 它最后没发出去，排队结束之后这条自己补上，两头都不落空。
      // 让位有上限：排再久也得自己出声，不能因为对方一直排着就永远不弹。
      // 2026-12-02 16:39 实机：同一个 Code 窗口 16:39:43 先弹上一轮的「🎉」、16:39:59 又弹这轮的「✨」。
      if (pendingFlushes.has(sessionId) && hold.yieldTries < HELD_YIELD_MAX_TRIES) {
        hold.yieldTries += 1;
        dbg(`排队中的新回合还没发，先让位再等 session=${sessionId} yield=${hold.yieldTries}`);
        scheduleHeldRetry(sessionId);
        return;
      }
      const current = heldToasts.get(sessionId);
      const latestSeq = turnSeqBySession.get(sessionId) || 0;
      if (!current || current !== hold || (hold.turnSeq && latestSeq > hold.turnSeq)) {
        dbg(`暂缓通知已被新回响接替，不再补发 session=${sessionId} tries=${hold.tries}`);
        if (current === hold) heldToasts.delete(sessionId);
        return;
      }
      heldToasts.delete(sessionId);
      const via = await notify(payload);
      dbg(`暂缓通知补发 session=${sessionId} tries=${hold.tries} via=${via} title=${payload.title}`);
    } catch (error) {
      heldToasts.delete(sessionId);
      dbg('暂缓通知补发失败：' + (error?.message || error));
    }
  }

  const flushGraceMs = Number(deps.deferredFlushGraceMs) > 0
    ? Number(deps.deferredFlushGraceMs)
    : DEFERRED_FLUSH_GRACE_MS;

  // 只管定时器，不碰暂存：暂存的归属在 turn_start / 会话关闭那里统一处理。
  // 返回值是被取消的那一轮（含 turn_end 原始信息），调用方要决定是丢掉还是接着处理。
  function cancelPendingFlush(sessionId, reason) {
    const sid = String(sessionId || '').trim();
    const pending = pendingFlushes.get(sid);
    if (!pending) return null;
    clearTimeout(pending.timer);
    pendingFlushes.delete(sid);
    dbg(`补发取消（${reason}）session=${sid}`);
    return pending.info || null;
  }

  function scheduleDeferredFlush(info, sessionId, delayMs) {
    const sid = String(sessionId || '').trim();
    cancelPendingFlush(sid, '重新排期');
    const wait = Number(delayMs) > 0 ? Number(delayMs) : flushGraceMs;
    const timer = setTimeout(() => {
      // 异常不能变成游离的未处理 Promise：旧代码这行在总线回调的 try/catch 里，
      // 搬进 setTimeout 后没人接，通知失败会静默无痕。
      void handleTurnEnd(info, { deferred: true }).catch((error) => {
        dbg('补发异常：' + (error?.stack || error?.message || error));
        log?.error?.('[提个醒] 补发异常', { error: error?.message || error });
      }).finally(() => {
        pendingFlushes.delete(sid);
      });
    }, wait);
    timer.unref?.();
    pendingFlushes.set(sid, { timer, info });
    dbg(`后台任务收齐，${wait}ms 静默期后再补发 session=${sid}`);
  }
  const activityNotifications = new ActivityNotificationTracker();
  // 任务自己刚弹过的提醒：同一伙伴在这个窗口内已经发过一条，完成通知就不补了。
  const agentNoticeWindow = new AgentNoticeWindow();
  const sessionIdsByPath = new Map();
  const sessionTitlesByPath = new Map();

  function rememberSession(session) {
    const key = normalizeSessionPath(session?.path || session?.sessionPath);
    if (!key) return;
    const sessionId = String(session?.sessionId || '').trim();
    const title = typeof session?.title === 'string' ? session.title.trim() : '';
    if (sessionId) {
      sessionIdsByPath.set(key, sessionId);
      // 落一份盘：App 重启（也就是宿主重启）之后内存全空，那时候最需要这个。
      sessionIdCache.set(session?.path || session?.sessionPath, {
        sessionId,
        title,
        namespace: session?.namespace
      });
    }
    if (title) sessionTitlesByPath.set(key, title);
  }

  /** 这个会话在宿主那边的 id（sess_xxx）：内存里没有就翻落盘记忆。 */
  function knownHostSessionId(sessionPath) {
    const key = normalizeSessionPath(sessionPath);
    if (!key) return '';
    const fromMemory = sessionIdsByPath.get(key);
    if (fromMemory) return fromMemory;
    const fromDisk = sessionIdCache.get(sessionPath)?.sessionId || '';
    if (fromDisk) sessionIdsByPath.set(key, fromDisk);
    return fromDisk;
  }

  /** 记下一次成功的分区查询：宿主 id 落内存 + 落盘，标题顺手记住。 */
  function rememberSessionMeta(sessionPath, meta) {
    const key = normalizeSessionPath(sessionPath);
    if (!key || !meta?.sessionId) return;
    sessionIdsByPath.set(key, meta.sessionId);
    sessionIdCache.set(sessionPath, meta);
    if (meta.title) sessionTitlesByPath.set(key, meta.title);
  }

  async function refreshSessionTitleIndex() {
    try {
      const result = await ctx.bus.request(
        'session:list',
        { scope: 'all', lifecycle: 'active' },
        { timeout: 10000 }
      );
      for (const session of result?.sessions || []) rememberSession(session);
      dbg(`活跃会话标题索引预热完成 count=${sessionTitlesByPath.size}`);
    } catch (error) {
      dbg('活跃会话标题索引预热失败：' + (error?.message || error));
    }
  }

  // ── 配置 ──
  const config = createConfigManager({ dataDir, pluginId: APP_ID, log });
  // 分区判断：Code 页窗口的会话不在 session:list 里，只能按 id / 路径单查。
  const resolveSessionMeta = createSessionMetaResolver({ bus: ctx.bus, debug: dbg });
  // 流式状态：我们靠事件推的那份可能漏条目，发提醒前用宿主的 session:context 再问一次。
  const probeStreaming = createStreamingProbe({ bus: ctx.bus, debug: dbg });
  const refineModelConfig = createRefineModelConfig({ ctx, dataDir });
  const notifier = new Notifier(config.get());
  // 最近一次投递结果落在这里，设置页据此提示「现在是本体代发的」并给出修法。
  const toastStatusFile = toastStatusFilePath(dataDir);

  // ── 弹窗：两条腿 ──
  async function deliverNotification({ title, body, icon, sound, duration, style, sessionId, sessionPath, agentId, jump }) {
    return deliverToast({
      pluginDir: INSTALL_DIR, title, message: body, style, icon, sound, duration, sessionId, sessionPath, agentId, jump, log,
      statusFile: toastStatusFile
    }, (input) => ctx.notifications.show(input), { ...deps.dependencies, debug: dbg });
  }
  async function notify(options) {
    return (await deliverNotification(options)).via;
  }

  async function listFocusSoundFiles(customDir) {
    if (!customDir) return listSounds(dataDir, '');
    const result = await ctx.resources.list({ kind: 'local-file', path: customDir });
    const entries = Array.isArray(result)
      ? result
      : result?.entries || result?.items || result?.children || result?.files || [];
    if (!Array.isArray(entries)) return [];
    const allowed = new Set(['.wav', '.mp3', '.m4a', '.aac']);
    return entries
      .map((entry) => typeof entry === 'string' ? entry : entry?.name || entry?.path || entry?.fileName || '')
      .map((name) => path.basename(String(name)))
      .filter((name) => allowed.has(path.extname(name).toLowerCase()))
      .sort();
  }

  async function focusNotificationPlanHelpers({ agentId, cfg }) {
    const requestedSound = agentId ? (cfg.agentSounds || {})[agentId] || 'default' : 'default';
    let approvedCustomSound = null;
    if (cfg.soundDir && requestedSound !== 'default' && requestedSound !== 'silent') {
      try {
        const files = await listFocusSoundFiles(cfg.soundDir);
        if (files.includes(requestedSound)) {
          const candidate = resolveSound(dataDir, requestedSound, cfg.soundDir, { allowExternal: true });
          const stat = candidate ? await ctx.resources.stat({ kind: 'local-file', path: candidate }) : null;
          if (stat?.exists && !stat.isDirectory) approvedCustomSound = candidate;
        }
      } catch (error) {
        dbg('专注提醒音效未能读取：' + (error?.message || error));
      }
    }
    return {
      resolveSoundFile: (file) => cfg.soundDir
        ? (file === requestedSound ? approvedCustomSound : null)
        : resolveSound(dataDir, file, ''),
      resolveAgentAvatar: () => null,
    };
  }

  function registerFocusNotificationService() {
    if (typeof ctx.bus?.handle !== 'function') {
      dbg('专注通知服务未注册：宿主没有 bus.handle');
      return;
    }
    try {
      const handler = createFocusNotificationHandler({
        getConfig: () => config.get(),
        getAgents: readAgentRoster,
        getCachedAgents: () => agentRoster,
        getPlanHelpers: focusNotificationPlanHelpers,
        resolveAvatar: (agentId) => resolveAgentAvatar(agentsHome, agentId, { resources: ctx.resources }),
        deliver: (toast) => deliverNotification({
          title: toast.title, body: toast.message, icon: toast.icon,
          sound: toast.sound, duration: toast.duration, style: toast.style,
        }),
        log,
      });
      ctx.bus.handle(FOCUS_NOTIFY_SERVICE, async (payload, caller) => {
        const result = await handler(payload, caller);
        if (result.suppressed) dbg(`拾光记专注通知按设置拦下 reason=${result.reason}`);
        else dbg(`拾光记专注通知提交 sent=${result.sent} via=${result.via || 'none'} style=${result.styleId || 'default'}`);
        return result;
      }, { allowCrossApp: true });
      dbg('拾光记专注通知服务已注册');
    } catch (error) {
      log?.warn?.('[提个醒] 拾光记专注通知服务未注册', { code: String(error?.code || 'unknown').slice(0, 64) });
    }
  }
  registerFocusNotificationService();


  // ── 组装并弹一条 ──
  async function doToast(decision, toastStyle, copyOverride) {
    const cfg = config.get();
    // 先弄清这条提醒是普通窗口还是 Code 页窗口：它同时决定标题记号、文案风格和音效。
    // 查不到就按普通窗口走，绝不让一次查询失败拖住或丢掉提醒。
    const metaQuery = {
      sessionId: decision.sessionId,
      sessionPath: decision.sessionPath,
      knownSessionId: knownHostSessionId(decision.sessionPath)
    };
    let sessionMeta = await resolveSessionMeta({ ...metaQuery, timeoutMs: DEFAULT_QUERY_TIMEOUT_MS });
    // 宿主卡一下就会超时，超时不是结论：绕开缓存再补一次查询。
    // 只补一次，仍旧查不到才按普通窗口发 —— 宁可少标一个记号，不能误标。
    if (sessionMeta.empty) {
      const retried = await resolveSessionMeta({ ...metaQuery, force: true, timeoutMs: DEFAULT_QUERY_TIMEOUT_MS });
      dbg(`会话分区补查${retried.empty ? '仍未获' : '成功'} session=${decision.sessionId || 'unknown'}`);
      if (!retried.empty) sessionMeta = retried;
    }
    rememberSessionMeta(decision.sessionPath, sessionMeta);
    // 点通知跳回来要用宿主的 sess_xxx：事件里的 decision.sessionId 是会话文件名，
    // 拿文件名去 hana.sessions.focus 会被宿主拒（"The requested session does not exist."）。
    // 分区查询回包里带的就是真 id，缓存里翻不到时再用已经记下的那个。
    const hostSessionId = String(sessionMeta.sessionId || knownHostSessionId(decision.sessionPath) || '').trim();
    const sessionNamespace = sessionMeta.namespace;
    const inCode = isCodeSession(sessionNamespace);
    const styleId = pickStyleId({
      inCode,
      agentId: decision.agentId,
      codeStyles: cfg.agentCodeStyles,
      styles: cfg.agentStyles
    });
    const style = getStyle(styleId);

    // 跟旧版一致：先生成通知正文，再读取会话标题，给宿主异步起名留时间。
    const copy = copyOverride || await buildNotificationCopy({
      enabled: cfg.refineEnabled,
      modelConfig: refineModelConfig,
      style,
      kind: decision.kind,
      agentName: decision.agentName,
      snippet: decision.snippet,
      refineText: decision.refineText,
      notice: decision.notice,
      count: decision.count,
      onDebug: dbg
    });
    const sessionKey = normalizeSessionPath(decision.sessionPath);
    let sessionTitle = sessionTitlesByPath.get(sessionKey) || sessionMeta.title || await resolveSessionTitleWithRetry({
      bus: ctx.bus,
      sessionPath: decision.sessionPath,
      sessionId: sessionIdsByPath.get(sessionKey),
      agentId: decision.agentId,
      onResolved: rememberSession,
      onError: (error) => dbg('会话标题查询失败：' + (error?.message || error))
    });
    // 查询期间可能收到自动起名/手动改名事件，不丢掉刚到的真实标题。
    sessionTitle = sessionTitlesByPath.get(sessionKey) || sessionTitle;
    // Code 窗口的记号紧贴标题最前面，比会话标题更能一眼认出「这是代码窗口那边收工了」。
    const title = codeMarker(sessionNamespace) + sessionPrefix(sessionTitle) + copy.title;
    const body = copy.body;
    if (copy.refineError) {
      dbg('文案润色失败，回退规则版：' + (copy.refineError?.message || copy.refineError));
    }
    // 记录实际交付正文与来源，不能只凭 JSON 可解析就宣布效果成功。
    const refineConfig = refineModelConfig.getConfig();
    dbg('通知文案 ' + JSON.stringify({
      style: styleId, refined: copy.refined, sessionTitle: sessionTitle || null,
      namespace: sessionNamespace || null, inCode,
      inputChars: (decision.refineText || decision.snippet || '').length,
      snippet: decision.snippet, body,
      source: copy.refined ? (refineConfig.modelSource || 'agent') : 'rule',
      provider: copy.refined ? refineConfig.hanaModel?.providerId : undefined,
      model: copy.refined ? refineConfig.hanaModel?.modelId : undefined
    }));

    // ResourceIO 只列出获准的头像文件名；Toast 子进程读取返回路径，失败时退应用图标。
    let avatar = APP_ICON;
    try {
      avatar = await resolveAgentAvatar(agentsHome, decision.agentId, {
        resources: ctx.resources
      }) || APP_ICON;
    } catch (error) {
      dbg('伙伴头像读取失败：' + (error?.message || error));
    }

    const soundCfg = pickSoundId({
      inCode,
      agentId: decision.agentId,
      codeSounds: cfg.agentCodeSounds,
      sounds: cfg.agentSounds
    });
    let sound;
    if (soundCfg === 'silent') sound = 'silent';
    else if (soundCfg && soundCfg !== 'default') {
      sound = resolveSound(dataDir, soundCfg, cfg.soundDir, { allowExternal: !!cfg.soundDir }) || undefined;
      if (sound && cfg.soundDir) {
        try {
          const stat = await ctx.resources.stat({ kind: 'local-file', path: sound });
          if (!stat?.exists || stat.isDirectory) sound = undefined;
        } catch (error) {
          dbg('自定义音效读取未获授权或文件不可用：' + (error?.message || error));
          sound = undefined;
        }
      }
    }

    // 生成文案可能要几十秒（润色超时还得再等一轮）。这段时间里同一会话又收了一轮工，
    // 手里这条就成了旧回响：新的那条会自己弹，这条再弹就是把同一件事说两遍。
    // （2026-12-05 实机：01:07:05 转交的补发和 01:07:48 那轮各弹了一条，标题一样正文不同。）
    // 暂缓队列本来就有这条让位规则（holdStaleToast 里比 turnSeq），直发这条路缺了同一道闸。
    const newestSeq = turnSeqBySession.get(decision.sessionId) || 0;
    if (decision.turnSeq && newestSeq > decision.turnSeq) {
      dbg(`有更新的回响，这条让位 session=${decision.sessionId} seq=${decision.turnSeq} newest=${newestSeq}`);
      return;
    }

    // 从判定到这里，中间走完了分区查询、润色、标题、头像、音效。
    // 这段时间里会话要是又开工，这条提醒就不能现在发——但也不能丢：
    // 每个回合都得有回响，先扣在手里，等窗口真正静下来再补。
    const stale = sessionBusyReason(decision.sessionId);
    // Code 窗口里「这一轮说完」离「活干完」还远：
    // 工具循环两节之间的空档从事件上看就是闲着，得等这一轮的 agent_settled。
    const endedAt = turnEnds.get(decision.sessionId) || 0;
    const waitingSettle = inCode && !settledAfterTurnEnd(decision.sessionId, endedAt);
    // 事件推出来的「没在出字」可能潦了（漏一条 session_status 就会误判），
    // 真要发了再问宿主一次；问不到照发，不因一次查询失败把提醒压死。
    let stillStreaming = false;
    if (!stale && !waitingSettle) {
      const known = knownHostSessionId(decision.sessionPath);
      stillStreaming = (await probeStreaming({
        sessionId: decision.sessionId,
        sessionPath: decision.sessionPath,
        knownSessionId: known
      })) === true;
      if (stillStreaming) dbg(`宿主说还在出字，先压住 session=${decision.sessionId}`);
    }
    const payload = {
      title,
      body,
      icon: avatar || undefined,
      sound,
      duration: cfg.toastDuration,
      style: toastStyle === 'plain' ? 'plain' : 'icon',
      // 点通知要跳回的会话 id（宿主 sess_xxx）。拿不到就不带，点了仍是原行为。
      sessionId: hostSessionId || undefined,
      // 宿主侧接收器（本机补丁）直接调导航器要用会话路径和伙伴，一起带过去。
      sessionPath: decision.sessionPath || undefined,
      agentId: decision.agentId || undefined
    };
    if (stale || waitingSettle || stillStreaming) {
      holdStaleToast({
        sessionId: decision.sessionId,
        sessionPath: decision.sessionPath,
        payload,
        reason: stale
          || (stillStreaming ? '宿主说还在出字' : `还没等到 agent_settled（收工后 ${Math.round((Date.now() - endedAt) / 1000)}s）`),
        kind: decision.kind,
        turnSeq: decision.turnSeq,
        sessionKey,
        sessionTitle,
        endedAt,
        needSettle: Boolean(waitingSettle)
      });
      return;
    }

    // 这一条成了新的回响，手里扣的旧消息就不再单独特发，免得两条撞在一起。
    // 但新这条要是没送出去（两条腿都断），让位的旧提醒要接回来，不能两个一起消失。
    const yielded = dropHeldToast(decision.sessionId, '有更新的回响了');
    let via = 'failed';
    try {
      // 会话 id 已经在 payload 里（宿主 sess_xxx）：点这条通知才能跳回它说的那一页。
      via = await notify(payload);
    } catch (error) {
      // 投递自己抛异常也要算「没送出去」：不然让位的旧提醒再也回不来，两个一起消失。
      dbg('通知投递异常：' + (error?.message || error));
      via = 'failed';
    }
    if (via === 'failed') restoreHeldToast(yielded);
    // 两条腿都失败时 via 是 failed：这时要说清没弹出来，
    // 不能只记一行「提交结果」让人以为提醒到了。
    if (via === 'failed') {
      dbg(`通知提交失败（两条腿都没成）session=${decision.sessionId} kind=${decision.kind} title=${title}`);
      log?.error?.('[提个醒] 通知未送达', { sessionId: decision.sessionId, kind: decision.kind, title });
    } else {
      dbg(`通知提交结果 session=${decision.sessionId} kind=${decision.kind} via=${via} title=${title}`);
    }
  }

  async function handleAbnormalAlert(alert) {
    const sessionId = String(alert?.sessionId || '').trim();
    if (!sessionId || !participation.has(sessionId)) {
      dbg(`异常提醒跳过：未确认真实用户参与 session=${sessionId || 'unknown'}`);
      return;
    }

    const cfg = config.get();
    if (!cfg.enabled || !cfg.abnormalEnabled) {
      dbg(`异常提醒跳过 enabled=${cfg.enabled} abnormalEnabled=${cfg.abnormalEnabled}`);
      return;
    }
    if (isInQuietHours(cfg)) {
      dbg(`异常提醒跳过：静默时段 session=${sessionId}`);
      return;
    }
    // 空返回的判定会先等一段宽限期；要是这期间后台任务或叫醒又欠上了，
    // 说明后面还有真回合要说，这条提醒就过时了，不能弹。
    if (alert?.silent === true && (backgroundTasks.has(sessionId) || waitDebt.has(sessionId))) {
      dbg(`空返回提醒已过时（后台任务/叫醒未结） session=${sessionId}`);
      return;
    }

    const reason = [alert.errorMessage, alert.finalError, alert.reason]
      .map((value) => String(value || '').trim())
      .find((value) => value && !/^(?:unknown error|\[object object\])$/i.test(value)) || '';
    const name = agentName(alert.agentId);
    const copy = buildAbnormalCopy({
      agentName: name,
      partialText: alert.text,
      errorMessage: reason,
      // 空返回不是错误，不能套「模型返回：xxx」那套文案。
      // 但有真错误原文时以错误为准，别用一个笼统的「没出声」盖掉具体原因。
      silent: alert.silent === true && !reason
    });
    dbg(`异常提醒候选 session=${sessionId} source=${alert.source || 'unknown'} reason=${copy.body}`);
    await doToast({
      sessionId,
      agentId: alert.agentId || 'unknown',
      agentName: name,
      sessionPath: alert.sessionPath || '',
      snippet: alert.text || '',
      refineText: alert.text || '',
      kind: 'failure'
    }, cfg.toastStyle, copy);
  }

  const abnormalTurns = new AbnormalTurnTracker({
    onAlert: (alert) => {
      void handleAbnormalAlert(alert).catch((error) => {
        dbg(`异常提醒处理失败：${error?.stack || error?.message || error}`);
        log?.error?.('[提个醒] 异常提醒处理失败', { error: error?.message || error });
      });
    }
  });

  async function handleActivityUpdate(activity) {
    try {
      let cfg = config.get();
      const triggerKey = activity.kind === 'scheduled' ? 'scheduledTrigger' : 'patrolTrigger';
      let trigger = cfg[triggerKey] || 'whenUnfocused';
      if (!cfg.enabled || trigger === 'never') {
        dbg(`活动提醒拦截 ${triggerKey}=${trigger} enabled=${cfg.enabled}`);
        return;
      }
      if (activity.kind === 'scheduled' && !cfg.scheduledTakeover) {
        dbg('活动提醒拦截 计划任务接管已关闭');
        return;
      }

      const activitySessionPath = resolveActivitySessionPath(
        agentsHome,
        activity.agentId,
        activity.sessionFile
      );
      // 原版完成通知可能紧跟 activity_update 到达；留出短暂窗口，让去重记录先落下。
      if (activitySessionPath) {
        await new Promise((resolve) => setTimeout(resolve, ACTIVITY_NOTIFICATION_GRACE_MS));
        cfg = config.get();
        trigger = cfg[triggerKey] || 'whenUnfocused';
        if (!cfg.enabled || trigger === 'never' || (activity.kind === 'scheduled' && !cfg.scheduledTakeover)) {
          dbg(`活动提醒等待后拦截 ${triggerKey}=${trigger} enabled=${cfg.enabled}`);
          return;
        }
        if (activityNotifications.has(activitySessionPath)) {
          dbg(`活动提醒去重 原版通知已到达 kind=${activity.kind} sessionFile=${activity.sessionFile || '无'}`);
          return;
        }
      }

      // 任务本轮已经自己弹过提醒了，就不要再补一条「完成」。
      // 用户看到的重复就是这种情况：内容提醒 + 完成提醒，两句话在说同一件事。
      if (agentNoticeWindow.active(activity.agentId)) {
        dbg(`活动提醒跳过：任务本轮已发过通知 kind=${activity.kind} agent=${activity.agentId}`);
        return;
      }

      if (trigger === 'whenUnfocused' && await isHanaFocused()) {
        dbg(`活动提醒拦截 Hana 在前台 kind=${activity.kind}`);
        return;
      }
      if (isInQuietHours(cfg)) {
        dbg(`活动提醒拦截 静默时段 kind=${activity.kind}`);
        return;
      }

      const displayName = activity.agentName === activity.agentId
        ? agentName(activity.agentId)
        : activity.agentName;
      const { title, body } = buildActivityNotification({ ...activity, agentName: displayName });

      let avatar = APP_ICON;
      try {
        avatar = await resolveAgentAvatar(agentsHome, activity.agentId, {
          resources: ctx.resources
        }) || APP_ICON;
      } catch (error) {
        dbg('活动提醒伙伴头像读取失败：' + (error?.message || error));
      }

      // 任务完成（计划任务 / 巡检）自己那一栏优先，没配就跟聊天窗口那套（v0.5.0 新增）
      const soundCfg = pickSoundId({
        inActivity: true,
        agentId: activity.agentId,
        activitySounds: cfg.agentActivitySounds,
        sounds: cfg.agentSounds
      });
      let sound;
      if (soundCfg === 'silent') sound = 'silent';
      else if (soundCfg && soundCfg !== 'default') {
        sound = resolveSound(dataDir, soundCfg, cfg.soundDir, { allowExternal: !!cfg.soundDir }) || undefined;
        if (sound && cfg.soundDir) {
          try {
            const stat = await ctx.resources.stat({ kind: 'local-file', path: sound });
            if (!stat?.exists || stat.isDirectory) sound = undefined;
          } catch (error) {
            dbg('活动提醒音效读取未获授权或文件不可用：' + (error?.message || error));
            sound = undefined;
          }
        }
      }

      // 点通知跳回这一轮跑完的窗口（定时任务的会话在 sessions/，有宿主会话号）；
      // 拿不到会话（启动前就失败、没生成 session）再退回自动化页选中这条任务。
      const runSessionPath = resolveActivityRunSessionPath(agentsHome, activity.agentId, activity.kind, activity.sessionFile);
      const runSessionId = activity.sessionId || (runSessionPath ? knownHostSessionId(runSessionPath) : '');
      const jumpOptions = runSessionId
        ? {
            sessionId: runSessionId,
            ...(runSessionPath ? { sessionPath: runSessionPath } : {}),
            agentId: activity.agentId
          }
        : (activity.jobId ? { jump: { kind: 'automation', jobId: activity.jobId, agentId: activity.agentId } } : {});
      const jumpDesc = runSessionId ? ('session:' + runSessionId) : (activity.jobId ? 'automation' : 'none');

      const via = await notify({
        title,
        body,
        icon: avatar || undefined,
        sound,
        duration: cfg.toastDuration,
        style: 'icon',
        ...jumpOptions
      });
      dbg(`活动提醒提交结果 kind=${activity.kind} status=${activity.status} agent=${activity.agentId} via=${via} jump=${jumpDesc} title=${title}`);
    } catch (error) {
      dbg(`活动提醒异常：${error?.stack || error?.message || error}`);
      log?.error?.('[提个醒] 活动提醒异常', { error: error?.message || error });
    }
  }

  function clearSessionTimer(sessionId) {
    const t = timers.get(sessionId);
    if (t) {
      clearTimeout(t);
      timers.delete(sessionId);
    }
  }

  // 合并窗口结束：把期间攒下的条数补弹一条
  function scheduleFlush(sessionId, windowMs) {
    clearSessionTimer(sessionId);
    const t = setTimeout(async () => {
      timers.delete(sessionId);
      const result = notifier.flush(sessionId);
      if (result) {
        try {
          await doToast(result, config.get().toastStyle);
        } catch { /* 兜底：合并补弹失败不影响主流程 */ }
      }
    }, windowMs);
    timers.set(sessionId, t);
  }

  // ── 回合完成 ──
  async function handleTurnEnd(info, options = {}) {
    // 用户打断后重发（常见于改错字）不算完成回复
    if (info.aborted) {
      dbg('中断回合跳过普通提醒，reason=' + (info.reason || '未知'));
      return;
    }
    // 只认最终回合：工具循环里的中间回合不提醒
    if (!shouldNotifyCompletedTurn(info)) {
      dbg(`非最终回合跳过 stopReason=${info.stopReason}`);
      return;
    }
    // 宿主偶尔会发出 stop 但没有任何可见正文的 turn_end；makeSnippet 会把空串补成「空回复」，
    // 这会把内部空回合误报成伙伴已经正常回复。没有用户可见正文就静默，不影响异常提醒状态清理。
    if (typeof info.text !== 'string' || !info.text.trim()) {
      dbg(`空内容的结束回合不发普通提醒 session=${info.sessionId}`);
      return;
    }

    const now = Date.now();
    const { sessionId } = info;

    // 闲聊会话的完成提醒由 casual_entry 那条链路负责：标题带〔闲聊〕、走闲聊风格。
    // 宿主也会给闲聊会话发带正文的 turn_end，这里不挡住就会同一条消息弹两条
    // （2026-10-31 实机：〔闲聊〕姐妹！小花回你啦～ + 豆狸：小花回你啦！粒狸：快去看！）。
    if (casualSessionIds.has(sessionId)) {
      dbg(`闲聊会话跳过普通完成提醒 session=${sessionId}`);
      return;
    }

    // 只提醒用户真实参与的会话：后台调度（漂流瓶、小生活日常）也会产生 turn_end，
    // 那些会话从没有过用户消息，弹了是打扰。
    if (!participation.has(sessionId)) {
      dbg(`未确认真实用户参与，跳过提醒 session=${sessionId}`);
      return;
    }
    // 对话框还有后台任务在跑：先压住，收到宿主的明确结束事件后再补发，避免中间过程弹窗。
    if (backgroundTasks.has(sessionId)) {
      if (!options.deferred) deferredTurns.stash(sessionId, info, now);
      dbg(`对话框仍有后台任务，暂不提醒 session=${sessionId} remaining=${backgroundTasks.count(sessionId)}`);
      return;
    }

    // 叫醒还欠着这个会话：后台任务已经收工，但宿主扣着的结果还没投进来。
    // 这种「回合结束」只是过程句，绝不能当成说完（2026-10-13 实机取证）。
    // 压住就行、不补发：真叫醒落地后一定会起新回合，那时 partner 已经说过真正的话了。
    const expiredDebt = waitDebt.prune(sessionId, now);
    if (expiredDebt.length) {
      dbg(`叫醒超时兜底释放 session=${sessionId} wait=${expiredDebt.join(',')}`);
    }
    if (waitDebt.has(sessionId)) {
      dbg(`等待结果还没投递，本回合不是收尾，暂不提醒 session=${sessionId} remaining=${waitDebt.count(sessionId)}`);
      return;
    }

    // Code 窗口的回复在客户端里是逐字播的：后端把这条写完（turn_end 到了），
    // 屏幕上还在一个字一个字地吐，宿主不会把「吐完了」广播出来。
    // 这一段只能按固定时长等：等完再判忙闲、再发提醒。
    // 普通聊天窗口不走这条路（观感上后端写完基本就是画面写完）。
    // 放在后台任务 / 叫醒欠账之后：那两条本来就要等，不必再叠一层。
    if (!options.deferred) {
      const settleMs = codeSettleDelay();
      if (settleMs > 0) {
        const meta = await resolveSessionMeta({
          sessionId,
          sessionPath: info.sessionPath,
          knownSessionId: knownHostSessionId(info.sessionPath),
          // 这一步只为判断「要不要多等十五秒」，用短超时：拖久了反而把回合收尾顶住。
          // 真判不出来时，doToast 那边还有一次补查。
          timeoutMs: PROBE_QUERY_TIMEOUT_MS
        });
        rememberSessionMeta(info.sessionPath, meta);
        if (isCodeSession(meta.namespace)) {
          dbg(`Code 窗口先等屏幕吐完 ${settleMs}ms session=${sessionId}`);
          scheduleDeferredFlush(info, sessionId, settleMs);
          return;
        }
      }
    }

    await notifyTurnEnd(info, sessionId, now);
  }

  /** Code 窗口的落字等待时长（毫秒）；0 表示不等 */
  function codeSettleDelay() {
    const ms = Number(config.get().codeSettleMs);
    return Number.isFinite(ms) && ms > 0 ? Math.min(ms, 120000) : 0;
  }

  // ── 完成提醒本体（前置检查之外的全部逻辑） ──
  async function notifyTurnEnd(info, sessionId, now) {
    const { agentId, text } = info;
    const cfg = config.get();
    // 刷新配置但保留 Notifier 里的合并窗口状态，否则每轮都会把窗口清空
    notifier.config = cfg;
    // 这一轮完成的序号：暂缓的通知靠它判断自己是不是被更新的回响顶掉了。
    const turnSeqOfThisRound = noteTurnEnd(sessionId);

    const chatTrigger = resolveChatTrigger(cfg, agentId);
    if (!cfg.enabled || chatTrigger === 'never') {
      dbg(`档位拦截 enabled=${cfg.enabled} chatTrigger=${chatTrigger}`);
      return;
    }
    if (chatTrigger === 'whenUnfocused') {
      if (await isHanaFocused()) {
        dbg('Hana 在前台，不打扰');
        return;
      }
    } else if (chatTrigger === 'whenSessionUnfocused') {
      // 页面 sessions.getActive() 是选中状态，不是后台可用的实时可见焦点。
      // 无可靠证据就不要压掉提醒；不能用用户消息时间猜正在看。
      dbg(`无法确认当前聊天是否正在看，保守提醒 session=${sessionId}`);
    }

    // 判定基准已经从「时刻对比」改成「现在忙不忙」（见 sessionBusyReason）：
    // 用时刻比的话，开工过一次就永远判忙，缓下的通知再也发不出去。
    const decision = notifier.decide(
      {
        sessionId,
        agentId,
        agentName: agentName(agentId),
        text,
        sessionPath: info.sessionPath
      },
      now
    );

    if (decision.action === 'skip') return;                 // 静默时段
    if (decision.action === 'merge') {
      scheduleFlush(sessionId, cfg.mergeWindowMs ?? 30000);
      return;
    }

    // 把这一轮的序号带上：暂缓的通知靠它判断自己是不是被更新的回响顶掉了。
    decision.turnSeq = turnSeqOfThisRound;
    await doToast(decision, cfg.toastStyle);
    // 用 ?? 而不是 ||：0 是合法配置（不合并），|| 会把它当成假值兜回 30 秒。
    if (decision.kind === 'first') scheduleFlush(sessionId, cfg.mergeWindowMs ?? 30000);
  }

  // ── 闲聊（casual chat）提醒 ──
  // 伙伴在闲聊里是用 chat_say 工具发言的，带内容的是 casual_entry 事件，这里接它。
  //
  // 但宿主也会给闲聊会话发 turn_end（2026-10-31 实机：20:47 那条闲聊同时弹了两条，
  // 一条〔闲聊〕走闲聊风格、一条普通款走聊天风格）。原先以为宿主会跳过闲聊的完成通知、
  // 所以 handleTurnEnd 从来没拦过它，结果同一条消息被两条链路各提醒一遍。
  // 现在靠 chat_say 这个工具认出「这个会话是闲聊会话」，turn_end 那边直接让路。
  const casualTurns = new CasualTurnTracker();
  // 认得出来是闲聊会话的 id 集合。闲聊只在侧边栏发生，量很小，留个上限防内存无限涨。
  const casualSessionIds = new Set();
  const CASUAL_SESSION_MAX = 64;
  function markCasualSession(sessionId) {
    const id = String(sessionId || '').trim();
    if (!id) return;
    casualSessionIds.add(id);
    while (casualSessionIds.size > CASUAL_SESSION_MAX) {
      casualSessionIds.delete(casualSessionIds.values().next().value);
    }
  }
  const hostNotices = new HostNoticeMemory();
  // 语音回复在宿主那边不投 casual_entry，只发 casual_unread。
  // 这里把它认出来，否则语音的发言就完全收不到。
  const casualUnread = new CasualUnreadTracker();
  // 看过的 casual_entry id：宿主对「表情回应」会把被回应的那条消息 DTO 再投一遍。
  const casualSeen = new CasualEntryMemory();
  // 一个伙伴一轮里的多条气泡先攒着，攒齐了再发一条提醒。
  const casualPending = new Map();
  // 闲聊这一轮的窗口：同时管「相邻气泡算不算同一轮」和「攒多久才发」。
  // 两个是同一个数——分成两个会出事：结算窗口比同轮间隔短，一句话就被拆成好几条弹窗。
  const casualWindowMs = Number(deps.casualSettleMs) > 0
    ? Number(deps.casualSettleMs)
    : CASUAL_SETTLE_MS;
  casualTurns.setWindow(casualWindowMs);

  function casualKey(parsed) {
    return `${parsed.studioId || 'studio'}:${parsed.agentId}`;
  }

  function flushCasualPending(key) {
    const pending = casualPending.get(key);
    if (!pending) return;
    casualPending.delete(key);
    // 记下这轮已经提醒过：这一轮后面再来的气泡不再弹第二条。
    casualTurns.markNotified(key, pending.turnId);
    // 异常要落日志：这条链是异步的，抛出去就只剩「没弹窗」这个现象，
    // 查起来只能靠日志。宁可多一行报错，也不能让提醒不明不白地没出来。
    sendCasualNotification(key, pending).catch((error) => {
      dbg('闲聊提醒发送失败：' + (error?.stack || error?.message || error));
      log?.error?.('[提个醒] 闲聊提醒发送失败', { error: error?.message || error });
    });
  }

  async function sendCasualNotification(key, pending) {
    const cfg = config.get();
    if (!cfg.enabled) {
      dbg('闲聊提醒跳过：总开关关闭');
      return;
    }
    const { mode, agentId, texts } = pending;
    const decision = decideCasualNotify({ trigger: cfg.casualTrigger, mode });
    if (!decision.notify) {
      dbg(`闲聊提醒跳过：档位 ${decision.reason} mode=${mode} agent=${agentId}`);
      return;
    }
    if (isInQuietHours(cfg)) {
      dbg('闲聊提醒跳过：静默时段');
      return;
    }
    // 本体若也在提醒同一句，别弹两遍。宿主本体那条只在「不聚焦」时弹，
    // 它弹了才轮到我们退让。
    //
    // 先问「宿主报过同一句吗」，问不出就不查窗口焦点：
    // 查焦点要拉起 PowerShell 查前台窗口，放在关键路径上会让每一条提醒
    // 都先等一次进程启动（实机：CI 上并发跑测试时，PowerShell 启动慢到
    // 整条提醒都发不出去）。绝大多数情况宿主压根没报过，没必要查。
    if (hostNotices.covers(agentId, texts, { hostShown: true }) && !(await isHanaFocused())) {
      dbg('闲聊提醒跳过：宿主已提醒同一句');
      return;
    }

    // 名字用 displayName：写成 const agentName = agentName(...) 会自引用报错，
    // 而这里的异常是异步链上的，丢了就只剩「没弹窗」这个现象。
    const displayName = await agentNameFor(agentId);
    const fullText = texts.join(' ');
    const snippet = makeSnippet(fullText);
    const style = getStyle(pickStyleId({
      inCasual: true,
      agentId,
      casualStyles: cfg.agentCasualStyles,
      codeStyles: cfg.agentCodeStyles,
      styles: cfg.agentStyles
    }));
    const copy = await buildCasualCopy({
      enabled: cfg.refineEnabled,
      modelConfig: refineModelConfig,
      style,
      agentName: displayName,
      snippet,
      refineText: fullText,
      mode,
      onDebug: dbg
    });
    if (copy.refineError) {
      dbg('闲聊文案润色失败，回退规则版：' + (copy.refineError?.message || copy.refineError));
    }
    const title = CASUAL_MARKER + copy.title;
    const body = copy.body;
    dbg('闲聊通知文案 ' + JSON.stringify({
      style: style.id, refined: copy.refined, mode, agentId,
      inputChars: fullText.length, snippet, body
    }));

    let avatar = APP_ICON;
    try {
      avatar = await resolveAgentAvatar(agentsHome, agentId, { resources: ctx.resources }) || APP_ICON;
    } catch (error) {
      dbg('闲聊提醒头像读取失败：' + (error?.message || error));
    }

    const soundCfg = pickSoundId({
      inCasual: true,
      agentId,
      casualSounds: cfg.agentCasualSounds,
      codeSounds: cfg.agentCodeSounds,
      sounds: cfg.agentSounds
    });
    let sound;
    if (soundCfg === 'silent') sound = 'silent';
    else if (soundCfg && soundCfg !== 'default') {
      sound = resolveSound(dataDir, soundCfg, cfg.soundDir, { allowExternal: !!cfg.soundDir }) || undefined;
      if (sound && cfg.soundDir) {
        try {
          const stat = await ctx.resources.stat({ kind: 'local-file', path: sound });
          if (!stat?.exists || stat.isDirectory) sound = undefined;
        } catch (error) {
          dbg('闲聊提醒音效读取未获授权或文件不可用：' + (error?.message || error));
          sound = undefined;
        }
      }
    }

    const via = await notify({
      title,
      body,
      icon: avatar || undefined,
      sound,
      duration: cfg.toastDuration,
      style: 'icon',
      // 点通知跳回这个伙伴的闲聊页。
      jump: { kind: 'casual', agentId }
    });
    if (via === 'failed') {
      dbg(`闲聊通知提交失败（两条腿都没成）agent=${agentId} mode=${mode} title=${title}`);
      log?.error?.('[提个醒] 闲聊提醒未送达', { agentId, mode, title });
    } else {
      dbg(`闲聊通知提交结果 agent=${agentId} mode=${mode} via=${via} title=${title}`);
    }
  }

  /**
   * 处理一条解析好的闲聊发言。
   *
   * @param {object} parsed parseCasualEntry 的结果
   * @param {{fromFallback?:boolean}} options fromFallback=true 表示这条是
   *   兜底（casual_unread）认出来的，不是宿主发的 casual_entry。
   */
  function handleCasualEntry(parsed, { fromFallback = false } = {}) {
    if (!parsed) return;
    const key = casualKey(parsed);
    // 宿主对「表情回应」的处理是把被回应的那条消息 DTO 再投一遍（同一条 id、原 occurredAt）。
    // 不认出来就会被当成新发言：给旧消息贴表情凭空多弹一条；小花给她贴表情会被当成她又说了
    // 一句，把正在攒的一轮截断（同一句回复被拆成两条提醒）。看过的 id、再加上太旧的时刻，都按重投跳过。
    if (!fromFallback) {
      if (casualSeen.seen(key, parsed.entryId)) {
        dbg(`闲聊气泡重复投递（同一 entry），跳过 agent=${parsed.agentId} entry=${parsed.entryId}`);
        return;
      }
      if (parsed.entryId) casualSeen.remember(key, parsed.entryId);
      // 带 reactions 的重投（贴表情把一条旧消息翻出来重发）：不是新话。
      if (parsed.hasReactions) {
        dbg(`闲聊气泡是贴表情的重投（带 reactions），跳过 agent=${parsed.agentId} entry=${parsed.entryId}`);
        return;
      }
      const saidAt = Date.parse(parsed.occurredAt || '') || 0;
      if (saidAt && Date.now() - saidAt > CASUAL_ENTRY_STALE_MS) {
        dbg(`闲聊气泡时刻太旧（重投可能性），跳过 agent=${parsed.agentId} age=${Math.round((Date.now() - saidAt) / 1000)}s`);
        return;
      }
    }
    if (parsed.actor === 'user') {
      // 她在闲聊里说了话：记一笔，下一条伙伴消息就是回她的话。
      casualTurns.noteUserMessage(key);
      // 兜底靠这个时刻分辨「面板里最新那条是她说的还是伙伴说的」。
      casualUnread.noteUserEntry(key, Date.parse(parsed.occurredAt || '') || 0);
      return;
    }
    if (!isAgentCasualMessage(parsed)) return;
    const text = casualEntryText(parsed.item).trim();
    if (!text) return;
    const occurredAt = Date.parse(parsed.occurredAt || '') || 0;
    if (fromFallback) {
      // 兜底认下的这条，登记已处理时刻就行。
      casualUnread.noteHandledAt(key, occurredAt);
    } else {
      const covered = casualUnread.noteAgentEntry(key, occurredAt, text);
      if (covered.covered) {
        // 兜底已经弹过这条了，别再弹一遍。
        dbg(`闲聊气泡已由未读兜底提醒过，跳过 agent=${parsed.agentId}`);
        return;
      }
    }
    const turn = casualTurns.noteAgentMessage(key);
    if (casualTurns.isNotified(key, turn.turnId)) {
      // 这一轮已经提醒过了，后面再来的气泡不再弹第二条。
      dbg(`闲聊气泡已提醒过，跳过 agent=${parsed.agentId} turn=${turn.turnId}`);
      return;
    }

    let pending = casualPending.get(key);
    if (pending && pending.turnId !== turn.turnId) {
      // 上一轮还没发出去，新一轮就开始了：上一轮先发，不能被覆盖丢掉。
      flushCasualPending(key);
      pending = null;
    }
    if (!pending) {
      pending = { agentId: parsed.agentId, mode: turn.mode, turnId: turn.turnId, texts: [] };
      casualPending.set(key, pending);
    }
    pending.texts.push(text);
    // 同一轮的后续气泡并进同一条；新的一轮重新起一条。
    if (pending.timer) clearTimeout(pending.timer);
    pending.timer = setTimeout(() => flushCasualPending(key), casualWindowMs);
    pending.timer.unref?.();
    dbg(`闲聊气泡 agent=${parsed.agentId} mode=${turn.mode} first=${turn.first} text=${text.slice(0, 40)}`);
  }

  /**
   * 兜底：认那些没走 casual_entry 的发言（实机：语音回话只发 casual_unread）。
   *
   * 认的依据是「伙伴未读条数涨了」+「预览比已处理的更新」，
   * 两条一起才认，避免把她自己的发言、或者已经弹过的那条再认一遍。
   */
  function handleCasualUnread(event) {
    const agentId = String(event?.agentId || '').trim();
    if (!agentId) return;
    const key = `${event?.studioId || 'studio'}:${agentId}`;
    const found = casualUnread.observeUnread(key, event);
    if (!found) return;
    dbg(`闲聊兜底：未收到 casual_entry 的发言 agent=${agentId} text=${found.text.slice(0, 40)}`);
    handleCasualEntry({
      agentId,
      studioId: String(event?.studioId || ''),
      entryId: `unread:${found.at}`,
      actor: 'agent',
      itemKind: 'voice',
      item: { kind: 'voice', text: found.text },
      occurredAt: found.occurredAt,
    }, { fromFallback: true });
  }

  // ── 订阅总线 ──
  // 第二个参数必须显式给：省略时经 RPC 会变成 null，宿主 subscribe 里的
  // Array.isArray(r.types) 会在 null 上读属性抛错，整个应用装载失败、安装记录回滚。
  ctx.bus.subscribe((event, sessionPath) => {
    void (async () => {
      try {
        const et = event?.type || '?';
        if (!isDebugNoisyEvent(et)) dbg(`事件 ${et}`);
        // 宿主不往 App 的订阅流里推那份绿点状态：session_list_status 收不到，
        // session_index_row_changed / studio_session_list_changed 只带 type 和 sessionId。
        // 2026-12-08 实测确认过一次，所以这里不留探针，busy 判断继续用下面自己的事件记录。
        stateProbe?.record(event, sessionPath);

        // 这个会话刚动过：完成提醒得等整个窗口安静下来才发，停下之前不算完工。
        noteSessionActivity(sessionIdFromPath(sessionPath) || event?.sessionId || '');

        // 界面还在出字：turn_end 先到、渲染后到，这个状态才代表窗口真的还动。
        // 只记状态，不 return：下面 parseSessionAbort 还要拿这个事件做异常兜底。
        if (et === 'session_status') {
          const sid = sessionIdFromPath(sessionPath) || String(event?.sessionId || '');
          if (sid && event?.isStreaming === true) {
            if (!streamingSessions.has(sid)) dbg(`开始出字 session=${sid}`);
            streamingSessions.set(sid, Date.now());
          } else if (sid && event?.isStreaming === false) {
            if (streamingSessions.delete(sid)) dbg(`出字结束 session=${sid}`);
          }
        }

        // 宿主活动通知（计划任务 / 巡检完成这类）先记账，稍后按活动会话去重
        if (et === 'notification') {
          const marked = sessionPath || event?.sessionFile || event?.sessionPath;
          const ok = activityNotifications.mark(marked);
          // 不带 activityId 的是任务自己发的提醒（不是宿主的完成通知）：记一笔，
          // 任务跑完后就别再补一条「计划任务完成」，否则同一天同一件事弹两遍。
          if (!event?.activityId) {
            agentNoticeWindow.mark(event?.agentId);
          }
          dbg(`宿主通知记账 key=${marked || '无'} ok=${ok} activityId=${event?.activityId || '无'} agent=${event?.agentId || '无'}`);
          // 闲聊本体提醒也走这个事件：记一笔，好判断是不是同一句、别弹两遍。
          hostNotices.note(event);
          return;
        }

        // 伙伴在闲聊里用 chat_say 发言：认下这个会话是闲聊会话。
        // 只认真正的工具调用，不靠正文里提到 chat_say 这几个字。
        // sessionPath 优先用回调第二参，兼用事件自带的（两者说的是同一份会话文件）。
        if (et === 'tool_execution_start' && String(event?.toolName || '') === 'chat_say') {
          const sid = sessionIdFromPath(sessionPath || event?.sessionPath);
          if (sid) {
            markCasualSession(sid);
            dbg(`认得闲聊会话 session=${sid}`);
          }
          return;
        }

        // 闲聊窗口的消息：伙伴在闲聊里是用 chat_say 工具发言的，
        // 主会话的 turn_end 拿不到，这里接 casual_entry。
        if (et === 'casual_entry') {
          handleCasualEntry(parseCasualEntry(event));
          return;
        }

        // 语音回话在宿主那边不投 casual_entry，只发 casual_unread。
        // 这里接住，不然语音的发言就收不到。
        if (et === 'casual_unread') {
          handleCasualUnread(event);
          return;
        }

        const activity = parseActivityUpdate(event);
        if (activity) {
          await handleActivityUpdate(activity);
          return;
        }

        // 后台任务只算中间过程：没全部收齐不发完成提醒
        const bg = parseSessionBackgroundTask(event, sessionPath);
        if (bg) {
          backgroundTasks.update(bg);
          const done = bg.action === 'remove'
            || ['completed', 'failed', 'canceled', 'aborted'].includes(String(bg.status || '').toLowerCase());
          dbg(`后台任务${done ? '结束' : '开始'} session=${bg.sessionId} task=${bg.taskId} remaining=${backgroundTasks.count(bg.sessionId)}`);
          // 收齐了就排一次补发；但先静默一段，窗口又开工就作废（收齐 ≠ 说完了）。
          if (done && !backgroundTasks.has(bg.sessionId) && deferredTurns.has(bg.sessionId)) {
            const pending = deferredTurns.take(bg.sessionId);
            if (pending) {
              scheduleDeferredFlush(pending, bg.sessionId);
            } else {
              dbg(`后台任务收齐，但暂存的完成提醒已过期，丢弃 session=${bg.sessionId}`);
            }
          }
          return;
        }

        // wait_task_settled：等待组里点名的这条任务已到终态。宿主只在任务记录不再
        // pending 时才发它，和 session_background_task 的终态/remove 是同一事实；
        // 但某些完成路径只发这一条。2026-12-27 实机：子代理结果已投回窗口，终态 upsert
        // 没来，后台任务计数挂住，这个窗口之后的完成提醒全被压住。
        // 只销点名的那一条：同组其他任务还在跑时，计数不会清零。
        if (et === 'wait_task_settled') {
          const settled = parseWaitTaskSettled(event, sessionPath);
          if (settled && backgroundTasks.hasTask(settled.sessionId, settled.taskId)) {
            backgroundTasks.update({ action: 'remove', taskId: settled.taskId, sessionId: settled.sessionId });
            dbg(`后台任务结束（等待组已结算） session=${settled.sessionId} task=${settled.taskId} remaining=${backgroundTasks.count(settled.sessionId)}`);
            if (!backgroundTasks.has(settled.sessionId) && deferredTurns.has(settled.sessionId)) {
              const pending = deferredTurns.take(settled.sessionId);
              if (pending) {
                scheduleDeferredFlush(pending, settled.sessionId);
              } else {
                dbg(`后台任务收齐，但暂存的完成提醒已过期，丢弃 session=${settled.sessionId}`);
              }
            }
          }
          return;
        }

        // wait_finished：结果已结算，但叫醒可能还被宿主扣着。
        // state=pending 时这个会话后面一定还有输入，这一回合的「完成」只是过程句。
        // 非 pending 也要留一行日志：否则实机验证时「没看到记账日志」分不清是
        // 宿主没发这个事件，还是发了但 state 不是 pending。
        if (et === 'wait_finished') {
          const debt = parseWaitDebt(event, sessionPath);
          if (debt && waitDebt.mark(debt.sessionId, debt.waitId, Date.now())) {
            dbg(`叫醒还欠着，记一笔 session=${debt.sessionId} wait=${debt.waitId}`);
          } else if (debt) {
            dbg(`叫醒欠账记不进去（缺会话键）session=${debt.sessionId || '未知'}`);
          } else {
            const state = String(event?.registration?.notification?.state || '(无 notification 层)');
            dbg(`wait_finished，但不是未投递状态 state=${state}`);
          }
          return;
        }

        // 生命周期事件提供宿主稳定会话 id；避免每条通知都依赖全量 session:list。
        if (et === 'session_created') {
          const identity = parseSessionIdentity(event, sessionPath);
          if (identity) rememberSession(identity);
          return;
        }
        if (et === 'session_closed') {
          const identity = parseSessionIdentity(event, sessionPath);
          const key = normalizeSessionPath(identity?.sessionPath);
          if (key) {
            sessionIdsByPath.delete(key);
            sessionTitlesByPath.delete(key);
          }
          // 会话没了，后台任务计数和暂存一起清掉，别留给下一个同名会话。
          const closedSid = sessionIdFromPath(identity?.sessionPath || sessionPath);
          if (closedSid) {
            abnormalTurns.forget(closedSid);
            turnStarts.delete(closedSid);
            streamingSessions.delete(closedSid);
            // 收工时刻和完成序号也要清：留着会让同名会话重建时的忙闲判定串到上一轮。
            turnEnds.delete(closedSid);
            turnSeqBySession.delete(closedSid);
            // 合并窗口的定时器不停掉，会话关了 30 秒后还会补弹一条「又回了 N 条」。
            clearSessionTimer(closedSid);
            notifier.sessions.delete(closedSid);
            if (backgroundTasks.forget(closedSid)) {
              dbg(`会话关闭，清空后台任务计数 session=${closedSid}`);
            }
            deferredTurns.forget(closedSid);
            // 动静时刻跟着会话走：同名会话重建时不能继承上一轮的「刚动过」。
            lastActivityAt.delete(closedSid);
            lastSettledAt.delete(closedSid);
            dropHeldToast(closedSid, '会话关闭');
            cancelPendingFlush(closedSid, '会话关闭');
            waitDebt.forget(closedSid);
            // 闲聊标记跟着会话走：会话关了就不该再拿它挡别的回合。
            casualSessionIds.delete(closedSid);
          }
          return;
        }
        if (et === 'session_metadata_updated' && typeof event?.metadata?.title === 'string') {
          const key = normalizeSessionPath(sessionPath);
          const title = event.metadata.title.trim();
          if (key && title) sessionTitlesByPath.set(key, title);
          else if (key) sessionTitlesByPath.delete(key);
          return;
        }
        if (et === 'session_info_changed') {
          const key = normalizeSessionPath(sessionPath);
          if (key) sessionTitlesByPath.delete(key);
          return;
        }

        // 用户消息：记下会话活跃时间，用于「当前窗口」判定
        if (et === 'session_user_message') {
          const sid = sessionIdFromPath(sessionPath);
          if (sid) {
            participation.mark(sid);
            abnormalTurns.beginUserTurn(sid);
            // 用户插话意味着那个叫醒作废了；不销账会把后续回合一直压死。
            if (waitDebt.has(sid)) {
              waitDebt.clear(sid);
              dbg(`用户插话，销掉未投递的叫醒欠账 session=${sid}`);
            }
          }
          return;
        }

        // 宿主又起了新一轮 agent：这一轮没断，是宿主自己接上去重跑的。
        // 这一轮后来真答完了（实机 2026-12-04 22:09：模型报错收尾后宿主 40 毫秒内
        // agent_end → agent_start 接着跑，22:10:16 正常收尾）。
        // 失败提醒只管「真的没人接了」，这种不算，所以把待发的失败提醒撤掉。
        if (et === 'agent_start') {
          const sid = sessionIdFromPath(sessionPath);
          if (sid && abnormalTurns.onHostRestart(sid)) {
            dbg(`宿主重启了这一轮，失败提醒作废 session=${sid}`);
          }
          return;
        }

        // 回合重新开始：被压住的那句已经确认是过程，直接丢弃不补发。
        if (et === 'turn_start') {
          const sid = sessionIdFromPath(sessionPath) || String(event?.sessionId || '');
          if (sid) {
            // 记下开工时刻：完成提醒在发出去之前要拿它比对，避免把上一轮的「回你啦」
            // 拖到这一轮才弹出来。
            const startAt = Date.now();
            turnStarts.set(sid, startAt);
            // 新一轮开工了，上一轮的收工记录就该作废。
            //
            // 不作废会出这样的事（实机 2026-10-30）：先收工、紧接着又开工，
            // 两个事件落在同一毫秒，start 和 end 相等，
            // 而「忙」是按 start > end 判的——相等就不忙，
            // 于是把上一轮的「中间汇报」当成收尾直接弹出去，
            // 真正那句「这才是结论」也跟着弹，两条撞在一起。
            //
            // 靠时间戳分不出同一毫秒里的先后，靠「开工之后还没有新的收工」才分得清。
            if ((turnEnds.get(sid) || 0) <= startAt) turnEnds.delete(sid);
            // 收齐后的静默期内又开工 = 那不是收尾，补发作废。
            //
            // 但 Code 窗口先等落字那一段不一样：这一轮已经确认是最终回合、只是屏幕还没吐完，
            // 用户接着又说一句不代表那一轮不算回响。直接取消会让这条提醒整条消失。
            // 所以把被取消的那一轮交回完成提醒：此时窗口刚开工，它会被扣成暂缓，
            // 等窗口真静下来再补；后面真有更新的回响，turnSeq 会让它让位；
            // 一直静不下来就按扣满上限作废，不硬塞过时的话。
            const interrupted = cancelPendingFlush(sid, '窗口又开工');
            if (interrupted) {
              void handleTurnEnd(interrupted, { deferred: true }).catch((error) => {
                dbg('落字等待期被开工打断，转暂缓失败：' + (error?.stack || error?.message || error));
              });
            }
            // 被压住的那句已经确认是过程，不补发也不堆在内存里。
            // 无条件做：否则「还没排期就来 turn_start」时暂存会漏掉。
            deferredTurns.forget(sid);
            if (waitDebt.has(sid)) {
              waitDebt.clear(sid);
              dbg(`叫醒已投递，清账 session=${sid}`);
            }
          }
          return;
        }

        // 宿主宣告这一整轮真跑完了：工具循环走完、不会再自己接着干。
        // Code 窗口的完成提醒拿它当「整个窗口停下」的判据，而不是猜「安静了多少秒」。
        if (et === 'agent_settled') {
          const sid = sessionIdFromPath(sessionPath) || String(event?.sessionId || '');
          if (sid) {
            lastSettledAt.set(sid, Date.now());
            dbg(`这一轮 settled session=${sid}`);
            // 正等着它的那条现在就放，不必再等下一次回看。
            const hold = heldToasts.get(sid);
            if (hold && hold.needSettle) {
              if (hold.timer) {
                clearTimeout(hold.timer);
                hold.timer = null;
              }
              void releaseHeldToast(sid).catch((error) => dbg('settled 之后补发失败：' + (error?.message || error)));
            }
          }
          return;
        }

        const retryStart = parseAutoRetryStart(event, sessionPath);
        if (retryStart) {
          abnormalTurns.onRetryStart(retryStart.sessionId);
          return;
        }
        const retryEnd = parseAutoRetryEnd(event, sessionPath);
        if (retryEnd) {
          abnormalTurns.onRetryEnd(retryEnd);
          return;
        }
        const providerFailure = parseProviderError(event, sessionPath);
        if (providerFailure) {
          if (isRetryCancelled(providerFailure.errorMessage)) {
            abnormalTurns.onTurnSuccess(providerFailure.sessionId);
          } else {
            abnormalTurns.onTurnFailure(providerFailure);
          }
          return;
        }
        const sessionAbort = parseSessionAbort(event, sessionPath);
        if (sessionAbort) {
          if (isRetryCancelled(sessionAbort.errorMessage)) {
            abnormalTurns.onTurnSuccess(sessionAbort.sessionId);
          } else {
            abnormalTurns.onTurnFailure(sessionAbort);
          }
          return;
        }

        const info = parseTurnEnd(event, sessionPath);
        if (!info) return;
        // 记下收工时刻：通知发送前要用「开工晚于收工」判断这个窗口现在还忙不忙。
        if (info.sessionId) turnEnds.set(info.sessionId, Date.now());
        if (info.aborted && isUserInitiatedAbortReason(info.reason)) {
          abnormalTurns.onTurnSuccess(info.sessionId);
          return;
        }
        const failure = parseTurnFailure(event, sessionPath);
        if (failure) {
          if (isRetryCancelled(failure.errorMessage)) {
            abnormalTurns.onTurnSuccess(failure.sessionId);
          } else {
            abnormalTurns.onTurnFailure(failure);
          }
          return;
        }
        // 正常收尾但一个字没说：不归「完成提醒」也不归「失败」，单独算一次异常候选。
        // （2026-10-17 实机：MiniMax 思考吃完额度后返回 content=[] + stopReason=stop，
        //   完成提醒当它是空内容静默跳过，失败判据又够不着，两边一起哑掉。）
        const silent = parseSilentTurn(event, sessionPath);
        if (silent) {
          // 后台任务还压着、或叫醒还没投递：后面一定还会起真回合，别抢着弹。
          if (backgroundTasks.has(silent.sessionId) || waitDebt.has(silent.sessionId)) {
            dbg(`空返回但后台任务或叫醒未结，先不提醒 session=${silent.sessionId}`);
            return;
          }
          abnormalTurns.onTurnFailure(silent);
          return;
        }
        if (shouldNotifyCompletedTurn(info)) {
          abnormalTurns.onTurnSuccess(info.sessionId);
          // 这一轮后来接上了：那朵「这轮没接上」已经过时，别再补发出去。
          dropHeldToast(info.sessionId, '这轮后来接上了', 'failure');
        }
        await handleTurnEnd(info);
      } catch (error) {
        dbg('事件处理异常：' + (error?.stack || error?.message || error));
        log?.error?.('[提个醒] 事件处理异常', { error: error?.message || error });
      }
    })();
  }, {});

  dbg('总线订阅成功');
  log?.info?.('[提个醒] 小喇叭已戴上（应用版）');

  // 首次注册（快捷方式 + AUMID）是这条链路里最容易失败的一步，又恰好发生在
  // 第一条通知那一刻，出了问题用户只看到一个换了壳的通知，什么也看不出来。
  // 挂到启动预热里跑：失败只记日志，不挡启动；真失败时第一条通知会降级，
  // 设置页那条横幅会拿这次记录告诉人该怎么修。
  async function warmUpToastRegistration() {
    // 测试都注入假 spawnProcess，没注入才是真实运行，才该去碰系统注册表。
    if (deps.dependencies?.spawnProcess) return;
    try {
      const result = await ensureRegistration({
        pluginDir: INSTALL_DIR,
        ...(deps.dependencies || {}),
        debug: dbg
      });
      if (result.ok) dbg('通知外壳注册预热完成');
      else dbg(`通知外壳注册预热未完成 kind=${result.kind} detail=${result.detail || result.stderr || ''}`);
    } catch (error) {
      dbg('通知外壳注册预热异常：' + (error?.message || error));
    }
  }

  // 装载完成后再做需要宿主授权的动作：apply 里不能发受保护请求。
  const prewarm = setTimeout(() => {
    void refreshAgents();
    void refreshSessionTitleIndex();
    void warmUpToastRegistration();
  }, 4000);
  prewarm.unref?.();
}
