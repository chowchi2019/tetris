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

const COLORS = {
  I: '#31c7ef', J: '#5a65ad', L: '#ef7921', O: '#f7d308',
  S: '#42b642', T: '#ad4d9c', Z: '#ef2029',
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

const api = {
  COLS, ROWS, HIDDEN, COLORS, SHAPES, KICKS_JLSTZ, KICKS_I,
  emptyBoard, cellsOf, collides, tryMove, tryRotate,
  isOccupied, isImmobile, detectSpin, baseScore, isDifficult,
  clearLines, shuffledBag,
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
  const DAS = 150, ARR = 35;   // delayed auto shift / auto repeat rate (ms)

  let board, queue, current, hold, canHold, score, lines, level, combo, b2b;
  let gameOver, paused, started, lastMove, lastKickIndex, lastKick;
  let dropAcc, lockTimer, lockResets, lastTime, rafId, actionText, actionUntil;
  let spinCount, best = +(localStorage.getItem('tetris-best') || 0);
  const keys = {};

  function gravityInterval() {
    // Guideline gravity: seconds per row.
    const t = Math.pow(0.8 - (level - 1) * 0.007, level - 1);
    return Math.max(16, t * 1000);
  }

  function refillQueue() {
    while (queue.length < 14) queue.push(...shuffledBag(Math.random));
  }

  function spawn(type) {
    const piece = { type, state: 0, x: 3, y: 0 };
    if (collides(board, piece)) {
      piece.y = -1;
      if (collides(board, piece)) { gameOver = true; }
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

  function reset() {
    board = emptyBoard();
    queue = []; refillQueue();
    hold = null; canHold = true;
    score = 0; lines = 0; level = 1; combo = -1; b2b = false;
    gameOver = false; paused = false; started = true;
    spinCount = 0; actionText = ''; actionUntil = 0;
    nextPiece();
    updatePanel();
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
    const moved = tryMove(board, current, 0, 1);
    if (moved) {
      current = moved;
      score += 1;
      lastMove = 'fall';   // moving down after a rotation cancels the spin
      return true;
    }
    return false;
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

    lines += cleared;
    level = Math.floor(lines / 10) + 1;
    if (score > best) {
      best = score;
      localStorage.setItem('tetris-best', String(best));
    }
    if (!gameOver) nextPiece();
    updatePanel();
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
    drawPreview(holdCanvas, hold, canHold ? 1 : 0.35);
    drawPreview(nextCanvas, null, 1, queue.slice(0, 5));
  }

  function drawCell(ctx, x, y, size, color, alpha) {
    ctx.save();
    ctx.globalAlpha = alpha == null ? 1 : alpha;
    ctx.fillStyle = color;
    ctx.fillRect(x * size + 1, y * size + 1, size - 2, size - 2);
    ctx.fillStyle = 'rgba(255,255,255,.28)';
    ctx.fillRect(x * size + 1, y * size + 1, size - 2, 4);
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
    bctx.fillStyle = '#101018';
    bctx.fillRect(0, 0, boardCanvas.width, boardCanvas.height);
    bctx.strokeStyle = 'rgba(255,255,255,.06)';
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
      // ghost piece
      let ghost = { ...current };
      while (tryMove(board, ghost, 0, 1)) ghost = tryMove(board, ghost, 0, 1);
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
      for (const [x, y] of cellsOf(current)) {
        if (y >= HIDDEN) drawCell(bctx, x, y - HIDDEN, CELL, COLORS[current.type]);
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
    if (gameOver) overlay.textContent = '游戏结束 · 按 R 重新开始';
    else if (paused) overlay.textContent = '已暂停 · 按 P 继续';
    else if (!started) overlay.textContent = '按 Enter 或点「开始」';
    else overlay.textContent = '';
  }

  // DAS/ARR handling for left/right.
  const dasState = { dir: 0, since: 0, lastRepeat: 0 };
  function handleAutoShift(now) {
    const dir = (keys.ArrowRight || keys.KeyD ? 1 : 0) -
                (keys.ArrowLeft || keys.KeyA ? 1 : 0);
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
    if (started && !paused && !gameOver) {
      handleAutoShift(now);
      const soft = keys.ArrowDown || keys.KeyS;
      const interval = soft ? Math.min(gravityInterval(), 50) : gravityInterval();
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
    if (!started && (e.code === 'Enter' || e.code === 'Space')) { reset(); return; }
    switch (e.code) {
      case 'ArrowUp': case 'KeyX': rotate(1); break;
      case 'KeyZ': rotate(-1); break;
      case 'Space': hardDrop(); break;
      case 'KeyC': holdPiece(); break;
      case 'KeyP':
        if (started && !gameOver) paused = !paused;
        break;
      case 'KeyR': reset(); break;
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
  bind('btn-start', () => reset());

  board = emptyBoard();
  queue = []; refillQueue();
  hold = null; canHold = true;
  score = 0; lines = 0; level = 1; combo = -1; b2b = false;
  gameOver = false; paused = false; started = false; spinCount = 0;
  current = { type: 'T', state: 0, x: 3, y: 0 };
  actionText = ''; actionUntil = 0;
  updatePanel();
  rafId = requestAnimationFrame(frame);
}
