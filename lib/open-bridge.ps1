# 提个醒 · 点通知跳会话的桥
# 由 tigexing:// 协议拉起（notify.ps1 注册），系统把完整 URL 当第一个参数传进来。
# 两件事：先把 Hana 窗口拉回前台（协议激活不会自动抬窗口），
# 再把会话号落到 App 目录下的待办文件，交给提个醒自己的页面去跳。
# Hana 没开的时候只是安静落一个文件，等人打开。

param(
    [string]$Target
)

$ErrorActionPreference = "SilentlyContinue"

# URL 形如 tigexing://session/sess_xxx、tigexing://casual/<伙伴>、tigexing://automation/<任务>?a=<伙伴>
# Windows 会把 "session/xxx" 规范化成 "session/xxx/"，尾部可能多一个斜杠或问号，都要容忍。
$kind = ""
$sid = ""
$spath = ""
$sagent = ""
$sjob = ""
if ($Target) {
    $decoded = $Target
    try { $decoded = [System.Uri]::UnescapeDataString($Target) } catch { }
    $m = [regex]::Match($decoded, 'session/([^/?#]+)', 'IgnoreCase')
    if ($m.Success) { $kind = "session"; $sid = $m.Groups[1].Value.Trim() }
    if (-not $kind) {
        $m = [regex]::Match($decoded, 'casual/([^/?#]+)', 'IgnoreCase')
        if ($m.Success) { $kind = "casual"; $sagent = $m.Groups[1].Value.Trim() }
    }
    if (-not $kind) {
        $m = [regex]::Match($decoded, 'automation/([^/?#]*)', 'IgnoreCase')
        if ($m.Success) { $kind = "automation"; $sjob = $m.Groups[1].Value.Trim() }
    }
    # 查询串在原始 $Target 上取（整体 Unescape 会把 %26 变成 &，把路径切坏）
    $qm = [regex]::Match($Target, '[?&]p=([^&]*)', 'IgnoreCase')
    if ($qm.Success) {
        try { $spath = [System.Uri]::UnescapeDataString($qm.Groups[1].Value) } catch { $spath = $qm.Groups[1].Value }
    }
    $am = [regex]::Match($Target, '[?&]a=([^&]*)', 'IgnoreCase')
    if ($am.Success) {
        try { $sagent = [System.Uri]::UnescapeDataString($am.Groups[1].Value) } catch { $sagent = $am.Groups[1].Value }
    }
}

if (-not $kind) {
    # 没有目标说明这条不是跳转用的（或者链接坏了），什么都不做。
    exit 0
}
if ($kind -eq "session" -and -not $sid) { exit 0 }
if ($kind -eq "casual" -and -not $sagent) { exit 0 }

# 先把 Hana 窗口拉回前台：协议激活是静默拉起本脚本，Windows 不会自己把窗口提上来，
# 光靠页面里的 sessions.focus 只切会话，人还是看不见。
# 只在窗口被最小化时才还原（SW_RESTORE），再抢前台；已经最大化/全屏的窗口直接提上来，
# 不能再调一次 ShowWindow(SW_RESTORE)，那样会把全屏窗口打回普通窗口。
# 单靠 SetForegroundWindow 会被前台锁拦下
# （实测返回 False 也不报错，窗口纹丝不动），要先敲一下 Alt 键拿到输入权再设前台。
function Show-HanaWindow {
    try {
        $windows = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -and $_.MainWindowHandle -ne [IntPtr]::Zero })
        $proc = $null
        # 国际版进程名是 HanaAgent / Hana；CN 版 exe 名是「小花助手」。别写死一种进程名。
        foreach ($p in $windows) {
            if ($p.ProcessName -in @("HanaAgent", "Hana", "小花助手")) { $proc = $p; break }
        }
        if (-not $proc) {
            foreach ($p in $windows) {
                $exePath = $null
                try { $exePath = $p.Path } catch { }
                if ($exePath -and $exePath -match "(?i)Hana") { $proc = $p; break }
            }
        }
        if (-not $proc) {
            foreach ($p in $windows) {
                if ($p.MainWindowTitle -match "(?i)HanaAgent") { $proc = $p; break }
            }
        }
        if (-not $proc) { return }
        if (-not ("TigexingWin" -as [type])) {
            Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class TigexingWin {
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
    public static void Activate(IntPtr hWnd) {
        if (IsIconic(hWnd)) { ShowWindow(hWnd, 9); }
        keybd_event(0x12, 0, 0, UIntPtr.Zero);
        keybd_event(0x12, 0, 2, UIntPtr.Zero);
        SetForegroundWindow(hWnd);
        BringWindowToTop(hWnd);
    }
}
'@
        }
        [TigexingWin]::Activate($proc.MainWindowHandle)
    } catch { }
}
Show-HanaWindow

# App 安装目录：本文件在 <App>/lib/ 下。
$appRoot = Split-Path $PSScriptRoot -Parent
$runtimeDir = Join-Path $appRoot "runtime"
if (-not (Test-Path -LiteralPath $runtimeDir)) {
    New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null
}

$out = Join-Path $runtimeDir "pending-open.json"
# 目标必带；路径与伙伴 id、任务 id 有就带上（宿主侧接收器直调导航器 / store 要用）。
$esc = { param($v) $v.Replace('\', '\\').Replace('"', '\"') }
$json = '{"kind":"' + $kind + '"'
if ($sid) { $json += ',"sessionId":"' + (& $esc $sid) + '"' }
if ($spath) { $json += ',"sessionPath":"' + (& $esc $spath) + '"' }
if ($sagent) { $json += ',"agentId":"' + (& $esc $sagent) + '"' }
if ($sjob) { $json += ',"jobId":"' + (& $esc $sjob) + '"' }
$json += ',"ts":' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + '}'
# 不带 BOM 写，Node 那边 JSON.parse 才干净。
$utf8 = New-Object System.Text.UTF8Encoding($false)
$tmp = $out + ".tmp"
try {
    [System.IO.File]::WriteAllText($tmp, $json, $utf8)
    # 先写临时文件再换上去，避免页面正好读到半截。
    Move-Item -LiteralPath $tmp -Destination $out -Force
} catch {
    try { [System.IO.File]::WriteAllText($out, $json, $utf8) } catch { }
}
