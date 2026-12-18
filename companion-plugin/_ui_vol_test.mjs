import { assertSafeTestUrl } from './_test_guard.mjs'
// 设置面板：「说话音量」滑块 + 试听按钮 + 重下载是否带新响度。
// 跑法：node _ui_vol_test.mjs（需要 playwright-core 与本机 Edge）
// 只读：/save /chat /notes 被挡掉，不花 token。
import { pathToFileURL } from 'node:url'

const CANDIDATES = [
  'playwright-core',
  'C:/Users/lyy44/AppData/Local/Temp/pwtest/node_modules/playwright-core/index.js',
]
let chromium = null
for (const c of CANDIDATES) {
  try {
    const m = await import(c.startsWith('playwright') ? c : pathToFileURL(c).href)
    chromium = m.chromium || (m.default && m.default.chromium) || null
    if (chromium) break
  } catch {}
}
if (!chromium) { console.error('找不到 playwright-core'); process.exit(2) }

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const URL = 'http://127.0.0.1:8788/liao'
assertSafeTestUrl(URL)

const pass = []
const check = (name, ok, extra) => {
  pass.push(ok)
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + (extra ? '   ' + extra : ''))
}

const browser = await chromium.launch({ executablePath: EDGE, headless: true })
const ctx = await browser.newContext({ httpCredentials: { username: 'me', password: '111' } })
const page = await ctx.newPage()
const errors = []
page.on('pageerror', (e) => { errors.push(String(e).slice(0, 200)); console.log('[pageerror]', String(e).slice(0, 200)) })
const ttsResponses = []
page.on('response', (r) => { if (/\/liao\/tts\?/.test(r.url())) ttsResponses.push({ url: r.url(), status: r.status() }) })

await page.route('**/*', async (route) => {
  const u = route.request().url()
  if (/\/liao\/save/.test(u) || /\/liao\/chat/.test(u) || /\/liao\/notes/.test(u)) return route.abort()
  return route.continue()
})

await page.goto(URL, { waitUntil: 'domcontentloaded' })
await page.waitForTimeout(2500)

await page.click('#gear')
await page.waitForTimeout(500)

const init = await page.evaluate(() => {
  const el = document.getElementById('tts-vol')
  return {
    exists: !!el,
    value: el ? el.value : '',
    min: el ? el.min : '',
    max: el ? el.max : '',
    label: document.getElementById('tts-vol-val')?.textContent,
    testBtn: !!document.getElementById('tts-vol-test'),
  }
})
check('滑块存在且默认 170', init.exists && init.value === '170' && init.label === '170%', JSON.stringify(init))
check('范围 0~250', init.min === '0' && init.max === '250')
check('试听按钮存在', init.testBtn)

// 拖到 200%
const after = await page.evaluate(() => {
  const el = document.getElementById('tts-vol')
  el.value = '200'
  el.dispatchEvent(new Event('input', { bubbles: true }))
  return {
    label: document.getElementById('tts-vol-val')?.textContent,
    stored: localStorage.getItem('companion.ttsVol2'),
  }
})
check('拖到 200% 标签/存储更新', after.label === '200%' && after.stored === '2', JSON.stringify(after))

// 试听：点按钮应触发一次 /tts 请求且 200
ttsResponses.length = 0
await page.click('#tts-vol-test')
await page.waitForTimeout(5000)
const okTts = ttsResponses.some((r) => r.status === 200)
check('试听触发 /tts 且 200', okTts, JSON.stringify(ttsResponses.map((r) => r.status)))

// 关掉面板再开，滑块值保持
await page.click('#close-panel')
await page.waitForTimeout(300)
await page.click('#gear')
await page.waitForTimeout(400)
const reopen = await page.evaluate(() => ({
  value: document.getElementById('tts-vol')?.value,
  label: document.getElementById('tts-vol-val')?.textContent,
}))
check('重开面板值保持 200', reopen.value === '200' && reopen.label === '200%', JSON.stringify(reopen))

// 软限幅链路实测：真实音频过 gain+shaper，1.0 / 1.5 / 2.0 的 RMS 与峰值
const loud = await page.evaluate(async () => {
  const r = await fetch('/liao/tts?text=' + encodeURIComponent('这样呢，听得清楚吗？'))
  const buf = await r.arrayBuffer()
  const AC = window.AudioContext || window.webkitAudioContext
  const tmp = new AC()
  const audioBuf = await tmp.decodeAudioData(buf)
  async function render(gain) {
    const off = new OfflineAudioContext(1, audioBuf.length, audioBuf.sampleRate)
    const src = off.createBufferSource(); src.buffer = audioBuf
    const g = off.createGain(); g.gain.value = gain
    const sh = off.createWaveShaper()
    const n = 4096, T = 0.88, U = 0.92, c = new Float32Array(n)
    for (let i = 0; i < n; i++) {
      const x = (i / (n - 1)) * 2 - 1, ax = Math.abs(x)
      const y = ax <= T ? ax : T + (U - T) * Math.tanh((ax - T) / (U - T))
      c[i] = x < 0 ? -y : y
    }
    sh.curve = c; sh.oversample = '4x'
    src.connect(g); g.connect(sh); sh.connect(off.destination)
    src.start()
    const out = await off.startRendering()
    const d = out.getChannelData(0)
    let sum = 0, peak = 0
    for (let i = 0; i < d.length; i++) { sum += d[i] * d[i]; if (Math.abs(d[i]) > peak) peak = Math.abs(d[i]) }
    return { rms: Math.sqrt(sum / d.length), peak }
  }
  return { g1: await render(1), g17: await render(1.7), g25: await render(2.5) }
})
const db = (a, b) => 20 * Math.log10(a / b)
const d17 = db(loud.g17.rms, loud.g1.rms), d25 = db(loud.g25.rms, loud.g1.rms)
check('170% 比 100% 更响（≥3dB）', d17 >= 3, d17.toFixed(2) + 'dB')
check('250% 比 100% 更响（≥5.5dB）', d25 >= 5.5, d25.toFixed(2) + 'dB')
check('峰值不超 0.98', loud.g25.peak <= 0.98 && loud.g1.peak <= 0.98, 'peak g1=' + loud.g1.peak.toFixed(3) + ' g17=' + loud.g17.peak.toFixed(3) + ' g25=' + loud.g25.peak.toFixed(3))

check('无页面错误', errors.length === 0, errors.join(' | '))

await browser.close()
const ok = pass.every(Boolean)
console.log(ok ? '\nALL PASS' : '\nSOME FAILED')
process.exit(ok ? 0 : 1)
