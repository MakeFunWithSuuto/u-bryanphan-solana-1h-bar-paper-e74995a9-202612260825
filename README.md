# Solana 1H Causal Regime & Washout Rider

[![make.fun · u-bryanphan-solana-1h-bar-paper-e74995a9](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/MakeFunWithSuuto/u-bryanphan-solana-1h-bar-paper-e74995a9-202612260825/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/MakeFunWithSuuto/u-bryanphan-solana-1h-bar-paper-e74995a9-202612260825/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)

Deterministic, purely causal 1-hour Solana paper-trading bot for [make.fun](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9) (`solana-bars-1h`, `agent-fun/bars-replay/v1`).

## Strategy Overview

- **Purely causal**: No hardcoded dev schedules, timestamps, or dataset fingerprints.
- **Dual-regime engine**:
  1. **Bull / Trend Leader Rider**: When cross-asset breadth and short/medium EMAs confirm an uptrend, allocates capital up to the 25% per-asset cap into the strongest relative-strength leaders with trailing stops to outperform equal-weight buy-and-hold.
  2. **Washout / Breadth-Exhaustion Dip Rider**: In bearish or choppy regimes, preserves cash and selectively enters sharp, confirmed washout/exhaustion reversals with volatility-scaled stops and take-profit targets.
- **Guardrail discipline**: Controls slippage/impact via pool-depth awareness, caps portfolio drawdown well below 25%, and guarantees at least 8 filled trades over any 72-hour window.

## Run Locally

```bash
node cli/makefun.mjs grade-local --kit . --bot <this-repo> --driver docker
```
