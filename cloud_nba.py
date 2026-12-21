"""NBA downloads for the GitHub version (replaces steps 1-3 there).

stats.nba.com usually refuses cloud servers, so this uses the NBA's live-data feed
(cdn.nba.com, through nba_api's live client): the season schedule and each finished game's
box score. From each box score it appends to the same files steps 1-3 write:
  schedule_<season>.parquet, boxscores_<season>.parquet,
  gamelog_T_<season>_<type>.parquet (teams), gamelog_P_<season>_<type>.parquet (players)

Games from the last DAYS_BACK days are always fetched again, in case one was still on.
"""
import time
from datetime import datetime, timedelta

import pandas as pd
import requests
from nba_api.live.nba.endpoints import boxscore
from nba_api.live.nba.library.http import NBALiveHTTP

from common import log, retry, season_slug
from config import CURRENT_SEASON, RAW

SCHEDULE_URL = "https://cdn.nba.com/static/json/staticData/scheduleLeagueV2.json"
DAYS_BACK = 3
TYPES = {"002": "Regular Season", "004": "Playoffs"}


def schedule():
    r = requests.get(SCHEDULE_URL, headers=NBALiveHTTP.headers, timeout=60)
    r.raise_for_status()
    rows = []
    for day in r.json()["leagueSchedule"]["gameDates"]:
        for g in day["games"]:
            rows.append({"gameId": g["gameId"], "gameStatus": g["gameStatus"],
                         "gameDateEst": g["gameDateEst"], "gameDateTimeEst": g["gameDateTimeEst"],
                         "homeTeam_teamTricode": g["homeTeam"]["teamTricode"],
                         "awayTeam_teamTricode": g["awayTeam"]["teamTricode"],
                         "homeTeam_teamId": g["homeTeam"]["teamId"], "awayTeam_teamId": g["awayTeam"]["teamId"]})
    df = pd.DataFrame(rows)
    df.to_parquet(RAW / f"schedule_{CURRENT_SEASON}.parquet", index=False)
    log.info("schedule: %d games", len(df))
    return df


def iso_minutes(m):
    """'PT34M12.00S' -> '34:12' (the format the old box scores use)."""
    if not m or not m.startswith("PT"):
        return ""
    mins, rest = m[2:].split("M")
    secs = int(float(rest.rstrip("S") or 0))
    return f"{int(mins)}:{secs:02d}"


def parse_game(g):
    gid, date = g["gameId"], pd.Timestamp(g["gameEt"][:10])
    season_id = ("2" if gid.startswith("002") else "4") + CURRENT_SEASON[:4]
    box, team_rows, player_rows = [], [], []
    for side, opp_side, home in (("homeTeam", "awayTeam", True), ("awayTeam", "homeTeam", False)):
        t, o = g[side], g[opp_side]
        matchup = f"{t['teamTricode']} {'vs.' if home else '@'} {o['teamTricode']}"
        for p in t["players"]:
            if p.get("status") != "ACTIVE":
                continue  # inactive players are not in the old box scores either
            s = p["statistics"]
            played = p.get("played") == "1"
            mins = iso_minutes(s.get("minutes"))
            box.append({
                "gameId": gid, "teamId": t["teamId"], "teamTricode": t["teamTricode"],
                "personId": p["personId"], "firstName": p.get("firstName"), "familyName": p.get("familyName"),
                "position": p.get("position", "") if p.get("starter") == "1" else "",
                "comment": "" if played else "DNP - " + (p.get("notPlayingReason") or "Coach's Decision"),
                "minutes": mins if played else "",
                "points": s["points"], "reboundsTotal": s["reboundsTotal"], "assists": s["assists"],
                "steals": s["steals"], "blocks": s["blocks"], "turnovers": s["turnovers"],
                "threePointersMade": s["threePointersMade"], "fieldGoalsAttempted": s["fieldGoalsAttempted"],
                "freeThrowsAttempted": s["freeThrowsAttempted"], "reboundsOffensive": s["reboundsOffensive"],
                "starter": p.get("starter") == "1",
            })
            if played:
                m, sec = (mins.split(":") + ["0"])[:2] if mins else ("0", "0")
                player_rows.append({
                    "SEASON_ID": season_id, "PLAYER_ID": p["personId"], "PLAYER_NAME": p.get("name"),
                    "TEAM_ID": t["teamId"], "TEAM_ABBREVIATION": t["teamTricode"], "GAME_ID": gid,
                    "GAME_DATE": date, "MATCHUP": matchup, "MIN": int(m) + int(sec) / 60,
                    "PTS": s["points"], "REB": s["reboundsTotal"], "AST": s["assists"], "STL": s["steals"],
                    "BLK": s["blocks"], "TOV": s["turnovers"], "FG3M": s["threePointersMade"],
                    "FGA": s["fieldGoalsAttempted"], "FTA": s["freeThrowsAttempted"]})
        ts = t["statistics"]
        team_rows.append({
            "SEASON_ID": season_id, "TEAM_ID": t["teamId"], "TEAM_ABBREVIATION": t["teamTricode"],
            "GAME_ID": gid, "GAME_DATE": date, "MATCHUP": matchup,
            "FGA": ts["fieldGoalsAttempted"], "FTA": ts["freeThrowsAttempted"], "OREB": ts["reboundsOffensive"],
            "TOV": ts["turnovers"], "PTS": ts["points"], "FG3M": ts["threePointersMade"]})
    return box, team_rows, player_rows


