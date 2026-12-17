// 聊天记录存储层（分片版）
//
// 设计目标：
//   1. 把「一个 1.8MB 的 JSON 每次整体重写」换成「只追加的小段文件」。
//   2. 老段写入后不再改动（只读）；新消息只进最后一段（active）。
//   3. 崩溃/断电最坏只丢「正在写的那一条」，不会整份历史读不出来。
//   4. 对外仍然返回「一个连续的 messages 数组」，调用方无感。
//
// 目录结构：
//   data/threads/<threadId>/meta.json        # 小、可变：title/notes/createdAt/updatedAt/dropped/segs
//   data/threads/<threadId>/seg-000001.jsonl # 每行一条消息，按时间追加；写满 SEG_MAX 条后开新段
//   data/threads/<threadId>/seg-000002.jsonl
//   ...
//   data/threads/<threadId>.json             # 旧版单文件；迁移后改名为 .json.legacy 只做只读底本
//
// 读取以「实际存在的段文件」为准（不依赖 meta 的段清单，避免 meta 与磁盘不一致导致丢段）。
// meta.json 只当补充信息（标题/备注/墓碑）；丢了也能从段重建 messages。

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  appendFileSync,
  renameSync,
  statSync,
  openSync,
  closeSync,
  readSync,
} from 'node:fs'
import { join } from 'node:path'

export const SEG_MAX = 4000
const SEG_RE = /^seg-(\d{6})\.jsonl$/

// 用于去重/合并的消息键：ts|role|content（和旧 mergeByKey 一致）
function key3(m) {
  return String((m && m.ts) || '') + '|' + String((m && m.role) || '') + '|' + String((m && m.content) || '')
}
// 墓碑键：ts|content（和旧 saveThread / 前端 dropped 一致）
function tombKey(d) {
  return String((d && d.ts) || '') + '|' + String((d && d.content) || '')
}

function threadDir(threadsDir, id) {
  return join(threadsDir, id)
}
function legacyPath(threadsDir, id) {
  return join(threadsDir, id + '.json')
}
function metaPath(dir) {
  return join(dir, 'meta.json')
}

function atomicWrite(file, text) {
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6)
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, file)
}

function readMeta(dir) {
  try {
    return JSON.parse(readFileSync(metaPath(dir), 'utf8'))
  } catch {
    return null
  }
}

function writeMeta(dir, meta) {
  mkdirSync(dir, { recursive: true })
  atomicWrite(metaPath(dir), JSON.stringify(meta))
}

function listSegs(dir) {
  let names = []
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  return names
    .filter((n) => SEG_RE.test(n))
    .sort()
    .map((n) => ({ name: n, seq: Number(n.match(SEG_RE)[1]) }))
}

function segName(seq) {
  return 'seg-' + String(seq).padStart(6, '0') + '.jsonl'
}

// 解析一个 JSONL 段：坏行（比如断电留下的半行）跳过，不拖垮整个文件。
function readSegMessages(path, onBad) {
  let raw = ''
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    return []
  }
  const out = []
  for (const line of raw.split('\n')) {
    const s = line.trim()
    if (!s) continue
    let m
    try {
      m = JSON.parse(s)
    } catch {
      if (onBad) onBad(s)
      continue
    }
    if (m && typeof m === 'object') out.push(m)
    else if (onBad) onBad(s)
  }
  return out
}

function physicalLineCount(path) {
  let raw = ''
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    return 0
  }
  let n = 0
  for (const line of raw.split('\n')) if (line.trim()) n++
  return n
}

function endsWithNewline(path) {
  try {
    const st = statSync(path)
    if (!st.size) return true
    const fd = openSync(path, 'r')
    try {
      const buf = Buffer.alloc(1)
      readSync(fd, buf, 0, 1, st.size - 1)
      return buf[0] === 0x0a
    } finally {
      closeSync(fd)
    }
  } catch {
    return true
  }
}

