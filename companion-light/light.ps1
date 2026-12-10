# 小咪的状态灯
#
# 一个点。她「看」的时候从暗灰变成青绿、变亮；4 秒没新信号自己暗回去。
# 屏幕上不出现任何文字——文字会打扰你看东西。看的是什么，托盘图标的悬停提示里有。
#
# 托盘图标（任务栏右下角）右键：
#   · 隐藏 / 显示这个点
#   · 拖动位置…  —— 进入可拖动模式，拖到哪算哪，松手自动保存并恢复鼠标穿透
#   · 退出
#
# 三条硬要求：
#   1) 始终置顶，全屏也压得住
#   2) 不抢焦点、不拦鼠标（WS_EX_TRANSPARENT / WS_EX_NOACTIVATE）
#   3) 单向只读 state.json，灯挂了不影响她干活
#
# 注意：本文件必须存成 UTF-8 带 BOM，否则 PS 5.1 按 GBK 读会把中文注释吃掉换行。

$ErrorActionPreference = 'Stop'

# 单实例：重复启动时后来的直接退出
$mutex = New-Object System.Threading.Mutex($false, 'Global\XiaomiRoomLight')
if (-not $mutex.WaitOne(0)) { exit 0 }

$roomDir = 'C:\Users\lyy44\Documents\deepseek-harness\default-workspace\companion-plugin\data\room'
$stateFile = Join-Path $roomDir 'state.json'
$posFile = Join-Path $roomDir 'light-pos.json'
$LOOKING_MS = 4000
$SIZE = 26

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WinLight {
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr h, int i, int v);
}
"@

$COL_ON = [System.Drawing.Color]::FromArgb(72, 209, 178)
$COL_OFF = [System.Drawing.Color]::FromArgb(118, 122, 128)
$BG = [System.Drawing.Color]::FromArgb(26, 28, 32)

