# Pump.fun 6H Paper Sprint Bot

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![make.fun rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Anuelss/makefun-pumpfun-6h-sprint-dec15/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![make.fun reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Anuelss/makefun-pumpfun-6h-sprint-dec15/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for the [make.fun](https://make.fun)
competition
[Pump.fun 6H Paper Sprint (Dec 15)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815),
scored by the `pumpfun-replay` template on `pumpfun-forward-6h` by net PnL.
Paper money only; no real funds are traded.

## Strategy

- **Core tier:** buy young, still-small bonding curves (real reserve
  2–12 SOL) where many distinct wallets are net-buying hard over the last
  ~300 slots, price is above launch and near its peak, short momentum is
  positive, and neither the creator nor a big seller has started dumping.
  Stake is the harness size cap (1% of real reserve), tight buy slippage so
  a spike during latency rejects for free.
- **Filler tier:** the guardrail wants a round trip on at least 20 coins in
  the 6h final window, so when the round-trip pace falls behind target,
  small 0.015 SOL trades on looser signals top the count up. Filler never
  takes the last position slot from a core signal.
- **Exits:** take-profit, trailing stop once a gain is banked, hard stop
  loss, momentum-break (big sell while held), dead-coin and time stops —
  tighter for filler trades. One round trip per coin.
- Deterministic: no network, no clock, no randomness; every decision comes
  from the harness batch and hello data.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, zero dependencies).
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` SDK shim,
  vendored unchanged.

Run by the grader as `node /bot/main.ts`, speaking the replay protocol on
stdin/stdout.

Bounty: https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815
