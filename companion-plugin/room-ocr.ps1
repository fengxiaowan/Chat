# 对一张 PNG 做本地 OCR，输出纯文本。不联网、不调模型、零 token。
#
# 用法：powershell -File room-ocr.ps1 -Path "x.png" [-MaxChars 3000]
# 输出：第一行 @@MS=耗时@@，之后是正文。
#
# 为什么用 Windows 自带 OCR 而不是视觉模型：
#   实测 1422x889 全屏 115ms，零成本。而一次视觉模型调用要几秒 + 上千 token。
#   她要的绝大多数时候只是「屏幕上的字」，不是「画面长什么样」。

param(
  [Parameter(Mandatory = $true)][string]$Path,
  [int]$MaxChars = 3000
)

$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Runtime.WindowsRuntime

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function Await($op, $type) {
  $m = $asTaskGeneric.MakeGenericMethod($type)
  $task = $m.Invoke($null, @($op))
  $task.Wait(-1) | Out-Null
  return $task.Result
}

$sw = [System.Diagnostics.Stopwatch]::StartNew()

try {
  $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
  $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
  $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
  $null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]

  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Path)) ([Windows.Storage.StorageFile])
  $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bmp = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])

  $lang = New-Object Windows.Globalization.Language 'zh-Hans-CN'
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
  if (-not $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
  if (-not $engine) { Write-Output '@@ERR=no-engine@@'; exit 1 }

  $result = Await ($engine.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])

  # 逐行拼，行内按词块拼。CJK 的每个字是独立词块，直接 Join 会变成「编 辑 器」，
  # 所以这里按「两个块是否都是 CJK」决定要不要补空格。
  $sb = New-Object System.Text.StringBuilder
  foreach ($line in $result.Lines) {
    $prevCjk = $false
    $first = $true
    foreach ($w in $line.Words) {
      $t = $w.Text
      if ($t -eq '') { continue }
      $isCjk = $t -match '^[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]+$'
      if (-not $first -and -not ($isCjk -and $prevCjk)) { [void]$sb.Append(' ') }
      [void]$sb.Append($t)
      $prevCjk = $isCjk
      $first = $false
    }
    [void]$sb.Append("`n")
  }

  $text = $sb.ToString().Trim()
  # 兜底：还有些地方会留下「字 字」的缝隙
  $text = [regex]::Replace($text, '(?<=[\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])', '')

  if ($text.Length -gt $MaxChars) { $text = $text.Substring(0, $MaxChars) }

  $sw.Stop()
  Write-Output ('@@MS=' + $sw.ElapsedMilliseconds + '@@')
  Write-Output $text
} catch {
  Write-Output ('@@ERR=' + $_.Exception.Message + '@@')
  exit 1
}
