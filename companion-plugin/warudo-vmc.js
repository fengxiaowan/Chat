// Warudo 适配器（最小路径）：经 VMC 协议（UDP，公开标准，默认 127.0.0.1:39539）
// 把「小咪此刻的情绪」写成 Warudo 里角色的 BlendShape（表情）。
//
// 为什么用 VMC：Warudo 自带 Warudo.Plugins.VMC（VMCReceiver），是官方公开通道，
// 不需要装 BepInEx / 逆向私有端口。VMC 能驱动混合表情/口型/骨骼；
// 但「播放某段具名动画（挥手/坐下）」不属于 VMC 的强项，留给后续用 Warudo 自己的触发系统。
//
// 接口刻意做成和 body-sync.js 的 createBodySync 一致（apply/decideAndApply/scheduleFaceIdle/
// gesture/setMode/classify/decide），这样 index.js 的聊天逻辑无需为不同身体改两套写法。

import dgram from 'node:dgram'
import { createBodySync } from './body-sync.js'

// ---- OSC 1.0 编码（VMC 用 OSC 消息格式承载）----
// OSC string：内容 + 至少一个 \0，再补齐到 4 字节
function oscStr(s) {
  const body = Buffer.from(String(s), 'utf8')
  const len = body.length + 1
  const pad = (4 - (len % 4)) % 4
  return Buffer.concat([body, Buffer.alloc(1 + pad)])
}
function encodeOsc(address, args = []) {
  const parts = [oscStr(address)]
  const typetags = [','].concat(args.map((a) => a.type)).join('')
  parts.push(oscStr(typetags))
  for (const a of args) {
    if (a.type === 's') parts.push(oscStr(a.value))
    else if (a.type === 'i') { const b = Buffer.alloc(4); b.writeInt32BE(a.value | 0); parts.push(b) }
    else if (a.type === 'f') { const b = Buffer.alloc(4); b.writeFloatBE(Number(a.value) || 0); parts.push(b) }
  }
  return Buffer.concat(parts)
}

