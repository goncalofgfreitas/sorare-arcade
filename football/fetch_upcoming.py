"""Upcoming football games for the Arcade: every game the current Sorare set counts in today's and
tomorrow's matchdays (07:00 to 07:00 UTC), plus the top-4 league games in that window. For each game,
every player Sorare lists: position, team, Sorare's projection, start/bench/out odds, injuries, suspensions.

Output: raw/upcoming.parquet (one row per player per game), report.json "upcoming".
"""
from datetime import datetime, timedelta, timezone

import pandas as pd

from common import RAW, Sorare, is_top4, log, report

SET_GAMES = """
query S($from: ISO8601DateTime!, $to: ISO8601DateTime!) { cardSet { currentSet(sport: FOOTBALL) {
  slug
  competitionGames(fromDate: $from, toDate: $to) { competition { slug displayName } games { id date statusTyped } }
} } }"""
ALL_GAMES = """
query A($from: ISO8601DateTime!, $to: ISO8601DateTime!) {
  competitionGames(sport: FOOTBALL, fromDate: $from, toDate: $to) { competition { slug displayName } games { id date statusTyped } }
}"""

ODDS = "footballPlayingStatusOdds { starterOddsBasisPoints substituteOddsBasisPoints nonPlayingOddsBasisPoints reliability }"
GAME_QUERY = """
query G($id: ID!) { anyGame(id: $id) { ... on Game {
  id date statusTyped competition { slug displayName }
  homeTeam { slug name code } awayTeam { slug name code }
  playerGameScores {
    ... on PlayerGameScore {
      projectedScore projection { score grade reliabilityBasisPoints } positionTyped
      footballPlayer { slug displayName position
        activeInjuries { status kind expectedEndDate } activeSuspensions { reason matches } }
      footballPlayerGameStats { anyTeam { slug } ODDS }
    }
  }
} } }"""

# the official lineups once announced (usually about an hour before kick-off)
FORM = "startingLineupAvailable startingLineup { slug } bench { slug }"
FORM_QUERY = f"""query F($id: ID!) {{ anyGame(id: $id) {{ ... on Game {{
  homeFormation {{ {FORM} }} awayFormation {{ {FORM} }} }} }} }}"""


def lineup_roles(api, gid, notes):
    """{player slug: 'start' | 'bench'} for each side whose lineup is out, and the set of teams it covers"""
    try:
        g = api.q(FORM_QUERY, {"id": gid})["anyGame"] or {}
    except Exception as e:  # noqa: BLE001
        notes.append(f"lineups {gid}: {e}"[:200])
        return {}, set()
    roles, sides = {}, set()
    for side in ("homeFormation", "awayFormation"):
        f = g.get(side) or {}
        if not f.get("startingLineupAvailable"):
            continue
        sides.add(side)
        for row in f.get("startingLineup") or []:
            for pl in row or []:
                if pl and pl.get("slug"):
                    roles[pl["slug"]] = "start"
        for pl in f.get("bench") or []:
            if pl and pl.get("slug"):
                roles.setdefault(pl["slug"], "bench")
    return roles, sides


def matchday_start(now):
    d = now.replace(hour=7, minute=0, second=0, microsecond=0)
    return d if now >= d else d - timedelta(days=1)


