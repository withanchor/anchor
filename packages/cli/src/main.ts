/**
 * Command line entry point.
 *
 *   npm run policy -- create --asset USDC --max-per-payment 10000 --max-total 50000 \
 *                            --destination 0x... --expires-in 1h
 *   npm run policy -- show --policy .anchor/policy.json --public-key .anchor/public-key.pem --decimals 6
 */
import { runPolicy } from './policy.ts';

const [command, ...rest] = process.argv.slice(2);
if (command !== 'policy') {
  console.error('usage: policy <create|show> ...   (run "policy" with no arguments for the options)');
  process.exit(2);
}
process.exit(runPolicy(rest, { out: (line) => console.log(line), err: (line) => console.error(line) }));