// ---- 情绪 → Warudo 角色 BlendShape ----
// 关键：当前场景角色是 Sameko Saba（Warudo 工作坊模型），它不是 VRM0 的
// Joy/Angry/Sorrow/Fun 那套，而是完整的 ARKit / PerfectSync 命名（52 个
// mouthSmileLeft/Right、browDownLeft/Right、eyeBlinkLeft/Right、jawOpen …）。
// 上一轮发 Joy/Angry/Sorrow/Fun，模型没有这些 blendshape，Warudo 收到即丢，
// 所以脸一点没变。这里全部改用 ARKit 名，才能被 Saba 真实接住。
//
// 做法：每个情绪写成「基准名 + 权重」，对称的（mouthSmile / browDown …）在发送
// 时自动展开成 Left/Right 两个，非对称的（jawOpen / browInnerUp …）原样发送。
const SYM = {
  mouthSmile: ['mouthSmileLeft', 'mouthSmileRight'],
  mouthFrown: ['mouthFrownLeft', 'mouthFrownRight'],
  browOuterUp: ['browOuterUpLeft', 'browOuterUpRight'],
  browDown: ['browDownLeft', 'browDownRight'],
  eyeWide: ['eyeWideLeft', 'eyeWideRight'],
  eyeSquint: ['eyeSquintLeft', 'eyeSquintRight'],
  cheekSquint: ['cheekSquintLeft', 'cheekSquintRight'],
  mouthPress: ['mouthPressLeft', 'mouthPressRight'],
  mouthStretch: ['mouthStretchLeft', 'mouthStretchRight'],
  noseSneer: ['noseSneerLeft', 'noseSneerRight'],
  mouthUpperUp: ['mouthUpperUpLeft', 'mouthUpperUpRight'],
  mouthLowerDown: ['mouthLowerDownLeft', 'mouthLowerDownRight'],
  mouthDimple: ['mouthDimpleLeft', 'mouthDimpleRight'],
  eyeLookDown: ['eyeLookDownLeft', 'eyeLookDownRight'],
  eyeLookUp: ['eyeLookUpLeft', 'eyeLookUpRight'],
  eyeLookIn: ['eyeLookInLeft', 'eyeLookInRight'],
  eyeLookOut: ['eyeLookOutLeft', 'eyeLookOutRight'],
}
// 情绪 → 基准表情（未展开的对称名）。空对象 = 回自然脸。
const EMOTION_FACE = {
  // 开心系
  // 开心：眼睛弯+脸颊上提+张嘴露笑+抬眉——嘴、眼、眉一起动，才在脸上看得出来。
  happy: { mouthSmile: 0.95, cheekSquint: 0.7, eyeSquint: 0.6, jawOpen: 0.18, browInnerUp: 0.25, browOuterUp: 0.25 },
  smile: { mouthSmile: 0.5, cheekSquint: 0.35, eyeSquint: 0.2 },
  laugh: { mouthSmile: 1, jawOpen: 0.55, eyeSquint: 0.7, cheekSquint: 0.7, browInnerUp: 0.2 },
  giggle: { mouthSmile: 0.9, jawOpen: 0.35, eyeSquint: 0.65, cheekSquint: 0.6 },
  cheer: { mouthSmile: 0.95, jawOpen: 0.35, browOuterUp: 0.4, cheekSquint: 0.6, eyeSquint: 0.4 },
  excited: { mouthSmile: 0.9, jawOpen: 0.3, browOuterUp: 0.45, eyeWide: 0.45, cheekSquint: 0.4 },
  joyful: { mouthSmile: 0.8, cheekSquint: 0.45, eyeSquint: 0.2 },
  joyride: { mouthSmile: 0.8, jawOpen: 0.3, eyeWide: 0.3 },
  sparkle: { mouthSmile: 0.7, eyeWide: 0.4, browOuterUp: 0.3 },
  starstruck: { mouthSmile: 0.6, eyeWide: 0.5, browInnerUp: 0.3, jawOpen: 0.2 },
  love: { mouthSmile: 0.6, cheekSquint: 0.4, eyeSquint: 0.3, browInnerUp: 0.15 },
  kiss: { mouthPucker: 0.6, mouthSmile: 0.3, eyeSquint: 0.2 },
  cute: { mouthSmile: 0.55, cheekSquint: 0.4, eyeSquint: 0.25 },
  clingy: { mouthSmile: 0.6, browInnerUp: 0.3, eyeSquint: 0.2 },
  touched: { mouthSmile: 0.4, browInnerUp: 0.35, eyeSquint: 0.2 },
  relieved: { mouthSmile: 0.45, eyeSquint: 0.3, browInnerUp: 0.1 },
  // 难过系
  // 难过：内眉上抬（八字眉）+嘴角明显下压+眼周收紧——眉和嘴一起垮下去。
  sad: { mouthFrown: 0.85, browInnerUp: 0.8, browDown: 0.2, eyeSquint: 0.25 },
  crying: { mouthFrown: 0.95, browInnerUp: 0.95, eyeSquint: 0.6, mouthStretch: 0.3, jawOpen: 0.15 },
  wronged: { mouthFrown: 0.8, browInnerUp: 0.9, eyeSquint: 0.35 },
  lonely: { mouthFrown: 0.7, browInnerUp: 0.7, eyeSquint: 0.2 },
  sigh: { mouthFrown: 0.3, browInnerUp: 0.25, jawOpen: 0.15 },
  heartache: { mouthFrown: 0.6, browInnerUp: 0.5 },
  // 生气系
  // 生气：重压眉+皱鼻+噘嘴/咬牙——最明显的其实是「皱眉压下来」。
  angry: { browDown: 1.0, noseSneer: 0.55, mouthPress: 0.6, mouthFrown: 0.35, eyeSquint: 0.3 },
  huff: { browDown: 0.85, mouthPress: 0.55, noseSneer: 0.45 },
  annoyed: { browDown: 0.6, mouthPress: 0.4, noseSneer: 0.2 },
  disgusted: { noseSneer: 0.6, browDown: 0.5, mouthUpperUp: 0.4, mouthPress: 0.3 },
  determined: { browDown: 0.6, mouthPress: 0.45, eyeSquint: 0.2 },
  focused: { browDown: 0.5, mouthPress: 0.35, eyeSquint: 0.25 },
  fighting: { browDown: 0.7, mouthPress: 0.5, jawOpen: 0.15 },
  effort: { browDown: 0.5, mouthPress: 0.4, jawOpen: 0.2 },
  // 惊讶系
  surprised: { browInnerUp: 0.9, browOuterUp: 0.9, eyeWide: 0.9, jawOpen: 0.5 },
  shocked: { browInnerUp: 1, browOuterUp: 1, eyeWide: 1, jawOpen: 0.7, mouthStretch: 0.2 },
  // 疑惑：不依赖「单侧挑眉/单侧压眉」这种在 Saba 上很弱的通道。
  // 改用「双眼内眉一起抬 + 眯眼加重 + 微微嘟嘴 + 轻张嘴」——「嗯？」的那种脸。
  curious: { browInnerUp: 0.7, eyeSquint: 0.55, mouthPucker: 0.32, mouthPress: 0.2, jawOpen: 0.12 },
  puzzled: { browInnerUp: 0.7, eyeSquint: 0.55, mouthPucker: 0.32, jawOpen: 0.12 },
  confused: { browInnerUp: 0.6, eyeSquint: 0.45, mouthPucker: 0.3, jawOpen: 0.1 },
  doubtful: { browInnerUp: 0.55, eyeSquint: 0.4, mouthPucker: 0.25 },
  speechless: { browDown: 0.25, mouthPress: 0.3 },
  deadpan: { browDown: 0.2, mouthPress: 0.2 },
  sideeye: { eyeLookIn: 0.4, mouthPress: 0.15 },
  // 害羞 / 紧张系
  shy: { mouthSmile: 0.4, cheekSquint: 0.3, eyeLookDown: 0.3, browInnerUp: 0.2 },
  awkward: { mouthSmile: 0.25, browDownLeft: 0.2, eyeLookIn: 0.15 },
  nervous: { eyeWide: 0.6, browInnerUp: 0.5, mouthStretch: 0.3 },
  scared: { eyeWide: 0.8, browInnerUp: 0.6, mouthStretch: 0.35 },
  ouch: { eyeSquint: 0.5, browDown: 0.3, mouthStretch: 0.3 },
  sick: { mouthFrown: 0.3, browInnerUp: 0.35, eyeSquint: 0.3 },
  // 困倦系
  sleepy: { eyeSquint: 0.3, jawOpen: 0.25, browInnerUp: 0.15 },
  drowsy: { eyeSquint: 0.25, jawOpen: 0.2 },
  exhausted: { eyeSquint: 0.3, jawOpen: 0.3, browInnerUp: 0.25 },
  yawn: { jawOpen: 0.7, eyeSquint: 0.5 },
  low_battery: { eyeSquint: 0.3, browInnerUp: 0.2 },
  woozy: { eyeLookUp: 0.3, mouthFrown: 0.2 },
  stretch: { jawOpen: 0.4, eyeSquint: 0.4 },
  stretch_shiver: { jawOpen: 0.3, browInnerUp: 0.3, mouthStretch: 0.2 },
  shiver: { browInnerUp: 0.3, mouthStretch: 0.3, eyeSquint: 0.2 },
  // 得意 / 俏皮系
  smug: { mouthSmileLeft: 0.6, mouthSmileRight: 0.25, browOuterUp: 0.25, eyeSquint: 0.2 },
  proud: { mouthSmile: 0.55, browOuterUp: 0.35, eyeSquint: 0.15 },
  tease: { mouthSmileLeft: 0.6, mouthSmileRight: 0.3, browOuterUp: 0.2 },
  mischief: { mouthSmileLeft: 0.55, mouthSmileRight: 0.3, browOuterUp: 0.2, eyeSquint: 0.2 },
  wink: { eyeBlinkLeft: 1, mouthSmile: 0.4, cheekSquint: 0.2 },
  pout: { mouthFrown: 0.4, mouthPucker: 0.45, browDown: 0.2 },
  cat: { mouthSmile: 0.4, cheekSquint: 0.4, noseSneer: 0.1 },
  greedy: { mouthSmile: 0.45, browOuterUp: 0.2, mouthDimple: 0.2 },
  // 其它
  singing: { jawOpen: 0.45, mouthSmile: 0.4 },
  shout: { jawOpen: 0.6, browDown: 0.4, eyeWide: 0.3 },
  whisper: { mouthPucker: 0.3, mouthSmile: 0.2 },
  petted: { mouthSmile: 0.5, cheekSquint: 0.35, eyeSquint: 0.3, browInnerUp: 0.15 },
  dancing: { mouthSmile: 0.5, jawOpen: 0.15, cheekSquint: 0.3 },
  thinking: { browDown: 0.2, mouthPress: 0.2, eyeLookUp: 0.15 },
  listening: { mouthSmile: 0.15 },
  working: { browDown: 0.4, mouthPress: 0.3, eyeSquint: 0.15 },
  done: { mouthSmile: 0.3 },
  woken: { eyeWide: 0.3, jawOpen: 0.15 },
  waking: { eyeSquint: 0.2, jawOpen: 0.1 },
  calm: {}, idle: {}, neutral: {},
}
// 把「基准名」展开成 ARKit 的 Left/Right（对称）或原样保留（非对称）。
function expandFace(partial) {
  const out = {}
  for (const [k, v] of Object.entries(partial || {})) {
    const w = Number(v) || 0
    if (SYM[k]) for (const n of SYM[k]) out[n] = w
    else out[k] = w
  }
  return out
}

