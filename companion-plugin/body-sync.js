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

// 小小白现有上肢手势（:8000 GET /mc/gestures），供「显式动作」用。
export const GESTURES = [
  ['wave', '单手打招呼'], ['wave_both', '双手打招呼'], ['bye', '挥手再见'], ['come_here', '招手过来'],
  ['bow', '鞠躬致意'], ['salute', '敬礼'], ['happy', '开心'], ['cheer', '欢呼'], ['heart', '双手比心'],
  ['clap', '鼓掌'], ['dance', '跳舞'], ['excited', '激动跺脚'], ['flex', '秀肌肉'], ['fist_pump', '加油'],
  ['victory', '胜利'], ['angry_hips', '生气叉腰'], ['angry_fists', '气得挥拳'], ['no', '摇头说不'],
  ['facepalm', '扶额'], ['nod', '点头'], ['think', '思考'], ['scratch_head', '挠头'], ['shrug', '摊手'],
  ['look_around', '东张西望'], ['stretch', '伸懒腰'], ['yawn', '打哈欠'], ['stretch_shiver', '伸懒腰发抖'],
  ['point', '指向前方'], ['hug', '抱抱'], ['shy', '害羞'], ['sad', '难过'], ['scared', '害怕捂脸'],
  ['surprised', '惊讶'],
]
const GESTURE_NAMES = new Set(GESTURES.map((g) => g[0]))

// 显式动作：用户话里出现这些词 -> 直接对应手势（保证「让她做就做得出」）。
const GESTURE_HINTS = [
  [/双手.*(打招呼|挥)|两只手.*挥/, 'wave_both'],
  [/挥手|挥挥|招手|打个招呼|打招呼|说个?嗨|hi\b/i, 'wave'],
  [/再见|拜拜|bye/i, 'bye'],
  [/过来|招我/, 'come_here'],
  [/鞠躬|鞠个躬/, 'bow'],
  [/敬礼/, 'salute'],
  [/比心|比个心|小心心/, 'heart'],
  [/鼓掌|拍手|鼓个掌/, 'clap'],
  [/跳舞|跳个舞|来段舞|舞一个/, 'dance'],
  [/欢呼|庆祝|好耶/, 'cheer'],
  [/秀肌肉|秀个肌肉|亮肌肉/, 'flex'],
  [/加油|打气/, 'fist_pump'],
  [/胜利|耶[！!]?$/, 'victory'],
  [/叉腰/, 'angry_hips'],
  [/点头|点点头/, 'nod'],
  [/摇头|摇摇头/, 'no'],
  [/挠头|抓头/, 'scratch_head'],
  [/摊手|耸肩/, 'shrug'],
  [/伸懒腰|伸个懒腰/, 'stretch'],
  [/打哈欠|哈欠/, 'yawn'],
  [/抱抱|拥抱|抱一下|要抱|求抱/, 'hug'],
  [/害羞|不好意思/, 'shy'],
  [/指(一下|向前|前面|那)/, 'point'],
  [/东张西望|四处看|环顾/, 'look_around'],
]
export function gestureFromText(text) {
  const t = String(text || '')
  for (const [re, name] of GESTURE_HINTS) if (re.test(t)) return name
  return ''
}

// 显式「停下/站好/别动」：让对方能一句话把它从走路/动作状态拉回静止站立。
export function standFromText(text) {
  const t = String(text || '')
  if (/停下|停一停|别动|不要动|站好|站直|站立|站住|站起来|起立|起来吧|起身|停下来|别走|不要走/.test(t)) return true
  return false
}

// 运动模式（:8000 /mc/action）：固定手势做完后回站立；持续动作（走/坐/躺/滑）则保持，
// 直到用户让它改变（说「站好」或换别的）。
export const MODES = {
  stand: 'BIPED_STAND_DEFAULT',      // 位控站立（静止）
  walk: 'BIPED_WALK_RUN',            // 走跑（原地踏步，可转向/前进）
  upper: 'BIPED_WALK_UPPER',         // 走跑·上肢自由
  skate: 'BIPED_SKATE',              // 滑板
  sit: 'BIPED_CHILL_SIT',            // 坐地休闲
  lie: 'BIPED_CHILL_LIE',            // 躺着休闲
  chair: 'BIPED_CHILL_CHAIR',        // 坐凳休闲
  gymnastics: 'BIPED_GYMNASTICS',    // 广播体操（长动作）
  peek: 'BIPED_PEEK',                // 偷看（长动作）
}
export const MAINTAINED_MODES = new Set(['BIPED_WALK_RUN', 'BIPED_SKATE', 'BIPED_CHILL_SIT', 'BIPED_CHILL_LIE', 'BIPED_CHILL_CHAIR'])
// 用户话里的模式意图（动作层面）。
const MODE_HINTS = [
  [/躺下|躺一?会|躺着|躺平/, 'lie'],
  [/坐下|坐着|坐一?会|坐地/, 'sit'],
  [/坐凳|坐椅子|坐上|凳子/, 'chair'],
  [/滑板|滑冰|滑一段/, 'skate'],
  [/走路|走两步|走几步|往前?走|向前走|溜达|散步|走一走/, 'walk'],
]
export function modeFromText(text) {
  const t = String(text || '')
  for (const [re, key] of MODE_HINTS) if (re.test(t)) return MODES[key]
  return ''
}

