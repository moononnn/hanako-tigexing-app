' 提个醒：点通知跳会话的启动器。
' 协议直接指向 powershell.exe 时，即使加了 -WindowStyle Hidden 也会闪一下黑框；
' 用 wscript（GUI 宿主）拉起，窗口根本不会创建。
Dim sh, fso, base, target, arg
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
base = fso.GetParentFolderName(WScript.ScriptFullName)
target = base & "\open-bridge.ps1"
arg = ""
If WScript.Arguments.Count > 0 Then arg = WScript.Arguments(0)
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & target & """ """ & arg & """", 0, False
