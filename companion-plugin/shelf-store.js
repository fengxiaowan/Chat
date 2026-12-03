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

const UNIT_TARGET = 1800 // 没有真实页码时，每个阅读单元目标字数
const UNIT_MAX = 2600    // 硬上限，避免一段太大
// 有真实页码（Word/PDF 能算出）时，每页的字数上限。一页通常 200~900 字；
// 把 2 页并成一段，既不至于每轮太碎，也能对上「翻页」。
const PAGE_GROUP_CHARS = 1400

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
  return splitUnitsByLength(text, withImages)
}

// 按真实页数切：没拿到每页字数时，用总字数/总页数近似均分。
function pageOffsets(src, pages) {
  // 用换页标记或均分估算每页边界。docx 抽出的正文没有分页符，只能均分；
  // 但每页边界会吸附到最近的段落/句末，避免劈句子。
  const n = Math.max(1, Number(pages) || 1)
  const out = [0]
  let pos = 0
  const approx = src.length / n
  for (let p = 1; p < n; p++) {
    const want = Math.round(p * approx)
    const lo = Math.max(pos + 1, want - Math.round(approx * 0.4))
    const hi = Math.min(src.length, want + Math.round(approx * 0.4))
    const window = src.slice(lo, hi)
    const pick = bestBoundary(window)
    const at = pick >= 0 ? lo + pick + 1 : hi
    out.push(Math.min(src.length, Math.max(pos + 1, at)))
    pos = out[out.length - 1]
  }
  out.push(src.length)
  return out
}

// 按「真实页」切阅读单元：每单元 1~N 页（合并到 PAGE_GROUP_CHARS），带 pageStart/pageEnd。
export function splitUnitsByPages(text, pages, withImages = true) {
  const src = String(text || '')
  const offs = pageOffsets(src, pages)
  const units = []
  let i = 0
  let p = 0
  while (p < offs.length - 1) {
    const startPage = p
    let endPage = p
    let start = offs[p]
    let end = offs[p + 1]
    while (endPage + 1 < offs.length - 1 && (offs[endPage + 2] - start) <= PAGE_GROUP_CHARS) {
      endPage += 1
      end = offs[endPage + 1]
    }
    const chunk = src.slice(start, end)
    const imgMarkers = []
    for (let k = 0; k < chunk.length; k++) {
      if (chunk.startsWith('〔图 ', k)) {
        const m = chunk.slice(k).match(/^〔图 (\d+)〕/)
        if (m) imgMarkers.push(Number(m[1]))
      }
    }
    units.push({
      i: i++, start, end, chars: chunk.length,
      pageStart: startPage, pageEnd: endPage,
      images: withImages ? imgMarkers : [],
      preview: chunk.replace(/\s+/g, ' ').slice(0, 60),
    })
    p = endPage + 1
  }
  return units
}

function splitUnitsByLength(text, withImages = true) {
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
      i: unitIndex,
      start: pos,
      end,
      chars: chunk.length,
      pageStart: unitIndex,
      pageEnd: unitIndex,
      images: withImages ? imgMarkers : [],
      preview: chunk.replace(/\s+/g, ' ').slice(0, 60),
    })
    unitIndex++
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
export function addBook(dir, { docId, name, docText, pages }) {
  ensure(dir)
  const id = 'b-' + String(docId || Date.now()).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 18)
  const p = bookPath(dir, id)
  if (existsSync(p)) {
    try {
      const old = JSON.parse(readFileSync(p, 'utf8'))
      // 老书没有真实页码，重建一次单元（保留进度/笔记）
      if (pages && !old.pages) {
        old.pages = Number(pages)
        old.units = splitUnitsByPages(docText, pages)
        old.cursor = Math.min(old.cursor || 0, old.units.length - 1)
        atomicWrite(p, JSON.stringify(old))
      }
      return old
    } catch {}
  }
  const units = pages ? splitUnitsByPages(docText, pages) : splitUnits(docText)
  const book = {
    id, docId, name: String(name || '未命名').slice(0, 120), pages: pages || null,
    units, cursor: 0, notes: [], cards: [],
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

// 一条「阅读卡」：她读完这一单元后留下的、属于统一记忆的摘要。
// 存在书上也同步写进 events（由 index.js 负责），这样书下桌也不会失忆。
export function addReadingCard(dir, id, card) {
  const book = loadBook(dir, id)
  if (!book) return null
  const item = {
    unit: Number(card.unit) || 0,
    pageStart: Number(card.pageStart) || 0,
    pageEnd: Number(card.pageEnd) || 0,
    theme: String(card.theme || '').slice(0, 30),
    content: String(card.content || '').slice(0, 200),
    keywords: (Array.isArray(card.keywords) ? card.keywords : []).map((s) => String(s).slice(0, 20)).filter(Boolean).slice(0, 6),
    at: new Date().toISOString(),
  }
  book.cards = (book.cards || []).concat([item]).slice(-300)
  saveBook(dir, book)
  return item
}

export function listReadingCards(dir, id, limit = 20) {
  const book = loadBook(dir, id)
  return (book && book.cards ? book.cards : []).slice(-limit)
}

// 老书升级到真实页单元：保留已读页（按原来读到的大致位置）、笔记、阅读卡。
export function rebuildWithPages(dir, book, docText, pages) {
  if (!book || !pages) return book
  const oldCursor = Number(book.cursor) || 0
  const oldUnits = book.units || []
  const oldStart = oldUnits[oldCursor] ? oldUnits[oldCursor].start : 0
  const units = splitUnitsByPages(docText, pages)
  // 找离旧位置最近的单元
  let newCursor = 0
  for (let i = 0; i < units.length; i++) {
    if (units[i].start <= oldStart) newCursor = i
  }
  book.pages = Number(pages)
  book.units = units
  book.cursor = Math.min(newCursor, units.length - 1)
  book.notes = book.notes || []
  book.cards = book.cards || []
  return saveBook(dir, book)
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
