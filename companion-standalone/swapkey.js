// swap-key script: double-click swapkey.bat
// 只做「中继站 <-> 官方」通道切换（pro/flash 档位不在这里切）。
// 凭证库存在 config.local.json 的 providers 里；切换时把当前通道的
// baseUrl / apiKey / proModel / flashModel 同步到：
//   8788 聊天服务（config.json + config.local.json）
//   DSH（.credentials.yaml + cordis.patch.yml）
//   Codex（config.toml + models.json）
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const ROOT = 'C:/Users/lyy44/Documents/deepseek-harness/default-workspace'
const CONFIG = `${ROOT}/companion-standalone/config.json`
const LOCAL_CONFIG = `${ROOT}/companion-standalone/config.local.json`
const VBS = `${ROOT}/companion-standalone/start.vbs`
const CREDS = 'C:/Users/lyy44/.dsh/.credentials.yaml'
const DSH_PROFILE = `${process.env.USERPROFILE}/.dsh/profiles/desktop/cordis.patch.yml`
const CODEX_CONFIG = `${process.env.USERPROFILE}/.codex/config.toml`
const CODEX_MODELS = `${process.env.USERPROFILE}/.codex/models.json`
const KEY_ONLY_RE = /^sk-[A-Za-z0-9\-_]{20,}$/

const LABELS = { relay: '中继站', official: '官方' }
const DEFAULT_PROVIDERS = {
  relay: {
    baseUrl: 'http://45.207.212.80:28080/v1',
    apiKey: '',
    proModel: 'deepseek-v4-pro',
    flashModel: 'deepseek-v4.1-flash',
  },
  official: {
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    proModel: 'deepseek-v4-pro',
    flashModel: 'deepseek-flash',
  },
}

function readJson(f) {
  return JSON.parse(readFileSync(f, 'utf8'))
}
function writeJson(f, obj) {
  writeFileSync(f, JSON.stringify(obj, null, 2) + '\n', 'utf8')
}
function normalizeUrl(u) {
  return String(u || '').trim().replace(/\/+$/, '')
}
function isOfficial(baseUrl) {
  return /api\.deepseek\.com/i.test(String(baseUrl || ''))
}
function maskKey(k) {
  const s = String(k || '')
  if (!s) return '(未配置)'
  if (s.length <= 14) return `${s.slice(0, 4)}...`
  return `${s.slice(0, 10)}...${s.slice(-4)}`
}

// 自己维护输入队列：readline 的 question() 在管道/重定向输入下会丢行
// （数据一次性到达时，第二行还没注册 question 就被当成无主 line 丢掉），
// 用「常驻 line 监听 + 队列」两种场景都能用。
let RL = null
let QUEUE = []
let WAITER = null
function initAsk() {
  if (RL) return
  RL = createInterface({ input: process.stdin, output: process.stdout })
  RL.on('line', (line) => {
    const v = String(line).trim()
    if (WAITER) { const w = WAITER; WAITER = null; w(v) }
    else QUEUE.push(v)
  })
  RL.on('close', () => { if (WAITER) { const w = WAITER; WAITER = null; w('') } })
}
async function ask(q) {
  initAsk()
  process.stdout.write(q)
  if (QUEUE.length) {
    const v = QUEUE.shift()
    process.stdout.write(v + '\n')
    return v
  }
  return new Promise((res) => { WAITER = res })
}
function closeAsk() {
  if (RL) { try { RL.close() } catch {} RL = null }
}

// 读凭证库；首次运行时从旧的顶层配置迁移
function loadState() {
  const cfg = readJson(CONFIG)
  const local = existsSync(LOCAL_CONFIG) ? readJson(LOCAL_CONFIG) : {}
  let st
  if (local.providers && local.providers.relay && local.providers.official) {
    st = {
      active: local.active === 'official' ? 'official' : 'relay',
      providers: {
        relay: { ...DEFAULT_PROVIDERS.relay, ...local.providers.relay },
        official: { ...DEFAULT_PROVIDERS.official, ...local.providers.official },
      },
    }
    if (!st.providers[st.active].apiKey && local.apiKey) {
      st.providers[st.active].apiKey = String(local.apiKey).trim()
    }
  } else {
    const baseUrl = normalizeUrl(local.baseUrl || cfg.baseUrl || DEFAULT_PROVIDERS.relay.baseUrl)
    const key = String(local.apiKey || cfg.apiKey || '').trim()
    const active = isOfficial(baseUrl) ? 'official' : 'relay'
    const providers = {
      relay: { ...DEFAULT_PROVIDERS.relay },
      official: { ...DEFAULT_PROVIDERS.official },
    }
    providers[active].baseUrl = baseUrl || DEFAULT_PROVIDERS[active].baseUrl
    if (key) providers[active].apiKey = key
    st = { active, providers }
    console.log(`[i] 首次运行：已把当前通道（${LABELS[active]} ${baseUrl}）迁入凭证库\n`)
  }
  return { st, cfg, local }
}

