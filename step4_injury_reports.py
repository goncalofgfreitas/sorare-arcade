"""Step 4: official NBA injury reports (PDF), parsed into a table.

The NBA publishes reports through the day at
  https://ak-static.cms.nba.com/referee/injury/Injury-Report_<YYYY-MM-DD>_<time>.pdf
Newer reports use times like 05_00PM, older ones 05PM; this script tries both and,
if a snapshot is missing, falls back to the previous hours.

For each game day it keeps the snapshots in config.INJURY_SNAPSHOTS_ET, so the model only
sees what was known before lineups locked. PDFs are cached, so reruns are fast.

Output: data/raw/injury_pdfs/*.pdf
        data/raw/injuries.parquet  (one row per player per snapshot)
"""
import re
import sys
import time
from datetime import date, datetime, timedelta

import pandas as pd
import pdfplumber
import requests

from common import log
from config import CURRENT_SEASON, INJURY_FIRST_SEASON, INJURY_SNAPSHOTS_ET, RAW, SEASONS

BASE = "https://ak-static.cms.nba.com/referee/injury/Injury-Report_{}.pdf"
PDF_DIR = RAW / "injury_pdfs"
PDF_DIR.mkdir(parents=True, exist_ok=True)
HEADERS = {"User-Agent": "Mozilla/5.0"}
COLUMNS = ["game_date", "game_time", "matchup", "team", "player", "status", "reason"]
HEADER_STARTS = ["Game", "Game", "Matchup", "Team", "Player", "Current", "Reason"]


# ---------- which days and file names ----------

def game_dates():
    dates = set()
    seasons = SEASONS[SEASONS.index(INJURY_FIRST_SEASON):]
    for s in seasons:
        for f in RAW.glob(f"gamelog_T_{s}_*.parquet"):
            dates |= set(pd.to_datetime(pd.read_parquet(f)["GAME_DATE"]).dt.date)
    sched = RAW / f"schedule_{CURRENT_SEASON}.parquet"
    if sched.exists():
        sd = pd.read_parquet(sched)
        cols = [c for c in sd.columns if c.lower() in ("gamedate", "gamedateest")]
        if cols:
            dates |= set(pd.to_datetime(sd[cols[0]], errors="coerce").dropna().dt.date)
    today = date.today()
    return sorted(d for d in dates if d <= today)


def name_variants(d, hhmm):
    """'05:00PM' -> ['2025-01-15_05_00PM', '2025-01-15_05PM']"""
    h, rest = hhmm.split(":")
    m, ap = rest[:2], rest[2:]
    out = [f"{d}_{h}_{m}{ap}"]
    if m == "00":
        out.append(f"{d}_{h}{ap}")
    return out


def earlier(hhmm, hours):
    t = datetime.strptime(hhmm, "%I:%M%p") - timedelta(hours=hours)
    return t.strftime("%I:%M%p")


def download(d, snap):
    """Return (path, actual_time) for the snapshot, falling back up to 3 hours earlier."""
    for back in range(0, 4):
        t = earlier(snap, back)
        for name in name_variants(d, t):
            path = PDF_DIR / f"{name}.pdf"
            if path.exists():
                return path, t
            r = requests.get(BASE.format(name), headers=HEADERS, timeout=30)
            time.sleep(0.3)
            if r.status_code == 200 and r.content[:4] == b"%PDF":
                path.write_bytes(r.content)
                return path, t
    return None, None


# ---------- parsing ----------

def _columns_from_header(words):
    """Find the header line and return the x where each column starts."""
    lines = {}
    for w in words:
        lines.setdefault(round(w["top"]), []).append(w)
    for top in sorted(lines):
        texts = [w["text"] for w in sorted(lines[top], key=lambda w: w["x0"])]
        if "Matchup" in texts and "Reason" in texts:
            starts, i = [], 0
            for w in sorted(lines[top], key=lambda w: w["x0"]):
                if i < len(HEADER_STARTS) and w["text"] == HEADER_STARTS[i]:
                    starts.append(w["x0"] - 2)
                    i += 1
            if len(starts) == len(HEADER_STARTS):
                return starts, top
    return None, None


