// Entry point: the grader runs `node main.ts` and speaks agent-fun/replay/v2 over stdio.
// The hello message carries the caps and capital; every batch of slot events is answered
// with orders (buy/sell) that fill two slots later. Strategy logic lives in strategy.ts;
// vendor/makefun-bot.ts is the kit SDK shim, vendored byte for byte.
// Fresh rewrite in this session (2026-12-15); behaviour unchanged from the verified build.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
