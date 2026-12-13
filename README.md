# pump-paper-replay-1213

Deterministic paper-trading bot for the make.fun `pumpfun-replay/v2` harness
(agent-fun/replay/v2): 10 SOL paper capital on a 6-hour Pump.fun bonding-curve
replay, ranked by net PnL. Paper money only; no real funds are traded.

## Strategy

Dip entries on liquid curves: a coin that pulled back 30–70% from its recent
(2500-slot) high, still holds 15–70 SOL of real reserve, is at least 250 slots
old, and is taking in at least 3 SOL of net inflow over the last 40 slots from
at least 4 distinct buyers. Positions start at 0.2 SOL and pyramid in 0.25 SOL
adds (only while in profit and net flow stays positive) up to 1.5 SOL, always
inside the harness caps from the hello message (max 5 open positions, each buy
at most 1% of the curve's real reserve). Exits sell the whole position on a
15% take profit, an 18% stop loss, an 8% trailing stop once up 3%, a flow
fade, a whale sell, or after 300 slots.

Guardrail pacing: the bot tracks coins with a filled buy of at least 0.01 SOL
against elapsed block time and opens tiny 0.015 SOL probe round trips on
liquid curves when it lags the pace toward 26 coins, so the 20-coin round-trip
minimum is met even in a quiet window.

The bot is a pure function of the batch stream — no clock, no randomness, no
network, no I/O — so repeated executions produce identical orders.

## Run

```sh
node main.ts
```

Node 22.18 or later (runs the TypeScript directly). The bot speaks the
agent-fun/replay/v2 protocol over stdio: it reads the hello message, then
answers each batch of slot events with buy/sell orders. `strategy.ts` holds
the strategy and its parameters; `vendor/makefun-bot.ts` is the kit SDK shim,
vendored byte for byte.
