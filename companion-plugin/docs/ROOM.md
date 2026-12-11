# 房间：她能看见和动手的通道层

> 2026-12-11 落地。第一阶段只做**通道**，不接模型，零 token 消耗。
> 第二阶段接了两个显式指令「看屏」「截屏」，见下面「指令」一节。

## 指令：看屏 / 截屏

> **当前状态：关闭。** 开关在 `companion-plugin/web/tune.json` 的 `"screenCmd": false`。
> `tune()` 每次现读这个文件，改成 `true` 即时生效，不用重启。
> 关着的时候她说「看不了屏」，不会假装看见——实测过，不加提示她会编一句
> 「瞄了一眼，光标还停在输入框里」。

**默认她看不见屏幕，连一张缩略图都不拍。** 只有对方亲口说，才看一次。
方向永远是对方发起的——这样「她在看」永远有来源，不用她自己去猜该不该抬，也不像偷看。

| 说什么 | 她做什么 | 耗时 | 成本 | 产出 |
|---|---|---|---|---|
| 看屏 / 看屏幕 / 看一下屏幕 | 标题 + 前台 + 剪贴板；前台是编辑器就读原文件，否则本地 OCR | 0.4~1.1s | **0 token** | 文字 |
| 截屏 / 截图 / 截个屏 / 截张图 | 真的拍一张，缩到 1400 长边转 jpg，作为图片附件交给主模型 | ~0.5s | ~700 token | 画面 |
| 其他任何话 | 什么都不做 | 0 | 0 | — |

- 截屏走的是**主模型直接看图**，不是再叫一次视觉模型描述给她听——她本来就会看图，
  多叫一次等于同一张图付两份钱。
- 两条路都会点亮状态灯（`markLooking`），看的时候主人一定知道。
- 指令识别在 `index.js` 的 `screenIntent()`，14 个用例见 `_room_cmd_test.mjs`。
  先说「截了张图发你」这种叙述不算指令——那是他在描述自己做过的事。
- 例外：这条消息本身已经带了图片，说「截图」多半是在说那张图，不会再拍自己的屏。
- 每次触发都会写 `journal`（`cmd-look` / `cmd-shot`）并在 server.log 打一行
  `[chat] 屏幕指令: look`，方便排查「到底有没有生效」。
- 执行点在 `openSse` 之后，先发一条 `thinking` 再去拍/读——不然客户端会盯着
  「正在输入」空等一秒。实测端到端：看屏 6.0s（含模型），截屏 6.7s（含模型）。

## 为什么是这个形态

她自己判过：连续截图点坐标对她是结构性不成立的——「我读一张图要花时间，看完这一张，
屏幕上东西可能已经变了，我按的坐标就全废了。那不像手慢，像眼睛和手不在一个时间线上。」

所以给的不是鼠标，是**文本**：窗口标题、前台应用、目录、命令输出。一次拿到完整一段，
想清楚再动一下。慢但准。

边界用「空间」划，不用「功能清单」——拆成十二个工具，她身上自己拿主意那点东西就没了。

## 文件

- `companion-plugin/room.js` —— 通道模块，可脱离聊天服务单独跑
- `_room_probe.mjs` —— 自测脚本，`node _room_probe.mjs` 随时重跑
- `companion-light/` —— 状态灯（她「看」的时候你得知道）
- 数据：`companion-plugin/data/room/`（已 gitignore）

## 通道与实测（1422×889，单屏）

| 通道 | 耗时 | 说明 |
|---|---|---|
| 列窗口标题 | ~350ms | 有标题的顶层窗口 |
| 前台窗口 | ~370ms | Win32 GetForegroundWindow |
| 读剪贴板 | ~200ms | 截断 500 字 |
| 列目录 | ~260ms | 只允许 Desktop / Documents / Downloads / 房间 |
| 截屏 | ~280ms | VirtualScreen 全屏 PNG，不调模型 |
| 跑命令 | ~240ms | cwd 锁在房间，黑名单硬拦 |
| 打包快照 | ~1s | 三路并行，产出 300 字左右 |

**瓶颈不在通道，在解读。** 截屏 280ms 很快，慢的是「看懂这张图」——那要视觉模型。
所以「看屏幕」的成本全在模型侧，通道侧已经没有优化空间了。

窗口标题 + 前台应用 + 剪贴板，加起来 1 秒、零成本，已经够拼出「你在写代码 / 看剧 / 聊 QQ」。
截图是补充，不是主力。