// ---------------------------------------------------------------------------
// 混合方案（当前默认，给标准 VRM 角色如 Shipilka 用）：
//   1) 能直接用的「成品预设」只有 4 个标准表情 —— Joy / Angry / Sorrow / Fun（+ Neutral）。
//      实测 VMC 能整体驱动这 4 个，脸是画师做好的成品，最好看。
//   2) 该模型还有一批手绘特效表情（Gao 星星眼 / Cry 泪 / Awawa 慌 / Doya 得意 …），
//      但它们靠「特效开关/泪滴」实现，VMC 推不动（实测没反应），所以不用。
//   3) 没有对应成品预设的情绪（惊讶/害羞/疑惑/困/得意…），改用「原始肌肉」现拼——
//      实测 VMC 推原始肌肉是通的（睁眼/皱眉/抬眉/张嘴都有效）。
// 一句话：能用预设的用预设，没有的用肌肉拼。
const PRESET_FACE = {
  // 开心系 → Joy
  smile: 'Joy', happy: 'Joy', laugh: 'Joy', giggle: 'Joy', cheer: 'Joy', excited: 'Joy',
  joyful: 'Joy', joyride: 'Joy', love: 'Joy', kiss: 'Joy', cute: 'Joy', touched: 'Joy',
  relieved: 'Joy', singing: 'Joy', petted: 'Joy', dancing: 'Joy',
  // 调皮 → Fun
  fun: 'Fun', wink: 'Fun', tease: 'Fun', mischief: 'Fun',
  // 难过系 → Sorrow
  sad: 'Sorrow', wronged: 'Sorrow', lonely: 'Sorrow', crying: 'Sorrow', sigh: 'Sorrow',
  heartache: 'Sorrow', exhausted: 'Sorrow', sick: 'Sorrow',
  // 生气系 → Angry
  angry: 'Angry', huff: 'Angry', annoyed: 'Angry', disgusted: 'Angry', determined: 'Angry',
  focused: 'Angry', fighting: 'Angry', effort: 'Angry', shout: 'Angry', ouch: 'Angry',
  // 平静/听 → Neutral
  calm: 'Neutral', idle: 'Neutral', neutral: 'Neutral', deadpan: 'Neutral', speechless: 'Neutral',
  thinking: 'Neutral', listening: 'Neutral',
}

