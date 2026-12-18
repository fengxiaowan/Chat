import { assertSafeTestUrl } from './_test_guard.mjs'
// 「继续」两段确认的回归测试。真开浏览器，真点按钮。
//
// 跑法（需要 playwright-core 和本机 Edge/Chrome）：
//   npm i playwright-core
//   node _ui_send_test.mjs
//
// 它会把所有请求挡掉（chat 只计数不真发），所以不会真的让她说话、也不花 token。
import { pathToFileURL } from 'node:url'

// playwright-core 未必装在项目里，按顺序找：项目 → 临时目录 → 环境变量指定的位置
const CANDIDATES = [
  'playwright-core',
  process.env.PW_CORE,
  'C:/Users/lyy44/AppData/Local/Temp/pwtest/node_modules/playwright-core/index.js',
].filter(Boolean)
let chromium = null
for (const c of CANDIDATES) {
  try {
    const mod = await import(c.startsWith('playwright') ? c : pathToFileURL(c).href)
    // playwright-core 是 CJS，动态 import 后真正的导出挂在 default 上
    chromium = mod.chromium || (mod.default && mod.default.chromium) || null
    if (chromium) break
  } catch {}
}
if (!chromium) {
  console.error('找不到 playwright-core。在项目里跑一次：npm i playwright-core')
  process.exit(2)
}

const EDGE = process.env.BROWSER_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const URL = process.env.COMPANION_URL || 'http://127.0.0.1:8788/liao'
assertSafeTestUrl(URL)
const USER = process.env.COMPANION_USER || 'me'
const PASS = process.env.COMPANION_PASS || '111'

const pass = []
const say = (s) => console.log(s)
const check = (name, ok) => { pass.push(ok); say((ok ? 'PASS' : 'FAIL') + '  ' + name) }

const browser = await chromium.launch({ executablePath: EDGE, headless: true })
const ctx = await browser.newContext({ httpCredentials: { username: USER, password: PASS } })
const page = await ctx.newPage()

let chatHits = 0
await page.route('**/*', async (route) => {
  const u = route.request().url()
  if (/\.(js|css|html|png|jpg|jpeg|svg|woff2?|mp3|webp)(\?|$)/.test(u)) return route.continue()
  if (/\/liao\/?(\?|$)/.test(u)) return route.continue()
  if (u.includes('/liao/chat')) { chatHits += 1; return route.abort() }
  if (u.includes('/liao/save')) return route.abort()
  if (u.includes('/liao/current') || u.includes('/liao/tune') || u.includes('/liao/memory') || u.includes('/liao/state')) {
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' })
  }
  return route.abort()
})

await page.goto(URL, { waitUntil: 'domcontentloaded' })
await page.waitForTimeout(2600)

const btn = page.locator('#send')
const input = page.locator('#input')
const st = async () => ({
  text: (await btn.textContent()).trim(),
  armed: await btn.evaluate((el) => el.classList.contains('armed')),
  bg: await btn.evaluate((el) => getComputedStyle(el).backgroundColor),
  hits: chatHits,
})
const baseHits = chatHits

// 1. 空框点一下：只上膛
await btn.click(); await page.waitForTimeout(150)
let s = await st()
check('点第 1 下：文字变「继续」', s.text === '继续')
check('点第 1 下：变成橙色', s.bg === 'rgb(224, 139, 60)')
check('点第 1 下：没有发出请求', s.hits === baseHits)

// 2. 隔一会儿再点：真发
await page.waitForTimeout(320)
await btn.click(); await page.waitForTimeout(400)
s = await st()
check('点第 2 下：发出了 1 个 chat 请求', s.hits === baseHits + 1)
check('点第 2 下：按钮退回「发送」', s.text === '发送' && s.bg === 'rgb(7, 193, 96)')

// 3. 抖动连击：不该发
const before3 = chatHits
await page.waitForTimeout(200)
await btn.click(); await page.waitForTimeout(60)
await btn.click(); await page.waitForTimeout(60)
await btn.click(); await page.waitForTimeout(300)
s = await st()
check('抖动连击不发出「继续」', s.hits === before3)
await page.waitForTimeout(3200)

// 4. 上膛中打字：立刻退回
await btn.click(); await page.waitForTimeout(150)
const armedText = (await btn.textContent()).trim()
await input.fill('随便打两个字'); await page.waitForTimeout(180)
s = await st()
check('打字前确实是「继续」', armedText === '继续')
check('打字后立刻退回「发送」', s.text === '发送' && !s.armed)

// 5. 有内容点发送：一下就发
await btn.click(); await page.waitForTimeout(350)
s = await st()
check('有文字：一下就打出去', s.hits === before3 + 1)

// 6. 上膛后等 3.4 秒：自动退回
await input.fill(''); await page.waitForTimeout(160)
await btn.click(); await page.waitForTimeout(150)
const armed6 = (await btn.textContent()).trim()
await page.waitForTimeout(3400)
s = await st()
check('等待前是「继续」', armed6 === '继续')
check('超时后自动退回「发送」', s.text === '发送' && !s.armed)

// 7. 超时后的下一下只是重新上膛
const before7 = chatHits
await btn.click(); await page.waitForTimeout(150)
s = await st()
check('超时后的下一下只是重新上膛，不发', s.text === '继续' && s.hits === before7)

await browser.close()
say('')
say(`合计 ${pass.filter(Boolean).length}/${pass.length} 通过`)
process.exit(pass.every(Boolean) ? 0 : 1)
