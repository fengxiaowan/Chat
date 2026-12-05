// 文档库：把「对方甩过来的大文本 / 文件」统一存起来，聊天记录里只放引用。
//
// 为什么单独一层：聊天里没有工具调用能力（她不能自己翻页），所以服务端必须能按需
// 取文档内容（首页 / 关键词命中 / 摘要），再把「有用的一小段」注入那一轮，全文不进历史。
//
// 目录：
//   data/docs/<docId>.json      { id, name, kind, source, text, chars, createdAt }
//   data/docs/<docId>.meta.json { summary }
//
// 兼容：老的 data/explore-docs/*.json（fetch_page / 贴正文）仍然可读。

import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  renameSync,
} from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

// 每「页」多少字，同时也是「长文本」的判定粒度：1000 字以上就算可能需要翻页的长文，
// 不再等到 4000 字才当成多页（之前 2989 字被算成 1 页，她读完那一页就以为读完了）。
export const DOC_CHUNK = 1000

function safeId(id) {
  return String(id || '').replace(/[^A-Za-z0-9_-]/g, '')
}

function docPath(dir, id) {
  return join(dir, safeId(id) + '.json')
}
function metaPath(dir, id) {
  return join(dir, safeId(id) + '.meta.json')
}

function atomicWrite(file, text) {
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6)
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, file)
}

export function ensureDocDir(dir) {
  try { mkdirSync(dir, { recursive: true }) } catch {}
}

function fingerprint(text, name, source) {
  return createHash('sha1').update(String(name || '') + '\n' + String(source || '') + '\n' + String(text || '')).digest('hex').slice(0, 16)
}

// 保存一段文本（同内容反复贴不会产新文档）
export function saveDoc(dir, { text, name, kind = 'text', source = '', pages }) {
  const full = String(text || '')
  if (!full.trim()) return null
  ensureDocDir(dir)
  const id = 'd-' + fingerprint(full, name, source)
  const p = docPath(dir, id)
  const meta = {
    id,
    name: String(name || '未命名文本').slice(0, 120),
    kind: String(kind || 'text').slice(0, 20),
    source: String(source || '').slice(0, 500),
  }
  if (existsSync(p)) {
    try {
      const old = JSON.parse(readFileSync(p, 'utf8'))
      atomicWrite(p, JSON.stringify({ ...old, ...meta, ...(pages ? { pages } : {}) }))
      return { docId: id, chars: old.text.length, pages: pages || Math.max(1, Math.ceil(old.text.length / DOC_CHUNK)), existed: true }
    } catch {}
  }
  const doc = { ...meta, text: full, chars: full.length, ...(pages ? { pages } : {}), createdAt: new Date().toISOString() }
  atomicWrite(p, JSON.stringify(doc))
  return { docId: id, chars: full.length, pages: pages || Math.max(1, Math.ceil(full.length / DOC_CHUNK)), existed: false }
}

// 读文档（先看新库，再看老的 explore-docs，读到旧文档时顺手迁入新库）
export function loadDoc(dir, legacyDir, id) {
  const sid = safeId(id)
  if (!sid) return null
  try {
    const d = JSON.parse(readFileSync(docPath(dir, sid), 'utf8'))
    if (d && typeof d.text === 'string') return d
  } catch {}
  if (legacyDir) {
    try {
      const d = JSON.parse(readFileSync(join(legacyDir, sid + '.json'), 'utf8'))
      if (d && typeof d.text === 'string') {
        const name = d.url || '旧文档'
        const saved = saveDoc(dir, { text: d.text, name, kind: 'text', source: d.url || '' })
        return {
          id: sid,
          name,
          kind: 'text',
          source: d.url || '',
          text: d.text,
          chars: d.text.length,
          createdAt: d.savedAt || '',
          migratedTo: saved && saved.docId,
        }
      }
    } catch {}
  }
  return null
}

export function readDocMeta(dir, id) {
  try {
    return JSON.parse(readFileSync(metaPath(dir, id), 'utf8'))
  } catch {
    return null
  }
}

export function writeDocMeta(dir, id, meta) {
  ensureDocDir(dir)
  atomicWrite(metaPath(dir, id), JSON.stringify(meta))
}

export function listDocs(dir) {
  ensureDocDir(dir)
  let names = []
  try { names = readdirSync(dir) } catch { return [] }
  const out = []
  for (const n of names) {
    if (!n.endsWith('.json') || n.endsWith('.meta.json')) continue
    try {
      const d = JSON.parse(readFileSync(join(dir, n), 'utf8'))
      if (!d || typeof d.text !== 'string') continue
      out.push({
        id: d.id || n.slice(0, -5),
        name: d.name || d.source || '未命名',
        chars: d.chars || d.text.length,
        pages: Math.max(1, Math.ceil((d.chars || d.text.length) / DOC_CHUNK)),
        createdAt: d.createdAt || '',
      })
    } catch {}
  }
  out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
  return out
}

export function docPage(doc, page = 1) {
  const text = String((doc && doc.text) || '')
  const pages = Math.max(1, Math.ceil(text.length / DOC_CHUNK))
  const p = Math.max(1, Math.min(Number(page) || 1, pages))
  const from = (p - 1) * DOC_CHUNK
  return { page: p, pages, text: text.slice(from, from + DOC_CHUNK) }
}

// 关键词定位：返回命中处的上下文 + 所在页码
export function findInDocText(doc, query, maxHits = 5) {
  const text = String((doc && doc.text) || '')
  const q = String(query || '').trim()
  if (!text || !q) return []
  const lower = text.toLowerCase()
  const needle = q.toLowerCase()
  const pages = Math.max(1, Math.ceil(text.length / DOC_CHUNK))
  const hits = []
  let at = lower.indexOf(needle)
  while (at >= 0 && hits.length < maxHits) {
    const s = Math.max(0, at - 200)
    let e = Math.min(text.length, at + 320)
    // 截断处吸附到最近的句子/段落边界，别让一句话断在半截
    if (e < text.length) {
      const tail = text.slice(at, Math.min(text.length, at + 600))
      const m = tail.match(/[。！？.!?;\n]/)
      if (m && m.index != null) e = at + m.index + 1
    }
    hits.push({
      page: Math.floor(at / DOC_CHUNK) + 1,
      pages,
      snippet: text.slice(s, e).replace(/\s+/g, ' '),
    })
    at = lower.indexOf(needle, at + Math.max(1, needle.length))
  }
  return hits
}

// 从文本开头抓一段「像摘要」的内容：优先 Abstract / 摘要，否则开头
export function headSummary(doc, maxChars = 900) {
  const text = String((doc && doc.text) || '')
  if (!text.trim()) return ''
  const m = text.match(/(Abstract|ABSTRACT|摘\s*要|内容提要)/)
  if (m && m.index != null) {
    return text.slice(m.index, m.index + maxChars).replace(/\s+/g, ' ').trim()
  }
  return text.slice(0, maxChars).replace(/\s+/g, ' ').trim()
}

// 轻量取词：给「在文档里搜什么」用（中文 2~6 字、英文 4+ 字母）
export function extractDocTerms(query, limit = 4) {
  const s = String(query || '')
  const STOP = ['之前的', '那个', '什么', '记得', '回忆', '还记', '说的', '这个', '一下', '刚刚', '刚才', '上次', '之前']
  const out = []
  for (const m of s.matchAll(/[A-Za-z][A-Za-z-]{3,}|[\u4e00-\u9fa5]{2,6}/g)) {
    const t = m[0]
    if (STOP.includes(t)) continue
    if (!out.includes(t)) out.push(t)
    if (out.length >= limit) break
  }
  return out
}