function defaultNotes(n) {
  return n && typeof n === 'object' ? n : {}
}

// 迁移/新建一个 thread 的 meta
function buildMeta(id, patch, base) {
  const now = new Date().toISOString()
  return {
    v: 2,
    threadId: id,
    title: String((patch && patch.title) || (base && base.title) || '').slice(0, 40) || '未命名',
    notes: defaultNotes((patch && patch.notes) || (base && base.notes)),
    notesRev: String((patch && patch.notesRev) || (base && base.notesRev) || ''),
    createdAt: String((patch && patch.createdAt) || (base && base.createdAt) || now),
    updatedAt: now,
    dropped: Array.isArray(base && base.dropped) ? base.dropped.slice(-200) : [],
    segs: Array.isArray(base && base.segs) ? base.segs : [],
    active: (base && base.active) || null,
  }
}

// ---------- 对外：读取 ----------

// 只读元信息（不含 messages），给列表、便签编辑等用，开销很小。
export function readThreadMeta(threadsDir, id) {
  const dir = threadDir(threadsDir, id)
  const meta = readMeta(dir)
  if (meta && meta.v === 2) {
    const segs = listSegs(dir)
    const count = segCount(dir, meta, segs)
    return {
      threadId: id,
      title: meta.title || '未命名',
      notes: defaultNotes(meta.notes),
      notesRev: meta.notesRev || '',
      dropped: Array.isArray(meta.dropped) ? meta.dropped : [],
      createdAt: meta.createdAt || '',
      updatedAt: meta.updatedAt || '',
      count,
      migrated: true,
    }
  }
  // 旧版单文件
  const lp = legacyPath(threadsDir, id)
  try {
    const t = JSON.parse(readFileSync(lp, 'utf8'))
    if (!t || !t.threadId) return null
    return {
      threadId: t.threadId,
      title: t.title || '未命名',
      notes: defaultNotes(t.notes),
      dropped: Array.isArray(t.dropped) ? t.dropped : [],
      createdAt: t.createdAt || '',
      updatedAt: t.updatedAt || '',
      count: Array.isArray(t.messages) ? t.messages.length : 0,
      migrated: false,
    }
  } catch {
    return null
  }
}

function segCount(dir, meta, segs) {
  if (meta && Array.isArray(meta.segs) && meta.segs.length) {
    let ok = true
    let sum = 0
    const byName = new Map(meta.segs.map((s) => [s.name, Number(s.count) || 0]))
    for (const s of segs) {
      if (!byName.has(s.name)) {
        ok = false
        break
      }
      sum += byName.get(s.name)
    }
    if (ok) return sum
  }
  // 兜底：物理统计（meta 缺失/不一致时以磁盘为准）
  let sum = 0
  for (const s of segs) sum += physicalLineCount(join(dir, s.name))
  return sum
}

// 读取完整 thread（把各段拼成一个 messages 数组）。返回形状和旧单文件一致。
export function readThreadFull(threadsDir, id) {
  const dir = threadDir(threadsDir, id)
  const segs = listSegs(dir)
  const meta = readMeta(dir)
  // 有段 => 走分片；没有段则回退旧单文件；再没有才视为空对话。
  if (segs.length || (!existsSync(legacyPath(threadsDir, id)) && meta && meta.v === 2)) {
    const messages = []
    let bad = 0
    for (const s of segs) {
      const list = readSegMessages(join(dir, s.name), () => {
        bad++
      })
      for (const m of list) messages.push(m)
    }
    const dropped = Array.isArray(meta && meta.dropped) ? meta.dropped : []
    let out = messages
    if (dropped.length) {
      const tomb = new Set(dropped.map(tombKey))
      out = messages.filter((m) => !tomb.has(String(m.ts || '') + '|' + String(m.content || '')))
    }
    return {
      threadId: id,
      title: (meta && meta.title) || '未命名',
      notes: defaultNotes(meta && meta.notes),
      notesRev: (meta && meta.notesRev) || '',
      messages: out,
      dropped,
      createdAt: (meta && meta.createdAt) || '',
      updatedAt: (meta && meta.updatedAt) || '',
      _badLines: bad,
    }
  }
  // 旧版单文件兜底
  try {
    const t = JSON.parse(readFileSync(legacyPath(threadsDir, id), 'utf8'))
    if (t && t.threadId) return t
  } catch {}
  if (meta && meta.v === 2) {
    return {
      threadId: id,
      title: meta.title || '未命名',
      notes: defaultNotes(meta.notes),
      notesRev: meta.notesRev || '',
      messages: [],
      dropped: Array.isArray(meta.dropped) ? meta.dropped : [],
      createdAt: meta.createdAt || '',
      updatedAt: meta.updatedAt || '',
      _badLines: 0,
    }
  }
  return null
}

