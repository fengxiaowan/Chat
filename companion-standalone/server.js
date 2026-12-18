// 独立版：不依赖 DSH，直接跑 companion 插件逻辑，模型调用走 OpenAI 兼容中转。
//
// 原理：插件只依赖三个 DSH 服务（webServer.register / llm.stream / agentDefaultModel），
// 这里用一个很小的"模拟环境"实现它们，然后把插件的 apply() 原样跑起来。
import http from 'node:http'
import https from 'node:https'
import { execSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, existsSync, appendFileSync, statSync, openSync, readSync, closeSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { gzipSync, brotliCompressSync } from 'node:zlib'
import { voiceKeyDown, voiceKeyTap, voiceKeyUp, voiceKeyMode, voiceKeyShutdown } from './voice-key.js'

const CONFIG_PATH = fileURLToPath(new URL('./config.json', import.meta.url))
const LOCAL_CONFIG_PATH = fileURLToPath(new URL('./config.local.json', import.meta.url))
const config = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))
// 敏感配置（密钥）放在被 gitignore 的 config.local.json，公开配置留 config.json
const localConfig = existsSync(LOCAL_CONFIG_PATH)
  ? JSON.parse(readFileSync(LOCAL_CONFIG_PATH, 'utf8'))
  : {}

// 测试/隔离实例：数据目录必须在加载插件之前确定（插件顶层就会解析 DATA_URL）。
// 优先级：环境变量 COMPANION_DATA_DIR > config.dataDir > 默认 ./companion-plugin/data/
const DATA_DIR_OVERRIDE = process.env.COMPANION_DATA_DIR || config.dataDir || localConfig.dataDir || ''
if (DATA_DIR_OVERRIDE) process.env.COMPANION_DATA_DIR = DATA_DIR_OVERRIDE
const { apply: applyPlugin, goAuthToken, checkAuth } = await import('../companion-plugin/index.js')

const BASE_URL = String(config.baseUrl || '').replace(/\/+$/, '')
const API_KEY = String(localConfig.apiKey || config.apiKey || '')
const CHAT_MODEL = config.chatModel || 'deepseek-v4-pro'
const EXTRACT_MODEL = config.extractModel || 'deepseek-v4-flash'
const PORT = Number(process.env.COMPANION_PORT || config.port || 8788)
const LOG_PATH = fileURLToPath(new URL('./server.log', import.meta.url))
// Cloudflare 快速隧道的地址写在这个日志里。每次重启隧道都会换一个新域名，
// 所以 /go 入口每次都要读“最新一条”，不能缓存成写死的地址。
const TUNNEL_LOG = process.env.COMPANION_TUNNEL_LOG ||
  fileURLToPath(new URL('../companion-tunnel/cf.out.log', import.meta.url))
// 出错留痕：以前进程是 wscript 静默拉起的，报错全丢，出问题只能猜。
function logLine(tag, text) {
  try { appendFileSync(LOG_PATH, `[${new Date().toISOString()}] ${tag} ${String(text).slice(0, 400).replace(/\s+/g, ' ')}\n`) } catch {}
}

// 把插件的 DSH 模型名映射到当前通道的模型名（模型名跟着 config 走，不再用 /v4/ 反推服务商）
function mapModel(model) {
  const m = String(model || '')
  if (/flash/i.test(m)) return EXTRACT_MODEL
  if (/pro/i.test(m)) return CHAT_MODEL
  return m || CHAT_MODEL
}

// 判断是否是「额度耗尽/余额不足」类错误（日卡到期、积分用完）。
// 防御式识别：既看 HTTP 状态码，也看 body 里的关键词，兜住 relay 的各种返回。
function isQuotaError(status, text) {
  const s = Number(status || 0)
  const body = String(text || '').toLowerCase()
  if (s === 402 || s === 403 || s === 429) {
    // 402/403/429 也可能是限流，需要结合 body 判断；但若无 body 信息，402 直接视为额度问题
    if (s === 402) return true
    if (/insufficient|balance|quota|credit|expired|exhausted|充值|余额|额度|积分|到期|用完|不足/i.test(body)) return true
    return false
  }
  return /insufficient.*(balance|credit|quota)|balance.*(insufficient|not enough)|quota.*(exceed|limit|exhaust)|credit.*(exhaust|deplet|insufficient)|额度.*(用|不|耗尽)|余额.*(不足|用)|积分.*(用|不)|到期|expired|充值/i.test(body)
}

