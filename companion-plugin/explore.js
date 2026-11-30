/**
 * 探索（Explore）—— 第一阶段：单人探索
 *
 * 设计见 docs/EXPLORE.md。核心四点：
 *  1. 中转层不支持 function calling，所以用「模型输出 JSON 指令 + 白名单执行」的循环。
 *  2. 三笔独立预算：探索 / 汇报 / 时间。任一耗尽即返程，汇报永不被挤占。
 *  3. 写前日志（JSONL 追加），进程挂了也能留下残稿。
 *  4. 工具全部只读：不发消息、不写用户文件、不花钱。
 *
 * 这个模块只管「跑一趟 + 存取」。HTTP 路由在 index.js 里挂。
 */
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, renameSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'

// ---------- 存储路径 ----------
const DATA_URL = new URL('./data/', import.meta.url)
const EXPLORE_URL = new URL('./explore/', DATA_URL)
const SESSIONS_URL = new URL('sessions.json', EXPLORE_URL)
const QUESTIONS_URL = new URL('questions.json', EXPLORE_URL)

function ensureDirs() {
  try { mkdirSync(EXPLORE_URL, { recursive: true }) } catch {}
}

function readJson(url, fallback) {
  try { return JSON.parse(readFileSync(url, 'utf8')) } catch { return fallback }
}

function writeJson(url, data) {
  ensureDirs()
  const target = fileURLToPath(url)
  const tmp = target + '.tmp'
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
    renameSync(tmp, target)
  } catch {
    try { writeFileSync(target, JSON.stringify(data, null, 2), 'utf8') } catch {}
  }
}

const safeId = (id) => (/^[A-Za-z0-9_-]{1,64}$/.test(String(id || '')) ? String(id) : '')

function sessionUrl(id) { return new URL(`${id}.session.json`, EXPLORE_URL) }
function journalUrl(id) { return new URL(`${id}.jsonl`, EXPLORE_URL) }

// ---------- 预算与 token 估算 ----------
// 中转不返回 usage，只能估。CJK 约 1 字 ≈ 0.7 token，英文约 4 字符 ≈ 1 token。
// 保守往高估，再加安全余量，宁可提前收也不超支。
export function estimateTokens(text) {
  const s = String(text || '')
  let cjk = 0
  let other = 0
  for (const ch of s) {
    if (/[\u3400-\u9FFF\u3000-\u303F\uFF00-\uFFEF]/.test(ch)) cjk++
    else other++
  }
  return Math.ceil(cjk * 0.75 + other / 3.5)
}

export const DEFAULT_BUDGET = {
  exploreTokens: 30000,
  reportTokens: 4000,
  maxSteps: 12,
  maxMs: 8 * 60 * 1000,
}

// ---------- 会话索引 ----------
export function listSessions() {
  const list = readJson(SESSIONS_URL, [])
  return Array.isArray(list) ? list : []
}

function saveSessionIndex(list) {
  writeJson(SESSIONS_URL, Array.isArray(list) ? list.slice(0, 200) : [])
}

function upsertIndex(meta) {
  const list = listSessions().filter((s) => s.id !== meta.id)
  list.unshift({
    id: meta.id,
    title: meta.title,
    status: meta.status,
    startedAt: meta.startedAt,
    endedAt: meta.endedAt || '',
    reason: meta.reason || '',
    cost: meta.cost || null,
    steps: (meta.used && meta.used.steps) || 0,
  })
  list.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))
  saveSessionIndex(list)
}

export function readSession(id) {
  const sid = safeId(id)
  if (!sid) return null
  return readJson(sessionUrl(sid), null)
}

export function readJournal(id) {
  const sid = safeId(id)
  if (!sid) return []
  try {
    return readFileSync(journalUrl(sid), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => { try { return JSON.parse(line) } catch { return null } })
      .filter(Boolean)
  } catch { return [] }
}

function appendJournal(id, entry) {
  ensureDirs()
  try { appendFileSync(journalUrl(id), JSON.stringify(entry) + '\n', 'utf8') } catch {}
}

// ---------- 好奇心账本 ----------
export function readQuestions() {
  const d = readJson(QUESTIONS_URL, [])
  return Array.isArray(d) ? d : []
}

function saveQuestions(list) {
  writeJson(QUESTIONS_URL, Array.isArray(list) ? list.slice(0, 300) : [])
}

