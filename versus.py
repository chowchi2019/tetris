#!/usr/bin/env python3
"""Tiny 1v1 Tetris versus relay, run as a CGI script (busybox httpd).

No accounts, no database: each room is one JSON file in a temp directory,
guarded by an flock. Clients poll a few times per second, POSTing their
board snapshot plus any attack/lose events, and receive the opponent's
snapshot and events in the response. Room codes are the only credential
for joining; each player also gets a random token for syncing.

Actions (POST JSON):
  {"action": "create"}                          -> room, player, token
  {"action": "join", "room": "ABC123"}          -> player, token, seed
  {"action": "sync", "room": ..., "player": 1|2, "token": ...,
   "ready": bool, "state": {...}, "events": [...], "ack": int}
                                                -> opponent state/events,
                                                   status, seed, startAt
"""
import fcntl
import json
import os
import re
import secrets
import string
import sys
import time

ROOM_DIR = os.environ.get("TETRIS_ROOM_DIR", "/tmp/tetris-rooms")
ROOM_TTL = 2 * 3600
MAX_BODY = 16384
CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"  # no easily confused chars
BOARD_RE = re.compile(r"^[IJLOSTZG.]{200}$")
EVENT_TYPES = {"attack", "lose", "finished"}


def now():
    return time.time()


def room_path(code):
    return os.path.join(ROOM_DIR, code + ".json")


def new_seed():
    return secrets.randbelow(2**31)


def cleanup_old_rooms():
    try:
        for name in os.listdir(ROOM_DIR):
            path = os.path.join(ROOM_DIR, name)
            try:
                if now() - os.path.getmtime(path) > ROOM_TTL:
                    os.unlink(path)
            except OSError:
                pass
    except OSError:
        pass


