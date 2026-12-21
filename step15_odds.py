"""Step 15 (not in the daily run): betting lines (point spread and over/under) for every game, from ESPN's free feed.

Past games: the lines kept on each game's ESPN summary page ("pickcenter", consensus line first).
Today's games: the current line on ESPN's scoreboard (DraftKings), refreshed on every run.
First run downloads every season since 2022-23 (a few thousand pages, ~15 minutes); later runs
only fetch new dates plus the last 3 days and today.

Tested Dec 2026: adding the spread, total and implied team points to the models did not lower
the error (score MAE 7.767 -> 7.771 this season), since Sorare's projection already reflects them.
Kept for a re-test later.

Output: data/raw/odds.parquet  (one row per game: date_et, home, away, home_spread, total, provider)
home_spread is from the home team's side: -6 = home team favoured by 6.
"""
import re
import sys
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import pandas as pd
import requests

from common import log
from config import RAW

URL = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba"
H = {"User-Agent": "Mozilla/5.0"}
# ESPN abbreviations that differ from nba.com's
TEAM_FIX = {"GS": "GSW", "NY": "NYK", "SA": "SAS", "NO": "NOP", "UTAH": "UTA", "WSH": "WAS"}
PROVIDER_RANK = {"consensus": 0, "ESPN BET": 1, "DraftKings": 2, "Draft Kings": 2}
CORE = "https://sports.core.api.espn.com/v2/sports/basketball/leagues/nba"
OUT = RAW / "odds.parquet"
START = "2022-10-18"  # first day of 2022-23


def get(url, tries=3):
    for i in range(tries):
        try:
            r = requests.get(url, headers=H, timeout=20)
            if r.status_code == 200:
                return r.json()
        except requests.RequestException:
            pass
    return None


def parse_line(o, home, away):
    """(home_spread, total) from an ESPN odds entry; details look like 'DAL -6' or 'EVEN'."""
    total = o.get("overUnder")
    det = str(o.get("details") or "").strip()
    spread = None
    if det.upper().startswith("EVEN") or det.upper() == "PK":
        spread = 0.0
    else:
        m = re.match(r"^([A-Z]+)\s+([-+]?\d+(?:\.\d+)?)$", det)
        if m:
            fav, line = TEAM_FIX.get(m.group(1), m.group(1)), float(m.group(2))
            if fav == home:
                spread = line
            elif fav == away:
                spread = -line
    return spread, (float(total) if total not in (None, "") else None)


def best(entries, home, away):
    rows = []
    for o in entries or []:
        name = (o.get("provider") or {}).get("name", "")
        if "live" in name.lower():
            continue  # in-game lines, not the pre-game ones
        sp, tot = parse_line(o, home, away)
        if sp is not None or tot is not None:
            rows.append((PROVIDER_RANK.get(name, 9), name, sp, tot))
    if not rows:
        return None
    rows.sort(key=lambda r: r[0])
    sp = next((r[2] for r in rows if r[2] is not None), None)
    tot = next((r[3] for r in rows if r[3] is not None), None)
    return rows[0][1], sp, tot


def day(d, today):
    sb = get(f"{URL}/scoreboard?dates={d.replace('-', '')}")
    if not sb:
        return None  # retry next run
    out = []
    for e in sb.get("events", []):
        try:
            comp = e["competitions"][0]
            teams = {c["homeAway"]: TEAM_FIX.get(c["team"]["abbreviation"], c["team"]["abbreviation"])
                     for c in comp["competitors"]}
        except (KeyError, IndexError, TypeError):
            continue  # All-Star games, playoff slots with no teams yet, etc.
        home, away = teams.get("home"), teams.get("away")
        line = best(comp.get("odds"), home, away)
        if line is None or d < today:  # past games: the summary page keeps the lines
            summ = get(f"{URL}/summary?event={e['id']}")
            line = best((summ or {}).get("pickcenter"), home, away) or line
        if line is None or line[1] is None:  # 2023-24 and 2024-25: only ESPN's core odds feed has them
            core = get(f"{CORE}/events/{e['id']}/competitions/{e['id']}/odds")
            line = best((core or {}).get("items"), home, away) or line
        prov, sp, tot = line if line else (None, None, None)
        out.append({"date_et": d, "espn_id": e["id"], "home": home, "away": away,
                    "home_spread": sp, "total": tot, "provider": prov})
    return out


def main(start=START):
    today = datetime.now(ZoneInfo("America/New_York")).date()
    old = pd.read_parquet(OUT) if OUT.exists() else pd.DataFrame(columns=["date_et"])
    have = set(old["date_et"]) if len(old) else set()
    if len(old):  # past dates where no game got a line: try again
        no_line = old.groupby("date_et")["home_spread"].apply(lambda x: x.isna().all())
        have -= set(no_line[no_line].index)
    redo_from = (today - timedelta(days=3)).isoformat()
    dates = [d.date().isoformat() for d in pd.date_range(start, today)]
    # NBA season months only (Oct-Jun), and skip dates already stored (except the last 3 days)
    todo = [d for d in dates if int(d[5:7]) not in (7, 8, 9) and (d not in have or d >= redo_from)]
    log.info("odds: %d dates to fetch", len(todo))
    rows, failed = [], []
    with ThreadPoolExecutor(8) as ex:
        for d, res in zip(todo, ex.map(lambda d: day(d, today.isoformat()), todo)):
            if res is None:
                failed.append(d)
            else:
                rows += res
    new = pd.DataFrame(rows)
    keep = old[~old["date_et"].isin(set(todo) - set(failed))] if len(old) else old
    df = pd.concat([keep, new], ignore_index=True) if len(new) else keep
    df = df.drop_duplicates(["date_et", "home", "away"], keep="last").sort_values("date_et")
    df.to_parquet(OUT, index=False)
    lined = df["home_spread"].notna().mean() if len(df) else 0
    log.info("saved %s: %d games, %.1f%% with a spread, %d dates failed", OUT.name, len(df), 100 * lined, len(failed))
    tday = df[df["date_et"] == today.isoformat()]
    if len(tday):
        log.info("today: %s", "; ".join(f"{r.away}@{r.home} {r.home_spread:+g} o/u {r.total:g}" for r in tday.itertuples()
                                       if pd.notna(r.home_spread) and pd.notna(r.total)))


if __name__ == "__main__":
    main(*sys.argv[1:])