// 当前 thread 指针在 current.json，index.js 负责解析后调用 readThreadFull。

// 读取最近 want 条的消息键集合（用于保存去重的“尾巴”兜底；真正去重走内存 keyset）。
export function readTailKeys(threadsDir, id, want) {
  const dir = threadDir(threadsDir, id)
  const segs = listSegs(dir)
  const set = new Set()
  let count = 0
  for (let i = segs.length - 1; i >= 0 && count < want; i--) {
    const list = readSegMessages(join(dir, segs[i].name))
    for (const m of list) {
      set.add(key3(m))
      count++
    }
  }
  return set
}

// 只读最近 want 条消息本体（不拼全量），给事件卡增量压缩用。
export function readRecentMessages(threadsDir, id, want) {
  const dir = threadDir(threadsDir, id)
  const segs = listSegs(dir)
  const out = []
  for (let i = segs.length - 1; i >= 0 && out.length < want; i--) {
    const list = readSegMessages(join(dir, segs[i].name))
    for (let j = list.length - 1; j >= 0 && out.length < want; j--) out.push(list[j])
  }
  out.reverse()
  if (!out.length) {
    // 旧单文件兜底
    try {
      const t = JSON.parse(readFileSync(legacyPath(threadsDir, id), 'utf8'))
      const m = Array.isArray(t.messages) ? t.messages : []
      return m.slice(-want)
    } catch {}
  }
  return out
}

// 取「ts 早于 beforeTs」的最近 limit 条（翻页用）。从后往前读段，凑够就停。
export function readBefore(threadsDir, id, beforeTs, limit) {
  const dir = threadDir(threadsDir, id)
  const segs = listSegs(dir)
  const out = []
  const before = Number(beforeTs)
  for (let i = segs.length - 1; i >= 0 && out.length < limit; i--) {
    const list = readSegMessages(join(dir, segs[i].name))
    for (let j = list.length - 1; j >= 0 && out.length < limit; j--) {
      const m = list[j]
      const ts = Number(m && m.ts)
      // 无时间戳的老消息视为最早，永远归入最后一批
      if (!(m && m.ts) || (Number.isFinite(before) && ts < before)) out.push(m)
    }
  }
  out.reverse()
  return out
}

// 按时间戳定位，返回它前后各 pad 条（含自身）。找不到返回 null。
export function readAround(threadsDir, id, ts, pad) {
  const dir = threadDir(threadsDir, id)
  const segs = listSegs(dir)
  const target = Number(ts)
  // 先只按段读，找到目标所在段及其在本段的偏移
  const segLists = []
  let foundGlobal = -1
  let offset = 0
  for (const s of segs) {
    const list = readSegMessages(join(dir, s.name))
    segLists.push(list)
    if (foundGlobal < 0) {
      const li = list.findIndex((m) => m && Number(m.ts) === target)
      if (li >= 0) foundGlobal = offset + li
    }
    offset += list.length
  }
  if (foundGlobal < 0) return null
  const flat = [].concat(...segLists)
  const from = Math.max(0, foundGlobal - pad)
  const to = Math.min(flat.length, foundGlobal + pad + 1)
  return { messages: flat.slice(from, to), offset: foundGlobal, total: flat.length }
}

