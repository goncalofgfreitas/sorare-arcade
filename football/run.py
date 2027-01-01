"""One football refresh: history (once a day, or while the backfill isn't complete), upcoming games
(every run), the model (retrained once a day, or when asked) and football.json. A failing step is
reported and the next steps still run with what is there."""
import json
import os
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

here = Path(__file__).resolve().parent
work = Path(os.environ.get("SFB_WORK", here / "work"))
today = datetime.now(timezone.utc).date().isoformat()
rep = {}
try:
    rep = json.loads((work / "report.json").read_text(encoding="utf-8"))
except Exception:  # noqa: BLE001
    pass
hist = rep.get("history") or {}
backfilling = hist.get("days_missing", 1) > 0
history_due = backfilling or (hist.get("when", "")[:10] != today)
model_file = work / "models" / "model.txt"
train_due = os.environ.get("RETRAIN") == "1" or not (work / "models" / "trained.txt").exists() \
    or (work / "models" / "trained.txt").read_text().strip() != today

steps = []
if history_due:
    steps.append(["fetch_history.py", "45" if backfilling else "15"])
steps.append(["fetch_upcoming.py"])
steps.append(["model.py", "train?"])
steps.append(["model.py", "predict"])

failed = []
for st in steps:
    if st[1:] == ["train?"]:
        # retrain once a day when the backfill is done, or whenever there's no model yet
        hist = (json.loads((work / "report.json").read_text(encoding="utf-8")) if (work / "report.json").exists() else {}).get("history") or {}
        done = hist.get("days_missing", 1) == 0
        if not (work / "raw" / "scores.parquet").exists() or not (train_due and (done or not model_file.exists())):
            continue
        st[1] = "train"
    print(f"::group::{' '.join(st)}", flush=True)
    r = subprocess.run([sys.executable, "-u", str(here / st[0]), *st[1:]], cwd=here)
    print("::endgroup::", flush=True)
    if r.returncode != 0:
        failed.append(st[0] + " " + " ".join(st[1:]))
        print(f"::warning::{' '.join(st)} failed (exit {r.returncode})")
rep = json.loads((work / "report.json").read_text(encoding="utf-8")) if (work / "report.json").exists() else {}
rep["last_run"] = {"when": datetime.now(timezone.utc).isoformat(), "steps": [" ".join(s) for s in steps], "failed": failed}
(work / "report.json").write_text(json.dumps(rep, ensure_ascii=False, indent=1, default=str), encoding="utf-8")
