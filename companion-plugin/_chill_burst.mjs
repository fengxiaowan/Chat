import { createChillBody } from './body-chill.js'
const body = createChillBody({ host: '127.0.0.1', port: 39540 })
const seq = ['Greeting', 'Fun', 'Sad', 'Shy', 'Excited', 'Agree']
for (const e of seq) {
  const r = await body.apply(e)
  console.log(e, '->', r.ok ? 'ok' : 'FAIL', r.expression)
  await new Promise((r) => setTimeout(r, 1200))
}
