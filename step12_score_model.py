"""Step 12: Sorare score model.

LightGBM on the step 10 table plus the step 11 minutes predictions, predicting tonight's
Sorare score. Besides the average it fits quantile models (10th..90th percentile) so each
player gets a range, which is what decides whether a lineup can clear an Arcade target.

Compared on the same player-games with: last-10 average, a season/last-10 blend and
Sorare's own projection.

Output: models/score_*.txt, data/processed/score_eval.csv, data/processed/predictions.parquet
"""
import json

import lightgbm as lgb
import numpy as np
import pandas as pd

from common import log
from config import MODELS, PROCESSED
from step11_minutes_model import FEATURES as MIN_FEATURES, PARAMS, TEST, TRAIN_UNTIL, VALID

EXTRA = ["P_PLAYS", "EXP_MIN_IF_PLAYS", "EXP_MIN", "SORARE_SEASON", "SORARE_STD_L20", "SORARE_PROJ"]
FEATURES = MIN_FEATURES + EXTRA
QUANTILES = [0.1, 0.25, 0.5, 0.75, 0.9]


def add_minutes(df):
    plays = lgb.Booster(model_file=str(MODELS / "minutes_plays.txt"))
    mins = lgb.Booster(model_file=str(MODELS / "minutes_if_plays.txt"))
    df["P_PLAYS"] = plays.predict(df[MIN_FEATURES])
    df["EXP_MIN_IF_PLAYS"] = mins.predict(df[MIN_FEATURES])
    df["EXP_MIN"] = df["P_PLAYS"] * df["EXP_MIN_IF_PLAYS"]
    return df


def fit(tr, va, objective, **extra):
    d = lgb.Dataset(tr[FEATURES], tr["SORARE"])
    v = lgb.Dataset(va[FEATURES], va["SORARE"])
    return lgb.train({**PARAMS, "objective": objective, **extra}, d, 4000, valid_sets=[v],
                     callbacks=[lgb.early_stopping(150, verbose=False)])


def main():
    df = pd.read_parquet(PROCESSED / "features.parquet")
    df = add_minutes(df[df["MIN_L1"].notna()].copy())
    tr, va, te = (df[df["SEASON"] <= TRAIN_UNTIL], df[df["SEASON"] == VALID], df[df["SEASON"] == TEST])

    mean = fit(tr, va, "regression")
    mean.save_model(str(MODELS / "score_mean.txt"))
    qmodels = {}
    for q in QUANTILES:
        qmodels[q] = fit(tr, va, "quantile", alpha=q)
        qmodels[q].save_model(str(MODELS / f"score_q{int(q * 100)}.txt"))

    df["PRED"] = mean.predict(df[FEATURES])
    for q, m in qmodels.items():
        df[f"Q{int(q * 100)}"] = m.predict(df[FEATURES])
    qcols = [f"Q{int(q * 100)}" for q in QUANTILES]
    df[qcols] = np.sort(df[qcols].values, axis=1)  # keep quantiles in order
    df["BLEND"] = 0.5 * df["SORARE_L10"] + 0.5 * df["SORARE_SEASON"].fillna(df["SORARE_L10"])

    rows = []
    for name, part in [("valid 2025-26", df.loc[va.index]), ("test 2026-27", df.loc[te.index])]:
        usable = part[(part["INJ_RANK"] <= 1) & (part["PLAYED"] == 1)]
        for subset, p in [("all usable players", usable),
                          ("where Sorare has a projection", usable[usable["SORARE_PROJ"].notna()])]:
            r = {"set": name, "rows": subset, "n": len(p)}
            for col, label in [("PRED", "model"), ("SORARE_PROJ", "sorare_proj"),
                               ("SORARE_L10", "last10"), ("BLEND", "blend")]:
                if p[col].notna().all():
                    r[label] = (p["SORARE"] - p[col]).abs().mean()
            for lo, hi in [("Q10", "Q90"), ("Q25", "Q75")]:
                r[f"in_{lo}_{hi}"] = ((p["SORARE"] >= p[lo]) & (p["SORARE"] <= p[hi])).mean()
            rows.append(r)
    res = pd.DataFrame(rows).round(3)
    res.to_csv(PROCESSED / "score_eval.csv", index=False)
    print("Mean absolute error in Sorare points (players who played, not Q/D/O):")
    print(res.to_string(index=False))

    imp = pd.Series(mean.feature_importance("gain"), FEATURES).sort_values(ascending=False)
    print("\nWhat drives the score prediction (top 12):")
    print((imp / imp.sum()).head(12).round(3).to_string())

    keep = ["GAME_DATE", "GAME_ID", "PLAYER_ID", "NAME", "TEAM", "OPP", "SEASON", "INJ_STATUS", "PLAYED",
            "MIN", "SORARE", "P_PLAYS", "EXP_MIN", "PRED", "SORARE_PROJ", "SORARE_L10"] + qcols
    df[keep].to_parquet(PROCESSED / "predictions.parquet", index=False)
    (MODELS / "score_meta.json").write_text(json.dumps({"features": FEATURES, "quantiles": QUANTILES}))
    log.info("saved score models and predictions")


if __name__ == "__main__":
    main()
