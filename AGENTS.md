# 本工作区规则（对在这里干活的 AI 永久生效）

## 必须主动弹桌面提醒

以下三种时机，你必须**主动**给用户弹 Windows 右下角通知（不要等用户自己发现）：

1. **一段活儿干完了** —— 例如改完代码、跑完测试、生成/修复完文件、装完依赖、排查完问题。
2. **需要用户拍板/批准** —— 例如装依赖、删文件、覆盖文件、选方案、需要用户输入才能继续。
3. **遇到报错或卡住** —— 出问题或长时间没进展时，立刻叫用户，别让用户干等。

## 怎么弹

用 `pwsh` 工具执行这个脚本（路径固定，不要改）：

```
powershell -NoProfile -ExecutionPolicy Bypass -File "C:\Users\lyy44\Documents\deepseek-harness\default-workspace\tools\notify.ps1" -Title "标题" -Message "内容"
```

- 场景 1（干完活）用普通模式，标题带「小喵」前缀，例如 `小喵：活儿干完啦`。
- 场景 2 和 3（需要拍板 / 报错卡住）**必须加 `-Urgent`**，用更响的提示音，例如：
  `... -Title "小喵：需要你拍板！" -Message "装依赖需要你同意" -Urgent`
- 通知标题和内容用简洁中文，一句话说清「发生了什么 + 需要你做什么」。
- 弹完通知后，在回复里正常说明情况即可，不用重复通知内容。

## 提醒脚本的说明

- 脚本文件必须保持 **UTF-8 带 BOM**，否则 PowerShell 5.1 解析中文会报错。如需重写，用：
  `[System.IO.File]::WriteAllText($p, $c, (New-Object System.Text.UTF8Encoding $true))`
- 标题/内容里的 `<>&"` 脚本内部已做 XML 转义，直接传即可。

## 这条规则本身

- 本规则是对「干活 agent」生效的，跟聊天陪伴的「小喵」人格是两套独立系统，互不影响。
- 不要在聊天陪伴插件（companion 目录）里加任何「提醒」相关规则。

## 绝不许动用户的「主对话」指针（硬规则）

companion 的 `data/current.json` 指向用户正在聊的那段主对话。**任何测试、脚本、调试都绝不能把它切走**，否则用户会突然"历史没了、变成一个小对话"。

已经做了代码级保护，你不必依赖记忆：

- `data/primary-thread.json` 钉着主对话 id；`saveThread` 只允许把 `current` 写给 primary，写其它 threadId（测试用的临时对话）时**不碰 current**。
- 服务每次启动会自愈：把 `current` 强制拉回 primary。

所以你做联调/自测时：

1. 用**临时 threadId**（例如 `zz-test-*`）调 `/save` 或建临时对话，**不要用主对话的 id**。
2. 测完把临时 thread 目录移出 `data/threads/`（挪到 `data/threads-backup/` 即可，别直接删）。
3. **不要手动改 `data/current.json` 或 `data/primary-thread.json`**。如果确实要切主对话（比如用户要求合并/换对话），先跟用户确认。
4. 如果你的操作可能影响主对话（迁移、合并、批量改动），先备份到 `data/threads-backup/` 再动手。
