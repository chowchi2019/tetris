'use strict';
/*
 * Tetris (Guideline-style) — SRS rotation + wall kicks, 7-bag, hold,
 * ghost piece, lock delay, back-to-back, combo, and spin detection.
 *
 * Spin rules implemented:
 *  - T-Spin: "3-corner T" rule. The T's last successful movement must be a
 *    rotation (a sideways move, or moving down a row by gravity / soft drop /
 *    hard drop afterwards cancels it; a 0-row hard drop keeps it), and at
 *    least 3 of the 4 cells diagonally adjacent to the T's centre must be
 *    occupied (walls and floor count).
 *    - Both "front" corners (on the side the T points to) filled => T-Spin.
 *    - Only one front corner filled (both back corners filled) => Mini.
 *    - Exception: if the final rotation used the 5th SRS kick test and it
 *      moved the T down by 2 (the T-Spin Triple kick), it is a full T-Spin.
 *  - All-Spin: a non-T piece (except O) whose last movement was a rotation
 *    and which is immobile (cannot move left, right or up) counts as a
 *    Mini spin, as does an immobile T that fails the 3-corner test.
 *  Scoring (x level): T-Spin 400/800/1200/1600 for 0/1/2/3 lines,
 *  Mini 100/200/400/600, normal clears 100/300/500/800.
 */

const COLS = 10;
const ROWS = 22;          // 20 visible + 2 buffer rows on top
const HIDDEN = 2;

// Guideline colors in the bright, saturated shades of the DS era.
const COLORS = {
  I: '#00c8f0', J: '#3050e8', L: '#f08000', O: '#f8d000',
  S: '#28c840', T: '#a838c8', Z: '#e82828', G: '#9898a0',
};

// SRS spawn orientations and rotations. Cells are [x, y], y pointing down,
// relative to the piece origin. State 0 = spawn, 1 = R, 2 = upside down, 3 = L.
const SHAPES = {
  I: [
    [[0,1],[1,1],[2,1],[3,1]],
    [[2,0],[2,1],[2,2],[2,3]],
    [[0,2],[1,2],[2,2],[3,2]],
    [[1,0],[1,1],[1,2],[1,3]],
  ],
  J: [
    [[0,0],[0,1],[1,1],[2,1]],
    [[1,0],[2,0],[1,1],[1,2]],
    [[0,1],[1,1],[2,1],[2,2]],
    [[1,0],[1,1],[0,2],[1,2]],
  ],
  L: [
    [[2,0],[0,1],[1,1],[2,1]],
    [[1,0],[1,1],[1,2],[2,2]],
    [[0,1],[1,1],[2,1],[0,2]],
    [[0,0],[1,0],[1,1],[1,2]],
  ],
  O: [
    [[1,0],[2,0],[1,1],[2,1]],
    [[1,0],[2,0],[1,1],[2,1]],
    [[1,0],[2,0],[1,1],[2,1]],
    [[1,0],[2,0],[1,1],[2,1]],
  ],
  S: [
    [[1,0],[2,0],[0,1],[1,1]],
    [[1,0],[1,1],[2,1],[2,2]],
    [[1,1],[2,1],[0,2],[1,2]],
    [[0,0],[0,1],[1,1],[1,2]],
  ],
  T: [
    [[1,0],[0,1],[1,1],[2,1]],
    [[1,0],[1,1],[2,1],[1,2]],
    [[0,1],[1,1],[2,1],[1,2]],
    [[1,0],[0,1],[1,1],[1,2]],
  ],
  Z: [
    [[0,0],[1,0],[1,1],[2,1]],
    [[2,0],[1,1],[2,1],[1,2]],
    [[0,1],[1,1],[1,2],[2,2]],
    [[1,0],[0,1],[1,1],[0,2]],
  ],
};

