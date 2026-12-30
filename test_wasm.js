'use strict';
// Run: node test_wasm.js   (build first: ./build_wasm.sh)
// Logic tests against the WASM core, mirroring test.js, plus
// game-level tests (hold, lock delay, DAS, garbage cancel/apply).
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const bytes = fs.readFileSync(path.join(__dirname, 'tetris.wasm'));
const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
const e = instance.exports;

// Piece types: 0=I 1=J 2=L 3=O 4=S 5=T 6=Z. Spin kinds: 0 none 1 tspin 2 mini.
const I = 0, J = 1, O = 3, S = 4, T = 5;
const ROTATE = 1, MOVE = 2, FALL = 3;
const ROWS = 22;

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log('ok -', name);
}
function boardWith(cells) {
  e.t_clear_board();
  for (const [x, y] of cells) e.t_set_cell(x, y, J + 1);
}
function unpackRotate(packed) {
  if (packed < 0) return null;
  return {
    kickIndex: (packed >> 1) & 7,
    state: (packed >> 4) & 3,
    x: ((packed >> 6) & 63) - 16,
    y: ((packed >> 12) & 63) - 16,
  };
}

// T pointing down at origin (3,19): centre (4,20),
// front corners (3,21)+(5,21), back corners (3,19)+(5,19).
check('T-Spin: both front corners + one back corner = full T-Spin', () => {
  boardWith([[3, 21], [5, 21], [3, 19]]);
  assert.strictEqual(e.t_detect_spin(T, 2, 3, 19, ROTATE, 0, 0), 1);
});

check('classic T-Spin Double slot end to end: rotate in, clear 2, send 4', () => {
  e.t_clear_board();
  for (let x = 0; x < 10; x++) {
    if (![3, 4, 5].includes(x)) e.t_set_cell(x, 20, J + 1);
    if (x !== 4) e.t_set_cell(x, 21, J + 1);
  }
  e.t_set_cell(3, 19, J + 1);  // overhang corner
  const result = unpackRotate(e.t_try_rotate(T, 1, 3, 19, 1));
  assert.ok(result);
  assert.deepStrictEqual([result.state, result.x, result.y], [2, 3, 19]);
  const spin = e.t_detect_spin(T, result.state, result.x, result.y,
    ROTATE, result.kickIndex, 0);
  assert.strictEqual(spin, 1);
  // Place the T cells: state 2 at (3,19) -> (3,20)(4,20)(5,20)(4,21)
  for (const [x, y] of [[3, 20], [4, 20], [5, 20], [4, 21]]) {
    e.t_set_cell(x, y, T + 1);
  }
  assert.strictEqual(e.t_clear_lines(), 2);
  assert.strictEqual(e.t_attack(spin, 2, 0, 0, 0), 4);
});

check('T-Spin Mini: one front corner + both back corners', () => {
  boardWith([[3, 21], [3, 19], [5, 19]]);
  assert.strictEqual(e.t_detect_spin(T, 2, 3, 19, ROTATE, 0, 0), 2);
});

check('Mini upgraded to full T-Spin by the 5th kick test dropping 2 rows', () => {
  boardWith([[3, 21], [3, 19], [5, 19]]);
  assert.strictEqual(e.t_detect_spin(T, 2, 3, 19, ROTATE, 4, 2), 1);
});

check('no spin if the last movement was not a rotation', () => {
  boardWith([[3, 21], [5, 21], [3, 19]]);
  assert.strictEqual(e.t_detect_spin(T, 2, 3, 19, MOVE, 0, 0), 0);
  assert.strictEqual(e.t_detect_spin(T, 2, 3, 19, FALL, 0, 0), 0);
});

check('no spin with fewer than 3 corners and room to move', () => {
  boardWith([[3, 21], [5, 21]]);
  assert.strictEqual(e.t_detect_spin(T, 2, 3, 19, ROTATE, 0, 0), 0);
});

check('walls and floor count as occupied corners', () => {
  boardWith([[1, 19], [1, 21]]);
  assert.strictEqual(e.t_detect_spin(T, 1, -1, 19, ROTATE, 0, 0), 1);
});

check('All-Spin: immobile S piece after rotation counts as Mini', () => {
  boardWith([[3, 20], [0, 20]]);
  assert.strictEqual(e.t_detect_spin(S, 0, 0, 20, ROTATE, 0, 0), 2);
});

check('O piece never spins', () => {
  boardWith([[0, 20], [5, 20], [1, 19], [2, 19]]);
  assert.strictEqual(e.t_detect_spin(O, 0, 1, 20, ROTATE, 0, 0), 0);
});

