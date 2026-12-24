// 今日缓存诊断：分阶段跑，预算保护（累计 credit 到 90 就停）
// 用法：node cache-probe-today.mjs [阶段名]
// 阶段：min（最小前缀+锚点验证） / real（真实拼贴+调位置） / tail（动态尾巴位置）
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = path.dirname(fileURLToPath(import.meta.url))
const loc = JSON.parse(fs.readFileSync(path.join(dir, 'config.local.json'), 'utf8'))
const baseUrl = 'http://222.211.75.52:28888/v1'
const apiKey = loc.apiKey || (loc.providers && loc.providers.relay && loc.providers.relay.apiKey)
const MODEL = 'gpt-6.3-astra'
const OUT = path.join(dir, 'cache-probe-today.jsonl')
const BUDGET = 90

const stage = process.argv[2] || 'min'

function append(row) {
  fs.appendFileSync(OUT, JSON.stringify(row) + '\n')
}

async function call(messages, label, extra = {}) {
  const t0 = Date.now()
  let status = 0, usage = null, errText = '', text = ''
  const model = extra.model || MODEL
  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages,
        temperature: 1,
        max_tokens: 100,
        stream: true,
        reasoning_effort: 'low',
        ...extra,
      }),
      signal: AbortSignal.timeout(60000),
    })
    status = res.status
    if (!res.ok) {
      errText = (await res.text()).slice(0, 300)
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
  } catch (e) { errText = String((e && e.message) || e) }

  const u = usage || {}
  const cached = (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0
  const hit = Number(u.prompt_cache_hit_tokens || 0) || Number(u.cache_hit_tokens || 0) || Number(cached || 0)
  const prompt = Number(u.prompt_tokens || 0)
  const miss = prompt - hit
  const credit = u.credit != null ? Number(u.credit) : 0
  const row = {
    t: new Date().toISOString(), stage, label, prompt, hit, miss,
    credit, ms: Date.now() - t0, status, text: text.slice(0, 20),
    rawUsage: u, err: errText || undefined,
  }
  append(row)
  const pct = prompt > 0 ? Math.round((hit / prompt) * 100) : 0
  console.log(`[${label}] prompt=${prompt} hit=${hit} miss=${miss} (${pct}%) credit=${credit} ms=${row.ms}${errText ? ' ERR=' + errText : ''}`)
  return { row, credit }
}

const A = { role: 'assistant', content: '好的。' }
const anchorUser = { role: 'user', content: '（以上是系统设定。下面是之前的聊天记录，请接着聊。）' }
const SHORT_USER = { role: 'user', content: '请只回复一个字：好。' }

async function runMin() {
  const sys = '你是助手。'
  console.log('=== 阶段 min：最小前缀 + 锚点验证 ===')
  let total = 0
  const steps = [
    { label: 'min-1-cold', msg: [{ role: 'system', content: sys }, SHORT_USER] },
    { label: 'min-2-same', msg: [{ role: 'system', content: sys }, SHORT_USER] },
    { label: 'min-3-same', msg: [{ role: 'system', content: sys }, SHORT_USER] },
    { label: 'anchor-1-cold', msg: [{ role: 'system', content: sys }, anchorUser, A, SHORT_USER] },
    { label: 'anchor-2-same', msg: [{ role: 'system', content: sys }, anchorUser, A, SHORT_USER] },
    { label: 'anchor-3-same', msg: [{ role: 'system', content: sys }, anchorUser, A, SHORT_USER] },
  ]
  for (const s of steps) {
    const { credit } = await call(s.msg, s.label)
    total += credit
    if (total >= BUDGET) { console.log('预算到顶，停'); break }
    await new Promise((r) => setTimeout(r, 1500))
  }
  console.log('min 阶段累计积分', total.toFixed(2))
}

