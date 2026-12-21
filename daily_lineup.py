"""Daily tool: tonight's best Arcade lineup from your cards, its chance of clearing each step,
and whether tonight is good enough to play. Runs in a few seconds and can be run as often as
you like (each run fetches the latest injury report and Sorare projections).

It does NOT update the history or the models: the scheduled refresh (refresh_daily.bat)
does that once a day and prepares tonight_base.parquet.

Usage:
  python daily_lineup.py            all steps, today's games (US date)
  python daily_lineup.py --step 5   just step 5 (260 points)
  python daily_lineup.py --date 2026-12-22
"""
import argparse
import json
import sys
import re
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import lightgbm as lgb
import numpy as np
import pandas as pd
import requests

from config import MODELS, PROCESSED, RAW, SORARE_URL
from lineup import ARCADE_TARGETS, QCOLS, best_lineup, blend_with_sorare, corrected_chance
from step5_sorare_schema import get_key
from step7_sorare_scores import GAME_SCORES_QUERY

INJURY_JSON = "https://raw.githubusercontent.com/goncalofgfreitas/nba-injuries/main/injuries.json"
USABLE = {"None", "Available", "Probable"}  # same rule as your phone script
STATUS = {"OUT": "Out", "DOUBTFUL": "Doubtful", "QUESTIONABLE": "Questionable",
          "PROBABLE": "Probable", "AVAILABLE": "Available"}
RANK = {"Available": 0, "Probable": 1, "Questionable": 2, "Doubtful": 3, "Out": 4}


def norm(x):
    x = unicodedata.normalize("NFKD", str(x)).encode("ascii", "ignore").decode().lower()
    x = re.sub(r"[.'’`]", "", x)
    x = re.sub(r"\b(jr|sr|ii|iii|iv|v)\b", "", x)
    return " ".join(re.sub(r"[^a-z ]", " ", x).split())


def injuries(date):
    """{normalised name: status} from your GitHub job (updated every 15 min), else the local table."""
    try:
        d = requests.get(f"{INJURY_JSON}?t={int(time.time())}", timeout=8).json()
        if d.get("ok") and d.get("date_et") == str(date.date()):
            return {norm(k): STATUS.get(str(v).upper(), str(v)) for k, v in d["players"].items()}, \
                   f"NBA report via GitHub ({d.get('generated_at_utc', '?')} UTC)"
    except Exception:  # noqa: BLE001
        pass
    local = pd.read_parquet(RAW / "injuries.parquet")
    local = local[local["report_date"] == str(date.date())]
    if local.empty:
        return {}, "NO injury report found for today: every player treated as available"
    local = local.sort_values("snapshot").drop_duplicates("player_name", keep="last")
    return {norm(n): s for n, s in zip(local["player_name"], local["status"])}, "local injury table (may be old)"


def sorare_projections(date):
    """{player_slug: projected score} for tonight's games, from Sorare."""
    key = get_key()
    if not key:
        return {}
    s = requests.Session()
    s.headers.update({"APIKEY": key, "Content-Type": "application/json"})
    start = datetime(date.year, date.month, date.day, 12, tzinfo=ZoneInfo("UTC"))
    q = """query G($from: ISO8601DateTime!, $to: ISO8601DateTime!) {
      competitionGames(sport: NBA, fromDate: $from, toDate: $to) { games { id } } }"""
    try:
        r = s.post(SORARE_URL, timeout=15, json={"query": q, "variables": {
            "from": start.isoformat(), "to": (start + timedelta(days=1)).isoformat()}}).json()
        ids = [g["id"] for cg in r["data"]["competitionGames"] for g in cg["games"]]
    except Exception:  # noqa: BLE001
        return {}

    def one(gid):
        try:
            g = s.post(SORARE_URL, timeout=20, json={"query": GAME_SCORES_QUERY,
                                                     "variables": {"id0": gid}}).json()["data"]["g0"]
            return {x["basketballPlayer"]["slug"]: x.get("projectedScore")
                    for x in g.get("playerGameScores") or [] if x and x.get("basketballPlayer")}
        except Exception:  # noqa: BLE001
            return {}

    out = {}
    with ThreadPoolExecutor(8) as ex:
        for part in ex.map(one, ids):
            out.update(part)
    return {k: v for k, v in out.items() if v}


BOARD_QUERY = """
query { currentUser { setBoard(mode: CAREER, sport: NBA) {
  title endDate
  myCurrentStep { level target state ... on CareerStep { remainingLineupsCount maxLineupsCount pendingLineupsCount } }
} } }"""


