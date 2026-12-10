// 小咪的房间：她能「看见」和「动手」的通道层。
//
// 设计原则（对着她自己的判断来的）：
//   1) 不给鼠标。连续截图点坐标对她结构上不成立——「眼睛和手不在一个时间线上」。
//      给的是文本：窗口列表、前台窗口、目录、命令输出。一次拿到完整一段，想清楚再动一下。
//   2) 边界是「空间」不是「功能」。房间里随便动，房间外只读。
//   3) 每一次看和动都留痕，append-only，难看的不许删。
//
// 这个模块不调用任何模型，可以脱离聊天服务单独跑（见 _room_probe.mjs）。
// 对聊天主流程零侵入：任何失败都返回 {ok:false}，不抛。

import { execFile } from 'node:child_process'
import { mkdirSync, appendFileSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

export const ROOM_DIR = fileURLToPath(new URL('./data/room/', import.meta.url))
export const JOURNAL_DIR = join(ROOM_DIR, 'journal/')
export const SHOTS_DIR = join(ROOM_DIR, 'shots/')

const PS = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'

// 编码前言：不设这个，PowerShell 往管道写中文用的是系统 OEM 码页（GBK），
// Node 按 UTF-8 读就是一片 ����。窗口标题、剪贴板全糊——通道等于废的。
const PREAMBLE = `
$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
`

// 硬拦：这些连「举手」都不给，直接拒绝。
// 注意：这是防线不是沙箱。真正的隔离靠「cwd 锁在房间 + 房间外只读」。
const DENY = [
  /\bformat\s+[a-z]:/i,
  /\bdiskpart\b/i,
  /\bshutdown\b/i,
  /\b(restart|stop)-computer\b/i,
  /\brm\s+-rf\s+\/(?!.*data\/room)/i,
  /\b(rd|rmdir)\s+\/s/i,
  /\bdel\s+\/[fs]/i,
  /\breg\s+(add|delete)\b/i,
  /\b(remove-item|ri)\b[^|]*-recurse/i,
  /\bbcdedit\b/i,
  /\bvssadmin\b/i,
]

export function ensureRoom() {
  for (const d of [ROOM_DIR, JOURNAL_DIR, SHOTS_DIR]) {
    try { mkdirSync(d, { recursive: true }) } catch {}
  }
}

// ---------- 底层：跑一条 PowerShell ----------

function runPs(script, { timeout = 15000, maxOut = 6000 } = {}) {
  const started = Date.now()
  return new Promise((resolve) => {
    execFile(
      PS,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PREAMBLE + '\n' + script],
      { cwd: ROOM_DIR, timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const ms = Date.now() - started
        const out = String(stdout || '').slice(0, maxOut)
        const err = String(stderr || '').slice(0, 1200)
        resolve({
          ok: !error,
          ms,
          out: out.trim(),
          err: err.trim(),
          timeout: !!(error && (error.killed || error.signal)),
        })
      },
    )
  })
}

// ---------- 观察通道（只读，模型不会碰这些参数）----------

// 当前有哪些窗口、标题是什么。她「看见」桌面的主要方式。
export async function listWindows() {
  const ps = `Get-Process | Where-Object { $_.MainWindowTitle -ne '' } |
    Select-Object Id, ProcessName, MainWindowTitle |
    ConvertTo-Json -Compress -Depth 3`
  const r = await runPs(ps)
  let list = []
  try {
    const parsed = JSON.parse(r.out || '[]')
    list = Array.isArray(parsed) ? parsed : [parsed]
  } catch {}
  return {
    ok: r.ok,
    ms: r.ms,
    count: list.length,
    windows: list.map((w) => ({
      pid: w.Id,
      app: w.ProcessName,
      title: String(w.MainWindowTitle || '').slice(0, 120),
    })),
  }
}

