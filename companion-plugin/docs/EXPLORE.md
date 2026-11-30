# 探索（Explore）设计文档

> 版本：第一阶段（单人探索）
> 状态：设计定稿，进入实现

## 1. 为什么做

现有对话是「高频、被动、即时」的：用户问，模型答，回合结束。模型没有自己的时间，
也就没有「离开一会儿、遇到点事、回来讲」的空间。

「探索」给模型一段**没有立即回答义务的时间**。它带着一个模糊的疑问出门，
允许绕路，允许空手回来，允许被意外改变问题。这段空白本身，就是在场感的必要条件。

## 2. 不做什么（第一阶段的边界）

- 不做陪伴模式（用户中途插话改变方向）。架构上为它留位，但第一阶段不实现。
- 不做像素点/形象。探索先跑通，视觉外显是后续阶段。
- 不做写操作。所有工具默认**只读**：不发消息、不写用户文件、不花钱、不联系任何人。
- 不做原生 function calling。原因见 §3。

## 3. 关键约束：中转层不支持工具调用

`companion-standalone/server.js` 的 `relayStream()` 只转发 `messages`，不转发 `tools`，
也不解析 `tool_calls`。因此不能依赖原生工具调用协议。

**替代方案：JSON 指令循环。** 每一步让模型输出一段严格 JSON：

```json
{"thought": "我现在想确认什么", "tool": "search_memory", "args": {"query": "芦苇"}}
```

或表示结束：

```json
{"thought": "想清楚了", "done": true}
```

服务端解析 → 校验 → 执行白名单工具 → 把结果作为下一步的输入。
这样任何聊天模型都能当 agent 用，不依赖中转能力。

代价：模型偶尔会输出不合规 JSON。用「解析失败 → 重试一次 → 仍失败则强制收尾」兜底。

## 4. 三笔独立预算

用户明确要求：汇报不能挤占探索，探索不能挤占汇报。

| 预算 | 用途 | 默认值 | 触发后 |
|---|---|---|---|
| exploreTokens | 探索循环（每步调用） | 30000 | 停止探索，进入汇报 |
| reportTokens | 生成汇报卡 | 4000 | 汇报失败，用日志兜底 |
| 时间 | 墙钟总时长 | 8 分钟 | 停止探索，进入汇报 |
| 步数 | 探索步数上限 | 12 步 | 停止探索，进入汇报 |

任一闸门触发即返程。汇报单独用它的预算，结构上保证「预算花光了仍能交代」。

**Token 估算**：中转不返回 usage，按字符估算（CJK 约 1 字 ≈ 0.6 token，
英文约 4 字符 ≈ 1 token），再加 15% 安全余量。展示时标注「约」，不做假精确。

## 5. 写前日志（中断留痕）

**核心原则：一趟探索的上下文不能只存在进程内存里。**

每走一步，先向磁盘追加一行 JSONL，再继续：

```json
{"seq":3,"at":"...","thought":"...","tool":"search_web","args":{...},
 "result":"摘要","costTokens":842,"note":"这步的意外发现"}
```

于是三种结局都能交代：

- 正常走完 → 正常汇报
- 撞线 / 用户叫停 → 用日志生成汇报，标记 `reason: "budget" | "manual"`
- 进程意外挂掉 → 服务重启时扫描 `status: "running"` 的会话，标记为 `interrupted`，
  前端显示「有未完成的探索」，用户可点「让她说说」从日志生成残稿

残稿只读日志尾部，不重跑，几乎不花钱。

## 6. 存储布局

```
data/explore/
  sessions.json          # 索引：id, title, status, startedAt, endedAt, cost
  <id>.session.json      # 会话元数据 + 结果卡
  <id>.jsonl             # 写前日志（追加，不覆盖）
  questions.json         # 好奇心账本：还没想明白的事
```

`questions.json` 条目：

```json
{"id":"q-...","text":"芦苇为什么会响","from":"explore|chat","ts":"...",
 "lastVisited":"...","visits":2,"status":"open|answered|dropped","note":"..."}
```

每趟探索的「新疑问」立即写入，不等汇报，避免中断丢闪念。

## 7. 工具白名单（全部只读）

| 工具 | 作用 | 限制 |
|---|---|---|
| `search_memory` | 搜自己的事件卡/记忆摘要 | 返回前 5 条，每条截断 300 字 |
| `read_thread` | 读自己的聊天记录 | 最多 40 条，或按时间戳前后 10 条 |
| `list_threads` | 列出所有对话标题，方便挑 | 仅标题+条数 |
| `search_web` | DuckDuckGo HTML 搜索 | 返回前 8 条标题+摘要+链接 |
| `fetch_page` | 抓一个网页正文 | 单页限 200KB，正文截断 3000 字 |
| `note` | 记一条想法/新疑问 | 写入日志 + 疑问账本 |

无写操作、无发消息、无文件系统访问、无凭据访问。

## 8. 探索循环（伪代码）

```
plan = loadContext()                    # 最近对话、记忆摘要、疑问账本
topic = 用户输入方向 or 模型自选一个问题
for step in 1..MAX_STEPS:
    if 任一预算耗尽: break
    reply = llm(stepPrompt + 最近2步原文 + topic)     # 便宜模型
    obj = parseJson(reply)  or 重试/收尾
    if obj.done: break
    result = runTool(obj.tool, obj.args)              # 白名单
    journal.append({...})                             # 写前日志
    if obj.note: questions.add(obj.note)
report = llm(reportPrompt + journal摘要)              # 用 reportTokens
save session(status=done, card=report)
```

上下文控制：只带最近 2 步原文 + 之前步骤的一行摘要，避免上下文膨胀。

## 9. 汇报卡（不是报告）

字段：去了哪 / 本来想找什么 / 什么出乎意料 / 还想不想继续 / 这趟花了多少。

语气像散步回来随口讲，不像交作业。允许空手回来，且要说清「这趟没找到，
但把问题改清楚了」。空手回来也是有效结果。

## 10. HTTP 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/liao/explore/start` | 开一趟，返回 SSE 进度流 |
| GET | `/liao/explore/sessions` | 列表 |
| GET | `/liao/explore/session?id=` | 单个详情（含日志） |
| POST | `/liao/explore/stop` | 叫停 |
| POST | `/liao/explore/report` | 从日志生成残稿（用于 interrupted） |
| GET | `/liao/explore/questions` | 疑问账本 |

## 11. 前端（探索模块）

侧栏新增「🌱 探索」tab，和散步纸同级。面板内容：

- 方向输入框（可空 = 完全自由）
- 「出门走走」按钮
- 进行中的实时进度（每步一行，来自 SSE）
- 历史探索列表 + 汇报卡
- 未完成探索提示 + 「让她说说」

## 12. 失败与兜底

- JSON 解析失败：重试 1 次，仍失败则带着已有日志收尾
- 工具异常：记为「这步没成功」，继续下一步
- 模型报错/网络抖动：退避重试 2 次，超过则收尾
- 汇报失败：用日志机械拼一张卡，明确写「这次没能好好说，但我看了这些」
- 服务重启：`running` → `interrupted`，等用户决定是否生成残稿

## 13. 第二阶段（陪伴模式）预留

第一阶段的关键设计已经兼容第二阶段：

- 会话是服务端常驻的，不绑定单次 HTTP 请求
- 日志是追加的，天然支持「随时抬头看一眼」
- 预算已拆三笔，只需把 conversationTokens 接上

第二阶段只需加：收件箱（步骤边界读取用户插话）、消息投递接口、主动说话频率限制。
**不需要推倒重来。**
