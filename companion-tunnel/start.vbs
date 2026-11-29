' 静默启动 cloudflared 快速隧道（把电脑 8899 映射成公网网址）
' 当前公网地址会写进同目录的 cf.out.log，用这个日志找地址：
'   在其中搜 trycloudflare.com
' 每次启动先把旧日志归档成 cf.out.prev.log：快速隧道每次重启都换域名，
' 留着旧地址会让 /go 入口把过期的域名当成当前地址。
Dim fso, here, logPath, prevPath
Set fso = CreateObject("Scripting.FileSystemObject")
here = "C:\Users\lyy44\Documents\deepseek-harness\default-workspace\companion-tunnel"
logPath = here & "\cf.out.log"
prevPath = here & "\cf.out.prev.log"
If fso.FileExists(logPath) Then
    If fso.FileExists(prevPath) Then fso.DeleteFile prevPath, True
    fso.MoveFile logPath, prevPath
End If

Dim sh
Set sh = CreateObject("WScript.Shell")
sh.Run """C:\Users\lyy44\Documents\deepseek-harness\default-workspace\companion-tunnel\cloudflared.exe"" tunnel --url http://127.0.0.1:8899 --protocol http2 --logfile ""C:\Users\lyy44\Documents\deepseek-harness\default-workspace\companion-tunnel\cf.out.log"" --loglevel info", 0, False