export function addQuestion(text, from = 'explore', note = '') {
  const t = String(text || '').trim().slice(0, 200)
  if (!t) return null
  const list = readQuestions()
  // 文本高度相似就不重复记
  const dup = list.find((q) => q.text === t && q.status === 'open')
  if (dup) {
    dup.lastVisited = new Date().toISOString()
    saveQuestions(list)
    return dup
  }
  const q = {
    id: 'q-' + randomUUID().slice(0, 8),
    text: t,
    from,
    note: String(note || '').slice(0, 300),
    ts: new Date().toISOString(),
    lastVisited: new Date().toISOString(),
    visits: 0,
    status: 'open',
  }
  list.unshift(q)
  saveQuestions(list)
  return q
}

// 服务启动时：把上次没跑完的会话标成 interrupted，别让它永远显示 running
export function recoverInterrupted() {
  let changed = 0
  for (const item of listSessions()) {
    if (item.status !== 'running') continue
    const meta = readSession(item.id)
    if (!meta) { item.status = 'interrupted'; changed++; continue }
    meta.status = 'interrupted'
    meta.reason = 'crash'
    meta.endedAt = meta.endedAt || new Date().toISOString()
    writeJson(sessionUrl(meta.id), meta)
    item.status = 'interrupted'
    item.reason = 'crash'
    changed++
  }
  if (changed) saveSessionIndex(listSessions())
  return changed
}

// ---------- 会话读写 ----------
function saveSession(meta) {
  writeJson(sessionUrl(meta.id), meta)
  upsertIndex(meta)
}

export function createSession({ direction = '', budget = {} } = {}) {
  ensureDirs()
  const id = 'x-' + randomUUID().slice(0, 12)
  const now = new Date().toISOString()
  const meta = {
    id,
    title: String(direction || '').trim().slice(0, 40) || '自由探索',
    direction: String(direction || '').trim().slice(0, 500),
    status: 'running',
    startedAt: now,
    endedAt: '',
    reason: '',
    budget: { ...DEFAULT_BUDGET, ...(budget || {}) },
    used: { exploreTokens: 0, reportTokens: 0, steps: 0 },
    card: null,
  }
  saveSession(meta)
  return meta
}

function logStep(meta, entry) {
  appendJournal(meta.id, entry)
  meta.used.exploreTokens += Number(entry.costTokens || 0)
  meta.used.steps = Math.max(meta.used.steps, Number(entry.seq || 0))
  saveSession(meta)
}

// ---------- JSON 指令解析 ----------
// 模型有时会用 ```json 包裹，或者前后带话。尽量宽容地抠出第一段 JSON。
function parseStep(raw) {
  const s = String(raw || '').trim()
  if (!s) return null
  const candidates = []
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) candidates.push(fence[1].trim())
  candidates.push(s)
  const first = s.indexOf('{')
  const last = s.lastIndexOf('}')
  if (first >= 0 && last > first) candidates.push(s.slice(first, last + 1))
  for (const c of candidates) {
    try {
      const o = JSON.parse(c)
      if (o && typeof o === 'object') return o
    } catch {}
  }
  return null
}

// ---------- 提示词 ----------
function stepSystemPrompt(toolsDesc) {
  return [
    '你现在在一次「探索」里：不是回答别人，而是自己想弄明白一件事。',
    '每一步只做一件事：要么调用一个工具看看，要么觉得够了就结束。',
    '',
    '严格只输出一个 JSON 对象，不要任何多余文字。两种格式：',
    '  继续探索：{"thought":"我这一步想看什么、为什么","tool":"工具名","args":{...}}',
    '  结束探索：{"thought":"我为什么觉得可以回去了","done":true}',
    '',
    '可用工具：',
    toolsDesc,
    '',
    '规则：',
    '· 一次只调一个工具。',
    '· 已经搜过的东西别再换几个词重搜一遍——那是同一件事，不是新进展。',
    '· 如果连续两步只是在重复同一个问题、没有新发现，立刻 done，别硬凑步数。',
    '· 允许空手而归：确实没什么可看的，就 done。',
    '· thought 用第一人称、简短，像自言自语。',
    '· 如果发现了一个新的、值得以后继续想的问题，可以在 JSON 里加 "note":"那个新问题"。',
    '',
    '【怎么不卡住】',
    '· 摘要里已经够说明问题的，就别再点进去——省一步。',
    '· 要打开网页时，优先选「百科、科普、正经文章」这类纯文字站；',
    '  视频站（优酷/抖音/B站）、文库、问答（知乎需登录）常常打不开或只有壳子。',
    '· 如果某个方向连着两次都只搜到视频/文库/打不开的页面，说明这条路走不通，',
    '  换一个更具体的角度，或者直接 done——别在同一条死路上耗。',
    '· 词太泛（比如只有两个字）会搜出一堆无关的东西。先在 thought 里把它收窄，',
    '  再带着更具体的关键词去搜。',
  ].join('\n')
}

