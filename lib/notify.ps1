# 提个醒 - WinRT toast 通知发送脚本
# 首次运行自动注册 AppUserModelID（快捷方式 + 注册表显示名），
# 之后直接发 toast。标题/正文通过环境变量 TXS_TITLE / TXS_MSG 传入，无注入风险。
# 方案源自歇一会插件（验证过的生产方案），改 AUMID 与显示名为「提个醒」。
# -RegisterOnly：只跑注册不发通知，供启动预热用。

param(
    [switch]$RegisterOnly
)

$ErrorActionPreference = "Stop"

$AUMID = "TiGeXingApp.Desktop"
$lnk = Join-Path ([Environment]::GetFolderPath("ApplicationData")) "Microsoft\Windows\Start Menu\Programs\TiGeXingApp.lnk"
$regPath = "HKCU:\SOFTWARE\Classes\AppUserModelId\$AUMID"
# 真实图标在 assets/ 下。lib/ 里从来没有过 app-icon.png，旧版注册表里那条
# D 盘死路径就是回退到不存在的文件留下的，通知中心只能显示默认图标。
$appIcon = Join-Path (Split-Path $PSScriptRoot -Parent) "assets\icon.png"

# ── 首次注册：快捷方式 + 注册表显示名（已注册则跳过） ──
if (-not (Test-Path $lnk) -or -not (Test-Path $regPath)) {
    if (-not (Test-Path $lnk)) {
        Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class TxsLnk
{
    [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
    public class ShellLink { }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("000214F9-0000-0000-C000-000000000046")]
    public interface IShellLinkW
    {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] System.Text.StringBuilder pszFile, int cch, IntPtr pfd, uint fFlags);
        void GetIDList(out IntPtr ppidl);
        void SetIDList(IntPtr pidl);
        void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] System.Text.StringBuilder pszName, int cch);
        void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string pszName);
        void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] System.Text.StringBuilder pszDir, int cch);
        void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string pszDir);
        void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] System.Text.StringBuilder pszArgs, int cch);
        void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string pszArgs);
        void GetHotkey(out short pwHotkey);
        void SetHotkey(short wHotkey);
        void GetShowCmd(out int piShowCmd);
        void SetShowCmd(int iShowCmd);
        void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] System.Text.StringBuilder pszIconPath, int cch, out int piIcon);
        void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string pszIconPath, int iIcon);
        void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string pszPathRel, uint dwReserved);
        void Resolve(IntPtr hwnd, uint fFlags);
        void SetPath([MarshalAs(UnmanagedType.LPWStr)] string pszFile);
    }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("0000010B-0000-0000-C000-000000000046")]
    public interface IPersistFile
    {
        void GetClassID(out Guid pClassID);
        [PreserveSig] int IsDirty();
        void Load([MarshalAs(UnmanagedType.LPWStr)] string pszFileName, uint dwMode);
        void Save([MarshalAs(UnmanagedType.LPWStr)] string pszFileName, [MarshalAs(UnmanagedType.Bool)] bool fRemember);
        void SaveCompleted([MarshalAs(UnmanagedType.LPWStr)] string pszFileName);
        void GetCurFile([Out, MarshalAs(UnmanagedType.LPWStr)] System.Text.StringBuilder ppszFileName);
    }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99")]
    public interface IPropertyStore
    {
        [PreserveSig] int GetCount(out uint cProps);
        [PreserveSig] int GetAt(uint iProp, out PROPERTYKEY pkey);
        [PreserveSig] int GetValue(ref PROPERTYKEY key, out PROPVARIANT pv);
        [PreserveSig] int SetValue(ref PROPERTYKEY key, ref PROPVARIANT pv);
        [PreserveSig] int Commit();
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROPERTYKEY
    {
        public Guid fmtid;
        public uint pid;
    }

    // x64 正确的 PROPVARIANT：vt+reserved=8 字节，union=16 字节，总 24 字节
    [StructLayout(LayoutKind.Explicit)]
    public struct PROPVARIANT
    {
        [FieldOffset(0)] public ushort vt;
        [FieldOffset(2)] public ushort wReserved1;
        [FieldOffset(4)] public ushort wReserved2;
        [FieldOffset(6)] public ushort wReserved3;
        [FieldOffset(8)] public IntPtr pointer;
        [FieldOffset(8)] public byte byteVal;
        [FieldOffset(8)] public short shortVal;
        [FieldOffset(8)] public int intVal;
        [FieldOffset(8)] public long longVal;
        [FieldOffset(16)] public IntPtr pointer2; // 补齐 union 剩余 8 字节
    }

    public static void SetAppUserModelID(string lnkPath, string appId)
    {
        var link = (IShellLinkW)new ShellLink();
        try
        {
            ((IPersistFile)link).Load(lnkPath, 2);
            var store = (IPropertyStore)link;
            var key = new PROPERTYKEY();
            key.fmtid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3");
            key.pid = 5;
            var pv = new PROPVARIANT();
            pv.vt = 31;
            pv.pointer = Marshal.StringToCoTaskMemUni(appId);
            try
            {
                store.SetValue(ref key, ref pv);
                store.Commit();
                ((IPersistFile)link).Save(lnkPath, true);
            }
            finally
            {
                Marshal.FreeCoTaskMem(pv.pointer);
            }
        }
        finally
        {
            Marshal.ReleaseComObject(link);
        }
    }
}
"@

        $pyw = (Get-Command pythonw -ErrorAction SilentlyContinue).Source
        if (-not $pyw) { $pyw = Join-Path ([Environment]::GetFolderPath("Windows")) "pyw.exe" }
        $shell = New-Object -ComObject WScript.Shell
        $sc = $shell.CreateShortcut($lnk)
        $sc.TargetPath = $pyw
        $sc.IconLocation = if (Test-Path $appIcon) { "$appIcon,0" } else { "$([Environment]::GetFolderPath("Windows"))\System32\shell32.dll,15" }
        $sc.Description = "提个醒"
        $sc.Save()
        [TxsLnk]::SetAppUserModelID($lnk, $AUMID)
    }
}