// 给主模型追加的隐藏指令：让她在回复里塞 [[face:代码]] / [[gesture:代码]]。
// 只在「联动身体」开着时才拼进 system，平时完全不出现，保证不伤日常对话。
export function buildDirectiveFragment() {
  return (
    '\n\n【身体联动·隐藏规则】你现在连着一具小身体（小小白），可以在回复里用隐藏标记让她做表情/动作，系统会把标记删掉、不会给对方看到。\n' +
    '· 表情：在回复最末尾写 [[face:代码]]，从这些里挑一个最贴的：' + EXPRESSIONS.join(' ') + '\n' +
    '· 动作：只在对方明确让你做、或气氛真的很浓时，才写 [[gesture:代码]]，可选：' + GESTURES.map((g) => g[0]).join(' ') + '\n' +
    '· 挑表情要「精准」，别偷懒默认 smile。对应参考：好奇/疑惑=curious，思考=thinking，吃惊=surprised，' +
    '开心/被逗乐=happy 或 laugh，害羞=shy，委屈/难过=sad 或 wronged，撒娇/想被抱=clingy，困/累=sleepy，' +
    '得意=smug，无奈=sigh，认真听=listening，心疼/安慰=touched。真正在笑才用 smile/happy。\n' +
    '· 动作克制：普通闲聊别动，只给一个贴切表情；对方点名让你做动作、或情绪很浓时才写 gesture，一两句回复最多一个。\n' +
    '· 标记放在回复最末尾，别在正文里解释它。代码必须从清单里原样挑，不要自己造词、不要写清单里没有的。'
  )
}

