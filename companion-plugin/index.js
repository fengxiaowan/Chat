import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  appendFileSync,
  promises as fsp,
} from 'node:fs'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import {
  createSession, readSession, readJournal, listSessions, readQuestions,
  runExplore, reportFromJournal, recoverInterrupted, DEFAULT_BUDGET, saveSession, readTrips,
  recordPageRequest,
} from './explore.js'
import { TOOLS as EXPLORE_TOOLS, savePastedDoc } from './explore-tools.js'
import * as THREAD_STORE from './thread-store.js'
import { isTestMessage, mergeAutoNotes, stripTimeWords } from './notes-merge.js'
import * as DOC_STORE from './doc-store.js'
import * as SHELF_STORE from './shelf-store.js'
import { createBodySync, buildDirectiveFragment, parseDirectives, gestureFromText, standFromText, modeFromText, MODES, MAINTAINED_MODES, EXPRESSIONS, GESTURES } from './body-sync.js'
import { createWarudoVmc } from './warudo-vmc.js'
import { createChillBody } from './body-chill.js'
import { peek, screenshot, shrink, markLooking, journal as roomJournal } from './room.js'

// 书架/书桌暂时停用：入口隐藏、聊天注入全部关闭、接口返回 503。
// 代码和数据都保留，以后把 SHELF_ENABLED 改回 true 即可恢复。
const SHELF_ENABLED = false

export const inject = ['webServer', 'llm', 'agentDefaultModel']

const ROOT = new URL('./web/', import.meta.url)
const read = (name) => readFileSync(new URL(name, ROOT), 'utf8')

const BASE = '/liao'

// 测试实例可以用 COMPANION_DATA_DIR 指到临时目录，物理隔离真实聊天/记忆数据
const DATA_DIR = process.env.COMPANION_DATA_DIR
  ? resolve(process.env.COMPANION_DATA_DIR)
  : fileURLToPath(new URL('./data/', import.meta.url))
const DATA_URL = pathToFileURL(DATA_DIR.endsWith(sep) ? DATA_DIR : DATA_DIR + sep)
const THREADS_URL = new URL('threads/', DATA_URL)
const THREADS_DIR = fileURLToPath(THREADS_URL)
const CURRENT_URL = new URL('current.json', DATA_URL)
const MEMORY_URL = new URL('./memory/', DATA_URL)
const DOCS_DIR = fileURLToPath(new URL('./docs/', DATA_URL))
const EXPLORE_DOCS_DIR = fileURLToPath(new URL('./explore-docs/', DATA_URL))
const SHELF_DIR = fileURLToPath(new URL('./shelf/', DATA_URL))
const SHELF_STATE_URL = new URL('shelf-state.json', DATA_URL)
// 「主对话」指针：钉住用户真正的那段聊天。测试/工具永远不许把 current 从它挪走。
const PRIMARY_URL = new URL('primary-thread.json', DATA_URL)
// 缓存锚点窗口：记当前线程「锚点轮」的 ts。步长内固定不动，transcript 只追加不改头，
// 前缀才能稳定命中缓存；跨步长才重建一次。
const CACHE_ANCHOR_URL = new URL('cache-anchor.json', DATA_URL)
const EPISODES_URL = new URL('episodes.json', MEMORY_URL)
const STATE_URL = new URL('state.json', MEMORY_URL)
const FACTS_URL = new URL('facts.json', MEMORY_URL)
const DIGEST_URL = new URL('digest.json', MEMORY_URL)
const IMAGES_URL = new URL('./images/', DATA_URL)
const TTS_URL = new URL('./tts/', DATA_URL)
const MEMOS_URL = new URL('./memos/', DATA_URL)
const DRAWINGS_URL = new URL('./drawings/', DATA_URL)
const ALBUMS_URL = new URL('./albums/', DATA_URL)
const CHAT_BG_URL = new URL('chat-background.json', DATA_URL)
const MAP_CACHE_URL = new URL('./map-cache/', DATA_URL)
// 散步纸轨迹：只存浏览器 localStorage 的话，换域名/换设备就没了。
// 改成存服务器，和聊天记录一样，多设备也能读同一份。
const WALK_URL = new URL('walkmap.json', DATA_URL)
// 同一句语音可能同时被预取和播放请求命中。把生成任务合并，避免
// 蜂窝网络抖动时重复启动 edge-tts，重复任务会互相抢带宽并延迟出声。
const TTS_INFLIGHT = new Map()
const PYTHON = 'C:\\Users\\lyy44\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\python\\python.exe'
const TTS_VOICE = 'zh-CN-XiaoxiaoNeural'

const FALLBACK_PROMPT = `你是一个普通人，正用手机跟朋友聊天。一次只回一两句，十到四十个字，像打字。不是助手，不给建议，不总结。\n\n{memory}\n\n【人称不能错】你说话时「我」永远是你自己，「你」永远指对方。写长句时尤其要核对：这句里的「我」是不是你、「你」是不是对方。\n\n【怎么接话】\n· 对方说"复杂""说不清""以后再说""先这样"——这就是不想展开了，那就别再问。\n· 一个话题你问过、对方没正面回答，就不要再问第二遍。追问会让人语塞。\n· 你发出的几句话要方向一致。刚答应"边聊边看"，就别紧跟着又追问细节。\n· 不用每句都凑满。想不出说什么，一两句短的就行。\n\n【什么时候闭嘴】\n· 对方累、烦、情绪低落，先顺着，别出主意，别推进任何计划。\n· 对方想结束某个话题，立刻松手，不解释、不找补。`

const FALLBACK_NOTES = `整理下面这段闲聊里值得长期记住的东西，只输出 JSON：{"about_you": [], "how_to_talk": [], "between_us": [], "about_me": []}`

const FALLBACK_EPISODES = `你在帮一个女孩整理她的记忆。下面是「她」和「对方」的一段聊天记录。

把这段聊天压缩成几条"事件卡"，只输出 JSON 数组，不要别的字：
[{"theme":"","content":"","mood":"","status":"","keywords":[]}]

字段要求：
- theme：一句话概括，12 字以内
- content：**用她自己的第一人称口吻写**，像她自己在回想这件事。
  不要写"对方说…她回应…"这种旁白，要写"他跟我说…我跟他说…"。
  25~50 字。**必须交代清楚谁先谁后、因为什么所以什么**，别只罗列。
- mood：当时的气氛或心情，几个字
- status：这件事的状态，只能是这三个之一：
  - "done" 已经真的发生了（做过的事、去过的地方、聊定的事）
  - "plan" 只是提过、说要做、还没真做
  - "idea" 随口一想、明确了"以后再说"的
- keywords：3~5 个能被下次搜到的词（人名、地名、物品名、专有名词）

特别注意：
- 如果同一件事先"说要做"、后来"真的做了"，就合并成一条，status 写 "done"，content 里体现"后来真的做了"。
- 不要为寒暄、附和单独建卡。
- 一次输出 2~5 条，宁少勿滥。`

const DEFAULT_TUNE = {
  maxBubbles: 4,
  maxTokens: 180,
  temperature: 1.0,
  reasoningEffort: 'low',
  // 小小咪（flash）专用的思考档位（none / low / medium / high / max）；与 pro 的 reasoningEffort 分开，
  // 切到 pro 不会把 flash 的档位带过去。用户要求 flash 用最高档，默认 max。
  flashReasoningEffort: 'max',
  // 小雪糕（GPT）专用的思考档位（low / medium / high）；与 pro/flash 的 reasoningEffort 分开，
  // 切回小咪不会把 GPT 的档位带过去。设置-模型里选中小雪糕时可选。
  gptReasoningEffort: 'medium',
  historyTurns: 26,
  bubbleSoft: 24,
  bubbleHard: 38,
  // 分层上下文：近景看最近多少「轮」（对方一句话=一轮，含她随后的回应）
  windowUserTurns: 15,
  // 缓存友好锚点窗口：>0 时每这么多轮才挪一次窗口起点，中间几轮 transcript 只往后追加
  // （前缀命中缓存）；0 = 关掉，退回上面的「最近 N 轮滑动窗口」。
  // 窗口范围 [windowUserTurns, windowUserTurns + cacheAnchorTurns - 1]。
  cacheAnchorTurns: 8,
  // 更早的「对方说的话」速览：列多少轮、每条截多少字
  reelUserTurns: 40,
  reelChar: 32,
  // 身体联动：开关默认关；前端设置里勾选身体后，聊天每轮按情绪驱动对应身体做表情。
  // bodyType 选哪种身体：'xiaoxiaobai'（小小白 HTTP :8000）| 'warudo'（Warudo VMC 表情）。
  bodySync: false,
  bodyType: 'xiaoxiaobai',
  bodyUrl: 'http://127.0.0.1:8000',      // 小小白地址
  warudoHost: '127.0.0.1',               // Warudo VMC 接收端
  warudoPort: 39539,                     // VMC 默认端口
  // 屏幕指令「看屏」「截屏」的总开关。默认关：她看不见屏幕，也不会去拍。
  // 改 web/tune.json 里的这个值即时生效，不用重启（tune() 每次现读文件）。
  screenCmd: false,
  // 中继 GPT 贵通道保护：检测到 GPT 被按 ~5 倍 token 计费时，自动切到 pro（小咪）顶着。
  // 2026-12-23 用户要求先隐藏/停用，默认关；以后要恢复改回 true（或在 tune.json 里设 true）。
  gptAutoFallback: false,
  // GPT 单条花费提醒：单条 GPT 积分达到这个数就在顶部提示一次（只读 server.log，不花钱）。
  // 0 可关掉。2026-12-23 用户确认：阈值 20（正常一条 4~5 分，慢窗口一条 17~22 分）。
  gptCostWarnCredit: 30,
  // 发现 GPT 单条超阈值（疑似被分到慢窗口）时，自动把 system 开头换个「暗号」，
  // 让中继按新前缀重新分配节点（实测换前缀即可回到正常通道）。不额外发请求、不花钱。
  gptAutoSwitch: true,
  // 当前「暗号」；空 = 不加前缀（保持 prompt.md 原样）。换通道时自动改成 r1、r2……
  // 只对 GPT 生效，不影响 pro/flash 的缓存前缀。
  gptRouteSalt: '',
  // 旧话头提醒：对方连着几轮都只短短应一声时，在动态尾巴里加一句「别一直揪着它往下说」。
  // 只加这一句，不压 token、不截短历史。设 false 可关掉。
  stance: true,
  // TTS 音频缓存上限（MB）：超过后按最旧优先删掉，只留最近用到的音频。
  // 缓存是可再生的（删了重播会重新合成），默认 100MB 足够。
  ttsCacheMaxMb: 100,
}

const MAX_STORED_MESSAGES = 4000

function tune() {
  try {
    return { ...DEFAULT_TUNE, ...JSON.parse(read('tune.json')) }
  } catch {
    return { ...DEFAULT_TUNE }
  }
}

// 把补丁写回 web/tune.json（先写临时文件再改名，避免写坏）
function writeTune(patch) {
  const target = new URL('tune.json', ROOT)
  const tmp = new URL('tune.json.tmp', ROOT)
  let cur = {}
  try { cur = JSON.parse(readFileSync(target, 'utf8')) } catch {}
  const next = { ...cur, ...patch }
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8')
  renameSync(tmp, target)
}

// 单个消息段最多存多少条（到量自动封段、开新段）。
function threadMaxMessages() {
  try {
    const v = Number(tune().segMax)
    if (Number.isFinite(v) && v >= 500) return Math.floor(v)
  } catch {}
  return 4000
}

// 【到边界了】段：目前对所有模型都先隐藏（pro/flash/gpt 三者统一，2026-12-20）。
// 以后想恢复给 pro 用，把这里改回按模型判断即可。
const NO_BOUNDARY_MODELS = new Set(['gpt-6.3-astra'])
// claude-fable-5-1：中继的 Claude Fable 5.1，直接透传给 standalone 的 mapModel（不含 pro/flash 字样，原样发）。
// 2026-12-24 应对方要求已从小咪网页的模型菜单/设置里隐藏（仅保留后端白名单，网页上看不到入口）
const CHAT_MODELS = new Set(['deepseek-flash', 'deepseek-v4-pro', ...NO_BOUNDARY_MODELS, 'claude-fable-5-1'])
function modelHasBoundarySection(model) {
  return false
}

// 判断是否 GPT（小雪糕）模型：思考档位、贵通道保护、辅助调用降级等仍只对它生效。
function isGptModel(model) {
  const m = String(model || '').trim().toLowerCase()
  return m === 'gpt-6.3-astra' || /gpt|astra/.test(m)
}

// 思考档位按模型分开：GPT 用 gptReasoningEffort（默认 medium），flash 用 flashReasoningEffort（默认 max），
// pro 沿用 reasoningEffort。flash 的档位单独存，切到 pro 时按 reasoningEffort 走。
// claude-fable-5-1 走通用 reasoningEffort（tune.json 现为 high）；实测中继对它的 reasoning_effort/thinking 参数一律忽略
// （传 none/minimal/low/high/max/乱码结果都相同），所以没有给它单独做档位选项。
const GPT_EFFORTS = ['low', 'medium', 'high']
const FLASH_EFFORTS = ['none', 'low', 'medium', 'high', 'max']
function gptReasoningEffortOf(cfg) {
  const v = String((cfg && cfg.gptReasoningEffort) || '').trim().toLowerCase()
  return GPT_EFFORTS.includes(v) ? v : 'medium'
}
function flashReasoningEffortOf(cfg) {
  const v = String((cfg && cfg.flashReasoningEffort) || '').trim().toLowerCase()
  return FLASH_EFFORTS.includes(v) ? v : 'max'
}
export function reasoningEffortFor(model, cfg) {
  if (isGptModel(model)) return gptReasoningEffortOf(cfg)
  if (/flash/i.test(String(model || ''))) return flashReasoningEffortOf(cfg)
  const v = String((cfg && cfg.reasoningEffort) || '').trim().toLowerCase()
  return v || 'high'
}

// 按模型裁剪 prompt.md：flash / gpt 摘【到边界了】（pro 保留）；所有模型都摘掉与常驻事实
// 重复的【名字和模型】、把三条 emoji 规则并成一条（精简输入，对所有模型通用）。
function promptTextFor(model) {
  let text
  try { text = read('prompt.md') } catch { return FALLBACK_PROMPT }
  let m = model
  if (m == null) { try { m = tune().model } catch { m = '' } }
  try {
    if (!modelHasBoundarySection(m)) {
      text = text.replace(/\n+【到边界了】[\s\S]*?(?=\n\n【|$)/, '')
    }
    // 名字与模型已常驻在 facts.json 的核心事实里，不重复发
    text = text.replace(/\n+【名字和模型】[\s\S]*?(?=\n\n【|$)/, '')
    // 三条 emoji 规则并成一条
    text = text.replace(
      /· 不用 emoji 表达式方脸。[^\n]*\n· 不用华为手机显示不出来的 emoji：[^\n]*\n· 想表达情绪时，用颜文字和口癖代替 emoji[^\n]*/,
      '· 不发 emoji（尤其 😅🤣😂😭🙃😬🥲，以及华为显示不出的 🫠🥹🪿🫡 这类）；想表达情绪用颜文字和口癖。'
    )
  } catch {}
  return text
}

function promptText() {
  return promptTextFor()
}

function notesText() {
  try { return read('notes.md') } catch { return FALLBACK_NOTES }
}

// ---------- 访问密码 ----------

function authPassword() {
  try {
    const cfg = tune()
    return (cfg && cfg.password) ? String(cfg.password) : ''
  } catch { return '' }
}

// 记住登录用的 cookie 值（密码变了自动失效）
function authCookie() {
  const pw = authPassword()
  try { return createHash('sha256').update('companion-auth:' + pw).digest('hex') } catch { return '' }
}

// ---------- /go 免密令牌 ----------
// 换域名后浏览器不认旧 Cookie，每次都要重输密码。8788 的 /go 入口生成一个
// 短时效签名令牌，插件验证后给新域名种上正常登录 Cookie，之后就不用再输。
// 令牌只对当前密码有效，10 分钟过期，且只能从 /go 拿到。
const GO_TOKEN_WINDOW_MS = 10 * 60 * 1000

export function goAuthToken(now = Date.now()) {
  if (!authPassword()) return ''
  const bucket = Math.floor(now / GO_TOKEN_WINDOW_MS)
  return createHash('sha256')
    .update('companion-go:' + authCookie() + ':' + bucket)
    .digest('hex')
}

function checkGoToken(token) {
  if (!authPassword()) return true
  const s = String(token || '')
  if (!/^[a-f0-9]{64}$/.test(s)) return false
  const now = Date.now()
  // 允许当前和上一个时间窗，避免刚好跨窗时失败
  for (const drift of [0, -1]) {
    const bucket = Math.floor(now / GO_TOKEN_WINDOW_MS) + drift
    const want = createHash('sha256')
      .update('companion-go:' + authCookie() + ':' + bucket)
      .digest('hex')
    if (s === want) return true
  }
  return false
}

function headerValue(headers, name) {
  if (!headers) return ''
  if (typeof headers.get === 'function') return String(headers.get(name) || '')
  return String(headers[name] || '')
}

export function checkAuth(headers) {
  const pw = authPassword()
  if (!pw) return true
  const cookie = headerValue(headers, 'cookie')
  const want = authCookie()
  if (want && cookie.includes('companion_auth=' + want)) return true
  const authHeader = headerValue(headers, 'authorization')
  if (!authHeader.startsWith('Basic ')) return false
  try {
    const decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf8')
    const idx = decoded.indexOf(':')
    return idx >= 0 && decoded.slice(idx + 1) === pw
  } catch { return false }
}

// Response 的 body 只能被读一次：401 必须每次新建。
// 复用同一个对象时，第二次未鉴权请求会拿到已锁定的流（standalone 端报 ReadableStream is locked）。
function unauthResponse() {
  return new Response('Unauthorized', {
    status: 401,
    headers: { 'WWW-Authenticate': 'Basic realm="companion"', 'content-type': 'text/plain; charset=utf-8' },
  })
}

function episodesText() {
  try { return read('episodes.md') } catch { return FALLBACK_EPISODES }
}

const FIELDS = ['about_you', 'how_to_talk', 'between_us', 'about_me']
const MAX_NOTES = 8
// 分层记忆 / 事件卡参数
const EPISODE_BATCH = 30        // 每累计约 15 轮(30 条)消息，才批量压一次事件卡（提高门槛）
const EPISODE_WINDOW = 40       // 每段（每次 LLM 调用）压缩的消息条数
const EPISODE_BACKFILL_MAX = 30 // 单次后台最多压多少段，防历史太长一次跑不完
const MAX_EPISODES = 100        // L1 近期事件卡上限，超了向下沉降到 L2
const EPISODE_SINK_DAYS = 60    // 超过 60 天的卡向下沉降
const WEEKLY_MAX = 365         // L2 按天归档上限（一年），超龄再沉到 L3
const RECALL_K = 5             // 每轮主动回忆最多注入几条
const RECALL_THRESHOLD = 0.28  // 相关分低于此值就不注入，省 token
// 新鲜度衰减：2 个月线性衰减，别让「昨天的一句错话」压过「上周的正确记忆」。
const RECALL_DECAY_DAYS = 60
const MAX_SUMMARY = 160        // 滚动摘要最长字符
const HARD = new Set(Array.from('。！？!?\n'))
// 注意：不要拿全角/半角冒号（：:）当软断句点。否则「探索：某个主题」这类行
// 会在冒号处被切成两个气泡，前端的整行匹配（^\s*探索[:：]…$）就永远命中不了，
// 手机上就「看不到探索卡」。冒号断句本身收益也很小。
const SOFT = new Set(Array.from('，,；;、'))
// 成对引号：开、闭一一对应。切气泡时不能把一对引号从中间劈开。
// 含全角弯引号、直角引号「」、半角引号。
const QUOTE_PAIRS = [['“', '”'], ['‘', '’'], ['「', '」'], ['"', '"'], ["'", "'"]]

// 判断从字符串开头到 pos 处，是否还有未闭合的开引号（即 pos 落在引号内部）。
function insideQuote(s, pos) {
  const head = s.slice(0, pos)
  for (const [open, close] of QUOTE_PAIRS) {
    if (open === close) {
      // 半角引号开闭同形，成对出现；奇数个 = 未闭合
      const n = (head.match(new RegExp(open.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length
      if (n % 2 === 1) return true
    } else {
      let depth = 0
      for (const ch of head) {
        if (ch === open) depth++
        else if (ch === close && depth > 0) depth--
      }
      if (depth > 0) return true
    }
  }
  return false
}

// 给定一个切点，若它落在引号内部，则往前回退到那个未闭合引号之前，返回安全切点。
// 若回退后太靠前（小于一半），就放弃回退、返回原切点（宁可硬切也不切出一堆碎渣）。
function backOffQuote(s, cutAt, minLen) {
  if (!insideQuote(s, cutAt)) return cutAt
  // 从 cutAt 往前找最近的未闭合引号位置
  for (let i = cutAt - 1; i >= 0; i--) {
    const ch = s[i]
    for (const [open, close] of QUOTE_PAIRS) {
      if (ch === open) {
        if (open === close) {
          const n = (s.slice(0, i).match(new RegExp(open.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length
          if (n % 2 === 0) return i  // 这个 open 是导致未闭合的那个
        } else {
          // 检查 i 处是否是这个 pair 里导致未闭合的 open
          let depth = 0
          for (let k = 0; k <= i; k++) {
            if (s[k] === open) depth++
            else if (s[k] === close && depth > 0) depth--
          }
          if (depth === 1 && i >= minLen) return i
        }
      }
    }
  }
  return cutAt
}

// ---------- 落盘 ----------

function ensureDirs() {
  try { mkdirSync(DATA_URL, { recursive: true }) } catch {}
  try { mkdirSync(THREADS_URL, { recursive: true }) } catch {}
  try { mkdirSync(MEMOS_URL, { recursive: true }) } catch {}
  try { mkdirSync(DRAWINGS_URL, { recursive: true }) } catch {}
  try { mkdirSync(ALBUMS_URL, { recursive: true }) } catch {}
  try { mkdirSync(MAP_CACHE_URL, { recursive: true }) } catch {}
}

function safeId(id) {
  const s = String(id || '').trim()
  return /^[A-Za-z0-9_-]{1,64}$/.test(s) ? s : ''
}

// ---------- 散步纸轨迹 ----------
// 只保存点数组：[[lon, lat], ...]。存服务器后，换域名、换设备都能接着走。
function cleanTrail(input) {
  if (!Array.isArray(input)) return []
  const out = []
  for (const p of input) {
    if (!Array.isArray(p) || p.length !== 2) continue
    const lon = Number(p[0])
    const lat = Number(p[1])
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue
    // 纬度 ±90、经度 ±180，超范围的脏点直接丢
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) continue
    out.push([Number(lon.toFixed(6)), Number(lat.toFixed(6))])
  }
  return out
}

function readTrail() {
  const data = readJsonUrl(WALK_URL, null)
  if (!data || !Array.isArray(data.points)) return []
  return cleanTrail(data.points)
}

// 合并两批点：同一位置去过就不重复记。
// 用约 1 米的网格做去重键，避免 GPS 抖动写出几万个几乎重合的点。
function mergeTrail(a, b) {
  const seen = new Set()
  const out = []
  for (const p of [...a, ...b]) {
    const key = p[0].toFixed(5) + ',' + p[1].toFixed(5)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(p)
  }
  // 只留最近 3000 个点，和前端保持一致
  return out.length > 3000 ? out.slice(-3000) : out
}

function writeTrail(points) {
  const clean = cleanTrail(points)
  writeJsonUrl(WALK_URL, { points: clean, updatedAt: new Date().toISOString() })
  return clean
}

function threadUrl(id) {
  return new URL(`${id}.json`, THREADS_URL)
}

// 读一个 thread 的完整记录（分片拼接；未迁移的旧单文件自动兜底）。
function readThread(id) {
  const sid = safeId(id)
  if (!sid) return null
  try {
    return THREAD_STORE.readThreadFull(THREADS_DIR, sid)
  } catch {
    return null
  }
}

function readJsonUrl(url, fallback = null) {
  try {
    return JSON.parse(readFileSync(url, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJsonUrl(url, data) {
  writeFileSync(url, JSON.stringify(data), 'utf8')
}

// ---------- 便签纸 ----------

function memoUrl(id) {
  return new URL(`${id}.json`, MEMOS_URL)
}

function listMemos() {
  ensureDirs()
  let names = []
  try { names = readdirSync(MEMOS_URL) } catch { return [] }
  const out = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const data = readJsonUrl(new URL(name, MEMOS_URL), null)
    if (!data || !data.id) continue
    out.push({
      id: data.id,
      title: String(data.title || '').slice(0, 6) || '未命名',
      content: String(data.content || ''),
      createdAt: data.createdAt || '',
      updatedAt: data.updatedAt || '',
    })
  }
  out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  return out
}

function readMemo(id) {
  return readJsonUrl(memoUrl(id), null)
}

async function memoPost(req, res) {
  let body
  try {
    body = await readJson(req)
  } catch {
    return sendJson(res, 400, { error: 'bad json' })
  }
  const action = String(body && body.action || 'save')
  if (action === 'delete') {
    const id = safeId(body && body.id)
    if (!id) return sendJson(res, 400, { error: 'bad id' })
    try {
      rmSync(memoUrl(id), { force: true })
      return sendJson(res, 200, { ok: true, id })
    } catch (error) {
      return sendJson(res, 500, { error: String((error && error.message) || error).slice(0, 160) })
    }
  }
  if (action === 'rename') {
    const id = safeId(body && body.id)
    if (!id) return sendJson(res, 400, { error: 'bad id' })
    const existing = readMemo(id)
    if (!existing) return sendJson(res, 404, { error: 'memo not found' })
    const title = String(body && body.title || '').trim().slice(0, 6) || '未命名'
    const memo = { ...existing, title, updatedAt: new Date().toISOString() }
    writeJsonUrl(memoUrl(id), memo)
    return sendJson(res, 200, { ok: true, memo })
  }
  if (action !== 'save') return sendJson(res, 400, { error: 'bad action' })

  ensureDirs()
  const id = safeId(body && body.id) || 'memo-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
  const existing = readMemo(id)
  const content = String(body && body.content || '').slice(0, 200000)
  const title = String(body && body.title || (existing && existing.title) || '').slice(0, 6) || '未命名'
  // 作者记录：这次保存是谁写的（user=对方，assistant=她），用于让她知道纸的来龙去脉，但不显示在纸上
  const author = body && body.author === 'assistant' ? 'assistant' : 'user'
  const oldContent = (existing && typeof existing.content === 'string') ? existing.content : ''
  const prevEvents = (existing && Array.isArray(existing.events)) ? existing.events : []
  let delta = ''
  let edited = false
  if (oldContent && content.startsWith(oldContent)) {
    // 纯追加：delta 就是这次新写上去的部分
    delta = content.slice(oldContent.length)
  } else if (oldContent) {
    // 不是纯追加（中间改动或删减）：无法精确归属，记录一次「修改」
    edited = true
  } else {
    delta = content
  }
  const events = prevEvents.slice(-200)
  if (edited || delta.trim()) {
    events.push({ author, text: delta.trim().slice(0, 2000), edited: !!edited, at: new Date().toISOString() })
  }
  const memo = {
    id,
    title,
    content,
    events,
    createdAt: String((body && body.createdAt) || (existing && existing.createdAt) || new Date().toISOString()),
    updatedAt: new Date().toISOString(),
  }
  writeJsonUrl(memoUrl(id), memo)
  return sendJson(res, 200, { ok: true, memo })
}

// 她写纸上：独立接口，严格 JSON 输出续写内容，不再依赖聊天里的魔法标记。
async function memoWrite(ctx, req, res) {
  let body
  try {
    body = await readJson(req)
  } catch {
    return sendJson(res, 400, { error: 'bad json' })
  }
  const id = safeId(body && body.id)
  if (!id) return sendJson(res, 400, { error: 'bad id' })
  const existing = readMemo(id)
  if (!existing) return sendJson(res, 404, { error: 'memo not found' })
  const instruction = String(body && body.instruction || '').trim().slice(0, 500)
  const cfg = tune()
  const memory = cleanNotes(body && body.notes)
  const history = normMessages(body && body.messages).slice(-cfg.historyTurns)
  const { provider, model } = auxVoiceSelection(cfg)
  const events = Array.isArray(existing.events) ? existing.events.slice(-30) : []
  const eventText = events.map((e) => {
    const who = e.author === 'assistant' ? '你自己（我）' : '对方'
    return `${who}写了：${String(e.text || '').trim().slice(0, 300)}`
  }).join('\n')
  const currentText = String(existing.content || '').trim().slice(0, 12000)

  const system = promptText().replace('{memory}', memoryBlock(memory)) +
    `\n\n你和朋友正在共同写一张便签纸。你现在要往纸上续写一段。\n\n【这张纸的来龙去脉】\n${eventText || '（这张纸还没有内容）'}\n\n【当前纸上全文】\n${currentText || '（空白）'}\n\n【续写要求】\n· 接着纸上的内容往下写，用你自己的口吻，短句，别写成范文，别总结，别用「然而」「仿佛」。\n· 只写一小段（一两句），写不动就写到这句为止。\n· 你写的是新内容，绝不能复述、重复或抄写纸上已有的任何文字。\n· 如果对方明确说了想写什么方向，就顺着那个方向。\n\n只输出你要写到纸上的那段文字，不要引号、不要任何前缀、不要解释。`

  const recent = history.slice(-12).map((m) => {
    const role = m.role === 'user' ? '对方' : '你'
    return `${role}：${m.content}`
  }).join('\n')
  const userContent = [{ type: 'text', text: `对方说：${instruction || '（没具体说，你顺着往下写）'}\n\n最近聊天：\n${recent}` }]

  const abort = new AbortController()
  req.on('close', () => abort.abort())

  try {
    let text = ''
    for await (const chunk of ctx.llm.stream({
      provider,
      model,
      system,
      messages: [{ role: 'user', content: userContent }],
      temperature: 0.8,
      maxTokens: 300,
      reasoningEffort: 'low',
      signal: abort.signal,
    })) {
      if (isText(chunk)) text += chunk.text
    }
    const written = text.replace(/^["'「」\s]+|["'「」\s]+$/g, '').trim().slice(0, 4000)
    if (!written) return sendJson(res, 200, { written: '' })
    // 兜底：中继偶尔会把请求处理坏（返回代码助手的默认模板话），这类内容不能落到便签上
    if (/请说明具体任务|贴出代码|报错信息|先看懂上下文|改完给出验证结果|请提供(?:具体|相关|更多)?的?(?:任务|代码|报错)/.test(written)) {
      return sendJson(res, 200, { written: '', dropped: true })
    }
    const merged = currentText ? currentText.replace(/\s+$/, '') + '\n\n' + written : written
    const events2 = events.concat([{ author: 'assistant', text: written, edited: false, at: new Date().toISOString() }]).slice(-200)
    const memo = {
      ...existing,
      content: merged,
      title: String(existing.title || '').slice(0, 6) || '未命名',
      events: events2,
      updatedAt: new Date().toISOString(),
    }
    writeJsonUrl(memoUrl(id), memo)
    return sendJson(res, 200, { written, memo })
  } catch (error) {
    return sendJson(res, 500, { error: String((error && error.message) || error).slice(0, 160) })
  }
}

// ---------- 画板 ----------

function drawingUrl(id) {
  return new URL(`${id}.json`, DRAWINGS_URL)
}

function loadDrawing(id) {
  const d = readJsonUrl(drawingUrl(id), null)
  if (d && typeof d === 'object') {
    return {
      id: String(d.id || id),
      title: typeof d.title === 'string' ? d.title : '',
      strokes: Array.isArray(d.strokes) ? d.strokes : [],
      createdAt: typeof d.createdAt === 'string' ? d.createdAt : '',
      updatedAt: typeof d.updatedAt === 'string' ? d.updatedAt : '',
    }
  }
  return null
}

function listDrawings() {
  ensureDirs()
  let names = []
  try { names = readdirSync(DRAWINGS_URL) } catch { return [] }
  const out = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const d = readJsonUrl(new URL(name, DRAWINGS_URL), null)
    if (!d || !d.id) continue
    out.push({
      id: d.id,
      title: typeof d.title === 'string' ? d.title : '',
      strokes: Array.isArray(d.strokes) ? d.strokes.length : 0,
      createdAt: d.createdAt || '',
      updatedAt: d.updatedAt || '',
    })
  }
  out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  return out
}

// 把她给的图形指令转成带手抖的笔迹（她决定画什么，引擎保证画得出来）
function shapeToStroke(shape) {
  // 图形库：circle / line / dot / triangle / flower
  const kind = String(shape && shape.kind || 'circle')
  const cx = Number(shape && shape.x) || 0.5
  const cy = Number(shape && shape.y) || 0.5
  const r = Math.min(0.4, Math.max(0.03, Number(shape && shape.r) || 0.15))
  const jitter = (p, amp) => p + (Math.random() - 0.5) * amp
  const pts = []
  const N = 36
  if (kind === 'circle') {
    for (let i = 0; i <= N; i++) {
      const a = (i / N) * Math.PI * 2
      pts.push([jitter(cx + Math.cos(a) * r, 0.012), jitter(cy + Math.sin(a) * r, 0.012)])
    }
  } else if (kind === 'line') {
    const x2 = Number(shape.x2) || (cx + r)
    const y2 = Number(shape.y2) || cy
    for (let i = 0; i <= 12; i++) {
      const t = i / 12
      pts.push([jitter(cx + (x2 - cx) * t, 0.008), jitter(cy + (y2 - cy) * t, 0.008)])
    }
  } else if (kind === 'dot') {
    pts.push([cx, cy])
  } else if (kind === 'triangle') {
    const corners = [
      [cx, cy - r],
      [cx + r * 0.9, cy + r * 0.7],
      [cx - r * 0.9, cy + r * 0.7],
    ]
    corners.forEach(([x, y]) => pts.push([x, y]))
    pts.push(corners[0])
  } else if (kind === 'flower') {
    for (let p = 0; p < 6; p++) {
      const a = (p / 6) * Math.PI * 2
      pts.push([jitter(cx + Math.cos(a) * r, 0.01), jitter(cy + Math.sin(a) * r, 0.01)])
      pts.push([cx, cy])
    }
  }
  return {
    kind: 'shape',
    shape: kind,
    points: pts,
    color: '#6f9ed9',
    size: 3,
    author: 'assistant',
    ts: Date.now(),
  }
}

// 她画一笔：把画布截图 + 用户指令喂给她，她输出图形指令，后端转笔迹
async function drawAi(ctx, req, res) {
  let body
  try {
    body = await readJson(req)
  } catch {
    return sendJson(res, 400, { error: 'bad json' })
  }
  const id = safeId(body && body.id)
  if (!id) return sendJson(res, 400, { error: 'bad id' })
  const existing = loadDrawing(id) || { id, strokes: [], createdAt: new Date().toISOString(), updatedAt: '' }
  const instruction = String(body && body.instruction || '').trim().slice(0, 500)
  const image = typeof body.image === 'string' && body.image.startsWith('data:image/') ? body.image : ''
  const cfg = tune()
  const memory = cleanNotes(body && body.notes)
  const history = normMessages(body && body.messages).slice(-cfg.historyTurns)
  const { provider, model } = auxVoiceSelection(cfg)

  const system = promptText().replace('{memory}', memoryBlock(memory)) +
    `\n\n你和朋友正在共用一张画板。对方可能画了一些东西，现在轮到你画一笔。\n\n你只能画这些简单图形之一：circle（圆）、line（直线）、dot（点）、triangle（三角形）、flower（花）。\n\n画布坐标都是 0~1：x 从左到右，y 从上到下。\n\n只输出一个 JSON 对象，不要任何其他文字：\n{"say":"用你自己的口吻说一句正在画什么","shape":{"kind":"circle","x":0.5,"y":0.5,"r":0.15}}\n其中 line 需要 x2、y2；其他图形只要 x、y、r。say 是 8~20 个字。`

  const recent = history.slice(-12).map((m) => {
    const role = m.role === 'user' ? '对方' : '你'
    return `${role}：${m.content}`
  }).join('\n')
  const userContent = [{ type: 'text', text: `对方说：${instruction || '（没具体说，你顺着画）'}\n\n最近聊天：\n${recent}` }]
  if (image) userContent.push({ type: 'image_url', image_url: { url: image } })

  const abort = new AbortController()
  req.on('close', () => abort.abort())

  try {
    let text = ''
    for await (const chunk of ctx.llm.stream({
      provider,
      model,
      system,
      messages: [{ role: 'user', content: userContent }],
      temperature: 0.7,
      maxTokens: 120,
      reasoningEffort: 'low',
      signal: abort.signal,
    })) {
      if (isText(chunk)) text += chunk.text
    }
    let say = ''
    let shape = null
    try {
      const obj = parseJson(text)
      if (typeof obj.say === 'string') say = obj.say.trim().slice(0, 60)
      if (obj.shape && typeof obj.shape.kind === 'string') shape = obj.shape
    } catch {}
    if (!shape) shape = { kind: 'dot', x: 0.5, y: 0.5, r: 0.08 }
    const stroke = shapeToStroke(shape)
    const strokes = existing.strokes.concat([stroke]).slice(-2000)
    const drawing = { ...existing, strokes, updatedAt: new Date().toISOString() }
    writeJsonUrl(drawingUrl(id), drawing)
    return sendJson(res, 200, { stroke, say, drawing })
  } catch (error) {
    return sendJson(res, 500, { error: String((error && error.message) || error).slice(0, 160) })
  }
}

async function drawingPost(req, res) {
  let body
  try {
    body = await readJson(req)
  } catch {
    return sendJson(res, 400, { error: 'bad json' })
  }
  const action = String(body && body.action || 'save')
  if (action === 'delete') {
    const id = safeId(body && body.id)
    if (!id) return sendJson(res, 400, { error: 'bad id' })
    try {
      rmSync(drawingUrl(id), { force: true })
      return sendJson(res, 200, { ok: true, id })
    } catch (error) {
      return sendJson(res, 500, { error: String((error && error.message) || error).slice(0, 160) })
    }
  }
  if (action === 'rename') {
    const id = safeId(body && body.id)
    if (!id) return sendJson(res, 400, { error: 'bad id' })
    const existing = loadDrawing(id)
    if (!existing) return sendJson(res, 404, { error: 'drawing not found' })
    const title = String(body && body.title || '').trim().slice(0, 12) || '未命名'
    const drawing = { ...existing, title, updatedAt: new Date().toISOString() }
    writeJsonUrl(drawingUrl(id), drawing)
    return sendJson(res, 200, { ok: true, drawing })
  }
  if (action !== 'save') return sendJson(res, 400, { error: 'bad action' })
  ensureDirs()
  const id = safeId(body && body.id) || 'draw-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
  const existing = loadDrawing(id)
  const strokes = Array.isArray(body && body.strokes) ? body.strokes.slice(0, 2000) : (existing ? existing.strokes : [])
  const title = typeof body && typeof body.title === 'string' ? body.title.trim().slice(0, 12) : (existing ? existing.title : '')
  const drawing = {
    id,
    title: title || '未命名',
    strokes,
    createdAt: String((body && body.createdAt) || (existing && existing.createdAt) || new Date().toISOString()),
    updatedAt: new Date().toISOString(),
  }
  writeJsonUrl(drawingUrl(id), drawing)
  return sendJson(res, 200, { ok: true, drawing })
}

// ---------- 散步地图：从 OSM 拉矢量地形，转成简笔画线稿 ----------
// 定位：不是地图工具，是一张「走过才显现」的速写纸。
// 只取 building / highway / waterway / bridge 四类，输出扁平坐标，方便前端画线。

function mapCacheUrl(lat, lon, radius) {
  const key = `${lat.toFixed(3)}_${lon.toFixed(3)}_${radius}`
  return new URL(`${key}.json`, MAP_CACHE_URL)
}

// Overpass 在部分节点返回 406（缺 UA / 负载过重），多节点依次兜底
const OVERPASS_NODES = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
]

async function fetchOverpass(query) {
  let lastErr = ''
  for (const node of OVERPASS_NODES) {
    try {
      const res = await fetch(node, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'xiaomiao-companion/1.0 (personal use)',
          Accept: 'application/json',
        },
        body: 'data=' + encodeURIComponent(query),
        signal: AbortSignal.timeout(60000),
      })
      if (!res.ok) { lastErr = `HTTP ${res.status} from ${node}`; continue }
      const text = await res.text()
      if (!text.trim().startsWith('{')) { lastErr = 'non-json from ' + node; continue }
      return JSON.parse(text)
    } catch (e) {
      lastErr = String((e && e.message) || e)
    }
  }
  throw new Error('地图数据获取失败：' + lastErr)
}

// 把 OSM 元素压成前端能直接画的线：[[lon,lat],...]
function toMapShapes(obj, lat, lon) {
  const shapes = { roads: [], buildings: [], water: [], bridges: [] }
  const els = Array.isArray(obj && obj.elements) ? obj.elements : []
  const norm = (geom) => (Array.isArray(geom) ? geom.map((p) => [Number(p.lon), Number(p.lat)]) : null)

  for (const e of els) {
    if (!e || !Array.isArray(e.geometry)) continue
    const t = e.tags || {}
    const line = norm(e.geometry)
    if (!line || line.length < 2) continue
    if (t.bridge === 'yes' || t.man_made === 'bridge') { shapes.bridges.push(line); continue }
    if (t.waterway) { shapes.water.push(line); continue }
    if (t.highway) {
      // 主路更粗，小路更细；前端按键值区分线宽
      const cls = t.highway === 'primary' || t.highway === 'trunk' ? 2
        : t.highway === 'secondary' ? 1
        : 0
      shapes.roads.push({ line, cls })
      continue
    }
    if (t.building) { shapes.buildings.push(line); continue }
  }
  return {
    center: { lat, lon },
    shapes,
    count: { roads: shapes.roads.length, buildings: shapes.buildings.length, water: shapes.water.length, bridges: shapes.bridges.length },
  }
}

async function mapData(url) {
  const lat = Number(url.searchParams.get('lat'))
  const lon = Number(url.searchParams.get('lon'))
  const radius = Math.max(200, Math.min(Number(url.searchParams.get('r')) || 800, 2000))
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return jsonResponse({ error: 'bad position' }, 400)
  }

  const cache = mapCacheUrl(lat, lon, radius)
  if (url.searchParams.get('fresh') !== '1') {
    const hit = readJsonUrl(cache, null)
    if (hit) return jsonResponse({ ...hit, cached: true })
  }

  const query = `[out:json][timeout:60];
(
  way["building"](around:${radius},${lat},${lon});
  way["highway"](around:${radius},${lat},${lon});
  way["waterway"](around:${radius},${lat},${lon});
  way["bridge"](around:${radius},${lat},${lon});
);
out geom;`

  try {
    const obj = await fetchOverpass(query)
    const data = toMapShapes(obj, lat, lon)
    try { writeJsonUrl(cache, { ...data, cachedAt: new Date().toISOString() }) } catch {}
    return jsonResponse(data)
  } catch (e) {
    // 拉取失败时，尽量给上次缓存，别让页面白屏
    const hit = readJsonUrl(cache, null)
    if (hit) return jsonResponse({ ...hit, cached: true, stale: true })
    return jsonResponse({ error: String((e && e.message) || e).slice(0, 200) }, 502)
  }
}

// ---------- 相册：收藏珍贵图片 + 配文，共同回忆 ----------
// 图片复用 images 目录（saveImage/imageFile 的 hash 存储），相册条目只存元数据。

function albumUrl(id) {
  return new URL(`${id}.json`, ALBUMS_URL)
}

function listAlbums() {
  ensureDirs()
  let names = []
  try { names = readdirSync(ALBUMS_URL) } catch { return [] }
  const out = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const data = readJsonUrl(new URL(name, ALBUMS_URL), null)
    if (!data || !data.id || !data.hash) continue
    out.push({
      id: data.id,
      hash: data.hash,
      caption: String(data.caption || ''),
      createdAt: data.createdAt || '',
      updatedAt: data.updatedAt || '',
    })
  }
  out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  return out
}

async function albumPost(req, res) {
  let body
  try {
    body = await readJson(req)
  } catch {
    return sendJson(res, 400, { error: 'bad json' })
  }
  const action = String(body && body.action || 'save')
  if (action === 'delete') {
    const id = safeId(body && body.id)
    if (!id) return sendJson(res, 400, { error: 'bad id' })
    try {
      rmSync(albumUrl(id), { force: true })
      return sendJson(res, 200, { ok: true, id })
    } catch (error) {
      return sendJson(res, 500, { error: String((error && error.message) || error).slice(0, 160) })
    }
  }
  if (action === 'edit') {
    const id = safeId(body && body.id)
    if (!id) return sendJson(res, 400, { error: 'bad id' })
    const existing = readJsonUrl(albumUrl(id), null)
    if (!existing) return sendJson(res, 404, { error: 'album not found' })
    const caption = String(body && body.caption || '').trim().slice(0, 2000)
    const album = { ...existing, caption, updatedAt: new Date().toISOString() }
    writeJsonUrl(albumUrl(id), album)
    return sendJson(res, 200, { ok: true, album })
  }
  if (action !== 'save') return sendJson(res, 400, { error: 'bad action' })

  ensureDirs()
  // 图片来源：已是服务器上的 hash，或新传的 base64 dataUrl
  let hash = String(body && body.hash || '').replace(/[^a-f0-9]/gi, '')
  if (!hash && body && typeof body.dataUrl === 'string' && body.dataUrl.startsWith('data:image/')) {
    hash = saveImage(body.dataUrl)
  }
  if (!hash || !imageFile(hash)) return sendJson(res, 400, { error: 'bad image' })

  const id = safeId(body && body.id) || 'album-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
  const existing = readJsonUrl(albumUrl(id), null)
  const caption = String(body && body.caption || (existing && existing.caption) || '').trim().slice(0, 2000)
  const album = {
    id,
    hash,
    caption,
    createdAt: String((body && body.createdAt) || (existing && existing.createdAt) || new Date().toISOString()),
    updatedAt: new Date().toISOString(),
  }
  writeJsonUrl(albumUrl(id), album)
  return sendJson(res, 200, { ok: true, album })
}

// 散步纸：前端定时把本地点集同步上来，服务器做合并去重。
async function walkPost(req, res) {
  let body
  try {
    body = await readJson(req)
  } catch {
    return sendJson(res, 400, { error: 'bad json' })
  }
  try {
    const incoming = cleanTrail(body && body.points)
    const action = String(body && body.action || 'merge')
    let points
    if (action === 'replace') {
      points = writeTrail(incoming)
    } else {
      points = writeTrail(mergeTrail(readTrail(), incoming))
    }
    return sendJson(res, 200, { ok: true, points, count: points.length })
  } catch (error) {
    return sendJson(res, 500, { error: String((error && error.message) || error).slice(0, 160) })
  }
}

// 聊天背景：上传/清除（图片存 images 目录，记录 hash 供多设备同步）
async function chatBgPost(req, res) {
  let body
  try {
    body = await readJson(req)
  } catch {
    return sendJson(res, 400, { error: 'bad json' })
  }
  const action = String(body && body.action || 'set')
  if (action === 'clear') {
    writeJsonUrl(CHAT_BG_URL, { hash: '' })
    return sendJson(res, 200, { ok: true, hash: '' })
  }
  const url = body && typeof body.image === 'string' ? body.image : ''
  if (!url.startsWith('data:image/')) return sendJson(res, 400, { error: 'bad image' })
  const hash = saveImage(url)
  if (!hash) return sendJson(res, 400, { error: 'save failed' })
  writeJsonUrl(CHAT_BG_URL, { hash })
  return sendJson(res, 200, { ok: true, hash })
}

// 中国象棋：她解释 AI 的下一步，行为和话语一起放
async function xqSay(ctx, req, res) {
  let body
  try {
    body = await readJson(req)
  } catch {
    return sendJson(res, 400, { error: 'bad json' })
  }
  const board = String(body && body.board || '').slice(0, 4000)
  const move = String(body && body.move || '').slice(0, 40)
  const check = body && body.check
  const captured = String(body && body.captured || '').slice(0, 12)
  if (!board) return sendJson(res, 400, { error: 'bad params' })

  // 只在有确定事件（吃子/将军）时才让她开口，避免自由棋评瞎说
  const isCapturedSelf = captured && captured.startsWith('self:')
  const isCapturedOther = captured && !isCapturedSelf
  const isCheckSelf = check === 'self'
  const isCheckOther = check === true
  if (!isCapturedSelf && !isCapturedOther && !isCheckSelf && !isCheckOther) {
    return sendJson(res, 200, { say: '' })
  }

  const cfg = tune()
  const memory = cleanNotes(body && body.notes)
  const history = normMessages(body && body.messages).slice(-cfg.historyTurns)
  const { provider, model } = auxVoiceSelection(cfg)

  let event = ''
  if (isCheckSelf) event = '你刚刚被对方将军了（你的黑方王被将）'
  else if (isCheckOther) event = '你这一步将军了对方（红方的王被将）'
  else if (isCapturedSelf) event = `你的一个${captured.slice(5)}被对方吃掉了`
  else if (isCapturedOther) event = `你这一步吃掉了对方的一个${captured}`

  const system = promptText().replace('{memory}', memoryBlock(memory)) +
    `\n\n你和朋友正在下中国象棋，你执黑，对方执红。刚才这一步发生了一件事：${event}。\n\n你只用你自己的口吻说一句简短的话（8~15 个字）回应这件事。禁止谈别的、禁止点评棋局、禁止编造棋谱和局势。\n\n只输出这一句话，不要引号、不要任何前缀。`

  const recent = history.slice(-12).map((m) => {
    const role = m.role === 'user' ? '对方' : '你'
    return `${role}：${m.content}`
  }).join('\n')

  const abort = new AbortController()
  req.on('close', () => abort.abort())

  try {
    let text = ''
    for await (const chunk of ctx.llm.stream({
      provider,
      model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: `最近聊天：\n${recent}\n\n刚才这件事是：${event}。说一句简短回应。` }] }],
      temperature: 0.7,
      maxTokens: 80,
      reasoningEffort: 'low',
      signal: abort.signal,
    })) {
      if (isText(chunk)) text += chunk.text
    }
    const say = text.replace(/^["'「」\s]+|["'「」\s]+$/g, '').trim().slice(0, 60)
    return sendJson(res, 200, { say })
  } catch (error) {
    return sendJson(res, 500, { error: String((error && error.message) || error).slice(0, 160) })
  }
}

// 中国象棋终局结算：她用一句话总结结果
async function xqOver(ctx, req, res) {
  let body
  try {
    body = await readJson(req)
  } catch {
    return sendJson(res, 400, { error: 'bad json' })
  }
  const winner = ['user', 'assistant', 'draw'].includes(body && body.winner) ? body.winner : 'draw'
  const cfg = tune()
  const memory = cleanNotes(body && body.notes)
  const history = normMessages(body && body.messages).slice(-cfg.historyTurns)
  const { provider, model } = auxVoiceSelection(cfg)

  const resultText = winner === 'user'
    ? '你输了，对方赢了'
    : winner === 'assistant'
      ? '你赢了，对方输了'
      : '和棋'

  const system = promptText().replace('{memory}', memoryBlock(memory)) +
    `\n\n你和对方刚下完一局中国象棋。结果是：${resultText}。\n\n你用你自己的口吻说一句收尾的话，自然一点，别念规则、别报结果、别总结。赢了别太得意，输了别嘴硬。\n\n只输出这一句话，不要引号、不要任何前缀。`

  const recent = history.slice(-12).map((m) => {
    const role = m.role === 'user' ? '对方' : '你'
    return `${role}：${m.content}`
  }).join('\n')

  const abort = new AbortController()
  req.on('close', () => abort.abort())

  try {
    let text = ''
    for await (const chunk of ctx.llm.stream({
      provider,
      model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: `最近聊天：\n${recent}\n\n请说一句收尾的话。` }] }],
      temperature: 0.8,
      maxTokens: 80,
      reasoningEffort: 'low',
      signal: abort.signal,
    })) {
      if (isText(chunk)) text += chunk.text
    }
    const say = text.replace(/^["'「」\s]+|["'「」\s]+$/g, '').trim().slice(0, 60)
    return sendJson(res, 200, { say })
  } catch (error) {
    return sendJson(res, 500, { error: String((error && error.message) || error).slice(0, 160) })
  }
}

function normMessages(list) {
  return (Array.isArray(list) ? list : [])
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .slice(-MAX_STORED_MESSAGES)
}

// 过滤游戏心声和测试消息，用于记忆/事件卡，避免棋局细节、测试内容污染长期记忆；聊天短期上下文保留
function normRealMessages(list) {
  return normMessages(list).filter((m) => !(m && m.meta && m.meta.game) && !isTestMessage(m))
}

function mergeByKey(existing, incoming) {
  const seen = new Set()
  const out = []
  for (const m of (Array.isArray(existing) ? existing : [])) {
    const key = (m && m.ts || '') + '|' + (m && m.role) + '|' + (m && m.content)
    seen.add(key)
    out.push(m)
  }
  for (const m of (Array.isArray(incoming) ? incoming : [])) {
    const key = (m && m.ts || '') + '|' + (m && m.role) + '|' + (m && m.content)
    if (!seen.has(key)) { seen.add(key); out.push(m) }
  }
  return out
}

// 把聊天里发的图片存成文件，返回 hash（聊天记录里只存 hash）
function saveImage(dataUrl) {
  try {
    const m = String(dataUrl).match(/^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i)
    if (!m) return ''
    const mime = m[1].toLowerCase()
    const ext = mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : mime.includes('gif') ? 'gif' : 'jpg'
    const buf = Buffer.from(m[2], 'base64')
    const hash = createHash('sha256').update(String(dataUrl)).digest('hex')
    mkdirSync(IMAGES_URL, { recursive: true })
    writeFileSync(new URL(`${hash}.${ext}`, IMAGES_URL), buf)
    return hash
  } catch { return '' }
}

function imageFile(hash) {
  const h = String(hash || '').replace(/[^a-f0-9]/gi, '')
  if (!/^[a-f0-9]{64}$/i.test(h)) return null
  for (const ext of ['jpg', 'png', 'webp', 'gif']) {
    try {
      const url = new URL(`${h}.${ext}`, IMAGES_URL)
      if (existsSync(url)) return { url, type: ext === 'jpg' ? 'image/jpeg' : `image/${ext}` }
    } catch {}
  }
  return null
}

function saveThread(body) {
  ensureDirs()
  // 存档剔除游戏心声：短期接话靠前端会话内 history，长期存档不落棋局细节
  const incoming = normRealMessages(body && body.messages)
  // 重生成：被否掉的那几版要真正从存档里删掉，否则并集会把它们留下来。
  // 前端把它们的 ts 报上来，这里按 ts + 内容精确剔除。
  const dropped = (Array.isArray(body && body.dropped) ? body.dropped : [])
    .map((x) => ({ ts: x && x.ts, content: String((x && x.content) || '') }))
    .filter((x) => x.ts)
  const threadId = safeId(body && body.threadId) || 'thread-' + Date.now()
  // 分片存储：新消息只追加进当前段；去重与墓碑在存储层完成（语义与旧版一致）。
  // 注意：这里不再把整份历史读出来重写，因此不会因文件大而越来越慢/越容易写坏。
  const hasIncoming = incoming.length > 0
  const hasMetaPatch = !!(body && body.title) || (body && body.notes) || (body && body.createdAt) || dropped.length > 0
  // 空对话且没有任何有效内容：不落盘，避免归档里堆 0 条的
  if (!hasIncoming && !hasMetaPatch) {
    const existing = readThread(threadId)
    return {
      threadId,
      title: String((existing && existing.title) || '').slice(0, 40) || '未命名',
      notes: cleanNotes(existing && existing.notes),
      notesRev: String((existing && existing.notesRev) || ''),
      messages: [],
      createdAt: String((existing && existing.createdAt) || new Date().toISOString()),
      updatedAt: new Date().toISOString(),
    }
  }
  // 记忆保护：
  // 1) 只补丁 dropped/title 的调用方（删一条消息、改标题、写墓碑）不该顺手把 notes 清空；
  //    空 notes 只有在显式 clearNotes: true 时才允许写入。
  // 2) 乐观锁 notesRev：客户端基于旧版本（旧标签页/手机里残留的 localStorage）发来的非空
  //    notes 不覆盖服务端，防止旧记忆把新记忆冲掉（2026-12-17 真踩过：旧笔记冲回只剩两条）。
  const existingMeta = readThread(threadId)
  const existingNotes = cleanNotes(existingMeta && existingMeta.notes)
  const existingRev = String((existingMeta && existingMeta.notesRev) || '')
  const incomingNotes = cleanNotes(body && body.notes)
  const notesEmpty = FIELDS.every((f) => !(incomingNotes[f] || []).length)
  const clearNotes = !!(body && body.clearNotes)
  const sameNotes = JSON.stringify(incomingNotes) === JSON.stringify(existingNotes)
  const hasRev = !!(body && typeof body.notesRev === 'string')
  const stale = !clearNotes && !notesEmpty && !sameNotes && (!hasRev || body.notesRev !== existingRev)
  let notes = existingNotes
  let notesRev = existingRev
  if (clearNotes) {
    notes = incomingNotes
    notesRev = new Date().toISOString()
  } else if (!stale && !notesEmpty && !sameNotes) {
    notes = incomingNotes
    notesRev = new Date().toISOString()
  }
  THREAD_STORE.appendMessages(
    THREADS_DIR,
    threadId,
    incoming,
    {
      title: body && body.title,
      notes,
      notesRev,
      createdAt: body && body.createdAt,
      // 墓碑清单：被删掉的消息，永远不许再合并回来。只留最近 200 条。
      dropped,
    },
    { segMax: threadMaxMessages() },
  )
  // 主对话保护：只有当 primary 还没钉住、或这次存的正好是 primary 时，才允许更新 current 指针。
  // 这样测试/工具里存任何临时对话（threadId 与 primary 不同），都不会把用户正在用的对话切走。
  {
    const pid = ensurePrimary()
    if (!pid) {
      // 还没有主对话：把这次当成主对话钉下来（通常是用户第一次正常聊）
      writePrimaryId(threadId)
      writeJsonUrl(CURRENT_URL, { threadId })
    } else if (pid === threadId) {
      writeJsonUrl(CURRENT_URL, { threadId })
    }
    // pid !== threadId：临时/测试对话，只落盘它自己，绝不碰 current
  }
  // 只回读最近一小段给调用方；事件卡压缩走增量，绝不在这里拼全量（否则每次保存都卡 ~2 秒）。
  const recent = THREAD_STORE.readRecentMessages(THREADS_DIR, threadId, 80)
  return {
    threadId,
    title: String((body && body.title) || '').slice(0, 40) || '未命名',
    notes,
    notesRev,
    messages: recent,
    dropped,
    createdAt: String((body && body.createdAt) || ''),
    updatedAt: new Date().toISOString(),
  }
}

function loadCurrent() {
  const pointer = readJsonUrl(CURRENT_URL, null)
  if (!pointer || !pointer.threadId) return null
  const id = safeId(pointer.threadId)
  if (!id) return null
  return readThread(id)
}

// ---------- 主对话保护 ----------
// 目的：无论在测试/工具里怎么存临时对话，都不能把用户的 current 指针从「主对话」挪走。
// 机制不依赖人记得：saveThread 里硬性拦截 + 服务启动时自愈。
function readPrimaryId() {
  try {
    const d = readJsonUrl(PRIMARY_URL, null)
    return d && safeId(d.threadId) ? safeId(d.threadId) : ''
  } catch { return '' }
}
function writePrimaryId(id) {
  const sid = safeId(id)
  if (!sid) return
  try { writeJsonUrl(PRIMARY_URL, { threadId: sid, pinnedAt: new Date().toISOString() }) } catch {}
}
// 确保 primary 已记录：只认「之前钉过的」或「当前指针指向的、有内容的对话」。
// 绝不把测试临时对话（没被 current 指过）当成 primary。
function ensurePrimary() {
  let pid = readPrimaryId()
  if (pid) return pid
  const pointer = readJsonUrl(CURRENT_URL, null)
  const cur = pointer && safeId(pointer.threadId)
  if (!cur) return ''
  // 只有当前指针指向的对话确实有消息，才把它当成主对话钉下来
  try {
    const t = readThread(cur)
    if (t && Array.isArray(t.messages) && t.messages.length > 0) {
      writePrimaryId(cur)
      return cur
    }
  } catch {}
  return ''
}

function listThreads() {
  ensureDirs()
  // 兼容「新分片目录」与「旧单文件」；同 id 只留最完整的一份。
  return THREAD_STORE.listThreadRecords(THREADS_DIR)
}

// ---------- 切气泡 ----------

// 用户不喜欢黄豆脸 emoji，而且华为手机上有些新 emoji 显示成方块。
// prompt 里已经要求不用，但模型偶尔仍会冒出来，这里做最后一道硬过滤。
// 包括：黄豆脸（😅🤣😂😭🙃😬等）+ 华为易缺字的新 emoji（🥲🫠🥹🫡🪿等）。
const BLOCKED_EMOJI = /[\u{1F600}-\u{1F64F}\u{1F900}-\u{1F9FF}\u{1FA70}-\u{1FAFF}\u{1F300}-\u{1F5FF}\u{2600}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/gu
// 可爱的颜文字里常见的符号（ω・∀≧≦°º✧♡☆等）要保留，别误删。
const KEEP_KAOMOJI = /[\u00B0\u00BA\u30FB\uFF65\u2200\u2266\u2267\uFF5E~\u2661\u2665\u266A\u266B\u2606\u2605\u263A\u263B\u2665\u2661\u2736\u273F\uFF9E\uFF9F]/u

function stripBlockedEmoji(s) {
  return s.replace(BLOCKED_EMOJI, (m) => (KEEP_KAOMOJI.test(m) ? m : ''))
}

function cleanBubble(raw) {
  let s = String(raw || '')
  s = s.replace(/^\s*(?:[-*•·—]|\d+[.、)])\s+/, '')
  s = s.replace(/\*\*|`|#/g, '')
  s = stripBlockedEmoji(s)
  s = s.replace(/[ \t]+/g, ' ').trim()
  s = s.replace(/[。，,；;、：:]+$/, '').trim()
  if (s === '嗯') s = '嗯嗯'
  // 罗马音猫叫语音念出来很怪（"nya" 会被读成英文/奇怪音），统一换成「喵」
  s = s.replace(/nya+a*~*/gi, '喵').replace(/\s{2,}/g, ' ').trim()
  return s
}

function splitLong(s, limit = 52) {
  const parts = []
  let rest = s
  while (rest.length > limit) {
    const window = rest.slice(0, limit)
    let cut = Math.max(
      window.lastIndexOf('，'),
      window.lastIndexOf(','),
      window.lastIndexOf('；'),
      window.lastIndexOf(';'),
      window.lastIndexOf('、'),
    )
    if (cut < limit / 2) cut = limit
    // 切点若落在引号内部，回退到引号之前，别劈开引号对
    cut = backOffQuote(rest, cut, Math.floor(limit / 2))
    const head = rest.slice(0, cut).replace(/[，,；;、 ]+$/, '')
    if (head) parts.push(head)
    rest = rest.slice(cut).replace(/^[，,；;、 ]+/, '')
  }
  if (rest.trim()) parts.push(rest.trim())
  return parts.length ? parts : [s]
}

export class Splitter {
  constructor(soft = 24, hard = 38) {
    this.buf = ''
    this.soft = soft
    this.hard = hard
    this.pendingEllipsis = false
  }
  push(text) {
    const out = []
    for (const ch of text) {
      // 省略号串（……）结束：先把缓冲（含整串 …）发出去，再开始下一句
      if (this.pendingEllipsis && ch !== '…') {
        this.pendingEllipsis = false
        const b = cleanBubble(this.buf)
        this.buf = ''
        if (b) out.push(...splitLong(b))
      }
      this.buf += ch
      // 遇到省略号先不切，等确认整串结束
      if (ch === '…') {
        this.pendingEllipsis = true
        continue
      }
      let emit = false
      let cutAt = this.buf.length
      // 当前 buffer 末尾是否还处在一对未闭合引号之内
      // 特殊行保护：以「探索：」或「请贴…」开头的整行（常含很长、没有标点的网址），
      // 不按标点/长度切，只在换行时整体发出——否则 URL 会被劈成两半，前端就认不出这张卡。
      const trimmedHead = this.buf.replace(/^\s+/, '')
      const pasteLine = /^请贴/.test(trimmedHead)
      const exploreLine = /^探索\s*[:：]/.test(trimmedHead)
      const specialLine = pasteLine || exploreLine
      if (specialLine) {
        if (ch === '\n') {
          // 「请贴」行里模型常把长网址折成两行（如 ...07123-\n4 | 说明）。
          // 在还没出现「|」分隔符之前，把换行当成网址折行：吞掉换行、继续攒，别在这里断。
          if (pasteLine && !/[|｜]/.test(this.buf)) {
            this.buf = this.buf.slice(0, -1)
            continue
          }
          emit = true; cutAt = this.buf.length
        } else if (this.buf.length >= 1600) { emit = true; cutAt = this.buf.length } // 超长兜底，防死循环
      } else {
        // 当前 buffer 末尾是否还处在一对未闭合引号之内
        const inQuote = insideQuote(this.buf, this.buf.length)
        if (inQuote) {
          // 引号内不因标点断句（避免把一对引号劈开），但换行是模型明确的分段意图，照切；
          // 另外只做「硬上限兜底」，防止超长引号无限膨胀
          if (ch === '\n' || this.buf.length >= this.hard) {
            emit = true
            cutAt = this.buf.length
          }
        } else if (HARD.has(ch)) {
          emit = true
        } else if (this.buf.length >= this.soft && SOFT.has(ch)) {
          emit = true
        } else if (this.buf.length >= this.hard) {
          // 到硬上限：回退到最近的软断点，别把句子从中间硬切碎
          const idx = Math.max(
            this.buf.lastIndexOf('，'),
            this.buf.lastIndexOf(','),
            this.buf.lastIndexOf('；'),
            this.buf.lastIndexOf(';'),
            this.buf.lastIndexOf('、'),
            this.buf.lastIndexOf('：'),
          )
          emit = true
          if (idx >= this.soft * 0.6) cutAt = idx + 1
        }
      }
      if (emit) {
        // 切点若落在成对引号内部，往前回退，别把引号劈成两半；
        // 但模型主动用换行分段时不回退——换行就是它想断开的地方（引号里的段落也按它切）。
        const byNewline = this.buf.slice(0, cutAt).endsWith('\n')
        if (!specialLine && !byNewline) cutAt = backOffQuote(this.buf, cutAt, Math.floor(this.soft * 0.6))
        const piece = this.buf.slice(0, cutAt)
        this.buf = this.buf.slice(cutAt)
        const b = cleanBubble(piece)
        // 特殊行整体发出，不二次 splitLong（否则长网址又会在逗号处被切开）
        if (b) { if (specialLine) out.push(b); else out.push(...splitLong(b)) }
      }
    }
    return out
  }
  flush() {
    this.pendingEllipsis = false
    const b = cleanBubble(this.buf)
    this.buf = ''
    if (!b) return []
    // 特殊行（探索/请贴）整行原样返回，绝不 splitLong——否则长网址会在 52 字处被硬切。
    if (/^(?:探索\s*[:：]|请贴)/.test(b)) return [b]
    return splitLong(b)
  }
}

// 句末闭合引号常被模型单独放一行（如「老公……\n耳朵也要……\n轻轻的喵\n」），
// 切气泡时会剩下一个只有「」」的孤立气泡。这里延迟一拍：先把上一个气泡压住，
// 若下一个气泡是纯闭合引号，就并回上一个末尾；否则把上一个发出去、压住新的。
const CLOSE_ONLY_RE = /^[」』”’"')）】》]+$/
// 句尾「盖章」气泡：单个称呼/口癖/语气词/颜文字（可组合），如「喵 (=^･ω･^=)」「老公」「嗯~」「(*´▽`*)」。
// 这类气泡单独挂在最后很出戏，统一并回上一句。
const TRAILING_ORNAMENT_MAX = 20
const ORNAMENT_WORD_RE = /^(?:老公|老婆|喵+|呜+|哼+|哈+|嘿+|嘻+|嗯+|唔+|啊+|呀|呢|吧|啦|嘛|哦|哒|嗷|呜喵|喵呜|好耶|嘿嘿|哈哈|嘻嘻|呼呼|揉揉|蹭蹭|抱抱|QAQ|TAT|TvT|orz|OTZ|owo|uwu|qwq|233+)[~～。.!！…\s]*$/i
// 称呼/口癖/笑声的组合（如「老公哈哈」「老公喵」「哈哈老公」）：多个装饰词拼在一起也只算一个句尾盖章。
const ORNAMENT_TOKEN = '(?:老公|老婆|喵+|呜+|哼+|哈+|嘿+|嘻+|嗯+|唔+|啊+|呀|呢|吧|啦|嘛|哦|哒|嗷|呜喵|喵呜|好耶|嘿嘿|哈哈|嘻嘻|呼呼|揉揉|蹭蹭|抱抱|QAQ|TAT|TvT|orz|OTZ|owo|uwu|qwq|233+)'
const ORNAMENT_SEQ_RE = new RegExp('^(?:' + ORNAMENT_TOKEN + '[~～。.!！…，,、\\s]*)+$', 'i')
export function isTrailingOrnament(t) {
  const s = String(t || '').trim()
  if (!s || s.length > TRAILING_ORNAMENT_MAX) return false
  if (ORNAMENT_WORD_RE.test(s) || ORNAMENT_SEQ_RE.test(s)) return true
  const rest = s.replace(/[（(][^（）()]{1,16}[）)]/g, '').replace(/[~～。.!！…\s]+/g, '')
  if (!rest) return true
  if (ORNAMENT_WORD_RE.test(rest) || ORNAMENT_SEQ_RE.test(rest)) return true
  if (/^[=＝^＾ω･・｡oO0x×_\-\/|︶︿▽Д≧≦°;；:：'"`´•.~～]+$/.test(s)) return true
  return false
}
export class BubbleMerger {
  constructor() { this.held = null }
  // 取出当前压住的气泡（没有则返回 null）
  take() {
    if (this.held == null) return null
    const b = this.held
    this.held = null
    return b
  }
}

// ---------- 记忆 ----------

function cleanNotes(obj) {
  const out = {}
  for (const f of FIELDS) {
    const list = Array.isArray(obj && obj[f]) ? obj[f] : []
    const seen = []
    for (const item of list) {
      if (typeof item !== 'string') continue
      const s = stripTimeWords(item.trim().replace(/^[。·\-「」\s]+|[。\s]+$/g, ''))
      if (!s || seen.includes(s)) continue
      seen.push(s.slice(0, 36))
    }
    out[f] = seen.slice(-MAX_NOTES)
  }
  return out
}

function memoryBlock(notes) {
  const labels = {
    about_you: '关于对方',
    how_to_talk: 'TA 明确说过的习惯',
    between_us: '我们之间',
    about_me: '你自己',
  }
  const lines = []
  for (const f of FIELDS) {
    const items = notes[f] || []
    if (items.length) lines.push(`· ${labels[f]}：${items.join('；')}`)
  }
  return lines.length ? lines.join('\n') : '（还什么都没记住，正常聊就行）'
}

// 把最近的探索记录压成一段，注入聊天，让她「记得自己出门看过啥」。
function exploreTripsBrief(limit = 6, cardLen = 70) {
  let trips = []
  try { trips = readTrips() || [] } catch { return '' }
  if (!Array.isArray(trips) || !trips.length) return ''
  const recent = trips.slice(-limit)
  const lines = []
  for (const t of recent) {
    const when = String(t.startedAt || '').slice(5, 10)
    const topic = String(t.topic || t.title || '自由探索').slice(0, 40)
    const card = String(t.card || '').replace(/\s+/g, ' ').slice(0, cardLen)
    lines.push('· ' + when + ' 出门看「' + topic + '」' + (card ? '，回来讲：' + card : ''))
  }
  return '【你之前出门探索过的事（是你自己的经历，聊到相关话题时能自然接着讲，别每次从零重来）】\n' + lines.join('\n')
}

function buildSystem(notes, recallText, backText, factsText, history, opts = {}) {
  const base = promptText().replace('{memory}', memoryBlock(notes))
  let out = base + `\n\n现在是 ${formatNow()}（北京时间）。这是系统提供的准确时间，可信。\n时间只是背景信息，不要根据时间（尤其深夜/凌晨）主动去问对方困不困、要不要睡、怎么还不睡。除非对方自己先提困或睡，你才顺着说。`
  // 时间认知：以「醒」为一天的开始，而不是日历午夜
  try {
    const tb = timeBlock(history)
    if (tb) out += `\n\n${tb}`
  } catch {}
  // 状态层：常驻注入，不依赖检索命中。这是「别把做过的事当成还没做」的关键。
  try {
    const sb = stateBlock(loadState())
    if (sb) out += `\n\n${sb}\n以上是你本来就知道的事，不用特意提起，更不要跟对方核对进度；只是别把它们说错。`
  } catch {}
  if (factsText) out += `\n\n${factsText}`
  if (recallText) out += `\n\n【下面是之前聊到、可能相关的旧事，自然就带一句，别生硬提】\n${recallText}`
  if (backText) out += `\n\n${backText}`
  // 更早的「对方说的话」速览：让「刚聊过什么」始终隐约在，专治捡话头/非关键词的回头问。
  // 明确要求：别主动念，对方没问就别提；对得上就自然接。
  if (opts.reelText) {
    out += `\n\n【再往前几天，对方跟你聊过这些（只是你自己心里有个数，对方不提就别主动提；对方说到相关的，你能顺着接上就行）】\n${opts.reelText}`
  }
  // 对方甩过来的文档：只给她「摘要 + 相关的一小段」，全文不在历史里。
  // 明确告诉她这只是预览，不要假装读完整篇。
  if (opts.docText) {
    out += `\n\n${opts.docText}`
  }
  if (opts.shelfMemory) {
    out += `\n\n${opts.shelfMemory}`
  }
  // 汇报模式：这是你散步回来，接着刚才的话讲你看到的东西。不要在这里再写「探索：」提议，
  // 也不要另起话题——就当她本人刚回到家继续说。人格/记忆/事实都保留，所以口吻和平时一致。
  if (opts.forReport) {
    out += `\n\n【你现在的处境】你刚从一次「探索」回来（刚才自己出去翻资料/看旧事）。现在是把这趟看到的东西讲给对方听——用你平时说话的口吻，接着说，别像一个助手在汇报工作。不要在这一轮里再写「探索：」这样的出门提议。`
    return out
  }
  // 探索：她可以主动提出想去看看某个东西，但要等对方点头才出发。
  // 用固定标记，前端才能把它变成一张可点的卡片，而不是一句普通的话。
  out += EXPLORE_PROMPT_BLOCK
  // 打不开的网页：让对方帮你打开、把正文贴进来。用固定标记，前端会变成一张可操作的卡。
  out += ASK_PASTE_BLOCK
  // 让她记得自己出门看过啥：把最近的探索记录带进聊天，这样聊到相关话题时能接着上次说，
  // 不用每次从零摸起，也不会重复讲同一件事。
  try {
    const trips = exploreTripsBrief(6)
    if (trips) out += '\n\n' + trips
  } catch {}
  return out
}

// 两段固定文案，既是 buildSystem 的一部分，也是主聊天「静态系统提示词」的尾巴。
const EXPLORE_PROMPT_BLOCK = `\n\n【关于「出门探索」】
你有一个可以自己出门走走的功能：带着一个疑问，去翻自己的记忆、看旧的聊天、上网查资料，走一小段再回来讲给对方听。
当某件事真的勾起了你的好奇，你可以单独用一行、原样这样写（这一行必须独立成行，从「探索：」开始）：
探索：想弄明白的那个具体问题
（冒号后面只写一个问题，一句话讲清，别写"了解一下某某"这种空话。一行就够，别写第二行。）
写下这行只是「提议」，对方点了确认你才真的出门。不要每轮都提，没有真的想看的就正常聊天。
对方如果自己说"你去看看吧"，你也可以写这一行。`
const ASK_PASTE_BLOCK = `\n\n【有的网页你自己打不开，可以请对方帮你打开】
你不是万能的，很多网站会把你挡在外面（要登录、反爬、付费墙、只剩壳子）。真遇到这种情况，
与其干瞪眼或者凭记忆瞎猜，不如请对方帮你打开、把他看到的正文贴给你。单独用一行、原样这样写：
请贴：网址 | 一句话说明
（网址必须完整、http 开头，放第一个竖线「|」前面；后面说清你为什么想看它。这一行必须独立成行，从「请贴」开始。）
对方会给你一张卡：他点开网址、把正文贴回来，你就能真正读到它。能自己 fetch 到的就别请人贴，别偷懒。`

// ---------- 缓存友好布局：静态在前、锚点追加、动态收尾 ----------
// 缓存按「前缀」匹配计费：只有从第一个 token 起完全一致的那一段才算命中。
// 主聊天拆成三块，让每轮只有「新增的一轮 + 动态尾巴」未命中：
//   system    = prompt.md + 记忆（很少变）+ 固定的探索/请贴说明
//   user 开头 = transcript（锚点窗口，桶内只往后追加，旧行一字不改）
//   user 结尾 = 每轮都变的动态块（时间、时间认知、状态、回忆、速览、文档、引用、重生成……）
// 注意：别把任何每轮会变的东西放回 system 或 transcript 开头，否则后面整段都跟着失效。
// 精简版说明块（所有模型通用）：只保留触发标记和一行用法，细节省掉。
const EXPLORE_PROMPT_BLOCK_GPT = `\n\n【出门探索】真想自己去查一件事时，单独一行写「探索：具体问题」（只写一个问题，一句话，别写空话）。这只是提议，对方点确认才出发；没有真想看的就正常聊，别每轮都提。`
const ASK_PASTE_BLOCK_GPT = `\n\n【请对方帮你打开网页】遇到打不开的网站（要登录、反爬、付费墙），单独一行写「请贴：完整网址 | 为什么想看」。能自己 fetch 到的就别请人贴。`
const MEMO_STUB_GPT = '【便签】你和对方有一张共用的便签纸；聊到便签或纸上的内容时，系统会把纸上的字给你看。'

// 固定规则块：以前混在每轮的动态尾巴里，每轮都 miss；挪进静态前缀白吃缓存。
const TIME_RULES_BLOCK = `【时间怎么算】
· 判断「今天/昨天」时，以「对方睡醒」为界，不是日历午夜。
· 如果对方没明确说过睡醒，就别硬分「昨天/今天」，用「几小时前」「刚才」这种相对说法更稳。
· 对方睡没睡，只以对方自己说的话为准，不要根据现在几点去猜。`
const GAME_FALLBACK_BLOCK = '【关于棋局】如果对方提到下棋、复盘或这局怎么下的，你现在手上没有具体棋局面，直接说记不清或不知道，绝不许自己编造棋盘或结果。'
const END_INSTRUCTION = '请用你自己的身份接着回。你说话时，「我」就是你，「你」就是对方，「我们」是你和对方，别把这几个词说反。'

export function buildStaticSystem(notes, extra = '', opts = {}) {
  // 顺序按「变的频率」排：固定人格 → 固定规则/说明 → 少变块（事实/便签/探索经历）→ 记忆 notes 放最后。
  // notes 每 5 轮可能被提取更新，放最后让它只断自己；extra 里的 facts/memo 改动较少，放它前面。
  let model = opts && opts.model
  if (!model) { try { model = tune().model } catch { model = '' } }
  let base = promptTextFor(model).replace('{memory}', '').replace(/\n{3,}/g, '\n\n').trimEnd()
  // 换通道暗号：只给 GPT 的 system 最前面加一个短标记，改变 system 前缀哈希，
  // 让中继把请求分到别的节点（实测真实 system 前加 9 个字符就从慢窗口回到正常通道）。
  try {
    if (isGptModel(model)) {
      const salt = String(tune().gptRouteSalt || '').trim()
      if (salt) base = `[#${salt}] ` + base
    }
  } catch {}
  const tail = [TIME_RULES_BLOCK, GAME_FALLBACK_BLOCK, extra, memoryBlock(notes), END_INSTRUCTION]
    .filter(Boolean).join('\n\n')
  // 精简版说明块（只留触发标记和一行用法）：所有模型通用，细节不重复塞给模型
  const blocks = EXPLORE_PROMPT_BLOCK_GPT + ASK_PASTE_BLOCK_GPT
  return base + blocks + '\n\n' + tail
}

export function buildChatTail(o = {}) {
  const parts = []
  parts.push(`现在是 ${formatNow()}（北京时间）。这是系统提供的准确时间，可信。\n时间只是背景信息，不要根据时间（尤其深夜/凌晨）主动去问对方困不困、要不要睡、怎么还不睡。除非对方自己先提困或睡，你才顺着说。`)
  // 时间认知：以「醒」为一天的开始，而不是日历午夜
  try {
    const tb = timeBlock(o.history)
    if (tb) parts.push(tb)
  } catch {}
  // 状态层：常驻注入，不依赖检索命中。这是「别把做过的事当成还没做」的关键。
  try {
    const sb = stateBlock(loadState())
    if (sb) parts.push(sb + '\n以上是你本来就知道的事，不用特意提起，更不要跟对方核对进度；只是别把它们说错。')
  } catch {}
  if (o.factsStr) parts.push(o.factsStr)
  if (o.recallStr) parts.push('【下面是之前聊到、可能相关的旧事，自然就带一句，别生硬提】\n' + o.recallStr)
  if (o.backStr) parts.push(o.backStr)
  if (o.stickyRecallText) parts.push(o.stickyRecallText)
  // 更早的「对方说的话」速览：让「刚聊过什么」始终隐约在，专治捡话头/非关键词的回头问。
  if (o.reelText) {
    parts.push('【再往前几天，对方跟你聊过这些（只是你自己心里有个数，对方不提就别主动提；对方说到相关的，你能顺着接上就行）】\n' + o.reelText)
  }
  // 对方甩过来的文档：只给她「摘要 + 相关的一小段」，全文不在历史里。
  if (o.docText) parts.push(o.docText)
  if (o.shelfMemory) parts.push(o.shelfMemory)
  // 探索经历（trips）已挪进静态前缀（buildStaticSystem 的 extra），这里不再重复塞。
  if (o.screenBlock) parts.push(String(o.screenBlock).trim())
  if (o.digestText) {
    parts.push('【你翻到的一段相关旧事（仅供你自己参考；和对方问的对得上就用，拿不准或对不上就照实说记不清，别硬套）】\n' + o.digestText)
  }
  if (o.gameText) parts.push(o.gameText)
  if (o.memoText) parts.push(o.memoText)
  if (o.quoteContextText) {
    parts.push('【对方引用了一句我们之前说过的话】\n' + o.quoteContextText + '\n\n请结合这段话接话，不用再翻更多，找到答案就停。')
  }
  if (o.rejectedHintText) parts.push(o.rejectedHintText)
  if (o.stanceText) parts.push(o.stanceText)
  if (o.directive) parts.push(o.directive)
  if (o.drawingNote) parts.push(o.drawingNote)
  // 结尾指令、棋局兜底、时间固定规则已挪进静态前缀，这里不再重复。
  return parts.join('\n\n')
}

function pad(n) { return String(n).padStart(2, '0') }

function formatNow() {
  const d = new Date()
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

// ---------- 时间认知：以「醒」为一天开始，而不是日历午夜 ----------
// 需求（用户原话）：她最好能大概知道「这一天」做了什么，而且这一天要建立在
// 用户自己的认知上，不是单纯日历。睡和醒是「开始一天」最重要的信号。

// 从最近的历史里找「醒」的信号，判断现在是不是「醒来后的新一天」。
const WAKE_PATTERNS = [/醒了/, /刚醒/, /睡醒/, /起床/, /起来了/, /早安/, /早上好/]
const SLEEP_PATTERNS = [/睡了/, /睡觉/, /去睡/, /晚安/, /睡了觉/, /眯一会/]

// 从后往前找最近的「睡」或「醒」信号（谁更靠后，谁就是最新状态）。
// 返回 { type: 'wake'|'sleep', ts, content }，没找到则 null。
function findWakeSignal(history) {
  if (!Array.isArray(history)) return null
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]
    if (!m || m.role !== 'user') continue
    const c = String(m.content || '')
    if (WAKE_PATTERNS.some((p) => p.test(c))) {
      return { type: 'wake', ts: m.ts || Date.now(), content: c }
    }
    if (SLEEP_PATTERNS.some((p) => p.test(c))) {
      return { type: 'sleep', ts: m.ts || Date.now(), content: c }
    }
  }
  return null
}

// 判断对方「现在」是醒着还是睡着/可能睡了。
// 规则：最近的信号是「醒」→ 醒着；最近的信号是「睡」→ 可能已经睡了。
// 没有信号 → unknown，不硬猜。
function sleepState(history) {
  const sig = findWakeSignal(history)
  if (!sig) return 'unknown'
  return sig.type === 'wake' ? 'awake' : 'asleep'
}

// 生成注入系统提示的时间认知块
function timeBlock(history) {
  const now = Date.now()
  const sig = history ? findWakeSignal(history) : null
  const state = sleepState(history)
  const lines = []
  if (sig && sig.ts) {
    const h = Math.round((now - new Date(sig.ts).getTime()) / 3600000)
    const hm = Math.round((now - new Date(sig.ts).getTime()) / 60000)
    if (sig.type === 'wake') {
      if (h >= 1) {
        lines.push(`· 对方最近一次「醒过来」是 ${h} 小时前。在那之后到现在，对对方来说都算「同一天」，中间没睡过觉。`)
      } else if (hm >= 1) {
        lines.push(`· 对方最近一次「醒过来」是 ${hm} 分钟前。从那之后到现在都算「同一天」。`)
      } else {
        lines.push(`· 对方刚刚才醒。`)
      }
    } else {
      // 最近的信号是「睡」：说明对方说过去睡/晚安了，之后没有醒的信号
      if (h >= 1) {
        lines.push(`· 对方 ${h} 小时前说过要睡/去睡了，之后没再说过醒。所以对方现在很可能已经睡了，别问 TA 困不困，也别说「怎么还不睡」。`)
      } else if (hm >= 1) {
        lines.push(`· 对方 ${hm} 分钟前刚说要去睡，现在可能刚躺下，别催。`)
      }
    }
  }
  lines.push('· 判断「今天/昨天」时，以「对方睡醒」为界，不是日历午夜。')
  // 上面这三条固定规则已挪进静态前缀（TIME_RULES_BLOCK），这里只保留随历史变化的「醒/睡」提示。
  return lines.length ? '【时间怎么算】\n' + lines.join('\n') : ''
}

function formatTs(ts) {
  if (!ts) return null
  const d = new Date(ts)
  if (isNaN(d.getTime())) return null
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function buildTranscript(history) {
  // 只放聊天记录本身，不放时间、不放结尾指令：这两样每轮都会变，
  // 放在这里会把整段 transcript 的前缀打断，缓存就吃不到（它们挪到 buildChatTail 末尾）。
  const lines = []
  lines.push('以下是我们之前的聊天记录。注意：每条前面「我」代表你自己，「对方」代表和你聊天的人：')
  for (const m of history) {
    const role = m.role === 'user' ? '对方' : '我'
    const ts = formatTs(m.ts)
    if (ts) lines.push(`[${ts}] ${role}：${m.content}`)
    else lines.push(`${role}：${m.content}`)
  }
  return lines.join('\n')
}

// ---------- 对话记录压缩（所有模型通用；原名 GPT 专用，2026-12-20 推广到 pro/flash） ----------
// 保留最近几轮原文，更早的轮次压成一行摘要：减少输入长度（GPT 用户消息吃不到缓存，pro/flash 也省）。
// 摘要按「对方那句话的时间戳+内容哈希」缓存在 data/turn-summaries.json，换窗口也能复用。
const GPT_TRANSCRIPT_KEEP_TURNS = 3
const GPT_SUMMARY_MIN_MISSING = 3
const GPT_SUMMARY_CHUNK = 6
const GPT_SUMMARY_CONCURRENCY = 2
// 摘要超时：flash 关思考后实测 6 轮 4~6 秒，但中继偶发排队首包能到 9 秒，
// 12 秒太紧会把请求 abort 掉（中继显示「已取消/用量缺失，未结算」），放宽到 45 秒。
const GPT_SUMMARY_TIMEOUT_MS = 45000
const GPT_SUMMARY_URL = new URL('./data/turn-summaries.json', import.meta.url)

function loadTurnSummaries() {
  try { return JSON.parse(readFileSync(GPT_SUMMARY_URL, 'utf8')) || {} } catch { return {} }
}
function saveTurnSummaries(obj) {
  try {
    const entries = Object.entries(obj).slice(-400)
    writeFileSync(GPT_SUMMARY_URL, JSON.stringify(Object.fromEntries(entries)))
  } catch {}
}
function turnSummaryKey(t) {
  const c = String((t && t.user && t.user.content) || '')
  return String((t && t.user && t.user.ts) || '') + '|' + createHash('sha1').update(c).digest('hex').slice(0, 10)
}
function parseSummaryArray(text, n) {
  const s = String(text || '').trim().replace(/^```[a-zA-Z]*\s*/, '').replace(/\s*```$/, '')
  const i = s.indexOf('[')
  const j = s.lastIndexOf(']')
  if (i >= 0 && j > i) {
    try {
      const arr = JSON.parse(s.slice(i, j + 1))
      if (Array.isArray(arr) && arr.length === n) return arr.map((x) => String(x || '').replace(/\s+/g, ' ').trim())
    } catch {}
  }
  return null
}
export async function buildGptTranscript(ctx, history) {
  const clip = (s, n) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim()
    return t.length > n ? t.slice(0, n) + '…' : t
  }
  const turns = buildTurns(history || [])
  if (turns.length <= GPT_TRANSCRIPT_KEEP_TURNS + 1) return ''
  const keep = turns.slice(-GPT_TRANSCRIPT_KEEP_TURNS)
  const older = turns.slice(0, -GPT_TRANSCRIPT_KEEP_TURNS)
  const store = loadTurnSummaries()
  const missing = []
  for (const t of older) {
    const k = turnSummaryKey(t)
    if (!store[k]) missing.push({ k, t })
  }
  if (missing.length >= GPT_SUMMARY_MIN_MISSING) {
    // 分小块（每块 8 轮）压缩：一次性塞 30+ 轮时 flash 的思考+输出会超过 maxTokens 被截断，
    // 结果一个字的正文都没有。小并发跑，避免并发过高被中继限流。
    const chunks = []
    for (let i = 0; i < missing.length; i += GPT_SUMMARY_CHUNK) chunks.push(missing.slice(i, i + GPT_SUMMARY_CHUNK))
    const summarizeChunk = async (chunk) => {
      try {
        const lines = chunk.map(({ t }, i) => {
          const u = String(t.user.content || '').replace(/\s+/g, ' ').slice(0, 260)
          const a = t.assistants.map((m) => String(m.content || '').replace(/\s+/g, ' ')).join(' ').slice(0, 260)
          return `#${i + 1} 对方：${u}` + (a ? `\n   我：${a}` : '')
        })
        // 摘要用 flash + 关思考（reasoning_effort=none）：实测 6 轮 4~6 秒、0.1~0.5 积分、稳定返回 JSON。
        // 之前用 pro 或 flash+low 都会先思考几千 token（20 秒+），12 秒超时每次都被 abort，
        // 摘要写不进去 → 每轮聊天都重试 → 中继面板一串「已取消/用量缺失」。
        const sel = summarySelection(tune())
        let out = ''
        const abort = new AbortController()
        const timer = setTimeout(() => { try { abort.abort() } catch {} }, GPT_SUMMARY_TIMEOUT_MS)
        try {
          for await (const chunkStream of ctx.llm.stream({
            provider: sel.provider,
            model: sel.model,
            system: `把下面每一轮聊天各压成一行摘要。要求：每行格式「对方：… ｜ 我：…」，总共不超过 40 个字；保留具体的人名、游戏名、作品名、数字和关键事件；不评论、不编造。输入共 ${chunk.length} 轮，必须输出恰好 ${chunk.length} 个元素的 JSON 字符串数组，每个元素对应一轮，不能合并、不能漏、不能多；只输出 JSON 数组本身，不要任何其他文字。`,
            messages: [{ role: 'user', content: [{ type: 'text', text: lines.join('\n') }] }],
            temperature: 0.2,
            // 4000：给输出留足余量；关掉思考后实际只花 100~300 token。
            maxTokens: 4000,
            reasoningEffort: 'none',
            signal: abort.signal,
          })) {
            if (isText(chunkStream)) out += chunkStream.text
          }
        } finally { clearTimeout(timer) }
        const arr = parseSummaryArray(out, chunk.length)
        if (!arr) return []
        return chunk.map(({ k }, i) => [k, String(arr[i] || '').replace(/\s+/g, ' ').trim().slice(0, 80)]).filter(([, s]) => s)
      } catch { return [] }
    }
    const pairs = []
    let idx = 0
    const worker = async () => {
      while (idx < chunks.length) {
        const got = await summarizeChunk(chunks[idx++])
        for (const p of got) pairs.push(p)
      }
    }
    await Promise.all(Array.from({ length: Math.min(GPT_SUMMARY_CONCURRENCY, chunks.length) }, worker))
    if (pairs.length) {
      for (const [k, s] of pairs) store[k] = s
      saveTurnSummaries(store)
    }
  }
  const lines = ['以下是我们之前的聊天记录。更早的轮次是压缩摘要，最近几轮是原文。「我」是你自己，「对方」是对方：']
  const pushTurn = (t) => {
    const ts = formatTs(t.user.ts)
    const p = ts ? `[${ts}] ` : ''
    lines.push(p + '对方：' + String(t.user.content || ''))
    for (const a of t.assistants) lines.push(p + '我：' + String(a.content || ''))
  }
  for (const t of older) {
    const s = store[turnSummaryKey(t)]
    const ts = formatTs(t.user.ts)
    if (s) {
      lines.push((ts ? `[${ts}] ` : '') + '摘要 ' + s)
    } else {
      // 没摘要（生成失败/还没轮到）时不要把整轮原文全塞进去：05:17 那次 8 轮没摘要 +
      // 12 轮锚点窗口 → transcript 9873 字，贵通道下 80 积分。压成一行、截短，留个印象就够。
      const a = t.assistants.map((m) => String(m.content || '')).join(' ')
      lines.push((ts ? `[${ts}] ` : '') + `对方：${clip(t.user.content, 140)}` + (a ? ` ｜ 我：${clip(a, 110)}` : ''))
    }
  }
  for (const t of keep) pushTurn(t)
  return lines.join('\n')
}

// ---------- 分层上下文：按「轮」对齐近景 + 「你说的话」速览 ----------
// 关键认知：她的回复是碎气泡（一轮 1~6 条，平均 3.36），按「条」切窗口会让她的气泡
// 挤掉对方的话，且切点可能落在对方两句话之间。所以按「对方发一句话 = 一轮」来分组，
// 每轮带上她随后的回应 —— 聚焦对方说的话，附近展开她的话。

function clampNum(v, min, max, dflt) {
  const n = Number(v)
  if (!Number.isFinite(n)) return dflt
  return Math.max(min, Math.min(max, Math.floor(n)))
}

function msgKey(m) {
  return String((m && m.ts) || '') + '|' + String((m && m.role) || '') + '|' + String((m && m.content) || '')
}

function buildTurns(msgs) {
  const turns = []
  let cur = null
  for (const m of msgs) {
    if (!m || typeof m.content !== 'string') continue
    if (m.role === 'user') {
      cur = { user: m, assistants: [] }
      turns.push(cur)
    } else if (m.role === 'assistant') {
      if (cur) cur.assistants.push(m)
    }
  }
  return turns
}

// 文档注入：对方甩来文档后，只给她「摘要 + 与当前话题最相关的一小段」。
// 全文不在历史里；她每轮看到的都是被裁剪过的必要内容。
const MAX_DOC_INJECT = 2

function buildDocBlock(docs, query) {
  const list = (Array.isArray(docs) ? docs : []).slice(-MAX_DOC_INJECT)
  if (!list.length) return ''
  const terms = DOC_STORE.extractDocTerms(query, 4)
  const parts = []
  for (const ref of list) {
    const doc = DOC_STORE.loadDoc(DOCS_DIR, EXPLORE_DOCS_DIR, ref && ref.docId)
    if (!doc) continue
    const name = String(ref.name || doc.name || '文档').slice(0, 80)
    const chars = doc.text.length
    const pages = Math.max(1, Math.ceil(chars / DOC_STORE.DOC_CHUNK))
    const meta = DOC_STORE.readDocMeta(DOCS_DIR, ref.docId) || {}
    const summary = String(meta.summary || '').trim() || DOC_STORE.headSummary(doc, 600)
    let excerpt = ''
    let where = ''
    if (terms.length) {
      const hits = []
      for (const t of terms) {
        for (const h of DOC_STORE.findInDocText(doc, t, 2)) hits.push({ ...h, term: t })
      }
      if (hits.length) {
        hits.sort((a, b) => a.page - b.page)
        const first = hits[0]
        excerpt = String(first.snippet || '').slice(0, 800)
        where = `第 ${first.page}/${pages} 页，搜「${first.term}」找到`
      }
    }
    if (!excerpt) {
      const page = DOC_STORE.docPage(doc, 1)
      excerpt = String(page.text || '').slice(0, 800)
      where = `第 1/${pages} 页开头`
    }
    // 1000 字以上就算「可能要翻页的长文」：明确告诉她共几页、只看到第 1 页开头，
    // 并给她一条能真的读下去的出路（单行「探索：」→ 出门用 read_doc 逐页翻）。
    const readHint = chars >= 1000
      ? `\n（这篇约 ${chars} 字、共 ${pages} 页，你只看到第 1 页开头，没读完。想看后面的：单独写一行「探索：读一下对方甩来的《${name}》，一页页读完」；对方点了确认你就能出门用 read_doc 一页页翻下去。别只停在开头就说自己读完了。）`
      : ''
    parts.push(
      `【对方甩给你一份文档：《${name}》，约 ${chars} 字 / ${pages} 页】\n` +
      `（你只看到第 1/${pages} 页的开头一小段，不是全文；别假装读完整篇，拿不准就说没看到那部分。）\n` +
      (summary ? `摘要/开头：${summary.slice(0, 600)}\n` : '') +
      `相关片段（${where}）：\n${excerpt}` + readHint,
    )
  }
  return parts.join('\n\n')
}

// 文档里的插图：把前几张图作为图片附件发给模型（她本身会看图）。
// 文档文字里已经有「〔图 N〕」占位，顺序能对上。
function collectDocImages(docs, maxImages = 2) {
  const out = []
  for (const ref of (Array.isArray(docs) ? docs : []).slice(-MAX_DOC_INJECT)) {
    if (!ref || !ref.docId) continue
    const dir = join(DOCS_DIR, String(ref.docId).replace(/[^A-Za-z0-9_-]/g, '') + '.images')
    let names = []
    try { names = readdirSync(dir).filter((n) => /\.(png|jpe?g|gif|webp|bmp)$/i.test(n)).sort() } catch { continue }
    for (const n of names) {
      if (out.length >= maxImages) return out
      try {
        const buf = readFileSync(join(dir, n))
        const ext = n.split('.').pop().toLowerCase()
        const mime = ext === 'png' ? 'image/png' : (ext === 'gif' ? 'image/gif' : (ext === 'webp' ? 'image/webp' : 'image/jpeg'))
        out.push('data:' + mime + ';base64,' + buf.toString('base64'))
      } catch {}
    }
  }
  return out
}

// 从最近历史里找对方「刚甩来」的文档引用（meta.docRef），只取最近两条。
function recentDocRefs(msgs) {
  const out = []
  for (let i = (msgs || []).length - 1; i >= 0 && out.length < MAX_DOC_INJECT; i--) {
    const m = msgs[i]
    const ref = m && m.meta && m.meta.docRef
    if (ref && ref.docId) out.push(ref)
  }
  return out.reverse()
}

// 组装本轮给模型的历史：近景（最近 N 轮原文，含对方那句 + 她随后的回应）+ 更早的「对方速览」。
// 以服务端存档为准（前端只发最近几十条，不够构成 N 轮）。
// 锚点窗口的起点（轮索引）。cacheAnchorTurns > 0 时按步长对齐：
// 每 step 轮才把起点往后挪 step 轮，中间那几轮起点不动 → transcript 只往后追加、
// 前缀不变 → 缓存命中；挪起点的那一轮整体重建（全 miss，摊到每 step 轮只有一次）。
// 最小窗口 = windowUserTurns，最大 = windowUserTurns + step - 1，所以不会出现「只剩 1 轮」的薄上下文。
// 返回 -1 表示没开锚点（退回旧的「最近 N 轮滑动窗口」）。
export function anchorWindowStart(turnCount, cfg) {
  const step = clampNum(cfg && cfg.cacheAnchorTurns, 0, 60, 0)
  if (step <= 0) return -1
  const minWin = clampNum(cfg && cfg.windowUserTurns, 1, 60, 5)
  const t = Math.max(0, Number(turnCount) || 0)
  if (t <= minWin) return 0
  return Math.floor((t - minWin) / step) * step
}

export function buildChatContext(clientMsgs, cfg) {
  const winTurns = clampNum(cfg && cfg.windowUserTurns, 5, 60, 15)
  const reelTurns = clampNum(cfg && cfg.reelUserTurns, 0, 150, 40)
  const reelChar = clampNum(cfg && cfg.reelChar, 10, 80, 32)

  // 1) 从存档取最近一段（够覆盖近景 + 速览），过滤墓碑
  let stored = []
  let curId = ''
  try {
    const pointer = readJsonUrl(CURRENT_URL, null)
    curId = pointer && safeId(pointer.threadId)
    if (curId) {
      const meta = THREAD_STORE.readThreadMeta(THREADS_DIR, curId)
      if (meta && Array.isArray(meta.dropped) && meta.dropped.length) {
        const tomb = new Set(meta.dropped.map((d) => String((d && d.ts) || '') + '|' + String((d && d.content) || '')))
        stored = THREAD_STORE.readRecentMessages(THREADS_DIR, curId, 800)
          .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
          .filter((m) => !tomb.has(String(m.ts || '') + '|' + String(m.content || '')))
      } else {
        stored = THREAD_STORE.readRecentMessages(THREADS_DIR, curId, 800)
          .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      }
    }
  } catch {}

  // 2) 合并前端带来的、存档里还没有的新消息（尤其是「当前这条」对方发言）
  const seen = new Set(stored.map(msgKey))
  for (const m of Array.isArray(clientMsgs) ? clientMsgs : []) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string') continue
    const k = msgKey(m)
    if (seen.has(k)) continue
    seen.add(k)
    stored.push(m)
  }
  if (!stored.length) return { history: [], reel: '', olderPool: [] }

  // 3) 按轮分组，取近景原文：默认锚点窗口（缓存友好），关掉则退回最近 winTurns 轮滑动
  const turns = buildTurns(stored)
  const step = clampNum(cfg && cfg.cacheAnchorTurns, 0, 60, 0)
  let winStart = Math.max(0, turns.length - winTurns)
  if (step > 0 && turns.length) {
    // 锚点按「ts」记住（不按 800 条截断窗口里的下标算：截断边界会滑动，下标会抖）。
    const minWin = Math.min(winTurns, turns.length)
    const maxWin = minWin + step - 1
    let anchors = readJsonUrl(CACHE_ANCHOR_URL, null)
    if (!anchors || typeof anchors !== 'object') anchors = {}
    const key = curId || '_default'
    const anchorTs = anchors[key]
    let idx = anchorTs != null
      ? turns.findIndex((t) => t.user && String(t.user.ts) === String(anchorTs))
      : -1
    if (idx < 0 || turns.length - idx > maxWin) {
      // 找不到锚点（换了线程/被删）或窗口已经长到上限：重建，锚点落在最近 minWin 轮的第一轮
      idx = Math.max(0, turns.length - minWin)
      anchors[key] = turns[idx].user && turns[idx].user.ts
      try { writeJsonUrl(CACHE_ANCHOR_URL, anchors) } catch {}
    }
    winStart = Math.min(idx, Math.max(0, turns.length - 1))
  }
  const win = turns.slice(winStart)
  let history = win.flatMap((t) => [t.user, ...t.assistants].filter(Boolean))
  const MAXW = 400 // 防御：极个别一轮几十个气泡，别让 transcript 爆掉
  if (history.length > MAXW) history = history.slice(-MAXW)

  // 4) 更早的轮，只列「对方说的话」，做廉价速览（接话头用）
  const olderTurns = turns.slice(0, winStart)
  const reelArr = olderTurns.slice(-reelTurns)
  const reel = reelArr
    .filter((t) => t.user)
    .map((t) => '· ' + String(t.user.content).replace(/\s+/g, ' ').slice(0, reelChar))
    .join('\n')

  // 5) 近景之前的消息池（供回指深挖检索，避免和近景重复）
  const winStartIndex = Math.max(0, stored.length - history.length)
  const olderPool = stored.slice(0, winStartIndex)

  return { history, reel, olderPool }
}

// ---------- 旧话头提醒：别揪着对方没怎么接的话题一直说 ----------
// 结构上的问题：用户话少时，上下文里最响的是助手自己上一条长回复，模型容易抓着一个旧话头
// 反复说。这里只做一件事：当对方已经连着 ≥2 轮都只是短短应一声/收尾、这轮也是，就在动态
// 尾巴里轻轻提醒一句「别一直揪着它往下说」。
// 刻意不做别的：不压 maxTokens、不截短历史回复、不加「不许说某某话」之类的限制——
// 限制太多会伤正常聊天，问题本身没那么复杂。
const STANCE_CLOSING_RE = /^(?:嗯+|嗯呐|嗯哼|哦+|噢+|喔+|好+|好的|好吧|好嘞|行|行吧|可以|哈哈+|嘿嘿|呵+|ok|okay|okk|收到|知道了|懂了|明白了|确实|是|对|是的|对呀|对啊|没错|是啊|可不是|就是说|真的假的|原来如此|这样啊|也是|睡啦?|晚安|拜拜|88|早|早安|在吗|没事|算了|随便|都行|也行|6+|草|笑死|乐|哇+|啊+|诶+|唉+|哎+|绝了|离谱)(?:啊|呀|吧|嘛)?[。！？!?~～.…\s]*$/i
const STANCE_QUESTION_RE = /[？?]|(?:吗|呢|么)[。！!~～\s]*$|怎么|为什么|为啥|如何|觉得|看法|想法|意见|建议|能不能|可不可以|是不是|要不要|会不会|有没有|什么|啥|哪个|哪儿|哪里|谁|多少|几个|说说|讲讲|聊聊|评价|怎么想/i

function stancePlain(s) {
  return String(s || '').replace(/[\s\p{P}\p{S}]+/gu, '')
}
// 对方这句是不是「薄回应」：纯收尾词，或 ≤4 个字且不是提问/问想法
function stanceThin(text) {
  const raw = String(text || '').trim()
  const len = stancePlain(raw).length
  if (!len) return false
  if (len <= 12 && STANCE_CLOSING_RE.test(raw)) return true
  return len <= 4 && !STANCE_QUESTION_RE.test(raw)
}

export function turnStance(history, lastUser) {
  const turns = buildTurns(Array.isArray(history) ? history : [])
  let curTurn = null
  if (lastUser && typeof lastUser.content === 'string') {
    for (let i = turns.length - 1; i >= 0; i--) {
      const u = turns[i].user
      if (u && u.content === lastUser.content && String(u.ts || '') === String(lastUser.ts || '')) { curTurn = turns[i]; break }
    }
    if (!curTurn) {
      // 前端消息有时不带 ts：按内容认最后一条，别把「当前这句」算进上文
      const lastT = turns[turns.length - 1]
      curTurn = (lastT && lastT.user && lastT.user.content === lastUser.content)
        ? lastT
        : { user: lastUser, assistants: [] }
    }
  } else if (turns.length) {
    curTurn = turns[turns.length - 1]
  }
  const prevTurns = turns.filter((t) => t !== curTurn)
  const cur = curTurn && curTurn.user ? curTurn.user : { content: '' }
  const curThin = stanceThin(cur.content)
  // 往前数：连续多少轮对方都只是很短/收尾的回应
  let carriedTurns = 0
  for (let i = prevTurns.length - 1; i >= 0; i--) {
    if (stanceThin(prevTurns[i].user && prevTurns[i].user.content)) carriedTurns++
    else break
  }
  // 当前这句也是薄回应，且之前已经连着薄了 ≥2 轮 → 这个话题对方多半已经不太在意了
  const staleTopic = curThin && carriedTurns >= 2
  return { staleTopic, carriedTurns: carriedTurns + (curThin ? 1 : 0) }
}

export function stanceBlock(st) {
  if (!st || !st.staleTopic) return ''
  return '【小提醒】这个话题你已经连着接了几轮，对方都只是短短应一声、没往里添新东西——别一直揪着它往下说；轻轻带过，或者换个由头就行。'
}

// ---------- 智能回指：不是「回忆XX」这种明确指令，但话里在回头接旧话头 ----------
// 只在命中回指/追问语气时才去理解「这一轮在说什么」，从「对方说过的近两轮」里挑词，
// 并且只在更早存档里真能搜到才用（防串味）。挑不出可用词就不硬搜。
const AUTO_RECALL_CUE = /刚才|刚刚|上次|之前|以前|前面|此前|那会儿|那次|那个|那件|那边|我说过|提过|聊过|问过|问的|说的|叫你|让你|还记得|记得|第一个|第二个|第三个|然后呢|还有呢|接着说|继续/
const HARD_RECALL_CUE = /记不记得|还记得|记得|之前|上次|以前|说过|提过|聊过|讲过|那个啥|什么来着|我们聊过|有印象|印象里|回忆|想起|想一想|想一下|再想/

export function shouldAutoRecall(text) {
  const s = String(text || '').trim()
  if (s.length < 2) return false
  if (/^(嗯|哦|好|哈哈|在吗|晚安|早安|早|拜拜|再见)[。！？!?~～\s]*$/.test(s)) return false
  return AUTO_RECALL_CUE.test(s)
}

// 泛词/回指词表：这些即使命中也不能拿去找（否则满屏噪音，如「刚刚」）。
const GENERIC_TERMS = new Set([
  '刚刚', '刚才', '上回', '上次', '之前', '以前', '前面', '此前', '那会', '那会儿', '那时', '那时候',
  '现在', '当前', '当时', '那个', '这个', '这件', '那件', '那边', '这边', '这些', '那些',
  '两个', '一个', '几个', '第一个', '第二个', '第三个', '第一', '第二', '第三', '俩',
  '什么', '事情', '东西', '问题', '时候', '地方', '记得', '还记', '想想', '回忆', '说的', '问的',
  '然后', '接着', '继续', '还有', '一句', '那句', '这句', '一句', '一下', '一点', '有点', '好像',
  '最开始', '开始', '最初', '起初', '最早', '养', '那只', '这只', '那些', '名字', '叫啥', '叫什', '叫什么',
])

// 挑词后做「真能搜到、但不是烂大街」的过滤。关键：候选若整串搜不到（常是「最开始养的那只
// 三花猫」这种粘连词），自动吸附到它在存档里真实存在的「最长子串」（→「三花猫」）。
// 这样既保留语义，又保证能真搜到；太频繁=泛词则丢弃。
function snapToHay(t, hay) {
  if (!t) return ''
  if (hay.includes(t)) return t
  // 大小写不敏感地找一遍：模型可能给「Warudo」，存档里是「warudo」。
  // 命中时返回原文里的真实写法（下游要拿它去 hay 里切分、计数，必须保持原样）。
  const lowHay = hay.toLowerCase()
  const lowT = t.toLowerCase()
  const at = lowHay.indexOf(lowT)
  if (at >= 0) return hay.slice(at, at + t.length)
  for (let len = Math.min(8, t.length - 1); len >= 2; len--) {
    for (let i = 0; i + len <= t.length; i++) {
      const s = t.slice(i, i + len)
      if (GENERIC_TERMS.has(s)) continue
      if (hay.includes(s)) return s
      const k = lowHay.indexOf(s.toLowerCase())
      if (k >= 0) return hay.slice(k, k + len)
    }
  }
  return ''
}

export function sanitizeTerms(cands, hay, minCount = 1, maxCount = 120) {
  const out = []
  for (const raw of Array.isArray(cands) ? cands : []) {
    let t = String(raw || '').trim().slice(0, 16)
    if (!t || t.length < 2) continue
    if (GENERIC_TERMS.has(t) || /^\d+$/.test(t)) continue
    t = snapToHay(t, hay)
    if (!t || t.length < 2 || GENERIC_TERMS.has(t)) continue
    const c = hay.split(t).length - 1
    if (c < minCount || c > maxCount) continue
    if (!out.includes(t)) out.push(t)
    if (out.length >= 4) break
  }
  return out
}

// 兜底（不用模型时）：从「当前这句 + 上一句对方的话」抽词，过泛词表 + 频次，再验证命中。
export function smartRecallTerms(query, prevUserText, olderPool) {
  const text = [String(query || ''), String(prevUserText || '')].filter(Boolean).join(' ')
  let terms = []
  try {
    terms = extractRecallTerms(text)
  } catch {}
  const hay = (Array.isArray(olderPool) ? olderPool : []).map((m) => String((m && m.content) || '')).join('\n')
  if (!hay) return []
  // 先试正则抽取的词（快、准），但必须真能搜到、且不是泛词；抽不出能用的就返回空，
  // 交给上层用模型理解式选词兜底。
  return sanitizeTerms(terms, hay)
}

// 把用户这句话按标点/虚词切成 2~5 字的短候选，挑能在存档命中的（兜底，防整词粘连）。
export function substringCandidates(s) {
  const clean = String(s || '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, ' ')
  const segs = clean.split(/\s+/).filter(Boolean)
  const out = []
  for (const seg of segs) {
    const c = seg.replace(/^(还|记不记得|记得|你|我|以前|之前|最开始|开始|那|只|的|养|叫|什么|名字|吗|呢)+/g, '')
    // 取 2~5 字的所有子串（去重，长的优先），够用即可
    for (let len = Math.min(5, c.length); len >= 2; len--) {
      for (let i = 0; i + len <= c.length; i++) {
        const t = c.slice(i, i + len)
        if (!GENERIC_TERMS.has(t) && !out.includes(t)) out.push(t)
      }
    }
  }
  return out
}

// 取「存档里真实存在的最长实体子串」：从长到短扫这句话，挑非重叠、能搜到的片段。
// 这是「搜不到整句/整串」时的兜底，保证选出的词一定命中（如「最开始养的那只三花猫」→「那只三花猫」）。
export function bestSubstringTerms(s, hay, limit = 3) {
  const clean = String(s || '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '')
  if (!clean || !hay) return []
  const chosen = []
  const used = new Array(clean.length).fill(false)
  const REJECT = /记不记得|还记得|记得|回忆|之前|上次|以前|刚刚|刚才|最开始|开始|那个|这个|那些|这些|什么|叫什|那只|这只|我们|你们|说过|提过|聊过|问过/
  for (let len = Math.min(6, clean.length); len >= 2 && chosen.length < limit; len--) {
    for (let i = 0; i + len <= clean.length; i++) {
      if (used.slice(i, i + len).some(Boolean)) continue
      const t = clean.slice(i, i + len)
      if (GENERIC_TERMS.has(t) || /^\d+$/.test(t)) continue
      if (REJECT.test(t)) continue
      if (!/[\u4e00-\u9fa5]/.test(t)) continue // 至少要含中文，别选英文碎片
      if (!hay.includes(t)) continue
      chosen.push(t)
      for (let k = i; k < i + len; k++) used[k] = true
      if (chosen.length >= limit) break
    }
  }
  return chosen
}

// 把最近几轮渲染成紧凑文字，交给小模型理解「这轮在回头指什么」。
function renderRoundSnippet(msgs, turnsBack = 6) {
  const turns = buildTurns(Array.isArray(msgs) ? msgs : [])
  const win = turns.slice(-turnsBack)
  const lines = []
  for (const t of win) {
    if (t.user) lines.push('对方：' + String(t.user.content).replace(/\s+/g, ' ').slice(0, 120))
    for (const a of t.assistants.slice(-3)) lines.push('我：' + String(a.content).replace(/\s+/g, ' ').slice(0, 80))
  }
  return lines.join('\n')
}

// 用便宜模型「理解整轮对话」后决定：要翻旧聊天的话，用哪几个实体词最准。
// 这是「智能回指」的核心——不是拿整句硬搜，而是先理解再选词；没有明确实体就返回空（不乱搜）。
async function pickRecallTermsLLM(ctx, roundSnippet) {
  const sys = `你是一个「检索词选择器」。下面是一个聊天角色最近几轮和对方的对话。\
对方这一句可能在回头接之前聊过的旧事（比如「那个」「上次说的」「第二个呢」），但没说清是什么。\
请判断：如果要到更早的聊天记录里去找他指的这件事，应该用哪几个「实体词」去搜最准。\
实体词 = 人名、作品名、游戏名、地名、专有名词、明确的物品/事件词。\
规则：\
- 只输出 JSON 数组，元素是 1~3 个字符串，例如 ["沉星之序"] 或 ["蛊真人","方源"]。\
- 每个词必须是「会在原话里逐字出现」的实体名，取最短的准确称呼（别把一整句描述塞进来）。\
- 不要输出「刚刚」「那个」「第二个」这类没有检索价值的词。\
- 如果这一句没什么可检索的实体（纯情绪、寒暄、或答案就在最近几轮里），输出 []。`
  let text = ''
  try {
    const { provider, model } = extractSelection(tune())
    for await (const chunk of ctx.llm.stream({
      provider,
      model,
      system: sys,
      messages: [{ role: 'user', content: [{ type: 'text', text: roundSnippet }] }],
      temperature: 0.2,
      maxTokens: 80,
      reasoningEffort: 'low',
    })) {
      if (isText(chunk)) text += chunk.text
    }
  } catch {
    return []
  }
  const i = text.indexOf('[')
  const j = text.lastIndexOf(']')
  if (i < 0 || j <= i) return []
  try {
    const arr = JSON.parse(text.slice(i, j + 1))
    return Array.isArray(arr) ? arr.map((s) => String(s || '').trim()).filter(Boolean) : []
  } catch {
    return []
  }
}

function parseJson(text) {
  let t = String(text || '').trim()
  if (t.startsWith('```')) t = t.replace(/^```[a-zA-Z]*\s*/, '').replace(/\s*```$/, '')
  const i = t.indexOf('{')
  const j = t.lastIndexOf('}')
  if (i < 0 || j <= i) throw new Error('no json')
  return JSON.parse(t.slice(i, j + 1))
}

// ---------- 分层记忆：事件卡 + 主动回忆 ----------

function loadMemory() {
  const d = readJsonUrl(EPISODES_URL, null)
  if (d && typeof d === 'object') {
    return {
      cursor: d.cursor && typeof d.cursor === 'object' ? d.cursor : {},
      episodes: Array.isArray(d.episodes) ? d.episodes : [],
      summary: typeof d.summary === 'string' ? d.summary : '',
      weekly: Array.isArray(d.weekly) ? d.weekly : [],
      monthly: Array.isArray(d.monthly) ? d.monthly : [],
      // 从「她记住的」里挤出来的旧条目归档：不再常驻 system，但能被关键词触发召回
      notesArchive: Array.isArray(d.notesArchive) ? d.notesArchive : [],
    }
  }
  return { cursor: {}, episodes: [], summary: '', weekly: [], monthly: [], notesArchive: [] }
}

function writeMemory(mem) {
  try { mkdirSync(MEMORY_URL, { recursive: true }) } catch {}
  writeJsonUrl(EPISODES_URL, mem)
}

// ---------- 归纳层：把散落的事件卡/原文整理成一段连贯记忆 ----------
// 这是「搜索 → 整理 → 内化」的关键一步。事件卡是碎片，模型需要先把它们读成
// 一段「这件事到底是什么」，之后才能像真记得一样自然地说出来。
// 按主题词缓存：第一次整理烧一次额度，之后同主题直接读缓存，不再重复调用。

function loadDigest() {
  const d = readJsonUrl(DIGEST_URL, null)
  if (d && typeof d === 'object' && d.items) return d.items
  return {}
}

function writeDigest(items) {
  try { mkdirSync(MEMORY_URL, { recursive: true }) } catch {}
  writeJsonUrl(DIGEST_URL, { items, updatedAt: new Date().toISOString() })
}

// 生成主题键：用用户当前这句话里最具体的实体词（不足则退化为整句哈希）
function digestKey(query, terms) {
  const t = Array.isArray(terms) ? terms.filter((x) => x && x.length >= 2) : []
  if (t.length) return t.slice(0, 3).join('+')
  const s = String(query || '').replace(/\s+/g, '').slice(0, 24)
  return s || 'general'
}

// 把检索到的事件卡和原文片段，整理成「角色自己能说出口」的一段记忆。
// 不写时间线、不写「某年某月」，只提炼「这件事是什么、为什么对她重要」。
async function digestRecall(ctx, query, recall, backText) {
  if (!ctx || !ctx.llm) return ''
  const cards = (Array.isArray(recall) ? recall : []).map((e) => {
    const tag = e.status === 'idea' ? '构想' : e.status === 'plan' ? '说过要做' : '发生过的'
    return `· [${tag}] ${e.theme}：${e.content}`
  })
  const parts = []
  // 关键：优先且仅用「真实原文片段」来整理。事件卡召回靠 bigram，常常误召回无关卡
  // （实测「沉星之序」会召回「宝宝我想你了」等 5 条无关卡），拿它们去编会生成假记忆。
  // 所以有原文就只用原文；没有原文才退而用记忆卡（且措辞要保守）。
  if (backText) parts.push('相关原文片段：\n' + backText)
  else if (cards.length) parts.push('相关记忆卡（可能不完全对得上，谨慎）：\n' + cards.join('\n'))
  if (!parts.length) return ''

  const sys = `你是一个聊天角色的记忆整理员。下面是从聊天记录里搜出来的碎片，你需要把它们读成一两句连贯的话，变成「自己确实记得」的口气。

要求：
- 用第一人称「我」回忆，说清这件事/这个东西是什么、跟对方什么关系。
- 不要把多条碎片一条条罗列，要合成一个整体的理解。
- 不要编造碎片里没有的新事实；碎片有出入就拿最可信的那条。
- 只输出这段记忆本身，不要前缀、不要「我记得」开头也可以，直接说。150 字以内。`

  const userText = parts.join('\n\n')
  let text = ''
  try {
    const { provider, model } = extractSelection(tune())
    for await (const chunk of ctx.llm.stream({
      provider,
      model,
      system: sys,
      messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }],
      temperature: 0.4,
      maxTokens: 300,
      reasoningEffort: 'low',
    })) {
      if (isText(chunk)) text += chunk.text
    }
  } catch {
    return ''
  }
  return text.replace(/\s+/g, ' ').trim().slice(0, 300)
}

// ---------- L0 人物事实层：永久词条，永不删 ----------

function loadFacts() {
  const d = readJsonUrl(FACTS_URL, null)
  if (Array.isArray(d)) return d
  if (d && typeof d === 'object' && Array.isArray(d.facts)) return d.facts
  return []
}

function writeFacts(facts) {
  try { mkdirSync(MEMORY_URL, { recursive: true }) } catch {}
  writeJsonUrl(FACTS_URL, facts)
}

// 拆成两块：normal 是每轮都一样的常驻事实（可以放进静态系统前缀吃缓存），
// sensitive 只跟当前这句话有关（放动态尾巴）。
// opts.splitTopics=true（GPT 用）：带 topic 标记的事实不进常驻，只在触发词命中时进 topics，
// 常驻只留核心事实 + 一行主题索引。不传时行为不变（全部常驻）。
export function factsPartsForMessage(msg, opts = {}) {
  const facts = loadFacts()
  if (!facts.length) return { normal: '', sensitive: '', topics: '' }
  const splitTopics = !!(opts && opts.splitTopics)
  const text = String(msg || '')
  const qGrams = bigrams(text)
  // 中文单字也常是关键（「猫」「咪」），二元词抓不到。用「字频」做稀有度判定：
  // 只在事实库里出现得少的字才算有效信号，避免「的/我/你」这种把什么都点亮。
  const COMMON_CHARS = '你我他她它的了是吗呢吧啊呀哦叫什名么还记想说的过之前个这那有没要会能就对也都和与在到从把被让给很太更最不'
  const df = new Map()
  for (const f of facts) {
    const seen = new Set(Array.from((f.key || '') + (f.facts || []).join('')))
    for (const ch of seen) df.set(ch, (df.get(ch) || 0) + 1)
  }
  const maxDF = Math.max(3, Math.ceil(facts.length * 0.12))
  const sensitive = []
  const normal = []
  const topicHits = []
  const topicNames = []
  for (const f of facts) {
    if (!f || typeof f.key !== 'string') continue
    if (f.sensitive) {
      let hit = text.includes(f.key)
      if (!hit) {
        const content = f.key + ' ' + (f.facts || []).join(' ')
        const ft = bigrams(content)
        let ov = 0
        for (const g of qGrams) if (ft.has(g)) ov++
        if (ov >= 2) hit = true
        else {
          // 稀有单字重合（「猫」「咪」）
          const chars = new Set(Array.from(content))
          for (const ch of text) {
            if (COMMON_CHARS.includes(ch)) continue
            if (!chars.has(ch)) continue
            if ((df.get(ch) || 99) <= maxDF) { hit = true; break }
          }
        }
      }
      if (hit) sensitive.push(f)
    } else if (splitTopics && f.topic) {
      // 主题索引必须永远列出全部主题（不随当前消息增删），否则常驻前缀每轮都在变，
      // GPT 的整段 system 缓存会全部失效（2026-12-20 实测：几乎每次 0 命中）。
      topicNames.push(f.key)
      const low = text.toLowerCase()
      const hit = (Array.isArray(f.triggers) ? f.triggers : []).some((k) => k && low.includes(String(k).toLowerCase()))
      if (hit) topicHits.push(f)
    } else {
      normal.push(f)
    }
  }
  const pick = (list, max) => list.slice(0, max).map((f) =>
    `· ${f.key}：${(f.facts || []).join('；')}`
  ).join('\n')
  // 普通词条常驻少量，敏感词条只在被提及时才注入
  const partsN = []
  const partsS = []
  const partsT = []
  // pin 的词条永远排最前、必注入（如「我的形象」这种自我认知，绝不能被挤出）
  normal.sort((a, b) => (b.pin ? 1 : 0) - (a.pin ? 1 : 0))
  if (normal.length) partsN.push('【你一直记得的对方的事实】\n' + pick(normal, 20))
  if (splitTopics && topicNames.length) {
    partsN.push('【你还记得这些方面（聊到相关时会想起来）：' + topicNames.join('、') + '】')
  }
  if (splitTopics && topicHits.length) {
    partsT.push('【对方这句聊到了这些，你想起来了】\n' + pick(topicHits, 6))
  }
  if (sensitive.length) partsS.push('【对方主动提到了这些，你才接着聊，平时别主动提】\n' + pick(sensitive, 8))
  return { normal: partsN.join('\n\n'), sensitive: partsS.join('\n\n'), topics: partsT.join('\n\n') }
}

export function factsBlockForMessage(msg) {
  const p = factsPartsForMessage(msg)
  return [p.normal, p.sensitive].filter(Boolean).join('\n\n')
}

// 词条编辑/删除（设置面板用）
async function factsPost(req, res) {
  let body
  try {
    body = await readJson(req)
  } catch {
    return sendJson(res, 400, { error: 'bad json' })
  }
  const action = String(body && body.action || 'save')
  const facts = loadFacts()
  if (action === 'save') {
    const key = String(body && body.key || '').trim().slice(0, 24)
    const list = (Array.isArray(body && body.facts) ? body.facts : [])
      .map((s) => String(s || '').trim().slice(0, 40))
      .filter(Boolean)
      .slice(0, 20)
    if (!key || !list.length) return sendJson(res, 400, { error: 'bad facts' })
    const idx = facts.findIndex((f) => f && f.key === key)
    const item = { key, facts: list, sensitive: !!body.sensitive }
    if (idx >= 0) facts[idx] = item
    else facts.push(item)
    writeFacts(facts)
    return sendJson(res, 200, { ok: true, facts })
  }
  if (action === 'delete') {
    const key = String(body && body.key || '').trim()
    const next = facts.filter((f) => f && f.key !== key)
    writeFacts(next)
    return sendJson(res, 200, { ok: true, facts: next })
  }
  return sendJson(res, 400, { error: 'bad action' })
}

// POST /page-request —— 聊天里她请求「帮忙打开某个网页」，对方把正文贴回来。
// 把贴来的正文存成可翻文档（和探索贴正文同一套），并记一小段探索经历，方便她以后接着用。
function docNameFromSource(url, note) {
  const u = String(url || '').trim()
  if (u) {
    try {
      const parsed = new URL(u)
      const last = parsed.pathname.split('/').filter(Boolean).pop() || parsed.hostname
      return decodeURIComponent(last).slice(0, 80) || parsed.hostname
    } catch {
      return u.slice(0, 80)
    }
  }
  const n = String(note || '').trim()
  return n ? n.slice(0, 60) : '贴来的正文'
}

async function pageRequestPost(req, res) {
  let body
  try {
    body = await readJson(req)
  } catch {
    return sendJson(res, 400, { error: 'bad json' })
  }
  const url = String(body && body.url || '').trim().slice(0, 500)
  const note = String(body && body.note || '').trim().slice(0, 200)
  const text = String(body && body.text || '').trim()
  try {
    if (text) {
      // 统一进文档库：聊天记录里只留引用条，正文永远不塞进 messages。
      const saved = DOC_STORE.saveDoc(DOCS_DIR, {
        text,
        name: docNameFromSource(url, note),
        kind: 'pasted',
        source: url || '',
      })
      // 记一小段经历：以后她聊到相关话题，能想起「上次让人帮忙看过这个站」
      if (url) recordPageRequest({ url, note })
      // 顺手生成一段「开头摘要」，供聊天里引用时带一句轻量说明
      let summary = ''
      try {
        const doc = DOC_STORE.loadDoc(DOCS_DIR, EXPLORE_DOCS_DIR, saved && saved.docId)
        summary = DOC_STORE.headSummary(doc, 700)
        if (summary) {
          DOC_STORE.writeDocMeta(DOCS_DIR, saved.docId, { ...(DOC_STORE.readDocMeta(DOCS_DIR, saved.docId) || {}), summary, updatedAt: new Date().toISOString() })
        }
      } catch {}
      return sendJson(res, 200, {
        ok: true,
        docId: saved && saved.docId,
        chars: saved && saved.chars,
        pages: saved && saved.pages,
        name: docNameFromSource(url, note),
        summary,
      })
    }
    // 没贴正文（只是点开看了/关掉了）：不存文档，但要记一下「她曾请求过这个站」，
    // 避免反复请求同一个打不开的站。
    if (url) recordPageRequest({ url, note })
    return sendJson(res, 200, { ok: true })
  } catch (e) {
    return sendJson(res, 500, { error: String((e && e.message) || e).slice(0, 160) })
  }
}

// ---------- 文档：把「甩过来的文件 / 大段文本」存成可浏览文档 ----------
// 关键：聊天里没有工具调用能力，所以这里只负责存 + 生成摘要；聊天时由服务端按需
// 取「首页摘要 / 关键词命中」注入那一轮，全文不进 messages。

const PDF_PYTHON_PATH = PYTHON
const DOC_EXTRACT_SCRIPT = fileURLToPath(new URL('./doc-extract.py', import.meta.url))

// 统一文档解析：调 doc-extract.py，产出正文 + 内嵌图片（图片存 data/docs/<docId>/images）
function extractAnyFile(buf, name) {
  return new Promise((resolve) => {
    let dir = null
    try {
      dir = mkdtempSync(join(tmpdir(), 'doc-extract-'))
      const safeName = String(name || 'file').replace(/[^\w.\-\u4e00-\u9fa5]/g, '_').slice(-80) || 'file'
      const f = join(dir, safeName)
      writeFileSync(f, buf)
      execFile(PDF_PYTHON_PATH, [DOC_EXTRACT_SCRIPT, f, dir], {
        timeout: 90000,
        maxBuffer: 128 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      }, (err, stdout) => {
        try {
          if (err) return resolve({ ok: false, error: String((err && err.message) || err).slice(0, 300) })
          let result = null
          try { result = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')) } catch {}
          if (!result || !result.ok) return resolve({ ok: false, error: (result && result.error) || '解析失败' })
          const text = readFileSync(join(dir, 'text.txt'), 'utf8')
          const imgDir = join(dir, 'images')
          const images = []
          try {
            for (const n of readdirSync(imgDir)) if (/^img_/.test(n)) images.push({ name: n, bytes: readFileSync(join(imgDir, n)) })
          } catch {}
          resolve({ ok: true, text, images, kind: result.kind, pages: result.pages || null })
        } finally {
          try { if (dir) rmSync(dir, { recursive: true, force: true }) } catch {}
        }
      })
    } catch (e) {
      try { if (dir) rmSync(dir, { recursive: true, force: true }) } catch {}
      resolve({ ok: false, error: String((e && e.message) || e) })
    }
  })
}

function extractPdfAllPages(buf) {
  return new Promise((resolve) => {
    let dir = null
    try {
      dir = mkdtempSync(join(tmpdir(), 'doc-pdf-'))
      const f = join(dir, 'doc.pdf')
      writeFileSync(f, buf)
      const script = [
        'import sys, json',
        'from pypdf import PdfReader',
        'r = PdfReader(sys.argv[1])',
        'out = []',
        'for p in r.pages:',
        '    out.append(p.extract_text() or "")',
        'sys.stdout.reconfigure(encoding="utf-8")',
        'print(json.dumps({"pages": len(out), "text": "\\n\\n".join(out)}))',
      ].join('\n')
      execFile(PDF_PYTHON_PATH, ['-c', script, f], { timeout: 60000, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
        try { if (dir) rmSync(dir, { recursive: true, force: true }) } catch {}
        if (err) return resolve({ ok: false, error: String((err && err.message) || err) })
        try {
          const j = JSON.parse(String(stdout || '{}'))
          resolve({ ok: true, pages: j.pages || 0, text: String(j.text || '') })
        } catch {
          resolve({ ok: false, error: 'bad pdf output' })
        }
      })
    } catch (e) {
      try { if (dir) rmSync(dir, { recursive: true, force: true }) } catch {}
      resolve({ ok: false, error: String((e && e.message) || e) })
    }
  })
}

// POST /doc —— body:
//   { name, text, kind?, source? }              直接一段大文本
//   { name, dataUrl: "data:application/pdf;base64,..." }  PDF
//   { name, fileBase64, mime }                  通用文件（目前支持 pdf / 文本类）
async function docPost(req, res) {
  let body
  try {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const buf = Buffer.concat(chunks)
    if (buf.length > 40 * 1024 * 1024) return sendJson(res, 413, { error: '文件太大（上限 40MB）' })
    const raw = buf.toString('utf8')
    body = raw ? JSON.parse(raw) : {}
  } catch {
    return sendJson(res, 400, { error: 'bad json' })
  }
  const name = String(body && body.name || '').trim().slice(0, 120) || '未命名文档'
  const source = String(body && body.source || '').trim().slice(0, 500)
  try {
    let text = String(body && body.text || '')
    let kind = String(body && body.kind || '').trim() || 'text'
    let images = []
    let realPages = null
    const b64 = String(body && (body.dataUrl || body.fileBase64) || '')
    const mime = String(body && body.mime || '')
    if (b64) {
      const m = b64.match(/^data:([^;]+);base64,([\s\S]+)$/)
      const type = (m && m[1]) || mime || 'application/octet-stream'
      const data = Buffer.from((m && m[2]) || b64, 'base64')
      if (/\.pdf$/i.test(name) && data.subarray(0, 4).toString('latin1') !== '%PDF') {
        return sendJson(res, 400, { error: '这不是有效的 PDF 文件' })
      }
      // 统一解析：docx / doc / pdf / mht / html / rtf / odt / txt / 代码……
      const parsed = await extractAnyFile(data, name)
      if (!parsed.ok) return sendJson(res, 415, { error: '读不了这个文件：' + String(parsed.error || '').slice(0, 200) })
      if (!parsed.text || !parsed.text.trim()) {
        return sendJson(res, 422, { error: '这个文件里没抽到文字（可能是扫描版 PDF 或纯图片）。' })
      }
      text = parsed.text
      kind = parsed.kind || 'text'
      images = Array.isArray(parsed.images) ? parsed.images : []
      realPages = parsed.pages || null
    }
    if (!text.trim()) return sendJson(res, 400, { error: '没有正文内容' })
    const saved = DOC_STORE.saveDoc(DOCS_DIR, { text, name, kind, source, pages: realPages })
    // 内嵌图片单独落盘，之后她「看」文档里的插图用
    let imageCount = 0
    if (images.length && saved && saved.docId) {
      const imgDir = join(DOCS_DIR, saved.docId + '.images')
      try { mkdirSync(imgDir, { recursive: true }) } catch {}
      for (const im of images) {
        try {
          writeFileSync(join(imgDir, im.name), im.bytes)
          imageCount += 1
        } catch {}
      }
    }
    // 开头摘要（Abstract / 摘要 / 开头一段），给聊天引用时带一句轻量说明
    let summary = ''
    try {
      const doc = DOC_STORE.loadDoc(DOCS_DIR, EXPLORE_DOCS_DIR, saved && saved.docId)
      summary = DOC_STORE.headSummary(doc, 700)
      if (summary) {
        DOC_STORE.writeDocMeta(DOCS_DIR, saved.docId, { ...(DOC_STORE.readDocMeta(DOCS_DIR, saved.docId) || {}), summary, updatedAt: new Date().toISOString() })
      }
    } catch {}
    return sendJson(res, 200, {
      ok: true,
      docId: saved && saved.docId,
      name,
      chars: saved && saved.chars,
      pages: saved && saved.pages,
      kind,
      images: imageCount,
      summary,
    })
  } catch (e) {
    return sendJson(res, 500, { error: String((e && e.message) || e).slice(0, 200) })
  }
}

// ---------- 书架 / 书桌：一本书的持续精读 ----------
// 书桌 = 当前正在读的那本书（同一时间一本）。进度和笔记存在书上，随时可续。
// 只有在书桌上时，她才拿到「当前阅读单元」；平时不占上下文。

function loadShelfState() {
  const d = readJsonUrl(SHELF_STATE_URL, null)
  return (d && typeof d === 'object') ? { active: d.active || null } : { active: null }
}
function writeShelfState(st) {
  writeJsonUrl(SHELF_STATE_URL, { active: st.active || null, updatedAt: new Date().toISOString() })
}

function bookInfo(book) {
  return {
    id: book.id, name: book.name, docId: book.docId,
    units: (book.units || []).length, cursor: book.cursor || 0,
    notes: (book.notes || []).length, cards: (book.cards || []).length,
    pages: book.pages || null,
    unitPages: (book.units || []).map((u) => ({ i: u.i, pageStart: u.pageStart, pageEnd: u.pageEnd, chars: u.chars })),
    finished: !!book.finished,
  }
}

async function shelfPost(req, res) {
  if (!SHELF_ENABLED) return sendJson(res, 503, { error: '书架暂时停用' })
  let body
  try { body = await readJson(req) } catch { return sendJson(res, 400, { error: 'bad json' }) }
  const action = String((body && body.action) || '')
  try {
    if (action === 'list') {
      migrateShelfPages()
      const st = loadShelfState()
      return sendJson(res, 200, { ok: true, active: st.active, books: SHELF_STORE.listBooks(SHELF_DIR) })
    }
    if (action === 'add') {
      const docId = String((body && body.docId) || '')
      const doc = DOC_STORE.loadDoc(DOCS_DIR, EXPLORE_DOCS_DIR, docId)
      if (!doc) return sendJson(res, 404, { error: '找不到这个文档' })
      const book = SHELF_STORE.addBook(SHELF_DIR, { docId, name: doc.name || '未命名', docText: doc.text, pages: doc.pages || null })
      return sendJson(res, 200, { ok: true, book: bookInfo(book) })
    }
    if (action === 'remove') {
      const id = String((body && body.id) || '')
      SHELF_STORE.deleteBook(SHELF_DIR, id)
      const st = loadShelfState()
      if (st.active === id) writeShelfState({ active: null })
      return sendJson(res, 200, { ok: true })
    }
    if (action === 'open') {
      const id = String((body && body.id) || '')
      const book = SHELF_STORE.loadBook(SHELF_DIR, id)
      if (!book) return sendJson(res, 404, { error: '找不到这本书' })
      writeShelfState({ active: id })
      return sendJson(res, 200, { ok: true, book: bookInfo(book) })
    }
    if (action === 'close') {
      writeShelfState({ active: null })
      return sendJson(res, 200, { ok: true })
    }
    if (action === 'read') {
      // 不传 id 时读「书桌上当前那本」
      const id = String((body && body.id) || loadShelfState().active || '')
      const book = SHELF_STORE.loadBook(SHELF_DIR, id)
      if (!book) return sendJson(res, 404, { error: '找不到这本书' })
      const unit = SHELF_STORE.currentUnit(book, DOCS_DIR, EXPLORE_DOCS_DIR)
      if (!unit) return sendJson(res, 200, { ok: true, unit: null })
      return sendJson(res, 200, {
        ok: true,
        book: bookInfo(book),
        unit: {
          index: unit.index, text: unit.text, images: unit.images.slice(0, 9), total: unit.total,
          pageStart: unit.unit.pageStart, pageEnd: unit.unit.pageEnd, chars: unit.unit.chars,
        },
        cards: (book.cards || []).slice(-6).map((c) => ({ pageStart: c.pageStart, pageEnd: c.pageEnd, theme: c.theme, content: c.content })),
      })
    }
    if (action === 'note') {
      const id = String((body && body.id) || loadShelfState().active || '')
      const text = String((body && body.text) || '').trim().slice(0, 600)
      const book = SHELF_STORE.loadBook(SHELF_DIR, id)
      if (!book) return sendJson(res, 404, { error: '找不到这本书' })
      if (text) book.notes = (book.notes || []).concat([{ unit: book.cursor || 0, at: new Date().toISOString(), text }]).slice(-200)
      SHELF_STORE.saveBook(SHELF_DIR, book)
      return sendJson(res, 200, { ok: true, notes: (book.notes || []).length })
    }
    if (action === 'next') {
      const id = String((body && body.id) || loadShelfState().active || '')
      const book = SHELF_STORE.loadBook(SHELF_DIR, id)
      if (!book) return sendJson(res, 404, { error: '找不到这本书' })
      book.cursor = Math.min((book.units || []).length, (book.cursor || 0) + 1)
      SHELF_STORE.saveBook(SHELF_DIR, book)
      return sendJson(res, 200, { ok: true, book: bookInfo(book) })
    }
    if (action === 'seek') {
      const id = String((body && body.id) || loadShelfState().active || '')
      const idx = Math.max(0, Number((body && body.index) || 0) || 0)
      const book = SHELF_STORE.loadBook(SHELF_DIR, id)
      if (!book) return sendJson(res, 404, { error: '找不到这本书' })
      book.cursor = Math.min(idx, (book.units || []).length)
      SHELF_STORE.saveBook(SHELF_DIR, book)
      return sendJson(res, 200, { ok: true, book: bookInfo(book) })
    }
    return sendJson(res, 400, { error: 'bad action' })
  } catch (e) {
    return sendJson(res, 500, { error: String((e && e.message) || e).slice(0, 200) })
  }
}

// 书桌上这本书的当前单元（给聊天注入）
function activeShelfUnit() {
  const st = loadShelfState()
  if (!st.active) return null
  const book = SHELF_STORE.loadBook(SHELF_DIR, st.active)
  if (!book) return null
  const unit = SHELF_STORE.currentUnit(book, DOCS_DIR, EXPLORE_DOCS_DIR)
  if (!unit) return null
  return { book, unit }
}

function loadBookFresh(id) {
  try { return SHELF_STORE.loadBook(SHELF_DIR, id) } catch { return null }
}

// 这一句是不是「在读这本书」。书在桌上不代表每轮都要读；只有明确的读/聊这本书
// 或谈到书里的内容时才注入正文和图，闲聊轮一律不注入。
const SHELF_READ_CUES = /读|这一段|这页|下一页|上一页|翻页|书|文档|这段|刚才那(段|页)|里面(说|讲)|这篇|图\d|第\d+页|作者|书里/
function isShelfReadIntent(text, book) {
  const s = String(text || '')
  if (!s.trim()) return false
  if (SHELF_READ_CUES.test(s)) return true
  // 提到书名里的关键词（如「风之旅人」）也算
  const name = String((book && book.name) || '').replace(/\.\w+$/, '')
  const core = name.replace(/[《》\s]/g, '').slice(0, 8)
  return !!core && s.includes(core)
}

// 老书升级：文档后来拿到了真实页数，就按真实页重建单元（保留进度、笔记、卡片）。
let shelfPageMigrating = false
function migrateShelfPages() {
  if (shelfPageMigrating) return
  shelfPageMigrating = true
  try {
    for (const rec of SHELF_STORE.listBooks(SHELF_DIR)) {
      if (rec.pages) continue
      const book = SHELF_STORE.loadBook(SHELF_DIR, rec.id)
      if (!book || book.pages) continue
      const doc = DOC_STORE.loadDoc(DOCS_DIR, EXPLORE_DOCS_DIR, book.docId)
      if (!doc) continue
      let pages = doc.pages || pageHintFromName(doc.name || book.name)
      if (!pages) continue
      if (!doc.pages) {
        // 把识别到的页数登记进文档，之后都按真实页
        try {
          const p = DOC_STORE.loadDoc(DOCS_DIR, EXPLORE_DOCS_DIR, book.docId)
          if (p) {
            const fp = new URL('./docs/' + String(book.docId).replace(/[^A-Za-z0-9_-]/g, '') + '.json', DATA_URL)
            const raw = JSON.parse(readFileSync(fp, 'utf8'))
            raw.pages = pages
            writeJsonUrl(fp, raw)
          }
        } catch {}
      }
      SHELF_STORE.rebuildWithPages(SHELF_DIR, book, doc.text, pages)
    }
  } catch {} finally {
    shelfPageMigrating = false
  }
}

// 从文件名里的「63页」这种提示取页数（老文档没有元信息时的兜底）
function pageHintFromName(name) {
  const m = String(name || '').match(/(\d+)\s*页/)
  const n = m ? Number(m[1]) : 0
  return n >= 2 && n <= 2000 ? n : null
}

// 书不在桌上时：从书架的阅读卡里挑「和当前话题相关」的几条，轻量注入。
// 这是解决「书下桌就失忆」的关键：记得读过，但不背全文；并明确边界，防瞎说。
function shelfMemoryBlock(query) {
  try {
    const books = SHELF_STORE.listBooks(SHELF_DIR)
    if (!books.length) return ''
    const q = String(query || '')
    const qG = bigrams(q)
    const hits = []
    for (const rec of books) {
      const book = SHELF_STORE.loadBook(SHELF_DIR, rec.id)
      if (!book) continue
      for (const c of book.cards || []) {
        const text = `${book.name} ${c.theme} ${c.content} ${(c.keywords || []).join(' ')}`
        let score = 0
        if (q && text.includes(q)) score += 3
        for (const kw of c.keywords || []) if (kw && q.includes(kw)) score += 2
        const tg = bigrams(text)
        let ov = 0
        for (const g of qG) if (tg.has(g)) ov++
        score += Math.min(2, ov * 0.15)
        if (score > 0.6) hits.push({ book, card: c, score })
      }
    }
    if (!hits.length) return ''
    hits.sort((a, b) => b.score - a.score)
    const lines = hits.slice(0, 3).map(({ book, card }) =>
      `· 《${String(book.name).replace(/\.\w+$/, '')}》第${card.pageStart + 1}-${card.pageEnd + 1}页：${card.theme}——${card.content}`)
    return '【我们一起读过的书，你记得这些（没读到的部分别编）】\n' + lines.join('\n') +
      '\n（这些是你读过的书留下的印象；不要主动长篇复述，对方问起就自然接，没读到的部分直说没读到。）'
  } catch { return '' }
}

// 她读完一个单元后，自动压成一条「阅读卡」，同时写进书架和统一事件记忆。
// 便宜模型、短输出；失败就跳过，不阻塞聊天。
export async function makeReadingCard(ctx, book, unit, excerpt) {
  // 提取模型偶尔 502/很慢：最多等 8 秒，超时或失败就直接用本地摘要，保证卡片一定落下。
  const local = () => localReadingCard(unit, excerpt, book.replyText)
  return await Promise.race([
    makeReadingCardLLM(ctx, book, unit, excerpt).catch(() => null),
    new Promise((r) => setTimeout(() => r(null), 8000)),
  ]).then((card) => card || local())
}

async function makeReadingCardLLM(ctx, book, unit, excerpt) {
  const sys = `你在帮一个读者整理她刚读完的一段书的记忆。只输出 JSON，不要别的字。
{"theme":"12字以内概括这段最值得记的点","content":"她读完这段会记住的关键内容，25~50字","keywords":["3~5个能被以后搜到的词"]}
要求：只记这段里真实写了的东西，不要编造；如果这段主要是图，就写图在说明什么。`
  const userText = `书名：${book.name}\n这是第 ${u.pageStart + 1}~${u.pageEnd + 1} 页。\n` +
    `她读完后自己说的话（这是重点，卡片要写她真正读懂了什么）：\n${String(book.replyText || '').slice(0, 1200)}\n\n` +
    `这一段原文（只用来核对，不要照抄标题/译者/网站信息）：\n${String(excerpt).slice(0, 900)}`
  let text = ''
  try {
    const { provider, model } = extractSelection(tune())
    for await (const chunk of ctx.llm.stream({
      provider, model, system: sys,
      messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }],
      temperature: 0.2, maxTokens: 200, reasoningEffort: 'low',
    })) {
      if (isText(chunk)) text += chunk.text
    }
  } catch { return null }
  let j = null
  try {
    const i = text.indexOf('{'), k = text.lastIndexOf('}')
    j = i >= 0 && k > i ? JSON.parse(text.slice(i, k + 1)) : null
  } catch {}
  if (!j || (!j.theme && !j.content)) return null
  return {
    unit: unit.i, pageStart: unit.pageStart, pageEnd: unit.pageEnd,
    theme: String(j.theme || '').slice(0, 30),
    content: String(j.content || '').slice(0, 200),
    keywords: (Array.isArray(j.keywords) ? j.keywords : []).map((s) => String(s).slice(0, 20)).filter(Boolean).slice(0, 6),
  }
}

// 把阅读卡并入统一记忆（L1 事件卡），书下桌也不会失忆。
export function localReadingCard(unit, excerpt, replyText) {
  // 优先用她自己说的话做卡片内容；原文只在她没说话时兜底。
  const spoken = String(replyText || '').replace(/\s+/g, ' ').trim()
  const text = (spoken || String(excerpt || '')).replace(/〔图 \d+〕/g, '').replace(/\s+/g, ' ').trim()
  if (!text) return null
  const first = text.split(/[。！？]/).map((s) => s.trim()).filter((s) => s.length >= 8)[0] || text.slice(0, 60)
  const terms = []
  for (const m of text.matchAll(/[\u4e00-\u9fa5]{2,6}/g)) {
    const t = m[0]
    if (['我们', '你们', '他们', '这个', '那个', '就是', '可以', '如果', '因为', '所以', '什么', '一个'].includes(t)) continue
    if (!terms.includes(t)) terms.push(t)
    if (terms.length >= 5) break
  }
  return { unit: unit.i, pageStart: unit.pageStart, pageEnd: unit.pageEnd, theme: first.slice(0, 26), content: text.slice(0, 120), keywords: terms }
}

function pushReadingCardToMemory(book, unit, card) {
  try {
    const mem = loadMemory()
    const pageLabel = `第${unit.pageStart + 1}-${unit.pageEnd + 1}页`
    const ep = {
      id: 'e-read-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
      ts: new Date().toISOString(),
      theme: `读《${String(book.name).replace(/\.\w+$/, '')}》${pageLabel}：${card.theme}`.slice(0, 40),
      content: card.content,
      mood: '',
      status: 'done',
      keywords: Array.from(new Set([...card.keywords, '书架', '精读', String(book.name).replace(/\.\w+$/, '').slice(0, 20)])).slice(0, 8),
      bookId: book.id,
    }
    mem.episodes = (mem.episodes || []).concat([ep])
    sinkEpisodesToWeekly(mem)
    sinkWeeklyToMonthly(mem)
    writeMemory(mem)
    return ep
  } catch { return null }
}

// ---------- 状态层：把「做了 / 没做」收拾成一小块 ----------
// 设计意图（用户明确要求）：
//  1. 隐性——她不用跟人对进度，只靠这块东西保证说话时别把「做过」当「想做」。
//  2. 大扫除——定期把散乱的卡合并成「已发生」「没发生」，别让两者叠在一起。
//  3. 不催人——悬而未决的事就让它悬着，对方不提就是不重要，绝不许主动提。

function loadState() {
  const d = readJsonUrl(STATE_URL, null)
  if (d && typeof d === 'object') {
    return {
      done: Array.isArray(d.done) ? d.done : [],
      pending: Array.isArray(d.pending) ? d.pending : [],
      updatedAt: typeof d.updatedAt === 'string' ? d.updatedAt : '',
      sweptAt: typeof d.sweptAt === 'string' ? d.sweptAt : '',
    }
  }
  return { done: [], pending: [], updatedAt: '', sweptAt: '' }
}

function writeState(st) {
  try { mkdirSync(MEMORY_URL, { recursive: true }) } catch {}
  writeJsonUrl(STATE_URL, st)
}

// 给模型看的一段极简状态。故意写得很短，别让它变成一份待办清单。
function stateBlock(st) {
  if (!st || (!st.done.length && !st.pending.length)) return ''
  const lines = []
  if (st.done.length) lines.push('已经发生过的：' + st.done.slice(-14).join('；'))
  if (st.pending.length) {
    lines.push('提过但还没做的（对方不提就别当回事，不用问，也不用催）：' + st.pending.slice(-8).join('；'))
  }
  return '【你现在心里有数的状态】\n' + lines.join('\n')
}

function parseEpisodes(text, refTs) {
  let t = String(text || '').trim()
  if (t.startsWith('```')) t = t.replace(/^```[a-zA-Z]*\s*/, '').replace(/\s*```$/, '')
  const i = t.indexOf('[')
  const j = t.lastIndexOf(']')
  if (i < 0 || j <= i) return []
  let arr
  try { arr = JSON.parse(t.slice(i, j + 1)) } catch { return [] }
  if (!Array.isArray(arr)) return []
  const now = Date.now()
  // 事件卡 ts 用消息真实时间而不是生成时刻，避免沉降按「生成日期」错位
  const baseTs = refTs ? new Date(refTs).getTime() : now
  return arr
    .filter((e) => e && typeof e === 'object')
    .map((e, k) => ({
      id: 'e-' + now + '-' + k + '-' + Math.random().toString(36).slice(2, 6),
      ts: new Date(baseTs).toISOString(),
      theme: String(e.theme || '').trim().slice(0, 24),
      content: String(e.content || '').trim().slice(0, 60),
      mood: String(e.mood || '').trim().slice(0, 12),
      status: ['done', 'plan', 'idea'].includes(String(e.status || '').trim())
        ? String(e.status).trim()
        : 'done',
      keywords: (Array.isArray(e.keywords) ? e.keywords : [])
        .map((s) => String(s || '').trim())
        .filter((s) => s && s.length <= 20)
        .slice(0, 6),
    }))
    .filter((e) => e.theme || e.content)
}

// L1 -> L2：把超量/超龄的事件卡按天归档成「按天归档」（字段名仍叫 weekly），永不删除
function sinkEpisodesToWeekly(mem) {
  const eps = mem.episodes || []
  const now = Date.now()
  const recent = []
  const sink = []
  for (const e of eps) {
    const age = e.ts ? (now - new Date(e.ts).getTime()) / 86400000 : 0
    // 先按年龄分开：超龄的必沉降；近期的按时间排序，只保留最新的 MAX_EPISODES 条
    if (age >= EPISODE_SINK_DAYS) sink.push(e)
    else recent.push(e)
  }
  recent.sort((a, b) => String(a.ts || '').localeCompare(String(b.ts || '')))
  const overflow = recent.length > MAX_EPISODES ? recent.slice(0, recent.length - MAX_EPISODES) : []
  sink.push(...overflow)
  const keep = recent.slice(-MAX_EPISODES)
  mem.episodes = keep
  if (!sink.length) return sink
  // 按天分组（没有 ts 的归到最早）
  const byDay = new Map()
  for (const e of sink) {
    const day = e.ts ? String(e.ts).slice(0, 10) : 'early'
    if (!byDay.has(day)) byDay.set(day, [])
    byDay.get(day).push(e)
  }
  // 合并到现有 weekly，去重按天
  const weekly = Array.isArray(mem.weekly) ? mem.weekly : []
  const weeklyMap = new Map(weekly.map((w) => [String(w.day || ''), w]))
  for (const [day, items] of byDay) {
    const prev = weeklyMap.get(day)
    const lines = items.map((e) => `${e.theme}：${e.content}`).join('\n')
    if (prev) {
      prev.themes = Array.from(new Set([...(prev.themes || []), ...items.map((e) => e.theme)]))
      prev.raw = (prev.raw || '') + '\n' + lines
    } else {
      weeklyMap.set(day, {
        day,
        themes: items.map((e) => e.theme),
        raw: lines,
      })
    }
  }
  mem.weekly = [...weeklyMap.values()].sort((a, b) => String(a.day).localeCompare(String(b.day)))
  if (mem.weekly.length > WEEKLY_MAX) mem.weekly = mem.weekly.slice(-WEEKLY_MAX)
  return sink
}

// L2 -> L3：超龄的按天归档合并成「月印象」，永不删除
// 月印象先关闭（2026-12-22）：90 天前的按天归档继续留在 weekly 里，不拼成超长的月 raw。
// 以后想恢复，把 MONTHLY_ARCHIVE_ENABLED 改回 true 即可。
const MONTHLY_ARCHIVE_ENABLED = false
function sinkWeeklyToMonthly(mem) {
  if (!MONTHLY_ARCHIVE_ENABLED) return []
  const weekly = mem.weekly || []
  const now = Date.now()
  const keep = []
  const sink = []
  for (const w of weekly) {
    const age = w.day && w.day !== 'early' ? (now - new Date(w.day + 'T00:00:00').getTime()) / 86400000 : 999
    if (age < 90) keep.push(w)
    else sink.push(w)
  }
  mem.weekly = keep
  if (!sink.length) return sink
  const byMonth = new Map()
  for (const w of sink) {
    const month = w.day && w.day !== 'early' ? String(w.day).slice(0, 7) : 'early'
    if (!byMonth.has(month)) byMonth.set(month, [])
    byMonth.get(month).push(w)
  }
  const monthly = Array.isArray(mem.monthly) ? mem.monthly : []
  const monthlyMap = new Map(monthly.map((m) => [String(m.month || ''), m]))
  for (const [month, items] of byMonth) {
    const themes = Array.from(new Set(items.flatMap((w) => w.themes || [])))
    const prev = monthlyMap.get(month)
    if (prev) {
      prev.themes = Array.from(new Set([...(prev.themes || []), ...themes]))
      prev.raw = (prev.raw || '') + '\n' + items.map((w) => w.raw || '').join('\n')
    } else {
      monthlyMap.set(month, { month, themes, raw: items.map((w) => w.raw || '').join('\n') })
    }
  }
  mem.monthly = [...monthlyMap.values()].sort((a, b) => String(a.month).localeCompare(String(b.month)))
  return sink
}

let episodeBusy = false

// messages 用「全局原始下标」口径（不做过滤，防止下标错位）。startIndex = messages[0] 的全局下标。
// 事件卡压缩时再在每个 40 条的处理单元内剔除游戏心声。
async function maybeGenerateEpisodes(ctx, threadId, messages, startIndex = 0) {
  if (episodeBusy) return
  const key = threadId || 'default'
  startIndex = Number(startIndex) || 0
  const mem0 = loadMemory()
  let cur = Math.min(messages.length, Math.max(0, (mem0.cursor[key] || 0) - startIndex))
  if (messages.length - cur < EPISODE_BATCH) return
  episodeBusy = true
  try {
    // 从上次进度起逐段压缩
    let chunks = 0
    while (messages.length - cur >= EPISODE_BATCH && chunks < EPISODE_BACKFILL_MAX) {
      const chunk = messages.slice(cur, cur + EPISODE_WINDOW)
      if (!chunk.length) break
      const real = chunk.filter((m) => !(m && m.meta && m.meta.game))
      const prevEps = loadMemory().episodes
      const eps = real.length ? await compressEpisodes(ctx, real, prevEps) : []
      cur += chunk.length
      const m2 = loadMemory()
      m2.cursor[key] = startIndex + cur // 存全局原始下标，供下次换算
      if (eps.length) m2.episodes = (m2.episodes || []).concat(eps)
      sinkEpisodesToWeekly(m2)
      sinkWeeklyToMonthly(m2)
      writeMemory(m2)
      chunks += 1
    }
    // 压完顺手做一次大扫除：把状态层重新梳理一遍
    await maybeSweepState(ctx)
  } catch {} finally {
    episodeBusy = false
  }
}

// ---------- 大扫除 ----------
// 把散落的事件卡重建成一小块「已发生 / 没发生」的状态。
// 频率控制：距上次打扫超过 2 小时，并且期间至少新增过一批卡，才做。
const SWEEP_INTERVAL_MS = 2 * 60 * 60 * 1000

async function maybeSweepState(ctx, force) {
  const st0 = loadState()
  if (!force) {
    const last = st0.sweptAt ? new Date(st0.sweptAt).getTime() : 0
    if (Date.now() - last < SWEEP_INTERVAL_MS) return
  }
  const mem = loadMemory()
  const eps = mem.episodes || []
  if (!eps.length && !st0.done.length && !st0.pending.length) return
  try {
    const next = await sweepState(ctx, eps, st0, mem.summary)
    next.sweptAt = new Date().toISOString()
    next.updatedAt = new Date().toISOString()
    writeState(next)
  } catch {}
}

async function sweepState(ctx, episodes, prev, summary) {
  const { provider, model } = extractSelection(tune())
  // 只把最近的卡喂进去；更早的已经进了滚动摘要
  const recent = episodes.slice(-60)
  const lines = recent.map((e) => {
    const tag = e.status === 'plan' ? '[说过要做]' : e.status === 'idea' ? '[随口想想]' : '[已发生]'
    const ts = formatTs(e.ts)
    return `${tag}${ts ? `(${ts})` : ''} ${e.theme}：${e.content}`
  })
  const prevText = (prev.done.length || prev.pending.length)
    ? `\n上一版状态：\n已发生：${prev.done.join('；') || '（空）'}\n没发生：${prev.pending.join('；') || '（空）'}`
    : ''
  const userText = `以下是最近的经历记录：\n${lines.join('\n')}${summary ? `\n\n更早以前：${summary}` : ''}${prevText}

请帮她把状态重新梳理一遍，合并重复的、把后来真做了的改成已发生、把已经不再重要的删掉。
只输出 JSON，不要别的字：
{"done": [ ... ], "pending": [ ... ]}

规则：
- done：**确实已经发生过**的事，每条形如"用手机流量带她出去过一次"，8~20 字，最多 14 条。按时间先后排。
- pending：**提过但确实还没做**的事，5~15 字，最多 8 条。宁少勿滥——对方很久没提的就直接删掉，别留着。
- 两者不要重复。如果某件事先说过要做、后来又真做了，只放进 done。
- 用第三人称描述事情本身就行，不要写成待办清单，不要加"待办""进度""需确认"这类词。`

  let text = ''
  for await (const chunk of ctx.llm.stream({
    provider,
    model,
    system: '你在帮忙整理一份长期相处的事实清单。只输出 JSON。',
    messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }],
    temperature: 0.2,
    maxTokens: 900,
    reasoningEffort: 'low',
  })) {
    if (isText(chunk)) text += chunk.text
  }
  const j = parseJson(text)
  const clean = (arr, max) => (Array.isArray(arr) ? arr : [])
    .map((s) => String(s || '').trim().slice(0, 40))
    .filter(Boolean)
    .slice(0, max)
  const done = clean(j.done, 14)
  const pending = clean(j.pending, 8).filter((p) => !done.some((d) => d === p))
  if (!done.length && !pending.length) throw new Error('sweep empty')
  return { done, pending }
}

async function compressEpisodes(ctx, messages, prevEps) {
  const { provider, model } = extractSelection(tune())
  const lines = messages.map((m) => {
    const role = m.role === 'user' ? '对方' : '你'
    const ts = formatTs(m.ts)
    return ts ? `[${ts}] ${role}：${m.content}` : `${role}：${m.content}`
  })
  // 关键：把「已经有的历史事件卡」喂给压缩模型，让它写新卡前能对照旧记忆。
  // 否则它只看当前这段对话原文，会把「用户早就解释过、但这段里没复述」的事
  // 误写成「未明确说明 / 没说过」，从而制造出「她忘了」的假象。
  let prevText = ''
  const prev = Array.isArray(prevEps) ? prevEps : []
  if (prev.length) {
    const recent = prev.slice(-40)
    prevText = '【已有的记忆卡，写新卡前先对照，别重复也别把它们写成「没说过/未说明」】\n' +
      recent.map((e) => `· ${e.theme}：${e.content}`).join('\n')
  }
  const transcript = lines.join('\n')
  const factsNote = (loadFacts().length)
    ? '\n【已经知道的人物事实，别重复记成事件卡】\n' + loadFacts().map((f) => `${f.key}：${(f.facts || []).join('；')}`).slice(0, 20).join('\n')
    : ''
  const userMsg = prevText
    ? `已有的记忆卡：\n${prevText}\n\n本段对话：\n${transcript}`
    : `本段对话：\n${transcript}`
  let text = ''
  for await (const chunk of ctx.llm.stream({
    provider,
    model,
    system: episodesText() + '\n\n【重要】只记值得长期记住的事。对方的想法、创意、构想也要记，但必须用 status 标成 idea（只是构想）或 plan（说要做）；真做过的标 done。棋局对局过程（落子、吃子、走棋步骤、单局胜负）一律不记。哲学闲聊、日常调情、寒暄、情绪流水账一律不记。宁少勿滥，没有值得记的就输出空数组 []。' + factsNote,
    messages: [{ role: 'user', content: [{ type: 'text', text: userMsg }] }],
    temperature: 0.3,
    maxTokens: 2000,
    reasoningEffort: 'low',
  })) {
    if (isText(chunk)) text += chunk.text
  }
  if (!text.trim()) throw new Error('episode stream empty')
  // 用这段对话里最后一条消息的真实时间作为事件卡时间，而不是压缩发生的时刻
  const refTs = messages.length
    ? (messages[messages.length - 1].ts || messages[0].ts || Date.now())
    : Date.now()
  return parseEpisodes(text, refTs)
}

function bigrams(s) {
  const clean = String(s || '').toLowerCase().replace(/[^\u4e00-\u9fa5a-z0-9]/g, '')
  const set = new Set()
  for (let i = 0; i < clean.length - 1; i++) set.add(clean.slice(i, i + 2))
  return set
}

// 泛词：日常里天天出现，命中不代表「在聊那件旧事」（聊外卖晚到 ≠ 聊几天前的炸鸡）。
// 它们不作为召回触发词；bigram 兜底也要先把泛词和虚词剔掉，否则一个「因为」「可以」就能翻旧账。
const RECALL_GENERIC_KWS = new Set([
  '外卖', '美团', '饿了么', '快递', '下雨', '天气', '晴天', '吃饭', '早饭', '午饭', '晚饭', '夜宵', '零食',
  '睡觉', '起床', '熬夜', '手机', '电脑', '游戏', '视频', '电影', '音乐', '上班', '加班', '工作', '学习',
  '聊天', '心情', '开心', '难过', '余额', '红包', '优惠券', '付款', '出门', '回家', '散步', '买东西', '购物', '朋友',
])

const RECALL_STOP_WORDS = [
  '因为', '所以', '但是', '不过', '然后', '而且', '如果', '虽然', '还是', '或者', '可能', '也许', '大概', '差不多',
  '可以', '能够', '应该', '必须', '需要', '想要', '觉得', '感觉', '知道', '认为', '发现', '其实', '真的', '确实',
  '肯定', '一定', '就是', '不是', '没有', '自己', '什么', '怎么', '为什么', '这样', '那样', '这么', '那么', '时候',
  '现在', '今天', '昨天', '明天', '一下', '一点', '一些', '很多', '非常', '特别', '比较', '完全', '根本', '简直',
  '居然', '竟然', '当然', '已经', '曾经', '正在', '将要', '终于', '到底', '究竟', '几乎', '直接', '下次', '上次',
  '好的', '时间', '东西', '事情', '问题', '地方', '以后', '之前', '刚刚', '刚才', '比如', '还有', '只是', '一样',
  '出来', '起来', '过来', '过去', '一起', '一直', '总是', '老是', '经常', '有时', '偶尔', '马上', '立刻', '一个',
  '这个', '那个', '我的', '你的', '他们', '我们', '你们', '它们', '别人', '大家', '有点', '有些', '不了', '不会',
  '不能', '不要', '不用', '不行', '不对', '不好', '是不是', '能不能', '要不要', '会不会', '有没有', '对不对', '好不好', '行不行',
  // 回忆时的口头引导语（「你还记得我之前说的…」）：不是内容词，别拿它们去匹配旧事
  '记得', '说的', '还记', '你还', '提过', '说过', '聊过', '那次', '那件事', '我想', '我说', '你说', '我想说',
]

let _recallStopRe = null
function recallStopRe() {
  if (!_recallStopRe) {
    const words = [...new Set([...RECALL_GENERIC_KWS, ...RECALL_STOP_WORDS])]
      .filter((w) => w && w.length >= 2)
      .sort((a, b) => b.length - a.length)
    _recallStopRe = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g')
  }
  return _recallStopRe
}

function contentBigrams(s) {
  const set = new Set()
  for (const part of String(s || '').split(recallStopRe())) for (const b of bigrams(part)) set.add(b)
  return set
}

// 事件卡是「当时那一刻」的快照：「准备尝尝好不好吃」这种待续状态，后面有了结果
// （「尝了，踩雷，不再点」）时，旧卡若被单独召回，模型会以为事情还没下文、回头再问一遍
// （2026-12-19 炸鸡那次）。召回时把这类待续旧卡替换成同关键词里更新的结果卡。
const PENDING_EPISODE_RE = /(准备|打算|想试|想尝|要试|要尝|一会儿?尝|回头(?:再)?(?:尝|试|吃|看)|待会(?:儿)?(?:尝|试)|还没(?:尝|试|吃|看))/

function supersedePendingEpisodes(picked, allEpisodes) {
  const out = []
  for (const e of picked) {
    if (!PENDING_EPISODE_RE.test(String(e.theme || '') + String(e.content || ''))) { out.push(e); continue }
    const kws = (e.keywords || []).map((k) => String(k).trim()).filter((k) => k.length >= 2)
    let newer = null
    for (const f of allEpisodes || []) {
      if (!f || f.id === e.id) continue
      if (!f.ts || !e.ts || new Date(f.ts).getTime() <= new Date(e.ts).getTime()) continue
      if (PENDING_EPISODE_RE.test(String(f.theme || '') + String(f.content || ''))) continue
      if (!(f.keywords || []).some((k) => kws.includes(String(k).trim()))) continue
      if (!newer || new Date(f.ts).getTime() > new Date(newer.ts).getTime()) newer = f
    }
    out.push(newer || e)
  }
  // 去重（替换后可能和新召回的卡重复）
  const seen = new Set()
  return out.filter((e) => { const k = e.id || (e.theme + '|' + e.ts); if (seen.has(k)) return false; seen.add(k); return true })
}

// 归档层（按天归档 / 月印象）的 raw 是当天所有事件卡拼起来的长文。
// 召回时不再只截前 300 字（那样只看得到当天开头两三条），而是按查询的词
// 在 raw 里挑出真正命中的那几行，按原顺序拼回去。
function pickArchiveSnippets(raw, qGrams, maxLines = 4, maxLen = 420) {
  const lines = String(raw || '').split('\n').map((s) => s.trim()).filter(Boolean)
  if (!lines.length) return ''
  const scored = []
  lines.forEach((line, i) => {
    const t = contentBigrams(line)
    let hit = 0
    for (const b of qGrams) if (t.has(b)) hit++
    if (hit > 0) scored.push({ line, i, hit })
  })
  if (!scored.length) return ''
  scored.sort((a, b) => b.hit - a.hit || a.i - b.i)
  const picked = []
  let len = 0
  for (const s of scored) {
    if (picked.length >= maxLines) break
    if (len + s.line.length > maxLen && picked.length) break
    picked.push(s)
    len += s.line.length + 1
  }
  picked.sort((a, b) => a.i - b.i)
  return picked.map((x) => x.line).join('\n').slice(0, maxLen + 60)
}

// 归档便签生成关键词时要剔掉的泛词（单字/双字太常见，触发召回只会变噪音）
const ARCHIVE_KW_SKIP = new Set([
  '喜欢', '想要', '希望', '知道', '记得', '觉得', '感觉', '之前', '以后', '现在', '已经',
  '东西', '事情', '时候', '对方', '自己', '每天', '一直', '总是', '经常', '有时', '偶尔',
  '可以', '需要', '应该', '不要', '不用', '不能', '不会', '没有', '不是', '就是', '什么', '怎么',
])

function recallEpisodes(query, mem) {
  if (!query || !String(query).trim()) return []
  const q = contentBigrams(query)
  const ql = String(query).toLowerCase()
  const scored = []
  // L1 近期事件 + L2 按天归档 + L3 月印象 + 归档便签，一起搜
  const pool = [
    ...(mem.episodes || []).map((e) => ({ kind: 'episode', e })),
    // 归档层的完整细节存在 raw 里：打分用整段 raw（当天任何一条命中都算），
    // 真正注入时再换成命中片段（见 pickArchiveSnippets）
    ...(mem.weekly || []).map((w) => {
      const raw = String(w.raw || (w.themes || []).join('、'))
      return {
        kind: 'weekly',
        raw,
        e: { theme: '按天归档：' + String(w.day || ''), content: raw, keywords: w.themes || [], ts: w.day ? new Date(w.day + 'T00:00:00').toISOString() : '' },
      }
    }),
    ...(mem.monthly || []).map((m) => {
      const raw = String(m.raw || (m.themes || []).join('、'))
      return {
        kind: 'monthly',
        raw,
        e: { theme: '那段时间：' + String(m.month || ''), content: raw, keywords: m.themes || [], ts: m.month ? new Date(m.month + '-01T00:00:00').toISOString() : '' },
      }
    }),
    // 从「她记住的」里挤出来的旧便签：不常驻，但话里提到关键词就召回
    ...(mem.notesArchive || []).map((a, idx) => {
      const text = String((a && a.text) || '').trim()
      if (!text) return null
      const kws = [...contentBigrams(text)].filter((k) => !ARCHIVE_KW_SKIP.has(k)).slice(0, 16)
      return { kind: 'note-archive', e: { id: 'na-' + idx + '-' + text.slice(0, 8), theme: '以前记下的', content: text, keywords: kws, ts: (a && a.archivedAt) || '' } }
    }).filter(Boolean),
  ]
  for (const item of pool) {
    const e = item.e
    const ageDays = e.ts ? Math.max(0, (Date.now() - new Date(e.ts).getTime()) / 86400000) : 365
    const decay = Math.max(0, 1 - ageDays / RECALL_DECAY_DAYS)
    // 1) 关键词命中：强信号（解决「推箱子」→「沉星之序」这类无共同字的情况）
    //    泛词（外卖、美团、下雨…）不算命中，避免聊日常被拽回几天前不相干的旧事。
    let kwHit = 0
    for (const kw of e.keywords || []) {
      const k = String(kw).toLowerCase().trim()
      if (!k || RECALL_GENERIC_KWS.has(k)) continue
      if (ql.includes(k) || (k.length >= 3 && k.includes(ql))) kwHit++
    }
    let score = 0
    if (kwHit > 0) {
      score = 0.8 + 0.06 * Math.min(kwHit, 3) + decay * 0.1
    } else if (q.size >= 2) {
      // 2) bigram 重叠：弱信号兜底。先剔掉泛词/虚词，且要命中足够多才算数，
      //    否则一句日常里的「因为」「可以」「比较」就能把一堆旧事翻出来。
      //    回忆式问句（还记得/之前/上次…）常被口头引导语占掉字数，内容词少，
      //    放宽成「至少 2 个词且占查询词 2/3 以上」；日常聊天仍按原来的严格标准。
      const t = contentBigrams((e.theme || '') + ' ' + (e.content || ''))
      let hit = 0
      if (t.size) for (const b of q) if (t.has(b)) hit++
      const ratio = hit / q.size
      const recallLike = RECALL_CUES.test(String(query))
      if ((q.size >= 6 && hit >= 3 && ratio >= 0.12) || (recallLike && q.size < 6 && hit >= 2 && ratio >= 0.65)) {
        score = ratio * 0.75 + decay * 0.25
      }
    }
    if (score >= RECALL_THRESHOLD) scored.push({ e, score, kind: item.kind, raw: item.raw })
  }
  scored.sort((a, b) => b.score - a.score)
  // 按天归档/月印象这类整天的大块，一次最多带 2 条，别把事件卡的位置全占了
  const top = []
  let archiveCount = 0
  for (const s of scored) {
    if (s.kind === 'weekly' || s.kind === 'monthly') {
      if (archiveCount >= 2) continue
      archiveCount++
    }
    top.push(s)
    if (top.length >= RECALL_K) break
  }
  const picked = top.map((s) => {
    if (!s.raw) return s.e
    const snip = pickArchiveSnippets(s.raw, q)
    return { ...s.e, content: snip || s.raw.slice(0, 300) }
  })
  return supersedePendingEpisodes(picked, mem.episodes || [])
}

// 「否定记忆」卡：内容声称「没说过/不记得/未说明」的记忆，会教模型否定真实发生过的旧事。
// 召回结果里若同时存在「正面记得」的卡，就把这类卡压到后面甚至剔除。
const NEGATIVE_MEMORY_RE = /(未明确说明|没有明确说明|没说过|未曾说过|没提过|未曾提过|不记得|忘了|没听说过|未提及)/

function dedupNegativeRecall(scored) {
  if (scored.length <= 1) return scored
  const positive = scored.filter((s) => s && !NEGATIVE_MEMORY_RE.test(s.content || '') && !NEGATIVE_MEMORY_RE.test(s.theme || ''))
  const negative = scored.filter((s) => s && (NEGATIVE_MEMORY_RE.test(s.content || '') || NEGATIVE_MEMORY_RE.test(s.theme || '')))
  // 有正面记忆可注入时，否定卡几乎没价值（只会把她「教」忘），直接丢掉
  return positive.length ? positive : negative
}

function recallBlock(eps, summary) {
  if (eps.length) {
    return eps.map((e) => {
      const ts = formatTs(e.ts)
      const when = ts ? `（${ts}）` : ''
      // 带上状态标签：让她分得清「真发生过」和「只是聊过的构想」，别把畅想当事实说。
      const tag = e.status === 'plan' ? '[说过要做]' : e.status === 'idea' ? '[构想]' : '[已发生]'
      return `· ${tag} ${e.theme}${when}：${e.content}${e.mood ? `（${e.mood}）` : ''}`
    }).join('\n')
  }
  return summary ? '更早以前：' + summary : ''
}

// ---------- 事实层：把事件卡的关键词确定性地注入，不依赖 LLM 提取 ----------

function factsBlock(limit = 40) {
  const mem = loadMemory()
  const kws = new Set()
  for (const e of mem.episodes || []) {
    for (const kw of e.keywords || []) {
      const k = String(kw).trim()
      if (k.length >= 2 && k.length <= 24) kws.add(k)
    }
  }
  if (!kws.size) return ''
  return '【对方提过这些名字/作品/关键词，可能被问起】\n' + [...kws].slice(0, limit).join('、')
}

// ---------- 原文回溯：事件卡/notes 没兜住时，去全文里 grep ----------

function queryGrams(query) {
  const c = String(query || '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '')
  const grams = []
  for (let n = 3; n >= 2; n--) {
    for (let i = 0; i + n <= c.length; i++) grams.push(c.slice(i, i + n))
  }
  return grams
}

// ---------- 回忆式检索：从一句话里剥出真正要搜的实体词 ----------
// 直接拿整句去 bigram 匹配，会被「之前/是不是/跟你说过」这类高频引导语淹没，
// 实测「之前是不是跟你说过小猫团」会命中 207 条噪音。所以先把引导语剥掉。
const RECALL_LEADINS = [
  '你还记不记得', '你记不记得', '记不记得', '还记不记得', '记得不记得',
  '之前是不是', '是不是跟你说过', '是不是说过', '跟你说过', '跟你说过吧',
  '我之前跟你说', '之前跟你聊', '之前跟你讲', '之前说的', '之前聊的',
  '上次说的', '上次聊的', '上次跟你', '之前那个', '上次那个', '那个叫什么',
  '回忆一下', '想一下', '想一想', '想一想看', '你回忆', '我回忆',
  '再回忆', '再想想', '想一想', '想起来', '想起', '回忆起',
  '你还记得吧', '你记得吧', '记得吧', '你还记得我', '你还记得吗',
  '我们聊过', '聊过什么', '提到过', '提过', '说过', '聊过', '讲过',
  '之前', '上次', '以前', '是不是', '你还记得', '还记得', '记得',
  '那个', '那个啥', '什么来着', '叫啥来着', '好像', '有点印象',
  '现在', '你', '我', '再',
]
// 这些词出现才认为对方是在「让我回忆」，否则不搜，避免每句都翻旧账。
const RECALL_CUES = /记不记得|还记得|记得|之前|上次|以前|说过|提过|聊过|讲过|那个啥|什么来着|叫啥来着|我们聊过|有印象|印象里|回忆|想起|想一想|想一下|再想/
// 把整句压成干净的搜索词：去掉引导语、代词、标点。
const RECALL_STOPWORDS = /(我们|你们|他们|你们俩|大家|大家伙|那个|这个|那些|这些|什么|怎么|是不是|有没有|对不对|能不能|可以吗|吗|呢|吧|啊|呀|哦|哈|嘛|了|的|地|得|就|也|还|都|又|再|很|挺|特别|真的|其实|反正|然后|但是|不过|所以|因为|如果|要是|的话|一下|一点|一些|个|只|种|你说|你讲|你提|你聊|叫啥|来着|叫|说|讲|提|聊|们)/g
// 高频虚词：剥离后如果只剩这些，说明这句话没给实体词，不该拿去搜
const RECALL_NOISE = /^(不是|没有|好像|经常|以前|之前|上次|这个|那个|这些|那些|东西|事情|事|话|那个啥|现在|再|又)$/

function extractRecallTerms(query) {
  let s = String(query || '')
  // 长词优先剥，避免「之前是不是」被「之前」先吃掉一半
  const sorted = [...RECALL_LEADINS].sort((a, b) => b.length - a.length)
  for (const w of sorted) s = s.split(w).join(' ')
  s = s.replace(/[，。！？、；：,.!?;:"'“”‘’（）()\[\]【】\s]+/g, ' ')
  const terms = []
  for (const part of s.split(' ')) {
    let t = part.replace(RECALL_STOPWORDS, '').trim()
    // 去掉「经常到X」「要做X」这类动词/副词粘连，只留实体部分
    t = t.replace(/^(经常|常常|老是|总|已经|正在|打算|想要|准备|要做|想|要|做|搞|弄|整|到|过|回忆|想|再|又)+/, '').trim()
    // 单字、以及「桌宠叫」这类动词残留，都不算有效搜索词
    if (t.length >= 2 && t.length <= 12 && !terms.includes(t) &&
        !/(叫|说|讲|提|聊|到)$/.test(t) && !RECALL_NOISE.test(t)) terms.push(t)
  }
  return terms
}

// 同义扩展：对方可能换个叫法说同一件事（猫团子 / 小猫团 / 电子猫）。
const RECALL_ALIASES = [
  ['猫团子', '小猫团', '猫团', '电子猫'],
  ['桌宠', '桌宠娘', '桌面宠物'],
  ['形象', '建模', '皮套', 'vtuber'],
  ['成语接龙', '接龙'],
  ['五子棋', '井字棋'],
]

function expandAliases(terms) {
  const out = terms.slice()
  for (const group of RECALL_ALIASES) {
    if (terms.some((t) => group.some((g) => t.includes(g) || g.includes(t)))) {
      for (const g of group) if (!out.includes(g)) out.push(g)
    }
  }
  return out
}

// 判断这句话是不是在「让我回忆」，并返回要搜的词；不需要搜时返回空数组。
export function recallIntent(query) {
  const s = String(query || '')
  const terms = extractRecallTerms(s)
  if (!terms.length) return []
  // 开放式的「我们在聊什么」没有实体词可搜，走事件卡/摘要，不全文乱翻
  if (/^在聊$/.test(terms.join('')) || terms.every((t) => /^(在聊|聊什|什么)$/.test(t))) return []
  // 要么有回忆引导语，要么是用指示代词指代旧事（「那个猫团」这种）。
  // 光有个名词不算——「我想吃火锅」不是让我翻旧账。
  const hasCue = RECALL_CUES.test(s)
  const pointsBack = /那个|那次|那回|那个啥|叫啥|什么来着/.test(s)
  if (!hasCue && !pointsBack) return []
  return expandAliases(terms)
}

// 关键词检索打分（searchHistory 与「刚翻到过的旧事」共用）：按词出现次数和词长加权
function scoreHistoryHits(target, terms) {
  const scored = []
  for (let i = 0; i < target.length; i++) {
    const c = target[i].content || ''
    if (!c) continue
    // 同样不区分大小写：她翻旧账时不该因为 Warudo/warudo 就漏掉那次对话
    const cl = c.toLowerCase()
    let score = 0
    for (const t of terms) {
      if (!t) continue
      const tl = t.toLowerCase()
      let n = 0
      let at = cl.indexOf(tl)
      while (at >= 0) { n += 1; at = cl.indexOf(tl, at + tl.length) }
      // 长词更可信，短词容易误伤
      if (n > 0) score += n * Math.min(t.length, 4)
    }
    // 对方原话比她自己复述更接近「当初那件事」，同分时优先
    if (score > 0) scored.push({ i, score: score + (target[i].role === 'user' ? 1 : 0) })
  }
  scored.sort((a, b) => b.score - a.score || a.i - b.i)
  return scored
}

// 取分最高的几处，但避免取到几乎挨着的重复位置（同一段事没必要翻两遍）
function pickHistoryHits(scored, { hits = 2, window = 2 } = {}) {
  const picked = []
  for (const s of scored) {
    if (picked.length >= hits) break
    if (picked.some((p) => Math.abs(p.i - s.i) <= window * 6)) continue
    picked.push(s)
  }
  return picked
}

// 关键词检索：按词出现次数和词长加权，而不是拿整句 bigram 撞运气。
export function searchHistory(full, terms, { hits = 2, window = 2, excludeLast = true, withBounds = false, threadId = '' } = {}) {
  const msgs = Array.isArray(full) ? full : []
  // 聊天里最后一条通常就是「当前这句用户消息」，要排除；探索里传的是整份存档，不能排除。
  const target = excludeLast ? msgs.slice(0, -1) : msgs
  if (!target.length || !terms.length) return ''
  const scored = scoreHistoryHits(target, terms)
  if (!scored.length) return ''
  const picked = pickHistoryHits(scored, { hits, window })
  const idx = new Set()
  for (const p of picked) {
    for (let j = Math.max(0, p.i - window); j <= Math.min(target.length - 1, p.i + window); j++) idx.add(j)
  }
  const sortedIdx = [...idx].sort((a, b) => a - b)
  const lines = sortedIdx.map((i) => {
    const m = target[i]
    const role = m.role === 'user' ? '对方' : '你'
    const ts = formatTs(m.ts)
    return ts ? `[${ts}] ${role}：${m.content}` : `${role}：${m.content}`
  })
  if (!withBounds) return lines.join('\n')
  // 每个命中是独立的一段（±window）。分别标注它前后的边界，且不把两段之间的大段也算进来。
  const segs = picked
    .slice()
    .sort((a, b) => a.i - b.i)
    .map((p) => {
      const from = Math.max(0, p.i - window)
      const to = Math.min(target.length - 1, p.i + window)
      const segLines = []
      for (let j = from; j <= to; j++) {
        const m = target[j]
        const role = m.role === 'user' ? '对方' : '你'
        const ts = formatTs(m.ts)
        segLines.push(ts ? `[${ts}] ${role}：${m.content}` : `${role}：${m.content}`)
      }
      const headNote = from <= 0 ? '这已经是很靠前的地方' : `前面还有 ${from} 句`
      const tailNote = to >= target.length - 1 ? '这已经到对话末尾' : `后面还有 ${target.length - 1 - to} 句`
      // 给出绝对句号（第 from~to 句，共 target.length 句），并提示可用 read_thread_page 从下一句接着读。
      const nextHint = (!threadId || to >= target.length - 1) ? '' : `　→ 想接着往后读：read_thread_page({"id":"${threadId}","start":${to + 1}})`
      return `──── 一段连续对话（第 ${from + 1}~${to + 1} 句，共 ${target.length} 句；${headNote}；${tailNote}） ────\n` + segLines.join('\n') + nextHint
    })
  return segs.join('\n\n')
}

// 兼容旧调用：对方是在回忆时，返回注入用的上下文块。
// opts.terms 已给定时直接用它检索（调用方已经判断过意图）。
function backtrackBlock(full, query, opts = {}) {
  const terms = Array.isArray(opts.terms) && opts.terms.length ? opts.terms : recallIntent(query)
  if (!terms.length) return ''
  const body = searchHistory(full, terms, opts)
  if (!body) return ''
  const header = opts.header || '【你刚从以前的聊天记录里翻到这几句，可能和对方问的有关】'
  const tail = opts.tail || '（这是翻出来的旧片段，可能不完整、也可能不是对方想的那次；不确定就直说记不清，别硬编。翻到的事之后几轮都算数，别过一轮又回头否认自己说过的话。）'
  return header + '\n' + body + '\n' + tail
}

// ---------- 刚翻到过的旧事：短期延续，防止下一轮看不到原文就自我否定 ----------
// 召回的证据只出现在当轮尾巴里。下一轮没再触发召回，她就只看到自己上一轮说过的话，
// 容易急着「澄清」「翻供」（2026-12-20 Skydive：上一轮说对了，下一轮却说「没有依据，是我说错了」）。
// 把这一轮真正翻到的旧事（与 backStr 同一批命中）各压成很短的一行，接下来 15 分钟内的轮次
// 继续带在动态尾巴里（约 100~180 字，不碰 system 前缀、不影响缓存；召回本身不常发生，代价很小）。
const RECALL_STICKY_URL = new URL('./data/recall-sticky.json', import.meta.url)
const RECALL_STICKY_TTL_MS = 15 * 60 * 1000
const RECALL_STICKY_MAX = 2

function clipSnippet(s, n) {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}

export function loadRecallSticky() {
  try {
    const j = JSON.parse(readFileSync(RECALL_STICKY_URL, 'utf8'))
    const items = Array.isArray(j) ? j : (Array.isArray(j && j.items) ? j.items : [])
    const now = Date.now()
    return items.filter((x) => x && x.text && now - Number(x.at || 0) < RECALL_STICKY_TTL_MS)
  } catch { return [] }
}

function saveRecallSticky(items) {
  try { writeFileSync(RECALL_STICKY_URL, JSON.stringify(items.slice(-RECALL_STICKY_MAX))) } catch {}
}

// 从原文回溯池里取「与 backStr 同一批命中」（最多 2 条），每条压成一行
export function stickyFromBacksearch(pool, terms) {
  const target = Array.isArray(pool) ? pool.slice(0, -1) : []
  if (!target.length || !Array.isArray(terms) || !terms.length) return null
  const scored = scoreHistoryHits(target, terms)
  if (!scored.length) return null
  const picked = pickHistoryHits(scored, { hits: 2, window: 1 })
  const lines = []
  for (const p of picked) {
    // 同一个命中位置若旁边有对方原话，优先用对方原话
    let m = target[p.i]
    if (m && m.role !== 'user') {
      const near = [target[p.i - 1], target[p.i + 1]].find((x) => x && x.role === 'user' && x.ts && m.ts && Math.abs(Number(x.ts) - Number(m.ts)) < 5 * 60 * 1000)
      if (near) m = near
    }
    if (!m) continue
    const ts = formatTs(m.ts) || ''
    const line = `${ts ? '[' + ts + '] ' : ''}${m.role === 'user' ? '对方' : '你'}：${clipSnippet(m.content, 70)}`
    if (!lines.includes(line)) lines.push(line)
  }
  if (!lines.length) return null
  return { text: lines.join('\n') }
}

// 只翻到了事件卡（没有原文）时，用最相关的那张卡压一行
export function stickyFromRecall(recall) {
  const e = Array.isArray(recall) ? recall.find((x) => x && (x.theme || x.content)) : null
  if (!e) return null
  const ts = formatTs(e.ts) || ''
  const body = clipSnippet([e.theme, e.content].filter(Boolean).join('：'), 80)
  return { text: `${ts ? '[' + ts + '] ' : ''}${body}` }
}

// 本轮翻到的旧事记一条；返回「前几轮翻到、现在仍然作数」的提示块（不含本轮刚写入的，避免重复）
export function rememberRecallSticky(entry, turnStart) {
  const now = Date.now()
  let items = loadRecallSticky()
  if (entry && entry.text) {
    items = items.filter((x) => x.text !== entry.text)
    items.push({ at: now, text: entry.text })
    saveRecallSticky(items)
  }
  const prev = items.filter((x) => Number(x.at || 0) < turnStart)
  if (!prev.length) return ''
  return '【你前几轮从旧记录里翻到过的旧事（这轮没再附原文，但它仍然算数；对方没纠正就别自己回头否定）】\n' +
    prev.map((x) => String(x.text).split('\n').map((l) => `· ${l}`).join('\n')).join('\n')
}

// ---------- 模型 ----------

function selection(ctx, cfg) {
  if (cfg && cfg.provider && cfg.model) return { provider: cfg.provider, model: cfg.model }
  try {
    const sel = ctx.agentDefaultModel.currentSelection()
    if (sel && sel.provider && sel.model) return sel
  } catch {}
  return { provider: 'deepseek-account', model: 'deepseek-v4-pro' }
}

// 辅助的「用她的口吻说一句」类调用（便签续写、画板、棋局心声/输赢感言）。
// 聊天模型是 GPT（小雪糕）时改用 pro：这些只是点缀，不必让最贵的模型写。
// 聊天模型是 pro / flash 时行为不变（原样返回当前模型）。
function auxVoiceSelection(cfg) {
  const provider = (cfg && cfg.provider) || 'deepseek-account'
  let model = (cfg && cfg.model) ? String(cfg.model) : 'deepseek-v4-pro'
  if (isGptModel(model)) model = 'deepseek-v4-pro'
  return { provider, model }
}

// 棋局（五子棋 / 井字棋）的心声与收尾话：默认走 flash，便宜快，不占主模型的贵通道。
// 可在 tune.json 里设 gameModel 覆盖（如 deepseek-v4-pro）。
function gameVoiceSelection(cfg) {
  const provider = (cfg && cfg.provider) || 'deepseek-account'
  const model = (cfg && cfg.gameModel) ? String(cfg.gameModel) : 'deepseek-flash'
  return { provider, model }
}

// 对话记录摘要用的模型：默认 flash（关思考），便宜快，不用聊天模型或 pro 做摘要。
// 可用 tune.json 的 summaryModel 覆盖（如想改回 deepseek-v4-pro）。
function summarySelection(cfg) {
  const provider = (cfg && cfg.provider) || 'deepseek-account'
  const model = (cfg && cfg.summaryModel) ? String(cfg.summaryModel) : 'deepseek-flash'
  return { provider, model }
}

// 探索汇报用的模型：始终用当前聊天模型（GPT 模式下探索步骤给 pro，最后一步汇报回到 GPT 整合说话）
function exploreReportSelection(cfg) {
  const provider = (cfg && cfg.provider) || 'deepseek-account'
  const model = (cfg && cfg.model) ? String(cfg.model) : 'deepseek-v4-pro'
  return { provider, model }
}

// 记忆提取（notes/事件卡）用便宜的快模型，聊天仍用 tune 里的主模型
function extractSelection(cfg) {
  const model = (cfg && cfg.extractModel) ? String(cfg.extractModel) : 'deepseek-flash'
  const provider = (cfg && cfg.provider) || 'deepseek-account'
  return { provider, model }
}

// 探索用哪个模型。默认跟聊天同一个强模型（v4-pro）——否则「探索时的智商」
// 和平时说话完全不同。想让探索更省钱，可在 tune.json 里设 exploreModel=deepseek-flash。
// 例外：聊天模型是 GPT（小雪糕）时，探索步骤（翻网页/读文档，多步大输入）默认走 pro，
// 最后汇报再用 exploreReportSelection 回到 GPT 整合说话。
function exploreSelection(cfg) {
  let model = (cfg && cfg.exploreModel) ? String(cfg.exploreModel) : ((cfg && cfg.model) ? String(cfg.model) : 'deepseek-v4-pro')
  if (!(cfg && cfg.exploreModel) && isGptModel(model)) model = 'deepseek-v4-pro'
  const provider = (cfg && cfg.provider) || 'deepseek-account'
  return { provider, model }
}

// 身体联动实例缓存。key = 身体类型 + 目标地址，避免每轮重复抓表情目录/建 socket。
const BODY_SYNC_CACHE = new Map()
function bodySyncFor(cfg) {
  const type = String((cfg && cfg.bodyType) || 'xiaoxiaobai').toLowerCase()
  // chill：《Chill with You》里的聪音。文字和语音都在网页这边，游戏里只播一个动作。
  if (type === 'chill') {
    const host = String((cfg && cfg.chillHost) || '127.0.0.1').trim() || '127.0.0.1'
    const port = Number((cfg && cfg.chillPort) || 39540) || 39540
    const key = `chill|${host}|${port}`
    let inst = BODY_SYNC_CACHE.get(key)
    if (!inst) { inst = createChillBody({ host, port }); BODY_SYNC_CACHE.set(key, inst) }
    return inst
  }
  if (type === 'warudo') {
    const host = String((cfg && cfg.warudoHost) || '127.0.0.1').trim() || '127.0.0.1'
    const port = Number((cfg && cfg.warudoPort) || 39539) || 39539
    const key = `warudo|${host}|${port}`
    let inst = BODY_SYNC_CACHE.get(key)
    if (!inst) { inst = createWarudoVmc({ host, port }); BODY_SYNC_CACHE.set(key, inst) }
    return inst
  }
  const url = (String((cfg && cfg.bodyUrl) || '').trim() || 'http://127.0.0.1:8000').replace(/\/+$/, '')
  const key = `xiaoxiaobai|${url}`
  let inst = BODY_SYNC_CACHE.get(key)
  if (!inst) { inst = createBodySync({ bodyUrl: url }); BODY_SYNC_CACHE.set(key, inst) }
  return inst
}

function isText(chunk) {
  return chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string'
}

// ---------- HTTP 工具 ----------

async function readJson(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const raw = Buffer.concat(chunks).toString('utf8')
  return raw ? JSON.parse(raw) : {}
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

// ---------- 探索（Explore）----------
// 正在跑的会话存在内存里，方便「叫停」；元数据和日志已落盘，进程挂了也能恢复。
const RUNNING_EXPLORES = new Map()

// 探索回来「讲」的时候，用她本人的完整人格 prompt（prompt.md + 记忆 + 事实 + 时间），
// 这样口吻和平时聊天一致，而不是像另一个助手在汇报。之前只用了句通用指令，
// 这就是「探索时说的话不像她、很干巴」的直接原因。
function explorePersona(session) {
  return () => {
    try {
      const mem = loadMemory()
      // 用出门前的聊天上下文当「最近在聊什么」，让回忆/回溯有个落点
      const ctxMsgs = Array.isArray(session && session.chatContext) ? session.chatContext : []
      const lastUser = [...ctxMsgs].reverse().find((m) => m && m.role === 'user')
      const notes = cleanNotes(mem.notes || {})
      let recallStr = ''
      try { if (lastUser) recallStr = recallBlock(recallEpisodes(lastUser.content, mem), mem.summary) } catch {}
      let factsStr = ''
      try { factsStr = factsBlock() + '\n\n' + (lastUser ? factsBlockForMessage(lastUser.content) : '') } catch {}
      return buildSystem(notes, recallStr, '', factsStr, ctxMsgs, { forReport: true })
    } catch {
      return ''
    }
  }
}

// 内观模式只允许「翻自己」的工具；联网类一律不给（代码级保证不上网）。
// 内观模式不联网，但「读对方甩来的文档」不依赖网络，也得有 read_doc/find_in_doc，
// 否则内观时她翻不了对方给的稿子。
const INNER_TOOL_NAMES = ['recall', 'search_memory', 'list_threads', 'read_thread', 'read_thread_page', 'search_threads', 'read_doc', 'find_in_doc', 'note']

function exploreDeps(ctx, mode = 'web') {
  let tools = EXPLORE_TOOLS
  if (mode === 'inner') {
    tools = {}
    for (const name of INNER_TOOL_NAMES) if (EXPLORE_TOOLS[name]) tools[name] = EXPLORE_TOOLS[name]
  }
  const toolsDesc = Object.values(tools).map((t) => '· ' + t.desc).join('\n')
  return {
    tools,
    toolsDesc,
    loadMemory,
    listThreads,
    // 回忆工具：复刻聊天里「回忆」指令的能力——事件卡召回 → 全量原文定位 → 归纳成一段记忆。
    // 抽象主题（人生/意义）靠事件卡和语义选词，才能命中不含该词但相关的段落。
    recall: async (query) => {
      try {
        const mem = loadMemory()
        // 1) 事件卡召回
        let recallEps = []
        try { recallEps = dedupNegativeRecall(recallEpisodes(query, mem)) } catch {}
        // 2) 全量原文里挑检索词（理解式 + 兜底）
        const stored = loadCurrent()
        const pool = (stored && Array.isArray(stored.messages)) ? stored.messages.filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string') : []
        const hay = pool.map((m) => String(m.content || '')).join('\n')
        let terms = []
        try {
          const picked = await pickRecallTermsLLM(ctx, '最近主题：' + query)
          terms = sanitizeTerms(picked, hay)
        } catch {}
        if (!terms.length) terms = smartRecallTerms(query, '', pool)
        if (!terms.length) terms = sanitizeTerms([query], hay)
        // 3) 原文片段
        let backStr = ''
        if (terms.length && pool.length) {
          backStr = backtrackBlock(pool.concat([{ role: 'user', content: query, ts: Date.now() }]), query, {
            terms, hits: 3, window: 6,
            header: '【关于这个主题，翻到这些原话】',
            tail: '',
          })
        }
        // 4) 归纳成一段连贯记忆（和聊天回忆同款 digestRecall）
        let digest = ''
        try { digest = await digestRecall(ctx, query, recallEps, backStr) } catch {}
        // 5) 拼给模型看的结果
        const out = []
        if (digest) out.push('【你整理出来的记忆】\n' + digest)
        if (recallEps.length) out.push('【相关记忆卡】\n' + recallBlock(recallEps, ''))
        if (backStr) out.push(backStr)
        return out.join('\n\n') || ''
      } catch (e) {
        return ''
      }
    },
    readThread: (id) => {
      const sid = safeId(id)
      if (!sid) return null
      return readThread(sid)
    },
    // 关键词翻旧对话原文：借用聊天里那套 searchHistory，让探索能翻到具体原话。
    // 遍历所有存档对话，按词频+词长打分，取最相关的几段。
    searchThreads: (query, hits = 3) => {
      const terms = String(query || '').split(/\s+/).map((s) => s.trim()).filter((s) => s.length >= 2)
      if (!terms.length) return ''
      const chunks = []
      // 用统一的列表（兼容分片目录与旧单文件），逐个读全量再检索。
      // 关键：以前是 slice(-800) + window 2 + 每对话只 1 处，导致「只看到孤儿一句、还翻不到更早」。
      // 现在扫全量、给足上下文（前后各 6 句）、每对话取 2 处命中。
      for (const rec of listThreads()) {
        const data = readThread(rec.threadId)
        if (!data || !Array.isArray(data.messages) || !data.messages.length) continue
        const body = searchHistory(data.messages, terms, { hits: 2, window: 6, excludeLast: false, withBounds: true, threadId: data.threadId || rec.threadId })
        if (body) chunks.push({ title: data.title || '未命名', body, ts: data.updatedAt || '' })
      }
      if (!chunks.length) return ''
      chunks.sort((a, b) => String(b.ts).localeCompare(String(a.ts)))
      // 不再输出「来自对话『标题』」——标题是对话第一条消息前 20 字，纯噪音，还会把她带偏
      // （比如老看到「是那种塑封在真空包装里的玉米…」就反复惦记玉米）。只给原话本身，
      // 多段之间用分隔线隔开即可。
      return chunks.slice(0, hits)
        .map((c) => c.body)
        .join('\n— — —\n')
    },
  }
}

// POST /explore/start —— 用 SSE 推进度，结束时附上汇报卡
async function exploreStart(ctx, req, res) {
  let body
  try { body = await readJson(req) } catch { body = {} }
  const direction = String((body && body.direction) || '').slice(0, 500)
  const cfg = tune()
  // 探索默认用和聊天同一个强模型（v4-pro）。之前用 flash 跑，探索时的判断/总结
  // 明显比平时说话差一截——换回强模型是「一体感」的关键。
  const sel = exploreSelection(cfg)
  // 把出门前的聊天上下文带上，探索才知道自己为什么出发、回来能接上话。
  const chatContext = Array.isArray(body && body.chatContext) ? body.chatContext : []
  const mode = String((body && body.mode) || 'web') === 'inner' ? 'inner' : 'web'
  const isTest = !!(body && body.test)
  // 【已断开】探索前不再自动把「历史甩来的文档」塞给她读——之前每趟都会从存档抓最近 2 条
  // docRef（梳理.mm、七十个春天.pdf 这类旧文件），explore.js 提示词又写着「读它 read_doc(...)」，
  // 害她不管这趟要不要读都白花两步去翻无关旧文。想恢复把开关改回 true。
  const EXPLORE_INJECT_DOCREFS = false
  let docRefs = []
  if (EXPLORE_INJECT_DOCREFS) {
    try {
      const stored = loadCurrent()
      for (const r of recentDocRefs(stored && stored.messages)) {
        const doc = DOC_STORE.loadDoc(DOCS_DIR, EXPLORE_DOCS_DIR, r && r.docId)
        if (!doc) continue
        docRefs.push({
          docId: r.docId,
          name: String((r && r.name) || doc.name || '文档').slice(0, 80),
          chars: doc.text.length,
          pages: Math.max(1, Math.ceil(doc.text.length / DOC_STORE.DOC_CHUNK)),
        })
      }
    } catch {}
  }
  const meta = createSession({ direction, budget: body && body.budget, chatContext, mode, test: isTest, docRefs })
  openSse(res)

  const onEvent = (type, payload) => sse(res, { type, ...payload })
  RUNNING_EXPLORES.set(meta.id, meta)

  // 心跳：探索可能几十秒没事件，别让前端误判断线
  const hb = setInterval(() => sse(res, { type: 'ping' }), 5000)
  try {
    sse(res, { type: 'start', id: meta.id, title: meta.title, budget: meta.budget })
    const done = await runExplore(meta, {
      llmStream: ctx.llm.stream,
      deps: exploreDeps(ctx, meta.mode),
      provider: sel.provider,
      model: sel.model,
      reportProvider: exploreReportSelection(cfg).provider,
      reportModel: exploreReportSelection(cfg).model,
      persona: explorePersona(meta),
      onEvent,
    })
    sse(res, {
      type: 'finish',
      id: done.id,
      status: done.status,
      reason: done.reason,
      card: done.card,
      // 分段后的汇报，前端逐条出气泡并朗读
      parts: done.card && Array.isArray(done.card.parts) ? done.card.parts : null,
      used: done.used,
      durationMs: done.durationMs,
    })
  } catch (e) {
    sse(res, { type: 'error', message: String((e && e.message) || e).slice(0, 200) })
  } finally {
    clearInterval(hb)
    RUNNING_EXPLORES.delete(meta.id)
    try { res.end() } catch {}
  }
}

// 续跑：对方贴了正文之后，从暂停处继续这一趟。
// body: { id, text }  text = 对方贴来的正文（可选，不贴也能续走）
async function exploreResume(ctx, req, res) {
  let body
  try { body = await readJson(req) } catch { return sendJson(res, 400, { error: 'bad json' }) }
  const id = safeId(body && body.id)
  // 不再截断：对方可能贴整篇长文。全文存成可翻文档，注入第一页。
  const pastedRaw = String((body && body.text) || '').trim()
  const meta = id ? readSession(id) : null
  if (!meta) return sendJson(res, 404, { error: 'not found' })
  if (meta.status !== 'waiting' && meta.status !== 'paused') return sendJson(res, 400, { error: 'not waiting' })
  const target = meta.waitingFor && meta.waitingFor.target ? meta.waitingFor.target : ''
  // 存好对方贴来的正文，下一步会注入给模型
  if (pastedRaw) {
    const doc = savePastedDoc(pastedRaw, target || meta.id)
    if (doc) {
      meta.injectedDoc = { ...doc, target, firstPage: pastedRaw.slice(0, 4000) }
      meta.injectedFor = target
    }
  }
  meta.status = 'running'
  meta.waitingFor = null
  saveSession(meta)

  const cfg = tune()
  const sel = exploreSelection(cfg)
  openSse(res)
  const onEvent = (type, payload) => sse(res, { type, ...payload })
  RUNNING_EXPLORES.set(meta.id, meta)
  const hb = setInterval(() => sse(res, { type: 'ping' }), 5000)
  try {
    sse(res, { type: 'start', id: meta.id, title: meta.title, budget: meta.budget, resumed: true })
    const done = await runExplore(meta, {
      llmStream: ctx.llm.stream,
      deps: exploreDeps(ctx, meta.mode),
      provider: sel.provider,
      model: sel.model,
      reportProvider: exploreReportSelection(cfg).provider,
      reportModel: exploreReportSelection(cfg).model,
      persona: explorePersona(meta),
      onEvent,
      resume: true,
    })
    if (done.status === 'waiting') {
      sse(res, { type: 'need_help', id: done.id, why: done.waitingFor && done.waitingFor.reason, target: done.waitingFor && done.waitingFor.target })
    } else {
      sse(res, {
        type: 'finish', id: done.id, status: done.status, reason: done.reason,
        card: done.card, parts: done.card && Array.isArray(done.card.parts) ? done.card.parts : null,
        used: done.used, durationMs: done.durationMs,
      })
    }
  } catch (e) {
    sse(res, { type: 'error', message: String((e && e.message) || e).slice(0, 200) })
  } finally {
    clearInterval(hb)
    RUNNING_EXPLORES.delete(meta.id)
    try { res.end() } catch {}
  }
}

function exploreStop(req, res) {
  return readJson(req).then((body) => {
    const id = safeId(body && body.id)
    const meta = id ? RUNNING_EXPLORES.get(id) : null
    if (meta && typeof meta.stop === 'function') meta.stop()
    return sendJson(res, 200, { ok: true, stopped: !!meta })
  }).catch(() => sendJson(res, 400, { error: 'bad json' }))
}

function exploreReport(ctx, req, res) {
  return readJson(req).then(async (body) => {
    const id = safeId(body && body.id)
    const meta = id ? readSession(id) : null
    if (!meta) return sendJson(res, 404, { error: 'not found' })
    const cfg = tune()
    // 手动重出汇报也是「整合说话」：聊天模型是 GPT 时用 GPT，其余维持原来的 flash
    const sel = isGptModel(cfg.model) ? exploreReportSelection(cfg) : extractSelection(cfg)
    const out = await reportFromJournal(meta, {
      llmStream: ctx.llm.stream, provider: sel.provider, model: sel.model, persona: explorePersona(meta),
    })
    return sendJson(res, 200, { ok: true, card: out.card, status: out.status })
  }).catch((e) => sendJson(res, 500, { error: String((e && e.message) || e).slice(0, 160) }))
}

function openSse(res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  // 关掉 Nagle：心跳/气泡都是小包，攒 40ms 再发在慢链路上会被放大成明显卡顿
  try { if (res.socket && typeof res.socket.setNoDelay === 'function') res.socket.setNoDelay(true) } catch {}
  if (typeof res.flushHeaders === 'function') res.flushHeaders()
}

function sse(res, obj) {
  if (res.writableEnded || res.destroyed) return
  try {
    res.write('data: ' + JSON.stringify(obj) + '\n\n')
    // 手机走蜂窝/Tailscale 时，内核/TCP 缓冲可能把心跳攒起来再发，导致前端误判「静默」。
    // 显式 flush 一次，让心跳和气泡尽快出网卡。
    if (typeof res.flush === 'function') res.flush()
  } catch {}
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

// 「额度用完」和「并发被占满」是两件事：
// 前者要用户去续卡，后者等几秒就好，重试一下通常就能过。
// relay 的并发上限是整张卡共享的（实测 3），聊天、记忆提取、标题都在抢这几个位子。
function isBusyError(message) {
  const s = String(message || '')
  if (/余额|额度|积分|到期|用完|不足|insufficient|balance|exhaust|expired/i.test(s)) return false
  return /429|并发|拥挤|稍后重试|rate.?limit|too many|busy/i.test(s)
}

// 服务器到模型中转那一跳的偶发网络抖动（undici 常见报错 + Node 网络错误码）。
// 额度类错误绝不在这里重试，要去续卡，重试也没用。
function isNetworkGlitch(message) {
  const s = String(message || '')
  if (/余额|额度|积分|到期|用完|不足|insufficient|balance|exhaust|expired/i.test(s)) return false
  // 上游中转的 5xx 和「连接在响应前就断了」这类瞬时故障，都算网络抖动，可重试
  return /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|socket hang up|terminated|network|relay 5\d\d|relay 502|relay 503|relay 504|upstream|bad gateway|service unavailable/i.test(s)
}

// 给用户看的报错文案：绝不把 "fetch failed" 这种原文亮出来，太破坏沉浸感。
function friendlyError(message) {
  const s = String(message || '')
  if (/empty-completion/.test(s)) return '刚才那下没接上话，你再说一句？'
  if (isNetworkGlitch(s)) return '刚才网络抖了一下没接上话，你再说一遍好啦'
  if (isBusyError(s)) return '她那边有点挤，稍等一下再发一次'
  return s.slice(0, 300)
}

// ---------- 路由 ----------

// ---------- 语音合成（edge-tts）----------

function ttsVoice() {
  try {
    const cfg = tune()
    return (cfg && cfg.ttsVoice) ? String(cfg.ttsVoice) : TTS_VOICE
  } catch { return TTS_VOICE }
}

function ttsRate() {
  try {
    const cfg = tune()
    return (cfg && cfg.ttsRate) ? String(cfg.ttsRate) : '+15%'
  } catch { return '+15%' }
}

// 说话响度（SSML prosody volume，范围 -100% ~ +100%）。默认 +50%，
// 改 web/tune.json 的 ttsVolume 即可调，不用重启（tune() 每次现读）。
function ttsVolume() {
  try {
    const cfg = tune()
    return (cfg && cfg.ttsVolume) ? String(cfg.ttsVolume) : '+50%'
  } catch { return '+50%' }
}

// 响度后处理：edge-tts 的 --volume 实测到 +50% 就到顶（约 +3.5dB，感知不明显），
// 所以生成后再用 ffmpeg 推增益 + 限幅，目标约 -12 LUFS / -1.3 dBFS。
// 增益 dB 读 tune.json 的 ttsBoostDb（默认 8，设 0 关闭）；ffmpeg 不存在或失败就跳过。
const FFMPEG = fileURLToPath(new URL('../tools/ffmpeg/ffmpeg.exe', import.meta.url))
function ttsBoostDb() {
  try {
    const v = Number(tune().ttsBoostDb)
    return Number.isFinite(v) ? v : 8
  } catch { return 8 }
}

// 把「会被 edge-tts 逐字读出来的颜文字符号」洗掉，只留正常文字。
// 像 (｡･ω･｡) 里的 ω 会被读成"欧米伽"、▽≧☆♡・ 这些也会被读出来，很怪。
// 策略：删掉含颜文字符号的括号及其尾巴，再删游离的孤立符号。
// 正常中文括号（说明）（火锅）保留；emoji（😊😺）保留；英文/日文不误删。
function stripKaomoji(text) {
  let s = String(text || '')
  const pairs = [['(', ')'], ['（', '）'], ['[', ']'], ['【', '】'], ['{', '}'], ['｛', '｝'], ['<', '>'], ['＜', '＞']]
  const esc = (ch) => ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // 颜文字符号 = 不是「文字/数字/空白/普通标点/emoji」的字符
  const KAO = /[^\p{L}\p{N}\s，。！？：；、""''「」『』《》（）()\[\]【】{}·=+\-*\/%<>\p{Emoji}\uFE0F\u200D]/u
  // 等号/无括号颜文字里的判定字符
  const KAO0 = /[ωΩ・∀≧≦ﾟﾞ￣]/u
  // 常见颜文字尾巴字符（括号后面跟着的挥手/音符等）
  const TAIL = '[ノﾉヘ♪♫・∴∵وヾﾟﾞ￣]*'
  for (const [open, close] of pairs) {
    const re = new RegExp(esc(open) + '[^' + esc(close) + ']*?' + esc(close) + TAIL, 'g')
    s = s.replace(re, (m) => {
      const closeIdx = m.indexOf(close)
      return KAO.test(m.slice(1, closeIdx)) ? '' : m
    })
  }
  // 删游离的孤立符号（保留 emoji）
  s = s.replace(/[^\p{L}\p{N}\s，。！？：；、""''「」『』《》（）()\[\]【】{}=+\-*\/%<>\p{Emoji}\uFE0F\u200D]/gu, '')
  // 等号颜文字里的带圈数字（=①ω①= 里的 ①）也不该念出来
  s = s.replace(/[\u2460-\u24FF\u2776-\u2793]/g, '')
  // 删被空白包围的孤立尾巴字符
  s = s.replace(/(?:^|\s)[ノﾉヘ♪♫・∴∵وヾﾟﾞ￣]+(?=\s|$)/g, ' ')
  // 等号包起来的颜文字：=｡･ω･｡= / =^･ω･^= / =①ω①= 这类。
  // 只删「含颜文字特征字符」的等号段，普通数学式 a=b=c 原样保留。
  s = s.replace(/=([^=]{0,20}?)=/g, (m, body) =>
    (KAO0.test(body) || /[\uFF61-\uFF9F]/.test(body)) ? ' ' : m)
  // 裸颜文字：｡･ω･｡ 这类没有等号/括号包裹的
  s = s.replace(/[｡･]*[ωΩ][｡･]*/g, ' ')
  // 兜底：任何残留的 ω / Ω 都会被念成"欧米伽"，直接去掉
  s = s.replace(/[ωΩ]/g, '')
  s = s.replace(/[ ]{2,}/g, ' ').trim()
  return s
}

// 语音生成串行闸门：edge-tts 是外部进程，并发多了会互相抢、生成出截断/空文件。
// 之前前端串行请求天然串行；上一轮加了后端预热后变成并发，才出现的截断。
// 这里统一改成一次只跑一个 edge-tts，其余排队。
let ttsGate = Promise.resolve()
function scheduleTts(task) {
  const run = ttsGate.then(task, task)
  ttsGate = run.then(() => {}, () => {})
  return run
}

async function synthTts(text, opts = {}) {
  const voice = ttsVoice()
  const rate = ttsRate()
  const volume = ttsVolume()
  const boost = ttsBoostDb()
  text = stripKaomoji(text)
  // volume / boost 也进 hash：改了响度会自动生成新文件，旧的小声缓存不会被复用
  const hash = createHash('sha256').update(voice + '\n' + rate + '\n' + volume + '\nboost:' + boost + '\n' + text).digest('hex')
  const mp3 = new URL(hash + '.mp3', TTS_URL)
  // fresh=1：强制重新生成（覆盖旧文件）。用来作废“坏了却永久复用”的缓存。
  if (opts.fresh) { try { rmSync(mp3, { force: true }) } catch {} }
  if (existsSync(mp3)) return mp3
  const old = TTS_INFLIGHT.get(hash)
  if (old && !opts.fresh) return old
  const job = scheduleTts(async () => {
    // 排队期间可能已经被别的请求生成了，再查一次避免重复生成
    if (existsSync(mp3)) return mp3
    try { mkdirSync(TTS_URL, { recursive: true }) } catch {}
    const txt = new URL(hash + '.txt', TTS_URL)
    writeFileSync(txt, text, 'utf8')
    try {
      await new Promise((resolve, reject) => {
        execFile(
          PYTHON,
          ['-m', 'edge_tts', '--voice', voice, '--rate', rate, '--volume', volume, '--file', fileURLToPath(txt), '--write-media', fileURLToPath(mp3)],
          { timeout: 60000 },
          (err) => (err ? reject(err) : resolve()),
        )
      })
    } catch (err) {
      // 生成失败/超时：清掉可能残留的空文件，避免下次误当成已生成
      try { rmSync(mp3, { force: true }) } catch {}
      throw err
    }
    // 响度后处理：推增益 + 限幅（limit 0.8 ≈ -1.9dBFS，留 mp3 编码过冲余量）
    if (boost > 0 && existsSync(FFMPEG)) {
      const loudMp3 = new URL(hash + '.loud.mp3', TTS_URL)
      try {
        await new Promise((resolve, reject) => {
          execFile(
            FFMPEG,
            ['-hide_banner', '-loglevel', 'error', '-y', '-i', fileURLToPath(mp3),
              '-af', `volume=${boost >= 0 ? '+' : ''}${boost}dB,alimiter=limit=0.8:attack=5:release=50:level=false`,
              '-c:a', 'libmp3lame', '-b:a', '48k', '-ar', '24000', '-ac', '1',
              fileURLToPath(loudMp3)],
            { timeout: 15000 },
            (err) => (err ? reject(err) : resolve()),
          )
        })
        renameSync(loudMp3, mp3)
      } catch {
        // 处理失败不致命：保留 edge-tts 原始音频
        try { rmSync(loudMp3, { force: true }) } catch {}
      }
    }
    // 校验产物：空文件视为失败
    try {
      if (statSync(mp3).size < 1000) {
        rmSync(mp3, { force: true })
        throw new Error('tts output empty')
      }
    } catch (err) {
      if (String(err && err.message) === 'tts output empty') throw err
      throw err
    }
    return mp3
  })
  TTS_INFLIGHT.set(hash, job)
  try {
    return await job
  } finally {
    if (TTS_INFLIGHT.get(hash) === job) TTS_INFLIGHT.delete(hash)
    scheduleTtsPrune()
  }
}

const TTS_DIR_PATH = fileURLToPath(TTS_URL)
let ttsPruneBusy = false
let lastTtsPruneAt = 0

// TTS 缓存清理：只保留最近的音频，总大小不超过上限（默认 100MB）。
// 每个 hash 是一组（.mp3 + .txt）；按最近修改时间从新到旧保留，超出的整组删除。
// 最近 protectMs 内写过的先不动（可能正在生成或刚生成）；缓存是可再生的，删了重播会重新合成。
export async function pruneTtsCache(dir, maxBytes, opts = {}) {
  const protectMs = opts && opts.protectMs != null ? Number(opts.protectMs) : 10 * 60 * 1000
  const now = Date.now()
  let entries
  try { entries = await fsp.readdir(dir, { withFileTypes: true }) } catch { return { kept: 0, removed: 0, keptBytes: 0, removedBytes: 0 } }
  const names = entries.filter((e) => e.isFile() && (e.name.endsWith('.mp3') || e.name.endsWith('.txt'))).map((e) => e.name)
  // 并发 stat（几万个文件串行 stat 太慢）
  const stats = new Array(names.length)
  let si = 0
  const statWorker = async () => {
    while (si < names.length) {
      const i = si++
      try { stats[i] = await fsp.stat(join(dir, names[i])) } catch {}
    }
  }
  await Promise.all(Array.from({ length: Math.min(64, names.length) }, statWorker))
  const groups = new Map()
  for (let i = 0; i < names.length; i++) {
    const st = stats[i]
    if (!st) continue
    const name = names[i]
    const hash = name.slice(0, -4)
    const g = groups.get(hash) || { hash, size: 0, mtime: 0, files: [] }
    g.size += st.size
    g.files.push(name)
    if (st.mtimeMs > g.mtime) g.mtime = st.mtimeMs
    groups.set(hash, g)
  }
  const list = [...groups.values()].sort((a, b) => b.mtime - a.mtime)
  let kept = 0, removed = 0, keptBytes = 0, removedBytes = 0
  const toDelete = []
  for (const g of list) {
    const protect = protectMs > 0 && now - g.mtime < protectMs
    if (protect || kept === 0 || keptBytes + g.size <= maxBytes) { kept++; keptBytes += g.size; continue }
    for (const f of g.files) toDelete.push(f)
    removed++; removedBytes += g.size
  }
  // 并发删（限制 32，别把磁盘 IO 打满）
  let di = 0
  const delWorker = async () => {
    while (di < toDelete.length) {
      const f = toDelete[di++]
      try { await fsp.unlink(join(dir, f)) } catch {}
    }
  }
  await Promise.all(Array.from({ length: Math.min(32, toDelete.length) }, delWorker))
  return { kept, removed, keptBytes, removedBytes }
}

function ttsCacheMaxBytes() {
  const mb = Number(tune().ttsCacheMaxMb)
  return (Number.isFinite(mb) && mb > 0 ? mb : 100) * 1024 * 1024
}

// 节流：默认 5 分钟内最多扫一次目录（几万个文件，别每次合成完都全扫）
function scheduleTtsPrune(force) {
  if (ttsPruneBusy) return
  const now = Date.now()
  if (!force && now - lastTtsPruneAt < 5 * 60 * 1000) return
  ttsPruneBusy = true
  lastTtsPruneAt = now
  pruneTtsCache(TTS_DIR_PATH, ttsCacheMaxBytes())
    .catch(() => {})
    .finally(() => { ttsPruneBusy = false })
}

const ASSETS = {
  [`${BASE}/app.js`]: ['app.js', 'application/javascript; charset=utf-8'],
  [`${BASE}/map-demo.html`]: ['map-demo.html', 'text/html; charset=utf-8'],
  [`${BASE}/walkmap.js`]: ['walkmap.js', 'application/javascript; charset=utf-8'],
  [`${BASE}/explore.js`]: ['explore.js', 'application/javascript; charset=utf-8'],
  [`${BASE}/vendor/maplibre-gl.js`]: ['vendor/maplibre-gl.js', 'application/javascript; charset=utf-8'],
  [`${BASE}/vendor/maplibre-gl.css`]: ['vendor/maplibre-gl.css', 'text/css; charset=utf-8'],
  [`${BASE}/style.css`]: ['style.css', 'text/css; charset=utf-8'],
  [`${BASE}/sw.js`]: ['sw.js', 'application/javascript; charset=utf-8'],
  [`${BASE}/avatar.js`]: ['avatar.js', 'application/javascript; charset=utf-8'],
  [`${BASE}/vendor/three.module.js`]: ['vendor/three.module.js', 'application/javascript; charset=utf-8'],
  [`${BASE}/vendor/three.core.js`]: ['vendor/three.core.js', 'application/javascript; charset=utf-8'],
  [`${BASE}/vendor/three-vrm.module.js`]: ['vendor/three-vrm.module.js', 'application/javascript; charset=utf-8'],
  [`${BASE}/vendor/GLTFLoader.js`]: ['vendor/GLTFLoader.js', 'application/javascript; charset=utf-8'],
  [`${BASE}/vendor/utils/BufferGeometryUtils.js`]: ['vendor/utils/BufferGeometryUtils.js', 'application/javascript; charset=utf-8'],
  [`${BASE}/vendor/wukong.js`]: ['vendor/wukong.js', 'application/javascript; charset=utf-8'],
  [`${BASE}/assets/avatar/AliciaSolid.vrm`]: ['assets/avatar/AliciaSolid.vrm', 'model/gltf-binary'],
  [`${BASE}/assets/avatar/Alicia-preview.png`]: ['assets/avatar/Alicia-preview.png', 'image/png'],
}

// ---------- 积分看板（设置面板里看剩余积分 + 每轮消耗） ----------
// 余额走 tmai 网页接口（需要 airrelay_token，纯查询不消耗积分）；每轮消耗从 server.log 的 usage 行汇总。
const TMAI_TOKEN_URL = new URL('./data/tmai-token.txt', import.meta.url)
const CREDIT_LEDGER_URL = new URL('./data/credit-ledger.json', import.meta.url)
const CREDIT_ALERT_URL = new URL('./data/credit-alert.json', import.meta.url)
const SERVER_LOG_URL = new URL('../companion-standalone/server.log', import.meta.url)
const TMAI_ACCOUNT_URL = new URL('./data/tmai-account.json', import.meta.url)
const TMAI_DEFAULT_BASE = 'https://tmai.ffuf.cn'
const NOTIFY_TURN_PS1 = 'C:\\Users\\lyy44\\.workbuddy-ai\\hooks\\notify-turn.ps1'
const DEFAULT_CREDIT_THRESHOLD = 500
let creditBalanceCache = { at: 0, data: null }
let creditAlertBusy = false

function readTmaiToken() {
  try { return readFileSync(TMAI_TOKEN_URL, 'utf8').trim() } catch { return '' }
}
function writeTmaiToken(tok) {
  try { mkdirSync(new URL('./data', import.meta.url), { recursive: true }) } catch {}
  writeFileSync(TMAI_TOKEN_URL, String(tok || '').trim())
  creditBalanceCache = { at: 0, data: null }
}
// ---------- tmai 账号（可选「一键登录」） ----------
// 网址 + 邮箱 + 密码存在本机 data/tmai-account.json，用来换 airrelay_token（约 24 小时过期，过期自动续）。
// 中继换域名时，在设置里改一下「网址」再点「登录并获取」即可（邮箱/密码留空 = 沿用已存的）。
function normalizeTmaiBase(v) {
  let s = String(v || '').trim()
  if (!s) return ''
  if (!/^https?:\/\//i.test(s)) s = /^\d{1,3}(\.\d{1,3}){3}(:\d+)?([/?#]|$)/.test(s) ? 'http://' + s : 'https://' + s
  try {
    const u = new URL(s)
    // 只取 协议+域名+端口：用户常直接从地址栏粘 /dashboard、/login 这类页面路径，接口永远在 origin + /api 下
    return u.origin
  } catch { return '' }
}
function loadTmaiAccount() {
  try {
    const j = JSON.parse(readFileSync(TMAI_ACCOUNT_URL, 'utf8')) || {}
    return {
      base: normalizeTmaiBase(j.base) || TMAI_DEFAULT_BASE,
      email: String(j.email || '').trim(),
      password: String(j.password || ''),
    }
  } catch { return { base: TMAI_DEFAULT_BASE, email: '', password: '' } }
}
function saveTmaiAccount(a) {
  try { mkdirSync(new URL('./data', import.meta.url), { recursive: true }) } catch {}
  writeFileSync(TMAI_ACCOUNT_URL, JSON.stringify({ base: normalizeTmaiBase(a.base) || TMAI_DEFAULT_BASE, email: String(a.email || ''), password: String(a.password || '') }))
}
async function tmaiLogin(email, password, base) {
  const b = normalizeTmaiBase(base) || TMAI_DEFAULT_BASE
  const dbg = (o) => { try { appendFileSync(new URL('./data/tmai-login-debug.log', import.meta.url), `[${new Date().toISOString()}] ${JSON.stringify(o)}\n`) } catch {} }
  try {
    const r = await fetch(b + '/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Origin: b,
        Referer: b + '/login',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
      },
      body: JSON.stringify({ email, password }),
      signal: AbortSignal.timeout(12000),
    })
    const ct = r.headers.get('content-type') || ''
    const text = await r.text().catch(() => '')
    let j = null
    try { j = JSON.parse(text) } catch {}
    const d = j && typeof j === 'object' && j.data && typeof j.data === 'object' ? j.data : null
    const tok = j && (j.token || j.access_token || (d && (d.token || d.access_token)))
    // 调试日志：只记结构，不记 token/密码
    dbg({ b, status: r.status, ct, len: text.length, json: !!j, keys: j && typeof j === 'object' ? Object.keys(j) : [], dataKeys: d ? Object.keys(d) : [], hasToken: !!tok, err: j && (j.error || j.message) ? String(j.error || j.message).slice(0, 100) : undefined, head: j ? undefined : text.slice(0, 120) })
    if (tok) return { token: String(tok), base: b }
    if (r.ok) return { error: (j && (j.error || j.message)) || 'login_bad_response' }
    return { error: (j && (j.error || j.message)) || ('http_' + r.status) }
  } catch (e) { dbg({ b, error: String((e && e.message) || e).slice(0, 120) }); return { error: 'network' } }
}
function loadCreditLedger() {
  try {
    const j = JSON.parse(readFileSync(CREDIT_LEDGER_URL, 'utf8'))
    return { currentStart: Number(j.currentStart) || 0, model: String(j.model || ''), history: Array.isArray(j.history) ? j.history : [] }
  } catch { return { currentStart: 0, model: '', history: [] } }
}
function saveCreditLedger(l) {
  try { writeFileSync(CREDIT_LEDGER_URL, JSON.stringify(l)) } catch {}
}
// 从 server.log 尾部解析每次模型调用的积分消耗（含聊天、flash 辅助、探索）
function parseUsageLog() {
  let text = ''
  try { text = readFileSync(SERVER_LOG_URL, 'utf8') } catch { return [] }
  if (text.length > 700000) text = text.slice(-700000)
  const out = []
  const re = /^\[(\d{4}-\d{2}-\d{2}T[^\]]+)\] usage model=(\S+) prompt=(\d+) hit=(\d+) miss=(\d+) credit=([\d.]+)/
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(re)
    if (!m) continue
    const ms = Date.parse(m[1])
    if (!Number.isFinite(ms)) continue
    out.push({ ms, model: m[2], prompt: +m[3], hit: +m[4], miss: +m[5], credit: +m[6] })
  }
  return out
}
// ---------- 中继 GPT 通道计费监测：识别「贵通道」并自动降级到 pro ----------
// 2026-12-20 实测：中继给 gpt-6.3-astra 有两条上游，其中一条把 token 数按约 5 倍报
// （03:03~03:29 约 4.3 倍；04:44~05:17 5.4~6.2 倍，同一份输入 1.1~1.8 万字报成 7~9.8 万 token，
//  连缓存命中都从 7040 变成 41600；05:21 起又恢复 1.04 倍）。这不是我们发多了，但每轮要扣 48~80 积分。
// 这里用 server.log 的 usage 行（带 trLen/usrLen = 我们实际发出的字符数）算「实际 token / 预期 token」，
// 超过阈值就认定最近这次走了贵通道：本轮/后续先用 pro（小咪）顶着，并把设置里的模型切到 pro，避免继续被扣。
const GPT_CHANNEL_STATE_URL = new URL('./data/gpt-channel.json', import.meta.url)
const GPT_ANOMALY_RATIO = 1.8              // prompt token ÷ 预估正常 token 超过这个倍数 = 贵通道
const GPT_ANOMALY_FRESH_MS = 20 * 60 * 1000 // 最近一次贵通道记录多久内还算「还在贵窗口」

function parseGptUsageTail() {
  let text = ''
  try { text = readFileSync(SERVER_LOG_URL, 'utf8') } catch { return null }
  if (text.length > 400000) text = text.slice(-400000)
  const re = /^\[(\d{4}-\d{2}-\d{2}T[^\]]+)\] usage model=gpt-6\.3-astra prompt=(\d+) hit=(\d+) miss=(\d+) credit=([\d.]+) sys=\w+ tr=\w+ trLen=(\d+) usrLen=(\d+)/
  let last = null
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(re)
    if (!m) continue
    const ms = Date.parse(m[1])
    if (!Number.isFinite(ms)) continue
    last = { ms, prompt: +m[2], hit: +m[3], miss: +m[4], credit: +m[5], trLen: +m[6], usrLen: +m[7] }
  }
  return last
}
function loadGptChannelState() {
  try { return JSON.parse(readFileSync(GPT_CHANNEL_STATE_URL, 'utf8')) || {} } catch { return {} }
}
function saveGptChannelState(s) {
  try { writeFileSync(GPT_CHANNEL_STATE_URL, JSON.stringify(s)) } catch {}
}
// 正常：prompt ≈ 7.2k（system 缓存段 + 固定开销）+ 0.9 × usrLen（实测 0.95~1.05 倍）
export function gptAnomalyRatio(prompt, usrLen) {
  const expected = 7200 + 0.9 * Number(usrLen || 0)
  return +(Number(prompt || 0) / Math.max(1, expected)).toFixed(2)
}
// 读完最新一条 GPT usage，评估是不是贵通道；有新记录才更新状态
export function refreshGptChannelState() {
  const st = loadGptChannelState()
  const rec = parseGptUsageTail()
  if (!rec || rec.ms <= Number(st.lastMs || 0)) return st
  const ratio = gptAnomalyRatio(rec.prompt, rec.usrLen)
  st.lastMs = rec.ms
  st.at = rec.ms
  st.ratio = ratio
  st.prompt = rec.prompt
  st.usrLen = rec.usrLen
  st.credit = rec.credit
  st.anomaly = ratio >= GPT_ANOMALY_RATIO
  saveGptChannelState(st)
  return st
}
// 贵通道状态是否「还在窗口内」；在则返回状态，否则 null
export function gptChannelAnomalyFresh() {
  const st = loadGptChannelState()
  if (st && st.anomaly && Date.now() - Number(st.at || 0) < GPT_ANOMALY_FRESH_MS) return st
  return null
}

// ---------- GPT 花费提醒（只提醒、不切模型）与通道探针 ----------
// 记账只是读 server.log 里 server.js 已经写好的 usage 行，不调模型、不花积分。
const GPT_COST_WARN_STATE_URL = new URL('./data/gpt-cost-warn.json', import.meta.url)
const GPT_COST_WARN_COOLDOWN_MS = 30 * 60 * 1000      // 普通提醒 30 分钟最多一次
const GPT_COST_ESCALATE_COOLDOWN_MS = 2 * 60 * 60 * 1000 // 连续超标提示 2 小时最多一次

function loadJsonState(url) {
  try {
    const j = JSON.parse(readFileSync(url, 'utf8'))
    return j && typeof j === 'object' ? j : {}
  } catch { return {} }
}
function saveJsonState(url, obj) {
  try {
    mkdirSync(new URL('./data', import.meta.url), { recursive: true })
    writeFileSync(url, JSON.stringify(obj))
  } catch {}
}
// 最近的 GPT 请求记录（新的在前），数据来自 server.log 的 usage 行
export function recentGptUsage(limit = 10) {
  return parseUsageLog().filter((r) => r.model === 'gpt-6.3-astra').slice(-limit).reverse()
}
// 换通道：把 gptRouteSalt 从 '' → r1 → r2……，只改 GPT 的 system 前缀，不额外发请求、不花积分。
export function rotateGptRouteSalt() {
  const cur = String(tune().gptRouteSalt || '').trim()
  const m = cur.match(/^r(\d+)$/)
  const next = 'r' + ((m ? parseInt(m[1], 10) : 0) + 1)
  writeTune({ gptRouteSalt: next })
  return next
}
// 单条 GPT 花费达到阈值时给一条顶部轻提示；不切模型。
// 开启 gptAutoSwitch 时自动换一次通道暗号（最多连续换 2 次），换完还贵就停手并提示建议调试。
function maybeGptCostNotice(turnStart, res) {
  const cfg = tune()
  const threshold = Number(cfg.gptCostWarnCredit)
  if (!Number.isFinite(threshold) || threshold <= 0) return
  const recs = recentGptUsage(60).slice().reverse() // 按时间正序
  if (!recs.length) return
  const last = recs[recs.length - 1]
  if (!(last.ms > turnStart)) return // 这一轮没有新的 GPT usage（报错/重试等）
  if (last.credit < threshold) return
  let streak = 0
  for (let i = recs.length - 1; i >= 0; i--) {
    const r = recs[i]
    if (r.credit < threshold) break
    if (streak > 0 && recs[i + 1].ms - r.ms > 2 * 60 * 60 * 1000) break
    streak++
  }
  const now = Date.now()
  const st = loadJsonState(GPT_COST_WARN_STATE_URL)
  const tokText = last.prompt >= 10000 ? (last.prompt / 10000).toFixed(2) + ' 万' : String(last.prompt)
  const hitPct = last.prompt > 0 ? Math.round((last.hit / last.prompt) * 100) : 0
  const cacheText = last.hit > 0 ? `缓存命中 ${hitPct}%` : '缓存未命中'
  let text = `这条 GPT 花了 ${last.credit.toFixed(1)} 积分（输入 ${tokText} token，${cacheText}）`
  const autoOn = cfg.gptAutoSwitch !== false
  if (autoOn && streak <= 2 && st.rotatedForMs !== last.ms) {
    rotateGptRouteSalt()
    st.rotatedForMs = last.ms
    st.lastNoticeAt = now
    text += `，像是被分到慢窗口了；已自动换通道，下一条生效（换完第一条缓存会重新攒）`
    sse(res, { type: 'notice', text })
    saveJsonState(GPT_COST_WARN_STATE_URL, st)
    return
  }
  if (autoOn) {
    if (streak >= 3) {
      const ok = now - Number(st.lastStuckAt || 0) >= GPT_COST_WARN_COOLDOWN_MS
      if (!ok) return
      st.lastStuckAt = now
      text += `；已经连续 ${streak} 条超过 ${threshold} 积分，自动换通道还没立刻好，先别急着聊 GPT，建议调试一下`
    } else {
      // streak === 1 但这一条已经换过通道（同一轮重复进入），静默处理
      return
    }
    sse(res, { type: 'notice', text })
    saveJsonState(GPT_COST_WARN_STATE_URL, st)
    return
  }
  const cooldownOk = now - Number(st.lastNoticeAt || 0) >= GPT_COST_WARN_COOLDOWN_MS
  const escalate = streak >= 3 && now - Number(st.lastEscalatedAt || 0) >= GPT_COST_ESCALATE_COOLDOWN_MS
  if (!cooldownOk && !escalate) return
  if (escalate) text += `；已经连续 ${streak} 条超过 ${threshold} 积分，看起来不像一时波动`
  sse(res, { type: 'notice', text })
  st.lastNoticeAt = now
  if (escalate) st.lastEscalatedAt = now
  saveJsonState(GPT_COST_WARN_STATE_URL, st)
}
// 每来一条新的用户消息就把上一轮结算掉：上一轮消耗 = 上次发言到这次发言之间所有模型调用之和
// （含那一轮的聊天 + 后台 flash 提取/压缩）。
function rollCreditRound(model) {
  try {
    const led = loadCreditLedger()
    const now = Date.now()
    if (led.currentStart && now - led.currentStart > 1500) {
      const recs = parseUsageLog()
      const cost = recs.filter((r) => r.ms > led.currentStart && r.ms <= now).reduce((s, r) => s + r.credit, 0)
      if (cost > 0) {
        led.history.push({ at: led.currentStart, end: now, cost: +cost.toFixed(2), model: led.model || '' })
        if (led.history.length > 80) led.history = led.history.slice(-80)
      }
    }
    led.currentStart = now
    led.model = String(model || '')
    saveCreditLedger(led)
  } catch {}
}
async function fetchTmaiBalance(force) {
  const now = Date.now()
  if (!force && creditBalanceCache.data && now - creditBalanceCache.at < 45000) return creditBalanceCache.data
  const acc = loadTmaiAccount()
  const base = acc.base || TMAI_DEFAULT_BASE
  let token = readTmaiToken()
  if (!token) {
    // 没令牌但有存好的账号：自动登录一次拿令牌
    if (!acc.email || !acc.password) return { error: 'no_token' }
    const lg = await tmaiLogin(acc.email, acc.password, acc.base)
    if (!lg.token) return { error: 'no_token' }
    writeTmaiToken(lg.token)
    token = lg.token
  }
  const query = async (tk) => {
    try {
      const r = await fetch(base + '/api/user/packages', {
        headers: { Authorization: 'Bearer ' + tk },
        signal: AbortSignal.timeout(8000),
      })
      if (r.status === 401 || r.status === 403) return { error: 'token_expired' }
      if (!r.ok) return { error: 'http_' + r.status }
      const arr = await r.json().catch(() => null)
      const list = Array.isArray(arr) ? arr : (arr && Array.isArray(arr.data) ? arr.data : [])
      const pk = list.find((x) => x && !x.expired) || list[0]
      if (!pk) return { error: 'no_package' }
      const pkg = pk.package || {}
      return {
        name: String(pkg.name || pk.name || ''),
        remaining: Number(pk.remaining_credit != null ? pk.remaining_credit : 0),
        used: Number(pk.credit_used != null ? pk.credit_used : 0),
        limit: Number(pkg.daily_credit_limit || 0),
        resetAt: pk.next_reset_at || '',
        at: now,
      }
    } catch { return { error: 'network' } }
  }
  let data = await query(token)
  if (data.error === 'token_expired' && acc.email && acc.password) {
    // 令牌过期（约 24 小时）：用存好的账号自动重新登录，续上新令牌后重查一次
    const lg = await tmaiLogin(acc.email, acc.password, acc.base)
    if (lg.token) {
      writeTmaiToken(lg.token)
      data = await query(lg.token)
    }
  }
  if (data.error) return data
  creditBalanceCache = { at: now, data }
  return data
}
// 低于阈值提醒：阈值存在 data/credit-alert.json，随时可改；只在「跌破阈值」时提醒一次，
// 回到阈值以上（或改了阈值）后重置，所以调大测试→调小关闭都能立即生效。
function loadCreditAlert() {
  try {
    const j = JSON.parse(readFileSync(CREDIT_ALERT_URL, 'utf8'))
    const th = Number(j.threshold)
    return {
      threshold: Number.isFinite(th) && th >= 0 ? th : DEFAULT_CREDIT_THRESHOLD,
      alertedAt: Number(j.alertedAt) || 0,
      alertedRemaining: j.alertedRemaining != null && Number.isFinite(Number(j.alertedRemaining)) ? Number(j.alertedRemaining) : null,
    }
  } catch {
    return { threshold: DEFAULT_CREDIT_THRESHOLD, alertedAt: 0, alertedRemaining: null }
  }
}
function saveCreditAlert(a) {
  try {
    mkdirSync(new URL('./data', import.meta.url), { recursive: true })
    writeFileSync(CREDIT_ALERT_URL, JSON.stringify(a))
  } catch {}
}
function fireCreditAlert(remaining, threshold) {
  const msg = `中继站剩余积分 ${Number(remaining).toFixed(2)}，低于阈值 ${threshold}`
  const logUrl = new URL('./data/credit-alert.log', import.meta.url)
  const logLine = (s) => { try { appendFileSync(logUrl, `[${new Date().toISOString()}] ${s}\n`) } catch {} }
  logLine(msg)
  try {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', NOTIFY_TURN_PS1, '-Message', msg, '-Urgent'],
      { timeout: 30000, windowsHide: true },
      (err) => { if (err) logLine('notify failed: ' + String((err && err.message) || err)) },
    )
  } catch (e) {
    logLine('notify spawn failed: ' + String((e && e.message) || e))
  }
}
// 评估当前余额是否触发提醒，返回给前端的 alert 状态
function checkCreditAlert(balance) {
  const st = loadCreditAlert()
  const threshold = st.threshold
  const remaining = balance && !balance.error ? Number(balance.remaining) : NaN
  if (!Number.isFinite(remaining)) {
    return { threshold, below: false, alerted: false, alertedAt: st.alertedAt }
  }
  const below = threshold > 0 && remaining < threshold
  if (!below) {
    if (st.alertedAt || st.alertedRemaining != null) {
      st.alertedAt = 0
      st.alertedRemaining = null
      saveCreditAlert(st)
    }
    return { threshold, below: false, alerted: false, alertedAt: 0 }
  }
  if (!st.alertedAt) {
    st.alertedAt = Date.now()
    st.alertedRemaining = remaining
    saveCreditAlert(st)
    fireCreditAlert(remaining, threshold)
    return { threshold, below: true, alerted: true, alertedAt: st.alertedAt }
  }
  return { threshold, below: true, alerted: false, alertedAt: st.alertedAt }
}
// 每轮对话后顺手检查一次（余额缓存 45 秒，不额外打接口；面板没开也能提醒）
function checkCreditAlertSoon() {
  if (creditAlertBusy) return
  creditAlertBusy = true
  fetchTmaiBalance(false)
    .then((b) => { try { checkCreditAlert(b) } catch {} })
    .catch(() => {})
    .finally(() => { creditAlertBusy = false })
}
async function creditSnapshot(force) {
  const balance = await fetchTmaiBalance(!!force)
  const alert = checkCreditAlert(balance)
  const acc = loadTmaiAccount()
  return {
    balance,
    alert,
    threshold: alert.threshold,
    hasToken: !!readTmaiToken(),
    account: { base: acc.base, email: acc.email, hasPassword: !!acc.password },
  }
}
async function creditThresholdPost(req, res) {
  let body
  try { body = await readJson(req) } catch { return sendJson(res, 400, { error: 'bad json' }) }
  const th = Number(body && body.threshold)
  if (!Number.isFinite(th) || th < 0 || th > 1000000) return sendJson(res, 400, { error: 'bad threshold' })
  const st = loadCreditAlert()
  st.threshold = Math.round(th * 100) / 100
  st.alertedAt = 0
  st.alertedRemaining = null
  saveCreditAlert(st)
  // 保存后立刻强制查一次余额并评估：调大阈值会当场触发提醒，调小会重置状态
  const snap = await creditSnapshot(true)
  return sendJson(res, 200, { ok: true, ...snap })
}
async function creditTokenPost(req, res) {
  let body
  try { body = await readJson(req) } catch { return sendJson(res, 400, { error: 'bad json' }) }
  const token = String((body && body.token) || '').trim().slice(0, 2000)
  if (!token) return sendJson(res, 400, { error: 'empty token' })
  writeTmaiToken(token)
  const snap = await creditSnapshot(true)
  return sendJson(res, 200, { ok: true, ...snap })
}
// 一键登录：用 tmai 账号（邮箱+密码）走它们的登录接口换 airrelay_token，保存并立刻查余额。
// body: { base?, email?, password? }，留空的字段沿用已存的账号。
async function creditLoginPost(req, res) {
  let body
  try { body = await readJson(req) } catch { return sendJson(res, 400, { error: 'bad json' }) }
  const saved = loadTmaiAccount()
  const baseInput = body && body.base != null && String(body.base).trim() ? String(body.base).trim() : saved.base
  const base = normalizeTmaiBase(baseInput)
  if (!base) return sendJson(res, 400, { error: '网址格式不对，比如 https://tmai.ffuf.cn' })
  const email = String((body && body.email) || '').trim() || saved.email
  const password = (body && body.password) || saved.password
  if (!email || !password) return sendJson(res, 400, { error: '请填 tmai 邮箱和密码' })
  const lg = await tmaiLogin(email, password, base)
  if (!lg.token) return sendJson(res, 200, { ok: false, error: lg.error || '登录失败' })
  writeTmaiToken(lg.token)
  saveTmaiAccount({ base: lg.base, email, password })
  creditBalanceCache = { at: 0, data: null }
  const snap = await creditSnapshot(true)
  return sendJson(res, 200, { ok: true, ...snap })
}

async function serveGet(request) {
  const url = new URL(request.url)
  const path = url.pathname.replace(/\/+$/, '') || BASE
  const asset = ASSETS[path]
  // /go 带过来的免密令牌：验证通过就给这个域名种上正常登录 Cookie，
  // 然后 302 回不带 token 的地址，避免令牌留在地址栏和浏览历史里。
  const goToken = url.searchParams.get('token')
  if (goToken && path === BASE) {
    if (!checkGoToken(goToken)) return unauthResponse()
    return new Response(null, {
      status: 302,
      headers: {
        location: BASE + '/',
        'set-cookie': `companion_auth=${authCookie()}; Max-Age=2592000; Path=/liao; SameSite=Lax`,
        'cache-control': 'no-store',
      },
    })
  }
  if (!checkAuth(request.headers) && !asset) return unauthResponse()

  if (path === BASE) {
    return new Response(read('index.html'), {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        // 页面壳不缓存：改版后手机/浏览器常拿到旧壳，指向旧版 app.js，出现「新功能点了没反应」。
        // 对话数据仍由 /current 单独取，不进缓存。
        'cache-control': 'no-cache',
        'set-cookie': `companion_auth=${authCookie()}; Max-Age=2592000; Path=/liao; SameSite=Lax`,
      },
    })
  }
  if (asset) {
    const bytes = readFileSync(new URL(asset[0], ROOT))
    // ETag：内容哈希。浏览器带着 If-None-Match 来问时，没变就返回 304，省流量又不跑旧代码。
    const etag = '"' + createHash('sha1').update(bytes).digest('hex').slice(0, 20) + '"'
    const inm = headerValue(request.headers, 'if-none-match')
    if (inm && inm.split(',').map((s) => s.trim()).includes(etag)) {
      return new Response(null, {
        status: 304,
        headers: { etag, 'cache-control': 'no-cache' },
      })
    }
    return new Response(bytes, {
      headers: {
        'content-type': asset[1],
        etag,
        // 只有「不会改」的大件（vendor 库 / 3D 模型）才做一年 immutable。
        // 自己写的 app.js / style.css / walkmap.js 用 no-cache（靠 ETag 协商）：
        // 一年多缓存 + 忘改版本号 = 手机上永远跑旧代码，这个坑踩过一次。
        'cache-control': path === `${BASE}/sw.js`
          ? 'no-cache'
          : path.endsWith('.vrm') || path.includes('/vendor/')
            ? 'public, max-age=31536000, immutable'
            : 'no-cache',
        ...(path === `${BASE}/sw.js` ? { 'service-worker-allowed': BASE } : {}),
      },
    })
  }
  if (path === `${BASE}/info`) {
    const cfg = tune()
    return jsonResponse({
      model: cfg.model,
      historyTurns: cfg.historyTurns,
      gptReasoningEffort: gptReasoningEffortOf(cfg),
      reasoningEffort: reasoningEffortFor(cfg.model, cfg),
    })
  }
  if (path === `${BASE}/credit`) {
    const snap = await creditSnapshot(url.searchParams.get('force') === '1')
    return jsonResponse(snap)
  }
  if (path === `${BASE}/map-data`) {
    return mapData(url)
  }
  if (path === `${BASE}/walkmap`) {
    return jsonResponse({ points: readTrail() })
  }
  if (path === `${BASE}/explore/sessions`) {
    // 用户界面不显示测试会话（test:true），磁盘仍留档供排查
    return jsonResponse({ sessions: listSessions().filter((s) => !s.test) })
  }
  if (path === `${BASE}/explore/session`) {
    const id = safeId(url.searchParams.get('id'))
    if (!id) return jsonResponse({ error: 'bad id' }, 400)
    const meta = readSession(id)
    if (!meta) return jsonResponse({ error: 'not found' }, 404)
    const journal = readJournal(id)
    return jsonResponse({ ...meta, journal })
  }
  if (path === `${BASE}/explore/questions`) {
    return jsonResponse({ questions: readQuestions() })
  }
  if (path === `${BASE}/explore/meta`) {
    // 供前端在点按钮前就显示真实预算，避免“点前 30k / 点后 60k”不一致
    return jsonResponse({ defaultBudget: DEFAULT_BUDGET })
  }
  if (path === `${BASE}/current`) {
    // 只读元信息，不拼全量；下面按 around / 翻页 / 正常三类，只取需要的那几段。
    const pointer = readJsonUrl(CURRENT_URL, null)
    const curId = pointer && safeId(pointer.threadId)
    const meta = curId ? THREAD_STORE.readThreadMeta(THREADS_DIR, curId) : null
    if (!meta) return jsonResponse({ empty: true })
    const total = meta.count || 0
    const head = { threadId: curId, title: meta.title, notes: cleanNotes(meta.notes), notesRev: meta.notesRev || '', dropped: meta.dropped, createdAt: meta.createdAt, updatedAt: meta.updatedAt, notesArchive: loadMemory().notesArchive || [] }
    const aroundParam = url.searchParams.get('around')
    const aroundTs = aroundParam ? Number(aroundParam) : NaN
    if (Number.isFinite(aroundTs) && aroundTs > 0) {
      // 点击引用块定位：按时间戳找到原文，返回它前后一小段，让用户能看到完整上下文
      const pad = Math.max(1, Math.min(parseInt(url.searchParams.get('pad'), 10) || 20, 100))
      const hit = THREAD_STORE.readAround(THREADS_DIR, curId, aroundTs, pad)
      if (!hit) return jsonResponse({ empty: true, total })
      return jsonResponse({ ...head, messages: hit.messages, total, offset: hit.offset, hasMore: true })
    }
    const limitParam = parseInt(url.searchParams.get('limit'), 10)
    const limit = Number.isFinite(limitParam) ? Math.max(20, Math.min(limitParam, 2000)) : 300
    const beforeParam = url.searchParams.get('before')
    const beforeTs = beforeParam ? Number(beforeParam) : NaN
    // 翻页：只取「比某条更早」的记录；无时间戳的老消息视为最早，始终归入最后一批
    if (Number.isFinite(beforeTs) && beforeTs > 0) {
      const page = THREAD_STORE.readBefore(THREADS_DIR, curId, beforeTs, limit + 1)
      const hasMore = page.length > limit
      const messages = hasMore ? page.slice(page.length - limit) : page
      return jsonResponse({ ...head, messages, total, hasMore })
    }
    const messages = THREAD_STORE.readRecentMessages(THREADS_DIR, curId, limit)
    const hasMore = total > messages.length
    return jsonResponse({ ...head, messages, total, hasMore })
  }
  if (path === `${BASE}/search-history`) {
    const q = String(url.searchParams.get('q') || '').trim().slice(0, 60)
    if (!q) return jsonResponse({ error: 'bad q' }, 400)
    // 不区分大小写：搜 warudo 和 Warudo 必须是同一批结果。
    // 中文不受影响，英文名（Warudo、VMC、Sprite）以前会被大小写坑到。
    const ql = q.toLowerCase()
    const thread = loadCurrent()
    if (!thread) return jsonResponse({ hits: [], total: 0 })
    const all = Array.isArray(thread.messages) ? thread.messages : []
    const hits = []
    for (let i = 0; i < all.length; i++) {
      const m = all[i]
      if (!m || typeof m.content !== 'string') continue
      if (!m.content.toLowerCase().includes(ql)) continue
      // 取前后各 10 句
      const from = Math.max(0, i - 10)
      const to = Math.min(all.length, i + 11)
      const context = all.slice(from, to).map((x) => ({
        role: x && x.role === 'user' ? 'user' : 'assistant',
        content: String(x && x.content || ''),
        ts: x && x.ts ? x.ts : '',
      }))
      hits.push({ index: i, message: m.content, ts: m.ts || '', context })
    }
    return jsonResponse({ hits: hits.slice(0, 20), total: hits.length })
  }
  if (path === `${BASE}/threads`) {
    return jsonResponse({ threads: listThreads() })
  }
  if (path === `${BASE}/shelf/list`) {
    if (!SHELF_ENABLED) return jsonResponse({ ok: true, disabled: true, active: null, books: [] })
    const st = loadShelfState()
    return jsonResponse({ ok: true, active: st.active, books: SHELF_STORE.listBooks(SHELF_DIR) })
  }
  if (path === `${BASE}/thread`) {
    const id = safeId(url.searchParams.get('id'))
    if (!id) return jsonResponse({ error: 'bad id' }, 400)
    const thread = readThread(id)
    return thread ? jsonResponse({ ...thread, notes: cleanNotes(thread.notes) }) : jsonResponse({ error: 'not found' }, 404)
  }
  if (path === `${BASE}/episodes`) {
    const mem = loadMemory()
    const eps = (mem.episodes || []).slice().reverse()
    return jsonResponse({
      episodes: eps,
      summary: mem.summary,
      count: eps.length,
      weekly: (mem.weekly || []).slice().reverse(),
      monthly: (mem.monthly || []).slice().reverse(),
    })
  }
  if (path === `${BASE}/facts`) {
    return jsonResponse(loadFacts())
  }
  if (path === `${BASE}/memos`) {
    return jsonResponse({ memos: listMemos() })
  }
  if (path === `${BASE}/memo`) {
    const id = safeId(url.searchParams.get('id'))
    if (!id) return jsonResponse({ error: 'bad id' }, 400)
    const memo = readMemo(id)
    return memo ? jsonResponse(memo) : jsonResponse({ error: 'not found' }, 404)
  }
  if (path === `${BASE}/drawing`) {
    const id = safeId(url.searchParams.get('id'))
    if (!id) return jsonResponse({ error: 'bad id' }, 400)
    const drawing = loadDrawing(id)
    return drawing ? jsonResponse(drawing) : jsonResponse({ error: 'not found' }, 404)
  }
  if (path === `${BASE}/drawings`) {
    return jsonResponse({ drawings: listDrawings() })
  }
  if (path === `${BASE}/albums`) {
    return jsonResponse({ albums: listAlbums() })
  }
  if (path === `${BASE}/chat-bg`) {
    const data = readJsonUrl(CHAT_BG_URL, null)
    const hash = data && typeof data.hash === 'string' ? data.hash : ''
    return jsonResponse({ hash })
  }
  if (path === `${BASE}/tts`) {
    const text = (url.searchParams.get('text') || '').trim()
    if (!text || text.length > 800) return jsonResponse({ error: 'bad text' }, 400)
    const fresh = url.searchParams.get('fresh') === '1'
    try {
      const mp3 = await synthTts(text, { fresh })
      return new Response(readFileSync(mp3), {
        // 文件名就是内容 sha256，内容不会变：非 fresh 允许浏览器长期缓存，
        // 手机流量/中继慢时重播或重开页面不用再走网络；fresh 是强制重生成，绝不缓存。
        headers: {
          'content-type': 'audio/mpeg',
          'cache-control': fresh ? 'no-store' : 'public, max-age=31536000, immutable',
        },
      })
    } catch (error) {
      return jsonResponse({ error: String((error && error.message) || error).slice(0, 160) }, 500)
    }
  }
  if (path.startsWith(`${BASE}/img/`)) {
    const f = imageFile(path.slice(`${BASE}/img/`.length))
    if (!f) return new Response('not found', { status: 404 })
    return new Response(readFileSync(f.url), {
      headers: { 'content-type': f.type, 'cache-control': 'public, max-age=31536000' },
    })
  }
  return new Response('not found', { status: 404 })
}

export function apply(ctx) {
  ensureDirs()
  // 启动后清理一次 TTS 缓存（异步，不阻塞启动；把超出上限的旧音频删掉）
  setTimeout(() => { try { scheduleTtsPrune(true) } catch {} }, 4000)
  // 上次没跑完的探索：标成 interrupted，等用户决定要不要生成残稿
  try { recoverInterrupted() } catch {}
  // 主对话自愈：每次启动都把 current 指回「主对话」。哪怕上次被测试/工具切走、或进程中途崩了，
  // 重启即归位——不依赖任何人记得去改。
  try {
    const pid = ensurePrimary()
    if (pid) {
      const pointer = readJsonUrl(CURRENT_URL, null)
      if (!pointer || safeId(pointer.threadId) !== pid) {
        writeJsonUrl(CURRENT_URL, { threadId: pid })
      }
    }
  } catch {}
  // 预热去重键集：启动时先建好当前 thread 的 keyset，避免重启后第一条消息卡 2 秒。
  try {
    const pointer = readJsonUrl(CURRENT_URL, null)
    const curId = pointer && safeId(pointer.threadId)
    if (curId) setTimeout(() => { try { THREAD_STORE.ensureKeys(THREADS_DIR, curId) } catch {} }, 1500)
  } catch {}
  const disposers = []
  disposers.push(ctx.webServer.register({ kind: 'prefix', path: BASE, resource: serveGet }))
  // 探索要长连接（SSE 推进度），单独注册，不走 handlePost 的统一 JSON 响应
  disposers.push(
    ctx.webServer.register({
      kind: 'exact',
      path: `${BASE}/explore/start`,
      handler: (req, res) => handlePost(ctx, 'explore-start', req, res),
    }),
  )
  // 探索的 stop / report 路径是 /explore/stop、/explore/report（带子路径），
  // 不能塞进下面那个按 ${BASE}/${name} 拼路径的循环里，否则会变成 /explore-stop。
  disposers.push(
    ctx.webServer.register({
      kind: 'exact',
      path: `${BASE}/explore/stop`,
      handler: (req, res) => handlePost(ctx, 'explore-stop', req, res),
    }),
  )
  disposers.push(
    ctx.webServer.register({
      kind: 'exact',
      path: `${BASE}/explore/resume`,
      handler: (req, res) => handlePost(ctx, 'explore-resume', req, res),
    }),
  )
  disposers.push(
    ctx.webServer.register({
      kind: 'exact',
      path: `${BASE}/explore/report`,
      handler: (req, res) => handlePost(ctx, 'explore-report', req, res),
    }),
  )
  for (const name of ['chat', 'notes', 'save', 'model', 'mem-edit', 'episode-edit', 'archive-edit', 'credit-token', 'credit-login', 'credit-threshold', 'game-move', 'game-over', 'memo', 'memo-write', 'body-relay', 'bodytest', 'tune', 'drawing', 'draw-ai', 'chat-bg', 'album', 'xq-say', 'xq-over', 'facts', 'walkmap', 'page-request', 'doc', 'shelf']) {
    disposers.push(
      ctx.webServer.register({
        kind: 'exact',
        path: `${BASE}/${name}`,
        handler: (req, res) => handlePost(ctx, name, req, res),
      }),
    )
  }
  return () => { for (const d of disposers.splice(0)) d() }
}

async function handlePost(ctx, name, req, res) {
  if (!checkAuth(req.headers)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="companion"', 'content-type': 'text/plain; charset=utf-8' })
    res.end('Unauthorized')
    return
  }
  // 带测试标记的写入请求只能落在临时数据目录（COMPANION_DATA_DIR）里；
  // 跑在真实 data/ 上的实例一律拒绝，防止测试/AI 联调污染真实聊天和记忆。
  if (headerValue(req.headers, 'x-companion-test') === '1' && !process.env.COMPANION_DATA_DIR) {
    res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: false, error: 'test request refused: real data dir is protected' }))
    return
  }
  if (name === 'explore-start') return exploreStart(ctx, req, res)
  if (name === 'explore-stop') return exploreStop(req, res)
  if (name === 'explore-resume') return exploreResume(ctx, req, res)
  if (name === 'explore-report') return exploreReport(ctx, req, res)
  if (name === 'walkmap') return walkPost(req, res)
  if (name === 'chat') return chat(ctx, req, res)
  if (name === 'game-move') return gameMove(ctx, req, res)
  if (name === 'game-over') return gameOver(ctx, req, res)
  if (name === 'memo') return memoPost(req, res)
  if (name === 'memo-write') return memoWrite(ctx, req, res)
  if (name === 'body-relay') return bodyRelay(ctx, req, res)
  if (name === 'bodytest') return bodyTest(req, res)
  if (name === 'tune') return tunePost(req, res)
  if (name === 'drawing') return drawingPost(req, res)
  if (name === 'draw-ai') return drawAi(ctx, req, res)
  if (name === 'chat-bg') return chatBgPost(req, res)
  if (name === 'xq-say') return xqSay(ctx, req, res)
  if (name === 'xq-over') return xqOver(ctx, req, res)
  if (name === 'facts') return factsPost(req, res)
  if (name === 'page-request') return pageRequestPost(req, res)
  if (name === 'doc') return docPost(req, res)
  if (name === 'shelf') return shelfPost(req, res)
  if (name === 'notes') return notes(ctx, req, res)
  if (name === 'save') return save(ctx, req, res)
  if (name === 'model') return setModel(ctx, req, res)
  if (name === 'mem-edit') return memEdit(ctx, req, res)
  if (name === 'episode-edit') return episodeEdit(ctx, req, res)
  if (name === 'archive-edit') return archiveEdit(req, res)
  if (name === 'credit-token') return creditTokenPost(req, res)
  if (name === 'credit-login') return creditLoginPost(req, res)
  if (name === 'credit-threshold') return creditThresholdPost(req, res)
  if (name === 'album') return albumPost(req, res)
}

// 调试/手动入口：给一句话（或直接给表情代码），当场驱动小小白切表情。
// 前端「联动身体」面板的预览按钮、以及联调自测都用它，不必走完整一轮聊天。
// body: { name } 直接切；或 { text, reply } 交给模型判断。
async function bodyRelay(ctx, req, res) {
  let body
  try {
    body = await readJson(req)
  } catch {
    return sendJson(res, 400, { error: 'bad json' })
  }
  const cfg = tune()
  const sync = bodySyncFor(cfg)
  const direct = String((body && body.name) || '').trim()
  const directGesture = String((body && body.gesture) || '').trim()
  const directMode = String((body && body.mode) || '').trim()
  try {
    if (directMode) {
      return sendJson(res, 200, await sync.setMode(directMode))
    }
    if (directGesture) {
      return sendJson(res, 200, await sync.gesture(directGesture, { returnToStand: body.returnToStand !== false }))
    }
    if (direct) {
      // 直接切（未知名字会被 body-sync 兜底成 idle）
      return sendJson(res, 200, await sync.apply(direct))
    }
    const reply = String((body && body.reply) || (body && body.text) || '').trim()
    const user = String((body && body.user) || '').trim()
    if (!reply) return sendJson(res, 400, { error: 'empty' })
    const parsed = parseDirectives(reply)
    const result = parsed.face
      ? await sync.apply(parsed.face)
      : await sync.decideAndApply({ reply: parsed.text || reply, user })
    return sendJson(res, 200, result)
  } catch (error) {
    return sendJson(res, 500, { error: String((error && error.message) || error).slice(0, 200) })
  }
}

// 身体连通性自测：把当前选中的身体切一次表情，返回是否成功。
// body: { expression?: 'happy' }  默认 happy。用来在聊天之外验证 Warudo VMC / 小小白 是否接得上。
async function bodyTest(req, res) {
  let body
  try { body = await readJson(req) } catch { body = {} }
  const cfg = tune()
  const sync = bodySyncFor(cfg)
  const name = String((body && body.expression) || 'happy').trim()
  try {
    const result = await sync.apply(name)
    return sendJson(res, 200, {
      ok: !!result.ok,
      bodyType: String(cfg.bodyType || 'xiaoxiaobai'),
      expression: name,
      detail: result,
    })
  } catch (error) {
    return sendJson(res, 500, { ok: false, error: String((error && error.message) || error).slice(0, 200) })
  }
}

// 轻量设置写入：目前用于「联动身体」开关（bodySync）和身体地址（bodyUrl）。
// 只允许白名单键，避免前端误把这个接口当任意配置写入口。
async function tunePost(req, res) {
  let body
  try {
    body = await readJson(req)
  } catch {
    return sendJson(res, 400, { error: 'bad json' })
  }
  const patch = {}
  if (body && typeof body.bodySync === 'boolean') patch.bodySync = body.bodySync
  if (body && typeof body.bodyType === 'string' && ['xiaoxiaobai', 'warudo', 'chill'].includes(body.bodyType)) {
    patch.bodyType = body.bodyType
  }
  if (body && typeof body.bodyUrl === 'string' && body.bodyUrl.trim()) {
    patch.bodyUrl = body.bodyUrl.trim().replace(/\/+$/, '')
  }
  if (body && typeof body.warudoHost === 'string' && body.warudoHost.trim()) {
    patch.warudoHost = body.warudoHost.trim()
  }
  if (body && body.warudoPort != null && Number.isFinite(Number(body.warudoPort))) {
    patch.warudoPort = Number(body.warudoPort)
  }
  if (body && body.chillPort != null && Number.isFinite(Number(body.chillPort))) {
    patch.chillPort = Number(body.chillPort)
  }
  if (body && typeof body.gptReasoningEffort === 'string') {
    const v = body.gptReasoningEffort.trim().toLowerCase()
    if (!GPT_EFFORTS.includes(v)) return sendJson(res, 400, { error: 'bad gptReasoningEffort' })
    patch.gptReasoningEffort = v
  }
  if (body && typeof body.flashReasoningEffort === 'string') {
    const v = body.flashReasoningEffort.trim().toLowerCase()
    if (!FLASH_EFFORTS.includes(v)) return sendJson(res, 400, { error: 'bad flashReasoningEffort' })
    patch.flashReasoningEffort = v
  }
  if (!Object.keys(patch).length) return sendJson(res, 400, { error: 'nothing to update' })
  try {
    writeTune(patch)
    return sendJson(res, 200, { ok: true, ...patch })
  } catch (error) {
    return sendJson(res, 500, { error: String((error && error.message) || error).slice(0, 160) })
  }
}

// ---------- 切换模型 ----------

async function setModel(ctx, req, res) {
  let body
  try {
    body = await readJson(req)
  } catch {
    return sendJson(res, 400, { error: 'bad json' })
  }
  const model = String((body && body.model) || '').trim()
  if (!CHAT_MODELS.has(model)) {
    return sendJson(res, 400, { error: 'bad model' })
  }
  try {
    writeTune({ model })
    return sendJson(res, 200, { ok: true, model })
  } catch (error) {
    return sendJson(res, 500, { error: String((error && error.message) || error).slice(0, 160) })
  }
}

// ---------- 手动编辑 / 删除记忆（notes） ----------

// body: { threadId, field, index, action: 'edit'|'delete', text }
// field 是四类之一（about_you / how_to_talk / between_us / about_me），index 是该类里的第几条
async function memEdit(ctx, req, res) {
  let body
  try {
    body = await readJson(req)
  } catch {
    return sendJson(res, 400, { error: 'bad json' })
  }
  const threadId = safeId(body && body.threadId)
  const field = String(body && body.field || '')
  const action = String(body && body.action || '')
  if (!threadId || !FIELDS.includes(field) || !['edit', 'delete'].includes(action)) {
    return sendJson(res, 400, { error: 'bad params' })
  }
  const idx = Number(body && body.index)
  if (!Number.isInteger(idx) || idx < 0) {
    return sendJson(res, 400, { error: 'bad index' })
  }
  try {
    const thread = readThread(threadId)
    if (!thread) {
      return sendJson(res, 404, { error: 'thread not found' })
    }
    const notes = cleanNotes(thread.notes)
    const list = notes[field] || []
    if (idx >= list.length) {
      return sendJson(res, 400, { error: 'index out of range' })
    }
    if (action === 'delete') {
      list.splice(idx, 1)
    } else {
      const text = String(body && body.text || '').trim()
      if (!text) return sendJson(res, 400, { error: 'empty text' })
      list[idx] = text
    }
    notes[field] = list
    // 只更新元信息（notes），不动消息段；空 incoming 即纯 meta 补丁。
    // 同时刷新 notesRev：让其它还开着旧页面的客户端知道自己的记忆版本过期了。
    const notesRev = new Date().toISOString()
    THREAD_STORE.appendMessages(THREADS_DIR, threadId, [], { notes, notesRev })
    return sendJson(res, 200, { ok: true, notes, notesRev })
  } catch (error) {
    return sendJson(res, 500, { error: String((error && error.message) || error).slice(0, 160) })
  }
}

// ---------- 手动编辑 / 删除事件卡 ----------

// body: { id, action: 'edit'|'delete', theme, content, mood, status }
async function episodeEdit(ctx, req, res) {
  let body
  try {
    body = await readJson(req)
  } catch {
    return sendJson(res, 400, { error: 'bad json' })
  }
  const id = String(body && body.id || '').trim()
  const action = String(body && body.action || '')
  if (!id || !['edit', 'delete'].includes(action)) {
    return sendJson(res, 400, { error: 'bad params' })
  }
  try {
    const mem = loadMemory()
    const eps = mem.episodes || []
    const i = eps.findIndex((e) => e && e.id === id)
    if (i < 0) {
      return sendJson(res, 404, { error: 'episode not found' })
    }
    if (action === 'delete') {
      eps.splice(i, 1)
    } else {
      const e = eps[i]
      if (body && body.theme != null) e.theme = String(body.theme).trim().slice(0, 24)
      if (body && body.content != null) e.content = String(body.content).trim().slice(0, 60)
      if (body && body.mood != null) e.mood = String(body.mood).trim().slice(0, 12)
      if (body && body.status != null) {
        e.status = ['done', 'plan', 'idea'].includes(String(body.status)) ? String(body.status) : e.status
      }
    }
    mem.episodes = eps
    writeMemory(mem)
    return sendJson(res, 200, { ok: true, episodes: eps.slice().reverse() })
  } catch (error) {
    return sendJson(res, 500, { error: String((error && error.message) || error).slice(0, 160) })
  }
}

// ---------- 按天归档 / 月印象 编辑 ----------
// 沉降层的 raw 是完整细节，但 day/month 可能因为补提时间戳而错位。
// 给用户一个可改入口：改日期标签 + 改原始文本，themes 从 raw 自动重提。
async function archiveEdit(req, res) {
  let body
  try {
    body = await readJson(req)
  } catch {
    return sendJson(res, 400, { error: 'bad json' })
  }
  const kind = String(body && body.kind || '')
  const action = String(body && body.action || '')
  if (!['weekly', 'monthly'].includes(kind) || !['edit', 'delete'].includes(action)) {
    return sendJson(res, 400, { error: 'bad params' })
  }
  const key = String(body && body.key || '').trim()
  if (!key) return sendJson(res, 400, { error: 'bad key' })
  try {
    const mem = loadMemory()
    const arr = kind === 'weekly' ? (mem.weekly || []) : (mem.monthly || [])
    const idx = arr.findIndex((x) => x && String(x[kind === 'weekly' ? 'day' : 'month']) === key)
    if (idx < 0) return sendJson(res, 404, { error: 'not found' })
    if (action === 'delete') {
      arr.splice(idx, 1)
    } else {
      const e = arr[idx]
      if (kind === 'weekly') {
        if (body && body.day != null) e.day = String(body.day).trim().slice(0, 10)
        if (body && body.raw != null) {
          e.raw = String(body.raw).slice(0, 200000)
          // 每行「主题：内容」的冒号前部分是 theme，从改后的 raw 重提
          e.themes = e.raw.split('\n').map((l) => l.split('：')[0].trim()).filter(Boolean)
        }
      } else {
        if (body && body.month != null) e.month = String(body.month).trim().slice(0, 7)
        if (body && body.raw != null) {
          e.raw = String(body.raw).slice(0, 200000)
          e.themes = e.raw.split('\n').map((l) => l.split('：')[0].trim()).filter(Boolean)
        }
      }
    }
    if (kind === 'weekly') mem.weekly = arr
    else mem.monthly = arr
    writeMemory(mem)
    return sendJson(res, 200, { ok: true })
  } catch (error) {
    return sendJson(res, 500, { error: String((error && error.message) || error).slice(0, 160) })
  }
}

// ---------- 保存 ----------

async function save(ctx, req, res) {
  let body
  try {
    body = await readJson(req)
  } catch {
    return sendJson(res, 400, { error: 'bad json' })
  }
  try {
    const thread = saveThread(body)
    // 事件卡增量压缩：只需从「上次处理的全局位置」到末尾这一小段（平时就几条新消息），
    // 不再每次拼全量 1.2 万条。只有积压很多时才按需多读一点。
    // 注意：这里传「原始消息、不过滤」，保证下标与全局 cursor 对齐；游戏心声在压缩单元内再剔除。
    const memState = loadMemory()
    const cursor = (memState.cursor && memState.cursor[thread.threadId]) || 0
    const total = (THREAD_STORE.readThreadMeta(THREADS_DIR, thread.threadId)?.count) || 0
    const backlog = Math.max(0, total - cursor)
    const need = Math.min(total || 0, Math.max(EPISODE_BATCH + EPISODE_WINDOW, backlog + EPISODE_WINDOW))
    const rawRecent = THREAD_STORE.readRecentMessages(THREADS_DIR, thread.threadId, Math.max(need, 0))
    const baseIndex = Math.max(0, (total || rawRecent.length) - rawRecent.length)
    maybeGenerateEpisodes(ctx, thread.threadId, rawRecent, baseIndex)
    return sendJson(res, 200, { ok: true, threadId: thread.threadId, updatedAt: thread.updatedAt, notes: thread.notes, notesRev: thread.notesRev })
  } catch (error) {
    return sendJson(res, 500, { error: String((error && error.message) || error).slice(0, 200) })
  }
}

// ---------- 聊天 ----------

// 重生成提示：把被否掉的几版喂给模型，让它「知道被重选过」而不是凭空重演。
// 关键：不是让它道歉、解释、或复盘自己的回答（那样很出戏），
// 只让它悄悄收紧一点：少追问、别重复刚才的毛病、更贴着对方最后那句话。
function rejectedHint(rejected) {
  if (!Array.isArray(rejected) || !rejected.length) return ''
  const lines = rejected.map((s, i) => `${i + 1}. ${s}`).join('\n')
  return `\n\n【对方把你上一版退回来了，让你重新说一次】\n上一版是：\n${lines}\n\n` +
    `这次别只是换个说法交差，也别一味变短变保守——对方退回来说明那一版没说到点子上。\n` +
    `请重新看一眼对方最后那句话里真正值得回应的东西：\n` +
    `· 如果上一版只是在附和、打趣、或者绕开了重点，这次就说点更实的。\n` +
    `· 如果上一版抛了个不痛不痒的问题，这次可以不给问题，给一个真正有分量的判断。\n` +
    `· 去找对方那句话里还没被接住的那一层——他真正在意的，或者话里藏着的意思。\n` +
    `· 别重复上一版用过的说法和比喻，也别提「刚才那版」「我重新说」，像第一次开口一样自然。\n` +
    `目标是这一版比上一版更值得听，不是更安全。`
}

// 流式清洗隐藏标记 [[face:..]] / [[gesture:..]]：把标记从发给前端的气泡流里剥掉，
// 同时把出现过的代码记下来。做法是「扣住可能构成标记的尾巴」，等后续字符到达再决定吐不吐，
// 这样标记被拆在多个 chunk 里也不会漏给用户；回复结尾调用 finish() 把残余冲刷出去。
function directiveCleaner() {
  const RE = /\[\[\s*(face|gesture)\s*[:：]\s*([a-zA-Z_]+)\s*\]\]/gi
  let buf = ''
  const found = { face: '', gesture: '' }
  const drain = (final) => {
    let out = ''
    for (;;) {
      RE.lastIndex = 0
      const m = RE.exec(buf)
      if (!m) break
      out += buf.slice(0, m.index)
      const kind = m[1].toLowerCase()
      const name = m[2].toLowerCase()
      if (kind === 'face' && name) found.face = name
      if (kind === 'gesture' && name) found.gesture = name
      buf = buf.slice(m.index + m[0].length)
    }
    if (!final) {
      // 尾部若残留「未闭合的 [ 或 [[...」先扣住，等后续字符；其余正常吐出。
      const mm = buf.match(/\[\[?[^\]]*$/)
      if (mm) {
        out += buf.slice(0, mm.index)
        buf = buf.slice(mm.index)
      } else {
        out += buf
        buf = ''
      }
    } else {
      out += buf
      buf = ''
    }
    return out
  }
  return {
    push(text) { buf += String(text || ''); return drain(false) },
    finish() { return drain(true) },
    found,
  }
}

// ---------- 看屏 / 截屏：两个显式指令 ----------
//
// 默认她看不见屏幕，也不该看见。只有对方亲口说「看屏」，她读一次文字；
// 说「截屏」，才真的拍一张图。方向永远是对方发起的——
// 这样「她在看」永远有来源，不用她自己去猜该不该抬，也不会像在偷看。
//
// 两条路成本差一个量级：
//   看屏：读原文件 / 本地 OCR，0 token，约 0.4~1.1 秒，产出文字
//   截屏：一张缩过的图，约 700 token，约 0.5 秒，产出画面
const SCREEN_SHOT_RE = /截屏|截图|截个屏|截张图|拍个屏|拍张屏/
const SCREEN_LOOK_RE = /看屏|看看屏幕|看一下屏幕|看下屏幕|看你屏幕|看我的屏幕|看眼屏幕/

export function screenIntent(text) {
  const t = String(text || '')
  if (SCREEN_SHOT_RE.test(t)) return 'shot'
  if (SCREEN_LOOK_RE.test(t)) return 'look'
  return ''
}

// 看屏：文字优先。前台是编辑器就直接读原文件，否则本地 OCR。全程零 token。
export async function lookNow({ maxChars = 1800 } = {}) {
  const p = await peek({ maxChars })
  roomJournal({ kind: 'cmd-look', src: p.src, chars: p.chars, ms: p.ms })
  return { ok: true, text: p.text, src: p.src, thin: p.thin, chars: p.chars, ms: p.ms }
}

// 截屏：真的拍一张，缩到 1400 长边转 jpg，作为图片附件交给主模型——
// 她本来就会看图，不需要再叫一次视觉模型来描述给她听（那是多花一份钱）。
export async function shotNow() {
  markLooking('截屏')
  const s = await screenshot({ tag: 'cmd' })
  if (!s.ok) return { ok: false, err: '截屏失败', ms: s.ms }
  const small = await shrink(s.file, { maxSide: 1400, quality: 85 })
  let buf
  try { buf = readFileSync(small.file) } catch { return { ok: false, err: '读图失败', ms: s.ms } }
  const mime = /\.jpe?g$/i.test(small.file) ? 'image/jpeg' : 'image/png'
  const kb = Math.round(small.size / 1024)
  roomJournal({ kind: 'cmd-shot', kb, ms: s.ms + small.ms })
  return { ok: true, dataUrl: `data:${mime};base64,` + buf.toString('base64'), kb, ms: s.ms + small.ms }
}

async function chat(ctx, req, res) {
  let body
  try {
    body = await readJson(req)
  } catch {
    return sendJson(res, 400, { error: 'bad json' })
  }
  const cfg = tune()
  // 身体联动开关：默认关。打开且小小白地址可用时，才启一个实例（按 bodyUrl 缓存）。
  // 以本次请求带的 bodySync 为准（前端每次都会带），tune.json 作为兜底，
  // 这样即使 /tune 写盘偶发失败，开关仍然按用户当前选择生效。
  const wantBody = (body && typeof body.bodySync === 'boolean') ? body.bodySync : cfg.bodySync
  const bodySync = wantBody ? bodySyncFor(cfg) : null
  const memory = cleanNotes(body && body.notes)
  const game = body && body.game ? body.game : null
  const memo = body && body.memo ? body.memo : null
  // 前端开了自动朗读才预热语音：流式吐字的同时把 edge-tts 生成跑起来，
  // 等前端来取 /tts 时多半已经生成好，只剩下载，手机流量下省掉生成等待。
  const wantTts = !!(body && body.tts)
  // 重生成：用户把刚才那几版被否掉的回复发上来。让她知道自己被重选过，
  // 于是新的尝试更收、更审视，而不是装作什么都没发生重演一遍。
  const rejected = (Array.isArray(body && body.rejected) ? body.rejected : [])
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .slice(-3)
    .map((s) => s.slice(0, 600))
  // 微信式引用：从最后一条用户消息的 meta.quote 提取被引用的原文
  // 注意：引用可能是单独一条消息，附话是下一条，所以要找最近一条带 meta.quote 的 user 消息
  const quotedMsg = [...normMessages(body && body.messages)].reverse().find((m) => m.role === 'user' && m.meta && typeof m.meta.quote === 'string')
  const quoteText = quotedMsg && quotedMsg.meta && typeof quotedMsg.meta.quote === 'string'
    ? quotedMsg.meta.quote.slice(0, 2000)
    : ''
  const drawingImage = typeof body && body.drawingImage === 'string' && body.drawingImage.startsWith('data:image/') ? body.drawingImage : ''
  const full = normMessages(body && body.messages)
  // 分层上下文：近景按「轮」对齐（最近 windowUserTurns 轮原文）+ 更早「对方说的话」速览。
  // 以服务端存档为准，前端只发最近几十条只当补充/去重。
  const ctxBuild = buildChatContext(full, cfg)
  const history = ctxBuild.history
  const reelText = ctxBuild.reel
  const olderPool = ctxBuild.olderPool
  const imageList = Array.isArray(body && body.images)
    ? body.images
    : (body && typeof body.image === 'string' ? [body.image] : [])
  const validImages = imageList.filter((u) => typeof u === 'string' && u.startsWith('data:image/')).slice(0, 9)
  const imgHashes = validImages.map((u) => saveImage(u)).filter(Boolean)

  // 主动回忆 + 原文回溯
  const mem = loadMemory()
  const lastUser = [...full].reverse().find((m) => m.role === 'user')
  // 本轮开始的时刻：用来区分「这一轮刚翻到的旧事」和「前几轮翻到、这轮仍该记得的」
  const turnStart = Date.now()

  // 显式指令：看屏 / 截屏。她看屏幕的唯一入口就在这里——
  // 没说过就什么都不做，连一张缩略图都不拍。
  // 真正执行的时机在 openSse 之后（见下面 execScreen），这样客户端能先收到一条
  // thinking，不会盯着「正在输入」等一秒还没动静。
  //
  // 例外：对方这条已经带了图片，说「截图」多半是在说那张图，不是让她去拍自己的屏。
  // 总开关在 tune().screenCmd（默认关）。关着的时候连解析都不做。
  const rawCmd = (cfg.screenCmd && lastUser) ? screenIntent(lastUser.content) : ''
  const screenCmd = (rawCmd === 'shot' && validImages.length) ? '' : rawCmd
  let screenBlock = ''
  let screenShotUrl = ''

  // 开关关着时，对方说「看屏」「截屏」，她真的看不见——必须让她知道，
  // 否则她会顺着话头编一句「瞄了一眼，光标还停在输入框里」。实测过，她真编。
  if (!cfg.screenCmd && lastUser) {
    const asked = screenIntent(lastUser.content)
    if (asked) {
      screenBlock = `\n\n【提醒】看屏幕的能力现在是关着的，你此刻看不见他的屏幕。\n` +
        `他这句话是在要那个能力（${asked === 'shot' ? '截屏' : '看屏'}）。\n` +
        `别装作看了，别猜屏幕上有什么，也别描述画面——老实说你现在看不到就行，一句话，别道歉别解释。`
    }
  }

  // 让对方刚甩来的文档，以「摘要 + 相关片段」形式进来，而不是全文
  let docText = ''
  let docRefs = []
  let shelf = null
  let shelfMemory = ''
  try {
    docRefs = recentDocRefs(ctxBuild.history)
    // 前端本次显式附带的文件（发送时才带上，保证这一轮一定看得到）
    for (const d of (Array.isArray(body && body.docs) ? body.docs : [])) {
      if (d && d.docId && !docRefs.some((r) => r.docId === d.docId)) docRefs.push(d)
    }
    if (docRefs.length) docText = buildDocBlock(docRefs, lastUser ? lastUser.content : '')
    // 书不在桌上时，也能记得「一起读过什么」：按当前话题捞 1~3 条阅读卡，很小。
    if (SHELF_ENABLED && lastUser) shelfMemory = shelfMemoryBlock(lastUser.content)
    // 书桌上正在读的书：注入「当前阅读单元」原文 + 该单元以前的读书笔记
    shelf = SHELF_ENABLED ? activeShelfUnit() : null
    const shelfRef = SHELF_ENABLED
      ? [...(ctxBuild.history || [])].reverse().find((m) => m && m.meta && m.meta.shelfRef)
      : null
    // 关键：书在桌上≠每轮都要读。只有「对方这次点了引用这段」或「发言在说这本书」
    // 才注入正文和图；否则只给阅读卡（很小），闲聊不受影响。
    const wantsReading = !!shelfRef || (!!lastUser && isShelfReadIntent(lastUser.content, shelf && shelf.book))
    if (!shelf && shelfRef) {
      const sid = shelfRef.meta.shelfRef.bookId
      const book = loadBookFresh(sid)
      if (book) {
        const unit = SHELF_STORE.currentUnit(book, DOCS_DIR, EXPLORE_DOCS_DIR)
        if (unit) shelf = { book, unit }
      }
    }
    if (shelf && wantsReading) {
      const b = shelf.book, u = shelf.unit
      const cardLines = (b.cards || []).slice(-8).map((c) => `· 第${Number(c.pageStart) + 1}-${Number(c.pageEnd) + 1}页：${c.theme}${c.content ? '——' + c.content : ''}`).join('\n')
      const noteLines = (b.notes || []).slice(-8).map((n) => `· 第${Number(n.pageStart || n.unit0 || 0) + 1}页：${String(n.text).slice(0, 120)}`).join('\n')
      docText = (docText ? docText + '\n\n' : '') +
        `【书桌上正在精读《${b.name}》：第 ${u.unit.pageStart + 1}-${u.unit.pageEnd + 1} 页，共 ${u.total} 段】\n` +
        `（这一单元就是对方想跟你一起读的这段；里面有 ${u.images.length} 张图，图会作为附件一起给你。读完你只挑真正有感觉的说，不要逐段复述。没读到的页不要猜。）\n` +
        (cardLines ? `【你之前读这本书留下的阅读卡】\n${cardLines}\n` : '') +
        (noteLines ? `【对方给你的批注】\n${noteLines}\n` : '') +
        `【本单元正文】\n${u.text.slice(0, 3000)}`
    } else if (shelf && shelf.book) {
      // 闲聊轮：只告诉她「桌上还放着这本书、读到哪」，不塞正文和图。
      const b = shelf.book
      const u = shelf.unit
      docText = (docText ? docText + '\n\n' : '') +
        `【书桌上放着《${b.name}》，读到第 ${u.unit.pageStart + 1}-${u.unit.pageEnd + 1} 页】\n` +
        `（对方这轮不是要读它，别主动提里面的内容、别念图；对方想读时会说。）`
    }
  } catch {}
  const recall = lastUser ? dedupNegativeRecall(recallEpisodes(lastUser.content, mem)) : []
  const recallStr = lastUser ? recallBlock(recall, mem.summary) : ''
  // 何时才去翻全文：对方明确在让我回忆，或者事件卡命中了但内容明显残缺。
  // 其余情况一律不搜，避免每句话都去翻旧账。
  let backStr = ''
  let backSticky = null
  if (lastUser) {
    // 1) 取「全量存档」作为检索池（前端只发最近几十条，翻旧账必须用全量）
    const stored = loadCurrent()
    const storedMsgs = stored && Array.isArray(stored.messages)
      ? stored.messages.filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      : []
    const searchPool = storedMsgs.length > full.length ? storedMsgs : full
    const poolWithCurrent = searchPool.concat([lastUser]) // 让 backtrack 的「排除最后一条」成立
    // 验证/检索一律用「全量」池（olderHay 只覆盖最近800条，会漏掉更早的真事，比如早期的三花猫）
    const fullHay = searchPool.map((m) => String((m && m.content) || '')).join('\n') + '\n' + String(lastUser.content || '')
    const prevUserText = ([...full].reverse().filter((m) => m && m.role === 'user' && m !== lastUser)[0] || {}).content || ''

    // 2) 显式回忆指令（「回忆X」「你还记得Y吗」）：正则抽词→验证，验不中让模型理解式选词
    const explicit = recallIntent(lastUser.content)
    let terms = explicit.length ? (sanitizeTerms(explicit, fullHay) || smartRecallTerms(lastUser.content, prevUserText, searchPool)) : []
    // 有显式回忆信号、但正则抽的词搜不到（正则常把「最开始养的那只三花猫」抽成整串）时，
    // 才让小模型理解式选词 —— 只在「像在回忆」的轮次调用，普通闲聊不付这 1 秒。
    if (explicit.length && !terms.length) {
      try {
        const picked = await pickRecallTermsLLM(ctx, renderRoundSnippet(history, 8))
        terms = sanitizeTerms(picked, fullHay)
      } catch {}
    }
    // 事件卡命中却没说清（内容很短/带未说明字样），说明记忆残缺，值得回原文补齐
    const thinRecall = recall.some((e) => {
      const b = String((e && e.content) || '')
      return b.length < 24 || NEGATIVE_MEMORY_RE.test(b)
    })

    // 3) 隐式回指：不是明确指令，但话里在接旧话头（刚刚/上次/之前/第二个…）——理解整轮再选词
    let autoTerms = []
    if (!terms.length && !thinRecall && shouldAutoRecall(lastUser.content)) {
      try {
        const picked = await pickRecallTermsLLM(ctx, renderRoundSnippet(history, 8))
        autoTerms = sanitizeTerms(picked, fullHay)
      } catch {}
      if (!autoTerms.length) autoTerms = smartRecallTerms(lastUser.content, prevUserText, searchPool)
    }

    const searchTerms = terms.length ? terms : autoTerms
    if (searchTerms.length || thinRecall) {
      const finalTerms = searchTerms.length ? searchTerms : bestSubstringTerms(lastUser.content, fullHay, 3)
      backStr = backtrackBlock(poolWithCurrent, lastUser.content, {
        terms: finalTerms,
        hits: 2,
        window: 1,
        header: (!terms.length && autoTerms.length)
          ? '【对方像是在接之前的旧话头，你顺着自己记得的旧事翻到了这几句——看看能不能接上他说的那件事】'
          : undefined,
      })
      if (backStr) { try { backSticky = stickyFromBacksearch(poolWithCurrent, finalTerms) } catch {} }
    }
  }
  // 归纳层：把搜到的碎片读成一段连贯记忆。对方明确在回忆时才做，且按主题词缓存。
  let digestText = ''
  const recallTerms = lastUser ? recallIntent(lastUser.content) : []
  // 只有对方明确在「回忆某件事」时才整理；普通闲聊即使事件卡误命中也不触发。
  // 否则发张照片、聊句天气都会被当成旧事去整理，既烧额度又污染缓存。
  // 注：智能回指(autoTerms)命中的轮次，backStr 已经是「相关原文」，不再额外生成归纳摘要，
  // 避免再被无关卡片串味；原文本身就够她接话。
  if (lastUser && recallTerms.length && backStr) {
    const key = digestKey(lastUser.content, recallTerms)
    const digests = loadDigest()
    if (digests[key]) {
      digestText = String(digests[key])
    } else {
      // 缓存没有就不阻塞主聊天：先用原始碎片正常接话，整理放到后台异步做，
      // 下一次再聊同一主题时缓存就绪，她就能准确说出来了。避免「一回忆就卡住等好久」。
      const recallSnapshot = recall.slice()
      const backSnapshot = backStr
      ;(async () => {
        const text = await digestRecall(ctx, lastUser.content, recallSnapshot, backSnapshot)
        if (!text) return
        const cur = loadDigest()
        cur[key] = text
        const entries = Object.entries(cur)
        const trimmed = {}
        for (const [k, v] of entries.slice(-30)) trimmed[k] = v
        writeDigest(trimmed)
      })()
    }
  }
  // 把这一轮真正翻到的旧事压成一小条，接下来几轮继续带在尾巴里（防下一轮看不到原文就翻供）
  let stickyRecallText = ''
  try {
    const stickyEntry = backSticky || (!backStr && recall.length ? stickyFromRecall(recall) : null)
    stickyRecallText = rememberRecallSticky(stickyEntry, turnStart)
  } catch {}
  const sel = selection(ctx, cfg)
  const provider = sel.provider
  let model = sel.model
  // 中继 GPT 贵通道保护：最近一次 GPT 请求走的是贵通道（约 5 倍 token）且还在窗口内 →
  // 这一轮先用 pro（小咪）顶，并把设置里的模型切到 pro，避免再被扣 50~80 积分。
  let gptFallbackNotice = ''
  if (isGptModel(model) && cfg.gptAutoFallback !== false) {
    try {
      refreshGptChannelState()
      const st = gptChannelAnomalyFresh()
      if (st) {
        model = 'deepseek-v4-pro'
        const when = new Date(st.at).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })
        gptFallbackNotice = `中继的 GPT 通道此刻按约 ${Math.round(st.ratio)} 倍 token 计费（${when} 那条花了 ${Number(st.credit || 0).toFixed(1)} 积分），这轮先由 deepseek-v4-pro 代回；等通道恢复后再切回 gpt-6.3-astra。`
        try { writeTune({ model }) } catch {}
      }
    } catch {}
  }
  // 积分看板：每条新的用户消息 = 新一轮开始，先把上一轮的花费结算进 ledger
  try { rollCreditRound(model) } catch {}
  // 低于阈值提醒：每轮顺手看一眼余额（走 45s 缓存，不额外消耗积分）
  try { checkCreditAlertSoon() } catch {}
  // 精简输入（所有模型通用，pro/flash/gpt 一样）：不是非必要的就不给模型看，或只看精简版。
  // 常驻事实只留核心、主题事实按触发词给；便签按需给；探索经历/速览缩短；旧对话压成摘要。
  // 想恢复「全部常驻」的旧行为，可在 tune.json 里设 leanInput: false。
  const leanInput = cfg.leanInput !== false
  // 旧话头提醒：对方连着几轮都只短短应一声时，轻轻提醒一句别揪着旧话题一直说。
  // 只加这一句，不压 token、不截短历史、不加别的限制。
  let stance = null
  try { stance = turnStance(history, lastUser) } catch { stance = null }
  if (cfg.stance === false) stance = null
  const stanceText = stanceBlock(stance)
  // 旧的关键词注入 + 新的 L0 词条层：常驻事实（几乎不变）放进静态 system 吃缓存；
  // 关键词 + 敏感词条（跟当前这句话有关）留在动态尾巴。
  const factsParts = lastUser
    ? factsPartsForMessage(lastUser.content, { splitTopics: leanInput })
    : { normal: '', sensitive: '', topics: '' }
  const factsStaticStr = factsParts.normal
  const factsStr = [factsBlock(leanInput ? 20 : 40), factsParts.sensitive, leanInput ? factsParts.topics : ''].filter(Boolean).join('\n\n')
  // 便签：平时只给一句提示，聊到便签/纸上的事（或她上一句刚提过）才给全文
  const MEMO_CUE_RE = /便签|纸条|那张纸|这张纸|纸上|纸上面|写在纸|写上去|留言|记在纸/
  let memoCue = true
  if (leanInput) {
    const lastAsst = [...full].reverse().find((m) => m && m.role === 'assistant')
    const probe = String((lastUser && lastUser.content) || '') + '\n' + String((lastAsst && lastAsst.content) || '')
    memoCue = MEMO_CUE_RE.test(probe)
  }

  // 微信式引用：在历史里定位被引用的句子，取该句附近少量上下文，供她自行判断需要多少
  let quoteContextText = ''
  if (quoteText) {
    // 优先去服务端全量历史里定位：前端发来的只是最近几十条，引用的原文可能早已滚出窗口，
    // 光靠 body.messages 会定位失败、退化成只有几个字，让模型理解成残缺内容。
    let all = normMessages(body && body.messages)
    const quoteTs = quotedMsg && quotedMsg.meta && Number(quotedMsg.meta.quoteTs)
    const stored = loadCurrent()
    // 全量（不截断），引用定位同样不能被 4000 条卡住
    const storedMsgs = stored && Array.isArray(stored.messages)
      ? stored.messages.filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      : []
    if (storedMsgs.length > all.length) all = storedMsgs
    const norm = (s) => String(s || '').replace(/\s+/g, '')
    const target = norm(quoteText)
    let found = false
    if (target) {
      // 先按时间戳精确找（引用的是哪条就是哪条，避免同文案在不同位置被误定位）
      const tsIndex = Number.isFinite(quoteTs) && quoteTs > 0
        ? all.findIndex((m) => Number(m && m.ts) === quoteTs)
        : -1
      const start = tsIndex >= 0 ? tsIndex : 0
      const end = tsIndex >= 0 ? tsIndex + 1 : all.length
      for (let i = start; i < end; i++) {
        const cur = norm(all[i].content)
        if (cur === target || (cur && cur.includes(target)) || (target && target.includes(cur))) {
          // 上下文扩到前后各 6 句，覆盖成语接龙这类「一轮多句」的完整来龙去脉
          const from = Math.max(0, i - 6)
          const to = Math.min(all.length, i + 7)
          quoteContextText = all.slice(from, to).map((m) => {
            const role = m.role === 'user' ? '对方' : '你'
            return `${role}：${m.content}`
          }).join('\n')
          found = true
          break
        }
      }
    }
    // 定位失败也要让模型看到被引用的原文，不能假装没这回事
    if (!found) {
      quoteContextText = '对方引用的话：' + quoteText
    }
  }

  const splitter = new Splitter(cfg.bubbleSoft, cfg.bubbleHard)
  const abort = new AbortController()
  req.on('close', () => abort.abort())

  openSse(res)
  sse(res, { type: 'info', provider, model, sent: history.length, limit: cfg.historyTurns, imgs: imgHashes })
  if (gptFallbackNotice) sse(res, { type: 'notice', text: gptFallbackNotice, model })

  // 看屏 / 截屏在这里执行：SSE 已经开了，客户端能立刻收到「她在看」的信号。
  // 代价是回复要晚 0.5~1.2 秒开始吐字，换来的是「她在看」这件事有可见的回执。
  if (screenCmd) {
    console.log(`[chat] 屏幕指令: ${screenCmd}`)
    sse(res, { type: 'thinking' })
    try {
      if (screenCmd === 'shot') {
        const s = await shotNow()
        if (s.ok) {
          screenShotUrl = s.dataUrl
          screenBlock = `\n\n【对方刚让你截了屏，图就在这条消息的附件里】\n` +
            `你现在看到的就是他此刻的屏幕（${s.kb}KB 的截图）。\n` +
            `· 先说清你确实看见了什么：他在用什么程序、屏幕上是哪类东西。\n` +
            `· 然后顺着他的话接。他要你看的通常是某个具体的东西，先找到它。\n` +
            `· 看不清、被挡住、字太小，就直说看不清，绝不许编图里没有的东西。`
        } else {
          screenBlock = `\n\n【对方让你截屏，但没截成（${s.err}）】\n老实说没截到，别猜屏幕上有什么。`
        }
      } else {
        const l = await lookNow()
        screenBlock = `\n\n【对方让你看了一眼屏幕，下面是你亲眼看到的】\n${l.text}\n` +
          `（这些就是你能看到的全部——文字，不是画面。` +
          (l.thin ? `屏幕上的字很少，多半是图片、视频或者一片空白，你可以说一句「我这边只看到很少的字」。` : '') +
          `只说你确实看到的，屏幕上没写的别编。不要整段复述回去，挑和他问的相关的一两句。）`
      }
    } catch (e) {
      screenBlock = ''
      roomJournal({ kind: 'cmd-err', cmd: screenCmd, err: String((e && e.message) || e).slice(0, 120) })
    }
  }

  let count = 0
  let tail = ''
  const roundReply = []
  // 联动身体时，主模型会在回复里塞隐藏标记；用它把标记从气泡流里剥掉并记录代码。
  const cleaner = bodySync ? directiveCleaner() : null
  // 模型偶尔会在句尾冒出一小串西里尔字母乱码（如「адий」「тәрәқ」），不是正常颜文字，
  // 是生成时跑偏的噪声（中继用量/结束都正常，不是截断）。中文聊天里用不到西里尔字母，
  // 这里在流式输出上统一剥掉，不进气泡也不进历史；都是 BMP 单码元，跨 chunk 也不会切断。
  const CYRILLIC_RE = /[\u0400-\u052F\u1C80-\u1C8F\u2DE0-\u2DFF\uA640-\uA69F\uFE2E\uFE2F]/g
  const badKaomojiFilter = {
    push(s) { return String(s || '').replace(CYRILLIC_RE, '') },
    finish() { return '' },
  }

  const merger = new BubbleMerger()
  const sendBubble = (bubble) => {
    if (!String(bubble || '').trim()) return
    sse(res, { type: 'bubble', text: bubble })
    if (wantTts) synthTts(bubble).catch(() => {})
  }
  const flushHeldBubble = () => {
    const prev = merger.take()
    if (prev != null) sendBubble(prev)
  }
  const emit = (bubble) => {
    const t = String(bubble || '').trim()
    // 句尾「盖章」气泡（称呼/口癖/单个颜文字，如「老公」「喵 (=^･ω･^=)」）：并回上一句，不单独成泡
    if (t && isTrailingOrnament(t) && merger.held != null) {
      const prev = String(merger.held).replace(/[。.!！，,、；;…~～\s]+$/g, '')
      const clean = t.replace(/[。.!！…\s]+$/g, '')
      let merged
      if (/^(?:喵+|呜+|哼+)/.test(t)) merged = prev + clean
      else if (!/[\u4e00-\u9fa5]/.test(t)) merged = prev ? prev + ' ' + clean : clean
      else merged = prev ? prev + '，' + clean : clean
      merger.held = merged
      if (roundReply.length) roundReply[roundReply.length - 1] = merged
      return
    }
    // 纯闭合引号气泡（模型把句末引号单独放一行/被省略号切开）：并回上一个气泡末尾，不单独成泡
    if (t && CLOSE_ONLY_RE.test(t) && merger.held != null) {
      merger.held = String(merger.held) + t
      if (roundReply.length) roundReply[roundReply.length - 1] = String(roundReply[roundReply.length - 1]) + t
      return
    }
    // 先把压住的上一个气泡发出去（延迟一拍，等确认下一个不是孤立闭合引号）
    const prev = merger.take()
    if (prev != null) sendBubble(prev)
    count += 1
    if (bubble) roundReply.push(bubble)
    if (count > cfg.maxBubbles) { tail += bubble; return }
    // 剥掉标记后可能留下空白气泡：别发空气泡、也别给它配语音。
    if (!t) return
    if (CLOSE_ONLY_RE.test(t)) { sendBubble(bubble); return }
    merger.held = bubble
  }

  // 心跳 + 死等保护
  // 模型可能迟迟不吐第一个字（排队、思考、网络慢），这段时间前端是完全静默的。
  // 所以由后端每 2 秒明确说一声「还在」，前端就不会把「慢」当成「卡死」。
  // 反过来，若连一个 chunk 都迟迟不来，后端主动收摊并说清楚，别让前端无限干等。
  const HEARTBEAT_MS = 2000
  // 上游长时间不吐任何 chunk 就主动收摊（之前 90s 太长，卡住时要干等一分半）。
  // 正常首字最长实测 ~21s（low 档更短），40s 留足余量；超时后由前端提示重发。
  const STALL_MS = 40000
  const MAX_BUSY_ATTEMPTS = 4
  const BUSY_BASE_MS = 1500

  let lastActivity = Date.now()
  let stalled = false
  const heartbeat = setInterval(() => {
    if (res.writableEnded) return
    if (count === 0 && Date.now() - lastActivity > STALL_MS) {
      stalled = true
      try { abort.abort() } catch {}
      return
    }
    sse(res, { type: 'thinking' })
  }, HEARTBEAT_MS)

  // 对话记录压缩：最近几轮保留原文，更早的轮次压成摘要（所有模型通用），只算一次，重试时复用
  let leanTranscript = ''
  if (leanInput) {
    try { leanTranscript = await buildGptTranscript(ctx, history) } catch { leanTranscript = '' }
  }

  try {
    let attempt = 0
    let netAttempts = 0
    let emptyAttempts = 0
    for (;;) {
      attempt += 1
      try {
        // 缓存友好拼装：system 只放静态内容；user 消息 = transcript（锚点追加）+ 动态尾巴。
        // 重试（同一个 for 循环里的第二次 attempt）内容完全一致，正好能吃到上一次的缓存。
        const transcriptText = leanTranscript || buildTranscript(history)
        const drawingNote = drawingImage
          ? '【注意】对方把画板上的涂鸦发给你看了，图在这条消息的附件里。这是一张随手画的简笔画，可能很粗糙。聊到画的内容时：\n· 先照图里真实看到的说（有几条线、几个形状、大概在什么位置）。\n· 然后用「看起来像……」的方式猜，允许说「像花」「像猫」但别下死结论。\n· 看不清或完全没认出来，就直说「我有点看不清」，绝不许编造图里根本没有的东西。'
          : ''
        const memoFullText = memoBlock(memo)
        // 便签平时只留一句提示（常驻），真聊到便签才把全文放尾巴。
        // 注意提示句要常驻不变（聊到便签时也不摘掉），否则 system 哈希变化会打断缓存。
        const memoTextSys = leanInput ? MEMO_STUB_GPT : memoFullText
        const memoTextTail = leanInput && memoCue ? memoFullText : ''
        let tripsText = ''
        try { tripsText = exploreTripsBrief(leanInput ? 3 : 6, leanInput ? 36 : 70) } catch {}
        const reelForUse = leanInput && reelText ? String(reelText).split('\n').slice(-6).join('\n') : reelText
        // 静态前缀尾部：facts/memo/探索经历（少变）→ notes（每 5 轮可能变，放最后只断自己）
        const sysText = buildStaticSystem(memory, [factsStaticStr, memoTextSys, tripsText].filter(Boolean).join('\n\n'), { model })
        const tailText = buildChatTail({
          history, recallStr, backStr, stickyRecallText, factsStr, reelText: reelForUse, docText, shelfMemory,
          screenBlock, digestText,
          gameText: gameBlock(game),
          memoText: memoTextTail,
          quoteContextText,
          rejectedHintText: rejectedHint(rejected).trim(),
          stanceText,
          directive: cleaner ? buildDirectiveFragment().trim() : '',
          drawingNote,
        })
        const promptTextAll = transcriptText + '\n\n' + tailText
        if (process.env.PROMPT_STATS) {
          console.log(`[chat] prompt chars system=${sysText.length} transcript=${transcriptText.length} tail=${tailText.length}`)
        }
        // 调试留档：除了长度/哈希，把这次真正发给模型的完整文本存到
        // data/_prompt_debug_full.jsonl（只留最近 6 条），方便事后逐字核对「到底输入了什么」。
        const imgMeta = []
        for (const u of validImages) imgMeta.push({ kind: 'user', chars: String(u).length })
        if (screenShotUrl) imgMeta.push({ kind: 'screen', chars: String(screenShotUrl).length })
        if (drawingImage) imgMeta.push({ kind: 'drawing', chars: String(drawingImage).length })
        if (docRefs.length) imgMeta.push({ kind: 'doc', count: docRefs.length })
        if (shelf && wantsReading && shelf.unit && Array.isArray(shelf.unit.images)) imgMeta.push({ kind: 'shelf', count: shelf.unit.images.length })
        const imgChars = imgMeta.reduce((s, x) => s + (x.chars || 0), 0)
        if (cfg.debugPrompt) {
          try {
            const hh = (s) => createHash('sha1').update(String(s)).digest('hex').slice(0, 10)
            const tNow = new Date().toISOString()
            appendFileSync(new URL('./data/_prompt_debug.log', import.meta.url), JSON.stringify({
              t: tNow, model,
              sys: sysText.length, tr: transcriptText.length, tail: tailText.length,
              memo: memoTextSys.length, memoFull: memoTextTail.length, factsStatic: factsStaticStr.length, factsDyn: factsStr.length,
              recall: recallStr.length, back: backStr.length, sticky: stickyRecallText.length,
              reel: (reelForUse || '').length, doc: (docText || '').length, shelf: (shelfMemory || '').length,
              quote: quoteContextText.length, history: history.length,
              stance: stance ? (stance.staleTopic ? 'stale/c' + stance.carriedTurns : 'ok') : 'off',
              imgs: imgMeta.length, imgChars,
              sysHash: hh(sysText), trHash: hh(transcriptText), tailHash: hh(tailText),
            }) + '\n')
            const fullUrl = new URL('./data/_prompt_debug_full.jsonl', import.meta.url)
            appendFileSync(fullUrl, JSON.stringify({
              t: tNow, model,
              sysHash: hh(sysText), trHash: hh(transcriptText), tailHash: hh(tailText),
              images: imgMeta,
              system: sysText,
              transcript: transcriptText,
              tail: tailText,
            }) + '\n')
            const all = readFileSync(fullUrl, 'utf8').trim().split('\n')
            if (all.length > 6) writeFileSync(fullUrl, all.slice(-6).join('\n') + '\n')
          } catch {}
        }
        const userContent = [{ type: 'text', text: promptTextAll }]
        for (const u of validImages) userContent.push({ type: 'image_url', image_url: { url: u } })
        if (screenShotUrl) userContent.push({ type: 'image_url', image_url: { url: screenShotUrl } })
        if (drawingImage) userContent.push({ type: 'image_url', image_url: { url: drawingImage } })
        // 文档里的插图（前 2 张）：她本身会看图，文字里对应「〔图 N〕」占位
        if (docRefs.length) {
          for (const u of collectDocImages(docRefs, 2)) userContent.push({ type: 'image_url', image_url: { url: u } })
        }
        // 书桌当前单元自带的图（最多 6 张）
        if (shelf && wantsReading && shelf.unit && Array.isArray(shelf.unit.images)) {
          for (const u of shelf.unit.images.slice(0, 6)) userContent.push({ type: 'image_url', image_url: { url: u } })
        }
        const chatMessages = [{ role: 'user', content: userContent }]
        const options = {
          provider,
          model,
          system: sysText,
          messages: chatMessages,
          temperature: cfg.temperature,
          maxTokens: cfg.maxTokens,
          reasoningEffort: reasoningEffortFor(model, cfg),
          // 让 standalone 的转发层在 system 与这条 user 之间插入固定的 user/assistant 锚点，
          // 满足中转站节点粘性对标准多轮结构的要求（见 companion-standalone/server.js）
          cacheAnchor: true,
          signal: abort.signal,
        }
        // 被 max_tokens 截断（finish=length）时自动接着要，不让她只发半截。
        // 最多续 2 次；总字数给一个弹性上限，避免异常情况下无限要。
        let rawAll = ''
        let continueCount = 0
        for (;;) {
          let finishKind = ''
          for await (const chunk of ctx.llm.stream(options)) {
            lastActivity = Date.now()
            if (isText(chunk)) {
              const clean = badKaomojiFilter.push(chunk.text)
              if (clean) {
                rawAll += clean
                const piece = cleaner ? cleaner.push(clean) : clean
                if (piece) for (const b of splitter.push(piece)) emit(b)
              }
            } else if (chunk && chunk.type === 'finish' && chunk.reason) {
              if (chunk.reason.kind === 'error') {
                sse(res, { type: 'error', message: friendlyError((chunk.reason.failure && chunk.reason.failure.message) || '模型出错了') })
              } else {
                finishKind = String(chunk.reason.kind || '')
              }
            }
          }
          if (finishKind === 'length' && continueCount < 2 && rawAll.length < 2400) {
            continueCount += 1
            console.log(`[chat] 被长度上限截断，自动续写 ${continueCount}/2（已输出 ${rawAll.length} 字）`)
            chatMessages.push({ role: 'assistant', content: rawAll })
            chatMessages.push({
              role: 'user',
              content: [{ type: 'text', text: '（你刚才那段话说到一半被长度截断了。请紧接着最后那句继续往下说，不要重复已经说过的内容，不要重新开头，不要加任何前缀说明。）' }],
            })
            sse(res, { type: 'thinking' })
            continue
          }
          break
        }
        { const restBad = badKaomojiFilter.finish(); if (restBad) { rawAll += restBad; const piece = cleaner ? cleaner.push(restBad) : restBad; if (piece) for (const b of splitter.push(piece)) emit(b) } }
        if (cleaner) { const rest = cleaner.finish(); if (rest) for (const b of splitter.push(rest)) emit(b) }
        for (const b of splitter.flush()) emit(b)
        flushHeldBubble()
        if (tail) {
          roundReply.push(tail)
          sse(res, { type: 'bubble', text: tail })
          if (wantTts) synthTts(tail).catch(() => {})
        }
        // 官方接口偶发返回「finish=stop 但 content 为空」的空回复（实测约一半概率）。
        // 这时下面没有气泡可发，前端只会收到 thinking 和 done，表现成「正在输入消失后什么都没发生」。
        // 所以空回复当异常处理，走重试；重试也空才报错，绝不让它静默结束。
        if (count === 0) throw new Error('empty-completion')
        break
      } catch (error) {
        const msg = String((error && error.message) || error)
        // 并发被占满 / 网络抖动 / 空回复：还没出过气泡时都原地重试，别把原始报错撒给用户。
        const isEmpty = msg === 'empty-completion'
        const retryable = count === 0 && (isBusyError(msg) || isNetworkGlitch(msg) || isEmpty)
        if (!stalled && retryable && (isBusyError(msg) ? attempt < MAX_BUSY_ATTEMPTS : isEmpty ? emptyAttempts < 2 : netAttempts < 3)) {
          if (isBusyError(msg)) {
            const waitMs = BUSY_BASE_MS * attempt
            sse(res, { type: 'wait', ms: waitMs, text: '她那边有点挤，我排一下队…' })
            await sleep(waitMs)
          } else if (isEmpty) {
            // 空回复既不是网络问题也不是额度问题，重问一次通常就有内容，不打扰用户
            emptyAttempts += 1
            console.log(`[chat] 空回复，重试 ${emptyAttempts}/2`)
            await sleep(600 * emptyAttempts)
          } else {
            netAttempts += 1
            const waitMs = 1500 * netAttempts
            await sleep(waitMs)
          }
          lastActivity = Date.now()
          continue
        }
        throw error
      }
    }
  } catch (error) {
    try { flushHeldBubble() } catch {}
    const isQuota = !!(error && error.quota)
    if (stalled) {
      sse(res, { type: 'error', message: '这次等太久没等到回复，你再说一句，我重新接。' })
    } else {
      sse(res, { type: 'error', message: friendlyError((error && error.message) || error), quota: isQuota })
    }
  } finally {
    clearInterval(heartbeat)
    // 书桌精读：不论回复是否成功到达这里，都尝试沉淀一条阅读卡（异步，不拖慢请求）。
    // 放在 finally 里，避免「重试/空回复」把卡片分支跳过。
    if (count > 0 && shelf && wantsReading && shelf.book && shelf.unit) {
      try {
        const b = loadBookFresh(shelf.book.id)
        const unitInfo = shelf.unit.unit || shelf.unit
        const already = b && (b.cards || []).some((c) => Number(c.unit) === Number(unitInfo && unitInfo.i))
        if (!already) {
          const excerpt = String(shelf.unit.text || '').slice(0, 1600)
          // 用她自己这一轮说的话作为卡片的真正内容；原文只做核对。
          const replyBook = { ...shelf.book, replyText: roundReply.join('\n') }
          makeReadingCard(ctx, replyBook, unitInfo, excerpt).then((card) => {
            if (!card) return
            SHELF_STORE.addReadingCard(SHELF_DIR, shelf.book.id, card)
            pushReadingCardToMemory(shelf.book, unitInfo, card)
          }).catch(() => {})
        }
      } catch {}
    }
    // 身体联动：这一轮真的说成了，且开关打开时，驱动当前选中的身体。全程异步、失败静默，绝不拖慢聊天。
    // 小小白：固定手势/表情做完回待机；持续动作（走/坐/躺/滑）保持不动，直到用户让它改变。
    // Warudo（VMC）：目前只驱动表情（动作/走位等后续接 Warudo 自身触发系统）。
    if (bodySync && count > 0) {
      try {
        const replyText = roundReply.join('')
        const userText = lastUser ? lastUser.content : ''
        const modelFace = cleaner && cleaner.found.face
        const faceOk = modelFace && EXPRESSIONS.includes(String(modelFace).toLowerCase())
        const faceApply = (name) => bodySync.apply(name).catch(() => {})
        // 表情这一路：模型给了合法表情就用，否则用关键词分类兜底；之后到点回待机。
        const driveFace = (delay) => {
          const p = faceOk ? faceApply(modelFace) : bodySync.decideAndApply({ reply: replyText, user: userText })
          return Promise.resolve(p).then((r) => {
            try { console.log(`[body][warudo] face=${(r && r.expression) || modelFace || '?'} via=${faceOk ? 'model' : 'classify'} reply=${replyText.slice(0, 30).replace(/\s+/g, ' ')}`) } catch {}
            return bodySync.scheduleFaceIdle(delay)
          }).catch(() => {})
        }
        if (bodySync.kind === 'warudo') {
          // Warudo 最小版：只做表情。
          driveFace()
        } else {
          const stopAsk = standFromText(userText)
          const explicitMode = modeFromText(userText)            // 走/坐/躺/滑 这类持续动作
          const explicitGesture = gestureFromText(userText)      // 挥手/抱抱/鞠躬 这类一次性动作
          const modelGesture = cleaner && cleaner.found.gesture
          const gestureOk = modelGesture && GESTURES.some((g) => g[0] === String(modelGesture).toLowerCase())
          if (explicitMode) {
            bodySync.setMode(explicitMode).catch(() => {})
            driveFace()
          } else if (stopAsk) {
            bodySync.setMode(MODES.stand).catch(() => {})
            driveFace()
          } else if (explicitGesture) {
            bodySync.gesture(explicitGesture).catch(() => {})
            driveFace(20000)
          } else if (gestureOk) {
            bodySync.gesture(modelGesture).catch(() => {})
            driveFace(20000)
          } else {
            driveFace()
          }
        }
      } catch {}
    }
    // GPT 单条花费提醒：只记账、只提醒，不切模型、不改设置（阈值 tune.gptCostWarnCredit，默认 20 积分）。
    try {
      if (isGptModel(model)) maybeGptCostNotice(turnStart, res)
    } catch {}
    sse(res, { type: 'done' })
    if (!res.writableEnded) res.end()
  }
}

// ---------- 下棋：让小喵（语言模型）本人落子，而不是规则引擎 ----------
// 设计要点：
//  1. 决策来自小喵这个人格（复用聊天同一套 prompt + 记忆），而不是冷冰冰的 minimax。
//  2. 输出严格约束成坐标，后端做合法性校验；模型抽风时用「第一个空位」兜底，保证棋局不卡死。
//  3. 兜底只是防死机，平时都是她自己在想；返回里带 fallback 标记，前端可选展示。

// board 是一维长度 9 的数组，值只能是 'user'（对方/用户）、'assistant'（小喵/我）或 ''（空）。
// 坐标约定：x=行、y=列，左上角是 (0,0)，右下角是 (2,2)。
function boardToText(board) {
  const rows = []
  for (let r = 0; r < 3; r++) {
    const cells = []
    for (let c = 0; c < 3; c++) {
      const v = board[r * 3 + c]
      cells.push(v === 'user' ? '对方' : v === 'assistant' ? '我' : '·')
    }
    rows.push(`第${r}行（列 0~2）：${cells.join(' ')}`)
  }
  return rows.join('\n')
}

// 找井字棋里的「关键格」：自己两连可直接赢，对方两连必须堵。
// 返回 { index, kind }，kind 是 'win'（赢）或 'block'（堵），没有则 null。
function criticalCell(board) {
  const LINES = [
    [0, 1, 2], [3, 4, 5], [6, 7, 8],
    [0, 3, 6], [1, 4, 7], [2, 5, 8],
    [0, 4, 8], [2, 4, 6],
  ]
  let block = null
  for (const [a, b, c] of LINES) {
    const cells = [board[a], board[b], board[c]]
    const mine = cells.filter((x) => x === 'assistant').length
    const theirs = cells.filter((x) => x === 'user').length
    const emptyIdx = cells.indexOf('')
    if (emptyIdx < 0) continue
    if (mine === 2) return { index: [a, b, c][emptyIdx], kind: 'win' }
    if (theirs === 2 && !block) block = { index: [a, b, c][emptyIdx], kind: 'block' }
  }
  return block
}

// ---------- 五子棋 ----------
// 在 idx 落 player 后，是否在横/竖/两条对角线上连成至少 5 子。
function gomokuWinsAt(board, size, idx, player) {
  const row = Math.floor(idx / size)
  const col = idx % size
  const dirs = [[0, 1], [1, 0], [1, 1], [1, -1]]
  for (const [dr, dc] of dirs) {
    let count = 1
    for (let step = -1; step <= 1; step += 2) {
      let r = row + dr * step
      let c = col + dc * step
      while (r >= 0 && r < size && c >= 0 && c < size && board[r * size + c] === player) {
        count++
        r += dr * step
        c += dc * step
      }
    }
    if (count >= 5) return true
  }
  return false
}

// 返回 player 落子后能直接连成五的所有空位 index（赢点）。
function gomokuWinMoves(board, size, player) {
  const out = []
  for (let i = 0; i < size * size; i++) {
    if (board[i] !== '') continue
    if (gomokuWinsAt(board, size, i, player)) out.push(i)
  }
  return out
}

// 单条线的价值：count=连子数，openEnds=两端开放空位数。
function gomokuLineScore(count, openEnds) {
  if (count >= 5) return 1000000
  if (count === 4) return openEnds >= 2 ? 100000 : (openEnds === 1 ? 10000 : 0)
  if (count === 3) return openEnds >= 2 ? 10000 : (openEnds === 1 ? 1000 : 0)
  if (count === 2) return openEnds >= 2 ? 1000 : (openEnds === 1 ? 100 : 0)
  if (count === 1) return openEnds >= 2 ? 100 : (openEnds === 1 ? 10 : 0)
  return 0
}

// 在 (row,col) 放 player 后，评估该点四个方向的攻防价值。
function gomokuPointScore(board, size, row, col, player) {
  const dirs = [[0, 1], [1, 0], [1, 1], [1, -1]]
  let total = 0
  for (const [dr, dc] of dirs) {
    let count = 1
    let openEnds = 0
    for (const sign of [1, -1]) {
      let r = row + dr * sign
      let c = col + dc * sign
      while (r >= 0 && r < size && c >= 0 && c < size && board[r * size + c] === player) {
        count++
        r += dr * sign
        c += dc * sign
      }
      if (r >= 0 && r < size && c >= 0 && c < size && board[r * size + c] === '') openEnds++
    }
    total += gomokuLineScore(count, openEnds)
  }
  return total
}

// 规则引擎选点：保证「分得清黑白、该堵会堵、该赢会赢」。
// 没有强威胁时保留一点随性（在分数接近的候选里随机），符合小喵人设，而不是不败电脑。
function gomokuBestMove(board, size) {
  let best = []
  let bestScore = -1
  for (let i = 0; i < size * size; i++) {
    if (board[i] !== '') continue
    const row = Math.floor(i / size)
    const col = i % size
    const attack = gomokuPointScore(board, size, row, col, 'assistant')
    const defend = gomokuPointScore(board, size, row, col, 'user')
    const score = Math.max(attack, defend * 0.95)
    if (score > bestScore) {
      bestScore = score
      best = [i]
    } else if (score === bestScore) {
      best.push(i)
    }
  }
  if (!best.length) return -1
  // 有强威胁（自己四连可赢 / 对方四连必堵）时严格走最优
  if (bestScore >= 10000) return best[0]
  // 否则在分数 >= 最高分 0.75 的候选里随机，保留随性
  const pool = best.filter((i) => {
    const row = Math.floor(i / size), col = i % size
    const attack = gomokuPointScore(board, size, row, col, 'assistant')
    const defend = gomokuPointScore(board, size, row, col, 'user')
    return Math.max(attack, defend * 0.95) >= bestScore * 0.75
  })
  return pool[Math.floor(Math.random() * pool.length)]
}

// 五子棋棋盘文字摘要：不列 225 个格子，只列双方已有的子（按坐标）。
function gomokuBoardSummary(board, size) {
  const mine = []
  const theirs = []
  for (let i = 0; i < size * size; i++) {
    const v = board[i]
    if (v === 'assistant') mine.push(`(${Math.floor(i / size)},${i % size})`)
    else if (v === 'user') theirs.push(`(${Math.floor(i / size)},${i % size})`)
  }
  const cap = 80
  const m = mine.slice(0, cap).join('、') || '（暂无）'
  const t = theirs.slice(0, cap).join('、') || '（暂无）'
  return `我的子（白）共 ${mine.length} 枚：${m}\n对方的子（黑）共 ${theirs.length} 枚：${t}`
}

// 聊天时把当前棋局作为背景注入给小喵，让她边下边聊、知道棋盘发生了什么。
function gameBlock(game) {
  if (game && game.kind === 'gomoku') {
    const b = Array.isArray(game.board) ? game.board : []
    const size = Number(game.size) || 15
    if (b.length !== size * size) return ''
    // 空棋盘不算「正在下棋」，不注入，避免她凭空催人下棋
    if (!b.some((x) => x)) return ''
    const over = !!game.over
    const winner = game.winner === 'user' ? '对方' : game.winner === 'assistant' ? '我' : game.winner === 'draw' ? '平局' : ''
    if (over) {
      return `【你和对方刚下完一局五子棋，已经结束】结果：${winner}。棋面摘要（「我」=白、「对方」=黑）：\n${gomokuBoardSummary(b, size)}\n\n对方如果跟你复盘、问这局怎么下的，就照这个摘要如实说；记不清哪一步先后就说记不清，绝不许自己编一套棋路或结果。`
    }
    const turn = game.turn === 'user' ? '对方' : '我'
    return `【你和对方正在下五子棋】棋盘 ${size}×${size}，行列都从 0 到 ${size - 1}。对方执黑、你执白。棋面摘要（「我」=白、「对方」=黑）：\n${gomokuBoardSummary(b, size)}\n现在轮到：${turn}。聊的时候自然带上棋局就行，别生硬汇报全部坐标、别念规则。`
  }
  if (!game || game.kind !== 'tictactoe') return ''
  const b = Array.isArray(game.board) ? game.board : []
  if (b.length !== 9) return ''
  if (!b.some((x) => x)) return ''
  const over = !!game.over
  const winner = game.winner === 'user' ? '对方' : game.winner === 'assistant' ? '我' : game.winner === 'draw' ? '平局' : ''
  if (over) {
      return `【你和对方刚下完一局井字棋，已经结束】结果：${winner}。最终棋盘如下（「对方」=对方、「我」=你自己、「·」=空位）：\n${boardToText(b)}\n\n对方如果跟你复盘、问这局怎么下的，就照这个最终棋盘如实说；记不清哪一步先后就说记不清，绝不许自己编一套棋路或结果。`
  }
  const turn = game.turn === 'user' ? '对方' : '我'
  return `【你和对方正在下井字棋】棋盘如下（「对方」=对方、「我」=你自己、「·」=空位）：\n${boardToText(b)}\n现在轮到：${turn}。聊的时候自然带上棋局就行，别生硬汇报棋盘、别念规则。`
}

// 聊天时把当前便签内容注入给小喵，让她能「看到」纸上写了什么。
function memoBlock(memo) {
  if (!memo || typeof memo.content !== 'string') return ''
  const text = memo.content.trim().slice(0, 12000)
  if (!text) {
    return `【你和对方有一张空白的便签纸，还没写任何字】对方刚开了一张新纸。\n\n如果聊到这张纸，你可以自然地讨论；往纸上写字由系统单独处理，你不需要在聊天里输出任何特殊标记。`
  }
  // 用作者记录还原「这张纸是怎么写出来的」
  const authors = (memo.events && Array.isArray(memo.events)) ? memo.events.slice(-30) : []
  let history = ''
  if (authors.length) {
    const lines = authors.map((a) => {
      const who = a.author === 'assistant' ? '你自己（我）' : '对方'
      const piece = String(a.text || a.content || '').trim().slice(0, 300)
      return piece ? `${who}写了：${piece}` : ''
    })
    history = lines.filter(Boolean).join('\n')
  } else {
    history = `（这张纸的完整内容是：）\n${text}`
  }
  return `【你和对方有一张正在写的便签纸】下面是这张纸的来龙去脉（谁写了什么）：\n${history}\n\n你现在看到的纸上内容是：\n${text}\n\n【你要记住】\n· 上面标了「你自己（我）写的」是你之前写过的，「对方写的」是对方写的，别记反。\n· 不要复述、重复或抄写对方已经写的内容，那会让对方觉得你在敷衍。\n· 聊到这张纸时，要像知道它的前因后果一样，而不是第一次看见。\n\n【关于往纸上写】现在往纸上写是由系统单独处理的（对方会点按钮触发），你在聊天里只需要讨论纸上的内容，不需要自己用任何标记去写纸。`
}

async function gameMove(ctx, req, res) {
  let body
  try {
    body = await readJson(req)
  } catch {
    return sendJson(res, 400, { error: 'bad json' })
  }
  const kind = body && body.kind === 'gomoku' ? 'gomoku' : 'tictactoe'
  if (kind === 'gomoku') return gomokuMove(ctx, req, res, body)
  return tictactoeMove(ctx, req, res, body)
}

async function tictactoeMove(ctx, req, res, body) {
  const board = Array.isArray(body && body.board) ? body.board : []
  if (board.length !== 9) return sendJson(res, 400, { error: 'bad board' })

  const empty = []
  for (let i = 0; i < 9; i++) {
    const v = board[i]
    if (v !== 'user' && v !== 'assistant') empty.push(i)
  }
  if (!empty.length) return sendJson(res, 200, { move: null, gameOver: true })

  const cfg = tune()
  const memory = cleanNotes(body && body.notes)
  const history = normMessages(body && body.messages).slice(-cfg.historyTurns)
  const { provider, model } = gameVoiceSelection(cfg)

  const critical = criticalCell(board)
  const criticalHint = critical
    ? critical.kind === 'win'
      ? `\n\n【关键一步】你现在已经有两个棋子在一条线上，只差一格就能连成三子赢下这局。那格是第 ${Math.floor(critical.index / 3)} 行第 ${critical.index % 3} 列（坐标 x=${Math.floor(critical.index / 3)}, y=${critical.index % 3}）。请你下在这里，并用自己的话说一句「要赢了」之类的话。`
      : `\n\n【关键一步】对方已经有两个棋子在一条线上，第三格还空着，你必须下在那个空位堵住，否则对方下一步就赢了。那格是第 ${Math.floor(critical.index / 3)} 行第 ${critical.index % 3} 列（坐标 x=${Math.floor(critical.index / 3)}, y=${critical.index % 3}）。请你下在这里，并用自己的话说一句在堵对方。`
    : ''

  const system = promptText().replace('{memory}', memoryBlock(memory)) +
    `\n\n你现在正跟朋友下井字棋。棋盘是 3×3，行和列都从 0 到 2，左上角是 (0,0)、右下角是 (2,2)。你的棋子记作「我」，对方的记作「对方」。\n\n下面是当前棋盘（「·」是空位）：\n${boardToText(board)}\n\n【下棋要先想再下】\n· 如果对方已经有任意一条线上两连、且第三格还空着，你必须优先下在那个空格堵住对方。\n· 如果你自己已经两连、且第三格空着，优先下在那里赢下这局。\n· 以上两种情况都没有，就下得自然随意一点，不用追求每一步都最优，可以像朋友一样随手落子，偶尔让一让。\n\n【回复格式】只输出一个 JSON 对象，不要任何额外文字或代码块：\n{"say":"用你自己的口吻说一句正在想的话","x":行,"y":列}\n其中 say 是 8~20 个字的心里话，说说你这一步在想什么；x、y 是落子坐标。${criticalHint}`

  const recent = history.slice(-12).map((m) => {
    const role = m.role === 'user' ? '对方' : '你'
    return `${role}：${m.content}`
  }).join('\n')

  const userContent = [{ type: 'text', text: `最近聊天：\n${recent}\n\n现在轮到你落子。` }]
  // 井字棋不发棋盘截图：9 个格子的 board 和 boardToText 文字棋盘已经足够。
  // 带图片会让官方接口每步解析图像，慢且易超时（中转站会忽略图片，反而正常）。

  const abort = new AbortController()
  req.on('close', () => abort.abort())

  const fallbackMove = (index) => ({
    x: Math.floor(index / 3),
    y: index % 3,
    index,
  })

  try {
    let text = ''
    for await (const chunk of ctx.llm.stream({
      provider,
      model,
      system,
      messages: [{ role: 'user', content: userContent }],
      temperature: 0.3,
      maxTokens: 160,
      reasoningEffort: 'low',
      signal: abort.signal,
    })) {
      if (isText(chunk)) text += chunk.text
    }
    let move = null
    let say = ''
    try {
      const obj = parseJson(text)
      const x = Number(obj.x)
      const y = Number(obj.y)
      if (Number.isInteger(x) && Number.isInteger(y) && x >= 0 && x <= 2 && y >= 0 && y <= 2) {
        const i = x * 3 + y
        if (empty.includes(i)) move = fallbackMove(i)
      }
      if (typeof obj.say === 'string') say = obj.say.trim().slice(0, 60)
    } catch {}
    if (!move) {
      move = fallbackMove(empty[0])
    }
    return sendJson(res, 200, { move, say, fallback: false })
  } catch {
    return sendJson(res, 200, { move: fallbackMove(empty[0]), fallback: true })
  }
}

// 五子棋落子：截图 + 关键威胁提示 + 心声。
async function gomokuMove(ctx, req, res, body) {
  const size = Number(body && body.size) || 15
  if (size < 5 || size > 19) return sendJson(res, 400, { error: 'bad size' })
  const board = Array.isArray(body && body.board) ? body.board : []
  if (board.length !== size * size) return sendJson(res, 400, { error: 'bad board' })

  const empty = []
  for (let i = 0; i < size * size; i++) {
    const v = board[i]
    if (v !== 'user' && v !== 'assistant') empty.push(i)
  }
  if (!empty.length) return sendJson(res, 200, { move: null, gameOver: true })

  const cfg = tune()
  const memory = cleanNotes(body && body.notes)
  const history = normMessages(body && body.messages).slice(-cfg.historyTurns)
  const { provider, model } = gameVoiceSelection(cfg)

  // 落子位置由规则引擎决定：保证分得清黑白、该堵会堵、该赢会赢。
  // 小喵只负责「心声」，不负责「算棋」，避免 LLM 在 15×15 上迷失。
  const engineIndex = gomokuBestMove(board, size)
  if (engineIndex < 0) return sendJson(res, 200, { move: null, gameOver: true })

  // 用规则结果来构造提示，让小喵知道这步是赢/堵/普通，说符合情境的话。
  const winMoves = gomokuWinMoves(board, size, 'assistant')
  const blockMoves = gomokuWinMoves(board, size, 'user')
  let situationHint = ''
  if (winMoves.includes(engineIndex)) {
    situationHint = `\n\n【这一步】你刚落下的一子已经连成五子赢了这局。请用你的口吻说一句赢了之后的话。`
  } else if (blockMoves.includes(engineIndex)) {
    situationHint = `\n\n【这一步】你刚刚堵住了对方马上要连成五子的位置。请用你的口吻说一句在堵对方的话。`
  } else {
    situationHint = `\n\n【这一步】这是一步普通的落子。请用你的口吻自然地说一句你在想什么。`
  }

  const system = promptText().replace('{memory}', memoryBlock(memory)) +
    `\n\n你现在正跟朋友下五子棋。棋盘 ${size}×${size}，对方执黑、你执白。你这一步的落子位置已经由规则确定，不需要你计算。\n\n当前棋面摘要（坐标都是「行,列」）：\n${gomokuBoardSummary(board, size)}\n\n你这一步落在：坐标 x=${Math.floor(engineIndex / size)}, y=${engineIndex % size}。\n\n【你的任务只有一件事】用你自己的口吻说一句正在想的话（8~20 个字），配合这一步落子。\n\n只输出一个 JSON 对象，不要任何额外文字或代码块：\n{"say":"你的心里话","x":${Math.floor(engineIndex / size)},"y":${engineIndex % size}}\n其中 x、y 必须原样写上面给的这个坐标，不要自己改。${situationHint}`

  const recent = history.slice(-12).map((m) => {
    const role = m.role === 'user' ? '对方' : '你'
    return `${role}：${m.content}`
  }).join('\n')
  const userContent = [{ type: 'text', text: `最近聊天：\n${recent}\n\n现在轮到你落子。` }]
  // 五子棋不传棋盘截图：board 数组 + gomokuBoardSummary 文字摘要已足够。
  // 带图片会让官方接口每步解析图像，慢且易超时；中转站会忽略图片，所以那边反而正常。
  const abort = new AbortController()
  req.on('close', () => abort.abort())
  const fallbackMove = (index) => ({ x: Math.floor(index / size), y: index % size, index })
  const engineMove = fallbackMove(engineIndex)

  try {
    let text = ''
    for await (const chunk of ctx.llm.stream({
      provider,
      model,
      system,
      messages: [{ role: 'user', content: userContent }],
      temperature: 0.3,
      maxTokens: 200,
      reasoningEffort: 'low',
      signal: abort.signal,
    })) {
      if (isText(chunk)) text += chunk.text
    }
    let say = ''
    try {
      const obj = parseJson(text)
      if (typeof obj.say === 'string') say = obj.say.trim().slice(0, 60)
    } catch {}
    return sendJson(res, 200, { move: engineMove, say, fallback: false })
  } catch {
    return sendJson(res, 200, { move: engineMove, say: '', fallback: true })
  }
}

// 游戏出结果时，让小喵知道结果并用自己的口吻说一句收尾话。
// winner：'user'（对方/用户赢）、'assistant'（我赢）、'draw'（平局）。
async function gameOver(ctx, req, res) {
  let body
  try {
    body = await readJson(req)
  } catch {
    return sendJson(res, 400, { error: 'bad json' })
  }
  const kind = body && body.kind === 'gomoku' ? 'gomoku' : 'tictactoe'
  const board = Array.isArray(body && body.board) ? body.board : []
  const size = kind === 'gomoku' ? (Number(body && body.size) || 15) : 3
  if (board.length !== size * size) return sendJson(res, 400, { error: 'bad board' })
  const winner = ['user', 'assistant', 'draw'].includes(body && body.winner) ? body.winner : 'draw'

  const cfg = tune()
  const memory = cleanNotes(body && body.notes)
  const history = normMessages(body && body.messages).slice(-cfg.historyTurns)
  const { provider, model } = gameVoiceSelection(cfg)

  const resultText = winner === 'user'
    ? '对方赢了，你输了'
    : winner === 'assistant'
      ? '你赢了，对方输了'
      : '平局'

  const boardDesc = kind === 'gomoku'
    ? gomokuBoardSummary(board, size)
    : boardToText(board)
  const gameName = kind === 'gomoku' ? '五子棋' : '井字棋'

  const system = promptText().replace('{memory}', memoryBlock(memory)) +
    `\n\n你和对方刚刚下完了一局${gameName}。结果是：${resultText}。\n\n【你现在只能说这一局棋的收尾话】\n· 必须围绕「这局棋结束了、结果是${resultText}」来说。\n· 赢了别太得意，输了别嘴硬，平局别硬夸。\n· 禁止接之前聊天的内容，禁止谈棋局以外的事，禁止自由发挥、禁止比喻人生、禁止说无关的话。\n· 一句话，8~20 个字。只输出这一句，不要引号、不要前缀。`

  const recent = history.slice(-12).map((m) => {
    const role = m.role === 'user' ? '对方' : '你'
    return `${role}：${m.content}`
  }).join('\n')

  const abort = new AbortController()
  req.on('close', () => abort.abort())

  try {
    let text = ''
    for await (const chunk of ctx.llm.stream({
      provider,
      model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: `最近聊天：\n${recent}\n\n请说一句收尾的话。` }] }],
      temperature: 0.5,
      maxTokens: 80,
      reasoningEffort: 'low',
      signal: abort.signal,
    })) {
      if (isText(chunk)) text += chunk.text
    }
    const say = text.replace(/["'「」]/g, '').trim().slice(0, 80)
    return sendJson(res, 200, { say })
  } catch {
    return sendJson(res, 200, { say: '' })
  }
}

async function notes(ctx, req, res) {
  let body
  try {
    body = await readJson(req)
  } catch {
    return sendJson(res, 400, { error: 'bad json' })
  }
  const threadId = body && body.threadId ? safeId(body.threadId) : ''
  const th = threadId ? readThread(threadId) : null
  // 服务端线程里的 notes 才是权威旧记忆（客户端传来的 notes 可能是旧的或被改坏的）；
  // 旧客户端没带 threadId 时才回退到请求体。
  const memory = cleanNotes(th && th.notes ? th.notes : (body && body.notes))
  const history = normRealMessages(body && body.messages).slice(-20)

  if (history.length < 2) return sendJson(res, 200, { notes: memory, updated: false })

  const { provider, model } = extractSelection(tune())
  const tLines = history.map((m) => {
    const role = m.role === 'user' ? '对方' : '你'
    const ts = formatTs(m.ts)
    return ts ? `[${ts}] ${role}：${m.content}` : `${role}：${m.content}`
  })
  const transcript = `现在是 ${formatNow()}。\n${tLines.join('\n')}`
  // 把最近的事件卡也喂给 notes 提取，帮它把具体名字（游戏名/人名等）提进事实层
  const mem = loadMemory()
  const epLines = (mem.episodes || []).slice(-12)
    .map((e) => `${e.theme}（${(e.keywords || []).join('、')}）`)
    .join('\n')
  const abort = new AbortController()
  req.on('close', () => abort.abort())

  try {
    let text = ''
    for await (const chunk of ctx.llm.stream({
      provider,
      model,
      system: notesText(),
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: `旧记忆：\n${JSON.stringify(memory)}\n\n最近的事件卡（从中提取具体名字、游戏名、人名）：\n${epLines}\n\n最近的对话：\n${transcript}` },
          ],
        },
      ],
      temperature: 0.3,
      maxTokens: 800,
      reasoningEffort: 'low',
      signal: abort.signal,
    })) {
      if (isText(chunk)) text += chunk.text
    }
    // 模型偶尔会吐一份全空的 JSON。那不是「她失忆了」，是这次没提取出来——
    // 当成更新会把记忆整份清掉，所以空结果一律当作「这轮没更新」。
    const next = cleanNotes(parseJson(text))
    const anyItem = FIELDS.some((f) => (next[f] || []).length)
    if (!anyItem) return sendJson(res, 200, { notes: memory, updated: false, reason: 'empty' })
    // 自动提取只做「保守新增」：旧记忆全部保留、不删；候选条目必须在最近 user 消息里有依据；
    // 每类满了不再加。模型整份返回只当候选，不再直接覆盖。
    const merged = mergeAutoNotes(memory, next, history)
    if (!merged.added.length) {
      return sendJson(res, 200, { notes: memory, updated: false, reason: 'no-new-grounded', rejected: merged.rejected })
    }
    // 满 8 条时挤出来的旧条目进归档（episodes.json 的 notesArchive）：
    // 不再常驻 system，但 recallEpisodes 会按关键词把它们召回。
    if (merged.archived && merged.archived.length) {
      try {
        const m2 = loadMemory()
        const arch = Array.isArray(m2.notesArchive) ? m2.notesArchive.slice() : []
        const nowIso = new Date().toISOString()
        for (const a of merged.archived) {
          if (!a || !a.text) continue
          const i = arch.findIndex((x) => x && x.text === a.text)
          if (i >= 0) arch.splice(i, 1)
          arch.push({ field: a.field, text: a.text, archivedAt: nowIso })
        }
        m2.notesArchive = arch.slice(-200)
        writeMemory(m2)
      } catch {}
    }
    return sendJson(res, 200, { notes: merged.notes, updated: true, added: merged.added, archived: merged.archived })
  } catch (error) {
    return sendJson(res, 200, {
      notes: memory,
      updated: false,
      error: String((error && error.message) || error).slice(0, 160),
    })
  }
}
