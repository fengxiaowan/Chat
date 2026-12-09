// 身体联动桥：把小咪的一句话，翻译成小小白（:8000）脸上的一个表情。
//
// 设计成独立模块，有两个目的：
//   1) 可以脱离聊天服务单独跑（CLI / 测试），先把「意图 → 表情」这条管道验证稳；
//   2) 对聊天主流程是零侵入的外挂——只暴露 apply / decide / decideAndApply 三个动作，
//      任何失败都被调用方吞掉，绝不会拖慢或打断聊天。
//
// 依赖的小小白接口：
//   GET  /api/v1/interaction/emotions           （表情目录，name + label）
//   POST /api/v1/interaction/emotion {name}      （切换表情）
//
// 这台小小白当前是 mock 模式，表情切换也生效（数据层），够验证管道。

// 小小白表情代码表（88 个）。作为拿不到线上目录时的兜底，也便于肉眼核对。
export const EXPRESSIONS = [
  'idle', 'smile', 'happy', 'laugh', 'surprise', 'content', 'wink', 'curious',
  'thinking', 'confused', 'listening', 'speechless', 'shy', 'wronged', 'sad',
  'crying', 'angry', 'nervous', 'sleepy', 'sleeping', 'love', 'cool', 'smug',
  'deadpan', 'dizzy', 'sick', 'starstruck', 'kiss', 'tease', 'scared',
  'determined', 'bored', 'greedy', 'awkward', 'sparkle', 'pout', 'sideeye',
  'focused', 'cat', 'cheer', 'mischief', 'excited', 'relieved', 'touched',
  'disgusted', 'doubtful', 'shocked', 'singing', 'yummy', 'annoyed', 'calm',
  'huff', 'lonely', 'clingy', 'peek', 'observe', 'ouch', 'ko', 'pleading',
  'busted', 'cute', 'dancing', 'idea', 'working', 'done', 'woken', 'waking',
  'dashing', 'yawn', 'stretch', 'effort', 'whisper', 'shout', 'fighting',
  'sigh', 'proud', 'joyride', 'chill', 'gazing', 'giggle', 'low_battery',
  'exhausted', 'woozy', 'petted', 'dreaming', 'charging', 'stretch_shiver', 'drowsy',
]

const NEUTRAL = 'idle'

function firstJsonObject(text) {
  const s = String(text || '')
  const i = s.indexOf('{')
  const j = s.lastIndexOf('}')
  if (i < 0 || j <= i) return null
  try { return JSON.parse(s.slice(i, j + 1)) } catch { return null }
}

