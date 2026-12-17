// Entry point: wire the burst-core + pace-probe strategy to the replay SDK.
// Deterministic: no clock, environment, or randomness is read here.
import { runBot } from './vendor/makefun-bot.ts';
import { makeStrategy } from './strategy.ts';

await runBot(makeStrategy());