function saveLocal(st, local) {
  const next = {
    ...local,
    apiKey: st.providers[st.active].apiKey || '',
    active: st.active,
    providers: st.providers,
  }
  writeJson(LOCAL_CONFIG, next)
}

// DSH 的 cordis.patch.yml：改 relay provider 的 baseURL 和模型 id
function patchDshProfile(p) {
  if (!existsSync(DSH_PROFILE)) return '[!] 跳过 DSH: 没有 cordis.patch.yml'
  const lines = readFileSync(DSH_PROFILE, 'utf8').split(/\r?\n/)
  const relayIdx = lines.findIndex((l) => /^(\s*)relay:\s*$/.test(l))
  if (relayIdx < 0) return '[!] 跳过 DSH: cordis.patch.yml 里没有 relay provider 段'
  const baseIndent = lines[relayIdx].match(/^(\s*)/)[1].length
  let end = lines.length
  for (let i = relayIdx + 1; i < lines.length; i++) {
    const l = lines[i]
    if (!l.trim() || l.trim().startsWith('#')) continue
    const ind = l.match(/^(\s*)/)[1].length
    if (ind <= baseIndent) { end = i; break }
  }
  let baseTouched = 0
  let lastModel = ''
  for (let i = relayIdx + 1; i < end; i++) {
    let l = lines[i]
    if (/(baseURL:\s*")[^"]*(")/.test(l)) {
      const nl = l.replace(/(baseURL:\s*")[^"]*(")/, `$1${p.baseUrl}$2`)
      if (nl !== l) { lines[i] = nl; l = nl; baseTouched++ }
    }
    const idm = l.match(/^(\s*-\s*id:\s*)(\S+)\s*$/)
    if (idm) {
      const id = idm[2]
      if (/pro/i.test(id)) {
        lastModel = 'pro'
        if (id !== p.proModel) lines[i] = `${idm[1]}${p.proModel}`
      } else if (/flash/i.test(id)) {
        lastModel = 'flash'
        if (id !== p.flashModel) lines[i] = `${idm[1]}${p.flashModel}`
      } else {
        lastModel = ''
      }
    } else if (lastModel && /^(\s*name:\s*")[^"]*(")/.test(l)) {
      const nm = lastModel === 'pro' ? 'DeepSeek V4 Pro' : 'DeepSeek V4.1 Flash'
      const nl = l.replace(/^(\s*name:\s*")[^"]*(")/, `$1${nm}$2`)
      if (nl !== l) lines[i] = nl
      lastModel = ''
    }
  }
  // 默认模型（agent-default-model）的 model 跟着 proModel 走
  const defIdx = lines.findIndex((l) => /^\s*-\s*id:\s*agent-default-model\s*$/.test(l))
  if (defIdx >= 0) {
    for (let i = defIdx + 1; i < Math.min(lines.length, defIdx + 8); i++) {
      if (/^\s*-\s*id:/.test(lines[i])) break
      if (/^(\s*model:\s*)\S+/.test(lines[i])) {
        lines[i] = lines[i].replace(/^(\s*model:\s*)\S+/, `$1${p.proModel}`)
        break
      }
    }
  }
  writeFileSync(DSH_PROFILE, lines.join('\n'), 'utf8')
  return `[OK] DSH cordis.patch.yml: baseURL${baseTouched ? ' 已更新' : ' 已是目标值'}，模型 ${p.proModel} / ${p.flashModel}`
}

// Codex 的 config.toml：更新 [model_providers.deepseek] + 顶层默认模型，
// 并删掉旧的 deepseek-relay / profiles.relay 备份段（旧中继不再保留）
function patchCodexConfig(p) {
  if (!existsSync(CODEX_CONFIG)) return '[!] 跳过 Codex: 没有 config.toml'
  let lines = readFileSync(CODEX_CONFIG, 'utf8').split(/\r?\n/)
  const out = []
  let skipping = false
  for (const l of lines) {
    if (/original relay channel/i.test(l)) continue
    if (/^\s*\[model_providers\.deepseek-relay\]\s*$/.test(l) || /^\s*\[profiles\.relay\]\s*$/.test(l)) {
      skipping = true
      continue
    }
    if (/^\s*\[/.test(l)) skipping = false
    if (skipping) continue
    out.push(l)
  }
  lines = out

  const start = lines.findIndex((l) => /^\s*\[model_providers\.deepseek\]\s*$/.test(l))
  if (start < 0) return '[!] 跳过 Codex: config.toml 里没有 [model_providers.deepseek] 段'
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i])) { end = i; break }
  }
  let found = 0
  let touched = 0
  for (let i = start + 1; i < end; i++) {
    const b = lines[i]
    let a = b
    if (/(base_url\s*=\s*")[^"]*(")/.test(a)) found++
    if (/(experimental_bearer_token\s*=\s*")[^"]*(")/.test(a)) found++
    a = a.replace(/(base_url\s*=\s*")[^"]*(")/, `$1${p.baseUrl}$2`)
    a = a.replace(/(experimental_bearer_token\s*=\s*")[^"]*(")/, `$1${p.apiKey}$2`)
    if (a !== b) { lines[i] = a; touched++ }
  }
  if (!found) return '[!] 跳过 Codex: 段里没找到 base_url / token 字段'

  let modelNote = ''
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i])) break
    if (/^model\s*=\s*"[^"]*"/.test(lines[i])) {
      const cur = (lines[i].match(/^model\s*=\s*"([^"]*)"/) || [])[1] || ''
      // 手动指定的额外模型（如中继月卡的 gpt-6.3-astra）不要被同步回槽位默认模型
      if (/gpt|astra/i.test(cur)) { modelNote = `，默认模型保持 ${cur}`; break }
      lines[i] = lines[i].replace(/^model\s*=\s*"[^"]*"/, `model = "${p.flashModel}"`)
      modelNote = `，默认模型 ${p.flashModel}`
      break
    }
  }
  writeFileSync(CODEX_CONFIG, lines.join('\n').replace(/\n{3,}/g, '\n\n'), 'utf8')
  return `[OK] Codex config.toml: 地址+密钥${touched ? '已更新' : '已是目标值'}${modelNote}`
}

// Codex 的 models.json：pro / flash 两个槽位的 slug 换成该通道的模型名
function patchCodexModels(p) {
  if (!existsSync(CODEX_MODELS)) return '[!] 跳过 Codex: 没有 models.json'
  const j = readJson(CODEX_MODELS)
  const list = j.models || j
  const changed = []
  for (const m of list) {
    const label = String(m.slug || '') + ' ' + String(m.display_name || '')
    // 额外手动加的模型（如 gpt-6.3-astra、claude-fable-5-1）不跟着 pro/flash 槽位改，否则会被改成重复的 flash
    if (/gpt|astra|fable|claude/i.test(label)) continue
    const isPro = /pro/i.test(String(m.slug || '')) || /pro/i.test(String(m.display_name || ''))
    const target = isPro ? p.proModel : p.flashModel
    if (m.slug !== target) { changed.push(`${m.slug}→${target}`); m.slug = target }
  }
  writeJson(CODEX_MODELS, j)
  return changed.length
    ? `[OK] Codex models.json: ${changed.join(', ')}`
    : `[OK] Codex models.json: 已是 ${p.proModel} / ${p.flashModel}`
}

// 把某家通道写进所有目标系统
function applyProvider(st, key) {
  const p = st.providers[key]
  const cfg = readJson(CONFIG)
  cfg.baseUrl = p.baseUrl
  cfg.chatModel = p.proModel
  cfg.extractModel = p.flashModel
  delete cfg.apiKey // 密钥只留在 config.local.json（config.json 被 git 跟踪）
  writeJson(CONFIG, cfg)
  console.log(`[OK] config.json: ${p.baseUrl}  chat=${p.proModel}  extract=${p.flashModel}`)

  st.active = key
  const local = existsSync(LOCAL_CONFIG) ? readJson(LOCAL_CONFIG) : {}
  saveLocal(st, local)
  console.log(`[OK] config.local.json: active=${key}  apiKey=${maskKey(p.apiKey)}`)

  try {
    let c = readFileSync(CREDS, 'utf8')
    if (/^\s*RELAY_API_KEY:/m.test(c)) {
      c = c.replace(/^(\s*RELAY_API_KEY:\s*).*$/m, `$1${p.apiKey}`)
      writeFileSync(CREDS, c, 'utf8')
      console.log('[OK] DSH .credentials.yaml: RELAY_API_KEY 已更新')
    } else {
      console.log('[!] DSH .credentials.yaml 里没找到 RELAY_API_KEY，跳过')
    }
  } catch (e) {
    console.log(`[X] DSH .credentials.yaml 更新失败: ${e.message}`)
  }

  try { console.log(patchDshProfile(p)) } catch (e) { console.log(`[X] DSH cordis.patch.yml 更新失败: ${e.message}`) }
  try { console.log(patchCodexConfig(p)) } catch (e) { console.log(`[X] Codex config.toml 更新失败: ${e.message}`) }
  try { console.log(patchCodexModels(p)) } catch (e) { console.log(`[X] Codex models.json 更新失败: ${e.message}`) }
}

async function restart8788() {
  console.log('\n重启 8788 服务...')
  // 用 netstat 解析 PID（Get-NetTCPConnection 在部分环境下返回空，会静默失败）
  const oldPids = []
  try {
    const out = execFileSync('cmd', ['/c', 'netstat -ano'], { encoding: 'utf8' })
    for (const line of out.split(/\r?\n/)) {
      if (!/LISTENING/i.test(line)) continue
      const parts = line.trim().split(/\s+/)
      const local = parts[1] || ''
      const pid = parts[parts.length - 1]
      if (local.endsWith(':8788') && /^\d+$/.test(pid)) oldPids.push(pid)
    }
  } catch {}
  for (const p of oldPids) {
    try { process.kill(Number(p)); console.log(`  已结束旧进程 ${p}`) }
    catch (e) { console.log(`  [!] 结束进程 ${p} 失败: ${e.message}`) }
  }
  if (!oldPids.length) console.log('  没有在运行的 8788')
  await new Promise((r) => setTimeout(r, 1500))
  spawn('wscript.exe', [VBS], { detached: true, stdio: 'ignore' }).unref()
  console.log('  已拉起新进程')
  await new Promise((r) => setTimeout(r, 3500))
  try {
    const r = await fetch('http://127.0.0.1:8788/healthz', { signal: AbortSignal.timeout(4000) })
    console.log(`  8788 自检: HTTP ${r.status}`)
    return r.ok || r.status === 401
  } catch (e) {
    console.log(`  [X] 8788 没起来: ${e.message} —— 手动双击 start.vbs 再试`)
    return false
  }
}

// 用档位对应的主模型验证（聊天用的是主模型）
async function verifyProvider(p) {
  console.log(`\n验证 ${p.baseUrl} / ${p.proModel}...`)
  try {
    const res = await fetch(`${p.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${p.apiKey}` },
      body: JSON.stringify({
        model: p.proModel,
        messages: [{ role: 'user', content: '只回复两个字: 可用' }],
        max_tokens: 200,
      }),
      signal: AbortSignal.timeout(30000),
    })
    const data = await res.json().catch(() => ({}))
    if (res.ok) {
      const msg = (data.choices && data.choices[0] && data.choices[0].message) || {}
      const text = msg.content || msg.reasoning_content || msg.reasoning || ''
      console.log(`[OK] 请求成功, 模型回复: ${String(text).slice(0, 40)}`)
      return true
    }
    console.log(`[X] 请求失败 HTTP ${res.status}: ${JSON.stringify(data).slice(0, 160)}`)
    return false
  } catch (e) {
    console.log(`[!] 验证网络出错: ${e.message}`)
    return false
  }
}

async function switchTo(st, target) {
  const prev = st.active
  if (target === prev) {
    console.log(`已经在用${LABELS[prev]}了，无需切换。`)
    return
  }
  const p = st.providers[target]
  if (!p.apiKey) {
    const ans = (await ask(`${LABELS[target]}还没配过密钥，现在填一个（回车跳过）: `)).trim()
    if (!ans) { console.log('已取消，配置未改动。'); return }
    if (!KEY_ONLY_RE.test(ans)) { console.log('[X] 密钥格式不对: 应该是 sk- 开头的一长串'); return }
    p.apiKey = ans
  }
  console.log(`\n切换到 ${LABELS[target]}：${p.baseUrl}\n`)
  applyProvider(st, target)
  await restart8788()
  const ok = await verifyProvider(p)
  if (ok) {
    console.log(`\n完成！已切到${LABELS[target]}。聊天页刷新即可；Codex / DSH 重启后生效。`)
    return
  }
  console.log('\n验证没通过，可能密钥无效 / 欠费，或服务暂时不可用。')
  const rb = (await ask(`要切回${LABELS[prev]}吗？(Y/n): `)).trim().toLowerCase()
  if (rb === '' || rb === 'y' || rb === 'yes') {
    console.log(`\n回滚到 ${LABELS[prev]}...`)
    applyProvider(st, prev)
    await restart8788()
    console.log(`已切回${LABELS[prev]}。`)
  } else {
    console.log('保留当前配置。')
  }
}

async function editProvider(st) {
  const pick = (await ask('改哪一家？\n 1  官方      2  中继站\n> ')).trim()
  const key = pick === '1' ? 'official' : pick === '2' ? 'relay' : ''
  if (!key) { console.log('没有选择，退出。'); return }
  const p = st.providers[key]
  console.log(`\n${LABELS[key]} · 当前 ${p.baseUrl}`)
  let changed = false

  for (let i = 0; i < 3; i++) {
    const ans = (await ask(`新地址（回车 = 不改，当前 ${p.baseUrl}）: `)).trim()
    if (!ans) break
    if (!/^https?:\/\//i.test(ans)) {
      console.log('[X] 地址要 http:// 或 https:// 开头。')
      continue
    }
    if (/platform\.deepseek\.com/i.test(ans)) {
      console.log('[X] 这是 DeepSeek 网页地址，不是 API 接口。官方接口是 https://api.deepseek.com/v1')
      continue
    }
    const nb = normalizeUrl(ans)
    if (nb !== p.baseUrl) { p.baseUrl = nb; changed = true; console.log(`  地址 → ${nb}`) }
    break
  }

  const ansKey = (await ask(`新密钥（回车 = 不改，当前 ${maskKey(p.apiKey)}）: `)).trim()
  if (ansKey) {
    if (!KEY_ONLY_RE.test(ansKey)) console.log('[X] 密钥格式不对，未修改密钥。')
    else { p.apiKey = ansKey; changed = true; console.log('  密钥已更新') }
  }

  if (!changed) { console.log('没有改动。'); return }
  const local = existsSync(LOCAL_CONFIG) ? readJson(LOCAL_CONFIG) : {}
  saveLocal(st, local)
  console.log('[OK] 凭证库已保存')

  if (key === st.active) {
    console.log('\n这是当前通道，重新同步各系统并重启...')
    applyProvider(st, key)
    await restart8788()
    const ok = await verifyProvider(p)
    if (!ok) console.log('[!] 验证没通过，请检查地址/密钥。')
    else console.log('\n完成！')
  } else {
    const go = (await ask(`\n现在就切到${LABELS[key]}吗？(Y/n): `)).trim().toLowerCase()
    if (go === '' || go === 'y' || go === 'yes') await switchTo(st, key)
    else console.log(`已保存到凭证库，当前仍是${LABELS[st.active]}。`)
  }
}

async function main() {
  const { st } = loadState()

  // 按当前凭证库重新同步所有系统（迁移 / 修配置用，不验证）
  if (process.argv.includes('--sync')) {
    const p = st.providers[st.active]
    console.log(`按凭证库同步当前通道：${LABELS[st.active]} · ${p.baseUrl}\n`)
    applyProvider(st, st.active)
    await restart8788()
    console.log('\n完成！')
    closeAsk()
    return
  }

  const cur = st.providers[st.active]
  const other = st.active === 'relay' ? 'official' : 'relay'
  console.log('════════════════════════════════════')
  console.log(' 小咪 API 切换')
  console.log(` 当前：${LABELS[st.active]}`)
  console.log(`       ${cur.baseUrl}`)
  console.log(`       密钥 ${maskKey(cur.apiKey)}`)
  console.log('════════════════════════════════════\n')
  console.log(` 1  切换到${LABELS[other]}        （直接回车就切）`)
  console.log(' 2  改地址 / 密钥')
  const choice = (await ask('> ')).trim() || '1'
  if (choice === '1') await switchTo(st, other)
  else if (choice === '2') await editProvider(st)
  else console.log('没有这个选项，退出。')
  closeAsk()
}

main().catch((e) => { console.log('出错: ' + e.message); closeAsk(); process.exit(1) })
