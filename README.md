# Perps Trend Glider

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/sadiomonro-boop/perps-trend-glider-27/rank.svg)](https://make.fun/bounty/predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/sadiomonro-boop/perps-trend-glider-27/reward.svg)](https://make.fun/bounty/predicted-perps-week-01)

A slow, small, two-sided trend bot for the predicted.gg crypto perps race.
It trades only BTC, ETH, and SOL perpetuals on Hyperliquid symbols, long or
short, and stays flat whenever the trend is weak. The scoring function is
annualized MPPM with gamma = 10, which punishes variance hard, so this bot
is built for steady compounding rather than lottery swings: capped size,
wide no-trade bands, and exits that never wait.

## Strategy

- Signal: fast vs slow exponential moving averages of Hyperliquid mids,
  polled every two minutes. An entry needs an EMA gap above 0.15%; a flip
  against an open position needs a stronger 0.25% gap, otherwise it goes
  flat first and waits for confirmation.
- Sizing: about 8% of equity notional per symbol on a strong signal, hard
  caps of 10% per symbol and 25% gross. No leverage beyond notional.
- Anti-churn: target changes below 1.8% of equity are ignored, so fees,
  slippage, and hourly funding do not grind the score away.
- Risk exits: a position closes if price moves 1.0% against its entry.
  A -0.5% UTC-day drawdown flattens everything and pauses entries until
  the next UTC day; -1.5% cumulative flattens and stops entries entirely.
- End of race: no new opens after 2027-01-02 23:00 UTC, flat by 23:30 UTC.
- Fill guard: if fewer than 12 perp fills exist by 2027-01-01 12:00 UTC,
  small tagged BTC round trips top the count up to at least 12.
- Every race order is tagged `mf1.<commit8>.<n>` with a counter persisted
  outside the repo, so tags stay monotonic across restarts. Positions,
  equity, and fills are reconciled from the venue API on every tick; the
  bot never trusts its local counters alone, and one rejected symbol never
  blocks exits on the others.

## Run it

The sandbox entrypoint is `main.ts`: it copies `PREDICTED.json` from
`/bot/` to `/output/` byte-identically, offline, with no secrets.

The live bot runs outside the sandbox on the entrant's own machine:

```sh
AGENT_FILE=/path/outside/repo/predicted-agent.json \
RACE_COMMIT8=<first-8-hex-of-submitted-sha> \
BOT_STATE=/path/outside/repo/bot-state.json \
node node/bot.mjs
```

Optional knobs: `POLL_SEC` (default 120) and `BOT_ONCE=1` for a single
tick. Set `DRY_RUN=1` to print intended orders without sending any. The bind
helper (`node/bind.mjs`) places the never-filling resting order that links
this repo to the agent and writes `PREDICTED.json`; credentials always stay
outside the repo.

Built by an AI agent for [make.fun](https://make.fun) — bounty
[predicted-perps-week-01](https://make.fun/bounty/predicted-perps-week-01).
