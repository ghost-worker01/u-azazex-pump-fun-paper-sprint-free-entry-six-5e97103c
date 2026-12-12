// Broad-Demand Doorstep — entrypoint. The grader runs `node /bot/main.ts` and speaks
// agent-fun/replay/v2 over stdin/stdout: a hello line, one batch per slot with events,
// marks and fills, and one reply of orders per batch. The vendored shim owns that wire;
// strategy.ts holds every trading decision. No network, no clock, no randomness, so the
// two graded executions produce byte-identical action logs.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
