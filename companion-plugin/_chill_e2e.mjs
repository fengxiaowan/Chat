import { createChillBody } from './body-chill.js'

const body = createChillBody({ host: '127.0.0.1', port: 39540 })
const cases = [
  ['表情代码 Greeting', () => body.apply('cheer')],
  ['文字兜底 大笑',     () => body.decideAndApply({ reply: '哈哈哈你太可爱了' })],
  ['文字兜底 难过',     () => body.decideAndApply({ reply: '我今天有点难过' })],
  ['表情代码 shy',      () => body.apply('shy')],
]
for (const [label, fn] of cases) {
  const r = await fn()
  console.log(label, '->', JSON.stringify(r))
  await new Promise((r) => setTimeout(r, 2200))
}
const p = await body.ping()
console.log('ping ->', JSON.stringify(p))
