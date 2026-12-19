// 中继 GPT 贵通道识别 + transcript 兜底压缩测试
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { buildGptTranscript, gptAnomalyRatio, refreshGptChannelState } from './index.js'

const pass = []
const check = (name, ok, extra = '') => {
  pass.push(ok)
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + (extra ? '   ' + extra : ''))
}

// --- 1) 计费倍率判定：正常 0.95~1.05，贵通道 5~6 倍 ---
check('正常样本 05:24 不算异常', gptAnomalyRatio(12397, 6241) < 1.8, String(gptAnomalyRatio(12397, 6241)))
check('正常样本 05:21 不算异常', gptAnomalyRatio(13701, 7953) < 1.8, String(gptAnomalyRatio(13701, 7953)))
check('正常样本 04:39 不算异常', gptAnomalyRatio(13451, 6801) < 1.8, String(gptAnomalyRatio(13451, 6801)))
check('贵通道样本 05:17 判为异常', gptAnomalyRatio(97776, 12950) >= 1.8, String(gptAnomalyRatio(97776, 12950)))
check('贵通道样本 05:06 判为异常', gptAnomalyRatio(87580, 10455) >= 1.8, String(gptAnomalyRatio(87580, 10455)))
check('贵通道样本 04:44 判为异常', gptAnomalyRatio(70309, 6172) >= 1.8, String(gptAnomalyRatio(70309, 6172)))
check('贵通道样本 03:20 判为异常', gptAnomalyRatio(52638, 7049) >= 1.8, String(gptAnomalyRatio(52638, 7049)))
check('过渡样本 03:29（约 2 倍）判为异常', gptAnomalyRatio(19373, 2426) >= 1.8, String(gptAnomalyRatio(19373, 2426)))

// --- 2) 读真实 server.log：最后一条 GPT usage 是 05:24 的正常请求 → 当前不异常 ---
const STATE = new URL('./data/gpt-channel.json', import.meta.url)
const stateBackup = existsSync(STATE) ? readFileSync(STATE, 'utf8') : null
try {
  const st = refreshGptChannelState()
  check('真实日志最新 GPT 请求判定为正常', st && st.anomaly === false && st.ratio < 1.8, JSON.stringify({ ratio: st && st.ratio, at: st && st.at }))
} finally {
  if (stateBackup == null) { try { rmSync(STATE, { force: true }) } catch {} }
  else { try { writeFileSync(STATE, stateBackup) } catch {} }
}

// --- 3) transcript：摘要失败时老轮次压成一行（不再整轮原文塞进去） ---
const SUM = new URL('./data/turn-summaries.json', import.meta.url)
const sumBackup = existsSync(SUM) ? readFileSync(SUM, 'utf8') : null
try {
  const mkLong = (n) => {
    const out = []
    for (let i = 0; i < n; i++) {
      const ts = 1766300000000 + i * 60000
      out.push({ role: 'user', ts, content: `用户第${i + 1}句：` + '很长的问题内容'.repeat(30) })
      for (let b = 0; b < 8; b++) out.push({ role: 'assistant', ts: ts + 1000 + b, content: `回复第${i + 1}-${b + 1}：` + '气泡内容'.repeat(12) })
    }
    return out
  }
  rmSync(SUM, { force: true })
  const badCtx = { llm: { async *stream() { throw new Error('boom') } } }
  const hist = mkLong(12)
  const fullChars = hist.reduce((s, m) => s + m.content.length, 0)
  const t = await buildGptTranscript(badCtx, hist)
  check('摘要失败时 transcript 仍被压住', t.length < fullChars * 0.7, `${t.length} / ${fullChars}`)
  const oldLines = t.split('\n').filter((l) => l.includes('用户第1句：'))
  check('老轮次压成一行且截短', oldLines.length === 1 && oldLines[0].includes('…') && !t.includes('回复第1-3：'))
  check('最近 3 轮仍是原文', t.includes('用户第12句：') && t.includes('回复第12-1：'))

  // --- 4) 摘要分块 = 6、maxTokens = 4000 ---
  const calls = []
  const okCtx = {
    llm: {
      async *stream(opts) {
        const text = (opts.messages && opts.messages[0] && opts.messages[0].content && opts.messages[0].content[0] && opts.messages[0].content[0].text) || ''
        const n = (text.match(/^#\d+/gm) || []).length
        calls.push({ maxTokens: opts.maxTokens, n })
        yield { type: 'text-delta', text: JSON.stringify(Array.from({ length: n }, (_, i) => `对方：摘要${i + 1} ｜ 我：答${i + 1}`)) }
      },
    },
  }
  rmSync(SUM, { force: true })
  const t2 = await buildGptTranscript(okCtx, mkLong(20))
  check('20 轮 → 17 老轮次按 6 轮一块 = 3 次摘要', calls.length === 3 && calls.every((c) => c.n <= 6), JSON.stringify(calls))
  check('摘要调用 maxTokens = 4000', calls.every((c) => c.maxTokens === 4000))
  check('摘要生效后使用摘要行', t2.includes('摘要 对方：摘要1 ｜ 我：答1') && t2.length < 6000, String(t2.length))
} finally {
  if (sumBackup == null) { try { rmSync(SUM, { force: true }) } catch {} }
  else { try { writeFileSync(SUM, sumBackup) } catch {} }
}

const bad = pass.filter((x) => !x).length
console.log(bad ? `FAILED ${bad}` : 'ALL PASS')
process.exit(bad ? 1 : 0)
