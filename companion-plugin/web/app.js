(() => {
  const $ = (id) => document.getElementById(id);
  const list = $('list');
  const input = $('input');
  const sendBtn = $('send');

  // 折叠 / 展开侧栏（形象 + 下棋）
  const layout = $('companion-layout');
  const collapseBtn = $('avatar-collapse');
  const COLLAPSE_KEY = 'companion.avatarCollapsed.v1';
  if (layout && collapseBtn) {
    // 恢复上次的折叠状态
    if (localStorage.getItem(COLLAPSE_KEY) === '1') layout.classList.add('collapsed');
    const expandBtn0 = $('avatar-expand');
    if (expandBtn0) expandBtn0.hidden = localStorage.getItem(COLLAPSE_KEY) !== '1';
    collapseBtn.addEventListener('click', () => {
      const collapsed = layout.classList.toggle('collapsed');
      localStorage.setItem(COLLAPSE_KEY, collapsed ? '1' : '0');
      collapseBtn.title = collapsed ? '展开侧栏' : '收起侧栏';
      const expandBtn = $('avatar-expand');
      if (expandBtn) expandBtn.hidden = !collapsed;
    });
    const expandBtn = $('avatar-expand');
    if (expandBtn) expandBtn.addEventListener('click', () => collapseBtn.click());
  }

  // 拖拽分隔条调整侧栏与聊天区的上下比例（移动端）
  const splitBar = $('split-bar');
  if (splitBar && layout) {
    let dragging = false;
    const SPLIT_KEY = 'companion.splitHeight.v1';
    const savedH = parseFloat(localStorage.getItem(SPLIT_KEY));
    if (Number.isFinite(savedH) && savedH >= 20 && savedH <= 92) {
      layout.style.setProperty('--side-h', savedH + '%');
    }
    splitBar.addEventListener('pointerdown', (e) => {
      dragging = true;
      splitBar.setPointerCapture && splitBar.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    splitBar.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const rect = layout.getBoundingClientRect();
      let pct = ((e.clientY - rect.top) / rect.height) * 100;
      pct = Math.max(20, Math.min(92, pct));
      layout.style.setProperty('--side-h', pct + '%');
    });
    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      const pct = parseFloat(layout.style.getPropertyValue('--side-h')) || 72;
      localStorage.setItem(SPLIT_KEY, String(pct));
    };
    splitBar.addEventListener('pointerup', endDrag);
    splitBar.addEventListener('pointercancel', endDrag);
    // 触摸屏上浏览器会做「触摸修正」：点到细小的、不可点击的元素时，会就近改派给旁边
    // 可点击的大元素。罗盘整块都能点，14px 的分隔条就被它吃掉了，拖不动。
    // 挂一个空 click 监听，让分隔条被认成可点击目标，触摸修正就不会改派。
    splitBar.addEventListener('click', () => {});
  }

  const BASE = '/liao';
  const LS = {
    hist: 'companion.history.v3',
    notes: 'companion.notes.v4',
    notesRev: 'companion.notesrev.v1',
    thread: 'companion.thread.v1',
    dropped: 'companion.dropped.v1',
    regen: 'companion.regen.v1',
  };
  const EMPTY_NOTES = { about_you: [], how_to_talk: [], between_us: [], about_me: [] };
  // 本地缓存多少条：够翻一段历史，又不至于把 localStorage 撑爆
  const CACHE_MAX = 600;

  const S = {
    history: [],
    total: 0,
    hasMore: false,
    notes: normalizeNotes(EMPTY_NOTES),
    // 从「她记住的」里挤出来的旧条目（不再常驻，但聊到关键词会想起），只用于展示
    notesArchive: [],
    // 记忆版本号（乐观锁）：只有基于当前版本的改动才允许覆盖服务端记忆，
    // 防止旧标签页/手机里残留的旧 localStorage 把新记忆冲掉。
    notesRev: '',
    threadId: '',
    title: '',
    limit: 26,
    model: '',
    gptReasoningEffort: 'medium',
    gen: 0,
    queue: [],
    idx: 0,
    done: true,
    wake: null,
    typing: null,
    notesBusy: false,
    // 「清空记忆」要显式告诉服务器这次是主动清空，否则服务器会当成
    // 「这个客户端只是没带 notes」而保留原记忆（防误清）。
    clearNotes: false,
    dropped: [],   // 被重生成替换掉的旧消息
  };
  let ctrl = null;
  let saveTimer = null;
  let saveBusy = false;
  let saveAgain = false;
  let saveRetries = 0;

  // 给「探索」模块用的桥：把聊天的上下文借给它，并把探索的收获说回聊天。
  // 这样探索和聊天共用同一段对话，不再像两个人。
  window.CompanionContext = {
    recent(n = 10) {
      return (S.history || [])
        .filter((m) => m && typeof m.content === 'string' && m.content.trim())
        .slice(-n)
        .map((m) => ({ role: m.role, content: m.content.slice(0, 300) }))
    },
    returnFromExplore(text, parts) {
      const t = String(text || '').trim()
      if (!t) return
      // 分成几段接回聊天：一段一个气泡、逐句朗读。
      // 一整段贴上去既没朗读，长句 TTS 也更容易失败。
      const list = Array.isArray(parts) && parts.length ? parts.filter(Boolean) : [t]
      const baseTs = Date.now()
      list.forEach((piece, i) => {
        const ts = baseTs + i
        // 历史里存整段（保证聊天上下文完整），气泡上分段
        if (i === 0) S.history.push({ role: 'assistant', content: t, ts, meta: { explore: true } })
        const el = addBubble('assistant', piece, undefined, undefined, ts)
        enqueueTts(piece, el)
      })
      try { renderRegenBtns() } catch {}
      scheduleSave(300)
      updateUsage()
      S.lastExplore = { text: t, ts: baseTs }
    },
  }

  // 重生成状态：只针对「最新一轮」，不碰更早的对话
  // round = {
  //   userTs:    我这句的时间戳（骰子按钮挂在它下面）
  //   startIndex: 这一轮开始前 S.history 的长度（她说的都在这之后）
  //   rejected:  已经被否掉的几版（每版 = 那一轮她的几句话拼起来的字符串）
  //   attempt:    已经重生成过几次
  //   busy:       正在重生成中
  // }
  const T = { round: null }

  // 重生成状态持久化：刷新后只要最后一句是我说的、后面是她回的，
  // 骰子就该还在——否则模型卡住非刷新不可时，重生成能力就丢了。
  function saveRound() {
    const r = T.round
    if (!r || !r.userTs) { write(LS.regen, null); return }
    write(LS.regen, {
      userTs: r.userTs,
      rejected: (r.rejected || []).slice(-3),
      current: r.current || '',
      attempt: r.attempt || 0,
      text: r.text || '',
    })
  }
  // 刷新后重建：用最后一条 user 消息，后面若只有 assistant 消息就算「可重生成的一轮」
  function restoreRound() {
    const saved = read(LS.regen, null)
    const h = Array.isArray(S.history) ? S.history : []
    // 从后往前找最后一条 user
    let ui = -1
    for (let i = h.length - 1; i >= 0; i--) {
      if (h[i] && h[i].role === 'user') { ui = i; break }
    }
    if (ui < 0) return
    const after = h.slice(ui + 1)
    // 后面已经有新的 user 了，这一轮就不是最新的
    if (after.some((m) => m && m.role === 'user')) return
    const u = h[ui]
    // 优先用存档里同一轮的记录（保留次数、被否版本）
    const same = saved && String(saved.userTs) === String(u.ts) ? saved : null
    T.round = {
      userTs: u.ts,
      startIndex: h.length,
      rejected: same && Array.isArray(same.rejected) ? same.rejected.slice(-3) : [],
      // 刷新后当前这版已完整落盘，直接算作「当前版本」
      current: after.filter((m) => m && m.role === 'assistant').map((m) => m.content).join(''),
      active: false,
      attempt: same ? (Number(same.attempt) || 0) : 0,
      busy: false,
      text: same && same.text ? same.text : u.content,
      images: u.imgs || u.img || null,
    }
  }

  // 被重生成替换掉的旧消息（ts+内容），用来让服务器真正删掉它们。
  // 只保留最近一小批，避免无限增长。
  function droppedKeys() {
    const set = new Set()
    for (const d of (S.dropped || [])) set.add(String(d.ts) + '|' + String(d.content || ''))
    return set
  }
  // 墓碑去重：重复删除同一条 / 多次保存会把重复项堆进来，占满上限把真正要删的挤掉。
  function dedupeDropped(list) {
    const seen = new Set()
    const out = []
    for (const d of (Array.isArray(list) ? list : [])) {
      if (!d) continue
      const k = String(d.ts) + '|' + String(d.content || '')
      if (seen.has(k)) continue
      seen.add(k)
      out.push({ ts: d.ts, content: String(d.content || '') })
    }
    return out
  }

  function read(k, d) {
    try {
      const v = localStorage.getItem(k);
      return v === null ? d : JSON.parse(v);
    } catch { return d; }
  }
  function write(k, v) {
    try { localStorage.setItem(k, JSON.stringify(v)); } catch {}
  }
  function normalizeNotes(n) {
    const out = {};
    for (const k of Object.keys(EMPTY_NOTES)) {
      out[k] = Array.isArray(n && n[k]) ? n[k].filter((x) => typeof x === 'string') : [];
    }
    return out;
  }
  // 两个设备各自的本地记录取并集，避免后保存的一方覆盖另一方
  // 服务器「墓碑清单」：删过的消息，本地缓存里也不许再显示。
  // 手机上删掉的东西，电脑浏览器还留着旧缓存时会看到——这是同一份本地缓存。
  let serverDropped = new Set()
  function setDropped(list) {
    serverDropped = new Set()
    const arr = Array.isArray(list) ? list : []
    for (const x of arr) {
      serverDropped.add(String(x.ts) + '|' + String(x.content || ''))
    }
    // 也存到本地：下次首屏能立刻过滤，不用等服务器
    if (arr.length) write(LS.dropped, arr.slice(-2000))
  }
  function withoutDropped(list) {
    if (!serverDropped.size) return list
    return (list || []).filter((m) => !serverDropped.has(String(m && m.ts) + '|' + String((m && m.content) || '')))
  }
  function mergeMessages(server, local) {
    const seen = new Set();
    const out = [];
    for (const m of (Array.isArray(server) ? server : [])) {
      const key = (m && m.ts || '') + '|' + (m && m.role) + '|' + (m && m.content);
      seen.add(key);
      out.push(m);
    }
    for (const m of (Array.isArray(local) ? local : [])) {
      const key = (m && m.ts || '') + '|' + (m && m.role) + '|' + (m && m.content);
      if (!seen.has(key)) { seen.add(key); out.push(m); }
    }
    // 服务器只返回最近一段时，本地更老的消息会被拼到后面；按时间戳重新排好
    out.sort((a, b) => (Number(a && a.ts) || 0) - (Number(b && b.ts) || 0));
    return out;
  }
  const newId = () => 't-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
  const titleOf = (h) => {
    const first = (h || []).find((m) => m.role === 'user');
    return first ? first.content.slice(0, 20) : '未命名';
  };

  // ---------- 视图 ----------
  function scrollBottom() {
    requestAnimationFrame(() => { list.scrollTop = list.scrollHeight; });
  }
  // 图片是异步加载的，加载完会把内容撑高；只要用户没往上翻，就一直贴在底部
  let followBottom = true;
  let lastScrollTop = 0;
  list.addEventListener('scroll', () => {
    const t = list.scrollTop;
    if (t < lastScrollTop - 4) followBottom = false;
    else if (t > lastScrollTop + 4) followBottom = true;
    lastScrollTop = t;
  });
  function keepBottom() {
    if (followBottom) scrollBottom();
  }
  function setStatus(text, typing) {
    const el = $('status');
    el.textContent = text;
    el.classList.toggle('typing', !!typing);
  }
  function avatarState(state) {
    window.dispatchEvent(new CustomEvent('companion-avatar', { detail: { state } }));
  }
  // 游戏心声：只显示气泡（可选朗读），不写入聊天历史，避免污染记忆/事件卡
  function gameSay(text, withTts) {
    if (!text) return;
    if (withTts) prefetchTts(text);
    const bubbleEl = addBubble('assistant', text);
    if (withTts) enqueueTts(text, bubbleEl);
    // 写进短期上下文（她这几轮能接上），但打 game 标记，保存/事件卡时过滤
    S.history.push({ role: 'assistant', content: text, ts: Date.now(), meta: { game: true } });
  }

  // ---------- 下棋：井字棋 + 五子棋 ----------
  // 棋盘用 canvas 渲染（五子棋 15×15 用 DOM 格子会卡），落子决策来自后端 game-move（小喵本人）。
  // 3D 形象已断开，不再参与；以后想恢复形象，见 git 历史里的 avatar.js。
  const GAME_KEY = 'companion.game.v2';
  const TIC_KEY = 'companion.game.tictactoe.v1';
  const GOMOKU_KEY = 'companion.game.gomoku.v1';
  const G = {
    kind: 'tictactoe',   // 'tictactoe' | 'gomoku'
    size: 3,
    board: Array(9).fill(''),
    turn: 'user',        // 用户先手
    over: false,
    winner: '',          // 'user' | 'assistant' | 'draw'
    busy: false,
    lastMove: -1,
  };
  const boardEl = $('board');
  const gameStatusEl = $('game-status');
  const gameTitleEl = $('game-title');

  function makeBoard(size) { return Array(size * size).fill(''); }
  function gameKey() { return G.kind === 'gomoku' ? GOMOKU_KEY : TIC_KEY; }

  function loadGame() {
    // 优先读新键，兼容旧键
    const g = read(gameKey(), null) || read(GAME_KEY, null);
    if (g && Array.isArray(g.board)) {
      const size = Number(g.size) || (g.board.length === 225 ? 15 : g.board.length === 9 ? 3 : 0);
      if (size === 3 || size === 15) {
        G.kind = size === 15 ? 'gomoku' : 'tictactoe';
        G.size = size;
        G.board = g.board.slice();
        G.turn = g.turn === 'assistant' ? 'assistant' : 'user';
        G.over = !!g.over;
        G.winner = ['user', 'assistant', 'draw'].includes(g.winner) ? g.winner : '';
        G.lastMove = Number.isInteger(g.lastMove) ? g.lastMove : -1;
      }
    }
  }
  function saveGame() {
    write(gameKey(), { kind: G.kind, size: G.size, board: G.board, turn: G.turn, over: G.over, winner: G.winner, lastMove: G.lastMove });
  }
  function checkWinner(board, size) {
    const win = size === 15 ? 5 : 3;
    const dirs = [[0, 1], [1, 0], [1, 1], [1, -1]];
    let winCells = null;
    for (let i = 0; i < size * size; i++) {
      const v = board[i];
      if (!v) continue;
      const r = Math.floor(i / size), c = i % size;
      for (const [dr, dc] of dirs) {
        const cells = [i];
        for (let step = -1; step <= 1; step += 2) {
          let rr = r + dr * step, cc = c + dc * step;
          while (rr >= 0 && rr < size && cc >= 0 && cc < size && board[rr * size + cc] === v) {
            cells.push(rr * size + cc);
            rr += dr * step; cc += dc * step;
          }
        }
        if (cells.length >= win) {
          const uniq = [...new Set(cells)];
          if (!winCells) return { winner: v, line: uniq };
        }
      }
    }
    return board.every((v) => v) ? { winner: 'draw', line: null } : { winner: '', line: null };
  }
  function drawBoardImage() {
    const size = G.size;
    if (G.kind === 'tictactoe') return drawTicImage();
    return drawGomokuImage(size);
  }
  function drawTicImage() {
    const SZ = 300;
    const cv = document.createElement('canvas');
    cv.width = SZ; cv.height = SZ;
    const ctx = cv.getContext('2d');
    const cell = SZ / 3;
    ctx.fillStyle = '#fdfaf7'; ctx.fillRect(0, 0, SZ, SZ);
    ctx.strokeStyle = '#c9b8b0'; ctx.lineWidth = 4; ctx.lineCap = 'round';
    for (let k = 1; k < 3; k++) {
      const p = cell * k;
      ctx.beginPath(); ctx.moveTo(p, 0); ctx.lineTo(p, SZ); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(0, p); ctx.lineTo(SZ, p); ctx.stroke();
    }
    for (let i = 0; i < 9; i++) {
      const v = G.board[i];
      if (!v) continue;
      const r = Math.floor(i / 3), c = i % 3;
      const cx = c * cell + cell / 2, cy = r * cell + cell / 2;
      ctx.lineWidth = 12;
      if (v === 'user') {
        ctx.strokeStyle = '#6f9ed9';
        const off = cell * 0.24;
        ctx.beginPath();
        ctx.moveTo(cx - off, cy - off); ctx.lineTo(cx + off, cy + off);
        ctx.moveTo(cx + off, cy - off); ctx.lineTo(cx - off, cy + off);
        ctx.stroke();
      } else {
        ctx.strokeStyle = '#d98b8b';
        ctx.beginPath(); ctx.arc(cx, cy, cell * 0.27, 0, Math.PI * 2); ctx.stroke();
      }
    }
    return cv.toDataURL('image/png');
  }
  function drawGomokuImage(size) {
    const SZ = size === 15 ? 600 : 300;
    const cv = document.createElement('canvas');
    cv.width = SZ; cv.height = SZ;
    const ctx = cv.getContext('2d');
    const pad = SZ / (size + 1) / 2;
    const step = (SZ - pad * 2) / (size - 1);
    ctx.fillStyle = '#f8f1ea'; ctx.fillRect(0, 0, SZ, SZ);
    ctx.strokeStyle = '#c9b8b0'; ctx.lineWidth = size === 15 ? 2 : 4; ctx.lineCap = 'round';
    for (let k = 0; k < size; k++) {
      const p = pad + k * step;
      ctx.beginPath(); ctx.moveTo(pad, p); ctx.lineTo(SZ - pad, p); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(p, pad); ctx.lineTo(p, SZ - pad); ctx.stroke();
    }
    for (let i = 0; i < size * size; i++) {
      const v = G.board[i];
      if (!v) continue;
      const r = Math.floor(i / size), c = i % size;
      const cx = pad + c * step, cy = pad + r * step;
      if (v === 'user') {
        ctx.fillStyle = '#2f2f2f'; ctx.beginPath(); ctx.arc(cx, cy, step * 0.38, 0, Math.PI * 2); ctx.fill();
      } else {
        ctx.fillStyle = '#f5f5f5'; ctx.beginPath(); ctx.arc(cx, cy, step * 0.38, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = '#d98b8b'; ctx.lineWidth = 2; ctx.stroke();
      }
    }
    return cv.toDataURL('image/png');
  }
  function renderBoard() {
    if (!boardEl) return;
    const size = G.size;
    boardEl.innerHTML = '';
    // 井字棋：用 DOM 格子（✕ / ◯），保持原有观感
    if (G.kind === 'tictactoe') {
      boardEl.classList.remove('gomoku');
      const winLine = G.winner && G.winner !== 'draw' ? (checkWinner(G.board, 3).line || []) : [];
      for (let i = 0; i < 9; i++) {
        const cell = document.createElement('div');
        cell.className = 'cell';
        cell.setAttribute('role', 'gridcell');
        const v = G.board[i];
        if (v === 'user') { cell.textContent = '✕'; cell.classList.add('occupied', 'you'); }
        else if (v === 'assistant') { cell.textContent = '◯'; cell.classList.add('occupied', 'me'); }
        if (winLine.includes(i)) cell.classList.add('win');
        cell.addEventListener('click', () => userMove(i));
        boardEl.appendChild(cell);
      }
    } else {
      // 五子棋：canvas 黑白子
      boardEl.classList.add('gomoku');
      renderGomokuCanvas(boardEl, size);
    }
    // 状态文字
    if (G.over) {
      if (G.winner === 'user') gameStatusEl.textContent = '你赢啦';
      else if (G.winner === 'assistant') gameStatusEl.textContent = '小喵赢啦';
      else if (G.winner === 'draw') gameStatusEl.textContent = '平局';
      else gameStatusEl.textContent = '轮到你';
    } else {
      gameStatusEl.textContent = G.turn === 'user' ? '轮到你' : '小喵在想…';
    }
  }
  function renderGomokuCanvas(container, size) {
    const cv = document.createElement('canvas');
    cv.width = cv.height = 600;
    cv.style.width = '100%';
    cv.style.height = '100%';
    container.appendChild(cv);
    const ctx = cv.getContext('2d');
    const SZ = cv.width;
    const pad = SZ / (size + 1) / 2;
    const step = (SZ - pad * 2) / (size - 1);
    ctx.fillStyle = '#f8f1ea'; ctx.fillRect(0, 0, SZ, SZ);
    ctx.strokeStyle = '#c9b8b0'; ctx.lineWidth = size === 15 ? 2 : 4; ctx.lineCap = 'round';
    for (let k = 0; k < size; k++) {
      const p = pad + k * step;
      ctx.beginPath(); ctx.moveTo(pad, p); ctx.lineTo(SZ - pad, p); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(p, pad); ctx.lineTo(p, SZ - pad); ctx.stroke();
    }
    // 五子棋画星位
    ctx.fillStyle = '#c9b8b0';
    for (const [r, c] of [[3,3],[3,11],[7,7],[11,3],[11,11]]) {
      ctx.beginPath(); ctx.arc(pad + c * step, pad + r * step, 3, 0, Math.PI * 2); ctx.fill();
    }
    // 获胜连线高亮
    const winLine = G.winner && G.winner !== 'draw' ? (checkWinner(G.board, size).line || []) : [];
    if (winLine.length) {
      ctx.strokeStyle = '#ffd24a'; ctx.lineWidth = size === 15 ? 5 : 6; ctx.lineCap = 'round';
      ctx.beginPath();
      winLine.forEach((idx, n) => {
        const r = Math.floor(idx / size), c = idx % size;
        const x = pad + c * step, y = pad + r * step;
        if (n === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.stroke();
    }
    // 棋子
    for (let i = 0; i < size * size; i++) {
      const v = G.board[i];
      if (!v) continue;
      const r = Math.floor(i / size), c = i % size;
      const cx = pad + c * step, cy = pad + r * step;
      if (v === 'user') {
        ctx.fillStyle = '#2f2f2f'; ctx.beginPath(); ctx.arc(cx, cy, step * 0.4, 0, Math.PI * 2); ctx.fill();
      } else {
        ctx.fillStyle = '#f7f7f7'; ctx.beginPath(); ctx.arc(cx, cy, step * 0.4, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = '#d98b8b'; ctx.lineWidth = 2; ctx.stroke();
      }
    }
    if (G.lastMove >= 0) {
      const r = Math.floor(G.lastMove / size), c = G.lastMove % size;
      ctx.strokeStyle = '#07c160'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(pad + c * step, pad + r * step, step * 0.5, 0, Math.PI * 2); ctx.stroke();
    }
    cv.addEventListener('click', (e) => {
      const rect = cv.getBoundingClientRect();
      const x = (e.clientX - rect.left) * (SZ / rect.width);
      const y = (e.clientY - rect.top) * (SZ / rect.height);
      const c = Math.round((x - pad) / step);
      const r = Math.round((y - pad) / step);
      if (r >= 0 && r < size && c >= 0 && c < size) userMove(r * size + c);
    });
  }
  function currentGame() {
    return { kind: G.kind, size: G.size, board: G.board, turn: G.turn, over: G.over, winner: G.winner };
  }
  function resetGame() {
    G.board = makeBoard(G.size);
    G.turn = 'user';
    G.over = false;
    G.winner = '';
    G.busy = false;
    G.lastMove = -1;
    saveGame();
    renderBoard();
  }
  async function aiFirst() {
    if (G.busy) return;
    G.board = makeBoard(G.size);
    G.turn = 'assistant';
    G.over = false;
    G.winner = '';
    G.busy = false;
    G.lastMove = -1;
    saveGame();
    renderBoard();
    await assistantMove();
  }
  async function userMove(i) {
    if (G.over || G.busy || G.turn !== 'user' || G.board[i]) return;
    G.board[i] = 'user';
    G.lastMove = i;
    G.turn = 'assistant';
    applyResult();
    saveGame();
    renderBoard();
    if (G.over) { announceResult(); return; }
    await assistantMove();
  }
  function applyResult() {
    const r = checkWinner(G.board, G.size);
    G.winner = r.winner;
    G.over = !!r.winner;
    if (G.over) G.turn = '';
  }
  async function announceResult() {
    if (!G.over) return;
    try {
      const r = await fetch(BASE + '/game-over', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: G.kind,
          size: G.size,
          board: G.board,
          winner: G.winner,
          notes: S.notes,
          messages: S.history.slice(-S.limit),
        }),
      });
      if (!r.ok) return;
      const d = await r.json();
      if (d && d.say) {
        gameSay(d.say, true);
      }
    } catch {}
  }
  async function assistantMove() {
    G.busy = true;
    renderBoard();
    try {
      const r = await fetch(BASE + '/game-move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: G.kind,
          size: G.size,
          board: G.board,
          // 不再传整盘截图：棋盘状态已经在 board 里精确传了，
          // 后端还会把棋面转成文字摘要。发图片会让官方 API 每步都去解析图像，
          // 慢且容易超时，表现为下到一半卡住。中转站会忽略图片，所以那边反而正常。
          notes: S.notes,
          messages: S.history.slice(-S.limit),
        }),
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const d = await r.json();
      if (d && d.move && d.move.index != null && !G.board[d.move.index]) {
        G.board[d.move.index] = 'assistant';
        G.lastMove = d.move.index;
        G.turn = 'user';
        applyResult();
        saveGame();
        if (d.say) {
          gameSay(d.say, false);
        }
      }
      if (G.over) announceResult();
    } catch (err) {
      G.turn = 'user';
      // 以前这里静默把回合还给你，看起来像「卡住」。
      // 现在在棋盘上方明确说一句，你落下下一子她会自动重试。
      if (gameStatusEl) {
        gameStatusEl.textContent = '她这一步没接上（' + (err && err.message ? err.message : '超时') + '），你再落一子我重试';
        gameStatusEl.classList.add('game-status-error');
        setTimeout(() => {
          if (gameStatusEl) {
            gameStatusEl.textContent = '轮到你';
            gameStatusEl.classList.remove('game-status-error');
          }
        }, 6000);
      }
    } finally {
      G.busy = false;
      renderBoard();
    }
  }
  // 模式切换：井字棋 / 五子棋 / 便签 / 形象（形象已隐藏）
  function switchGameMode(mode) {
    const avatarShell = $('avatar-shell');
    const gameShell = $('game-shell');
    const memoShell = $('memo-shell');
    const drawShell = $('draw-shell');
    const xiangqiShell = $('xiangqi-shell');
    const albumShell = $('album-shell');
    const compassShell = $('compass-shell');
    const mapShell = $('map-shell');
    const exploreShell = $('explore-shell');
    const shelfShell = $('shelf-shell');
    // 隐藏的模块必须同时加 hidden 属性和内联 display:none：
    // 光加属性时，别的规则里的 display:flex 会把 .explore-shell 顶出来，
    // 结果侧栏两个模块叠着显示、互相挤压。取消时清掉内联样式，交回 CSS。
    const showMap = mode === 'map'
    const showExplore = mode === 'explore'
    if (mapShell) { mapShell.hidden = !showMap; mapShell.style.display = showMap ? '' : 'none' }
    if (exploreShell) { exploreShell.hidden = !showExplore; exploreShell.style.display = showExplore ? '' : 'none' }
    // 书架暂时停用：始终隐藏，避免旧 localStorage 里存着 shelf 时又被打开
    if (shelfShell) { shelfShell.hidden = true; shelfShell.style.display = 'none' }
    if (avatarShell) avatarShell.hidden = mode !== 'avatar';
    if (gameShell) gameShell.hidden = mode !== 'game' && mode !== 'gomoku';
    if (memoShell) memoShell.hidden = mode !== 'memo';
    if (drawShell) drawShell.hidden = mode !== 'draw';
    if (xiangqiShell) xiangqiShell.hidden = mode !== 'xiangqi';
    if (albumShell) albumShell.hidden = mode !== 'album';
    if (compassShell) { compassShell.hidden = mode !== 'compass'; compassShell.style.display = mode === 'compass' ? '' : 'none' }
    if (mode === 'avatar') return;
    if (mode === 'memo') {
      localStorage.setItem('companion.panelMode.v1', mode);
      loadMemoList();
      return;
    }
    if (mode === 'draw') {
      localStorage.setItem('companion.panelMode.v1', mode);
      loadDraw();
      return;
    }
    if (mode === 'xiangqi') {
      localStorage.setItem('companion.panelMode.v1', mode);
      xqEnsure();
      return;
    }
    if (mode === 'album') {
      localStorage.setItem('companion.panelMode.v1', mode);
      loadAlbums();
      return;
    }
    if (mode === 'compass') {
      localStorage.setItem('companion.panelMode.v1', mode);
      return;
    }
    if (mode === 'map') {
      localStorage.setItem('companion.panelMode.v1', mode);
      try { window.WalkMap && window.WalkMap.activate() } catch {}
      return;
    }
    if (mode === 'explore') {
      localStorage.setItem('companion.panelMode.v1', mode);
      try { window.Explore && window.Explore.activate() } catch {}
      return;
    }
    const kind = mode === 'gomoku' ? 'gomoku' : 'tictactoe';
    if (G.kind !== kind) {
      G.kind = kind;
      G.size = kind === 'gomoku' ? 15 : 3;
      const saved = read(gameKey(), null);
      if (saved && Array.isArray(saved.board) && saved.board.length === G.size * G.size) {
        G.board = saved.board.slice();
        G.turn = saved.turn === 'assistant' ? 'assistant' : 'user';
        G.over = !!saved.over;
        G.winner = ['user', 'assistant', 'draw'].includes(saved.winner) ? saved.winner : '';
        G.lastMove = Number.isInteger(saved.lastMove) ? saved.lastMove : -1;
      } else {
        G.board = makeBoard(G.size);
        G.turn = 'user';
        G.over = false;
        G.winner = '';
        G.lastMove = -1;
      }
      if (gameTitleEl) gameTitleEl.textContent = kind === 'gomoku' ? '五子棋' : '井字棋';
      renderBoard();
    }
    localStorage.setItem('companion.panelMode.v1', mode);
  }
  // ---------- 模块切换 + 收纳（可拖拽） ----------
  // 主栏（dock）和「⋯」菜单（more）是两个筐，模块能在两者之间拖来拖去，
  // 位置记在 localStorage，下次打开还是你摆的样子。
  const moreBtn = $('mode-more-btn');
  const moreMenu = $('mode-more-menu');
  const dockEl = $('mode-dock');

  // 每个模块的显示信息，两个筐共用同一份，免得改一处忘一处。
  const MODULES = {
    gomoku:  { icon: '⚄', label: '五子棋', title: '五子棋' },
    memo:    { icon: '📝', label: '便签',   title: '便签' },
    album:   { icon: '📷', label: '相册',   title: '相册' },
    explore: { icon: '🌱', label: '探索',   title: '探索' },
    game:    { icon: '♟', label: '井字棋', title: '井字棋' },
    draw:    { icon: '🖍', label: '画板',   title: '画板' },
    map:     { icon: '🗺', label: '散步纸', title: '散步纸' },
    xiangqi: { icon: '🏮', label: '中国象棋', title: '中国象棋' },
    compass: { icon: '🧭', label: '罗盘',   title: '罗盘' },
    avatar:  { icon: 'ฅ', label: '形象',   title: '形象' },
  };
  // 暂时彻底隐藏的模块：不生成按钮，存档里指向它也会回退到五子棋。
  // 想恢复散步纸 / 中国象棋，把 id 从这里删掉就行——shell、引擎、样式都还在原处。
  const HIDDEN_MODES = new Set(['map', 'xiangqi', 'avatar']);

  const LAYOUT_KEY = 'companion.modeLayout.v1';
  const DEFAULT_LAYOUT = {
    dock: ['gomoku', 'memo', 'album', 'explore'],
    more: ['game', 'draw', 'compass'],
  };

  // 读布局：以默认值为底，去掉隐藏的、不认识的、重复的，
  // 再把「哪都没出现」的模块补进 more——这样以后新增模块不会因为旧存档而消失。
  function loadLayout() {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(LAYOUT_KEY) || 'null') } catch {}
    const usable = (id) => !!MODULES[id] && !HIDDEN_MODES.has(id);
    const out = { dock: [], more: [] };
    for (const where of ['dock', 'more']) {
      const list = Array.isArray(saved && saved[where]) ? saved[where] : DEFAULT_LAYOUT[where];
      for (const id of list) {
        if (!usable(id)) continue;
        if (out.dock.includes(id) || out.more.includes(id)) continue;
        out[where].push(id);
      }
    }
    for (const id of Object.keys(MODULES)) {
      if (!usable(id)) continue;
      if (out.dock.includes(id) || out.more.includes(id)) continue;
      out.more.push(id);
    }
    // 主栏空着只剩一个「⋯」看着像坏了，把第一个挪回来
    if (!out.dock.length && out.more.length) out.dock.push(out.more.shift());
    return out;
  }

  let modeLayout = loadLayout();
  function saveLayout() {
    try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(modeLayout)) } catch {}
  }

  let activeMode = '';

  function makeModeEl(id, where) {
    const m = MODULES[id];
    const b = document.createElement('button');
    b.type = 'button';
    b.className = where === 'more' ? 'mode-more-item' : 'mode-tab';
    b.dataset.mode = id;
    b.dataset.where = where;
    b.title = m.title;
    b.textContent = m.icon + ' ' + m.label;
    return b;
  }

  function paintActive() {
    if (dockEl) dockEl.querySelectorAll('.mode-tab[data-mode]').forEach((t) => {
      t.classList.toggle('active', t.dataset.mode === activeMode);
    });
    if (moreMenu) moreMenu.querySelectorAll('.mode-more-item').forEach((t) => {
      t.classList.toggle('active', t.dataset.mode === activeMode);
    });
    // 当前模块收在「⋯」里时，让「⋯」也亮着，不然看不出现在开的是哪个
    if (moreBtn) moreBtn.classList.toggle('active', modeLayout.more.includes(activeMode));
  }

  function renderModeBar() {
    if (!dockEl || !moreMenu) return;
    dockEl.textContent = '';
    for (const id of modeLayout.dock) dockEl.appendChild(makeModeEl(id, 'dock'));
    moreMenu.textContent = '';
    for (const id of modeLayout.more) moreMenu.appendChild(makeModeEl(id, 'more'));
    // 「⋯」永远留着。全部模块都摆进主栏时如果把它藏了，就再也没地方拖回去了。
    // 空的时候给一句提示，顺便让人知道这里可以放东西。
    if (!modeLayout.more.length) {
      const tip = document.createElement('div');
      tip.className = 'mode-more-empty';
      tip.textContent = '把模块拖到这里';
      moreMenu.appendChild(tip);
    }
    paintActive();
  }

  function closeMore() {
    if (moreMenu) moreMenu.hidden = true
    if (moreBtn) moreBtn.classList.remove('open')
  }
  // 菜单是 position:fixed（脱离 .mode-tabs 的 overflow 裁剪），所以每次打开都要
  // 按「⋯」按钮的实际位置算坐标：右边缘对齐按钮，向下展开 6px。
  function positionMoreMenu() {
    if (!moreMenu || !moreBtn) return
    const r = moreBtn.getBoundingClientRect()
    const menuW = moreMenu.offsetWidth || 132
    const vw = window.innerWidth || document.documentElement.clientWidth
    let left = r.right - menuW      // 默认右对齐
    if (left < 6) left = 6          // 别超出左边界
    if (left + menuW > vw - 6) left = Math.max(6, vw - 6 - menuW)
    moreMenu.style.left = Math.round(left) + 'px'
    moreMenu.style.top = Math.round(r.bottom + 6) + 'px'
  }
  let moreAutoClose = 0;
  function toggleMore(e) {
    if (e) e.stopPropagation()
    if (!moreMenu) return
    clearTimeout(moreAutoClose)
    const open = moreMenu.hidden
    moreMenu.hidden = !open
    if (moreBtn) moreBtn.classList.toggle('open', open)
    if (open) positionMoreMenu()
  }
  if (moreBtn) moreBtn.addEventListener('click', toggleMore)
  // 横竖屏切换 / 窗口尺寸变化时，菜单还开着就重新定位，免得飘走
  window.addEventListener('resize', () => { if (moreMenu && !moreMenu.hidden) positionMoreMenu() })
  // 点别处关掉菜单
  document.addEventListener('click', (e) => {
    if (!moreMenu || moreMenu.hidden) return
    if (moreMenu.contains(e.target) || e.target === moreBtn) return
    closeMore()
  })
  // 滚动时菜单（fixed 定位）不会跟着页面走，直接收起，免得看着飘在半空
  window.addEventListener('scroll', () => { if (moreMenu && !moreMenu.hidden) closeMore() }, true)

  // 统一的激活逻辑：主栏和收纳项共用，靠 data-mode 找元素，不依赖传进来的节点
  function activateMode(mode) {
    if (!MODULES[mode] || HIDDEN_MODES.has(mode)) return
    activeMode = mode
    paintActive()
    switchGameMode(mode)
  }

  // 拖进「⋯」之后，把菜单亮一下再自己收起，让人看见东西确实进去了
  function flashMore() {
    if (!moreMenu || !modeLayout.more.length) return
    if (!moreMenu.hidden) return
    moreMenu.hidden = false
    if (moreBtn) moreBtn.classList.add('open')
    positionMoreMenu()
    clearTimeout(moreAutoClose)
    moreAutoClose = setTimeout(() => { if (moreMenu && !moreMenu.hidden) closeMore() }, 1200)
  }

  // ---------- 拖拽：主栏 ⇄ 收纳 ----------
  // Pointer Events 一套代码覆盖鼠标和触摸。位移小于 6px 算点击（激活模块），
  // 超过才算拖——否则点一下也会被当成拖拽，模块就打不开了。
  const DRAG_THRESHOLD = 6
  let drag = null
  let suppressClick = false

  function clearDropHint() {
    document.querySelectorAll('.drop-bar').forEach((n) => n.remove())
    if (moreBtn) moreBtn.classList.remove('drop-hot')
  }

  // 按指针横坐标算该插到第几个（和当前 DOM 里的顺序对齐，含正在拖的那个）
  function dockIndexAt(x) {
    const items = [...dockEl.querySelectorAll('.mode-tab[data-mode]')]
    for (let i = 0; i < items.length; i++) {
      const r = items[i].getBoundingClientRect()
      if (x < r.left + r.width / 2) return i
    }
    return items.length
  }

  function onPointerDown(e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return
    const el = e.target.closest('[data-mode]')
    if (!el) return
    drag = {
      id: el.dataset.mode,
      from: el.dataset.where === 'more' ? 'more' : 'dock',
      el,
      x0: e.clientX,
      y0: e.clientY,
      moved: false,
      pointerId: e.pointerId,
      ghost: null,
      where: '',
      index: 0,
    }
    try { el.setPointerCapture(e.pointerId) } catch {}
  }

  function startDrag() {
    const d = drag
    d.moved = true
    const r = d.el.getBoundingClientRect()
    const g = d.el.cloneNode(true)
    g.className = 'mode-ghost'
    // 用 min-width 而不是 width：手机上主栏只显示图标，影子太窄会把文字压成一团
    g.style.minWidth = r.width + 'px'
    g.style.height = r.height + 'px'
    g.style.left = r.left + 'px'
    g.style.top = r.top + 'px'
    document.body.appendChild(g)
    d.ghost = g
    d.el.classList.add('dragging')
    document.body.classList.add('dragging-mode')
  }

  function onPointerMove(e) {
    if (!drag) return
    const dx = e.clientX - drag.x0
    const dy = e.clientY - drag.y0
    if (!drag.moved) {
      if (Math.sqrt(dx * dx + dy * dy) < DRAG_THRESHOLD) return
      startDrag()
    }
    if (e.cancelable) e.preventDefault()
    // 影子往右下让开一点点：正好压在指针上会把插入位置的绿条盖住，
    // 偏 14px 既不影响「拿在手里」的感觉，又能看见底下落到哪
    if (drag.ghost) drag.ghost.style.transform = `translate(${dx + 14}px, ${dy + 14}px)`

    clearDropHint()
    drag.where = ''
    const under = document.elementFromPoint(e.clientX, e.clientY)
    if (!under) return
    if (under.closest('#mode-more')) {
      drag.where = 'more'
      if (moreBtn) moreBtn.classList.add('drop-hot')
      return
    }
    if (under.closest('#mode-dock')) {
      drag.where = 'dock'
      drag.index = dockIndexAt(e.clientX)
      const bar = document.createElement('div')
      bar.className = 'drop-bar'
      const items = [...dockEl.querySelectorAll('.mode-tab[data-mode]')]
      dockEl.insertBefore(bar, items[drag.index] || null)
    }
  }

  function endDrag(e) {
    if (!drag) return
    const d = drag
    drag = null
    clearDropHint()
    document.body.classList.remove('dragging-mode')
    if (d.ghost) d.ghost.remove()
    d.el.classList.remove('dragging')
    try { d.el.releasePointerCapture(d.pointerId) } catch {}

    if (!d.moved) return   // 没拖动，交给 click 正常激活
    // 拖完了紧接着会来一个 click，吞掉它，否则松手就顺带把模块切过去了
    suppressClick = true
    setTimeout(() => { suppressClick = false }, 0)

    if (!d.where) { renderModeBar(); return }   // 落在无效区域，回原位

    const fromList = d.from === 'more' ? modeLayout.more : modeLayout.dock
    const oldIdx = fromList.indexOf(d.id)
    if (oldIdx >= 0) fromList.splice(oldIdx, 1)

    if (d.where === 'more') {
      modeLayout.more.push(d.id)
    } else {
      // 自己被摘掉会让后面的元素前移一格，目标索引要跟着减
      let idx = d.index
      if (d.from === 'dock' && oldIdx >= 0 && oldIdx < d.index) idx -= 1
      modeLayout.dock.splice(Math.max(0, Math.min(idx, modeLayout.dock.length)), 0, d.id)
    }
    saveLayout()
    renderModeBar()
    // 从菜单里拖出来的，把菜单收掉——东西已经不在里面了，还开着会让人以为没拖成
    if (d.from === 'more') closeMore()
    if (d.where === 'more') flashMore()
  }

  for (const box of [dockEl, moreMenu]) {
    if (!box) continue
    box.addEventListener('pointerdown', onPointerDown)
    box.addEventListener('pointermove', onPointerMove)
    box.addEventListener('pointerup', endDrag)
    box.addEventListener('pointercancel', endDrag)
  }

  // 点击用委托：模块在拖拽后会被重建，逐个绑定会失效
  function onModeClick(e) {
    const el = e.target.closest('[data-mode]')
    if (!el || suppressClick) return
    closeMore()
    activateMode(el.dataset.mode)
  }
  if (dockEl) dockEl.addEventListener('click', onModeClick)
  if (moreMenu) moreMenu.addEventListener('click', onModeClick)

  renderModeBar()

  // 恢复上次打开的模块。被隐藏的（散步纸/象棋）在这里回退到五子棋。
  const VALID_MODES = Object.keys(MODULES).filter((m) => !HIDDEN_MODES.has(m))
  const storedMode = localStorage.getItem('companion.panelMode.v1')
  const savedMode = VALID_MODES.includes(storedMode) ? storedMode : 'gomoku'
  localStorage.setItem('companion.panelMode.v1', savedMode)
  // 延迟恢复：等模块初始化完（棋盘等），避免 TDZ
  setTimeout(() => { activateMode(savedMode) }, 0);

  // ---------- 罗盘 ----------
  // 就是个随机数工具：面前有几条路就选几，转一下落一个扇区，自己把扇区对应到路上。
  // 不显示左右方位——路不一定是左右排的，说了反而出戏。
  (function initCompass() {
    const shell = $('compass-shell');
    const svg = $('compass-dial');
    const resultEl = $('compass-result');
    const hintEl = $('compass-hint');
    const optsEl = $('compass-opts');
    const customEl = $('compass-custom');
    const numEl = $('compass-n');
    const okEl = $('compass-n-ok');
    if (!shell || !svg) return;

    const CX = 120, CY = 120, R = 104;
    const KEY_N = 'companion.compass.n';
    const MIN_N = 2, MAX_N = 12;
    const PRESETS = [2, 3, 4];

    let n = 3;
    let customN = 5;
    try {
      const saved = parseInt(localStorage.getItem(KEY_N) || '', 10);
      if (saved >= MIN_N && saved <= MAX_N) n = saved;
      if (!PRESETS.includes(n)) customN = n;
    } catch {}

    let angle = 0;        // 指针角度：度，顺时针，0 = 正上
    let spinning = false;
    let spinToken = 0;    // 递增，用来作废正在跑的动画帧
    let needleEl = null;

    // 角度 a（0 在正上，顺时针为正）半径 r 处的坐标
    function polar(a, r) {
      const t = (a * Math.PI) / 180;
      return [CX + r * Math.sin(t), CY - r * Math.cos(t)];
    }

    // 均匀随机整数（crypto 不够用时退回 Math.random）
    function randInt(max) {
      if (max <= 1) return 0;
      try {
        if (window.crypto && window.crypto.getRandomValues) {
          const buf = new Uint32Array(1);
          const lim = Math.floor(0x100000000 / max) * max;
          let v;
          do { window.crypto.getRandomValues(buf); v = buf[0] } while (v >= lim);
          return v % max;
        }
      } catch {}
      return Math.floor(Math.random() * max);
    }

    function renderDial() {
      const step = 360 / n;
      // 2 等分时按竖直方向切（左右各一半），不是上下切
      const base = n === 2 ? -90 : 0;
      const numSize = n <= 6 ? 16 : n <= 9 ? 13 : 11;
      let html = '';
      for (let i = 0; i < n; i++) {
        const center = base + i * step;
        let shape = '';
        if (n === 1) {
          shape = `<circle class="compass-wedge" cx="${CX}" cy="${CY}" r="${R}"/>`;
        } else {
          const a1 = center - step / 2;
          const a2 = a1 + step;
          const [x1, y1] = polar(a1, R);
          const [x2, y2] = polar(a2, R);
          const large = step > 180 ? 1 : 0;
          shape = `<path class="compass-wedge" d="M ${CX} ${CY} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${R} ${R} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z"/>`;
        }
        const [lx, ly] = polar(center, R * 0.62);
        html += `<g class="compass-seg" data-i="${i}">${shape}` +
          `<text class="compass-num" x="${lx.toFixed(2)}" y="${ly.toFixed(2)}" font-size="${numSize}">${i + 1}</text></g>`;
      }
      // 指针画在最上层；形状朝上，旋转即指向对应角度
      html += `<g class="compass-needle" transform="rotate(${angle} ${CX} ${CY})">` +
        `<polygon class="compass-needle-tail" points="${CX},${CY + R * 0.34} ${CX + 5},${CY} ${CX - 5},${CY}"/>` +
        `<polygon class="compass-needle-main" points="${CX},${CY - R + 12} ${CX + 6},${CY} ${CX - 6},${CY}"/>` +
        `<circle class="compass-hub" cx="${CX}" cy="${CY}" r="7.5"/></g>`;
      svg.innerHTML = html;
      needleEl = svg.querySelector('.compass-needle');
    }

    function resetText() {
      if (resultEl) resultEl.textContent = '点一下';
      if (hintEl) hintEl.textContent = '面前有几条路，就选几';
    }

    function paintOpts() {
      if (!optsEl) return;
      const preset = PRESETS.includes(n);
      optsEl.querySelectorAll('.compass-opt').forEach((b) => {
        const v = Number(b.dataset.n);
        b.classList.toggle('active', v === 0 ? !preset : v === n);
      });
      if (customEl) customEl.hidden = preset;
      if (numEl && !preset) numEl.value = String(n);
    }

    function setN(v) {
      const val = Math.max(MIN_N, Math.min(MAX_N, Math.round(Number(v)) || 3));
      n = val;
      if (!PRESETS.includes(n)) customN = n;
      try { localStorage.setItem(KEY_N, String(n)) } catch {}
      spinToken++;          // 作废进行中的动画
      spinning = false;
      angle = 0;
      renderDial();
      paintOpts();
      resetText();
    }

    function spin() {
      if (spinning) return;
      spinning = true;
      const token = ++spinToken;
      const idx = randInt(n);
      const step = 360 / n;
      // 2 等分时按竖直方向切（左右各一半），不是上下切
      const base = n === 2 ? -90 : 0;
      // 落在扇区中心附近，留点余量别贴边
      const target = base + idx * step + (Math.random() - 0.5) * step * 0.5;
      const cur = ((angle % 360) + 360) % 360;
      const delta = ((target - cur) % 360 + 360) % 360;
      const from = angle;
      const to = from + 4 * 360 + delta;   // 转四圈再落
      const dur = 2500;
      const t0 = performance.now();

      svg.querySelectorAll('.compass-seg.hit').forEach((el) => el.classList.remove('hit'));
      if (resultEl) resultEl.textContent = '转…';
      if (hintEl) hintEl.textContent = '';

      function frame(now) {
        if (token !== spinToken) return;
        const p = Math.min(1, (now - t0) / dur);
        const eased = 1 - Math.pow(1 - p, 4);
        const wobble = 4 * Math.sin(p * Math.PI * 6) * Math.pow(1 - p, 2);  // 收尾时抖一下
        angle = from + (to - from) * eased + wobble;
        if (needleEl) needleEl.setAttribute('transform', `rotate(${angle.toFixed(2)} ${CX} ${CY})`);
        if (p < 1) { requestAnimationFrame(frame); return; }
        angle = to;
        if (needleEl) needleEl.setAttribute('transform', `rotate(${angle.toFixed(2)} ${CX} ${CY})`);
        const seg = svg.querySelector(`.compass-seg[data-i="${idx}"]`);
        if (seg) seg.classList.add('hit');
        if (resultEl) resultEl.textContent = `走第 ${idx + 1} 条`;
        if (hintEl) hintEl.textContent = '再点一下，再转一次';
        spinning = false;
        try { if (navigator.vibrate) navigator.vibrate(18) } catch {}
      }
      requestAnimationFrame(frame);
    }

    function applyCustom() {
      if (!numEl) return;
      const v = parseInt(numEl.value, 10);
      if (!Number.isFinite(v)) return;
      const c = Math.max(MIN_N, Math.min(MAX_N, v));
      customN = c;
      setN(c);
      numEl.value = String(c);
    }

    if (optsEl) {
      optsEl.addEventListener('click', (e) => {
        const b = e.target.closest('.compass-opt');
        if (!b || spinning) return;
        const v = Number(b.dataset.n);
        if (v === 0) {
          // 「其他」：露出输入框，等一个数字
          optsEl.querySelectorAll('.compass-opt').forEach((x) => x.classList.toggle('active', Number(x.dataset.n) === 0));
          if (customEl) customEl.hidden = false;
          if (numEl) { numEl.value = String(PRESETS.includes(n) ? customN : n); numEl.focus(); numEl.select && numEl.select() }
          return;
        }
        setN(v);
      });
    }
    if (okEl) okEl.addEventListener('click', applyCustom);
    if (numEl) {
      numEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); applyCustom() } });
      numEl.addEventListener('change', applyCustom);
    }

    // 点空白处（除选项区和自定义输入）就转
    shell.addEventListener('click', (e) => {
      if (e.target.closest('.compass-opts, .compass-custom')) return;
      spin();
    });

    renderDial();
    paintOpts();
    resetText();
  })();

  // ---------- 消息管理（勾选删除） ----------
  // 右上角 🗑 进入管理模式：每条消息左边出现勾选框，输入栏变成「确定删除」。
  // 删除会同时写墓碑（服务器 + 本地缓存），所以刷新也不会复活。
  const DEL = { on: false, picked: new Set() }

  function delEls() {
    return {
      bar: $('del-bar'),
      count: $('del-count'),
      confirm: $('del-confirm'),
      send: $('send'),
      input,
      pic: $('attach'),
      voice: $('voice'),
      toggle: $('del-toggle'),
    }
  }

  function enterDeleteMode() {
    if (!S.history.length) { setStatus('还没有消息可以删', false); return }
    if (toggled) stopTap()   // 正在语音输入就先收尾，别让 Ctrl+Win 一直按着
    DEL.on = true
    DEL.picked.clear()
    renderAll()
    const e = delEls()
    if (e.toggle) e.toggle.classList.add('on')
    if (e.bar) e.bar.hidden = false
    if (e.confirm) e.confirm.hidden = false
    if (e.send) e.send.hidden = true
    if (e.input) e.input.hidden = true
    if (e.pic) e.pic.hidden = true
    if (e.voice) e.voice.hidden = true
    updateDelCount()
    setStatus('勾选要删的消息，再点「确定删除」', false)
  }

  function exitDeleteMode() {
    DEL.on = false
    DEL.picked.clear()
    renderAll()
    const e = delEls()
    if (e.toggle) e.toggle.classList.remove('on')
    if (e.bar) e.bar.hidden = true
    if (e.confirm) e.confirm.hidden = true
    if (e.send) e.send.hidden = false
    if (e.input) { e.input.hidden = false; e.input.focus() }
    if (e.pic) e.pic.hidden = false
    if (e.voice) e.voice.hidden = false
    setStatus('', false)
  }

  function updateDelCount() {
    const e = delEls()
    if (e.count) e.count.textContent = String(DEL.picked.size)
    if (e.confirm) e.confirm.disabled = DEL.picked.size === 0
  }

  function togglePick(ts) {
    const k = String(ts)
    if (DEL.picked.has(k)) DEL.picked.delete(k)
    else DEL.picked.add(k)
    const on = DEL.picked.has(k)
    const row = list.querySelector(`.row[data-ts="${CSS.escape(k)}"]`)
    if (row) {
      row.classList.toggle('picked', on)
      // 勾选框自己的视觉状态也要更新（之前只改了整行，框没变）
      const box = row.querySelector('.pick-box')
      if (box) box.classList.toggle('checked', on)
    }
    updateDelCount()
  }

  async function confirmDelete() {
    if (!DEL.picked.size) return
    const picked = S.history.filter((m) => m && DEL.picked.has(String(m.ts)))
    if (!picked.length) return
    if (!confirm(`删除选中的 ${picked.length} 条消息？删了就不会再出现（刷新也是）。`)) return
    // 1. 写墓碑：服务器和本地缓存都不许再显示它们
    for (const m of picked) S.dropped.push({ ts: m.ts, content: m.content })
    S.dropped = dedupeDropped(S.dropped).slice(-2000)
    // 2. 从历史里移除
    S.history = S.history.filter((m) => !(m && DEL.picked.has(String(m.ts))))
    DEL.picked.clear()
    write(LS.hist, S.history.slice(-CACHE_MAX))
    // 3. 立即落盘（带 dropped），服务器真正删除
    await saveNow()
    exitDeleteMode()
    setStatus(`已删除 ${picked.length} 条`, false)
    setTimeout(() => setStatus('', false), 2000)
  }

  // 绑定按钮
  {
    const e = delEls()
    if (e.toggle && !e.toggle.dataset.bound) {
      e.toggle.dataset.bound = '1'
      e.toggle.addEventListener('click', () => { DEL.on ? exitDeleteMode() : enterDeleteMode() })
    }
    if (e.confirm && !e.confirm.dataset.bound) {
      e.confirm.dataset.bound = '1'
      e.confirm.addEventListener('click', confirmDelete)
    }
    for (const [id, fn] of [['del-cancel', exitDeleteMode]]) {
      const b = $(id)
      if (b && !b.dataset.bound) { b.dataset.bound = '1'; b.addEventListener('click', fn) }
    }
  }

  // ---------- 相册 ----------
  // 收藏珍贵图片 + 配文，可以指给她看、共同回忆。图片复用 images 目录。
  const albumGridEl = $('album-grid');
  const albumStatusEl = $('album-status');
  const albumUploadBtn = $('album-upload');
  const albumFileEl = $('album-file');
  const A = { items: [] };

  async function loadAlbums() {
    if (!albumGridEl) return;
    try {
      const d = await (await fetch(BASE + '/albums', { cache: 'no-store' })).json();
      A.items = Array.isArray(d.albums) ? d.albums : [];
    } catch { A.items = []; }
    renderAlbums();
  }

  function renderAlbums() {
    if (!albumGridEl) return;
    albumGridEl.innerHTML = '';
    if (!A.items.length) {
      albumGridEl.innerHTML = '<p class="mem-empty">还没有收藏的照片。点右上角 ＋ 收一张，或在聊天图片上点 📷。</p>';
      return;
    }
    for (const it of A.items) {
      const card = document.createElement('div');
      card.className = 'album-card';
      const im = document.createElement('img');
      im.className = 'album-img';
      im.loading = 'lazy';
      im.src = BASE + '/img/' + it.hash;
      const cap = document.createElement('div');
      cap.className = 'album-caption';
      cap.textContent = it.caption || '';
      const actions = document.createElement('div');
      actions.className = 'album-actions';
      const show = document.createElement('button');
      show.type = 'button'; show.className = 'mini'; show.textContent = '给她看';
      show.addEventListener('click', () => albumShow(it));
      const edit = document.createElement('button');
      edit.type = 'button'; edit.className = 'mini'; edit.textContent = '改';
      edit.addEventListener('click', () => albumEditCaption(it));
      const del = document.createElement('button');
      del.type = 'button'; del.className = 'mini'; del.textContent = '删';
      del.addEventListener('click', async () => {
        if (!confirm('删掉这张照片？')) return;
        await albumPost('delete', it.id);
        loadAlbums();
      });
      actions.appendChild(show);
      actions.appendChild(edit);
      actions.appendChild(del);
      card.appendChild(im);
      card.appendChild(cap);
      card.appendChild(actions);
      albumGridEl.appendChild(card);
    }
  }

  async function albumPost(action, id, fields) {
    try {
      const r = await fetch(BASE + '/album', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, id, ...(fields || {}) }),
      });
      const d = await r.json();
      if (!r.ok) { alert((d && d.error) || '操作失败'); return null; }
      return d;
    } catch { alert('操作失败'); return null; }
  }

  // 收藏到相册：im 可能是服务器 hash 或 base64 dataUrl
  async function saveToAlbum(im) {
    const caption = prompt('给这张照片配句话（可留空）：');
    if (caption === null) return;
    const isData = String(im).startsWith('data:');
    const d = await albumPost('save', '', isData ? { dataUrl: im, caption } : { hash: im, caption });
    if (d && d.ok) loadAlbums();
  }

  async function albumEditCaption(it) {
    const caption = prompt('改一下配文：', it.caption || '');
    if (caption === null) return;
    const d = await albumPost('edit', it.id, { caption });
    if (d && d.ok) loadAlbums();
  }

  // 指给她看：把服务器图片转成 dataUrl 发进聊天，配文作为文字
  async function albumShow(it) {
    try {
      const resp = await fetch(BASE + '/img/' + it.hash);
      const blob = await resp.blob();
      const dataUrl = await new Promise((resolve) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result));
        r.onerror = () => resolve('');
        r.readAsDataURL(blob);
      });
      if (!dataUrl) {
        if (albumStatusEl) { albumStatusEl.textContent = '读取失败'; setTimeout(() => { albumStatusEl.textContent = ''; }, 1500); }
        return;
      }
      pendingImages.push(dataUrl);
      // 关键：不再把相册描述（caption）作为文字塞进聊天记录——否则每看一次就多一条
      // 可被检索的重复描述，污染历史、加大搜索难度。只发图，让她自己看。
      input.value = '';
      autosize();
      send();
    } catch { alert('读取失败'); }
  }

  if (albumUploadBtn) albumUploadBtn.addEventListener('click', () => albumFileEl && albumFileEl.click());
  if (albumFileEl) albumFileEl.addEventListener('change', async () => {
    const f = albumFileEl.files && albumFileEl.files[0];
    albumFileEl.value = '';
    if (!f) return;
    const dataUrl = await compressImage(f);
    if (!dataUrl) return;
    const caption = prompt('给这张照片配句话（可留空）：');
    if (caption === null) return;
    const d = await albumPost('save', '', { dataUrl, caption });
    if (d && d.ok) loadAlbums();
  });

  // ---------- 便签纸 ----------
  // 第一步：纯文字便签，可新建/编辑/删除，服务端自动保存，电脑手机同步。
  const M = {
    list: [],
    currentId: '',
    authors: [],
    saveTimer: null,
    reqSeq: 0,
  };
  const memoListEl = $('memo-list');
  const memoEditorEl = $('memo-editor');

  async function loadMemoList(preferredId) {
    const seq = ++M.reqSeq;
    try {
      const r = await fetch(BASE + '/memos', { cache: 'no-store' });
      if (!r.ok) return;
      const d = await r.json();
      if (seq !== M.reqSeq) return;
      M.list = Array.isArray(d.memos) ? d.memos : [];
      renderMemoList();
      if (preferredId) {
        const m = M.list.find((x) => x.id === preferredId);
        if (m && memoEditorEl && memoEditorEl.value === '') {
          M.currentId = m.id;
          memoEditorEl.value = m.content || '';
          renderMemoList();
        }
      }
    } catch {}
  }
  function renderMemoList() {
    if (!memoListEl) return;
    memoListEl.innerHTML = '';
    for (const m of M.list) {
      const wrap = document.createElement('span');
      wrap.className = 'memo-tab-wrap';
      const b = document.createElement('button');
      b.className = 'memo-tab-item' + (m.id === M.currentId ? ' active' : '');
      b.textContent = m.title || '未命名';
      b.addEventListener('click', () => selectMemo(m.id));
      const edit = document.createElement('button');
      edit.className = 'draw-list-edit';
      edit.textContent = '改';
      edit.title = '重命名';
      edit.addEventListener('click', (e) => { e.stopPropagation(); memoInlineRename(wrap, m.id); });
      wrap.appendChild(b);
      wrap.appendChild(edit);
      memoListEl.appendChild(wrap);
    }
  }
  // 就地重命名便签：标签变成输入框 + 存/取消
  function memoInlineRename(wrap, id) {
    const cur = M.list.find((x) => x.id === id);
    const input = document.createElement('input');
    input.type = 'text';
    input.value = (cur && cur.title && cur.title !== '未命名') ? cur.title : '';
    input.className = 'mem-edit-input';
    input.maxLength = 6;
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'mini';
    save.textContent = '存';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'mini';
    cancel.textContent = '取消';
    wrap.innerHTML = '';
    wrap.appendChild(input);
    wrap.appendChild(save);
    wrap.appendChild(cancel);
    for (const el of [input, save, cancel]) {
      el.addEventListener('click', (e) => e.stopPropagation());
      el.addEventListener('dblclick', (e) => e.stopPropagation());
    }
    input.focus();
    let done = false;
    const finish = () => { if (!done) { done = true; renderMemoList(); } };
    save.addEventListener('click', async () => {
      const title = input.value.trim().slice(0, 6) || '未命名';
      try {
        const r = await fetch(BASE + '/memo', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'rename', id, title }),
        });
        if (r.ok) {
          const d = await r.json();
          if (d && d.memo) {
            const i = M.list.findIndex((x) => x.id === id);
            if (i >= 0) M.list[i].title = d.memo.title;
          }
        }
      } catch {}
      finish();
    });
    cancel.addEventListener('click', finish);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') save.click();
      if (e.key === 'Escape') finish();
    });
  }
  async function selectMemo(id, silent) {
    const seq = ++M.reqSeq;
    try {
      // 切换前先保存当前编辑内容，避免丢失
      if (memoEditorEl && memoEditorEl.value.trim()) {
        await saveMemoNow();
      }
      const r = await fetch(BASE + '/memo?id=' + encodeURIComponent(id), { cache: 'no-store' });
      if (!r.ok) return;
      const memo = await r.json();
      if (seq !== M.reqSeq) return;
      if (memo && memo.id) {
        M.currentId = memo.id;
        if (memoEditorEl) memoEditorEl.value = memo.content || '';
        M.authors = Array.isArray(memo.events) ? memo.events : (Array.isArray(memo.authors) ? memo.authors : []);
        renderMemoList();
        if (!silent) localStorage.setItem('companion.memo.current', memo.id);
      }
    } catch {}
  }
  async function saveMemoNow(author) {
    if (!memoEditorEl) return;
    const content = memoEditorEl.value;
    // 空内容且还没有 id 时，不落盘，避免积累空便签
    if (!content.trim() && !M.currentId) return;
    const id = M.currentId || undefined;
    const title = content.split('\n').find((l) => l.trim()) || '';
    try {
      const r = await fetch(BASE + '/memo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'save', id, content, title: title.slice(0, 6), author: author || 'user' }),
      });
      if (!r.ok) return;
      const d = await r.json();
      if (d && d.memo) {
        M.currentId = d.memo.id;
        M.authors = Array.isArray(d.memo.events) ? d.memo.events : (Array.isArray(d.memo.authors) ? d.memo.authors : M.authors);
        localStorage.setItem('companion.memo.current', d.memo.id);
        const i = M.list.findIndex((x) => x.id === d.memo.id);
        const item = { id: d.memo.id, title: d.memo.title || '未命名', content: d.memo.content, createdAt: d.memo.createdAt, updatedAt: d.memo.updatedAt };
        if (i >= 0) M.list[i] = item;
        else M.list.unshift(item);
        renderMemoList();
      }
    } catch {}
  }
  function scheduleMemoSave() {
    clearTimeout(M.saveTimer);
    M.saveTimer = setTimeout(saveMemoNow, 800);
  }
  async function newMemo() {
    // 新建前先保存当前内容，避免丢掉刚写的东西
    if (memoEditorEl && memoEditorEl.value.trim()) {
      await saveMemoNow();
    }
    if (memoEditorEl) memoEditorEl.value = '';
    M.currentId = '';
    M.authors = [];
    renderMemoList();
    if (memoEditorEl) memoEditorEl.focus();
  }
  async function deleteMemo() {
    if (!M.currentId) return;
    const id = M.currentId;
    try {
      const r = await fetch(BASE + '/memo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'delete', id }),
      });
      if (!r.ok) return;
      M.currentId = '';
      if (memoEditorEl) memoEditorEl.value = '';
      localStorage.removeItem('companion.memo.current');
      await loadMemoList();
    } catch {}
  }
  // 她写在纸上：把她写的内容追加到便签
  async function applyMemoWrite(clean) {
    clean = String(clean || '').trim();
    if (!clean) return;
    // 若还没有当前便签，先创建一个
    if (!M.currentId && memoEditorEl) {
      M.currentId = '';
    }
    let existing = '';
    if (M.currentId) {
      try {
        const r = await fetch(BASE + '/memo?id=' + encodeURIComponent(M.currentId), { cache: 'no-store' });
        if (r.ok) {
          const memo = await r.json();
          existing = memo && memo.content ? memo.content : '';
        }
      } catch {}
    }
    const merged = existing.trim() ? existing.replace(/\s+$/, '') + '\n\n' + clean : clean;
    if (memoEditorEl) memoEditorEl.value = merged;
    await saveMemoNow('assistant');
  }
  // 让她续写：调用独立接口，把她的续写落到纸上
  async function askMemoWrite(instructionText) {
    const statusEl = $('memo-status');
    if (statusEl) statusEl.textContent = '小喵在想…';
    if (!M.currentId) {
      // 没有当前便签时，先把编辑器现有内容存成一张
      if (memoEditorEl && memoEditorEl.value.trim()) {
        await saveMemoNow('user');
      }
      if (!M.currentId) {
        // 仍然没有（完全空白）：先创建一张空的
        if (memoEditorEl) memoEditorEl.value = '';
        M.currentId = '';
        if (statusEl) statusEl.textContent = '';
        return;
      }
    }
    const instruction = instructionText || input.value.trim();
    try {
      const r = await fetch(BASE + '/memo-write', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: M.currentId,
          instruction,
          notes: S.notes,
          messages: S.history.slice(-S.limit),
        }),
      });
      if (!r.ok) { if (statusEl) statusEl.textContent = ''; return; }
      const d = await r.json();
      if (d && d.written) {
        const memo = d.memo || null;
        if (memoEditorEl && memo) memoEditorEl.value = memo.content || '';
        if (memo) M.authors = Array.isArray(memo.events) ? memo.events : M.authors;
        // 提示用户她写到了纸上
        addBubble('assistant', '我写在纸上了：' + d.written);
        S.history.push({ role: 'assistant', content: '我写在纸上了：' + d.written, ts: Date.now() });
        scheduleSave(200);
        await loadMemoList(M.currentId);
      }
    } catch {} finally {
      if (statusEl) statusEl.textContent = '';
    }
  }
  // 事件绑定
  const memoNewBtn = $('memo-new');
  if (memoNewBtn) memoNewBtn.addEventListener('click', newMemo);
  const memoDelBtn = $('memo-del');
  if (memoDelBtn) memoDelBtn.addEventListener('click', deleteMemo);
  const memoAiWriteBtn = $('memo-ai-write');
  if (memoAiWriteBtn) memoAiWriteBtn.addEventListener('click', askMemoWrite);
  if (memoEditorEl) memoEditorEl.addEventListener('input', scheduleMemoSave);

  // ---------- 画板 ----------
  // 一张一张的画纸：可新建/切换/删除/重命名，服务端同步；默认自由画画。
  const DRAW_KEY = 'companion.drawing.v1';
  const D = {
    id: '',
    list: [],
    strokes: [],
    tool: 'pen',
    drawing: false,
    current: null,
    color: '#5a4a3f',
    size: 3,
    reqSeq: 0,
    loadedFromServer: false,
    ready: false,
  };
  const drawCanvasEl = $('draw-canvas');
  const drawStatusEl = $('draw-status');
  const drawListEl = $('draw-list');

  function drawId() {
    if (!D.id) {
      D.id = read('companion.drawing.current', '');
      if (!D.id) D.id = 'draw-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
    }
    return D.id;
  }
  function drawTitle(id) {
    const item = D.list.find((x) => x.id === id);
    return item ? (item.title || '未命名') : '未命名';
  }
  function renderDrawList() {
    if (!drawListEl) return;
    drawListEl.innerHTML = '';
    for (const item of D.list) {
      const wrap = document.createElement('span');
      wrap.className = 'draw-list-item-wrap';
      const b = document.createElement('button');
      b.className = 'draw-list-item' + (item.id === D.id ? ' active' : '');
      b.textContent = (item.title || '未命名') + ' ' + (item.strokes || 0) + '笔';
      b.addEventListener('click', () => selectDraw(item.id));
      const edit = document.createElement('button');
      edit.className = 'draw-list-edit';
      edit.textContent = '改';
      edit.title = '重命名';
      edit.addEventListener('click', (e) => { e.stopPropagation(); drawInlineRename(wrap, item.id); });
      wrap.appendChild(b);
      wrap.appendChild(edit);
      drawListEl.appendChild(wrap);
    }
  }
  // 就地重命名：标签变成输入框 + 存/取消
  function drawInlineRename(wrap, id) {
    // 临时禁用 wrap 的点击切换，防止输入框被重建掉
    wrap.dataset.editing = '1';
    const cur = drawTitle(id);
    const input = document.createElement('input');
    input.type = 'text';
    input.value = cur === '未命名' ? '' : cur;
    input.className = 'mem-edit-input';
    input.maxLength = 12;
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'mini';
    save.textContent = '存';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'mini';
    cancel.textContent = '取消';
    wrap.innerHTML = '';
    wrap.appendChild(input);
    wrap.appendChild(save);
    wrap.appendChild(cancel);
    // 阻止点击输入框/按钮时冒泡触发 wrap 的 click（避免误切换）
    for (const el of [input, save, cancel]) {
      el.addEventListener('click', (e) => e.stopPropagation());
      el.addEventListener('dblclick', (e) => e.stopPropagation());
    }
    input.focus();
    let done = false;
    const finish = () => { if (!done) { done = true; renderDrawList(); } };
    save.addEventListener('click', async () => {
      const title = input.value.trim().slice(0, 12) || '未命名';
      try {
        const r = await fetch(BASE + '/drawing', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'rename', id, title }),
        });
        if (r.ok) {
          const d = await r.json();
          if (d && d.drawing) {
            const i = D.list.findIndex((x) => x.id === id);
            if (i >= 0) D.list[i].title = d.drawing.title;
          }
        }
      } catch {}
      finish();
    });
    cancel.addEventListener('click', finish);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') save.click();
      if (e.key === 'Escape') finish();
    });
  }
  async function loadDrawList(preferredId) {
    const seq = ++D.reqSeq;
    try {
      const r = await fetch(BASE + '/drawings', { cache: 'no-store' });
      if (!r.ok) return;
      const d = await r.json();
      if (seq !== D.reqSeq) return;
      D.list = Array.isArray(d.drawings) ? d.drawings : [];
      renderDrawList();
    } catch {}
  }
  async function selectDraw(id, silent) {
    const seq = ++D.reqSeq;
    try {
      const r = await fetch(BASE + '/drawing?id=' + encodeURIComponent(id), { cache: 'no-store' });
      if (!r.ok) return;
      const d = await r.json();
      if (seq !== D.reqSeq) return;
      if (d && d.id) {
        D.id = d.id;
        D.strokes = Array.isArray(d.strokes) ? d.strokes : [];
        D.loadedFromServer = true;
        D.ready = true;
        renderDraw();
        renderDrawList();
        if (!silent) write('companion.drawing.current', D.id);
      }
    } catch {}
  }
  function renderDraw() {
    if (!drawCanvasEl) return;
    const cv = drawCanvasEl;
    const wrap = cv.parentElement;
    if (!wrap) return;
    const side = Math.max(1, Math.floor(Math.min(wrap.clientWidth, wrap.clientHeight || wrap.clientWidth)));
    if (side > 0 && (cv.width !== side || cv.height !== side)) {
      cv.width = side;
      cv.height = side;
    }
    const ctx = cv.getContext('2d');
    ctx.clearRect(0, 0, cv.width, cv.height);
    ctx.fillStyle = '#fffdf7';
    ctx.fillRect(0, 0, cv.width, cv.height);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const s of D.strokes) {
      if (!s || !Array.isArray(s.points) || s.points.length < 1) continue;
      const pts = s.points.map((p) => [p[0] * cv.width, p[1] * cv.height]);
      ctx.strokeStyle = s.color || '#5a4a3f';
      ctx.lineWidth = s.size || 3;
      if (pts.length === 1) {
        ctx.fillStyle = s.color || '#5a4a3f';
        ctx.beginPath();
        ctx.arc(pts[0][0], pts[0][1], (s.size || 3) / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.moveTo(pts[0][0], pts[0][1]);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
        ctx.stroke();
      }
    }
  }
  function saveDraw() {
    if (!D.ready) return;
    try {
      const id = drawId();
      fetch(BASE + '/drawing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'save', id, strokes: D.strokes, title: drawTitle(id) }),
      }).then(() => loadDrawList(id));
      write('companion.drawing.current', id);
      write(DRAW_KEY, D.strokes);
    } catch {}
  }
  async function loadDraw() {
    D.ready = false;
    const id = read('companion.drawing.current', '');
    if (id) D.id = id;
    // 拉列表，确定要加载哪张
    await loadDrawList();
    let target = D.id;
    if (!D.list.find((x) => x.id === target)) {
      target = D.list.length ? D.list[0].id : '';
    }
    if (target) {
      await selectDraw(target, true);
    } else {
      // 没有画纸：新建一张空的，并标记 ready，避免误保存覆盖
      D.id = 'draw-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
      D.strokes = [];
      D.ready = true;
      write('companion.drawing.current', D.id);
      renderDraw();
    }
  }
  // 画布尺寸：用 ResizeObserver 跟随容器，修复刷新后压扁的问题
  if (drawCanvasEl && typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => renderDraw());
    const wrap = drawCanvasEl.parentElement;
    if (wrap) ro.observe(wrap);
  }
  function toNorm(e, cv) {
    const rect = cv.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width);
    const y = ((e.clientY - rect.top) / rect.height);
    return [Math.max(0, Math.min(1, x)), Math.max(0, Math.min(1, y))];
  }
  function exportDrawImage() {
    try {
      if (!D.strokes.length) return '';
      const cv = document.createElement('canvas');
      cv.width = cv.height = 640;
      const ctx = cv.getContext('2d');
      ctx.fillStyle = '#fffdf7';
      ctx.fillRect(0, 0, cv.width, cv.height);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      for (const s of D.strokes) {
        if (!s || !Array.isArray(s.points) || s.points.length < 1) continue;
        const pts = s.points.map((p) => [p[0] * cv.width, p[1] * cv.height]);
        ctx.strokeStyle = s.color || '#5a4a3f';
        ctx.lineWidth = (s.size || 3) * 3;
        if (pts.length === 1) {
          ctx.fillStyle = s.color || '#5a4a3f';
          ctx.beginPath();
          ctx.arc(pts[0][0], pts[0][1], (s.size || 3), 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.beginPath();
          ctx.moveTo(pts[0][0], pts[0][1]);
          for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
          ctx.stroke();
        }
      }
      return cv.toDataURL('image/png');
    } catch { return ''; }
  }
  if (drawCanvasEl) {
    drawCanvasEl.addEventListener('pointerdown', (e) => {
      if (D.tool === 'eraser') return;
      e.preventDefault();
      drawCanvasEl.setPointerCapture && drawCanvasEl.setPointerCapture(e.pointerId);
      D.drawing = true;
      D.current = {
        kind: 'stroke',
        points: [toNorm(e, drawCanvasEl)],
        color: D.color,
        size: D.size,
        author: 'user',
        ts: Date.now(),
      };
      D.strokes.push(D.current);
      renderDraw();
    });
    drawCanvasEl.addEventListener('pointermove', (e) => {
      if (!D.drawing || !D.current) return;
      D.current.points.push(toNorm(e, drawCanvasEl));
      renderDraw();
    });
    const endDraw = () => {
      if (D.drawing) {
        D.drawing = false;
        D.current = null;
        saveDraw();
      }
    };
    drawCanvasEl.addEventListener('pointerup', endDraw);
    drawCanvasEl.addEventListener('pointercancel', endDraw);
    drawCanvasEl.addEventListener('click', (e) => {
      if (D.tool === 'eraser') {
        const [nx, ny] = toNorm(e, drawCanvasEl);
        let best = -1;
        let bestDist = 0.05;
        D.strokes.forEach((s, i) => {
          for (const p of (s.points || [])) {
            const d = Math.hypot(p[0] - nx, p[1] - ny);
            if (d < bestDist) { bestDist = d; best = i; }
          }
        });
        if (best >= 0) {
          D.strokes.splice(best, 1);
          renderDraw();
          saveDraw();
        }
      }
    });
  }
  const penBtn = $('tool-pen');
  const eraserBtn = $('tool-eraser');
  if (penBtn && eraserBtn) {
    penBtn.addEventListener('click', () => {
      D.tool = 'pen';
      penBtn.classList.add('active');
      eraserBtn.classList.remove('active');
      drawCanvasEl.style.cursor = 'crosshair';
    });
    eraserBtn.addEventListener('click', () => {
      D.tool = 'eraser';
      eraserBtn.classList.add('active');
      penBtn.classList.remove('active');
      drawCanvasEl.style.cursor = 'cell';
    });
  }
  const undoBtn = $('draw-undo');
  if (undoBtn) undoBtn.addEventListener('click', () => {
    D.strokes.pop();
    renderDraw();
    saveDraw();
  });
  const clearBtn = $('draw-clear');
  if (clearBtn) clearBtn.addEventListener('click', () => {
    D.strokes = [];
    renderDraw();
    saveDraw();
  });
  const drawNewBtn = $('draw-new');
  if (drawNewBtn) drawNewBtn.addEventListener('click', async () => {
    if (D.id) saveDraw();
    D.id = 'draw-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
    write('companion.drawing.current', D.id);
    D.strokes = [];
    D.loadedFromServer = true;
    renderDraw();
    renderDrawList();
    saveDraw();
  });
  const drawDelBtn = $('draw-del');
  if (drawDelBtn) drawDelBtn.addEventListener('click', async () => {
    if (!D.id) return;
    const id = D.id;
    try {
      const r = await fetch(BASE + '/drawing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'delete', id }),
      });
      if (!r.ok) return;
      D.id = '';
      D.strokes = [];
      renderDraw();
      localStorage.removeItem('companion.drawing.current');
      await loadDrawList();
    } catch {}
  });
  const drawShowBtn = $('draw-show');
  if (drawShowBtn) drawShowBtn.addEventListener('click', () => {
    if (!D.strokes.length) {
      if (drawStatusEl) drawStatusEl.textContent = '还没有画呢';
      setTimeout(() => { if (drawStatusEl) drawStatusEl.textContent = ''; }, 1500);
      return;
    }
    const img = exportDrawImage();
    if (!img) return;
    pendingImages.push(img);
    input.value = '你看我画了什么？';
    autosize();
    send();
  });


  // ---------- 中国象棋 ----------
  // 引擎用现成的 WUKONG（MIT），她只负责把 AI 的下一步意图说成人话。
  const XQ_KEY = 'companion.xq.v1';
  const XQ = {
    id: 'xq-main',
    board: [],
    side: 0,          // 0=红(你), 1=黑(她)
    over: false,
    winner: '',
    busy: false,
    selected: -1,
    legalMoves: [],
    engine: null,
    aiSide: 1,
    depth: 1,
    lastMove: -1,
    startFen: '',
  };
  const xqBoardEl = $('xiangqi-board');
  const xqStatusEl = $('xiangqi-status');

  function initXq() {
    if (XQ.engine) return;
    try {
      if (typeof Engine === 'function') {
        XQ.engine = new Engine();
        // 引擎构造后不会自动摆初始局面，需要显式设置
        XQ.engine.setBoard(XQ.engine.START_FEN);
        XQ.startFen = XQ.engine.START_FEN;
      }
    } catch (e) { console.error('[xq] 引擎初始化失败', e); }
  }

  // 象棋引擎按需加载：57KB 的 wukong.js 只在第一次打开象棋时才拉，
  // 平时聊天（尤其手机流量）不背这个包袱。
  function ensureXqEngine() {
    if (XQ.engine) return Promise.resolve(true);
    if (window.__xqLoading) return window.__xqLoading;
    window.__xqLoading = new Promise((resolve) => {
      const s = document.createElement('script');
      s.src = BASE + '/vendor/wukong.js?v=20261126album';
      s.onload = () => { initXq(); resolve(!!XQ.engine); };
      s.onerror = () => { window.__xqLoading = null; resolve(false); };
      document.head.appendChild(s);
    });
    return window.__xqLoading;
  }
  function xqPieceAt(sq) {
    if (!XQ.engine) return 0;
    return XQ.engine.getPiece(sq);
  }
  // 把 mailbox square index 转成 UI 行/列（红方在底部）
  // COORDINATES: a9 在 rank2, a0 在 rank12；我们 UI 行 0=黑方顶(a9)，行 9=红方底(a0)
  function xqSquareToRC(sq) {
    if (!XQ.engine) return null;
    const coord = XQ.engine.squareToString(sq);
    const m = coord.match(/^([a-i])(\d)$/);
    if (!m) return null;
    const file = m[1].charCodeAt(0) - 'a'.charCodeAt(0);
    const rank = 9 - Number(m[2]);  // rank 9 -> 行0(黑顶)，rank 0 -> 行9(红底)
    return { r: rank, c: file, sq };
  }
  function xqRCToSquare(r, c) {
    if (!XQ.engine) return -1;
    const rank = 9 - r;
    const file = String.fromCharCode('a'.charCodeAt(0) + c);
    return XQ.engine.moveFromString(file + rank + file + rank); // 占位，用 squareToString 反查
  }
  // 引擎没有直接 squareFromString 的公开接口，用遍历 getPiece 对应
  function xqFindSquareByRC(r, c) {
    if (!XQ.engine) return -1;
    const rank = 9 - r;
    const file = String.fromCharCode('a'.charCodeAt(0) + c);
    for (let sq = 0; sq < 154; sq++) {
      if (XQ.engine.squareToString(sq) === file + rank) return sq;
    }
    return -1;
  }
  function xqLoadBoard() {
    if (!XQ.engine) return;
    XQ.board = [];
    for (let sq = 0; sq < 154; sq++) {
      const coord = XQ.engine.squareToString(sq);
      if (coord && coord !== 'xx') XQ.board.push({ sq, coord, piece: XQ.engine.getPiece(sq) });
    }
  }
  function xqRender() {
    if (!xqBoardEl) return;
    const pieceNames = {
      1: '兵', 2: '仕', 3: '相', 4: '傌', 5: '炮', 6: '俥', 7: '帥',
      8: '卒', 9: '士', 10: '象', 11: '馬', 12: '砲', 13: '車', 14: '將',
    };
    let cv = xqBoardEl.querySelector('canvas');
    if (!cv) {
      cv = document.createElement('canvas');
      cv.className = 'xiangqi-canvas';
      xqBoardEl.appendChild(cv);
      cv.addEventListener('click', xqClickFromEvent);
    }
    const W = 900, H = 960;
    cv.width = W;
    cv.height = H;
    const ctx = cv.getContext('2d');
    const padX = 60, padY = 60;
    const stepX = (W - padX * 2) / 8;
    const stepY = (H - padY * 2) / 9;
    // 背景
    ctx.fillStyle = '#f4e9d3';
    ctx.fillRect(0, 0, W, H);
    // 棋盘线
    ctx.strokeStyle = '#8a6a42';
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';
    // 横线
    for (let r = 0; r < 10; r++) {
      const y = padY + r * stepY;
      ctx.beginPath();
      ctx.moveTo(padX, y);
      ctx.lineTo(W - padX, y);
      ctx.stroke();
    }
    // 竖线：上下两半中间断开（楚河汉界）
    for (let c = 0; c < 9; c++) {
      const x = padX + c * stepX;
      ctx.beginPath();
      ctx.moveTo(x, padY);
      ctx.lineTo(x, padY + 4 * stepY);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(x, padY + 5 * stepY);
      ctx.lineTo(x, H - padY);
      ctx.stroke();
    }
    // 两条边竖线贯通
    ctx.beginPath();
    ctx.moveTo(padX, padY); ctx.lineTo(padX, H - padY); ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(W - padX, padY); ctx.lineTo(W - padX, H - padY); ctx.stroke();
    // 九宫格斜线
    const gx = [padX + 3 * stepX, padX + 5 * stepX];
    const gyTop = [padY, padY + 2 * stepY];
    const gyBot = [H - padY - 2 * stepY, H - padY];
    for (const [a, b] of [[0, 1], [1, 0]]) {
      ctx.beginPath();
      ctx.moveTo(gx[0], gyTop[a]); ctx.lineTo(gx[1], gyTop[b]); ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(gx[0], gyBot[a]); ctx.lineTo(gx[1], gyBot[b]); ctx.stroke();
    }
    // 炮/兵位标记
    const marks = [
      [1, 2], [7, 2], [1, 7], [7, 7],
      [0, 3], [2, 3], [4, 3], [6, 3], [8, 3],
      [0, 6], [2, 6], [4, 6], [6, 6], [8, 6],
    ];
    ctx.fillStyle = '#8a6a42';
    for (const [c, r] of marks) {
      const x = padX + c * stepX;
      const y = padY + r * stepY;
      const d = 5;
      if (c === 0 || c === 8) {
        ctx.beginPath();
        ctx.moveTo(x - 8, y - 8); ctx.lineTo(x - 2, y - 2); ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(x + 8, y - 8); ctx.lineTo(x + 2, y - 2); ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(x - 8, y + 8); ctx.lineTo(x - 2, y + 2); ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(x + 8, y + 8); ctx.lineTo(x + 2, y + 2); ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.moveTo(x - 8, y - 8); ctx.lineTo(x - 2, y - 2); ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(x + 8, y - 8); ctx.lineTo(x + 2, y - 2); ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(x - 8, y + 8); ctx.lineTo(x - 2, y + 2); ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(x + 8, y + 8); ctx.lineTo(x + 2, y + 2); ctx.stroke();
      }
    }
    // 楚河汉界文字
    ctx.fillStyle = '#8a6a42';
    ctx.font = 'bold 28px "KaiTi", "STKaiti", "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('楚  河', W * 0.27, padY + 4.5 * stepY);
    ctx.fillText('汉  界', W * 0.73, padY + 4.5 * stepY);
    // 棋子：画在交叉点上
    const pieceColors = { red: '#b4443c', black: '#333' };
    const threatened = new Set(xqThreatenedSquares());
    for (let r = 0; r < 10; r++) {
      for (let c = 0; c < 9; c++) {
        const sq = xqFindSquareByRC(r, c);
        const piece = XQ.engine ? XQ.engine.getPiece(sq) : 0;
        if (!piece || !pieceNames[piece]) continue;
        const x = padX + c * stepX;
        const y = padY + r * stepY;
        const radius = Math.min(stepX, stepY) * 0.42;
        // 合法落点提示
        if (XQ.legalMoves.includes(sq)) {
          ctx.fillStyle = 'rgba(124, 191, 85, 0.45)';
          ctx.beginPath(); ctx.arc(x, y, radius + 4, 0, Math.PI * 2); ctx.fill();
        }
        // 棋子本体
        ctx.beginPath(); ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fillStyle = '#fff9ef';
        ctx.fill();
        ctx.strokeStyle = '#b89a68';
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.fillStyle = piece < 8 ? pieceColors.red : pieceColors.black;
        ctx.font = 'bold 50px "KaiTi", "STKaiti", "Microsoft YaHei", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(pieceNames[piece], x, y + 1);
        // 她下一步能直接吃掉的你的子：标红
        if (threatened.has(sq)) {
          ctx.strokeStyle = '#e04a3a';
          ctx.lineWidth = 3;
          ctx.beginPath();
          ctx.arc(x, y, radius + 5, 0, Math.PI * 2);
          ctx.stroke();
        }
        // 最新一步的棋子加一圈标识
        if (XQ.lastMove === sq) {
          ctx.strokeStyle = '#07c160';
          ctx.lineWidth = 3;
          ctx.beginPath();
          ctx.arc(x, y, radius + 5, 0, Math.PI * 2);
          ctx.stroke();
        }
        // 选中高亮：最后画，最醒目
        if (XQ.selected === sq) {
          ctx.fillStyle = 'rgba(255, 214, 74, 0.38)';
          ctx.beginPath(); ctx.arc(x, y, radius + 8, 0, Math.PI * 2); ctx.fill();
        }
      }
    }
    if (XQ.over) {
      if (XQ.winner === 'user') xqStatusEl.textContent = '你赢啦';
      else if (XQ.winner === 'assistant') xqStatusEl.textContent = '她赢啦';
      else xqStatusEl.textContent = '和棋';
    } else {
      xqStatusEl.textContent = XQ.engine && XQ.engine.getSide() === XQ.aiSide ? '她在想…' : '轮到你';
    }
  }
  function xqClickFromEvent(e) {
    const cv = e.currentTarget;
    const rect = cv.getBoundingClientRect();
    const x = (e.clientX - rect.left) * (cv.width / rect.width);
    const y = (e.clientY - rect.top) * (cv.height / rect.height);
    const padX = 60, padY = 60;
    const stepX = (cv.width - padX * 2) / 8;
    const stepY = (cv.height - padY * 2) / 9;
    const c = Math.round((x - padX) / stepX);
    const r = Math.round((y - padY) / stepY);
    if (r < 0 || r > 9 || c < 0 || c > 8) return;
    const sq = xqFindSquareByRC(r, c);
    if (sq >= 0) xqCellClick(sq);
  }
  function xqCellClick(sq) {
    if (!XQ.engine || XQ.over || XQ.busy) return;
    const side = XQ.engine.getSide();
    if (side !== 0) return; // 只允许用户走红方
    const piece = XQ.engine.getPiece(sq);
    // 点另一个己方棋子：直接切换选中
    if (piece >= 1 && piece <= 7 && sq !== XQ.selected) {
      XQ.selected = sq;
      const moves = XQ.engine.generateLegalMoves();
      XQ.legalMoves = moves.filter((m) => XQ.engine.getSourceSquare(m.move) === sq).map((m) => XQ.engine.getTargetSquare(m.move));
      xqRender();
      return;
    }
    if (XQ.selected === -1) {
      // 点的是空位或对方子且没有选中：忽略
      return;
    } else {
      const moves = XQ.engine.generateLegalMoves();
      const move = moves.find((m) => XQ.engine.getSourceSquare(m.move) === XQ.selected && XQ.engine.getTargetSquare(m.move) === sq);
      if (move) {
        // 吃子提示
        const capturedPiece = XQ.engine.getPiece(sq);
        const capturedName = capturedPiece ? xqPieceName(capturedPiece) : '';
        XQ.engine.makeMove(move.move);
        XQ.lastMove = sq;
        XQ.selected = -1;
        XQ.legalMoves = [];
        xqSave();
        xqRender();
        if (capturedName) {
          xqStatusEl.textContent = '你吃了她的' + capturedName;
          xqUserCaptureSay(capturedName);
        }
        // 你将军她（黑方 BLACK=1 被将军）：让她说一句
        if (XQ.engine.inCheck(1) === 1) {
          xqUserCheckSay();
        }
        xqCheckOver();
        if (!XQ.over) xqAiTurn();
      } else {
        XQ.selected = -1;
        XQ.legalMoves = [];
        xqRender();
      }
    }
  }
  async function xqAiTurn() {
    if (!XQ.engine || XQ.over) return;
    XQ.busy = true;
    xqStatusEl.textContent = '她在想…';
    try {
      // 给人「她在犹豫」的节奏：落子前停顿
      await new Promise((r) => setTimeout(r, 1000 + Math.random() * 900));
      if (XQ.over) { XQ.busy = false; return; }
      // 引擎计算下一步
      const move = XQ.engine.search(XQ.depth);
      if (move == null) { XQ.busy = false; return; }
      const from = XQ.engine.getSourceSquare(move);
      const to = XQ.engine.getTargetSquare(move);
      const moveStr = XQ.engine.moveToString(move);
      // 她走的这个子的名字
      const movingPiece = XQ.engine.getPiece(from);
      const movingName = movingPiece ? xqPieceName(movingPiece) : '';
      // 执行前读目标格：是否有被吃的子
      const capturedPiece = XQ.engine.getPiece(to);
      const capturedName = capturedPiece ? xqPieceName(capturedPiece) : '';
      // 行为和话语一起放出
      XQ.engine.makeMove(move);
      XQ.lastMove = to;
      // 走子后检测她是否将军你（红方 RED=0 被将军）
      const check = XQ.engine.inCheck(0) === 1;
      // 让语言模型解释这一步（若将军则明确说将军）
      const boardDesc = xqDescribeBoard();
      const say = await xqFetchSay(boardDesc, moveStr, check, capturedName);
      xqCheckOver();
      xqSave();
      xqRender();
      // 普通走子说「动一下XX」；吃子/将军用她生成的话
      const normalSay = movingName
        ? ['我动一下' + movingName + '。', '先走走我的' + movingName + '。', movingName + '往那边挪一下。'][Math.floor(Math.random() * 3)]
        : '';
      const finalSay = say || normalSay;
      if (finalSay) {
        gameSay(finalSay, false);
      }
    } catch (e) {
      console.error('[xq] AI 走子失败', e);
    } finally {
      XQ.busy = false;
    }
  }
  function xqDescribeBoard() {
    const pieceNames = {
      1: '兵', 2: '仕', 3: '相', 4: '傌', 5: '炮', 6: '俥', 7: '帥',
      8: '卒', 9: '士', 10: '象', 11: '馬', 12: '砲', 13: '車', 14: '將',
    };
    const lines = [];
    for (let r = 0; r < 10; r++) {
      const row = [];
      for (let c = 0; c < 9; c++) {
        const sq = xqFindSquareByRC(r, c);
        const p = XQ.engine.getPiece(sq);
        row.push(p ? (p < 8 ? '红' : '黑') + pieceNames[p] : '·');
      }
      lines.push(row.join(' '));
    }
    return lines.join('\n');
  }
  function xqPieceName(piece) {
    const pieceNames = {
      1: '兵', 2: '仕', 3: '相', 4: '傌', 5: '炮', 6: '俥', 7: '帥',
      8: '卒', 9: '士', 10: '象', 11: '馬', 12: '砲', 13: '車', 14: '將',
    };
    return pieceNames[piece] || '';
  }
  // 轮到你时：找出她下一步能直接吃掉的你的红子（黑方着法目标格是红子）
  function xqThreatenedSquares() {
    if (!XQ.engine || XQ.over) return [];
    const side = XQ.engine.getSide();
    if (side !== 0) return []; // 只在轮到你（红方）时提示
    // 引擎的 generateLegalMoves 只生成当前方；临时切到黑方来拿黑方着法
    const savedFen = xqExportFen();
    if (!savedFen) return [];
    const savedMoves = XQ.engine.getMoves().join(' ');
    const blackFen = savedFen.replace(/ (\w) - - 0 1$/, ' b - - 0 1');
    XQ.engine.setBoard(blackFen);
    const moves = XQ.engine.generateLegalMoves();
    const threatened = new Set();
    for (const m of moves) {
      const target = XQ.engine.getTargetSquare(m.move);
      const piece = XQ.engine.getPiece(target);
      if (piece >= 1 && piece <= 7) threatened.add(target);
    }
    // 恢复红方局面
    XQ.engine.setBoard(XQ.startFen || XQ.engine.START_FEN);
    if (savedMoves) XQ.engine.loadMoves(savedMoves);
    return [...threatened];
  }
  async function xqFetchSay(boardDesc, moveStr, check, capturedName) {
    try {
      const r = await fetch(BASE + '/xq-say', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          board: boardDesc,
          move: moveStr,
          check: !!check,
          captured: capturedName || '',
          notes: S.notes,
          messages: S.history.slice(-S.limit),
        }),
      });
      if (!r.ok) return '';
      const d = await r.json();
      return d && d.say ? d.say : '';
    } catch { return ''; }
  }
  // 你将军她：她反应过来自己被将军
  async function xqUserCheckSay() {
    try {
      const r = await fetch(BASE + '/xq-say', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          board: xqDescribeBoard(),
          move: '',
          check: 'self',
          notes: S.notes,
          messages: S.history.slice(-S.limit),
        }),
      });
      if (!r.ok) return;
      const d = await r.json();
      if (d && d.say) {
        gameSay(d.say, false);
      }
    } catch {}
  }
  // 你吃了她的子：她反应过来
  async function xqUserCaptureSay(capturedName) {
    try {
      const r = await fetch(BASE + '/xq-say', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          board: xqDescribeBoard(),
          move: '',
          check: '',
          captured: 'self:' + capturedName,
          notes: S.notes,
          messages: S.history.slice(-S.limit),
        }),
      });
      if (!r.ok) return;
      const d = await r.json();
      if (d && d.say) {
        gameSay(d.say, false);
      }
    } catch {}
  }
  function xqCheckOver() {
    if (!XQ.engine) return;
    // 简化判定：无合法着法即输
    const moves = XQ.engine.generateLegalMoves();
    if (!moves.length) {
      XQ.over = true;
      XQ.winner = XQ.engine.getSide() === XQ.aiSide ? 'user' : 'assistant';
      xqAnnounceResult();
    }
  }
  // 终局结算：像五子棋一样朗读一句收尾
  async function xqAnnounceResult() {
    if (!XQ.over) return;
    try {
      const r = await fetch(BASE + '/xq-over', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          winner: XQ.winner,
          notes: S.notes,
          messages: S.history.slice(-S.limit),
        }),
      });
      if (!r.ok) return;
      const d = await r.json();
      if (d && d.say) {
        gameSay(d.say, true);
      }
    } catch {}
  }
  // 把当前局面导出成 FEN（适配层实现，引擎只支持导入）
  function xqExportFen() {
    if (!XQ.engine) return '';
    const PIECE_TO_CHAR = ['.', 'P', 'A', 'B', 'N', 'C', 'R', 'K', 'p', 'a', 'b', 'n', 'c', 'r', 'k'];
    const rows = [];
    for (let r = 0; r < 10; r++) {
      let row = '';
      let empty = 0;
      for (let c = 0; c < 9; c++) {
        const sq = xqFindSquareByRC(r, c);
        const p = XQ.engine.getPiece(sq);
        if (p && PIECE_TO_CHAR[p] && PIECE_TO_CHAR[p] !== '.') {
          if (empty) { row += String(empty); empty = 0; }
          row += PIECE_TO_CHAR[p];
        } else {
          empty++;
        }
      }
      if (empty) row += String(empty);
      rows.push(row);
    }
    const side = XQ.engine.getSide() === 0 ? 'w' : 'b';
    return rows.join('/') + ' ' + side + ' - - 0 1';
  }
  function xqSave() {
    try {
      const fen = xqExportFen();
      if (!fen) return;
      write(XQ_KEY, { fen, over: XQ.over, winner: XQ.winner });
    } catch {}
  }
  function xqLoad() {
    if (!XQ.engine) return;
    try {
      const saved = read(XQ_KEY, null);
      if (saved && typeof saved.fen === 'string' && saved.fen) {
        XQ.engine.setBoard(saved.fen);
        XQ.startFen = saved.fen;
        XQ.over = !!saved.over;
        XQ.winner = saved.winner || '';
      } else {
        XQ.engine.setBoard(XQ.engine.START_FEN);
        XQ.startFen = XQ.engine.START_FEN;
        XQ.over = false;
        XQ.winner = '';
      }
      XQ.selected = -1;
      XQ.legalMoves = [];
      XQ.lastMove = -1;
      xqRender();
    } catch {}
  }
  function xqNew() {
    ensureXqEngine();
    if (!XQ.engine) return;
    XQ.engine.setBoard(XQ.engine.START_FEN);
    XQ.startFen = XQ.engine.START_FEN;
    XQ.over = false;
    XQ.winner = '';
    XQ.selected = -1;
    XQ.legalMoves = [];
    XQ.lastMove = -1;
    xqSave();
    xqRender();
  }
  async function xqAiFirst() {
    xqNew();
    await xqAiTurn();
  }
  // 悔棋：撤销她的一步和你的上一步，回到轮到你
  function xqUndo() {
    console.log('[xq] 悔棋点击: engine=', !!XQ.engine, 'over=', XQ.over, 'busy=', XQ.busy);
    if (!XQ.engine || XQ.busy) {
      if (xqStatusEl) xqStatusEl.textContent = '等她想完';
      return;
    }
    const stack = XQ.engine.moveStack();
    console.log('[xq] moveStack 长度:', Array.isArray(stack) ? stack.length : typeof stack);
    if (!Array.isArray(stack) || !stack.length) {
      if (xqStatusEl) xqStatusEl.textContent = '没有可悔的步';
      return;
    }
    // 撤销最后两步（她的 + 你的）；若只有一步（让她先手后的局面），撤一步
    const steps = Math.min(2, stack.length);
    for (let i = 0; i < steps; i++) {
      XQ.engine.takeBack();
    }
    XQ.selected = -1;
    XQ.legalMoves = [];
    XQ.lastMove = -1;
    XQ.over = false;
    XQ.winner = '';
    xqSave();
    xqRender();
  }
  // 绑定
  const xqNewBtn = $('xiangqi-new');
  if (xqNewBtn) xqNewBtn.addEventListener('click', xqNew);
  const xqUndoBtn = $('xiangqi-undo');
  if (xqUndoBtn) xqUndoBtn.addEventListener('click', xqUndo);
  const xqAiFirstBtn = $('xiangqi-ai-first');
  if (xqAiFirstBtn) xqAiFirstBtn.addEventListener('click', xqAiFirst);
  // 切到象棋 tab 时初始化
  function xqEnsure() {
    ensureXqEngine().then((ok) => {
      if (ok && XQ.engine) xqLoad();
    });
  }

  let ttsAudio = null;
  let playingEl = null;
  let playEndCb = null;
  let ttsQueue = [];
  let ttsQueueActive = false;
  // 说话音量（前端增益，1 = 100%，范围 0~2.5）。设置里滑块实时调，不用重新生成语音。
  // 默认 170%：后端不再预先压响度（ttsBoostDb=0，音频是干净的 -16.6 LUFS），
  // 靠前端增益把默认响度补回约 -12 LUFS，而且只在前端限幅一次，失真比后端预压小。
  let ttsVol = (() => {
    const v = Number(read('companion.ttsVol2', 1.7));
    return Number.isFinite(v) ? Math.min(2.5, Math.max(0, v)) : 1.7;
  })();
  let ttsCtx = null;
  let ttsGain = null;
  let ttsSrcNode = null;
  // 默认开启自动连读：换域名/换设备后 localStorage 是空的，新打开就该直接读。
  // 用户手动关掉会写入 false，之后按他自己的选择来。
  let autoPlay = read('companion.autoplay', true);
  // 身体联动（小小白）开关：默认关。打开后每轮由后端判断情绪并驱动小小白切表情。
  let bodySync = read('companion.bodySync', false);
  // 身体类型：'xiaoxiaobai'（小小白）| 'warudo'（Warudo，VMC 表情）。
  let bodyType = read('companion.bodyType', 'xiaoxiaobai');

  // ---------- 语音预取 ----------
  // 目的：气泡还在「逐字打」的同时就把语音生成好，出声不用再等 1.2~1.6 秒。
  // 做法：拿到一句文本立刻发起请求，把 blob 存进 ttsPrefetch，播放时直接用。
  const ttsPrefetch = new Map();
  // 串行预取队列：手机走蜂窝/Tailscale 时并发打满会互相拖累、也更容易断，
  // 同一时刻只保留一个在途请求；单句 20 秒拿不到就让播放器直连，别堵住后面的句子。
  // 正在播放的句子超时走直连时，会取消对应预取，避免同一句同时被预取和播放器重复下载。
  const TTS_PREFETCH_CONCURRENCY = 1;
  const TTS_PREFETCH_TIMEOUT_MS = 20000;
  let ttsPrefetchActive = 0;
  const ttsPrefetchQueue = [];
  const ttsPrefetchControllers = new Map();
  function drainTtsPrefetch() {
    while (ttsPrefetchActive < TTS_PREFETCH_CONCURRENCY && ttsPrefetchQueue.length) {
    const job = ttsPrefetchQueue.shift();
    if (!job) break;
    ttsPrefetchActive += 1;
    const { key } = job;
    const ctl = new AbortController();
    ttsPrefetchControllers.set(key, ctl);
    const timer = setTimeout(() => ctl.abort(), TTS_PREFETCH_TIMEOUT_MS);
    try {
      const url = BASE + '/tts?text=' + encodeURIComponent(key);
      fetch(url, { credentials: 'same-origin', signal: ctl.signal })
        .then((r) => (r.ok ? r.blob() : null))
        .then(async (blob) => {
          if (ttsPrefetchControllers.get(key) !== ctl) return;
          if (blob && blob.size > 0) {
            // 只有明显偏小（疑似半截）才判坏；不要用 canDecode 否决（部分浏览器会误判 mp3）。
            // 真坏到播不出，播放器的 error 会触发一次 fresh 重拉。
            if (blob.size < 500) { ttsPrefetch.set(key, ''); return }
            const url2 = URL.createObjectURL(blob);
            ttsPrefetch.set(key, url2);
            // 防止无限增长：超过 60 条就丢掉最早的
            if (ttsPrefetch.size > 60) {
              for (const [k, v] of ttsPrefetch) {
                if (ttsPrefetch.size <= 45) break;
                if (typeof v === 'string') URL.revokeObjectURL(v);
                ttsPrefetch.delete(k);
              }
            }
          } else {
            ttsPrefetch.delete(key);
          }
        })
        .catch(() => {
          if (ttsPrefetchControllers.get(key) === ctl) ttsPrefetch.delete(key);
        })
        .finally(() => {
          clearTimeout(timer);
          if (ttsPrefetchControllers.get(key) === ctl) ttsPrefetchControllers.delete(key);
          ttsPrefetchActive -= 1;
          drainTtsPrefetch();
          kickPump();
        });
    } catch {
      clearTimeout(timer);
      if (ttsPrefetchControllers.get(key) === ctl) ttsPrefetchControllers.delete(key);
      ttsPrefetch.delete(key);
      ttsPrefetchActive -= 1;
      drainTtsPrefetch();
    }
    }
  }
  function prefetchTts(text) {
    const key = String(text || '').trim();
    if (!key || ttsPrefetch.has(key)) return;
    ttsPrefetch.set(key, null); // 占位，避免重复请求
    ttsPrefetchQueue.push({ key });
    drainTtsPrefetch();
  }
  function cancelTtsPrefetch(text) {
    const key = String(text || '').trim();
    if (!key) return;
    for (let i = ttsPrefetchQueue.length - 1; i >= 0; i--) {
      if (ttsPrefetchQueue[i].key === key) ttsPrefetchQueue.splice(i, 1);
    }
    const ctl = ttsPrefetchControllers.get(key);
    if (ctl) {
      ctl.abort();
    } else if (ttsPrefetch.get(key) === null) {
      // 还没开始的预取已从队列拿掉，清除占位，让之后需要时可重新请求。
      ttsPrefetch.delete(key);
    }
    if (ttsPrefetchActive < TTS_PREFETCH_CONCURRENCY) drainTtsPrefetch();
  }

  // 把单例 audio 接进 Web Audio：<audio>.volume 最大只能 1，想放大到 1 以上
  // 只能走 GainNode；后面串一个软限幅器（WaveShaper），只压超过 T 的峰值、其余线性放大，
  // 这样 100% 时完全不变，>100% 的响度能真实提上去。
  // 之前用 DynamicsCompressor(threshold -3) 是整体增益衰减，100% 以上增益全被吃掉，等于没放大。
  function attachTtsGraph(a) {
    if (ttsSrcNode || ttsGain) return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      ttsCtx = new AC();
      ttsSrcNode = ttsCtx.createMediaElementSource(a);
      ttsGain = ttsCtx.createGain();
      ttsGain.gain.value = ttsVol;
      const shaper = ttsCtx.createWaveShaper();
      // T=0.88：以下线性（现有音频峰值约 0.83，100% 完全不变）；以上平滑压到 U=0.92，
      // 留出 2x 过采样滤波器约 5% 的过冲余量，峰值不会超过 0dBFS。
      const n = 4096, T = 0.88, U = 0.92;
      const curve = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const x = (i / (n - 1)) * 2 - 1;
        const ax = Math.abs(x);
        const y = ax <= T ? ax : T + (U - T) * Math.tanh((ax - T) / (U - T));
        curve[i] = x < 0 ? -y : y;
      }
      shaper.curve = curve;
      shaper.oversample = '4x';
      ttsSrcNode.connect(ttsGain);
      ttsGain.connect(shaper);
      shaper.connect(ttsCtx.destination);
    } catch {
      ttsCtx = null; ttsGain = null; ttsSrcNode = null;
    }
  }
  function applyTtsVol(v) {
    v = Number(v);
    if (!Number.isFinite(v)) v = 1;
    ttsVol = Math.min(2.5, Math.max(0, v));
    write('companion.ttsVol2', ttsVol);
    if (ttsGain) {
      try { ttsGain.gain.value = ttsVol; } catch {}
    } else if (ttsAudio) {
      // Web Audio 不可用时退回 <audio>.volume（只能降，不能放大）
      try { ttsAudio.volume = Math.min(1, ttsVol); } catch {}
    }
  }
  function resumeTtsCtx() {
    try { if (ttsCtx && ttsCtx.state === 'suspended') ttsCtx.resume().catch(() => {}); } catch {}
  }
  // 单例 audio：解锁一次，之后换 src 复用（新 Audio 每次都会被拦）
  function getAudio() {
    if (!ttsAudio) {
      ttsAudio = document.createElement('audio');
      ttsAudio.preload = 'auto';
      ttsAudio.addEventListener('ended', () => finishPlay());
      ttsAudio.addEventListener('error', () => {
        // 播放中途出错（多半是坏缓存/半截音频）：自动重拉一次再播，别静默吞掉。
        // blob:/fresh 也可能坏，不因它是“新的”就跳过重试；forceFreshThen 内部有 10 秒去重防死循环。
        const el = playingEl;
        const txt = el && el.dataset ? el.dataset.ttsText : '';
        if (txt) forceFreshThen(txt, ttsAudio, el);
        else finishPlay();
      });
      attachTtsGraph(ttsAudio);
    }
    return ttsAudio;
  }
  function finishPlay() {
    if (playingEl) playingEl.classList.remove('playing');
    playingEl = null;
    avatarState('idle');
    const cb = playEndCb;
    playEndCb = null;
    if (cb) cb();
  }
  // 在用户手势里先播一次静音，解锁自动播放
  function unlockAudio() {
    try {
      const a = getAudio();
      resumeTtsCtx();
      if (!a.paused) return;
      a.muted = true;
      a.src = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';
      const p = a.play();
      const done = () => { try { a.pause(); } catch {} a.muted = false; };
      if (p && p.then) p.then(done).catch(() => { a.muted = false; });
      else done();
    } catch {}
  }
  document.addEventListener('pointerdown', unlockAudio, { once: true });
  document.addEventListener('keydown', unlockAudio, { once: true });
  document.addEventListener('touchstart', unlockAudio, { once: true });

  function stopAllTts() {
    try { getAudio().pause(); } catch {}
    ttsQueue = [];
    // 必须归零。以前只清队列和回调，不重置这个标志：一旦 playEndCb 被清掉，
    // 接力链就断在 step 外面，ttsQueueActive 永远停在 true，
    // 之后 enqueueTts 看到 true 不再启动泵——自动连读整个失效，只能刷新页面。
    ttsQueueActive = false;
    if (playingEl) playingEl.classList.remove('playing');
    playingEl = null;
    playEndCb = null;
    avatarState('idle');
  }
  function playOne(text, bubbleEl, onEnd) {
    console.log('[tts] 播放:', JSON.stringify(text).slice(0, 60));
    const a = getAudio();
    try { a.pause(); } catch {}
    if (playingEl) playingEl.classList.remove('playing');
    playingEl = bubbleEl || null;
    if (playingEl) playingEl.classList.add('playing');
    playEndCb = onEnd || null;
    avatarState('speaking');
    a.muted = false;
    resumeTtsCtx();
    const key = String(text || '').trim();
    const ready = ttsPrefetch.get(key);
    if (typeof ready === 'string') {
      // 空字符串 = 已知这版是坏的，别用；走网络 fresh 重取
      if (!ready) { forceFreshThen(key, a, bubbleEl); return }
      // 预取好了：本地 blob，零网络等待
      a.src = ready;
      a.play().catch(() => { finishPlay(); });
      return;
    }
    // 还没预取完，先等它（此时通常只差一点点）
    if (ttsPrefetch.has(key)) {
      waitPrefetch(key, (blobUrl) => {
        if (playingEl !== (bubbleEl || null)) return; // 期间被停掉了
        if (blobUrl) {
          a.src = blobUrl;
          a.play().catch(() => { finishPlay(); });
        } else {
          // 预取超时或失败后切到播放器的直连请求。若原预取仍在途，先取消它，
          // 防止同一句音频被并行下载两次，并让后续预取尽快继续。
          cancelTtsPrefetch(key);
          a.src = BASE + '/tts?text=' + encodeURIComponent(key);
          a.play().catch(() => { finishPlay(); });
        }
      });
      return;
    }
    a.src = BASE + '/tts?text=' + encodeURIComponent(key);
    a.play().catch(() => { finishPlay(); });
  }
  // 等某句的预取结果（最多等 8 秒，超时就用普通请求）
  function waitPrefetch(key, cb) {
    const t0 = Date.now();
    const tick = () => {
      const v = ttsPrefetch.get(key);
      if (typeof v === 'string' && v) return cb(v);      // 有可用的 blob
      if (typeof v === 'string' && !v) return cb(null);  // 已知坏标记：走普通请求
      if (!ttsPrefetch.has(key)) return cb(null);
      if (Date.now() - t0 > 12000) return cb(null);
      setTimeout(tick, 60);
    };
    tick();
  }
  // 强制重新下载某一句语音：绕过浏览器缓存 + 让后端重新生成，校验能解码后再用。
  // 成功返回可播放的 blob URL；失败返回 ''。
  async function redownloadTts(key, opts = {}) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 45000);
    try {
      // 显式用相对路径 + 当前 origin，避免页面 URL 里若带 user:pass@ 时 fetch 抛
      // “Request cannot be constructed from a URL that includes credentials”。
      const safeBase = location.origin + BASE;
      const r = await fetch(safeBase + '/tts?text=' + encodeURIComponent(key) + '&fresh=1&_=' + Date.now(), {
        cache: 'no-store', credentials: 'same-origin', signal: ctl.signal,
      });
      if (!r.ok) throw new Error('http ' + r.status);
      const blob = await r.blob();
      if (!blob || blob.size < 500) throw new Error('empty');
      const url = URL.createObjectURL(blob);
      // 注意：不在这里用 canDecode 否决。某些浏览器/无头环境解不了 mp3 会误判为坏，
      // 把“刚下好的好文件”也丢掉。下载本身成功（完整 blob）就先接受，真播不出来由播放器
      // 的 error 事件兜底（有 10 秒去重防死循环）。
      // 替换预取缓存里的旧值（坏的/旧的）
      const prev = ttsPrefetch.get(key);
      if (typeof prev === 'string' && prev) { try { URL.revokeObjectURL(prev) } catch {} }
      ttsPrefetch.set(key, url);
      return url;
    } catch (e) {
      if (opts.markBad) ttsPrefetch.set(key, ''); // 标记这一版坏，别再自动用
      try { console.warn('[tts] 重下失败', String(key).slice(0, 20), String((e && e.message) || e)) } catch {}
      return '';
    } finally {
      clearTimeout(timer);
    }
  }

  // 播放时发现是坏的就自动重拉一次再播（用户不用点）。
  let lastAutoFresh = { key: '', at: 0 };
  function forceFreshThen(key, audio, bubbleEl) {
    const now = Date.now();
    if (lastAutoFresh.key === key && now - lastAutoFresh.at < 10000) { markBubbleBad(bubbleEl); finishPlay(); return }
    lastAutoFresh = { key, at: now };
    redownloadTts(key, { markBad: false }).then((url) => {
      if (!url) { markBubbleBad(bubbleEl); finishPlay(); return }
      if (bubbleEl && playingEl !== bubbleEl) return
      audio.src = url;
      audio.play().catch(() => { markBubbleBad(bubbleEl); finishPlay(); });
    });
  }

  function markBubbleBad(bubbleEl) {
    if (!bubbleEl) return
    bubbleEl.classList.add('tts-bad')
    bubbleEl.title = '这句没读出来，点右边的 ↻ 重下'
  }

  // 点 ↻：转起来 → 强制重下 → 从这句开始重读，然后接着往下读。
  // 跟点击气泡走同一套 playFrom，不再自己维护队列状态。
  async function retryBubbleTts(text, bubbleEl, btn) {
    const key = String(text || '').trim()
    if (!key) return
    if (btn.classList.contains('spinning')) return
    btn.classList.add('spinning')
    bubbleEl.classList.remove('tts-bad')
    try {
      const url = await redownloadTts(key, { markBad: false })
      if (!url) { markBubbleBad(bubbleEl); return }
      // redownloadTts 已把新 URL 写进 ttsPrefetch，playOne 会直接命中
      playFrom(bubbleEl)
    } finally {
      btn.classList.remove('spinning')
    }
  }

  // 从某个气泡开始，往后收集所有「她的话」，组成连读队列。
  // 点任意一句 = 从这句开始往下读；重下载也走这条路，逻辑统一。
  function collectFrom(bubbleEl) {
    const out = [];
    const all = list.querySelectorAll('.bubble.tts');
    let started = false;
    for (const el of all) {
      if (el === bubbleEl) started = true;
      if (!started) continue;
      const t = String(el.dataset.ttsText || '').trim();
      if (t) out.push({ text: t, bubbleEl: el });
    }
    return out;
  }

  // 从这句开始连读下去。先停掉当前播放，再起一个新队列。
  function playFrom(bubbleEl) {
    const items = collectFrom(bubbleEl);
    if (!items.length) return;
    stopAllTts();
    ttsQueue = items;
    pumpTtsQueue();
  }

  function toggleBubble(text, bubbleEl) {
    // 再点一下正在读的那句 = 停；点别的句子 = 从那句开始往下读
    if (playingEl === bubbleEl && ttsAudio && !ttsAudio.paused) {
      stopAllTts();
    } else {
      playFrom(bubbleEl);
    }
  }
  function enqueueTts(text, bubbleEl) {
    if (!autoPlay) return;
    console.log('[tts] 入队:', JSON.stringify(text).slice(0, 60));
    ttsQueue.push({ text, bubbleEl });
    if (!ttsQueueActive) pumpTtsQueue();
  }
  function pumpTtsQueue() {
    ttsQueueActive = true;
    const step = () => {
      if (!ttsQueue.length) { ttsQueueActive = false; return; }
      const item = ttsQueue.shift();
      playOne(item.text, item.bubbleEl, step);
    };
    step();
  }

  function makeBubble(role, text, imgs, meta, ts) {
    // 「她想去看看」的探索提议卡：作为历史的一部分渲染，刷新/重载/跨设备都能还原。
    // 以前这张卡只是 appendChild 到 DOM、不进 S.history，任何一次 renderAll 都会把它抹掉，
    // 手机上重新加载更频繁，所以经常「看不到探索卡请求」。
    if (meta && meta.exploreProposal) {
      return buildExploreProposal({ role, content: text, ts, meta })
    }
    // 「帮忙打开网页、贴正文给我」的请求卡
    if (meta && meta.pageRequest) {
      return buildPageRequestCard({ role, content: text, ts, meta })
    }
    const row = document.createElement('div');
    row.className = 'row' + (role === 'user' ? ' mine' : '') + (role === 'err' ? ' err' : '');
    if (ts) row.dataset.ts = String(ts);
    const b = document.createElement('div');
    b.className = 'bubble';
    // 引用入口：电脑悬停显示，手机长按触发。
    // 删除模式下不挂引用按钮，否则它会压在勾选框上。
    let qbtn = null;
    if (role !== 'err' && text && !DEL.on) {
      qbtn = document.createElement('button');
      qbtn.type = 'button';
      qbtn.className = 'bubble-quote-btn';
      qbtn.textContent = '❝';
      qbtn.title = '引用这句';
      qbtn.addEventListener('click', (e) => {
        e.stopPropagation();
        startQuote(text, ts || '');
      });
      // 手机长按
      let longTimer = null;
      b.addEventListener('touchstart', () => {
        longTimer = setTimeout(() => { startQuote(text, ts || ''); }, 450);
      });
      b.addEventListener('touchend', () => clearTimeout(longTimer));
      b.addEventListener('touchmove', () => clearTimeout(longTimer));
      // 手机上把重下按钮一起亮出来（和引用按钮同一时机），方便点 ↻
      b.addEventListener('touchstart', () => {
        const re = b.querySelector('.bubble-retry-btn');
        if (re) re.classList.add('show');
      }, { passive: true });
      b.addEventListener('touchend', () => {
        setTimeout(() => {
          const re = b.querySelector('.bubble-retry-btn');
          if (re && !re.classList.contains('spinning')) re.classList.remove('show');
        }, 2500);
      }, { passive: true });
    }
    // 引用块：像微信一样显示被引用的原文
    if (meta && typeof meta.quote === 'string' && meta.quote) {
      const q = document.createElement('div');
      q.className = 'bubble-quote';
      q.textContent = meta.quote;
      q.title = '点击定位到原文';
      q.addEventListener('click', (e) => {
        e.stopPropagation();
        locateQuotedMessage(meta.quoteTs);
      });
      b.appendChild(q);
    }
    const list0 = Array.isArray(imgs) ? imgs : (imgs ? [imgs] : []);
    if (list0.length) {
      b.classList.add('img-bubble');
      for (const im of list0) {
        const wrap = document.createElement('div');
        wrap.className = 'chat-img-wrap';
        const el = document.createElement('img');
        el.className = 'chat-img';
        el.loading = 'lazy';
        el.decoding = 'async';
        el.src = String(im).startsWith('data:') ? String(im) : BASE + '/img/' + im;
        el.addEventListener('load', keepBottom);
        el.addEventListener('error', keepBottom);
        wrap.appendChild(el);
        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.className = 'chat-img-save';
        saveBtn.textContent = '📷';
        saveBtn.title = '收藏到相册';
        saveBtn.addEventListener('click', () => saveToAlbum(im));
        wrap.appendChild(saveBtn);
        b.appendChild(wrap);
      }
      if (text) {
        const t = document.createElement('div');
        t.textContent = text;
        b.appendChild(t);
      }
    } else {
      if (text) {
        // 贴过来的大段正文：气泡上先显示前几行，可展开，不然几千字会把聊天撑爆
        if (meta && meta.pasted && text.length > 320) {
          const preview = text.slice(0, 240).replace(/\s+$/, '')
          const t = document.createElement('div');
          t.className = 'bubble-text';
          t.textContent = preview + '…';
          const more = document.createElement('button');
          more.type = 'button';
          more.className = 'paste-expand';
          more.textContent = '展开全文（' + text.length + ' 字）';
          let expanded = false;
          more.addEventListener('click', (e) => {
            e.stopPropagation();
            expanded = !expanded;
            t.textContent = expanded ? text : preview + '…';
            more.textContent = expanded ? '收起' : '展开全文（' + text.length + ' 字）';
          });
          b.appendChild(t);
          b.appendChild(more);
        } else {
          const t = document.createElement('div');
          t.className = 'bubble-text';
          t.textContent = text;
          b.appendChild(t);
        }
      }
    }
    // 删除模式下不挂朗读，避免点一下既勾选又朗读
    if (role === 'assistant' && !DEL.on) {
      b.classList.add('tts');
      b.title = '点击从这里朗读 / 再点停止';
      b.dataset.ttsText = String(text || '');
      b.addEventListener('click', () => toggleBubble(text, b));
      // 重下这句语音：放在引用按钮右边，显示时机与引用按钮一致（悬停/长按），
      // 只在「她的话」上有。点击后转圈直到下载完成。
      const re = document.createElement('button');
      re.type = 'button';
      re.className = 'bubble-retry-btn';
      re.title = '重新下载这句语音';
      re.textContent = '↻';
      re.addEventListener('click', (e) => {
        e.stopPropagation();
        retryBubbleTts(text, b, re);
      });
      b.appendChild(re);
    }
    row.appendChild(b);
    // 引用按钮放在气泡内部，靠气泡定位，避免被 flex 推到窗口边缘
    if (qbtn) b.appendChild(qbtn);

    // 删除模式：消息前面出现勾选框，点整行也能勾
    if (DEL.on && role !== 'err' && ts) {
      const cb = document.createElement('button')
      cb.type = 'button'
      cb.className = 'pick-box' + (DEL.picked.has(String(ts)) ? ' checked' : '')
      cb.title = '选中这条'
      cb.addEventListener('click', (e) => { e.stopPropagation(); togglePick(ts) })
      row.insertBefore(cb, row.firstChild)
      if (DEL.picked.has(String(ts))) row.classList.add('picked')
      row.addEventListener('click', (e) => {
        if (e.target.closest('.pick-box')) return
        togglePick(ts)
      })
    }
    return row;
  }
  function addBubble(role, text, img, meta, ts) {
    hideTyping();
    const row = makeBubble(role, text, img, meta, ts);
    list.appendChild(row);
    scrollBottom();
    if (role === 'user') avatarState('listening');
    if (role === 'assistant') avatarState('reply');
    return row.querySelector('.bubble');
  }
  function addDivider(text) {
    const d = document.createElement('div');
    d.className = 'divider';
    d.textContent = text;
    list.appendChild(d);
  }
  // 她提议出门探索时，在聊天流里放一张可确认的卡片。
  // 只有点了「出门」才真的让她走，避免她擅自跑掉。
  // 关键：这张卡要进 S.history（带 exploreProposal 标记），否则任何一次 renderAll
  // 都会把它抹掉——手机重新加载更频繁，所以以前手机上经常看不到这张卡。
  function queueExploreCard(topic) {
    const ts = Date.now()
    const msg = {
      role: 'assistant',
      content: '（她想去探索：' + topic + '）',
      ts,
      meta: { exploreProposal: { topic, state: 'pending', at: ts } },
    }
    S.history.push(msg)
    const row = buildExploreProposal(msg)
    if (row) { list.appendChild(row); scrollBottom() }
    scheduleSave(200)
    updateUsage()
  }

  // 按消息状态画一张探索提议卡。msg.meta.exploreProposal = { topic, state, at }
  // state: pending（待确认）| launched（已出门）| dismissed（先不去了）
  function buildExploreProposal(msg) {
    const info = (msg && msg.meta && msg.meta.exploreProposal) || {}
    const topic = info.topic || ''
    const ts = msg && msg.ts
    const row = document.createElement('div')
    row.className = 'row explore-proposal-row'
    if (ts) row.dataset.ts = String(ts)
    const card = document.createElement('div')
    card.className = 'explore-proposal'
    const label = document.createElement('div')
    label.className = 'explore-proposal-label'
    const q = document.createElement('div')
    q.className = 'explore-proposal-topic'
    q.textContent = topic
    const actions = document.createElement('div')
    actions.className = 'explore-proposal-actions'

    const setState = (next) => {
      info.state = next
      const i = S.history.findIndex((m) => String(m && m.ts) === String(ts))
      if (i >= 0) {
        S.history[i].meta = S.history[i].meta || {}
        S.history[i].meta.exploreProposal = info
      }
      scheduleSave(150)
    }

    const render = () => {
      const state = info.state || 'pending'
      actions.innerHTML = ''
      card.classList.remove('dismissed', 'launched')
      if (state === 'pending') {
        label.textContent = '她想去看看'
        const go = document.createElement('button')
        go.type = 'button'; go.className = 'explore-proposal-go'; go.textContent = '让她出门'
        const skip = document.createElement('button')
        skip.type = 'button'; skip.className = 'explore-proposal-skip'; skip.textContent = '先不用'
        go.addEventListener('click', () => {
          setState('launched')
          // 直接开一趟探索：切到探索页签，把主题填进输入框并出发
          S.queue.push('（我出门去看看：' + topic + '）')
          try { runExploreFromChat(topic) } catch {}
          render()
        })
        skip.addEventListener('click', () => { setState('dismissed'); render() })
        actions.appendChild(go)
        actions.appendChild(skip)
      } else if (state === 'launched') {
        label.textContent = '出门去了…'
        card.classList.add('launched')
      } else {
        label.textContent = '（先不去了）'
        card.classList.add('dismissed')
      }
    }
    render()

    card.appendChild(label)
    card.appendChild(q)
    card.appendChild(actions)
    row.appendChild(card)
    return row
  }
  // 她打不开某个网页、想请你帮她打开并贴正文时，在聊天里放一张卡。
  // 点「贴过来了」把正文发到后端存成可翻文档，然后带着这段正文继续一轮对话。
  // 卡片进 S.history（meta.pageRequest），刷新/换设备都能还原。
  function queuePageRequest(url, note) {
    const ts = Date.now()
    const msg = {
      role: 'assistant',
      content: '（想请你帮我打开：' + (url || '') + (note ? ' ' + note : '') + '）',
      ts,
      meta: { pageRequest: { url: url || '', note: note || '', state: 'pending', at: ts } },
    }
    S.history.push(msg)
    const row = buildPageRequestCard(msg)
    if (row) { list.appendChild(row); scrollBottom() }
    scheduleSave(200)
    updateUsage()
  }

  // 按状态画「帮忙打开网页」卡。info = { url, note, state }，state: pending|done|dismissed
  function buildPageRequestCard(msg) {
    const info = (msg && msg.meta && msg.meta.pageRequest) || {}
    const url = info.url || ''
    const note = info.note || ''
    const ts = msg && msg.ts
    const row = document.createElement('div')
    row.className = 'row page-request-row'
    if (ts) row.dataset.ts = String(ts)
    const card = document.createElement('div')
    card.className = 'page-request'
    const label = document.createElement('div')
    label.className = 'page-request-label'
    const urlEl = document.createElement('div')
    urlEl.className = 'page-request-url'
    const noteEl = document.createElement('div')
    noteEl.className = 'page-request-note'
    noteEl.textContent = note
    const body = document.createElement('div')

    const setState = (next) => {
      info.state = next
      const i = S.history.findIndex((m) => String(m && m.ts) === String(ts))
      if (i >= 0) {
        S.history[i].meta = S.history[i].meta || {}
        S.history[i].meta.pageRequest = info
      }
      scheduleSave(150)
    }

    const render = () => {
      const state = info.state || 'pending'
      body.innerHTML = ''
      card.classList.remove('done', 'dismissed')
      if (state === 'pending') {
        label.textContent = '打不开的地方，可以让我帮你打开'
        if (url) {
          const a = document.createElement('a')
          a.href = url
          a.target = '_blank'
          a.rel = 'noopener noreferrer'
          a.className = 'page-request-link'
          a.textContent = url
          urlEl.innerHTML = ''
          urlEl.appendChild(a)
        } else {
          urlEl.textContent = '（没给具体网址）'
        }
        urlEl.hidden = false
        const ta = document.createElement('textarea')
        ta.className = 'page-request-text'
        ta.placeholder = '把那页正文贴到这里（两三段就够），我就接着读'
        const actions = document.createElement('div')
        actions.className = 'page-request-actions'
        const sendBtn = document.createElement('button')
        sendBtn.type = 'button'
        sendBtn.className = 'page-request-send'
        sendBtn.textContent = '贴过来了'
        const skipBtn = document.createElement('button')
        skipBtn.type = 'button'
        skipBtn.className = 'page-request-skip'
        skipBtn.textContent = '先不用'
        sendBtn.addEventListener('click', () => {
          const text = String(ta.value || '').trim()
          if (!text) { ta.focus(); return }
          submitPagePaste(url, note, text, ts)
        })
        skipBtn.addEventListener('click', () => {
          fetch(BASE + '/page-request', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url, note }),
          }).catch(() => {})
          setState('dismissed')
          render()
        })
        actions.appendChild(sendBtn)
        actions.appendChild(skipBtn)
        body.appendChild(ta)
        body.appendChild(actions)
      } else if (state === 'done') {
        label.textContent = '已经贴过来啦，接着读'
        urlEl.hidden = true
        card.classList.add('done')
      } else {
        label.textContent = '（先没帮你看）'
        urlEl.hidden = true
        card.classList.add('dismissed')
      }
    }
    render()

    card.appendChild(label)
    card.appendChild(urlEl)
    card.appendChild(noteEl)
    card.appendChild(body)
    row.appendChild(card)
    return row
  }

  // 把贴来的正文发给后端存成文档，然后把「读这段」作为一条用户消息发出去，
  // 让她真的接着读（和探索里贴正文同一套体验）。
  async function submitPagePaste(url, note, text, ts) {
    let docId = ''
    try {
      const r = await fetch(BASE + '/page-request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url, note, text }),
      })
      const d = await r.json()
      docId = (d && d.docId) || ''
    } catch {}
    // 更新卡片状态
    const i = S.history.findIndex((m) => String(m && m.ts) === String(ts))
    if (i >= 0) {
      const info = (S.history[i].meta && S.history[i].meta.pageRequest) || {}
      info.state = 'done'
      S.history[i].meta = S.history[i].meta || {}
      S.history[i].meta.pageRequest = info
      scheduleSave(200)
      const old = list.querySelector('.page-request-row[data-ts="' + ts + '"]')
      if (old) { const nr = buildPageRequestCard(S.history[i]); old.replaceWith(nr) }
    }
    // 关键改动：正文只进文档库，聊天里只留一条轻量引用（不进历史、不占上下文）。
    // 她需要细节时，由服务端按需注入「摘要 + 相关片段」。
    const docName = (url ? (() => { try { const u = new URL(url); return decodeURIComponent((u.pathname.split('/').filter(Boolean).pop() || u.hostname)) } catch { return url } })() : '') || note || '贴来的正文'
    // 如果输入框里还有话，作为附言一起发；否则只发引用
    const extra = input.value.trim()
    input.value = ''
    autosize()
    const bubbleText = (extra ? extra + '\n' : '') + '（文件《' + docName + '》，约 ' + text.length + ' 字）'
    const userTs = Date.now()
    S.history.push({ role: 'user', content: bubbleText, ts: userTs, meta: { docRef: { docId: docId || '', name: docName, chars: text.length } } })
    const rowEl = makeBubble('user', bubbleText, undefined, { docRef: { docId: docId || '', name: docName, chars: text.length } }, userTs)
    if (rowEl) { list.appendChild(rowEl); scrollBottom() }
    if (!S.title) S.title = titleOf(S.history)
    scheduleSave(300)
    updateUsage()
    T.round = { userTs, startIndex: S.history.length, rejected: [], current: '', active: true, attempt: 0, busy: false, text: bubbleText, images: [] }
    saveRound()
    renderRegenBtns()
    runTurn(bubbleText, false, [])
  }

  // 从聊天卡片发起探索：切到探索页签，让用户能看到进度，再开始
  // ---------- 书架 / 书桌 ----------
  const SH = { books: [], active: null, book: null, unit: null }

  async function shelfApi(action, extra = {}) {
    const r = await fetch(BASE + '/shelf', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ...extra }),
    })
    return r.json()
  }

  function shelfStatus(t) { const el = $('shelf-status'); if (el) el.textContent = t || '' }

  async function loadShelf() {
    try {
      const r = await fetch(BASE + '/shelf/list', { cache: 'no-store' }).catch(() => null)
      // 列表走 GET，这里用 POST 的 list 兜底
      const d = r && r.ok ? await r.json() : await shelfApi('list').catch(() => ({}))
      SH.books = (d && d.books) || []
    } catch { SH.books = [] }
    renderShelf()
  }

  function renderShelf() {
    const list = $('shelf-list')
    if (!list) return
    list.innerHTML = ''
    if (!SH.books.length) {
      const p = document.createElement('p')
      p.className = 'shelf-empty'
      p.textContent = '书架是空的。点右上角 ＋ 放一本书上来。'
      list.appendChild(p)
      $('shelf-desk').hidden = true
      return
    }
    SH.books.forEach((b) => {
      const card = document.createElement('div')
      card.className = 'shelf-book'
      const name = document.createElement('div')
      name.className = 'shelf-book-name'
      name.textContent = '📚 ' + b.name
      const meta = document.createElement('div')
      meta.className = 'shelf-book-meta'
      const pct = b.units ? Math.round(100 * Math.min(b.cursor, b.units) / b.units) : 0
      meta.textContent = `${b.units} 段 · 读到 ${Math.min(b.cursor + (b.finished ? 0 : 1), b.units)}/${b.units} · 笔记 ${b.notes}` + (b.finished ? ' · 已读完' : ` · ${pct}%`)
      const actions = document.createElement('div')
      actions.className = 'shelf-book-actions'
      const open = document.createElement('button')
      open.className = 'shelf-go'
      open.textContent = '放上书桌'
      open.addEventListener('click', () => openBook(b.id))
      const del = document.createElement('button')
      del.className = 'shelf-ghost'
      del.textContent = '移出'
      del.addEventListener('click', async () => {
        if (!confirm('把《' + b.name + '》移出书架？进度和笔记会一起没了。')) return
        await shelfApi('remove', { id: b.id })
        loadShelf()
      })
      actions.appendChild(open)
      actions.appendChild(del)
      card.appendChild(name)
      card.appendChild(meta)
      card.appendChild(actions)
      list.appendChild(card)
    })
  }

  async function addShelfFile(file) {
    if (!file) return
    shelfStatus('解析文件…')
    try {
      const buf = await file.arrayBuffer()
      const bytes = new Uint8Array(buf)
      let bin = ''
      const CH = 0x8000
      for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH))
      const doc = await (await fetch(BASE + '/doc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: file.name, fileBase64: btoa(bin), mime: file.type || '' }),
      })).json()
      if (!doc || !doc.docId) { shelfStatus(doc && doc.error ? doc.error : '文件打不开'); return }
      const r = await shelfApi('add', { docId: doc.docId })
      shelfStatus(r.ok ? '已经放上书架了' : (r.error || '放不上去'))
      await loadShelf()
    } catch (e) {
      shelfStatus('处理失败')
    }
  }

  async function openBook(id) {
    const r = await shelfApi('open', { id })
    if (!r.ok) { shelfStatus(r.error || '打不开'); return }
    await refreshDesk()
  }

  async function refreshDesk() {
    const r = await shelfApi('read', {})
    if (!r.ok || !r.unit || !r.book) { $('shelf-desk').hidden = true; return }
    SH.book = r.book
    SH.unit = r.unit
    if (r.cards) SH.unit.cards = r.cards
    const desk = $('shelf-desk')
    desk.hidden = false
    $('desk-title').textContent = '📖 ' + r.book.name
    const pg = deskPages(r.unit)
    const p = Math.max(pg.from, Math.min(Number($('desk-page').value) || pg.from, pg.to))
    SH.page = p
    $('desk-progress').textContent = `第 ${p}/${pg.total} 页 · 本段 ${r.unit.text.length} 字 · ${r.unit.images.length} 张图`
    const textEl = $('desk-text')
    const chars = pageChunk(r.unit.text, pg, p)
    textEl.textContent = chars.text || '（这一页是图）'
    const imgs = $('desk-images')
    imgs.innerHTML = ''
    r.unit.images.slice(0, 6).forEach((u) => {
      const im = document.createElement('img')
      im.src = u
      im.loading = 'lazy'
      imgs.appendChild(im)
    })
    $('desk-page').max = pg.total
    $('desk-page').value = p
    $('desk-pages').textContent = `/ ${pg.total}`
    renderDeskCards(r.book)
  }

  // 真实页：优先用 Word/PDF 给的页数；没给就按字数估。
  function deskPages(unit) {
    const total = Number((SH.book && SH.book.pages) || 0)
    if (total > 0) return { from: unit.index >= 0 ? (unit.pageStart || 0) + 1 : 1, to: (unit.pageEnd || 0) + 1, total }
    return { from: 1, to: 1, total: Math.max(1, unit.total || 1) }
  }

  // 把一段正文按真实的「页组」等分成单页文字（近似，但页码与原文一致）
  function pageChunk(text, pg, page) {
    const span = Math.max(1, pg.to - pg.from + 1)
    const per = Math.ceil(String(text).length / span)
    const off = Math.max(0, (page - pg.from) * per)
    return { text: String(text).slice(off, off + per) }
  }

  function renderDeskCards(book) {
    const box = $('desk-cards')
    if (!box) return
    box.innerHTML = ''
    const cards = (SH.unit && SH.unit.cards) || []
    if (!cards.length) return
    const head = document.createElement('div')
    head.className = 'desk-cards-head'
    head.textContent = '她读过的（自动留下）'
    box.appendChild(head)
    for (const c of cards.slice().reverse()) {
      const item = document.createElement('div')
      item.className = 'desk-card'
      const t = document.createElement('div')
      t.className = 'desk-card-title'
      t.textContent = `第${c.pageStart + 1}-${c.pageEnd + 1}页 · ${c.theme || ''}`
      const b = document.createElement('div')
      b.className = 'desk-card-body'
      b.textContent = c.content || ''
      item.appendChild(t); item.appendChild(b)
      box.appendChild(item)
    }
  }

  function readCurrentWithHer() {
    if (!SH.unit) return
    // 不切页签、不塞固定话术：只把这一段放进「引用」，你可以接着打自己的想法。
    const pg = deskPages(SH.unit)
    const p = SH.page || pg.from
    const quote = `《${SH.book.name}》第 ${p} 页（书桌精读）`
    input.value = input.value || ''
    pendingQuote = { text: quote, ts: '', shelf: { bookId: SH.book.id, page: p } }
    renderQuotePreview()
    // 把书桌面板收起来，回到聊天输入位置
    const panel = $('panel'); if (panel) panel.classList.remove('open')
    if (input) input.focus()
  }

  async function deskNext() {
    if (!SH.book) return
    await shelfApi('next', { id: SH.book.id })
    await refreshDesk()
    await loadShelf()
  }

  // 翻到某页：只改展示，不推进进度；读下一段时再前进。
  function deskGoto(page) {
    if (!SH.unit) return
    const pg = deskPages(SH.unit)
    const p = Math.max(pg.from, Math.min(Number(page) || pg.from, pg.to))
    SH.page = p
    const chars = pageChunk(SH.unit.text, pg, p)
    const textEl = $('desk-text')
    if (textEl) textEl.textContent = chars.text || '（这一页是图）'
    if ($('desk-page')) $('desk-page').value = p
    if ($('desk-progress')) $('desk-progress').textContent = `第 ${p}/${pg.total} 页 · 本段 ${SH.unit.text.length} 字 · ${SH.unit.images.length} 张图`
  }

  const shelfAdd = $('shelf-add')
  if (shelfAdd) shelfAdd.addEventListener('click', () => $('shelf-file').click())
  const shelfFile = $('shelf-file')
  if (shelfFile) shelfFile.addEventListener('change', async () => {
    const f = shelfFile.files && shelfFile.files[0]
    shelfFile.value = ''
    await addShelfFile(f)
  })
  const deskClose = $('desk-close')
  if (deskClose) deskClose.addEventListener('click', async () => {
    await shelfApi('close', {})
    $('shelf-desk').hidden = true
    SH.book = null; SH.unit = null
    shelfStatus('书放回书架了')
  })
  const deskChat = $('desk-chat')
  if (deskChat) deskChat.addEventListener('click', readCurrentWithHer)
  const deskNextBtn = $('desk-next')
  if (deskNextBtn) deskNextBtn.addEventListener('click', deskNext)
  const deskPrev = $('desk-prev')
  if (deskPrev) deskPrev.addEventListener('click', () => deskGoto((SH.page || 1) - 1))
  const deskNextPage = $('desk-nextpage')
  if (deskNextPage) deskNextPage.addEventListener('click', () => deskGoto((SH.page || 1) + 1))
  const deskPageInput = $('desk-page')
  if (deskPageInput) {
    deskPageInput.addEventListener('change', () => deskGoto(deskPageInput.value))
    deskPageInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') deskGoto(deskPageInput.value) })
  }

  function runExploreFromChat(topic) {
    // 探索可能被收在「⋯」里，所以按 mode 直接切，不去找那个按钮在哪
    activateMode('explore')
    // 等页签渲染出来再开始，否则输入框/进度区还没显示
    setTimeout(() => {
      if (window.Explore && window.Explore.startFromChat) window.Explore.startFromChat(topic)
    }, 80)
  }
  function showTyping() {
    if (S.typing) return;
    const row = document.createElement('div');
    row.className = 'row typing';
    row.innerHTML = '<div class="bubble"><i></i><i></i><i></i></div>';
    list.appendChild(row);
    S.typing = row;
    // 计时：让她「还在想」这件事有可见的进展，而不是一片死寂
    S.typingAt = Date.now();
    S.typingLabel = '正在输入…';
    setStatus(S.typingLabel, true);
    avatarState('thinking');
    clearInterval(S.typingTick);
    S.typingTick = setInterval(() => {
      if (!S.typing) return;
      const sec = Math.floor((Date.now() - S.typingAt) / 1000);
      if (sec >= 4) setStatus((S.typingLabel || '正在输入…') + ' ' + sec + 's', true);
    }, 1000);
    scrollBottom();
  }
  // 只想换提示语、不想重开计时的时候用
  function setTypingLabel(text) {
    S.typingLabel = text;
    if (S.typing) setStatus(text, true);
  }
  function hideTyping() {
    clearInterval(S.typingTick);
    S.typingTick = null;
    if (S.typing) { S.typing.remove(); S.typing = null; }
    setStatus('', false);
    if (!S.queue.length) avatarState('idle');
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  function wake() { if (S.wake) { const r = S.wake; S.wake = null; r(); } }
  function waitWake() { return new Promise((r) => { S.wake = r; }); }
  function kickPump() { if (S.idx < S.queue.length) wake(); }

  function stamp() {
    const d = new Date();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`;
  }

  function renderAll(keepScroll) {
    const prevHeight = list.scrollHeight;
    const prevTop = list.scrollTop;
    list.innerHTML = '';
    if (S.hasMore) {
      const more = document.createElement('div');
      more.className = 'load-more';
      more.textContent = '加载更早的聊天';
      more.addEventListener('click', loadMore);
      list.appendChild(more);
    }
    if (S.history.length) {
      addDivider(stamp());
      for (const m of S.history) list.appendChild(makeBubble(m.role, m.content, m.imgs || m.img, m.meta, m.ts));
      if (keepScroll) { list.scrollTop = list.scrollHeight - prevHeight + prevTop; followBottom = false; }
      else scrollBottom();
    }
    updateUsage();
    // 重画后骰子按钮会丢，补回来
    try { renderRegenBtns() } catch {}
  }

  async function loadMore() {
    try {
      // 用当前已加载里最早一条的时间戳做游标，向上翻页；避免靠「条数」估算，翻到中间会错位
      const earliest = S.history.reduce((a, m) => {
        const t = Number(m && m.ts) || 0;
        return t > 0 && (a === 0 || t < a) ? t : a;
      }, 0);
      const before = earliest ? '&before=' + earliest : '';
      const r = await fetch(BASE + '/current?limit=600' + before);
      if (!r.ok) return;
      const d = await r.json();
      if (!d || !Array.isArray(d.messages)) return;
      setDropped(d.dropped)
      S.history = withoutDropped(mergeMessages(d.messages, S.history));
      S.total = d.total || S.total;
      S.hasMore = !!d.hasMore;
      renderAll(true);
    } catch {}
  }

  function updateUsage() {
    const el = $('usage');
    if (!el) return;
    const n = S.history.length;
    const t = S.total || n;
    const seen = Math.min(n, S.limit || 26);
    el.textContent = n
      ? `已加载 ${n} 条${t > n ? `（这段共 ${t} 条）` : ''} · 每轮模型看最近 ${seen} 条（上限 ${S.limit || 26}）`
      : '还没开始聊';
  }

  // ---------- 落盘 ----------
  function scheduleSave(delay = 120) {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { saveNow(); }, delay);
  }
  async function saveNow() {
    if (saveBusy) { saveAgain = true; return; }
    saveBusy = true;
    clearTimeout(saveTimer);
    try {
      if (!S.threadId) S.threadId = newId();
      if (!S.title && S.history.length) S.title = titleOf(S.history);
      // 先保存到本机。移动网络可能在远端请求悬挂时断开，不能让本地副本
      // 也等到服务器请求结束才写入，否则刷新会连手机端这份都丢掉。
      write(LS.hist, S.history.slice(-CACHE_MAX));
      write(LS.notes, S.notes);
      write(LS.notesRev, S.notesRev);
      write(LS.thread, S.threadId);

      // 先拉服务器，合并（并集），避免两个设备互相覆盖。网络抖动时限时退出，
      // 但这只是减少覆盖风险的预读步骤。失败时仍要尝试 /save，
      // 服务端会按消息时间戳追加去重，不能让一次 /current 超时吞掉整轮保存。
      let currentTimer = null;
      try {
        const currentCtl = new AbortController();
        currentTimer = setTimeout(() => currentCtl.abort(), 12000);
        const currentResp = await fetch(BASE + '/current', { signal: currentCtl.signal, cache: 'no-store' });
        if (!currentResp.ok) throw new Error('HTTP ' + currentResp.status);
        const cur = await currentResp.json();
        if (cur && Array.isArray(cur.messages) && cur.threadId === S.threadId && cur.messages.length) {
          // 重生成丢弃的版本不能被服务器合并回来
          setDropped(cur.dropped)
          const dropped = droppedKeys()
          const keep = dropped.size
            ? cur.messages.filter((m) => !dropped.has(String(m && m.ts) + '|' + String((m && m.content) || '')))
            : cur.messages
          S.history = withoutDropped(mergeMessages(keep, S.history));
          write(LS.hist, S.history.slice(-CACHE_MAX));
        }
      } catch (e) {
        // 蜂窝网络下 /current 可能失败，但仍应将本机已有的完整历史提交给 /save。
        // 这里不亮「网络断了」：保存是后台动作，慢一点不该让顶部一直显示重连。
      } finally {
        if (currentTimer !== null) clearTimeout(currentTimer);
      }

      const payload = {
        threadId: S.threadId,
        title: S.title,
        notes: S.notes,
        notesRev: S.notesRev,
        messages: S.history,
        createdAt: S.createdAt || new Date().toISOString(),
      };
      if (S.clearNotes) payload.clearNotes = true;
      // 告诉服务器哪些已被替换/删除，让它真正删掉。
      // 不能只发最近 20 条：一次删几十条或多次删除会把前面的墓碑丢掉，刷新后那些消息会复活。
      const dropped = dedupeDropped(S.dropped).slice(-2000)
      if (dropped.length) payload.dropped = dropped
      const saveCtl = new AbortController();
      const saveTimerId = setTimeout(() => saveCtl.abort(), 25000);
      let r;
      try {
        r = await fetch(BASE + '/save', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: saveCtl.signal,
        });
      } finally {
        clearTimeout(saveTimerId);
      }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      saveRetries = 0;
      S.clearNotes = false;
      // 服务端可能拒绝过期版本的 notes（旧客户端冲不回新记忆）：以服务端返回的版本/内容为准
      try {
        const d = await r.json();
        if (d && typeof d.notesRev === 'string') S.notesRev = d.notesRev;
        if (d && d.notes && JSON.stringify(normalizeNotes(d.notes)) !== JSON.stringify(S.notes)) {
          S.notes = normalizeNotes(d.notes);
          renderMem();
        }
      } catch {}
    } catch (e) {
      // 保存失败不直接显示「网络断了」：本地副本已经先写好，静默重试两次即可。
      // 真断网时聊天流或探活会触发 markOffline，不靠保存来判定。
      if (isNetworkError(e) || (e && e.name === 'AbortError')) {
        saveRetries += 1;
        if (saveRetries <= 2) setTimeout(() => { try { scheduleSave(1500); } catch {} }, 1500);
      }
    } finally {
      saveBusy = false;
      if (saveAgain) {
        saveAgain = false;
        scheduleSave(250);
      }
    }
  }

  // ---------- 逐条吐气泡 ----------
  async function typeOut(text, gen) {
    const total = Math.min(1800, 380 + text.length * 45);
    showTyping();
    if (total > 1000) {
      await sleep(total * 0.55);
      if (gen !== S.gen) return;
      hideTyping();
      await sleep(190);
      if (gen !== S.gen) return;
      showTyping();
      await sleep(total * 0.45);
    } else {
      await sleep(total);
    }
    if (gen !== S.gen) return;
    hideTyping();
  }

  async function pump(gen) {
    while (true) {
      if (gen !== S.gen) return;
      if (S.idx >= S.queue.length) {
        if (S.done) {
          hideTyping()
          // 这一轮的气泡全部吐完，停止累积
          if (T.round) { T.round.active = false; saveRound() }
          return
        }
        await waitWake();
        continue;
      }
      const text = S.queue[S.idx++];
      await typeOut(text, gen);
      if (gen !== S.gen) return;
      const bubbleEl = addBubble('assistant', text);
      enqueueTts(text, bubbleEl);
      S.history.push({ role: 'assistant', content: text, ts: Date.now() });
      // 记下「这一轮她目前说的话」，重生成时直接拿去当被否掉的版本
      // 只有本轮真的在生成时才累积（加载历史/重放时不该混进来）
      if (T.round && T.round.active) T.round.current = (T.round.current || '') + text
      scheduleSave();
      updateUsage();
      await sleep(150 + Math.random() * 220);
    }
  }

  // ---------- 附件（图片 + 文件，统一暂存，发送时才真正发出）----------
  let pendingImages = [];
  let pendingDocs = [];   // [{docId,name,chars,pages}]
  function compressImage(file) {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          const max = 1024;
          let w = img.width, h = img.height;
          if (w > max || h > max) {
            if (w > h) { h = Math.round(h * max / w); w = max; }
            else { w = Math.round(w * max / h); h = max; }
          }
          const canvas = document.createElement('canvas');
          canvas.width = w; canvas.height = h;
          canvas.getContext('2d').drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL('image/jpeg', 0.8));
        };
        img.onerror = () => resolve(String(reader.result || ''));
        img.src = String(reader.result || '');
      };
      reader.onerror = () => resolve('');
      reader.readAsDataURL(file);
    });
  }
  function renderPreviews() {
    const box = $('preview');
    if (!box) return;
    box.innerHTML = '';
    if (!pendingImages.length && !pendingDocs.length) { box.hidden = true; paintSend(); return; }
    box.hidden = false;
    pendingImages.forEach((url, i) => {
      const item = document.createElement('div');
      item.className = 'preview-item';
      const im = document.createElement('img');
      im.src = url;
      const x = document.createElement('button');
      x.className = 'preview-x';
      x.textContent = '✕';
      x.addEventListener('click', () => { pendingImages.splice(i, 1); renderPreviews(); });
      item.appendChild(im);
      item.appendChild(x);
      box.appendChild(item);
    });
    // 文件引用条：和图片一样暂存在输入框上方，发送时才真正发出去
    pendingDocs.forEach((d, i) => {
      const item = document.createElement('div');
      item.className = 'preview-item doc-chip';
      const label = document.createElement('div');
      label.className = 'doc-chip-name';
      label.textContent = '📄 ' + String(d.name || '文件').slice(0, 40);
      const sub = document.createElement('div');
      sub.className = 'doc-chip-sub';
      sub.textContent = (d.pages ? d.pages + ' 页 · ' : '') + (d.chars || 0) + ' 字';
      const x = document.createElement('button');
      x.className = 'preview-x';
      x.textContent = '✕';
      x.addEventListener('click', () => { pendingDocs.splice(i, 1); renderPreviews(); });
      item.appendChild(label);
      item.appendChild(sub);
      item.appendChild(x);
      box.appendChild(item);
    });
    // 附件变了，「空框」的判定也跟着变：贴了图就不该再停在「继续」上
    paintSend();
  }
  // 统一添加：图片走压缩预览，其他走文档解析，都先暂存
  async function addAttachments(files) {
    const list = Array.from(files || []).slice(0, 10);
    for (const f of list) {
      if (!f) continue;
      if (f.type && f.type.startsWith('image/')) {
        const d = await compressImage(f);
        if (d) pendingImages.push(d);
      } else {
        const d = await uploadDocToStore(f);
        if (d) pendingDocs.push(d);
      }
    }
    renderPreviews();
  }

  // 上传 → 后端统一解析（docx/doc/pdf/mht/txt...）→ 存文档库，返回引用信息
  async function uploadDocToStore(file) {
    if (!file) return null;
    if (file.size > 40 * 1024 * 1024) { setStatus('文件太大（上限 40MB）', false); return null; }
    setStatus('读取文件…', false);
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin = '';
      const CH = 0x8000;
      for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
      const b64 = btoa(bin);
      const r = await fetch(BASE + '/doc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: file.name, fileBase64: b64, mime: file.type || '' }),
      });
      const d = await r.json();
      setStatus('', false);
      if (!r.ok) { setStatus((d && d.error) || '文件没读进来', false); return null; }
      return { docId: d.docId, name: d.name || file.name, chars: d.chars || 0, pages: d.pages || 1 };
    } catch (e) {
      setStatus('文件上传失败', false);
      return null;
    }
  }
  const attachBtn = $('attach');
  if (attachBtn) attachBtn.addEventListener('click', () => $('attach-file').click());
  const attachFile = $('attach-file');
  if (attachFile) attachFile.addEventListener('change', async () => {
    await addAttachments(attachFile.files);
    attachFile.value = '';
  });


  // 粘贴图片（电脑上 Ctrl+V）
  document.addEventListener('paste', (e) => {
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    const files = [];
    for (const it of items) {
      if (it.type && it.type.startsWith('image/')) {
        const f = it.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length) { e.preventDefault(); addAttachments(files); }
  });

  // 拖拽图片到页面任意位置
  ['dragenter', 'dragover'].forEach((t) => {
    document.body.addEventListener(t, (e) => e.preventDefault());
  });
  document.body.addEventListener('drop', async (e) => {
    e.preventDefault();
    if (e.dataTransfer && e.dataTransfer.files) await addAttachments(e.dataTransfer.files);
  });

  // ---------- 发送 ----------
  // 空框点发送 = 发「继续」。可「继续」太容易被误触了：睡前在被窝里碰一下，
  // 她就自顾自说下去，像在替你做决定。所以改成两段确认——
  //   第一次点：只是上膛，按钮变成橙色的「继续」，不发任何东西
  //   3 秒内再点一次：才真的发出去
  //   超时 / 打了字 / 贴了图 / 引了句子：立刻退回「发送」
  // 判定「空框」的条件必须和 sendInner 里补「继续」的条件完全一致，
  // 否则会出现按钮写着「发送」、实际却发「继续」的错位。
  const CONTINUE_ARM_MS = 3000;
  // 手机上拇指蹭一下屏幕，可能产生两次 click（间隔几十毫秒）。那不是「再点一下」，
  // 是同一个动作的余震。所以第二次点击必须和第一次隔开一点点，太快的当没发生。
  const CONTINUE_MIN_GAP = 220;
  let armed = false;
  let armedAt = 0;
  let armedTimer = 0;

  function isEmptyCompose() {
    return !input.value.trim() && !pendingImages.length && !pendingDocs.length && !pendingQuote;
  }

  function paintSend() {
    const empty = isEmptyCompose();
    sendBtn.textContent = armed ? '继续' : '发送';
    sendBtn.classList.toggle('armed', armed);
    sendBtn.title = armed
      ? '再点一下才发「继续」'
      : (empty ? '空着点一下 = 继续' : '');
  }

  function disarm() {
    if (armedTimer) { clearTimeout(armedTimer); armedTimer = 0 }
    armed = false;
    paintSend();
  }

  function arm() {
    armed = true;
    armedAt = Date.now();
    paintSend();
    // 摸黑躺着的时候看不见橙色，给一下很轻的震动：「碰到了，但还没发」
    if (navigator.vibrate) { try { navigator.vibrate(12) } catch {} }
    if (armedTimer) clearTimeout(armedTimer);
    armedTimer = setTimeout(() => {
      armedTimer = 0;
      armed = false;
      paintSend();
    }, CONTINUE_ARM_MS);
  }

  async function send() {
    if (isEmptyCompose()) {
      // 空框第一次点只是上膛。这一步不发请求，也不写记录——
      // 她那边完全不知道你碰过按钮。
      if (!armed) { arm(); return }
      // 连击余震：当作这一次点击不存在，按钮继续停在橙色等真正的第二下
      if (Date.now() - armedAt < CONTINUE_MIN_GAP) return
      disarm();
    } else if (armed) {
      disarm();
    }
    const originalText = input.value
    try {
      await sendInner()
    } catch (e) {
      // 任何异常都不能让用户打的字消失：把原文放回输入框并提示
      if (!input.value) { input.value = originalText; autosize() }
      setStatus('发送出错：' + ((e && e.message) || e), false)
    } finally {
      // 发完输入框被清空，按钮要回到「发送」而不是停在橙色
      disarm()
    }
  }

  async function sendInner() {
    let text = input.value.trim();
    const images = pendingImages.slice();
    const docs = pendingDocs.slice();
    const quoteText = pendingQuote ? pendingQuote.text : '';
    const quoteTs = pendingQuote ? pendingQuote.ts : '';
    const quoteShelf = pendingQuote && pendingQuote.shelf ? pendingQuote.shelf : null;
    // 空框直接发送/回车 = 发「继续」（实际发出去的话是「嗯，你接着说」；带图片/文件/引用时不受影响）
    if (!text && !images.length && !docs.length && !quoteText) text = '嗯，你接着说';

    // 【已断开】聊天框粘贴大文本自动转文档：用户反馈不好用，暂时关闭，不再判定纯文本。
    // 代码原样保留，日后要恢复把 BIG_TEXT_AS_DOC_ENABLED 改回 true 即可。
    // （注意：通过「附件」上传文件走的是另一条路，不受这里影响。）
    const BIG_TEXT_AS_DOC_ENABLED = false
    const BIG_TEXT_LIMIT = Number(localStorage.getItem('companion.bigTextLimit') || 1000)
    if (BIG_TEXT_AS_DOC_ENABLED && text.length >= BIG_TEXT_LIMIT && !images.length && !docs.length) {
      const asDoc = confirm('这段有 ' + text.length + ' 字，比较长。\n\n要把她当“文档”读吗？\n· 确定：存成文档，聊天里只留引用（不占聊天记录）\n· 取消：照常发进聊天记录')
      if (asDoc) {
        setStatus('存文档…', false)
        try {
          const r = await fetch(BASE + '/doc', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: '一大段文字 ' + new Date().toLocaleString('zh-CN'), text, kind: 'text' }),
          })
          const d = await r.json()
          setStatus('', false)
          if (r.ok && d && d.docId) {
            input.value = ''
            autosize()
            pendingDocs.push({ docId: d.docId, name: d.name || '一大段文字', chars: d.chars || text.length, pages: d.pages || 1 })
            // 立刻发送（只带这一份文档）
            await sendPending({ text: '', images: [], docs: pendingDocs.slice(), quoteText: '', quoteTs: '', quoteShelf: null })
            return
          }
          setStatus((d && d.error) || '存文档失败，照常发送', false)
        } catch {
          setStatus('存文档失败，照常发送', false)
        }
      }
    }

    await sendPending({ text, images, docs, quoteText, quoteTs, quoteShelf })
  }

  // 真正的发送：把「图片 + 文件引用 + 文本」合成一条消息，一起发给她
  async function sendPending({ text, images, docs, quoteText, quoteTs, quoteShelf }) {
    let bubbleText = quoteText
      ? (text ? text : '')
      : text;
    // 文件引用：正文不进历史，只在气泡上给一条引用条
    let docMeta = null
    if (docs && docs.length) {
      const first = docs[0]
      docMeta = { docId: first.docId, name: first.name, chars: first.chars, pages: first.pages }
      const label = `📄 《${first.name}》` + (first.pages ? `（${first.pages} 页` : '（') + (first.chars ? ` · ${first.chars} 字）` : '）')
      if (docs.length > 1) {
        docMeta.docs = docs
      }
      // 她看到的文本里带一句“我甩了文件”，正文仍靠服务端注入
      bubbleText = (bubbleText ? bubbleText + '\n' : '') + '（甩来文件：' + label.replace(/^📄 /, '') + '）'
    }
    // 先定时间戳：DOM 用它标记（骰子按钮靠它定位），历史和气泡也用同一个值
    const userTs = Date.now();
    const meta = {}
    if (quoteText) { meta.quote = quoteText; meta.quoteTs = quoteTs }
    if (quoteShelf) meta.shelfRef = quoteShelf
    if (docMeta) meta.docRef = docMeta
    // 先落气泡，再清空输入框：任何一步失败都不会让文字凭空消失
    unlockAudio();
    input.value = '';
    autosize();
    addBubble('user', bubbleText, images.length ? images : undefined, Object.keys(meta).length ? meta : undefined, userTs);
    // 引用：content 存用户的文字，meta.quote 存被引用原文
    S.history.push({
      role: 'user',
      content: bubbleText || '（引用）',
      ts: userTs,
      ...(Object.keys(meta).length ? { meta } : {}),
    });
    pendingImages = [];
    pendingDocs = [];
    pendingQuote = null;
    renderQuotePreview();
    renderPreviews();
    if (!S.title) S.title = titleOf(S.history);
    scheduleSave(300);
    updateUsage();
    // 记下这一轮从哪条开始：重生成时要把这之后她说的删掉
    T.round = {
      userTs: S.history[S.history.length - 1].ts,
      startIndex: S.history.length,
      rejected: [],
      current: '',
      active: true,
      attempt: 0,
      busy: false,
      text: bubbleText,
      images,
    }
    saveRound()
    renderRegenBtns()
    runTurn(bubbleText, false, images, docMeta ? { docs } : {});
  }

  async function runTurn(text, isRetry, images, opts = {}) {
    const gen = ++S.gen;
    if (ctrl) ctrl.abort();
    ctrl = new AbortController();
    hideTyping();
    wake();
    S.queue = [];
    S.idx = 0;
    S.done = false;

    const kick = setTimeout(() => { if (gen === S.gen) showTyping(); }, 280);
    pump(gen);

    let got = 0;
    let timedOut = false;
    let idleTimer = null;
    let shownError = false;
    // 服务端每 2 秒会发心跳；但手机走蜂窝/Tailscale 时抖动大、心跳可能被缓冲推迟，
    // 所以「静默」判定比后端 stall（40 秒）稍宽一点，留到 45 秒，只要收到过任意字节就重置。
    const timeoutMs = 45000;
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (gen !== S.gen) return;
        timedOut = true;
        try { ctrl.abort(); } catch {}
      }, timeoutMs);
    };
    armIdle();

    try {
      // 只发最近 S.limit 条（后端 historyTurns 也按这个数切），省上行带宽、更快拿到首字节
      const payload = { notes: S.notes, messages: S.history.slice(-S.limit), tts: autoPlay, bodySync, bodyType };
      // 重生成：把刚才被否掉的几版带过去，让她知道这版没接住
      if (opts && Array.isArray(opts.rejected) && opts.rejected.length) {
        payload.rejected = opts.rejected;
      }
      // 只在棋局进行中、且当前正开着棋类侧栏时才带上棋局，避免她凭空催人下棋
      const activeMode = localStorage.getItem('companion.panelMode.v1') || 'game';
      const gomokuOrTic = activeMode === 'game' || activeMode === 'gomoku';
      // 空棋盘不算「正在下棋」：只有棋盘上真有落子才带棋局，否则她会每轮都被
      // 系统提示「正在下棋、轮到对方」，聊着聊着就催人下棋。
      if (gomokuOrTic && !G.over && G.board.some((c) => c)) payload.game = currentGame();
      // 带上当前便签内容，让她能看到纸上写了什么
      const memoText = memoEditorEl ? memoEditorEl.value.trim() : '';
      // 只要有当前便签（哪怕空白纸），就发给她，让她知道有这张纸
      if (memoText || M.currentId) {
        payload.memo = {
          id: M.currentId || '',
          content: memoText.slice(0, 12000),
          events: M.authors || [],
        };
      }
      // 带上画板截图，让她真的看到你画了什么
      if (drawCanvasEl && D.strokes.length) {
        payload.drawingImage = exportDrawImage();
      }
      if (images && images.length) payload.images = images;
      // 文件引用：把本次附带的文件带上（服务端只用它们注入摘要/片段，不进历史）
      if (opts && Array.isArray(opts.docs) && opts.docs.length) {
        payload.docs = opts.docs.map((d) => ({ docId: d.docId, name: d.name, chars: d.chars, pages: d.pages }))
      }
      const resp = await fetch(BASE + '/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });
      if (!resp.ok || !resp.body) throw new Error('HTTP ' + resp.status);
      const reader = resp.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let cut;
        while ((cut = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, cut);
          buf = buf.slice(cut + 2);
          for (const line of block.split('\n')) {
            if (!line.startsWith('data:')) continue;
            let evt;
            try { evt = JSON.parse(line.slice(5).trim()); } catch { continue; }
            if (gen !== S.gen) return;
            if (evt.type === 'bubble') {
              got += 1;
              // 检测她往纸上写的标记：这行落便签，其余正常显示
              const writeMatch = String(evt.text).match(/✍纸上[:：]\s*([\s\S]+?)(?:[。！？]|$)/);
              // 检测她提议出门探索：这行变成一张可确认的卡片，点了我才真的让她出门
              // 兼容两种写法：带 ✍ 的，和模型直接写「探索：」的（它常常漏掉符号）。
              // 只在「整行以 探索： 开头」时认，避免正文里偶尔出现这个词就误判。
              const exploreMatch = String(evt.text).match(/^\s*(?:✍\s*)?探索[:：]\s*([^\n]+)$/m);
              // 检测她打不开网页、请你帮忙打开：【请贴：网址 | 说明】→ 一张贴正文的卡
              const pasteMatch = String(evt.text).match(/^\s*(?:✍\s*)?请贴[:：]\s*(\S+?)(?:\s*[|｜]\s*(.*))?$/m);
              if (exploreMatch && exploreMatch[1] && exploreMatch[1].trim()) {
                const topic = exploreMatch[1].trim();
                // 去掉标记本身，前面若还有话就照常说
                const rest = String(evt.text).replace(exploreMatch[0], '').trim();
                if (rest) {
                  S.queue.push(rest);
                  if (autoPlay) prefetchTts(rest);
                }
                queueExploreCard(topic);
              } else if (pasteMatch && pasteMatch[1] && pasteMatch[1].trim()) {
                const url = pasteMatch[1].trim().replace(/[。，,；;]+$/, '');
                const note = (pasteMatch[2] || '').trim();
                const rest = String(evt.text).replace(pasteMatch[0], '').trim();
                if (rest) {
                  S.queue.push(rest);
                  if (autoPlay) prefetchTts(rest);
                }
                queuePageRequest(url, note);
              } else if (writeMatch && writeMatch[1] && writeMatch[1].trim()) {
                const written = writeMatch[1].trim();
                applyMemoWrite(written);
                // 同时以气泡形式提示用户，让她写的内容可见
                S.queue.push('我写在纸上了：' + written);
                if (autoPlay) prefetchTts('我写在纸上了：' + written);
              } else {
                S.queue.push(evt.text);
                if (autoPlay) prefetchTts(evt.text);
              }
              wake(); armIdle();
            }
            else if (evt.type === 'thinking') { if (!S.typing) showTyping(); armIdle(); }
            else if (evt.type === 'wait') { setTypingLabel(evt.text || '她那边有点挤，我排一下队…'); armIdle(); }
            else if (evt.type === 'error') { shownError = true; showError(evt.message, !!evt.quota); }
            else if (evt.type === 'info') {
              if (evt.limit) S.limit = evt.limit;
              if (evt.imgs && evt.imgs.length) {
                const last = [...S.history].reverse().find((m) => m.role === 'user');
                if (last && !last.imgs) { last.imgs = evt.imgs; scheduleSave(300); }
              }
              updateUsage();
            }
            else if (evt.type === 'notice') {
              if (evt.model && evt.model !== S.model) { S.model = evt.model; try { syncModelUI(); } catch {} }
              showSysNotice(evt.text || '');
            }
          }
        }
      }
    } catch (e) {
      if (e.name !== 'AbortError' && gen === S.gen) {
        if (isNetworkError(e) && got === 0) {
          // 断网：不弹死错，进入自动重连，等网络回来把这句话补发出去
          markOffline();
          pendingResend = () => { if (gen === S.gen) runTurn(text, isRetry, images); };
        } else {
          shownError = true;
          showError('连不上：' + e.message);
        }
      }
    } finally {
      clearTimeout(kick);
      clearTimeout(idleTimer);
      if (gen === S.gen) {
        S.done = true;
        wake();
        if (timedOut && got === 0) {
          if (!isRetry) {
            // 连接确实断了才重连，而且先让状态栏自己说话，别让她莫名其妙来一句「诶」
            setTypingLabel('连接断了，我重连一下…');
            showTyping();
            setTimeout(() => { if (gen === S.gen) runTurn(text, true, images); }, 800);
          } else {
            addBubble('assistant', '好像还是没接上，你等会儿再说一句？');
          }
        } else if (got === 0 && !shownError) {
          // 兜底：本轮一个气泡都没收到、也没报过错（比如服务端空回复后静默收尾），
          // 绝不能就这么把「正在输入」收掉完事——那对用户就是「踩空」。
          addBubble('assistant', '刚才那下没接上话，你再说一句？');
        }
      }
      // 重生成期间不提取记忆：只有用户最终留下的那一版才配进记忆。
      // 每点一次骰子就跑一遍 notes，会把丢弃的版本也吸进去。
      if (gen === S.gen) { try { checkCreditBanner(); } catch {} }
      if (got > 0 && gen === S.gen && !(opts && opts.regen)) {
        S.notesTick = (S.notesTick || 0) + 1;
        if (S.notesTick % 5 === 0) updateNotes();
      }
    }
  }

  // ---------- 重生成最新一轮 ----------
  // 骰子按钮挂在我最新那条消息下面。只重生成这一轮她的回复；
  // 被否掉的几版会传给后端，让她知道"这版没接住"，从而更收一点。
  // 用「我这句」的时间戳实时定位，而不是记死的下标——
  // 下标会随着她每次追加回复而漂移，第二次重生成就会切错范围。
  function myMsgIndex(r) {
    if (!r) return -1
    for (let i = S.history.length - 1; i >= 0; i--) {
      const m = S.history[i]
      if (m && m.role === 'user' && String(m.ts) === String(r.userTs)) return i
    }
    return -1
  }
  // 这一轮她说的话 = 我这条之后的所有 assistant 消息
  function currentRoundLines() {
    const r = T.round
    const i = myMsgIndex(r)
    if (i < 0) return []
    return S.history.slice(i + 1).filter((m) => m.role === 'assistant').map((m) => m.content)
  }

  function renderRegenBtns() {
    // 先清掉所有旧的骰子按钮和计数
    list.querySelectorAll('.regen-bar').forEach((n) => n.remove())
    const r = T.round
    if (!r) return
    // 找到我最新那条消息对应的 DOM 行（用 ts 定位）
    const row = list.querySelector(`.row[data-ts="${CSS.escape(String(r.userTs))}"]`)
    if (!row) return
    const bar = document.createElement('div')
    bar.className = 'regen-bar'
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'regen-btn'
    btn.title = '让她重新说这一轮'
    btn.textContent = '🎲'
    if (r.busy) btn.classList.add('busy')
    if (r.attempt > 0) {
      const cnt = document.createElement('span')
      cnt.className = 'regen-count'
      cnt.textContent = String(r.attempt)
      bar.appendChild(btn)
      bar.appendChild(cnt)
    } else {
      bar.appendChild(btn)
    }
    btn.addEventListener('click', regenerateTurn)
    row.appendChild(bar)
  }

  async function regenerateTurn() {
    const r = T.round
    if (!r || r.busy) return
    const myIdx = myMsgIndex(r)
    if (myIdx < 0) {
      showError('找不到这条消息了，没法重来。')
      return
    }
    // 只允许重生成最新一轮：我这条之后只能有 assistant 消息，不能有更新的 user 消息
    const after = S.history.slice(myIdx + 1)
    if (after.some((m) => m && m.role === 'user')) {
      showError('这一轮已经不是最新的了，没法重来。')
      return
    }

    // 1. 把这一轮她的回复记为「被否掉」
    const rejectedText = (r.current || '').trim() || currentRoundLines().join('')
    if (rejectedText) r.rejected.push(rejectedText)
    if (r.rejected.length > 3) r.rejected = r.rejected.slice(-3)
    r.current = ''   // 这一版已经记下了，开始累积新版

    // 2. 从界面和历史里撤掉这一轮她的消息（不撤我这句）
    //    同时记下它们，等会儿落盘时让服务器真正删掉（否则并集会把旧版留下）
    const removed = S.history.slice(myIdx + 1).filter((m) => m && m.role === 'assistant')
    for (const m of removed) {
      S.dropped.push({ ts: m.ts, content: m.content })
    }
    if (S.dropped.length > 2000) S.dropped = dedupeDropped(S.dropped).slice(-2000)
    S.history = S.history.slice(0, myIdx + 1)
    renderAll()

    r.attempt += 1
    r.busy = true
    r.active = true
    r.current = ''
    saveRound()
    renderRegenBtns()
    try {
      await runTurn(r.text, false, r.images, { rejected: r.rejected, regen: true })
    } finally {
      r.busy = false
      renderRegenBtns()
    }
  }

  async function updateNotes() {
    if (S.notesBusy || S.history.length < 4) return;
    S.notesBusy = true;
    try {
      const r = await fetch(BASE + '/notes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ threadId: S.threadId, notes: S.notes, messages: S.history.slice(-20) }),
      });
      if (!r.ok) return;
      const d = await r.json();
      if (d.updated && d.notes) {
        S.notes = normalizeNotes(d.notes);
        if (Array.isArray(d.archived) && d.archived.length) {
          const arch = Array.isArray(S.notesArchive) ? S.notesArchive.slice() : [];
          for (const a of d.archived) {
            if (!a || !a.text) continue;
            const i = arch.findIndex((x) => x && x.text === a.text);
            if (i >= 0) arch.splice(i, 1);
            arch.push({ field: a.field, text: a.text, archivedAt: new Date().toISOString() });
          }
          S.notesArchive = arch.slice(-200);
        }
        renderMem();
        scheduleSave();
      }
    } catch {} finally {
      S.notesBusy = false;
    }
  }

  function showError(msg, isQuota) {
    hideTyping();
    if (isQuota) {
      // 日卡额度耗尽：用她的口吻提示，别用冷冰冰的报错
      const row = makeBubble('err', '猫粮吃完啦，我这边断粮了 (´｡• ᵕ •｡) 去续一下再接着聊～');
      const el = row.querySelector('.bubble');
      if (el) el.classList.add('quota-bubble');
      list.appendChild(row);
      scrollBottom();
      return;
    }
    if (/429|并发|拥挤|稍后重试|rate.?limit/i.test(String(msg)) && !isQuota) {
      // 并发被占满：这不是坏了，就是排队，用她的口吻轻轻带过
      const row = makeBubble('err', '刚才有点挤，没接上话。你再发一次就好～');
      list.appendChild(row);
      scrollBottom();
      return;
    }
    list.appendChild(makeBubble('err', msg));
    scrollBottom();
  }

  // ---------- 断线自动重连 ----------
  // 背景：手机走 Tailscale 中继（常经香港），网络一抖动就 Failed to fetch。
  // 做法：探活失败不弹死错，先静默重试；恢复后自动把没发出去的那句补发。
  let netDown = false;        // 当前是否认为断网
  let probeTimer = null;      // 重试定时器
  let probeDelay = 0;         // 当前退避间隔
  let pendingResend = null;   // 断线时没发出去的消息

  function isNetworkError(e) {
    if (!e) return false;
    const m = String(e.message || e);
    return e.name === 'TypeError' || /Failed to fetch|NetworkError|load failed|timeout|The operation was aborted/i.test(m);
  }

  function markOnline() {
    if (!netDown) return;
    netDown = false;
    probeDelay = 0;
    if (probeTimer) { clearTimeout(probeTimer); probeTimer = null; }
    setStatus('网络回来了', false);
    setTimeout(() => { if (!netDown) setStatus('', false); }, 1600);
    // 把断线期间没发出去的那句补发
    if (pendingResend) {
      const job = pendingResend;
      pendingResend = null;
      setTimeout(() => { try { job(); } catch {} }, 200);
    } else {
      // 先把本机缓存推回服务器，再补拉其他设备的内容。
      // 断线时 /save 可能失败，但这时的聊天已先落入 localStorage。
      setTimeout(() => { try { Promise.resolve(saveNow()).then(() => syncFromServer()); } catch {} }, 300);
    }
  }

  async function syncFromServer() {
    if (netDown) return;
    try {
      const cur = await (await fetch(BASE + '/current?limit=300', { cache: 'no-store' })).json();
      if (!cur || !Array.isArray(cur.messages) || !cur.messages.length) return;
      if (cur.threadId && cur.threadId !== S.threadId) return;
      setDropped(cur.dropped)
      const merged = withoutDropped(mergeMessages(cur.messages, S.history));
      if (merged.length === S.history.length) return; // 没变化，别重绘
      S.history = merged.length > CACHE_MAX ? merged.slice(-CACHE_MAX) : merged;
      S.total = cur.total || S.history.length;
      write(LS.hist, S.history.slice(-CACHE_MAX));
      renderAll();
      updateUsage();
    } catch {}
  }

  function markOffline() {
    netDown = true;
    if (probeTimer) return; // 已经在重试循环里
    probeDelay = 0;
    scheduleProbe();
  }

  function scheduleProbe() {
    if (!netDown) return;
    // 退避：1s → 2s → 3s → 5s，然后一直 5s
    probeDelay = probeDelay === 0 ? 1000 : Math.min(probeDelay + 1000, 5000);
    setStatus('网络断了，正在重连…', false);
    probeTimer = setTimeout(runProbe, probeDelay);
  }

  async function probeOnce() {
    try {
      const ctl = new AbortController();
      const to = setTimeout(() => ctl.abort(), 8000);
      const r = await fetch(BASE + '/info', { cache: 'no-store', signal: ctl.signal });
      clearTimeout(to);
      return !!r.ok;
    } catch { return false; }
  }

  async function runProbe() {
    probeTimer = null;
    if (!netDown) return;
    if (await probeOnce()) { markOnline(); return; }
    scheduleProbe();
  }

  // 浏览器自己报网络恢复时，立刻探一次（不用等退避）
  window.addEventListener('online', () => { if (netDown) { probeDelay = 0; runProbe(); } });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    // Android 浏览器切回前台后可能暂停 audio，即使页面还活着；尝试继续
    // 当前句子。预取请求自身带超时，完成/失败后会继续队列。
    if (ttsAudio && playingEl && ttsAudio.paused) ttsAudio.play().catch(() => {});
    if (netDown) { probeDelay = 0; runProbe(); }
  });

  // ---------- 记忆展示 ----------
  const MEM_LABELS = [
    ['about_you', '关于对方'],
    ['how_to_talk', 'TA 说过的习惯'],
    ['between_us', '我们之间'],
    ['about_me', '你自己'],
  ];
  function renderMem() {
    const box = $('mem');
    if (!box) return;
    box.innerHTML = '';
    let any = false;
    for (const [key, label] of MEM_LABELS) {
      const items = S.notes[key] || [];
      if (!items.length) continue;
      any = true;
      const wrap = document.createElement('div');
      wrap.className = 'mem-group';
      const h = document.createElement('div');
      h.className = 'mem-label';
      h.textContent = label;
      wrap.appendChild(h);
      const ul = document.createElement('ul');
      items.forEach((it, idx) => {
        const li = document.createElement('li');
        li.className = 'mem-item';
        const txt = document.createElement('span');
        txt.className = 'mem-text';
        txt.textContent = it;
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.className = 'mini';
        edit.textContent = '改';
        edit.title = '编辑';
        edit.addEventListener('click', () => memInlineEdit(li, key, idx, it));
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'mini';
        del.textContent = '删';
        del.title = '删除';
        del.addEventListener('click', () => memDelete(key, idx));
        li.appendChild(txt);
        li.appendChild(edit);
        li.appendChild(del);
        ul.appendChild(li);
      });
      wrap.appendChild(ul);
      box.appendChild(wrap);
    }
    const arch = Array.isArray(S.notesArchive) ? S.notesArchive : [];
    if (arch.length) {
      const wrap = document.createElement('div');
      wrap.className = 'mem-group';
      const h = document.createElement('div');
      h.className = 'mem-label';
      h.textContent = '已归档（不再常驻，聊到相关的事会自己想起）';
      wrap.appendChild(h);
      const ul = document.createElement('ul');
      for (const a of arch.slice().reverse()) {
        const li = document.createElement('li');
        li.className = 'mem-item';
        const txt = document.createElement('span');
        txt.className = 'mem-text';
        txt.textContent = String((a && a.text) || '');
        li.appendChild(txt);
        ul.appendChild(li);
      }
      wrap.appendChild(ul);
      box.appendChild(wrap);
    }
    if (!any && !arch.length) box.innerHTML = '<p class="mem-empty">还没记住什么，多聊几句就有了。</p>';
  }

  // L0 人物词条渲染（默认折叠，可展开编辑）
  async function renderFacts() {
    const box = $('facts');
    if (!box) return;
    box.innerHTML = '<p class="mem-empty">读取中…</p>';
    try {
      const r = await fetch(BASE + '/facts', { cache: 'no-store' });
      if (!r.ok) return;
      const facts = await r.json();
      box.innerHTML = '';
      if (!Array.isArray(facts) || !facts.length) {
        box.innerHTML = '<p class="mem-empty">还没有人物词条。</p>';
        return;
      }
      for (const f of facts) {
        if (!f || typeof f.key !== 'string') continue;
        const div = document.createElement('div');
        div.className = 'fact-item' + (f.sensitive ? ' fact-sensitive' : '');
        const head = document.createElement('div');
        head.className = 'fact-key';
        head.textContent = f.key + (f.sensitive ? '（敏感）' : '');
        const body = document.createElement('div');
        body.className = 'fact-content';
        body.textContent = (f.facts || []).join('；');
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.className = 'mini';
        edit.textContent = '改';
        edit.title = '编辑词条';
        edit.addEventListener('click', () => factInlineEdit(div, f));
        div.appendChild(head);
        div.appendChild(body);
        div.appendChild(edit);
        box.appendChild(div);
      }
    } catch {}
  }

  // 词条就地编辑：改 key、facts（逗号分隔）、sensitive 开关
  function factInlineEdit(div, f) {
    const keyIn = document.createElement('input');
    keyIn.type = 'text';
    keyIn.value = f.key;
    keyIn.className = 'mem-edit-input';
    keyIn.placeholder = '关键词';
    const factsIn = document.createElement('textarea');
    factsIn.value = (f.facts || []).join('\n');
    factsIn.className = 'mem-edit-input';
    factsIn.placeholder = '每行一条事实';
    factsIn.rows = 4;
    const sensIn = document.createElement('label');
    sensIn.className = 'checkbox';
    sensIn.innerHTML = '<input type="checkbox"> 敏感（不主动提）';
    sensIn.querySelector('input').checked = !!f.sensitive;
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'mini';
    save.textContent = '存';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'mini';
    cancel.textContent = '取消';
    div.innerHTML = '';
    div.appendChild(keyIn);
    div.appendChild(factsIn);
    div.appendChild(sensIn);
    div.appendChild(save);
    div.appendChild(cancel);
    keyIn.focus();
    let done = false;
    const finish = () => { if (!done) { done = true; renderFacts(); } };
    save.addEventListener('click', async () => {
      const key = keyIn.value.trim();
      const facts = factsIn.value.split('\n').map((s) => s.trim()).filter(Boolean);
      if (!key) { finish(); return; }
      try {
        await fetch(BASE + '/facts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key, facts, sensitive: sensIn.querySelector('input').checked }),
        });
      } catch {}
      finish();
    });
    cancel.addEventListener('click', finish);
  }

  // 单条记忆就地编辑：把文字换成输入框 + 保存/取消
  function memInlineEdit(li, field, idx, oldText) {
    const input = document.createElement('input');
    input.type = 'text';
    input.value = oldText;
    input.className = 'mem-edit-input';
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'mini';
    save.textContent = '存';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'mini';
    cancel.textContent = '取消';
    const actions = document.createElement('span');
    actions.className = 'mem-actions';
    actions.appendChild(save);
    actions.appendChild(cancel);
    li.innerHTML = '';
    li.appendChild(input);
    li.appendChild(actions);
    input.focus();
    let done = false;
    const finish = () => { if (!done) { done = true; renderMem(); } };
    save.addEventListener('click', async () => {
      const text = input.value.trim();
      if (!text) { finish(); return; }
      await memEdit(field, idx, 'edit', text);
      finish();
    });
    cancel.addEventListener('click', finish);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') save.click();
      if (e.key === 'Escape') finish();
    });
  }

  async function memEdit(field, idx, action, text) {
    try {
      const r = await fetch(BASE + '/mem-edit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ threadId: S.threadId, field, index: idx, action, text }),
      });
      const d = await r.json();
      if (r.ok && d.notes) {
        S.notes = normalizeNotes(d.notes);
        if (typeof d.notesRev === 'string') {
          S.notesRev = d.notesRev;
          write(LS.notesRev, S.notesRev);
        }
        renderMem();
        write(LS.notes, S.notes);
      } else if (!r.ok) {
        alert((d && d.error) || '操作失败');
      }
    } catch {
      alert('操作失败');
    }
  }

  async function memDelete(field, idx) {
    if (!confirm('删掉这条记忆？')) return;
    await memEdit(field, idx, 'delete');
  }

  // ---------- 输入框 ----------
  function autosize() {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 120) + 'px';
  }
  // 语音输入时，微信识别完新的一段偶尔会把它插到已有文字中间（插入点不是末尾），
  // 导致语序错乱。这里在语音期间兜底：只要是「纯插入且插在中间」，就把插入的那段挪到末尾。
  // 不是纯插入（含删除/替换）或正在输入法组合时一律不动，避免干扰正常编辑。
  let lastInputValue = input.value;
  function fixVoiceOrder(prev, cur, caret) {
    if (!(toggled || holdActive)) return null;
    if (!prev || cur.length <= prev.length) return null;
    const d = cur.length - prev.length; // 本次新增的字数
    const okAt = (p) => p >= 0 && p <= prev.length &&
      cur.slice(0, p) === prev.slice(0, p) && cur.slice(p + d) === prev.slice(p);
    // 先按光标位置反推插入点（粘贴后光标一般在插入内容末尾，最准）
    let p = -1;
    if (typeof caret === 'number' && caret >= d && caret <= cur.length) {
      const cand = caret - d;
      if (cand < prev.length && okAt(cand)) p = cand;
    }
    // 兜底：找最长公共前缀
    if (p < 0) {
      let k = 0;
      while (k < prev.length && prev[k] === cur[k]) k += 1;
      if (okAt(k)) p = k;
    }
    if (p < 0 || p >= prev.length) return null; // 不是纯插入，或本来就在末尾
    const inserted = cur.slice(p, p + d);
    return { value: prev + inserted, caret: cur.length };
  }
  // 打了字就立刻退出「继续」的上膛状态——哪怕只是敲了一个空格，
  // 也说明这个人是有意在做事的，不是在误碰。
  input.addEventListener('input', (ev) => {
    const prev = lastInputValue;
    if (!(ev && ev.isComposing)) {
      const fixed = fixVoiceOrder(prev, input.value, input.selectionStart);
      if (fixed) {
        input.value = fixed.value;
        try { input.setSelectionRange(fixed.caret, fixed.caret); } catch {}
      }
    }
    lastInputValue = input.value;
    autosize(); disarm();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  });
  sendBtn.addEventListener('click', send);

  // ---------- 语音输入（长按输入框 / 点麦克风按钮） ----------
  // 电脑上微信的语音输入是个全局热键，网页没法「调用」它，但可以替他按下：
  //   长按输入框   -> 按下 Ctrl+Win，松手松开
  //   点麦克风按钮 -> 第一次点按下不放，第二次点才松开
  // 点按之所以也走 Ctrl+Win，是因为微信那个 Ctrl+Win+Shift 切换键实测无效；
  // 只要"按住"这个语义成立，点两次也能拼出开关的效果。
  // 录音和识别全在微信里做，网页不碰麦克风，也就不需要任何权限。
  //
  // 250ms 阈值 + 6px 位移判定：拖选文字时鼠标一定在动，动了就不该弹语音。
  // 只对鼠标生效：触屏长按本来就是选词手势，接管了反而坏事。
  // 长按输入框说话暂时隐藏：平时用不到，而且按住时容易误触、影响编辑输入框。
  // 麦克风按钮和点右下角背景说话仍然保留；以后想恢复把这里改成 true 即可。
  const VOICE_HOLD_ENABLED = false;
  const HOLD_MS = 250;
  const MOVE_TOLERANCE = 6;
  const composeEl = document.querySelector('.compose');
  const voiceBtn = $('voice');
  // 只有鼠标设备才接这条路：手机/平板上按钮已由 CSS 隐藏，也不必白发一次状态请求
  const canVoice = window.matchMedia('(hover: hover) and (pointer: fine)').matches;
  let holdTimer = null;
  let holdActive = false;      // 长按已经真正开始录音
  let pressX = 0;
  let pressY = 0;
  let toggled = false;         // 点按模式开着
  let suppressHoldOnce = false; // 刚被"点别处"中断，这一次点击别再触发长按

  function startTap() {
    lastInputValue = input.value;
    input.focus();   // 焦点必须先在输入框，否则识别结果只能落进剪贴板
    voiceKey('tap').then((r) => {
      if (!r || !r.ok) return;
      toggled = r.mode === 'tap';
      paint();
    });
  }

  function stopTap() {
    if (!toggled) return;
    toggled = false;
    paint();
    // 焦点必须回到输入框。微信是"结束录音之后，往当前焦点里粘贴"的：
    // 如果刚点的是侧栏，焦点已经在侧栏元素上，粘贴落不下去，只能退到剪贴板。
    // 放在 up 的响应之后，是因为那时微信才刚收到松开、正要开始识别。
    const done = voiceKey('up');
    Promise.resolve(done).then(() => { try { input.focus(); } catch {} });
  }

  function voiceKey(action) {
    return fetch(BASE + '/voicekey', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
      keepalive: true,
    }).then((r) => r.json()).catch(() => null);
  }

  function paint() {
    const on = holdActive || toggled;
    if (composeEl) composeEl.classList.toggle('listening', on);
    if (voiceBtn) {
      voiceBtn.classList.toggle('active', on);
      voiceBtn.title = toggled ? '点一下结束' : '语音输入';
    }
  }

  function stopHold() {
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
    if (!holdActive) return;
    holdActive = false;
    paint();
    voiceKey('up');
  }

  input.addEventListener('pointerdown', (e) => {
    if (!VOICE_HOLD_ENABLED) return;
    if (DEL.on) return;
    if (suppressHoldOnce) { suppressHoldOnce = false; return; }
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    if (holdTimer || holdActive || toggled) return;
    pressX = e.clientX;
    pressY = e.clientY;
    holdTimer = setTimeout(() => {
      holdTimer = null;
      holdActive = true;
      paint();
      voiceKey('down').then((r) => {
        // 桥没起来（微信没开、PowerShell 被策略挡了）就把状态收回来，
        // 别让输入框一直显示"正在听"却什么都没发生。
        if (!r || !r.ok) { holdActive = false; paint(); }
      });
    }, HOLD_MS);
  });

  // 一动就不是"按住不动"了：取消还没触发的计时。
  // 已经触发的不取消——人说话时手本来就会抖。
  window.addEventListener('pointermove', (e) => {
    if (!holdTimer) return;
    if (Math.abs(e.clientX - pressX) > MOVE_TOLERANCE || Math.abs(e.clientY - pressY) > MOVE_TOLERANCE) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
  });

  // 松手、指针被系统收走、页面失焦，三种情况都要放手，
  // 否则 Ctrl+Win 会一直按着，开始菜单会乱弹。
  window.addEventListener('pointerup', stopHold);
  window.addEventListener('pointercancel', stopHold);
  window.addEventListener('blur', stopHold);

  // 长按期间别让浏览器把鼠标拖成选区，那样观感很乱
  composeEl?.addEventListener('selectstart', (e) => {
    if (holdActive) e.preventDefault();
  });

  // 点麦克风：一次开、一次关
  if (voiceBtn && canVoice) {
    // 关键：别让按钮抢走焦点。微信识别完是往「当前焦点」里打字的，
    // 焦点跑到按钮上就打不进去，只能退到剪贴板——这就是"文字进了剪贴板"的原因。
    // 在 mousedown 上取消默认行为是拦焦点最稳的办法，且不影响 click 触发。
    voiceBtn.addEventListener('mousedown', (e) => e.preventDefault());

    voiceBtn.addEventListener('click', (e) => {
      e.preventDefault();
      if (holdActive) return;          // 长按正进行中，别打架
      if (toggled) { stopTap(); return; }
      startTap();
    });
    // 页面重开时把状态拉回来：万一上次是「点开着」就关掉了页面，
    // 按钮得显示成正在听，否则第一次点会变成"关"，用户会以为坏了。
    voiceKey('').then((r) => {
      if (r && r.ok) { toggled = r.mode === 'tap'; paint(); }
    });
  }
  // 点页面任何别的地方都能结束；没在录音时，点聊天背景那块空白就直接开始说话，
  // 免得每次去够那个小按钮。
  //
  // 背景区域有两种形态，靠 target 自然区分，不用去读"侧栏展开没展开"：
  //   展开侧栏时，两侧露在布局之外，target 是 body；
  //   收起侧栏时，layout 仍是 1180px 宽、phone 居中，两侧空白属于 layout 自己，
  //   target 就是 .companion-layout 这个元素。
  // 用 capture 阶段：抢在输入框自己的 pointerdown 之前，好把"这一次点击"标记成已处理。
  const layoutEl = $('companion-layout');
  const isBackdrop = (el) => el === document.body || el === document.documentElement ||
    (!!layoutEl && el === layoutEl);

  // 只认页面右下四分之一里的背景，不是整片背景——整片太大，容易误触。
  // 背景区其实是左右两条竖条，取右侧那条的下半部分，正好是总面积的四分之一；
  // 用视口坐标算，不用管侧栏展开没展开：isBackdrop 已经按 target 兜住了两种形态，
  // 这里只管"落在哪个象限"，两者取交集就是右下那块的背景。
  // clientX/clientY 是视口坐标，跟背景图的 fixed 定位同一套坐标系，缩放也不会错位。
  const inBottomRightQuad = (e) =>
    e.clientX >= window.innerWidth / 2 && e.clientY >= window.innerHeight / 2;

  document.addEventListener('pointerdown', (e) => {
    const onVoiceBtn = !!(voiceBtn && voiceBtn.contains(e.target));

    if (toggled) {
      if (onVoiceBtn) return;       // 点按钮自己走开关逻辑
      stopTap();                    // 点任何别处都算结束（中断不限于四分之一）
      if (e.target === input) suppressHoldOnce = true;  // 别又触发长按说话
      return;
    }

    if (onVoiceBtn) return;
    if (DEL.on) return;   // 删除模式里输入框/语音按钮都藏起来了，别再靠点背景触发语音
    if (!isBackdrop(e.target)) return;
    if (!inBottomRightQuad(e)) return;
    // 拦住默认行为，否则焦点会被 body 抢走，识别结果又掉进剪贴板
    e.preventDefault();
    startTap();
  }, true);

  // 关页面时立刻松手。否则 Ctrl+Win 会一直按着，要等 120 秒兜底才放，
  // 这期间在任何地方打字都会变成 Ctrl+Win+X 的快捷键。
  window.addEventListener('pagehide', () => {
    if (toggled) voiceKey('up');
  });

  // ---------- 会话切换 ----------
  const panel = $('panel');

  async function newThread() {
    await saveNow();
    S.gen += 1;
    if (ctrl) ctrl.abort();
    S.queue = []; S.idx = 0; S.done = true;
    S.history = [];
    T.round = null;   // 新对话：重生成状态一并清掉
    saveRound();
    S.threadId = newId();
    S.title = '';
    S.createdAt = new Date().toISOString();
    write(LS.hist, []);
    renderAll();
    await saveNow();
  }

  async function openThread(id) {
    if (!id || id === S.threadId) { panel.classList.remove('open'); return; }
    await saveNow();
    try {
      const t = await (await fetch(BASE + '/thread?id=' + encodeURIComponent(id))).json();
      if (!t || !Array.isArray(t.messages)) return;
      S.gen += 1;
      if (ctrl) ctrl.abort();
      S.queue = []; S.idx = 0; S.done = true;
      S.history = t.messages;
      S.notes = normalizeNotes(t.notes);
      S.notesRev = typeof t.notesRev === 'string' ? t.notesRev : '';
      write(LS.notesRev, S.notesRev);
      S.threadId = t.threadId;
      S.title = t.title || '';
      S.createdAt = t.createdAt;
      renderAll();
      renderMem();
      await saveNow();
      panel.classList.remove('open');
    } catch {}
  }

  async function renderThreads() {
    const box = $('threads');
    if (!box) return;
    box.innerHTML = '<p class="mem-empty">读取中…</p>';
    try {
      const d = await (await fetch(BASE + '/threads')).json();
      const items = (d.threads || []).filter((t) => t.threadId !== S.threadId);
      box.innerHTML = '';
      if (!items.length) {
        box.innerHTML = '<p class="mem-empty">还没有别的对话。</p>';
        return;
      }
      for (const t of items) {
        const btn = document.createElement('button');
        btn.className = 'thread';
        const when = t.updatedAt ? t.updatedAt.slice(5, 16).replace('T', ' ') : '';
        btn.innerHTML = `<span class="thread-title"></span><span class="thread-meta"></span>`;
        btn.querySelector('.thread-title').textContent = t.title;
        btn.querySelector('.thread-meta').textContent = `${t.count} 条 · ${when}`;
        btn.addEventListener('click', () => openThread(t.threadId));
        box.appendChild(btn);
      }
    } catch {
      box.innerHTML = '<p class="mem-empty">读取失败。</p>';
    }
  }

  async function renderEpisodes() {
    const box = $('episodes');
    if (!box) return;
    hideArchiveTip();
    box.innerHTML = '<p class="mem-empty">读取中…</p>';
    try {
      const d = await (await fetch(BASE + '/episodes')).json();
      const items = d.episodes || [];
      box.innerHTML = '';
      // 按天归档/月印象只给旧事召回用，设置里先不展示（数据仍由后端返回并参与召回）。
      if (!items.length) {
        box.innerHTML = '<p class="mem-empty">还没有事件卡，多聊几句就有了。</p>';
        return;
      }
      for (const e of items) {
        const div = document.createElement('div');
        div.className = 'episode';
        const t = document.createElement('div');
        t.className = 'episode-theme';
        t.textContent = e.theme;
        const c = document.createElement('div');
        c.className = 'episode-content';
        c.textContent = e.content;
        div.appendChild(t);
        div.appendChild(c);
        if (e.mood) {
          const m = document.createElement('div');
          m.className = 'episode-mood';
          m.textContent = e.mood;
          div.appendChild(m);
        }
        const actions = document.createElement('div');
        actions.className = 'episode-actions';
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.className = 'mini';
        edit.textContent = '改';
        edit.title = '编辑';
        edit.addEventListener('click', () => episodeInlineEdit(div, e));
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'mini';
        del.textContent = '删';
        del.title = '删除';
        del.addEventListener('click', () => episodeDelete(e));
        actions.appendChild(edit);
        actions.appendChild(del);
        div.appendChild(actions);
        box.appendChild(div);
      }
    } catch {
      box.innerHTML = '<p class="mem-empty">读取失败。</p>';
    }
  }

  // 按天归档的完整内容浮层：平时卡片里只显示前 400 字，鼠标悬停时在卡片旁显示全文（可滚动）
  let archiveTipEl = null;
  let archiveTipHideTimer = null;
  function ensureArchiveTip() {
    if (archiveTipEl) return archiveTipEl;
    const el = document.createElement('div');
    el.className = 'archive-tip';
    el.addEventListener('mouseenter', () => {
      if (archiveTipHideTimer) { clearTimeout(archiveTipHideTimer); archiveTipHideTimer = null; }
    });
    el.addEventListener('mouseleave', () => hideArchiveTip());
    document.body.appendChild(el);
    archiveTipEl = el;
    return el;
  }
  function showArchiveTip(text, rect) {
    const el = ensureArchiveTip();
    if (archiveTipHideTimer) { clearTimeout(archiveTipHideTimer); archiveTipHideTimer = null; }
    el.textContent = text;
    el.style.display = 'block';
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    let left = rect.left;
    if (left + w > vw - 8) left = Math.max(8, vw - w - 8);
    let top = rect.bottom + 6;
    if (top + h > vh - 8) top = Math.max(8, rect.top - h - 6);
    el.style.left = left + 'px';
    el.style.top = top + 'px';
  }
  function hideArchiveTip() {
    if (archiveTipHideTimer) { clearTimeout(archiveTipHideTimer); archiveTipHideTimer = null; }
    if (archiveTipEl) archiveTipEl.style.display = 'none';
  }

  // 渲染一条按天归档 / 月印象（带改、删按钮）
  function makeArchiveDiv(item, kind) {
    const div = document.createElement('div');
    div.className = 'episode episode-archive';
    const key = kind === 'weekly' ? (item.day || '') : (item.month || '');
    const label = key || '(未标注日期)';
    const head = document.createElement('div');
    head.className = 'episode-theme';
    head.textContent = label;
    div.appendChild(head);
    const body = document.createElement('div');
    body.className = 'episode-content';
    const raw = item.raw || '';
    if (raw) {
      body.textContent = raw.length > 400 ? raw.slice(0, 400) + '…' : raw;
      // 鼠标悬停时用浮层完整显示（原生 title 会和浮层叠在一起，所以不用 title）
      div.addEventListener('mouseenter', () => showArchiveTip(raw, div.getBoundingClientRect()));
      div.addEventListener('mouseleave', () => {
        if (archiveTipHideTimer) clearTimeout(archiveTipHideTimer);
        archiveTipHideTimer = setTimeout(hideArchiveTip, 180);
      });
    } else {
      body.textContent = (item.themes || []).join('、');
    }
    div.appendChild(body);
    const actions = document.createElement('div');
    actions.className = 'episode-actions';
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'mini';
    edit.textContent = '改';
    edit.title = '编辑这段归纳';
    edit.addEventListener('click', () => archiveInlineEdit(div, item, kind));
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'mini';
    del.textContent = '删';
    del.title = '删除这段归纳';
    del.addEventListener('click', async () => {
      if (!confirm('删掉这段归纳？')) return;
      await archiveEdit(kind, key, 'delete');
      renderEpisodes();
    });
    actions.appendChild(edit);
    actions.appendChild(del);
    div.appendChild(actions);
    return div;
  }

  // 归纳就地编辑：日期标签 + 完整文本
  function archiveInlineEdit(div, item, kind) {
    const keyField = kind === 'weekly' ? 'day' : 'month';
    const key = item[keyField] || '';
    const raw = item.raw || '';
    const labelIn = document.createElement('input');
    labelIn.type = 'text';
    labelIn.value = key;
    labelIn.className = 'mem-edit-input';
    labelIn.placeholder = kind === 'weekly' ? '日期 YYYY-MM-DD' : '月份 YYYY-MM';
    const rawIn = document.createElement('textarea');
    rawIn.value = raw;
    rawIn.className = 'mem-edit-input archive-raw';
    rawIn.rows = 12;
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'mini';
    save.textContent = '存';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'mini';
    cancel.textContent = '取消';
    const actions = document.createElement('div');
    actions.className = 'episode-actions';
    actions.appendChild(save);
    actions.appendChild(cancel);
    div.innerHTML = '';
    div.appendChild(labelIn);
    div.appendChild(rawIn);
    div.appendChild(actions);
    labelIn.focus();
    let done = false;
    const finish = () => { if (!done) { done = true; renderEpisodes(); } };
    save.addEventListener('click', async () => {
      const fields = { raw: rawIn.value };
      fields[keyField] = labelIn.value.trim();
      await archiveEdit(kind, key, 'edit', fields);
      finish();
    });
    cancel.addEventListener('click', finish);
    [labelIn, rawIn].forEach((el) => {
      el.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape') finish();
      });
    });
  }

  async function archiveEdit(kind, key, action, fields) {
    try {
      const r = await fetch(BASE + '/archive-edit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind, key, action, ...(fields || {}) }),
      });
      const d = await r.json();
      if (!r.ok) alert((d && d.error) || '操作失败');
    } catch {
      alert('操作失败');
    }
  }

  // 事件卡就地编辑：主题 + 内容 + 心情 三个输入框
  function episodeInlineEdit(div, e) {
    const themeIn = document.createElement('input');
    themeIn.type = 'text';
    themeIn.value = e.theme || '';
    themeIn.className = 'mem-edit-input';
    const contentIn = document.createElement('input');
    contentIn.type = 'text';
    contentIn.value = e.content || '';
    contentIn.className = 'mem-edit-input';
    const moodIn = document.createElement('input');
    moodIn.type = 'text';
    moodIn.value = e.mood || '';
    moodIn.className = 'mem-edit-input';
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'mini';
    save.textContent = '存';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'mini';
    cancel.textContent = '取消';
    const actions = document.createElement('div');
    actions.className = 'episode-actions';
    actions.appendChild(save);
    actions.appendChild(cancel);
    div.innerHTML = '';
    div.appendChild(themeIn);
    div.appendChild(contentIn);
    div.appendChild(moodIn);
    div.appendChild(actions);
    themeIn.focus();
    let done = false;
    const finish = () => { if (!done) { done = true; renderEpisodes(); } };
    save.addEventListener('click', async () => {
      await episodeEdit(e.id, 'edit', {
        theme: themeIn.value,
        content: contentIn.value,
        mood: moodIn.value,
      });
      finish();
    });
    cancel.addEventListener('click', finish);
    [themeIn, contentIn, moodIn].forEach((el) => {
      el.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') save.click();
        if (ev.key === 'Escape') finish();
      });
    });
  }

  async function episodeEdit(id, action, fields) {
    try {
      const r = await fetch(BASE + '/episode-edit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, action, ...fields }),
      });
      const d = await r.json();
      if (!r.ok) {
        alert((d && d.error) || '操作失败');
      }
    } catch {
      alert('操作失败');
    }
  }

  async function episodeDelete(e) {
    if (!confirm('删掉这张事件卡？')) return;
    await episodeEdit(e.id, 'delete');
    renderEpisodes();
  }


  // ---------- 聊天记录搜索 + 引用 ----------
  // 搜索命中后可以引用给 AI 看前后 10 句，并触发一次针对该主题的记忆补强。
  const searchPanel = $('search-panel');
  const searchInput = $('search-input');
  const searchResults = $('search-results');
  // 待发送的引用：{text, ts}
  let pendingQuote = null;

  function openSearch() {
    if (!searchPanel) return;
    searchPanel.classList.add('open');
    if (searchInput) searchInput.focus();
  }
  function closeSearch() {
    if (searchPanel) searchPanel.classList.remove('open');
  }
  const searchBtn = $('search');
  if (searchBtn) searchBtn.addEventListener('click', openSearch);
  const closeSearchBtn = $('close-search');
  if (closeSearchBtn) closeSearchBtn.addEventListener('click', closeSearch);
  // 用 mousedown 而不是 click：划词选字时「按下在输入框、松开在遮罩」会把 click 的 target
  // 判成遮罩导致误关；mousedown 的 target 在划词时是输入框，不会误触，点遮罩空白才关。
  if (searchPanel) searchPanel.addEventListener('mousedown', (e) => { if (e.target === searchPanel) closeSearch(); });

  async function doSearch() {
    if (!searchInput || !searchResults) return;
    const q = searchInput.value.trim();
    if (!q) return;
    searchResults.innerHTML = '<p class="mem-empty">搜索中…</p>';
    try {
      const r = await fetch(BASE + '/search-history?q=' + encodeURIComponent(q), { cache: 'no-store' });
      if (!r.ok) return;
      const d = await r.json();
      const hits = d.hits || [];
      searchResults.innerHTML = '';
      if (!hits.length) {
        searchResults.innerHTML = '<p class="mem-empty">没找到相关内容。</p>';
        return;
      }
      hits.forEach((h) => {
        const div = document.createElement('div');
        div.className = 'search-hit';
        const msg = document.createElement('div');
        msg.className = 'hit-msg';
        msg.textContent = h.message;
        div.appendChild(msg);
        const ctx = document.createElement('div');
        ctx.className = 'hit-context';
        (h.context || []).forEach((c) => {
          const line = document.createElement('div');
          line.className = 'hit-ctx-line' + (c.role === 'user' ? ' me' : '');
          line.textContent = (c.role === 'user' ? '我：' : '小喵：') + c.content;
          ctx.appendChild(line);
        });
        div.appendChild(ctx);
        const quote = document.createElement('button');
        quote.className = 'hit-quote';
        quote.textContent = '引用给她看';
        quote.addEventListener('click', () => quoteHit(h));
        div.appendChild(quote);
        searchResults.appendChild(div);
      });
    } catch {}
  }
  const searchGoBtn = $('search-go');
  if (searchGoBtn) searchGoBtn.addEventListener('click', doSearch);
  if (searchInput) searchInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') doSearch(); });

  // 引用：把前后文发给她看，并触发记忆补强
  async function quoteHit(h) {
    closeSearch();
    const quoteText = String(h.message || '').trim();
    if (!quoteText) return;
    startQuote(quoteText, h.ts || '');
    if (searchInput) searchInput.value = '';
  }

  // 设置待引用内容并显示预览（供搜索引用和气泡引用共用）
  function startQuote(text, ts) {
    const t = String(text || '').trim();
    if (!t) return;
    pendingQuote = { text: t, ts: ts || '' };
    renderQuotePreview();
    input.focus();
  }

  function renderQuotePreview() {
    const box = $('quote-preview');
    const txt = box ? box.querySelector('.quote-preview-text') : null;
    if (!box) return;
    if (pendingQuote) {
      box.hidden = false;
      if (txt) txt.textContent = pendingQuote.text;
    } else {
      box.hidden = true;
      if (txt) txt.textContent = '';
    }
    // 引了一段话也算「有内容」，按钮不该再是「继续」
    paintSend();
  }
  const quotePreviewX = $('quote-preview-x');
  if (quotePreviewX) quotePreviewX.addEventListener('click', () => {
    pendingQuote = null;
    renderQuotePreview();
  });

  // 点击引用块：先到服务端按时间戳取原文前后文，再渲染并滚动高亮。
  // 不依赖前端已经「翻到」哪里，直接定位，避免出现「看到的还是另一段对话」。
  async function locateQuotedMessage(quoteTs) {
    if (!quoteTs) return;
    try {
      const r = await fetch(BASE + '/current?around=' + encodeURIComponent(quoteTs) + '&pad=30', { cache: 'no-store' });
      if (!r.ok) return;
      const d = await r.json();
      if (!d || !Array.isArray(d.messages)) return;
      const targetIdx = d.messages.findIndex((m) => m && String(m.ts) === String(quoteTs));
      if (targetIdx < 0) return;
      // 用服务端返回的上下文替换当前历史，保证用户看到的就是这条原文所在的那一段
      S.history = d.messages;
      S.total = d.total || S.history.length;
      S.hasMore = true;
      renderAll(false);
      // 渲染完成后再定位到目标行
      requestAnimationFrame(() => {
        const target = list.querySelector('.row[data-ts="' + CSS.escape(String(quoteTs)) + '"]');
        if (target) {
          target.scrollIntoView({ behavior: 'smooth', block: 'center' });
          target.classList.add('locate-flash');
          setTimeout(() => target.classList.remove('locate-flash'), 1800);
        }
      });
    } catch {}
  }

  // ---------- 设置 ----------
  $('gear').addEventListener('click', () => {
    renderMem();
    updateUsage();
    renderThreads();
    renderEpisodes();
    renderFacts();
    panel.classList.add('open');
    try { loadCredit(false); } catch {}
  });
  panel.addEventListener('click', (e) => { if (e.target === panel) panel.classList.remove('open'); });
  $('save').addEventListener('click', () => panel.classList.remove('open'));
  const closePanel = $('close-panel');
  if (closePanel) closePanel.addEventListener('click', () => panel.classList.remove('open'));

  // 记忆区块折叠开关（默认全部收起）
  function bindFoldToggle(toggleId, bodyId) {
    const t = $(toggleId);
    const b = $(bodyId);
    if (t && b) {
      t.addEventListener('click', () => {
        const open = b.hidden;
        b.hidden = !open;
        t.classList.toggle('open', open);
      });
    }
  }
  bindFoldToggle('mem-toggle', 'mem-body');
  bindFoldToggle('episodes-toggle', 'episodes-body');
  bindFoldToggle('facts-toggle', 'facts-body');
  bindFoldToggle('body-toggle', 'body-body');
  bindFoldToggle('model-toggle', 'model-body');
  bindFoldToggle('credit-toggle', 'credit-body');
  bindFoldToggle('credit-get-toggle', 'credit-get-body');

  // ---------- 积分看板：设置里随时看剩余积分 + 阈值提醒（只读，不消耗模型积分） ----------
  function creditHint(t) {
    const p = document.createElement('p');
    p.className = 'hint'; p.style.margin = '0'; p.textContent = t;
    return p;
  }
  function renderCredit(d) {
    const main = $('credit-main'), tag = $('credit-tag'), alertEl = $('credit-alert');
    if (!main) return;
    const b = d.balance || {};
    main.textContent = '';
    if (b.error === 'no_token') {
      main.appendChild(creditHint('还没有令牌：把网页里的 airrelay_token 粘到下面保存。'));
      if (tag) tag.textContent = '—';
    } else if (b.error === 'token_expired') {
      main.appendChild(creditHint('令牌过期了（有效期约 24 小时）：重新从网页复制 airrelay_token 粘到下面保存。'));
      if (tag) tag.textContent = '过期';
    } else if (b.error) {
      main.appendChild(creditHint('余额读取失败：' + b.error));
      if (tag) tag.textContent = '—';
    } else {
      if (tag) tag.textContent = Number(b.remaining).toFixed(0);
      const big = document.createElement('div'); big.className = 'credit-big';
      const bEl = document.createElement('b'); bEl.textContent = Number(b.remaining).toFixed(2);
      const sEl = document.createElement('span'); sEl.textContent = '剩余积分';
      big.append(bEl, sEl); main.appendChild(big);
      const sub = document.createElement('div'); sub.className = 'credit-sub';
      sub.textContent = [
        b.name,
        '已用 ' + Number(b.used || 0).toFixed(2) + ' / ' + Number(b.limit || 0),
        b.resetAt ? '下次重置 ' + new Date(b.resetAt).toLocaleString() : '',
      ].filter(Boolean).join(' · ');
      main.appendChild(sub);
    }
    const a = d.alert || {};
    if (alertEl) {
      alertEl.textContent = '';
      alertEl.classList.toggle('credit-alert-on', !!a.below);
      if (a.below) {
        alertEl.textContent = '⚠ 剩余积分已低于阈值 ' + a.threshold + (a.alerted ? '，已发出提醒' : '（之前已提醒过）');
      } else if (Number(a.threshold) > 0) {
        alertEl.textContent = '当前高于提醒阈值 ' + a.threshold + '，低于时会提醒';
      } else {
        alertEl.textContent = '提醒已关闭（阈值 0）';
      }
    }
    const thInp = $('credit-threshold');
    if (thInp && document.activeElement !== thInp && d.threshold != null) thInp.value = d.threshold;
    const acc = d.account || {};
    const baseInp = $('credit-base'), emailInp = $('credit-email');
    // 只在输入框为空时才回填默认值：面板每 15 秒刷新一次积分，不能把用户正在改的网址/邮箱冲掉
    if (baseInp && acc.base && !String(baseInp.value || '').trim()) baseInp.value = acc.base;
    if (emailInp && acc.email && !String(emailInp.value || '').trim()) emailInp.value = acc.email;
    const pwInp = $('credit-password');
    if (pwInp && acc.hasPassword) pwInp.placeholder = 'tmai 密码（已存过，留空沿用）';
  }
  async function loadCredit(force) {
    try {
      const r = await fetch(BASE + '/credit' + (force ? '?force=1' : ''));
      if (!r.ok) throw new Error('http ' + r.status);
      renderCredit(await r.json());
    } catch (e) {
      const main = $('credit-main');
      if (main) main.textContent = '积分读取失败';
    }
  }
  const creditRefreshBtn = $('credit-refresh');
  if (creditRefreshBtn) creditRefreshBtn.addEventListener('click', () => loadCredit(true));
  const creditTokenSave = $('credit-token-save');
  if (creditTokenSave) creditTokenSave.addEventListener('click', async () => {
    const inp = $('credit-token');
    const tok = String((inp && inp.value) || '').trim();
    if (!tok) return;
    try {
      const r = await fetch(BASE + '/credit-token', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: tok }),
      });
      if (r.ok) { if (inp) inp.value = ''; await loadCredit(true); }
    } catch {}
  });
  const creditLoginBtn = $('credit-login');
  if (creditLoginBtn) creditLoginBtn.addEventListener('click', async () => {
    const msg = $('credit-login-msg');
    const val = (id) => String((($(id) && $(id).value) || '')).trim();
    const body = { base: val('credit-base'), email: val('credit-email'), password: String((($('credit-password') && $('credit-password').value) || '')) };
    if (msg) msg.textContent = '正在登录…';
    try {
      const r = await fetch(BASE + '/credit-login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const d = await r.json().catch(() => null);
      if (d && d.ok) {
        if ($('credit-password')) $('credit-password').value = '';
        if ($('credit-base') && d.account && d.account.base) $('credit-base').value = d.account.base;
        if ($('credit-email') && d.account && d.account.email) $('credit-email').value = d.account.email;
        const bal = d.balance || {};
        if (msg) msg.textContent = bal.error ? ('登录成功，但读余额失败：' + bal.error) : ('登录成功，剩余积分 ' + Number(bal.remaining).toFixed(2));
        renderCredit(d);
      } else if (msg) {
        msg.textContent = '没成功：' + ((d && d.error) || ('http ' + r.status));
      }
    } catch (e) { if (msg) msg.textContent = '请求失败：' + ((e && e.message) || e); }
  });
  const creditThresholdSave = $('credit-threshold-save');
  if (creditThresholdSave) creditThresholdSave.addEventListener('click', async () => {
    const inp = $('credit-threshold');
    const v = Number(String((inp && inp.value) || '').trim());
    if (!Number.isFinite(v) || v < 0) return;
    try {
      const r = await fetch(BASE + '/credit-threshold', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ threshold: v }),
      });
      if (r.ok) { renderCredit(await r.json()); if (inp) inp.blur(); }
    } catch {}
  });
  const creditToggle = $('credit-toggle');
  if (creditToggle) creditToggle.addEventListener('click', () => {
    setTimeout(() => { const cb = $('credit-body'); if (cb && !cb.hidden) loadCredit(false); }, 0);
  });
  // 设置面板开着且积分区展开时每 15 秒刷一次（只查网页接口，不消耗积分）
  setInterval(() => {
    const cb = $('credit-body');
    if (panel.classList.contains('open') && cb && !cb.hidden) loadCredit(false);
  }, 15000);

  // ---------- 聊天页顶部积分提醒条：低于阈值时手机/电脑都能看到 ----------
  let creditWarnKey = '';
  let creditWarnDismissed = '';
  function updateCreditBanner(d) {
    const box = $('credit-warn'), txt = $('credit-warn-text');
    if (!box || !txt) return;
    const a = (d && d.alert) || {}, b = (d && d.balance) || {};
    if (!a.below || b.error) {
      box.hidden = true;
      if (!a.below) creditWarnDismissed = '';
      return;
    }
    const key = String(a.alertedAt || 0) + ':' + a.threshold;
    creditWarnKey = key;
    if (creditWarnDismissed === key) { box.hidden = true; return; }
    txt.textContent = '⚠ 中继站剩余积分 ' + Number(b.remaining).toFixed(2) + '，低于提醒阈值 ' + a.threshold;
    box.hidden = false;
    if (a.alerted && navigator.vibrate) { try { navigator.vibrate([200, 100, 200]); } catch {} }
  }
  async function checkCreditBanner() {
    try {
      const r = await fetch(BASE + '/credit', { cache: 'no-store' });
      if (!r.ok) return;
      updateCreditBanner(await r.json());
    } catch {}
  }
  const creditWarnX = $('credit-warn-x');
  if (creditWarnX) creditWarnX.addEventListener('click', () => {
    const box = $('credit-warn');
    if (box) box.hidden = true;
    creditWarnDismissed = creditWarnKey;
  });
  // ---------- 顶部系统提示条（如：中继 GPT 贵通道，自动切到小咪 pro 顶着） ----------
  function showSysNotice(text) {
    const box = $('sys-notice'), txt = $('sys-notice-text');
    if (!box || !txt || !text) return;
    txt.textContent = text;
    box.hidden = false;
  }
  const sysNoticeX = $('sys-notice-x');
  if (sysNoticeX) sysNoticeX.addEventListener('click', () => {
    const box = $('sys-notice');
    if (box) box.hidden = true;
  });
  // 页面可见时每分钟查一次（服务端余额缓存 45s，纯查询不消耗积分）；切回前台也立刻查
  setInterval(() => { if (!document.hidden) checkCreditBanner(); }, 60000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkCreditBanner(); });
  checkCreditBanner();

  // 模型切换（pro / flash / gpt）：服务端 mapModel 按当前通道映射成该通道的模型；左上角名字固定显示「小咪」
  const modelRadios = document.querySelectorAll('input[name="model"]');
  const modelTag = $('model-tag');
  const whoEl = $('who');
  const whoMenu = $('who-menu');
  const MODEL_TAGS = {
    'deepseek-v4-pro': 'pro',
    'deepseek-flash': 'flash',
    'gpt-6.3-astra': 'gpt',
    'claude-fable-5-1': 'fable',
  };
  function modelShortTag(m) {
    const id = String(m || '');
    return MODEL_TAGS[id] || (/\bpro\b/i.test(id) ? 'pro' : /\bflash\b/i.test(id) ? 'flash' : id || 'pro');
  }
  function isProModel(m) {
    return modelShortTag(m) === 'pro';
  }
  function syncModelUI() {
    modelRadios.forEach((el) => { el.checked = (el.value === S.model); });
    const isGpt = S.model === 'gpt-6.3-astra';
    const effortBox = $('gpt-effort-box');
    if (effortBox) effortBox.hidden = !isGpt;
    document.querySelectorAll('input[name="gpt-effort"]').forEach((el) => { el.checked = (el.value === S.gptReasoningEffort); });
    if (modelTag) modelTag.textContent = S.model || 'deepseek-v4-pro';
    if (whoEl) {
      whoEl.textContent = '小咪';
      whoEl.title = '点一下切换模型（当前 ' + (S.model || 'deepseek-v4-pro') + '）';
    }
    if (whoMenu) {
      whoMenu.querySelectorAll('button[data-model]').forEach((btn) => {
        btn.classList.toggle('current', btn.dataset.model === S.model);
      });
    }
  }
  let modelBusy = false;
  async function switchModel(model) {
    if (modelBusy) return;
    modelBusy = true;
    try {
      const r = await fetch(BASE + '/model', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model }),
      });
      if (r.ok) S.model = model;
      else throw new Error('http ' + r.status);
    } catch (e) {
      setStatus('模型没切过去，再试一次', false);
    } finally {
      modelBusy = false;
      syncModelUI();
    }
  }
  modelRadios.forEach((el) => {
    el.addEventListener('change', async () => {
      if (!el.checked) return;
      await switchModel(el.value);
    });
  });
  // GPT 的思考档位（只对 GPT 生效，pro/flash 不受影响）
  document.querySelectorAll('input[name="gpt-effort"]').forEach((el) => {
    el.addEventListener('change', async () => {
      if (!el.checked) return;
      const v = el.value;
      try {
        const r = await fetch(BASE + '/tune', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ gptReasoningEffort: v }),
        });
        if (!r.ok) throw new Error('http ' + r.status);
        S.gptReasoningEffort = v;
        setStatus('GPT 档位：' + v, false);
      } catch (e) {
        setStatus('档位没保存成功', false);
      }
      syncModelUI();
    });
  });

  // 左上角名字：点一下弹出小框，选模型（只显示模型名），模型跟着切
  function closeWhoMenu() {
    if (whoMenu && !whoMenu.hidden) whoMenu.hidden = true;
  }
  if (whoEl && whoMenu) {
    whoEl.addEventListener('click', (e) => {
      e.stopPropagation();
      if (modelBusy) return;
      if (whoMenu.hidden) {
        whoMenu.hidden = false;
        syncModelUI();
      } else {
        closeWhoMenu();
      }
    });
    whoMenu.addEventListener('click', async (e) => {
      e.stopPropagation();
      const btn = e.target.closest('button[data-model]');
      if (!btn) return;
      closeWhoMenu();
      if (btn.dataset.model === S.model) return;
      await switchModel(btn.dataset.model);
    });
    document.addEventListener('click', closeWhoMenu);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeWhoMenu(); });
  }

  // 自动朗读开关
  const apEl = $('autoplay');
  if (apEl) {
    apEl.checked = autoPlay;
    apEl.addEventListener('change', () => {
      autoPlay = apEl.checked;
      write('companion.autoplay', autoPlay);
      if (autoPlay) unlockAudio();
      else stopAllTts();
    });
  }

  // 说话音量滑块：纯前端增益（Web Audio），拖动即时生效，不用重新生成语音
  const volEl = $('tts-vol');
  const volVal = $('tts-vol-val');
  if (volEl) {
    volEl.value = String(Math.round(ttsVol * 100));
    if (volVal) volVal.textContent = volEl.value + '%';
    volEl.addEventListener('input', () => {
      applyTtsVol(Number(volEl.value) / 100);
      if (volVal) volVal.textContent = volEl.value + '%';
    });
  }
  const volTest = $('tts-vol-test');
  if (volTest) {
    volTest.addEventListener('click', () => {
      resumeTtsCtx();
      playOne('这样呢，听得清楚吗？', null, null);
    });
  }

  // 联动身体开关：写 localStorage 同步给前端，并写服务端口令（tune.json.bodySync），
  // 这样后端也能在每轮聊天时据此决定是否驱动小小白。
  const bodyEl = $('bodysync');
  // 把「身体」设置（开关 + 类型）同步到服务端，后端每轮据此驱动对应身体。
  function syncBodySettings() {
    fetch(BASE + '/tune', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bodySync, bodyType }),
    }).catch(() => {});
  }
  if (bodyEl) {
    bodyEl.checked = bodySync;
    bodyEl.addEventListener('change', () => {
      bodySync = bodyEl.checked;
      write('companion.bodySync', bodySync);
      syncBodySettings();
    });
  }
  const bodyRadios = document.querySelectorAll('input[name="bodytype"]');
  if (bodyRadios.length) {
    bodyRadios.forEach((r) => {
      r.checked = r.value === bodyType;
      r.addEventListener('change', () => {
        if (!r.checked) return;
        bodyType = r.value;
        write('companion.bodyType', bodyType);
        syncBodySettings();
      });
    });
  }

  // 聊天背景图：上传到服务端同步，应用到聊天窗口 + 全页背景
  const bgToggle = $('bg-toggle');
  const bgBody = $('bg-body');
  if (bgToggle && bgBody) {
    bgToggle.addEventListener('click', () => {
      const open = bgBody.hidden;
      bgBody.hidden = !open;
      bgToggle.classList.toggle('open', open);
    });
  }
  function applyBackground(url) {
    const phone = document.querySelector('.phone');
    if (url) {
      if (phone) {
        phone.style.backgroundImage = 'url("' + url + '")';
        phone.style.backgroundSize = 'cover';
        phone.style.backgroundPosition = 'center';
        phone.style.backgroundRepeat = 'no-repeat';
      }
      document.body.classList.add('has-chat-bg');
      document.body.style.backgroundImage = 'url("' + url + '")';
    } else {
      if (phone) {
        phone.style.backgroundImage = '';
        phone.style.backgroundSize = '';
        phone.style.backgroundPosition = '';
        phone.style.backgroundRepeat = '';
      }
      document.body.classList.remove('has-chat-bg');
      document.body.style.backgroundImage = '';
    }
    const prev = $('bg-preview');
    if (prev) {
      if (url) {
        prev.hidden = false;
        prev.innerHTML = '';
        const img = document.createElement('img');
        img.src = url;
        prev.appendChild(img);
      } else {
        prev.hidden = true;
        prev.innerHTML = '';
      }
    }
  }
  // 启动时从服务端拉取背景
  (async () => {
    try {
      const r = await fetch(BASE + '/chat-bg', { cache: 'no-store' });
      if (r.ok) {
        const d = await r.json();
        if (d && d.hash) applyBackground(BASE + '/img/' + d.hash);
      }
    } catch {}
  })();
  const bgUploadBtn = $('bg-upload');
  const bgFileInput = $('bg-file');
  if (bgUploadBtn && bgFileInput) {
    bgUploadBtn.addEventListener('click', () => bgFileInput.click());
    bgFileInput.addEventListener('change', async () => {
      const file = bgFileInput.files && bgFileInput.files[0];
      if (!file || !file.type.startsWith('image/')) return;
      const url = await compressImage(file);
      if (url) {
        try {
          const r = await fetch(BASE + '/chat-bg', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'set', image: url }),
          });
          if (r.ok) {
            const d = await r.json();
            if (d && d.hash) applyBackground(BASE + '/img/' + d.hash);
          }
        } catch {}
      }
      bgFileInput.value = '';
    });
  }
  const bgClearBtn = $('bg-clear');
  if (bgClearBtn) {
    bgClearBtn.addEventListener('click', () => {
      try {
        fetch(BASE + '/chat-bg', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'clear' }),
        }).then(() => applyBackground(''));
      } catch {}
      applyBackground('');
    });
  }
  // 背景缩放与位置微调（存 localStorage）
  const BG_SET_KEY = 'companion.chatBgSettings.v1';
  function applyBgSettings() {
    const s = read(BG_SET_KEY, { scale: 135, pos: 62, posy: 50 });
    const scale = Number(s.scale) || 135;
    const pos = Number(s.pos) || 62;
    const posy = Number(s.posy) || 50;
    document.body.style.setProperty('--bg-scale', scale + '%');
    document.body.style.setProperty('--bg-pos', pos + '% ' + posy + '%');
    const sv = $('bg-scale-val');
    const pv = $('bg-pos-val');
    const pyv = $('bg-posy-val');
    const sl = $('bg-scale');
    const pl = $('bg-pos');
    const pyl = $('bg-posy');
    if (sv) sv.textContent = scale + '%';
    if (pv) pv.textContent = pos + '%';
    if (pyv) pyv.textContent = posy + '%';
    if (sl) sl.value = scale;
    if (pl) pl.value = pos;
    if (pyl) pyl.value = posy;
  }
  applyBgSettings();
  const bgScaleEl = $('bg-scale');
  if (bgScaleEl) bgScaleEl.addEventListener('input', () => {
    const scale = Number(bgScaleEl.value) || 135;
    const s = read(BG_SET_KEY, { scale: 135, pos: 62, posy: 50 });
    s.scale = scale;
    write(BG_SET_KEY, s);
    applyBgSettings();
  });
  const bgPosEl = $('bg-pos');
  if (bgPosEl) bgPosEl.addEventListener('input', () => {
    const pos = Number(bgPosEl.value) || 62;
    const s = read(BG_SET_KEY, { scale: 135, pos: 62, posy: 50 });
    s.pos = pos;
    write(BG_SET_KEY, s);
    applyBgSettings();
  });
  const bgPosyEl = $('bg-posy');
  if (bgPosyEl) bgPosyEl.addEventListener('input', () => {
    const posy = Number(bgPosyEl.value) || 50;
    const s = read(BG_SET_KEY, { scale: 135, pos: 62, posy: 50 });
    s.posy = posy;
    write(BG_SET_KEY, s);
    applyBgSettings();
  });

  $('new').addEventListener('click', async () => {
    if (S.history.length && !confirm('开一段新的对话？现在这段会存进归档，随时能翻回来。')) return;
    await newThread();
  });

  $('copy').addEventListener('click', async () => {
    if (!S.history.length) return;
    const text = S.history.map((m) => (m.role === 'user' ? '我：' : 'ta：') + m.content).join('\n');
    const btn = $('copy');
    const done = () => {
      btn.textContent = '已复制';
      setTimeout(() => { btn.textContent = '复制对话'; }, 1200);
    };
    try {
      await navigator.clipboard.writeText(text);
      done();
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); done(); } catch {}
      ta.remove();
    }
  });

  $('clear-mem').addEventListener('click', async () => {
    if (!confirm('清空它记住的东西？对话不会删。')) return;
    S.notes = normalizeNotes(EMPTY_NOTES);
    S.clearNotes = true;
    renderMem();
    scheduleSave(100);
  });

  $('reset').addEventListener('click', async () => {
    if (!confirm('清空全部？这段对话和它记住的东西都会从当前这段里删掉（磁盘上的归档还在）。')) return;
    await saveNow();
    S.gen += 1;
    if (ctrl) ctrl.abort();
    S.history = [];
    T.round = null;
    saveRound();
    S.notes = normalizeNotes(EMPTY_NOTES);
    S.clearNotes = true;
    S.threadId = newId();
    S.title = '';
    S.queue = []; S.idx = 0; S.done = true;
    write(LS.hist, []);
    renderAll();
    renderMem();
    await saveNow();
    panel.classList.remove('open');
  });

  // 关页面 / 切走时立刻写一次（sendBeacon 在页面卸载时也能发出去）
  function flush() {
    try {
      const payload = JSON.stringify({
        threadId: S.threadId, title: S.title, notes: S.notes, notesRev: S.notesRev,
        messages: S.history, createdAt: S.createdAt,
      });
      navigator.sendBeacon(BASE + '/save', new Blob([payload], { type: 'application/json' }));
    } catch {}
  }
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush();
  });

  // ---------- 启动 ----------
  (function boot() {
    // 下棋：恢复本地棋局并渲染，绑定新一局按钮
    loadGame();
    renderBoard();
    const gameNewBtn = $('game-new');
    if (gameNewBtn) gameNewBtn.addEventListener('click', resetGame);
    const gameAiFirstBtn = $('game-ai-first');
    if (gameAiFirstBtn) gameAiFirstBtn.addEventListener('click', aiFirst);

    // 便签：恢复上次打开的便签
    const lastMemoId = localStorage.getItem('companion.memo.current') || '';
    if (lastMemoId) M.currentId = lastMemoId;
    loadMemoList(lastMemoId);

    // 画板：恢复画纸列表和当前画纸
    loadDraw();

    // 先用本地缓存立刻上屏，绝不等网络。手机上走 Tailscale 拉一次要好几百毫秒到几秒，
    // 干等着就是那个「空白聊天窗口」。
    const localHist = read(LS.hist, []);
    const localThread = read(LS.thread, '');    S.history = Array.isArray(localHist) ? localHist : [];
    // 先用上次记下的墓碑过滤一遍，避免删掉的消息在首屏闪一下
    setDropped(read(LS.dropped, []));
    S.history = withoutDropped(S.history);
    S.total = S.history.length;
    S.hasMore = false;
    S.notes = normalizeNotes(read(LS.notes, EMPTY_NOTES));
    S.notesRev = read(LS.notesRev, '');
    S.threadId = localThread || newId();
    S.title = S.history.length ? titleOf(S.history) : '';
    // 刷新后恢复「可重生成」状态：最后一句是我说的就有骰子
    try { restoreRound() } catch {}
    renderAll();
    renderMem();
    autosize();
    try { const el = $('ver'); if (el) el.textContent = 'v20261120k'; } catch {}

    // 缓存里的东西先给用户用起来，剩下的在后台补
    let painted = S.history.length > 0;
    const firstPaint = () => {
      if (painted) return;
      painted = true;
      renderAll();
    };
    // 本地一条都没有时，别让页面干瞪眼：给个「正在读取」的提示
    if (!painted) setStatus('读取中…', false);

    (async () => {
      let remote = null;
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 15000);
        remote = await (await fetch(BASE + '/current?limit=300', { cache: 'no-store', signal: ctl.signal })).json();
        clearTimeout(timer);
      } catch {
        // 首屏断网：先显示本地记录，再探活确认一次——蜂窝下首屏 73KB 偶尔慢，
        // 不要一超时就亮「网络断了」，确认探活也不通才进入重连循环。
        if (!painted) setStatus('连不上，先看本地的', false);
        firstPaint();
        probeOnce().then((ok) => { if (!ok) markOffline(); });
        return;
      }
      const remoteOk = remote && Array.isArray(remote.messages) && remote.messages.length;

      if (remoteOk) {
        // 合并服务器和本地（并集），两边都不丢
        // 但先应用墓碑：手机上删掉的，电脑本地缓存里也不能再显示
        setDropped(remote.dropped)
        const merged = withoutDropped(mergeMessages(remote.messages, localHist));
        S.history = merged.length > CACHE_MAX ? merged.slice(-CACHE_MAX) : merged;
        S.total = remote.total || S.history.length;
        S.hasMore = !!remote.hasMore;
        S.notes = normalizeNotes(remote.notes);
        S.notesArchive = Array.isArray(remote.notesArchive) ? remote.notesArchive : [];
        S.notesRev = typeof remote.notesRev === 'string' ? remote.notesRev : '';
        S.threadId = remote.threadId || S.threadId;
        S.title = remote.title || S.title;
        S.createdAt = remote.createdAt;
        write(LS.thread, S.threadId);
        write(LS.hist, S.history.slice(-CACHE_MAX));
        write(LS.notes, S.notes);
        write(LS.notesRev, S.notesRev);
        // 服务器数据到位后重建一次（本地缓存可能不完整）
        try { restoreRound() } catch {}
        renderAll();
        renderMem();
      } else if (!painted) {
        renderAll();
        renderMem();
      }
      setStatus('', false);
      scheduleSave(200);
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 4000);
        const [info, ch] = await Promise.all([
          fetch(BASE + '/info', { cache: 'no-store', signal: ctl.signal }).then((r) => r.json()),
          fetch(BASE + '/channel', { cache: 'no-store', signal: ctl.signal }).then((r) => r.json()).catch(() => null),
        ]);
        clearTimeout(timer);
        if (info && info.historyTurns) S.limit = info.historyTurns;
        if (info && info.model) S.model = info.model;
        if (info && info.gptReasoningEffort) S.gptReasoningEffort = info.gptReasoningEffort;
        const badge = $('who-badge');
        if (badge) badge.hidden = !(ch && ch.provider === 'official');
        syncModelUI();
        updateUsage();
      } catch {}
    })();

    input.focus();
  })();
})();
