// 指令识别的用例。只验「说不说」，不验后面的看/截。
import { screenIntent } from './index.js'

const cases = [
  ['看屏', 'look'],
  ['你看看屏幕', 'look'],
  ['看屏幕，我在干嘛', 'look'],
  ['看一下屏幕上的报错', 'look'],
  ['截屏', 'shot'],
  ['帮我截个屏', 'shot'],
  ['截张图看看', 'shot'],
  ['截图给我看', 'shot'],
  ['截屏看看我在写什么', 'shot'],
  ['今天好累', ''],
  ['你在干嘛', ''],
  ['我截了张图发你', ''],
  ['屏幕好亮', ''],
  ['看看这个字怎么写', ''],
]

let pass = 0
for (const [text, want] of cases) {
  const got = screenIntent(text)
  const ok = got === want
  if (ok) pass++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${text}  →  ${got || '(不看)'}${ok ? '' : `  期望 ${want || '(不看)'}`}`)
}
console.log(`\n${pass}/${cases.length}`)