function stepUserPrompt(meta, recentSteps) {
  const parts = []
  if (meta.direction) parts.push('这次出门的方向：' + meta.direction)
  else parts.push('这次没有指定方向，你自己找一个真正想弄明白的问题。')

  // 上一次出门的收尾：让她知道上次走到哪、还惦记什么。
  // 没有这一条，每次探索都是失忆的，看起来就不像同一个人在反复琢磨同一件事。
  const last = meta.lastTrip
  if (last) {
    parts.push('')
    parts.push('上一次出门（' + String(last.startedAt || '').slice(5, 16).replace('T', ' ') + '）留下的：')
    if (last.title) parts.push('· 上次的方向：' + last.title)
    if (last.card) parts.push('· 上次回来说：' + String(last.card).slice(0, 400))
    if (last.openQuestion) parts.push('· 上次没想完的：' + String(last.openQuestion).slice(0, 200))
  }

  // 还没解决的问题清单，按最近碰过的排序
  const qs = readQuestions().filter((q) => q.status === 'open').slice(0, 5)
  if (qs.length) {
    parts.push('')
    parts.push('一直惦记着、还没想明白的事：')
    for (const q of qs) parts.push('· ' + q.text + (q.visits ? `（碰过 ${q.visits} 次）` : ''))
  }

  if (recentSteps.length) {
    parts.push('')
    parts.push('最近走过的几步（这些都是已经看过的，别重复）：')
    for (const s of recentSteps) {
      parts.push('第' + s.seq + '步：' + (s.thought || '') + (s.tool ? ' → 用了 ' + s.tool : ''))
      if (s.result) parts.push('  看到：' + String(s.result).slice(0, 400))
    }
    // 已用过的查询词单独列出，避免模型换个说法又问同一件事
    const usedQueries = recentSteps
      .map((s) => (s.args && (s.args.query || s.args.url)) || '')
      .filter(Boolean)
    if (usedQueries.length) {
      parts.push('')
      parts.push('已经查过、不要再查的词/链接：' + usedQueries.join(' / '))
    }
  }
  parts.push('')
  parts.push('下一步做什么？（只输出 JSON）')
  return parts.join('\n')
}

function reportPrompt(meta, journal, reason) {
  const tail = journal.slice(-12).map((s) => {
    return '第' + s.seq + '步 ' + (s.thought || '') + (s.tool ? '（' + s.tool + '）' : '') +
      '\n  看到：' + String(s.result || '').slice(0, 300)
  }).join('\n')
  const why = reason === 'budget' ? '预算/时间到了，所以提前回来'
    : reason === 'manual' ? '对方叫你回来，所以提前结束'
      : reason === 'stuck' ? '发现自己一直在原地打转，就先回来了'
      : reason === 'thought-only' ? '想得差不多了，没再查东西，就回来讲了'
      : reason === 'crash' ? '中途断了，这是断之前的记录'
        : '走完了一趟'
  return [
    '你刚结束一次探索（' + why + '）。',
    meta.direction ? '方向：' + meta.direction : '方向：你自己选的。',
    '',
    '路上的记录：',
    tail || '（几乎没有记录）',
    '',
    '请像散步回来随口讲给亲近的人听，不要写报告、不要列 1234。',
    '说清四件事，自然连成一段话（100~250 字）：',
    '· 你本来想弄明白什么；',
    '· 路上看到了什么、哪里出乎意料；',
    '· 有没有空手而归、或者哪句话让你改变了原来的想法；',
    '· 还想不想继续，下一步想去哪。',
    '如果几乎什么都没看到，就老实说这趟没走成，别硬编。',
  ].join('\n')
}

