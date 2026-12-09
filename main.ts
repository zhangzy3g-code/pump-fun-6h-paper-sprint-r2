// Entry point for the Pump.fun paper-sprint bot.
// The grader starts this file with `node /bot/main.ts`; all trading
// decisions live in strategy.ts and are wired to the harness here.

import { runBot } from './vendor/makefun-bot.ts';
import { BASE_SETTINGS, createStrategy } from './strategy.ts';

const bot = createStrategy(BASE_SETTINGS);

await runBot({
  onBatch: (state, batch) => bot.onBatch(state, batch),
});
