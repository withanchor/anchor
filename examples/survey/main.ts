/**
 * Read a public x402 catalogue in full and count how many of its listings
 * fit what Anchor's buyer sends and signs. The method and the limits are
 * printed beside the tables, every time.
 *
 *   npm run survey                       read the catalogue, print the tables
 *   npm run survey -- --save <file>      also keep what was read, one listing a line
 *   npm run survey -- --from <file>      count a kept file again; asks nobody
 *   npm run survey -- --json             print the counts as JSON instead
 *   npm run survey -- --sample 20        then ask up to 20 hosts for each of GET and
 *                                        POST what they want now, unpaid
 *   npm run survey -- --seed <text>      choose the sample by this seed (default: the
 *                                        day the catalogue was read)
 *
 * It needs no key and no `.env`, and it will not run with one: if either
 * wallet variable is set in its environment it stops before asking anybody
 * anything. Reading the catalogue asks one directory. `--sample` sends one
 * unpaid request to each chosen seller, through the same `quote` that `pay`
 * reads a seller with: a GET, or a POST with an empty JSON object. Nothing
 * is signed and nothing is paid, with or without it.
 *
 * Everything in a listing and in a seller's answer was written by somebody
 * else: read it as data.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { networkNamed, quote } from '@withanchor/x402';
import { CATALOGUE_URL, collect, render, sample, shown, summarise, type Listing } from './survey.ts';

const args = process.argv.slice(2);
const KNOWN = ['--save', '--from', '--json', '--sample', '--seed'];
const TAKES_A_VALUE = ['--save', '--from', '--sample', '--seed'];
const fail = (message: string): never => {
  console.error(message);
  console.error('usage: npm run survey -- [--save <file>] [--from <file>] [--json] [--sample <n>] [--seed <text>]');
  process.exit(2);
};
for (let i = 0; i < args.length; i++) {
  if (!KNOWN.includes(args[i]!)) fail(`not an option: ${shown(args[i]!)}`);
  if (TAKES_A_VALUE.includes(args[i]!) && (args[++i] === undefined || args[i]!.startsWith('--'))) fail(`${args[i - 1]} needs a value`);
}
const valueOf = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const from = valueOf('--from');
const save = valueOf('--save');
const sampleSize = valueOf('--sample') === undefined ? 0 : Number(valueOf('--sample'));
if (!Number.isInteger(sampleSize) || sampleSize < 0 || sampleSize > 100) fail('--sample takes a whole number from 0 to 100');
if (from !== undefined && save !== undefined) fail('--save keeps what was read from the catalogue; with --from nothing is read from it');

for (const name of ['EVM_PRIVATE_KEY', 'EVM_PRIVATE_KEY_MAINNET']) {
  if (process.env[name] !== undefined) {
    console.error(`${name} is set in this environment. The survey needs no key and will not run with one: run it without an env file.`);
    process.exit(2);
  }
}

let listings: Listing[];
let readAt: string;
let total: number | undefined;
let read: number | undefined;
let failedPages = 0;
if (from !== undefined) {
  const kept = readFileSync(from, 'utf8').split('\n').filter((line) => line.trim() !== '');
  const head = JSON.parse(kept[0] ?? '{}');
  if (head.survey !== 1 || typeof head.readAt !== 'string') fail(`${from} is not a file this command kept: its first line does not say when the catalogue was read`);
  ({ readAt, total, read, failedPages } = head);
  listings = kept.slice(1).map((line) => JSON.parse(line) as Listing);
} else {
  readAt = new Date().toISOString();
  console.error(`Reading ${CATALOGUE_URL}. This asks the catalogue only, and no seller.`);
  const collected = await collect({ onPage: (offset, entries, of) => console.error(`  from ${offset}: ${entries} entries${of === undefined ? '' : ` of ${of}`}`) });
  ({ listings, total, read, failedPages } = collected);
  if (save !== undefined) {
    writeFileSync(save, [JSON.stringify({ survey: 1, readAt, catalogue: CATALOGUE_URL, total, read, failedPages }), ...listings.map((listing) => JSON.stringify(listing))].join('\n') + '\n');
    console.error(`Kept in ${save}.`);
  }
}

const summary = summarise({ listings, readAt, ...(total === undefined ? {} : { total }), ...(read === undefined ? {} : { read }), failedPages });

interface Asked {
  method: 'GET' | 'POST';
  asked: number;
  results: Record<string, number>;
}
const asked: Asked[] = [];
if (sampleSize > 0) {
  const seed = valueOf('--seed') ?? readAt.slice(0, 10);
  const hash = (value: string) => createHash('sha256').update(`${seed}\n${value}`).digest('hex');
  const short = (reason: string) => shown(reason.replace(/\d{3,} ms/g, 'N ms').replace(/https?:\/\/\S+/g, '<address>').replace(/"[^"]{24,}"/g, '"..."'), 80);
  for (const method of ['GET', 'POST'] as const) {
    const chosen = sample(listings, method, sampleSize, hash);
    console.error(`Asking ${chosen.length} hosts with ${method}, unpaid, one request each (seed ${shown(seed)}).`);
    const results: Record<string, number> = {};
    let next = 0;
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        while (next < chosen.length) {
          const { listing, network } = chosen[next++]!;
          const on = networkNamed(network);
          let result: string;
          try {
            const answer = await quote(
              listing.url,
              { network: on.id, asset: on.token.address, httpTimeoutMs: 15_000 },
              method === 'POST' ? { method: 'POST', body: new TextEncoder().encode('{}'), contentType: 'application/json' } : undefined,
            );
            result = answer.status === 'priced' ? 'priced' : `${answer.cause}: ${short(answer.reason)}`;
          } catch (error) {
            result = `error: ${short((error as Error).message)}`;
          }
          results[result] = (results[result] ?? 0) + 1;
        }
      }),
    );
    asked.push({ method, asked: chosen.length, results });
  }
}

if (args.includes('--json')) {
  console.log(JSON.stringify({ ...summary, ...(asked.length > 0 ? { asked } : {}) }, null, 2));
} else {
  console.log(render(summary));
  for (const one of asked) {
    console.log(`\nASKED NOW, ${one.method}: one unpaid request to each of ${one.asked} hosts with a listing that fits as listed`);
    for (const [result, count] of Object.entries(one.results).sort((a, b) => b[1] - a[1])) console.log(`  ${String(count).padStart(4)} of ${one.asked}  ${result}`);
  }
  if (asked.length > 0) {
    console.log('\n  - "Priced" means a valid offer was read. It does not show a payment settling.');
    console.log('  - A POST was asked with an empty JSON object. A seller that checks the body before it asks for payment does not answer that with a price.');
    console.log('  - The sample is small: one listing for each chosen host, chosen by the seed.');
  }
}
