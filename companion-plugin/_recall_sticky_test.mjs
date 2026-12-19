// 「刚翻到过的旧事」短期延续测试：
// 1) 上一轮翻到的旧事（如 Skydive）压成很短的一两条，下一轮仍带在尾巴里；
// 2) 本轮刚写入的不会重复出现在同一轮；
// 3) 超过 TTL 自动失效；
// 4) buildChatTail 会输出它；prompt.md 含「别翻供」规则。
import { readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { stickyFromBacksearch, stickyFromRecall, rememberRecallSticky, loadRecallSticky, buildChatTail } from './index.js'

const pass = []
const check = (name, ok, extra) => {
  pass.push(ok)
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + (extra ? '   ' + extra : ''))
}

const STICKY_FILE = new URL('./data/recall-sticky.json', import.meta.url)
const backup = existsSync(STICKY_FILE) ? readFileSync(STICKY_FILE, 'utf8') : null
try { rmSync(STICKY_FILE, { force: true }) } catch {}

try {
  // 模拟 05:21 那轮的检索池：两条命中（马克思那条 + Skydive 那条），最后是当前用户消息
  const pool = [
    { role: 'user', ts: 1797410000000, content: '嗯，他说的上午打猎，下午捕鱼，晚上搞批判，我们客观来说，其实已经有点接近我现在的生活了，只不过我不会真的去打猎捕鱼' },
    { role: 'assistant', ts: 1797410002000, content: '你现在看剧打游戏玩Agent跟AI聊哲学，确实有点像那种自由' },
    { role: 'user', ts: 1797555391671, content: '刚刚又刷到一个视频：OpenAI 三天内连发两篇重磅论文，最新成果是 Skydive ——一个能让 AI 直接操控你整台电脑的功能，操作速度达到人类的 50 倍。\n【核心演示】玩 2048、画挂钟' },
    { role: 'assistant', ts: 1797555391671, content: '嗯，这个我看了下，评论区都在说那个沙发，但我停住的地方是最后那个——因为身体原因不能用键盘的人' },
    { role: 'user', ts: 1797715301000, content: '最近OpenAI出了一款产品，叫SKY什么的，我有点忘记怎么拼了' },
  ]
  const terms = ['SKY', '有点忘记', '他意思是', '跟AI']
  const entry = stickyFromBacksearch(pool, terms)
  check('backsearch: 压出的旧事含 Skydive 那一行', !!entry && entry.text.includes('Skydive'), JSON.stringify(entry))
  check('backsearch: 不带当前这句用户消息', !!entry && !entry.text.includes('叫SKY什么'))
  check('backsearch: 每行带时间戳', !!entry && /^\[\d{2}-\d{2} \d{2}:\d{2}\] 对方：/.test(entry.text), entry && entry.text.split('\n')[0])
  check('backsearch: 最多 2 行、每行很短', !!entry && entry.text.split('\n').length <= 2 &&
    entry.text.split('\n').every((l) => l.length <= 90), entry && entry.text.split('\n').map((l) => l.length).join(','))

  // 本轮：写入，但返回块不含自己（避免和 backStr 重复）
  const t0 = Date.now()
  const sameTurn = rememberRecallSticky(entry, t0)
  check('本轮不重复注入', sameTurn === '', JSON.stringify(sameTurn))
  check('已落盘一条', loadRecallSticky().length === 1)

  // 下一轮：没有召回，但带上这一条
  const nextTurn = rememberRecallSticky(null, t0 + 3 * 60 * 1000)
  check('下一轮仍带在尾巴里', nextTurn.includes('Skydive') && nextTurn.includes('仍然算数') && nextTurn.includes('别自己回头否定'), nextTurn)
  check('下一轮只带很短一块（<= 260 字）', nextTurn.length <= 260, String(nextTurn.length))

  // 同一件事再翻到：不重复堆叠
  rememberRecallSticky(entry, t0 + 4 * 60 * 1000)
  check('重复翻到不堆叠', loadRecallSticky().length === 1)

  // 超过 TTL：失效
  const stale = loadRecallSticky()
  writeFileSync(STICKY_FILE, JSON.stringify(stale.map((x) => ({ ...x, at: Date.now() - 20 * 60 * 1000 }))))
  check('超过 15 分钟自动失效', loadRecallSticky().length === 0)
  check('失效后下一轮不再注入', rememberRecallSticky(null, Date.now() + 1) === '')

  // 只翻到事件卡（无原文）也能压一行
  const cardEntry = stickyFromRecall([{ ts: 1797555391671, theme: '对方分享OpenAI的Skydive', content: '实时视频流操控电脑' }])
  check('事件卡也能压一行', !!cardEntry && cardEntry.text.includes('Skydive'), JSON.stringify(cardEntry))

  // buildChatTail 会输出
  const tail = buildChatTail({ history: [], stickyRecallText: nextTurn })
  check('buildChatTail 含短期旧事块', tail.includes('你前几轮从旧记录里翻到过的旧事'))

  // 提示词里的「别翻供」规则
  const prompt = readFileSync(new URL('./web/prompt.md', import.meta.url), 'utf8')
  check('prompt.md 含不翻供规则', prompt.includes('不代表你说错了') && prompt.includes('只有对方明确纠正时才改口'))
} finally {
  if (backup == null) { try { rmSync(STICKY_FILE, { force: true }) } catch {} }
  else { try { writeFileSync(STICKY_FILE, backup) } catch {} }
}

const bad = pass.filter((x) => !x).length
console.log(bad ? `FAILED ${bad}` : 'ALL PASS')
process.exit(bad ? 1 : 0)
