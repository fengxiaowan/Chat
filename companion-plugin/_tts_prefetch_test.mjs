// Isolated regression test for the TTS prefetch scheduler in web/app.js.
// It evaluates the current implementation with mocked browser requests only.
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('./web/app.js', import.meta.url), 'utf8')
const start = source.indexOf('  const ttsPrefetch = new Map();')
const endMarker = '  function cancelTtsPrefetch(text) {'
const endStart = source.indexOf(endMarker, start)
const end = source.indexOf('\n  }', endStart) + 4
if (start < 0 || endStart < 0 || end < 4) throw new Error('Could not locate TTS prefetch implementation')

let active = 0
let maxActive = 0
const started = []
const finished = []
const context = {
  BASE: '/liao',
  URL: { createObjectURL: () => 'blob:mock', revokeObjectURL() {} },
  AbortController,
  setTimeout,
  clearTimeout,
  kickPump() {},
  fetch: (url, { signal }) => {
    const key = decodeURIComponent(url.split('text=')[1])
    started.push(key)
    active++
    maxActive = Math.max(maxActive, active)
    const complete = () => {
      active--
      finished.push(key)
    }
    if (key === '被取消的当前句') {
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => {
          complete()
          reject(new Error('aborted as expected'))
        }, { once: true })
      })
    }
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        complete()
        if (key === '失败句') reject(new Error('simulated network loss'))
        else resolve({ ok: true, blob: async () => ({ size: 1200 }) })
      }, 15)
    })
  },
}
vm.createContext(context)
vm.runInContext(
  source.slice(start, end) +
    '\n globalThis.prefetchForTest = prefetchTts; globalThis.cancelForTest = cancelTtsPrefetch; globalThis.stateForTest = ttsPrefetch; globalThis.queueForTest = ttsPrefetchQueue;',
  context,
)

context.prefetchForTest('被取消的当前句')
context.prefetchForTest('被取消的排队句')
context.cancelForTest('被取消的排队句')
context.prefetchForTest('取消后继续')
context.cancelForTest('被取消的当前句')
await new Promise((resolve) => setTimeout(resolve, 50))
context.prefetchForTest('失败句')
context.prefetchForTest('失败后继续')
await new Promise((resolve) => setTimeout(resolve, 60))

const result = {
  started,
  finished,
  maxConcurrentRequests: maxActive,
  directPlaybackFallbackCancelsPrefetch: /else \{\s*\/\/ [\s\S]*?cancelTtsPrefetch\(key\);/.test(
    source.slice(source.indexOf('  function playOne('), source.indexOf('  function waitPrefetch(')),
  ),
  queuedPlaybackFallbackRemovedRequest: !started.includes('被取消的排队句'),
  activePlaybackFallbackAbortedRequest: !context.stateForTest.has('被取消的当前句'),
  queueContinuedAfterAbort: finished.includes('取消后继续'),
  queueContinuedAfterNetworkFailure: finished.includes('失败后继续'),
  successfulAudioCached: context.stateForTest.get('取消后继续') === 'blob:mock',
}
console.log(JSON.stringify(result, null, 2))
const checks = [
  result.maxConcurrentRequests === 1,
  result.directPlaybackFallbackCancelsPrefetch,
  result.queuedPlaybackFallbackRemovedRequest,
  result.activePlaybackFallbackAbortedRequest,
  result.queueContinuedAfterAbort,
  result.queueContinuedAfterNetworkFailure,
  result.successfulAudioCached,
]
console.log(`\n${checks.filter(Boolean).length}/${checks.length} checks passed`)
if (!checks.every(Boolean)) process.exitCode = 1