export function createBodySync(options = {}) {
  const bodyUrl = String(options.bodyUrl || process.env.XIAOMIAO_BODY_URL || 'http://127.0.0.1:8000').replace(/\/+$/, '')
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 1500
  const dryRun = !!options.dryRun

  let lastApplied = ''
  let catalogCache = null            // [{name,label}]，首次从线上目录抓，失败回落 EXPRESSIONS
  let catalogPromise = null

  async function fetchCatalog() {
    if (dryRun) return EXPRESSIONS.map((name) => ({ name, label: name }))
    try {
      const res = await fetch(`${bodyUrl}/api/v1/interaction/emotions`, {
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json()
      const list = Array.isArray(data && data.data) ? data.data : []
      const items = list
        .map((x) => ({ name: String(x && x.name || ''), label: String(x && x.label || '') }))
        .filter((x) => x.name)
      if (items.length) return items
    } catch { /* 回落 */ }
    return EXPRESSIONS.map((name) => ({ name, label: name }))
  }

  async function getCatalog() {
    if (catalogCache) return catalogCache
    if (!catalogPromise) {
      catalogPromise = fetchCatalog().then((items) => { catalogCache = items; return items }).finally(() => { catalogPromise = null })
    }
    return catalogPromise
  }

  function validName(name, catalog) {
    const n = String(name || '').trim()
    if (!n) return ''
    if (catalog.some((x) => x.name === n)) return n
    const low = n.toLowerCase()
    const hit = catalog.find((x) => x.name.toLowerCase() === low)
    return hit ? hit.name : ''
  }

  // 直接切一个表情（不做语义判断）。对未知名字会用 idle 兜底。
  async function apply(name) {
    const catalog = await getCatalog()
    const picked = validName(name, catalog) || NEUTRAL
    if (dryRun) {
      lastApplied = picked
      return { ok: true, dryRun: true, expression: picked }
    }
    try {
      const res = await fetch(`${bodyUrl}/api/v1/interaction/emotion`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: picked }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      let envelope = null
      try { envelope = await res.json() } catch { /* 非 JSON 也当失败处理 */ }
      const okState = envelope && envelope.state && envelope.state.name === 'SUCCESS'
      if (!res.ok || (envelope && envelope.state && !okState)) {
        return { ok: false, expression: picked, status: res.status, reason: (envelope && envelope.message) || 'body-rejected' }
      }
      lastApplied = picked
      return { ok: true, expression: picked }
    } catch (error) {
      // 8000 没开 / 超时 / 网络抖动：静默失败，交给调用方忽略。
      return { ok: false, expression: picked, reason: String((error && error.message) || error) }
    }
  }

  // 情绪分类器（主路径）：看「对方的话 + 小咪的回复」，按情绪词选一个表情。
  // 纯本地、瞬间、零成本——对「表情跟着聊天走」这个场景，即时稳定比语义微调更重要。
  // （之后要更强的语义判断，可把 LLM 作为可选升级，不放进默认链路。）
  function classify(text) {
    const t = String(text || '')
    const rules = [
      [/哭|伤心|难过|委屈|想哭|受不了|心痛|失落|心碎|崩溃/, 'crying'],
      [/生气|气死|讨厌|烦死|可恶|岂有此理|滚|离谱/, 'angry'],
      [/害怕|吓|恐怖|不敢|好怕|怕怕/, 'scared'],
      [/开心|高兴|笑死|笑死我了|哈哈|太好|喜欢|爱了|嘿嘿|嘻嘻|好耶|真棒|厉害|爽|awsl/, 'happy'],
      [/害羞|不好意思|脸红|讨厌啦|人家|羞/, 'shy'],
      [/惊讶|震惊|竟然|居然|天哪|没想到|真的假的|卧槽|啊这/, 'surprised'],
      [/困|好累|睡了|乏|睁不开|熬夜/, 'sleepy'],
      [/叹气|无奈|算了|唉|随便吧|无所谓/, 'sigh'],
      [/撒娇|抱抱|蹭蹭|求求|嘛~|嘛～|陪我|要抱/, 'clingy'],
      [/得意|骄傲|厉害吧|当然|那是|我就知道|小样/, 'smug'],
      [/疑惑|奇怪|为什么|咋|嗯\?|诶\?|不懂|懵逼/, 'curious'],
    ]
    for (const [re, name] of rules) if (re.test(t)) return name
    return ''
  }

  function decide(reply, user) {
    // 先看回复（她实际表现出的情绪），再看对方的话（谁都没表情时用对方语境兜底）。
    return classify(reply) || classify(user) || 'smile'
  }

  async function decideAndApply(input) {
    const reply = typeof input === 'string' ? input : (input && input.reply) || ''
    const user = typeof input === 'string' ? '' : (input && input.user) || ''
    if (!String(reply).trim()) return { ok: false, reason: 'empty-reply' }
    const catalog = await getCatalog()
    const name = validName(decide(reply, user), catalog) || 'smile'
    const result = await apply(name)
    return { ...result, decided: name }
  }

  return {
    apply,
    decide,
    classify,
    decideAndApply,
    catalog: getCatalog,
    get lastApplied() { return lastApplied },
    bodyUrl,
  }
}

// ---- CLI：node body-sync.js happy   或   node body-sync.js --text "好开心呀" ----
const isMain = (() => {
  try { return import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).href } catch { return false }
})()

if (isMain) {
  const args = process.argv.slice(2)
  const sync = createBodySync({
    bodyUrl: process.env.XIAOMIAO_BODY_URL,
    dryRun: args.includes('--dry-run'),
  })
  const textIdx = args.indexOf('--text')
  const run = async () => {
    if (textIdx >= 0) {
      const text = args[textIdx + 1] || ''
      const result = await sync.decideAndApply({ reply: text })
      console.log(JSON.stringify({ text, ...result }))
      return
    }
    const name = args.find((a) => !a.startsWith('--')) || 'idle'
    const result = await sync.apply(name)
    console.log(JSON.stringify(result))
  }
  run().catch((error) => { console.error(error); process.exit(1) })
}
