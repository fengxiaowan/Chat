// 气泡分段：模型用换行主动分段时，引号内也照切；引号内标点仍不切，超长才兜底硬切。
import { Splitter, BubbleMerger } from './index.js'

const results = []
const ok = (name, cond, extra) => { results.push(!!cond); console.log((cond ? 'PASS  ' : 'FAIL  ') + name + (extra ? '  ' + extra : '')) }

const CLOSE_ONLY_RE = /^[」』”’"')）】》]+$/

// 和 chat 的 emit 一样：经过 Splitter 后再走 BubbleMerger，孤立闭合引号并回上一个气泡
function splitAll(text, soft = 30, hard = 60) {
  const sp = new Splitter(soft, hard)
  const merger = new BubbleMerger()
  const out = []
  const emit = (bubble) => {
    const t = String(bubble || '').trim()
    if (t && CLOSE_ONLY_RE.test(t) && merger.held != null) { merger.held = String(merger.held) + t; return }
    const prev = merger.take(); if (prev != null) out.push(prev)
    if (!t) return
    if (CLOSE_ONLY_RE.test(t)) { out.push(bubble); return }
    merger.held = bubble
  }
  for (const ch of text) for (const b of sp.push(ch)) emit(b)
  for (const b of sp.flush()) emit(b)
  const last = merger.take(); if (last != null) out.push(last)
  return out
}

// 1) 引号内换行：按行切成 3 段（截图场景）
{
  const out = splitAll('「第一段。\n第二段。\n第三段。」')
  console.log('  out1:', JSON.stringify(out))
  ok('引号内换行切成 3 段', out.length === 3, 'len=' + out.length)
  ok('开引号在第一段', out[0] === '「第一段', 'got=' + out[0])
  ok('中间段独立', out[1] === '第二段', 'got=' + out[1])
  ok('闭引号跟最后一段', out[2] === '第三段」', 'got=' + out[2])
}

// 2) 引号内没有换行：不按句号/逗号切，整段保留
{
  const out = splitAll('「我把这句话分成两段，第一段在这里。第二段也在这里。」')
  console.log('  out2:', JSON.stringify(out))
  ok('引号内无换行不按标点切', out.length === 1, 'len=' + out.length)
}

// 3) 引号内超长（>= hard=60）：兜底硬切仍生效
{
  const long = '「' + '这是一段很长很长的引号内容，'.repeat(6) + '结束。」'
  const out = splitAll(long)
  console.log('  out3 lens:', JSON.stringify(out.map((s) => s.length)))
  ok('引号内超长仍会兜底切', out.length >= 2, 'len=' + out.length)
  ok('超长切后每段不超过 hard', out.every((s) => s.length <= 60), JSON.stringify(out.map((s) => s.length)))
}

// 4) 引号不在开头：换行切点不被 backOffQuote 拦回
{
  const out = splitAll('他说「第一段内容在这里\n第二段内容在这里」')
  console.log('  out4:', JSON.stringify(out))
  ok('引号前的文字+换行正常切两段', out.length === 2, 'len=' + out.length)
  ok('第一段含引号前文字', out[0] === '他说「第一段内容在这里', 'got=' + out[0])
  ok('第二段带闭引号', out[1] === '第二段内容在这里」', 'got=' + out[1])
}

// 5) 引号外规则不变：句号即切
{
  const out = splitAll('今天天气不错。我们出去走走吧。')
  console.log('  out5:', JSON.stringify(out))
  ok('引号外句号照常切', out.length === 2, 'len=' + out.length)
}

// 6) 特殊行（探索：）整行不切
{
  const out = splitAll('探索：某个很长很长的话题，里面有逗号也有句号。还有第二句。')
  ok('探索行整行不切', out.length === 1 && out[0].startsWith('探索：'), JSON.stringify(out))
}

const pass = results.filter(Boolean).length
console.log(`\n${pass}/${results.length} PASS`)
process.exit(pass === results.length ? 0 : 1)