// SRS wall-kick tables. Keys are "from>to" rotation states; each value is the
// list of 5 offset tests, in order. (Standard tables, y converted to down.)
const KICKS_JLSTZ = {
  '0>1': [[0,0],[-1,0],[-1,-1],[0,2],[-1,2]],
  '1>0': [[0,0],[1,0],[1,1],[0,-2],[1,-2]],
  '1>2': [[0,0],[1,0],[1,1],[0,-2],[1,-2]],
  '2>1': [[0,0],[-1,0],[-1,-1],[0,2],[-1,2]],
  '2>3': [[0,0],[1,0],[1,-1],[0,2],[1,2]],
  '3>2': [[0,0],[-1,0],[-1,1],[0,-2],[-1,-2]],
  '3>0': [[0,0],[-1,0],[-1,1],[0,-2],[-1,-2]],
  '0>3': [[0,0],[1,0],[1,-1],[0,2],[1,2]],
};
const KICKS_I = {
  '0>1': [[0,0],[-2,0],[1,0],[-2,1],[1,-2]],
  '1>0': [[0,0],[2,0],[-1,0],[2,-1],[-1,2]],
  '1>2': [[0,0],[-1,0],[2,0],[-1,-2],[2,1]],
  '2>1': [[0,0],[1,0],[-2,0],[1,2],[-2,-1]],
  '2>3': [[0,0],[2,0],[-1,0],[2,-1],[-1,2]],
  '3>2': [[0,0],[-2,0],[1,0],[-2,1],[1,-2]],
  '3>0': [[0,0],[1,0],[-2,0],[1,2],[-2,-1]],
  '0>3': [[0,0],[-1,0],[2,0],[-1,-2],[2,1]],
};

function emptyBoard() {
  return Array.from({ length: ROWS }, () => Array(COLS).fill(null));
}

function cellsOf(piece) {
  return SHAPES[piece.type][piece.state].map(([cx, cy]) => [piece.x + cx, piece.y + cy]);
}

function collides(board, piece) {
  for (const [x, y] of cellsOf(piece)) {
    if (x < 0 || x >= COLS || y >= ROWS) return true;
    if (y >= 0 && board[y][x]) return true;
  }
  return false;
}

function tryMove(board, piece, dx, dy) {
  const moved = { ...piece, x: piece.x + dx, y: piece.y + dy };
  return collides(board, moved) ? null : moved;
}

// Rotate with SRS wall kicks. dir: +1 clockwise, -1 counter-clockwise.
// Returns { piece, kickIndex, kick } or null if every test collides.
function tryRotate(board, piece, dir) {
  if (piece.type === 'O') {
    return { piece: { ...piece }, kickIndex: 0, kick: [0, 0] };
  }
  const from = piece.state;
  const to = (from + dir + 4) % 4;
  const table = piece.type === 'I' ? KICKS_I : KICKS_JLSTZ;
  const tests = table[from + '>' + to];
  for (let i = 0; i < tests.length; i++) {
    const [dx, dy] = tests[i];
    const candidate = { ...piece, state: to, x: piece.x + dx, y: piece.y + dy };
    if (!collides(board, candidate)) {
      return { piece: candidate, kickIndex: i, kick: tests[i] };
    }
  }
  return null;
}

function isOccupied(board, x, y) {
  if (x < 0 || x >= COLS || y >= ROWS) return true;  // walls and floor count
  if (y < 0) return false;                            // open sky does not
  return !!board[y][x];
}

function isImmobile(board, piece) {
  return !tryMove(board, piece, -1, 0) &&
         !tryMove(board, piece, 1, 0) &&
         !tryMove(board, piece, 0, -1);
}

// Detect a spin at lock time. `board` must not yet contain the piece.
// lastMove: 'rotate' | 'move' | 'fall' | null. kickIndex/kick describe the
// final rotation. Returns null, or { kind: 'tspin'|'mini', piece: type }.
function detectSpin(board, piece, lastMove, kickIndex, kick) {
  if (lastMove !== 'rotate' || piece.type === 'O') return null;

  if (piece.type === 'T') {
    const cx = piece.x + 1, cy = piece.y + 1;  // T centre in every state
    const corners = {
      tl: isOccupied(board, cx - 1, cy - 1),
      tr: isOccupied(board, cx + 1, cy - 1),
      bl: isOccupied(board, cx - 1, cy + 1),
      br: isOccupied(board, cx + 1, cy + 1),
    };
    const front = [
      ['tl', 'tr'],  // state 0: pointing up
      ['tr', 'br'],  // state 1: pointing right
      ['bl', 'br'],  // state 2: pointing down
      ['tl', 'bl'],  // state 3: pointing left
    ][piece.state];
    const frontFilled = front.filter(k => corners[k]).length;
    const totalFilled = Object.values(corners).filter(Boolean).length;

    if (totalFilled >= 3) {
      if (frontFilled === 2) return { kind: 'tspin', piece: 'T' };
      // Mini, unless the 5th kick test dropped the T in by 2 rows.
      if (kickIndex === 4 && kick && kick[1] === 2) {
        return { kind: 'tspin', piece: 'T' };
      }
      return { kind: 'mini', piece: 'T' };
    }
    if (isImmobile(board, piece)) return { kind: 'mini', piece: 'T' };
    return null;
  }

  // All-spin: any other piece rotated into an immobile position.
  if (isImmobile(board, piece)) return { kind: 'mini', piece: piece.type };
  return null;
}

