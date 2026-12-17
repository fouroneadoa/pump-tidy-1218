# pump-tidy-1218

[![competition](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/fouroneadoa/pump-tidy-1218/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/fouroneadoa/pump-tidy-1218/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

Pump.fun 6H paper-trading bot for the make.fun replay harness.

Strategy: rare, selective core entries buy the pullback band (75-95% of
the recent high) after a broad buy burst (at least 24 SOL in 60 slots,
at least 12 buyers, no dominant buyer, limited sell share) into a
mid-depth curve (24-45 SOL real reserve) whose price has not already
run more than 40% in the burst window. One small add at +12%; exits are
fast-fail, trailing stop, late trims at +40/+80/+180/+350%, a stale
time stop, and graduation trims. A block-time pace keeper adds
minimum-size (0.012 SOL) quality-filtered probes only when the
round-trip pace (distinct mints per 6h) falls behind target; probes
exit fast (take-profit, stop, or a short time stop) so their cost stays
tiny next to the core, and at most two probes run at once so core slots
stay free.

Deterministic: no clock, environment, or randomness is read. The bot
speaks the replay SDK over stdin/stdout (`main.ts` + `strategy.ts` +
vendored `vendor/makefun-bot.ts`); it writes no output files.

License: MIT (see LICENSE).