def append(path, new, keys):
    old = pd.read_parquet(path) if path.exists() else pd.DataFrame()
    if len(old):
        for k in keys:
            old[k] = old[k].astype(new[k].dtype) if k in new else old[k]
        old = old.merge(new[keys].drop_duplicates(), on=keys, how="left", indicator=True)
        old = old[old["_merge"] == "left_only"].drop(columns="_merge")
    out = pd.concat([old, new], ignore_index=True)
    if "GAME_DATE" in out:
        out["GAME_DATE"] = pd.to_datetime(out["GAME_DATE"])
    out.to_parquet(path, index=False)
    return len(out)


def main():
    sched = retry(schedule, what="schedule")
    sched["day"] = pd.to_datetime(sched["gameDateEst"].str[:10])
    finished = sched[(sched["gameStatus"] == 3) & sched["gameId"].str[:3].isin(TYPES)]

    have = set()
    f = RAW / f"boxscores_{CURRENT_SEASON}.parquet"
    if f.exists():
        have = set(pd.read_parquet(f, columns=["gameId"])["gameId"].astype(str).str.zfill(10))
    cutoff = pd.Timestamp(datetime.utcnow().date() - timedelta(days=DAYS_BACK))
    todo = finished[~finished["gameId"].isin(have) | (finished["day"] >= cutoff)]
    log.info("%d finished games, %d to fetch", len(finished), len(todo))

    box, teams, players = [], [], []
    for gid in todo["gameId"]:
        try:
            g = retry(lambda: boxscore.BoxScore(gid, timeout=30).get_dict()["game"], what=f"box {gid}")
        except Exception as e:  # noqa: BLE001
            log.error("skipping %s: %s", gid, e)
            continue
        b, t, p = parse_game(g)
        box += b
        teams += t
        players += p
        time.sleep(0.3)
    if not box:
        return
    box = pd.DataFrame(box)
    log.info("boxscores: %d rows now", append(f, box, ["gameId", "personId"]))
    for prefix, rows, keys in (("T", teams, ["GAME_ID", "TEAM_ID"]), ("P", players, ["GAME_ID", "PLAYER_ID"])):
        df = pd.DataFrame(rows)
        for code, stype in TYPES.items():
            part = df[df["GAME_ID"].str.startswith(code)]
            if len(part):
                n = append(RAW / f"gamelog_{prefix}_{CURRENT_SEASON}_{season_slug(stype)}.parquet", part, keys)
                log.info("gamelog_%s %s: %d rows now", prefix, stype, n)


if __name__ == "__main__":
    main()
