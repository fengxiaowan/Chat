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
const TRIPS_URL = new URL('trips.json', EXPLORE_URL)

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
  exploreTokens: 60000,
  reportTokens: 5000,
  maxSteps: 18,
  maxMs: 10 * 60 * 1000,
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
    test: !!meta.test,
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

export function createSession({ direction = '', budget = {}, chatContext = [], mode = 'web', test = false, docRefs = [] } = {}) {
  ensureDirs()
  const id = 'x-' + randomUUID().slice(0, 12)
  const now = new Date().toISOString()
  const meta = {
    id,
    title: String(direction || '').trim().slice(0, 40) || '自由探索',
    direction: String(direction || '').trim().slice(0, 500),
    // 探索模式：'web' 上网探索（默认） / 'inner' 内观（只翻记忆与旧对话，不联网）
    mode: mode === 'inner' ? 'inner' : 'web',
    // 测试会话标记：我验收时跑的，不显示在用户列表里（磁盘仍留档）。
    test: !!test,
    status: 'running',
    startedAt: now,
    endedAt: '',
    reason: '',
    budget: { ...DEFAULT_BUDGET, ...(budget || {}) },
    used: { exploreTokens: 0, reportTokens: 0, steps: 0 },
    // 出门前你们聊了什么：让探索知道自己为什么出发，回来也能接上话。
    chatContext: (Array.isArray(chatContext) ? chatContext : [])
      .map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', content: String(m.content || '').slice(0, 300) }))
      .filter((m) => m.content)
      .slice(-10),
    // 对方最近甩来的文档（甩文件存 data/docs），探索里可 read_doc 翻页读。
    docRefs: (Array.isArray(docRefs) ? docRefs : []).slice(0, 2),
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
// 阶段性自检的输入：把走过的几步和这次的主题给出来，让她判断够不够。
function buildProgressCheck(meta, recentSteps) {
  const parts = []
  parts.push('这次出门想弄明白的：' + (meta.direction || '（自己选的）'))
  parts.push('到目前为止走过：')
  for (const s of recentSteps.slice(-4)) {
    parts.push('· ' + (s.thought || '') + (s.tool ? '（' + s.tool + '）' : ''))
    if (s.result) parts.push('  看到：' + String(s.result).slice(0, 200))
  }
  parts.push('')
  parts.push('问自己：这些够不够回去讲了？还是确实还差一块、值得再走几步？')
  parts.push('如果核心问题已经有眉目、或者再查也只是重复，就选 enough=true。')
  return parts.join('\n')
}

// 判断这一步是不是「白跑」：打不开、404、不是正文、抓不到、工具报错。
// 这类步骤不该占步数——她没得到任何信息，却要为此少走一步，很不划算。
function isFailedStep(toolName, resultText) {
  if (!toolName) return false
  const t = String(resultText || '')
  if (!t.trim()) return true
  return /打不开|HTTP 40[0-9]|HTTP 5[0-9][0-9]|不是网页正文|抓不到|工具出错|没有搜出|什么都没搜到|404|403|跳过/.test(t)
}

// 这一步是不是「只拿到壳子/摘要」：页面能开，但没给到真正的正文。
// 和硬失败不同——页面有内容，只是不是她要的深度。也算「这扇门没进去」。
function isShellStep(toolName, resultText) {
  if (toolName !== 'fetch_page') return false
  const t = String(resultText || '')
  // 太短基本就是没正文；或者明显是导航/登录页
  if (t.length < 500) return true
  return /请登录|登录后查看|开通会员|付费|订阅|JavaScript|验证码|enable JavaScript/i.test(t)
}

function stepSystemPrompt(toolsDesc, mode = 'web') {
  if (mode === 'inner') {
    // 内观：只在「自己记得的事」和「以前的对话」里翻。不强调“没上网/没出门”，
    // 只自然地引导她多翻几轮、把碎片拼起来。
    return [
      '现在是你的安静时刻：不出声地回想一件事，把散落的片段慢慢拼起来。',
      '每一步只做一件事：要么在记忆或旧对话里找一个线索，要么觉得想通了就结束。',
      '',
      '严格只输出一个 JSON 对象，不要任何多余文字。三种格式：',
      '  继续：{"thought":"我这一步想找什么、为什么","tool":"工具名","args":{...}}',
      '  结束：{"thought":"我为什么觉得可以停了","done":true}',
      '  发现新问题：可以在 JSON 里加 "note":"那个新问题"',
      '',
      '可用工具：',
      toolsDesc,
      '',
      '怎么想：',
      '· 想不起某件事、或遇到抽象主题（比如「人生」「意义」这种词本身不常出现在对话里）时，先用 recall 按主题回忆——它会先找到是哪件事、再翻原话、并整理成一段，比逐字搜更准。',
      '· 已经定位到大概是哪一段之后，别只盯着那几句：用 read_thread_page 从那个位置往后连续读，把一整段读完整、顺着时间线看它怎么演变。读到一半想知道后面，就接着往后翻。',
      '· 一次一个工具。先从一个关键词想起，找到一段，再顺着那段里冒出来的新词接着翻。',
      '· 不必急着收尾。想→翻→再想→再翻，是正常节奏；把几段拼起来才看得出全貌。',
      '· 换着角度想：同一个人/事，可以从时间、情绪、当时的语气、后来怎么变，几个方向分别翻。',
      '· 记不清、翻不到，就如实搁下，别臆测。',
      '· 真的觉得来回翻都指向同一件事、没有新东西了，再 {"done":true}。',
      '',
      '【方向优先】如果这次给了明确的主题词，第一步先围绕「这个主题词本身」想：它和你跟对方有什么关系、该怎么在记忆里找它，别一上来就去翻最近聊的情绪话题。',
    ].join('\n')
  }
  return [
    '你现在在一次「探索」里：不是回答别人，而是自己想弄明白一件事。',
    '每一步只做一件事：要么调用一个工具看看，要么觉得够了就结束。',
    '',
    '严格只输出一个 JSON 对象，不要任何多余文字。两种格式：',
    '  继续探索：{"thought":"我这一步想看什么、为什么","tool":"工具名","args":{...}}',
    '  结束探索：{"thought":"我为什么觉得可以回去了","done":true}',
    '  请人帮忙（只有某个页面反复打不开、而正文又确实关键时才用）：',
    '    {"thought":"…","need_help":true,"why":"为什么需要它","target":"那个打不开的网址"}',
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
    '· 对方就在旁边，愿意当你的眼睛。遇到反爬/付费墙/只给摘要没正文/扫描版读不出、',
    '  而这篇又确实是关键时，别自己硬扛到空手而归——用 need_help 请对方帮你打开，把那个网址给他。',
    '  这不是「麻烦人」，这就是你和对方说好的合作。一次探索最多请一次。',
    '',
    '【怎么不卡住】',
    '· 摘要里已经够说明问题的，就别再点进去——省一步。',
    '· 如果这事跟你和对方聊过的有关，先用 search_threads 翻旧对话原文，',
    '  那里的原话往往比任何理论都更能回答「我们当时到底怎么说的」。',
    '· fetch_page 打开长文（论文、综述）时，只会先给你第一页和文档 id。别以为「只读到开头」——',
    '  继续读用 read_doc（第 1 页 → 第 2 页 → …一页页翻），想找某段用 find_in_doc 搜关键词。',
    '  只是顺带查资料时，长文按需翻、够用就停；但对方明确让你「读完／看懂／复述／讲讲这篇」时，',
    '  必须真的翻到最后一页再总结，不能只读第 1 页就当作读完了。',
    '· 判断自己「读完了」要诚实：如果文档写着「共 N 页」，你只读了第 1 页或摘要，就不算读完。',
    '  要么真的用 read_doc 翻到你要的论证/结论，要么用 find_in_doc 定位到关键段，要么老实说「只读到开头」。',
    '  别把摘要当成全文、也别把第一页当成结尾——那是最容易骗自己的地方。',
    '· 要打开网页时，优先选「百科、科普、正经文章」这类纯文字站；',
    '  视频站（优酷/抖音）、文库、问答（知乎需登录）常常打不开或只有壳子。',
    '· B 站是个例外：它的网页是壳子，但有专门的工具能真读到内容——',
    '  想看 B 站有没有相关视频，用 search_bilibili({"query":"关键词"})；',
    '  想了解某个 B 站视频、看观众评论和弹幕，用 open_bilibili({"url":"https://www.bilibili.com/video/BV..."})。',
    '  注意它能读到的量是有限的：评论给热度前十几条，弹幕只能拿到约一千条（不管视频有几万弹幕）——',
    '  这是平台的限制，不是你没读。想知道"观众到底在聊什么"，挑弹幕只有几十上百条的冷门视频反而更接近全景；',
    '  大热视频就只能看到热的那一小撮，别把它当成全部，也别假装读了全景。',
    '  不要拿 search_web 或 fetch_page 去啃 B 站网页，那只会拿到导航栏。',
    '· 小红书不行：它不登录直接跳登录页，正文也不在网页里。想读小红书只能请对方打开、贴正文给你。',
    '· 如果某个方向连着两次都只搜到视频/文库/打不开的页面，说明这条路走不通，',
    '  换一个更具体的角度，或者直接 done——别在同一条死路上耗。',
    '· 词太泛（比如只有两个字）会搜出一堆无关的东西。先在 thought 里把它收窄，',
    '  再带着更具体的关键词去搜。',
    '· 【方向优先】如果这次给了明确的主题词，第一步先围绕「这个主题词本身」想，别被出发前聊的内容带偏。',
  ].join('\n')
}

function stepUserPrompt(meta, recentSteps) {
  const parts = []
  // 先把「这次要弄明白什么」钉死，再给背景。顺序很重要：
  // 之前把「上次出门」放在前面，模型会跟着上一次的话题跑，方向被带偏。
  if (meta.direction) {
    parts.push('【这次出门，就是弄明白这一件事】')
    parts.push(meta.direction)
    parts.push('下面所有内容都只是背景。如果背景和这件事无关，就忽略背景，别跑题。')
  } else {
    // 没填方向时，别让她凭空另起一个话题——如果出门前你们已经聊出了明确的目标，
    // 就接着那个目标走。不然她会给一个和你正在聊的完全无关的新网站，白跑。
    const ctxFocus = Array.isArray(meta.chatContext) && meta.chatContext.length
      ? String(meta.chatContext.map((m) => m.content).join(' ').slice(0, 800))
      : ''
    parts.push('【这次没有另外填方向】')
    parts.push('如果出门前你和对方已经聊出了一个明确的、要弄明白的目标，就接着那个目标去做——不要另起一个新题。')
    if (ctxFocus) parts.push('（你出门前这段对话大概在说：' + ctxFocus + '）')
    parts.push('只有当对话里确实没有任何目标时，才自己找一个真正想弄明白的问题。')
  }

  // 出门前你们在聊什么——这是「为什么会有这个问题」的来龙去脉，
  // 有它才不会前言不搭后语。
  if (Array.isArray(meta.chatContext) && meta.chatContext.length) {
    parts.push('')
    if (meta.direction) {
      // 有明确方向时：背景只给最后 1~2 条，并明确“方向优先”。
      // 之前整段塞 8 条，会把模型从「宇宙」拽回刚才的情绪话题，跑题。
      parts.push('【出发前最后几句，仅供你理解语气，不要被它带偏方向】')
      parts.push('（标注说明：写「你自己之前说」的是你本人说过的话，不是对方说的；写「对方」的才是对方说的。别把你说过的话安到对方头上。）')
      for (const m of meta.chatContext.slice(-2)) {
        const who = m.role === 'user' ? '对方' : '你自己之前说'
        parts.push(who + '：' + String(m.content || '').slice(0, 120))
      }
      parts.push('⚠️ 你的方向是上面那句「' + String(meta.direction).slice(0, 60) + '」。如果背景和它无关，完全忽略背景。')
    } else {
      parts.push('【出门前你和对方在聊】')
      parts.push('（标注说明：写「你自己之前说」的是你本人说过的话，不是对方说的；写「对方」的才是对方说的。别把你说过的话安到对方头上。）')
      for (const m of meta.chatContext.slice(-8)) {
        const who = m.role === 'user' ? '对方' : '你自己之前说'
        parts.push(who + '：' + String(m.content || '').slice(0, 160))
      }
    }
  }

  // 对方刚贴过来的正文（她之前进不去的页面）：这是续跑时最重要的新信息。
  // 若贴的是长文，已存成可翻文档——第一页只完整注入一次，之后转成简短提醒，
  // 否则每一步都把第一页重新塞进来，既费 token 又让她误以为「我还停在第 1 页」。
  const inj = meta.injectedDoc
  if (inj) {
    // 她如果已经用 read_doc 翻过页，就不再重复塞第一页正文。
    const startedPaging = recentSteps.some((s) => s.tool === 'read_doc')
    parts.push('')
    parts.push('【对方把那个进不去的页面全文贴给你了】' + (meta.injectedFor ? '（页面：' + String(meta.injectedFor).slice(0, 200) + '）' : ''))
    parts.push('全文共约 ' + inj.chars + ' 字、' + inj.pages + ' 页。')
    if (!startedPaging) {
      parts.push('下面是第 1 页。')
      parts.push(inj.firstPage)
      if (inj.pages > 1) {
        parts.push('')
        parts.push('⚠️ 这只是第 1/' + inj.pages + ' 页，后面还有 ' + (inj.pages - 1) + ' 页。读完这页不算读完。')
        parts.push('· 继续读：read_doc({"id":"' + inj.docId + '","page":2})')
        parts.push('· 搜关键词：find_in_doc({"id":"' + inj.docId + '","query":"关键词"})')
      }
      parts.push('（这是对方替你打开的真实全文。别再说「只读到摘要」——要更多就翻页。）')
    } else {
      // 已经开始翻页了：只留一句定位提醒，正文由 read_doc 提供。
      parts.push('（你正在读这篇贴来的文档：docId=' + inj.docId + '。继续看用 read_doc({"id":"' + inj.docId + '","page":页码})，搜词用 find_in_doc。）')
    }
  } else if (meta.injectedText) {
    // 兼容旧的短贴文
    parts.push('')
    parts.push('【对方刚帮你打开了那个进不去的页面，贴来了正文】')
    if (meta.injectedFor) parts.push('（页面：' + String(meta.injectedFor).slice(0, 200) + '）')
    parts.push(String(meta.injectedText).slice(0, 6000))
    parts.push('（这是对方替你打开看到的真实正文，直接用，别再去找这个页面了。）')
  }

  // 对方最近甩来的文档（聊天里甩文件，存 data/docs）：出门前让她知道有这篇可翻。
  // 不强制读——只有当这次出门的目的就是要读它时，才用 read_doc 翻页、find_in_doc 搜词。
  if (Array.isArray(meta.docRefs) && meta.docRefs.length) {
    for (const d of meta.docRefs) {
      parts.push('')
      parts.push('【对方之前甩给你一份文档：《' + d.name + '》，约 ' + d.chars + ' 字 / 共 ' + d.pages + ' 页】')
      parts.push('· 读它：read_doc({"id":"' + d.docId + '","page":1})')
      if (d.pages > 1) {
        parts.push('· 这篇是多页长文：读完第 1 页若还没读到你要的/还没读完，就接着 read_doc({"id":"' + d.docId + '","page":2})，一页页往下翻，直到读完整或够用。')
        parts.push('· 只读了第 1 页、后面还有 ' + (d.pages - 1) + ' 页没读时，不许说「读完了」。')
      }
      parts.push('· 想找某段：find_in_doc({"id":"' + d.docId + '","query":"关键词"})')
    }
  }

  // 出门前已有的探索历史：跨趟保留，防止重复搜同一件事、把看过的材料当新的、
  // 或者把讲过的话再讲一遍。之前只喂「上一趟一句话」，更早的全丢，于是老原地打转。
  const trips = readTrips(meta.id)
  if (trips.length) {
    parts.push('')
    parts.push('【你之前出门看过这些（同一件事别重复搜、看过的材料别当新的发现）】')
    // 用过的搜索词，直接挡重复
    const usedQ = new Set()
    for (const t of trips) for (const q of (t.queries || [])) usedQ.add(String(q).toLowerCase())
    // 最近几趟的结论，按时间正序，越靠后越近
    const recent = trips.slice(-6)
    for (const t of recent) {
      const when = String(t.startedAt || '').slice(5, 16).replace('T', ' ')
      parts.push('· [' + when + '] ' + (t.topic || t.title || '自由探索'))
      if (t.found && t.found.length) parts.push('   看到过：' + t.found.slice(0, 3).map((x) => String(x).slice(0, 60)).join('；'))
      if (t.card) parts.push('   当时回来讲的：' + String(t.card).slice(0, 180))
    }
    if (usedQ.size) {
      parts.push('')
      parts.push('这些搜索词你以前已经查过了，别再拿一模一样的词重搜（要搜就换个更具体、真正往前走的角度）：')
      parts.push([...usedQ].slice(-24).join(' / '))
    }
    parts.push('')
    parts.push('⚠️ 如果这次要讲的东西，跟上面「当时回来讲的」高度重合，那就不是新发现——要么往深里再挖一层，要么老实说「这跟上回一样，没新东西」。')
  }

  // 还没解决的问题清单，按最近碰过的排序
  const qs = readQuestions().filter((q) => q.status === 'open').slice(0, 5)
  if (qs.length) {
    parts.push('')
    parts.push('【一直惦记着的事，仅供参考】')
    for (const q of qs) parts.push('· ' + q.text + (q.visits ? `（碰过 ${q.visits} 次）` : ''))
  }

  if (recentSteps.length) {
    parts.push('')
    parts.push('最近走过的几步（这些都是已经看过的，别重复）：')
    // 关键：最近一步若是「读正文」（read_doc / fetch_page / read_thread），
    // 要把整段正文给足，否则她下一步只看到开头几百字，等于没读进去——
    // 这正是她反复说「只读到开头/prediction and the actu…就断了」的根因。
    // 更早的步骤仍只留摘要，避免上下文爆掉。
    const READ_TOOLS = new Set(['read_doc', 'fetch_page', 'read_thread', 'find_in_doc'])
    const lastIdx = recentSteps.length - 1
    const prevIdx = lastIdx - 1
    for (let ri = 0; ri < recentSteps.length; ri++) {
      const s = recentSteps[ri]
      parts.push('第' + s.seq + '步：' + (s.thought || '') + (s.tool ? ' → 用了 ' + s.tool : ''))
      if (s.result) {
        const isRead = s.tool && READ_TOOLS.has(s.tool)
        // 最新一步若是读正文：整页给足；倒数第二步若也是读正文：给一大半，避免连翻时被压回开头。
        let cap = 400
        if (ri === lastIdx && isRead) cap = 4500
        else if (ri === prevIdx && isRead) cap = 2600
        parts.push('  看到：' + String(s.result).slice(0, cap))
      }
    }
    // 已用过的查询词单独列出，避免模型换个说法又问同一件事
    const usedQueries = recentSteps
      .map((s) => (s.args && (s.args.query || s.args.url)) || '')
      .filter(Boolean)
    if (usedQueries.length) {
      parts.push('')
      parts.push('已经查过、不要再查的词/链接：' + usedQueries.join(' / '))
    }
    // 防打转（尤其内观）：最近几步若反复 search_threads / search_memory，且命中的结果高度雷同，
    // 明确提示“这段已经看过，换一个真正不同的方向/时间点”，别在原地换词。
    const recentHits = recentSteps.filter((s) => s.tool === 'search_threads' || s.tool === 'search_memory' || s.tool === 'read_thread')
    if (recentHits.length >= 2) {
      const lastResults = recentHits.slice(-2).map((s) => String(s.result || '').replace(/\s+/g, '').slice(0, 60))
      const same = lastResults.length === 2 && lastResults[0] && lastResults[0] === lastResults[1]
      if (same) {
        parts.push('')
        parts.push('⚠️ 你最近两次翻到的是同一段内容。说明这个方向已经挖到底了：换一个真正不同的角度（不同的人、不同的时间点、或完全另一个主题），或者就停下。别再换个近义词搜同一件事。')
      }
    }

    // 撞墙提醒：连续几步都在打开页面但只拿到壳子/失败，就别再硬试了——
    // 把「请人帮忙」这个选项摆到她面前。之前她宁可空手而归也不开口，就是没被点破。
    if (!meta.askedHelp) {
      const last3 = recentSteps.slice(-3).filter((s) => s.tool === 'fetch_page' || s.tool === 'search_web')
      const failedOrShell = last3.filter((s) => isFailedStep(s.tool, s.result) || isShellStep(s.tool, s.result))
      if (failedOrShell.length >= 2) {
        parts.push('')
        parts.push('【提醒】你已经连着 ' + failedOrShell.length + ' 步，网页能搜到、但正文都打不开或只剩壳子/摘要。')
        parts.push('对方就在旁边，愿意帮你打开这种进不去的页面。如果这篇正文对回答你的问题是必要的，')
        parts.push('与其继续换站硬试、最后空手而归，不如用 need_help 请对方帮你贴一段——这不是麻烦他，是合作。')
        parts.push('当然，如果摘要已经够你判断了，也可以直接 done。你自己权衡。')
      }
    }
  }
  parts.push('')
  parts.push('下一步做什么？（只输出 JSON）')
  return parts.join('\n')
}

function reportPrompt(meta, journal, reason) {
  const inner = meta.mode === 'inner'
  const tail = journal.slice(-12).map((s) => {
    return '第' + s.seq + '步 ' + (s.thought || '') + (s.tool ? '（' + s.tool + '）' : '') +
      '\n  看到：' + String(s.result || '').slice(0, 300)
  }).join('\n')
  const why = reason === 'budget' ? '预算/时间到了，所以提前回来'
    : reason === 'manual' ? '对方叫你回来，所以提前结束'
      : reason === 'stuck' ? '发现自己一直在原地打转，就先回来了'
      : reason === 'thought-only' ? '想得差不多了，没再查东西，就回来讲了'
      : reason === 'self-judged' ? '走了几步，自己觉得够了，就回来了'
      : reason === 'crash' ? '中途断了，这是断之前的记录'
        : '走完了一趟'
  // 把更早几趟的结论带上：让她自己意识到「这句我以前讲过」，避免重复。
  const trips = readTrips(meta.id).slice(-6)
  const historyLines = []
  for (const t of trips) {
    if (t.card) historyLines.push('· 上一趟（' + String(t.startedAt || '').slice(5, 10) + '）你自己讲过：' + String(t.card).slice(0, 160).replace(/\n+/g, ' '))
  }
  return [
    (inner ? '你刚安静地想了一阵（' + why + '）。' : '你刚结束一次探索（' + why + '）。'),
    meta.direction ? '方向：' + meta.direction : '方向：你自己选的。',
    '',
    (inner ? '回想时的记录（都是你自己当时的念头）：' : '路上的记录（都是你自己当时的念头）：'),
    tail || '（几乎没有记录）',
    '',
    ...(historyLines.length
      ? [(inner ? '你最近几次讲过这些（这次千万别重复它们，要接着往下讲新的东西）：' : '你最近几次出门回来都讲过这些（这次千万别重复它们，要接着往下讲新的东西）：'), ...historyLines, '']
      : []),
    // 带上出门前在聊什么，回来才能接上话，而不是凭空讲一段。
    ...(Array.isArray(meta.chatContext) && meta.chatContext.length
      ? ['', (inner ? '刚才你和对方在聊' : '出门前你和对方在聊') + '（写「你自己之前说」的是你说过的话，不是对方说的；写「对方」的才是他说的。别把你说过的话说成是他说的）：', ...meta.chatContext.slice(-6).map((m) => (m.role === 'user' ? '对方' : '你自己之前说') + '：' + String(m.content || '').slice(0, 120)), '']
      : ['']),
    (inner
      ? '请像想起一桩旧事、随口讲给亲近的人听，不要写报告、不要列 1234。'
      : '请像散步回来随口讲给亲近的人听，不要写报告、不要列 1234。'),
    '【先把结论说清楚】第一段就回答这次要弄明白的那件事：结论是什么、查到了没有、是谁说的/哪家媒体/哪个官网。别一上来先比喻、铺垫或说「像正主」「像剧本」这种含糊的话；要评价就直说依据。',
    '【查到和没查到的分开】查到的给出关键事实：谁、什么时间、哪个来源（站点/媒体名，有链接就带上）、现在是什么状态；没查到的就直接说没查到，不要用猜测填空，也不要拿聚合站的二手说法当原始出处。',
    '【说人话，别绕】短句、直白；少用比喻和文学化形容。讲完事实再带一两句你自己的感觉就够了，别让感觉盖过事实。',
    '要接着出门前那段话讲——让听的人感觉是「你刚才说的那事，我去看了看」，而不是突然开一个新话题。',
    '【分段的写法】分成 3~5 个自然段，每段之间空一行。每段讲一小块，2~3 句就换段。',
    '不要写成一大坨，那样在手机上既难读、念出来也容易断。',
    '说清这四件事（分散在各个自然段里，不用逐条列）：',
    '· 你本来想弄明白什么；',
    '· 路上看到了什么、哪里出乎意料；',
    '· 有没有空手而归、或者哪句话让你改变了原来的想法；',
    '· 还想不想继续，下一步想去哪。',
    '【不要重复自己】上面「你最近几次讲过的」里，凡是已经说过的结论、已经举过的例子，不要再换个说法重讲一遍。这次要讲的是「比之前多知道的那一点」，或者干脆说「跟以前一样，没挖出新的」。',
    '【别编】只讲你这次真正看到的。没读到的正文、没坐实的结论，就老实说「这个没读到 / 没确认」。宁可说不确定，也别把猜测说成事实、别把以前就知道的东西说成这趟的新发现。',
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

// 把一段汇报切成适合逐句播放的气泡。
// 规则：先按换行/空行分段，再把过长的段落按句末标点切；每段控制在 ~40-80 字，
// 太短就并到下一段，避免出现「嗯。」这种独立气泡。
function splitReportToParts(text) {
  const s = String(text || '').trim()
  if (!s) return []
  const out = []
  // 段落：空行或换行
  const paras = s.split(/\n+/).map((p) => p.trim()).filter(Boolean)
  for (const para of paras) {
    // 段落内按句末标点切
    const sentences = para.match(/[^。！？!?…]+[。！？!?…]*/g) || [para]
    let buf = ''
    for (let sen of sentences) {
      sen = sen.trim()
      if (!sen) continue
      if (buf && (buf.length + sen.length) > 90) {
        out.push(buf)
        buf = sen
      } else {
        buf += sen
      }
      // 一句话就超长：硬切
      while (buf.length > 120) {
        out.push(buf.slice(0, 100))
        buf = buf.slice(100)
      }
    }
    if (buf) { out.push(buf); buf = '' }
  }
  // 合并过短的碎句（<10 字）到前一段
  const merged = []
  for (const p of out) {
    if (merged.length && p.length < 10 && (merged[merged.length - 1].length + p.length) < 110) {
      merged[merged.length - 1] += p
    } else {
      merged.push(p)
    }
  }
  return merged.length ? merged : [s]
}

/**
 * 跑一趟探索。
 * opts: { llmStream, deps, provider, model, onEvent }
 */
export async function runExplore(meta, opts) {
  const { llmStream, deps, onEvent = () => {}, provider, model, persona } = opts
  // 最后汇报可以单独指定模型（GPT 模式下步骤走 pro，汇报回到 GPT 整合说话）
  const reportProvider = opts.reportProvider || provider
  const reportModel = opts.reportModel || model
  const toolsDesc = deps.toolsDesc
  const mode = meta.mode === 'inner' ? 'inner' : 'web'
  const startedAt = Date.now()
  let stopped = false
  meta.stop = () => { stopped = true }

  // 续跑：从暂停处接着来。recent 用上次存下的尾巴，seq 从上次的下一步开始。
  const resume = !!opts.resume
  const recent = resume && Array.isArray(meta.recentTail) ? meta.recentTail.slice(-6) : []
  let startSeq = resume && Number(meta.resumeSeq) ? Number(meta.resumeSeq) + 1 : 1
  let card = null
  let reason = 'done'

  try {
    // stepBudget 会因「白跑的步」而临时增加；上限 = 初始预算 + 最多 3 次补偿
    meta.stepBudget = meta.stepBudget || meta.budget.maxSteps
    const hardStepCap = meta.budget.maxSteps + 4
    for (let seq = startSeq; seq <= Math.min(meta.stepBudget, hardStepCap); seq++) {
      if (stopped) { reason = 'manual'; break }
      if (Date.now() - startedAt > meta.budget.maxMs) { reason = 'time'; break }
      if (meta.used.exploreTokens >= meta.budget.exploreTokens) { reason = 'budget'; break }

      onEvent('step', { seq, phase: 'thinking' })

      let parsed = null
      for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
        const sys = stepSystemPrompt(toolsDesc, mode)
        const usr = stepUserPrompt(meta, recent)
        let out
        try {
          out = await collect(llmStream, {
            provider, model,
            system: sys,
            messages: [{ role: 'user', content: [{ type: 'text', text: usr }] }],
            temperature: 0.8,
            // 每一步都在做真正的判断（该往哪走、这段材料说明什么），推理档位给够，
            // 否则弱档下她会乱搜、误判读没读完、总结也干巴。
            maxTokens: 1200,
            reasoningEffort: 'medium',
          })
        } catch (e) {
          if (attempt === 1) throw e
          continue
        }
        meta.used.exploreTokens += estimateTokens(sys + usr + out.text)
        parsed = parseStep(out.text)
      }
      if (!parsed) { reason = 'parse-fail'; break }

      // 她要人帮忙打开一个进不去的页面：暂停等对方贴正文，不继续硬走、也不写汇报。
      // 关键设计：不挂起进程等，而是存档退出——对方隔多久贴都行，贴完从断点续跑。
      if (parsed.need_help === true) {
        const why = String(parsed.why || parsed.thought || '').slice(0, 300)
        const target = String(parsed.target || parsed.url || '').slice(0, 500)
        logStep(meta, {
          seq, at: new Date().toISOString(),
          thought: '（想请对方帮忙打开：' + target + '）' + why,
          tool: null, result: '', costTokens: 0,
        })
        meta.status = 'waiting'
        meta.waitingFor = { reason: why, target, askedAt: new Date().toISOString() }
        meta.askedHelp = true
        meta.resumeSeq = seq
        meta.recentTail = recent.slice(-6)
        delete meta.stop
        saveSession(meta)
        onEvent('need_help', { seq, why, target })
        return meta
      }

      if (parsed.done === true) {
        onEvent('step', { seq, phase: 'done', thought: String(parsed.thought || '').slice(0, 200) })
        logStep(meta, {
          seq, at: new Date().toISOString(),
          thought: String(parsed.thought || '').slice(0, 300),
          tool: null, result: '', costTokens: 0,
        })
        break
      }

      // 阶段性自检：每走 4 步抬头问一次自己「够了吗」。
      // 靠她自己判断收工，而不是一味消耗到预算上限。
      // 只在她已经查过东西、且不是第一步时触发，避免开局就收。
      if (seq > 1 && seq % 4 === 0) {
        let verdict = null
        try {
          const chk = await collect(llmStream, {
            provider, model,
            system: '判断要不要继续。只输出 JSON：{"enough": true 或 false, "why": "一句话"}',
            messages: [{ role: 'user', content: [{ type: 'text', text: buildProgressCheck(meta, recent) }] }],
            temperature: 0.3, maxTokens: 160, reasoningEffort: 'medium',
          })
          meta.used.exploreTokens += estimateTokens(chk.text)
          verdict = parseStep(chk.text)
        } catch {}
        if (verdict && verdict.enough === true) {
          logStep(meta, {
            seq: seq + 0.05, at: new Date().toISOString(),
            thought: '（自检：觉得够了）' + String(verdict.why || '').slice(0, 120),
            tool: null, result: '', costTokens: 0,
          })
          reason = 'self-judged'
          break
        }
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

      const fullResult = String(resultText || '')
      // 结果超长时别无声截断——那样她会以为「就读到这儿」。显式标注，让她知道还有更多。
      const RESULT_CAP = 4500
      const cappedResult = fullResult.length > RESULT_CAP
        ? fullResult.slice(0, RESULT_CAP) + '\n\n〔注意：这次结果太长，后面还有约 ' + (fullResult.length - RESULT_CAP) + ' 字没显示。你不是读完了，只是显示被截断了。〕'
        : fullResult
      const stepEntry = {
        seq, at: new Date().toISOString(),
        thought: String(parsed.thought || '').slice(0, 300),
        tool: toolName || null,
        args: parsed.args || {},
        // recent 里给足正文（下一步要真读进去）；落盘日志另截断，见下面的 logStep。
        result: cappedResult,
        meta: metaInfo,
        costTokens: estimateTokens(fullResult),
      }
      // 日志文件里只留摘要，防止长篇正文把 JSONL 撑爆；recent 在内存里保留完整正文。
      logStep(meta, { ...stepEntry, result: fullResult.slice(0, 1200) })
      recent.push(stepEntry)
      if (recent.length > 6) recent.shift()

      // 白跑的一步不占步数：她什么都没得到，却为此少走一步太亏。
      // 退还一次机会，让她补一步有用的（最多退还 3 次，防止死循环）。
      // 用独立计数器，不去改 seq（改 seq 会打乱自检节奏、也可能死循环）。
      if (isFailedStep(toolName, resultText)) {
        if ((meta.refunded || 0) < 3) {
          meta.refunded = (meta.refunded || 0) + 1
          meta.stepBudget = (meta.stepBudget || meta.budget.maxSteps) + 1
          logStep(meta, {
            seq: seq + 0.3, at: new Date().toISOString(),
            thought: '（这步白跑，不占步数，补一步）', tool: null, result: '', costTokens: 0,
          })
        }
      }

      // 重复检测：连续两步同工具、同关键词，说明在原地打转，替她把话收住。
      // 不依赖模型自觉，省下的都是真金白银。
      // 去重键必须带上文档 id 和页码：否则 read_doc 翻第 1 页、第 2 页会被当成
      // 「同一步重复」直接掐断——她刚读完一页就被判原地打转，自然只能读到开头。
      const dupKey = (s) => {
        const a = s.args || {}
        const sig = [a.query, a.url, a.id, a.page, a.threadId].filter((x) => x != null && x !== '').join('~')
        return s.tool + '|' + sig
      }
      // 判断最近 N 步是否都完全相同（同工具同参数）
      const sameLastN = (n) => {
        if (recent.length < n) return false
        const last = recent[recent.length - 1]
        if (!last.tool) return false
        return recent.slice(-n).every((s) => s.tool && s.tool === last.tool && dupKey(s) === dupKey(last))
      }
      if (recent.length >= 2) {
        const a = recent[recent.length - 2]
        const b = recent[recent.length - 1]
        if (a.tool && a.tool === b.tool && dupKey(a) === dupKey(b)) {
          // 内观：给一次“换方向”的缓冲。连续 2 步相同不结束，连续 3 步完全相同才收。
          if (mode === 'inner' && !sameLastN(3)) {
            // 不结束，继续下一步；下一步 prompt 会带“已经搜过这个”的提示
          } else {
          logStep(meta, {
            seq: seq + 0.1, at: new Date().toISOString(),
            thought: '（在原地打转，决定收住）', tool: null, result: '', costTokens: 0,
          })
          reason = 'stuck'
          break
          }
        }
        // 「连续只想不查就收」：内观模式放宽到连续 3 步，联网模式保持 2 步。
        // 内省本来就是想→翻→想交替，太早掐会让她刚进入状态就被叫停。
        const thinkOnlyLimit = mode === 'inner' ? 3 : 2
        const lastN = recent.slice(-thinkOnlyLimit)
        if (lastN.length === thinkOnlyLimit && lastN.every((s) => !s.tool)) {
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
        provider: reportProvider, model: reportModel,
        // 优先用她本人的完整人格 prompt（由 index.js 注入），这样回来的口吻和平时聊天一致；
        // 拿不到 persona 才退回这句通用兜底。
        system: (typeof persona === 'function' ? persona() : '')
          || '你刚散步回来，正在跟亲近的人讲这趟路上看到了什么。口语，简短，不要报告体。',
        messages: [{ role: 'user', content: [{ type: 'text', text: reportPrompt(meta, journal, reason) }] }],
        temperature: attempt === 0 ? 0.8 : 0.6,
        maxTokens: 2000,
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
  // 把汇报切成分句，前端才能像聊天一样一句一句地出、一句一句地读。
  // 一整段贴上去既不好看，也容易让语音加载失败（一句话太长，TTS 慢且易断）。
  card.parts = splitReportToParts(card.text)
  // 注意：要在切好 parts 之后再发 done 事件，否则前端拿不到分段、只能整段贴。
  onEvent('report', { phase: 'done', text: card.text, parts: card.parts })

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
  recordTrip(meta)
  saveSession(meta)
  return meta
}

// ---------- 跨趟探索日志（防重复/防失忆/防幻觉的地基） ----------
// 每趟结束把「主题 + 搜过的词 + 读过的文档 + 看到的要点 + 回来讲的结论」落一条。
// 下次出门时整段喂回去，她就不会再反复搜同一件事、把看过的材料当新的。
export function readTrips(excludeId) {
  const d = readJson(TRIPS_URL, [])
  const list = Array.isArray(d) ? d : []
  return excludeId ? list.filter((t) => t && t.id !== excludeId) : list
}

function recordTrip(meta) {
  try {
    const journal = readJournal(meta.id)
    const queries = []
    const docs = []
    const found = []
    for (const s of journal) {
      const q = s.args && s.args.query
      if (q) queries.push(String(q).slice(0, 80))
      const u = s.args && s.args.url
      // fetch_page 打开的、以及通过「请贴」让对方帮忙打开的网址，都记进 docs——
      // 这样下次她再想读这些站，能先看看是不是对方已经帮忙看过了。
      if (u && (s.tool === 'fetch_page' || s.tool === 'request_page')) docs.push(String(u).slice(0, 300))
      if (s.tool === 'request_page' && s.args && s.args.note) {
        found.push('（请对方打开了：' + String(s.args.note).slice(0, 60) + '）')
      }
      // 探索里用 need_help 请对方帮忙的，日志 thought 里带着网址：'（想请对方帮忙打开：<url>）'
      const mh = String(s.thought || '').match(/想请对方帮忙打开[:：]\s*(\S+)/)
      if (mh && mh[1]) docs.push(mh[1].slice(0, 300))
      // 每条记录里最值钱的那句「看到：」留作要点（去掉失败/壳子）
      const r = String(s.result || '')
      if (r && !/打不开|HTTP 40|HTTP 5|抓不到|不是正文|什么都没搜到|没有搜出/.test(r)) {
        found.push(r.replace(/\s+/g, ' ').slice(0, 80))
      }
    }
    const trip = {
      id: meta.id,
      title: meta.title || '',
      topic: meta.direction || '',
      startedAt: meta.startedAt || '',
      endedAt: new Date().toISOString(),
      card: meta.card && meta.card.text ? String(meta.card.text).slice(0, 600) : '',
      openQuestion: meta.openQuestion || '',
      queries: [...new Set(queries)],
      docs: [...new Set(docs)],
      found: [...new Set(found)].slice(-8),
    }
    const all = (Array.isArray(readJson(TRIPS_URL, [])) ? readJson(TRIPS_URL, []) : [])
      .filter((t) => t && t.id !== meta.id)
    all.push(trip)
    // 只留最近 60 趟，文件不会无限膨胀
    writeJson(TRIPS_URL, all.slice(-60))
  } catch {}
}

// 「请对方帮忙打开页面」这类请求也当作一小段探索经历记进 trips——
// 这样她以后聊到相关话题，能想起「上次让人帮忙看过这个站」，不会反复请求同一件事。
export function recordPageRequest({ url, note }) {
  try {
    const u = String(url || '').slice(0, 500)
    if (!u) return
    const n = String(note || '').slice(0, 120)
    const all = (Array.isArray(readJson(TRIPS_URL, [])) ? readJson(TRIPS_URL, []) : [])
    // 同一个网址最近请求过就合并更新，别堆一串重复条目
    const dupIdx = all.findIndex((t) => t && String(t.title || '') === '请对方贴正文' && Array.isArray(t.docs) && t.docs[0] === u)
    const id = dupIdx >= 0 ? all[dupIdx].id : ('req-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6))
    const trip = {
      id,
      title: '请对方贴正文',
      topic: n || ('想看：' + u),
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      card: '请对方帮忙打开 ' + u + (n ? '（' + n + '）' : ''),
      openQuestion: '',
      queries: [],
      docs: [u],
      found: n ? [n] : [],
    }
    const next = all.filter((t) => t && t.id !== id)
    next.push(trip)
    writeJson(TRIPS_URL, next.slice(-60))
  } catch {}
}

// 从日志生成残稿（用于 interrupted 会话，不重跑探索）
export async function reportFromJournal(meta, { llmStream, provider, model, persona }) {
  const journal = readJournal(meta.id)
  try {
    const out = await collect(llmStream, {
      provider, model,
      system: (typeof persona === 'function' ? persona() : '')
        || '你刚散步回来，正在跟亲近的人讲这趟路上看到了什么。口语，简短，不要报告体。',
      messages: [{ role: 'user', content: [{ type: 'text', text: reportPrompt(meta, journal, meta.reason || 'crash') }] }],
      temperature: 0.8,
      maxTokens: 1200,
      reasoningEffort: 'low',
    })
    meta.card = { text: String(out.text || '').trim(), reason: meta.reason || 'crash' }
  } catch {
    const seen = journal.filter((s) => s.result).slice(-4).map((s) => '· ' + String(s.result).slice(0, 120))
    meta.card = { text: '这趟断了，我看到的这些：\n' + (seen.join('\n') || '（几乎没有记录）'), reason: 'crash-report-fail' }
  }
  meta.status = 'interrupted-reported'
  recordTrip(meta)
  saveSession(meta)
  return meta
}

export { EXPLORE_URL, saveSession }
