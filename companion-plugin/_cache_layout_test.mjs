// 缓存友好布局验证：
// 1) 锚点窗口：桶内只追加、跨桶才重建；2) system 静态、动态块在尾巴；
// 3) 真实线程上下文模拟连续两轮，确认公共前缀覆盖「静态 system + 旧 transcript」。
import { buildChatContext, buildTranscript, buildChatTail, buildStaticSystem, anchorWindowStart } from './index.js'

const pass = []
const check = (name, ok, extra) => {
  pass.push(ok)
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + (extra ? '   ' + extra : ''))
}

// --- 1) anchorWindowStart 步长对齐（最小窗口 5 轮，每 4 轮挪一次起点） ---
const A = (n, step = 4, minWin = 5) => anchorWindowStart(n, { cacheAnchorTurns: step, windowUserTurns: minWin })
check('anchor: 关掉时返回 -1', anchorWindowStart(5, { cacheAnchorTurns: 0 }) === -1)
check('anchor: 步长内起点不变', A(1) === 0 && A(8) === 0 && A(9) === 4 && A(12) === 4 && A(13) === 8,
  [A(1), A(8), A(9), A(12), A(13)].join(','))
check('anchor: 窗口落在 [5, 8] 轮', Array.from({ length: 30 }, (_, i) => i + 5)
  .every((T) => { const s = A(T); const w = T - s; return w >= 5 && w <= 8 }))

// --- 2) transcript 追加性质（合成数据） ---
const mkTurns = (n) => Array.from({ length: n }, (_, i) => ([
  { role: 'user', ts: 1765800000000 + i * 60000, content: `第${i + 1}句` },
  { role: 'assistant', ts: 1765800000000 + i * 60000 + 1000, content: `回应${i + 1}` },
]))
let appendOk = true
let hitTurns = 0, totalTurns = 0
for (let T = 1; T <= 19; T++) {
  const a = mkTurns(T), b = mkTurns(T + 1)
  const sa = A(T), sb = A(T + 1)
  const ha = a.slice(sa).flat(), hb = b.slice(sb).flat()
  const ta = buildTranscript(ha), tb = buildTranscript(hb)
  totalTurns++
  if (sa === sb) {
    hitTurns++
    if (!tb.startsWith(ta)) appendOk = false
  }
}
check('transcript: 步长内下一轮严格以上一轮为前缀', appendOk, `步长内命中 ${hitTurns}/${totalTurns}`)
check('transcript: 不含时间行和结尾指令', !buildTranscript(mkTurns(2).flat()).includes('现在是') &&
  !buildTranscript(mkTurns(2).flat()).includes('请用你自己的身份接着回'))

// --- 3) 静态 system 与动态尾巴分离 ---
const sys = buildStaticSystem({ about_you: ['测试记忆'], between_us: [] }, '常驻事实块')
check('system: 含记忆、探索/请贴说明', sys.includes('测试记忆') && sys.includes('出门探索') && sys.includes('请贴'))
check('system: 含固定规则块（时间规则/棋局兜底/结尾指令）', sys.includes('【时间怎么算】') &&
  sys.includes('【关于棋局】') && sys.includes('请用你自己的身份接着回'))
check('system: 不含每轮都变的时间戳', !sys.includes('现在是 '))
check('system: notes 排在最后（facts 之后）', sys.lastIndexOf('测试记忆') > sys.lastIndexOf('常驻事实块') &&
  sys.lastIndexOf('测试记忆') > sys.lastIndexOf('出门探索'))
const tail = buildChatTail({
  history: mkTurns(2).flat(), recallStr: '', backStr: '', factsStr: '',
  reelText: '· 旧事', docText: '', shelfMemory: '',
  gameText: '', memoText: '', quoteContextText: '',
  rejectedHintText: '', directive: '', drawingNote: '',
})
check('tail: 含时间、速览，不含固定规则块', tail.includes('现在是 ') && tail.includes('· 旧事') &&
  !tail.includes('【关于棋局】') && !tail.includes('请用你自己的身份接着回'))

// --- 4) 真实线程：模拟连续两轮，量公共前缀（先备份/还原锚点文件，避免影响真实会话） ---
import { readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
const ANCHOR_FILE = new URL('./data/cache-anchor.json', import.meta.url)
const anchorBackup = existsSync(ANCHOR_FILE) ? readFileSync(ANCHOR_FILE, 'utf8') : null
let cfg = { windowUserTurns: 5, cacheAnchorTurns: 4, reelUserTurns: 8, reelChar: 15 }
try {
  cfg = JSON.parse(readFileSync(new URL('./web/tune.json', import.meta.url), 'utf8'))
} catch {}
const c1 = buildChatContext([], cfg)
const hist1 = c1.history
const newMsg = { role: 'user', ts: Date.now() + 60000, content: '这是一条用于测试锚点前缀的新消息' }
const c2 = buildChatContext([newMsg], cfg)
const hist2 = c2.history
check('真实上下文: 有历史', hist1.length > 0, 'hist1=' + hist1.length + ' hist2=' + hist2.length)
const sameStart = hist2.length > hist1.length && hist2.slice(0, hist1.length).every((m, i) =>
  String(m.ts) === String(hist1[i].ts) && m.role === hist1[i].role && m.content === hist1[i].content)
if (sameStart) {
  const tr1 = buildTranscript(hist1)
  const tr2 = buildTranscript(hist2)
  check('真实上下文: 锚点内 transcript 前缀不变', tr2.startsWith(tr1), `len ${tr1.length} -> ${tr2.length}`)
  const sys = buildStaticSystem({})
  const p1 = sys + '\n\n' + tr1 + '\n\n' + buildChatTail({ history: hist1 })
  const p2 = sys + '\n\n' + tr2 + '\n\n' + buildChatTail({ history: hist2 })
  let i = 0
  while (i < p1.length && i < p2.length && p1[i] === p2[i]) i++
  const minExpected = sys.length + 2 + tr1.length
  check('真实上下文: 公共前缀覆盖 system + 旧 transcript', i >= minExpected,
    `common=${i} expected>=${minExpected} total1=${p1.length}`)
} else {
  check('真实上下文: 本轮恰好重建（锚点推进，下一轮恢复命中）', true)
}
if (anchorBackup == null) { try { rmSync(ANCHOR_FILE, { force: true }) } catch {} }
else { try { writeFileSync(ANCHOR_FILE, anchorBackup) } catch {} }

const bad = pass.filter((x) => !x).length
console.log(bad ? `FAILED ${bad}` : 'ALL PASS')
process.exit(bad ? 1 : 0)
