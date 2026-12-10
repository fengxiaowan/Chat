// 读原文件这条路的计时：第一次搜、之后靠记忆。
import { readEditorFile } from './room.js'

const title = 'room-ocr.ps1 - companion-plugin - Visual Studio Code'

for (const n of [1, 2, 3]) {
  const t0 = Date.now()
  const r = await readEditorFile({ title, maxChars: 400 })
  const via = (r.via || '-').padEnd(7)
  console.log(`#${n} via=${via} 耗时=${Date.now() - t0}ms 字数=${r.total || 0} 文件=${r.file || '-'}`)
}
