/**
 * 探索用的只读工具。
 * 白名单死写在 TOOLS 里，参数严格校验。任何工具都不写用户数据、不发消息、不花钱。
 *
 * 每个工具签名：async (args, deps) => { text, meta? }
 *   text  —— 回灌给模型的结果摘要（已截断）
 *   meta  —— 给日志/前端展示用的结构化信息（可选）
 */
import { readFileSync, readdirSync } from 'node:fs'

const MAX_WEB_RESULTS = 8
const MAX_PAGE_CHARS = 6000
const MAX_MEMORY_HITS = 5

const truncate = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n) + '…' : t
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
  // 1) 语义标签优先
  for (const re of [
    /<article[^>]*>([\s\S]*?)<\/article>/i,
    /<main[^>]*>([\s\S]*?)<\/main>/i,
    /<div[^>]+(?:id|class)="[^"]*(?:content|article|post|main|entry)[^"]*"[^>]*>([\s\S]*?)<\/div>/i,
  ]) {
    const m = s.match(re)
    if (m) {
      const t = stripTags(m[1]).replace(/\s+/g, ' ').trim()
      // 太短说明抓错了容器（比如只是个空壳），继续找下一个
      if (t.length > 200) return t
    }
  }
  // 2) 按段落聚合：取所有 <p> 里最长的连续文本，能有效跳过导航
  const paras = [...s.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)]
    .map((m) => stripTags(m[1]).replace(/\s+/g, ' ').trim())
    .filter((t) => t.length > 30)
  if (paras.length) {
    const joined = paras.join('\n')
    if (joined.length > 200) return joined
  }
  // 3) 按「文本密度」挑最像正文的 div：正文块通常文字多、标签少。
  //    很多老站点（如国标品网）没有 <p>，正文全塞在一个大 div 里。
  let best = { score: 0, text: '' }
  for (const m of s.matchAll(/<div[^>]*>([\s\S]{400,}?)<\/div>/gi)) {
    const inner = m[1]
    const text = stripTags(inner).replace(/\s+/g, ' ').trim()
    if (text.length < 300) continue
    const tagCount = (inner.match(/<[^>]+>/g) || []).length || 1
    // 文字/标签比越高越像正文；再用长度做轻微加权
    const score = (text.length / tagCount) * Math.log10(text.length)
    if (score > best.score) best = { score, text }
  }
  if (best.text) return best.text
  // 4) 兜底：全文
  return stripTags(s).replace(/\s+/g, ' ').trim()
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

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
            const link = isSoRedirect(it.url) ? '（来源链接不可直接打开，以下面的摘要为准）' : it.url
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
    const text = truncate(extractMainText(html), MAX_PAGE_CHARS)
    // 空壳页：内容太少，几乎肯定是靠 JS 动态渲染，静态抓取拿不到正文。
    // 明确告诉模型，别拿导航当内容、也别在这上面反复纠缠。
    if (html.length < 2000 || text.length < 200) {
      return {
        text: '（这页正文是脚本动态加载的，抓不到内容。换个能直接看正文的页面，比如搜到的科普文章或百科。）',
        meta: { url: raw, chars: text.length, shell: true },
      }
    }
    return { text, meta: { url: raw, chars: text.length } }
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
    for (const e of (mem.episodes || [])) {
      const hay = `${e.theme || ''} ${e.content || ''} ${(e.keywords || []).join(' ')}`
      if (terms.some((t) => hay.includes(t))) {
        hits.push({ kind: '事件卡', text: truncate(`${e.theme || ''}：${e.content || ''}`, 200), ts: e.ts || '' })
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
    const list = deps.listThreads().slice(0, 30)
    if (!list.length) return { text: '还没有别的对话。' }
    // 必须把真实 id 也吐出来，否则模型只能瞎猜 id，read_thread 必然失败。
    const text = list
      .map((t, n) => `${n + 1}. ${t.title}（${t.count} 条，${String(t.updatedAt || '').slice(0, 10)}）\n   id: ${t.threadId}`)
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

// 工具白名单。模型只能调这里列出的名字。
export const TOOLS = {
  search_web: {
    run: (args) => searchWeb(args),
    desc: 'search_web({"query":"关键词"}) —— 搜网页，返回标题、摘要、链接。',
  },
  fetch_page: {
    run: (args) => fetchPage(args),
    desc: 'fetch_page({"url":"https://..."}) —— 打开一个网页读正文（限 3000 字）。',
  },
  search_memory: {
    run: (args, deps) => searchMemory(args, deps),
    desc: 'search_memory({"query":"关键词"}) —— 在自己记住的事里找。',
  },
  list_threads: {
    run: (args, deps) => listThreadsTool(args, deps),
    desc: 'list_threads({}) —— 列出所有对话的标题，挑一个细看。',
  },
  read_thread: {
    run: (args, deps) => readThreadTool(args, deps),
    desc: 'read_thread({"id":"对话id"}) —— 读某个对话最近 40 条。id 必须先用 list_threads 拿到，不许自己编。',
  },
}

export const TOOL_NAMES = Object.keys(TOOLS)
