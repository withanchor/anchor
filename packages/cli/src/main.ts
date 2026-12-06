/**
 * Command line entry point.
 *
 *   npm run policy -- create --asset USDC --max-per-payment 10000 --max-total 50000 \
 *                            --destination 0x... --expires-in 1h
 *   npm run policy -- seal-key --from .anchor/signing-key.pem
 *   npm run policy -- show --policy .anchor/policy.json --public-key .anchor/public-key.pem --decimals 6
 *   npm run ledger -- check demo.ledger.jsonl
 */
import { Interrupted, isTerminal, readSecret } from '@withanchor/signer';
import { runLedger } from './ledger.ts';
import { runPolicy } from './policy.ts';

const [command, ...rest] = process.argv.slice(2);
const io = { out: (line: string) => console.log(line), err: (line: string) => console.error(line) };
if (command === 'policy') {
  // A passphrase is typed at a terminal, by a person, and comes from nowhere else.
  try {
    process.exit(await runPolicy(rest, { ...io, terminal: isTerminal(), secret: readSecret, env: process.env }));
  } catch (error) {
    // Ctrl-C at a prompt. Anything else is the command's own to report.
    if (!(error instanceof Interrupted)) throw error;
    console.error('policy: stopped');
    process.exit(1);
  }
} else if (command === 'ledger') {
  process.exit(runLedger(rest, io));
} else {
  console.error('usage: policy <create|seal-key|show> ...   (run "policy" with no arguments for the options)');
  console.error('       ledger check <file> [--network <id>]');
  process.exit(2);
}
