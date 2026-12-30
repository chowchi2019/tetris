'use strict';
/*
 * Browser shell for the WASM Tetris core (tetris_core.c -> tetris.wasm).
 * All game logic (board, SRS kicks, spin detection, scoring, DS attack
 * rules, garbage, hold, lock delay, DAS/ARR, gravity) runs in the core;
 * this file does rendering, keyboard/gamepad/touch input and the versus
 * networking (versus.py protocol unchanged).
 *
 * Responsiveness: inputs are timestamped into a queue and applied in
 * order at the start of each animation frame; the core then advances in
 * fixed 1 ms steps (DAS/ARR/gravity/lock delay all tick inside), the
 * gamepad is polled every frame, and rendering reads a fresh snapshot
 * of core state. No setInterval drives game logic (versus sync only).
 *
 * Action prompts (T-SPIN / attack / combo) are shown as a small fading
 * line above the board, never overlaid on the playfield centre.
 */
if (typeof module !== 'undefined' && module.exports &&
    typeof document === 'undefined') {
  module.exports = require('./tetris_logic.js');
}

if (typeof document !== 'undefined') {
  const $ = id => document.getElementById(id);
  const COLS = 10, ROWS = 22, HIDDEN = 2, CELL = 30;
  const TYPES = 'IJLOSTZ';
  const COLORS = {
    I: '#00c8f0', J: '#3050e8', L: '#f08000', O: '#f8d000',
    S: '#28c840', T: '#a838c8', Z: '#e82828', G: '#9898a0',
  };
  const SHAPES = {
    I: [[[0,1],[1,1],[2,1],[3,1]], [[2,0],[2,1],[2,2],[2,3]],
        [[0,2],[1,2],[2,2],[3,2]], [[1,0],[1,1],[1,2],[1,3]]],
    J: [[[0,0],[0,1],[1,1],[2,1]], [[1,0],[2,0],[1,1],[1,2]],
        [[0,1],[1,1],[2,1],[2,2]], [[1,0],[1,1],[0,2],[1,2]]],
    L: [[[2,0],[0,1],[1,1],[2,1]], [[1,0],[1,1],[1,2],[2,2]],
        [[0,1],[1,1],[2,1],[0,2]], [[0,0],[1,0],[1,1],[1,2]]],
    O: [[[1,0],[2,0],[1,1],[2,1]], [[1,0],[2,0],[1,1],[2,1]],
        [[1,0],[2,0],[1,1],[2,1]], [[1,0],[2,0],[1,1],[2,1]]],
    S: [[[1,0],[2,0],[0,1],[1,1]], [[1,0],[1,1],[2,1],[2,2]],
        [[1,1],[2,1],[0,2],[1,2]], [[0,0],[0,1],[1,1],[1,2]]],
    T: [[[1,0],[0,1],[1,1],[2,1]], [[1,0],[1,1],[2,1],[1,2]],
        [[0,1],[1,1],[2,1],[1,2]], [[1,0],[0,1],[1,1],[1,2]]],
    Z: [[[0,0],[1,0],[1,1],[2,1]], [[2,0],[1,1],[2,1],[1,2]],
        [[0,1],[1,1],[1,2],[2,2]], [[1,0],[0,1],[1,1],[0,2]]],
  };
  const HANDLING = { modern: [120, 10], ds: [183, 83], classic: [150, 35] };

  const boardCanvas = $('board'), holdCanvas = $('hold'), nextCanvas = $('next');
  const bctx = boardCanvas.getContext('2d');
  boardCanvas.width = COLS * CELL;
  boardCanvas.height = (ROWS - HIDDEN) * CELL;

  let core = null;
  let started = false, paused = false;
  let showGhost = false;
  let nextCount = 1;
  let DAS = 120, ARR = 10, softMs = 50;
  let best = +(localStorage.getItem('tetris-best') || 0);
  let actionText = '', actionUntil = 0;
  let seenLockSeq = 0;
  const keys = {};
  const inputQueue = [];
  const S = {
    board: [], current: { type: 'T', state: 0, x: 3, y: 0 }, ghostY: 0,
    hold: null, canHold: true, queue: [], score: 0, lines: 0, level: 1,
    spins: 0, pending: 0, gameOver: false, grounded: false, lockTimer: 0,
  };
  const versus = {
    active: false, room: null, player: 0, token: null,
    ready: false, round: 0, localRound: 0, over: false, won: false,
    outbox: [], nextEventId: 1, ack: 0, syncTimer: null, syncing: 0,
    seq: 0, seenEvents: new Set(), opponentBoard: null, statusText: '',
  };

  /* ------------------------------ sound ------------------------------ */
  // Synthesized chiptune SFX (WebAudio, no assets). The context is created
  // on the first user gesture, as browsers require.
  let audioCtx = null, masterGain = null;
  let soundOn = localStorage.getItem('tetris-sound') !== 'off';
  function ensureAudio() {
    if (!soundOn) return;
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      audioCtx = new AC();
      masterGain = audioCtx.createGain();
      masterGain.gain.value = 0.5;
      masterGain.connect(audioCtx.destination);
    }
    if (audioCtx.state === 'suspended') audioCtx.resume();
  }
  function tone(freq, dur, type, vol, delay, slideTo) {
    if (!soundOn || !audioCtx) return;
    const t0 = audioCtx.currentTime + (delay || 0);
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = type || 'square';
    osc.frequency.setValueAtTime(freq, t0);
    if (slideTo) osc.frequency.exponentialRampToValueAtTime(slideTo, t0 + dur);
    gain.gain.setValueAtTime(vol || 0.06, t0);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(gain); gain.connect(masterGain);
    osc.start(t0); osc.stop(t0 + dur + 0.02);
  }
  function noise(dur, vol, delay, freq) {
    if (!soundOn || !audioCtx) return;
    const t0 = audioCtx.currentTime + (delay || 0);
    const len = Math.max(1, Math.floor(audioCtx.sampleRate * dur));
    const buffer = audioCtx.createBuffer(1, len, audioCtx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / len);
    const src = audioCtx.createBufferSource(); src.buffer = buffer;
    const filter = audioCtx.createBiquadFilter();
    filter.type = 'lowpass'; filter.frequency.value = freq || 800;
    const gain = audioCtx.createGain(); gain.gain.value = vol || 0.1;
    src.connect(filter); filter.connect(gain); gain.connect(masterGain);
    src.start(t0);
  }
  const NOTES = { C4: 262, D4: 294, E4: 330, F4: 349, G4: 392, A4: 440,
    B4: 494, C5: 523, D5: 587, E5: 659, G5: 784, A5: 880, C6: 1047 };
  function sfx(name, arg) {
    if (!soundOn) return;
    ensureAudio();
    if (!audioCtx) return;
    switch (name) {
      case 'move': tone(220, 0.03, 'square', 0.015); break;
      case 'rotate': tone(330, 0.05, 'square', 0.03, 0, 440); break;
      case 'hold': tone(NOTES.E4, 0.07, 'triangle', 0.06);
        tone(NOTES.A4, 0.09, 'triangle', 0.06, 0.06); break;
      case 'harddrop': noise(0.09, 0.16, 0, 500);
        tone(90, 0.1, 'sine', 0.12, 0, 55); break;
      case 'lock': noise(0.05, 0.07, 0, 700);
        tone(140, 0.06, 'sine', 0.06, 0, 90); break;
      case 'clear': {
        const scale = [NOTES.C5, NOTES.E5, NOTES.G5, NOTES.C6];
        const n = Math.min(4, Math.max(1, arg || 1));
        for (let i = 0; i < n; i++) tone(scale[i], 0.11, 'square', 0.05, i * 0.055);
        break;
      }
      case 'spin':
        [NOTES.A4, NOTES.C5, NOTES.E5, NOTES.A5].forEach((f, i) =>
          tone(f, 0.1, 'square', 0.055, i * 0.05));
        break;
      case 'tetris':
        [NOTES.C5, NOTES.E5, NOTES.G5, NOTES.C6, NOTES.G5, NOTES.C6]
          .forEach((f, i) => tone(f, 0.13, 'square', 0.06, i * 0.07));
        noise(0.25, 0.05, 0, 3000);
        break;
      case 'perfect':
        [NOTES.C5, NOTES.D5, NOTES.E5, NOTES.G5, NOTES.A5, NOTES.C6]
          .forEach((f, i) => tone(f, 0.16, 'triangle', 0.08, i * 0.08));
        break;
      case 'attack': tone(520, 0.14, 'sawtooth', 0.035, 0, 1040); break;
      case 'incoming': tone(196, 0.16, 'sawtooth', 0.05, 0, 147);
        tone(196, 0.16, 'sawtooth', 0.05, 0.18, 147); break;
      case 'start': tone(NOTES.C5, 0.1, 'square', 0.05);
        tone(NOTES.G5, 0.16, 'square', 0.05, 0.12); break;
      case 'win':
        [NOTES.C5, NOTES.E5, NOTES.G5, NOTES.C6].forEach((f, i) =>
          tone(f, 0.22, 'triangle', 0.09, i * 0.14));
        break;
      case 'lose':
        [NOTES.G4, NOTES.E4, NOTES.C4].forEach((f, i) =>
          tone(f, 0.26, 'triangle', 0.08, i * 0.18));
        break;
    }
  }
  function updateSoundButton() {
    const el = $('btn-sound');
    if (el) el.textContent = soundOn ? '🔊 音效开' : '🔇 音效关';
  }

  function enqueue(fn) { inputQueue.push({ t: performance.now(), fn }); }
  function cellsOf(piece) {
    return SHAPES[piece.type][piece.state].map(
      ([cx, cy]) => [piece.x + cx, piece.y + cy]);
  }

  function refresh() {
    if (!core) return;
    S.board = [];
    for (let y = 0; y < ROWS; y++) {
      const row = [];
      for (let x = 0; x < COLS; x++) {
        const v = core.core_board_cell(x, y);
        row.push(v === 0 ? null : v === 8 ? 'G' : TYPES[v - 1]);
      }
      S.board.push(row);
    }
    S.current = {
      type: TYPES[core.core_cur_type()],
      state: core.core_cur_state(),
      x: core.core_cur_x(), y: core.core_cur_y(),
    };
    S.ghostY = core.core_ghost_y();
    const hold = core.core_hold_type();
    S.hold = hold >= 0 ? TYPES[hold] : null;
    S.canHold = !!core.core_can_hold();
    S.queue = [];
    for (let i = 0; i < 6; i++) {
      const q = core.core_queue_type(i);
      if (q >= 0) S.queue.push(TYPES[q]);
    }
    S.score = core.core_score();
    S.lines = core.core_lines();
    S.level = core.core_level();
    S.spins = core.core_spin_count();
    S.pending = core.core_pending_total();
    S.gameOver = !!core.core_game_over();
    S.grounded = !!core.core_grounded();
    S.lockTimer = core.core_lock_timer();
  }

  function setActionLine(text) {
    actionText = text;
    actionUntil = performance.now() + 1400;
    const el = $('action-line');
    if (el) {
      el.textContent = text;
      el.style.opacity = text ? '1' : '0';
    }
  }

  function processLock() {
    if (!core || core.core_lock_seq() === seenLockSeq) return;
    seenLockSeq = core.core_lock_seq();
    const kind = core.core_ev_spin_kind();
    const spinPiece = TYPES[core.core_ev_spin_piece()];
    const cleared = core.core_ev_cleared();
    const b2bBonus = !!core.core_ev_b2b_bonus();
    const perfect = !!core.core_ev_perfect();
    const combo = core.core_ev_combo();

    const names = ['', 'SINGLE', 'DOUBLE', 'TRIPLE', 'TETRIS'];
    let text = '';
    if (kind === 1) text = 'T-SPIN' + (cleared ? ' ' + names[cleared] : '');
    else if (kind === 2) {
      text = spinPiece + '-SPIN' + (cleared ? ' ' + names[cleared] : '') + ' (MINI)';
    } else if (cleared) text = names[cleared];
    if (b2bBonus && text) text = 'B2B ' + text;
    if (perfect) text += (text ? ' · ' : '') + 'PERFECT CLEAR';
    if (combo > 0 && cleared > 0) text += ' · COMBO x' + combo;

    if (perfect) sfx('perfect');
    else if (cleared === 4) sfx('tetris');
    else if (kind && cleared > 0) sfx('spin');
    else if (cleared > 0) sfx('clear', cleared);
    else sfx('lock');

    if (perfect || cleared === 4 || (kind && cleared >= 2)) rumble(0.45, 0.3, 160);
    else if (cleared >= 2 || (kind && cleared === 1)) rumble(0.25, 0.18, 100);
    else if (cleared === 1) rumble(0.1, 0.1, 50);

    if (versus.active && !versus.over) {
      const attackRaw = core.core_ev_attack_raw();
      const attack = core.core_ev_attack_send();
      const cancelled = core.core_ev_cancelled();
      if (attackRaw > 0) {
        const note = cancelled
          ? `送${attack}行（抵消${cancelled}）` : `送${attack}行`;
        text = text ? text + ' · ' + note : note;
      }
      if (attack > 0) {
        sfx('attack');
        queueVersusEvent({
          type: 'attack', lines: attack,
          hole: Math.floor(Math.random() * COLS),
        });
      }
    }
    if (text) setActionLine(text);

    if (S.score > best) {
      best = S.score;
      localStorage.setItem('tetris-best', String(best));
    }
    if (versus.active) {
      if (S.gameOver && !versus.over) {
        rumble(0.5, 0.5, 300);
        sfx('lose');
        versus.over = true;
        versus.won = false;
        versus.ready = false;
        queueVersusEvent({ type: 'lose' });
        setVersusStatus('你输了 😢 点「再来一局」等对方确认');
        showRematch(true);
      }
      syncVersus();
    }
  }

  function afterCore() {
    refresh();
    processLock();
    updatePanel();
  }

  function reset(seed) {
    if (!core) return;
    core.core_set_versus(versus.active ? 1 : 0);
    core.core_reset(seed == null
      ? (Math.random() * 4294967296) >>> 0 : seed >>> 0);
    started = true;
    paused = false;
    seenLockSeq = core.core_lock_seq();
    setActionLine('');
    afterCore();
  }

  /* ------------------------------ versus ------------------------------ */
  const VERSUS_API = 'cgi-bin/versus.py';

  function setVersusStatus(text) {
    versus.statusText = text;
    const el = $('versus-status');
    if (el) el.textContent = text;
  }
  function showRematch(show) {
    const el = $('btn-rematch');
    if (el) el.style.display = show ? '' : 'none';
  }
  function queueVersusEvent(event) {
    event.id = versus.nextEventId++;
    versus.outbox.push(event);
  }
  function snapshotBoard() {
    refresh();
    const grid = S.board.slice(HIDDEN).map(row => row.map(c => c || '.'));
    if (started && !S.gameOver) {
      for (const [x, y] of cellsOf(S.current)) {
        if (y >= HIDDEN && y < ROWS && x >= 0 && x < COLS) {
          grid[y - HIDDEN][x] = S.current.type;
        }
      }
    }
    return grid.map(row => row.join('')).join('');
  }
  async function versusRequest(body) {
    const response = await fetch(VERSUS_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return response.json();
  }
  async function createRoom() {
    setVersusStatus('正在创建房间…');
    try {
      const data = await versusRequest({ action: 'create' });
      if (!data.ok) throw new Error(data.error || 'create failed');
      enterRoom(data);
      setVersusStatus('房间 ' + data.room + ' 已创建，把链接发给对方，等对方加入…');
    } catch (err) {
      setVersusStatus('创建房间失败：' + err.message);
    }
  }
  async function joinRoom(code) {
    setVersusStatus('正在加入房间 ' + code + '…');
    try {
      const savedToken = sessionStorage.getItem('tetris-room-' + code);
      const data = await versusRequest({
        action: 'join', room: code, token: savedToken || undefined,
      });
      if (!data.ok) throw new Error(data.error || 'join failed');
      enterRoom(data);
      setVersusStatus('已加入房间 ' + data.room + '，马上开始…');
    } catch (err) {
      setVersusStatus('加入失败：' + err.message);
    }
  }
  function enterRoom(data) {
    versus.active = true;
    versus.room = data.room;
    versus.player = data.player;
    versus.token = data.token;
    sessionStorage.setItem('tetris-room-' + data.room, data.token);
    versus.ready = true;
    versus.over = false;
    versus.won = false;
    versus.round = data.round;
    versus.localRound = 0;
    versus.outbox = [];
    versus.nextEventId = 1;
    versus.ack = 0;
    versus.seq = 0;
    versus.seenEvents = new Set();
    versus.opponentBoard = null;
    started = false;
    if (core) {
      core.core_set_versus(1);
      core.core_idle((Math.random() * 4294967296) >>> 0);
      seenLockSeq = core.core_lock_seq();
    }
    showRematch(false);
    const link = location.origin + location.pathname + '?room=' + data.room;
    const linkEl = $('room-link');
    if (linkEl) { linkEl.value = link; linkEl.style.display = ''; }
    history.replaceState(null, '', '?room=' + data.room);
    if (versus.syncTimer) clearInterval(versus.syncTimer);
    versus.syncTimer = setInterval(syncVersus, 300);
    syncVersus();
    afterCore();
  }
  async function summonBot() {
    ensureAudio();
    if (!versus.active || !versus.room) {
      setVersusStatus('先创建对战房间，再召唤 Muse bot 🤖');
      return;
    }
    const paceEl = $('bot-pace');
    const pace = paceEl ? paceEl.value : '900';
    setVersusStatus('正在召唤 Muse bot（' + pace + 'ms/块）…');
    try {
      const response = await fetch(
        'cgi-bin/bot.py?room=' + versus.room + '&pace=' + pace);
      const data = await response.json();
      if (!data.ok) throw new Error(data.error || 'summon failed');
      setVersusStatus(data.already
        ? 'Muse bot 已经在房间里了 🤖'
        : 'Muse bot 已召唤（' + pace + 'ms/块），等它进房…');
      sfx('start');
    } catch (err) {
      setVersusStatus('召唤 bot 失败：' + err.message);
    }
  }
  function leaveVersus() {
    versus.active = false;
    versus.ready = false;
    if (core) core.core_set_versus(0);
    if (versus.syncTimer) clearInterval(versus.syncTimer);
    versus.syncTimer = null;
    setVersusStatus('');
    showRematch(false);
  }
  async function syncVersus() {
    if (!versus.active || versus.syncing >= 3 || !core) return;
    versus.syncing++;
    try {
      const data = await versusRequest({
        action: 'sync',
        room: versus.room,
        player: versus.player,
        token: versus.token,
        ready: versus.ready,
        ack: versus.ack,
        seq: ++versus.seq,
        round: versus.localRound,
        events: versus.outbox,
        state: {
          board: snapshotBoard(),
          score: S.score, lines: S.lines,
          alive: !S.gameOver,
          pending: S.pending,
        },
      });
      if (!data.ok) {
        setVersusStatus('对战连接出错：' + (data.error || 'unknown'));
        return;
      }
      if (data.ackClientEvent) {
        versus.outbox = versus.outbox.filter(e => e.id > data.ackClientEvent);
      }
      if (data.opponentState) versus.opponentBoard = data.opponentState.board;

      for (const event of data.events || []) {
        versus.ack = Math.max(versus.ack, event.id);
        if (versus.seenEvents.has(event.id)) continue;
        versus.seenEvents.add(event.id);
        if (event.round !== versus.round && versus.localRound !== 0) continue;
        if (event.type === 'attack' && !versus.over) {
          core.core_add_pending(event.lines, event.hole || 0);
          rumble(0.35, 0.25, 120);
          sfx('incoming');
        } else if (event.type === 'lose' && !versus.over) {
          rumble(0.3, 0.45, 250);
          sfx('win');
          versus.over = true;
          versus.won = true;
          versus.ready = false;
          core.core_force_game_over();
          setVersusStatus('你赢了 🎉 点「再来一局」等对方确认');
          showRematch(true);
        }
      }

      if (data.status === 'waiting') {
        setVersusStatus(data.opponentJoined
          ? '对方已加入，准备开始…'
          : '房间 ' + versus.room + '，等对方打开链接加入…');
      } else if (data.status === 'playing' && versus.localRound !== data.round) {
        versus.round = data.round;
        versus.localRound = data.round;
        versus.over = false;
        versus.won = false;
        versus.ack = 0;
        versus.outbox = [];
        versus.nextEventId = 1;
        versus.seenEvents = new Set();
        showRematch(false);
        const offset = data.serverNow * 1000 - Date.now();
        const delay = Math.max(0, data.startAt * 1000 - offset - Date.now());
        const seed = data.seed;
        setVersusStatus('对战开始！');
        sfx('start');
        setTimeout(() => { if (versus.active) reset(seed); }, delay);
      } else if (data.status === 'playing' && !versus.over &&
                 data.opponentLastSeenAgo != null &&
                 data.opponentLastSeenAgo > 12 && started) {
        versus.over = true;
        versus.won = true;
        versus.ready = false;
        core.core_force_game_over();
        sfx('win');
        queueVersusEvent({ type: 'finished' });
        setVersusStatus('对方掉线，你赢了 🎉');
        showRematch(true);
      }
      afterCore();
    } catch (err) {
      // Transient network errors are fine; the next poll retries.
    } finally {
      versus.syncing--;
    }
  }

  /* ------------------------------ rendering ------------------------------ */
  function shade(hex, factor) {
    const n = parseInt(hex.slice(1), 16);
    const r = Math.min(255, Math.round(((n >> 16) & 255) * factor));
    const g = Math.min(255, Math.round(((n >> 8) & 255) * factor));
    const b = Math.min(255, Math.round((n & 255) * factor));
    return `rgb(${r},${g},${b})`;
  }
  function drawCell(ctx, x, y, size, color, alpha) {
    ctx.save();
    ctx.globalAlpha = alpha == null ? 1 : alpha;
    const px = x * size, py = y * size;
    const edge = Math.max(2, Math.round(size * 0.14));
    ctx.fillStyle = shade(color, 0.55);
    ctx.fillRect(px, py, size, size);
    ctx.fillStyle = shade(color, 1.45);
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.lineTo(px + size, py);
    ctx.lineTo(px + size - edge, py + edge);
    ctx.lineTo(px + edge, py + edge);
    ctx.lineTo(px + edge, py + size - edge);
    ctx.lineTo(px, py + size);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = color;
    ctx.fillRect(px + edge, py + edge, size - 2 * edge, size - 2 * edge);
    ctx.fillStyle = shade(color, 1.25);
    const inner = size - 2 * edge;
    ctx.fillRect(px + edge + inner * 0.18, py + edge + inner * 0.18,
                 inner * 0.64, inner * 0.64);
    if (size >= 16) {
      ctx.fillStyle = 'rgba(255,255,255,.85)';
      ctx.fillRect(px + edge + 2, py + edge + 2, 3, 3);
    }
    ctx.restore();
  }
  function drawPreview(canvas, type, alpha, list) {
    const size = 18;
    const types = list || (type ? [type] : []);
    const w = 4 * size, h = Math.max(1, types.length) * 3 * size;
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    types.forEach((t, i) => {
      const cells = SHAPES[t][0];
      const minX = Math.min(...cells.map(c => c[0]));
      const maxX = Math.max(...cells.map(c => c[0]));
      const minY = Math.min(...cells.map(c => c[1]));
      const offX = (4 - (maxX - minX + 1)) / 2 - minX;
      for (const [cx, cy] of cells) {
        drawCell(ctx, cx + offX, cy - minY + i * 3 + 0.5, size, COLORS[t], alpha);
      }
    });
  }
  function drawOpponent() {
    const canvas = $('opponent');
    if (!canvas) return;
    const size = 11;
    if (canvas.width !== COLS * size) canvas.width = COLS * size;
    if (canvas.height !== (ROWS - HIDDEN) * size) {
      canvas.height = (ROWS - HIDDEN) * size;
    }
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#101018';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const snapshot = versus.opponentBoard;
    if (!snapshot) return;
    for (let y = 0; y < ROWS - HIDDEN; y++) {
      for (let x = 0; x < COLS; x++) {
        const cell = snapshot[y * COLS + x];
        if (cell && cell !== '.') {
          drawCell(ctx, x, y, size, COLORS[cell] || '#888');
        }
      }
    }
  }
  function updatePanel() {
    $('score').textContent = S.score;
    $('best').textContent = best;
    $('lines').textContent = S.lines;
    $('level').textContent = S.level;
    $('spins').textContent = S.spins;
    const pendingEl = $('pending');
    if (pendingEl) pendingEl.textContent = S.pending;
    drawPreview(holdCanvas, S.hold, S.canHold ? 1 : 0.35);
    drawPreview(nextCanvas, null, 1, S.queue.slice(0, nextCount));
    drawOpponent();
  }
  function draw() {
    bctx.fillStyle = document.body.classList.contains('ds')
      ? '#182038' : '#101018';
    bctx.fillRect(0, 0, boardCanvas.width, boardCanvas.height);
    bctx.strokeStyle = 'rgba(255,255,255,.09)';
    for (let x = 1; x < COLS; x++) {
      bctx.beginPath(); bctx.moveTo(x * CELL, 0);
      bctx.lineTo(x * CELL, boardCanvas.height); bctx.stroke();
    }
    for (let y = 1; y < ROWS - HIDDEN; y++) {
      bctx.beginPath(); bctx.moveTo(0, y * CELL);
      bctx.lineTo(boardCanvas.width, y * CELL); bctx.stroke();
    }
    for (let y = HIDDEN; y < ROWS; y++) {
      for (let x = 0; x < COLS; x++) {
        const cell = S.board[y] && S.board[y][x];
        if (cell) drawCell(bctx, x, y - HIDDEN, CELL, COLORS[cell]);
      }
    }
    if (started && !S.gameOver) {
      if (showGhost && S.ghostY !== S.current.y) {
        const ghost = { ...S.current, y: S.ghostY };
        for (const [x, y] of cellsOf(ghost)) {
          if (y >= HIDDEN) {
            bctx.strokeStyle = COLORS[S.current.type];
            bctx.globalAlpha = 0.45;
            bctx.strokeRect(x * CELL + 2, (y - HIDDEN) * CELL + 2,
                            CELL - 4, CELL - 4);
            bctx.globalAlpha = 1;
          }
        }
      }
      const lockAlpha = (S.grounded && S.lockTimer > 200)
        ? (Math.floor(performance.now() / 120) % 2 ? 0.45 : 1)
        : 1;
      for (const [x, y] of cellsOf(S.current)) {
        if (y >= HIDDEN) {
          drawCell(bctx, x, y - HIDDEN, CELL, COLORS[S.current.type], lockAlpha);
        }
      }
    }
    // No centre-board popup: action prompts live in #action-line above
    // the board (small, quick-fading) so they never cover the playfield.
    const overlay = $('overlay');
    if (!core) overlay.textContent = '加载中…';
    else if (versus.active && versus.over) {
      overlay.textContent = versus.won ? '🏆 你赢了' : '💀 你输了';
    } else if (versus.active && !started) {
      overlay.textContent = '⚔️ 对战房间 ' + versus.room;
    } else if (S.gameOver) overlay.textContent = '游戏结束 · 按 R 重新开始';
    else if (paused) overlay.textContent = '已暂停 · 按 P 继续';
    else if (!started) overlay.textContent = '按 Enter 或点「开始」';
    else overlay.textContent = '';
  }

  /* ------------------------- PS5 / gamepad ------------------------- */
  let padDir = 0;
  let padSoft = false;
  let padPrevButtons = [];
  let padIndex = null;

  function activePad() {
    if (!navigator.getGamepads) return null;
    const pads = navigator.getGamepads();
    if (padIndex != null && pads[padIndex]) return pads[padIndex];
    for (const pad of pads) if (pad && pad.connected) return pad;
    return null;
  }
  function rumble(strong, weak, duration) {
    const pad = activePad();
    const actuator = pad && pad.vibrationActuator;
    if (actuator && actuator.playEffect) {
      actuator.playEffect('dual-rumble', {
        startDelay: 0, duration,
        strongMagnitude: strong, weakMagnitude: weak,
      }).catch(() => {});
    }
  }
  function setPadStatus(text) {
    const el = $('gamepad-status');
    if (el) el.textContent = text;
  }
  window.addEventListener('gamepadconnected', e => {
    padIndex = e.gamepad.index;
    const name = /dualsense|wireless controller/i.test(e.gamepad.id)
      ? 'PS5 手柄' : '手柄';
    setPadStatus('🎮 ' + name + '已连接');
    rumble(0.4, 0.4, 120);
  });
  window.addEventListener('gamepaddisconnected', () => {
    padIndex = null;
    padDir = 0;
    padSoft = false;
    setPadStatus('🎮 手柄未连接（按任意键唤醒）');
  });

  function act(fn, sound) {
    enqueue(() => {
      if (core && !paused) { if (sound) sfx(sound); fn(); afterCore(); }
    });
  }
  function pollGamepad() {
    const pad = activePad();
    if (!pad) { padDir = 0; padSoft = false; return; }
    if (padIndex == null) {
      padIndex = pad.index;
      setPadStatus('🎮 手柄已连接');
    }
    const pressed = i => !!(pad.buttons[i] && pad.buttons[i].pressed);
    const justPressed = i => pressed(i) && !padPrevButtons[i];

    padDir = (pressed(15) ? 1 : 0) - (pressed(14) ? 1 : 0);
    padSoft = pressed(13);
    if (justPressed(13)) act(() => core.core_press_down());

    // User's mapping, everything else unmapped:
    // D-pad up = hard drop, □ = rotate left, ✕ = rotate right,
    // R2 = hold, Options = start/pause.
    if (justPressed(12)) {
      if (!started && !versus.active) enqueue(() => reset());
      else act(() => core.core_hard_drop(), 'harddrop');
    }
    if (justPressed(2)) act(() => core.core_rotate(-1), 'rotate');
    if (justPressed(0)) act(() => core.core_rotate(1), 'rotate');
    if (justPressed(7)) act(() => core.core_hold(), 'hold');
    if (justPressed(9)) {
      enqueue(() => {
        if (!started || (S.gameOver && !versus.active)) {
          leaveVersus();
          reset();
        } else if (!versus.active) {
          paused = !paused;
        }
      });
    }
    padPrevButtons = pad.buttons.map(b => b.pressed);
  }

  /* ------------------------------ main loop ------------------------------ */
  let lastTime = 0, tickAcc = 0;
  function frame(now) {
    requestAnimationFrame(frame);
    const dt = Math.min(100, now - (lastTime || now));
    lastTime = now;
    pollGamepad();
    while (inputQueue.length) inputQueue.shift().fn();
    if (core && started && !paused && !S.gameOver) {
      const dir = ((keys.ArrowRight || keys.KeyD ? 1 : 0) -
                   (keys.ArrowLeft || keys.KeyA ? 1 : 0)) || padDir;
      core.core_set_dir(dir);
      const soft = !!(keys.ArrowDown || keys.KeyS || padSoft);
      tickAcc += dt;
      const steps = Math.floor(tickAcc);
      tickAcc -= steps;
      if (steps > 0) core.core_tick(steps, soft ? 1 : 0);
      afterCore();
    } else if (core) {
      core.core_set_dir(0);
      tickAcc = 0;
    }
    if (actionText && now >= actionUntil) {
      actionText = '';
      const el = $('action-line');
      if (el) el.style.opacity = '0';
    }
    draw();
  }

  document.addEventListener('keydown', e => {
    ensureAudio();
    if (['ArrowLeft', 'ArrowRight', 'ArrowDown', 'ArrowUp', 'Space']
        .includes(e.code)) {
      e.preventDefault();
    }
    if (e.repeat) return;
    keys[e.code] = true;
    if (!started && !versus.active &&
        (e.code === 'Enter' || e.code === 'Space')) {
      enqueue(() => reset());
      return;
    }
    switch (e.code) {
      case 'ArrowDown': case 'KeyS':
        act(() => core.core_press_down());
        break;
      case 'ArrowUp': case 'KeyX': act(() => core.core_rotate(1), 'rotate'); break;
      case 'KeyZ': act(() => core.core_rotate(-1), 'rotate'); break;
      case 'Space': act(() => core.core_hard_drop(), 'harddrop'); break;
      case 'KeyC': act(() => core.core_hold(), 'hold'); break;
      case 'KeyP':
        enqueue(() => {
          if (started && !S.gameOver && !versus.active) paused = !paused;
        });
        break;
      case 'KeyR':
        enqueue(() => { if (!versus.active) reset(); });
        break;
    }
  });
  document.addEventListener('keyup', e => { keys[e.code] = false; });

  const bind = (id, fn) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('touchstart', e => { e.preventDefault(); fn(); },
                        { passive: false });
    el.addEventListener('mousedown', e => { e.preventDefault(); fn(); });
  };
  bind('btn-left', () => act(() => core.core_move(-1), 'move'));
  bind('btn-right', () => act(() => core.core_move(1), 'move'));
  bind('btn-down', () => act(() => core.core_soft_step()));
  bind('btn-rotate', () => act(() => core.core_rotate(1), 'rotate'));
  bind('btn-rotate-ccw', () => act(() => core.core_rotate(-1), 'rotate'));
  bind('btn-drop', () => act(() => core.core_hard_drop(), 'harddrop'));
  bind('btn-hold', () => act(() => core.core_hold(), 'hold'));
  bind('btn-start', () => { ensureAudio(); sfx('start'); enqueue(() => { leaveVersus(); reset(); }); });
  bind('btn-summon-bot', () => summonBot());
  bind('btn-sound', () => {
    soundOn = !soundOn;
    localStorage.setItem('tetris-sound', soundOn ? 'on' : 'off');
    updateSoundButton();
    if (soundOn) { ensureAudio(); sfx('start'); }
  });
  updateSoundButton();
  bind('btn-create-room', () => { ensureAudio(); createRoom(); });
  bind('btn-join-room', () => {
    const code = ($('room-code').value || '').trim().toUpperCase();
    if (code) joinRoom(code);
  });
  bind('btn-rematch', () => {
    versus.ready = true;
    showRematch(false);
    setVersusStatus('已准备，等对方点「再来一局」…');
    syncVersus();
  });
  bind('btn-copy-link', () => {
    const linkEl = $('room-link');
    if (linkEl && linkEl.value) {
      linkEl.select();
      if (navigator.clipboard) navigator.clipboard.writeText(linkEl.value);
      setVersusStatus('链接已复制，发给对方吧');
    }
  });

  function applyTheme(theme) {
    document.body.classList.toggle('ds', theme === 'ds');
    localStorage.setItem('tetris-theme', theme);
    const btn = $('btn-theme');
    if (btn) btn.textContent = theme === 'ds' ? '🏜️ 沙丘风' : '🎮 DS 怀旧风';
  }
  applyTheme(localStorage.getItem('tetris-theme') || 'ds');
  bind('btn-theme', () => {
    applyTheme(document.body.classList.contains('ds') ? 'dune' : 'ds');
  });
  function applyHandlingToCore() {
    if (core) core.core_set_handling(DAS, ARR, softMs);
  }
  const handlingSelect = $('handling');
  function applyHandling(name) {
    const preset = HANDLING[name] || HANDLING.modern;
    DAS = preset[0];
    ARR = preset[1];
    localStorage.setItem('tetris-handling', name);
    if (handlingSelect) handlingSelect.value = name;
    applyHandlingToCore();
  }
  applyHandling(localStorage.getItem('tetris-handling') || 'modern');
  if (handlingSelect) {
    handlingSelect.addEventListener('change', () => {
      applyHandling(handlingSelect.value);
    });
  }
  const softSelect = $('opt-soft');
  softMs = +(localStorage.getItem('tetris-soft') || 50);
  if (softSelect) {
    softSelect.value = String(softMs);
    softSelect.addEventListener('change', () => {
      softMs = +softSelect.value;
      localStorage.setItem('tetris-soft', String(softMs));
      applyHandlingToCore();
    });
  }
  const ghostToggle = $('opt-ghost');
  showGhost = localStorage.getItem('tetris-ghost') === '1';
  if (ghostToggle) {
    ghostToggle.checked = showGhost;
    ghostToggle.addEventListener('change', () => {
      showGhost = ghostToggle.checked;
      localStorage.setItem('tetris-ghost', showGhost ? '1' : '0');
    });
  }
  const nextSelect = $('opt-next');
  nextCount = +(localStorage.getItem('tetris-next') || 1);
  if (nextSelect) {
    nextSelect.value = String(nextCount);
    nextSelect.addEventListener('change', () => {
      nextCount = +nextSelect.value;
      localStorage.setItem('tetris-next', String(nextCount));
      updatePanel();
    });
  }

  /* ------------------------------ wasm load ------------------------------ */
  async function loadCore() {
    const url = 'tetris.wasm?v=19';
    const response = await fetch(url);
    try {
      const { instance } = await WebAssembly.instantiateStreaming(
        response.clone(), {});
      return instance.exports;
    } catch (err) {
      // busybox httpd may serve .wasm with a generic MIME type.
      const bytes = await response.arrayBuffer();
      const { instance } = await WebAssembly.instantiate(bytes, {});
      return instance.exports;
    }
  }

  S.board = Array.from({ length: ROWS }, () => Array(COLS).fill(null));
  updatePanel();
  draw();
  loadCore().then(exports => {
    core = exports;
    applyHandlingToCore();
    core.core_idle((Math.random() * 4294967296) >>> 0);
    seenLockSeq = core.core_lock_seq();
    afterCore();
    const roomParam = new URLSearchParams(location.search).get('room');
    if (roomParam) joinRoom(roomParam.toUpperCase());
  }).catch(err => {
    const overlay = $('overlay');
    if (overlay) overlay.textContent = 'WASM 加载失败：' + err.message;
  });
  requestAnimationFrame(frame);
}
