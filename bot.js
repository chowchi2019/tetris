'use strict';
/*
 * Muse's versus Tetris bot. Plays through the same room relay as a human:
 *   node bot.js --create            create a room and wait for an opponent
 *   node bot.js --join ABC123       join an existing room
 *   node bot.js --create --pace 900 milliseconds per piece (default 1400)
 *
 * Placement search enumerates every rotation/column drop, evaluates the
 * resulting board (height, holes, bumpiness, clears, attack value) with
 * one piece of lookahead, and occasionally picks a sub-optimal move so it
 * plays like a decent human rather than a perfect engine.
 */
const {
  COLS, ROWS, HIDDEN, emptyBoard, cellsOf, collides, detectSpin,
  clearLines, shuffledBag, attackFor, mulberry32, applyGarbage, isDifficult,
} = require('./tetris_logic.js');

const API = process.env.TETRIS_API ||
  'https://dune.ai2027.dpdns.org/cgi-bin/versus.py';
const args = process.argv.slice(2);
const paceArg = args.indexOf('--pace');
const PACE = paceArg >= 0 ? +args[paceArg + 1] : 1400;
const joinArg = args.indexOf('--join');
const minutesArg = args.indexOf('--minutes');
const MINUTES = minutesArg >= 0 ? Math.max(1, +args[minutesArg + 1] || 30) : 30;
const JOIN_CODE = joinArg >= 0 ? args[joinArg + 1] : null;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const log = (...parts) =>
  console.log(new Date().toISOString(), ...parts);

