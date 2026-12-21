"""Step 9: link each Sorare player (slug) to an NBA player ID.

Names differ between sources (accents, Jr., nicknames, "Yongxi Cui" vs "Cui Cui"), so
players are matched on what they did instead: same team, same US date and exactly the same
stat line (points, rebounds, assists, steals, blocks, turnovers). Only stat lines that
are unique among that team's players that night count as votes; each Sorare player gets
the NBA ID with most votes, if it holds at least 80% of them and the names look alike
(or there are 20+ votes).

Output: data/processed/player_map.parquet  (player_slug, PLAYER_ID, names, votes)
"""
import re
import unicodedata
from difflib import SequenceMatcher

import pandas as pd

from common import log
from config import PROCESSED, RAW

MANUAL = {"yongxi-cui": 1642385}  # slug prefix -> NBA PLAYER_ID, for the few the rules can't settle
KEYS = ["team", "d0", "points", "rebounds", "assists", "steals", "blocks", "turnovers"]


def norm(x):
    x = unicodedata.normalize("NFKD", str(x)).encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z ]", "", x).strip()


def main():
    s = pd.read_parquet(RAW / "sorare_scores.parquet")
    pg = pd.read_parquet(PROCESSED / "player_games.parquet")
    s = s[(s["playedInGame"] == True) & s["points"].notna()].copy()  # noqa: E712
    s["d0"] = (pd.to_datetime(s["game_date"]).dt.tz_convert("America/New_York")
               .dt.tz_localize(None).dt.normalize())
    nb = pg.rename(columns={"TEAM_ABBREVIATION": "team", "PTS": "points", "REB": "rebounds",
                            "AST": "assists", "STL": "steals", "BLK": "blocks", "TOV": "turnovers"})
    nb["d0"] = nb["GAME_DATE"].dt.normalize()
    for c in KEYS[2:]:
        s[c] = s[c].astype(float)
        nb[c] = nb[c].astype(float)
    nb["cnt"] = nb.groupby(KEYS)["PLAYER_ID"].transform("size")

    m = s.merge(nb[nb["cnt"] == 1][KEYS + ["PLAYER_ID"]], on=KEYS)
    v = m.groupby(["player_slug", "PLAYER_ID"]).size().rename("votes").reset_index()
    v["share"] = v["votes"] / v.groupby("player_slug")["votes"].transform("sum")
    best = v.sort_values("votes", ascending=False).drop_duplicates("player_slug")

    nba_names = pg.drop_duplicates("PLAYER_ID").set_index("PLAYER_ID")["PLAYER_NAME"]
    sor_names = s.drop_duplicates("player_slug").set_index("player_slug")["player_name"]
    best["nba_name"] = best["PLAYER_ID"].map(nba_names)
    best["sorare_name"] = best["player_slug"].map(sor_names)
    best["name_sim"] = [SequenceMatcher(None, norm(a), norm(b)).ratio()
                        for a, b in zip(best["sorare_name"], best["nba_name"])]
    ok = best[(best["share"] >= 0.8) & ((best["name_sim"] >= 0.6) | (best["votes"] >= 20))].copy()

    for prefix, pid in MANUAL.items():
        for slug in sor_names.index[sor_names.index.str.startswith(prefix)]:
            ok = ok[ok["player_slug"] != slug]
            ok.loc[len(ok) + 10_000] = {"player_slug": slug, "PLAYER_ID": pid, "votes": 0, "share": 1.0,
                                        "nba_name": nba_names.get(pid), "sorare_name": sor_names[slug],
                                        "name_sim": None}

    dup = ok["PLAYER_ID"].duplicated(keep=False)
    if dup.any():
        log.warning("NBA IDs linked to more than one Sorare player:\n%s", ok[dup].to_string())
    ok["PLAYER_ID"] = ok["PLAYER_ID"].astype(int)
    ok.to_parquet(PROCESSED / "player_map.parquet", index=False)
    covered = s["player_slug"].isin(ok["player_slug"]).mean()
    log.info("linked %d Sorare players to NBA IDs; %.1f%% of Sorare player-games covered",
             len(ok), 100 * covered)
    cards = RAW / "my_cards.parquet"
    if cards.exists():
        c = pd.read_parquet(cards)
        miss = c[~c["player_slug"].isin(ok["player_slug"])]["player_name"].unique()
        log.info("your cards without a link: %d %s", len(miss), list(miss)[:15])


if __name__ == "__main__":
    main()
