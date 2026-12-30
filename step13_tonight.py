"""Step 13: tonight's starting point for the daily tool (the slow part, run by the scheduled
refresh, not by the daily tool).

For every player on a team that plays on the given US date (default: today in New York),
works out the same history features the models were trained on, using only past games.
Injury status, freed-up minutes and Sorare's projection are left for the daily tool,
which fetches them fresh each time it runs.

Usage:  python step13_tonight.py [YYYY-MM-DD] [--out NAME.parquet]
Output: data/processed/tonight_base.parquet (or NAME.parquet, e.g. tomorrow_base.parquet)
For a later date (tomorrow), games scheduled before it count as played for days of rest
(a team playing tonight and tomorrow is on a back-to-back); the player history stops at the
last finished game.
"""
import sys
from datetime import datetime
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd

from common import log
from config import CURRENT_SEASON, PROCESSED, RAW
from step10_features import add_player_history, load_box, load_team_games

ROSTER_DAYS = 30  # a player counts for the team he last played for within this many days


def team_form(date, games_before=None):
    """Each team's pace, defence and rest going into `date` (same definitions as step 10)."""
    t = pd.concat(pd.read_parquet(f) for f in sorted(RAW.glob("gamelog_T_*.parquet")))
    t["GAME_DATE"] = pd.to_datetime(t["GAME_DATE"])
    t = t[t["GAME_DATE"] < date]
    t["POSS"] = t["FGA"] + 0.44 * t["FTA"] - t["OREB"] + t["TOV"]
    t["OPP"] = t["MATCHUP"].str.split().str[-1]
    opp = t[["GAME_ID", "TEAM_ABBREVIATION", "PTS", "POSS"]].rename(
        columns={"TEAM_ABBREVIATION": "OPP", "PTS": "PTS_ALLOWED", "POSS": "OPP_POSS"})
    t = t.merge(opp, on=["GAME_ID", "OPP"]).sort_values("GAME_DATE")
    last10 = t.groupby("TEAM_ABBREVIATION").tail(10).groupby("TEAM_ABBREVIATION")
    form = pd.DataFrame({
        "PACE_L10": last10["POSS"].mean(),
        "DEF_L10": last10["PTS_ALLOWED"].sum() / last10["OPP_POSS"].sum(),
        "LAST_GAME": t.groupby("TEAM_ABBREVIATION")["GAME_DATE"].max(),
    })
    if games_before is not None:  # tomorrow: tonight's games aren't in the logs yet
        form["LAST_GAME"] = pd.concat([form["LAST_GAME"], games_before]).groupby(level=0).max()
    form["DAYS_REST"] = (date - form["LAST_GAME"]).dt.days
    return form


def tonight_games(date):
    s = pd.read_parquet(RAW / f"schedule_{CURRENT_SEASON}.parquet")
    s["day"] = pd.to_datetime(s["gameDateEst"].str[:10])
    s = s[(s["day"] == date) & s["gameId"].astype(str).str.startswith("002")]
    return s[["gameId", "homeTeam_tricode" if "homeTeam_tricode" in s else "homeTeam_teamTricode",
              "awayTeam_teamTricode", "gameDateTimeEst"]].set_axis(["GAME_ID", "HOME_T", "AWAY_T", "TIP_ET"], axis=1)


def scheduled_before(date, today):
    """Each team's last scheduled game day from today up to the day before `date`."""
    s = pd.read_parquet(RAW / f"schedule_{CURRENT_SEASON}.parquet")
    s["day"] = pd.to_datetime(s["gameDateEst"].str[:10])
    s = s[(s["day"] >= today) & (s["day"] < date) & s["gameId"].astype(str).str.startswith("002")]
    home = "homeTeam_tricode" if "homeTeam_tricode" in s else "homeTeam_teamTricode"
    both = pd.concat([s[[home, "day"]].set_axis(["T", "day"], axis=1), s[["awayTeam_teamTricode", "day"]].set_axis(["T", "day"], axis=1)])
    return both.groupby("T")["day"].max()


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--out")]
    out_name = next((a.split("=", 1)[1] for a in sys.argv[1:] if a.startswith("--out=")), "tonight_base.parquet")
    today = pd.Timestamp(datetime.now(ZoneInfo("America/New_York")).date())
    date = pd.Timestamp(args[0]) if args else today
    games = tonight_games(date)
    if games.empty:
        log.info("no regular-season games on %s", date.date())
        pd.DataFrame().to_parquet(PROCESSED / out_name)
        return
    sides = pd.concat([
        games.assign(TEAM=games["HOME_T"], OPP=games["AWAY_T"], HOME=1),
        games.assign(TEAM=games["AWAY_T"], OPP=games["HOME_T"], HOME=0),
    ])[["GAME_ID", "TEAM", "OPP", "HOME", "TIP_ET"]]

    box = load_box()
    tg = load_team_games()
    hist = box.merge(tg, on=["GAME_ID", "TEAM"], how="inner")
    hist = hist[(hist["GAME_DATE"] < date) & ~hist["DNP_REASON"].isin(["NWT", "Inactive"])]
    hist["SEASON"] = hist["SEASON_ID"].astype(str).str[-4:].astype(int)

    last = hist.sort_values("GAME_DATE").groupby("PLAYER_ID").tail(1)
    last = last[(date - last["GAME_DATE"]).dt.days <= ROSTER_DAYS]
    roster = last[["PLAYER_ID", "NAME", "TEAM", "teamId", "SEASON_ID", "SEASON"]].merge(sides, on="TEAM")

    form = team_form(date, scheduled_before(date, today) if date > today else None)
    rows = roster.assign(GAME_DATE=date, PLAYOFF=False,
                         TEAM_PACE_L10=roster["TEAM"].map(form["PACE_L10"]),
                         DAYS_REST_TEAM=roster["TEAM"].map(form["DAYS_REST"]),
                         OPP_PACE_L10=roster["OPP"].map(form["PACE_L10"]),
                         OPP_DEF_L10=roster["OPP"].map(form["DEF_L10"]),
                         OPP_DAYS_REST=roster["OPP"].map(form["DAYS_REST"]),
                         _TONIGHT=True)
    # tonight's rows have no result yet; history features only look at earlier games
    allrows = pd.concat([hist.assign(_TONIGHT=False), rows], ignore_index=True)
    allrows = add_player_history(allrows)
    out = allrows[allrows["_TONIGHT"] == True].drop(columns=["_TONIGHT"])  # noqa: E712
    out["SEASON_PROGRESS"] = (date - hist[hist["SEASON"] == hist["SEASON"].max()]["GAME_DATE"].min()).days
    out["USUAL_MIN"] = out[["MIN_L1", "MIN_L10"]].mean(axis=1)
    out.to_parquet(PROCESSED / out_name, index=False)
    log.info("%s for %s: %d games, %d players", out_name, date.date(), len(games), len(out))


if __name__ == "__main__":
    main()
