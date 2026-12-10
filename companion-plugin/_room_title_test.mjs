// 标题 → 文件 的解析测试。纯函数，不碰系统。
import { guessEditorFile, readEditorFile } from './room.js'

const cases = [
  ['room.js - companion-plugin - Visual Studio Code', true],
  ['index.js - deepseek-harness - Cursor', true],
  ['C:\\Users\\lyy44\\Documents\\a\\b\\notes.md - a - Visual Studio Code', true],
  ['room-ocr.ps1 - companion-plugin - Visual Studio Code', true],
  ['config.json - companion-standalone - Sublime Text (UNREGISTERED)', true],
  ['会议纪要.txt - 记事本', true],
  ['随笔.txt - Notepad', true],
  ['WorkBuddy AI', false],
  ['我的套餐 - AIRelay - 搜狗高速浏览器', false],
  ['设置', false],
  ['新建文本文档.txt', false],
  ['Visual Studio Code', false],
  ['a.png - 照片 - Visual Studio Code', false],
]

let pass = 0
for (const [title, want] of cases) {
  const g = guessEditorFile(title)
  const ok = !!g === want
  if (ok) pass++
  console.log('%s %s → %s', ok ? 'PASS' : 'FAIL', title, g ? `${g.kind} file=${g.file} folder=${g.folder || '-'}` : 'null')
}
console.log('\n%d/%d', pass, cases.length)

// 真读一次：拿本目录下已知存在的文件
console.log('\n=== readEditorFile（真读）===')
const r = await readEditorFile({
  title: 'room-ocr.ps1 - companion-plugin - Visual Studio Code',
  maxChars: 300,
})
console.log('ok=%s via=%s file=%s', r.ok, r.via, r.file || '-')
if (r.ok) console.log('前 160 字：\n' + r.text.slice(0, 160))
