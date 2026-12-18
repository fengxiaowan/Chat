import { assertSafeTestUrl } from './_test_guard.mjs'
// 设置面板：「身体」默认折叠 + 「它记住的」有没有内容。
// 跑法：node _ui_settings_test.mjs（需要 playwright-core 与本机 Edge）
// 只读：/save 与 /chat 都被挡掉，不会改任何数据、不花 token。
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
page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 200)))

await page.route('**/*', async (route) => {
  const u = route.request().url()
  if (/\/liao\/save/.test(u) || /\/liao\/chat/.test(u) || /\/liao\/notes/.test(u)) return route.abort()
  return route.continue()
})

await page.goto(URL, { waitUntil: 'domcontentloaded' })
await page.waitForTimeout(2500)

await page.click('#gear')
await page.waitForTimeout(600)

const fold = await page.evaluate(() => {
  const body = document.getElementById('body-body')
  const btn = document.getElementById('body-toggle')
  return { hidden: body.hidden, arrow: btn.querySelector('.arrow').textContent.trim() }
})
check('「身体」默认收起', fold.hidden === true)
check('「身体」箭头朝右', fold.arrow === '▸')

await page.click('#body-toggle')
await page.waitForTimeout(200)
const open = await page.evaluate(() => ({
  hidden: document.getElementById('body-body').hidden,
  hasCheckbox: !!document.querySelector('#body-body #bodysync'),
  rotated: document.getElementById('body-toggle').classList.contains('open'),
}))
check('点一下展开', open.hidden === false)
check('展开后开关还在里面', open.hasCheckbox)
check('展开后箭头转向', open.rotated)

await page.click('#body-toggle')
await page.waitForTimeout(200)
check('再点一下收回', (await page.evaluate(() => document.getElementById('body-body').hidden)) === true)

// 「它记住的」：展开看内容
await page.click('#mem-toggle')
await page.waitForTimeout(300)
const mem = await page.evaluate(() => ({
  groups: [...document.querySelectorAll('#mem .mem-group')].map((g) => ({
    label: g.querySelector('.mem-label').textContent,
    n: g.querySelectorAll('.mem-item').length,
  })),
  empty: !!document.querySelector('#mem .mem-empty'),
  text: document.getElementById('mem').textContent.slice(0, 80),
}))
console.log('  面板内容：', JSON.stringify(mem.groups))
check('「它记住的」不是空的', mem.empty === false && mem.groups.length > 0)
check('四类都有内容', mem.groups.length === 4 && mem.groups.every((g) => g.n > 0))

await page.screenshot({ path: 'C:/Users/lyy44/AppData/Local/Temp/pwtest/settings.png', clip: { x: 0, y: 0, width: 900, height: 700 } })
await browser.close()

const bad = pass.filter((x) => !x).length
console.log('\n' + (bad ? bad + ' 项失败' : '全部通过') + '（' + pass.length + ' 项）')
process.exit(bad ? 1 : 0)