// ---------- 模拟 llm.stream ----------

let lastProTr = ''
let lastProSys = ''

async function* relayStream(options) {
  const msgs = []
  if (options && options.system) msgs.push({ role: 'system', content: options.system })
  // 中转站（天明/老黄渠道）的节点粘性要求标准多轮结构：system 后面必须有一组固定不变的
  // user + assistant 锚点，再跟本轮变化的 user。否则「system + 单条 user（整段记录+尾巴）」
  // 这种拼法粘不住缓存节点——尾巴改一个字就 0 命中（2026-12-17 实测，加锚点后改尾巴命中 768/952）。
  // 锚点内容永远固定，不能带时间/随机数，否则同样打断前缀。
  // 锚点只给带 cacheAnchor 的聊天请求用；其余调用（探索/记忆提取/便签续写/标题/回忆…）
  // 没有锚点，但 messages 必须照发——之前把 push 写进了 cacheAnchor 分支里，
  // 导致这些请求只发了 system、user 消息全丢（探索看不到方向、便签续写变模板话）。
  if (options && options.messages && options.messages.length) {
    if (options.cacheAnchor) {
      msgs.push({ role: 'user', content: '（以上是系统设定。下面是之前的聊天记录，请接着聊。）' })
      msgs.push({ role: 'assistant', content: '好的。' })
    }
    msgs.push(...options.messages)
  }
  const body = {
    model: mapModel(options && options.model),
    messages: msgs,
    temperature: options && options.temperature != null ? options.temperature : 1,
    max_tokens: options && options.maxTokens != null ? options.maxTokens : 600,
    stream: true,
  }
  // 把推理档位真正发给上游。之前这里漏了，tune.json 里的 high、探索里的 medium 全被丢弃，
  // 模型一直按默认档跑——这也是「探索时不够聪明/说话干巴」的一个隐藏原因。
  if (options && options.reasoningEffort) {
    body.reasoning_effort = options.reasoningEffort
  }

  let res
  try {
    res = await fetch(`${BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${API_KEY}`,
      },
      body: JSON.stringify(body),
      signal: options && options.signal,
    })
  } catch (error) {
    logLine('relay-fail', (error && error.message) || error)
    throw error
  }

  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '')
    logLine('relay-status', `${res.status} ${text}`)
    const quotaHit = isQuotaError(res.status, text)
    const err = new Error(`relay ${res.status}: ${text.slice(0, 300)}`)
    if (quotaHit) err.quota = true
    throw err
  }

  let sawText = false
  let finishReason = null
  // 缓存排查用：记录请求前缀的指纹 + 中转返回的 usage（命中/未命中 token 与积分）。
  // user 文本 = transcript + '\n\n' + 动态尾巴，按「\n\n现在是 」切开，只对 transcript 取指纹；
  // 再和上一轮 pro 请求的 transcript 比公共前缀，看「前缀到底变没变、断在哪」。
  let sysHash = ''
  let usrHash = ''
  let usrLen = 0
  let trHash = ''
  let trLen = 0
  let cacheNote = ''
  try {
    const sys = body.messages.find((m) => m && m.role === 'system')
    // 取最后一条 user：前面可能有固定的 user/assistant 锚点，真正的内容在最后
    const usr = body.messages.findLast((m) => m && m.role === 'user')
    const h = (s) => createHash('sha1').update(String(s)).digest('hex').slice(0, 10)
    if (sys) sysHash = h(sys.content)
    if (usr) {
      const txt = Array.isArray(usr.content)
        ? (usr.content.find((c) => c && c.type === 'text') || {}).text || ''
        : String(usr.content || '')
      usrLen = txt.length
      usrHash = h(txt.slice(0, 4000))
      const cut = txt.lastIndexOf('\n\n现在是 ')
      const tr = cut > 0 ? txt.slice(0, cut) : txt
      trLen = tr.length
      trHash = h(tr)
      if (/pro/i.test(String(body.model)) && trLen > 200) {
        if (lastProTr && lastProSys === sysHash) {
          const a = lastProTr, b = tr
          let c = 0
          const n = Math.min(a.length, b.length)
          while (c < n && a.charCodeAt(c) === b.charCodeAt(c)) c++
          cacheNote = ` common=${c} prevTrLen=${a.length} diffNew=${JSON.stringify(b.slice(c, c + 50))} diffPrev=${JSON.stringify(a.slice(c, c + 50))}`
        }
        lastProTr = tr
        lastProSys = sysHash
      }
    }
  } catch {}

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  let loggedUsage = false
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '').trim()
      buf = buf.slice(idx + 1)
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (!data || data === '[DONE]') {
        if (data === '[DONE]') {
          if (!sawText) logLine('relay-empty', `model=${body.model} finish=${finishReason}`)
          if (finishReason === 'length') logLine('relay-truncated', `model=${body.model} finish=length`)
          // 把真实结束原因交给上层：index.js 据此判断「被长度上限截断」并自动续写
          yield { type: 'finish', reason: { kind: finishReason === 'length' ? 'length' : 'stop' } }
          return
        }
        continue
      }
      let json
      try { json = JSON.parse(data) } catch { continue }
      if (json.usage && !loggedUsage) {
        loggedUsage = true
        const u = json.usage || {}
        // 新中继有两条上游：一条按标准字段返回 prompt_cache_hit_tokens；
        // 另一条把命中数放在 prompt_tokens_details.cached_tokens / cache_hit_tokens，标准字段恒为 0。
        // 这里统一取真实值，避免把「上游不支持/没命中」和「字段没填」混在一起。
        const cached = u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens
        const hit = Number(u.prompt_cache_hit_tokens || 0) || Number(u.cache_hit_tokens || 0) || Number(cached || 0)
        const miss = Number(u.prompt_cache_miss_tokens || 0) || Number(u.cache_miss_tokens || 0) || Math.max(0, Number(u.prompt_tokens || 0) - hit)
        logLine('usage', `model=${body.model} prompt=${u.prompt_tokens} hit=${hit} miss=${miss} credit=${u.credit} sys=${sysHash} tr=${trHash} trLen=${trLen} usrLen=${usrLen}${cacheNote}`)
      }
      const choice = json.choices && json.choices[0]
      const delta = choice && choice.delta
      if (choice && choice.finish_reason) finishReason = choice.finish_reason
      if (!delta) continue
      if (typeof delta.content === 'string' && delta.content) {
        sawText = true
        yield { type: 'text-delta', text: delta.content }
      }
      const reasoning = delta.reasoning_content || delta.reasoning
      if (typeof reasoning === 'string' && reasoning) {
        yield { type: 'reasoning-delta', text: reasoning }
      }
    }
  }
  if (!sawText) logLine('relay-empty', `model=${body.model} finish=${finishReason}`)
  if (finishReason === 'length') logLine('relay-truncated', `model=${body.model} finish=length`)
  yield { type: 'finish', reason: { kind: finishReason === 'length' ? 'length' : 'stop' } }
}

