"""Step 3: full current-season schedule, including games not yet played.

Needed for rest days, back-to-backs and which players play on a given night.
Output: data/raw/schedule_<season>.parquet
"""
from nba_api.stats.endpoints import scheduleleaguev2

from common import log, retry
from config import CURRENT_SEASON, RAW


def main(season=CURRENT_SEASON):
    ep = retry(lambda: scheduleleaguev2.ScheduleLeagueV2(season=season, timeout=60),
               what="schedule")
    df = ep.season_games.get_data_frame()
    out = RAW / f"schedule_{season}.parquet"
    df.to_parquet(out, index=False)
    log.info("saved %s (%d games)", out.name, len(df))


if __name__ == "__main__":
    main()
