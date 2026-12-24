import fs from 'node:fs'
const log = 'c:/Users/lyy44/Documents/deepseek-harness/default-workspace/companion-standalone/server.log'
const lines = fs.readFileSync(log, 'utf8').split(/\r?\n/)
const re = /\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})[^\]]+\] usage model=gpt-6\.3-astra prompt=(\d+) hit=(\d+) miss=(\d+) credit=([\d.]+) sys=(\w+) tr=(\w+) trLen=(\d+) usrLen=(\d+)/
const rows = []
for (const line of lines) {
  const m = line.match(re)
  if (!m) continue
  rows.push({ t: m[1], ms: Date.parse(m[1] + 'Z'), prompt: +m[2], hit: +m[3], credit: +m[5], sys: m[6], tr: m[7], trLen: +m[8] })
}
// 只看最近 24 小时（换回渠道后）
const cutoff = Date.now() - 24 * 3600 * 1000
const recent = rows.filter((r) => r.ms >= cutoff)
console.log(`最近24h gpt 请求数: ${recent.length}`)
console.log('')
console.log('时间(北京)           hit      命中%    credit  sysHash     与上条间隔')
let prev = null
let prevSys = null
for (const r of recent) {
  const pct = r.prompt > 0 ? Math.round((r.hit / r.prompt) * 100) : 0
  const gapMin = prev ? ((r.ms - prev) / 60000).toFixed(1) : '-'
  const sysChanged = prevSys && prevSys !== r.sys ? '  <== sys变了' : ''
  const h = new Date(r.ms + 8 * 3600 * 1000).toISOString().slice(11, 19)
  console.log(`${h}  hit=${String(r.hit).padStart(6)} (${String(pct).padStart(3)}%)  credit=${r.credit.toFixed(1).padStart(5)}  ${r.sys}  ${gapMin}min${sysChanged}`)
  prev = r.ms
  prevSys = r.sys
}
// 统计：sys 变化次数
let sysChanges = 0
for (let i = 1; i < recent.length; i++) if (recent[i].sys !== recent[i - 1].sys) sysChanges++
console.log('')
console.log(`sysHash 变化次数: ${sysChanges} / ${recent.length} 条`)
// 间隔分布
const gaps = []
for (let i = 1; i < recent.length; i++) gaps.push((recent[i].ms - recent[i - 1].ms) / 60000)
if (gaps.length) {
  const over5 = gaps.filter((g) => g > 5).length
  const over10 = gaps.filter((g) => g > 10).length
  console.log(`间隔: 中位数 ${median(gaps).toFixed(1)}min, 最大 ${Math.max(...gaps).toFixed(1)}min, >5min 有 ${over5} 次, >10min 有 ${over10} 次`)
}
function median(a) { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)] }
