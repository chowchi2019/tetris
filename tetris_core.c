/* Tetris core in C, compiled to freestanding wasm32 (see build_wasm.sh).
 *
 * All game logic lives here: board, 7-bag, SRS rotation + wall kicks,
 * T-Spin/Mini/All-Spin detection, scoring/B2B/combo, DS attack rules
 * (Mini T-Spin Single sends 2), garbage queue/cancel/apply, hold,
 * lock delay + move reset, DAS/ARR, gravity, soft/hard drop.
 * The JS shell does rendering, input devices and versus networking,
 * and reads state through the getters below. Lock side effects
 * (action text, rumble, versus attack event) are reported through
 * the ev_* fields whenever lock_seq() changes.
 *
 * Piece types: 0=I 1=J 2=L 3=O 4=S 5=T 6=Z. Board cells: 0=empty,
 * 1..7 = piece type+1, 8 = garbage.
 */
#define EXPORT __attribute__((visibility("default")))

#define COLS 10
#define ROWS 22
#define HIDDEN 2
#define LOCK_DELAY 500
#define MAX_LOCK_RESETS 15

typedef unsigned int u32;
typedef unsigned char u8;

/* SRS shapes: [piece][state][cell][x,y] */
static const signed char SHAPES[7][4][4][2] = {
  /* I */ {{{0,1},{1,1},{2,1},{3,1}}, {{2,0},{2,1},{2,2},{2,3}},
           {{0,2},{1,2},{2,2},{3,2}}, {{1,0},{1,1},{1,2},{1,3}}},
  /* J */ {{{0,0},{0,1},{1,1},{2,1}}, {{1,0},{2,0},{1,1},{1,2}},
           {{0,1},{1,1},{2,1},{2,2}}, {{1,0},{1,1},{0,2},{1,2}}},
  /* L */ {{{2,0},{0,1},{1,1},{2,1}}, {{1,0},{1,1},{1,2},{2,2}},
           {{0,1},{1,1},{2,1},{0,2}}, {{0,0},{1,0},{1,1},{1,2}}},
  /* O */ {{{1,0},{2,0},{1,1},{2,1}}, {{1,0},{2,0},{1,1},{2,1}},
           {{1,0},{2,0},{1,1},{2,1}}, {{1,0},{2,0},{1,1},{2,1}}},
  /* S */ {{{1,0},{2,0},{0,1},{1,1}}, {{1,0},{1,1},{2,1},{2,2}},
           {{1,1},{2,1},{0,2},{1,2}}, {{0,0},{0,1},{1,1},{1,2}}},
  /* T */ {{{1,0},{0,1},{1,1},{2,1}}, {{1,0},{1,1},{2,1},{1,2}},
           {{0,1},{1,1},{2,1},{1,2}}, {{1,0},{0,1},{1,1},{1,2}}},
  /* Z */ {{{0,0},{1,0},{1,1},{2,1}}, {{2,0},{1,1},{2,1},{1,2}},
           {{0,1},{1,1},{1,2},{2,2}}, {{1,0},{0,1},{1,1},{0,2}}},
};

/* SRS wall kicks, indexed [from][to][test][dx,dy]; only adjacent
 * transitions are used. JLSTZ table, then I table. */
