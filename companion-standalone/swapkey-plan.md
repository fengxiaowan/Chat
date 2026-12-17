# swapkey.bat 改造方案（已施工）

> 状态：**已施工（2026-12-16）**。`swapkey.js` 已重写、`server.js` 的 `mapModel()` 已修、
> 凭证库已迁移、各系统已同步到中继 4.1 配置。

## 一、最终范围（用户确认）

- **只做「中继站 ↔ 官方」通道切换**；pro/flash 档位切换不在 swapkey 里做（聊天页以后可单独恢复）。
- **连带系统一起切**：8788 聊天服务、DSH、Codex。旧中继（tmai、bandaoapi）不再保留。
- `companion-offline/settings.json`、`liao.html` 不再纳入切换范围。
- 菜单没有 `q 退出`：只有 `1 切到另一家` / `2 改地址 / 密钥`，做完即结束（bat 末尾按任意键关闭）。

## 二、凭证库（`companion-standalone/config.local.json`）

```json
{
  "apiKey": "sk-ar-...",
  "active": "relay",
  "providers": {
    "relay": {
      "baseUrl": "http://45.207.212.80:28080/v1",
      "apiKey": "sk-ar-...",
      "proModel": "deepseek-v4-pro",
      "flashModel": "deepseek-v4.1-flash"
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

- `apiKey` 是当前生效值（`server.js` 优先读它），`active` 记录当前通道。
- 官方密钥留空，第一次切官方时提示填入并记住；`2 改地址 / 密钥` 也可随时改。
- `config.json` 不再保存 `apiKey`（它被 git 跟踪），密钥只留在 `config.local.json`。
- 首次运行时若没有 `providers` 块，自动从旧的顶层 `baseUrl` + `apiKey` 迁移。

## 三、切换时同步的文件

| 系统 | 文件 | 改什么 |
|---|---|---|
| 8788 聊天 | `companion-standalone/config.json` | `baseUrl` / `chatModel`=proModel / `extractModel`=flashModel（并删掉 `apiKey`） |
| 8788 聊天 | `companion-standalone/config.local.json` | `apiKey` / `active` / `providers` |
| DSH | `~/.dsh/.credentials.yaml` | `RELAY_API_KEY` |
| DSH | `~/.dsh/profiles/desktop/cordis.patch.yml` | relay provider 的 `baseURL`、模型 id（pro / flash）、默认模型 |
| Codex | `~/.codex/config.toml` | `[model_providers.deepseek]` 的 `base_url` + `experimental_bearer_token`、顶层 `model`=flashModel；删除旧的 `deepseek-relay` / `profiles.relay` 段 |
| Codex | `~/.codex/models.json` | pro / flash 两个槽位的 `slug` |

## 四、流程

- `1`（或直接回车）：切到另一家。目标没配过 key 就先问 key（回车跳过=取消）；切完重启 8788，
  用该通道的 **proModel** 验证；失败自动问「要切回原通道吗？(Y/n)」。
- `2`：选一家改地址/密钥；改的是当前通道就重新同步并重启，改的是另一家则保存后询问是否立刻切过去。
- `node swapkey.js --sync`：按当前凭证库重新同步所有系统并重启（不验证），迁移/修配置用。

## 五、模型名

| 通道 | proModel | flashModel |
|---|---|---|
| 中继站 | `deepseek-v4-pro` | `deepseek-v4.1-flash` |
| 官方 | `deepseek-v4-pro` | `deepseek-flash`（官方 12/14 起已是 V4.1-Flash-1214，调用名不变） |

`server.js` 的 `mapModel()` 已改成直接取 `EXTRACT_MODEL` / `CHAT_MODEL`，不再用 `/v4/` 反推服务商
（否则官方 `deepseek-flash` 会被错映射成 `deepseek-v4-flash`）。

## 六、聊天页 pro/flash 切换（本次未做）

- 后端 `POST /liao/model`（`companion-plugin/index.js` `setModel`）仍在，只收
  `deepseek-flash` / `deepseek-v4-pro`，写 `tune.json` 的 `model`；`/info` 返回它。
- 前端 UI（设置里的两个 radio + `syncModelUI`）在历史提交 `53187d4` 有，当前已被删掉，需要时可照旧加回。
- 它存的是通用名，`server.js` 的 `mapModel` 会按当前通道映射到该通道的 pro/flash，切换通道后不用改 `tune.json`。
