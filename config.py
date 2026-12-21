"""Shared settings for the Sorare NBA data pipeline."""
import os
from pathlib import Path

ROOT = Path(__file__).resolve().parent
# On GitHub the data and models live in a separate folder (the "data" branch); set by the workflow.
WORK = Path(os.environ.get("SNBA_WORK", ROOT))
DATA = WORK / "data"
RAW = DATA / "raw"
PROCESSED = DATA / "processed"
MODELS = WORK / "models"
for p in (RAW, PROCESSED, MODELS):
    p.mkdir(parents=True, exist_ok=True)

# Seasons to download. The last one is the current season and is always refreshed.
SEASONS = ["2022-23", "2023-24", "2024-25", "2025-26", "2026-27"]
CURRENT_SEASON = SEASONS[-1]
SEASON_TYPES = ["Regular Season", "Playoffs"]

# Pause between stats.nba.com calls (seconds). Raise it if you get timeouts or blocks.
NBA_SLEEP = 0.8

# Sorare NBA scoring matrix (confirmed by you).
SCORING = {
    "PTS": 1.0,
    "REB": 1.2,
    "AST": 1.5,
    "STL": 3.0,
    "BLK": 3.0,   # confirmed from Sorare's own score breakdown (Dec 2026)
    "TOV": -2.0,
    "FG3M": 1.0,  # bonus per made three, on top of the 3 points
}
DOUBLE_DOUBLE_BONUS = 1.0
TRIPLE_DOUBLE_BONUS = 1.0  # added on top of the double-double bonus
DD_CATEGORIES = ["PTS", "REB", "AST", "STL", "BLK"]

# Official NBA injury report snapshots to keep, in US Eastern time.
# Pick times just before Arcade lineups lock. 5 PM ET is before almost every tip-off.
INJURY_SNAPSHOTS_ET = ["01:00PM", "05:00PM"]
# The official PDFs exist from the 2021-22 season on.
INJURY_FIRST_SEASON = "2022-23"

# Sorare GraphQL
SORARE_URL = "https://api.sorare.com/graphql"
SORARE_KEY_ENV = "SORARE_API_KEY"  # set this environment variable; never hard-code the key