static const signed char KICKS_JLSTZ[4][4][5][2] = {
  /* from 0 */ {{{0,0},{0,0},{0,0},{0,0},{0,0}},
                {{0,0},{-1,0},{-1,-1},{0,2},{-1,2}},   /* 0>1 */
                {{0,0},{0,0},{0,0},{0,0},{0,0}},
                {{0,0},{1,0},{1,-1},{0,2},{1,2}}},     /* 0>3 */
  /* from 1 */ {{{0,0},{1,0},{1,1},{0,-2},{1,-2}},    /* 1>0 */
                {{0,0},{0,0},{0,0},{0,0},{0,0}},
                {{0,0},{1,0},{1,1},{0,-2},{1,-2}},    /* 1>2 */
                {{0,0},{0,0},{0,0},{0,0},{0,0}}},
  /* from 2 */ {{{0,0},{0,0},{0,0},{0,0},{0,0}},
                {{0,0},{-1,0},{-1,-1},{0,2},{-1,2}},   /* 2>1 */
                {{0,0},{0,0},{0,0},{0,0},{0,0}},
                {{0,0},{1,0},{1,-1},{0,2},{1,2}}},     /* 2>3 */
  /* from 3 */ {{{0,0},{-1,0},{-1,1},{0,-2},{-1,-2}},  /* 3>0 */
                {{0,0},{0,0},{0,0},{0,0},{0,0}},
                {{0,0},{-1,0},{-1,1},{0,-2},{-1,-2}},  /* 3>2 */
                {{0,0},{0,0},{0,0},{0,0},{0,0}}},
};
static const signed char KICKS_I[4][4][5][2] = {
  /* from 0 */ {{{0,0},{0,0},{0,0},{0,0},{0,0}},
                {{0,0},{-2,0},{1,0},{-2,1},{1,-2}},    /* 0>1 */
                {{0,0},{0,0},{0,0},{0,0},{0,0}},
                {{0,0},{-1,0},{2,0},{-1,-2},{2,1}}},   /* 0>3 */
  /* from 1 */ {{{0,0},{2,0},{-1,0},{2,-1},{-1,2}},    /* 1>0 */
                {{0,0},{0,0},{0,0},{0,0},{0,0}},
                {{0,0},{-1,0},{2,0},{-1,-2},{2,1}},    /* 1>2 */
                {{0,0},{0,0},{0,0},{0,0},{0,0}}},
  /* from 2 */ {{{0,0},{0,0},{0,0},{0,0},{0,0}},
                {{0,0},{1,0},{-2,0},{1,2},{-2,-1}},    /* 2>1 */
                {{0,0},{0,0},{0,0},{0,0},{0,0}},
                {{0,0},{2,0},{-1,0},{2,-1},{-1,2}}},   /* 2>3 */
  /* from 3 */ {{{0,0},{1,0},{-2,0},{1,2},{-2,-1}},    /* 3>0 */
                {{0,0},{0,0},{0,0},{0,0},{0,0}},
                {{0,0},{-2,0},{1,0},{-2,1},{1,-2}},    /* 3>2 */
                {{0,0},{0,0},{0,0},{0,0},{0,0}}},
};

static const int SCORE_NORMAL[5] = {0, 100, 300, 500, 800};
static const int SCORE_TSPIN[4]  = {400, 800, 1200, 1600};
static const int SCORE_MINI[4]   = {100, 200, 400, 600};
static const int ATTACK_NORMAL[5] = {0, 0, 1, 2, 4};
static const int ATTACK_TSPIN[4]  = {0, 2, 4, 6};
static const int ATTACK_MINI[4]   = {0, 2, 4, 6}; /* DS: mini single = 2, mini double = 4 */
static const int COMBO_ATTACK[11] = {0, 1, 1, 2, 2, 3, 3, 4, 4, 4, 5};
static const int PC_BONUS[5] = {0, 800, 1200, 1800, 2000};

/* ---------------- RNG (mulberry32, identical to the JS version) -------- */
static u32 rng_state;
static double rng_next(void) {
  u32 a = rng_state + 0x6D2B79F5u;
  rng_state = a;
  u32 t = (a ^ (a >> 15)) * (1u | a);
  t = (t + ((t ^ (t >> 7)) * (61u | t))) ^ t;
  return (double)(t ^ (t >> 14)) / 4294967296.0;
}

/* ---------------- board helpers (operate on a passed board) ------------ */
static int collides(const u8 *board, int type, int state, int x, int y) {
  for (int i = 0; i < 4; i++) {
    int cx = x + SHAPES[type][state][i][0];
    int cy = y + SHAPES[type][state][i][1];
    if (cx < 0 || cx >= COLS || cy >= ROWS) return 1;
    if (cy >= 0 && board[cy * COLS + cx]) return 1;
  }
  return 0;
}
static int can_move(const u8 *board, int type, int state, int x, int y,
                    int dx, int dy) {
  return !collides(board, type, state, x + dx, y + dy);
}
/* Returns kick index or -1; writes result into out[3] = state,x,y and
 * the kick offset into kick[2]. */
