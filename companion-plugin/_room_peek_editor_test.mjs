// peek 在「前台是编辑器」时走读文件，不走 OCR。用假标题验这条分支。
import { peek } from './room.js'

const p = await peek({
  title: 'room-ocr.ps1 - companion-plugin - Visual Studio Code',
  maxChars: 900,
})
console.log(`src=${p.src} thin=${p.thin} 耗时=${p.ms}ms 读到的文件=${p.readFile || '-'}`)
console.log('--- text ---')
console.log(p.text.slice(0, 700))
