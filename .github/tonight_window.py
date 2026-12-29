"""Pre-game window for the tonight workflow.
gate: prints mode=loop|once|skip for this run. open: exit 0 while the window is still open."""
import json, os, sys
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

NY = ZoneInfo("America/New_York")


def window():
    """(first tip - 65 min, last tip + 5 min) for today's slate in New York, or None."""
    d = json.load(open("work/tonight.json", encoding="utf-8"))
    # tip_et is New York clock time (the trailing Z is not UTC)
    tips = [datetime.fromisoformat(p["tip_et"][:19]).replace(tzinfo=NY) for p in d.get("players", []) if p.get("tip_et")]
    if not tips or d.get("date") != datetime.now(NY).date().isoformat():
        return None
    return min(tips) - timedelta(minutes=65), max(tips) + timedelta(minutes=5)


def gate():
    event, cron = os.environ.get("EVENT", ""), os.environ.get("CRON", "")
    five_min = cron.startswith("5,10")
    try:
        w = window()
    except Exception as e:  # no tonight.json yet: the 30-minute runs make it
        print(f"note={e}")
        return "skip" if (event == "schedule" and five_min) else "once"
    now = datetime.now(timezone.utc)
    if w and w[0] <= now <= w[1]:
        return "loop" if event == "schedule" else "once"
    if event != "schedule":
        return "once"
    if five_min or (w and now > w[1]):  # no runs once every game has started
        return "skip"
    return "once"


if __name__ == "__main__":
    if sys.argv[1] == "gate":
        print(f"mode={gate()}")
    else:
        try:
            w = window()
        except Exception:
            w = None
        sys.exit(0 if w and datetime.now(timezone.utc) <= w[1] else 1)
