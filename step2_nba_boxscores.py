"""Step 2: per-game box scores, for who started and who did not play (DNP and why).

The season game logs in step 1 only list players who played. This step adds starters
(non-empty `position`) and DNP/inactive players (`comment`), which the minutes model needs.
About 1,300 calls per season, so it is slow (roughly 20-30 min per season). It saves one
file per game, so you can stop it and run it again: it carries on where it stopped.

Output: data/raw/boxscores/<season>/<game_id>.parquet
        data/raw/boxscores_<season>.parquet (combined)
"""
import sys
import time

import pandas as pd
from nba_api.stats.endpoints import boxscoretraditionalv3

from common import log, retry
from config import NBA_SLEEP, RAW, SEASONS


def game_ids(season):
    """All game IDs of the season, and those played in the last 2 days (to re-download,
    since a download made while a game was still on gives a half-finished box score)."""
    files = sorted(RAW.glob(f"gamelog_T_{season}_*.parquet"))
    if not files:
        log.warning("no team game logs for %s: run step 1 first", season)
        return [], set()
    df = pd.concat(pd.read_parquet(f) for f in files)
    df["GAME_ID"] = df["GAME_ID"].astype(str).str.zfill(10)
    recent_cut = pd.Timestamp.today().normalize() - pd.Timedelta(days=2)
    recent = set(df.loc[pd.to_datetime(df["GAME_DATE"]) >= recent_cut, "GAME_ID"])
    return sorted(df["GAME_ID"].unique()), recent


def fetch_season(season):
    folder = RAW / "boxscores" / season
    folder.mkdir(parents=True, exist_ok=True)
    ids, recent = game_ids(season)
    todo = [g for g in ids if g in recent or not (folder / f"{g}.parquet").exists()]
    log.info("%s: %d games, %d to fetch", season, len(ids), len(todo))
    for i, gid in enumerate(todo, 1):
        try:
            df = retry(lambda: boxscoretraditionalv3.BoxScoreTraditionalV3(
                game_id=gid, timeout=60).player_stats.get_data_frame(),
                what=f"boxscore {gid}")
        except Exception as e:  # noqa: BLE001
            log.error("giving up on %s: %s", gid, e)
            continue
        df["starter"] = df["position"].fillna("").str.len() > 0
        df.to_parquet(folder / f"{gid}.parquet", index=False)
        if i % 50 == 0:
            log.info("%s: %d/%d", season, i, len(todo))
        time.sleep(NBA_SLEEP)

    parts = [pd.read_parquet(f) for f in sorted(folder.glob("*.parquet"))]
    if parts:
        out = RAW / f"boxscores_{season}.parquet"
        pd.concat(parts, ignore_index=True).to_parquet(out, index=False)
        log.info("saved %s", out.name)


def main():
    seasons = sys.argv[1:] or SEASONS  # e.g. python step2_nba_boxscores.py 2025-26
    for s in seasons:
        fetch_season(s)


if __name__ == "__main__":
    main()
