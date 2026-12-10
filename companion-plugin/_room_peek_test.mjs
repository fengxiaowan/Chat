// 分层看一眼的自测：先 peek（零 token），再看要不要 lookDeep（视觉）。
// 跑法：node _room_peek_test.mjs [deep]
import { peek, see } from './room.js'
import { lookDeep, glance } from './room-eye.mjs'

const wantDeep = process.argv.includes('deep')

const p = await peek({ maxChars: 1600 })
console.log('=== peek ===')
console.log('ok=%s thin=%s 字数=%d 总耗时=%dms', p.ok, p.thin, p.ocrChars, p.ms)
console.log('分项：', JSON.stringify(p.cost))
console.log('--- text ---')
console.log(p.text)

const s = await see({ maxChars: 1600 })
console.log('\n=== see（全屏，对照）===')
console.log('ok=%s 字数=%d 截屏=%dms OCR=%dms 总=%dms', s.ok, s.chars, s.captureMs, s.ocrMs, s.ms)

if (wantDeep) {
  console.log('\n=== lookDeep ===')
  const d = await lookDeep({ file: p.file, question: '主人在做什么' })
  console.log('ok=%s 耗时=%dms token=%d 图大小=%dKB', d.ok, d.ms, d.tokens, d.kb)
  console.log(d.text)
}

if (process.argv.includes('glance')) {
  console.log('\n=== glance（带判断）===')
  const g = await glance({ context: '主人：你看我这个报错是怎么回事', escalate: true })
  console.log('look=%s why=%s ms=%d tokens=%d thin=%s', g.look, g.why, g.ms, g.tokens, g.thin)
  console.log(g.snap)
}
