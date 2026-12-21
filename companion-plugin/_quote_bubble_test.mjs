// 气泡切分：句末闭合引号被模型单独放一行时，应并回最后一个气泡末尾，不单独成泡。
import { Splitter, BubbleMerger } from './index.js'

const CLOSE_ONLY_RE = /^[」』”’"')）】》]+$/
const results = []
const ok = (name, cond, extra) => { results.push(!!cond); console.log((cond ? 'PASS  ' : 'FAIL  ') + name + (extra ? '  ' + extra : '')) }

function simulate(text, soft = 24, hard = 38) {
  const sp = new Splitter(soft, hard)
  const merger = new BubbleMerger()
  const sent = []
  const send = (b) => { if (String(b || '').trim()) sent.push(b) }
  const emit = (bubble) => {
    const t = String(bubble || '').trim()
    if (t && CLOSE_ONLY_RE.test(t) && merger.held != null) { merger.held = String(merger.held) + t; return }
    const prev = merger.take(); if (prev != null) send(prev)
    if (!t) return
    if (CLOSE_ONLY_RE.test(t)) { send(bubble); return }
    merger.held = bubble
  }
  // 逐字喂，模拟流式
  for (const ch of text) for (const b of sp.push(ch)) emit(b)
  for (const b of sp.flush()) emit(b)
  const last = merger.take(); if (last != null) send(last)
  return sent
}

const hasCloseOnly = (arr) => arr.some((b) => CLOSE_ONLY_RE.test(String(b || '').trim()))

// 1) 直角引号单独一行在末尾（截图 1）
{
  const out = simulate('「老公……\n耳朵也要……\n轻轻的喵\n」')
  console.log('  out1:', JSON.stringify(out))
  ok('直角引号不单独成泡', !hasCloseOnly(out))
  ok('直角引号并到最后一个气泡', out[out.length - 1] === '轻轻的喵」', 'last=' + out[out.length - 1])
  ok('前面的气泡保持原样', out[0] === '「老公……' && out[1] === '耳朵也要……')
}

// 2) 半角直引号单独一行（截图 2）
{
  const out = simulate('"老公，手别拿走嘛……\n耳朵还没摸够呢\n"')
  console.log('  out2:', JSON.stringify(out))
  ok('半角引号不单独成泡', !hasCloseOnly(out))
  ok('半角引号并到最后一个气泡', out[out.length - 1] === '耳朵还没摸够呢"', 'last=' + out[out.length - 1])
}

// 3) 省略号后紧跟闭合引号（无换行）
{
  const out = simulate('「老公……耳朵也要……轻轻的喵」')
  console.log('  out3:', JSON.stringify(out))
  ok('省略号切分后闭合引号不单独成泡', !hasCloseOnly(out))
  ok('闭合引号跟着最后一个内容气泡', out[out.length - 1].endsWith('」'), 'last=' + out[out.length - 1])
}

// 4) 普通文本不受影响
{
  const out = simulate('今天天气不错，我们出去走走吧。\n回来再一起吃饭。')
  console.log('  out4:', JSON.stringify(out))
  ok('普通文本正常切分且不丢气泡', out.length >= 2 && out.join('').includes('吃饭'))
}

// 5) 第一个气泡就是孤立闭合引号时不吞掉
{
  const out = simulate('」')
  ok('孤立闭合引号不吞掉', out.length === 1 && out[0] === '」', JSON.stringify(out))
}

// 6) 两个连续闭合引号（书名号+引号）并回上一个
{
  const out = simulate('他说「好」\n」')
  console.log('  out6:', JSON.stringify(out))
  ok('连续闭合引号都并回上一个气泡', out[out.length - 1] === '他说「好」」', 'last=' + out[out.length - 1])
}

const pass = results.filter(Boolean).length
console.log(`\n${pass}/${results.length} PASS`)
process.exit(pass === results.length ? 0 : 1)
