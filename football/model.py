"""Sorare football score model.

  python football/model.py train     features, held-out check (report.json "model"), final models
  python football/model.py predict   football.json for the phone: every upcoming player's chance of
                                     starting / playing, score range if he plays, chance of a decisive action

How a player's score is modelled (top-4 league history since 2023-24):
  1. will he start?            classifier (his recent starts and minutes, team, opponent), blended with
                               Sorare's start odds when Sorare has them
  2. if not, is he on the bench, and does he come on?   two classifiers
  3. his score if he starts / if he comes on: 10-25-50-75-90% values (quantile models, with Sorare's
     own projection as one of the inputs)
  4. a decisive action (goal, assist, ... whatever Sorare counts) if he starts / comes on: classifiers
  A player who doesn't play scores 0. Players from other leagues (Arcade sets can include them) have no
  history here: their range comes from a smaller model on Sorare's projection and position only.
"""
import json
import sys
from datetime import datetime, timedelta, timezone

import lightgbm as lgb
import numpy as np
import pandas as pd

from common import LEAGUES, MODELS, RAW, WORK, log, report, write_json

QS = [0.1, 0.25, 0.5, 0.75, 0.9]
POS = {"Goalkeeper": 0, "Defender": 1, "Midfielder": 2, "Forward": 3}
POS_SHORT = {"Goalkeeper": "GK", "Defender": "DEF", "Midfielder": "MID", "Forward": "FWD"}
RNG = np.random.default_rng(7)

FEATS = ["pos", "is_home", "sproj", "sc_l5", "sc_l15", "sc_sd15", "aa_l10", "start_l5", "start_l10", "play_l5",
         "play_l10", "sheet_l5", "min_l5", "dec_l15", "ga90_l15", "n_prev", "days_rest", "since_played",
         "team_gf10", "team_ga10", "opp_gf10", "opp_ga10", "opp_pos_allowed10", "comp"]
PROJ_FEATS = ["pos", "is_home", "sproj"]


# ---------------- features ----------------
def _last_mean(df, col, n, fn="mean"):
    """mean (or std) of the player's last n non-missing values of col, strictly before each row"""
    v = df[[col]].copy()
    v["player_slug"] = df["player_slug"]
    ok = v[col].notna()
    r = v[ok].groupby("player_slug")[col].transform(lambda s: getattr(s.rolling(n, min_periods=1 if fn == "mean" else 3), fn)())
    cur = pd.Series(np.nan, index=df.index)
    cur[ok] = r
    return cur.groupby(df["player_slug"]).transform(lambda s: s.shift(1).ffill())


def _prev_rate(df, col, n):
    """share of the player's last n games (any row, played or not) where col was true"""
    return df.groupby("player_slug")[col].transform(lambda s: s.astype(float).shift(1).rolling(n, min_periods=1).mean())


