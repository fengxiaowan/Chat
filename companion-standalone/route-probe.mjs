// 单发探针：用线上真实 system 文本（只替换最前面的通道盐 [#rX]）+ 很短的 user，
// 看这个 system 哈希落在「正常节点」还是「贵/无缓存节点」。
// 用法: node route-probe.mjs --salt r6 [--label r6] [--user 12]
// 结果追加到 companion-standalone/route-probe-results.jsonl
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const dir = path.dirname(fileURLToPath(import.meta.url))
const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'))
const loc = JSON.parse(fs.readFileSync(path.join(dir, 'config.local.json'), 'utf8'))
const baseUrl = String(cfg.baseUrl || '').replace(/\/$/, '')
const apiKey = loc.apiKey || (loc.providers && loc.providers.relay && loc.providers.relay.apiKey)

const args = {}
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i]
  if (a.startsWith('--')) args[a.slice(2)] = process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[++i] : '1'
}
const salt = args.salt != null ? String(args.salt) : ''
const label = args.label || ('salt:' + salt)
let userText = args.user || '请只回复一个字：好。'

// 线上最后一次真实发出的 system（含 salt 前缀），把盐替换成新的
const dbg = fs.readFileSync(path.join(dir, '../companion-plugin/data/_prompt_debug_full.jsonl'), 'utf8').trim().split('\n')
const last = JSON.parse(dbg[dbg.length - 1])
if (args.fulluser === '1') userText = String(last.transcript || '') + '\n\n' + String(last.tail || '')
if (args.append) userText += '\n' + args.append
let system = String(last.system || '')
if (!system) throw new Error('no system in debug')
system = system.replace(/^\[#[^\]]+\]\s*/, '')
if (salt) system = `[#${salt}] ` + system
const sysHash = crypto.createHash('sha1').update(system).digest('hex').slice(0, 10)

const messages = [
  { role: 'system', content: system },
  { role: 'user', content: '（以上是系统设定。下面是之前的聊天记录，请接着聊。）' },
  { role: 'assistant', content: '好的。' },
  { role: 'user', content: userText },
]
const isStream = args.stream === '1'
const model = args.model || 'gpt-6.3-astra'
const body = { model, messages, temperature: 1, max_tokens: Number(args.maxtok || 32), stream: isStream, reasoning_effort: args.effort || 'low' }

const t0 = Date.now()
let status = 0, errText = '', usage = null, text = ''
try {
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120000),
  })
  status = res.status
  if (!res.ok) errText = (await res.text()).slice(0, 300)
  else if (isStream) {
    // 像 server.js 一样读 SSE，拿 usage 和正文
    const raw = await res.text()
    for (const line of raw.split('\n')) {
      const s = line.trim()
      if (!s.startsWith('data:')) continue
      const data = s.slice(5).trim()
      if (!data || data === '[DONE]') continue
      let j
      try { j = JSON.parse(data) } catch { continue }
      if (j.usage && !usage) usage = j.usage
      const d = j.choices && j.choices[0] && j.choices[0].delta
      if (d && d.content) text += d.content
    }
  } else {
    const j = await res.json()
    usage = j.usage || null
    text = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || ''
  }
} catch (e) { errText = String((e && e.message) || e) }
const ms = Date.now() - t0
const u = usage || {}
const cached = (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0
const hit = Number(u.prompt_cache_hit_tokens || 0) || Number(u.cache_hit_tokens || 0) || Number(cached || 0)
const prompt = Number(u.prompt_tokens || 0)
const row = { t: new Date().toISOString(), label, model, salt, sysHash, sysChars: system.length, userChars: userText.length, status, prompt, hit, miss: prompt - hit, credit: u.credit != null ? Number(u.credit) : null, completion: u.completion_tokens != null ? Number(u.completion_tokens) : null, ms, text: text.slice(0, 30), err: errText || undefined }
fs.appendFileSync(path.join(dir, 'route-probe-results.jsonl'), JSON.stringify(row) + '\n')
console.log(JSON.stringify(row))