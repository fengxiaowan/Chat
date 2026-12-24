// 缓存焐热/换 salt 稳定性测试（顺序执行，预算上限 100 积分，超过 95 即停）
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

const anchorUser = { role: 'user', content: '（以上是系统设定。下面是之前的聊天记录，请接着聊。）' }
const anchorAssistant = { role: 'assistant', content: '好的。' }
const shortUser = { role: 'user', content: '请只回复一个字：好。' }

// 步骤：salt、等待秒数
const plan = [
  { salt: 'r6', wait: 0, note: 'r6 第1次（当前 salt，看是否已有缓存）' },
  { salt: 'r6', wait: 15, note: 'r6 第2次（15秒后，看是否焐热）' },
  { salt: 'r6', wait: 15, note: 'r6 第3次（15秒后，看是否稳定命中）' },
  { salt: 'r6', wait: 180, note: 'r6 第4次（隔3分钟，看缓存是否还在）' },
  { salt: 'r7', wait: 15, note: 'r7 第1次（换 salt 后第一次）' },
  { salt: 'r7', wait: 15, note: 'r7 第2次（15秒后，看新 salt 是否焐热）' },
  { salt: 'r7', wait: 15, note: 'r7 第3次（15秒后，看是否稳定）' },
  { salt: 'r6', wait: 15, note: 'r6 第5次（切回旧 salt，看旧缓存还在不在）' },
  { salt: 'r7', wait: 15, note: 'r7 第4次（再切回 r7，看 r7 缓存还在不在）' },
]

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const results = []
let totalCredit = 0

for (let i = 0; i < plan.length; i++) {
  const step = plan[i]
  if (step.wait > 0) {
    process.stdout.write(`... 等待 ${step.wait}s\n`)
    await sleep(step.wait * 1000)
  }
  const sys = `[#${step.salt}] ` + baseSystem
  const body = {
    model: 'gpt-6.3-astra',
    messages: [{ role: 'system', content: sys }, anchorUser, anchorAssistant, shortUser],
    temperature: 1,
    max_tokens: 1500,
    stream: true,
    reasoning_effort: 'low',
  }
  const t0 = Date.now()
  let status = 0, usage = null, errText = '', text = ''
  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120000),
    })
    status = res.status
    if (!res.ok) {
      errText = (await res.text()).slice(0, 200)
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
        const d = j.choices && j.choices[0] && j.choices[0].delta
        if (d && typeof d.content === 'string') text += d.content
      }
    }
  } catch (e) {
    errText = String((e && e.message) || e)
  }
  const u = usage || {}
  const cached = (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0
  const hit = Number(u.prompt_cache_hit_tokens || 0) || Number(u.cache_hit_tokens || 0) || Number(cached || 0)
  const prompt = Number(u.prompt_tokens || 0)
  const credit = u.credit != null ? Number(u.credit) : 0
  totalCredit += credit
  const row = {
    t: new Date().toISOString(),
    idx: i + 1,
    salt: step.salt,
    note: step.note,
    sysChars: sys.length,
    prompt,
    hit,
    miss: prompt - hit,
    credit,
    totalCredit: +totalCredit.toFixed(2),
    completion: u.completion_tokens != null ? Number(u.completion_tokens) : null,
    ms: Date.now() - t0,
    status,
    text: text.slice(0, 20),
    err: errText || undefined,
  }
  results.push(row)
  fs.appendFileSync(path.join(dir, 'cache-warm-results.jsonl'), JSON.stringify(row) + '\n')
  console.log(`${i + 1}/${plan.length} [${step.salt}] prompt=${prompt} hit=${hit} credit=${credit} total=${totalCredit.toFixed(2)} (${row.ms}ms) ${step.note}`)
  if (totalCredit >= 95) {
    console.log('预算接近 95，停止测试')
    break
  }
}

console.log('\n=== 汇总 ===')
for (const r of results) {
  console.log(`#${r.idx} [${r.salt}] prompt=${r.prompt} hit=${r.hit} (${r.prompt ? ((r.hit / r.prompt) * 100).toFixed(0) : 0}%) credit=${r.credit} total=${r.totalCredit}`)
}
console.log('总积分', totalCredit.toFixed(2))
