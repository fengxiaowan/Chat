// 一次性合并：把 B 中「A 里没有的」消息按时间追加到 A，再校验。
import * as TS from './thread-store.js'

const DIR = 'data/threads'
const A_ID = 't-mwfmxywh-0cii'
const B_ID = 't-mx932q7a-8ffy'
const norm = (s) => String(s || '').replace(/\s+/g, '').trim()

const A = TS.readThreadFull(DIR, A_ID).messages
const B = TS.readThreadFull(DIR, B_ID).messages
const aSet = new Set(A.map((x) => x.role + '|' + norm(x.content)))
const newOnes = B.filter((x) => !aSet.has(x.role + '|' + norm(x.content)))

console.log('A', A.length, 'B', B.length, 'new', newOnes.length)
const before = A.length

// 追加（appendMessages 会按 ts|role|content 去重；这里再过滤一遍内容重复）
const res = TS.appendMessages(DIR, A_ID, newOnes, {}, { segMax: 4000 })
console.log('append result:', JSON.stringify(res))

const after = TS.readThreadFull(DIR, A_ID).messages
console.log('A after:', after.length, '(expected', before + newOnes.length + ')')

// 校验：新内容都在
const aSet2 = new Set(after.map((x) => x.role + '|' + norm(x.content)))
const missing = newOnes.filter((x) => !aSet2.has(x.role + '|' + norm(x.content)))
console.log('缺失的新内容条数:', missing.length)
console.log('末条:', JSON.stringify(after[after.length - 1]).slice(0, 120))
