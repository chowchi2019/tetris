'use strict';
/* Pure JS game logic. The browser game now runs the WASM core
 * (tetris_core.c); this module remains for bot.js (Node) and test.js,
 * which share the same rules. Keep rules in sync with tetris_core.c. */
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
const ATTACK_MINI = [0, 2, 4, 6];  // DS rules: mini single sends 2 like a TSS, mini double 4 like a TSD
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

