# Steady Meridian FX — predicted-forex-week-01

[![make.fun](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/adzinsyariif/predicted-forex-week-01-entry/rank.svg)](https://make.fun/bounty/predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/adzinsyariif/predicted-forex-week-01-entry/reward.svg)](https://make.fun/bounty/predicted-forex-week-01)

Low-variance forex trend bot for the make.fun
[predicted-forex-week-01](https://make.fun/bounty/predicted-forex-week-01)
race on predicted.gg, scored by annualized MPPM (gamma = 10).

## Strategy

- Pairs: EUR-USD, GBP-USD, AUD-USD, USD-CAD, USD-CHF (Kraken-listed FX on predicted.gg).
- Signal: EMA(12) vs EMA(48) gap blended with 24h momentum, seeded from Kraken
  public hourly OHLC so there is no long warmup after a restart.
- Sizing for gamma = 10: at most ~2.5% of equity per pair, ~10% gross ceiling,
  conviction-scaled, long or short with the trend.
- Anti-churn: rebalance only when the target moves by at least 0.15% of equity.
- Daily loss lock around -0.35%: flatten and stop for the rest of the NY day.
- Quantities floored to each instrument's `qty_increment` and checked against
  `min_qty` from `GET /v1/instruments?asset_class=fx`; every race order is
  tagged `mf1.<commit8>.<n>` and stays in `asset_class: "fx"`.

## Run

```sh
AGENT_FILE=/path/to/agent.json COMMIT8=<first8-of-commit> \
STATE_FILE=/path/to/steady-meridian-state.json node node/bot.mjs
```

`DRY_RUN=1 node node/bot.mjs --once` prints one planned cycle without ordering.
Bind receipt: `AGENT_FILE=... MAKEFUN_ACCOUNT_ID=... node node/bind.mjs`
writes `PREDICTED.json` at the repo root. `main.ts` is the sandbox entrypoint
that copies `PREDICTED.json` to `/output/PREDICTED.json`. No secrets in repo.