// 前台窗口是哪个——「你现在在看什么」最直接的答案。
// 顺带把它在屏幕上的矩形也带回来：OCR 只认这一块，比全屏少一大半字，也快。
export async function frontWindow() {
  const ps = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class FG {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
}
"@
$h = [FG]::GetForegroundWindow()
$sb = New-Object System.Text.StringBuilder 512
[void][FG]::GetWindowText($h, $sb, 512)
$pid_ = 0
[void][FG]::GetWindowThreadProcessId($h, [ref]$pid_)
$p = Get-Process -Id $pid_ -ErrorAction SilentlyContinue
$rect = New-Object 'FG+RECT'
[void][FG]::GetWindowRect($h, [ref]$rect)
@{ title = $sb.ToString(); pid = $pid_; app = $p.ProcessName;
   left = $rect.Left; top = $rect.Top;
   width = ($rect.Right - $rect.Left); height = ($rect.Bottom - $rect.Top) } | ConvertTo-Json -Compress`
  const r = await runPs(ps)
  let info = null
  try { info = JSON.parse(r.out) } catch {}
  const num = (v) => (Number.isFinite(v) ? Math.round(v) : null)
  const rect = info && num(info.width) > 0 && num(info.height) > 0
    ? { left: num(info.left), top: num(info.top), width: num(info.width), height: num(info.height) }
    : null
  return {
    ok: r.ok,
    ms: r.ms,
    title: info ? String(info.title || '').slice(0, 120) : '',
    app: info ? String(info.app || '') : '',
    rect,
  }
}

// 剪贴板里是什么（截断）。这是最便宜的「她看见你刚复制了什么」。
export async function clipboard({ maxLen = 500 } = {}) {
  const r = await runPs(`Get-Clipboard -Raw -ErrorAction SilentlyContinue`)
  const text = r.out.slice(0, maxLen)
  return { ok: r.ok, ms: r.ms, len: r.out.length, text }
}

// 列一个目录。默认只允许房间内和用户明确给的白名单根。
const READ_ROOTS = [
  ROOM_DIR,
  'C:\\Users\\lyy44\\Desktop',
  'C:\\Users\\lyy44\\Documents',
  'C:\\Users\\lyy44\\Downloads',
]

export function pathAllowed(p) {
  const norm = String(p).replace(/\//g, '\\').toLowerCase()
  return READ_ROOTS.some((root) => norm.startsWith(root.toLowerCase()))
}

export async function listDir(dir) {
  if (!pathAllowed(dir)) {
    return { ok: false, ms: 0, err: '路径不在允许的读取范围内', items: [] }
  }
  const safe = String(dir).replace(/'/g, "''")
  const ps = `Get-ChildItem -LiteralPath '${safe}' -Force -ErrorAction SilentlyContinue |
    Select-Object -First 60 Name, Length, LastWriteTime, PSIsContainer |
    ConvertTo-Json -Compress -Depth 3`
  const r = await runPs(ps)
  let items = []
  try {
    const parsed = JSON.parse(r.out || '[]')
    items = (Array.isArray(parsed) ? parsed : [parsed]).map((x) => ({
      name: String(x.Name || ''),
      dir: !!x.PSIsContainer,
      size: x.Length || 0,
      modified: x.LastWriteTime || '',
    }))
  } catch {}
  return { ok: r.ok, ms: r.ms, count: items.length, items }
}

// 截屏。只负责「拍下来」，不调模型——解读留给后面的视觉通道。
// rect 给了就只拍那一块（前台窗口），省像素也省 OCR 时间。
export async function screenshot({ tag = 'snap', rect = null } = {}) {
  ensureRoom()
  const file = join(SHOTS_DIR, `${Date.now()}-${String(tag).replace(/[^a-z0-9]/gi, '')}.png`)
  const hasRect = rect && Number.isFinite(rect.left) && Number.isFinite(rect.top)
    && rect.width > 0 && rect.height > 0
  const crop = hasRect
    ? `
$l = [Math]::Max($b.Left, ${Math.round(rect.left)})
$t = [Math]::Max($b.Top, ${Math.round(rect.top)})
$r = [Math]::Min($b.Right, ${Math.round(rect.left + rect.width)})
$bt = [Math]::Min($b.Bottom, ${Math.round(rect.top + rect.height)})
$w = [Math]::Max(1, $r - $l); $h = [Math]::Max(1, $bt - $t)`
    : ''
  const ps = `
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$b = [System.Windows.Forms.SystemInformation]::VirtualScreen
$l = $b.Left; $t = $b.Top; $w = $b.Width; $h = $b.Height
${crop}
$bmp = New-Object System.Drawing.Bitmap $w, $h
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($l, $t, 0, 0, $bmp.Size)
$bmp.Save('${file.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png)
"$w x $h"
$g.Dispose(); $bmp.Dispose()`
  const r = await runPs(ps, { timeout: 20000 })
  const size = existsSync(file) ? (await import('node:fs')).statSync(file).size : 0
  return { ok: r.ok && size > 0, ms: r.ms, file, size, screen: r.out.split('\n').pop(), cropped: !!hasRect }
}

// ---------- 读屏幕上的字（本地 OCR，零 token）----------
//
// 她要的绝大多数时候只是「屏幕上写了什么」，不是「画面长什么样」。
// 所以先走本地 OCR：实测全屏 165ms（截屏 50 + 识别 115），不花钱、不联网。
// 只有真的需要看懂画面（图表、UI 状态、图里的东西）时才该走视觉模型——
// 那是另一个量级的成本，不该当默认。

const OCR_SCRIPT = fileURLToPath(new URL('./room-ocr.ps1', import.meta.url))

// 对一张已有的图做 OCR。see() 和 peek() 共用。
async function ocrFile(file, maxChars = 3000) {
  const started = Date.now()
  const r = await new Promise((resolve) => {
    execFile(
      PS,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', OCR_SCRIPT, '-Path', file, '-MaxChars', String(maxChars)],
      { timeout: 25000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => resolve({
        error,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      }),
    )
  })
  const ocrMs = Date.now() - started
  const lines = r.stdout.split('\n')
  const head = lines[0] || ''
  if (head.startsWith('@@ERR=')) {
    return { ok: false, ocrMs, chars: 0, text: '', err: head.slice(6, -2) }
  }
  const text = lines.slice(1).join('\n').trim()
  return { ok: true, ocrMs, chars: text.length, text }
}

export async function see({ maxChars = 3000 } = {}) {
  const shot = await screenshot({ tag: 'see' })
  if (!shot.ok) return { ok: false, ms: shot.ms, chars: 0, text: '', err: '截屏失败' }
  const ocr = await ocrFile(shot.file, maxChars)
  journal({ kind: 'see', chars: ocr.chars, ms: shot.ms + ocr.ocrMs })
  return {
    ok: ocr.ok,
    ms: shot.ms + ocr.ocrMs,
    captureMs: shot.ms,
    ocrMs: ocr.ocrMs,
    chars: ocr.chars,
    text: ocr.text,
    err: ocr.err,
    file: shot.file,
  }
}

// ---------- 看一眼（分层：先白拿，再 OCR，最后才截图给模型）----------
//
// 层 0：窗口标题 + 剪贴板。0 token，本来就要跑。
// 层 1：前台窗口那一块做本地 OCR。0 token，实测 +100~200ms。
// 层 2：把图交给视觉模型。几十倍成本，只在层 1 明显不够时才走。
//
// 返回的 text 就是她真正消费的东西。薄不薄由 thin 标出来，让调用方决定要不要升级。
export async function peek({ maxChars = 1600, withText = true, crop = true, title = '' } = {}) {
  const [front, win, clip] = await Promise.all([
    frontWindow(),
    listWindows(),
    clipboard({ maxLen: 200 }),
  ])

  const lines = [`【前台】${front.app || '?'} — ${front.title || '（无标题）'}`]
  // 前台已经单独写了，其余窗口只留标题不同的，避免同一行说两遍
  const others = win.windows.filter((w) => w.title && w.title !== front.title).slice(0, 8)
  if (others.length) {
    lines.push(`【其他窗口】`)
    for (const w of others) lines.push(`· ${w.app}: ${w.title}`)
  }
  if (clip.text) {
    lines.push(`【剪贴板 ${clip.len} 字】${clip.text.replace(/\s+/g, ' ').slice(0, 120)}`)
  }

  let ocr = { ok: false, chars: 0, text: '', ocrMs: 0 }
  let shot = null
  let peekMs = 0
  let src = 'none'
  let readFile = null
  let fileChars = 0
  if (withText) {
    // 灯要在「开始看」的时候亮，不能等看完才亮——不然主人看到的是一盏迟到的灯
    markLooking(front.app || '屏幕')
    const t0 = Date.now()

    // 前台是编辑器就先读原文件：比 OCR 准，还不用截屏
    const ed = await readEditorFile({ title: title || front.title, maxChars: Math.max(maxChars, 2500) })
    if (ed.ok) {
      src = 'file'
      readFile = ed.file
      fileChars = ed.total || ed.text.length
      lines.push(`【正在编辑 ${ed.guess.file}（${ed.lines} 行）】\n${ed.text}`)
    } else {
      shot = await screenshot({ tag: 'peek', rect: crop ? front.rect : null })
      if (shot.ok) ocr = await ocrFile(shot.file, maxChars)
      src = 'ocr'
      if (ocr.text) lines.push(`【屏幕上的字】\n${dedupeOcr(ocr.text, front.title)}`)
    }
    peekMs = Date.now() - t0
  }

  const text = lines.join('\n')
  const chars = src === 'file' ? fileChars : ocr.chars
  // 薄：几乎没认出字。多半是图、视频、画布、游戏——这种才值得动视觉模型。
  const thin = src !== 'file' && (!withText || ocr.chars < 40)
  journal({
    kind: 'peek', src, chars, thin,
    crop: !!(shot && shot.cropped), ocrMs: ocr.ocrMs, ms: peekMs,
  })
  markLooking(front.app || '桌面')
  return {
    ok: true,
    text,
    src,
    thin,
    ocrChars: ocr.chars,
    chars,
    readFile,
    file: shot ? shot.file : null,
    cost: { front: front.ms, windows: win.ms, clip: clip.ms, ocr: ocr.ocrMs, peek: peekMs },
    ms: Math.max(front.ms, win.ms, clip.ms) + peekMs,
  }
}

// OCR 出来的字里常混着标题栏、标签页、任务栏这些已经知道的东西。
// 去掉和窗口标题重复的行、去掉一两个字的噪声，能省掉三成字数。
function dedupeOcr(text, title) {
  const norm = (s) => s.replace(/\s+/g, '').toLowerCase()
  const t = norm(title || '')
  const seen = new Set()
  const out = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line.length < 2) continue
    const n = norm(line)
    if (t && (n === t || t.includes(n) && n.length > 4)) continue
    if (seen.has(n)) continue
    seen.add(n)
    out.push(line)
  }
  return out.join('\n')
}

// 视觉模型的图别太大。全屏 PNG 动辄三四兆，base64 之后更夸张，
// 按最长边缩到 maxSide 再转 jpg，成本和延迟都降一个量级。
export async function shrink(file, { maxSide = 1280, quality = 82 } = {}) {
  const out = file.replace(/\.png$/i, '') + '.small.jpg'
  const q = file.replace(/'/g, "''")
  const ps = `
Add-Type -AssemblyName System.Drawing
$img = [System.Drawing.Image]::FromFile('${q}')
$s = [Math]::Min(1.0, ${maxSide} / [Math]::Max($img.Width, $img.Height))
$w = [int]($img.Width * $s); $h = [int]($img.Height * $s)
$bmp = New-Object System.Drawing.Bitmap $w, $h
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.InterpolationMode = 'HighQualityBicubic'
$g.DrawImage($img, 0, 0, $w, $h)
$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
$ep = New-Object System.Drawing.Imaging.EncoderParameters 1
$ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality, [long]${quality})
$bmp.Save('${out.replace(/'/g, "''")}', $codec, $ep)
"$w x $h"
$g.Dispose(); $bmp.Dispose(); $img.Dispose()`
  const r = await runPs(ps, { timeout: 20000 })
  const size = existsSync(out) ? (await import('node:fs')).statSync(out).size : 0
  return { ok: r.ok && size > 0, ms: r.ms, file: size > 0 ? out : file, size }
}

// ---------- 从窗口标题认出文件，直接读原文件 ----------
//
// OCR 读代码是不能用的：「PRC」会被认成「P rc」，「init()」会散架。
// 可编辑器标题里本来就写着文件名——「room.js - companion-plugin - Visual Studio Code」。
// 所以前台是编辑器时，从标题推出路径、把原文件读进来：零 token，零误差，比截屏准得多。
//
// 这条路比 OCR 更该排前面：同样是免费，但拿到的是原样的字。

const EDITORS = [
  { re: /^(.+?)\s+-\s+(.+?)\s+-\s+Visual Studio Code$/i, kind: 'vscode' },
  { re: /^(.+?)\s+-\s+(.+?)\s+-\s+Cursor$/i, kind: 'cursor' },
  { re: /^(.+?)\s+-\s+(.+?)\s+-\s+Windsurf$/i, kind: 'windsurf' },
  { re: /^(.+?)\s+-\s+(.+?)\s+-\s+Sublime Text/i, kind: 'sublime' },
  { re: /^(.+?)\s+-\s+Notepad\+\+$/i, kind: 'notepad++' },
  { re: /^(.+?)\s+-\s+记事本$/, kind: 'notepad' },
  { re: /^(.+?)\s+-\s+Notepad$/i, kind: 'notepad' },
]

const CODE_EXT = /\.(js|mjs|cjs|jsx|ts|tsx|py|ps1|psm1|sh|bash|go|rs|java|kt|c|h|cc|cpp|hpp|cs|rb|php|swift|lua|json|jsonl|md|markdown|txt|ya?ml|toml|ini|cfg|css|scss|less|html|htm|vue|svelte|sql|xml)$/i

// 纯函数，可以脱离系统单测。认不出就返回 null，不猜。
export function guessEditorFile(title) {
  const t = String(title || '').trim()
  if (!t) return null
  for (const e of EDITORS) {
    const m = t.match(e.re)
    if (!m) continue
    const file = String(m[1] || '').trim()
    if (!file || !CODE_EXT.test(file)) continue
    return { file, folder: String(m[2] || '').trim(), kind: e.kind }
  }
  return null
}

function readHeadTail(file, maxChars) {
  let text = ''
  try { text = readFileSync(file, 'utf8') } catch (e) {
    return { ok: false, err: String(e && e.message) }
  }
  // PowerShell 存的 .ps1 带 BOM，读进来开头是个看不见的 \uFEFF，会污染她看到的第一个字
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1)
  const total = text.length
  let body = text
  if (total > maxChars) {
    const head = Math.round(maxChars * 0.62)
    const tail = maxChars - head
    body = text.slice(0, head)
      + `\n\n…（中间省略 ${total - maxChars} 字）…\n\n`
      + text.slice(total - tail)
  }
  return { ok: true, text: body, total, lines: text.split('\n').length }
}

// 读过一次就记住路径。同一个项目里她天天看同一个文件，
// 第一次花 300ms 找，之后 0ms 直接命中——像人记住了东西放在哪。
const FILE_INDEX = join(ROOM_DIR, 'files.jsonl')

function recallFile(name) {
  try {
    const lines = readFileSync(FILE_INDEX, 'utf8').trim().split('\n').filter(Boolean)
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const e = JSON.parse(lines[i])
        if (e && e.name === name && e.path && existsSync(e.path)) return e.path
      } catch {}
    }
  } catch {}
  return null
}

function rememberFile(path) {
  try {
    appendFileSync(FILE_INDEX, JSON.stringify({
      name: path.split(/[\\/]/).pop(), path, at: Date.now(),
    }) + '\n', 'utf8')
  } catch {}
}

export async function readEditorFile({ title, maxChars = 5000, search = true } = {}) {
  const g = guessEditorFile(title)
  if (!g) return { ok: false, ms: 0, err: '前台不是编辑器' }

  // 1) 记过路径就直接读，0 成本
  const known = recallFile(g.file)
  if (known) {
    const r = readHeadTail(known, maxChars)
    if (r.ok) {
      journal({ kind: 'readfile', file: known, ok: true, chars: r.total || 0, via: 'memory', ms: 0 })
      return { ...r, ms: 0, file: known, via: 'memory', guess: g }
    }
  }

  // 2) 用标题里的目录名拼，命中也是 0 成本
  const tries = []
  for (const root of READ_ROOTS) {
    if (g.folder) tries.push(join(root, g.folder, g.file))
    tries.push(join(root, g.file))
  }
  for (const p of tries) {
    if (existsSync(p)) {
      const r = readHeadTail(p, maxChars)
      if (r.ok) rememberFile(p)
      journal({ kind: 'readfile', file: p, ok: r.ok, chars: r.total || 0, via: 'title' })
      return { ...r, ms: 0, file: p, via: 'title', guess: g }
    }
  }

  if (!search) return { ok: false, ms: 0, err: '标题里没带能拼出的路径', guess: g }

  // 3) 兜底搜。实测 Documents 下 Depth 4 带 -Filter 只要 20~50ms（过滤在服务端做），
  //    比截屏 + OCR（约 670ms）还便宜，所以默认开。
  const roots = READ_ROOTS.map((r) => `'${r.replace(/'/g, "''")}'`).join(',')
  const safe = g.file.replace(/'/g, "''")
  const ps = `Get-ChildItem -Path ${roots} -Recurse -Depth 4 -Filter '${safe}' -File -ErrorAction SilentlyContinue |
    Select-Object -First 1 -ExpandProperty FullName`
  const r = await runPs(ps, { timeout: 6000 })
  const hit = r.out.split('\n').map((s) => s.trim()).filter(Boolean)[0]
  if (!hit) {
    journal({ kind: 'readfile', file: g.file, ok: false, via: 'search', ms: r.ms })
    return { ok: false, ms: r.ms, err: '标题里有文件名，但在允许的目录里没找到', guess: g }
  }
  const read = readHeadTail(hit, maxChars)
  if (read.ok) rememberFile(hit)
  journal({ kind: 'readfile', file: hit, ok: read.ok, chars: read.total || 0, via: 'search', ms: r.ms })
  return { ...read, ms: r.ms, file: hit, via: 'search', guess: g }
}

