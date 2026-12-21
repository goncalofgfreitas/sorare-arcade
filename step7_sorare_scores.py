"""Step 7: Sorare's own data for every NBA game: official Sorare score, its score breakdown,
Sorare's pre-game projection (a benchmark to beat), and each player's Arcade star rating.

Uses competitionGames(sport: NBA) one day at a time and saves one file per day, so it can
be stopped and rerun. Reads the key like step 5 (environment, else Windows user settings).

Output: data/raw/sorare/<date>.parquet         one row per player per game
        data/raw/sorare_scores.parquet         all days combined
        data/raw/sorare_players.parquet        stars, tier and bio per player (current)
"""
import json
import sys
import time
from datetime import date, timedelta

import pandas as pd
import requests

from common import log
from config import RAW, SORARE_URL
from step5_sorare_schema import get_key

FIRST_DAY = date(2022, 10, 18)  # start of 2022-23, to match the NBA data
OUT = RAW / "sorare"
OUT.mkdir(parents=True, exist_ok=True)

GAMES_QUERY = """
query Games($from: ISO8601DateTime!, $to: ISO8601DateTime!) {
  competitionGames(sport: NBA, fromDate: $from, toDate: $to) {
    games { id date statusTyped }
  }
}"""

# Sorare refuses playerGameScores inside a list of games, so each game is fetched by id.
GAME_FIELDS = """
      ... on GameOfBasketball {
        id
        date
        statusTyped
        homeTeam { slug code }
        awayTeam { slug code }
        playerGameScores {
          ... on BasketballPlayerGameScore {
            score
            scoreStatus
            projectedScore
            projection { score grade reliabilityBasisPoints }
            detailedScore { stat statValue points }
            basketballPlayer { slug displayName }
            basketballPlayerGameStats {
              anyTeam { slug code }
              playedInGame
              minsPlayed points rebounds assists steals blocks turnovers threePointsMade
              doubleDouble tripleDouble
              projectedMinsPlayed projectedPoints projectedRebounds projectedAssists
              projectedSteals projectedBlocks projectedTurnovers projectedThreePointsMade
            }
          }
        }
      }"""


def game_scores_query(n):
    args = ", ".join(f"$id{i}: ID!" for i in range(n))
    body = "\n".join(f"  g{i}: anyGame(id: $id{i}) {{{GAME_FIELDS}\n  }}" for i in range(n))
    return f"query GameScores({args}) {{\n{body}\n}}"


GAME_SCORES_QUERY = game_scores_query(1)


PLAYERS_QUERY = """
query Players($slugs: [String!]) {
  players(slugs: $slugs) {
    ... on NBAPlayer {
      slug displayName firstName lastName birthDay height weight
      activeClub { slug code }
      arcadeStars: gameplayTierStars(gameMode: SET)
      arcadeTier: gameplayTier(gameMode: SET)
      proStars: gameplayTierStars(gameMode: PRO)
    }
  }
}"""


class Sorare:
    def __init__(self, key):
        self.s = requests.Session()
        self.s.headers.update({"APIKEY": key, "Content-Type": "application/json"})

    def q(self, query, variables, tries=5):
        for attempt in range(1, tries + 1):
            r = self.s.post(SORARE_URL, json={"query": query, "variables": variables}, timeout=120)
            if r.status_code == 429:
                wait = int(r.headers.get("Retry-After", 30))
                log.warning("rate limited, waiting %ss", wait)
                time.sleep(wait)
                continue
            body = r.json() if r.headers.get("content-type", "").startswith("application/json") else {}
            if r.status_code == 200 and body.get("data"):
                if body.get("errors"):
                    log.warning("partial errors: %s", json.dumps(body["errors"])[:300])
                return body["data"]
            if r.status_code == 200 and body.get("errors"):
                raise RuntimeError("Sorare query error: " + json.dumps(body["errors"])[:500])
            log.warning("HTTP %s attempt %d: %s", r.status_code, attempt, (r.text or "")[:300])
            time.sleep(5 * attempt)
        raise RuntimeError("Sorare query kept failing")