static int try_rotate(const u8 *board, int type, int state, int x, int y,
                      int dir, int *out, int *kick) {
  if (type == 3) { /* O never kicks */
    out[0] = state; out[1] = x; out[2] = y; kick[0] = 0; kick[1] = 0;
    return 0;
  }
  int to = (state + dir + 4) & 3;
  const signed char (*table)[4][5][2] =
      (type == 0) ? KICKS_I : KICKS_JLSTZ;
  for (int i = 0; i < 5; i++) {
    int dx = table[state][to][i][0];
    int dy = table[state][to][i][1];
    if (!collides(board, type, to, x + dx, y + dy)) {
      out[0] = to; out[1] = x + dx; out[2] = y + dy;
      kick[0] = dx; kick[1] = dy;
      return i;
    }
  }
  return -1;
}
static int is_occupied(const u8 *board, int x, int y) {
  if (x < 0 || x >= COLS || y >= ROWS) return 1; /* walls/floor count */
  if (y < 0) return 0;                            /* open sky does not */
  return board[y * COLS + x] != 0;
}
static int is_immobile(const u8 *board, int type, int state, int x, int y) {
  return !can_move(board, type, state, x, y, -1, 0) &&
         !can_move(board, type, state, x, y, 1, 0) &&
         !can_move(board, type, state, x, y, 0, -1);
}
/* Spin kind: 0 none, 1 tspin, 2 mini. last_move: 0 none,1 rotate,2 move,3 fall */
static int detect_spin(const u8 *board, int type, int state, int x, int y,
                       int last_move, int kick_index, int kick_dy) {
  if (last_move != 1 || type == 3) return 0;
  if (type == 5) { /* T */
    int cx = x + 1, cy = y + 1;
    int tl = is_occupied(board, cx - 1, cy - 1);
    int tr = is_occupied(board, cx + 1, cy - 1);
    int bl = is_occupied(board, cx - 1, cy + 1);
    int br = is_occupied(board, cx + 1, cy + 1);
    int front;
    if (state == 0) front = tl + tr;
    else if (state == 1) front = tr + br;
    else if (state == 2) front = bl + br;
    else front = tl + bl;
    int total = tl + tr + bl + br;
    if (total >= 3) {
      if (front == 2) return 1;
      if (kick_index == 4 && kick_dy == 2) return 1; /* TST kick upgrade */
      return 2;
    }
    if (is_immobile(board, type, state, x, y)) return 2;
    return 0;
  }
  if (is_immobile(board, type, state, x, y)) return 2; /* all-spin */
  return 0;
}
static int base_score(int kind, int lines) {
  if (kind == 1) return SCORE_TSPIN[lines];
  if (kind == 2) return SCORE_MINI[lines];
  return SCORE_NORMAL[lines];
}
static int is_difficult(int kind, int lines) {
  return lines == 4 || (kind != 0 && lines > 0);
}
static int attack_for(int kind, int lines, int b2b_bonus, int combo,
                      int perfect_clear) {
  if (perfect_clear) return 10;
  int attack;
  if (kind == 1) attack = ATTACK_TSPIN[lines];
  else if (kind == 2) attack = ATTACK_MINI[lines];
  else attack = ATTACK_NORMAL[lines];
  if (b2b_bonus) attack += 1;
  if (combo > 0) attack += COMBO_ATTACK[combo < 10 ? combo : 10];
  return attack;
}
static int clear_lines(u8 *board) {
  int write = ROWS - 1, cleared = 0;
  for (int y = ROWS - 1; y >= 0; y--) {
    int full = 1;
    for (int x = 0; x < COLS; x++)
      if (!board[y * COLS + x]) { full = 0; break; }
    if (full) { cleared++; continue; }
    if (write != y)
      for (int x = 0; x < COLS; x++) board[write * COLS + x] = board[y * COLS + x];
    write--;
  }
  for (; write >= 0; write--)
    for (int x = 0; x < COLS; x++) board[write * COLS + x] = 0;
  return cleared;
}
/* Returns topped_out. */
static int apply_garbage(u8 *board, int rows, int hole) {
  if (rows <= 0) return 0;
  int topped = 0;
  for (int y = 0; y < rows && y < ROWS; y++)
    for (int x = 0; x < COLS; x++)
      if (board[y * COLS + x]) topped = 1;
  for (int y = 0; y < ROWS - rows; y++)
    for (int x = 0; x < COLS; x++)
      board[y * COLS + x] = board[(y + rows) * COLS + x];
  for (int y = ROWS - rows; y < ROWS; y++)
    for (int x = 0; x < COLS; x++)
      board[y * COLS + x] = (x == hole) ? 0 : 8;
  return topped;
}

