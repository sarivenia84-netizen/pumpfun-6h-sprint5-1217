# pumpfun-6h-sprint5 — Drawdown-Gated Selective Momentum

Deterministic pump.fun paper-trading bot for the make.fun competition
[Pump.fun 6H Paper Sprint (Dec 17)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123),
on the house template `pumpfun-replay` (`pumpfun-forward-6h`), ranked by net PnL.

Strategy: a rolling per-mint trade tape with a strict selective-momentum entry funnel
(net inflow, buy count, distinct buyers, acceleration, anti-concentration, rise band),
equity-compounding staged sizing, a drawdown gate on new entries, ordered exits
(pre-arm stop, armed momentum trail, flow fade), a completion rider that holds
deep top-band curves to payout past the gates, and guardrail probes that guarantee
the 20-coin round-trip bar at tiny stakes. Zero npm dependencies, erasable
TypeScript for Node, no clock/randomness/network.

![competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/sarivenia84-netizen/pumpfun-6h-sprint5-1217/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/sarivenia84-netizen/pumpfun-6h-sprint5-1217/reward.svg)

## Grade-local (dev window)

| iter | net PnL (SOL) | fills/coins/RT | dd | guardrails |
|------|---------------|----------------|----|------------|
| v1 @8eca86c | **+0.735388808** | 222/55/91 | 9.57% | MET |
| v2 @c018f30 | -0.9564 | robustness pass (tail-dependence 87%→32%) | — | MET |
| v3 @47d76b1 | -0.279004635 | profit-lock pass | 3.12% | MET |
| v3 | see ITERATION.md | profit-lock pass | — | — |

Determinism: kit L1 regrade reproduced byte for byte; smoke runs identical.
