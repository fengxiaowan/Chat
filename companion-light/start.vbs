' 小咪 · 状态灯（无黑窗启动）
' 双击即可：右下角一个点，她「看」的时候会亮起来。
' 托盘图标右键可以隐藏 / 拖动位置 / 退出。
'
' 走 launch.ps1 而不是直接起 light.ps1：
' Win11 默认终端是 Windows Terminal，-WindowStyle Hidden 对它无效，会留一个黑窗，
' 关掉那个黑窗就等于把灯一起关掉。launch.ps1 用 CreateNoWindow 起灯，才真的没有控制台。
Set W = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
W.Run "powershell -NoProfile -ExecutionPolicy Bypass -File """ & dir & "\launch.ps1""", 0, False
