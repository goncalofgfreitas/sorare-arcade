"""Arcade lineup optimiser: pick 5 of your cards (<= 16 stars, edition bonus applied)
that maximise the chance the lineup total reaches a target score.

Each player's score is simulated from the model's quantiles (10/25/50/75/90%), with the
tails extended beyond them. Players are simulated independently: once minutes are
modelled, teammates' and opponents' results are uncorrelated in the data (about 0).

Candidate lineups come from a star-capped knapsack solved many times with different
weightings of median vs. upside (and with each chosen player left out in turn); every
candidate is then scored by simulation, and the one most likely to reach the target wins.
"""
import numpy as np
import pandas as pd

TEAM_SIZE, MAX_HALF_STARS = 5, 32
QCOLS = ["Q10", "Q25", "Q50", "Q75", "Q90"]
QS = np.array([0.1, 0.25, 0.5, 0.75, 0.9])
ARCADE_TARGETS = [150, 180, 210, 230, 260, 290]


def simulate(pool, n=20000, seed=0):
    """n simulated scores per player (columns follow pool's rows), bonus applied."""
    rng = np.random.default_rng(seed)
    q = pool[QCOLS].values
    lo = q[:, 0] - 1.5 * (q[:, 1] - q[:, 0])
    xs = np.column_stack([lo, q])
    ps = np.r_[0.0, QS]
    u = rng.random((n, len(pool)))
    sims = np.empty_like(u)
    for j in range(len(pool)):
        sims[:, j] = np.interp(u[:, j], ps, xs[j])
    # above the 90% mark: an exponential tail, scaled by (90% - 75%), as measured in past games
    top = u > QS[-1]
    exc = rng.exponential(1.07, size=u.shape) * (q[:, 4] - q[:, 3])
    sims = np.where(top, q[:, 4] + exc, sims)
    return sims * pool["bonus"].values


def knapsack(values, half_stars, banned=()):
    """Best total of `values` with exactly TEAM_SIZE players and <= MAX_HALF_STARS."""
    n = len(values)
    neg = -1e18
    dp = np.full((TEAM_SIZE + 1, MAX_HALF_STARS + 1), neg)
    dp[0, 0] = 0
    take = np.zeros((n, TEAM_SIZE + 1, MAX_HALF_STARS + 1), bool)
    for i in range(n):
        if i in banned:
            continue
        st, v = half_stars[i], values[i]
        new = dp.copy()
        for k in range(TEAM_SIZE, 0, -1):
            cand = np.full(MAX_HALF_STARS + 1, neg)
            cand[st:] = dp[k - 1, :MAX_HALF_STARS + 1 - st] + v
            better = cand > new[k]
            new[k][better] = cand[better]
            take[i, k][better] = True
        dp = new
    s = int(np.argmax(dp[TEAM_SIZE]))
    if dp[TEAM_SIZE, s] <= neg / 2:
        return None
    # walk back through the choices
    team, k = [], TEAM_SIZE
    for i in range(n - 1, -1, -1):
        if k > 0 and take[i, k, s]:
            team.append(i)
            s -= half_stars[i]
            k -= 1
    return tuple(sorted(team))


def candidates(pool):
    half = np.round(pool["stars"].values * 2).astype(int)
    b = pool["bonus"].values
    q = {c: pool[c].values * b for c in QCOLS}
    mean = pool["PRED"].values * b
    found = set()
    for w in np.linspace(-0.6, 1.6, 12):  # median plus w x upside (90% - 50%)
        vals = q["Q50"] + w * (q["Q90"] - q["Q50"])
        best = knapsack(vals, half)
        if best is None:
            continue
        found.add(best)
        for i in best:  # neighbours: leave each player out once
            alt = knapsack(vals, half, banned={i})
            if alt:
                found.add(alt)
    best_mean = knapsack(mean, half)
    if best_mean:
        found.add(best_mean)
    return [list(t) for t in found]


def best_lineup(pool, target, n_sims=20000, seed=0):
    """Returns (rows of pool, chance of reaching target, simulated mean total) or None."""
    pool = pool.reset_index(drop=True)
    if len(pool) < TEAM_SIZE:
        return None
    sims = simulate(pool, n_sims, seed)
    best = None
    for team in candidates(pool):
        tot = sims[:, team].sum(axis=1)
        p = (tot >= target).mean()
        if best is None or p > best[1] or (p == best[1] and tot.mean() > best[2]):
            best = (team, p, tot.mean())
    if best is None:
        return None
    return pool.iloc[best[0]], best[1], best[2]


def max_projection_lineup(pool, col):
    """Your current method: highest sum of projection x bonus within the star cap."""
    pool = pool.reset_index(drop=True)
    half = np.round(pool["stars"].values * 2).astype(int)
    team = knapsack(pool[col].values * pool["bonus"].values, half)
    return None if team is None else pool.iloc[list(team)]


BLEND_W = 0.6  # weight on our model when Sorare's projection exists (0.6 gave the lowest error)


def blend_with_sorare(df):
    """Mix our average with Sorare's projection and shift the whole range by the same amount."""
    df = df.copy()
    blend = np.where(df["SORARE_PROJ"].notna(), BLEND_W * df["PRED"] + (1 - BLEND_W) * df["SORARE_PROJ"], df["PRED"])
    shift = blend - df["PRED"]
    for c in QCOLS:
        df[c] = df[c] + shift
    df["PRED"] = blend
    return df


def corrected_chance(p, target, cal):
    """Turn the simulated chance into the calibrated one (fitted on past nights)."""
    p = np.clip(p, 1e-3, 1 - 1e-3)
    z = cal["a"] * np.log(p / (1 - p)) + cal["b"] * target / 100 + cal["c"]
    return float(1 / (1 + np.exp(-z)))


def best_lineups(pool, targets, n_sims=8000, seed=0):
    """Like best_lineup for several targets at once: candidates and simulations are built once
    per night and reused for every target (6x faster for the backtest)."""
    pool = pool.reset_index(drop=True)
    if len(pool) < TEAM_SIZE:
        return {}
    sims = simulate(pool, n_sims, seed)
    totals = [(team, sims[:, team].sum(axis=1)) for team in candidates(pool)]
    out = {}
    for t in targets:
        best = max(totals, key=lambda x: ((x[1] >= t).mean(), x[1].mean()))
        out[t] = (pool.iloc[best[0]], float((best[1] >= t).mean()), float(best[1].mean()))
    return out
