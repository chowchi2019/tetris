'use strict';
// Run: node test.js
const assert = require('assert');
const {
  emptyBoard, cellsOf, tryRotate, detectSpin, baseScore, isDifficult,
  clearLines, shuffledBag, attackFor, mulberry32, applyGarbage, ROWS,
} = require('./tetris_logic.js');

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log('ok -', name);
}
function boardWith(cells) {
  const board = emptyBoard();
  for (const [x, y] of cells) board[y][x] = 'J';
  return board;
}

// T pointing down at origin (3,19): cells (3,20)(4,20)(5,20)(4,21),
// centre (4,20), front corners (3,21)+(5,21), back corners (3,19)+(5,19).
const tDown = { type: 'T', state: 2, x: 3, y: 19 };

check('T-Spin: both front corners + one back corner = full T-Spin', () => {
  const board = boardWith([[3, 21], [5, 21], [3, 19]]);
  assert.deepStrictEqual(detectSpin(board, tDown, 'rotate', 0, [0, 0]),
    { kind: 'tspin', piece: 'T' });
});

check('classic T-Spin Double slot end to end: rotate in, clear 2, send 4', () => {
  const board = emptyBoard();
  for (let x = 0; x < 10; x++) {
    if (![3, 4, 5].includes(x)) board[20][x] = 'J';
    if (x !== 4) board[21][x] = 'J';
  }
  board[19][3] = 'J';  // overhang corner
  const tRight = { type: 'T', state: 1, x: 3, y: 19 };
  const result = tryRotate(board, tRight, 1);  // rotate into the slot
  assert.ok(result);
  assert.deepStrictEqual(
    [result.piece.state, result.piece.x, result.piece.y], [2, 3, 19]);
  const spin = detectSpin(board, result.piece, 'rotate',
    result.kickIndex, result.kick);
  assert.deepStrictEqual(spin, { kind: 'tspin', piece: 'T' });
  for (const [x, y] of cellsOf(result.piece)) board[y][x] = 'T';
  const { cleared } = clearLines(board);
  assert.strictEqual(cleared, 2);
  assert.strictEqual(attackFor(spin, cleared, false, 0, false), 4);
});

check('T-Spin Mini: one front corner + both back corners', () => {
  const board = boardWith([[3, 21], [3, 19], [5, 19]]);
  assert.deepStrictEqual(detectSpin(board, tDown, 'rotate', 0, [0, 0]),
    { kind: 'mini', piece: 'T' });
});

check('Mini upgraded to full T-Spin by the 5th kick test dropping 2 rows', () => {
  const board = boardWith([[3, 21], [3, 19], [5, 19]]);
  assert.deepStrictEqual(detectSpin(board, tDown, 'rotate', 4, [-1, 2]),
    { kind: 'tspin', piece: 'T' });
});

check('no spin if the last movement was not a rotation', () => {
  const board = boardWith([[3, 21], [5, 21], [3, 19]]);
  assert.strictEqual(detectSpin(board, tDown, 'move', 0, [0, 0]), null);
  assert.strictEqual(detectSpin(board, tDown, 'fall', 0, [0, 0]), null);
});

check('no spin with fewer than 3 corners and room to move', () => {
  const board = boardWith([[3, 21], [5, 21]]);
  assert.strictEqual(detectSpin(board, tDown, 'rotate', 0, [0, 0]), null);
});

check('walls and floor count as occupied corners', () => {
  // T pointing right against the left wall, origin (-1,19):
  // cells (0,19)(0,20)(1,20)(0,21), centre (0,20).
  // Front corners (1,19)+(1,21) filled; back corners are inside the wall.
  const board = boardWith([[1, 19], [1, 21]]);
  const tRight = { type: 'T', state: 1, x: -1, y: 19 };
  assert.deepStrictEqual(detectSpin(board, tRight, 'rotate', 0, [0, 0]),
    { kind: 'tspin', piece: 'T' });
});

check('All-Spin: immobile S piece after rotation counts as Mini', () => {
  // S at origin (0,20): cells (1,20)(2,20)(0,21)(1,21).
  // Block right with (3,20), block up with (0,20), left is the wall.
  const board = boardWith([[3, 20], [0, 20]]);
  const s = { type: 'S', state: 0, x: 0, y: 20 };
  assert.deepStrictEqual(detectSpin(board, s, 'rotate', 0, [0, 0]),
    { kind: 'mini', piece: 'S' });
});

check('O piece never spins', () => {
  const board = boardWith([[0, 20], [5, 20], [1, 19], [2, 19]]);
  const o = { type: 'O', state: 0, x: 1, y: 20 };
  assert.strictEqual(detectSpin(board, o, 'rotate', 0, [0, 0]), null);
});

check('SRS kick: T on the floor rotates via the 3rd test (-1,-1)', () => {
  const board = emptyBoard();
  const t = { type: 'T', state: 0, x: 3, y: 20 };  // resting on the floor
  const result = tryRotate(board, t, 1);
  assert.ok(result);
  assert.strictEqual(result.kickIndex, 2);
  assert.deepStrictEqual([result.piece.x, result.piece.y, result.piece.state], [2, 19, 1]);
});

