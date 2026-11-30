// 探索模块前端：开一趟、看进度、看汇报卡、看历史。
// 走 SSE 读进度（和聊天一样的长连接），结束时拿到汇报卡。
(() => {
  const $ = (id) => document.getElementById(id)
  let running = false
  let currentId = ''
  let abortCtl = null

  const fmtTokens = (n) => {
    const v = Number(n) || 0
    return v >= 1000 ? (v / 1000).toFixed(1) + 'k' : String(v)
  }

  const fmtDur = (ms) => {
    const s = Math.round((Number(ms) || 0) / 1000)
    if (s < 60) return s + ' 秒'
    return Math.floor(s / 60) + ' 分 ' + (s % 60) + ' 秒'
  }

  function setStatus(text) {
    const el = $('explore-status')
    if (el) el.textContent = text || ''
  }

  function setRunning(on) {
    running = !!on
    const go = $('explore-start')
    const stop = $('explore-stop')
    const live = $('explore-live')
    if (go) { go.disabled = running; go.textContent = running ? '在走了…' : '出门走走' }
    if (stop) stop.hidden = !running
    if (live) live.hidden = !running && !$('explore-steps').childElementCount
  }

  function clearSteps() {
    const box = $('explore-steps')
    if (box) box.innerHTML = ''
  }

  function addStep(text, cls) {
    const box = $('explore-steps')
    if (!box) return
    const d = document.createElement('div')
    d.className = 'explore-step' + (cls ? ' ' + cls : '')
    d.textContent = text
    box.appendChild(d)
    // 只留最近 8 行，避免长探索把面板撑爆
    while (box.childElementCount > 8) box.removeChild(box.firstElementChild)
  }

  // ---------- 历史 ----------
  async function loadHistory() {
    const box = $('explore-history')
    if (!box) return
    box.innerHTML = '<div class="explore-empty">读取中…</div>'
    try {
      const r = await fetch('/liao/explore/sessions', { cache: 'no-store', credentials: 'same-origin' })
      const d = await r.json()
      const list = (d && d.sessions) || []
      if (!list.length) {
        box.innerHTML = '<div class="explore-empty">还没出去走过。</div>'
        return
      }
      box.innerHTML = ''
      for (const item of list.slice(0, 12)) box.appendChild(await renderCard(item))
    } catch {
      box.innerHTML = '<div class="explore-empty">读取失败。</div>'
    }
  }

  async function renderCard(item) {
    const wrap = document.createElement('div')
    wrap.className = 'explore-card'
    const head = document.createElement('div')
    head.className = 'explore-card-title'
    const name = document.createElement('span')
    name.textContent = item.title || '自由探索'
    head.appendChild(name)
    if (item.status === 'running') {
      const b = document.createElement('span'); b.className = 'badge'; b.textContent = '在走'; head.appendChild(b)
    } else if (item.status === 'interrupted') {
      const b = document.createElement('span'); b.className = 'badge'; b.textContent = '断了'; head.appendChild(b)
    } else if (item.reason && item.reason !== 'done') {
      const b = document.createElement('span'); b.className = 'badge'; b.textContent = '提前回来'; head.appendChild(b)
    }
    wrap.appendChild(head)

    const text = document.createElement('div')
    text.className = 'explore-card-text'
    wrap.appendChild(text)

    const meta = document.createElement('div')
    meta.className = 'explore-card-meta'
    wrap.appendChild(meta)

    // 先放占位，再异步补详情（列表接口只有摘要，汇报卡在详情里）
    text.textContent = '…'
    try {
      const r = await fetch('/liao/explore/session?id=' + encodeURIComponent(item.id), { cache: 'no-store', credentials: 'same-origin' })
      const d = await r.json()
      const card = d && d.card
      if (card && card.text && card.text.trim()) {
        text.textContent = card.text
      } else if (item.status === 'interrupted' || item.status === 'done' || item.status === 'stopped') {
        // 不管是因为中断还是汇报失败，只要没留下文字，都给她一个补讲的机会
        text.textContent = item.status === 'interrupted' ? '这趟走到一半断了，没留下汇报。' : '这趟没留下文字。'
        const again = document.createElement('button')
        again.className = 'explore-again'
        again.textContent = '让她说说'
        again.addEventListener('click', () => recoverReport(item.id, text))
        wrap.appendChild(again)
      } else if (item.status === 'running') {
        text.textContent = '还在走。'
      } else {
        text.textContent = '（这趟没有留下文字）'
      }
      const used = d && d.used
      const parts = []
      if (used && used.exploreTokens) parts.push('探索约 ' + fmtTokens(used.exploreTokens) + ' token')
      if (d && d.durationMs) parts.push(fmtDur(d.durationMs))
      if (d && d.startedAt) parts.push(String(d.startedAt).slice(5, 16).replace('T', ' '))
      meta.textContent = parts.join(' · ')
    } catch {
      text.textContent = '（详情读取失败）'
    }
    return wrap
  }

  async function recoverReport(id, textEl) {
    textEl.textContent = '她在回想…'
    try {
      const r = await fetch('/liao/explore/report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ id }),
      })
      const d = await r.json()
      if (d && d.card && d.card.text) textEl.textContent = d.card.text
      else textEl.textContent = '没能想起来。'
    } catch {
      textEl.textContent = '生成失败。'
    }
    loadHistory()
  }

  // ---------- 开一趟 ----------
  async function start() {
    if (running) return
    const dir = ($('explore-direction') || {}).value || ''
    clearSteps()
    setRunning(true)
    setStatus('正在出门…')
    // 立即给出可见反馈：否则从点击到第一步之间有几秒空白，像没反应
    addStep('她收拾了一下，准备出门…', 'thinking')
    const live = $('explore-live')
    if (live) live.hidden = false
    abortCtl = new AbortController()
    try {
      const resp = await fetch('/liao/explore/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ direction: dir.trim() }),
        signal: abortCtl.signal,
      })
      if (!resp.ok || !resp.body) throw new Error('HTTP ' + resp.status)
      const reader = resp.body.getReader()
      const dec = new TextDecoder()
      let buf = ''
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        let cut
        while ((cut = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, cut)
          buf = buf.slice(cut + 2)
          for (const line of block.split('\n')) {
            if (!line.startsWith('data:')) continue
            let evt
            try { evt = JSON.parse(line.slice(5).trim()) } catch { continue }
            handleEvent(evt)
          }
        }
      }
    } catch (e) {
      if (e && e.name !== 'AbortError') setStatus('出错了：' + ((e && e.message) || e))
      addStep('出门失败了：' + ((e && e.message) || '未知错误'))
    } finally {
      setRunning(false)
      abortCtl = null
      loadHistory()
    }
  }

  function handleEvent(evt) {
    if (!evt) return
    if (evt.type === 'start') {
      currentId = evt.id
      const b = evt.budget || {}
      const el = $('explore-budget')
      if (el && b.exploreTokens) el.textContent = '预算约 ' + fmtTokens(b.exploreTokens) + ' token / ' + Math.round((b.maxMs || 0) / 60000) + ' 分钟'
      setStatus('出门了')
    } else if (evt.type === 'step') {
      if (evt.phase === 'thinking') addStep('第 ' + evt.seq + ' 步：她在想下一步…', 'thinking')
      else if (evt.phase === 'tool') addStep('第 ' + evt.seq + ' 步：' + toolLabel(evt.tool))
      else if (evt.phase === 'seen') addStep('　　看到了：' + (evt.preview || '（没有内容）'))
      else if (evt.phase === 'done') addStep('她决定回去了：' + (evt.thought || ''))
    } else if (evt.type === 'note') {
      addStep('　　记下新问题：' + evt.text)
    } else if (evt.type === 'report') {
      if (evt.phase === 'start') setStatus('在整理这趟的收获…')
      else if (evt.phase === 'done') {
        setStatus('回来了')
        const box = $('explore-steps')
        if (box) {
          const d = document.createElement('div')
          d.className = 'explore-step'
          d.style.marginTop = '6px'
          d.textContent = '—— ' + (evt.text || '')
          box.appendChild(d)
        }
      }
    } else if (evt.type === 'error') {
      setStatus('出错了：' + (evt.message || ''))
    }
  }

  function toolLabel(name) {
    const map = {
      search_web: '上网查了查',
      fetch_page: '打开一个网页看',
      search_memory: '翻了翻自己的记忆',
      list_threads: '看了看以前的对话',
      read_thread: '读了读某段旧聊天',
    }
    return map[name] || ('用了 ' + name)
  }

  async function stop() {
    if (!running || !currentId) return
    setStatus('叫她回来…')
    try {
      await fetch('/liao/explore/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ id: currentId }),
      })
    } catch {}
  }

  function bind() {
    const go = $('explore-start')
    if (go && !go.dataset.bound) { go.dataset.bound = '1'; go.addEventListener('click', start) }
    const st = $('explore-stop')
    if (st && !st.dataset.bound) { st.dataset.bound = '1'; st.addEventListener('click', stop) }
    const budget = $('explore-budget')
    if (budget && !budget.textContent) budget.textContent = '默认约 30k token / 8 分钟'
  }

  window.Explore = {
    activate() {
      bind()
      loadHistory()
    },
  }
})()
