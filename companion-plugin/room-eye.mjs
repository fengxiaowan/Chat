// 小咪的眼睛：她自己决定要不要抬头看一眼屏幕。
//
// 为什么单独一个模块：room.js 是纯通道层，不依赖模型，可以离线跑。
// 这里才引入模型判断，两边职责分开。
//
// 设计要点（都来自她自己说过的话）：
//   · 不给鼠标，只给文字。她看的是「前台是什么、开了哪些窗口、剪贴板有什么」。
//   · 不是每轮都看。抬得太勤就像在偷看，所以提示词里明确「宁可少抬」。
//   · 看一眼要留痕（journal），并且点亮状态灯——她看的时候主人得知道。
//
// 成本：用 flash 模型做判断，一次约 300 token，可以忽略。

import { readFileSync } from 'node:fs'
import { peek, screenshot, shrink, journal, markLooking } from './room.js'

const CFG_URL = new URL('../companion-standalone/config.json', import.meta.url)
const LOCAL_URL = new URL('../companion-standalone/config.local.json', import.meta.url)

function loadCfg() {
  const cfg = JSON.parse(readFileSync(CFG_URL, 'utf8'))
  let key = cfg.apiKey || ''
  try { key = JSON.parse(readFileSync(LOCAL_URL, 'utf8')).apiKey || key } catch {}
  return {
    baseUrl: String(cfg.baseUrl || '').replace(/\/+$/, ''),
    apiKey: key,
    // 判断用便宜模型就够了，不需要 v4-pro
    model: 'deepseek-v4-flash',
  }
}

const DECIDE_SYSTEM = `你在电脑里，有一双能抬起来的眼睛。

抬头，你就能看到这些文字：现在前台是哪个程序、开了哪些窗口（标题）、剪贴板里有什么。
你看不到画面，只看到这些。抬一次大约一秒。

现在给你最近的对话。判断这一眼要不要抬。

该抬的时候：
· 对方提到了屏幕上的东西——「你看这个」「桌面上那个」「我剪贴板里那段」「我在写代码」
· 你不知道他在干什么就接不上话
· 你自己好奇，而且问一句不突兀

不该抬的时候（大多数情况）：
· 只是聊天、情绪、寒暄
· 你已经知道答案
· 抬了也用不上

宁可少抬。抬得太勤就像在偷看。

只输出 JSON，不要解释，不要代码块：
{"look": true 或 false, "why": "一句话，你的理由", "want": "如果抬，你想看什么"}`

function parseJson(text) {
  const s = String(text || '')
  const cleaned = s.replace(/```json/gi, '').replace(/```/g, '').trim()
  try { return JSON.parse(cleaned) } catch {}
  const m = cleaned.match(/\{[\s\S]*\}/)
  if (m) { try { return JSON.parse(m[0]) } catch {} }
  return null
}

async function chat(messages, { maxTokens = 200, temperature = 0.3, timeout = 45000 } = {}) {
  const cfg = loadCfg()
  const started = Date.now()
  const res = await fetch(cfg.baseUrl + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + cfg.apiKey },
    body: JSON.stringify({ model: cfg.model, messages, max_tokens: maxTokens, temperature }),
    signal: AbortSignal.timeout(timeout),
  })
  if (!res.ok) {
    const t = await res.text().catch(() => '')
    throw new Error('HTTP ' + res.status + ' ' + t.slice(0, 200))
  }
  const data = await res.json()
  const text = data && data.choices && data.choices[0] && data.choices[0].message
    ? String(data.choices[0].message.content || '')
    : ''
  const usage = (data && data.usage) || {}
  return { text, usage, ms: Date.now() - started }
}

// 关键词预筛——**已废弃，默认不启用**。
//
// 试过一版：命中「看/桌面/剪贴板/报错」这类词才去问模型，命中率反而从 5/6 掉到 4/6。
// 「我刚才写的那段循环跑不通」一个词都没命中，直接漏了。
// 正向关键词永远在补漏，而且漏掉的往往正是最该看的那种。
//
// 真正的解法不是预筛，是**并行**：把 2.5 秒的判断和 10~20 秒的回复一起发出去，
// 判断结果在回复吐完之前就到了，延迟被完全藏住。250 token 一次的成本可以忽略。
const HINTS = /看|瞧|瞄|屏幕|桌面|窗口|剪贴板|复制|粘贴|干嘛|干什么|写代码|编辑器|报错|文件|打开|这个|那个/i

export function worthAsking(text) {
  const t = String(text || '').trim()
  if (t.length < 2) return false
  return HINTS.test(t)
}