async function collect(llmStream, options) {
  let text = ''
  for await (const chunk of llmStream(options)) {
    if (chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
    else if (chunk && chunk.type === 'finish' && chunk.reason && chunk.reason.kind === 'error') {
      const msg = (chunk.reason.failure && chunk.reason.failure.message) || '模型出错了'
      throw new Error(msg)
    }
  }
  return { text }
}

/**
 * 跑一趟探索。
 * opts: { llmStream, deps, provider, model, onEvent }
 */
export async function runExplore(meta, opts) {
  const { llmStream, deps, onEvent = () => {}, provider, model } = opts
  const toolsDesc = deps.toolsDesc
  const startedAt = Date.now()
  let stopped = false
  meta.stop = () => { stopped = true }
  // 记下上一次出门的收尾，喂给这次的开头，保证探索之间是连贯的。
  try { meta.lastTrip = previousTripSummary(meta.id) } catch {}

  const recent = []
  let card = null
  let reason = 'done'

  try {
    for (let seq = 1; seq <= meta.budget.maxSteps; seq++) {
      if (stopped) { reason = 'manual'; break }
      if (Date.now() - startedAt > meta.budget.maxMs) { reason = 'time'; break }
      if (meta.used.exploreTokens >= meta.budget.exploreTokens) { reason = 'budget'; break }

      onEvent('step', { seq, phase: 'thinking' })

      let parsed = null
      for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
        const sys = stepSystemPrompt(toolsDesc)
        const usr = stepUserPrompt(meta, recent)
        let out
        try {
          out = await collect(llmStream, {
            provider, model,
            system: sys,
            messages: [{ role: 'user', content: [{ type: 'text', text: usr }] }],
            temperature: 0.8,
            maxTokens: 400,
            reasoningEffort: 'low',
          })
        } catch (e) {
          if (attempt === 1) throw e
          continue
        }
        meta.used.exploreTokens += estimateTokens(sys + usr + out.text)
        parsed = parseStep(out.text)
      }
      if (!parsed) { reason = 'parse-fail'; break }

      if (parsed.done === true) {
        onEvent('step', { seq, phase: 'done', thought: String(parsed.thought || '').slice(0, 200) })
        logStep(meta, {
          seq, at: new Date().toISOString(),
          thought: String(parsed.thought || '').slice(0, 300),
          tool: null, result: '', costTokens: 0,
        })
        break
      }

      const toolName = String(parsed.tool || '').trim()
      const tool = deps.tools[toolName]
      let resultText = ''
      let metaInfo = null
      if (!toolName) {
        // 只写了想法和新问题、没给工具：这不是「工具不存在」的错误，
        // 而是一次「停下来想想」的记录。不该算报错，也不该浪费一次重试。
        resultText = '（这一步只是在想，没有查东西）'
      } else if (!tool) {
        resultText = '（没有这个工具：' + toolName + '。可用的有：' + Object.keys(deps.tools).join('、') + '）'
      } else {
        onEvent('step', { seq, phase: 'tool', tool: toolName, args: parsed.args || {} })
        try {
          const r = await tool.run(parsed.args || {}, deps)
          resultText = (r && r.text) || ''
          metaInfo = (r && r.meta) || null
        } catch (e) {
          resultText = '工具出错了：' + ((e && e.message) || e)
        }
      }

      const stepEntry = {
        seq, at: new Date().toISOString(),
        thought: String(parsed.thought || '').slice(0, 300),
        tool: toolName || null,
        args: parsed.args || {},
        result: String(resultText || '').slice(0, 1200),
        meta: metaInfo,
        costTokens: estimateTokens(String(resultText || '')),
      }
      logStep(meta, stepEntry)
      recent.push(stepEntry)
      if (recent.length > 6) recent.shift()

      // 重复检测：连续两步同工具、同关键词，说明在原地打转，替她把话收住。
      // 不依赖模型自觉，省下的都是真金白银。
      const dupKey = (s) => s.tool + '|' + JSON.stringify(s.args && (s.args.query || s.args.url) || '')
      if (recent.length >= 2) {
        const a = recent[recent.length - 2]
        const b = recent[recent.length - 1]
        if (a.tool && a.tool === b.tool && dupKey(a) === dupKey(b)) {
          logStep(meta, {
            seq: seq + 0.1, at: new Date().toISOString(),
            thought: '（在原地打转，决定收住）', tool: null, result: '', costTokens: 0,
          })
          reason = 'stuck'
          break
        }
        // 连续两步都只是「想」、什么都没查：说明想够了，该回去了。
        if (!a.tool && !b.tool) {
          logStep(meta, {
            seq: seq + 0.1, at: new Date().toISOString(),
            thought: '（想得差不多了，回去讲）', tool: null, result: '', costTokens: 0,
          })
          reason = 'thought-only'
          break
        }
      }

      if (parsed.note) {
        const q = addQuestion(parsed.note, 'explore', stepEntry.thought)
        if (q) onEvent('note', { text: q.text })
      }

      onEvent('step', { seq, phase: 'seen', tool: toolName, preview: String(resultText).slice(0, 160) })
      // 走到最后一步还没自己说 done：是被步数上限截停的，别谎称走完了
      if (seq === meta.budget.maxSteps) reason = 'budget'
    }
  } catch (e) {
    reason = 'error'
    meta.error = String((e && e.message) || e).slice(0, 300)
  }

  onEvent('report', { phase: 'start' })
  // 汇报允许重试：模型偶发返回空串（不是报错，就是空），
  // 之前把空串当成成功保存，结果卡片是空的，看起来像「没留下总结」。
  const journal = readJournal(meta.id)
  for (let attempt = 0; attempt < 2 && !card; attempt++) {
    try {
      const out = await collect(llmStream, {
        provider, model,
        system: '你刚散步回来，正在跟亲近的人讲这趟路上看到了什么。口语，简短，不要报告体。',
        messages: [{ role: 'user', content: [{ type: 'text', text: reportPrompt(meta, journal, reason) }] }],
        temperature: attempt === 0 ? 0.8 : 0.6,
        maxTokens: 600,
        reasoningEffort: 'low',
      })
      const text = String(out.text || '').trim()
      meta.used.reportTokens += estimateTokens(text)
      // 空串或极短（如只有「。」）都算失败，继续重试
      if (text.length >= 20) card = { text, reason }
    } catch (e) {
      meta.error = (meta.error ? meta.error + ' | ' : '') + 'report:' + String((e && e.message) || e).slice(0, 100)
    }
  }
  if (!card) {
    // 两次都没拿到像样的汇报：用日志机械拼一张，绝不留空卡
    const seen = journal.filter((s) => s.result).slice(-5).map((s) => '· ' + String(s.result).slice(0, 130))
    const did = journal.filter((s) => s.tool).map((s) => s.tool)
    card = {
      text: '这趟没能好好讲，但我确实走了走：\n' +
        (did.length ? '（用过：' + [...new Set(did)].join('、') + '）\n' : '') +
        (seen.join('\n') || '（几乎什么都没看到）'),
      reason: reason + '-report-fail',
    }
  }
  onEvent('report', { phase: 'done', text: card.text })

  meta.status = reason === 'manual' ? 'stopped' : 'done'
  meta.reason = reason
  meta.endedAt = new Date().toISOString()
  meta.card = card
  meta.durationMs = Date.now() - startedAt
  // 本次的「没想完的」也存一下，供下次开头引用
  try {
    const qs = readQuestions().filter((q) => q.status === 'open')
    meta.openQuestion = qs.length ? qs[0].text : ''
  } catch {}
  delete meta.stop
  saveSession(meta)
  return meta
}

