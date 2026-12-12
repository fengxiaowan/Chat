// chill 身体：把小咪的一句话，翻译成《Chill with You》里聪音的一个动作。
//
// 跟 warudo / 小小白 是同一层抽象：只暴露 apply / decideAndApply / scheduleFaceIdle，
// 由 chat() 在每轮回复后调用；任何失败都被吞掉，绝不拖慢聊天。
//
// 依赖游戏侧的 ChillBody 插件：GET http://127.0.0.1:39540/say?emotion=<类别>
// 游戏只接受 19 个类别（Idle/Happy/Fun/Agree/Understand/Confused/Sad/Shy/Angry/
// Surprise/Think/Curious/Excited/Relaxed/Tired/Sleepy/Nervous/Working/Greeting）。

const EMOTIONS = [
  'Idle', 'Happy', 'Fun', 'Agree', 'Understand', 'Confused', 'Sad', 'Shy', 'Angry',
  'Surprise', 'Think', 'Curious', 'Excited', 'Relaxed', 'Tired', 'Sleepy', 'Nervous',
  'Working', 'Greeting',
]
const EMOTION_SET = new Set(EMOTIONS.map((e) => e.toLowerCase()))

// 小小白那 88 个表情代码 → 游戏的 19 个类别。没列到的一律落 Idle。
const FACE_MAP = {
  idle: 'Idle', deadpan: 'Idle', cool: 'Idle', calm: 'Relaxed',

  smile: 'Happy', happy: 'Happy', cute: 'Happy', petted: 'Happy', joyride: 'Happy',
  laugh: 'Fun', giggle: 'Fun', tease: 'Fun', mischief: 'Fun', smug: 'Fun',
  cat: 'Fun', greedy: 'Fun', sparkle: 'Excited',

  cheer: 'Excited', excited: 'Excited', proud: 'Excited', dancing: 'Excited',
  dashing: 'Excited', fighting: 'Excited',

  surprise: 'Surprise', shocked: 'Surprise', starstruck: 'Surprise',
  ko: 'Surprise', woken: 'Surprise', waking: 'Surprise',

  thinking: 'Think', idea: 'Think',
  confused: 'Confused', doubtful: 'Confused', sideeye: 'Confused',
  dizzy: 'Confused', speechless: 'Confused',

  shy: 'Shy', love: 'Shy', touched: 'Shy', clingy: 'Shy', kiss: 'Shy', gazing: 'Shy',

  sad: 'Sad', wronged: 'Sad', crying: 'Sad', lonely: 'Sad', ouch: 'Sad', pleading: 'Sad',

  angry: 'Angry', annoyed: 'Angry', pout: 'Angry', huff: 'Angry', disgusted: 'Angry',
  shout: 'Angry',

  nervous: 'Nervous', scared: 'Nervous', awkward: 'Nervous', busted: 'Nervous',
  whisper: 'Nervous',

  sleepy: 'Sleepy', drowsy: 'Sleepy', sleeping: 'Sleepy', dreaming: 'Sleepy',
  charging: 'Sleepy',

  yawn: 'Tired', bored: 'Tired', exhausted: 'Tired', low_battery: 'Tired',
  woozy: 'Tired', sick: 'Tired', sigh: 'Tired', stretch_shiver: 'Tired',

  stretch: 'Relaxed', relieved: 'Relaxed', content: 'Relaxed',

  working: 'Working', focused: 'Working', effort: 'Working',

  curious: 'Curious', peek: 'Curious', observe: 'Curious',

  listening: 'Agree', determined: 'Agree', done: 'Agree',
}

// 没有表情代码时，按文字兜底。顺序即优先级。
const TEXT_RULES = [
  [/哈哈|嘿嘿|笑死|好笑|逗|忍不住笑/, 'Fun'],
  [/太好了|好耶|开心|高兴|喜欢|棒|厉害|夸|奖励/, 'Happy'],
  [/抱抱|蹭|黏|爱你|想你|害羞|不好意思|脸红/, 'Shy'],
  [/难过|伤心|委屈|想哭|哭了|失落|孤单|难受/, 'Sad'],
  [/生气|讨厌|烦|哼|不理你|过分/, 'Angry'],
  [/困|睡|熬夜|好累|疲惫|撑不住|哈欠/, 'Tired'],
  [/伸个懒腰|放松|歇会|休息|深呼吸|舒服/, 'Relaxed'],
  [/咦|诶|好奇|为什么|竟然|居然/, 'Curious'],
  [/紧张|害怕|不敢|担心|慌|手心出汗/, 'Nervous'],
  [/真的吗|惊讶|没想到|天啊|居然会/, 'Surprise'],
  [/加油|一起|继续|没问题|交给我|可以|好的/, 'Agree'],
  [/想想|考虑|琢磨|让我想|思考/, 'Think'],
  [/不懂|困惑|迷惑|奇怪|搞不清/, 'Confused'],
  [/打字|写|干活|专注|忙|做完了/, 'Working'],
  [/嗨|你好|早安|晚上好|回来了|我在这/, 'Greeting'],
]