const SCORE_NORMAL = [0, 100, 300, 500, 800];
const SCORE_TSPIN  = [400, 800, 1200, 1600];
const SCORE_MINI   = [100, 200, 400, 600];

function baseScore(spin, lines) {
  if (spin && spin.kind === 'tspin') return SCORE_TSPIN[lines];
  if (spin && spin.kind === 'mini') return SCORE_MINI[lines];
  return SCORE_NORMAL[lines];
}

function isDifficult(spin, lines) {
  return lines === 4 || (!!spin && lines > 0);
}

function clearLines(board) {
  const kept = board.filter(row => row.some(cell => !cell));
  const cleared = ROWS - kept.length;
  while (kept.length < ROWS) kept.unshift(Array(COLS).fill(null));
  return { board: kept, cleared };
}

function shuffledBag(rng) {
  const bag = ['I', 'J', 'L', 'O', 'S', 'T', 'Z'];
  for (let i = bag.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [bag[i], bag[j]] = [bag[j], bag[i]];
  }
  return bag;
}

// Versus garbage attack table (Guideline): rows sent per clear, before
// back-to-back (+1) and combo bonuses. Perfect clear sends 10.
const ATTACK_NORMAL = [0, 0, 1, 2, 4];
const ATTACK_TSPIN = [0, 2, 4, 6];
const ATTACK_MINI = [0, 2, 1, 2];  // DS rules: mini single sends 2 like a TSS
const COMBO_ATTACK = [0, 1, 1, 2, 2, 3, 3, 4, 4, 4, 5];

function attackFor(spin, lines, b2bBonus, combo, perfectClear) {
  if (perfectClear) return 10;
  let attack;
  if (spin && spin.kind === 'tspin') attack = ATTACK_TSPIN[lines];
  else if (spin) attack = ATTACK_MINI[lines];
  else attack = ATTACK_NORMAL[lines];
  if (b2bBonus) attack += 1;
  if (combo > 0) attack += COMBO_ATTACK[Math.min(combo, COMBO_ATTACK.length - 1)];
  return attack;
}

// Deterministic RNG so both versus players get the same piece sequence.
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Raise `rows` garbage rows (grey, one hole column) from the bottom.
// Returns { board, toppedOut }.
function applyGarbage(board, rows, hole) {
  if (rows <= 0) return { board, toppedOut: false };
  const toppedOut = board.slice(0, rows).some(row => row.some(cell => cell));
  const kept = board.slice(rows).map(row => row.slice());
  for (let i = 0; i < rows; i++) {
    const row = Array(COLS).fill('G');
    row[hole] = null;
    kept.push(row);
  }
  return { board: kept, toppedOut };
}

const api = {
  COLS, ROWS, HIDDEN, COLORS, SHAPES, KICKS_JLSTZ, KICKS_I,
  emptyBoard, cellsOf, collides, tryMove, tryRotate,
  isOccupied, isImmobile, detectSpin, baseScore, isDifficult,
  clearLines, shuffledBag, attackFor, mulberry32, applyGarbage,
};
if (typeof module !== 'undefined' && module.exports) module.exports = api;

