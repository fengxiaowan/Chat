// TTS 缓存上限：超过上限按最旧优先整组删除（.mp3 + .txt），最近写入的受保护。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pruneTtsCache } from './index.js'

const results = []
const ok = (name, cond, extra) => { results.push(!!cond); console.log((cond ? 'PASS  ' : 'FAIL  ') + name + (extra ? '  ' + extra : '')) }

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tts-prune-'))
try {
  const now = Date.now()
  // 5 组：每组 mp3 30 字节 + txt 5 字节 = 35 字节，mtime 由旧到新
  for (let i = 0; i < 5; i++) {
    const h = 'hash' + i
    fs.writeFileSync(path.join(dir, h + '.mp3'), Buffer.alloc(30, i))
    fs.writeFileSync(path.join(dir, h + '.txt'), 'text' + i)
    const t = new Date(now - (5 - i) * 3600 * 1000)
    fs.utimesSync(path.join(dir, h + '.mp3'), t, t)
    fs.utimesSync(path.join(dir, h + '.txt'), t, t)
  }
  const r = await pruneTtsCache(dir, 70, { protectMs: 0 })
  const left = fs.readdirSync(dir).sort()
  console.log('  left:', left.join(', '), JSON.stringify(r))
  ok('总大小降到上限内', r.keptBytes <= 70, 'keptBytes=' + r.keptBytes)
  ok('保留了最新 2 组', left.join(',') === 'hash3.mp3,hash3.txt,hash4.mp3,hash4.txt', left.join(','))
  ok('删除的组 txt 一并删掉', !fs.existsSync(path.join(dir, 'hash0.mp3')) && !fs.existsSync(path.join(dir, 'hash0.txt')))
  ok('统计正确', r.kept === 2 && r.removed === 3, JSON.stringify(r))
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}

// 保护期：最近写入的不删；即便上限很小也至少保留最新一组
{
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'tts-prune2-'))
  try {
    const now = Date.now()
    for (let i = 0; i < 3; i++) {
      const h = 'h' + i
      fs.writeFileSync(path.join(dir2, h + '.mp3'), Buffer.alloc(50, i))
      const t = new Date(i === 2 ? now : now - 3600 * 1000 * (3 - i))
      fs.utimesSync(path.join(dir2, h + '.mp3'), t, t)
    }
    const r = await pruneTtsCache(dir2, 10, { protectMs: 60 * 1000 })
    const left = fs.readdirSync(dir2).sort()
    console.log('  left2:', left.join(', '), JSON.stringify(r))
    ok('保护期内的新文件不删', left.includes('h2.mp3'))
    ok('即使上限很小也至少保留最新一组', r.kept >= 1)
  } finally {
    fs.rmSync(dir2, { recursive: true, force: true })
  }
}

const pass = results.filter(Boolean).length
console.log(`\n${pass}/${results.length} PASS`)
process.exit(pass === results.length ? 0 : 1)
