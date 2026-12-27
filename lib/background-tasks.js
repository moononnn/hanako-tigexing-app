// 提个醒 · 对话框后台任务追踪
// 只记录某个对话框当前仍在运行的后台任务（如子 agent），不发送通知。
// 任务只有在宿主明确报告终态或 remove 后才解除；没有新事件不能证明任务已经结束。

const TERMINAL_STATUS = new Set(["completed", "failed", "canceled", "aborted"]);

export class BackgroundTaskTracker {
  constructor() {
    this._tasks = new Map(); // sessionId -> Set(taskId)
  }

  update(task) {
    const sessionId = String(task?.sessionId || "").trim();
    const taskId = String(task?.taskId || "").trim();
    if (!sessionId || !taskId) return false;

    let tasks = this._tasks.get(sessionId);
    if (task.action === "upsert") {
      if (TERMINAL_STATUS.has(String(task.status || "").toLowerCase())) {
        return this._remove(sessionId, taskId);
      }
      if (!tasks) {
        tasks = new Set();
        this._tasks.set(sessionId, tasks);
      }
      tasks.add(taskId);
      return true;
    }
    if (task.action === "remove") {
      return this._remove(sessionId, taskId);
    }
    return false;
  }

  _remove(sessionId, taskId) {
    const tasks = this._tasks.get(sessionId);
    if (!tasks) return true;
    tasks.delete(taskId);
    if (!tasks.size) this._tasks.delete(sessionId);
    return true;
  }

  has(sessionId) {
    return this.count(sessionId) > 0;
  }

  hasTask(sessionId, taskId) {
    return this._tasks.get(String(sessionId || "").trim())?.has(String(taskId || "").trim()) || false;
  }

  count(sessionId) {
    return this._tasks.get(String(sessionId || "").trim())?.size || 0;
  }

  /** 会话关闭时清账，别把泄漏带到下一个同名会话上。 */
  forget(sessionId) {
    return this._tasks.delete(String(sessionId || "").trim());
  }

  clear() {
    this._tasks.clear();
  }
}