"""Step 10: the modelling table. One row per player per game the player was dressed for
(box score rows, including DNP), with features that were all known BEFORE that game.

Targets:  MIN (minutes), PLAYED (MIN > 0), SORARE (Sorare points, from config.SCORING)
Features: recent minutes and Sorare form, starts, rest, own injury-report status,
          minutes left free by teammates listed Out/Doubtful, opponent and pace,
          and Sorare's own projection where it exists (from Nov 2024).

Output: data/processed/features.parquet
"""
import glob
import re
import unicodedata

import numpy as np
import pandas as pd

from common import log
from config import DD_CATEGORIES, DOUBLE_DOUBLE_BONUS, PROCESSED, RAW, SCORING, TRIPLE_DOUBLE_BONUS

STATUS_RANK = {"Available": 0, "Probable": 1, "Questionable": 2, "Doubtful": 3, "Out": 4}


def norm(x):
    x = unicodedata.normalize("NFKD", str(x)).encode("ascii", "ignore").decode().lower()
    x = re.sub(r"[.'’`]", "", x)
    x = re.sub(r"\b(jr|sr|ii|iii|iv|v)\b", "", x)
    return " ".join(re.sub(r"[^a-z ]", " ", x).split())


def minutes(x):
    if not isinstance(x, str) or ":" not in x:
        return 0.0
    m, s = x.split(":")[:2]
    return float(m) + float(s) / 60


def load_box():
    b = pd.concat(pd.read_parquet(f) for f in sorted(glob.glob(str(RAW / "boxscores_*.parquet"))))
    b = b.rename(columns={"gameId": "GAME_ID", "personId": "PLAYER_ID", "teamTricode": "TEAM"})
    b["GAME_ID"] = b["GAME_ID"].astype(str).str.zfill(10)
    b["MIN"] = b["minutes"].map(minutes)
    b["NAME"] = (b["firstName"].fillna("") + " " + b["familyName"].fillna("")).str.strip()
    stats = {"points": "PTS", "reboundsTotal": "REB", "assists": "AST", "steals": "STL",
             "blocks": "BLK", "turnovers": "TOV", "threePointersMade": "FG3M",
             "fieldGoalsAttempted": "FGA", "freeThrowsAttempted": "FTA"}
    b = b.rename(columns=stats)
    for c in stats.values():
        b[c] = pd.to_numeric(b[c], errors="coerce").fillna(0)
    pts = sum(b[c] * w for c, w in SCORING.items())
    dd = (b[DD_CATEGORIES] >= 10).sum(axis=1)
    b["SORARE"] = (pts + (dd >= 2) * DOUBLE_DOUBLE_BONUS + (dd >= 3) * TRIPLE_DOUBLE_BONUS).round(1)
    b["PLAYED"] = (b["MIN"] > 0).astype(int)
    b["STARTER"] = b["starter"].astype(int)
    b["DNP_REASON"] = b["comment"].fillna("").str.split(" - ").str[0].str.strip()
    return b[["GAME_ID", "PLAYER_ID", "NAME", "TEAM", "teamId", "STARTER", "MIN", "PLAYED", "SORARE",
              "DNP_REASON", "FGA", "FTA"] + list(SCORING)]


def load_team_games():
    t = pd.concat(pd.read_parquet(f).assign(PLAYOFF="playoffs" in f)
                  for f in sorted(glob.glob(str(RAW / "gamelog_T_*.parquet"))))
    t["GAME_ID"] = t["GAME_ID"].astype(str).str.zfill(10)
    t["GAME_DATE"] = pd.to_datetime(t["GAME_DATE"])
    t["HOME"] = t["MATCHUP"].str.contains(" vs. ").astype(int)
    t["OPP"] = t["MATCHUP"].str.split().str[-1]
    t["POSS"] = t["FGA"] + 0.44 * t["FTA"] - t["OREB"] + t["TOV"]
    t = t.sort_values("GAME_DATE")
    # each team's pace and how many points it allows, over its previous 10 games
    opp_pts = t[["GAME_ID", "TEAM_ABBREVIATION", "PTS", "POSS"]].rename(
        columns={"TEAM_ABBREVIATION": "OPP", "PTS": "PTS_ALLOWED", "POSS": "OPP_POSS"})
    t = t.merge(opp_pts, on=["GAME_ID", "OPP"], how="left")
    g = t.groupby("TEAM_ABBREVIATION")
    t["TEAM_PACE_L10"] = g["POSS"].transform(lambda s: s.shift().rolling(10, min_periods=3).mean())
    t["DEF_PTS_PER_POSS_L10"] = g.apply(
        lambda d: (d["PTS_ALLOWED"].shift().rolling(10, min_periods=3).sum()
                   / d["OPP_POSS"].shift().rolling(10, min_periods=3).sum()), include_groups=False
    ).reset_index(level=0, drop=True)
    t["DAYS_REST_TEAM"] = g["GAME_DATE"].diff().dt.days
    keep = ["GAME_ID", "TEAM_ABBREVIATION", "GAME_DATE", "SEASON_ID", "PLAYOFF", "HOME", "OPP",
            "TEAM_PACE_L10", "DEF_PTS_PER_POSS_L10", "DAYS_REST_TEAM"]
    t = t[keep].rename(columns={"TEAM_ABBREVIATION": "TEAM"})
    opp = t[["GAME_ID", "TEAM", "TEAM_PACE_L10", "DEF_PTS_PER_POSS_L10", "DAYS_REST_TEAM"]].rename(
        columns={"TEAM": "OPP", "TEAM_PACE_L10": "OPP_PACE_L10", "DEF_PTS_PER_POSS_L10": "OPP_DEF_L10",
                 "DAYS_REST_TEAM": "OPP_DAYS_REST"})
    return t.merge(opp, on=["GAME_ID", "OPP"], how="left").drop(columns=["DEF_PTS_PER_POSS_L10"])