check('SRS kick: T on the floor rotates via the 3rd test (-1,-1)', () => {
  e.t_clear_board();
  const result = unpackRotate(e.t_try_rotate(T, 0, 3, 20, 1));
  assert.ok(result);
  assert.strictEqual(result.kickIndex, 2);
  assert.deepStrictEqual([result.x, result.y, result.state], [2, 19, 1]);
});

check('SRS kick: I on the floor rotates via the 5th test (+1,-2)', () => {
  e.t_clear_board();
  const result = unpackRotate(e.t_try_rotate(I, 0, 3, 20, 1));
  assert.ok(result);
  assert.strictEqual(result.kickIndex, 4);
  assert.deepStrictEqual([result.x, result.y, result.state], [4, 18, 1]);
});

check('rotation fails when every kick test collides', () => {
  e.t_clear_board();
  for (let y = 0; y < ROWS; y++)
    for (let x = 0; x < 10; x++) e.t_set_cell(x, y, J + 1);
  e.t_set_cell(4, 20, 0); e.t_set_cell(3, 21, 0);
  e.t_set_cell(4, 21, 0); e.t_set_cell(5, 21, 0);
  assert.strictEqual(e.t_try_rotate(T, 0, 3, 20, 1), -1);
});

check('scoring tables', () => {
  assert.strictEqual(e.t_base_score(1, 2), 1200);
  assert.strictEqual(e.t_base_score(1, 0), 400);
  assert.strictEqual(e.t_base_score(2, 1), 200);
  assert.strictEqual(e.t_base_score(0, 4), 800);
  assert.strictEqual(e.t_base_score(0, 1), 100);
  assert.ok(e.t_is_difficult(0, 4));
  assert.ok(e.t_is_difficult(2, 1));
  assert.ok(!e.t_is_difficult(1, 0));
  assert.ok(!e.t_is_difficult(0, 2));
});

check('line clear collapses rows', () => {
  e.t_clear_board();
  for (let x = 0; x < 10; x++) {
    e.t_set_cell(x, ROWS - 1, I + 1);
    e.t_set_cell(x, ROWS - 2, I + 1);
  }
  e.t_set_cell(0, ROWS - 3, T + 1);
  assert.strictEqual(e.t_clear_lines(), 2);
  assert.strictEqual(e.t_get_cell(0, ROWS - 1), T + 1);
  for (let x = 0; x < 10; x++) assert.strictEqual(e.t_get_cell(x, ROWS - 2), 0);
});

check('7-bag contains each piece exactly once', () => {
  e.t_seq_reset(42);
  const bag = Array.from({ length: 7 }, () => e.t_seq_next());
  assert.deepStrictEqual([...bag].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6]);
});

check('versus attack table (DS mini single = 2)', () => {
  assert.strictEqual(e.t_attack(0, 1, 0, 0, 0), 0);
  assert.strictEqual(e.t_attack(0, 2, 0, 0, 0), 1);
  assert.strictEqual(e.t_attack(0, 4, 0, 0, 0), 4);
  assert.strictEqual(e.t_attack(0, 4, 1, 0, 0), 5);
  assert.strictEqual(e.t_attack(1, 2, 0, 0, 0), 4);
  assert.strictEqual(e.t_attack(1, 3, 1, 0, 0), 7);
  assert.strictEqual(e.t_attack(2, 1, 0, 0, 0), 2);  // DS rules
  assert.strictEqual(e.t_attack(2, 2, 0, 0, 0), 4);  // DS rules
  assert.strictEqual(e.t_attack(0, 2, 0, 3, 0), 3);
  assert.strictEqual(e.t_attack(0, 1, 0, 0, 1), 10);
});

check('seeded RNG gives both players the same piece sequence', () => {
  e.t_seq_reset(12345);
  const seqA = Array.from({ length: 35 }, () => e.t_seq_next());
  e.t_seq_reset(12345);
  const seqB = Array.from({ length: 35 }, () => e.t_seq_next());
  assert.deepStrictEqual(seqA, seqB);
  // Matches the JS mulberry32 bag for seed 12345: S I T O L J Z
  assert.deepStrictEqual(seqA.slice(0, 7), [4, 0, 5, 3, 2, 1, 6]);
  e.t_seq_reset(999);
  const seqC = Array.from({ length: 7 }, () => e.t_seq_next());
  assert.notDeepStrictEqual(seqC, seqA.slice(0, 7));
});

check('garbage rises from the bottom with one hole', () => {
  e.t_clear_board();
  e.t_set_cell(0, ROWS - 1, T + 1);
  assert.strictEqual(e.t_apply_garbage(2, 5), 0);
  assert.strictEqual(e.t_get_cell(0, ROWS - 3), T + 1);
  assert.strictEqual(e.t_get_cell(5, ROWS - 1), 0);
  assert.strictEqual(e.t_get_cell(4, ROWS - 1), 8);
  assert.strictEqual(e.t_get_cell(5, ROWS - 2), 0);
});

