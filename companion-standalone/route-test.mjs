// 路由排查用单次请求脚本（只发一次，不重试）
// 用法: node route-test.mjs --name t1 --sys 120 --user 80 --anchor 1 --maxTokens 1500 --reasoning low
import fs from 'node:fs'
import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = path.dirname(fileURLToPath(import.meta.url))
const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'))
const loc = JSON.parse(fs.readFileSync(path.join(dir, 'config.local.json'), 'utf8'))
const baseUrl = String(cfg.baseUrl || '').replace(/\/$/, '')
const apiKey = loc.apiKey || (loc.providers && loc.providers.relay && loc.providers.relay.apiKey)
const pool = fs.readFileSync(path.join(dir, '../companion-plugin/web/prompt.md'), 'utf8')

const args = {}
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i]
  if (a.startsWith('--')) args[a.slice(2)] = process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[++i] : '1'
}
const name = args.name || 'test'
const sysChars = Number(args.sys ?? 120)
const userChars = Number(args.user ?? 80)
const anchor = args.anchor !== '0'
const maxTokens = Number(args.maxTokens ?? 1500)
const reasoning = args.reasoning || 'low'
const model = args.model || 'gpt-6.3-astra'
const stream = args.stream !== '0'
const arrayUser = args.arrayUser === '1'

const nonce = args.nonce || crypto.randomBytes(4).toString('hex')
function filler(n) {
  if (n <= 0) return ''
  let s = ''
  while (s.length < n) s += pool
  return s.slice(0, n)
}
// 非中文随机标记放在最前面，防止跨测试命中我们自己的前缀缓存
const sysHead = `[#${nonce}] `
let sysContent = sysHead + filler(Math.max(0, sysChars - sysHead.length))
let userContent = `请只回复一个字：好。\n` + filler(Math.max(0, userChars - 13))
if (args.realSys === '1') {
  const fl = fs.readFileSync(path.join(dir, '../companion-plugin/data/_prompt_debug_full.jsonl'), 'utf8').trim().split('\n')
  sysContent = JSON.parse(fl[fl.length - 1]).system
  if (args.prependNonce === '1') sysContent = sysHead + sysContent
  if (args.tweakFirst === '1') sysContent = sysContent.replace('你是一个普通人', '你是个普通人')
}
if (args.realUser === '1') {
  const fl = fs.readFileSync(path.join(dir, '../companion-plugin/data/_prompt_debug_full.jsonl'), 'utf8').trim().split('\n')
  const last = JSON.parse(fl[fl.length - 1])
  userContent = last.transcript + '\n\n' + last.tail
}
if (args.full === '1') {
  const fullLines = fs.readFileSync(path.join(dir, '../companion-plugin/data/_prompt_debug_full.jsonl'), 'utf8').trim().split('\n')
  const last = JSON.parse(fullLines[fullLines.length - 1])
  sysContent = last.system
  userContent = last.transcript + '\n\n' + last.tail
}

const messages = [{ role: 'system', content: sysContent }]
if (anchor) {
  messages.push({ role: 'user', content: '（以上是系统设定。下面是之前的聊天记录，请接着聊。）' })
  messages.push({ role: 'assistant', content: '好的。' })
}
messages.push({ role: 'user', content: arrayUser ? [{ type: 'text', text: userContent }] : userContent })

const body = { model, messages, temperature: 1, max_tokens: maxTokens, stream }
if (reasoning && reasoning !== 'none') body.reasoning_effort = reasoning

const localChars = messages.reduce((a, m) => a + (Array.isArray(m.content) ? m.content.reduce((x, c) => x + String(c.text || '').length, 0) : String(m.content).length), 0)
const t0 = Date.now()
let status = 0
let text = ''
let usage = null
let finish = null
let errText = ''
try {
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120000),
  })
  status = res.status
  if (!res.ok) {
    errText = (await res.text()).slice(0, 300)
  } else if (!stream) {
    const j = await res.json()
    usage = j.usage || null
    finish = j.choices && j.choices[0] && j.choices[0].finish_reason
    text = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || ''
  } else {
    const raw = await res.text()
    for (const line of raw.split('\n')) {
      const l = line.trim()
      if (!l.startsWith('data:')) continue
      const data = l.slice(5).trim()
      if (!data || data === '[DONE]') continue
      let j
      try { j = JSON.parse(data) } catch { continue }
      if (j.usage && !usage) usage = j.usage
      const ch = j.choices && j.choices[0]
      if (ch && ch.finish_reason) finish = ch.finish_reason
      const d = ch && ch.delta
      if (d && typeof d.content === 'string') text += d.content
    }
  }
} catch (e) {
  errText = String((e && e.message) || e)
}
const ms = Date.now() - t0
const u = usage || {}
const cached = (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0
const hit = Number(u.prompt_cache_hit_tokens || 0) || Number(u.cache_hit_tokens || 0) || Number(cached || 0)
const prompt = Number(u.prompt_tokens || 0)
const row = {
  t: new Date().toISOString(),
  name,
  model,
  sysChars: sysContent.length,
  userChars: userContent.length,
  anchor,
  maxTokens,
  reasoning,
  stream,
  arrayUser,
  status,
  prompt,
  hit,
  miss: prompt - hit,
  credit: u.credit != null ? Number(u.credit) : null,
  completion: u.completion_tokens != null ? Number(u.completion_tokens) : null,
  finish,
  localChars,
  tokPerChar: localChars ? +(prompt / localChars).toFixed(3) : null,
  ms,
  text: text.slice(0, 40),
  err: errText || undefined,
}
fs.appendFileSync(path.join(dir, 'route-test-results.jsonl'), JSON.stringify(row) + '\n')
console.log(JSON.stringify(row, null, 1))