def add_player_history(df):
    df = df.sort_values(["PLAYER_ID", "GAME_DATE", "GAME_ID"]).reset_index(drop=True)
    g = df.groupby("PLAYER_ID")
    prev = lambda col: g[col].shift()  # noqa: E731
    for w in (1, 3, 5, 10):
        df[f"MIN_L{w}"] = g["MIN"].transform(lambda s, w=w: s.shift().rolling(w, min_periods=1).mean())
    df["MIN_EWM"] = g["MIN"].transform(lambda s: s.shift().ewm(halflife=4, min_periods=1).mean())
    df["MIN_STD_L10"] = g["MIN"].transform(lambda s: s.shift().rolling(10, min_periods=3).std())
    df["START_RATE_L5"] = g["STARTER"].transform(lambda s: s.shift().rolling(5, min_periods=1).mean())
    df["STARTED_LAST"] = prev("STARTER")
    df["PLAYED_RATE_L10"] = g["PLAYED"].transform(lambda s: s.shift().rolling(10, min_periods=1).mean())
    df["SORARE_L10"] = g["SORARE"].transform(lambda s: s.shift().rolling(10, min_periods=1).mean())
    df["SORARE_EWM"] = g["SORARE"].transform(lambda s: s.shift().ewm(halflife=4, min_periods=1).mean())
    df["SORARE_STD_L20"] = g["SORARE"].transform(lambda s: s.shift().rolling(20, min_periods=5).std())
    # Sorare points per minute, over games actually played
    df["_spm_num"] = g["SORARE"].transform(lambda s: s.shift().rolling(15, min_periods=1).sum())
    df["_spm_den"] = g["MIN"].transform(lambda s: s.shift().rolling(15, min_periods=1).sum())
    df["SPM_L15"] = df["_spm_num"] / df["_spm_den"].replace(0, np.nan)
    df["USAGE_L10"] = g.apply(lambda d: ((d["FGA"] + 0.44 * d["FTA"] + d["TOV"]).shift().rolling(10, min_periods=1).sum()
                                         / d["MIN"].shift().rolling(10, min_periods=1).sum().replace(0, np.nan)),
                              include_groups=False).reset_index(level=0, drop=True)
    # season-to-date
    gs = df.groupby(["PLAYER_ID", "SEASON_ID"])
    df["MIN_SEASON"] = gs["MIN"].transform(lambda s: s.shift().expanding().mean())
    df["GP_SEASON"] = gs["PLAYED"].transform(lambda s: s.shift().expanding().sum()).fillna(0)
    df["SORARE_SEASON"] = gs["SORARE"].transform(lambda s: s.shift().expanding().mean())
    # rest and absences
    df["DAYS_REST"] = g["GAME_DATE"].diff().dt.days
    last_played = df["GAME_DATE"].where(df["PLAYED"] == 1)
    df["DAYS_SINCE_PLAYED"] = (df["GAME_DATE"] - last_played.groupby(df["PLAYER_ID"]).transform(
        lambda s: s.shift().ffill())).dt.days
    df["TEAM_CHANGED"] = (prev("TEAM") != df["TEAM"]).astype(int)
    return df.drop(columns=["_spm_num", "_spm_den"])


