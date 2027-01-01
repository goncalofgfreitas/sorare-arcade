"""Football history: every top-4 league game since FIRST_DAY, one row per player per game, with
Sorare's score, its decisive actions, minutes, whether he started, and Sorare's own pre-game projection.

One file per day in raw/days/ (an empty file marks a day with no top-4 games), so a run can stop
when its time budget is used up and the next run carries on. The last 4 days are always fetched
again (scores are reviewed for a few days). Output: raw/scores.parquet (all days combined).

Usage: python football/fetch_history.py [minutes budget, default 40]
"""
import json
import sys
import time
from datetime import date, datetime, timedelta, timezone

import pandas as pd

from common import DAYS, FIRST_DAY, RAW, Sorare, is_top4, log, report

GAMES_QUERY = """
query Games($from: ISO8601DateTime!, $to: ISO8601DateTime!) {
  competitionGames(sport: FOOTBALL, fromDate: $from, toDate: $to) {
    competition { slug displayName }
    games { id date statusTyped }
  }
}"""

STATS = """minsPlayed gameStarted playedInGame onGameSheet goals goalAssist assistPenaltyWon penaltyWon
  cleanSheet goalsConceded saves yellowCard redCard ownGoals errorLeadToGoal totalScoringAtt ontargetScoringAtt
  bigChanceCreated totalPass accuratePass totalTackle wonTackle interceptionWon effectiveClearance"""

GAME_QUERY = """
query G($id: ID!) { anyGame(id: $id) { ... on Game {
  id date statusTyped homeGoals awayGoals
  competition { slug }
  homeTeam { slug name } awayTeam { slug name }
  playerGameScores {
    ... on PlayerGameScore {
      score scoreStatus projectedScore allAroundScore
      projection { score grade reliabilityBasisPoints }
      positionTyped
      positiveDecisiveStats { stat statValue }
      negativeDecisiveStats { stat statValue }
      footballPlayer { slug displayName }
      footballPlayerGameStats { anyTeam { slug } STATS }
    }
  }
} } }""".replace("STATS", STATS)


def flatten(g):
    rows = []
    home, away = (g.get("homeTeam") or {}).get("slug"), (g.get("awayTeam") or {}).get("slug")
    for s in g.get("playerGameScores") or []:
        if not s:
            continue
        st = s.get("footballPlayerGameStats") or {}
        p = s.get("footballPlayer") or {}
        team = (st.get("anyTeam") or {}).get("slug")
        pos_dec = s.get("positiveDecisiveStats") or []
        neg_dec = s.get("negativeDecisiveStats") or []
        row = {
            "game_id": g["id"], "game_date": g["date"], "game_status": g.get("statusTyped"),
            "competition": (g.get("competition") or {}).get("slug"),
            "home_team": home, "away_team": away, "home_goals": g.get("homeGoals"), "away_goals": g.get("awayGoals"),
            "team": team, "is_home": team == home if team else None, "opp": away if team == home else home,
            "player_slug": p.get("slug"), "player_name": p.get("displayName"), "position": s.get("positionTyped"),
            "score": s.get("score"), "score_status": s.get("scoreStatus"), "all_around": s.get("allAroundScore"),
            "sorare_proj": s.get("projectedScore"), "proj_score": (s.get("projection") or {}).get("score"),
            "proj_reliability_bp": (s.get("projection") or {}).get("reliabilityBasisPoints"),
            "n_pos_decisive": int(sum((x.get("statValue") or 0) for x in pos_dec)),
            "n_neg_decisive": int(sum((x.get("statValue") or 0) for x in neg_dec)),
            "pos_decisive": json.dumps([x.get("stat") for x in pos_dec if (x.get("statValue") or 0) > 0]),
        }
        row.update({k: v for k, v in st.items() if k != "anyTeam"})
        rows.append(row)
    return rows


def main():
    budget = float(sys.argv[1]) if len(sys.argv) > 1 else 40.0
    t_end = time.time() + budget * 60
    api = Sorare()
    today = datetime.now(timezone.utc).date()
    start = date.fromisoformat(FIRST_DAY)
    days = [start + timedelta(days=n) for n in range((today - start).days)]   # up to yesterday
    todo = [d for d in days if not (DAYS / f"{d}.parquet").exists() or d >= today - timedelta(days=4)]
    # newest first, so a short run still brings the latest games in
    todo.sort(reverse=True)
    log.info("%d days to fetch (of %d)", len(todo), len(days))
    comps, done, n_games, errors = {}, 0, 0, []
    for d in todo:
        if time.time() > t_end:
            log.info("time budget used up, carrying on next run")
            break
        try:
            data = api.q(GAMES_QUERY, {"from": f"{d}T00:00:00Z", "to": f"{d + timedelta(days=1)}T00:00:00Z"})
        except Exception as e:  # noqa: BLE001
            errors.append(f"{d}: {e}"[:200])
            continue
        ids = []
        for cg in data.get("competitionGames") or []:
            c = cg.get("competition") or {}
            comps[c.get("slug")] = c.get("displayName")
            if is_top4(c.get("slug"), c.get("displayName")):
                ids += [g["id"] for g in cg.get("games") or [] if g and g.get("id")]
        rows = []
        for gid in ids:
            try:
                g = api.q(GAME_QUERY, {"id": gid})["anyGame"]
                if g:
                    rows += flatten(g)
                    n_games += 1
            except Exception as e:  # noqa: BLE001
                errors.append(f"{gid}: {e}"[:200])
            time.sleep(0.15)
        pd.DataFrame(rows).to_parquet(DAYS / f"{d}.parquet", index=False)
        done += 1
        if done % 20 == 0:
            log.info("%s: %d days, %d games so far (%d calls)", d, done, n_games, api.calls)

    parts = [pd.read_parquet(f) for f in sorted(DAYS.glob("*.parquet"))]
    parts = [p for p in parts if len(p)]
    if parts:
        allp = pd.concat(parts, ignore_index=True).drop_duplicates(["game_id", "player_slug"], keep="last")
        allp.to_parquet(RAW / "scores.parquet", index=False)
        log.info("scores.parquet: %d player-games, %d games", len(allp), allp["game_id"].nunique())
    missing = sum(1 for d in days if not (DAYS / f"{d}.parquet").exists())
    report("history", {"when": datetime.now(timezone.utc).isoformat(), "days_fetched": done, "games": n_games,
                       "days_missing": missing, "rows": int(sum(len(p) for p in parts)), "errors": errors[:20],
                       "top4_competitions_seen": sorted({k for k, v in comps.items() if is_top4(k, v)}),
                       "other_competitions_seen": len(comps)})
    # the competition names once, to check the league match
    report("competitions", dict(sorted((k or "?", v) for k, v in comps.items()))) if comps else None


if __name__ == "__main__":
    main()