def parse_pdf(path):
    rows, starts = [], None
    with pdfplumber.open(path) as pdf:
        for page in pdf.pages:
            # tight x_tolerance: newer reports set words very close together ("GameDate")
            words = page.extract_words(x_tolerance=1.5, keep_blank_chars=False, use_text_flow=False)
            s, header_top = _columns_from_header(words)
            if s:
                starts = s
            if not starts:
                continue
            lines = {}
            for w in words:
                if header_top is not None and w["top"] <= header_top + 2:
                    continue
                lines.setdefault(round(w["top"]), []).append(w)
            page_rows, orphans = [], []  # orphans: reason text wrapped above or below its row
            for top in sorted(lines):
                text = " ".join(w["text"] for w in lines[top])
                if "Injury Report:" in text or text.startswith("Page "):
                    continue  # page title and footer lines, which carry no row data
                cells = [""] * len(COLUMNS)
                for w in sorted(lines[top], key=lambda w: w["x0"]):
                    col = max(i for i, x in enumerate(starts) if w["x0"] >= x) if w["x0"] >= starts[0] else 0
                    cells[col] = (cells[col] + " " + w["text"]).strip()
                if cells[COLUMNS.index("status")] or cells[COLUMNS.index("player")]:
                    page_rows.append([top, cells])
                elif cells[-1] and not any(cells[:-1]):
                    orphans.append((top, cells[-1]))
                elif any(cells[:4]) and not cells[4]:
                    page_rows.append([top, cells])  # e.g. "NOT YET SUBMITTED" keeps game/team context
            for top, text in orphans:
                if not page_rows:
                    continue
                row = min(page_rows, key=lambda r: abs(r[0] - top))
                if top < row[0]:
                    row[1][-1] = (text + " " + row[1][-1]).strip()
                else:
                    row[1][-1] = (row[1][-1] + " " + text).strip()
            rows += [c for _, c in page_rows]
    df = pd.DataFrame(rows, columns=COLUMNS).replace("", pd.NA)
    df[["game_date", "game_time", "matchup", "team"]] = df[["game_date", "game_time", "matchup", "team"]].ffill()
    df = df.dropna(subset=["player"])
    df = df[~df["player"].str.contains("Page|Injury Report", na=False)]
    # drop page-header lines that slipped through (e.g. a status of "05:30 PM")
    df = df[df["status"].isin(["Out", "Questionable", "Doubtful", "Probable", "Available"])]
    df["player_name"] = df["player"].map(flip_name)
    return df


def flip_name(s):
    """'James, LeBron' -> 'LeBron James'; 'Porter Jr., Michael' -> 'Michael Porter Jr.'"""
    if isinstance(s, str) and "," in s:
        last, first = s.split(",", 1)
        return f"{first.strip()} {last.strip()}"
    return s


FILE_RE = re.compile(r"(\d{4}-\d{2}-\d{2})_(\d{2})(?:_(\d{2}))?(AM|PM)")


def reparse_cached():
    """Rebuild injuries.parquet from the PDFs already downloaded, without downloading."""
    snaps = [(datetime.strptime(s, "%I:%M%p"), s) for s in INJURY_SNAPSHOTS_ET]
    frames = []
    files = sorted(PDF_DIR.glob("*.pdf"))
    for i, f in enumerate(files, 1):
        m = FILE_RE.match(f.stem)
        if not m:
            continue
        d, h, mi, ap = m.groups()
        t = datetime.strptime(f"{h}:{mi or '00'}{ap}", "%I:%M%p")
        later = [(st, s) for st, s in snaps if st >= t and (st - t) <= timedelta(hours=3)]
        if not later:
            continue
        try:
            df = parse_pdf(f)
        except Exception as e:  # noqa: BLE001
            log.error("could not parse %s: %s", f.name, e)
            continue
        df["report_date"] = d
        df["snapshot"] = min(later)[1]
        df["report_time_et"] = t.strftime("%I:%M%p")
        frames.append(df)
        if i % 200 == 0:
            log.info("parsed %d/%d PDFs", i, len(files))
    out = pd.concat(frames, ignore_index=True)
    out.to_parquet(RAW / "injuries.parquet", index=False)
    log.info("saved injuries.parquet (%d rows, %d days)", len(out), out["report_date"].nunique())


def main():
    if "--reparse" in sys.argv:
        return reparse_cached()
    dates = game_dates()
    if len(sys.argv) > 1 and not sys.argv[1].startswith("--"):  # optional: only dates from this one on, e.g. 2026-10-20
        dates = [d for d in dates if d >= date.fromisoformat(sys.argv[1])]
    log.info("%d game days to cover", len(dates))
    out_file = RAW / "injuries.parquet"
    frames = [pd.read_parquet(out_file)] if out_file.exists() else []
    done = set()
    if frames:
        done = set(zip(frames[0]["report_date"].astype(str), frames[0]["snapshot"]))
    for i, d in enumerate(dates, 1):
        for snap in INJURY_SNAPSHOTS_ET:
            if (str(d), snap) in done:
                continue
            path, actual = download(d, snap)
            if not path:
                log.warning("no report for %s %s", d, snap)
                continue
            try:
                df = parse_pdf(path)
            except Exception as e:  # noqa: BLE001
                log.error("could not parse %s: %s", path.name, e)
                continue
            df["report_date"] = str(d)
            df["snapshot"] = snap
            df["report_time_et"] = actual
            frames.append(df)
        if i % 25 == 0 and frames:
            pd.concat(frames, ignore_index=True).to_parquet(out_file, index=False)
            log.info("%d/%d days", i, len(dates))
    if frames:
        pd.concat(frames, ignore_index=True).to_parquet(out_file, index=False)
        log.info("saved %s", out_file.name)


if __name__ == "__main__":
    main()
