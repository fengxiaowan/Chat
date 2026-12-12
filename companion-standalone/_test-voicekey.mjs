// 临时自测：直接跟按键桥进程对话，看 SendInput 到底注入了几个事件。
// 2 = 成功（Ctrl 按下 + Win 按下），0 = 被系统拒绝（UIPI / 权限）。
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const PS1 = fileURLToPath(new URL('./voice-key.ps1', import.meta.url))
const p = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS1], {
  windowsHide: true,
  stdio: ['pipe', 'pipe', 'pipe'],
})
p.stdout.setEncoding('utf8')
p.stderr.setEncoding('utf8')
p.stdout.on('data', (d) => console.log('[out]', JSON.stringify(d)))
p.stderr.on('data', (d) => console.log('[err]', d.trim().slice(0, 300)))
p.on('error', (e) => console.log('[spawn-error]', e.message))
p.on('exit', (c, sig) => console.log('[exit]', c, sig))
p.on('close', (c) => console.log('[close]', c))

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

await wait(2500)          // 等 Add-Type 编译完
p.stdin.write('ping\n')
await wait(300)
p.stdin.write('down\n')
await wait(1200)          // 按住 1.2 秒，足够看到微信的反应
p.stdin.write('up\n')
await wait(400)
p.stdin.write('quit\n')
await wait(800)
p.kill()
console.log('done')
