# swapkey.bat 改造方案（未施工，存档待用）

> 状态：**方案已定，代码未动**。下次要改时照这份文档直接施工。
> 日期：2026-12-13

## 一、要解决的问题

聊天页（小咪 8788）平时走中继站，中继抽风时要切到官方 API 才能继续用。
现在每次切换都得重填 key，麻烦。

用户明确否决了「在设置页里一键切换」——因为 server.js 的配置是启动时读一次的
模块级常量，页面里切必须重启，不如不改。所以**继续用 swapkey.bat，强化它**。

## 二、现状的三个硬伤

### 1. 每切一次就要重填 key
`swapkey.js` 没有任何地方记得「官方那家配的是什么」，每次都是
「问地址 → 问 key → 全局替换」，key 全靠现粘。

### 2. 密钥是全局替换的，风险大
`TARGETS` 里五个文件（`.credentials.yaml` / `config.json` / `config.local.json` /
`settings.json` / `liao.html`）一律按正则 `sk-[A-Za-z0-9\-_]{20,}` 全替换。
代码里已经打了两个补丁在防「把 A 家 key 塞进 B 家配置」，说明这个模式本身就脆弱。

### 3. 入口语义模糊
第一问是「要换 API 地址吗」，用户每次都要先想「我现在在哪家、要填什么」。

## 三、核心改造：加一个凭证库

关键不是改菜单，是**先把两家凭证各存一份**。存进 `config.local.json`
（已被 gitignore，本来就放密钥）。`server.js` 一行不用改——它只读 `apiKey`，
多出来的字段不理会。

```json
{
  "apiKey": "sk-ar-...",
  "active": "relay",
  "tier": "pro",
  "providers": {
    "relay": {
      "baseUrl": "http://45.207.212.80:28080/v1",
      "apiKey": "sk-ar-...",
      "proModel": "deepseek-v4-pro",
      "flashModel": "deepseek-v4-flash"
    },
    "official": {
      "baseUrl": "https://api.deepseek.com/v1",
      "apiKey": "",
      "proModel": "deepseek-v4-pro",
      "flashModel": "deepseek-flash"
    }
  }
}
```

- `active` / `tier` 记录当前状态，菜单顶部靠它显示
- `apiKey` 是当前生效值（server.js 读这个）
- **模型名跟着家存，不共用**：官方 flash 叫 `deepseek-flash`，中继叫
  `deepseek-v4-flash`，存一起就不可能错配

## 四、新交互流程

```
════════════════════════════════════
 小咪 API 切换
 当前：中继站 · pro+flash
       45.207.212.80:28080
════════════════════════════════════

 1  切换通道 → 官方        （直接回车就切）
 2  改地址 / 密钥
 3  改档位               （现在：pro+flash）
 q  退出
>
```

**第一项永远是「切到另一家」**，不用想现在在哪家。中继抽风时：
双击 → 回车 → 等几秒，完事。

### 分支细节

**选 1，目标家没配过 key：**
```
官方还没配过密钥，现在填一个（回车跳过）：
> sk-...
```
填了继续切，跳过则中止，不写坏配置。

**选 1，目标 = 当前**：提示「已经在用官方了」，不做任何改动。

**选 2：**
```
改哪一家？
 1  官方      2  中继站
> 1

官方 · 当前 https://api.deepseek.com/v1
 新地址（回车 = 不改）:
 新密钥（回车 = 不改，当前 sk-...ab12）:
```
两问都能回车跳过，改完自动切过去。

**选 3：**
```
 1  pro+flash   主聊天用 pro，其余用 flash（更聪明，贵一些）
 2  flash       全部用 flash（最省）
>
```

## 五、pro / flash 的定义（用户确认）

| 档位 | chatModel（主聊天） | extractModel（提取/事件卡/探索） |
|---|---|---|
| pro+flash | `deepseek-v4-pro` | 该家的 flash 名 |
| flash | 该家的 flash 名 | 该家的 flash 名 |

换掉 `chatModel`，整条主链路跟着变——因为 `server.js` 的 `mapModel`
对 pro 一律返回 `CHAT_MODEL`。

## 六、必须顺手修的 bug（否则官方通道下 flash 全挂）

`companion-standalone/server.js` 第 38~44 行：

```js
function mapModel(model) {
  const m = String(model || '')
  if (/flash/i.test(m)) return /v4/.test(EXTRACT_MODEL) ? EXTRACT_MODEL : 'deepseek-v4-flash'
  if (/pro/i.test(m)) return CHAT_MODEL
  return m || CHAT_MODEL
}
```

它在**用模型名反推服务商**。切到官方后 `EXTRACT_MODEL` 是 `deepseek-flash`
（不含 v4），条件为假，于是返回 `deepseek-v4-flash` —— 官方不认这个名字，
所有 flash 请求（提取、事件卡、探索）全部报错。

改成直接取：

```js
if (/flash/i.test(m)) return EXTRACT_MODEL
if (/pro/i.test(m))   return CHAT_MODEL
```

一行的事。反正切换本来就要重启，一起生效。

## 七、三个体验补强

1. **验证用档位对应的主模型**（`chatModel`），不是现在写死的 `extractModel`
   —— 聊天用的是主模型，测错了没意义。
2. **切换失败自动问回滚**：切官方时如果验证 401/欠费，直接问
   「要不要切回中继站」。中继抽风跑去切官方、结果官方 key 也过期，
   这情况很常见，能一键退回就不用再折腾一遍。
3. **菜单顶部永远显示当前状态**：哪家、什么档位、什么地址。

## 八、待定的两件事（施工前要问用户）

1. **连带系统要不要一起切？**
   现在 swapkey 会顺带改 DSH（`.credentials.yaml`）、Codex
   （`config.toml` / `models.json`）、`liao.html`、`settings.json`。
   但用户的需求只有「聊天页」。
   建议：**默认只切聊天页**，菜单加一项 `4  高级：连带 DSH / Codex 一起切`。
2. **官方密钥填不填？** 有就写进 `providers.official`，第一次切换直接能测通；
   没有就留空，切换时提示用户填。

## 九、改动清单

| 文件 | 改什么 |
|---|---|
| `companion-standalone/swapkey.js` | 重写 `main()` 为菜单式；加凭证库读写；去掉全局密钥替换，改成按家精确写 |
| `companion-standalone/server.js` | `mapModel()` 去掉 `/v4/` 反推（第 38~44 行） |
| `companion-standalone/config.local.json` | 新增 `active` / `tier` / `providers` 三块（首次运行时自动迁移旧值） |
| `companion-standalone/swapkey.bat` | 不用改 |

## 十、施工要点（踩过的坑）

- `swapkey.bat` 里 `chcp 65001` 已设，但 **`.ps1` 脚本不能写中文注释**
  （PowerShell 5.1 按 ANSI 读，尾字节会吃掉换行）。`.js` 没这问题。
- 重启 8788 用的是 `netstat -ano` 解析 PID，不要换回
  `Get-NetTCPConnection`——部分环境下返回空，会静默失败。
- `guardian.vbs` 每 30 秒探活会自动拉起服务，所以杀掉进程后不用手动启动，
  但 swapkey 里显式 `spawn(wscript, [VBS])` 更快，保留。
- 旧配置迁移：如果 `config.local.json` 里还没有 `providers` 块，
  用顶层 `baseUrl` + `apiKey` 初始化 `providers.relay`，并设 `active: "relay"`。
