#!/usr/bin/env node
/**
 * Command line entry point.
 *
 *   anchor init
 *   anchor policy create --asset USDC --max-per-payment 10000 --max-total 50000 \
 *                        --destination 0x... --expires-in 1h
 *   anchor policy show --policy .anchor/policy.json --public-key .anchor/public-key.pem --decimals 6
 *   anchor signer
 *   anchor fetch http://localhost:4021/report --max 0.01
 *   anchor approve <payment id>
 *   anchor ledger check demo.ledger.jsonl
 *
 * In this repository `anchor` is `npx anchor`, or `npm run anchor --`.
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
  });
} catch (error) {
  // Ctrl-C at a prompt. Anything else is the command's own to report.
  if (!(error instanceof Interrupted)) throw error;
  console.error('anchor: stopped');
  process.exitCode = 1;
}
