# Pump Funnel Pyramid

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/indra260/pump-funnel-pyramid-20261216/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/indra260/pump-funnel-pyramid-20261216/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

Deterministic paper-trading bot for the make.fun pump.fun 6-hour replay
(`agent-fun/replay/v2`, NDJSON over stdio, `main.ts`, no dependencies).

## Strategy

Pump.fun P&L lives in the right tail, so the bot trades a wide but
strictly gated funnel:

- **Gate before probe** — a curve must show at least 30 trades, 16
  distinct buyers, 11 SOL of cumulative buy volume, 2.5 SOL of fresh
  buy flow inside the last 160 slots, sells under 45% of flow, and a
  trade within the last 30 slots.
- **Small probes** — 0.015 SOL per mint, at most 32 mints, each mint
  probed at most once, at most 5 open positions.
- **Fast judge** — a probe that is not up at least 5% after 60 slots
  is cut; a hard stop at -28% caps losers.
- **Pyramid into strength** — adds of 0.05 / 0.08 / 0.12 SOL at
  +15% / +40% / +80% versus the probe entry price, each sized under
  the 1%-of-real-reserve order cap.
- **Trailing exit, no fixed take-profit** — an 18% trail below the
  peak price (17% once the peak passes +100%) lets runners run.

## Local validation

Graded with the competition kit's `grade-local` on the dev window:
net +0.625 SOL, +0.548 SOL at double fees, 30 mints / 82 fills,
max drawdown 1.58%, guardrails met, byte-identical action log across
repeated runs.
