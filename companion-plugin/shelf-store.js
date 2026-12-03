// 书架：一本书 = 一份文档 + 精读进度 + 她读出来的笔记。
//
// 设计要点（这是「精读」和「扫一眼」的区别）：
//   - 一本书被切成若干「阅读单元」（按段落边界，约 1500~2000 字），每个单元带自己的图。
//   - 进度按「读到第几个单元」存，随时可续；她不需要时刻记得整本书。
//   - 每读完一个单元，产出 1 条「读书笔记」（她自己的理解，不是原文摘抄）。
//   - 笔记只在「读这本书」时注入（挂上书桌时），平时不占聊天上下文。
//
// 目录：data/shelf/<bookId>.json
//   { id, docId, name, units:[{i, chars, images:[idx]}], cursor, notes:[{unit, at, text}],
//     createdAt, updatedAt, finished }

import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import * as DOC from './doc-store.js'

const UNIT_TARGET = 1800 // 每个阅读单元目标字数
const UNIT_MAX = 2600    // 硬上限，避免一段太大

function atomicWrite(file, text) {
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6)
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, file)
}

function ensure(dir) { try { mkdirSync(dir, { recursive: true }) } catch {} }
function bookPath(dir, id) { return join(dir, String(id).replace(/[^A-Za-z0-9_-]/g, '') + '.json') }
function safeId(id) { return String(id || '').replace(/[^A-Za-z0-9_-]/g, '') }

// 把正文切成阅读单元：优先在段落/句号处断，别把一句话劈开。
export function splitUnits(text, withImages = true) {
  const src = String(text || '')
  const units = []
  let pos = 0
  let imgIdx = 0
  let unitIndex = 0
  while (pos < src.length) {
    const rest = src.length - pos
    let end = Math.min(src.length, pos + UNIT_TARGET)
    if (rest > UNIT_MAX) {
      // 在 [pos+target*0.7, pos+MAX] 之间找最近的段落/句末
      const lo = Math.min(src.length, pos + Math.floor(UNIT_TARGET * 0.7))
      const window = src.slice(lo, Math.min(src.length, pos + UNIT_MAX))
      const pick = bestBoundary(window)
      end = pick >= 0 ? lo + pick + 1 : Math.min(src.length, pos + UNIT_TARGET)
    }
    if (end <= pos) end = Math.min(src.length, pos + 1)
    const chunk = src.slice(pos, end)
    const imgMarkers = []
    for (let k = 0; k < chunk.length; k++) {
      if (chunk.startsWith('〔图 ', k)) {
        const m = chunk.slice(k).match(/^〔图 (\d+)〕/)
        if (m) imgMarkers.push(Number(m[1]))
      }
    }
    units.push({
      i: unitIndex++,
      start: pos,
      end,
      chars: chunk.length,
      images: withImages ? imgMarkers : [],
      preview: chunk.replace(/\s+/g, ' ').slice(0, 60),
    })
    pos = end
  }
  return units
}

function bestBoundary(window) {
  // 从后往前找最靠后的段落/句末
  const marks = ['\n\n', '。', '！', '？', '\n', '；']
  for (const mk of marks) {
    const at = window.lastIndexOf(mk)
    if (at >= 0) return at
  }
  return -1
}

// 新建一本书（同一 docId 重复放回书架不会重复建）
export function addBook(dir, { docId, name, docText }) {
  ensure(dir)
  const id = 'b-' + String(docId || Date.now()).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 18)
  const p = bookPath(dir, id)
  if (existsSync(p)) {
    try { return JSON.parse(readFileSync(p, 'utf8')) } catch {}
  }
  const units = splitUnits(docText)
  const book = {
    id, docId, name: String(name || '未命名').slice(0, 120),
    units, cursor: 0, notes: [],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), finished: false,
  }
  atomicWrite(p, JSON.stringify(book))
  return book
}

export function loadBook(dir, id) {
  try { return JSON.parse(readFileSync(bookPath(dir, id), 'utf8')) } catch { return null }
}

export function saveBook(dir, book) {
  ensure(dir)
  book.updatedAt = new Date().toISOString()
  book.finished = !!book.cursor && book.cursor >= (book.units || []).length
  atomicWrite(bookPath(dir, book.id), JSON.stringify(book))
  return book
}

export function listBooks(dir) {
  ensure(dir)
  let names = []
  try { names = readdirSync(dir) } catch { return [] }
  const out = []
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    try {
      const b = JSON.parse(readFileSync(join(dir, n), 'utf8'))
      if (!b || !b.id) continue
      out.push({
        id: b.id, name: b.name, docId: b.docId,
        units: (b.units || []).length, cursor: b.cursor || 0,
        notes: (b.notes || []).length, finished: !!b.finished,
        updatedAt: b.updatedAt || '',
      })
    } catch {}
  }
  out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  return out
}

export function deleteBook(dir, id) {
  const p = bookPath(dir, id)
  if (!existsSync(p)) return false
  try { rmSync(p, { force: true }); return true } catch { return false }
}

// 取当前要读的单元（含正文 + 该单元真实图片的 dataURL）
export function currentUnit(book, docsDir, docLegacyDir) {
  if (!book) return null
  const i = Math.max(0, Math.min(book.cursor || 0, (book.units || []).length - 1))
  const unit = book.units[i]
  if (!unit) return null
  const doc = DOC.loadDoc(docsDir, docLegacyDir, book.docId)
  if (!doc) return null
  const text = doc.text.slice(unit.start, unit.end)
  // 该单元涉及的图片（按图中的 N 去 <docId>.images 读）
  const images = []
  const imgDir = join(docsDir, safeId(book.docId) + '.images')
  for (const n of unit.images) {
    const found = findImage(imgDir, n)
    if (found) images.push(found)
  }
  return { index: i, unit, text, images, total: (book.units || []).length, docName: book.name }
}

function findImage(imgDir, n) {
  const base = 'img_' + String(n).padStart(3, '0')
  for (const ext of ['png', 'jpg', 'jpeg', 'gif', 'webp']) {
    const p = join(imgDir, base + '.' + ext)
    try {
      const buf = readFileSync(p)
      const mime = ext === 'png' ? 'image/png' : (ext === 'gif' ? 'image/gif' : (ext === 'webp' ? 'image/webp' : 'image/jpeg'))
      return 'data:' + mime + ';base64,' + buf.toString('base64')
    } catch {}
  }
  return ''
}
