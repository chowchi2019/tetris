#!/usr/bin/env python3
"""Summon Muse's Tetris bot (running on this VPS) into a versus room.

GET cgi-bin/bot.py?room=ABC123&pace=900
Spawns a detached `node /root/tetris-bot/bot.js --join ROOM --pace PACE`
that plays through the same versus relay as a human, talking to the relay
over loopback. Guards: room must exist, seat 2 must be empty or stale,
one bot per room, at most 3 bots at once, pace from a whitelist.
"""
import json
import os
import re
import subprocess
import sys
import time
import urllib.parse

BOT_DIR = "/root/tetris-bot"
RUN_DIR = os.path.join(BOT_DIR, "run")
LOG_DIR = os.path.join(BOT_DIR, "logs")
ROOM_DIR = "/tmp/tetris-rooms"
PACES = {750, 900, 1200, 1400}
MAX_BOTS = 3
MINUTES = 60


def reply(obj):
    payload = json.dumps(obj)
    sys.stdout.write("Content-Type: application/json\r\n")
    sys.stdout.write("Cache-Control: no-store\r\n")
    sys.stdout.write("Content-Length: %d\r\n\r\n" % len(payload.encode()))
    sys.stdout.write(payload)


def alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def running_bots():
    bots = {}
    try:
        names = os.listdir(RUN_DIR)
    except OSError:
        return bots
    for name in names:
        if not name.endswith(".pid"):
            continue
        room = name[:-4]
        try:
            with open(os.path.join(RUN_DIR, name)) as fh:
                pid = int(fh.read().strip())
        except (OSError, ValueError):
            continue
        if alive(pid):
            bots[room] = pid
        else:
            try:
                os.unlink(os.path.join(RUN_DIR, name))
            except OSError:
                pass
    return bots


def main():
    params = urllib.parse.parse_qs(os.environ.get("QUERY_STRING", ""))
    room = (params.get("room", [""])[0] or "").upper().strip()
    try:
        pace = int(params.get("pace", ["900"])[0])
    except ValueError:
        pace = 900
    if pace not in PACES:
        pace = 900
    if not re.fullmatch(r"[A-Z0-9]{6}", room):
        return reply({"ok": False, "error": "invalid room code"})

    room_file = os.path.join(ROOM_DIR, room + ".json")
    try:
        with open(room_file, encoding="utf-8") as fh:
            state = json.load(fh)
    except (OSError, ValueError):
        return reply({"ok": False, "error": "room not found, create a room first"})

    players = state.get("players", {})
    if "2" in players and time.time() - players["2"].get("lastSeen", 0) < 30:
        return reply({"ok": False, "error": "seat 2 is already taken"})

    os.makedirs(RUN_DIR, exist_ok=True)
    os.makedirs(LOG_DIR, exist_ok=True)
    bots = running_bots()
    if room in bots:
        return reply({"ok": True, "room": room, "pace": pace,
                      "already": True, "pid": bots[room]})
    if len(bots) >= MAX_BOTS:
        return reply({"ok": False, "error": "too many bots running, try later"})

    log_path = os.path.join(LOG_DIR, room + ".log")
    env = dict(os.environ)
    env["TETRIS_API"] = "http://127.0.0.1/cgi-bin/versus.py"
    env["NODE_OPTIONS"] = "--max-old-space-size=64"
    with open(log_path, "ab") as log_fh:
        proc = subprocess.Popen(
            ["/usr/bin/node", os.path.join(BOT_DIR, "bot.js"),
             "--join", room, "--pace", str(pace),
             "--minutes", str(MINUTES)],
            cwd=BOT_DIR, env=env, stdin=subprocess.DEVNULL,
            stdout=log_fh, stderr=subprocess.STDOUT,
            start_new_session=True, close_fds=True)
    with open(os.path.join(RUN_DIR, room + ".pid"), "w") as fh:
        fh.write(str(proc.pid))
    return reply({"ok": True, "room": room, "pace": pace,
                  "pid": proc.pid, "minutes": MINUTES})


if __name__ == "__main__":
    main()
