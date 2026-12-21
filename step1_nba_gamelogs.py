"""Step 1: every player and team box score line per season, one call per season.

Output: data/raw/gamelog_P_<season>_<type>.parquet (players)
        data/raw/gamelog_T_<season>_<type>.parquet (teams, used for pace/opponent features)
"""
import time

from nba_api.stats.endpoints import leaguegamelog

from common import log, retry, season_slug
from config import CURRENT_SEASON, NBA_SLEEP, RAW, SEASON_TYPES, SEASONS


def main():
    for season in SEASONS:
        for stype in SEASON_TYPES:
            for who in ("P", "T"):
                out = RAW / f"gamelog_{who}_{season}_{season_slug(stype)}.parquet"
                if out.exists() and season != CURRENT_SEASON:
                    log.info("skip %s (exists)", out.name)
                    continue
                df = retry(lambda: leaguegamelog.LeagueGameLog(
                    season=season,
                    season_type_all_star=stype,
                    player_or_team_abbreviation=who,
                    timeout=60,
                ).get_data_frames()[0], what=f"gamelog {who} {season} {stype}")
                if df.empty:
                    log.info("no rows for %s %s %s", who, season, stype)
                else:
                    df.to_parquet(out, index=False)
                    log.info("saved %s (%d rows)", out.name, len(df))
                time.sleep(NBA_SLEEP)


if __name__ == "__main__":
    main()
