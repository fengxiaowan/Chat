/**
 * 探索用的只读工具。
 * 白名单死写在 TOOLS 里，参数严格校验。任何工具都不写用户数据、不发消息、不花钱。
 *
 * 每个工具签名：async (args, deps) => { text, meta? }
 *   text  —— 回灌给模型的结果摘要（已截断）
 *   meta  —— 给日志/前端展示用的结构化信息（可选）
 */
import { readFileSync, readdirSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { writeFileSync, mkdtempSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join as joinPath } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { inflateRawSync, inflateSync, gunzipSync } from 'node:zlib'

// ---------- 文档库 ----------
// fetch_page 不再一次性截断长文，而是把全文存进文档库，返回第一块 + 文档 id。
// 这样长文（英文综述那种）她可以自己翻页、自己搜关键词，不用我替她判断哪段重要。
const DOCS_DIR = fileURLToPath(new URL('./data/explore-docs/', import.meta.url))
// 聊天里「甩来的文件/大文本」存的是 data/docs/（id 带 d- 前缀）。探索的 read_doc / find_in_doc
// 也要能翻到这些，否则对方甩来的长文她翻不了页。加一层回退：先查 explore-docs，再查 data/docs。
const MAIN_DOCS_DIR = fileURLToPath(new URL('./data/docs/', import.meta.url))
function ensureDocsDir() { try { mkdirSync(DOCS_DIR, { recursive: true }) } catch {} }

function saveDoc(url, fullText) {
  ensureDocsDir()
  const id = createHash('sha1').update(url + '\n' + fullText.slice(0, 200)).digest('hex').slice(0, 12)
  const f = joinPath(DOCS_DIR, id + '.json')
  try {
    writeFileSync(f, JSON.stringify({ id, url, text: fullText, savedAt: new Date().toISOString() }), 'utf8')
  } catch {}
  return id
}

function loadDoc(id) {
  try {
    return JSON.parse(readFileSync(joinPath(DOCS_DIR, String(id).replace(/[^a-z0-9]/gi, '') + '.json'), 'utf8'))
  } catch { return null }
}

// 优先读探索自己存的文档（explore-docs），读不到再回退读聊天甩来的文档库（data/docs）。
// 两个库的 JSON 都有 text 字段，翻页/搜词逻辑能通用；data/docs 的文件名保留 d- 前缀。
function loadDocAnywhere(id) {
  const sid = String(id || '')
  const fromExplore = loadDoc(sid)
  if (fromExplore) return fromExplore
  try {
    const key = sid.replace(/[^A-Za-z0-9_-]/g, '')
    if (!key) return null
    const d = JSON.parse(readFileSync(joinPath(MAIN_DOCS_DIR, key + '.json'), 'utf8'))
    return d && typeof d.text === 'string' ? d : null
  } catch { return null }
}

const DOC_CHUNK = 1000   // 每次翻一页给多少字（和 doc-store 保持一致：1000 字以上就算多页长文）

// 对方贴来的全文，也存成可翻文档（和 fetch_page 长文同一套）。
// 之前把贴文截到 6000 字，长论文后半段直接被砍掉，她会误以为读完了。
export function savePastedDoc(text, label) {
  const full = String(text || '')
  if (!full.trim()) return null
  const id = saveDoc('pasted://' + String(label || 'paste'), full)
  return { docId: id, pages: Math.max(1, Math.ceil(full.length / DOC_CHUNK)), chars: full.length }
}

const PDF_PYTHON = 'C:\\Users\\lyy44\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\python\\python.exe'

// 从 PDF 抽文字。文字版 PDF 能读；扫描版（纯图片）抽不出字，要如实说明，
// 别让她以为是自己找错了。
function extractPdfText(buf) {
  return new Promise((resolve) => {
    let dir = null
    try {
      dir = mkdtempSync(joinPath(tmpdir(), 'explore-pdf-'))
      const f = joinPath(dir, 'doc.pdf')
      writeFileSync(f, buf)
      const script = [
        'import sys',
        'from pypdf import PdfReader',
        'r = PdfReader(sys.argv[1])',
        'parts = []',
        'for p in r.pages[:8]:',
        '    parts.append(p.extract_text() or "")',
        'sys.stdout.reconfigure(encoding="utf-8")',
        'print("".join(parts))',
      ].join('\n')
      execFile(PDF_PYTHON, ['-c', script, f], { timeout: 25000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
        (err, stdout) => {
          try { if (dir) rmSync(dir, { recursive: true, force: true }) } catch {}
          if (err) return resolve({ ok: false, text: '' })
          resolve({ ok: true, text: String(stdout || '') })
        })
    } catch {
      try { if (dir) rmSync(dir, { recursive: true, force: true }) } catch {}
      resolve({ ok: false, text: '' })
    }
  })
}

const MAX_WEB_RESULTS = 8
const MAX_PAGE_CHARS = 12000
const MAX_MEMORY_HITS = 5

const truncate = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}

// 这些站点的正文要么要付费/登录，要么只有几百字预览，点进去等于白跑。
// 在搜索结果里就标出来，让模型别浪费步数。
const PAYWALL_HOSTS = [
  'book118.com', 'renrendoc.com', 'docin.com', 'doc88.com', 'wenku.baidu.com',
  'zhihu.com', 'xiaohongshu.com', 'douban.com', 'weibo.com',
]
function isPaywall(url) {
  try {
    const h = new URL(url).hostname
    return PAYWALL_HOSTS.some((x) => h === x || h.endsWith('.' + x))
  } catch { return false }
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
}

function stripTags(html) {
  return decodeEntities(
    String(html || '')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
      .replace(/<header[\s\S]*?<\/header>/gi, ' ')
      .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')
      .replace(/<aside[\s\S]*?<\/aside>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
}

/**
 * 从整页 HTML 里尽量只取正文。
 * 之前直接 stripTags 全文取前 3000 字，结果开头全是导航/菜单/版权，
 * 正文根本没轮到。这里按优先级找正文容器，找不到再退回全文。
 */
function extractMainText(html) {
  const s = String(html || '')
  // 先砍掉整块噪音区：导航/页眉/页脚/侧栏/面包屑。这些是「看起来有字、其实是壳」的元凶。
  const cleaned = s
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<header[\s\S]*?<\/header>/gi, ' ')
    .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<aside[\s\S]*?<\/aside>/gi, ' ')
    .replace(/<form[\s\S]*?<\/form>/gi, ' ')
    .replace(/<ul[^>]*class="[^"]*(?:menu|nav|breadcrumb|outline)[^"]*"[\s\S]*?<\/ul>/gi, ' ')

  // 1) 按段落聚合：正文的主体几乎由 <p> 构成，导航很少用 <p>。
  //    这比「取第一个大容器」可靠得多——不会因为 article 开头是菜单就中招。
  //    只取长度 >= 40 的段落（短句多是按钮/标签/菜单项）。
  const paras = [...cleaned.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)]
    .map((m) => stripTags(m[1]).replace(/\s+/g, ' ').trim())
    .filter((t) => t.length >= 40)
  const paraText = paras.join('\n').trim()
  // 段落总文本够长，基本就是正文了
  if (paraText.length >= 400) return paraText

  // 2) 语义标签：article/main，但要挑「文本密度」最高的那个，不是第一个。
  let best = { score: 0, text: '' }
  for (const re of [/<article[^>]*>([\s\S]*?)<\/article>/gi, /<main[^>]*>([\s\S]*?)<\/main>/gi]) {
    for (const m of s.matchAll(re)) {
      const inner = m[1]
      const text = stripTags(inner).replace(/\s+/g, ' ').trim()
      if (text.length < 300) continue
      const tagCount = (inner.match(/<[^>]+>/g) || []).length || 1
      const score = (text.length / tagCount) * Math.log10(text.length)
      if (score > best.score) best = { score, text }
    }
  }
  if (best.text) return best.text

  // 3) 段落不够长（可能正文用 div 而非 p）：按文本密度挑最像正文的 div
  if (paraText.length >= 200) return paraText
  best = { score: 0, text: '' }
  for (const m of cleaned.matchAll(/<div[^>]*>([\s\S]{400,}?)<\/div>/gi)) {
    const inner = m[1]
    const text = stripTags(inner).replace(/\s+/g, ' ').trim()
    if (text.length < 300) continue
    const tagCount = (inner.match(/<[^>]+>/g) || []).length || 1
    const score = (text.length / tagCount) * Math.log10(text.length)
    if (score > best.score) best = { score, text }
  }
  if (best.text) return best.text
  // 4) 兜底
  return stripTags(cleaned).replace(/\s+/g, ' ').trim()
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

// ---------- B 站 ----------
// 网页本身是前端渲染的壳子，但开放 API 免登录就能拿到真实的标题/简介/评论/弹幕。
// 这是「打不开」的假象——换个入口就能真读到内容。
const BILI_HEADERS = {
  'user-agent': UA,
  'referer': 'https://www.bilibili.com/',
  'accept-language': 'zh-CN,zh;q=0.9',
}

// B 站搜索接口对「裸请求」很敏感，会回 412。先访问一次主页拿到 cookie（含 buvid 等），
// 再带着它和完整浏览器头去搜，就稳定了。cookie 只在本进程内缓存，不落盘、不涉及你的账号。
let biliCookie = ''
let biliCookieAt = 0
async function ensureBiliCookie() {
  if (biliCookie && Date.now() - biliCookieAt < 30 * 60 * 1000) return biliCookie
  try {
    const r = await fetch('https://www.bilibili.com/', {
      headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9' },
      signal: AbortSignal.timeout(12000),
    })
    const raw = r.headers.getSetCookie ? r.headers.getSetCookie() : []
    if (raw && raw.length) {
      biliCookie = raw.map((c) => String(c).split(';')[0]).join('; ')
      biliCookieAt = Date.now()
    }
  } catch {}
  return biliCookie
}

async function biliFetch(url, signal) {
  const cookie = await ensureBiliCookie()
  const r = await fetch(url, {
    signal,
    headers: {
      ...BILI_HEADERS,
      'accept': 'application/json, text/plain, */*',
      ...(cookie ? { cookie } : {}),
      ...(/search/.test(url) ? { 'origin': 'https://search.bilibili.com', 'referer': 'https://search.bilibili.com/' } : {}),
    },
  })
  if (!r.ok) throw new Error('HTTP ' + r.status)
  const j = await r.json()
  if (j && typeof j.code === 'number' && j.code !== 0) {
    throw new Error('bilibili code ' + j.code + '：' + (j.message || ''))
  }
  return j
}

// 从「网址 / BV号 / av号」里解析出视频 id
function parseBiliId(input) {
  const s = String(input || '').trim()
  const bv = s.match(/BV[0-9A-Za-z]{10}/)
  if (bv) return { bvid: bv[0] }
  const av = s.match(/(?:^|[^\w])av(\d+)/i)
  if (av) return { aid: Number(av[1]) }
  return null
}

function fmtNum(n) {
  const v = Number(n) || 0
  if (v >= 100000000) return (v / 100000000).toFixed(1) + '亿'
  if (v >= 10000) return (v / 10000).toFixed(1) + '万'
  return String(v)
}

function fmtDuration(sec) {
  const s = Number(sec) || 0
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = s % 60
  const pad2 = (x) => String(x).padStart(2, '0')
  return h ? `${h}:${pad2(m)}:${pad2(ss)}` : `${m}:${pad2(ss)}`
}

// 关键词搜 B 站视频（免登录可用）
export async function searchBilibili(args) {
  const q = String((args && args.query) || '').trim().slice(0, 60)
  if (!q) return { text: '（搜索词为空）' }
  const sort = String((args && args.sort) || 'totalrank')
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 12000)
  try {
    const j = await biliFetch(
      'https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=' +
        encodeURIComponent(q) + '&page=1&order=' + encodeURIComponent(sort),
      ctl.signal,
    )
    const list = (j.data && Array.isArray(j.data.result)) ? j.data.result : []
    if (!list.length) return { text: 'B 站没搜到「' + q + '」相关的视频。', meta: { query: q, count: 0 } }
    const lines = list.slice(0, 8).map((v, n) => {
      const title = stripTags(String(v.title || '')).replace(/\s+/g, ' ')
      const up = v.author || ''
      // 搜索结果字段和视频详情不同：时长常在 duration 字符串里（"12:34"），BV 号可能缺失
      const bvid = v.bvid || String(v.arcurl || '').match(/BV[0-9A-Za-z]{10}/)?.[0] || ''
      const dur = typeof v.duration === 'string' ? v.duration : fmtDuration(v.duration)
      const head = `${n + 1}. ${title}`
      const info = `   UP：${up} · 播放 ${fmtNum(v.play)} · 弹幕 ${fmtNum(v.video_review)}` + (dur && dur !== '0:00' ? ' · ' + dur : '')
      const link = bvid ? `\n   BV号：${bvid}\n   https://www.bilibili.com/video/${bvid}` : ''
      return head + '\n' + info + link
    })
    return {
      text: 'B 站搜「' + q + '」：\n' + lines.join('\n\n'),
      meta: { query: q, count: list.length, engine: 'bilibili' },
    }
  } catch (e) {
    return { text: 'B 站搜索失败：' + ((e && e.message) || e) }
  } finally { clearTimeout(timer) }
}

