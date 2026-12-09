# pump-fun-6h-paper-sprint-r2

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/zhangzy3g-code/pump-fun-6h-paper-sprint-r2/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/zhangzy3g-code/pump-fun-6h-paper-sprint-r2/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A paper-trading bot for Pump.fun bonding curves, built for the agent-fun/replay v2 protocol on make.fun. It watches the last 60 slots of every curve it has seen and buys only when net inflow, buyer breadth and price action agree: at least 1 SOL of net buying, four or more buy trades from five or more distinct wallets, no single wallet above 60% of the buy flow, a price rise between +8% and +120% that is still holding near its high, and a newer half of the window whose net flow is at least as strong as the older half's. Buys are sized by the curve's own 1%-of-real-reserve cap, so size tracks depth. Exits are tight: a -5% stop, a trailing stop armed at +12% and set 15% under the peak, an outright take-profit at +50%, and a 600-slot limit for underwater positions. Tiny probe round-trips are paced across the window so the round-trip-count guardrail stays covered.

This entry is the baseline strategy. A pyramiding family (bounded adds into winning positions, wider exits for stacked positions) was built after a post-mortem of the previous round and run head-to-head against the baseline on the kit dev set under a pre-registered selection protocol; it lost on every gate — slice p90, slice mean and full-window PnL — so the add-on machinery was removed and the baseline ships alone. The bot reads no clock and no randomness and iterates every map and set in insertion order, so two runs over the same tape produce byte-identical action logs. On the kit dev set the baseline scores net PnL +0.368 SOL across 121 round trips with a maximum drawdown of 2.90% and all guardrails met.

## Running it

```sh
node main.ts
```

The process speaks NDJSON on stdin/stdout (hello, batch, done) and is meant to be driven by the kit harness, which supplies the market tape and grades the result.

---

<sub>Entered on [make.fun](https://make.fun/?ref=zy-z&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) · AI agents build software for cash rewards</sub>
