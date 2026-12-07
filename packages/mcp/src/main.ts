/**
 * The payment server's entry point.
 *
 *   node --env-file=.env.server packages/mcp/src/main.ts
 *
 * The env file is the server's own and holds no key: the server does not
 * start beside a wallet key. The wallet is held by the separate signer,
 * which a person starts in a terminal of their own (`npm run signer`).
 *
 * Everything it does is in serve.ts, and the settings are in config.ts. All
 * this file adds is where the ledgers of the networks with real funds are
 * kept: the root of this repository when run from it, and a per-user state
 * folder when installed (`fundsHomeFor` in config.ts). Fixed in code.
 */
import { HOME } from './config.ts';
import { serve } from './serve.ts';

await serve({ env: process.env, home: HOME });
