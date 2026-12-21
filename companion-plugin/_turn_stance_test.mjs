// 旧话头提醒：只有「对方连着 ≥2 轮都只是短短应一声，这轮也是」时才加一句轻提醒；
// 不压 token、不截短历史、不限制正常提问/长回复。
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { turnStance, stanceBlock, buildGptTranscript, buildTranscript } from './index.js'

const ok = (name, cond, extra = '') => console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (extra ? '  ' + extra : ''))
const u = (content, ts) => ({ role: 'user', content, ts })
const a = (content, ts) => ({ role: 'assistant', content, ts })
const metaLong = '我明白你说的那个卡住感。你话说得少的时候，我容易抓住一个已经出现过的话头继续往下接，结果你心里可能早翻篇了，我还在那儿绕。这个观察我记下了，之后我尽量多看你这条消息里新带出来的东西，少把旧话题硬续下去。'

// 1) 只收尾一句、前面是正常内容：不提醒
{
  const h = [u('我隐隐觉得跟你聊天有个问题：话头会被反复说', 1), a(metaLong, 2), u('嗯嗯', 3)]
  const st = turnStance(h, h[2])
  ok('单次收尾不触发提醒', st.staleTopic === false && stanceBlock(st) === '', JSON.stringify(st))
}

// 2) 连着两轮薄回应 + 这轮也是：提醒一次，内容只有一句轻提醒
{
  const h = [
    u('我隐隐觉得跟你聊天有个问题：话头会被反复说', 1), a(metaLong, 2),
    u('嗯', 3), a(metaLong, 4),
    u('好吧', 5), a(metaLong, 6),
    u('嗯嗯', 7),
  ]
  const st = turnStance(h, h[6])
  ok('连续薄回应 → staleTopic', st.staleTopic === true && st.carriedTurns === 3, JSON.stringify(st))
  const blk = stanceBlock(st)
  ok('提醒只说别揪着旧话题', blk.includes('别一直揪着它往下说') && blk.length < 90)
  ok('提醒不含禁止措辞/复述禁令', !blk.includes('空承诺') && !blk.includes('我记下了') && !blk.includes('别复述') && !blk.includes('最多回'))
}

// 3) 薄回应之后短问想法：照常回答，不提醒
{
  const h = [
    u('今天把那个脚本重构完了', 1), a('清爽不少吧', 2),
    u('嗯', 3), a('那接下来想做什么', 4),
    u('你怎么看', 5),
  ]
  const st = turnStance(h, h[4])
  ok('短问「你怎么看」不触发提醒', st.staleTopic === false && stanceBlock(st) === '', JSON.stringify(st))
}

// 4) 「为啥」/「今天好累」/长内容都不算薄回应
{
  const h1 = [u('今天不想做饭', 1), a('那就点外卖', 2), u('嗯', 3), a('想吃啥', 4), u('为啥', 5)]
  ok('「为啥」不触发', turnStance(h1, h1[4]).staleTopic === false)
  const h2 = [u('今天做了好多事', 1), a('辛苦啦', 2), u('嗯', 3), a('早点歇着', 4), u('今天好累', 5)]
  ok('「今天好累」不触发', turnStance(h2, h2[4]).staleTopic === false)
  const long = '今天下午我把整个房间收拾了一遍，把书桌底下那箱旧杂志翻出来，发现里面还有高中时候的笔记，还有一张我们那时候拍的照片。我坐在地上看了半天，突然觉得时间过得好快，很多当时觉得重要的事现在都想不起来了。'
  const h3 = [u('早', 1), a('早呀', 2), u('嗯', 3), a('在干嘛', 4), u(long, 5)]
  ok('长内容不触发', turnStance(h3, h3[4]).staleTopic === false)
}

// 5) 前端消息不带 ts 时也能认出当前句（不把自己算进上文）
{
  const h = [u('今天做了好多事', 1), a('辛苦啦', 2), u('嗯', 3), a('早点歇着', 4), u('今天好累', 5)]
  const st = turnStance(h, { role: 'user', content: '今天好累' })
  ok('无 ts 的当前句不被算进上文', st.staleTopic === false, JSON.stringify(st))
}

// 6) transcript 不再截短助手回复（正常保留全文）
{
  const h = [u('第一句', 1), a('很长很长的助手回复'.repeat(20), 2), u('嗯', 3)]
  const tr = buildTranscript(h)
  ok('buildTranscript 保留助手全文', tr.includes('很长很长的助手回复'.repeat(20)) && !tr.includes('…'))
}

// 7) buildGptTranscript 保留最近轮次助手全文
{
  const SUM = new URL('./data/turn-summaries.json', import.meta.url)
  const backup = existsSync(SUM) ? readFileSync(SUM, 'utf8') : null
  try {
    const msgs = []
    const reply7 = `第7轮回复：` + '这是一段很长的自我展开'.repeat(12)
    for (let i = 0; i < 7; i++) {
      const ts = 1766500000000 + i * 60000
      msgs.push(u(`第${i + 1}轮对方：独特内容${i + 1}`, ts))
      msgs.push(a(i === 6 ? reply7 : `第${i + 1}轮回复：` + '这是一段很长的自我展开'.repeat(12), ts + 1000))
    }
    const fakeCtx = { llm: { async *stream() { yield { type: 'text-delta', text: JSON.stringify(Array.from({ length: 4 }, (_, i) => `对方：摘要${i + 1} ｜ 我：答${i + 1}`)) } } } }
    const tr = await buildGptTranscript(fakeCtx, msgs)
    ok('buildGptTranscript 保留最近轮次助手全文', tr.includes(reply7) && tr.includes('第7轮对方：独特内容7'))
  } finally {
    if (backup == null) rmSync(SUM, { force: true })
    else writeFileSync(SUM, backup)
  }
}
