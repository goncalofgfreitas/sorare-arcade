"""Publishes tonight.json for the phone: every player playing tonight with his score range
(10/25/50/75/90%, edition bonus NOT applied), injury status and tip-off, plus the Arcade
targets, play thresholds and the chance correction. The phone adds your cards, stars,
bonuses and board, then picks the lineup.

Also publishes tomorrow.json the same way for the next day's games (the Arcade's "today +
tomorrow" view), from tomorrow_base.parquet and tomorrow's part of the injury report.

Usage: python tonight_json.py [YYYY-MM-DD]   (default: today in New York)
Output: <work>/tonight.json, <work>/tomorrow.json
"""
import json
import sys
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pandas as pd

from config import MODELS, WORK
from daily_lineup import tonight_ranges
from lineup import ARCADE_TARGETS, BLEND_W, QCOLS


def freeze_started(records, date):
    """Arcade locks player by player, when his own game starts. Players whose game has started keep
    the numbers of the last update before tip-off (marked started); the others keep updating."""
    now_ny = datetime.now(ZoneInfo("America/New_York")).replace(tzinfo=None)
    prev_path = WORK / "tonight.json"
    prev = {}
    try:
        old = json.loads(prev_path.read_text(encoding="utf-8"))
        if old.get("date") == date:
            prev = {r["player_slug"]: r for r in old.get("players", [])}
    except (OSError, ValueError):
        pass
    out = []
    for r in records:
        tip = pd.Timestamp(str(r.get("tip_et"))[:19]) if r.get("tip_et") else None  # New York clock time
        if tip is not None and now_ny >= tip:
            r = {**prev.get(r["player_slug"], r), "started": True}
        out.append(r)
    return out


def player_records(df):
    df = df.dropna(subset=["player_slug"]).copy()
    df["ROTOWIRE"] = df["SORARE_PROJ"].notna()   # False: no Rotowire projection yet, our model alone
    cols = ["player_slug", "NAME", "TEAM", "OPP", "HOME", "TIP_ET", "INJ_STATUS", "P_PLAYS", "EXP_MIN", "PRED", "MODEL_MEAN", "ROTOWIRE"] + QCOLS
    # his usual minutes and his minutes over the last 10 (the phone explains projections that jump)
    cols += [c for c in ["USUAL_MIN", "MIN_L10", "REPORT_PENDING"] if c in df.columns]
    players = df[cols].rename(columns={"USUAL_MIN": "usual_min", "MIN_L10": "min_l10", "NAME": "name", "TEAM": "team", "OPP": "opp", "HOME": "home", "TIP_ET": "tip_et",
                                       "INJ_STATUS": "injury", "P_PLAYS": "p_plays", "EXP_MIN": "exp_min", "ROTOWIRE": "rotowire",
                                       "REPORT_PENDING": "report_pending",
                                       "PRED": "mean", "MODEL_MEAN": "model_mean", "Q10": "q10", "Q25": "q25", "Q50": "q50",
                                       "Q75": "q75", "Q90": "q90"})
    players["home"] = players["home"].astype(int)  # 1 = the player's team plays at home
    players = players.round({c: 2 for c in ["p_plays", "exp_min", "mean", "model_mean", "q10", "q25", "q50", "q75", "q90"]})
    players = players.round({c: 1 for c in ["usual_min", "min_l10"] if c in players.columns})
    return players.to_dict("records")


def write_tomorrow(date):
    """tomorrow.json: the next day's games, same fields as tonight.json (no freezing: nothing has started)."""
    day = date + timedelta(days=1)
    out = {"date": str(day.date()), "generated_at_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"), "blend_w": BLEND_W}
    try:
        df, inj_note, proj = tonight_ranges(day, base="tomorrow_base.parquet")
        out.update({"ok": True, "games": int(df["GAME_ID"].nunique()), "injuries": inj_note,
                    "sorare_projections": len(proj), "players": player_records(df)})
    except (SystemExit, OSError, ValueError, KeyError) as e:   # no games tomorrow, or no base for it yet
        out.update({"ok": False, "note": str(e), "players": []})
    (WORK / "tomorrow.json").write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"tomorrow.json: {out['date']}, {len(out['players'])} players, ok={out['ok']}")


def main():
    date = pd.Timestamp(sys.argv[1] if len(sys.argv) > 1 else datetime.now(ZoneInfo("America/New_York")).date())
    out = {"date": str(date.date()), "generated_at_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
           "targets": ARCADE_TARGETS}
    cal = json.loads((MODELS / "calibration.json").read_text())
    out.update({"calibration": cal["calibration"], "thresholds": cal["thresholds"]})
    if cal.get("team_calibration"):
        out["team_calibration"] = cal["team_calibration"]   # Team mode chance correction (step 15)
    try:
        df, inj_note, proj = tonight_ranges(date)
    except SystemExit as e:  # no games tonight, or the morning refresh hasn't run
        if "is not for" in str(e):
            # past midnight in New York but today's refresh hasn't run yet: keep last night's file as it is,
            # so late games stay live on the phone (the phone shows "daily refresh is running" after that)
            try:
                old = json.loads((WORK / "tonight.json").read_text(encoding="utf-8"))
                if old.get("ok") and old.get("date", "") < str(date.date()):
                    print(f"Today's refresh hasn't run yet: keeping tonight.json for {old['date']}")
                    # last night is still the slate: its "tomorrow" is today (yesterday's tomorrow_base)
                    write_tomorrow(pd.Timestamp(old["date"]))
                    return
            except (OSError, ValueError):
                pass
        out.update({"ok": False, "note": str(e), "players": []})
    else:
        records = player_records(df)
        out["blend_w"] = BLEND_W  # phone re-mixes model_mean with Sorare's live projection at this weight
        records = freeze_started(records, out["date"])
        out.update({"ok": True, "games": int(df["GAME_ID"].nunique()), "injuries": inj_note,
                    "sorare_projections": len(proj), "players": records})
    (WORK / "tonight.json").write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"tonight.json: {out['date']}, {len(out['players'])} players, ok={out['ok']}")
    write_tomorrow(date)


if __name__ == "__main__":
    main()