# 注册表显示名与图标（新版 Win11 优先读这里，而不是快捷方式文件名）。
# 每次运行都重写：装过目录搬家、换机器以后，旧的 IconUri 会一直指向
# 不存在的文件，而整个首次注册块此时已经不会再进，只能在这里自己校正。
if (-not (Test-Path $regPath)) { New-Item -Path $regPath -Force | Out-Null }
New-ItemProperty -Path $regPath -Name "DisplayName" -Value "提个醒" -PropertyType String -Force | Out-Null
if (Test-Path $appIcon) {
    New-ItemProperty -Path $regPath -Name "IconUri" -Value $appIcon -PropertyType String -Force | Out-Null
} else {
    Remove-ItemProperty -Path $regPath -Name "IconUri" -ErrorAction SilentlyContinue
}

# ── 协议注册：点通知跳回对应会话 ──
# 跟 AUMID 一样每次运行都重写：装过目录搬家、换机器以后，旧命令会指着已经不存在的路径。
# 桥脚本跟本文件同目录，不存在就整段跳过（旧版安装包没带它时不变回原来的行为）。
$protoRoot = "HKCU:\SOFTWARE\Classes\tigexing"
$bridge = Join-Path $PSScriptRoot "open-bridge.ps1"
if (Test-Path $bridge) {
    if (-not (Test-Path $protoRoot)) { New-Item -Path $protoRoot -Force | Out-Null }
    New-ItemProperty -Path $protoRoot -Name "URL Protocol" -Value "" -PropertyType String -Force | Out-Null
    New-ItemProperty -Path $protoRoot -Name "FriendlyTypeName" -Value "提个醒会话跳转" -PropertyType String -Force | Out-Null
    $protoCmd = Join-Path $protoRoot "shell\open\command"
    if (-not (Test-Path $protoCmd)) { New-Item -Path $protoCmd -Force | Out-Null }
    # 优先走 wscript 包装：协议直接拉 powershell.exe 时，即使 -WindowStyle Hidden
    # 也会闪一下黑框（系统 ShellExecute 会新建控制台）。wscript 是 GUI 宿主，不建窗口。
    $launcher = Join-Path $PSScriptRoot "launch-bridge.vbs"
    if (Test-Path $launcher) {
        $wscriptExe = Join-Path ([Environment]::GetFolderPath("Windows")) "System32\wscript.exe"
        $cmdLine = '"' + $wscriptExe + '" //nologo "' + $launcher + '" "%1"'
    } else {
        $psExe = Join-Path $PSHOME "powershell.exe"
        if (-not (Test-Path $psExe)) { $psExe = "powershell.exe" }
        $cmdLine = '"' + $psExe + '" -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $bridge + '" "%1"'
    }
    New-ItemProperty -Path $protoCmd -Name "(default)" -Value $cmdLine -PropertyType String -Force | Out-Null
}