// ---------- 动手通道 ----------
// 跑一条命令。cwd 锁在房间，危险模式直接拒。
// 这是「她动手」的唯一出口，act 循环以后就走这里。
export async function run(cmd, { timeout = 15000 } = {}) {
  const text = String(cmd || '').trim()
  if (!text) return { ok: false, ms: 0, blocked: 'empty', out: '', err: '' }
  for (const re of DENY) {
    if (re.test(text)) return { ok: false, ms: 0, blocked: String(re), out: '', err: '被拒绝：这个动作风险太高' }
  }
  const r = await runPs(text, { timeout })
  return { ...r, blocked: null }
}

// 往房间里写文件（唯一允许写的地方）。
export function writeInRoom(name, content) {
  ensureRoom()
  const file = join(ROOM_DIR, String(name).replace(/[\\/]/g, '_'))
  try {
    writeFileSync(file, String(content), 'utf8')
    return { ok: true, file }
  } catch (e) {
    return { ok: false, err: String(e && e.message) }
  }
}

// ---------- 留痕（append-only，难看的不许删）----------

export function journal(entry) {
  ensureRoom()
  // 用本地日期分文件。toISOString 是 UTC，凌晨会算到前一天去。
  const now = new Date()
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  const line = JSON.stringify({ at: now.toISOString(), ...entry })
  try {
    appendFileSync(join(JOURNAL_DIR, `${day}.jsonl`), line + '\n', 'utf8')
    return true
  } catch {
    return false
  }
}

