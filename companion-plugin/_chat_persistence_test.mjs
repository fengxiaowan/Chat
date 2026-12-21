// Isolated regression test for the browser-side chat save path.
// Uses mocked storage and requests, and never contacts the live companion server.
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('./web/app.js', import.meta.url), 'utf8')
const start = source.indexOf('  function scheduleSave(delay = 120) {')
const end = source.indexOf('\n  // ---------- 逐条吐气泡 ----------', start)
if (start < 0 || end < 0) throw new Error('Could not locate chat save implementation')

const writes = []
let offlineMarked = false
let saveRequests = 0
const context = {
  BASE: '/liao',
  S: {
    threadId: 'zz-test-persistence',
    title: 'isolated save test',
    history: [{ role: 'user', content: 'mobile message', ts: 100 }],
    notes: {},
    notesRev: '',
    clearNotes: false,
    dropped: [],
    createdAt: '2026-12-21T00:00:00.000Z',
  },
  LS: { hist: 'hist', notes: 'notes', notesRev: 'notesRev', thread: 'thread' },
  CACHE_MAX: 20,
  saveTimer: null,
  saveBusy: false,
  saveAgain: false,
  AbortController,
  setTimeout: (callback, ms) => setTimeout(callback, Math.min(ms, 15)),
  clearTimeout,
  write: (key, value) => writes.push([key, value]),
  titleOf: () => 'isolated save test',
  setDropped() {},
  droppedKeys: () => new Set(),
  withoutDropped: (messages) => messages,
  mergeMessages: (a, b) => [...a, ...b],
  dedupeDropped: () => [],
  normalizeNotes: (notes) => notes,
  renderMem() {},
  markOffline: () => { offlineMarked = true },
  isNetworkError: (error) => error && error.name === 'AbortError',
  fetch: (url, options = {}) => {
    if (url.endsWith('/save')) {
      saveRequests += 1
      return Promise.resolve({ ok: true, json: async () => ({}) })
    }
    return new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        const error = new Error('mock request aborted')
        error.name = 'AbortError'
        reject(error)
      }, { once: true })
    })
  },
}
vm.createContext(context)
vm.runInContext(source.slice(start, end) + '\n globalThis.saveForTest = saveNow;', context)

const pending = context.saveForTest()
await new Promise((resolve) => setTimeout(resolve, 20))
const localSavedBeforeNetworkFinished = writes.some(([key, value]) =>
  key === 'hist' && value.some((message) => message.content === 'mobile message'),
)
await pending

const result = {
  localHistoryWrittenBeforeNetworkFinished: localSavedBeforeNetworkFinished,
  currentFailureStillAttemptsSave: saveRequests === 1,
}
console.log(JSON.stringify(result, null, 2))
const checks = Object.values(result)
console.log(`\n${checks.filter(Boolean).length}/${checks.length} checks passed`)
if (!checks.every(Boolean)) process.exitCode = 1
