/**
 * Runs Anchor's test seller (seller.ts) until it is stopped with Ctrl-C.
 *
 *   node --env-file=examples/test-seller/.env examples/test-seller/main.ts
 *
 * The settings are in `.env.example`, one line each. It sells for test money
 * only and does not start on a network with real funds.
 */
import { runTestSeller } from './seller.ts';

process.exitCode = await runTestSeller({ env: process.env, out: (line) => console.log(line), err: (line) => console.error(line) });
