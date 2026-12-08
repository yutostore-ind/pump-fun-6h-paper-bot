# Pump.fun 6H Paper Bot — selective launch sniper

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/yutostore-ind/pump-fun-6h-paper-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/yutostore-ind/pump-fun-6h-paper-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

Entry for [Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) on make.fun — a deterministic paper-trading bot on the `pumpfun-replay` template (`pumpfun-forward-6h`, ranked by `net_pnl`), trading 10 SOL of paper money over a 6-hour pump.fun replay.

## The bot

A selective launch sniper: it only buys a coin in its first 3 slots, and only when the launch already looks organic — at least 2 SOL of real reserves, at least 3 trades, exactly 2 distinct non-creator buyers, the creator's own buy under 2.5 SOL, no dev sell, no single large sell. Stake is 0.05 SOL per coin. Exits are fast: +60% take-profit, −12% stop-loss, a 5-slot hold cap, or the moment the creator sells.

Why so picky: most pump.fun launches lose money after fees (95 bps protocol + 30 bps creator each way, plus a 105k-lamport tx fee per order). On the kit dev window the unfiltered sniper loses ~0.49 SOL over 353 coins; this filter cuts it to 39 coins and ~−0.05 SOL with a 0.9% max drawdown. Full sweep notes in [STRATEGY.md](STRATEGY.md).

## How to run

Requires Node 22.18 or later (the grader runs Node 22.23.4):

```sh
node main.ts
```

It speaks `agent-fun/replay/v2` on stdin/stdout (hello, batch, done). No network, no secrets, no randomness — the same batches always produce the same orders.

## Local backtest

```sh
node tools/sim.ts --kit <kit dir>
```

On the kit dev window: net −0.047 SOL, 231 fills, 39 coins, max drawdown 0.009. See [STRATEGY.md](STRATEGY.md) for the full sweep.

## License

MIT — see [LICENSE](LICENSE).
