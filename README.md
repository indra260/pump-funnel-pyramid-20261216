# Pump Funnel Pyramid — 6H Paper Sprint (Dec 16)

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/indra260/pump-funnel-pyramid-20261216/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/indra260/pump-funnel-pyramid-20261216/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

Deterministic paper-trading bot for the make.fun pump.fun 6-hour replay.

Strategy: probe only fresh curves whose early buy flow is broad, heavy and
still accelerating; judge each probe within a short window and cut anything
without follow-through; pyramid into survivors in three rungs; exit on a
trailing stop with no fixed take-profit, so the right tail pays for a
tightly capped funnel of small, fast-cut losses.

- Entrypoint: `main.ts` (Node 22+, zero dependencies)
- Deterministic: no clock, no randomness, no environment reads
- Paper money only; no real funds are traded
