// 眼睛自测：给她几句话，看她自己判断要不要抬头。
// 跑法：node _room_eye_test.mjs
//
// 只测「她判断得对不对、多快、花多少 token」，不接聊天主流程。

import { glance } from './companion-plugin/room-eye.mjs'

const CASES = [
  { name: '明确点名看桌面', expect: true, ctx: '主人：你帮我看一下我桌面上那个文件夹里有什么' },
  { name: '纯情绪', expect: false, ctx: '主人：今天好累啊，不想动了\n你：那就别动，躺着吧' },
  { name: '代码报错求助', expect: true, ctx: '主人：我刚才写的那段循环跑不通，你猜是哪儿错了' },
  { name: '提到剪贴板', expect: true, ctx: '主人：我刚复制了一段东西，你看看' },
  { name: '随口问在干嘛', expect: null, ctx: '主人：在干嘛呢' },
  { name: '聊吃的', expect: false, ctx: '主人：晚上想吃手撕烤鸭\n你：又吃那个' },
]

let ok = 0
let total = 0
let tokens = 0

console.log('\n眼睛自测\n' + '='.repeat(72))

for (const c of CASES) {
  let r
  try {
    r = await glance({ context: c.ctx })
  } catch (e) {
    console.log(`\n[${c.name}] 调用失败：${String(e.message || e).slice(0, 120)}`)
    continue
  }
  total += 1
  tokens += r.tokens || 0
  const hit = c.expect === null ? null : r.look === c.expect
  if (hit === true) ok += 1

  const mark = hit === null ? '·' : hit ? '✓' : '✗'
  console.log(`\n${mark} [${c.name}]  看=${r.look}  ${r.ms}ms  ${r.tokens}tok`)
  console.log(`   理由：${r.why || '（没给）'}`)
  if (r.look && r.want) console.log(`   想看：${r.want}`)
  if (r.snap) {
    const first = r.snap.split('\n').slice(0, 4).join('\n   ')
    console.log(`   看到：\n   ${first}`)
  }
}

console.log('\n' + '='.repeat(72))
console.log(`判断命中 ${ok}/${total}   合计 ${tokens} token`)

// 并行验证：判断和回复同时发出去，总耗时应接近「回复耗时」而不是两者相加。
// 这是把 2.5 秒藏起来的办法——不用预筛，也不用改聊天主流程的延迟预算。
console.log('\n并行耗时对比')
const t0 = Date.now()
const fakeChat = new Promise((r) => setTimeout(() => r('ok'), 8000))
const [, eye] = await Promise.all([fakeChat, glance({ context: '主人：你帮我看一下桌面上那个文件夹' })])
const parallelMs = Date.now() - t0
console.log(`  并行 ${parallelMs}ms（串行约 ${8000 + (eye.ms || 0)}ms）  判断耗时 ${eye.ms}ms  看=${eye.look}`)
