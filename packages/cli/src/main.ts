#!/usr/bin/env node
/**
 * Command line entry point.
 *
 *   withanchor init
 *   withanchor policy create --asset USDC --max-per-payment 10000 --max-total 50000 \
 *                            --destination 0x... --expires-in 1h
 *   withanchor policy show --policy .anchor/policy.json --public-key .anchor/public-key.pem --decimals 6
 *   withanchor signer
 *   withanchor fetch http://localhost:4021/report --max 0.01
 *   withanchor approve <payment id>
 *   withanchor ledger check demo.ledger.jsonl
 *   withanchor mcp --env /path/to/project/.env
 *   withanchor mcp install cursor
 *
 * The command is `withanchor`, the one `bin` of `@withanchor/cli`, so that
 * `npx @withanchor/cli <command>` runs it without installing it. Not `anchor`:
 * that name on npm is an unrelated package, and a Solana development tool
 * installs a command of that name. In this repository `npm run withanchor --`
 * is the same.
 */
import { Interrupted, isTerminal, readLine, readSecret } from '@withanchor/signer';
import { runCli } from './cli.ts';
import { runSignerProcess } from './signer-process.ts';

try {
  process.exitCode = await runCli(process.argv.slice(2), {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    // A passphrase is typed at a terminal, by a person, and comes from nowhere else.
    terminal: isTerminal(),
    secret: readSecret,
    line: readLine,
    env: process.env,
    cwd: process.cwd(),
    signer: runSignerProcess,
    // The payment server holds no key, so it runs in this process. It is loaded only when asked for.
    serveMcp: async (env, folder) => {
      process.chdir(folder);
      const { serve, HOME } = await import('@withanchor/mcp');
      await serve({ env, home: HOME });
      return Number(process.exitCode ?? 0);
    },
  });
} catch (error) {
  // Ctrl-C at a prompt. Anything else is the command's own to report.
  if (!(error instanceof Interrupted)) throw error;
  console.error('withanchor: stopped');
  process.exitCode = 1;
}
