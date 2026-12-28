#!/usr/bin/env python3
"""Tests for versus.py room relay. Run: python3 test_versus.py"""
import os
import tempfile

os.environ["TETRIS_ROOM_DIR"] = tempfile.mkdtemp(prefix="tetris-rooms-test-")
import versus  # noqa: E402

passed = 0


def check(name, condition):
    global passed
    assert condition, name
    passed += 1
    print("ok -", name)


# Create + join
created = versus.handle_create()
check("create returns room/player/token", created["ok"] and created["player"] == 1
      and len(created["room"]) == 6 and created["token"])
room, token1 = created["room"], created["token"]

joined = versus.handle_join({"room": room.lower()})
check("join is case-insensitive, player 2, same seed",
      joined["ok"] and joined["player"] == 2 and joined["seed"] == created["seed"])
token2 = joined["token"]

full = versus.handle_join({"room": room})
check("third player rejected (room full)", not full["ok"])

reclaim = versus.handle_join({"room": room, "token": token2})
check("player 2 can reclaim seat with token (page refresh)",
      reclaim["ok"] and reclaim["player"] == 2
      and reclaim["token"] == token2)

missing = versus.handle_join({"room": "ZZZZZZ"})
check("unknown room rejected", not missing["ok"] or missing.get("room") != "ZZZZZZ")


def sync(player, token, ready=False, events=None, ack=0, state=None):
    return versus.handle_sync({
        "room": room, "player": player, "token": token,
        "ready": ready, "events": events or [], "ack": ack,
        "state": state or {"board": "." * 200, "score": 0, "lines": 0,
                           "alive": True, "pending": 0},
    })


bad = sync(1, "wrong-token")
check("bad token rejected", not bad["ok"])

# Both ready -> playing with a future start time
sync(1, token1, ready=True)
started = sync(2, token2, ready=True)
check("both ready starts the round",
      started["status"] == "playing" and started["startAt"] > started["serverNow"])

# Attack relay + dedupe + ack
sync(1, token1, ready=True, events=[{"id": 1, "type": "attack", "lines": 4}])
sync(1, token1, ready=True, events=[{"id": 1, "type": "attack", "lines": 4}])  # resend
view2 = sync(2, token2, ready=True)
attacks = [e for e in view2["events"] if e["type"] == "attack"]
check("attack relayed exactly once despite resend",
      len(attacks) == 1 and attacks[0]["lines"] == 4)
view2 = sync(2, token2, ready=True, ack=attacks[0]["id"])
check("acknowledged events are dropped", view2["events"] == [])

# Opponent state is visible
state = {"board": "T" + "." * 199, "score": 1234, "lines": 7,
         "alive": True, "pending": 3}
sync(1, token1, ready=True, state=state)
view2 = sync(2, token2, ready=True)
check("opponent snapshot relayed",
      view2["opponentState"]["score"] == 1234
      and view2["opponentState"]["board"].startswith("T"))

# Invalid board is sanitized, attack lines clamped
sync(1, token1, ready=True,
     state={"board": "<script>", "score": -5},
     events=[{"id": 2, "type": "attack", "lines": 999},
             {"id": 3, "type": "evil", "lines": 5}])
view2 = sync(2, token2, ready=True)
check("state sanitized", view2["opponentState"]["board"] == "." * 200
      and view2["opponentState"]["score"] == 0)
check("attack clamped, unknown event dropped",
      len(view2["events"]) == 1 and view2["events"][0]["lines"] == 20)

# Lose finishes the round; both ready again starts round 2 with a new seed
sync(2, token2, ready=False, events=[{"id": 1, "type": "lose"}])
view1 = sync(1, token1, ready=False)
check("lose event relayed and round finished",
      view1["status"] == "finished"
      and any(e["type"] == "lose" for e in view1["events"]))
# Refreshing the page (reclaim) after a finished round must not restart
# the same round number.
reclaim2 = versus.handle_join({"room": room, "token": token2})
check("reclaim after finish keeps finished status",
      reclaim2["ok"] and reclaim2["status"] == "finished")
sync(1, token1, ready=True)
rematch = sync(2, token2, ready=True)
check("rematch starts round 2",
      rematch["status"] == "playing" and rematch["round"] == 2)

print(f"\n{passed} tests passed")