// ---------- 去重键缓存（每进程一次，写时 O(1) 判重） ----------
const KEY_CACHE = new Map() // dir -> Set(key3)

export function ensureKeys(threadsDir, id) {
  const dir = threadDir(threadsDir, id)
  if (KEY_CACHE.has(dir)) return KEY_CACHE.get(dir)
  const set = new Set()
  const segs = listSegs(dir)
  if (segs.length) {
    for (const s of segs) for (const m of readSegMessages(join(dir, s.name))) set.add(key3(m))
  } else {
    // 旧版单文件
    try {
      const t = JSON.parse(readFileSync(legacyPath(threadsDir, id), 'utf8'))
      for (const m of Array.isArray(t.messages) ? t.messages : []) set.add(key3(m))
    } catch {}
  }
  KEY_CACHE.set(dir, set)
  return set
}

export function invalidateKeys(threadsDir, id) {
  KEY_CACHE.delete(threadDir(threadsDir, id))
}

// ---------- 对外：写入（只追加） ----------
// incoming: 待追加的消息数组（已由调用方做角色/内容过滤）
// patch: { title, notes, createdAt, dropped:[...] } 需要更新的元信息
// 返回 { threadId, updatedAt, total, appended }
export function appendMessages(threadsDir, id, incoming, patch = {}, opts = {}) {
  const segMax = opts.segMax || SEG_MAX
  const dir = threadDir(threadsDir, id)
  // 旧单文件还没迁移就自动迁移一次，确保先有段再加/改。
  if (!existsSync(metaPath(dir)) && existsSync(legacyPath(threadsDir, id))) {
    migrateLegacy(threadsDir, id, { segMax })
  }
  mkdirSync(dir, { recursive: true })

  const diskSegs = listSegs(dir)
  let meta = readMeta(dir)
  if (!meta || meta.v !== 2) {
    // 从旧单文件继承元信息（若无则新建）
    let base = null
    try {
      base = JSON.parse(readFileSync(legacyPath(threadsDir, id), 'utf8'))
    } catch {}
    meta = buildMeta(id, patch, base)
    meta.segs = []
    meta.active = null
  } else {
    // 更新可变字段
    if (patch.title != null) meta.title = String(patch.title).slice(0, 40) || meta.title || '未命名'
    if (patch.notes != null) meta.notes = defaultNotes(patch.notes)
    if (patch.notesRev != null) meta.notesRev = String(patch.notesRev)
    if (patch.createdAt && !meta.createdAt) meta.createdAt = String(patch.createdAt)
    if (Array.isArray(patch.dropped) && patch.dropped.length) {
      // 墓碑去重后再合并：重复项会把上限占满，把真正要删的旧墓碑挤出去（删过的消息会复活）
      const prev = Array.isArray(meta.dropped) ? meta.dropped : []
      const seen = new Set()
      const merged = []
      for (const d of [...prev, ...patch.dropped]) {
        if (!d) continue
        const k = tombKey(d)
        if (seen.has(k)) continue
        seen.add(k)
        merged.push({ ts: d.ts, content: String(d.content || '') })
      }
      meta.dropped = merged.slice(-2000)
    }
    meta.updatedAt = new Date().toISOString()
  }

  // 去除墓碑里的消息（已删除的不再追加）
  const tomb = new Set((Array.isArray(meta.dropped) ? meta.dropped : []).map(tombKey))
  const keys = ensureKeys(threadsDir, id)
  const fresh = []
  for (const m of Array.isArray(incoming) ? incoming : []) {
    const tk = String(m.ts || '') + '|' + String(m.content || '')
    if (tomb.has(tk)) continue
    if (keys.has(key3(m))) continue
    keys.add(key3(m))
    fresh.push(m)
  }

  // 决定写入哪个段
  let active = null
  if (meta.active && diskSegs.some((s) => s.name === meta.active)) active = meta.active
  else if (diskSegs.length) active = diskSegs[diskSegs.length - 1].name

  let activeCount = active ? physicalLineCount(join(dir, active)) : 0
  let maxSeq = diskSegs.reduce((a, s) => Math.max(a, s.seq), 0)

  if (!active) {
    maxSeq = Math.max(maxSeq, 0) + 1
    active = segName(maxSeq)
    activeCount = 0
  } else if (activeCount > 0 && activeCount + fresh.length > segMax) {
    maxSeq = maxSeq + 1
    active = segName(maxSeq)
    activeCount = 0
  }

  if (fresh.length) {
    const p = join(dir, active)
    let text = fresh.map((m) => JSON.stringify(m)).join('\n') + '\n'
    if (!endsWithNewline(p)) text = '\n' + text
    appendFileSync(p, text, 'utf8')
    activeCount += fresh.length
  } else if (!existsSync(join(dir, active)) && activeCount === 0) {
    // 没有任何消息且段不存在：不创建空段文件
  }

  // 重建 meta.segs（已知段用已有计数，未知段物理统计；active 用刚算出的计数）
  const byName = new Map((Array.isArray(meta.segs) ? meta.segs : []).map((s) => [s.name, Number(s.count) || 0]))
  for (const s of listSegs(dir)) {
    if (!byName.has(s.name)) byName.set(s.name, physicalLineCount(join(dir, s.name)))
  }
  if (existsSync(join(dir, active))) byName.set(active, activeCount)
  meta.segs = [...byName.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, count]) => ({ name, count }))
  meta.active = existsSync(join(dir, active)) ? active : null
  meta.updatedAt = new Date().toISOString()
  writeMeta(dir, meta)

  const total = meta.segs.reduce((a, s) => a + (Number(s.count) || 0), 0)
  return { threadId: id, updatedAt: meta.updatedAt, total, appended: fresh.length }
}