/* ---------------- game state ---------------- */
static u8 board[ROWS * COLS];
static int queue[64], queue_len;
static int cur_type, cur_state, cur_x, cur_y;
static int hold_type, can_hold;
static int score, lines_total, level, combo, b2b;
static int started, game_over, spin_count;
static int last_move, last_kick_index, last_kick_dy;
static double drop_acc;
static int lock_timer, lock_resets;
static int versus_active;
static int pending_lines[64], pending_hole[64], pending_count;
static int das_ms = 120, arr_ms = 10, soft_ms = 50;
static int das_dir, das_since, das_last_repeat;
/* lock event report */
static int lock_seq;
static int ev_spin_kind, ev_spin_piece, ev_cleared, ev_b2b_bonus;
static int ev_perfect, ev_combo, ev_attack_raw, ev_attack_send, ev_cancelled;

static void refill_queue(void) {
  while (queue_len < 14) {
    int bag[7] = {0, 1, 2, 3, 4, 5, 6};
    for (int i = 6; i > 0; i--) {
      int j = (int)(rng_next() * (i + 1));
      int tmp = bag[i]; bag[i] = bag[j]; bag[j] = tmp;
    }
    for (int i = 0; i < 7; i++) queue[queue_len++] = bag[i];
  }
}
static int queue_shift(void) {
  refill_queue();
  int t = queue[0];
  for (int i = 1; i < queue_len; i++) queue[i - 1] = queue[i];
  queue_len--;
  return t;
}
static void spawn(int type) {
  int max_y = 0;
  for (int i = 0; i < 4; i++)
    if (SHAPES[type][0][i][1] > max_y) max_y = SHAPES[type][0][i][1];
  cur_type = type; cur_state = 0; cur_x = 3;
  cur_y = HIDDEN + 1 - max_y; /* spawn fully visible */
  if (collides(board, cur_type, cur_state, cur_x, cur_y)) {
    cur_y -= 1;
    if (collides(board, cur_type, cur_state, cur_x, cur_y)) {
      cur_y -= 1;
      if (collides(board, cur_type, cur_state, cur_x, cur_y))
        game_over = 1;
    }
  }
  last_move = 0; last_kick_index = 0; last_kick_dy = 0;
  drop_acc = 0; lock_timer = 0; lock_resets = 0;
}
static void next_piece(void) {
  spawn(queue_shift());
  can_hold = 1;
}
static int grounded(void) {
  return !can_move(board, cur_type, cur_state, cur_x, cur_y, 0, 1);
}
static void after_shift(void) {
  if (grounded() && lock_resets < MAX_LOCK_RESETS) {
    lock_timer = 0;
    lock_resets++;
  }
}
static int playing(void) { return started && !game_over; }

