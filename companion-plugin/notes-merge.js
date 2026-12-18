// 记忆（notes）的确定性保护：自动提取只能保守新增，不能删除旧记忆，
// 新增条目必须有最近 user 消息作依据。
// 背景：2026-12-18 自动 /notes 用一次错误提取把 8 条正确记忆覆盖成了
// 「喜欢玩《塞尔达传说》」「在玩《星露谷物语》」两条，聊天里根本没有依据。

export const NOTES_FIELDS = ['about_you', 'how_to_talk', 'between_us', 'about_me']
export const NOTES_MAX = 8

// 测试消息（meta.test / test:true）和游戏心声不参与记忆提取
export function isTestMessage(m) {
  if (!m) return false
  return !!(m.test === true || (m.meta && m.meta.test === true))
}

// 与 index.js 的 cleanNotes 保持一致：去重、去首尾标点、截断 36 字、每类最多 8 条
export function cleanNotesLocal(obj) {
  const out = {}
  for (const f of NOTES_FIELDS) {
    const list = Array.isArray(obj && obj[f]) ? obj[f] : []
    const seen = []
    for (const item of list) {
      if (typeof item !== 'string') continue
      const s = item.trim().replace(/^[。·\-「」\s]+|[。\s]+$/g, '')
      if (!s || seen.includes(s)) continue
      seen.push(s.slice(0, 36))
    }
    out[f] = seen.slice(-NOTES_MAX)
  }
  return out
}

// 虚词/泛词 bigram：这些重叠不能作为「用户真的说过」的依据
const STOP_BIGRAMS = new Set([
  '因为', '所以', '但是', '不过', '然后', '而且', '如果', '虽然', '还是', '或者', '可能', '也许', '大概',
  '可以', '能够', '应该', '必须', '需要', '想要', '觉得', '感觉', '知道', '认为', '发现', '其实', '真的',
  '确实', '肯定', '一定', '就是', '不是', '没有', '自己', '什么', '怎么', '为什么', '这样', '那样', '这么',
  '那么', '时候', '现在', '今天', '昨天', '明天', '一下', '一点', '一些', '很多', '非常', '特别', '比较',
  '完全', '根本', '简直', '居然', '竟然', '当然', '已经', '曾经', '正在', '终于', '直接', '下次', '上次',
  '好的', '时间', '东西', '事情', '问题', '地方', '以后', '之前', '刚刚', '刚才', '比如', '还有', '只是',
  '一样', '出来', '起来', '过来', '过去', '一起', '一直', '总是', '经常', '有时', '偶尔', '马上', '立刻',
  '一个', '这个', '那个', '我的', '你的', '他们', '我们', '你们', '它们', '别人', '大家', '有点', '有些',
  '喜欢', '在玩', '最近', '对方', '平时', '一般', '基本', '好像', '似乎', '差不多', '左右', '以后', '开始',
])

function normText(s) {
  return String(s || '').toLowerCase().replace(/[^\u4e00-\u9fa5a-z0-9]/g, '')
}

// 候选条目是否在 user 文本里有依据。
// 1) 书名号/引号里的专名必须出现在 user 文本里（至少前 3 个字），防止编造作品名；
// 2) 去掉虚词 bigram 后，条目与 user 文本要有足够重叠。
export function noteGroundedInUserText(item, userText) {
  const rawItem = String(item || '')
  const itemN = normText(rawItem)
  const textN = normText(userText)
  if (!itemN || !textN) return false

  const quoted = [...rawItem.matchAll(/[《「“"'‘]([^》」”"'’]{2,})[》」”"'’]/g)]
    .map((m) => normText(m[1]))
    .filter(Boolean)
  for (const q of quoted) {
    if (textN.includes(q)) continue
    if (q.length >= 3 && textN.includes(q.slice(0, 3))) continue
    return false
  }

  const grams = []
  for (let i = 0; i < itemN.length - 1; i++) {
    const g = itemN.slice(i, i + 2)
    if (!STOP_BIGRAMS.has(g)) grams.push(g)
  }
  const uniq = [...new Set(grams)]
  if (!uniq.length) return false
  const hit = uniq.filter((g) => textN.includes(g)).length
  if (uniq.length <= 3) return hit >= 1
  return hit >= 2 && hit / uniq.length >= 0.35
}

// 自动提取的保守合并：
// - 旧记忆全部保留，自动提取不能删除；
// - 候选新增条目必须在最近 user 消息里有依据，否则丢弃；
// - 每类满 8 条后不再自动新增，避免挤出旧记忆。
export function mergeAutoNotes(oldNotes, candidateNotes, recentMessages) {
  const oldN = cleanNotesLocal(oldNotes)
  const cand = cleanNotesLocal(candidateNotes)
  const userText = (Array.isArray(recentMessages) ? recentMessages : [])
    .filter((m) => m && m.role === 'user' && !isTestMessage(m))
    .map((m) => String(m.content || ''))
    .join('\n')

  const out = {}
  const added = []
  const rejected = []
  for (const f of NOTES_FIELDS) {
    const keep = [...(oldN[f] || [])]
    for (const item of (cand[f] || [])) {
      if (keep.includes(item)) continue
      if (keep.length >= NOTES_MAX) {
        rejected.push({ field: f, item, reason: 'full' })
        continue
      }
      if (!noteGroundedInUserText(item, userText)) {
        rejected.push({ field: f, item, reason: 'ungrounded' })
        continue
      }
      keep.push(item)
      added.push({ field: f, item })
    }
    out[f] = keep
  }
  return { notes: out, added, rejected }
}