// ---------- 模拟 webServer ----------

const routes = []
const webServer = {
  register(route) {
    routes.push(route)
    return () => {}
  },
}

const ctx = {
  webServer,
  llm: { stream: relayStream },
  agentDefaultModel: {
    currentSelection: () => ({ provider: 'relay', model: CHAT_MODEL }),
  },
}

applyPlugin(ctx)

// ---------- 长按输入框 → 触发微信语音输入 ----------
// 前端按住输入框超过阈值就调这里：action=down 模拟按下 Ctrl+Win，action=up 松开。
// 录音与识别全程在微信进程里完成，这里只负责发键。
// 挂在 server.js 而不是插件里，是因为它是 Windows 专属能力，
// 插件本身还要在别的平台跑。
async function voiceKeyHandler(req, res) {
  if (!checkAuth(req.headers)) {
    sendJsonLocal(res, 401, { ok: false, error: 'unauthorized' })
    return
  }
  let body = ''
  try {
    for await (const chunk of req) body += chunk
  } catch {}
  let action = ''
  try { action = String(JSON.parse(body || '{}').action || '') } catch {}
  try {
    if (action === 'down') {
      sendJsonLocal(res, 200, await voiceKeyDown())
      return
    }
    if (action === 'tap') {
      sendJsonLocal(res, 200, await voiceKeyTap())
      return
    }
    if (action === 'up') {
      sendJsonLocal(res, 200, await voiceKeyUp())
      return
    }
    sendJsonLocal(res, 200, { ok: true, mode: voiceKeyMode() })
  } catch (error) {
    // 桥挂了也要让前端知道，好把 UI 收回来，而不是一直显示"正在听"
    sendJsonLocal(res, 500, { ok: false, error: String((error && error.message) || error) })
  }
}

