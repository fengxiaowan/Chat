import { assertSafeTestUrl } from './_test_guard.mjs'
// 模块栏：隐藏散步纸/象棋 + 拖进拖出「⋯」的回归测试。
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
  if (/\.(js|css|html|png|jpg|jpeg|svg|woff2?|mp3|webp)(\?|$)/.test(u)) return route.continue()
  if (/\/liao\/?(\?|$)/.test(u)) return route.continue()
  if (u.includes('/liao/chat')) return route.abort()
  if (u.includes('/liao/save')) return route.abort()
  return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' })
})

await page.goto(URL, { waitUntil: 'domcontentloaded' })
await page.waitForTimeout(2000)

const snap = () => page.evaluate(() => ({
  dock: [...document.querySelectorAll('#mode-dock .mode-tab[data-mode]')].map((e) => e.dataset.mode),
  more: [...document.querySelectorAll('#mode-more-menu .mode-more-item')].map((e) => e.dataset.mode),
  hasMap: !!document.querySelector('[data-mode="map"]'),
  hasXiangqi: !!document.querySelector('[data-mode="xiangqi"]'),
  active: [...document.querySelectorAll('.active[data-mode]')].map((e) => e.dataset.mode),
  stored: localStorage.getItem('companion.modeLayout.v1'),
}))

let s = await snap()
console.log('初始 dock=' + JSON.stringify(s.dock) + ' more=' + JSON.stringify(s.more))
check('散步纸不在 DOM 里', !s.hasMap)
check('中国象棋不在 DOM 里', !s.hasXiangqi)
check('主栏是 五子棋/便签/相册/探索', JSON.stringify(s.dock) === JSON.stringify(['gomoku', 'memo', 'album', 'explore']))
check('收纳是 井字棋/画板', JSON.stringify(s.more) === JSON.stringify(['game', 'draw']))

// ---- 拖「探索」进「⋯」 ----
async function dragTo(sel, targetSel, shotPath) {
  const a = await page.locator(sel).boundingBox()
  const b = await page.locator(targetSel).boundingBox()
  if (!a || !b) throw new Error('找不到元素 ' + sel + ' / ' + targetSel)
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2)
  await page.mouse.down()
  // 分几步移动，模拟真实拖动（一步到位有时会被阈值判断吃掉）
  const steps = 8
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(
      a.x + a.width / 2 + (b.x + b.width / 2 - a.x - a.width / 2) * i / steps,
      a.y + a.height / 2 + (b.y + b.height / 2 - a.y - a.height / 2) * i / steps,
    )
    await page.waitForTimeout(20)
  }
  if (shotPath) await page.screenshot({ path: shotPath, clip: { x: 0, y: 0, width: 900, height: 220 } })
  await page.mouse.up()
  await page.waitForTimeout(300)
}

await dragTo('#mode-dock [data-mode="explore"]', '#mode-more-btn', 'C:/Users/lyy44/AppData/Local/Temp/pwtest/dragging.png')
s = await snap()
console.log('拖探索到⋯之后 dock=' + JSON.stringify(s.dock) + ' more=' + JSON.stringify(s.more))
check('探索进了收纳', s.more.includes('explore'))
check('探索从主栏消失', !s.dock.includes('explore'))
check('布局已存档', !!s.stored && s.stored.includes('explore'))

// ---- 刷新，看布局还在不在 ----
await page.reload({ waitUntil: 'domcontentloaded' })
await page.waitForTimeout(2000)
s = await snap()
console.log('刷新后 dock=' + JSON.stringify(s.dock) + ' more=' + JSON.stringify(s.more))
check('刷新后布局保持', s.more.includes('explore') && !s.dock.includes('explore'))

// ---- 从菜单里拖回来 ----
await page.click('#mode-more-btn')
await page.waitForTimeout(200)
const menuOpen = await page.evaluate(() => !document.getElementById('mode-more-menu').hidden)
check('「⋯」能打开', menuOpen)

await dragTo('#mode-more-menu [data-mode="explore"]', '#mode-dock [data-mode="memo"]')
s = await snap()
console.log('拖回来后 dock=' + JSON.stringify(s.dock) + ' more=' + JSON.stringify(s.more))
check('探索回到主栏', s.dock.includes('explore'))
check('收纳里没有探索了', !s.more.includes('explore'))

// ---- 主栏内重排：把探索拖到最前面 ----
const first = await page.locator('#mode-dock .mode-tab').first().boundingBox()
const exp = await page.locator('#mode-dock [data-mode="explore"]').boundingBox()
await page.mouse.move(exp.x + exp.width / 2, exp.y + exp.height / 2)
await page.mouse.down()
for (let i = 1; i <= 8; i++) {
  await page.mouse.move(exp.x + (first.x + 4 - exp.x) * i / 8, exp.y + exp.height / 2)
  await page.waitForTimeout(20)
}
await page.screenshot({ path: 'C:/Users/lyy44/AppData/Local/Temp/pwtest/dragging-dock.png', clip: { x: 0, y: 0, width: 900, height: 220 } })
await page.mouse.up()
await page.waitForTimeout(300)
s = await snap()
console.log('重排后 dock=' + JSON.stringify(s.dock))
check('拖到最左就排到最前', s.dock[0] === 'explore')

