"""Step 6: compute Sorare points for every game and check the simple baselines.

Output: data/processed/player_games.parquet
Prints the error of the last-10 average and a season/last-10 blend, the numbers
any model has to beat.
"""
import pandas as pd

from config import (DD_CATEGORIES, DOUBLE_DOUBLE_BONUS, PROCESSED, RAW, SCORING,
                    TRIPLE_DOUBLE_BONUS)


def sorare_points(df):
    pts = sum(df[c].fillna(0) * w for c, w in SCORING.items())
    doubles = (df[DD_CATEGORIES].fillna(0) >= 10).sum(axis=1)
    pts += (doubles >= 2) * DOUBLE_DOUBLE_BONUS + (doubles >= 3) * TRIPLE_DOUBLE_BONUS
    return pts.round(1)


def load_gamelogs():
    files = sorted(RAW.glob("gamelog_P_*.parquet"))
    if not files:
        raise SystemExit("No player game logs: run step1_nba_gamelogs.py first.")
    parts = []
    for f in files:
        d = pd.read_parquet(f)
        d["SEASON"] = f.stem.split("_")[2]
        d["SEASON_TYPE"] = "_".join(f.stem.split("_")[3:])
        parts.append(d)
    df = pd.concat(parts, ignore_index=True)
    df["GAME_DATE"] = pd.to_datetime(df["GAME_DATE"])
    df["MIN"] = pd.to_numeric(df["MIN"], errors="coerce")
    df["HOME"] = df["MATCHUP"].str.contains(" vs. ")
    df["OPP"] = df["MATCHUP"].str.split().str[-1]
    return df


def add_starters(df):
    files = sorted(RAW.glob("boxscores_*.parquet"))
    if not files:
        return df
    bx = pd.concat(pd.read_parquet(f, columns=["gameId", "personId", "starter"]) for f in files)
    bx = bx.rename(columns={"gameId": "GAME_ID", "personId": "PLAYER_ID", "starter": "STARTER"})
    bx["GAME_ID"] = bx["GAME_ID"].astype(str).str.zfill(10)
    df["GAME_ID"] = df["GAME_ID"].astype(str).str.zfill(10)
    return df.merge(bx, on=["GAME_ID", "PLAYER_ID"], how="left")


def baselines(df):
    df = df.sort_values(["PLAYER_ID", "GAME_DATE"])
    g = df.groupby("PLAYER_ID")["SORARE"]
    df["L10"] = g.transform(lambda s: s.shift().rolling(10, min_periods=5).mean())
    df["SEASON_AVG"] = df.groupby(["PLAYER_ID", "SEASON"])["SORARE"].transform(
        lambda s: s.shift().expanding(min_periods=5).mean())
    df["BLEND"] = 0.5 * df["L10"] + 0.5 * df["SEASON_AVG"]
    test = df.dropna(subset=["L10", "SEASON_AVG"])
    print("\nBaseline mean absolute error (Sorare points, players with 5+ earlier games):")
    out = test.groupby("SEASON").apply(lambda t: pd.Series({
        "games": len(t),
        "MAE_L10": (t["SORARE"] - t["L10"]).abs().mean(),
        "MAE_blend": (t["SORARE"] - t["BLEND"]).abs().mean(),
    }), include_groups=False)
    print(out.round(2).to_string())


def main():
    df = add_starters(load_gamelogs())
    df["SORARE"] = sorare_points(df)
    out = PROCESSED / "player_games.parquet"
    df.to_parquet(out, index=False)
    print(f"saved {out} ({len(df):,} player-games)")
    print("\nTop 5 single games:")
    print(df.nlargest(5, "SORARE")[["GAME_DATE", "PLAYER_NAME", "PTS", "REB", "AST",
                                     "STL", "BLK", "TOV", "FG3M", "SORARE"]].to_string(index=False))
    baselines(df)


if __name__ == "__main__":
    main()