async function runReal() {
  console.log('=== 阶段 real：真实 system + 锚点 + 真实拼贴 ===')
  const full = fs.readFileSync(path.join(dir, '../companion-plugin/data/_prompt_debug_full.jsonl'), 'utf8').trim().split('\n')
  const last = JSON.parse(full[full.length - 1])
  const baseSystem = last.system.replace(/^\[#r\d+\]\s*/, '').trim()
  const transcript = last.transcript || ''
  const tail = last.tail || ''
  console.log(`真实 system=${baseSystem.length} 字符, transcript=${transcript.length}, tail=${tail.length}`)

  let total = 0
  // 逐步加长，定位「前缀断在哪」：只用 system（冷→热），再 system+锚点，再 system+锚点+transcript
  const steps = [
    { label: 'real-sys-1', msg: [{ role: 'system', content: baseSystem }, SHORT_USER] },
    { label: 'real-sys-2', msg: [{ role: 'system', content: baseSystem }, SHORT_USER] },
    { label: 'real-anchor-1', msg: [{ role: 'system', content: baseSystem }, anchorUser, A, SHORT_USER] },
    { label: 'real-anchor-2', msg: [{ role: 'system', content: baseSystem }, anchorUser, A, SHORT_USER] },
    { label: 'real-full-1', msg: [{ role: 'system', content: baseSystem }, anchorUser, A, { role: 'user', content: transcript + '\n\n' + tail }] },
    { label: 'real-full-2', msg: [{ role: 'system', content: baseSystem }, anchorUser, A, { role: 'user', content: transcript + '\n\n' + tail }] },
  ]
  for (const s of steps) {
    const { credit } = await call(s.msg, s.label)
    total += credit
    if (total >= BUDGET) { console.log('预算到顶，停'); break }
    await new Promise((r) => setTimeout(r, 1500))
  }
  console.log('real 阶段累计积分', total.toFixed(2))
}

async function runProMin() {
  console.log('=== 阶段 pro-min：deepseek-v4-pro 最小前缀，看渠道是否整体关缓存 ===')
  const sys = '你是助手。'
  let total = 0
  const steps = [
    { label: 'pro-min-1-cold', msg: [{ role: 'system', content: sys }, SHORT_USER], model: 'deepseek-v4-pro' },
    { label: 'pro-min-2-same', msg: [{ role: 'system', content: sys }, SHORT_USER], model: 'deepseek-v4-pro' },
    { label: 'pro-min-3-same', msg: [{ role: 'system', content: sys }, SHORT_USER], model: 'deepseek-v4-pro' },
  ]
  for (const s of steps) {
    const { credit } = await call(s.msg, s.label, { model: s.model })
    total += credit
    if (total >= BUDGET) { console.log('预算到顶，停'); break }
    await new Promise((r) => setTimeout(r, 1500))
  }
  console.log('pro-min 阶段累计积分', total.toFixed(2))
}

async function runGptReal() {
  console.log('=== 阶段 gpt-real：gpt 真实 system + 锚点，连发两次看真实场景命中 ===')
  const full = fs.readFileSync(path.join(dir, '../companion-plugin/data/_prompt_debug_full.jsonl'), 'utf8').trim().split('\n')
  const last = JSON.parse(full[full.length - 1])
  const baseSystem = last.system.replace(/^\[#r\d+\]\s*/, '').trim()
  console.log(`真实 system=${baseSystem.length} 字符`)
  let total = 0
  const steps = [
    { label: 'gpt-real-1-cold', msg: [{ role: 'system', content: baseSystem }, anchorUser, A, SHORT_USER] },
    { label: 'gpt-real-2-same', msg: [{ role: 'system', content: baseSystem }, anchorUser, A, SHORT_USER] },
  ]
  for (const s of steps) {
    const { credit } = await call(s.msg, s.label)
    total += credit
    if (total >= BUDGET) { console.log('预算到顶，停'); break }
    await new Promise((r) => setTimeout(r, 1500))
  }
  console.log('gpt-real 阶段累计积分', total.toFixed(2))
}

async function runAbtest() {
  console.log('=== 阶段 abtest：三模型同输入对照（system 去前缀） ===')
  const full = fs.readFileSync(path.join(dir, '../companion-plugin/data/_prompt_debug_full.jsonl'), 'utf8').trim().split('\n')
  const last = JSON.parse(full[full.length - 1])
  const baseSystem = last.system.replace(/^\[#r\d+\]\s*/, '').trim()
  console.log(`无前缀真实 system=${baseSystem.length} 字符，对 flash/pro/gpt 各发 2 次完全相同的消息`)
  const msg = [{ role: 'system', content: baseSystem }, anchorUser, A, SHORT_USER]
  let total = 0
  const groups = [
    { model: 'deepseek-v4.1-flash', tag: 'flash' },
    { model: 'deepseek-v4-pro', tag: 'pro' },
    { model: 'gpt-6.3-astra', tag: 'gpt' },
  ]
  for (const g of groups) {
    for (let i = 1; i <= 2; i++) {
      const { credit } = await call(msg, `${g.tag}-np-${i}`, { model: g.model })
      total += credit
      if (total >= BUDGET) { console.log('预算到顶，停'); return total }
      await new Promise((r) => setTimeout(r, 1500))
    }
  }
  console.log('abtest 阶段累计积分', total.toFixed(2))
  return total
}

async function runSalt() {
  console.log('=== 阶段 salt：验证前缀对当前渠道 GPT 命中是否有用 ===')
  const full = fs.readFileSync(path.join(dir, '../companion-plugin/data/_prompt_debug_full.jsonl'), 'utf8').trim().split('\n')
  const last = JSON.parse(full[full.length - 1])
  const baseSystem = last.system.replace(/^\[#r\d+\]\s*/, '').trim()
  console.log(`无前缀真实 system=${baseSystem.length} 字符，用 r1/r2/r3 各发 2 次相同短 user`)
  let total = 0
  for (const salt of ['r1', 'r2', 'r3']) {
    const sys = `[#${salt}] ` + baseSystem
    const msg = [{ role: 'system', content: sys }, anchorUser, A, SHORT_USER]
    for (let i = 1; i <= 2; i++) {
      const { credit } = await call(msg, `salt-${salt}-${i}`, { model: 'gpt-6.3-astra' })
      total += credit
      if (total >= 50) { console.log('预算到顶，停'); return total }
      await new Promise((r) => setTimeout(r, 1500))
    }
  }
  console.log('salt 阶段累计积分', total.toFixed(2))
  return total
}

if (stage === 'min') await runMin()
else if (stage === 'pro-min') await runProMin()
else if (stage === 'gpt-real') await runGptReal()
else if (stage === 'real') await runReal()
else if (stage === 'abtest') await runAbtest()
else if (stage === 'salt') await runSalt()
else console.log('未知阶段：', stage)
