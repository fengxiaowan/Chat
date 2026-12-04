// 探索模块前端：开一趟、看进度、看汇报卡、看历史。
// 走 SSE 读进度（和聊天一样的长连接），结束时拿到汇报卡。
(() => {
  const $ = (id) => document.getElementById(id)
  let running = false
  let currentId = ''
  let abortCtl = null
  // 当前探索模式：'web' 上网 / 'inner' 内观。存在本地，下次打开沿用。
  let mode = (localStorage.getItem('companion.exploreMode') === 'inner') ? 'inner' : 'web'

  function applyMode(m) {
    mode = m === 'inner' ? 'inner' : 'web'
    try { localStorage.setItem('companion.exploreMode', mode) } catch {}
    const shell = $('explore-shell')
    if (shell) shell.classList.toggle('inner', mode === 'inner')
    // 顶部开关高亮
    document.querySelectorAll('.explore-mode-opt').forEach((b) => {
      b.classList.toggle('active', b.dataset.mode === mode)
    })
    // 输入框提示
    const dirEl = $('explore-direction')
    if (dirEl) dirEl.placeholder = mode === 'inner'
      ? '想让她在记忆里翻点什么？（留空就让她自己找一段慢慢想）'
      : '想让她往哪儿走？（留空就是完全自由探索）'
    // 按钮文案（没在跑的时候）
    if (!running) { const go = $('explore-start'); if (go) go.textContent = mode === 'inner' ? '安静想想' : '出门走走' }
    // 区块标题
    const st = document.querySelector('.explore-section-title')
    if (st) st.textContent = mode === 'inner' ? '这几次回想' : '这几次出门'
  }

  const fmtTokens = (n) => {
    const v = Number(n) || 0
    return v >= 1000 ? (v / 1000).toFixed(1) + 'k' : String(v)
  }

  const fmtDur = (ms) => {
    const s = Math.round((Number(ms) || 0) / 1000)
    if (s < 60) return s + ' 秒'
    return Math.floor(s / 60) + ' 分 ' + (s % 60) + ' 秒'
  }

  // 时间显示：存储是 UTC ISO，必须转成本地时间再显示，否则会差 8 小时（之前显示 17:19 实际是 01:19）。
  const fmtLocal = (iso) => {
    const d = new Date(iso)
    if (isNaN(d.getTime())) return ''
    const p = (n) => String(n).padStart(2, '0')
    return (d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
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
    if (go) {
      go.disabled = running
      go.textContent = running ? (mode === 'inner' ? '在想…' : '在走了…') : (mode === 'inner' ? '安静想想' : '出门走走')
    }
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
    // 始终停在最下端。两个坑：
    //  1) 真正滚动的是外层 .explore-live，不是这层 .explore-steps；
    //  2) 必须等下一帧再设，否则新元素还没布局、scrollHeight 是旧值。
    const scroller = box.closest('.explore-live') || box
    requestAnimationFrame(() => { scroller.scrollTop = scroller.scrollHeight })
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
      // 只渲染最近 10 次；更早的不删、仍在服务器留档，只是不在这里展开
      for (const item of list.slice(0, 10)) box.appendChild(await renderCard(item))
      if (list.length > 10) {
        const more = document.createElement('div')
        more.className = 'explore-empty'
        more.textContent = '更早的 ' + (list.length - 10) + ' 次已留档，暂不显示'
        box.appendChild(more)
      }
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
    } else if (item.status === 'waiting') {
      const b = document.createElement('span'); b.className = 'badge'; b.textContent = '等你贴正文'; head.appendChild(b)
    } else if (item.status === 'interrupted') {
      const b = document.createElement('span'); b.className = 'badge'; b.textContent = '断了'; head.appendChild(b)
    } else if (item.reason && item.reason !== 'done') {
      const b = document.createElement('span'); b.className = 'badge'; b.textContent = '提前回来'; head.appendChild(b)
    }
    wrap.appendChild(head)

    const text = document.createElement('div')
    text.className = 'explore-card-text'
    // 默认折叠：只显示标题行，点一下才展开看内容。历史多了也不至于长得没边。
    text.hidden = true
    wrap.appendChild(text)

    const meta = document.createElement('div')
    meta.className = 'explore-card-meta'
    meta.hidden = true
    wrap.appendChild(meta)

    head.classList.add('collapsible')
    head.title = '点开展开 / 收起'
    head.addEventListener('click', () => {
      const open = text.hidden
      text.hidden = !open
      meta.hidden = !open
      head.classList.toggle('open', open)
    })

    // 先放占位，再异步补详情（列表接口只有摘要，汇报卡在详情里）
    text.textContent = '…'
    try {
      const r = await fetch('/liao/explore/session?id=' + encodeURIComponent(item.id), { cache: 'no-store', credentials: 'same-origin' })
      const d = await r.json()
      const card = d && d.card
      if (card && card.text && card.text.trim()) {
        text.textContent = card.text
      } else if (item.status === 'waiting') {
        // 这趟停在「等你帮打开页面」，展开后可以直接贴正文续跑
        const w = d && d.waitingFor
        text.textContent = '她卡在一个打不开的页面，想请你帮看看。'
        const again = document.createElement('button')
        again.className = 'explore-again'
        again.textContent = '贴正文 / 让她继续'
        again.addEventListener('click', () => {
          head.classList.add('open'); text.hidden = false; meta.hidden = false
          showPastePanel({ id: item.id, target: w && w.target, why: w && w.reason })
        })
        wrap.appendChild(again)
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
      if (d && d.startedAt) parts.push(fmtLocal(d.startedAt))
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
    const dirEl = $('explore-direction')
    const dir = (dirEl || {}).value || ''
    // 出门前你们在聊什么：让探索有来龙去脉，不然会前言不搭后语
    let chatContext = []
    try { chatContext = window.CompanionContext ? window.CompanionContext.recent(10) : [] } catch {}
    clearSteps()
    setRunning(true)
    setStatus('正在出门…')
    // 点了就清空输入框：主题已经记进这次探索里了，留在框里容易误以为没生效
    if (dirEl) dirEl.value = ''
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
        body: JSON.stringify({ direction: dir.trim(), chatContext, mode }),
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
        // 回来后把收获带回聊天窗口，这样聊天里的她能接着讲，而不是两套人格。
        try {
          if (evt.text && window.CompanionContext) window.CompanionContext.returnFromExplore(evt.text, evt.parts)
        } catch {}
      }
    } else if (evt.type === 'error') {
      setStatus('出错了：' + (evt.message || ''))
    } else if (evt.type === 'need_help') {
      // 她卡在一个打不开的页面，暂停等对方贴正文
      showPastePanel(evt)
    }
  }

  let waitingId = ''
  function showPastePanel(evt) {
    waitingId = evt.id || currentId
    setRunning(false)
    setStatus('在等你帮忙打开一个页面…')
    const panel = $('explore-paste')
    if (!panel) return
    $('explore-paste-target').textContent = evt.target || '（没给具体链接）'
    $('explore-paste-why').textContent = evt.why || ''
    $('explore-paste-text').value = ''
    panel.hidden = false
    panel.scrollIntoView({ block: 'nearest' })
  }

  async function resumeExplore(withText) {
    const id = waitingId || currentId
    if (!id) return
    // 不截断：对方可能贴整篇长文。全文交给服务端存成可翻文档，
    // 她再自己用 read_doc 翻页。这里只做一个极高上限兜底，防止误贴超大文本打爆请求。
    const text = String(($('explore-paste-text') || {}).value || '').slice(0, 200000)
    const panel = $('explore-paste')
    if (panel) panel.hidden = true
    setRunning(true)
    setStatus(withText && text.trim() ? '收到正文，接着走…' : '让她自己接着走…')
    abortCtl = new AbortController()
    try {
      const resp = await fetch('/liao/explore/resume', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ id, text: withText ? text : '' }),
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
          const block = buf.slice(0, cut); buf = buf.slice(cut + 2)
          for (const line of block.split('\n')) {
            if (!line.startsWith('data:')) continue
            let e; try { e = JSON.parse(line.slice(5).trim()) } catch { continue }
            handleEvent(e)
          }
        }
      }
    } catch (e) {
      if (e && e.name !== 'AbortError') setStatus('续跑出错：' + ((e && e.message) || e))
    } finally {
      setRunning(false)
      abortCtl = null
      waitIdReset()
      loadHistory()
    }
  }
  function waitIdReset() { waitingId = '' }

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
    // 模式切换：上网 / 内观
    document.querySelectorAll('.explore-mode-opt').forEach((b) => {
      if (b.dataset.bound) return
      b.dataset.bound = '1'
      b.addEventListener('click', () => { if (!running) applyMode(b.dataset.mode) })
    })
    const st = $('explore-stop')
    if (st && !st.dataset.bound) { st.dataset.bound = '1'; st.addEventListener('click', stop) }
    const budget = $('explore-budget')
    if (budget && !budget.textContent) budget.textContent = '预算读取中…'
    // 点按钮前就拉真实默认预算，保证「点前/点后」一致
    if (!bind._budgetLoaded) {
      bind._budgetLoaded = true
      fetch('/liao/explore/meta', { cache: 'no-store', credentials: 'same-origin' })
        .then((r) => r.ok ? r.json() : null)
        .then((d) => {
          const b = d && d.defaultBudget
          if (b && budget && !running) {
            budget.textContent = '预算约 ' + fmtTokens(b.exploreTokens) + ' token / ' + Math.round((b.maxMs || 0) / 60000) + ' 分钟'
          }
        })
        .catch(() => { if (budget && !running && budget.textContent === '预算读取中…') budget.textContent = '' })
    }
    const send = $('explore-paste-send')
    if (send && !send.dataset.bound) { send.dataset.bound = '1'; send.addEventListener('click', () => resumeExplore(true)) }
    const skip = $('explore-paste-skip')
    if (skip && !skip.dataset.bound) { skip.dataset.bound = '1'; skip.addEventListener('click', () => resumeExplore(false)) }
  }

  window.Explore = {
    activate() {
      bind()
      applyMode(mode)
      loadHistory()
    },
    // 从聊天窗口的卡片直接出发：切到探索页，填入主题，开始走
    startFromChat(topic) {
      bind()
      loadHistory()
      const dirEl = $('explore-direction')
      if (dirEl) dirEl.value = topic || ''
      start()
    },
  }
})()
