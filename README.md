# Pump.fun 6h Paper Replay — One Dip Entry per Coin

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/ideallshorts-bot/pump-fun-paper-replay-6h-top10/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/ideallshorts-bot/pump-fun-paper-replay-6h-top10/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

Entry for [Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750) on [make.fun](https://make.fun): a paper-trading bot that starts with 10 SOL and trades pump.fun bonding curves on a replay of chain data, ranked on net PnL after fees, with the top 10 finishers above zero sharing the pool.

## Strategy

Earlier editions of this sprint taught the same lesson repeatedly: chasing momentum and sniping fresh launches bleed after fees, while buying deep curves after a hard fall — once buyers step back in — has fat positive tails. The other persistent loser was re-entry: second attempts on a coin that had already stopped out kept losing, so each coin gets exactly one dip entry in the whole window.

- **Dip entries** on deep curves (real reserves at least 25 SOL) that have fallen 22–42% from their 2000-slot high, with buyers returning, no whale sell in the last 10 ticks, sells not dominating recent flow, and price already bounced at least 2% off its 10-tick low — buying the turn, not the falling knife.
- **Sizing**: a moderate first clip (still capped by the 1%-of-reserve order limit), a per-coin cost ceiling so no single coin can dominate the book, pyramiding only into clear strength (liquidation value well above cost, no rollover from peak), and a total exposure cap well under the 50% drawdown guardrail. Below 7.5 SOL estimated equity, no new risk is taken.
- **Exits**: stop-loss and take-profit against cost, a trailing stop from peak liquidation value, a hard holding-time limit, and an immediate exit — plus a blacklist — when the coin's creator sells.
- **Guardrail probes**: 0.0125 SOL round trips on the most liquid curves, paced by event block time across the six-hour window, so the bot clears round trips of at least 0.01 SOL on well over 20 distinct coins with time to spare.

Caps respected: at most 5 open positions, every buy at most 97% of the 1%-of-real-reserve per-batch order cap. The bot is deterministic — no clock, no randomness, score ties broken by mint.

## Layout

- `main.ts` — the whole strategy; all tunables live in one `CFG` block.
- `vendor/makefun-bot.ts` — the make.fun replay SDK, vendored unchanged.
- Runs on Node 22.18+ with nothing to install: `node main.ts` speaks the `agent-fun/replay/v2` protocol on stdin/stdout.

## License

MIT — see [LICENSE](LICENSE).
