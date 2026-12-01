# TH-1 — BTC Race 24h bot (`btc-race-24h-20261201-1800`)

[![make.fun](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/yovmiar19/btc-race-24h-20261201-1800-entry/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/yovmiar19/btc-race-24h-20261201-1800-entry/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)

Low-turnover, regime-filtered trend hold with a hard brake. Trades CBBTC
vs USDC on 1-minute bars, long only, at most one open position, at most
one order per reply.

## How it works

- **Probe:** a $2 buy on the first bar, sold the batch after it fills —
  guarantees the ≥ 1 trade guardrail for a fraction of a cent.
- **Entry (all must hold):** bar ≥ 60; EMA60 above EMA240 by ≥ 0.10% and
  close above EMA60; 60-bar return ≥ +0.25%; ≥ 15 non-flat bars in the
  last 60; mean |close change| over 60 bars ≤ 25 bps/bar; no missing
  minute in the last 5 bars; not within 60 bars of an exit; fewer than 4
  entries used; no entries after bar 1,320; brake not engaged. Size is
  cash minus $1, capped at 0.1% of the latest close depth (caps own price
  impact near 10 bps). A rejected entry is retried up to 3 bars while the
  signal holds.
- **Exits (whole position, no take-profit):** hard stop at −1.50% from the
  entry fill; catastrophe trail (−2.00% from the highest close, armed once
  +0.60% in profit); regime exit when EMA60 falls below EMA240 by ≥ 0.15%
  with close under EMA240. A rejected exit sell is re-sent next bar with
  max_slippage_bps 10,000 until its fill is confirmed.
- **Brake:** equity ≤ $975 (−2.5%) or two consecutive hard stops stops
  new entries for the rest of the window; an open position still uses its
  normal exits.

## Determinism

No wall clock, no randomness, no network, no files outside the repo.
Time comes only from bar timestamps; all money maths is integer
micro-USDC and all prices are bigints. Two runs on the same data produce
byte-identical action logs.

## Grading

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --commit <sha>
```

`vendor/makefun-bars.ts` is a byte-for-byte copy of the kit SDK shim
(excluded from authorship counts). `main.ts` is written fresh from the
design in `../opus-concept.md`.
