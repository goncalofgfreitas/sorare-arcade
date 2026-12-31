"""Step 15: correct the Team mode (Sorare "squad") chance, the way step 14 corrects the Arcade's.

The phone's Team chance is the share of simulated nights on which the squad's best 3 lineups
add up to the step target. Like the Arcade chance, it comes from the score model's ranges, so it
runs high. Here past nights are replayed with made-up squads: 3 to 10 members, each with a
made-up gallery (no real cards), each sending the 5 cards with the highest projection within
16 stars (what most squad members do). For each squad-night the simulated chance for every Team
target is recorded with whether the real top 3 reached it, and a logistic correction on the
simulated chance and the target is fitted (same form as the Arcade's).

Runs with step 14 (Mondays, or when asked); adds "team_calibration" to models/calibration.json.
Output: models/calibration.json (updated), data/processed/team_backtest.parquet
"""
import json

import numpy as np
import pandas as pd
from sklearn.linear_model import LogisticRegression

from common import log
from config import MODELS, PROCESSED, RAW
from lineup import blend_with_sorare, max_projection_lineup, simulate

TEAM_TARGETS = [450, 580, 650, 730, 800]
SQUADS_PER_NIGHT = 4
MEMBERS = range(3, 11)            # squad lineups in, drawn per squad-night
N_SIMS = 4000
EDITIONS = [1.0, 1.05, 1.10, 1.15, 1.20, 1.30]
EDITION_P = [0.45, 0.35, 0.12, 0.05, 0.02, 0.01]


def galleries(n):
    """n made-up galleries: each player with Arcade stars owned with some chance, random editions."""
    sp = pd.read_parquet(RAW / "sorare_players.parquet")[["slug", "arcadeStars"]].dropna()
    mp = pd.read_parquet(PROCESSED / "player_map.parquet")[["player_slug", "PLAYER_ID"]]
    base = sp.rename(columns={"slug": "player_slug", "arcadeStars": "stars"}).merge(mp, on="player_slug")
    out = []
    for i in range(n):
        rng = np.random.default_rng(5000 + i)
        g = base[rng.random(len(base)) < rng.uniform(0.4, 0.9)].copy()
        g["bonus"] = rng.choice(EDITIONS, size=len(g), p=EDITION_P)
        out.append(g.drop_duplicates("PLAYER_ID")[["PLAYER_ID", "stars", "bonus"]])
    return out


def main():
    p = pd.read_parquet(PROCESSED / "predictions.parquet")
    p = blend_with_sorare(p[p["SEASON"] >= p["SEASON"].max() - 1])
    p = p[p["INJ_STATUS"].isin(["None", "Available", "Probable"])]
    p["RANK_COL"] = p["SORARE_PROJ"].fillna(p["PRED"])   # what a member would sort by
    gals = galleries(40)
    rng = np.random.default_rng(7)
    rows = []
    nights = [(d, n) for d, n in p.groupby("GAME_DATE") if n["GAME_ID"].nunique() >= 4]
    for k, (d, night) in enumerate(nights):
        for s in range(SQUADS_PER_NIGHT):
            members = rng.choice(len(gals), size=rng.choice(list(MEMBERS)), replace=False)
            lineups = []
            for m in members:
                pool = night.merge(gals[m], on="PLAYER_ID")
                lu = max_projection_lineup(pool, "RANK_COL")
                if lu is not None:
                    lineups.append(lu)
            if len(lineups) < 3:
                continue
            # one draw per player per simulated night, shared by every lineup holding him (as on the phone)
            union = night.drop_duplicates("PLAYER_ID").assign(bonus=1.0).reset_index(drop=True)
            col = {pid: i for i, pid in enumerate(union["PLAYER_ID"])}
            sims = simulate(union, N_SIMS, seed=k * 10 + s)
            tots = np.column_stack([(sims[:, [col[x] for x in lu["PLAYER_ID"]]] * lu["bonus"].values).sum(axis=1) for lu in lineups])
            top3 = -np.sort(-tots, axis=1)[:, :3].sum(axis=1)
            real = sorted(((lu["SORARE"].fillna(0) * lu["bonus"]).sum() for lu in lineups), reverse=True)
            real3 = float(sum(real[:3]))
            r = {"date": d, "squad": s, "lineups": len(lineups), "real_top3": real3, "sim_mean_top3": float(top3.mean())}
            for t in TEAM_TARGETS:
                r[f"p_{t}"] = float((top3 >= t).mean())
            rows.append(r)
        if k % 50 == 0:
            log.info("night %d of %d", k, len(nights))
    bt = pd.DataFrame(rows)
    bt.to_parquet(PROCESSED / "team_backtest.parquet", index=False)

    long = pd.concat([pd.DataFrame({"p": bt[f"p_{t}"], "target": t, "hit": (bt["real_top3"] >= t).astype(int)})
                      for t in TEAM_TARGETS])
    pc = np.clip(long["p"], 1e-3, 1 - 1e-3)
    X = np.column_stack([np.log(pc / (1 - pc)), long["target"] / 100])
    lr = LogisticRegression(C=10).fit(X, long["hit"])
    cal = {"a": float(lr.coef_[0][0]), "b": float(lr.coef_[0][1]), "c": float(lr.intercept_[0])}
    long["p_cal"] = lr.predict_proba(X)[:, 1]

    # how far off the raw chance was, and how close the corrected one is, by band of raw chance
    long["band"] = pd.cut(long["p"], [0, .2, .4, .6, .8, .9, 1.0001], include_lowest=True)
    check = long.groupby("band", observed=True).agg(cases=("hit", "size"), raw=("p", "mean"),
                                                     corrected=("p_cal", "mean"), real=("hit", "mean")).round(3)
    print(check.to_string())
    path = MODELS / "calibration.json"
    out = json.loads(path.read_text()) if path.exists() else {}
    out["team_calibration"] = cal
    out["team_made"] = pd.Timestamp.now(tz="UTC").isoformat(timespec="seconds")
    out["team_cases"] = int(len(bt))
    path.write_text(json.dumps(out, indent=1))
    log.info("saved team_calibration from %d squad-nights over %d nights: %s", len(bt), bt["date"].nunique(), cal)


if __name__ == "__main__":
    main()