## 安全边界

- 房间内：能写、能跑命令
- 房间外：只读（Desktop / Documents / Downloads），写没开
- 危险命令：黑名单硬拦（format / diskpart / shutdown / Remove-Item -Recurse / reg delete…）
- **这是防线不是沙箱**。真正的隔离靠「cwd 锁在房间 + 房间外只读」

## 读屏幕上的字：三层，从免费到昂贵

她要的绝大多数时候只是「屏幕上写了什么」，不是「画面长什么样」。所以按成本分层，
`room.js` 的 `peek()` 把这三层串成一条默认路径，`room-eye.mjs` 的 `lookDeep()` 是最后一层。

| 层 | 手段 | 实测耗时 | 成本 | 适用 |
|---|---|---|---|---|
| 0 | 窗口标题 + 前台进程 + 剪贴板 | ~450ms（三路并行） | 0 | 知道「你在哪个程序」 |
| 0 | **标题解析出文件名 → 直读磁盘** | 首搜 244ms，之后 **2ms** | 0 | 代码场景**最准**，比截图强得多 |
| 1 | **截图 + Windows 自带 OCR** | **165ms**（截屏 50 + 识别 115），端到端 ~670ms | **0 token** | 屏幕上的文字 |
| 1 | UI Automation 控件树 | ~160ms | 0 | 原生 Win32/WPF 应用 |
| 2 | 视觉模型看图 | ~5s | ~740 token / 71KB 图 | 图表、UI 布局、图里的东西 |

**关键实测结论：**

- **本地 OCR 有简体中文**，`zh-Hans-CN`，165ms，零 token。`see()` 走这条路。
  从 Node 调用因为要起 PowerShell 进程，端到端约 **670ms**（比纯计算多出的部分是进程启动）。
  比一次模型判断（2500ms）还快，而且不花钱。
- **UIA 对 Electron 应用基本无效**。实测 WorkBuddy（Electron）只遍历到 3 个控件，
  拿到 2 段文字，全是外壳。VS Code、Discord 这类都是同样的结果。
- **对代码场景，最好的「看」不是看屏幕，是读文件。** VS Code 窗口标题是
  `file.js - 项目名 - Visual Studio Code`，能解析出文件名，然后在项目里找到它读全文。
  OCR 读代码会丢缩进、混淆标点（实测把 `PRC` 认成 `P rc`），不可用于精确判断。
  解析器 13 个用例全过（vscode / cursor / windsurf / sublime / notepad++ / 记事本），
  认不出就返回 null，不猜。
- **文件路径会记在 `data/room/files.jsonl` 里**。第一次靠递归搜（Depth 4，带 `-Filter`
  过滤在服务端做，只要 20~50ms，加进程启动共 244ms），之后按文件名直接命中，2ms。
  她会像人一样记住东西放在哪。
- **OCR 之前先把图裁到前台窗口**。前台是最大化窗口时省不了多少字（204 vs 212），
  但前台是小窗口时能砍掉整块背景，而且省掉任务栏那些永远不变的字。
- **剪贴板是免费的精确通道**。她可以说「你复制一下给我」，比什么都准。
- **视觉模型只在「薄」的时候才抬**。`peek()` 回来的 `thin` 标记意思是「几乎没认出字」——
  多半是图、视频、画布、游戏，这种才值得花 740 token 看一眼。有字就绝不升级。

三层的实际差距：读文件 2ms / 0 token，OCR 670ms / 0 token，视觉 5000ms / 740 token。
所以默认顺序是 **读文件 → OCR → 视觉**，而且第三层要显式开（`glance({escalate:true})`）。

OCR 的中文分词问题：Windows OCR 把每个汉字当成独立词块，直接拼接会变成「编 辑 器」。
`room-ocr.ps1` 里按「两个块是否都是 CJK」决定要不要补空格，最后再用 lookbehind 正则兜一遍。

OCR 出来的字还会和已知信息重复（标签页标题、任务栏），`dedupeOcr()` 去掉和前台标题
重复的行、去掉一两个字的噪声，实测能砍掉三成字数——直接换成省下来的 token。

## 状态灯

`companion-light/light.ps1`，双击 `start.vbs` 启动。