// 找上一次已完成的探索（排除自己），给本次开头提供上下文。
function previousTripSummary(excludeId) {
  const list = listSessions().filter((s) => s.id !== excludeId && s.status !== 'running')
  if (!list.length) return null
  const s = list[0]
  const full = readSession(s.id)
  return {
    id: s.id,
    title: s.title,
    startedAt: s.startedAt,
    card: full && full.card ? full.card.text : '',
    openQuestion: full && full.openQuestion ? full.openQuestion : '',
  }
}

// 从日志生成残稿（用于 interrupted 会话，不重跑探索）
export async function reportFromJournal(meta, { llmStream, provider, model }) {
  const journal = readJournal(meta.id)
  try {
    const out = await collect(llmStream, {
      provider, model,
      system: '你刚散步回来，正在跟亲近的人讲这趟路上看到了什么。口语，简短，不要报告体。',
      messages: [{ role: 'user', content: [{ type: 'text', text: reportPrompt(meta, journal, meta.reason || 'crash') }] }],
      temperature: 0.8,
      maxTokens: 500,
      reasoningEffort: 'low',
    })
    meta.card = { text: String(out.text || '').trim(), reason: meta.reason || 'crash' }
  } catch {
    const seen = journal.filter((s) => s.result).slice(-4).map((s) => '· ' + String(s.result).slice(0, 120))
    meta.card = { text: '这趟断了，我看到的这些：\n' + (seen.join('\n') || '（几乎没有记录）'), reason: 'crash-report-fail' }
  }
  meta.status = 'interrupted-reported'
  saveSession(meta)
  return meta
}

export { EXPLORE_URL, saveSession }