static void lock_piece(void) {
  int spin = detect_spin(board, cur_type, cur_state, cur_x, cur_y,
                         last_move, last_kick_index, last_kick_dy);
  int all_hidden = 1;
  for (int i = 0; i < 4; i++) {
    int cx = cur_x + SHAPES[cur_type][cur_state][i][0];
    int cy = cur_y + SHAPES[cur_type][cur_state][i][1];
    if (cy >= 0) board[cy * COLS + cx] = (u8)(cur_type + 1);
    if (cy >= HIDDEN) all_hidden = 0;
  }
  if (all_hidden) game_over = 1; /* lock out */

  int cleared = clear_lines(board);
  int gained = base_score(spin, cleared);
  int difficult = is_difficult(spin, cleared);
  int b2b_bonus = 0;
  if (difficult && b2b) { gained = gained * 3 / 2; b2b_bonus = 1; }
  if (difficult) b2b = 1;
  else if (cleared > 0) b2b = 0;

  if (cleared > 0) { combo++; gained += 50 * combo; }
  else combo = -1;
  gained *= level;
  score += gained;

  int perfect = 0;
  if (cleared > 0) {
    perfect = 1;
    for (int i = 0; i < ROWS * COLS; i++)
      if (board[i]) { perfect = 0; break; }
  }
  if (perfect) score += PC_BONUS[cleared] * level;
  if (spin) spin_count++;

  ev_spin_kind = spin;
  ev_spin_piece = cur_type;
  ev_cleared = cleared;
  ev_b2b_bonus = b2b_bonus;
  ev_perfect = perfect;
  ev_combo = combo;
  ev_attack_raw = 0; ev_attack_send = 0; ev_cancelled = 0;

  if (versus_active) {
    int attack = attack_for(spin, cleared, b2b_bonus, combo, perfect);
    ev_attack_raw = attack;
    int cancelled = 0;
    while (attack > 0 && pending_count > 0) {
      int cancel = attack < pending_lines[0] ? attack : pending_lines[0];
      pending_lines[0] -= cancel;
      attack -= cancel;
      cancelled += cancel;
      if (pending_lines[0] == 0) {
        for (int i = 1; i < pending_count; i++) {
          pending_lines[i - 1] = pending_lines[i];
          pending_hole[i - 1] = pending_hole[i];
        }
        pending_count--;
      }
    }
    ev_cancelled = cancelled;
    ev_attack_send = attack;
    if (cleared == 0 && pending_count > 0) {
      for (int i = 0; i < pending_count; i++)
        if (apply_garbage(board, pending_lines[i], pending_hole[i]))
          game_over = 1;
      pending_count = 0;
    }
  }

  lines_total += cleared;
  level = lines_total / 10 + 1;
  lock_seq++;
  if (!game_over) next_piece();
}

static double gravity_interval(void) {
  double base = 0.8 - (level - 1) * 0.007;
  double t = 1.0;
  for (int i = 0; i < level - 1; i++) t *= base;
  double ms = t * 1000.0;
  return ms < 16.0 ? 16.0 : ms;
}
static int soft_step(void) {
  if (!playing()) return 0;
  if (can_move(board, cur_type, cur_state, cur_x, cur_y, 0, 1)) {
    cur_y++;
    score += 1;
    last_move = 3; /* fall cancels spin */
    return 1;
  }
  return 0;
}

