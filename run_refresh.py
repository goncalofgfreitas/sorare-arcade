"""Daily refresh (run by refresh_daily.bat each morning, after the night's games):
new games and box scores, injury reports, Sorare scores, your cards, features, models,
and tonight's starting table for the daily tool. Recalibrates the chances on Mondays."""
import datetime
import os
import subprocess
import sys
from pathlib import Path

LOGS = Path("logs")
LOGS.mkdir(exist_ok=True)


def run(script, *args, tail=6):
    log = LOGS / f"{Path(script).stem}{'_' + '_'.join(args) if args else ''}.log"
    start = datetime.datetime.now()
    with open(log, "w", encoding="utf-8") as f:
        f.write(f"# {script} {' '.join(args)}  started {start:%Y-%m-%d %H:%M:%S}\n")
        f.flush()
        p = subprocess.run([sys.executable, "-u", script, *args], stdout=f, stderr=subprocess.STDOUT,
                           env={**os.environ, "PYTHONIOENCODING": "utf-8"})
        f.write(f"\n# exit code {p.returncode}, took {datetime.datetime.now() - start}\n")
    print(f"--- {script} {' '.join(args)}")
    print("\n".join(log.read_text(encoding="utf-8").splitlines()[-tail:]), flush=True)


run("step1_nba_gamelogs.py")
run("step2_nba_boxscores.py", "2026-27")
run("step3_nba_schedule.py")
run("step4_injury_reports.py")
run("step6_build_dataset.py")
run("step7_sorare_scores.py")
run("step8_my_cards.py")
run("step9_player_map.py")
run("step10_features.py")
run("step11_minutes_model.py", tail=12)
run("step12_score_model.py", tail=12)
run("step12b_starter_models.py")
run("step13_tonight.py")
if datetime.date.today().weekday() == 0 or not Path("models/calibration.json").exists():
    run("step14_backtest.py", tail=12)
print("refresh finished", datetime.datetime.now())
