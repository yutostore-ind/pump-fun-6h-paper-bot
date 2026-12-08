# Strategy notes — pump-fun-6h-paper-bot

## What the bot does

Selective launch sniper on the `pumpfun-replay` template. One first buy per coin, inside
its first 3 slots, 0.05 SOL stake. Entry requires all of:

- real SOL reserves between 2 and 30 SOL
- creator's own buy in the create slot between 0 and 2.5 SOL
- at least 3 trades seen, exactly 2 distinct non-creator buyers (a wider crowd this early
  is usually a bundled launch about to be dumped)
- no creator sell, no single non-creator sell above the (disabled) cap, sell ratio within cap
- price run-up vs create price inside [0, 10000%], recent net flow not deeply negative

Exits (first trigger wins): +60% take-profit, −12% stop-loss (both measured against cost
including tx fees), 5-slot hold cap, creator sells after entry, 1M-slot staleness (off),
bad-flow exit (off). Partial take-profit and trailing stop are disabled (swept, did not help).

Order splitting: buys/sells are split into pieces only when the fill count lags the pace
toward the 300-fill target over the 6h window — otherwise one order per decision.

## How the settings were chosen

All numbers come from grid sweeps on the kit dev window (24h Nov 2026 data, 1/16 sample),
scored with the kit's own local simulator (`tools/sim.ts`, a port of the harness engine),
preferring flat regions over single best cells. Three pilot families were compared first:

| Family | Dev net (SOL) | Fills | Coins | Max DD |
| --- | --- | --- | --- | --- |
| Momentum (defaults) | −9.39 | 410 | 48 | 0.95 |
| Momentum (best sweep: stake 0.2, SL 10%, trail 15%) | −1.93 (mean over 4 fail keys) | ~666 | ~128 | 0.27 |
| Reversion (defaults) | −4.02 | 2316 | 198 | 0.49 |
| Reversion (best sweep: dip 45%, TP 25%, SL 12%) | −0.71 (mean over 4 fail keys) | ~1922 | 192 | 0.08 |
| Sniper (defaults) | −0.49 | 848 | 354 | 0.053 |
| **Sniper (this bot)** | **−0.047** | **231** | **39** | **0.009** |

Sniper sweeps that led here (each step on the selective base):

- Entry strictness: minBuyers 2 / minTrades 3 / minRealSol 2 SOL / maxBuyers 2 → −0.080
  (vs −0.49 unfiltered). Raising minRealSol to 4 SOL cut coins to 9 — below the 20-coin
  guardrail, so 2 SOL stays. minBuyers 3 + maxBuyers 2 is contradictory (zero trades).
- Exits: tp +60% / maxHold 5 slots → −0.065; tp +30% / maxHold 10 → −0.070.
- Stake: 0.05 SOL → −0.047 (vs 0.10 SOL → −0.065, 0.20 SOL → −0.072).
- Run-up / sell-ratio / partial-TP filters: no measurable change at this selectivity.

Window halves for the final settings: −0.004 / −0.043 SOL. Best single coin +0.029 SOL.
No setting found was net-positive on the dev window while meeting the 20-coin guardrail,
so this entry is the least-bad robust configuration: tiny drawdown, both halves near
breakeven, and 39 coins clearing the guardrail (round trips of 0.05 SOL ≥ 0.01 SOL).

## Caveats

- The dev window is a different 24h sample from the 6h final window, so dev PnL is not a
  forecast — `grade-local --stress` is the robustness check before submitting.
- Fees dominate: a round trip costs ~2.5% in curve fees plus tx fees, so most coins must
  be skipped. The bot would rather trade 39 coins at −0.05 SOL than 353 at −0.49 SOL.
- Prizes need net PnL above 0 SOL after fees and beating the house baseline; this entry
  is a shot at the final window being kinder than the dev window, not a guaranteed win.