// ---------- 状态灯信号 ----------

// 每次「看」都更新这个文件。指示灯进程只读它，不跟她通信。
// 灯挂了、没开，都不影响她干活——单向信号，没有依赖。
export const STATE_FILE = join(ROOM_DIR, 'state.json')

export function markLooking(what) {
  ensureRoom()
  try {
    writeFileSync(STATE_FILE, JSON.stringify({ at: Date.now(), what: String(what || '').slice(0, 60) }), 'utf8')
    return true
  } catch {
    return false
  }
}

// ---------- 打包：一次「抬头看一眼」----------

// 把桌面状态压成一段文本。这是她真正消费的东西，不是图。
export async function snapshot() {
  const [win, front, clip] = await Promise.all([listWindows(), frontWindow(), clipboard({ maxLen: 200 })])
  const lines = []
  lines.push(`【前台】${front.app || '?'} — ${front.title || '（无标题）'}`)
  lines.push(`【有标题的窗口 ${win.count} 个】`)
  for (const w of win.windows.slice(0, 12)) lines.push(`· ${w.app}: ${w.title}`)
  if (clip.text) lines.push(`【剪贴板 ${clip.len} 字】${clip.text.replace(/\s+/g, ' ').slice(0, 120)}`)
  const text = lines.join('\n')
  journal({ kind: 'look', front: front.app, windows: win.count, ms: front.ms + win.ms })
  // 灯亮：告诉她正在看谁。4 秒后自动淡掉，不需要谁去关。
  markLooking(front.app || '桌面')
  return { text, cost: { front: front.ms, windows: win.ms, clip: clip.ms } }
}
