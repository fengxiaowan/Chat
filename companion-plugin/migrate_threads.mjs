// 一次性迁移：把 data/threads/<id>.json 拆成 data/threads/<id>/seg-*.jsonl
//
// 步骤：备份原文件 -> 写段 -> 逐条校验（条数/键序列/首尾时间戳）-> 通过才把旧文件改名为 .json.legacy
// 任何一步失败都回滚段目录、保留原文件、非零退出。
//
// 用法：node migrate_threads.mjs [threadId] [segMax]

import {
  existsSync,
  mkdirSync,
  copyFileSync,
  renameSync,
  rmSync,
  statSync,
  readdirSync,
} from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as TS from './thread-store.js'

const THREADS_DIR = fileURLToPath(new URL('data/threads/', import.meta.url))
const BACKUP_DIR = fileURLToPath(new URL('data/threads-backup/', import.meta.url))
const id = process.argv[2] || 't-mwfmxywh-0cii'
const segMax = Number(process.argv[3]) || 4000

const legacy = join(THREADS_DIR, id + '.json')
const dir = join(THREADS_DIR, id)

function fail(msg) {
  console.error('[migrate] FAILED:', msg)
  // 回滚：删掉这次生成的段目录，保留原文件
  try {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
  } catch {}
  process.exit(1)
}

if (!existsSync(legacy)) {
  if (existsSync(join(dir, 'meta.json'))) {
    console.log('[migrate] already migrated (no legacy file, meta exists). nothing to do.')
    process.exit(0)
  }
  fail('legacy file not found: ' + legacy)
}

// 1) 备份
mkdirSync(BACKUP_DIR, { recursive: true })
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const backup = join(BACKUP_DIR, `${id}.${stamp}.json`)
copyFileSync(legacy, backup)
console.log('[migrate] backup ->', backup)

// 2) 迁移
const r = TS.migrateLegacy(THREADS_DIR, id, { segMax })
if (!r.ok) fail('migrateLegacy: ' + JSON.stringify(r))
console.log('[migrate] wrote segs:', r.segs, 'messages:', r.messages)

// 3) 校验
const v = TS.verifyMigration(THREADS_DIR, id)
console.log('[migrate] verify:', JSON.stringify(v))
if (!v.ok) fail('verification mismatch: ' + JSON.stringify(v.problems))

// 4) 体积对比
let segBytes = 0
for (const name of readdirSync(dir)) {
  if (/^seg-\d{6}\.jsonl$/.test(name)) {
    try {
      segBytes += statSync(join(dir, name)).size
    } catch {}
  }
}
const legacyBytes = statSync(legacy).size
console.log(`[migrate] bytes: legacy=${legacyBytes} segs=${segBytes} (${(segBytes / legacyBytes * 100).toFixed(1)}%)`)

// 5) 旧文件改名留底（只读底本）
const legacyKeep = legacy + '.legacy'
if (existsSync(legacyKeep)) rmSync(legacyKeep, { force: true })
renameSync(legacy, legacyKeep)
console.log('[migrate] legacy renamed ->', legacyKeep)
console.log('[migrate] DONE ok. messages=' + v.count + ' segs=' + v.segs)