// 只判断，不看。
export async function decide({ context = '', note = '' } = {}) {  const user = [
    note ? '【她自己心里记着的事】' + note : '',
    '【最近的对话】',
    context || '（还没有对话）',
    '',
    '要不要抬头看一眼？',
  ].filter(Boolean).join('\n')

  const out = await chat([
    { role: 'system', content: DECIDE_SYSTEM },
    { role: 'user', content: user },
  ])
  const obj = parseJson(out.text) || {}
  const result = {
    look: obj.look === true,
    why: String(obj.why || '').slice(0, 120),
    want: String(obj.want || '').slice(0, 80),
    ms: out.ms,
    tokens: (out.usage.total_tokens || 0),
    raw: out.text.slice(0, 200),
  }
  journal({ kind: 'decide', look: result.look, why: result.why, tokens: result.tokens })
  return result
}

// 判断 + 看。她自己决定，不是被叫。
//
// 看这一下走 peek()：标题、剪贴板是白拿的，屏幕上的字用本地 OCR 抠出来，也是零 token。
// 只有 peek 回来「薄」（几乎没认出字，说明是图/视频/画布）时，才值得再花一次视觉模型。
export async function glance(opts = {}) {
  // 默认不做关键词预筛，见 worthAsking 上面的说明
  if (opts.prefilter === true && !worthAsking(opts.context)) {
    journal({ kind: 'decide', look: false, why: 'prefilter', tokens: 0 })
    return { look: false, skipped: true, why: '预筛没过', ms: 0, tokens: 0, snap: null }
  }
  const d = await decide(opts)
  if (!d.look) return { ...d, snap: null }

  const p = await peek({ maxChars: opts.maxChars || 1600 })
  const out = {
    ...d,
    snap: p.text,
    thin: p.thin,
    file: p.file,
    cost: p.cost,
    ms: d.ms + p.ms,
  }

  // 认不出字就别硬猜。要么升级到视觉模型，要么老实说「屏幕上没字，是画面」。
  if (p.thin) {
    if (opts.escalate === true) {
      const deep = await lookDeep({ file: p.file, question: d.want })
      out.deep = deep.text
      out.deepMs = deep.ms
      out.tokens = (out.tokens || 0) + (deep.tokens || 0)
      out.snap = p.text + '\n【画面】' + deep.text
    } else {
      // 不升级也要说清楚，不然她拿着「屏幕上的字：无」会以为一切正常
      out.snap = p.text + '\n（屏幕上几乎没有字，大概是图片、视频或者一片空白）'
    }
  }
  return out
}

// ---------- 层 2：真的要看画面 ----------
//
// 这是几十倍成本的通道，不该当默认。什么时候用：
//   · peek 回来几乎没字（图、视频、画布、游戏、报错弹窗的截图）
//   · 主人明确说「你看这个」并且给的是图
// 用 flash 就够——她要看懂「他在干什么」，不是要读出像素级细节。
const DEEP_SYSTEM = `你在看主人的电脑屏幕。用两三句话，第一人称，说清：
他在做什么、屏幕上最显眼的是什么。只描述你确实看见的，别猜别编。
不要客套，不要重复「我看到了」这四个字开头。`

export async function lookDeep({ file = null, question = '', maxChars = 700 } = {}) {
  let f = file
  if (!f) {
    const shot = await screenshot({ tag: 'deep' })
    if (!shot.ok) return { ok: false, text: '', ms: shot.ms, tokens: 0, err: '截屏失败' }
    f = shot.file
  }
  const t0 = Date.now()
  const small = await shrink(f, { maxSide: 1280 })
  let buf
  try { buf = readFileSync(small.file) } catch (e) {
    return { ok: false, text: '', ms: Date.now() - t0, tokens: 0, err: String(e && e.message) }
  }
  const mime = /\.jpe?g$/i.test(small.file) ? 'image/jpeg' : 'image/png'
  const dataUrl = `data:${mime};base64,` + buf.toString('base64')

  markLooking('画面')
  const out = await chat([
    { role: 'system', content: DEEP_SYSTEM },
    {
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: dataUrl } },
        { type: 'text', text: (question ? `我想看的是：${question}` : '这是现在的屏幕。') },
      ],
    },
  ], { maxTokens: 260, temperature: 0.4 })

  const text = String(out.text || '').trim().slice(0, maxChars)
  const tokens = out.usage.total_tokens || 0
  journal({ kind: 'deep', tokens, ms: Date.now() - t0, kb: Math.round(small.size / 1024) })
  return { ok: !!text, text, ms: Date.now() - t0, tokens, file: small.file, kb: Math.round(small.size / 1024) }
}