routes.push({ kind: 'exact', path: '/liao/voicekey', handler: voiceKeyHandler })

// ---------- 路由匹配 + HTTP 服务 ----------

// ---------- Cloudflare 隧道地址解析（供 /go 固定入口使用） ----------
// 只读日志尾部，不整文件扫描：cf.out.log 会一直追加，跑久了可能很大。
function readTail(path, maxBytes = 256 * 1024) {
  let fd = null
  try {
    const size = statSync(path).size
    const start = Math.max(0, size - maxBytes)
    const length = size - start
    if (!length) return ''
    const buf = Buffer.alloc(length)
    fd = openSync(path, 'r')
    readSync(fd, buf, 0, length, start)
    return buf.toString('utf8')
  } catch {
    return ''
  } finally {
    if (fd != null) { try { closeSync(fd) } catch {} }
  }
}

// 找日志里最后出现的 trycloudflare 地址。
// 优先用 "Requesting new quick Tunnel" 之后那行 URL，避免匹配到请求错误日志里的 dest。
// cf.out.log 会一直追加，用 size+mtime 做缓存键，避免每个请求都读尾部。
let tailCache = { key: '', url: null, createdAt: null, fileAge: null }

function latestTunnelUrl() {
  let stat = null
  try { stat = statSync(TUNNEL_LOG) } catch { return null }
  const key = `${stat.size}:${stat.mtimeMs}`
  if (tailCache.key === key) return tailCache.url ? tailCache : null

  const tail = readTail(TUNNEL_LOG)
  if (!tail) return null
  const lines = tail.split(/\r?\n/)
  let url = null
  let createdAt = null
  for (const line of lines) {
    const m = line.match(/https:\/\/([a-z0-9-]+)\.trycloudflare\.com/i)
    if (!m) continue
    // 排除 "Incoming request ended abruptly" 这种业务日志里的 dest 字段
    if (/"type"\s*:\s*"http"/.test(line) && /"dest"\s*:/.test(line)) continue
    url = 'https://' + m[1] + '.trycloudflare.com'
    const t = line.match(/"time"\s*:\s*"([^"]+)"/)
    if (t) {
      const parsed = Date.parse(t[1])
      if (Number.isFinite(parsed)) createdAt = parsed
    }
  }
  const fileAge = (Date.now() - stat.mtimeMs) / 1000
  tailCache = { key, url, createdAt, fileAge }
  return url ? tailCache : null
}

// 隧道进程的启动时间。日志里的地址可能来自上一个已死进程（异常退出后
// 没走 start.vbs、日志没归档），用创建时间就能识别这种“日志比进程老”的情况。
function tunnelProcessStartMs() {
  try {
    const out = execSync(
      'powershell -NoProfile -Command "(Get-Process cloudflared -ErrorAction SilentlyContinue | Select-Object -First 1).StartTime.ToUniversalTime().ToString(\'o\')"',
      { encoding: 'utf8', windowsHide: true, timeout: 6000 },
    ).trim()
    const t = Date.parse(out)
    return Number.isFinite(t) ? t : null
  } catch {
    return null
  }
}

