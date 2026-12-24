// 第二轮：同一 salt r6 连续 4 次，确认好/坏节点分流比例与焐热后是否稳定
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = path.dirname(fileURLToPath(import.meta.url))
const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'))
const loc = JSON.parse(fs.readFileSync(path.join(dir, 'config.local.json'), 'utf8'))
const baseUrl = String(cfg.baseUrl || '').replace(/\/$/, '')
const apiKey = loc.apiKey || (loc.providers && loc.providers.relay && loc.providers.relay.apiKey)
const full = fs.readFileSync(path.join(dir, '../companion-plugin/data/_prompt_debug_full.jsonl'), 'utf8').trim().split('\n')
const last = JSON.parse(full[full.length - 1])
const baseSystem = last.system.replace(/^\[#r\d+\]\s*/, '')
const sys = '[#r6] ' + baseSystem
const messages = [
  { role: 'system', content: sys },
  { role: 'user', content: '（以上是系统设定。下面是之前的聊天记录，请接着聊。）' },
  { role: 'assistant', content: '好的。' },
  { role: 'user', content: '请只回复一个字：好。' },
]
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let total = 0
for (let i = 1; i <= 4; i++) {
  if (i > 1) await sleep(10000)
  const t0 = Date.now()
  let usage = null, status = 0, errText = ''
  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: 'gpt-6.3-astra', messages, temperature: 1, max_tokens: 1500, stream: true, reasoning_effort: 'low' }),
      signal: AbortSignal.timeout(120000),
    })
    status = res.status
    if (!res.ok) errText = (await res.text()).slice(0, 200)
    else {
      const raw = await res.text()
      for (const line of raw.split('\n')) {
        const l = line.trim()
        if (!l.startsWith('data:')) continue
        const data = l.slice(5).trim()
        if (!data || data === '[DONE]') continue
        let j
        try { j = JSON.parse(data) } catch { continue }
        if (j.usage && !usage) usage = j.usage
      }
    }
  } catch (e) { errText = String((e && e.message) || e) }
  const u = usage || {}
  const cached = (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0
  const hit = Number(u.prompt_cache_hit_tokens || 0) || Number(u.cache_hit_tokens || 0) || Number(cached || 0)
  const prompt = Number(u.prompt_tokens || 0)
  const credit = u.credit != null ? Number(u.credit) : 0
  total += credit
  const row = { t: new Date().toISOString(), round: 2, idx: i, salt: 'r6', prompt, hit, miss: prompt - hit, credit, totalCredit: +total.toFixed(2), ms: Date.now() - t0, status, err: errText || undefined }
  fs.appendFileSync(path.join(dir, 'cache-warm-results.jsonl'), JSON.stringify(row) + '\n')
  console.log(`${i}/4 [r6] prompt=${prompt} hit=${hit} credit=${credit} total=${total.toFixed(2)} (${row.ms}ms)`)
  if (total >= 55) { console.log('本轮预算到 55，停止'); break }
}
console.log('第二轮总积分', total.toFixed(2))