/* ---------------- exported API ---------------- */
EXPORT void core_reset(u32 seed) {
  rng_state = seed;
  for (int i = 0; i < ROWS * COLS; i++) board[i] = 0;
  queue_len = 0; refill_queue();
  hold_type = -1; can_hold = 1;
  score = 0; lines_total = 0; level = 1; combo = -1; b2b = 0;
  game_over = 0; started = 1; spin_count = 0;
  pending_count = 0;
  das_dir = 0; das_since = 0; das_last_repeat = 0;
  next_piece();
}
/* Pre-start / waiting-room state: empty board, nothing falling. */
EXPORT void core_idle(u32 seed) {
  core_reset(seed);
  started = 0;
  cur_type = 5; cur_state = 0; cur_x = 3; cur_y = 0;
}
EXPORT void core_force_game_over(void) { game_over = 1; }
EXPORT void core_set_versus(int active) { versus_active = active; }
EXPORT void core_set_handling(int das, int arr, int soft) {
  das_ms = das; arr_ms = arr; soft_ms = soft;
}
EXPORT void core_add_pending(int lines, int hole) {
  if (pending_count < 64) {
    pending_lines[pending_count] = lines;
    pending_hole[pending_count] = hole;
    pending_count++;
  }
}
EXPORT int core_pending_total(void) {
  int sum = 0;
  for (int i = 0; i < pending_count; i++) sum += pending_lines[i];
  return sum;
}
EXPORT void core_move(int dir) {
  if (!playing()) return;
  if (can_move(board, cur_type, cur_state, cur_x, cur_y, dir, 0)) {
    cur_x += dir;
    last_move = 2;
    after_shift();
  }
}
EXPORT void core_rotate(int dir) {
  if (!playing()) return;
  int out[3], kick[2];
  int idx = try_rotate(board, cur_type, cur_state, cur_x, cur_y, dir, out, kick);
  if (idx >= 0) {
    cur_state = out[0]; cur_x = out[1]; cur_y = out[2];
    last_move = 1;
    last_kick_index = idx;
    last_kick_dy = kick[1];
    after_shift();
  }
}
EXPORT void core_press_down(void) {
  if (!playing()) return;
  if (grounded()) { lock_piece(); return; } /* DS firm drop, keeps spin */
  soft_step();
  drop_acc = 0;
}
EXPORT void core_soft_step(void) { soft_step(); }
EXPORT void core_hard_drop(void) {
  if (!playing()) return;
  int dist = 0;
  while (can_move(board, cur_type, cur_state, cur_x, cur_y, 0, 1)) {
    cur_y++;
    dist++;
  }
  score += dist * 2;
  if (dist > 0) last_move = 3; /* 0-row hard drop keeps the spin */
  lock_piece();
}
EXPORT void core_hold(void) {
  if (!playing() || !can_hold) return;
  int type = cur_type;
  if (hold_type >= 0) {
    int swap = hold_type;
    hold_type = type;
    spawn(swap);
  } else {
    hold_type = type;
    spawn(queue_shift());
  }
  can_hold = 0;
}
/* Direction currently held (-1/0/1). A change moves immediately,
 * exactly like the old handleAutoShift; repeats run in core_tick. */
EXPORT void core_set_dir(int dir) {
  if (dir != das_dir) {
    das_dir = dir;
    das_since = 0;
    das_last_repeat = 0;
    if (dir && playing()) core_move(dir);
  }
}
/* Advance the game dt_ms milliseconds in fixed 1 ms steps:
 * DAS/ARR, gravity/soft drop, lock delay. */
EXPORT void core_tick(int dt_ms, int soft_held) {
  if (!playing()) return;
  for (int step = 0; step < dt_ms; step++) {
    if (!playing()) return;
    if (das_dir) {
      das_since++;
      das_last_repeat++;
      if (das_since >= das_ms && das_last_repeat >= arr_ms) {
        das_last_repeat = 0;
        core_move(das_dir);
      }
    }
    double interval = gravity_interval();
    if (soft_held && soft_ms < interval) interval = soft_ms;
    drop_acc += 1.0;
    while (drop_acc >= interval) {
      drop_acc -= interval;
      if (!grounded()) {
        if (soft_held) soft_step();
        else { cur_y++; last_move = 3; }
      }
    }
    if (grounded()) {
      lock_timer++;
      if (lock_timer >= LOCK_DELAY) lock_piece();
    } else {
      lock_timer = 0;
    }
  }
}

