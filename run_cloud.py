"""Morning refresh on GitHub (what run_refresh.py does on the PC, with the NBA downloads
from the live-data feed). Stops at the first failing step, so a broken download never
retrains the models on bad data."""
import datetime
import subprocess
import sys
from pathlib import Path

today = datetime.date.today()
week_ago = (today - datetime.timedelta(days=7)).isoformat()
STEPS = [
    ["cloud_nba.py"],
    ["step4_injury_reports.py", week_ago],
    ["step6_build_dataset.py"],
    ["step7_sorare_scores.py", week_ago],
    ["step9_player_map.py"],
    ["step10_features.py"],
    ["step11_minutes_model.py"],
    ["step12_score_model.py"],
    ["step12b_starter_models.py"],
    ["step13_tonight.py"],
]
# The chance correction (step 14) needs your cards, which never go to GitHub: it is run on
# the PC and models/calibration.json is uploaded from there.

here = Path(__file__).resolve().parent
for step in STEPS:
    print(f"::group::{' '.join(step)}", flush=True)
    r = subprocess.run([sys.executable, "-u", str(here / step[0]), *step[1:]])
    print("::endgroup::", flush=True)
    if r.returncode != 0:
        sys.exit(f"{step[0]} failed (exit {r.returncode})")
print("refresh finished", datetime.datetime.now())