check('SRS kick: I on the floor rotates via the 5th test (+1,-2)', () => {
  const board = emptyBoard();
  const i = { type: 'I', state: 0, x: 3, y: 20 };  // flat on the floor
  const result = tryRotate(board, i, 1);
  assert.ok(result);
  assert.strictEqual(result.kickIndex, 4);
  assert.deepStrictEqual([result.piece.x, result.piece.y, result.piece.state], [4, 18, 1]);
});

check('rotation fails when every kick test collides', () => {
  const board = emptyBoard();
  for (let y = 0; y < ROWS; y++) {
    for (let x = 0; x < 10; x++) board[y][x] = 'J';
  }
  // Carve out exactly the T spawn cells.
  board[20][4] = null; board[21][3] = null; board[21][4] = null; board[21][5] = null;
  const t = { type: 'T', state: 0, x: 3, y: 20 };
  assert.strictEqual(tryRotate(board, t, 1), null);
});

check('scoring tables', () => {
  assert.strictEqual(baseScore({ kind: 'tspin' }, 2), 1200);  // T-Spin Double
  assert.strictEqual(baseScore({ kind: 'tspin' }, 0), 400);
  assert.strictEqual(baseScore({ kind: 'mini' }, 1), 200);
  assert.strictEqual(baseScore(null, 4), 800);                // Tetris
  assert.strictEqual(baseScore(null, 1), 100);
  assert.ok(isDifficult(null, 4));
  assert.ok(isDifficult({ kind: 'mini' }, 1));
  assert.ok(!isDifficult({ kind: 'tspin' }, 0));              // no-line spin keeps B2B
  assert.ok(!isDifficult(null, 2));
});

check('line clear collapses rows', () => {
  const board = emptyBoard();
  board[ROWS - 1].fill('I');
  board[ROWS - 2].fill('I');
  board[ROWS - 3][0] = 'T';
  const { board: after, cleared } = clearLines(board);
  assert.strictEqual(cleared, 2);
  assert.strictEqual(after[ROWS - 1][0], 'T');
  assert.ok(after[ROWS - 2].every(c => !c));
});

check('7-bag contains each piece exactly once', () => {
  const bag = shuffledBag(Math.random);
  assert.deepStrictEqual([...bag].sort(), ['I', 'J', 'L', 'O', 'S', 'T', 'Z']);
});

check('versus attack table', () => {
  assert.strictEqual(attackFor(null, 1, false, 0, false), 0);   // single
  assert.strictEqual(attackFor(null, 2, false, 0, false), 1);   // double
  assert.strictEqual(attackFor(null, 4, false, 0, false), 4);   // Tetris
  assert.strictEqual(attackFor(null, 4, true, 0, false), 5);    // B2B Tetris
  assert.strictEqual(attackFor({ kind: 'tspin' }, 2, false, 0, false), 4);
  assert.strictEqual(attackFor({ kind: 'tspin' }, 3, true, 0, false), 7);
  assert.strictEqual(attackFor({ kind: 'mini' }, 1, false, 0, false), 2);  // DS rules
  assert.strictEqual(attackFor({ kind: 'mini' }, 2, false, 0, false), 4);  // DS rules
  assert.strictEqual(attackFor(null, 2, false, 3, false), 3);   // double + combo
  assert.strictEqual(attackFor(null, 1, false, 0, true), 10);   // perfect clear
});

check('seeded RNG gives both players the same piece sequence', () => {
  const seqA = [], seqB = [];
  const rngA = mulberry32(12345), rngB = mulberry32(12345);
  for (let i = 0; i < 5; i++) seqA.push(...shuffledBag(rngA));
  for (let i = 0; i < 5; i++) seqB.push(...shuffledBag(rngB));
  assert.deepStrictEqual(seqA, seqB);
  const rngC = mulberry32(999);
  assert.notDeepStrictEqual(shuffledBag(rngC), seqA.slice(0, 7));
});

check('garbage rises from the bottom with one hole', () => {
  const board = emptyBoard();
  board[ROWS - 1][0] = 'T';
  const { board: after, toppedOut } = applyGarbage(board, 2, 5);
  assert.strictEqual(toppedOut, false);
  assert.strictEqual(after[ROWS - 3][0], 'T');        // pushed up 2
  assert.strictEqual(after[ROWS - 1][5], null);       // hole
  assert.strictEqual(after[ROWS - 1][4], 'G');
  assert.strictEqual(after[ROWS - 2][5], null);
});

check('garbage pushing the stack out of the top is a top-out', () => {
  const board = emptyBoard();
  board[0][0] = 'T';
  assert.strictEqual(applyGarbage(board, 1, 5).toppedOut, true);
});

console.log(`\n${passed} tests passed`);
