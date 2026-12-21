"""Step 11: minutes model.

Two LightGBM models on the step 10 table:
  1. PLAYS  - chance the player gets on the floor tonight (dressed players, DNP counts as 0)
  2. MINUTES - minutes if he plays
Expected minutes = P(plays) x minutes-if-plays. Evaluated by time: train on seasons up to
2024-25, tune on 2025-26, report on 2026-27 so far, against simple averages.

Output: models/minutes_*.txt, data/processed/minutes_eval.csv
"""
import json

import lightgbm as lgb
import numpy as np
import pandas as pd

from common import log
from config import MODELS, PROCESSED

FEATURES = [
    "MIN_L1", "MIN_L3", "MIN_L5", "MIN_L10", "MIN_EWM", "MIN_STD_L10", "MIN_SEASON",
    "START_RATE_L5", "STARTED_LAST", "PLAYED_RATE_L10", "GP_SEASON",
    "SORARE_L10", "SORARE_EWM", "SPM_L15", "USAGE_L10",
    "DAYS_REST", "DAYS_SINCE_PLAYED", "TEAM_CHANGED", "DAYS_REST_TEAM",
    "INJ_RANK", "VACATED_MIN", "N_OUT",
    "HOME", "PLAYOFF", "TEAM_PACE_L10", "OPP_PACE_L10", "OPP_DEF_L10", "OPP_DAYS_REST", "SEASON_PROGRESS",
]
TRAIN_UNTIL, VALID, TEST = 2024, 2025, 2026  # season start years
PARAMS = dict(learning_rate=0.03, num_leaves=31, min_data_in_leaf=100, feature_fraction=0.8,
              bagging_fraction=0.8, bagging_freq=1, lambda_l2=1.0, verbose=-1, num_threads=2)


def fit(train, valid, target, objective):
    dtr = lgb.Dataset(train[FEATURES], train[target])
    dva = lgb.Dataset(valid[FEATURES], valid[target])
    return lgb.train({**PARAMS, "objective": objective}, dtr, 3000, valid_sets=[dva],
                     callbacks=[lgb.early_stopping(100, verbose=False)])


def main():
    df = pd.read_parquet(PROCESSED / "features.parquet")
    df = df[df["MIN_L1"].notna()]  # needs at least one earlier game
    tr, va, te = (df[df["SEASON"] <= TRAIN_UNTIL], df[df["SEASON"] == VALID], df[df["SEASON"] == TEST])

    plays = fit(tr, va, "PLAYED", "binary")
    trp, vap = tr[tr["PLAYED"] == 1], va[va["PLAYED"] == 1]
    mins = fit(trp, vap, "MIN", "regression")
    plays.save_model(str(MODELS / "minutes_plays.txt"))
    mins.save_model(str(MODELS / "minutes_if_plays.txt"))

    rows = []
    for name, part in [("valid 2025-26", va), ("test 2026-27", te)]:
        p = plays.predict(part[FEATURES])
        m = mins.predict(part[FEATURES])
        exp = p * m
        usable = part["INJ_RANK"] <= 1  # not listed, Available or Probable: the players you'd pick
        for subset, mask in [("all dressed", np.ones(len(part), bool)), ("usable (not Q/D/O)", usable.values)]:
            y = part["MIN"].values[mask]
            r = {"set": name, "players": subset, "n": int(mask.sum()),
                 "model": np.abs(exp[mask] - y).mean()}
            for b in ["MIN_L5", "MIN_L10", "MIN_EWM"]:
                r[b] = np.abs(part[b].fillna(0).values[mask] - y).mean()
            played = part["PLAYED"].values[mask] == 1
            r["model_if_played"] = np.abs(m[mask][played] - y[played]).mean()
            rows.append(r)
    res = pd.DataFrame(rows).round(2)
    res.to_csv(PROCESSED / "minutes_eval.csv", index=False)
    print("Mean absolute error in minutes (lower is better):")
    print(res.to_string(index=False))

    imp = pd.Series(mins.feature_importance("gain"), FEATURES).sort_values(ascending=False)
    print("\nWhat drives minutes (top 10):")
    print((imp / imp.sum()).head(10).round(3).to_string())
    (MODELS / "minutes_meta.json").write_text(json.dumps({"features": FEATURES,
                                                          "plays_iter": plays.best_iteration,
                                                          "mins_iter": mins.best_iteration}))
    log.info("saved minutes models")


if __name__ == "__main__":
    main()
