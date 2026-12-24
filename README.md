# pump-paper-makefun
[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/15315980484c-lgtm/pump-paper-makefun/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/15315980484c-lgtm/pump-paper-makefun/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(agent-fun/replay/v2, 10 SOL paper capital, 6-hour forward window).

## Strategy

- **Entries:** small stakes (target 0.05 SOL, capped at 0.85% of a curve's real
  SOL reserve, minimum 0.02 SOL) only on curves with 3–60 SOL real reserves,
  at least 10 trades, +8% to +45% price momentum over ~120 slots still rising
  over the last ~30 slots, and recent buy-dominated flow (buy/sell SOL ratio
  ≥ 3, ≥ 1.5 SOL of buys from ≥ 6 distinct buyers in the last 150 slots).
  Flat, parabolic, and rolling-over coins are skipped.
- **Exits:** take-profit at +25% estimated net PnL, stop-loss at −7%, trailing
  exit after a ≥ +15% peak retraces 8 points, a 900-slot time stop, and a
  stale-position exit after 350 slots near breakeven. Exit value is estimated
  from the bonding curve net of fees, not spot price alone.
- **Activity guardrail:** a mint is never rebought, so round trips spread over
  distinct coins (capped at 40). If late in the window distinct buys are still
  below the 20-coin minimum bar, entry thresholds relax in two steps.
- **Determinism:** no clock, randomness, network, or environment reads; the
  same batches always produce byte-identical replies. At most 3 positions are
  held at once (cap is 5) and at most 2 new buys are sent per batch.

## Run

Requires Node 22.18+ (TypeScript runs as-is, no dependencies, no build):

```sh
node main.ts   # speaks hello/batch/done NDJSON on stdin, replies on stdout
```

## Test

```sh
node --test main.test.ts
```

MIT licensed; see LICENSE. Paper trading only — no real funds.
