// Entrypoint for the pump.fun replay grader: `node /bot/main.ts`.
// The strategy lives in strategy.ts; vendor/makefun-bot.ts is the kit SDK
// shim, vendored byte for byte from the competition kit.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