def build_features(df):
    df = df.copy()
    df["date"] = pd.to_datetime(df["game_date"], utc=True, format="ISO8601")
    df = df.sort_values(["date", "game_id"]).reset_index(drop=True)
    df["pos"] = df["position"].map(POS).astype(float)
    df["is_home"] = df["is_home"].astype(float)
    fin = df["score"].notna()
    mins = pd.to_numeric(df.get("minsPlayed"), errors="coerce")
    df["played"] = np.where(fin, (mins.fillna(0) > 0).astype(float), np.nan)
    df["started"] = np.where(fin, (pd.to_numeric(df.get("gameStarted"), errors="coerce").fillna(0) > 0).astype(float), np.nan)
    df["sheet"] = np.where(fin, (pd.to_numeric(df.get("onGameSheet"), errors="coerce").fillna(0) > 0).astype(float), np.nan)
    df["decisive"] = np.where(fin, (df["n_pos_decisive"].fillna(0) > 0).astype(float), np.nan)
    ga_n = pd.to_numeric(df.get("goals"), errors="coerce").fillna(0) + pd.to_numeric(df.get("goalAssist"), errors="coerce").fillna(0)
    df["ga"] = np.where(fin, (ga_n > 0).astype(float), np.nan)
    pl = df["played"] == 1
    df["sc_p"] = df["score"].where(pl)
    df["aa_p"] = df["all_around"].where(pl) if "all_around" in df else np.nan
    df["min_p"] = mins.where(pl)
    df["dec_p"] = df["decisive"].where(pl)
    ga = pd.to_numeric(df.get("goals"), errors="coerce").fillna(0) + pd.to_numeric(df.get("goalAssist"), errors="coerce").fillna(0)
    df["ga90_p"] = (ga * 90 / mins.clip(lower=15)).where(pl)
    sproj = pd.to_numeric(df["proj_score"], errors="coerce").fillna(pd.to_numeric(df["sorare_proj"], errors="coerce"))
    df["sproj"] = sproj.where(sproj > 0)

    df["sc_l5"] = _last_mean(df, "sc_p", 5)
    df["sc_l15"] = _last_mean(df, "sc_p", 15)
    df["sc_sd15"] = _last_mean(df, "sc_p", 15, "std")
    df["aa_l10"] = _last_mean(df, "aa_p", 10)
    df["min_l5"] = _last_mean(df, "min_p", 5)
    df["dec_l15"] = _last_mean(df, "dec_p", 15)
    df["ga90_l15"] = _last_mean(df, "ga90_p", 15)
    for c, n in (("started", 5), ("started", 10), ("played", 5), ("played", 10), ("sheet", 5)):
        df[f"{ {'started': 'start', 'played': 'play', 'sheet': 'sheet'}[c]}_l{n}"] = _prev_rate(df, c, n)
    g = df.groupby("player_slug")
    df["n_prev"] = g.cumcount().astype(float)
    df["days_rest"] = (df["date"] - g["date"].shift(1)).dt.total_seconds() / 86400
    last_played = df["date"].where(pl)
    df["since_played"] = (df["date"] - last_played.groupby(df["player_slug"]).transform(lambda s: s.shift(1).ffill())).dt.total_seconds() / 86400

    # team form: goals for / against over the team's last 10 games
    t = df.drop_duplicates(["game_id", "team"])[["game_id", "team", "date", "is_home", "home_goals", "away_goals"]].dropna(subset=["team"]).copy()
    t["gf"] = np.where(t["is_home"] == 1, t["home_goals"], t["away_goals"]).astype(float)
    t["ga"] = np.where(t["is_home"] == 1, t["away_goals"], t["home_goals"]).astype(float)
    t = t.sort_values("date")
    gt = t.groupby("team")
    t["gf10"] = gt["gf"].transform(lambda s: s.shift(1).rolling(10, min_periods=2).mean())
    t["ga10"] = gt["ga"].transform(lambda s: s.shift(1).rolling(10, min_periods=2).mean())
    tk = t.set_index(["game_id", "team"])
    df["team_gf10"] = tk["gf10"].reindex(pd.MultiIndex.from_arrays([df["game_id"], df["team"]])).to_numpy()
    df["team_ga10"] = tk["ga10"].reindex(pd.MultiIndex.from_arrays([df["game_id"], df["team"]])).to_numpy()
    df["opp_gf10"] = tk["gf10"].reindex(pd.MultiIndex.from_arrays([df["game_id"], df["opp"]])).to_numpy()
    df["opp_ga10"] = tk["ga10"].reindex(pd.MultiIndex.from_arrays([df["game_id"], df["opp"]])).to_numpy()

    # what the opponent gives away to this position: starters' average score against them, last 10 games
    st = df[df["started"] == 1].groupby(["game_id", "opp", "position"], as_index=False).agg(date=("date", "first"), m=("score", "mean"))
    games = df.drop_duplicates(["game_id", "opp", "position"])[["game_id", "opp", "position", "date"]].dropna(subset=["opp", "position"])
    games = games.merge(st[["game_id", "opp", "position", "m"]], how="left", on=["game_id", "opp", "position"]).sort_values("date")
    games["allowed10"] = games.groupby(["opp", "position"])["m"].transform(lambda s: s.shift(1).rolling(10, min_periods=2).mean())
    df = df.merge(games[["game_id", "opp", "position", "allowed10"]], how="left", on=["game_id", "opp", "position"])
    df["opp_pos_allowed10"] = df.pop("allowed10")
    # fixed league codes (same as the models were trained with); other leagues get none
    df["comp"] = df["competition"].map({c: i for i, c in enumerate(sorted(LEAGUES))}).astype(float)
    return df


