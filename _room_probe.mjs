// 房间通道自测：只测「通道通不通、多快」，不调任何模型，零 token。
// 跑法：node _room_probe.mjs
import {
  ensureRoom, listWindows, frontWindow, clipboard, listDir,
  screenshot, run, snapshot, journal, pathAllowed, ROOM_DIR,
} from './companion-plugin/room.js'

ensureRoom()

const rows = []
function row(name, ok, ms, note) {
  rows.push({ name, ok, ms, note })
}

// 1. 窗口列表
const w = await listWindows()
row('列窗口标题', w.ok, w.ms, `${w.count} 个窗口`)

// 2. 前台窗口
const f = await frontWindow()
row('前台窗口', f.ok, f.ms, `${f.app} / ${f.title.slice(0, 30)}`)

// 3. 剪贴板
const c = await clipboard()
row('读剪贴板', c.ok, c.ms, `${c.len} 字`)

// 4. 列桌面
const d = await listDir('C:\\Users\\lyy44\\Desktop')
row('列桌面目录', d.ok, d.ms, `${d.count} 项`)

// 5. 房间外的路径要拒
const out = await listDir('C:\\Windows\\System32')
row('拒房间外路径', !out.ok, 0, out.ok ? '没拦住' : '已拒绝')

// 6. 截屏
const s = await screenshot({ tag: 'probe' })
row('截屏', s.ok, s.ms, `${s.screen} / ${Math.round(s.size / 1024)}KB`)

// 7. 跑一条无害命令
const r1 = await run('Get-Location; Get-Date -Format "HH:mm:ss"')
row('跑命令', r1.ok, r1.ms, r1.out.replace(/\s+/g, ' ').slice(0, 40))

// 8. 危险命令要拦
const r2 = await run('format c: /y')
row('拦危险命令', !!r2.blocked, r2.ms, r2.blocked ? '已拦截' : '没拦住')

// 9. 写房间
const wr = (await import('./companion-plugin/room.js')).writeInRoom('probe.txt', 'hello')
row('写房间内文件', wr.ok, 0, wr.ok ? 'ok' : wr.err)

// 10. 打包一次「抬头看」
const snap = await snapshot()
row('打包桌面快照', !!snap.text, 0, `${snap.text.length} 字`)

journal({ kind: 'probe', rows: rows.length })

// ---------- 输出 ----------
console.log('\n房间目录：' + ROOM_DIR)
console.log('\n能力通道实测\n')
const pad = (s, n) => String(s) + ' '.repeat(Math.max(0, n - [...String(s)].reduce((a, ch) => a + (ch.charCodeAt(0) > 127 ? 2 : 1), 0)))
console.log(pad('通道', 20) + pad('结果', 8) + pad('耗时', 10) + '备注')
console.log('-'.repeat(72))
for (const x of rows) {
  console.log(pad(x.name, 20) + pad(x.ok ? '通' : '不通', 8) + pad(x.ms ? x.ms + 'ms' : '-', 10) + x.note)
}

console.log('\n快照样例：\n' + snap.text)
