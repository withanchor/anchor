/**
 * Command line entry point.
 *
 *   npm run policy -- create --asset USDC --max-per-payment 10000 --max-total 50000 \
 *                            --destination 0x... --expires-in 1h
 *   npm run policy -- show --policy .anchor/policy.json --public-key .anchor/public-key.pem --decimals 6
 *   npm run ledger -- check demo.ledger.jsonl
 */
import { runLedger } from './ledger.ts';
import { runPolicy } from './policy.ts';

const [command, ...rest] = process.argv.slice(2);
const io = { out: (line: string) => console.log(line), err: (line: string) => console.error(line) };
if (command === 'policy') {
  process.exit(runPolicy(rest, io));
} else if (command === 'ledger') {
  process.exit(runLedger(rest, io));
} else {
  console.error('usage: policy <create|show> ...   (run "policy" with no arguments for the options)');
  console.error('       ledger check <file> [--network <id>]');
  process.exit(2);
}
