// 临时自测：验证 chill 手势映射 + 表情静默窗口。
// 不接聊天，直接打游戏侧 39540，肉眼看日志确认播的是 Greeting 而不是 Happy。
import { createChillBody, GESTURE_MAP } from './body-chill.js'

const body = createChillBody()

console.log('[map] wave ->', GESTURE_MAP.wave, '| nod ->', GESTURE_MAP.nod, '| unknown ->', GESTURE_MAP.nope)

// 场景 1：显式手势，然后模拟 index.js 同一轮的 driveFace 抢发
const g = await body.gesture('wave')
console.log('[1] gesture(wave) =', JSON.stringify(g))

// 毫秒级之后，index.js 会做这件事（按回复文字猜成 Happy）
const f = await body.decideAndApply({ reply: '好呀，我挥挥手～今天真开心', user: '挥个手' })
console.log('[2] 紧接着 decideAndApply =', JSON.stringify(f), '  ← 期望 skipped=gesture-hold')

// 场景 2：窗口过后，表情应该恢复正常
await new Promise((r) => setTimeout(r, 2200))
const f2 = await body.decideAndApply({ reply: '好呀，今天真开心', user: '' })
console.log('[3] 2.2s 后 decideAndApply =', JSON.stringify(f2), '  ← 期望正常发出')

// 场景 3：未知手势不应吞掉后续
const g2 = await body.gesture('nope')
console.log('[4] gesture(nope) =', JSON.stringify(g2), '  ← 期望 skipped=no-map')