// 小小白那套手势代码 → 游戏的 19 个类别。
// 用户明确说「挥个手」「点个头」时走这条路，优先级高于按文字猜。
const GESTURE_MAP = {
  wave: 'Greeting', wave_both: 'Greeting', bye: 'Greeting', come_here: 'Greeting',
  nod: 'Understand', bow: 'Agree', salute: 'Agree',
  no: 'Confused', scratch_head: 'Confused', shrug: 'Confused',
  happy: 'Happy', clap: 'Fun',
  cheer: 'Excited', dance: 'Excited', excited: 'Excited', flex: 'Excited',
  fist_pump: 'Excited', victory: 'Excited',
  heart: 'Shy', hug: 'Shy', shy: 'Shy',
  angry_hips: 'Angry', angry_fists: 'Angry',
  think: 'Think', look_around: 'Curious', point: 'Curious',
  stretch: 'Relaxed', yawn: 'Sleepy', stretch_shiver: 'Tired', facepalm: 'Tired',
  sad: 'Sad', scared: 'Nervous', surprised: 'Surprise',
}

function mapFace(name) {
  const n = String(name || '').trim().toLowerCase()
  if (!n) return ''
  if (EMOTION_SET.has(n)) {
    return EMOTIONS.find((e) => e.toLowerCase() === n)
  }
  return FACE_MAP[n] || ''
}

function classify(text) {
  const s = String(text || '')
  if (!s) return ''
  for (const [re, emotion] of TEXT_RULES) if (re.test(s)) return emotion
  return ''
}

export function createChillBody(options = {}) {
  const host = String(options.host || '127.0.0.1')
  const port = Number(options.port) > 0 ? Number(options.port) : 39540
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 1200
  const base = `http://${host}:${port}`

  let lastEmotion = ''
  let lastError = ''
  // 显式手势发出去之后的「静默窗口」。
  // 为什么需要：index.js 在 gesture() 之后紧接着还会调一次 driveFace()，
  // 那一路会按回复文字猜表情再发一次 /say，后到的请求直接把手势覆盖掉。
  // 用户看到的就是「让她挥手，结果做的是 happy」。
  // 所以手势必须在**同步阶段**就把这个窗口立起来，挡住同一轮的表情。
  const GESTURE_HOLD_MS = 2000
  let gestureHoldUntil = 0

  async function send(emotion, opts = {}) {
    if (!emotion) return { ok: false, reason: 'no-emotion' }
    try {
      // queue=0：她不在椅子上就跳过这个动作，不排队。
      // 排队会让动作几十秒后才冒出来，跟刚说完的话完全脱节。
      // now=1：显式手势用，跳过「她是否方便」的检查，说了就一定要做出来。
      const q = `?emotion=${encodeURIComponent(emotion)}&queue=0${opts.now ? '&now=1' : ''}`
      const res = await fetch(`${base}/say${q}`, {
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      lastEmotion = emotion
      lastError = ''
      return { ok: true, expression: emotion }
    } catch (error) {
      lastError = String((error && error.message) || error)
      return { ok: false, reason: lastError }
    }
  }

  // 手势代码（小小白那 34 个）→ 游戏 19 个类别。
  // 未命中返回 skipped，让上层那一路表情继续生效，不要静默吞掉。
  async function runGesture(name) {
    const code = String(name || '').trim().toLowerCase()
    const emotion = GESTURE_MAP[code]
    if (!emotion) return { ok: true, skipped: true, reason: 'no-map', gesture: code }

    // 先立窗口再发请求：必须在第一个 await 之前同步设置，
    // 否则同一轮的 driveFace() 会抢在前面把表情发出去。
    const prevHold = gestureHoldUntil
    gestureHoldUntil = Date.now() + GESTURE_HOLD_MS

    // 这里不传 now=1：接管模式下她一直是冻结状态，游戏侧 CanReact() 直接为真，
    // 手势必然播得出来，不需要强制插队。
    const r = await send(emotion)
    if (!r.ok) gestureHoldUntil = prevHold   // 发失败就放开，别把表情也堵死
    return { ...r, expression: emotion, via: 'gesture', gesture: code }
  }

  return {
    kind: 'chill',

    // 模型给了明确表情代码
    async apply(name) {
      if (Date.now() < gestureHoldUntil) {
        return { ok: true, skipped: true, reason: 'gesture-hold', via: 'face' }
      }
      const emotion = mapFace(name) || 'Idle'
      const r = await send(emotion)
      return { ...r, expression: emotion, via: 'face' }
    },

    // 没有代码，按文字猜
    async decideAndApply({ reply, user } = {}) {
      if (Date.now() < gestureHoldUntil) {
        return { ok: true, skipped: true, reason: 'gesture-hold', via: 'classify' }
      }
      const emotion = classify(reply) || classify(user) || 'Idle'
      const r = await send(emotion)
      return { ...r, expression: emotion, via: 'classify' }
    },

    // 游戏里动作是一次性的，播完自己回到原状态，不需要定时复位
    async scheduleFaceIdle() {
      return { ok: true, skipped: true }
    },

    // 游戏没有「持续姿态」这回事，走/坐/躺一律忽略，只保留表情这一路
    async setMode() {
      return { ok: true, skipped: true }
    },

    // 显式手势：用户说「挥个手」「点个头」，或模型给了 gesture 代码
    async gesture(name) {
      return runGesture(name)
    },

    async ping() {
      try {
        const res = await fetch(`${base}/ping`, { signal: AbortSignal.timeout(timeoutMs) })
        const data = await res.json()
        return { ok: true, data }
      } catch (error) {
        return { ok: false, reason: String((error && error.message) || error) }
      }
    },

    get lastEmotion() { return lastEmotion },
    get lastError() { return lastError },
  }
}

export { EMOTIONS, FACE_MAP, GESTURE_MAP }