- 一个 26×26 的点，**屏幕上不出现任何文字**（文字会打扰看东西）
- 空闲：暗灰小点、25% 不透明；在看：青绿点、95% 不透明
- 看的是什么放在**托盘图标的悬停提示**里（`小咪在看 · 豆包`），不占屏幕
- 托盘右键：隐藏 / 显示、拖动位置…、退出
- 拖动位置：临时关掉鼠标穿透，拖完自动保存到 `data/room/light-pos.json` 并恢复穿透
- 始终置顶 + 鼠标穿透（`WS_EX_TRANSPARENT`）+ 不抢焦点（`WS_EX_NOACTIVATE`）
- 单实例靠命名互斥量 `Global\XiaomiRoomLight`
- 4 秒没有新信号自己暗掉，不需要谁去关

### 脱离 WorkBuddy 独立运行

**不能用 `Start-Process` 或普通子进程启动**——那样它挂在 WorkBuddy 的进程树里，
WorkBuddy 一关就跟着没了。

**也不能指望 `-WindowStyle Hidden`。** Win11 的默认终端是 Windows Terminal，
那个参数对 Terminal 无效，会留一个**可见的黑窗**——而关掉黑窗就等于把灯一起关掉。

正确姿势是 `launch.ps1`：用 `ProcessStartInfo` 的 `CreateNoWindow = true`
配合 `UseShellExecute = false`，子进程根本不创建控制台。

```
# 启动（WMI 创建，父进程是 WmiPrvSE，彻底脱离）
([wmiclass]'Win32_Process').Create('powershell.exe -NoProfile -ExecutionPolicy Bypass -File "...\launch.ps1"')

# 或者双击 start.vbs（它也是转给 launch.ps1）
# 开机自启已配好：
%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\XiaomiLight.vbs
```

注意：`launch.ps1` 自己会闪一下黑窗（它本身是控制台进程），拉起灯之后立刻退出。
灯本身没有控制台。

## 三个 WinForms 坑

**1. `ClientSize` 在 Shown 时会被自动缩放改掉。**
设了 26×26，窗口起来变成 136×39。修法：
`AutoScaleMode = None` + `MinimumSize` / `MaximumSize` 都锁成 26×26。

**2. `FormBorderStyle = None` 时 `Height` 仍可能被撑大**（26 → 39）。
用 `ClientSize` 定位，不要用 `Width` / `Height` 算坐标。

**3. 屏幕捕获（CopyFromScreen / BitBlt）抓不到分层窗口。**
验证指示灯是否真的画出来了，要用 `PrintWindow` 抓窗口自身，不能抓全屏。

## 两个编码坑（都会让通道静默失效）

**1. PowerShell 往管道写中文用系统 OEM 码页（GBK），Node 按 UTF-8 读就是一片 `����`。**
窗口标题、剪贴板全糊。修法：每个脚本开头强设
`$OutputEncoding` / `[Console]::OutputEncoding` 为 UTF8（见 `room.js` 的 `PREAMBLE`）。

**2. .ps1 里有中文就必须存成 UTF-8 **带 BOM**。**
PS 5.1 把无 BOM 的 UTF-8 当 GBK 读，3 字节的中文会吃掉后面的字符，
把行尾的换行吞掉，语法直接断在莫名其妙的地方。报错位置看起来完全无关。
转换：`open(p,encoding='utf-8-sig').write(open(p,encoding='utf-8').read())`

## 还没做

- 她自己主动决定要不要看（现在必须对方开口，这是故意的）
- act 循环（要调模型，会花 token）
- 房间外写（要「举手」，复用探索的 `need_help`）
- 她自己造工具（`房间/tools/`，第一块石头）

## 自测脚本

| 脚本 | 验什么 |
|---|---|
| `_room_probe.mjs` | 所有通道的耗时和原始输出 |
| `_room_cmd_test.mjs` | 「看屏 / 截屏」指令识别，14 个用例 |
| `_room_cmd_run_test.mjs` | 两个指令的真实产物（文字 / dataUrl） |
| `_room_peek_test.mjs` | `peek()` 分层路径、`see()` 对照、`lookDeep()` |
| `_room_title_test.mjs` | 标题解析 13 个用例 + 真读一次 |
| `_room_read_test.mjs` | 首次搜 244ms → 之后记忆命中 2ms |
| `_room_peek_editor_test.mjs` | `peek()` 在编辑器前台时走读文件而不是 OCR |
| `_room_eye_test.mjs` | 判断准确率（6 个场景） |