# ---------------- training ----------------
def fit_clf(X, y):
    m = lgb.LGBMClassifier(n_estimators=300, learning_rate=0.04, num_leaves=31, min_child_samples=60,
                           subsample=0.8, subsample_freq=1, colsample_bytree=0.8, verbose=-1)
    return m.fit(X, y)


def fit_q(X, y, a):
    m = lgb.LGBMRegressor(objective="quantile", alpha=a, n_estimators=400, learning_rate=0.04, num_leaves=31,
                          min_child_samples=80, subsample=0.8, subsample_freq=1, colsample_bytree=0.8, verbose=-1)
    return m.fit(X, y)


def train_set(df):
    """finished top-4 games, the four positions, the player's own team known"""
    d = df[df["score"].notna() & df["pos"].notna() & df["team"].notna() & df["competition"].isin(list(LEAGUES))]
    return d[d["game_status"].fillna("played") == "played"]


def fit_all(d):
    M = {}
    X = d[FEATS]
    M["start"] = fit_clf(X, d["started"])
    ns = d[d["started"] == 0]
    M["bench"] = fit_clf(ns[FEATS], ns["sheet"])
    bn = ns[ns["sheet"] == 1]
    M["subplay"] = fit_clf(bn[FEATS], bn["played"])
    s1 = d[(d["started"] == 1) & (d["played"] == 1)]
    s0 = d[(d["started"] == 0) & (d["played"] == 1)]
    for name, part in (("start", s1), ("sub", s0)):
        for a in QS:
            M[f"q_{name}_{a}"] = fit_q(part[FEATS], part["score"], a)
        M[f"dec_{name}"] = fit_clf(part[FEATS], part["decisive"])
        M[f"ga_{name}"] = fit_clf(part[FEATS], part["ga"])
    # players with no history here: Sorare's projection and position only (started games)
    sp = s1[s1["sproj"].notna()]
    for a in QS:
        M[f"pq_{a}"] = fit_q(sp[PROJ_FEATS], sp["score"], a)
    M["pdec"] = fit_clf(sp[PROJ_FEATS], sp["decisive"])
    M["pga"] = fit_clf(sp[PROJ_FEATS], sp["ga"])
    return M


def fix_q(q):
    """quantiles in order (quantile models can cross a little)"""
    q = np.maximum.accumulate(np.asarray(q, float), axis=-1)
    return np.clip(q, -5, 100)


def draw(q, n):
    """the phone's range shape: straight lines between the points, exponential tail above the 90% point"""
    q = np.asarray(q, float)
    xs = np.concatenate([[q[0] - 1.5 * (q[1] - q[0])], q])
    ps = np.array([0] + QS)
    u = RNG.random(n)
    v = np.interp(u, ps, xs)
    top = u > 0.9
    v[top] = q[4] - 1.07 * np.log(1 - RNG.random(top.sum())) * max(q[4] - q[3], 0.5)
    return v


def combine(ps, pplay_sub, qs_start, qs_sub):
    """score if he plays: a mix of his start range and his sub range; returns the 5 points of the mix"""
    pp = ps + pplay_sub
    w = ps / pp if pp > 1e-6 else 1.0
    n = 6000
    k = int(round(n * w))
    v = np.concatenate([draw(qs_start, k), draw(qs_sub, n - k)]) if k < n else draw(qs_start, n)
    return np.quantile(v, QS)


