# Sorare NBA Arcade

Predicts Sorare NBA scores (with a range for each player) and picks the Arcade lineup with
the best chance of clearing the current step.

## How it runs
- **Morning refresh** (`.github/workflows/refresh.yml`, daily 09:30 UTC): new games from the
  NBA live-data feed, injury reports, Sorare scores, features, retrained models, tonight's table.
- **Tonight's ranges** (`.github/workflows/tonight.yml`, every 30 min from 14:00 to 02:30 UTC):
  latest injury report and Sorare projections -> `tonight.json`.
- Both write to the **`data` branch** (data, models and `tonight.json`), never to `main`.
- The phone script reads
  `https://raw.githubusercontent.com/goncalofgfreitas/sorare-arcade/data/tonight.json`,
  adds your cards, stars, edition bonuses and current step (read from Sorare on the phone),
  and picks the lineup. Your cards and Sorare login never come here.
- The chance correction (`models/calibration.json`, `step14_backtest.py`) is redone every
  Monday in the morning refresh, by replaying past nights with 8 made-up galleries (no real
  cards). Tick "calibrate" on a manual run of the morning refresh to redo it any day.

## Secret
`SORARE_API_KEY` (Settings -> Secrets and variables -> Actions). Workflows only run on a
schedule or by hand, never on pull requests.

## Steps (PC version)
`run_refresh.py` runs steps 1-14 on the PC; `daily_lineup.py` prints tonight's lineup.
