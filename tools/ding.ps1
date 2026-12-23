# Simple end-of-turn chime. Sound only, no toast, exits when playback ends.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File ding.ps1
param([string]$Sound = 'C:\Windows\Media\Windows Notify System Generic.wav')
$p = New-Object System.Media.SoundPlayer $Sound
$p.PlaySync()
Write-Output 'ding'