# ── 发送 toast ──
# 只注册不发送：启动预热跑这一遍，别等第一条通知才撞上最容易失败的首次注册。
if ($RegisterOnly) {
    [Console]::Out.WriteLine("TXS_REGISTERED")
    exit 0
}

[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
$t = [Environment]::GetEnvironmentVariable("TXS_TITLE", "Process")
$m = [Environment]::GetEnvironmentVariable("TXS_MSG", "Process")
$st = [Environment]::GetEnvironmentVariable("TXS_STYLE", "Process")
$dur = [Environment]::GetEnvironmentVariable("TXS_DURATION", "Process")
$t2 = [System.Security.SecurityElement]::Escape([string]$t)
$m2 = [System.Security.SecurityElement]::Escape([string]$m)
$durationAttr = if ($dur -eq "long") { " duration='long'" } else { "" }
# 点一下跳到哪条会话。带会话号就走协议激活，桥接脚本落个待办交给 Hana 自己的页面。
# 没有会话号（试听、测试通知）就不带激活属性，点了仍是原来的行为。
$sid = [Environment]::GetEnvironmentVariable("TXS_SESSION_ID", "Process")
# 除会话外还有两个去处：闲聊页（casual/<伙伴>）和自动化页（automation/<任务>?a=<伙伴>）。
# 三个去处都落在同一个 tigexing:// 协议上，由桥脚本解析后交给宿主侧接收器。
$jkind = [Environment]::GetEnvironmentVariable("TXS_JUMP_KIND", "Process")
$jagent = [Environment]::GetEnvironmentVariable("TXS_JUMP_AGENT", "Process")
$jjob = [Environment]::GetEnvironmentVariable("TXS_JUMP_JOB", "Process")
$launchUrl = ""
if ($jkind -eq "casual" -and $jagent) {
    $launchUrl = "tigexing://casual/" + [System.Uri]::EscapeDataString([string]$jagent)
} elseif ($jkind -eq "automation") {
    $launchUrl = "tigexing://automation/" + [System.Uri]::EscapeDataString([string]$jjob)
    if ($jagent) { $launchUrl += "?a=" + [System.Uri]::EscapeDataString([string]$jagent) }
} elseif ($sid) {
    $launchUrl = "tigexing://session/" + [System.Uri]::EscapeDataString([string]$sid)
    $sp = [Environment]::GetEnvironmentVariable("TXS_SESSION_PATH", "Process")
    $sa = [Environment]::GetEnvironmentVariable("TXS_AGENT_ID", "Process")
    $qs = @()
    if ($sp) { $qs += "p=" + [System.Uri]::EscapeDataString([string]$sp) }
    if ($sa) { $qs += "a=" + [System.Uri]::EscapeDataString([string]$sa) }
    if ($qs.Count -gt 0) { $launchUrl += "?" + ($qs -join "&") }
}
$activationAttr = ""
if ($launchUrl) {
    $launchSafe = [System.Security.SecurityElement]::Escape($launchUrl)
    $activationAttr = " activationType='protocol' launch='$launchSafe'"
}

# 头像（appLogoOverride）：优先 TXS_ICON（助手头像），回退插件图标，plain 时纯文本
$img = ""
if ($st -ne "plain") {
    $icon = [Environment]::GetEnvironmentVariable("TXS_ICON", "Process")
    if (-not $icon -or -not (Test-Path $icon)) {
        $icon = $appIcon
    }
    if (Test-Path $icon) {
        $iconUri = "file:///" + ($icon -replace '\\', '/')
        $img = "<image placement='appLogoOverride' src='$iconUri'/>"
    }
}

# 音效：TXS_SOUND 指定音频文件时，toast 自身静音、由脚本独立播放
# （WinRT toast 的 audio src 只认 ms-appx/ms-winsoundevent，file:// 会被忽略并回退系统默认音，
#   所以自定义音不能靠 toast 播，必须绕开它）；TXS_SOUND=silent 时静音；都不传用系统默认通知音
$audioTag = ""
$playSound = $false
$sd = [Environment]::GetEnvironmentVariable("TXS_SOUND", "Process")
if ($sd -eq "silent") {
    $audioTag = "<audio silent='true'/>"
} elseif ($sd) {
    $sdPath = $sd
    if (Test-Path $sdPath) {
        $sdUri = "file:///" + ($sdPath -replace '\\', '/')
        $audioTag = "<audio silent='true'/>"
        $playSound = $true
    }
}

$xml = [Windows.Data.Xml.Dom.XmlDocument]::new()
$xml.LoadXml("<toast$durationAttr$activationAttr><visual><binding template='ToastGeneric'>$img<text>$t2</text><text>$m2</text></binding></visual>$audioTag</toast>")
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($AUMID)
# ToastNotifier.Setting 在部分 Windows 环境读不到（投影成 null，如 Server SKU）。
# 读得到值时照旧拦截；读不到时跳过检查直接提交，否则整条 toast 链路会被这一步截断。
$notifySetting = $null
try { $notifySetting = $notifier.Setting } catch { }
if ($null -ne $notifySetting -and $notifySetting.ToString() -ne "Enabled") {
    throw "Windows notification setting: $notifySetting"
}
$notifier.Show($toast)
# 仅确认 Windows 接受提交；免打扰等系统策略仍可能不显示横幅。
[Console]::Out.WriteLine("TXS_TOAST_SUBMITTED")

# ── 独立播放自定义音效（toast 不支持 file:// 音频，见上） ──
if ($playSound) {
    try {
        $ext = [System.IO.Path]::GetExtension($sdPath).ToLower()
        if ($ext -eq ".wav") {
            # wav 走 .NET SoundPlayer（最稳，同步播完再退出进程）
            $sp = [System.Media.SoundPlayer]::new($sdPath)
            $sp.PlaySync()
            $sp.Dispose()
        } else {
            # mp3/m4a/aac 走 WinRT MediaPlayer（系统解码器），轮询到播放结束或超时
            [Windows.Media.Playback.MediaPlayer, Windows.Media.Playback, ContentType = WindowsRuntime] | Out-Null
            [Windows.Media.Core.MediaSource, Windows.Media.Core, ContentType = WindowsRuntime] | Out-Null
            $mp = [Windows.Media.Playback.MediaPlayer]::new()
            $mp.Source = [Windows.Media.Core.MediaSource]::CreateFromUri([Uri]$sdUri)
            $mp.Play()
            $deadline = (Get-Date).AddSeconds(15)
            while ((Get-Date) -lt $deadline) {
                $pst = $mp.PlaybackSession.PlaybackState
                $ppos = $mp.PlaybackSession.Position.TotalSeconds
                $pdur = $mp.PlaybackSession.NaturalDuration.TotalSeconds
                # 播完的两种形态：Ended；或 Paused 且已到末尾（WinRT MediaPlayer 实测播完停在 Paused）
                if ($pst -eq [Windows.Media.Playback.MediaPlaybackState]::Ended) { break }
                if ($pst -eq [Windows.Media.Playback.MediaPlaybackState]::Paused -and $pdur -gt 0 -and $ppos -ge ($pdur - 0.15)) { break }
                Start-Sleep -Milliseconds 200
            }
            $mp.Dispose()
        }
    } catch {
        # 播放失败不影响通知本身（静音兜底）
    }
}