def load_room(code):
    try:
        with open(room_path(code), "r", encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return None


def save_room(room):
    os.makedirs(ROOM_DIR, exist_ok=True)
    tmp = room_path(room["code"]) + ".tmp" + str(os.getpid())
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(room, fh)
    os.replace(tmp, room_path(room["code"]))


class RoomLock:
    """Serialize read-modify-write of one room across CGI processes."""

    def __init__(self, code):
        self.code = code
        self.fh = None

    def __enter__(self):
        os.makedirs(ROOM_DIR, exist_ok=True)
        self.fh = open(room_path(self.code) + ".lock", "a+")
        fcntl.flock(self.fh, fcntl.LOCK_EX)
        return self

    def __exit__(self, *exc):
        fcntl.flock(self.fh, fcntl.LOCK_UN)
        self.fh.close()


def make_player():
    return {
        "token": secrets.token_hex(16),
        "ready": False,
        "state": None,
        "lastSeen": now(),
        "inbox": [],        # events addressed to this player
        "seenClientEvents": [],  # client event ids already relayed (dedupe)
    }


def public_view(room, me):
    opponent = room["players"].get(str(3 - me))
    return {
        "ok": True,
        "room": room["code"],
        "player": me,
        "status": room["status"],          # waiting | playing | finished
        "seed": room["seed"],
        "round": room["round"],
        "startAt": room["startAt"],        # server epoch seconds, or None
        "serverNow": now(),
        "opponentJoined": opponent is not None,
        "opponentReady": bool(opponent and opponent["ready"]),
        "opponentState": opponent["state"] if opponent else None,
        "opponentLastSeenAgo": (now() - opponent["lastSeen"]) if opponent else None,
        "events": [e for e in room["players"][str(me)]["inbox"]],
    }


def sanitize_state(state):
    if not isinstance(state, dict):
        return None
    board = state.get("board")
    if not isinstance(board, str) or not BOARD_RE.match(board):
        board = "." * 200
    def clamp_int(value, lo, hi):
        try:
            return max(lo, min(hi, int(value)))
        except (TypeError, ValueError):
            return lo
    return {
        "board": board,
        "score": clamp_int(state.get("score"), 0, 10**9),
        "lines": clamp_int(state.get("lines"), 0, 10**6),
        "alive": bool(state.get("alive", True)),
        "pending": clamp_int(state.get("pending"), 0, 99),
    }


def handle_create():
    cleanup_old_rooms()
    for _ in range(20):
        code = "".join(secrets.choice(CODE_ALPHABET) for _ in range(6))
        with RoomLock(code):
            if load_room(code) is None:
                room = {
                    "code": code,
                    "seed": new_seed(),
                    "round": 1,
                    "status": "waiting",
                    "startAt": None,
                    "createdAt": now(),
                    "nextEventId": 1,
                    "players": {"1": make_player()},
                }
                save_room(room)
                view = public_view(room, 1)
                view["token"] = room["players"]["1"]["token"]
                return view
    return {"ok": False, "error": "could not allocate a room code"}


def handle_join(body):
    code = str(body.get("room", "")).upper().strip()
    if not re.fullmatch(r"[A-Z0-9]{6}", code):
        return {"ok": False, "error": "invalid room code"}
    with RoomLock(code):
        room = load_room(code)
        if room is None:
            return {"ok": False, "error": "room not found"}
        if "2" in room["players"]:
            # The same player can reclaim their seat with their token
            # (e.g. after refreshing the page).
            token = str(body.get("token", ""))
            if token and secrets.compare_digest(
                    token, room["players"]["2"]["token"]):
                room["players"]["2"]["lastSeen"] = now()
                room["players"]["2"]["ready"] = True
                if room["status"] == "finished":
                    room["status"] = "waiting"
                    room["startAt"] = None
                save_room(room)
                view = public_view(room, 2)
                view["token"] = room["players"]["2"]["token"]
                return view
            # Otherwise allow rejoin only if player 2 has been gone a while.
            if now() - room["players"]["2"]["lastSeen"] < 30:
                return {"ok": False, "error": "room is full"}
        room["players"]["2"] = make_player()
        if room["status"] == "finished":
            room["status"] = "waiting"
            room["startAt"] = None
        save_room(room)
        view = public_view(room, 2)
        view["token"] = room["players"]["2"]["token"]
        return view


def handle_sync(body):
    code = str(body.get("room", "")).upper().strip()
    me = body.get("player")
    if me not in (1, 2) or not re.fullmatch(r"[A-Z0-9]{6}", code):
        return {"ok": False, "error": "invalid sync request"}
    with RoomLock(code):
        room = load_room(code)
        if room is None:
            return {"ok": False, "error": "room not found"}
        player = room["players"].get(str(me))
        if player is None or not secrets.compare_digest(
                str(body.get("token", "")), player["token"]):
            return {"ok": False, "error": "bad token"}

        player["lastSeen"] = now()
        player["ready"] = bool(body.get("ready"))
        state = sanitize_state(body.get("state"))
        # Clients may have several syncs in flight; keep the newest snapshot.
        seq = body.get("seq")
        if state is not None and (not isinstance(seq, int)
                                  or seq >= player.get("stateSeq", 0)):
            player["state"] = state
            if isinstance(seq, int):
                player["stateSeq"] = seq

        # Relay events to the opponent, deduplicated by client event id.
        opponent = room["players"].get(str(3 - me))
        ack_client_event = 0
        # Ignore events from a stale round (in-flight syncs crossing a rematch).
        client_round = body.get("round")
        stale = isinstance(client_round, int) and client_round not in (0, room["round"])
        for event in ([] if stale else body.get("events") or []):
            if not isinstance(event, dict):
                continue
            client_id = event.get("id")
            if not isinstance(client_id, int):
                continue
            ack_client_event = max(ack_client_event, client_id)
            if client_id in player["seenClientEvents"]:
                continue
            player["seenClientEvents"] = (
                player["seenClientEvents"] + [client_id])[-200:]
            etype = event.get("type")
            if etype not in EVENT_TYPES:
                continue
            relayed = {"id": room["nextEventId"], "type": etype,
                       "round": room["round"]}
            room["nextEventId"] += 1
            if etype == "attack":
                try:
                    relayed["lines"] = max(0, min(20, int(event.get("lines", 0))))
                except (TypeError, ValueError):
                    relayed["lines"] = 0
                try:
                    relayed["hole"] = max(0, min(9, int(event.get("hole", 0))))
                except (TypeError, ValueError):
                    relayed["hole"] = 0
            if opponent is not None:
                opponent["inbox"] = (opponent["inbox"] + [relayed])[-100:]
            if etype in ("lose", "finished"):
                room["status"] = "finished"
                for p in room["players"].values():
                    p["ready"] = False

        # Drop events the client has acknowledged.
        ack = body.get("ack")
        if isinstance(ack, int):
            player["inbox"] = [e for e in player["inbox"] if e["id"] > ack]

        # Start (or restart) when both players are ready.
        both_ready = (
            len(room["players"]) == 2
            and all(p["ready"] for p in room["players"].values())
        )
        if both_ready and room["status"] in ("waiting", "finished"):
            if room["status"] == "finished":
                room["round"] += 1
                room["seed"] = new_seed()
                for p in room["players"].values():
                    p["inbox"] = []
                    p["seenClientEvents"] = []
                    p["state"] = None
            room["status"] = "playing"
            room["startAt"] = now() + 3.0

        save_room(room)
        view = public_view(room, me)
        view["ackClientEvent"] = ack_client_event
        return view


def main():
    length = int(os.environ.get("CONTENT_LENGTH") or 0)
    raw = sys.stdin.read(min(length, MAX_BODY)) if length else ""
    try:
        body = json.loads(raw) if raw else {}
    except ValueError:
        body = {}
    action = body.get("action")
    if action == "create":
        result = handle_create()
    elif action == "join":
        result = handle_join(body)
    elif action == "sync":
        result = handle_sync(body)
    else:
        result = {"ok": True, "service": "tetris-versus", "serverNow": now()}

    payload = json.dumps(result)
    sys.stdout.write("Content-Type: application/json\r\n")
    sys.stdout.write("Cache-Control: no-store\r\n")
    sys.stdout.write("Content-Length: %d\r\n" % len(payload.encode()))
    sys.stdout.write("\r\n")
    sys.stdout.write(payload)


if __name__ == "__main__":
    main()