def my_board():
    """Your Arcade board: current step, target and lives left (needs the sorare_login token)."""
    try:
        import keyring
        from sorare_login import SERVICE
        jwt = json.loads(keyring.get_password(SERVICE, "jwt"))
        headers = {"Content-Type": "application/json", "APIKEY": get_key() or "",
                   "Authorization": f"Bearer {jwt['token']}", "JWT-AUD": jwt["aud"]}
        b = requests.post(SORARE_URL, headers=headers, timeout=10,
                          json={"query": BOARD_QUERY}).json()["data"]["currentUser"]["setBoard"]
        return b if b and b.get("myCurrentStep") else None
    except Exception:  # noqa: BLE001  (expired token, no board, network)
        return None


def predict(df):
    meta_m = json.loads((MODELS / "minutes_meta.json").read_text())["features"]
    meta_s = json.loads((MODELS / "score_meta.json").read_text())
    plays = lgb.Booster(model_file=str(MODELS / "minutes_plays.txt"))
    mins = lgb.Booster(model_file=str(MODELS / "minutes_if_plays.txt"))
    df["P_PLAYS"] = plays.predict(df[meta_m])
    df["EXP_MIN_IF_PLAYS"] = mins.predict(df[meta_m])
    df["EXP_MIN"] = df["P_PLAYS"] * df["EXP_MIN_IF_PLAYS"]
    feats = meta_s["features"]
    df["PRED"] = lgb.Booster(model_file=str(MODELS / "score_mean.txt")).predict(df[feats])
    for q in meta_s["quantiles"]:
        df[f"Q{int(q * 100)}"] = lgb.Booster(model_file=str(MODELS / f"score_q{int(q * 100)}.txt")).predict(df[feats])
    df[QCOLS] = np.sort(df[QCOLS].values, axis=1)
    return df


def predict_roles(df):
    """'If he starts' (S_*) and 'if he comes off the bench' (B_*) ranges from the starter-aware
    models, shifted by the same Sorare-projection correction as the usual range."""
    meta_file = MODELS / "starter_meta.json"
    if not meta_file.exists():
        return df
    meta = json.loads(meta_file.read_text())
    plays = lgb.Booster(model_file=str(MODELS / "minutes_s_plays.txt"))
    mins = lgb.Booster(model_file=str(MODELS / "minutes_s_if_plays.txt"))
    mean = lgb.Booster(model_file=str(MODELS / "score_s_mean.txt"))
    qm = {q: lgb.Booster(model_file=str(MODELS / f"score_s_q{int(q * 100)}.txt")) for q in meta["quantiles"]}
    shift = df["PRED"] - df["PRED_MODEL"]  # what blending with Sorare's projection did to the usual range
    for flag, tag in ((1, "S"), (0, "B")):
        x = df.copy()
        x["STARTER"] = flag
        x["P_PLAYS"] = plays.predict(x[meta["min_features"]])
        x["EXP_MIN_IF_PLAYS"] = mins.predict(x[meta["min_features"]])
        x["EXP_MIN"] = x["P_PLAYS"] * x["EXP_MIN_IF_PLAYS"]
        feats = meta["score_features"]
        df[f"{tag}_MEAN"] = mean.predict(x[feats]) + shift
        q = np.sort(np.column_stack([qm[a].predict(x[feats]) for a in meta["quantiles"]]), axis=1)
        for i, c in enumerate(QCOLS):
            df[f"{tag}_{c}"] = q[:, i] + shift
    return df