function tunnelProcessRunning() {
  try {
    const out = execSync(
      'tasklist /FI "IMAGENAME eq cloudflared.exe" /NH',
      { encoding: 'utf8', windowsHide: true, timeout: 4000 },
    )
    return /cloudflared\.exe/i.test(out)
  } catch {
    return null
  }
}

// 探活：隧道域名可能刚生成还没生效，也可能进程还在但域名已废。
// 只做 HEAD/GET 根路径，2 秒内给结论，超时视为不可达。
function probeTunnel(url, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let done = false
    const finish = (v) => { if (!done) { done = true; resolve(v) } }
    try {
      const u = new URL('/liao/', url)
      const client = u.protocol === 'https:' ? https : http
      const req = client.request(
        {
          host: u.hostname,
          port: u.port || (u.protocol === 'https:' ? 443 : 80),
          path: u.pathname,
          method: 'GET',
          timeout: timeoutMs,
          headers: { 'user-agent': 'companion-go-probe' },
        },
        (r) => {
          // 401 也算“隧道通了”，因为聊天页本身要登录
          finish(r.statusCode >= 200 && r.statusCode < 500)
          r.resume()
        },
      )
      req.on('timeout', () => { req.destroy(); finish(false) })
      req.on('error', () => finish(false))
      req.end()
    } catch {
      finish(false)
    }
  })
}

// 探活结果缓存：手机每次现探公网要 2 秒，太慢。后台预热后常态是即时 302。
let probeCache = { url: '', at: 0, reachable: null }

async function resolveTunnel(forceProbe = false) {
  const found = latestTunnelUrl()
  if (!found) return { url: null, source: 'no-log', ageSeconds: null, reachable: null, processRunning: tunnelProcessRunning() }
  const ageSeconds = found.createdAt ? Math.round((Date.now() - found.createdAt) / 1000) : null
  // 日志里的地址早于当前隧道进程启动 => 说明这是上一个进程留下的旧域名，
  // 进程重启后日志还没写入新地址，此时不能拿旧地址去跳转。
  const procStart = tunnelProcessStartMs()
  if (found.createdAt && procStart && found.createdAt < procStart - 5000) {
    return {
      url: null,
      source: 'stale-log',
      ageSeconds,
      reachable: null,
      processRunning: true,
    }
  }
  const fresh = probeCache.url === found.url && (Date.now() - probeCache.at) < 25000
  let reachable = fresh ? probeCache.reachable : null
  if (!fresh || forceProbe) {
    reachable = await probeTunnel(found.url)
    probeCache = { url: found.url, at: Date.now(), reachable }
  }
  return {
    url: found.url,
    source: 'log',
    ageSeconds,
    reachable,
    processRunning: tunnelProcessRunning(),
  }
}

function sendJsonLocal(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj))
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(body.length),
  })
  res.end(body)
}