def flatten(games):
    rows = []
    for g in games:
        if not g:
            continue
        for s in g.get("playerGameScores") or []:
            if not s:
                continue
            st = s.get("basketballPlayerGameStats") or {}
            p = s.get("basketballPlayer") or {}
            proj = s.get("projection") or {}
            row = {
                "game_id": g["id"], "game_date": g["date"], "game_status": g.get("statusTyped"),
                "home": (g.get("homeTeam") or {}).get("code"), "away": (g.get("awayTeam") or {}).get("code"),
                "team": (st.get("anyTeam") or {}).get("code"),
                "player_slug": p.get("slug"), "player_name": p.get("displayName"),
                "sorare_score": s.get("score"), "score_status": s.get("scoreStatus"),
                "sorare_projected": s.get("projectedScore"),
                "proj_grade": proj.get("grade"), "proj_reliability_bp": proj.get("reliabilityBasisPoints"),
                "detailed": json.dumps(s.get("detailedScore") or []),
            }
            row.update({k: v for k, v in st.items() if k != "anyTeam"})
            rows.append(row)
    return pd.DataFrame(rows)


def fetch_days(api, days):
    fetched = []
    for i, d in enumerate(days, 1):
        out = OUT / f"{d}.parquet"
        if out.exists() and d < date.today() - timedelta(days=2):
            continue  # keep re-fetching the last 2 days, scores can still be reviewed
        data = api.q(GAMES_QUERY, {"from": f"{d}T00:00:00Z", "to": f"{d + timedelta(days=1)}T00:00:00Z"})
        ids = [g["id"] for cg in data["competitionGames"] for g in cg["games"] if g and g.get("id")]
        games = []
        for gid in ids:  # Sorare allows one anyGame per request
            games.append(api.q(GAME_SCORES_QUERY, {"id0": gid})["g0"])
            time.sleep(0.2)
        df = flatten(games)
        df.to_parquet(out, index=False)  # empty file marks a day with no games
        fetched.append(d)
        if i % 25 == 0:
            log.info("%s: %d/%d days", d, i, len(days))
        time.sleep(0.3)
    return fetched


def fetch_players(api, slugs):
    rows = []
    for i in range(0, len(slugs), 50):
        data = api.q(PLAYERS_QUERY, {"slugs": slugs[i:i + 50]})
        rows += [p for p in data["players"] if p and p.get("slug")]
        time.sleep(0.3)
    df = pd.json_normalize(rows)
    df.to_parquet(RAW / "sorare_players.parquet", index=False)
    log.info("saved sorare_players.parquet (%d players)", len(df))


def main():
    key = get_key()
    if not key:
        sys.exit("No SORARE_API_KEY found.")
    api = Sorare(key)
    start = date.fromisoformat(sys.argv[1]) if len(sys.argv) > 1 else FIRST_DAY
    days = [start + timedelta(days=n) for n in range((date.today() - start).days + 1)]
    log.info("%d days to check", len(days))
    fetched = fetch_days(api, days)

    # combine: the existing table (minus the days just fetched) + every day file present.
    # On GitHub only recent day files exist; on the PC all of them do; both give the full table.
    parts = [pd.read_parquet(f) for f in sorted(OUT.glob("*.parquet"))]
    parts = [p for p in parts if len(p)]
    existing = RAW / "sorare_scores.parquet"
    if existing.exists():
        old = pd.read_parquet(existing)
        day_files = {f.stem for f in OUT.glob("*.parquet")}
        old = old[~pd.to_datetime(old["game_date"]).dt.strftime("%Y-%m-%d").isin(day_files)]
        parts.insert(0, old)
    allp = pd.concat(parts, ignore_index=True).drop_duplicates(["game_id", "player_slug"], keep="last")
    allp.to_parquet(RAW / "sorare_scores.parquet", index=False)
    log.info("saved sorare_scores.parquet (%d player-games)", len(allp))

    recent = allp[pd.to_datetime(allp["game_date"]) >= pd.Timestamp(date.today() - timedelta(days=120), tz="UTC")]
    fetch_players(api, sorted(recent["player_slug"].dropna().unique()))


if __name__ == "__main__":
    main()