def tonight_ranges(date):
    """Every player playing on `date` with tonight's score range (edition bonus not applied),
    from the latest injury report and Sorare projections. Also used by the GitHub job."""
    df = pd.read_parquet(PROCESSED / "tonight_base.parquet")
    if df.empty or pd.Timestamp(df["GAME_DATE"].iloc[0]) != date:
        raise SystemExit(f"tonight_base.parquet is not for {date.date()}: run the daily refresh first.")
    with ThreadPoolExecutor(2) as ex:
        f_inj = ex.submit(injuries, date)
        f_proj = ex.submit(sorare_projections, date)
        (inj, inj_note), proj = f_inj.result(), f_proj.result()

    df["INJ_STATUS"] = df["NAME"].map(norm).map(inj).fillna("None")
    df["INJ_RANK"] = df["INJ_STATUS"].map(RANK).fillna(-1)
    out = df[df["INJ_RANK"] >= 3]
    vac = out.groupby("TEAM").agg(VACATED_MIN=("USUAL_MIN", "sum"), N_OUT=("PLAYER_ID", "size"))
    df["VACATED_MIN"] = df["TEAM"].map(vac["VACATED_MIN"]).fillna(0)
    df["N_OUT"] = df["TEAM"].map(vac["N_OUT"]).fillna(0)
    own = df["INJ_RANK"] >= 3
    df.loc[own, "VACATED_MIN"] = (df.loc[own, "VACATED_MIN"] - df.loc[own, "MIN_L10"].fillna(0)).clip(lower=0)

    mp = pd.read_parquet(PROCESSED / "player_map.parquet")[["player_slug", "PLAYER_ID"]]
    df = df.merge(mp, on="PLAYER_ID", how="left")
    df["SORARE_PROJ"] = df["player_slug"].map(proj)
    df = predict(df)
    df["PRED_MODEL"] = df["PRED"]
    df = blend_with_sorare(df)
    return predict_roles(df), inj_note, proj


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")  # names like Dončić on Windows consoles
    ap = argparse.ArgumentParser()
    ap.add_argument("--step", type=int, choices=range(1, 7))
    ap.add_argument("--date")
    args = ap.parse_args()
    t0 = time.time()
    date = pd.Timestamp(args.date or datetime.now(ZoneInfo("America/New_York")).date())

    with ThreadPoolExecutor(1) as ex:
        f_board = ex.submit(my_board) if not args.step else None
        df, inj_note, proj = tonight_ranges(date)
        board = f_board.result() if f_board else None

    cards = pd.read_parquet(RAW / "my_cards.parquet").dropna(subset=["bonus"])
    cards = cards.sort_values("bonus", ascending=False).drop_duplicates("player_slug")
    pool = df.merge(cards[["player_slug", "arcade_stars", "bonus", "edition"]].rename(
        columns={"arcade_stars": "stars"}), on="player_slug")
    pool = pool[pool["INJ_STATUS"].isin(USABLE)].drop_duplicates("PLAYER_ID")

    cal = json.loads((MODELS / "calibration.json").read_text())
    if args.step:
        steps, board_note = [args.step], f"step {args.step} (chosen with --step)"
    elif board:
        st = board["myCurrentStep"]
        # Sorare counts steps from 0; go by the target to be safe
        step = ARCADE_TARGETS.index(st["target"]) + 1 if st["target"] in ARCADE_TARGETS else st["level"] + 1
        if st["target"] not in ARCADE_TARGETS:
            ARCADE_TARGETS[step - 1] = st["target"]  # Sorare changed the targets: use theirs
        steps = [step]
        lives = st.get("remainingLineupsCount")
        board_note = (f"{board.get('title', 'Arcade')}: step {step} ({st['target']} pts), "
                      f"{lives if lives is not None else '?'} of {st.get('maxLineupsCount', 4)} lives left, state {st['state']}")
        if st["state"] in ("LINEUP_SET", "LIVE"):
            board_note += "  (a lineup is already in for this step)"
    else:
        steps, board_note = range(1, 7), "couldn't read your board (run sorare_login.py?), showing all steps"
    print(f"\n{date.date()} | {df['GAME_ID'].nunique()} games | {len(pool)} of your players available")
    print(f"Board: {board_note}")
    print(f"Injuries: {inj_note} | Sorare projections: {len(proj)} players\n")
    summary = []
    for step in steps:
        target = ARCADE_TARGETS[step - 1]
        res = best_lineup(pool, target, n_sims=20000)
        if not res:
            print(f"Step {step}: no valid lineup")
            continue
        team, p_raw, mean_total = res
        p = corrected_chance(p_raw, target, cal["calibration"])
        thr = cal["thresholds"].get(str(target), 0.5)
        verdict = "PLAY" if p >= thr else "WAIT"
        summary.append((step, target, p, thr, verdict))
        print(f"STEP {step} ({target} pts): chance {p:.0%}  | threshold {thr:.0%} -> {verdict}")
        for _, r in team.sort_values("PRED", ascending=False).iterrows():
            print(f"   {r['NAME']:<24} {r['TEAM']} v {r['OPP']}  {r['stars']:.1f}*  {r['edition']:<10}"
                  f" range {r['Q10'] * r['bonus']:.0f}-{r['Q90'] * r['bonus']:.0f}  middle {r['Q50'] * r['bonus']:.0f}"
                  + (f"  [{r['INJ_STATUS']}]" if r["INJ_STATUS"] != "None" else ""))
        print(f"   stars {team['stars'].sum():.1f}/16 | expected total {mean_total:.0f}\n")
    print(f"done in {time.time() - t0:.1f}s")


if __name__ == "__main__":
    main()
