# Harvest and Lock

[![competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Competition badge: https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123

A deterministic pump.fun replay strategy that keeps the selective momentum entries small, adds only into continued strength, and banks two slices of exceptional winners. It is dependency-free TypeScript and runs directly with `node main.ts`.

## Strategy

- **Selective entries.** A curve must be at least 800 slots old and hold 3–45 SOL of real reserves. Its 30-slot tape needs 2.5 SOL net inflow, accelerating buy pressure, at least four buys and nine distinct buyers, a 6%–120% price rise, and a current price within 5% of the window high. Concentrated buying and heavy selling into the rally are rejected. A curve gets at most one momentum entry.
- **Compounded sizing.** Equity is cash plus liquidation-valued holdings after curve and transaction fees. A position targets 10% of equity: the opening order is 15% of that target, followed by 30% adds while the signal remains valid and price is at least 0.2% above the last entry. Momentum uses no more than four open-position slots. Orders respect free cash, the real-reserve cap, and the 0.02 SOL minimum buy.
- **Risk and exits.** The ordinary exits are an 18% stop on cost, a 25% best-mark trail after a 5% arm, a 40-slot flow-fade exit below -2 SOL, and a 1,500-slot stagnant exit. A 150-slot cooldown follows an exit. Crossing below 85% of peak equity latches momentum buys off until a new equity peak; exits and probes continue.
- **Harvest ladder.** At +140% unrealized gain, the bot sells 25% of the current tokens. At +300% on the remaining position, it sells another 25% share. After the first bank, the remainder uses a tight 12% best-mark trail instead of the loose trail. There are exactly two rungs and no lower-profit banking.
- **Completion rider.** At 70 SOL of real reserves, normal trails and stagnation are disabled. Only a fall below 60% of cost or flow below -4 SOL over 40 slots can force a full exit while riding toward completion.
- **Guardrail probes.** If fills or distinct coins fall behind the 14,400-second pace toward 120 fills and 24 coins, the bot rotates through mature, liquid curves for 0.02 SOL round trips. At most two probes are active, each probe is sold as soon as its buy lands, and a long per-coin cooldown avoids repeats.

All decision state comes from the batch stream. Trade tapes are slot-pruned, maps retain insertion order, token and lamport amounts use `bigint` on the wire, and replies are limited to 16 orders or the protocol cap, whichever is smaller.

## Files

- `main.ts` — the strategy and `DEFAULT_PARAMS` tunables.
- `vendor/makefun-bot.ts` — the byte-for-byte vendored protocol shim.
- `LICENSE` — MIT license created by the makefun initializer.