/* getters */
EXPORT int core_board_cell(int x, int y) { return board[y * COLS + x]; }
EXPORT int core_cur_type(void) { return cur_type; }
EXPORT int core_cur_state(void) { return cur_state; }
EXPORT int core_cur_x(void) { return cur_x; }
EXPORT int core_cur_y(void) { return cur_y; }
EXPORT int core_ghost_y(void) {
  int y = cur_y;
  while (can_move(board, cur_type, cur_state, cur_x, y, 0, 1)) y++;
  return y;
}
EXPORT int core_grounded(void) { return grounded(); }
EXPORT int core_lock_timer(void) { return lock_timer; }
EXPORT int core_hold_type(void) { return hold_type; }
EXPORT int core_can_hold(void) { return can_hold; }
EXPORT int core_queue_type(int i) {
  refill_queue();
  return (i >= 0 && i < queue_len) ? queue[i] : -1;
}
EXPORT int core_score(void) { return score; }
EXPORT int core_lines(void) { return lines_total; }
EXPORT int core_level(void) { return level; }
EXPORT int core_combo(void) { return combo; }
EXPORT int core_b2b(void) { return b2b; }
EXPORT int core_spin_count(void) { return spin_count; }
EXPORT int core_game_over(void) { return game_over; }
EXPORT int core_started(void) { return started; }
EXPORT int core_lock_seq(void) { return lock_seq; }
EXPORT int core_ev_spin_kind(void) { return ev_spin_kind; }
EXPORT int core_ev_spin_piece(void) { return ev_spin_piece; }
EXPORT int core_ev_cleared(void) { return ev_cleared; }
EXPORT int core_ev_b2b_bonus(void) { return ev_b2b_bonus; }
EXPORT int core_ev_perfect(void) { return ev_perfect; }
EXPORT int core_ev_combo(void) { return ev_combo; }
EXPORT int core_ev_attack_raw(void) { return ev_attack_raw; }
EXPORT int core_ev_attack_send(void) { return ev_attack_send; }
EXPORT int core_ev_cancelled(void) { return ev_cancelled; }

/* ---------------- test API (separate board, no game disturbance) ------- */
static u8 t_board[ROWS * COLS];
static int t_queue[64], t_queue_len;
EXPORT void t_clear_board(void) {
  for (int i = 0; i < ROWS * COLS; i++) t_board[i] = 0;
}
EXPORT void t_set_cell(int x, int y, int v) { t_board[y * COLS + x] = (u8)v; }
EXPORT int t_get_cell(int x, int y) { return t_board[y * COLS + x]; }
EXPORT int t_collides(int type, int state, int x, int y) {
  return collides(t_board, type, state, x, y);
}
/* Packed result: ok | kickIndex<<1 | state<<4 | (x+16)<<6 | (y+16)<<12,
 * or -1 when every kick test collides. */
EXPORT int t_try_rotate(int type, int state, int x, int y, int dir) {
  int out[3], kick[2];
  int idx = try_rotate(t_board, type, state, x, y, dir, out, kick);
  if (idx < 0) return -1;
  return 1 | (idx << 1) | (out[0] << 4) | ((out[1] + 16) << 6) |
         ((out[2] + 16) << 12);
}
EXPORT int t_detect_spin(int type, int state, int x, int y, int last_move,
                         int kick_index, int kick_dy) {
  return detect_spin(t_board, type, state, x, y, last_move, kick_index, kick_dy);
}
EXPORT int t_base_score(int kind, int lines) { return base_score(kind, lines); }
EXPORT int t_is_difficult(int kind, int lines) { return is_difficult(kind, lines); }
EXPORT int t_attack(int kind, int lines, int b2b_bonus, int combo, int pc) {
  return attack_for(kind, lines, b2b_bonus, combo, pc);
}
EXPORT int t_clear_lines(void) { return clear_lines(t_board); }
EXPORT int t_apply_garbage(int rows, int hole) {
  return apply_garbage(t_board, rows, hole);
}
/* Deterministic piece sequence from a seed (7-bag), for tests. */
EXPORT void t_seq_reset(u32 seed) {
  rng_state = seed;
  t_queue_len = 0;
}
EXPORT int t_seq_next(void) {
  if (t_queue_len == 0) {
    int bag[7] = {0, 1, 2, 3, 4, 5, 6};
    for (int i = 6; i > 0; i--) {
      int j = (int)(rng_next() * (i + 1));
      int tmp = bag[i]; bag[i] = bag[j]; bag[j] = tmp;
    }
    for (int i = 0; i < 7; i++) t_queue[t_queue_len++] = bag[i];
  }
  int t = t_queue[0];
  for (int i = 1; i < t_queue_len; i++) t_queue[i - 1] = t_queue[i];
  t_queue_len--;
  return t;
}