def add_injuries(df):
    inj = pd.read_parquet(RAW / "injuries.parquet")
    inj["rank"] = inj["status"].map(STATUS_RANK)
    # the latest snapshot of the day (5 PM before 1 PM): what was known near lineup lock
    inj["snap_order"] = inj["snapshot"].map({"05:00PM": 0, "01:00PM": 1})
    inj = inj.sort_values("snap_order").drop_duplicates(["report_date", "player_name"])
    inj["key"] = inj["player_name"].map(norm)
    inj["GAME_DATE"] = pd.to_datetime(inj["report_date"])

    names = df[["PLAYER_ID", "NAME"]].drop_duplicates()
    names["key"] = names["NAME"].map(norm)
    names = names.drop_duplicates("key", keep=False)  # drop names two players share
    inj = inj.merge(names[["key", "PLAYER_ID"]], on="key", how="inner")

    df = df.merge(inj[["GAME_DATE", "PLAYER_ID", "status", "rank"]], on=["GAME_DATE", "PLAYER_ID"], how="left")
    df["INJ_STATUS"] = df["status"].fillna("None")
    df["INJ_RANK"] = df["rank"].fillna(-1)

    # teammates listed Out or Doubtful that day: how many, and how many minutes they usually play
    out = inj[inj["rank"] >= 3][["GAME_DATE", "PLAYER_ID"]]
    # the player's team and usual minutes as of his last box score before that date
    last = df[["PLAYER_ID", "GAME_DATE", "TEAM", "MIN", "MIN_L10"]].sort_values("GAME_DATE")
    out = pd.merge_asof(out.sort_values("GAME_DATE"), last.rename(columns={"GAME_DATE": "LAST_DATE"}),
                        left_on="GAME_DATE", right_on="LAST_DATE", by="PLAYER_ID", direction="backward")
    out = out[(out["GAME_DATE"] - out["LAST_DATE"]).dt.days <= 30]  # still on that team recently
    out["USUAL_MIN"] = out[["MIN", "MIN_L10"]].mean(axis=1)
    vac = out.groupby(["GAME_DATE", "TEAM"]).agg(VACATED_MIN=("USUAL_MIN", "sum"),
                                                 N_OUT=("PLAYER_ID", "size")).reset_index()
    df = df.merge(vac, on=["GAME_DATE", "TEAM"], how="left")
    df[["VACATED_MIN", "N_OUT"]] = df[["VACATED_MIN", "N_OUT"]].fillna(0)
    # the player's own share is not "vacated" for himself
    own = df["INJ_RANK"] >= 3
    df.loc[own, "VACATED_MIN"] = (df.loc[own, "VACATED_MIN"] - df.loc[own, "MIN_L10"].fillna(0)).clip(lower=0)
    return df.drop(columns=["status", "rank"])


def add_sorare_projection(df):
    s = pd.read_parquet(RAW / "sorare_scores.parquet", columns=["game_date", "team", "player_slug",
                                                                "sorare_projected", "sorare_score"])
    mp = pd.read_parquet(PROCESSED / "player_map.parquet")[["player_slug", "PLAYER_ID"]]
    s = s.merge(mp, on="player_slug")
    s["GAME_DATE"] = (pd.to_datetime(s["game_date"]).dt.tz_convert("America/New_York")
                      .dt.tz_localize(None).dt.normalize())
    s = s[s["sorare_projected"].fillna(0) > 0].drop_duplicates(["GAME_DATE", "PLAYER_ID"])
    return df.merge(s[["GAME_DATE", "PLAYER_ID", "sorare_projected"]].rename(
        columns={"sorare_projected": "SORARE_PROJ"}), on=["GAME_DATE", "PLAYER_ID"], how="left")


def main():
    box = load_box()
    tg = load_team_games()
    df = box.merge(tg, on=["GAME_ID", "TEAM"], how="inner")
    # a game downloaded while still being played has players with stats but 0 minutes
    unfinished = df[(df["MIN"] == 0) & (df[["PTS", "REB", "AST"]].sum(axis=1) > 0)]["GAME_ID"].unique()
    if len(unfinished):
        log.warning("dropping %d games that look unfinished (rerun steps 1-2 to refresh them)", len(unfinished))
    df = df[~df["GAME_ID"].isin(unfinished)]
    df = df[~df["DNP_REASON"].isin(["NWT", "Inactive"])]  # not with team: not a real option that day
    df["SEASON"] = df["SEASON_ID"].astype(str).str[-4:].astype(int)
    df = add_player_history(df)
    df = add_injuries(df)
    df = add_sorare_projection(df)
    df["SEASON_PROGRESS"] = df.groupby("SEASON")["GAME_DATE"].transform(lambda d: (d - d.min()).dt.days)
    df = df.sort_values(["GAME_DATE", "GAME_ID", "TEAM", "PLAYER_ID"]).reset_index(drop=True)
    df.to_parquet(PROCESSED / "features.parquet", index=False)
    log.info("saved features.parquet: %d rows, %d columns, %s to %s", len(df), df.shape[1],
             df["GAME_DATE"].min().date(), df["GAME_DATE"].max().date())


if __name__ == "__main__":
    main()
