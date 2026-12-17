// 提个醒 · 窗口焦点查询
// 判断 Hana 主窗口是否为系统前台窗口（对应原版通知的 whenUnfocused 档位）
// 实现：PowerShell + user32 GetForegroundWindow，查前台进程名 / 可执行文件路径。
// 国际版是 HanaAgent.exe / Hana.exe，CN 版是「小花助手.exe」；两边都要认。
import { spawn } from "node:child_process";

const PS_SCRIPT = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class TxsFw {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
}
"@
$h = [TxsFw]::GetForegroundWindow()
$p = 0
[TxsFw]::GetWindowThreadProcessId($h, [ref]$p) | Out-Null
$proc = Get-Process -Id $p -ErrorAction SilentlyContinue
if ($proc) {
  [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($proc.Name))
  $exe = ''
  try { if ($proc.Path) { $exe = $proc.Path } } catch { }
  if ($exe) { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($exe)) } else { '' }
}
`;

// 结果缓存：焦点状态短时间不会变，避免每个事件都 spawn
const CACHE_TTL_MS = 800;
let cache = { t: 0, focused: null };

/**
 * HanaAgent 主窗口当前是否为系统前台窗口。
 * @returns {Promise<boolean>} 查询失败时保守返回 false（不阻断提醒）
 */
export function isHanaFocused() {
  const now = Date.now();
  if (cache.focused !== null && now - cache.t < CACHE_TTL_MS) {
    return Promise.resolve(cache.focused);
  }
  return new Promise((resolve) => {
    const child = spawn(
      "powershell",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-STA", "-Command", PS_SCRIPT],
      { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }
    );
    let out = "";
    child.stdout.on("data", (d) => (out += String(d)));
    child.on("close", () => {
      const lines = out.split(/\r?\n/).map((s) => s.trim());
      const decode = (s) => { try { return Buffer.from(s || "", "base64").toString("utf8"); } catch { return ""; } };
      const name = decode(lines[0]);
      const exePath = decode(lines[1]);
      const exeBase = exePath.replace(/\\/g, "/").split("/").pop() || "";
      // 进程名可能是中文（CN 版小花助手），PowerShell 用 base64 送出 UTF-8 避开管道编码；
      // 只认精确的进程名 / 程序文件名，不用路径里含 Hana 这类宽泛判定（Hana-CN 目录下还有 cua-driver 等 helper）。
      const focused =
        name === "HanaAgent" || name === "Hana" || name === "小花助手" ||
        exeBase === "HanaAgent.exe" || exeBase === "Hana.exe" || exeBase === "小花助手.exe";
      cache = { t: Date.now(), focused };
      resolve(focused);
    });
    child.on("error", () => {
      cache = { t: Date.now(), focused: false };
      resolve(false);
    });
  });
}
