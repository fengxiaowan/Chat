' Guardian: keep the standalone chat service on 8788 alive (no DSH needed).
' Probes the no-auth /healthz endpoint every 30 seconds; launches start.vbs if offline.
' ASCII only: wscript parses this file as ANSI, so no non-ASCII text here.
'
' IMPORTANT: do NOT probe /liao. It requires Basic auth, and its 401 carries a
' WWW-Authenticate header that pops a Windows credential dialog, and under load the
' synchronous probe can time out and look "offline", making us relaunch forever.

Option Explicit

Dim startVbs, port
startVbs = "C:\Users\lyy44\Documents\deepseek-harness\default-workspace\companion-standalone\start.vbs"
port = 8788

Dim sh
Set sh = CreateObject("WScript.Shell")

Call EnsureRunning()

Do While True
    WScript.Sleep 30000
    Call EnsureRunning()
Loop

Sub EnsureRunning()
    If Not IsOnline() Then
        sh.Run "wscript.exe """ & startVbs & """", 0, False
        ' Give the new instance time to bind the port before we probe again.
        WScript.Sleep 8000
    End If
End Sub

Function IsOnline()
    On Error Resume Next
    Dim xhr
    Set xhr = CreateObject("MSXML2.XMLHTTP")
    ' Bound every network phase so a stalled probe can never block the loop.
    xhr.setTimeouts 4000, 4000, 4000, 4000
    xhr.open "GET", "http://127.0.0.1:" & port & "/healthz", False
    xhr.setRequestHeader "Cache-Control", "no-cache"
    xhr.send ""
    ' Any HTTP response (200, 401, ...) means the process is alive and listening.
    IsOnline = (Err.Number = 0)
    Err.Clear
    On Error GoTo 0
    Set xhr = Nothing
End Function