check('garbage pushing the stack out of the top is a top-out', () => {
  e.t_clear_board();
  e.t_set_cell(0, 0, T + 1);
  assert.strictEqual(e.t_apply_garbage(1, 5), 1);
});

/* ---------------- game-level tests ---------------- */

check('spawn is fully visible and hard drop locks + scores', () => {
  e.core_set_versus(0);
  e.core_reset(12345);
  assert.strictEqual(e.core_cur_type(), S);
  assert.ok(e.core_cur_y() >= 1);  // lowest cell on 2nd visible row
  const seqBefore = e.core_lock_seq();
  e.core_hard_drop();
  assert.strictEqual(e.core_lock_seq(), seqBefore + 1);
  assert.ok(e.core_score() > 0);
  assert.strictEqual(e.core_cur_type(), I);  // next in seeded sequence
});

check('hold swaps once per piece', () => {
  e.core_reset(12345);
  const first = e.core_cur_type();
  e.core_hold();
  assert.strictEqual(e.core_hold_type(), first);
  assert.strictEqual(e.core_can_hold(), 0);
  const afterHold = e.core_cur_type();
  e.core_hold();  // second hold before locking is a no-op
  assert.strictEqual(e.core_cur_type(), afterHold);
  e.core_hard_drop();
  assert.strictEqual(e.core_can_hold(), 1);
  e.core_hold();
  assert.strictEqual(e.core_cur_type(), first);  // swapped back
});

check('lock delay: grounded piece locks after 500 ms, move resets it', () => {
  e.core_reset(7);
  // Drop to the floor without locking: soft steps until grounded.
  let guard = 0;
  while (!e.core_grounded() && guard++ < 40) e.core_soft_step();
  assert.ok(e.core_grounded());
  const seq = e.core_lock_seq();
  e.core_tick(400, 0);
  assert.strictEqual(e.core_lock_seq(), seq);  // not yet locked
  e.core_move(-1);                              // shift resets lock timer
  e.core_tick(400, 0);
  assert.strictEqual(e.core_lock_seq(), seq);  // still alive after reset
  e.core_tick(200, 0);
  assert.strictEqual(e.core_lock_seq(), seq + 1);  // locked at 500 ms
});

check('tap down: one row; grounded tap locks immediately (DS firm drop)', () => {
  e.core_reset(7);
  const y0 = e.core_cur_y();
  e.core_press_down();
  assert.strictEqual(e.core_cur_y(), y0 + 1);
  let guard = 0;
  while (!e.core_grounded() && guard++ < 40) e.core_soft_step();
  const seq = e.core_lock_seq();
  e.core_press_down();
  assert.strictEqual(e.core_lock_seq(), seq + 1);
});

check('DAS/ARR: immediate move, repeat after DAS then every ARR', () => {
  e.core_reset(7);
  e.core_set_handling(120, 10, 50);
  const x0 = e.core_cur_x();
  e.core_set_dir(-1);
  assert.strictEqual(e.core_cur_x(), x0 - 1);  // immediate
  e.core_tick(119, 0);
  assert.strictEqual(e.core_cur_x(), x0 - 1);  // DAS not yet elapsed
  e.core_tick(1, 0);
  assert.strictEqual(e.core_cur_x(), x0 - 2);  // first repeat at 120 ms
  e.core_tick(10, 0);
  assert.strictEqual(e.core_cur_x(), x0 - 3);  // ARR repeat
  e.core_set_dir(0);
  e.core_tick(500, 0);
  assert.strictEqual(e.core_cur_x(), x0 - 3);  // released: no more moves
});

check('versus: pending garbage rises on a non-clearing lock', () => {
  e.core_set_versus(1);
  e.core_reset(7);
  e.core_add_pending(2, 5);
  assert.strictEqual(e.core_pending_total(), 2);
  e.core_hard_drop();  // clears nothing
  assert.strictEqual(e.core_pending_total(), 0);
  assert.strictEqual(e.core_board_cell(4, ROWS - 1), 8);  // garbage
  assert.strictEqual(e.core_board_cell(5, ROWS - 1), 0);  // hole
  e.core_set_versus(0);
});

check('gravity: piece falls on its own in tick', () => {
  e.core_reset(7);
  const y0 = e.core_cur_y();
  e.core_tick(3000, 0);  // level 1 gravity is 1 s/row
  assert.ok(e.core_cur_y() >= y0 + 2);
});

console.log(`\n${passed} tests passed`);