/* ------------------------------ browser game ------------------------------ */
if (typeof document !== 'undefined') {
  const $ = id => document.getElementById(id);
  const boardCanvas = $('board'), holdCanvas = $('hold'), nextCanvas = $('next');
  const bctx = boardCanvas.getContext('2d');
  const CELL = 30;
  boardCanvas.width = COLS * CELL;
  boardCanvas.height = (ROWS - HIDDEN) * CELL;

  const LOCK_DELAY = 500;      // ms on the ground before locking
  const MAX_LOCK_RESETS = 15;
  // Handling presets (DAS delay / ARR repeat, ms). "ds" is the original
  // Tetris DS timing: 11 frames DAS, 5 frames ARR at 60 fps.
  const HANDLING = {
    modern: [120, 10],
    ds: [183, 83],
    classic: [150, 35],
  };
  let DAS = 120, ARR = 10;
  let showGhost = false;   // landing projection off by default (user pref)
  let nextCount = 1;       // show only one next piece by default
  let softMs = 50;         // ms per row while soft dropping

  let board, queue, current, hold, canHold, score, lines, level, combo, b2b;
  let gameOver, paused, started, lastMove, lastKickIndex, lastKick;
  let dropAcc, lockTimer, lockResets, lastTime, rafId, actionText, actionUntil;
  let spinCount, best = +(localStorage.getItem('tetris-best') || 0);
  const keys = {};
  let rng = Math.random;
  // Versus state. pendingGarbage is a queue of {lines, hole} batches.
  let pendingGarbage = [];
  const versus = {
    active: false, room: null, player: 0, token: null,
    ready: false, round: 0, localRound: 0, over: false, won: false,
    outbox: [], nextEventId: 1, ack: 0, syncTimer: null, syncing: 0,
    seq: 0, seenEvents: new Set(),
    opponentBoard: null, statusText: '',
  };

  function gravityInterval() {
    // Guideline gravity: seconds per row.
    const t = Math.pow(0.8 - (level - 1) * 0.007, level - 1);
    return Math.max(16, t * 1000);
  }

  function refillQueue() {
    while (queue.length < 14) queue.push(...shuffledBag(rng));
  }

  function spawn(type) {
    // Spawn fully visible: the piece's lowest cell starts on the second
    // visible row, so the whole tetromino is on screen immediately.
    const maxCellY = Math.max(...SHAPES[type][0].map(c => c[1]));
    const piece = { type, state: 0, x: 3, y: HIDDEN + 1 - maxCellY };
    if (collides(board, piece)) {
      piece.y -= 1;
      if (collides(board, piece)) {
        piece.y -= 1;
        if (collides(board, piece)) { gameOver = true; }
      }
    }
    current = piece;
    lastMove = null; lastKickIndex = 0; lastKick = [0, 0];
    dropAcc = 0; lockTimer = 0; lockResets = 0;
  }

  function nextPiece() {
    refillQueue();
    spawn(queue.shift());
    canHold = true;
  }

  function reset(seed) {
    rng = (seed == null) ? Math.random : mulberry32(seed);
    board = emptyBoard();
    queue = []; refillQueue();
    hold = null; canHold = true;
    score = 0; lines = 0; level = 1; combo = -1; b2b = false;
    gameOver = false; paused = false; started = true;
    spinCount = 0; actionText = ''; actionUntil = 0;
    pendingGarbage = [];
    nextPiece();
    updatePanel();
  }

  function pendingTotal() {
    return pendingGarbage.reduce((sum, batch) => sum + batch.lines, 0);
  }

  function grounded() {
    return !tryMove(board, current, 0, 1);
  }

  function afterSuccessfulShift() {
    if (grounded() && lockResets < MAX_LOCK_RESETS) {
      lockTimer = 0;
      lockResets++;
    }
  }

  function move(dx) {
    if (!started || paused || gameOver) return;
    const moved = tryMove(board, current, dx, 0);
    if (moved) {
      current = moved;
      lastMove = 'move';
      afterSuccessfulShift();
    }
  }

  function rotate(dir) {
    if (!started || paused || gameOver) return;
    const result = tryRotate(board, current, dir);
    if (result) {
      current = result.piece;
      lastMove = 'rotate';
      lastKickIndex = result.kickIndex;
      lastKick = result.kick;
      afterSuccessfulShift();
    }
  }

  function softDropStep() {
    if (!started || paused || gameOver) return false;
    const moved = tryMove(board, current, 0, 1);
    if (moved) {
      current = moved;
      score += 1;
      lastMove = 'fall';   // moving down after a rotation cancels the spin
      return true;
    }
    return false;
  }

  // Tap down: one precise row. If already grounded, lock immediately
  // (Tetris DS lock-delay cancel) without cancelling a spin.
  function pressDown() {
    if (!started || paused || gameOver) return;
    if (grounded()) { lockPiece(); return; }
    softDropStep();
    dropAcc = 0;
  }

  function hardDrop() {
    if (!started || paused || gameOver) return;
    let dist = 0;
    while (tryMove(board, current, 0, 1)) {
      current = tryMove(board, current, 0, 1);
      dist++;
    }
    score += dist * 2;
    if (dist > 0) lastMove = 'fall';  // a 0-row hard drop keeps the spin
    lockPiece();
  }

  function holdPiece() {
    if (!started || paused || gameOver || !canHold) return;
    const type = current.type;
    if (hold) {
      const swap = hold;
      hold = type;
      spawn(swap);
    } else {
      hold = type;
      refillQueue();
      spawn(queue.shift());
    }
    canHold = false;
    updatePanel();
  }

  function lockPiece() {
    const spin = detectSpin(board, current, lastMove, lastKickIndex, lastKick);
    const cells = cellsOf(current);
    for (const [x, y] of cells) {
      if (y >= 0) board[y][x] = current.type;
    }
    if (cells.every(([, y]) => y < HIDDEN)) gameOver = true;  // lock out

    const result = clearLines(board);
    board = result.board;
    const cleared = result.cleared;

    let gained = baseScore(spin, cleared);
    const difficult = isDifficult(spin, cleared);
    let b2bBonus = false;
    if (difficult && b2b) { gained = Math.floor(gained * 1.5); b2bBonus = true; }
    if (difficult) b2b = true;
    else if (cleared > 0) b2b = false;

    if (cleared > 0) {
      combo++;
      gained += 50 * combo;
    } else {
      combo = -1;
    }
    gained *= level;
    score += gained;

    const perfectClear = cleared > 0 && board.every(row => row.every(c => !c));
    if (perfectClear) {
      score += [0, 800, 1200, 1800, 2000][cleared] * level;
    }

    if (spin) spinCount++;
    showAction(spin, cleared, b2bBonus, perfectClear);
    if (perfectClear || cleared === 4 || (spin && cleared >= 2)) {
      rumble(0.9, 0.6, 220);
    } else if (cleared >= 2 || (spin && cleared === 1)) {
      rumble(0.5, 0.35, 140);
    } else if (cleared === 1) {
      rumble(0.2, 0.2, 70);
    }

    if (versus.active && !versus.over) {
      // Attack first cancels pending garbage, the rest is sent.
      let attack = attackFor(spin, cleared, b2bBonus, combo, perfectClear);
      const attackRaw = attack;
      let cancelled = 0;
      while (attack > 0 && pendingGarbage.length) {
        const cancel = Math.min(attack, pendingGarbage[0].lines);
        pendingGarbage[0].lines -= cancel;
        attack -= cancel;
        cancelled += cancel;
        if (pendingGarbage[0].lines === 0) pendingGarbage.shift();
      }
      if (attackRaw > 0) {
        // Make the arithmetic visible: e.g. T-SPIN DOUBLE · 送2行（抵消2）
        const note = cancelled
          ? `送${attack}行（抵消${cancelled}）`
          : `送${attack}行`;
        actionText = actionText ? actionText + ' · ' + note : note;
        actionUntil = performance.now() + 1600;
      }
      if (attack > 0) {
        queueVersusEvent({
          type: 'attack', lines: attack,
          hole: Math.floor(Math.random() * COLS),
        });
      }
      // Garbage only rises on a placement that clears nothing.
      if (cleared === 0 && pendingGarbage.length) {
        for (const batch of pendingGarbage) {
          const raised = applyGarbage(board, batch.lines, batch.hole);
          board = raised.board;
          if (raised.toppedOut) gameOver = true;
        }
        pendingGarbage = [];
      }
    }

    lines += cleared;
    level = Math.floor(lines / 10) + 1;
    if (score > best) {
      best = score;
      localStorage.setItem('tetris-best', String(best));
    }
    if (!gameOver) nextPiece();
    updatePanel();
    if (versus.active) {
      if (gameOver && !versus.over) {
        rumble(1, 1, 450);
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

  function showAction(spin, cleared, b2bBonus, perfectClear) {
    const names = ['', 'SINGLE', 'DOUBLE', 'TRIPLE', 'TETRIS'];
    let text = '';
    if (spin && spin.kind === 'tspin') {
      text = 'T-SPIN' + (cleared ? ' ' + names[cleared] : '');
    } else if (spin) {
      text = spin.piece + '-SPIN' + (cleared ? ' ' + names[cleared] : '') + ' (MINI)';
    } else if (cleared) {
      text = names[cleared];
    }
    if (b2bBonus && text) text = 'B2B ' + text;
    if (perfectClear) text += (text ? ' · ' : '') + 'PERFECT CLEAR';
    if (combo > 0 && cleared > 0) text += ' · COMBO x' + combo;
    if (text) {
      actionText = text;
      actionUntil = performance.now() + 1600;
    }
  }

  function updatePanel() {
    $('score').textContent = score;
    $('best').textContent = best;
    $('lines').textContent = lines;
    $('level').textContent = level;
    $('spins').textContent = spinCount;
    const pendingEl = $('pending');
    if (pendingEl) pendingEl.textContent = pendingTotal();
    drawPreview(holdCanvas, hold, canHold ? 1 : 0.35);
    drawPreview(nextCanvas, null, 1, queue.slice(0, nextCount));
    drawOpponent();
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
    const grid = board.slice(HIDDEN).map(row => row.map(c => c || '.'));
    if (started && !gameOver) {
      for (const [x, y] of cellsOf(current)) {
        if (y >= HIDDEN && y < ROWS && x >= 0 && x < COLS) {
          grid[y - HIDDEN][x] = current.type;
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
    gameOver = false;
    board = emptyBoard();
    pendingGarbage = [];
    showRematch(false);
    const link = location.origin + location.pathname + '?room=' + data.room;
    const linkEl = $('room-link');
    if (linkEl) { linkEl.value = link; linkEl.style.display = ''; }
    history.replaceState(null, '', '?room=' + data.room);
    if (versus.syncTimer) clearInterval(versus.syncTimer);
    versus.syncTimer = setInterval(syncVersus, 300);
    syncVersus();
    updatePanel();
  }

  function leaveVersus() {
    versus.active = false;
    versus.ready = false;
    if (versus.syncTimer) clearInterval(versus.syncTimer);
    versus.syncTimer = null;
    setVersusStatus('');
    showRematch(false);
  }

  async function syncVersus() {
    // Allow a few syncs in flight: the relay is ~1s away, so serial
    // polling would make garbage/opponent updates very laggy. Events are
    // deduplicated on both sides and snapshots carry a sequence number.
    if (!versus.active || versus.syncing >= 3) return;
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
          score, lines,
          alive: !gameOver,
          pending: pendingTotal(),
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

      // Incoming events (ignore stale ones from earlier rounds).
      for (const event of data.events || []) {
        versus.ack = Math.max(versus.ack, event.id);
        if (versus.seenEvents.has(event.id)) continue;
        versus.seenEvents.add(event.id);
        if (event.round !== versus.round && versus.localRound !== 0) continue;
        if (event.type === 'attack' && !versus.over) {
          pendingGarbage.push({ lines: event.lines, hole: event.hole || 0 });
          rumble(0.7, 0.5, 180);
        } else if (event.type === 'lose' && !versus.over) {
          rumble(0.6, 0.9, 350);
          versus.over = true;
          versus.won = true;
          versus.ready = false;
          gameOver = true;
          setVersusStatus('你赢了 🎉 点「再来一局」等对方确认');
          showRematch(true);
        }
      }

      if (data.status === 'waiting') {
        setVersusStatus(data.opponentJoined
          ? '对方已加入，准备开始…'
          : '房间 ' + versus.room + '，等对方打开链接加入…');
      } else if (data.status === 'playing' && versus.localRound !== data.round) {
        // New round: start both clients at the server-agreed moment.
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
        setTimeout(() => { if (versus.active) reset(seed); }, delay);
      } else if (data.status === 'playing' && !versus.over &&
                 data.opponentLastSeenAgo != null &&
                 data.opponentLastSeenAgo > 12 && started) {
        versus.over = true;
        versus.won = true;
        versus.ready = false;
        gameOver = true;
        queueVersusEvent({ type: 'finished' });
        setVersusStatus('对方掉线，你赢了 🎉');
        showRematch(true);
      }
      updatePanel();
    } catch (err) {
      // Transient network errors are fine; the next poll retries.
    } finally {
      versus.syncing--;
    }
  }

  function drawOpponent() {
    const canvas = $('opponent');
    if (!canvas) return;
    const size = 11;
    canvas.width = COLS * size;
    canvas.height = (ROWS - HIDDEN) * size;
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

  function shade(hex, factor) {
    const n = parseInt(hex.slice(1), 16);
    const r = Math.min(255, Math.round(((n >> 16) & 255) * factor));
    const g = Math.min(255, Math.round(((n >> 8) & 255) * factor));
    const b = Math.min(255, Math.round((n & 255) * factor));
    return `rgb(${r},${g},${b})`;
  }

  // Glossy beveled mino, DS style: bright top/left edges, dark
  // bottom/right edges, lighter inner face with a white sparkle.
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
    canvas.width = 4 * size;
    canvas.height = Math.max(1, types.length) * 3 * size;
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
        if (board[y][x]) drawCell(bctx, x, y - HIDDEN, CELL, COLORS[board[y][x]]);
      }
    }
    if (started && !gameOver) {
      // ghost piece (optional landing projection)
      let ghost = { ...current };
      if (showGhost) {
        while (tryMove(board, ghost, 0, 1)) ghost = tryMove(board, ghost, 0, 1);
      }
      if (ghost.y !== current.y) {
        for (const [x, y] of cellsOf(ghost)) {
          if (y >= HIDDEN) {
            bctx.strokeStyle = COLORS[current.type];
            bctx.globalAlpha = 0.45;
            bctx.strokeRect(x * CELL + 2, (y - HIDDEN) * CELL + 2, CELL - 4, CELL - 4);
            bctx.globalAlpha = 1;
          }
        }
      }
      // Flash while grounded so the lock moment is predictable.
      const lockAlpha = (grounded() && lockTimer > 200)
        ? (Math.floor(performance.now() / 120) % 2 ? 0.45 : 1)
        : 1;
      for (const [x, y] of cellsOf(current)) {
        if (y >= HIDDEN) {
          drawCell(bctx, x, y - HIDDEN, CELL, COLORS[current.type], lockAlpha);
        }
      }
    }
    if (actionText && performance.now() < actionUntil) {
      bctx.fillStyle = 'rgba(0,0,0,.55)';
      bctx.fillRect(0, boardCanvas.height / 2 - 26, boardCanvas.width, 52);
      bctx.fillStyle = '#ffd94d';
      bctx.font = 'bold 24px system-ui, sans-serif';
      bctx.textAlign = 'center';
      bctx.fillText(actionText, boardCanvas.width / 2, boardCanvas.height / 2 + 8);
    }
    const overlay = $('overlay');
    if (versus.active && versus.over) {
      overlay.textContent = versus.won ? '🏆 你赢了' : '💀 你输了';
    } else if (versus.active && !started) {
      overlay.textContent = '⚔️ 对战房间 ' + versus.room;
    } else if (gameOver) overlay.textContent = '游戏结束 · 按 R 重新开始';
    else if (paused) overlay.textContent = '已暂停 · 按 P 继续';
    else if (!started) overlay.textContent = '按 Enter 或点「开始」';
    else overlay.textContent = '';
  }

  /* ------------------------- PS5 / gamepad ------------------------- */
  // Standard mapping (DualSense): 0=✕ 2=□ 4=L1 9=Options,
  // 12-15=D-pad up/down/left/right.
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
    if (justPressed(13)) pressDown();

    // User's mapping, everything else unmapped:
    // D-pad up = hard drop, □ = rotate left, ✕ = rotate right,
    // R2 = hold, Options = start/pause.
    if (justPressed(12)) {                             // D-pad up
      if (!started && !versus.active) reset();
      else hardDrop();
    }
    if (justPressed(2)) rotate(-1);                    // □ left
    if (justPressed(0)) rotate(1);                     // ✕ right
    if (justPressed(7)) holdPiece();                   // R2
    if (justPressed(9)) {                              // Options
      if (!started || (gameOver && !versus.active)) {
        leaveVersus();
        reset();
      } else if (!versus.active) {
        paused = !paused;
      }
    }
    padPrevButtons = pad.buttons.map(b => b.pressed);
  }

  // DAS/ARR handling for left/right (keyboard and gamepad share it).
  const dasState = { dir: 0, since: 0, lastRepeat: 0 };
  function handleAutoShift(now) {
    const dir = ((keys.ArrowRight || keys.KeyD ? 1 : 0) -
                 (keys.ArrowLeft || keys.KeyA ? 1 : 0)) || padDir;
    if (dir !== dasState.dir) {
      dasState.dir = dir;
      dasState.since = now;
      dasState.lastRepeat = now;
      if (dir) move(dir);
      return;
    }
    if (dir && now - dasState.since >= DAS && now - dasState.lastRepeat >= ARR) {
      dasState.lastRepeat = now;
      move(dir);
    }
  }

  function frame(now) {
    rafId = requestAnimationFrame(frame);
    const dt = Math.min(100, now - (lastTime || now));
    lastTime = now;
    pollGamepad();
    if (started && !paused && !gameOver) {
      handleAutoShift(now);
      const soft = keys.ArrowDown || keys.KeyS || padSoft;
      const interval = soft ? Math.min(gravityInterval(), softMs)
                            : gravityInterval();
      dropAcc += dt;
      while (dropAcc >= interval) {
        dropAcc -= interval;
        if (!grounded()) {
          if (soft) softDropStep();
          else {
            current = tryMove(board, current, 0, 1);
            lastMove = 'fall';
          }
        }
      }
      if (grounded()) {
        lockTimer += dt;
        if (lockTimer >= LOCK_DELAY) lockPiece();
      } else {
        lockTimer = 0;
      }
      updatePanel();
    }
    draw();
  }

  document.addEventListener('keydown', e => {
    if (['ArrowLeft', 'ArrowRight', 'ArrowDown', 'ArrowUp', 'Space'].includes(e.code)) {
      e.preventDefault();
    }
    if (e.repeat) return;
    keys[e.code] = true;
    if (!started && !versus.active &&
        (e.code === 'Enter' || e.code === 'Space')) { reset(); return; }
    switch (e.code) {
      case 'ArrowDown': case 'KeyS':
        pressDown();
        break;
      case 'ArrowUp': case 'KeyX': rotate(1); break;
      case 'KeyZ': rotate(-1); break;
      case 'Space': hardDrop(); break;
      case 'KeyC': holdPiece(); break;
      case 'KeyP':
        if (started && !gameOver && !versus.active) paused = !paused;
        break;
      case 'KeyR':
        if (!versus.active) reset();
        break;
    }
  });
  document.addEventListener('keyup', e => { keys[e.code] = false; });

  // Touch / on-screen buttons.
  const bind = (id, fn) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('touchstart', e => { e.preventDefault(); fn(); }, { passive: false });
    el.addEventListener('mousedown', e => { e.preventDefault(); fn(); });
  };
  bind('btn-left', () => move(-1));
  bind('btn-right', () => move(1));
  bind('btn-down', () => softDropStep());
  bind('btn-rotate', () => rotate(1));
  bind('btn-rotate-ccw', () => rotate(-1));
  bind('btn-drop', () => hardDrop());
  bind('btn-hold', () => holdPiece());
  bind('btn-start', () => { leaveVersus(); reset(); });
  bind('btn-create-room', () => createRoom());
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

  // Theme (DS nostalgia by default) and handling preset, both remembered.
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
  const handlingSelect = $('handling');
  function applyHandling(name) {
    const preset = HANDLING[name] || HANDLING.modern;
    DAS = preset[0];
    ARR = preset[1];
    localStorage.setItem('tetris-handling', name);
    if (handlingSelect) handlingSelect.value = name;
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

  board = emptyBoard();
  queue = []; refillQueue();
  hold = null; canHold = true;
  score = 0; lines = 0; level = 1; combo = -1; b2b = false;
  gameOver = false; paused = false; started = false; spinCount = 0;
  current = { type: 'T', state: 0, x: 3, y: 0 };
  actionText = ''; actionUntil = 0;
  updatePanel();
  const roomParam = new URLSearchParams(location.search).get('room');
  if (roomParam) joinRoom(roomParam.toUpperCase());
  rafId = requestAnimationFrame(frame);
}