// ---------- 对外：列表 ----------
export function listThreadRecords(threadsDir) {
  let names = []
  try {
    names = readdirSync(threadsDir)
  } catch {
    return []
  }
  const byId = new Map()
  for (const name of names) {
    // 目录形态（新）
    if (!name.endsWith('.json')) {
      const dir = join(threadsDir, name)
      try {
        if (!statSync(dir).isDirectory()) continue
      } catch {
        continue
      }
      const meta = readMeta(dir)
      const segs = listSegs(dir)
      if (!meta && !segs.length) continue
      const count = segCount(dir, meta, segs)
      if (!count) continue
      const rec = {
        threadId: (meta && meta.threadId) || name,
        title: (meta && meta.title) || '未命名',
        count,
        updatedAt: (meta && meta.updatedAt) || '',
      }
      const prev = byId.get(rec.threadId)
      if (!prev || rec.count > prev.count) byId.set(rec.threadId, rec)
      continue
    }
    // 旧单文件（.json）；.json.legacy / .json.bak 不会到这
    if (!/^[A-Za-z0-9_-]+\.json$/.test(name)) continue
    if (byId.has(name.slice(0, -5))) continue // 同 id 已有目录形态
    let data = null
    try {
      data = JSON.parse(readFileSync(join(threadsDir, name), 'utf8'))
    } catch {
      continue
    }
    if (!data || !data.threadId) continue
    const count = Array.isArray(data.messages) ? data.messages.length : 0
    if (!count) continue
    const rec = {
      threadId: data.threadId,
      title: data.title || '未命名',
      count,
      updatedAt: data.updatedAt || '',
    }
    const prev = byId.get(rec.threadId)
    if (!prev || rec.count > prev.count) byId.set(rec.threadId, rec)
  }
  const out = [...byId.values()]
  out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  return out
}

