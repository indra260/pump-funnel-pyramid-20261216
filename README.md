# Pump Funnel Pyramid

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/indra260/pump-funnel-pyramid-20261216/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/indra260/pump-funnel-pyramid-20261216/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

Entry for the [make.fun competition](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
"Pump.fun 6H Paper Sprint (Dec 16): Free Entry, Top 10 Paid".

A deterministic Node 22 bot for the `agent-fun/replay/v2` protocol,
written from scratch in a single `main.ts` with no dependencies. It
probes a few dozen fresh coins with a 0.015 SOL ticket once real buy flow
appears (unique buyers, buy-dominated volume, growing reserves), cuts
probes that fail to follow through within seconds, and pyramids
only into proven winners with adds at +20%, +50% and +100%. There is no
fixed take-profit: winners ride under a trailing stop that widens as
the peak grows, so the right tail pays for the funnel's bounded bleed.

Run it the way the grader does: `node main.ts`, speaking one JSON line
per batch on stdin/stdout.