def main():
    api = Sorare()
    now = datetime.now(timezone.utc)
    md0 = matchday_start(now)
    frm, to = md0.isoformat(), (md0 + timedelta(days=2)).isoformat()
    games, set_slug, notes = {}, None, []
    try:
        cs = (api.q(SET_GAMES, {"from": frm, "to": to}).get("cardSet") or {}).get("currentSet") or {}
        set_slug = cs.get("slug")
        for cg in cs.get("competitionGames") or []:
            c = cg.get("competition") or {}
            for g in cg.get("games") or []:
                if g and g.get("id"):
                    games[g["id"]] = {"in_set": True, "competition": c.get("slug"), "comp_name": c.get("displayName")}
    except Exception as e:  # noqa: BLE001
        notes.append(f"set games: {e}"[:300])
    try:
        for cg in api.q(ALL_GAMES, {"from": frm, "to": to}).get("competitionGames") or []:
            c = cg.get("competition") or {}
            for g in cg.get("games") or []:
                if g and g.get("id"):
                    games.setdefault(g["id"], {"in_set": False, "competition": c.get("slug"), "comp_name": c.get("displayName")})
    except Exception as e:  # noqa: BLE001
        notes.append(f"all games: {e}"[:300])
    log.info("%d games in the window %s .. %s (set %s)", len(games), frm, to, set_slug)

    rows, with_odds = [], True
    for gid, meta in games.items():
        g = None
        for attempt in ((True,) if with_odds else ()) + (False,):
            try:
                g = api.q(GAME_QUERY.replace("ODDS", ODDS if attempt else ""), {"id": gid})["anyGame"]
                break
            except Exception as e:  # noqa: BLE001
                if attempt:
                    with_odds = False
                    notes.append(f"odds refused: {e}"[:300])
                else:
                    notes.append(f"{gid}: {e}"[:200])
        if not g:
            continue
        home, away = (g.get("homeTeam") or {}), (g.get("awayTeam") or {})
        # lineups: only asked for games in the next 3 hours (earlier they aren't out)
        ko = datetime.fromisoformat(str(g["date"]).replace("Z", "+00:00"))
        roles, sides = lineup_roles(api, gid, notes) if now - timedelta(hours=2) <= ko <= now + timedelta(hours=3) else ({}, set())
        for s in g.get("playerGameScores") or []:
            if not s:
                continue
            p = s.get("footballPlayer") or {}
            st = s.get("footballPlayerGameStats") or {}
            team = (st.get("anyTeam") or {}).get("slug")
            odds = st.get("footballPlayingStatusOdds") or {}
            inj = p.get("activeInjuries") or []
            sus = p.get("activeSuspensions") or []
            side = "homeFormation" if team == home.get("slug") else "awayFormation"
            rows.append({
                "lineup_known": side in sides, "lineup_role": (roles.get(p.get("slug"), "out") if side in sides else None),
                "game_id": g["id"], "kickoff": g["date"], "game_status": g.get("statusTyped"),
                "competition": meta["competition"], "comp_name": meta["comp_name"], "in_set": meta["in_set"],
                "top4": is_top4(meta["competition"], meta["comp_name"]),
                "home_team": home.get("slug"), "away_team": away.get("slug"),
                "home_name": home.get("name"), "away_name": away.get("name"),
                "home_code": home.get("code"), "away_code": away.get("code"),
                "team": team, "is_home": team == home.get("slug") if team else None,
                "opp": away.get("slug") if team == home.get("slug") else home.get("slug"),
                "player_slug": p.get("slug"), "player_name": p.get("displayName"),
                "position": s.get("positionTyped") or p.get("position"),
                "sorare_proj": s.get("projectedScore"), "proj_score": (s.get("projection") or {}).get("score"),
                "proj_reliability_bp": (s.get("projection") or {}).get("reliabilityBasisPoints"),
                "odds_start": odds.get("starterOddsBasisPoints"), "odds_sub": odds.get("substituteOddsBasisPoints"),
                "odds_out": odds.get("nonPlayingOddsBasisPoints"), "odds_reliability": odds.get("reliability"),
                "injury": "; ".join(filter(None, [i.get("status") or i.get("kind") for i in inj])) or None,
                "injury_end": max([i.get("expectedEndDate") or "" for i in inj] or [""]) or None,
                "suspended": bool(sus),
            })
    df = pd.DataFrame(rows)
    df.to_parquet(RAW / "upcoming.parquet", index=False)
    report("upcoming", {"when": now.isoformat(), "lineups_known": int(df["lineup_known"].sum()) if len(df) else 0, "window": [frm, to], "set": set_slug, "games": len(games),
                        "games_in_set": sum(1 for m in games.values() if m["in_set"]), "rows": len(df),
                        "with_odds": with_odds and bool(len(df)) and bool(df["odds_start"].notna().any()),
                        "set_competitions": sorted({m["comp_name"] or m["competition"] for m in games.values() if m["in_set"]}),
                        "notes": notes[:20]})
    log.info("upcoming.parquet: %d player rows", len(df))


if __name__ == "__main__":
    main()
