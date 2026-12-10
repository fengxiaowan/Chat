# 无控制台启动器
#
# 为什么需要它：Win11 的默认终端是 Windows Terminal，powershell.exe 的
# -WindowStyle Hidden 对它无效，会留下一个可见的黑窗。关掉那个黑窗
# 就等于把灯一起关掉。
#
# ProcessStartInfo.CreateNoWindow = true 配合 UseShellExecute = false，
# 子进程根本不会创建控制台，所以不会出现黑窗。
#
# 这个启动器自己会闪一下（它自己是控制台进程），把灯拉起来之后立刻退出。

$ErrorActionPreference = 'SilentlyContinue'

$light = 'C:\Users\lyy44\Documents\deepseek-harness\default-workspace\companion-light\light.ps1'

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = 'powershell.exe'
$psi.Arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $light + '"'
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.WorkingDirectory = 'C:\Users\lyy44\Documents\deepseek-harness\default-workspace\companion-light'

[void][System.Diagnostics.Process]::Start($psi)
