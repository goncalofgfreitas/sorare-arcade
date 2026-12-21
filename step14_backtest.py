"""Step 14: replay past nights with your cards to (1) correct the chance estimates and
(2) set the play threshold for each step.

For every past night of this season and last (4+ games), it picks the best lineup from your
cards for each Arcade target, records the simulated chance and whether that lineup really
cleared the target, then fits a correction (logistic on the simulated chance and the target).
The threshold for a step is the corrected chance that marks the best 10% of nights.

Caveat: uses your current cards and current star ratings for past nights.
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


def my_pool():
    cards = pd.read_parquet(RAW / "my_cards.parquet").dropna(subset=["bonus"])
    mp = pd.read_parquet(PROCESSED / "player_map.parquet")[["player_slug", "PLAYER_ID"]]
    cards = cards.merge(mp, on="player_slug").sort_values("bonus", ascending=False).drop_duplicates("PLAYER_ID")
    return cards[["PLAYER_ID", "arcade_stars", "bonus"]].rename(columns={"arcade_stars": "stars"})


def main():
    p = pd.read_parquet(PROCESSED / "predictions.parquet")
    p = blend_with_sorare(p[p["SEASON"] >= p["SEASON"].max() - 1])
    pool_all = p.merge(my_pool(), on="PLAYER_ID")
    pool_all = pool_all[pool_all["INJ_STATUS"].isin(["None", "Available", "Probable"])]
    rows = []
    for d, pool in pool_all.groupby("GAME_DATE"):
        if pool["GAME_ID"].nunique() < 4:
            continue
        r = {"date": d, "games": pool["GAME_ID"].nunique()}
        lu = max_projection_lineup(pool.dropna(subset=["SORARE_PROJ"]), "SORARE_PROJ")
        r["current_method_total"] = None if lu is None else float((lu["SORARE"] * lu["bonus"]).sum())
        for t, res in best_lineups(pool, ARCADE_TARGETS, n_sims=8000).items():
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
        {"calibration": cal, "thresholds": thresholds, "top_share": {str(k): v for k, v in TOP_SHARE.items()}, "nights": len(bt)}, indent=1))
    print(pd.DataFrame(summary).to_string(index=False))
    log.info("saved calibration.json from %d nights", len(bt))


if __name__ == "__main__":
    main()
