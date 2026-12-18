import { assertSafeTestUrl } from './_test_guard.mjs'
// 删除模式下隐藏语音输入按钮：进入隐藏、退出恢复，且删除模式里点背景右下角不触发语音。
// 跑法：node _ui_del_test.mjs（只读，/save /chat 被挡掉）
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
const ctx = await browser.newContext({
  httpCredentials: { username: 'me', password: '111' },
  viewport: { width: 1400, height: 900 },
})
const page = await ctx.newPage()
const errors = []
page.on('pageerror', (e) => { errors.push(String(e).slice(0, 200)); console.log('[pageerror]', String(e).slice(0, 200)) })
let voiceCalls = 0
await page.route('**/*', async (route) => {
  const u = route.request().url()
  if (/\/liao\/voicekey/.test(u)) { voiceCalls++; return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true,"mode":""}' }) }
  if (/\/liao\/save/.test(u) || /\/liao\/chat/.test(u) || /\/liao\/notes/.test(u)) return route.abort()
  return route.continue()
})

await page.goto(URL, { waitUntil: 'domcontentloaded' })
await page.waitForTimeout(2500)

const vis = () => page.evaluate(() => {
  const v = document.getElementById('voice')
  const bar = document.getElementById('del-bar')
  return {
    voiceHidden: !v || v.hidden || getComputedStyle(v).display === 'none',
    barShown: !!bar && !bar.hidden,
  }
})

const before = await vis()
check('平时语音按钮可见', !before.voiceHidden, JSON.stringify(before))

// 确保有历史可删：没有就跳过删除模式断言
const hasHist = await page.evaluate(() => document.querySelectorAll('#list .row').length > 0)
if (!hasHist) {
  check('删除模式测试需要至少一条历史消息（跳过）', true)
} else {
  await page.click('#del-toggle')
  await page.waitForTimeout(300)
  const inDel = await vis()
  check('进入删除模式后语音按钮隐藏', inDel.voiceHidden && inDel.barShown, JSON.stringify(inDel))

  // 删除模式下点右下角背景，不应触发语音
  const c0 = voiceCalls
  await page.mouse.click(1330, 830)
  await page.waitForTimeout(500)
  check('删除模式点右下角背景不触发语音', voiceCalls === c0, 'calls ' + c0 + ' -> ' + voiceCalls)

  await page.click('#del-toggle')
  await page.waitForTimeout(300)
  const outDel = await vis()
  check('退出删除模式后语音按钮恢复', !outDel.voiceHidden && !outDel.barShown, JSON.stringify(outDel))
}

check('无页面错误', errors.length === 0, errors.join(' | '))
await browser.close()
const bad = pass.filter((x) => !x).length
console.log(bad ? `FAILED ${bad}` : 'ALL PASS')
process.exit(bad ? 1 : 0)