function goWaitPage(info) {
  const reason = info.source === 'stale-log'
    ? '隧道刚重启，正在申请新的公网地址'
    : !info.url
      ? '还没读到隧道地址（Cloudflare 隧道可能还没启动）'
    : info.reachable === false
      ? '隧道地址存在，但暂时连不上（可能刚重启，正在生效）'
      : '正在确认隧道'
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="3">
<title>正在连接</title></head>
<body style="font-family:-apple-system,system-ui,sans-serif;padding:40px 24px;color:#333;line-height:1.7">
<h3 style="margin:0 0 12px">正在等 Cloudflare 隧道起来</h3>
<p style="margin:0 0 8px;color:#666">${reason}</p>
<p style="margin:0 0 8px;color:#999;font-size:13px">3 秒后自动重试。</p>
<p style="margin:16px 0 0;color:#999;font-size:13px">如果一直停在这里，去电脑上确认 <code>cloudflared.exe</code> 是否在运行。</p>
</body></html>`
}

function wantsHtml(req) {
  const accept = String(req.headers['accept'] || '')
  return accept.includes('text/html')
}

async function handleTunnelGo(req, res, url) {
  const info = await resolveTunnel(url.searchParams.get('fresh') === '1')
  // 默认跳转；?json=1 方便你自己排查
  if (url.searchParams.get('json') === '1' || !wantsHtml(req)) {
    if (!info.url) return sendJsonLocal(res, 503, info)
    return sendJsonLocal(res, 200, info)
  }
  if (info.url && info.reachable !== false) {
    // 带上短时效免密令牌：新域名第一次进来就不必再输密码。
    // 插件验证后会种 Cookie 并 302 掉 token，所以它不会留在地址栏。
    let dest = info.url + '/liao/'
    try {
      const token = goAuthToken()
      if (token) dest += '?token=' + token
    } catch {}
    res.writeHead(302, { location: dest, 'cache-control': 'no-store' })
    res.end()
    return
  }
  const body = Buffer.from(goWaitPage(info))
  res.writeHead(503, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(body.length),
  })
  res.end(body)
}

function matchRoute(pathname, method) {
  // exact 优先；但 exact 是 POST handler，prefix 是 GET 资源，方法不同不能混用
  for (const r of routes) {
    if (r.kind === 'exact' && r.path === pathname && (!method || method !== 'GET')) return r
  }
  // prefix 里取最长匹配
  let best = null
  for (const r of routes) {
    if (r.kind !== 'prefix') continue
    if (method && method !== 'GET') continue
    if (pathname === r.path || pathname.startsWith(r.path)) {
      if (!best || r.path.length > best.path.length) best = r
    }
  }
  return best
}

async function sendWebResponse(res, resp) {
  const headers = {}
  resp.headers.forEach((v, k) => { headers[k] = v })

  // 文本类响应（HTML/JS/CSS/JSON）压缩后再发：手机流量下能省 60%~80% 的传输量。
  // 这是 WiFi 顺畅、流量灾难的核心差异——带宽小的时候，体积就是体验。
  const ctype = String(headers['content-type'] || '')
  const compressible = /text\/|javascript|json|svg|xml/i.test(ctype)

  if (!resp.body) { res.writeHead(resp.status || 200, headers); res.end(); return }

  // SSE / 流式响应必须原样透传，绝不能缓冲或压缩，否则整段回复要等生成完才出现
  if (/event-stream/i.test(ctype)) {
    res.writeHead(resp.status || 200, headers)
    const reader0 = resp.body.getReader()
    while (true) {
      const { done, value } = await reader0.read()
      if (done) break
      res.write(Buffer.from(value))
    }
    res.end()
    return
  }

  // 读完整 body（页面/脚本/JSON 都很小，一次读完再压缩最简单可靠）
  const reader = resp.body.getReader()
  const chunks = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(Buffer.from(value))
  }
  let body = Buffer.concat(chunks)

  const accept = String(res.req?.headers?.['accept-encoding'] || '')
  if (compressible && body.length > 512) {
    // 优先 brotli（比 gzip 再小 15%~20%）
    if (/br/.test(accept)) {
      try {
        body = brotliCompressSync(body)
        headers['content-encoding'] = 'br'
      } catch {}
    }
    if (!headers['content-encoding'] && /gzip/.test(accept)) {
      try {
        body = gzipSync(body, { level: 9 })
        headers['content-encoding'] = 'gzip'
      } catch {}
    }
    if (headers['content-encoding']) {
      delete headers['content-length']
      headers['vary'] = headers['vary'] ? headers['vary'] + ', Accept-Encoding' : 'Accept-Encoding'
    }
  }
  headers['content-length'] = String(body.length)
  res.writeHead(resp.status || 200, headers)
  res.end(body)
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/') {
      res.writeHead(302, { location: '/liao' })
      res.end()
      return
    }
    // ----- 固定入口：用 8788 跳到“当前”的 Cloudflare 隧道 -----
    if (url.pathname === '/go' || url.pathname === '/go/') {
      await handleTunnelGo(req, res, url)
      return
    }
    if (url.pathname === '/tunnel-status') {
      const info = await resolveTunnel()
      sendJsonLocal(res, 200, {
        url: info.url || '',
        source: info.source,
        ageSeconds: info.ageSeconds == null ? null : info.ageSeconds,
        reachable: info.reachable == null ? null : info.reachable,
        tunnelProcess: info.processRunning == null ? null : info.processRunning,
      })
      return
    }
    // 免鉴权的健康检查：guardian 用它判断「进程活着」，不碰带 Basic 认证的 /liao。
    // 之前 guardian 探 /liao 拿到 401 且 WWW-Authenticate 头，会触发凭据弹窗；
    // 且高负载下同步探测超时会被误判离线，导致它不断再拉新实例。
    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      res.end('ok')
      return
    }
    // 前端标题标记：当前走官方时在「小咪」后面显示「官」字
    if (url.pathname === '/liao/channel' && req.method === 'GET') {
      if (!checkAuth(req.headers)) {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="companion"', 'content-type': 'text/plain; charset=utf-8' })
        res.end('Unauthorized')
        return
      }
      sendJsonLocal(res, 200, { provider: /api\.deepseek\.com/i.test(BASE_URL) ? 'official' : 'relay' })
      return
    }
    const route = matchRoute(url.pathname, req.method)
    if (!route) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('not found')
      return
    }
    if (route.resource) {
      const request = new Request('http://127.0.0.1' + req.url, {
        method: req.method || 'GET',
        headers: req.headers,
      })
      const resp = await route.resource(request)
      await sendWebResponse(res, resp)
      return
    }
    if (route.handler) {
      // 必须 await 并把异常挡在这里：否则 handler 内部的 Promise 抛错会逃出
      // 上层的 try/catch，变成未处理的 rejection，直接把整个进程打死。
      await route.handler(req, res)
      return
    }
    res.writeHead(405)
    res.end()
  } catch (error) {
    logLine('http-500', `${req.method} ${req.url} :: ${(error && error.message) || error}`)
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
    }
    try { res.end(String((error && error.message) || error)) } catch {}
  }
})

// 最后一道网：任何漏网的异步错误都只记录，不让进程退出。
// 之前 resume 里一个 ReferenceError 就把整个聊天服务打挂了，用户体验是「Failed to fetch」。
process.on('unhandledRejection', (err) => {
  logLine('unhandledRejection', String((err && err.stack) || err).slice(0, 500))
})
process.on('uncaughtException', (err) => {
  logLine('uncaughtException', String((err && err.stack) || err).slice(0, 500))
})

// 退出前必须把 Ctrl+Win 松开：进程没了但键还按着，系统会一直以为 Win 被按住。
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => { try { voiceKeyShutdown() } catch {}; process.exit(0) })
}
process.on('exit', () => { try { voiceKeyShutdown() } catch {} })

// 端口被占用（常见：重复启动、旧实例没退）时立刻退出，绝不“装活”。
// 之前 EADDRINUSE 被下面的 uncaughtException 兜底吞掉，进程不退出但也没在监听，
// 还照样每 20 秒轮询隧道——结果堆积出上百个僵尸进程，反而拖垮真服务。
server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`[standalone] port ${PORT} already in use; exiting this instance pid=${process.pid}`)
    process.exit(0)
  }
  console.error('[standalone] server error:', err)
  process.exit(1)
})

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[standalone] http://127.0.0.1:${PORT}/liao`)
  console.log(`[standalone] relay ${BASE_URL}  chat=${CHAT_MODEL}  extract=${EXTRACT_MODEL}`)
  console.log(`[standalone] 隧道入口 http://127.0.0.1:${PORT}/go`)
})

// 后台预热隧道探活，让 /go 常态下不用等公网往返
resolveTunnel(true).catch(() => {})
setInterval(() => {
  resolveTunnel(true).catch(() => {})
}, 20000)