// 打开一个 B 站视频：标题、简介、分区、UP、数据、高赞评论、弹幕采样
export async function openBilibiliVideo(args) {
  const id = parseBiliId(args && (args.url || args.id || args.bvid || args.aid))
  if (!id) return { text: '这不是有效的 B 站视频链接或 BV 号。' }
  const wantComments = Number((args && args.comments) || 10)
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 20000)
  try {
    const qs = id.bvid ? ('bvid=' + id.bvid) : ('aid=' + id.aid)
    const v = await biliFetch('https://api.bilibili.com/x/web-interface/view?' + qs, ctl.signal)
    const d = v.data || {}
    const stat = d.stat || {}
    const parts = []
    parts.push('《' + String(d.title || '') + '》')
    const metaBits = []
    if (d.owner && d.owner.name) metaBits.push('UP：' + d.owner.name)
    if (d.tname) metaBits.push('分区：' + d.tname)
    metaBits.push('时长 ' + fmtDuration(d.duration))
    if (stat.view != null) metaBits.push('播放 ' + fmtNum(stat.view))
    if (stat.danmaku != null) metaBits.push('弹幕 ' + fmtNum(stat.danmaku))
    if (stat.reply != null) metaBits.push('评论 ' + fmtNum(stat.reply))
    if (stat.like != null) metaBits.push('点赞 ' + fmtNum(stat.like))
    if (d.pubdate) metaBits.push('发布于 ' + new Date(d.pubdate * 1000).toISOString().slice(0, 10))
    parts.push(metaBits.join(' · '))
    const desc = String(d.desc || '').trim()
    if (desc && desc !== '-') parts.push('', '【简介】', truncate(desc, 1500))
    // 分P列表（多P视频只看标题，方便她挑）
    if (Array.isArray(d.pages) && d.pages.length > 1) {
      parts.push('', '【分P】共 ' + d.pages.length + ' P：')
      for (const p of d.pages.slice(0, 12)) parts.push('  P' + p.page + ' ' + String(p.part || '').slice(0, 50) + '（' + fmtDuration(p.duration) + '）')
      if (d.pages.length > 12) parts.push('  …还有 ' + (d.pages.length - 12) + ' P')
    }
    // 热门评论：用 reply/main 接口（老 reply 接口对未登录会降级到只回 3 条），一次能拿近 20 条。
    if (wantComments > 0 && d.aid) {
      try {
        // 注意：评论接口要「不带 cookie」。带着未登录的 cookie 反而会被降级成只回 3 条。
        const cr = await fetch(
          'https://api.bilibili.com/x/v2/reply/main?type=1&oid=' + d.aid + '&mode=3&ps=20&pn=1',
          { signal: ctl.signal, headers: BILI_HEADERS },
        )
        const rc = await cr.json()
        let reps = (rc.data && Array.isArray(rc.data.replies)) ? rc.data.replies.slice() : []
        const total0 = (rc.data.cursor && rc.data.cursor.all_count) || (rc.data.page && rc.data.page.count) || 0
        // 评论很少时接口会固定只回 3 条（连 6 条的视频也只给 3 条）。补一次「最新」排序，
        // 把剩下的捞出来合并，尽量在小视频里给全。
        if (reps.length && reps.length < Math.min(10, total0 || 10)) {
          try {
            const cr2 = await fetch(
              'https://api.bilibili.com/x/v2/reply?type=1&oid=' + d.aid + '&sort=1&ps=20&pn=1',
              { signal: ctl.signal, headers: BILI_HEADERS },
            )
            const rc2 = await cr2.json()
            const more = (rc2.data && Array.isArray(rc2.data.replies)) ? rc2.data.replies : []
            const seen = new Set(reps.map((x) => String(x.rpid)))
            for (const m of more) if (!seen.has(String(m.rpid))) { reps.push(m); seen.add(String(m.rpid)) }
          } catch {}
        }
        if (reps.length) {
          const total = (rc.data.cursor && rc.data.cursor.all_count) || (rc.data.page && rc.data.page.count)
          const note = total
            ? '（共 ' + fmtNum(total) + ' 条，未登录最多只能读到前 ' + reps.length + ' 条，读到的不是全部）'
            : ''
          parts.push('', '【评论' + note + '】')
          for (const r of reps.slice(0, Math.max(6, wantComments))) {
            const who = (r.member && r.member.uname) || '匿名'
            const txt = String((r.content && r.content.message) || '').replace(/\s+/g, ' ').trim()
            if (!txt) continue
            parts.push('· ' + who + '（赞 ' + fmtNum(r.like) + (r.rcount ? '，' + fmtNum(r.rcount) + ' 条回复' : '') + '）：' + truncate(txt, 300))
          }
        }
      } catch {}
    }
    // 弹幕采样：真实观众即时反应。注意要用 cid（不是 aid）——新视频用 aid 会 404。
    const cid = d.cid || (Array.isArray(d.pages) && d.pages[0] && d.pages[0].cid)
    if (cid) {
      try {
        const dm = await fetch('https://api.bilibili.com/x/v1/dm/list.so?oid=' + cid, {
          signal: ctl.signal, headers: BILI_HEADERS,
        })
        const ct = String(dm.headers.get('content-type') || '')
        const buf = Buffer.from(await dm.arrayBuffer())
        let xml = ''
        const head = buf.subarray(0, 16).toString('utf8').trimStart()
        if (head.startsWith('<?xml') || /<i>|<\/i>/.test(head) || (/xml|text/i.test(ct) && head.startsWith('<'))) {
          xml = buf.toString('utf8')
        } else {
          for (const fn of [inflateRawSync, inflateSync, gunzipSync]) {
            try { xml = fn(buf).toString('utf8'); if (xml && xml.includes('<d')) break } catch {}
          }
        }
        const allTexts = [...xml.matchAll(/<d [^>]*>([\s\S]*?)<\/d>/g)].map((m) => decodeEntities(m[1].trim())).filter(Boolean)
        // 去重：弹幕里刷屏的同一句话很多，只留不重复的，不然采样全是「这下听懂了」
        const seenDm = new Set()
        const texts = allTexts.filter((t) => { const k = t.replace(/\s+/g, ''); if (seenDm.has(k)) return false; seenDm.add(k); return true })
        if (texts.length >= 3) {
          // 均匀采样，别只取开头
          const pick = []
          const step = Math.max(1, Math.floor(texts.length / 15))
          for (let i = 0; i < texts.length && pick.length < 15; i += step) pick.push(texts[i])
          // 重要的诚实：接口对每段视频最多只给约 1200 条弹幕，跟视频实际弹幕总量无关。
          // 51 条那种小视频基本就是全部；8.4 万条那种只看到千分之一。
          const realTotal = stat.danmaku
          const dmNote = realTotal && realTotal > allTexts.length
            ? '（视频共 ' + fmtNum(realTotal) + ' 条弹幕，未登录只能取到约 ' + allTexts.length + ' 条，下面是其中去重后的 ' + texts.length + ' 种，不是全部）'
            : '（共 ' + allTexts.length + ' 条，去重后 ' + texts.length + ' 种）'
          parts.push('', '【弹幕采样' + dmNote + '】')
          parts.push(pick.map((t) => '「' + truncate(t, 60) + '」').join(' '))
        }
      } catch {}
    }
    // 总长度上限：超长内容（比如长篇合集）先截到 9000 字，并明确标"还有更多"，
    // 免得一次吐出上万字把输出截断得莫名其妙。
    let full = parts.join('\n')
    if (full.length > 9000) {
      full = full.slice(0, 9000) + '\n\n〔内容较长，先看到这里，后面还有约 ' + (parts.join('\n').length - 9000) + ' 字。这只是前一部分，不是你读完了。〕'
    }
    // 内容较长就存成可翻文档，保持和其他长文一致的体验
    if (full.length > 6000) {
      const docId = saveDoc('https://www.bilibili.com/video/' + (d.bvid || ('av' + d.aid)), full)
      const pages = Math.ceil(full.length / DOC_CHUNK)
      return {
        text: '⚠️ B 站视频资料较长（共约 ' + full.length + ' 字、' + pages + ' 页），当前是第 1 页。' +
          '继续读：read_doc({"id":"' + docId + '","page":2})；搜词：find_in_doc({"id":"' + docId + '","query":"关键词"})\n' +
          '———————— 第 1/' + pages + ' 页 ————————\n' + full.slice(0, DOC_CHUNK),
        meta: { url: 'https://www.bilibili.com/video/' + d.bvid, docId, pages, page: 1, doc: true, bilibili: true },
      }
    }
    return { text: full, meta: { url: 'https://www.bilibili.com/video/' + d.bvid, bilibili: true } }
  } catch (e) {
    return { text: '打开 B 站视频失败：' + ((e && e.message) || e) }
  } finally { clearTimeout(timer) }
}

