"""Publishes tonight.json for the phone: every player playing tonight with his score range
(10/25/50/75/90%, edition bonus NOT applied), injury status and tip-off, plus the Arcade
targets, play thresholds and the chance correction. The phone adds your cards, stars,
bonuses and board, then picks the lineup.

Usage: python tonight_json.py [YYYY-MM-DD]   (default: today in New York)
Output: <work>/tonight.json
"""
import json
import sys
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

import pandas as pd

from config import MODELS, WORK
from daily_lineup import tonight_ranges
from lineup import ARCADE_TARGETS, QCOLS


def main():
    date = pd.Timestamp(sys.argv[1] if len(sys.argv) > 1 else datetime.now(ZoneInfo("America/New_York")).date())
    out = {"date": str(date.date()), "generated_at_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
           "targets": ARCADE_TARGETS}
    cal = json.loads((MODELS / "calibration.json").read_text())
    out.update({"calibration": cal["calibration"], "thresholds": cal["thresholds"]})
    try:
        df, inj_note, proj = tonight_ranges(date)
    except SystemExit as e:  # no games tonight, or the morning refresh hasn't run
        out.update({"ok": False, "note": str(e), "players": []})
    else:
        df = df.dropna(subset=["player_slug"])
        cols = ["player_slug", "PLAYER_ID", "NAME", "TEAM", "OPP", "HOME", "TIP_ET", "INJ_STATUS", "P_PLAYS", "EXP_MIN", "PRED"] + QCOLS
        players = df[cols].rename(columns={"PLAYER_ID": "nba_id", "NAME": "name", "TEAM": "team", "OPP": "opp", "HOME": "home", "TIP_ET": "tip_et",
                                           "INJ_STATUS": "injury", "P_PLAYS": "p_plays", "EXP_MIN": "exp_min",
                                           "PRED": "mean", "Q10": "q10", "Q25": "q25", "Q50": "q50",
                                           "Q75": "q75", "Q90": "q90"})
        players["home"] = players["home"].astype(int)  # 1 = the player's team plays at home
        players["nba_id"] = players["nba_id"].astype(int)  # matches personId in nba.com's lineups
        # 'if he starts' / 'if he comes off the bench' ranges, for when lineups are out
        if "S_Q50" in df:
            for tag, key in (("S", "start"), ("B", "bench")):
                players[key] = df[[f"{tag}_MEAN"] + [f"{tag}_{c}" for c in QCOLS]].round(2).values.tolist()
        players = players.round({c: 2 for c in ["p_plays", "exp_min", "mean", "q10", "q25", "q50", "q75", "q90"]})
        out.update({"ok": True, "games": int(df["GAME_ID"].nunique()), "injuries": inj_note,
                    "sorare_projections": len(proj), "players": players.to_dict("records")})
    (WORK / "tonight.json").write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"tonight.json: {out['date']}, {len(out['players'])} players, ok={out['ok']}")


if __name__ == "__main__":
    main()
