# 聊天记录存储（分片版）

> 2026-12 落地。把「一个 2MB JSON 每次整体重写」换成「按 4000 条自动追加的段文件」，
> 对聊天逻辑、前端、搜索、探索全部透明。

## 目录

```
data/threads/
  <threadId>.json.legacy     # 迁移前的旧单文件，只当只读底本（可删）
  <threadId>/
    meta.json                # 小、可变：title / notes / createdAt / updatedAt / dropped / segs / active
    seg-000001.jsonl         # 每行一条消息，4000 条一段；写满自动开新段
    seg-000002.jsonl
    ...
```

`data/threads-backup/` 里是迁移前的完整备份。

## 读

- 一律通过 `thread-store.js` 的 `readThreadFull(threadsDir, id)` / `readThreadMeta`。
- 读取以「磁盘上实际存在的段文件」为准，按序号拼接成一个连续的 `messages` 数组；
  `meta.json` 丢失也能从段重建消息（只丢标题/备注，不丢聊天）。
- `dropped`（墓碑）在读取时过滤，被删的消息不会回来。

## 写

- `appendMessages(threadsDir, id, incoming, patch, { segMax })`：只追加新消息到当前活动段；
  当前段满 `segMax`（默认 4000）条就封存、开新段。去重键 `ts|role|content`，墓碑消息不再写入。
- **全量重写已成历史**：单次保存的开销从「整个文件」降到「增量几 KB」，且追加是原子的（无 tmp 全量替换）。

## 自动切

- 滚动封段发生在**服务端保存流程里**（`saveThread → appendMessages`），不经过模型。
- 手机、电脑都是同一个 `8788` 服务的客户端，落盘是同一个写手，双端天然一致。
- 不需要人工、不需要进 Codex、不需要通知；只有段文件损坏这种异常才需要人工处理。

## 一次性迁移

```
node migrate_threads.mjs <threadId> [segMax]
```

步骤：备份到 `data/threads-backup/` → 写段 → 逐条校验（条数 / 键序列 / 首尾 ts）→
通过才把旧文件改名 `.json.legacy`；任何一步失败自动回滚段目录、保留原文件。

## 注意

- `readThreadFull` 是「全量拼接」，约 12000 条 ≈ 2 秒、~80MB 内存峰值；只在搜索 / 查看全部 /
  保存后回读事件卡时调用，不要放进每轮聊天热路径。
- 段上限可在 `web/tune.json` 用 `segMax` 调整（默认 4000）。
- **`notes`（它记住的）只能显式清空。** `/save` 是整份覆盖语义：`patch.notes != null`
  就直接替换。踩过的坑——删一条消息的脚本只带了 `dropped` 没带 `notes`，
  `cleanNotes(undefined)` 变成四个空数组，把整份记忆写空了。
  现在 `saveThread` 会先算一遍：空 notes 且没带 `clearNotes: true` 就沿用磁盘上的旧 notes。
  真要清空（设置里的「清空记忆」）必须显式带 `clearNotes: true`。
  同理 `/notes` 拿到全空结果时返回 `updated: false`，不把「这轮没提取出来」当成失忆。