// 从查询里取几个「实词」，用来判断搜索结果是否真的相关。
// 搜索引擎经常返回和查询毫无关系的热榜/广告，必须自己再筛一道。
function queryTerms(q) {
  return String(q || '')
    .split(/[\s,，、]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .flatMap((s) => {
      // 中文没有空格分词，「今天上海天气」整串匹配几乎必然失败。
      // 长词拆成 2 字片段（今天/天上/上海/海天/天气），任一片段命中就算相关。
      if (s.length <= 2) return [s]
      if (/^[\x00-\x7F]+$/.test(s)) return [s]
      const out = []
      for (let i = 0; i < s.length - 1; i++) out.push(s.slice(i, i + 2))
      return out
    })
    .filter((s) => s.length >= 2)
}

function looksRelevant(item, terms) {
  if (!terms.length) return true
  const hay = (item.title + ' ' + (item.snippet || '') + ' ' + item.url).toLowerCase()
  return terms.some((t) => hay.includes(t.toLowerCase()))
}

// 360 的结果链接是 e.so.com/search/eclk?...&aurl=<base64>，必须还原成真实地址，
// 否则吐给模型的是几百字符的追踪链接，既没用又浪费 token。
function unwrapSoUrl(href) {
  try {
    const u = new URL(href, 'https://www.so.com')
    const a = u.searchParams.get('aurl')
    if (a) {
      const decoded = Buffer.from(a.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
      if (/^https?:\/\//i.test(decoded)) return decoded
    }
  } catch {}
  return href
}

// so.com/link?m=... 是加密跳转，本地解不开。让 fetch_page 跟随重定向即可，
// 所以这里保留原样，但在搜索结果里标注一下，避免模型误以为是正文地址。
function isSoRedirect(href) {
  try {
    const u = new URL(href, 'https://www.so.com')
    return u.hostname.endsWith('so.com') && /^\/link/.test(u.pathname)
  } catch { return false }
}

// DuckDuckGo HTML 版
async function ddgSearch(q, signal) {
  const r = await fetch('https://html.duckduckgo.com/html/?q=' + encodeURIComponent(q), {
    signal,
    headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9' },
  })
  if (!r.ok) throw new Error('HTTP ' + r.status)
  const html = await r.text()
  if (!html.includes('result__a')) throw new Error('blocked')
  const items = []
  const snippets = []
  const snippetRe = /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi
  let sm
  while ((sm = snippetRe.exec(html)) && snippets.length < 30) snippets.push(stripTags(sm[1]))
  const linkRe = /<a[^>]+class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
  let m
  let i = 0
  while ((m = linkRe.exec(html)) && items.length < MAX_WEB_RESULTS) {
    let href = m[1]
    const uddg = href.match(/[?&]uddg=([^&]+)/)
    if (uddg) { try { href = decodeURIComponent(uddg[1]) } catch {} }
    if (href.startsWith('//')) href = 'https:' + href
    const title = stripTags(m[2])
    if (!title || !/^https?:/i.test(href)) continue
    items.push({ title, url: href, snippet: truncate(snippets[i] || '', 160) })
    i++
  }
  return items
}

// Bing HTML 版
async function bingSearch(q, signal) {
  const r = await fetch('https://www.bing.com/search?q=' + encodeURIComponent(q) + '&setlang=zh-CN', {
    signal,
    headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9' },
  })
  if (!r.ok) throw new Error('HTTP ' + r.status)
  const html = await r.text()
  const blocks = [...html.matchAll(/<li class="b_algo"[\s\S]*?<\/li>/g)].map((x) => x[0])
  const items = []
  for (const b of blocks) {
    const t = b.match(/<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/)
    if (!t) continue
    let href = t[1]
    if (href.startsWith('//')) href = 'https:' + href
    const title = stripTags(t[2])
    const p = b.match(/<p[^>]*>([\s\S]*?)<\/p>/)
    const snippet = truncate(p ? stripTags(p[1]) : '', 160)
    if (title && /^https?:/i.test(href)) items.push({ title, url: href, snippet })
    if (items.length >= MAX_WEB_RESULTS) break
  }
  return items
}

// Wikipedia 搜索：通用网页搜索被反爬拦时，这是唯一稳定、无需 key 的兜底。
// 只适合百科类知识，不适合时效性内容，所以放在最后一级。
async function wikiSearch(q, signal) {
  const r = await fetch(
    'https://zh.wikipedia.org/w/api.php?action=query&list=search&srsearch=' +
    encodeURIComponent(q) + '&format=json&srlimit=6&utf8=1',
    { signal, headers: { 'user-agent': 'companion-explore/1.0 (personal use)' } },
  )
  if (!r.ok) throw new Error('HTTP ' + r.status)
  const j = await r.json()
  const hits = (j && j.query && j.query.search) || []
  return hits.map((s) => ({
    title: String(s.title || ''),
    url: 'https://zh.wikipedia.org/wiki/' + encodeURIComponent(String(s.title || '').replace(/\s+/g, '_')),
    snippet: truncate(stripTags(String(s.snippet || '')), 160),
  }))
}

// 360 搜索（so.com）：国内可直连，中文结果相关度高，是目前最稳的免费源。
// 只抓标题/摘要/链接，不执行页面脚本。
async function soSearch(q, signal) {
  const r = await fetch('https://www.so.com/s?q=' + encodeURIComponent(q), {
    signal,
    headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9' },
  })
  if (!r.ok) throw new Error('HTTP ' + r.status)
  const html = await r.text()
  if (!html.includes('res-title')) throw new Error('blocked')

  // 每个结果块：<li class="res-list"> ... <h3 class="res-title"><a href=...>标题</a></h3> ... 摘要
  const blocks = [...html.matchAll(/<li[^>]*class="[^"]*res-list[^"]*"[\s\S]*?(?=<li[^>]*class="[^"]*res-list|<\/ul>)/g)].map((m) => m[0])
  const items = []
  for (const b of blocks) {
    const h = b.match(/<h3[^>]*class="[^"]*res-title[^"]*"[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/)
    if (!h) continue
    let href = h[1]
    if (href.startsWith('//')) href = 'https:' + href
    // 360 有时把真实地址放在 data-mdurl / data-url 属性里，比加密跳转链接可靠
    const attr = b.match(/data-mdurl="([^"]+)"/) || b.match(/data-url="([^"]+)"/)
    if (attr && /^https?:\/\//i.test(attr[1]) && !/hao\.360\.com|so\.com\/link/.test(attr[1])) {
      href = attr[1]
    } else {
      href = unwrapSoUrl(href)
    }
    const title = stripTags(h[2])
    // 摘要：优先 res-desc，退而取段落文字
    const d = b.match(/<p[^>]*class="[^"]*res-desc[^"]*"[^>]*>([\s\S]*?)<\/p>/) || b.match(/<div[^>]*class="[^"]*res-rich[^"]*"[^>]*>([\s\S]*?)<\/div>/)
    // 360 的摘要质量高（常直接给出答案），多留一点，让模型不必非点进原页
    const snippet = truncate(d ? stripTags(d[1]) : '', 320)
    if (title) items.push({ title, url: href, snippet })
    if (items.length >= MAX_WEB_RESULTS) break
  }
  return items
}

export async function searchWeb(args) {
  const q = String((args && args.query) || '').trim().slice(0, 120)
  if (!q) return { text: '（搜索词为空，没有搜）' }
  const terms = queryTerms(q)
  // 顺序有讲究：先试国内直连的 360（中文最准），再退到通用引擎，最后维基兜底。
  const engines = [['360', soSearch], ['duckduckgo', ddgSearch], ['bing', bingSearch], ['wikipedia', wikiSearch]]
  const errors = []
  for (const [name, fn] of engines) {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), 12000)
    try {
      const raw = await fn(q, ctl.signal)
      // 关键词过滤：一条都不相关就当这次引擎不可信（多半是反爬/跑偏）
      const items = raw.filter((it) => looksRelevant(it, terms)).slice(0, MAX_WEB_RESULTS)
      if (items.length) {
        const text = items
          .map((it, n) => {
            // 360 的跳转链接在这台机器上会落到导航页，点进去是浪费一步。
            // 摘要已经够用，就别再怂恿模型去开这个链接了。
            const link = isSoRedirect(it.url)
              ? '（来源链接不可直接打开，以下面的摘要为准）'
              : isPaywall(it.url)
                ? '（要登录或付费才能看全文，别点，看摘要就行）'
                : it.url
            return `${n + 1}. ${it.title}\n   ${it.snippet}\n   ${link}`
          })
          .join('\n')
        const note = name === 'wikipedia' ? '（网页搜索被拦了，以下是维基百科的结果，偏百科知识）\n' : ''
        return { text: note + text, meta: { query: q, count: items.length, engine: name, results: items } }
      }
      errors.push(name + '：0 条相关')
    } catch (e) {
      errors.push(name + '：' + ((e && e.message) || e).slice(0, 40))
    } finally {
      clearTimeout(timer)
    }
  }
  return {
    text: '这次网上什么都没搜到（' + errors.join('；') + '）。不是你搜得不好，是外面这几个入口现在都被挡住了。'
      + '别换个词再搜一遍同一个问题——结果只会一样。要么换个完全不同的话题，要么回去。',
    meta: { query: q, count: 0 },
  }
}

export async function fetchPage(args) {
  const raw = String((args && args.url) || '').trim()
  if (!/^https?:\/\//i.test(raw)) return { text: '（链接不合法，只支持 http/https）' }

  // B 站网页本身是前端壳子，直接抓只能拿到导航。识别出来走开放 API，能真读到内容。
  if (/(?:^|\.)bilibili\.com$/.test(new URL(raw).hostname) || /b23\.tv$/i.test(new URL(raw).hostname)) {
    return openBilibiliVideo({ url: raw })
  }

  // 维基百科正文页对无头请求经常 429。改走官方 API 取纯文本，稳定得多。
  const wiki = raw.match(/^https?:\/\/([a-z]+)\.wikipedia\.org\/wiki\/(.+)$/i)
  if (wiki) {
    const lang = wiki[1]
    let title = wiki[2]
    try { title = decodeURIComponent(title) } catch {}
    title = title.replace(/_/g, ' ')
    try {
      const api = 'https://' + lang + '.wikipedia.org/w/api.php?action=query&prop=extracts&explaintext=1'
        + '&exsectionformat=plain&format=json&redirects=1&titles=' + encodeURIComponent(title)
      const r = await fetch(api, {
        signal: AbortSignal.timeout(15000),
        headers: { 'user-agent': 'companion-explore/1.0 (personal use)' },
      })
      if (!r.ok) return { text: '维基百科打不开：HTTP ' + r.status }
      const j = await r.json()
      const pagesObj = (j && j.query && j.query.pages) || {}
      const first = Object.values(pagesObj)[0]
      const text = first && typeof first.extract === 'string' ? first.extract : ''
      if (!text) return { text: '这个维基词条没有正文（可能是消歧义页或不存在）。' }
      return { text: truncate(text, MAX_PAGE_CHARS), meta: { url: raw, source: 'wikipedia-api' } }
    } catch (e) {
      return { text: '读维基百科失败：' + ((e && e.message) || e) }
    }
  }

  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 15000)
  try {
    const r = await fetch(raw, {
      signal: ctl.signal,
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
        'accept-language': 'zh-CN,zh;q=0.9',
      },
    })
    if (!r.ok) return { text: `打不开：HTTP ${r.status}` }
    const ct = String(r.headers.get('content-type') || '')
    // 有些站点（科普中国这类）正文走 JSON 接口，也得能读
    if (/application\/json/i.test(ct)) {
      const raw = await r.text()
      let j
      try { j = JSON.parse(raw) } catch { return { text: '（返回的内容解析不了）' } }
      // 递归找出最长的一段字符串，通常就是正文
      let best = ''
      const walk = (v) => {
        if (typeof v === 'string') { if (v.length > best.length) best = v; return }
        if (Array.isArray(v)) { for (const x of v) walk(x); return }
        if (v && typeof v === 'object') { for (const x of Object.values(v)) walk(x) }
      }
      walk(j)
      const clean = stripTags(best).replace(/\s+/g, ' ').trim()
      if (clean.length < 100) return { text: '（这个接口没返回正文内容）', meta: { url: raw, json: true } }
      return { text: truncate(clean, MAX_PAGE_CHARS), meta: { url: raw, json: true } }
    }
    // PDF：很多论文/综述是 PDF，不能一句话「不是网页」就打回。
    const looksPdf = /application\/pdf|application\/octet-stream/i.test(ct) || /\.pdf(\?|$)/i.test(raw)
    if (looksPdf) {
      const buf = Buffer.from(await r.arrayBuffer())
      if (buf.subarray(0, 4).toString('latin1') !== '%PDF') {
        return { text: '这个链接返回的不是 PDF 正文，打不开。' }
      }
      const pdf = await extractPdfText(buf)
      if (!pdf.ok) return { text: 'PDF 解析失败，读不了。' }
      if (!pdf.text || pdf.text.trim().length < 100) {
        return { text: '这是一份扫描版 PDF（图片，没有文字层），读不出文字。换个能看文字的版本，或者看摘要。' }
      }
      return { text: truncate(pdf.text.replace(/\s+/g, ' ').trim(), MAX_PAGE_CHARS), meta: { url: raw, pdf: true } }
    }
    if (!/text\/html|text\/plain|application\/xhtml/i.test(ct)) {
      return { text: `不是网页正文（${ct || '未知类型'}），跳过。` }
    }
    let html = ''
    const reader = r.body.getReader()
    const dec = new TextDecoder()
    let bytes = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.length
      html += dec.decode(value, { stream: true })
      if (bytes > 200 * 1024) { try { await reader.cancel() } catch {} break }  // 单页限 200KB
    }
    const full = extractMainText(html)
    // 空壳页：内容太少，几乎肯定是靠 JS 动态渲染，静态抓取拿不到正文。
    // 明确告诉模型，别拿导航当内容、也别在这上面反复纠缠。
    if (html.length < 2000 || full.length < 300) {
      return {
        text: '（这页正文是脚本动态加载的，抓不到内容。换个能直接看正文的页面，比如搜到的科普文章或百科。）',
        meta: { url: raw, chars: full.length, shell: true },
      }
    }
    // 长文：存成文档，返回第一页 + 文档 id。她想往下读就自己翻页/搜关键词，
    // 不用我一次性塞爆上下文，也不用我替她判断哪段最重要——那个判断本来就该她做。
    if (full.length > DOC_CHUNK * 1.5) {
      const docId = saveDoc(raw, full)
      const pages = Math.ceil(full.length / DOC_CHUNK)
      const head = full.slice(0, DOC_CHUNK)
      return {
        // 提示放最前面：放末尾时模型读着 4000 字正文就以为读完了，容易忽略。
        text: '⚠️ 这是一篇长文（共约 ' + full.length + ' 字、' + pages + ' 页）。你现在看到的是**第 1 页**，' +
          '后面还有 ' + (pages - 1) + ' 页没读。别以为读完了。\n' +
          '· 继续读下一页：read_doc({"id":"' + docId + '","page":2})\n' +
          '· 直接跳到某页：read_doc({"id":"' + docId + '","page":页码})\n' +
          '· 找某个词在哪：find_in_doc({"id":"' + docId + '","query":"关键词"})\n' +
          '文档 id = ' + docId + '\n' +
          '———————— 第 1/' + pages + ' 页正文 ————————\n' + head,
        meta: { url: raw, chars: full.length, docId, pages, page: 1, doc: true },
      }
    }
    return { text: full, meta: { url: raw, chars: full.length } }
  } catch (e) {
    return { text: '抓取失败：' + ((e && e.message) || e) }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * deps 里提供记忆/聊天读取能力，避免这个文件反向依赖 index.js 的内部实现。
 * deps = {
 *   loadMemory, listThreads, readThread(id),
 *   searchThreads(terms, limit)  // 返回 [{threadId,title,ts,role,content}]
 * }
 */
export async function searchMemory(args, deps) {
  const q = String((args && args.query) || '').trim().slice(0, 80)
  if (!q) return { text: '（没给关键词）' }
  try {
    const mem = deps.loadMemory()
    const terms = q.split(/\s+/).filter(Boolean)
    const hits = []
    // 四层一起搜：L1 近期事件卡 + L2 按天归档 + L3 月印象 + 归档便签（从「她记住的」里挤出来的）
    const pool = [
      ...(mem.episodes || []).map((e) => ({ kind: '事件卡', theme: e.theme, content: e.content, keywords: e.keywords, ts: e.ts })),
      ...(mem.weekly || []).map((w) => ({ kind: '按天归档', theme: '按天归档：' + String(w.day || ''), content: w.raw || (w.themes || []).join('、'), keywords: w.themes, ts: w.day ? new Date(w.day + 'T00:00:00').toISOString() : '', archive: true })),
      ...(mem.monthly || []).map((m) => ({ kind: '月印象', theme: '那段时间：' + String(m.month || ''), content: m.raw || (m.themes || []).join('、'), keywords: m.themes, ts: m.month ? new Date(m.month + '-01T00:00:00').toISOString() : '', archive: true })),
      ...(mem.notesArchive || []).map((a) => ({ kind: '归档便签', theme: '以前记下的', content: String((a && a.text) || ''), keywords: [], ts: (a && a.archivedAt) || '' })),
    ]
    for (const e of pool) {
      const hay = `${e.theme || ''} ${e.content || ''} ${(e.keywords || []).join(' ')}`
      if (terms.some((t) => hay.includes(t))) {
        let body = String(e.content || '')
        // 按天归档/月印象是整天拼起来的长文：只取命中的那几行，别从开头截 220 字
        if (e.archive) {
          const lines = body.split('\n').map((s) => s.trim()).filter(Boolean)
          const hitLines = lines.filter((l) => terms.some((t) => l.includes(t)))
          if (hitLines.length) body = hitLines.slice(0, 4).join('\n')
        }
        hits.push({ kind: e.kind, text: truncate(`${e.theme || ''}：${body}`, 260), ts: e.ts || '' })
        if (hits.length >= MAX_MEMORY_HITS) break
      }
    }
    if (hits.length < MAX_MEMORY_HITS && mem.summary) {
      if (terms.some((t) => String(mem.summary).includes(t))) {
        hits.push({ kind: '记忆摘要', text: truncate(mem.summary, 400) })
      }
    }
    if (!hits.length) return { text: '记忆里没有相关的。', meta: { query: q, count: 0 } }
    const text = hits.map((h, n) => `${n + 1}. [${h.kind}] ${h.text}${h.ts ? '（' + String(h.ts).slice(0, 10) + '）' : ''}`).join('\n')
    return { text, meta: { query: q, count: hits.length } }
  } catch (e) {
    return { text: '查记忆失败：' + ((e && e.message) || e) }
  }
}

export async function listThreadsTool(args, deps) {
  try {
    const raw = deps.listThreads() || []
    // 按 threadId 去重（备份文件可能带着同一个 id 混进来），保留条数最多的那份
    const byId = new Map()
    for (const t of raw) {
      if (!t || !t.threadId) continue
      const prev = byId.get(t.threadId)
      if (!prev || (t.count || 0) > (prev.count || 0)) byId.set(t.threadId, t)
    }
    const list = [...byId.values()].slice(0, 30)
    if (!list.length) return { text: '还没有别的对话。' }
    // 不再显示标题（标题=第一条消息前20字，是噪音，还可能把她带偏）。
    // 只用时间 + 条数标识，id 必须给出来，否则 read_thread 没法定位。
    const text = list
      .map((t, n) => `${n + 1}. ${String(t.updatedAt || '').slice(0, 10)} 那段（${t.count} 条）\n   id: ${t.threadId}`)
      .join('\n')
    return { text, meta: { count: list.length } }
  } catch (e) {
    return { text: '列对话失败：' + ((e && e.message) || e) }
  }
}

export async function readThreadTool(args, deps) {
  const id = String((args && args.id) || '').trim()
  if (!id) return { text: '（没给对话 id）' }
  try {
    const thread = deps.readThread(id)
    if (!thread || !Array.isArray(thread.messages)) {
      return { text: '找不到这个对话。id 必须先用 list_threads 查出来，不能自己编。' }
    }
    const msgs = thread.messages.slice(-40)
    const text = msgs.map((m) => `${m.role === 'user' ? 'TA' : '我'}：${truncate(m.content, 160)}`).join('\n')
    return { text: text || '（这个对话是空的）', meta: { id, title: thread.title || '', count: msgs.length } }
  } catch (e) {
    return { text: '读对话失败：' + ((e && e.message) || e) }
  }
}

// 按位置连续读某段对话：从第 start 句（1 起）往后读 count 句。
// 这是「读大文本」的用途——不是大海捞针，而是在已定位的落点往后把一段读完整、顺着时间线看演变。
export async function readThreadPageTool(args, deps) {
  const id = String((args && args.id) || '').trim()
  if (!id) return { text: '（没给对话 id，先用 list_threads 或 search_threads 拿到）' }
  const PAGE = 40
  let start = Math.max(1, Number((args && (args.start || args.page1)) || 1) || 1)
  const count = Math.max(10, Math.min(Number((args && args.count) || PAGE) || PAGE, 80))
  try {
    const thread = deps.readThread(id)
    if (!thread || !Array.isArray(thread.messages)) return { text: '找不到这个对话。id 必须先用 list_threads / search_threads 拿到，不能自己编。' }
    const total = thread.messages.length
    if (start > total) return { text: '（这个对话只有 ' + total + ' 句，起点超出去了。）', meta: { id, total } }
    const from = start - 1
    const to = Math.min(total, from + count)
    const lines = []
    for (let i = from; i < to; i++) {
      const m = thread.messages[i]
      const who = m.role === 'user' ? '对方' : '我'
      const ts = m.ts ? new Date(Number(m.ts)).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : ''
      lines.push(`#${i + 1} ${ts ? '[' + ts + '] ' : ''}${who}：${m.content}`)
    }
    const head = `第 ${from + 1}~${to} 句 / 共 ${total} 句`
    const nav = []
    if (from > 0) nav.push(`往前读 read_thread_page({"id":"${id}","start":${Math.max(1, from - count + 1)}})`)
    if (to < total) nav.push(`接着往后读 read_thread_page({"id":"${id}","start":${to + 1}})`)
    return {
      text: `──── ${head} ────\n` + lines.join('\n') + (nav.length ? '\n\n（' + nav.join('；') + '）' : ''),
      meta: { id, from: from + 1, to, total },
    }
  } catch (e) {
    return { text: '读对话失败：' + ((e && e.message) || e) }
  }
}

// 关键词检索旧对话：复用聊天里的 searchHistory 能力（由 deps 注入）。
// 这是「探索」和「聊天」真正打通的一步——她出门时能翻到你们当初的原话，
// 而不是只看到被压缩过的事件卡。
export async function searchThreadsTool(args, deps) {
  const q = String((args && args.query) || '').trim().slice(0, 80)
  if (!q) return { text: '（没给关键词）' }
  if (typeof deps.searchThreads !== 'function') return { text: '（暂时翻不了旧对话原文）' }
  try {
    const out = deps.searchThreads(q, 3)
    if (!out || !out.trim()) return { text: '旧对话里没有找到相关的原话。', meta: { query: q, count: 0 } }
    return { text: out, meta: { query: q } }
  } catch (e) {
    return { text: '翻旧对话失败：' + ((e && e.message) || e) }
  }
}

// 工具白名单。模型只能调这里列出的名字。
// 翻页读长文
export async function readDoc(args) {
  const id = String((args && args.id) || '').trim()
  const page = Math.max(1, Number((args && args.page) || 1) || 1)
  const doc = loadDocAnywhere(id)
  if (!doc) return { text: '（找不到这个文档，可能已经失效了。重新 fetch_page 打开一次即可。）' }
  const pages = Math.max(1, Math.ceil(doc.text.length / DOC_CHUNK))
  if (page > pages) return { text: '（这篇只有 ' + pages + ' 页，你要的第 ' + page + ' 页超出去了。）', meta: { docId: id, pages } }
  const from = (page - 1) * DOC_CHUNK
  const chunk = doc.text.slice(from, from + DOC_CHUNK)
  const nav = []
  if (page > 1) nav.push('上一页 read_doc({"id":"' + id + '","page":' + (page - 1) + '})')
  if (page < pages) nav.push('下一页 read_doc({"id":"' + id + '","page":' + (page + 1) + '})')
  return {
    text: '【第 ' + page + '/' + pages + ' 页 · ' + (doc.url || doc.name || doc.source || '') + '】\n' + chunk +
      (nav.length ? '\n\n（' + nav.join('；') + '）' : ''),
    meta: { docId: id, page, pages },
  }
}

// 在长文里搜关键词，返回命中处的上下文片段。让她自己定位，不用整篇读。
export async function findInDoc(args) {
  const id = String((args && args.id) || '').trim()
  const q = String((args && args.query) || '').trim().slice(0, 60)
  if (!q) return { text: '（没给要搜的词）' }
  const doc = loadDocAnywhere(id)
  if (!doc) return { text: '（找不到这个文档，可能已经失效了。重新 fetch_page 打开一次。）' }
  const text = doc.text
  const lower = text.toLowerCase()
  const needle = q.toLowerCase()
  const hits = []
  let at = lower.indexOf(needle)
  while (at >= 0 && hits.length < 5) {
    hits.push(at)
    at = lower.indexOf(needle, at + needle.length)
  }
  if (!hits.length) return { text: '（这篇里没找到「' + q + '」。）', meta: { docId: id, hits: 0 } }
  const pages = Math.max(1, Math.ceil(text.length / DOC_CHUNK))
  const snippets = hits.map((pos, n) => {
    const s = Math.max(0, pos - 120)
    const e = Math.min(text.length, pos + 200)
    const page = Math.floor(pos / DOC_CHUNK) + 1
    return (n + 1) + '.（约第 ' + page + ' 页）…' + text.slice(s, e).replace(/\s+/g, ' ') + '…'
  })
  return {
    text: '「' + q + '」命中 ' + hits.length + ' 处（共 ' + pages + ' 页）：\n' + snippets.join('\n') +
      '\n\n要看完整那页：read_doc({"id":"' + id + '","page":页码})',
    meta: { docId: id, hits: hits.length, pages },
  }
}

// 回忆：优先按「事件卡」锁定是哪件事，再找原文上下文，并归纳成一段连贯记忆。
// 和聊天里的「回忆」指令同一套引擎（由 deps.recall 注入）。抽象主题（如「人生」）靠它
// 才能命中「不含这个词但意思相关」的段落，而不是撞字面。
export async function recallTool(args, deps) {
  const q = String((args && args.query) || '').trim().slice(0, 80)
  if (!q) return { text: '（没给要回忆的主题/词）' }
  if (typeof deps.recall !== 'function') return { text: '（暂时用不了回忆引擎）' }
  try {
    const out = await deps.recall(q)
    if (!out || !out.trim()) return { text: '记忆和旧对话里都没有相关的。', meta: { query: q, count: 0 } }
    return { text: out, meta: { query: q } }
  } catch (e) {
    return { text: '回忆失败：' + ((e && e.message) || e) }
  }
}

export const TOOLS = {
  search_web: {
    run: (args) => searchWeb(args),
    desc: 'search_web({"query":"关键词"}) —— 搜网页，返回标题、摘要、链接。',
  },
  fetch_page: {
    run: (args) => fetchPage(args),
    desc: 'fetch_page({"url":"https://..."}) —— 打开网页读正文。长文会存成文档，返回第一页和文档 id，可再用 read_doc 翻页、find_in_doc 搜词。',
  },
  read_doc: {
    run: (args) => readDoc(args),
    desc: 'read_doc({"id":"文档id","page":2}) —— 翻到长文的某一页。id 来自 fetch_page。',
  },
  find_in_doc: {
    run: (args) => findInDoc(args),
    desc: 'find_in_doc({"id":"文档id","query":"关键词"}) —— 在长文里搜词，直接定位到出现的地方，不用整篇读。',
  },
  search_memory: {
    run: (args, deps) => searchMemory(args, deps),
    desc: 'search_memory({"query":"关键词"}) —— 在自己记住的事里找。',
  },
  recall: {
    run: (args, deps) => recallTool(args, deps),
    desc: 'recall({"query":"主题/词"}) —— 回忆一件事：先按记忆卡找到是哪件事，再翻出当时的原话，并整理成一段连贯记忆。想不起某件事、或想弄明白某个抽象主题（如「人生」）在我们之间对应什么，就用它，比逐字搜索更准。',
  },
  list_threads: {
    run: (args, deps) => listThreadsTool(args, deps),
    desc: 'list_threads({}) —— 列出所有对话的标题，挑一个细看。',
  },
  read_thread: {
    run: (args, deps) => readThreadTool(args, deps),
    desc: 'read_thread({"id":"对话id"}) —— 读某个对话最近 40 条。id 必须先用 list_threads 拿到，不许自己编。',
  },
  read_thread_page: {
    run: (args, deps) => readThreadPageTool(args, deps),
    desc: 'read_thread_page({"id":"对话id","start":"第几句"}) —— 从某一句开始往后连续读一页（约 40 句），可接着往后翻。用在已经从 search_threads/recall 定位到大概位置、想把那一段读完整、顺着时间线看演变的时候。id 来自 list_threads / search_threads 的结果。',
  },
  search_threads: {
    run: (args, deps) => searchThreadsTool(args, deps),
    desc: 'search_threads({"query":"关键词"}) —— 按关键词翻你和对方过去聊过的原话，能翻到具体说过什么。',
  },
  search_bilibili: {
    run: (args) => searchBilibili(args),
    desc: 'search_bilibili({"query":"关键词"}) —— 在 B 站搜视频，返回标题、UP、播放量、BV 号。想逛 B 站、看视频内容就用这个（不要用 search_web 搜 B 站，也打不开网页）。',
  },
  open_bilibili: {
    run: (args) => openBilibiliVideo(args),
    desc: 'open_bilibili({"url":"https://www.bilibili.com/video/BV..."}) —— 打开一个 B 站视频，读它的简介、数据、热门评论、弹幕。想了解某个视频/看观众聊什么就用这个，别用 fetch_page（打不开）。',
  },
}

export const TOOL_NAMES = Object.keys(TOOLS)