def predict_parts(M, X, proj_only=False):
    if proj_only:
        qs = fix_q(np.column_stack([M[f"pq_{a}"].predict(X[PROJ_FEATS]) for a in QS]))
        return {"q_start": qs, "q_sub": qs * 0.55, "dec_start": M["pdec"].predict_proba(X[PROJ_FEATS])[:, 1],
                "ga_start": M["pga"].predict_proba(X[PROJ_FEATS])[:, 1]}
    out = {"p_start": M["start"].predict_proba(X[FEATS])[:, 1], "p_bench": M["bench"].predict_proba(X[FEATS])[:, 1],
           "p_subplay": M["subplay"].predict_proba(X[FEATS])[:, 1]}
    for name in ("start", "sub"):
        out[f"q_{name}"] = fix_q(np.column_stack([M[f"q_{name}_{a}"].predict(X[FEATS]) for a in QS]))
        out[f"dec_{name}"] = M[f"dec_{name}"].predict_proba(X[FEATS])[:, 1]
        out[f"ga_{name}"] = M[f"ga_{name}"].predict_proba(X[FEATS])[:, 1]
    return out


def pinball(y, q):
    return float(np.mean([np.mean(np.maximum(a * (y - q[:, i]), (a - 1) * (y - q[:, i]))) for i, a in enumerate(QS)]))


