"""Step 14: replay past nights to (1) correct the chance estimates and (2) set the play
threshold for each step. Runs on GitHub once a week, with made-up galleries (no real cards).

For every past night of this season and last (4+ games), and for each of N_GALLERIES made-up
galleries, it picks the best lineup for each Arcade target, records the simulated chance and
whether that lineup really cleared the target, then fits a correction (logistic on the
simulated chance and the target). The overconfidence being corrected comes from the score
model, so it doesn't depend on whose cards are used; many galleries just give more test lineups.

A made-up gallery: each player with Arcade stars is owned with some chance (varied by gallery),
with a random edition bonus. Uses current star ratings for past nights.
Output: models/calibration.json, data/processed/backtest.parquet
"""
import json

import numpy as np
import pandas as pd
from sklearn.linear_model import LogisticRegression

from common import log
from config import MODELS, PROCESSED, RAW
from lineup import ARCADE_TARGETS, best_lineups, blend_with_sorare, max_projection_lineup

# Play a step only on nights in its best X% (by corrected chance). Your rule (best 10%) for the
# money steps; looser for the easy ones, where waiting for a top-10% night gains almost nothing.
TOP_SHARE = {150: 0.5, 180: 0.5, 210: 0.25, 230: 0.25, 260: 0.10, 290: 0.10}


N_GALLERIES = 8
OWN_SHARE = [0.5, 0.6, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95]  # share of players owned, one per gallery
EDITIONS = [1.0, 1.05, 1.10, 1.15, 1.20, 1.30]               # Standard .. Legendary
EDITION_P = [0.45, 0.35, 0.12, 0.05, 0.02, 0.01]


def made_up_gallery(i):
    """Gallery i: random owned players and editions, current Arcade stars (public data)."""
    rng = np.random.default_rng(1000 + i)
    sp = pd.read_parquet(RAW / "sorare_players.parquet")[["slug", "arcadeStars"]].dropna()
    mp = pd.read_parquet(PROCESSED / "player_map.parquet")[["player_slug", "PLAYER_ID"]]
    g = sp.rename(columns={"slug": "player_slug", "arcadeStars": "stars"}).merge(mp, on="player_slug")
    g = g[rng.random(len(g)) < OWN_SHARE[i % len(OWN_SHARE)]].copy()
    g["bonus"] = rng.choice(EDITIONS, size=len(g), p=EDITION_P)
    return g.drop_duplicates("PLAYER_ID")[["PLAYER_ID", "stars", "bonus"]]


def main():
    p = pd.read_parquet(PROCESSED / "predictions.parquet")
    p = blend_with_sorare(p[p["SEASON"] >= p["SEASON"].max() - 1])
    p = p[p["INJ_STATUS"].isin(["None", "Available", "Probable"])]
    rows = []
    for gi in range(N_GALLERIES):
      pool_all = p.merge(made_up_gallery(gi), on="PLAYER_ID")
      for d, pool in pool_all.groupby("GAME_DATE"):
        if pool["GAME_ID"].nunique() < 4:
            continue
        r = {"gallery": gi, "date": d, "games": pool["GAME_ID"].nunique()}
        lu = max_projection_lineup(pool.dropna(subset=["SORARE_PROJ"]), "SORARE_PROJ")
        r["current_method_total"] = None if lu is None else float((lu["SORARE"] * lu["bonus"]).sum())
        for t, res in best_lineups(pool, ARCADE_TARGETS, n_sims=4000, seed=gi).items():
            r[f"total_{t}"] = float((res[0]["SORARE"] * res[0]["bonus"]).sum())
            r[f"p_{t}"] = res[1]
        rows.append(r)
    bt = pd.DataFrame(rows)
    bt.to_parquet(PROCESSED / "backtest.parquet", index=False)

    long = pd.concat([pd.DataFrame({"p": bt[f"p_{t}"], "target": t, "hit": (bt[f"total_{t}"] >= t).astype(int)})
                      for t in ARCADE_TARGETS]).dropna()
    pc = np.clip(long["p"], 1e-3, 1 - 1e-3)
    X = np.column_stack([np.log(pc / (1 - pc)), long["target"] / 100])
    lr = LogisticRegression(C=10).fit(X, long["hit"])
    cal = {"a": float(lr.coef_[0][0]), "b": float(lr.coef_[0][1]), "c": float(lr.intercept_[0])}
    long["p_cal"] = lr.predict_proba(X)[:, 1]

    thresholds, summary = {}, []
    for t in ARCADE_TARGETS:
        d = long[long["target"] == t]
        cut = float(d["p_cal"].quantile(1 - TOP_SHARE[t]))
        top = d[d["p_cal"] >= cut]
        thresholds[str(t)] = cut
        summary.append({"target": t, "best share of nights": TOP_SHARE[t], "threshold": round(cut, 3), "nights": len(top),
                        "clear rate on those nights": round(top["hit"].mean(), 3),
                        "clear rate on all nights": round(d["hit"].mean(), 3)})
    (MODELS / "calibration.json").write_text(json.dumps(
        {"calibration": cal, "thresholds": thresholds, "top_share": {str(k): v for k, v in TOP_SHARE.items()},
         "nights": int(bt["date"].nunique()), "galleries": N_GALLERIES, "lineups": len(bt),
         "made": pd.Timestamp.now(tz="UTC").isoformat(timespec="seconds")}, indent=1))
    print(pd.DataFrame(summary).to_string(index=False))
    log.info("saved calibration.json from %d nights x %d made-up galleries: %s", bt["date"].nunique(), N_GALLERIES, cal)


if __name__ == "__main__":
    main()
