// GPT 对话记录压缩：只保留最近 3 轮原文，更早轮次交给 flash 压成一行摘要并缓存。
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { buildGptTranscript } from './index.js'

const SUM = new URL('./data/turn-summaries.json', import.meta.url)
const backup = existsSync(SUM) ? readFileSync(SUM, 'utf8') : null

const mk = (n) => {
  const out = []
  for (let i = 0; i < n; i++) {
    const ts = 1766200000000 + i * 60000
    out.push({ role: 'user', ts, content: `用户第${i + 1}句：测试内容${i + 1}` })
    out.push({ role: 'assistant', ts: ts + 1000, content: `回复第${i + 1}句` })
  }
  return out
}
let calls = 0
const fakeCtx = {
  llm: {
    async *stream() {
      calls++
      yield { type: 'text-delta', text: JSON.stringify(Array.from({ length: 4 }, (_, i) => `对方：摘要${i + 1} ｜ 我：答${i + 1}`)) }
    },
  },
}
const ok = (name, cond, extra = '') => console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (extra ? '  ' + extra : ''))

try {
  // 1) 轮数少：不压缩
  const short = await buildGptTranscript(fakeCtx, mk(4))
  ok('少于 5 轮不压缩', short === '' && calls === 0)

  // 2) 7 轮：最近 3 轮原文 + 更早 4 轮摘要（缺 4 条 >= 3，触发 flash 一次）
  const t7 = await buildGptTranscript(fakeCtx, mk(7))
  ok('触发一次 flash 摘要', calls === 1, 'calls=' + calls)
  ok('最近 3 轮保留原文', t7.includes('用户第7句：测试内容7') && t7.includes('用户第5句：测试内容5') && !t7.includes('用户第4句：测试内容4'))
  ok('更早轮次变成摘要', t7.includes('摘要 对方：摘要1 ｜ 我：答1') && t7.includes('摘要 对方：摘要4 ｜ 我：答4'))
  ok('压缩后更短', t7.length < JSON.stringify(mk(7)).length)

  // 3) 再跑一次：摘要已缓存，不再调用 flash
  const callsBefore = calls
  const t7b = await buildGptTranscript(fakeCtx, mk(7))
  ok('缓存命中不再调 flash', calls === callsBefore && t7b === t7)

  // 4) flash 失败时回退原文
  rmSync(SUM, { force: true })
  const badCtx = { llm: { async *stream() { throw new Error('boom') } } }
  const tBad = await buildGptTranscript(badCtx, mk(7))
  ok('flash 失败回退原文', tBad.includes('用户第1句：测试内容1') && tBad.includes('用户第7句：测试内容7'))
} finally {
  if (backup == null) rmSync(SUM, { force: true })
  else writeFileSync(SUM, backup)
}
