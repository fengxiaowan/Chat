// 两个指令的真实产物：看屏产出文字，截屏产出 dataUrl。
import { lookNow, shotNow } from './index.js'

const l = await lookNow()
console.log(`看屏：ok=${l.ok} src=${l.src} 字数=${l.chars} 耗时=${l.ms}ms`)
console.log(l.text.slice(0, 400))

const s = await shotNow()
console.log(`\n截屏：ok=${s.ok} 大小=${s.kb}KB 耗时=${s.ms}ms`)
if (s.ok) {
  const m = s.dataUrl.match(/^data:(image\/[a-z+]+);base64,(.+)$/)
  console.log(`dataUrl 头=${m ? m[1] : '不合法'} base64 长度=${m ? m[2].length : 0}`)
}
process.exit(0)
