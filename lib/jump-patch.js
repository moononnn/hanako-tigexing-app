// 提个醒 · 宿主跳转补丁的调用器
//
// 「点通知跳会话」要往 Hana 的渲染器目录写一小段脚本；App 自己跑在受限进程里改不了那里，
// 所以跟弹窗一样起一个独立的 powershell.exe 子进程跑 assets/install-jump-patch.ps1。
// 脚本最后一行 `TXSPATCH:{json}` 是唯一可信的结果，前面的文字不解析。
//
// 装完要用户完全退出 Hana 再启动才生效；Hana 每次升级会换新的 renderer 目录，补丁随之失效，
// 要回来重新点一次安装（status 会显示还没装）。

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const JUMP_PATCH_MAGIC = "TXSPATCH:";

export function jumpPatchScriptPath(appRoot) {
  return path.join(String(appRoot || ""), "assets", "install-jump-patch.ps1");
}

/** 从脚本 stdout 里找最后一行 TXSPATCH:{json}；没有或坏了返回 null。 */
export function parseJumpPatchOutput(stdout) {
  const lines = String(stdout || "").split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith(JUMP_PATCH_MAGIC)) continue;
    try {
      const parsed = JSON.parse(line.slice(JUMP_PATCH_MAGIC.length));
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * 跑一次补丁脚本。
 * @param {{ appRoot: string, hanaHome: string, action?: 'status'|'install'|'uninstall', spawnProcess?: Function, timeoutMs?: number }} options
 * @returns {Promise<object>} 脚本的 JSON 结果（{ ok, installed, version, parts, error?... }）
 */
export function runJumpPatch({ appRoot, hanaHome, action = "status", spawnProcess = spawn, timeoutMs = 20000 } = {}) {
  const script = jumpPatchScriptPath(appRoot);
  if (!fs.existsSync(script)) {
    return Promise.resolve({ ok: false, error: `补丁安装脚本不在：${script}` });
  }
  const args = [
    "-NoProfile", "-ExecutionPolicy", "Bypass",
    "-File", script,
    "-HanaHome", String(hanaHome || ""),
    "-Action", String(action)
  ];
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnProcess("powershell", args, {
        windowsHide: true, stdio: ["ignore", "pipe", "pipe"]
      });
    } catch (error) {
      resolve({ ok: false, error: error?.message || String(error) });
      return;
    }
    let settled = false;
    let out = "";
    let err = "";
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 可能已退出 */ }
      finish({ ok: false, error: "补丁脚本超时" });
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk) => { out = (out + String(chunk)).slice(-8192); });
    child.stderr?.on("data", (chunk) => { err = (err + String(chunk)).slice(-2048); });
    child.on("error", (error) => finish({ ok: false, error: error.message }));
    child.on("close", () => {
      const parsed = parseJumpPatchOutput(out);
      if (parsed) finish(parsed);
      else finish({ ok: false, error: (err || out || "补丁脚本没有返回结果").trim().slice(0, 300) });
    });
  });
}
