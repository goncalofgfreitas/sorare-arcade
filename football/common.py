"""Shared bits for the Sorare football pipeline (runs on GitHub; data lives on the football-data branch)."""
import json
import logging
import os
import time
from pathlib import Path

import requests

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("sorare_football")

ROOT = Path(__file__).resolve().parent
# On GitHub the workflow checks the football-data branch out here
WORK = Path(os.environ.get("SFB_WORK", ROOT / "work"))
RAW = WORK / "raw"
DAYS = RAW / "days"
MODELS = WORK / "models"
for p in (RAW, DAYS, MODELS):
    p.mkdir(parents=True, exist_ok=True)

SORARE_URL = "https://api.sorare.com/graphql"
FIRST_DAY = "2023-07-01"   # three full seasons plus this one
# The four leagues the model learns from (Sorare's competition slugs; names matched too, in case a slug differs)
LEAGUES = {
    "premier-league-gb-eng": "Premier League",
    "laliga-es": "LaLiga",
    "bundesliga-de": "Bundesliga",
    "ligue-1-fr": "Ligue 1",
}
LEAGUE_NAMES = ("premier league", "laliga", "la liga", "bundesliga", "ligue 1")


def is_top4(slug, name=""):
    """the four leagues, by Sorare's slugs (seen in the first run: bundesliga-de, laliga-es, ligue-1-fr, premier-league-gb-eng)"""
    return (slug or "").lower() in LEAGUES


class Sorare:
    """Sorare GraphQL with the API key from the SORARE_API_KEY secret; waits out rate limits."""

    def __init__(self):
        key = os.environ.get("SORARE_API_KEY")
        if not key:
            raise SystemExit("No SORARE_API_KEY in the environment")
        self.s = requests.Session()
        self.s.headers.update({"APIKEY": key, "Content-Type": "application/json"})
        self.calls = 0

    def q(self, query, variables=None, tries=5):
        for attempt in range(1, tries + 1):
            self.calls += 1
            try:
                r = self.s.post(SORARE_URL, json={"query": query, "variables": variables or {}}, timeout=90)
            except requests.RequestException as e:
                log.warning("network error %s (attempt %d)", e, attempt)
                time.sleep(5 * attempt)
                continue
            if r.status_code == 429:
                wait = min(120, int(r.headers.get("Retry-After", 30) or 30))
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
            last = f"HTTP {r.status_code}: {(r.text or '')[:200]}"
            log.warning("%s (attempt %d)", last, attempt)
            if r.status_code in (400, 401, 403, 422):
                raise RuntimeError("Sorare refused: " + last)
            time.sleep(5 * attempt)
        raise RuntimeError("Sorare query kept failing")


def _clean(x):
    """valid JSON only: NaN / infinity become null (the phone's reader refuses them)"""
    if isinstance(x, float):
        return None if x != x or x in (float("inf"), float("-inf")) else x
    if isinstance(x, dict):
        return {k: _clean(v) for k, v in x.items()}
    if isinstance(x, (list, tuple)):
        return [_clean(v) for v in x]
    return x


def write_json(path, obj):
    Path(path).write_text(json.dumps(_clean(obj), ensure_ascii=False, separators=(",", ":"), default=str, allow_nan=False), encoding="utf-8")


def report(key, value):
    """A small report file on the data branch, so each run says what it found (slugs, counts, errors)."""
    p = WORK / "report.json"
    try:
        d = json.loads(p.read_text(encoding="utf-8")) if p.exists() else {}
    except Exception:  # noqa: BLE001
        d = {}
    d[key] = value
    p.write_text(json.dumps(d, ensure_ascii=False, indent=1, default=str), encoding="utf-8")