def backtest(d):
    """train before the last 100 days, check on them"""
    cut = d["date"].max() - pd.Timedelta(days=100)
    tr, te = d[d["date"] < cut], d[d["date"] >= cut]
    te = te[te["n_prev"] >= 3]
    M = fit_all(tr)
    P = predict_parts(M, te)
    from sklearn.metrics import brier_score_loss, roc_auc_score
    res = {"train_rows": len(tr), "test_rows": len(te), "test_from": str(cut.date())}
    res["start_auc"] = round(float(roc_auc_score(te["started"], P["p_start"])), 3)
    res["start_brier"] = round(float(brier_score_loss(te["started"], P["p_start"])), 4)
    s1 = (te["started"] == 1).to_numpy() & (te["played"] == 1).to_numpy()
    y = te["score"].to_numpy()[s1]
    q = P["q_start"][s1]
    res["starters_pinball_model"] = round(pinball(y, q), 3)
    res["starters_cover_10_90"] = round(float(np.mean((y >= q[:, 0]) & (y <= q[:, 4]))), 3)
    res["starters_median_mae"] = round(float(np.mean(np.abs(y - q[:, 2]))), 2)
    sp = te["sproj"].to_numpy()[s1]
    ok = ~np.isnan(sp)
    if ok.any():
        res["starters_mae_sorare_proj"] = round(float(np.mean(np.abs(y[ok] - sp[ok]))), 2)
        res["starters_mae_model_same_rows"] = round(float(np.mean(np.abs(y[ok] - q[ok, 2]))), 2)
    # expected score of every player before the game (zeros for those who don't play)
    pplay = P["p_start"] + (1 - P["p_start"]) * P["p_bench"] * P["p_subplay"]
    mean_if = np.array([rng_mean(a) for a in P["q_start"]])
    exp = P["p_start"] * mean_if + (1 - P["p_start"]) * P["p_bench"] * P["p_subplay"] * np.array([rng_mean(a) for a in P["q_sub"]])
    allY = te["score"].to_numpy()
    res["all_mae_expected"] = round(float(np.mean(np.abs(allY - exp))), 2)
    res["all_bias_expected"] = round(float(np.mean(exp - allY)), 2)
    # decisive actions: predicted vs seen, in bands
    pd_ = P["p_start"] * P["dec_start"] + (1 - P["p_start"]) * P["p_bench"] * P["p_subplay"] * P["dec_sub"]
    seen = te["decisive"].fillna(0).to_numpy()
    bands = []
    for lo, hi in ((0, .05), (.05, .1), (.1, .2), (.2, .3), (.3, .45), (.45, 1)):
        m = (pd_ >= lo) & (pd_ < hi)
        if m.sum() >= 30:
            bands.append({"band": f"{lo:.0%}-{hi:.0%}", "n": int(m.sum()), "predicted": round(float(pd_[m].mean()), 3), "seen": round(float(seen[m].mean()), 3)})
    res["decisive_bands"] = bands
    res["decisive_auc"] = round(float(roc_auc_score(seen, pd_)), 3) if seen.sum() > 0 else None
    pga = P["p_start"] * P["ga_start"] + (1 - P["p_start"]) * P["p_bench"] * P["p_subplay"] * P["ga_sub"]
    sga = te["ga"].fillna(0).to_numpy()
    res["goal_assist_auc"] = round(float(roc_auc_score(sga, pga)), 3) if sga.sum() > 0 else None
    res["goal_assist_pred_vs_seen"] = [round(float(pga.mean()), 3), round(float(sga.mean()), 3)]
    top = np.argsort(-pd_)[: max(1, len(pd_) // 100)]
    res["decisive_top1pct_seen"] = round(float(seen[top].mean()), 3)
    res["pplay_vs_seen"] = [round(float(pplay.mean()), 3), round(float(te["played"].mean()), 3)]
    try:
        cal, made = arcade_calibration(te, P)
        res["arcade_calibration"] = cal
        res["arcade_check"] = made
    except Exception as e:  # noqa: BLE001
        res["arcade_calibration_error"] = str(e)[:200]
    return res


def arcade_calibration(te, P, galleries=30, n=3000):
    """Replay the held-out matchdays: made-up galleries of 40 players who played that matchday, the best
    lineup by average (1 GK, 1 DEF, 1 MID, 1 FWD + 1 outfield), its simulated chance at several targets
    against what the five really scored. Fits chance_real = logistic(a*logit(p) + b*target/100 + c)."""
    te = te.reset_index(drop=True)
    ps_, pb, psp = P["p_start"], P["p_bench"], P["p_subplay"]
    psub = (1 - ps_) * pb * psp
    rows = []
    for i in range(len(te)):
        pp = ps_[i] + psub[i]
        q = combine(ps_[i], psub[i], P["q_start"][i], P["q_sub"][i]) if pp > 0.01 else P["q_start"][i]
        rows.append((min(1.0, pp), q))
    te["p_play"] = [r[0] for r in rows]
    te["qv"] = [r[1] for r in rows]
    te["mean_exp"] = [r[0] * rng_mean(r[1]) for r in rows]
    te["md"] = (te["date"] - pd.Timedelta(hours=7)).dt.floor("D")
    targets = [200, 230, 260, 290, 320, 350, 380]
    X, Y = [], []
    for md, g in te.groupby("md"):
        g = g[g["pos"].notna()]
        if len(g) < 120:
            continue
        for _ in range(galleries):
            gal = g.sample(40, random_state=int(RNG.integers(1e9)))
            gal = gal.sort_values("mean_exp", ascending=False)
            pick, used = [], set()
            for pos in (0, 1, 2, 3):
                c = gal[(gal["pos"] == pos) & ~gal["player_slug"].isin(used)].head(1)
                if c.empty:
                    break
                pick.append(c.index[0]); used.add(c["player_slug"].iloc[0])
            if len(pick) < 4:
                continue
            c = gal[(gal["pos"] != 0) & ~gal["player_slug"].isin(used)].head(1)
            if c.empty:
                continue
            pick.append(c.index[0])
            lineup = gal.loc[pick]
            tot = np.zeros(n)
            for _, r in lineup.iterrows():
                v = draw(r["qv"], n)
                v[RNG.random(n) >= r["p_play"]] = 0
                tot += np.maximum(v, 0)
            real = float(lineup["score"].sum())
            for T in targets:
                p = float((tot >= T).mean())
                X.append([np.log(max(p, 1e-3) / max(1 - p, 1e-3)), T / 100])
                Y.append(1.0 if real >= T else 0.0)
    if len(Y) < 200:
        return None, {"cases": len(Y)}
    from sklearn.linear_model import LogisticRegression
    lr = LogisticRegression(C=100).fit(np.array(X), np.array(Y))
    cal = {"a": round(float(lr.coef_[0][0]), 3), "b": round(float(lr.coef_[0][1]), 3), "c": round(float(lr.intercept_[0]), 3)}
    Xa, Ya = np.array(X), np.array(Y)
    raw = 1 / (1 + np.exp(-Xa[:, 0]))
    bands = []
    for lo, hi in ((0, .1), (.1, .3), (.3, .5), (.5, .7), (.7, .9), (.9, 1.01)):
        m = (raw >= lo) & (raw < hi)
        if m.sum() >= 20:
            bands.append({"raw": f"{lo:.0%}-{min(hi, 1):.0%}", "n": int(m.sum()), "raw_avg": round(float(raw[m].mean()), 3), "seen": round(float(Ya[m].mean()), 3)})
    return cal, {"cases": len(Y), "bands": bands}


def rng_mean(q):
    xs = np.concatenate([[q[0] - 1.5 * (q[1] - q[0])], q])
    ps = [0] + QS
    m = sum((ps[k + 1] - ps[k]) * (xs[k] + xs[k + 1]) / 2 for k in range(5))
    return m + 0.1 * (q[4] + 1.07 * max(0, q[4] - q[3]))


def train():
    hist = pd.read_parquet(RAW / "scores.parquet")
    df = build_features(hist)
    d = train_set(df)
    log.info("training rows: %d (%d started)", len(d), int((d["started"] == 1).sum()))
    res = backtest(d)
    log.info("held-out check: %s", json.dumps(res)[:1500])
    M = fit_all(d)
    for k, m in M.items():
        m.booster_.save_model(str(MODELS / f"{k}.txt"))
    (MODELS / "model.txt").write_text("\n".join(sorted(M)))
    (MODELS / "trained.txt").write_text(datetime.now(timezone.utc).date().isoformat())
    if res.get("arcade_calibration"):
        write_json(MODELS / "calibration.json", res["arcade_calibration"])
    res["trained"] = datetime.now(timezone.utc).isoformat()
    report("model", res)


class Booster:
    """a saved model, read back (predict_proba for the classifiers, predict for the quantile ones)"""

    def __init__(self, path):
        self.b = lgb.Booster(model_file=str(path))

    def predict(self, X):
        return self.b.predict(X)

    def predict_proba(self, X):
        p = self.b.predict(X)
        return np.column_stack([1 - p, p])


def code(c, name):
    """a short team code for the cards (Sorare's, else the first letters of the name)"""
    if c and isinstance(c, str):
        return c.upper()[:4]
    w = [x for x in str(name or "?").replace("-", " ").split() if x.lower() not in ("fc", "cf", "afc", "sc", "ac", "as", "rc", "ss", "ud", "cd", "sv", "vfl", "vfb", "tsg", "1.", "ogc", "losc", "stade", "real", "club")]
    return (w[0] if w else str(name or "?"))[:3].upper()


def predict():
    up_path = RAW / "upcoming.parquet"
    if not (MODELS / "model.txt").exists() or not up_path.exists():
        write_json(WORK / "football.json", {"ok": False, "note": "model not trained yet (history still downloading)",
                                            "generated": datetime.now(timezone.utc).isoformat(), "players": []})
        log.info("no model yet: football.json says so")
        return
    M = {k: Booster(MODELS / f"{k}.txt") for k in (MODELS / "model.txt").read_text().split()}
    up = pd.read_parquet(up_path)
    up = up[up["position"].isin(POS) & up["player_slug"].notna()].copy()
    if up.empty:
        write_json(WORK / "football.json", {"ok": True, "generated": datetime.now(timezone.utc).isoformat(), "players": [], "note": "no games in the window"})
        return
    hist = pd.read_parquet(RAW / "scores.parquet")
    u = up.rename(columns={"kickoff": "game_date"}).copy()
    u["score"] = np.nan
    for c in ("home_goals", "away_goals", "n_pos_decisive", "all_around"):
        u[c] = np.nan
    both = pd.concat([hist, u[[c for c in u.columns if c in hist.columns or c in ("game_date",)]]], ignore_index=True)
    feat = build_features(both)
    # one row per upcoming player-game (matched on game and player)
    key = set(zip(up["game_id"], up["player_slug"]))
    fx = feat[feat["score"].isna().to_numpy() & np.array([k in key for k in zip(feat["game_id"], feat["player_slug"])], dtype=bool)]
    fx = fx.drop_duplicates(["game_id", "player_slug"], keep="last").set_index(["game_id", "player_slug"])
    up = up.set_index(["game_id", "player_slug"])
    X = fx.reindex(up.index)
    X["pos"] = up["position"].map(POS).astype(float)
    X["is_home"] = up["is_home"].astype(float)
    sp = pd.to_numeric(up["proj_score"], errors="coerce").fillna(pd.to_numeric(up["sorare_proj"], errors="coerce"))
    X["sproj"] = sp.where(sp > 0)
    full = (X["n_prev"].fillna(0) >= 3).to_numpy() & up["top4"].fillna(False).to_numpy()
    Pf = predict_parts(M, X[FEATS].astype(float))
    Pp = predict_parts(M, X[PROJ_FEATS].astype(float), proj_only=True)

    now = datetime.now(timezone.utc)
    out = []
    for i, ((gid, slug), r) in enumerate(up.iterrows()):
        odds = [None if pd.isna(o) else o for o in (r.get("odds_start"), r.get("odds_sub"), r.get("odds_out"))]
        has_odds = all(o is not None and not pd.isna(o) for o in odds) and sum(odds) > 0
        if full[i]:
            ms, mb, msp = Pf["p_start"][i], Pf["p_bench"][i], Pf["p_subplay"][i]
            qs, qb, ds, db = Pf["q_start"][i], Pf["q_sub"][i], Pf["dec_start"][i], Pf["dec_sub"][i]
            gs_, gb_ = Pf["ga_start"][i], Pf["ga_sub"][i]
            model = "full"
        else:
            # no history: start chance from Sorare's odds if any, else from whether Sorare projects him at all
            ms = 0.6 if not pd.isna(X["sproj"].iloc[i]) else 0.15
            mb, msp = 0.6, 0.5
            qs, qb, ds, db = Pp["q_start"][i], Pp["q_sub"][i], Pp["dec_start"][i], Pp["dec_start"][i] * 0.35
            gs_, gb_ = Pp["ga_start"][i], Pp["ga_start"][i] * 0.35
            model = "projection"
        if has_odds:
            tot = float(sum(odds))
            o_s, o_b = odds[0] / tot, odds[1] / tot
            w = 0.75 if str(r.get("odds_reliability") or "").upper() in ("HIGH", "VERY_HIGH", "EXCELLENT") else 0.6
            p_start = w * o_s + (1 - w) * ms
            p_bench = w * o_b + (1 - w) * (1 - ms) * mb
        else:
            p_start, p_bench = ms, (1 - ms) * mb
        injured = isinstance(r.get("injury"), str) and r.get("injury").strip() != ""
        if r.get("suspended") is True:
            p_start = p_bench = 0.0
        elif injured and not (has_odds and odds[0] / sum(odds) > 0.5):
            p_start, p_bench = p_start * 0.1, p_bench * 0.2
        # the official lineup, once announced, settles who starts, who is on the bench and who is out
        role = r.get("lineup_role") if r.get("lineup_known") is True else None
        if role == "start":
            p_start, p_bench = 0.98, 0.02
        elif role == "bench":
            p_start, p_bench = 0.0, 1.0
        elif role == "out":
            p_start, p_bench = 0.0, 0.0
        p_sub = p_bench * msp
        p_play = float(min(1.0, p_start + p_sub))
        if p_play < 0.03:
            continue
        q = combine(p_start, p_sub, qs, qb) if p_play > 0.005 else np.array(qs)
        kick = pd.Timestamp(r["kickoff"])
        out.append({
            "player_slug": slug, "name": r["player_name"], "position": POS_SHORT[r["position"]],
            "team": r["team"], "team_name": r["home_name"] if r["is_home"] else r["away_name"],
            "opp": r["opp"], "opp_name": r["away_name"] if r["is_home"] else r["home_name"], "is_home": bool(r["is_home"]),
            "team_code": code(r.get("home_code") if r["is_home"] else r.get("away_code"), r["home_name"] if r["is_home"] else r["away_name"]),
            "opp_code": code(r.get("away_code") if r["is_home"] else r.get("home_code"), r["away_name"] if r["is_home"] else r["home_name"]),
            "game_id": gid, "kickoff": kick.isoformat(), "started": bool(kick <= now or r.get("game_status") in ("playing", "played")),
            "competition": r["comp_name"] or r["competition"], "in_set": bool(r["in_set"]), "model": model,
            "p_start": round(float(p_start), 3), "p_play": round(p_play, 3), "lineup": role,
            # his range if he starts / if he comes on, and his chances after each (the phone applies a lineup itself)
            "qs": [round(float(v), 1) for v in qs], "qb": [round(float(v), 1) for v in qb], "p_subplay": round(float(msp), 3),
            "dec_s": round(float(ds), 3), "dec_b": round(float(db), 3), "ga_s": round(float(gs_), 3), "ga_b": round(float(gb_), 3),
            **{k: round(float(v), 1) for k, v in zip(("q10", "q25", "q50", "q75", "q90"), q)},
            "p_decisive": round(float(p_start * ds + p_sub * db), 3),
            "p_goal_assist": round(float(p_start * gs_ + p_sub * gb_), 3),
            "sorare_proj": None if pd.isna(X["sproj"].iloc[i]) else round(float(X["sproj"].iloc[i]), 1),
            "odds_start": round(odds[0] / sum(odds), 3) if has_odds else None,
            "injury": r.get("injury") if isinstance(r.get("injury"), str) else None, "suspended": bool(r.get("suspended")),
            "l5": None if pd.isna(X["sc_l5"].iloc[i]) else round(float(X["sc_l5"].iloc[i]), 1),
            "l15": None if pd.isna(X["sc_l15"].iloc[i]) else round(float(X["sc_l15"].iloc[i]), 1),
        })
    rep = json.loads((WORK / "report.json").read_text(encoding="utf-8")) if (WORK / "report.json").exists() else {}
    upr = rep.get("upcoming") or {}
    md0 = pd.Timestamp(upr.get("window", [now.isoformat()])[0])
    write_json(WORK / "football.json", {
        "ok": True, "generated": now.isoformat(), "set": upr.get("set"),
        "matchdays": [(md0 + pd.Timedelta(days=k)).isoformat() for k in range(3)],
        "games": int(up.reset_index()["game_id"].nunique()), "team_calibration": None,
        "calibration": json.loads((MODELS / "calibration.json").read_text()) if (MODELS / "calibration.json").exists() else None,
        "model_check": {k: v for k, v in (rep.get("model") or {}).items() if k != "decisive_bands"},
        "players": out})
    log.info("football.json: %d players in %d games", len(out), up.reset_index()["game_id"].nunique())
    report("football_json", {"players": len(out), "in_set": sum(1 for p in out if p["in_set"]), "bytes": (WORK / "football.json").stat().st_size})


if __name__ == "__main__":
    {"train": train, "predict": predict}[sys.argv[1] if len(sys.argv) > 1 else "predict"]()
