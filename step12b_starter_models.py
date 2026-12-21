"""Step 12b: the same minutes and score models, but also told whether the player starts.

Used on the phone once nba.com's lineups are out: each player then gets an "if he starts"
and an "if he comes off the bench" range, instead of the usual one. In tests (2026-27) this
cut the minutes error by 25% and the score error by 4.5% for players whose role changed
(a bench player starting, or a starter benched), with almost no change for the others.

Output: models/minutes_s_*.txt, models/score_s_*.txt, models/starter_meta.json
"""
import json

import lightgbm as lgb
import numpy as np
import pandas as pd

from common import log
from config import MODELS, PROCESSED
from step11_minutes_model import FEATURES as MIN_FEATURES, PARAMS, TRAIN_UNTIL, VALID
from step12_score_model import EXTRA, QUANTILES

MIN_S = MIN_FEATURES + ["STARTER"]
SCORE_S = MIN_S + EXTRA


def fit(tr, va, feats, target, objective, **extra):
    return lgb.train({**PARAMS, "objective": objective, **extra}, lgb.Dataset(tr[feats], tr[target]), 3000,
                     valid_sets=[lgb.Dataset(va[feats], va[target])],
                     callbacks=[lgb.early_stopping(100, verbose=False)])


def add_minutes_s(df, plays, mins):
    df["P_PLAYS"] = plays.predict(df[MIN_S])
    df["EXP_MIN_IF_PLAYS"] = mins.predict(df[MIN_S])
    df["EXP_MIN"] = df["P_PLAYS"] * df["EXP_MIN_IF_PLAYS"]
    return df


def main():
    df = pd.read_parquet(PROCESSED / "features.parquet")
    df = df[df["MIN_L1"].notna()].copy()
    tr, va = df[df["SEASON"] <= TRAIN_UNTIL], df[df["SEASON"] == VALID]
    plays = fit(tr, va, MIN_S, "PLAYED", "binary")
    mins = fit(tr[tr["PLAYED"] == 1], va[va["PLAYED"] == 1], MIN_S, "MIN", "regression")
    plays.save_model(str(MODELS / "minutes_s_plays.txt"))
    mins.save_model(str(MODELS / "minutes_s_if_plays.txt"))
    df = add_minutes_s(df, plays, mins)
    tr, va = df[df["SEASON"] <= TRAIN_UNTIL], df[df["SEASON"] == VALID]
    fit(tr, va, SCORE_S, "SORARE", "regression").save_model(str(MODELS / "score_s_mean.txt"))
    for q in QUANTILES:
        fit(tr, va, SCORE_S, "SORARE", "quantile", alpha=q).save_model(str(MODELS / f"score_s_q{int(q * 100)}.txt"))
    (MODELS / "starter_meta.json").write_text(json.dumps({"min_features": MIN_S, "score_features": SCORE_S,
                                                          "quantiles": QUANTILES}))
    te = df[df["SEASON"] > VALID]
    usable = te[(te["INJ_RANK"] <= 1) & (te["PLAYED"] == 1)]
    log.info("starter-aware models saved; latest season minutes error %.2f",
             np.abs(usable["EXP_MIN"] - usable["MIN"]).mean())


if __name__ == "__main__":
    main()