// style: 'vrm'（默认：预设优先，缺则肌肉拼）| 'arkit'（纯肌肉，给无具名表情的模型用）
function faceFor(name, style) {
  const key = String(name || '').toLowerCase()
  if (style === 'arkit') {
    const preset = EMOTION_FACE[key]
    return expandFace(preset === undefined ? { mouthSmile: 0.35, cheekSquint: 0.2 } : preset)
  }
  // 1) 有成品预设就整体触发
  const preset = PRESET_FACE[key]
  if (preset) return { [preset]: 1 }
  // 2) 没预设 → 用原始肌肉拼（惊讶/害羞/疑惑/困/得意/撒娇/鼓脸/晕 等）
  const muscle = EMOTION_FACE[key]
  if (muscle !== undefined) return expandFace(muscle)
  // 3) 完全不认识 → 中立
  return { Neutral: 1 }
}

export function createWarudoVmc(options = {}) {
  const host = String(options.host || process.env.WARUDO_VMC_HOST || '127.0.0.1')
  const port = Number(options.port || process.env.WARUDO_VMC_PORT || 39539)
  const dryRun = !!options.dryRun
  // 发送风格：默认 'vrm'（发角色自带的具名预设表情）；'arkit' 为旧的拼肌肉方式。
  const faceStyle = String(options.faceStyle || process.env.WARUDO_FACE_STYLE || 'vrm').toLowerCase() === 'arkit' ? 'arkit' : 'vrm'
  const classifier = createBodySync({ dryRun: true }) // 复用同一套情绪分类器（纯本地）

  let sock = null
  function socket() {
    if (!sock) sock = dgram.createSocket('udp4')
    return sock
  }
  function send(buf) {
    if (dryRun) return Promise.resolve()
    return new Promise((resolve) => {
      try {
        socket().send(buf, port, host, () => resolve())
      } catch { resolve() }
    })
  }
  // 关键事实（实测踩过的坑）：VMC 面捕是「每帧连续喂数据」的协议。
  // 只发一两遍就停，Warudo 会立刻判定追踪中断、把脸重置回默认——所以之前
  // 发完脸一闪就没、甚至看不到。正确做法是持续以 ~30Hz 把「当前该显示的表情」
  // 反复发过去，直到换下一张脸或淡回中立。这里用一个常驻发送循环实现。
  //
  // 每次 tick 都发「完整一份」当前表情涉及的 blendshape（含归零项），这样即使
  // 丢包下一帧也会补上；同时从笑切到难过时，上一张用到的嘴角/脸颊会被发 0 收回。
  const ALL_ARKIT = Object.values(SYM).flat().concat([
    'browInnerUp', 'jawForward', 'jawLeft', 'jawRight', 'jawOpen', 'mouthClose',
    'mouthFunnel', 'mouthLeft', 'mouthRight', 'mouthRollLower', 'mouthRollUpper',
    'mouthShrugLower', 'mouthShrugUpper', 'mouthPucker', 'tongueOut',
  ])
  const TICK_MS = 33 // ~30fps
  let target = {} // 当前想显示的表情（名字→权重）
  let cur = {} // 本帧实际发送的值（用于淡入淡出插值）
  let loopTimer = null
  let loopBusy = false
  let idleAt = 0 // 到点后开始淡回中立

  function normalize(weights) {
    const out = {}
    for (const [k, v] of Object.entries(weights || {})) {
      const w = Number(v) || 0
      if (w > 0.0001) out[k] = Math.max(w, 1) <= 1 ? Math.min(1, w) : w // 预设整体 1.0
    }
    return out
  }

  // 把 cur 朝 target 插值；返回本帧要发送的完整集合（含需要归零的名字）。
  function stepWeights() {
    const keys = new Set([...Object.keys(cur), ...Object.keys(target)])
    const next = {}
    for (const k of keys) {
      const from = cur[k] || 0
      const to = target[k] || 0
      const v = from + (to - from) * 0.35 // 平滑过渡，约 5~6 帧到位
      if (v > 0.001 || to > 0) next[k] = v
      else next[k] = 0
    }
    return next
  }

  async function tick() {
    if (dryRun) return
    if (idleAt && Date.now() >= idleAt) {
      target = {}
      idleAt = 0
    }
    const sendVals = stepWeights()
    cur = sendVals
    const names = Object.keys(sendVals)
    if (names.length) {
      await send(encodeOsc('/VMC/Ext/T', [{ type: 'f', value: Date.now() / 1000 }]))
      for (const n of names) {
        await send(encodeOsc('/VMC/Ext/Blend/Val', [{ type: 's', value: n }, { type: 'f', value: sendVals[n] }]))
      }
      await send(encodeOsc('/VMC/Ext/Blend/Apply', []))
    }
  }

  function ensureLoop() {
    if (loopTimer || dryRun) return
    loopTimer = setInterval(async () => {
      if (loopBusy) return
      loopBusy = true
      try { await tick() } catch {} finally { loopBusy = false }
    }, TICK_MS)
    if (loopTimer.unref) loopTimer.unref()
  }

  let lastApplied = ''
  async function apply(name) {
    const key = String(name || '').toLowerCase().trim() || 'idle'
    target = normalize(faceFor(key, faceStyle))
    idleAt = 0
    lastApplied = key
    ensureLoop()
    if (dryRun) {
      cur = target
    } else {
      // 立刻推一帧，别等 33ms，让手感更快
      try { await tick() } catch {}
    }
    return { ok: true, expression: key, engine: 'warudo-vmc', dryRun: dryRun || undefined }
  }

  // 表情「留久一点」再回自然：到点后不再保持 target，发送循环会把脸平滑淡回中立。
  let faceIdleTimer = null
  function scheduleFaceIdle(ms) {
    if (faceIdleTimer) clearTimeout(faceIdleTimer)
    const wait = Number(ms) > 0 ? Number(ms) : 15000
    faceIdleTimer = setTimeout(() => {
      target = {}
      idleAt = 0
      lastApplied = 'idle'
      ensureLoop()
    }, wait)
    if (faceIdleTimer.unref) faceIdleTimer.unref()
  }

  // VMC 不负责「播放具名动画」：这些先明确不支持，避免假装能做到。
  async function gesture() { return { ok: false, reason: 'warudo-gesture-not-wired-yet' } }
  async function setMode() { return { ok: false, reason: 'warudo-mode-not-wired-yet' } }
  async function readPlaying() { return null }
  async function readMode() { return 'WARUDO' }

  const classify = (text) => classifier.classify(text)
  const decide = (reply, user) => classifier.decide(reply, user)
  async function decideAndApply(input) {
    const reply = typeof input === 'string' ? input : (input && input.reply) || ''
    const user = typeof input === 'string' ? '' : (input && input.user) || ''
    if (!String(reply).trim()) return { ok: false, reason: 'empty-reply' }
    return apply(decide(reply, user))
  }

  return {
    kind: 'warudo',
    host, port,
    apply, gesture, setMode, readPlaying, readMode,
    scheduleFaceIdle, classify, decide, decideAndApply,
    get lastApplied() { return lastApplied },
    _encodeOsc: encodeOsc, // 供测试
    close() { try { if (loopTimer) clearInterval(loopTimer) } catch {} loopTimer = null; if (faceIdleTimer) { try { clearTimeout(faceIdleTimer) } catch {} faceIdleTimer = null } try { sock && sock.close() } catch {} sock = null },
  }
}

// ---- CLI 自测 ----
// node warudo-vmc.js --self-test        # 只打印编码出的字节
// node warudo-vmc.js --text "好开心呀"   # 走一遍分类+发送
const isMain = (() => { try { return import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).href } catch { return false } })()
if (isMain) {
  const args = process.argv.slice(2)
  if (args.includes('--self-test')) {
    const b = encodeOsc('/VMC/Ext/Blend/Val', [{ type: 's', value: 'Joy' }, { type: 'f', value: 1 }])
    console.log('bytes:', b.toString('hex'))
    console.log('ascii:', b.toString('latin1'))
  } else {
    const ti = args.indexOf('--text')
    const text = ti >= 0 ? args[ti + 1] : (args.find((a) => !a.startsWith('--')) || '好开心呀')
    const w = createWarudoVmc({ dryRun: args.includes('--dry-run') })
    w.decideAndApply({ reply: text }).then((r) => { console.log(JSON.stringify(r)); w.close() })
  }
}
