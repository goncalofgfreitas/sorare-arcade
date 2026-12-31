"""Morning refresh on GitHub (what run_refresh.py does on the PC, with the NBA downloads
from the live-data feed). Stops at the first failing step, so a broken download never
retrains the models on bad data."""
import datetime
import os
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
    ["step13_tonight.py"],
]
# tomorrow's slate for the Arcade's "today + tomorrow" view; a failure here doesn't stop the refresh
OPTIONAL = [["step13_tonight.py", (today + datetime.timedelta(days=1)).isoformat(), "--out=tomorrow_base.parquet"]]
# The chance correction (step 14, made-up galleries, about 4 minutes): every Monday, when asked
# (CALIBRATE=1, the "calibrate" box on a manual run), or if there is none yet.
work = Path(os.environ.get("SNBA_WORK", Path(__file__).resolve().parent))
if today.weekday() == 0 or os.environ.get("CALIBRATE") == "1" or not (work / "models" / "calibration.json").exists():
    STEPS.append(["step14_backtest.py"])
    OPTIONAL.append(["step15_team_calibration.py"])   # Team mode correction, about 1 minute
elif "team_calibration" not in (work / "models" / "calibration.json").read_text():
    OPTIONAL.append(["step15_team_calibration.py"])

here = Path(__file__).resolve().parent
for step in STEPS:
    print(f"::group::{' '.join(step)}", flush=True)
    r = subprocess.run([sys.executable, "-u", str(here / step[0]), *step[1:]])
    print("::endgroup::", flush=True)
    if r.returncode != 0:
        sys.exit(f"{step[0]} failed (exit {r.returncode})")
for step in OPTIONAL:
    print(f"::group::{' '.join(step)}", flush=True)
    r = subprocess.run([sys.executable, "-u", str(here / step[0]), *step[1:]])
    print("::endgroup::", flush=True)
    if r.returncode != 0:
        print(f"::warning::{step[0]} (optional) failed (exit {r.returncode})")
print("refresh finished", datetime.datetime.now())