// ---- 点击还能正常激活（拖拽不能把点击吃掉） ----
await page.click('#mode-dock [data-mode="memo"]')
await page.waitForTimeout(300)
s = await snap()
check('点一下就能切模块', s.active.includes('memo'), 'active=' + JSON.stringify(s.active))

// ---- 全部拖到主栏：「⋯」不能消失，否则再也收不回去 ----
for (let guard = 0; guard < 8; guard++) {
  const st = await snap()
  if (!st.more.length) break
  await page.click('#mode-more-btn')
  await page.waitForTimeout(150)
  await dragTo(`#mode-more-menu [data-mode="${st.more[0]}"]`, '#mode-dock [data-mode="memo"]')
}
s = await snap()
console.log('全在主栏时 dock=' + JSON.stringify(s.dock) + ' more=' + JSON.stringify(s.more))
check('全部在主栏时「⋯」还在', await page.locator('#mode-more-btn').isVisible())
await page.click('#mode-more-btn')
await page.waitForTimeout(200)
const tip = await page.evaluate(() => {
  const m = document.getElementById('mode-more-menu')
  return { open: !m.hidden, empty: !!m.querySelector('.mode-more-empty') }
})
check('空收纳会给出「拖到这里」的提示', tip.open && tip.empty)
await page.click('#mode-more-btn')
await page.waitForTimeout(150)

// ---- 隐藏模块的存档要回退 ----
await page.evaluate(() => localStorage.setItem('companion.panelMode.v1', 'map'))
await page.reload({ waitUntil: 'domcontentloaded' })
await page.waitForTimeout(1800)
s = await snap()
const mode = await page.evaluate(() => localStorage.getItem('companion.panelMode.v1'))
check('存档指向散步纸时回退到五子棋', mode === 'gomoku', 'panelMode=' + mode)
check('回退后仍是隐藏状态', !s.hasMap)

await page.screenshot({ path: 'C:/Users/lyy44/AppData/Local/Temp/pwtest/modebar.png', clip: { x: 0, y: 0, width: 900, height: 220 } })
await browser.close()

// ---- 手机宽度下不能把这一排挤爆 ----
{
  const b2 = await chromium.launch({ executablePath: EDGE, headless: true })
  const mctx = await b2.newContext({
    httpCredentials: { username: 'me', password: '111' },
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
  })
  const mp = await mctx.newPage()
  await mp.route('**/*', async (route) => {
    const u = route.request().url()
    if (/\.(js|css|html|png|jpg|jpeg|svg|woff2?|mp3|webp)(\?|$)/.test(u)) return route.continue()
    if (/\/liao\/?(\?|$)/.test(u)) return route.continue()
    if (u.includes('/liao/chat') || u.includes('/liao/save')) return route.abort()
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' })
  })
  await mp.goto(URL, { waitUntil: 'domcontentloaded' })
  await mp.waitForTimeout(1800)
  const fit = await mp.evaluate(() => {
    const bar = document.querySelector('.mode-tabs')
    return {
      overflow: bar.scrollWidth - bar.clientWidth,
      tabs: [...document.querySelectorAll('#mode-dock .mode-tab')].map((e) => Math.round(e.getBoundingClientRect().width)),
      moreVisible: !!document.querySelector('#mode-more-btn')?.offsetParent,
    }
  })
  console.log('手机 390px：溢出 ' + fit.overflow + 'px，tab 宽度 ' + JSON.stringify(fit.tabs))
  check('手机端这一排不溢出', fit.overflow <= 2)
  check('手机端「⋯」可见', fit.moreVisible)

  // 触摸拖拽：用合成 PointerEvent 走一遍 handler（真机上的 touch-action 行为只能靠手感验）
  await mp.evaluate(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
    const el = document.querySelector('#mode-dock [data-mode="explore"]')
    const btn = document.querySelector('#mode-more-btn')
    const a = el.getBoundingClientRect()
    const b = btn.getBoundingClientRect()
    const fire = (type, x, y) => el.dispatchEvent(new PointerEvent(type, {
      pointerType: 'touch', pointerId: 7, isPrimary: true,
      clientX: x, clientY: y, bubbles: true, cancelable: true,
    }))
    const ax = a.left + a.width / 2, ay = a.top + a.height / 2
    const bx = b.left + b.width / 2, by = b.top + b.height / 2
    fire('pointerdown', ax, ay)
    for (let i = 1; i <= 6; i++) {
      fire('pointermove', ax + (bx - ax) * i / 6, ay + (by - ay) * i / 6)
      await sleep(30)
    }
    fire('pointerup', bx, by)
  })
  await mp.waitForTimeout(300)
  const touched = await mp.evaluate(() => localStorage.getItem('companion.modeLayout.v1') || '')
  check('触摸拖拽也能收进「⋯」', touched.includes('"explore"') && !/dock[^]]*explore/.test(touched), touched)

  await mp.screenshot({ path: 'C:/Users/lyy44/AppData/Local/Temp/pwtest/modebar-mobile.png', clip: { x: 0, y: 0, width: 390, height: 200 } })
  await b2.close()
}

console.log('')
console.log(`合计 ${pass.filter(Boolean).length}/${pass.length} 通过`)
process.exit(pass.every(Boolean) ? 0 : 1)
