/**
 * Run the benchmark of sellers and write bench/seller-results.md and
 * bench/seller-results.json.
 *
 *   npm run bench:sellers                       200 purchases for each seller, seed 1
 *   npm run bench:sellers -- --purchases 50     fewer
 *   npm run bench:sellers -- --seed 7           another schedule
 *   npm run bench:sellers -- --out <folder>     write the two files somewhere else
 *
 * Offline. It uses no wallet of yours, reads no `.env` and touches no
 * network: the facilitator and the chain are fakes inside this process,
 * and each seller is a process on this machine that the run starts and
 * kills.
 */
import { fileURLToPath } from 'node:url';
import { renderSellers, runSellerBenchmark, writeSellerResults } from './sellers.ts';

const args = process.argv.slice(2);
const option = (name: string) => {
  const at = args.findIndex((arg) => arg === name || arg.startsWith(`${name}=`));
  return at < 0 ? undefined : args[at]!.includes('=') ? args[at]!.slice(name.length + 1) : args[at + 1];
};
const whole = (name: string, fallback: number) => {
  const given = option(name);
  if (given === undefined) return fallback;
  if (!/^[1-9]\d*$/.test(given)) throw new Error(`${name} must be a whole number above zero, got ${given}`);
  return Number(given);
};

const seed = option('--seed') ?? '1';
const purchases = whole('--purchases', 200);
const out = option('--out') ?? fileURLToPath(new URL('.', import.meta.url));

const started = Date.now();
let shown = 0;
const results = await runSellerBenchmark({
  seed,
  purchases,
  onProgress: (seller, done, of) => {
    // A line every tenth of the way, so a long run shows it is alive.
    const tenth = Math.floor((done * 10) / of);
    if (done !== of && tenth === shown) return;
    shown = done === of ? 0 : tenth;
    console.error(`${seller}: ${done} of ${of} purchases`);
  },
});
writeSellerResults(out, results);

console.log(renderSellers(results).split('\n').slice(0, 12).join('\n'));
console.log(`\n${Math.round((Date.now() - started) / 1000)} s. Written to ${out}`);
