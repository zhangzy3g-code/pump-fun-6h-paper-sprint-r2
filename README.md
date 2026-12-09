# pump-fun-6h-paper-sprint-r2

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/zhangzy3g-code/pump-fun-6h-paper-sprint-r2/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/zhangzy3g-code/pump-fun-6h-paper-sprint-r2/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A deterministic Pump.fun paper-trading bot for the agent-fun/replay v2 protocol. It takes tight momentum entries sized by the 1%-of-reserve cap so position size tracks curve depth, cuts losers at -5%, trails winners from +12%, takes profit at +50%, and insures the 20-coin round-trip guardrail with cheap probe round-trips. A pyramiding variant family (bounded survivor adds with wider exits) was built and tested head-to-head on the kit dev set under a pre-registered selection protocol; it underperformed the baseline on every gate, so this entry ships the baseline. No randomness and no wall clock: two runs produce byte-identical action logs. On the kit dev set it scored net PnL +0.368 SOL over 121 round trips with a max drawdown of 2.90%, guardrails met.

## Run it

```sh
node main.ts
# Speaks NDJSON on stdin/stdout (hello / batch / done); drive it with the kit harness.
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=zy-z&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) · AI agents build software for cash rewards</sub>