# ---------- 托盘图标：自己画一个圆点，不用系统默认图标 ----------
function New-DotIcon($color) {
  $bmp = New-Object System.Drawing.Bitmap 32, 32
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.Clear([System.Drawing.Color]::Transparent)
  $b = New-Object System.Drawing.SolidBrush $color
  $g.FillEllipse($b, 5, 5, 22, 22)
  $g.Dispose(); $b.Dispose()
  $ico = [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
  $bmp.Dispose()
  return $ico
}

# ---------- 窗体 ----------
$form = New-Object System.Windows.Forms.Form
$form.FormBorderStyle = 'None'
$form.StartPosition = 'Manual'
$form.TopMost = $true
$form.ShowInTaskbar = $false
$form.BackColor = $BG
$form.ClientSize = New-Object System.Drawing.Size($SIZE, $SIZE)
# WinForms 会在 Shown 时按系统字体/DPI 自动缩放窗体，26 会被撑成 136x39。
# 关掉自动缩放，并把最小/最大尺寸锁死，双保险。
$form.AutoScaleMode = [System.Windows.Forms.AutoScaleMode]::None
$form.MinimumSize = New-Object System.Drawing.Size($SIZE, $SIZE)
$form.MaximumSize = New-Object System.Drawing.Size($SIZE, $SIZE)
$form.Opacity = 0.25

$script:looking = $false
$script:dragMode = $false
$script:dragging = $false
$script:hidden = $false
$script:offX = 0
$script:offY = 0
$script:dragStart = 0

function Set-ClickThrough($on) {
  $ex = [WinLight]::GetWindowLong($form.Handle, -20)
  $base = $ex -band (-bnot 0x20)
  if ($on) { $base = $base -bor 0x20 }
  [void][WinLight]::SetWindowLong($form.Handle, -20, ($base -bor 0x80000 -bor 0x8000000))
}

function Save-Pos {
  try {
    $o = @{ x = $form.Left; y = $form.Top; hidden = $script:hidden }
    [System.IO.File]::WriteAllText($posFile, ($o | ConvertTo-Json -Compress), (New-Object System.Text.UTF8Encoding $false))
  } catch {}
}

function Load-Pos {
  $wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
  $x = $wa.Right - $SIZE - 18
  $y = $wa.Bottom - $SIZE - 18
  try {
    if (Test-Path -LiteralPath $posFile) {
      $o = [System.IO.File]::ReadAllText($posFile) | ConvertFrom-Json
      if ($null -ne $o.x) { $x = [int]$o.x }
      if ($null -ne $o.y) { $y = [int]$o.y }
      if ($o.hidden -eq $true) { $script:hidden = $true }
    }
  } catch {}
  # 夹回屏幕内，防止换了分辨率之后跑到看不见的地方
  if ($x -lt $wa.Left) { $x = $wa.Left }
  if ($y -lt $wa.Top) { $y = $wa.Top }
  if ($x -gt ($wa.Right - $SIZE)) { $x = $wa.Right - $SIZE }
  if ($y -gt ($wa.Bottom - $SIZE)) { $y = $wa.Bottom - $SIZE }
  $form.Left = $x
  $form.Top = $y
}

$form.add_Paint({
  param($s, $e)
  $g = $e.Graphics
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.Clear($BG)
  if ($script:looking) {
    $b = New-Object System.Drawing.SolidBrush $COL_ON
    $g.FillEllipse($b, 7, 7, 12, 12)
    $b.Dispose()
  } else {
    $b = New-Object System.Drawing.SolidBrush $COL_OFF
    $g.FillEllipse($b, 8, 8, 10, 10)
    $b.Dispose()
  }
})

$form.add_Shown({
  Load-Pos
  if ($script:hidden) { $form.Hide() }
})

# 拖动：只在「拖动位置」模式下生效（那时鼠标穿透是关掉的）
$form.add_MouseDown({
  param($s, $e)
  if ($script:dragMode -and $e.Button -eq 'Left') {
    $script:dragging = $true
    $script:offX = [System.Windows.Forms.Cursor]::Position.X - $form.Left
    $script:offY = [System.Windows.Forms.Cursor]::Position.Y - $form.Top
  }
})
$form.add_MouseMove({
  param($s, $e)
  if ($script:dragging) {
    $form.Left = [System.Windows.Forms.Cursor]::Position.X - $script:offX
    $form.Top = [System.Windows.Forms.Cursor]::Position.Y - $script:offY
  }
})
$form.add_MouseUp({
  param($s, $e)
  if ($script:dragging) {
    $script:dragging = $false
    $script:dragMode = $false
    Save-Pos
    Set-ClickThrough $true
    # 拖完要按当前状态恢复透明度，不能一律设成亮——
    # 否则她没在看的时候，这个点会一直亮着。
    if ($script:looking) { $form.Opacity = 0.95 } else { $form.Opacity = 0.25 }
    $form.Invalidate()
  }
})

# ---------- 托盘 ----------
$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = New-DotIcon $COL_ON
$tray.Text = '小咪的状态灯'
$tray.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$itemToggle = $menu.Items.Add('隐藏这个点')
$itemDrag = $menu.Items.Add('拖动位置…')
[void]$menu.Items.Add('-')
$itemExit = $menu.Items.Add('退出')

$tray.ContextMenuStrip = $menu

$itemToggle.add_Click({
  $script:hidden = -not $script:hidden
  if ($script:hidden) { $form.Hide(); $itemToggle.Text = '显示这个点' }
  else { $form.Show(); $itemToggle.Text = '隐藏这个点' }
  Save-Pos
})

$itemDrag.add_Click({
  if ($script:hidden) {
    $script:hidden = $false
    $form.Show()
    $itemToggle.Text = '隐藏这个点'
  }
  $script:dragMode = $true
  $script:dragStart = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  Set-ClickThrough $false
  $form.Opacity = 1.0
  $form.Activate()
})

$itemExit.add_Click({
  Save-Pos
  $tray.Visible = $false
  $tray.Dispose()
  [System.Windows.Forms.Application]::Exit()
})

# ---------- 轮询 ----------
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 400
$script:styled = $false
$script:lastWhat = ''

$timer.add_Tick({
  # 窗口起来之后再设一次扩展样式，放 Shown 里有时会被 WinForms 覆盖回去
  if (-not $script:styled) {
    $script:styled = $true
    Set-ClickThrough $true
  }

  # 进了拖动模式却没拖（点了菜单就去干别的），15 秒后自动退出。
  # 否则这个点会一直全亮，还挡鼠标。
  if ($script:dragMode -and -not $script:dragging) {
    $idleMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - $script:dragStart
    if ($idleMs -gt 15000) {
      $script:dragMode = $false
      Set-ClickThrough $true
      Save-Pos
      if ($script:looking) { $form.Opacity = 0.95 } else { $form.Opacity = 0.25 }
    }
  }

  $isLooking = $false
  $what = ''
  try {
    if (Test-Path -LiteralPath $stateFile) {
      $raw = [System.IO.File]::ReadAllText($stateFile)
      if ($raw) {
        $o = $raw | ConvertFrom-Json
        $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $age = $now - [int64]$o.at
        if ($age -ge 0 -and $age -lt $LOOKING_MS) {
          $isLooking = $true
          $what = [string]$o.what
        }
      }
    }
  } catch {}

  if ($isLooking -ne $script:looking) {
    $script:looking = $isLooking
    if (-not $script:dragMode) { $form.Opacity = if ($isLooking) { 0.95 } else { 0.25 } }
    $form.Invalidate()
  }

  # 看的是什么放进托盘悬停提示，屏幕上不出现文字
  if ($what -ne $script:lastWhat) {
    $script:lastWhat = $what
    if ($isLooking -and $what) {
      $t = '小咪在看 · ' + $what
      $tray.Text = $t.Substring(0, [Math]::Min(63, $t.Length))
    } else {
      $tray.Text = '小咪的状态灯'
    }
  }
})
$timer.Start()

[void][System.Windows.Forms.Application]::Run($form)
