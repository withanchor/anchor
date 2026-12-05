/**
 * The payment server's entry point.
 *
 *   node --env-file=.env packages/mcp/src/main.ts            the test network
 *   node --env-file=.env.mainnet packages/mcp/src/main.ts    mainnet, real funds
 *
 * Everything it does is in serve.ts, and the settings are in config.ts. All
 * this file adds is where the mainnet ledger is kept: the root of this
 * repository, fixed here in code.
 */
import { HOME } from './config.ts';
import { serve } from './serve.ts';

await serve({ env: process.env, home: HOME });