// 从模型输出的整段文本里抽出（并去掉）所有隐藏标记。返回 { text, face, gesture }。
const DIRECTIVE_RE = /\[\[\s*(face|gesture)\s*[:：]\s*([a-zA-Z_]+)\s*\]\]/gi
export function parseDirectives(raw) {
  let face = ''
  let gesture = ''
  const text = String(raw || '').replace(DIRECTIVE_RE, (m, kind, name) => {
    if (kind.toLowerCase() === 'face') face = name.toLowerCase()
    else gesture = name.toLowerCase()
    return ''
  })
  return { text, face, gesture }
}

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

  // 做一个上肢手势。名称来自固定清单；未知则忽略（不硬编造）。
  // 单步切模式（不中转）。
  async function setModeOnce(name) {
    const picked = String(name || '').trim()
    if (!picked) return { ok: false, reason: 'no-mode' }
    if (dryRun) return { ok: true, dryRun: true, mode: picked }
    try {
      const res = await fetch(`${bodyUrl}/api/v1/mc/action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: picked }),
        signal: AbortSignal.timeout(Math.max(timeoutMs, 6000)),
      })
      let envelope = null
      try { envelope = await res.json() } catch { /* 非 JSON 当失败 */ }
      const stName = (envelope && envelope.state && (envelope.state.name || envelope.state.reason_name)) || ''
      // 异步切换会返回「进行中」(RUNNING) 而非 SUCCESS——这也算接受成功，只看是否明确失败。
      const failed = /FAILURE|INVALID|TIMEOUT|ERROR|NOT_FOUND|LOW_BATTERY|NO_TRANSFER/.test(String(stName))
      const okState = !failed
      const msg = (envelope && envelope.message) || ''
      const noPath = /不能从|先.*再|NO_TRANSFER_PATH|不能直接/.test(msg)
      return { ok: !!(res.ok && okState), mode: picked, noPath, reason: okState ? '' : (msg || `HTTP ${res.status}`) }
    } catch (error) {
      return { ok: false, mode: picked, reason: String((error && error.message) || error) }
    }
  }
  // 当前模式（从 system/state 读）。读不到返回 ''。
  async function readMode() {
    try {
      const res = await fetch(`${bodyUrl}/api/v1/system/state`, { signal: AbortSignal.timeout(timeoutMs) })
      if (!res.ok) return ''
      const j = await res.json()
      const a = j && j.data && j.data.action && j.data.action.current_action
      return a && a.name ? String(a.name) : ''
    } catch { return '' }
  }
  // 切换运动模式；被模式图拒绝（如 坐→走）时自动中转：先回站立再切目标。
  async function setMode(name) {
    const target = String(name || '').trim()
    if (!target) return { ok: false, reason: 'no-mode' }
    let r = await setModeOnce(target)
    if (!r.ok && (r.noPath || /不能/.test(r.reason || ''))) {
      const mid = await setModeOnce('BIPED_STAND_DEFAULT')
      if (mid.ok) {
        // 等它真的落到「位控站立」（过渡结束后再切目标），否则切走跑会被「正在切换」挡掉。
        for (let i = 0; i < 20; i++) {
          const m = await readMode()
          if (m === 'BIPED_STAND_DEFAULT') break
          await new Promise((r2) => setTimeout(r2, 300))
        }
        r = await setModeOnce(target)
      }
    }
    return r
  }

  // 读当前「上肢动作」在播什么（":8000 的 upper.playing"）。这是「动作做完没」的可靠信号。
  async function readPlaying() {
    try {
      const res = await fetch(`${bodyUrl}/api/v1/system/state`, { signal: AbortSignal.timeout(timeoutMs) })
      if (!res.ok) return null
      const j = await res.json()
      const upper = j && j.data && j.data.action && j.data.action.upper
      return upper && typeof upper.playing === 'string' ? upper.playing : null
    } catch { return null }
  }

  // 做一个固定手势（挥手/抱抱/鞠躬…）；默认等它「真播完」再回站立（不是死等固定秒数）。
  // 机器人端 play_gesture 会切到「走跑·上肢自由」并停在那儿原地踏步，所以播完要主动回站立。
  async function gesture(name, opts = {}) {
    const picked = String(name || '').trim()
    const returnToStand = opts.returnToStand !== false
    if (!picked || !GESTURE_NAMES.has(picked)) return { ok: false, reason: 'unknown-gesture', gesture: picked }
    if (dryRun) return { ok: true, dryRun: true, gesture: picked, returnToStand }
    try {
      const res = await fetch(`${bodyUrl}/api/v1/mc/gesture`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: picked }),
        signal: AbortSignal.timeout(Math.max(timeoutMs, 3000)),
      })
      let envelope = null
      try { envelope = await res.json() } catch { /* 非 JSON 当失败 */ }
      const okState = envelope && envelope.state && envelope.state.name === 'SUCCESS'
      if (!res.ok || (envelope && envelope.state && !okState)) {
        return { ok: false, gesture: picked, status: res.status, reason: (envelope && envelope.message) || 'body-rejected' }
      }
    } catch (error) {
      return { ok: false, gesture: picked, reason: String((error && error.message) || error) }
    }
    const result = { ok: true, gesture: picked }
    if (!returnToStand) return result
    // 等动作播完：轮询 upper.playing。
    //  · 见过它在播 -> 连续 2 次空即结束；
    //  · 从没见它在播（多半是冷启动时 play_gesture 内部切模式的等待吃掉了播放时间）-> 持续为空约 2.4s 就认为已做完，
    //    避免白等满兜底时长。
    await new Promise((r) => setTimeout(r, 300))
    const maxMs = Number(opts.maxMs) > 0 ? Number(opts.maxMs) : 10000
    const startedAt = Date.now()
    let sawPlaying = false
    let empties = 0
    while (Date.now() - startedAt < maxMs) {
      const p = await readPlaying()
      if (p) { sawPlaying = true; empties = 0 }
      else {
        empties += 1
        if (sawPlaying ? empties >= 2 : empties >= 6) break
      }
      await new Promise((r) => setTimeout(r, 400))
    }
    let back = { ok: false }
    for (let i = 0; i < 3; i++) {
      back = await setMode('BIPED_STAND_DEFAULT')
      if (back.ok) break
      await new Promise((r) => setTimeout(r, 500))
    }
    result.returned = back.ok
    if (!back.ok) result.returnedReason = back.reason
    return result
  }

  // 表情「留久一点」后回待机：约 15 秒没有新表情才回；期间有新表情就顺延，不会闪。
  let faceIdleTimer = null
  function scheduleFaceIdle(ms) {
    if (faceIdleTimer) clearTimeout(faceIdleTimer)
    faceIdleTimer = setTimeout(() => apply(NEUTRAL).catch(() => {}), Number(ms) > 0 ? Number(ms) : 15000)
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
      [/疑惑|奇怪|为什么|咋|嗯\?|诶\?|不懂|懵逼|什么|咦|哪|干嘛|谁|真的吗|怎么会/, 'curious'],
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
    gesture,
    setMode,
    readMode,
    scheduleFaceIdle,
    readPlaying,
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
