// 微信语音输入按键桥（Windows）
//
// 网页没法「调用」微信的语音输入——它没有接口，只有一套注册在系统里的全局热键。
// 所以这里的思路不是自己做录音识别，而是**替用户按下那个键**：
// 长按输入框 → 按下 Ctrl+Win → 微信开始录音识别 → 松手 → 松开按键 → 文字进输入框。
//
// 好处是录音和识别全程在微信进程里跑，我们不碰麦克风、不碰模型、不碰任何权限，
// 识别质量就是用户平时用惯的那一个。
//
// 一个常驻的 PowerShell 进程负责真正发键（SendInput 要 P/Invoke，Node 自己做不了）。
// 常驻而不是每次 spawn，是因为 PowerShell 冷启动 + Add-Type 编译要几百毫秒，
// 那个延迟会直接叠在「按下到开始录音」的体感上。

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const PS1 = fileURLToPath(new URL('./voice-key.ps1', import.meta.url))

// 兜底：按下之后一直没有收到松开（鼠标移出窗口、页面切走、前端崩了），
// 到点强制松开。否则 Win 键会一直处于按下状态，开始菜单会乱弹。
// 长按和点按给不同的上限：点按要能说完整段话，长按不该拖太久。
const MAX_HOLD_MS = 20000
const MAX_TAP_MS = 120000
const ACK_TIMEOUT_MS = 3000

let child = null
let starting = null
// null = 没在录；'hold' = 长按输入框（松手结束）；'tap' = 点按钮开始（再点一次结束）
let mode = null
let safetyTimer = null
const waiters = []

function failAll(err) {
  while (waiters.length) {
    const w = waiters.shift()
    try { w(err) } catch {}
  }
}

function ensure() {
  if (child && child.xmBooted) return Promise.resolve()
  if (starting) return starting

  starting = new Promise((resolve, reject) => {
    let proc
    try {
      proc = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS1], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      starting = null
      reject(error)
      return
    }

    proc.xmBooted = false
    let buf = ''
    let settled = false
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', (chunk) => {
      buf += chunk
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        buf = buf.slice(i + 1)
        // 第一行是启动握手（ping 的回执），不代表任何真实命令完成
        if (!proc.xmBooted) {
          proc.xmBooted = true
          settled = true
          resolve()
          continue
        }
        const w = waiters.shift()
        if (w) w(null)
      }
    })

    // stderr 里是 Add-Type 的编译错误之类，收着不打断，但要知道它存在
    proc.stderr.setEncoding('utf8')
    proc.stderr.on('data', () => {})

    proc.on('error', (error) => {
      if (!settled) { settled = true; starting = null; reject(error) }
    })

    proc.on('exit', () => {
      child = null
      starting = null
      mode = null
      if (safetyTimer) { clearTimeout(safetyTimer); safetyTimer = null }
      failAll(new Error('按键桥已退出'))
      if (!settled) { settled = true; reject(new Error('按键桥启动失败')) }
    })

    child = proc
    proc.stdin.write('ping\n')
  })

  return starting
}

function write(cmd) {
  return ensure().then(() => new Promise((resolve, reject) => {
    if (!child) return reject(new Error('按键桥未就绪'))
    const timer = setTimeout(() => reject(new Error('按键桥无响应')), ACK_TIMEOUT_MS)
    waiters.push((err) => {
      clearTimeout(timer)
      if (err) reject(err)
      else resolve()
    })
    child.stdin.write(cmd + '\n')
  }))
}

export function voiceKeyMode() {
  return mode
}

export function voiceKeyHolding() {
  return mode === 'hold'
}

// kind: 'hold'（长按输入框）| 'tap'（点按钮开始）
// 两者发的都是同一套 Ctrl+Win，只是兜底时长不同。
async function press(kind) {
  if (mode) return { ok: true, mode, already: true }

  mode = kind
  try {
    await write('down')
  } catch (error) {
    mode = null
    throw error
  }
  if (safetyTimer) clearTimeout(safetyTimer)
  safetyTimer = setTimeout(() => {
    safetyTimer = null
    voiceKeyUp().catch(() => {})
  }, kind === 'tap' ? MAX_TAP_MS : MAX_HOLD_MS)
  return { ok: true, mode }
}

export async function voiceKeyDown() {
  return press('hold')
}

export async function voiceKeyTap() {
  return press('tap')
}

export async function voiceKeyUp() {
  if (safetyTimer) { clearTimeout(safetyTimer); safetyTimer = null }
  if (!mode) return { ok: true, mode: null, already: true }
  mode = null
  await write('up')
  return { ok: true, mode: null }
}

// 进程退出前把键松开，别把 Win 留在按下状态
export function voiceKeyShutdown() {
  try { if (child) child.stdin.write('quit\n') } catch {}
  try { if (child) child.kill() } catch {}
}