async function request(body) {
  const response = await fetch(API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return response.json();
}

/* ------------------------- placement evaluation ------------------------ */
function columnHeights(board) {
  const heights = Array(COLS).fill(0);
  for (let x = 0; x < COLS; x++) {
    for (let y = 0; y < ROWS; y++) {
      if (board[y][x]) { heights[x] = ROWS - y; break; }
    }
  }
  return heights;
}

function evaluate(board, cleared, attack) {
  const heights = columnHeights(board);
  const aggregate = heights.reduce((a, b) => a + b, 0);
  const maxHeight = Math.max(...heights);
  let holes = 0;
  for (let x = 0; x < COLS; x++) {
    let seenBlock = false;
    for (let y = 0; y < ROWS; y++) {
      if (board[y][x]) seenBlock = true;
      else if (seenBlock) holes++;
    }
  }
  let bumpiness = 0;
  for (let x = 0; x < COLS - 1; x++) {
    bumpiness += Math.abs(heights[x] - heights[x + 1]);
  }
  return -0.51 * aggregate + 0.76 * cleared - 0.36 * holes
    - 0.18 * bumpiness + 1.1 * attack
    - (maxHeight > 16 ? (maxHeight - 16) * 1.5 : 0);
}

// All straight-drop placements of `type` on `board`.
function placements(board, type, context) {
  const results = [];
  for (let state = 0; state < 4; state++) {
    for (let x = -3; x < COLS; x++) {
      const piece = { type, state, x, y: 0 };
      if (collides(board, piece)) continue;
      while (!collides(board, { ...piece, y: piece.y + 1 })) piece.y++;
      const cells = cellsOf(piece);
      if (cells.some(([cx, cy]) => cx < 0 || cx >= COLS || cy >= ROWS)) continue;
      const next = board.map(row => row.slice());
      for (const [cx, cy] of cells) if (cy >= 0) next[cy][cx] = type;
      const spin = detectSpin(board, piece, 'rotate', 0);
      const { board: clearedBoard, cleared } = clearLines(next);
      const perfect = cleared > 0 &&
        clearedBoard.every(row => row.every(cell => !cell));
      const b2bBonus = context.b2b && isDifficult(spin, cleared);
      const combo = cleared > 0 ? context.combo + 1 : -1;
      const attack = attackFor(spin, cleared, b2bBonus, combo, perfect);
      results.push({
        piece, spin, cleared, perfect, attack,
        board: clearedBoard,
        value: evaluate(clearedBoard, cleared, attack)
          + (spin && cleared > 0 ? 1.5 : 0),
        toppedOut: cells.some(([, cy]) => cy < HIDDEN),
      });
    }
  }
  return results;
}

function bestPlacement(board, type, nextType, context) {
  const options = placements(board, type, context);
  if (!options.length) return null;
  for (const option of options) {
    if (option.toppedOut) { option.value -= 100; continue; }
    if (nextType) {
      const followUps = placements(option.board, nextType, {
        b2b: isDifficult(option.spin, option.cleared) ||
          (context.b2b && option.cleared === 0),
        combo: option.cleared > 0 ? context.combo + 1 : -1,
      });
      const bestFollow = followUps.length
        ? Math.max(...followUps.map(f => f.value)) : -50;
      option.value += 0.45 * bestFollow;
    }
  }
  options.sort((a, b) => b.value - a.value);
  // Human imperfection: sometimes take the 2nd/3rd best move.
  const roll = Math.random();
  if (roll < 0.08 && options.length > 2) return options[2];
  if (roll < 0.2 && options.length > 1) return options[1];
  return options[0];
}

/* ------------------------------ bot client ----------------------------- */
class Bot {
  constructor() {
    this.room = null;
    this.player = 0;
    this.token = null;
    this.ready = true;
    this.round = 0;
    this.localRound = 0;
    this.playing = false;
    this.over = false;
    this.outbox = [];
    this.nextEventId = 1;
    this.ack = 0;
    this.seq = 0;
    this.seenEvents = new Set();
    this.syncing = 0;
    this.lastOpponentSeen = Date.now();
    this.resetBoard(null);
  }

  resetBoard(seed) {
    this.rng = seed == null ? Math.random : mulberry32(seed);
    this.board = emptyBoard();
    this.queue = [];
    this.refill();
    this.hold = null;
    this.canHold = true;
    this.score = 0;
    this.lines = 0;
    this.combo = -1;
    this.b2b = false;
    this.pending = [];
    this.currentType = this.queue[0];
  }

  refill() {
    while (this.queue.length < 14) this.queue.push(...shuffledBag(this.rng));
  }

  pendingTotal() {
    return this.pending.reduce((sum, batch) => sum + batch.lines, 0);
  }

  queueEvent(event) {
    event.id = this.nextEventId++;
    this.outbox.push(event);
  }

  snapshot() {
    const grid = this.board.slice(HIDDEN).map(row => row.map(c => c || '.'));
    if (this.playing && !this.over && this.currentType) {
      const piece = { type: this.currentType, state: 0, x: 3, y: HIDDEN };
      for (const [x, y] of cellsOf(piece)) {
        if (y >= HIDDEN && y < ROWS && x >= 0 && x < COLS &&
            grid[y - HIDDEN][x] === '.') {
          grid[y - HIDDEN][x] = this.currentType;
        }
      }
    }
    return grid.map(row => row.join('')).join('');
  }

  async sync() {
    if (this.syncing >= 3) return;
    this.syncing++;
    try {
      const data = await request({
        action: 'sync',
        room: this.room,
        player: this.player,
        token: this.token,
        ready: this.ready,
        ack: this.ack,
        seq: ++this.seq,
        round: this.localRound,
        events: this.outbox,
        state: {
          board: this.snapshot(),
          score: this.score,
          lines: this.lines,
          alive: !this.over,
          pending: this.pendingTotal(),
        },
      });
      if (!data.ok) { log('sync error:', data.error); return; }
      if (data.ackClientEvent) {
        this.outbox = this.outbox.filter(e => e.id > data.ackClientEvent);
      }
      if (data.opponentJoined) this.lastOpponentSeen = Date.now();

      for (const event of data.events || []) {
        this.ack = Math.max(this.ack, event.id);
        if (this.seenEvents.has(event.id)) continue;
        this.seenEvents.add(event.id);
        if (event.round !== this.round && this.localRound !== 0) continue;
        if (event.type === 'attack' && !this.over) {
          this.pending.push({ lines: event.lines, hole: event.hole || 0 });
          log(`incoming garbage: ${event.lines} lines (pending ${this.pendingTotal()})`);
        } else if (event.type === 'lose' && !this.over) {
          this.over = true;
          this.playing = false;
          this.ready = false;
          log('opponent topped out — Muse wins this round 🎉');
          setTimeout(() => { this.ready = true; log('ready for rematch'); }, 2000);
        }
      }

      if (data.status === 'playing' && this.localRound !== data.round) {
        this.round = data.round;
        this.localRound = data.round;
        this.over = false;
        this.ack = 0;
        this.outbox = [];
        this.nextEventId = 1;
        this.seenEvents = new Set();
        const offset = data.serverNow * 1000 - Date.now();
        const delay = Math.max(0, data.startAt * 1000 - offset - Date.now());
        log(`round ${data.round} starts in ${Math.round(delay)}ms`);
        setTimeout(() => {
          this.resetBoard(data.seed);
          this.playing = true;
          log('match started, good luck!');
        }, delay);
      }
    } catch (err) {
      // transient; next poll retries
    } finally {
      this.syncing--;
    }
  }

  playOnePiece() {
    this.refill();
    let type = this.queue[0];
    const context = { b2b: this.b2b, combo: this.combo };
    let move = bestPlacement(this.board, type, this.queue[1], context);

    // Consider holding.
    let usedHold = false;
    if (this.canHold) {
      const holdType = this.hold || this.queue[1];
      const holdNext = this.hold ? this.queue[1] : this.queue[2];
      const holdMove = bestPlacement(this.board, holdType, holdNext, context);
      if (holdMove && (!move || holdMove.value > move.value + 1.2)) {
        if (this.hold) {
          this.hold = type;
          this.queue.shift();
        } else {
          this.hold = type;
          this.queue.splice(0, 2);
        }
        type = holdType;
        move = holdMove;
        usedHold = true;
      }
    }
    if (!move) { this.topOut(); return; }
    if (!usedHold) this.queue.shift();
    this.canHold = !usedHold;
    this.refill();
    this.currentType = this.queue[0];

    this.board = move.board;
    this.lines += move.cleared;
    this.combo = move.cleared > 0 ? this.combo + 1 : -1;
    const difficult = isDifficult(move.spin, move.cleared);
    if (difficult) this.b2b = true;
    else if (move.cleared > 0) this.b2b = false;
    if (move.spin && move.cleared > 0) {
      log(`spin clear x${move.cleared}, attack ${move.attack}`);
    }

    // Attack cancels pending garbage first; the rest is sent.
    let attack = move.attack;
    while (attack > 0 && this.pending.length) {
      const cancel = Math.min(attack, this.pending[0].lines);
      this.pending[0].lines -= cancel;
      attack -= cancel;
      if (this.pending[0].lines === 0) this.pending.shift();
    }
    if (attack > 0) {
      this.queueEvent({
        type: 'attack', lines: attack,
        hole: Math.floor(Math.random() * COLS),
      });
      log(`sending ${attack} garbage lines`);
    }
    if (move.cleared === 0 && this.pending.length) {
      for (const batch of this.pending) {
        const raised = applyGarbage(this.board, batch.lines, batch.hole);
        this.board = raised.board;
        if (raised.toppedOut) { this.topOut(); return; }
      }
      this.pending = [];
    }
    if (move.toppedOut) { this.topOut(); return; }
    this.sync();
  }

  topOut() {
    if (this.over) return;
    this.over = true;
    this.playing = false;
    this.ready = false;
    this.queueEvent({ type: 'lose' });
    log('Muse topped out — opponent wins this round');
    setTimeout(() => { this.ready = true; log('ready for rematch'); }, 2000);
    this.sync();
  }

  async run() {
    const data = JOIN_CODE
      ? await request({ action: 'join', room: JOIN_CODE })
      : await request({ action: 'create' });
    if (!data.ok) throw new Error(data.error || 'could not enter room');
    this.room = data.room;
    this.player = data.player;
    this.token = data.token;
    this.round = data.round;
    log(`in room ${this.room} as player ${this.player}`);
    log(`invite: https://dune.ai2027.dpdns.org/tetris.html?room=${this.room}`);

    setInterval(() => this.sync(), 300);
    this.sync();

    const deadline = Date.now() + MINUTES * 60 * 1000;
    while (Date.now() < deadline) {
      if (this.playing && !this.over) {
        const pace = Math.max(650, PACE - this.lines * 8);
        await sleep(pace);
        if (this.playing && !this.over) this.playOnePiece();
      } else {
        await sleep(300);
      }
    }
    log(`bot session ended (${MINUTES} minute cap)`);
    process.exit(0);
  }
}

new Bot().run().catch(err => {
  console.error('bot failed:', err.message);
  process.exit(1);
});