// ---------- 对外：迁移旧单文件 -> 分片 ----------
// 返回 { ok, messages, segs, bytesLegacy, bytesSegs, fingerprint }
export function migrateLegacy(threadsDir, id, opts = {}) {
  const segMax = opts.segMax || SEG_MAX
  const lp = legacyPath(threadsDir, id)
  if (!existsSync(lp)) return { ok: false, reason: 'no-legacy' }
  let t
  try {
    t = JSON.parse(readFileSync(lp, 'utf8'))
  } catch (e) {
    return { ok: false, reason: 'bad-legacy-json', error: String((e && e.message) || e) }
  }
  if (!t || !Array.isArray(t.messages)) return { ok: false, reason: 'no-messages' }

  const dir = threadDir(threadsDir, id)
  // 已迁移过就不重复（有 meta.json 且有段）
  if (existsSync(metaPath(dir)) && listSegs(dir).length) {
    return { ok: true, reason: 'already-migrated' }
  }
  mkdirSync(dir, { recursive: true })

  // 写段（每 SEG_MAX 条一段）
  const msgs = t.messages
  const segs = []
  for (let off = 0; off < msgs.length; off += segMax) {
    const chunk = msgs.slice(off, off + segMax)
    const name = segName(segs.length + 1)
    const body = chunk.map((m) => JSON.stringify(m)).join('\n') + '\n'
    const p = join(dir, name)
    atomicWrite(p, body)
    segs.push({ name, count: chunk.length })
  }

  const meta = {
    v: 2,
    threadId: id,
    title: String(t.title || '').slice(0, 40) || '未命名',
    notes: defaultNotes(t.notes),
    createdAt: t.createdAt || new Date().toISOString(),
    updatedAt: t.updatedAt || new Date().toISOString(),
    dropped: Array.isArray(t.dropped) ? t.dropped.slice(-200) : [],
    segs,
    active: segs.length ? segs[segs.length - 1].name : null,
  }
  writeMeta(dir, meta)
  invalidateKeys(threadsDir, id)

  return { ok: true, messages: msgs.length, segs: segs.length }
}

// 供迁移脚本做校验：读回分片并与原 messages 逐条比对（键序列 + 条数 + 首尾 ts）
export function verifyMigration(threadsDir, id) {
  const lp = legacyPath(threadsDir, id)
  if (!existsSync(lp)) return { ok: false, reason: 'no-legacy' }
  const legacy = JSON.parse(readFileSync(lp, 'utf8'))
  const full = readThreadFull(threadsDir, id)
  if (!full) return { ok: false, reason: 'read-full-null' }
  const a = legacy.messages || []
  const b = full.messages || []
  const problems = []
  if (a.length !== b.length) problems.push(`count ${a.length} != ${b.length}`)
  const n = Math.min(a.length, b.length)
  let firstMismatch = -1
  for (let i = 0; i < n; i++) {
    if (key3(a[i]) !== key3(b[i])) {
      firstMismatch = i
      break
    }
  }
  if (firstMismatch >= 0) problems.push(`first key mismatch at ${firstMismatch}`)
  const ts = (arr) => arr.map((m) => Number(m.ts) || 0).filter((x) => x > 0)
  const ats = ts(a)
  const bts = ts(b)
  const firstA = ats[0] || 0
  const lastA = ats[ats.length - 1] || 0
  const firstB = bts[0] || 0
  const lastB = bts[bts.length - 1] || 0
  if (firstA !== firstB) problems.push(`first ts ${firstA} != ${firstB}`)
  if (lastA !== lastB) problems.push(`last ts ${lastA} != ${lastB}`)
  return { ok: problems.length === 0, problems, count: a.length, segs: listSegs(threadDir(threadsDir, id)).length }
}

export const _internal = { key3, tombKey, listSegs, readSegMessages, physicalLineCount, threadDir, legacyPath }
