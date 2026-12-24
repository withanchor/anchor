/**
 * Run the double-payment benchmark and write bench/results.md and
 * bench/results.json.
 *
 *   npm run bench                         200 payments for each payer, seed 1
 *   npm run bench -- --payments 70        fewer
 *   npm run bench -- --seed 7             another schedule
 *   npm run bench -- --lanes 4            how many payments run side by side
 *   npm run bench -- --out <folder>       write the two files somewhere else
 *   npm run bench:both                    the same payments, with Anchor's
 *                                         seller in place of the official
 *                                         middleware (`--seller anchor`);
 *                                         writes results-anchor-seller.md
 *                                         and results-anchor-seller.json
 *
 * Offline. It uses no wallet of yours, reads no `.env` and touches no
 * network: the facilitator and the chain are fakes inside this process.
 */
import { fileURLToPath } from 'node:url';
import { render, renderWithAnchorSeller, runBenchmark, writeResults } from './benchmark.ts';

const args = process.argv.slice(2);
const option = (name: string) => {
  const at = args.findIndex((arg) => arg === name || arg.startsWith(`${name}=`));
  return at < 0 ? undefined : args[at]!.includes('=') ? args[at]!.slice(name.length + 1) : args[at + 1];
};
const whole = (name: string, fallback: number | undefined) => {
  const given = option(name);
  if (given === undefined) return fallback;
  if (!/^[1-9]\d*$/.test(given)) throw new Error(`${name} must be a whole number above zero, got ${given}`);
  return Number(given);
};

const seller = option('--seller') ?? 'official';
if (seller !== 'official' && seller !== 'anchor') throw new Error(`--seller must be official or anchor, got ${seller}`);
const seed = option('--seed') ?? '1';
const payments = whole('--payments', 200)!;
const out = option('--out') ?? fileURLToPath(new URL('.', import.meta.url));

const started = Date.now();
let shown = 0;
const results = await runBenchmark({
  seed,
  payments,
  lanes: whole('--lanes', undefined),
  seller,
  onProgress: (payer, done, of) => {
    // A line every tenth of the way, so a long run shows it is alive.
    const tenth = Math.floor((done * 10) / of);
    if (done !== of && tenth === shown) return;
    shown = done === of ? 0 : tenth;
    console.error(`${payer}: ${done} of ${of} payments`);
  },
  onAskAgain: (ask, count) => console.error(`anchor: ask ${ask}, for the ${count} payments it has not said it completed`),
});
writeResults(out, results);

console.log((seller === 'anchor' ? renderWithAnchorSeller(results) : render(results)).split('\n').slice(0, seller === 'anchor' ? 23 : 10).join('\n'));
console.log(`\n${Math.round((Date.now() - started) / 1000)} s. Written to ${out}`);

const { anchor, naive } = results.payers;
const clean = anchor.duplicates === 0 && anchor.paidNotRecorded === 0 && anchor.recordedPaidNothingOnChain === 0 && anchor.unknownsLeft === 0;
if (!clean) {
  console.error('\nMISMATCH: Anchor paid twice, lost track of a payment, or left one unresolved. See the table.');
  process.exitCode = 1;
}
if (results.sellerSide !== undefined && results.sellerSide.anchor.deliveredNotPaid !== 0) {
  console.error("\nMISMATCH: Anchor's seller recorded a delivery the chain shows no payment for. See the table.");
  process.exitCode = 1;
}
if (anchor.intentsCompleted < naive.intentsCompleted) {
  console.error('\nMISMATCH: Anchor completed fewer intended payments than the naive payer. See the table.');
  process.exitCode = 1;
}
