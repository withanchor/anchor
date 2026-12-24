/**
 * The compatibility page, held to the record.
 *
 * The page says what Anchor was run against and what a count of one public
 * catalogue showed. Its numbers are the ones in
 * docs/evidence/compatibility.json, its dated rows have a record behind
 * them, the survey's method and limits are printed on it word for word,
 * and neither it nor the README says more than was done.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { NETWORKS } from '@withanchor/x402';
import { LIMITS, METHOD, VERDICTS } from '../../../examples/survey/survey.ts';

const REPO = join(import.meta.dirname, '..', '..', '..');
const read = (...path: string[]) => readFileSync(join(REPO, ...path), 'utf8').replace(/\r\n/g, '\n');
const flat = (text: string) => text.replace(/\s+/g, ' ');
const PAGE = read('site', 'src', 'content', 'docs', 'compatibility.md');
const EVIDENCE = JSON.parse(read('docs', 'evidence', 'compatibility.json'));
const survey = EVIDENCE.survey;
const number = (count: number) => count.toLocaleString('en-US');
const share = (count: number, of: number) => `${((100 * count) / of).toFixed(1)}%`;
/** The cells of the table row that starts with this label. */
const row = (label: string) => {
  const line = PAGE.split('\n').find((one) => one.startsWith(`| ${label} |`));
  assert.ok(line, `the page has no row "${label}"`);
  return line.split('|').slice(2, -1).map((cell) => cell.trim());
};
const of = (...verdicts: string[]) => verdicts.reduce((sum, verdict) => sum + (survey.listings[verdict] ?? 0), 0);

test('the page is in the sidebar, after what has been run, and the README points at it', async () => {
  const { sidebar } = await import('../../../site/src/data/sidebar.ts');
  const links = sidebar.flatMap((group) => group.items.map((item) => item.link as string));
  assert.equal(links[links.indexOf('/docs/what-has-run/') + 1], '/docs/compatibility/');
  assert.match(read('README.md'), /\[Compatibility\]\(https:\/\/withanchor\.dev\/docs\/compatibility\/\)/);
  assert.match(flat(read('site', 'src', 'content', 'docs', 'what-has-run.md')), /\[Compatibility\]\(\/docs\/compatibility\/\)/);
  assert.match(flat(PAGE), /Anchor, the open-source payments engine,/, 'the first mention of the name');
});

test("the catalogue's numbers on the page are the record's, and every listing is in one row", () => {
  assert.equal(survey.failedPages, 0, 'the recorded read was whole');
  assert.equal(Object.values(survey.listings as Record<string, number>).reduce((sum, count) => sum + count, 0), survey.distinct);
  for (const verdict of Object.keys(survey.listings)) assert.ok((VERDICTS as readonly string[]).includes(verdict), `the record has a verdict the survey does not give: ${verdict}`);
  const text = flat(PAGE);
  assert.ok(text.includes(`${number(survey.distinct)} distinct listings on ${number(survey.hosts)} hosts`));
  assert.ok(text.includes(`${number(survey.hostsWithAFit)} of ${number(survey.hosts)} (${share(survey.hostsWithAFit, survey.hosts)}) have at least one listing that fits`));

  const rows: [string, number][] = [
    ['Fit as listed, GET', of('fits as listed: GET')],
    ['Fit as listed, POST', of('fits as listed: POST')],
    ['Fit only on a test network or an untested one', of('fits, but only on a test network', 'fits, but only on a network Anchor lists as untested')],
    ['Not HTTP resources', of('no: not an HTTP resource')],
    ['x402 version 1', of('no: not x402 version 2')],
    ['Another asset, scheme or transfer method', of('no: another asset or scheme, on a network Anchor lists', 'no: another transfer method', 'no: another token name or version than the contract has')],
    ['Solana only, or no network Anchor lists', of('no: Solana only', 'no: no network Anchor lists')],
    ['Another method', of('no: a method Anchor does not send', 'method not declared')],
  ];
  for (const [label, count] of rows) {
    const [shown, percent] = row(label);
    assert.equal(shown, number(count), label);
    assert.equal(percent, count / survey.distinct < 0.0005 ? '0.00%' : share(count, survey.distinct), label);
  }
  assert.equal(rows.reduce((sum, [, count]) => sum + count, 0), survey.distinct, 'the rows hold every listing once');
  // "Version 1" on the page is every listing the record has under "not version 2".
  assert.deepEqual(Object.keys(survey.versions).sort(), ['1', '2']);

  // The date on the page is the day the catalogue was read.
  assert.equal(survey.date, '2026-12-24');
  assert.match(text, /On 24 December 2026 the list of x402 resources that Coinbase publishes was read in full/);

  // What the sellers said when asked.
  const asked = Object.fromEntries(survey.askedNow.results.map((one: { method: string; asked: number; results: Record<string, number> }) => [one.method, one]));
  assert.ok(text.includes(`${asked.GET.results.priced} of ${asked.GET.asked} answered a GET with a price Anchor reads, and ${asked.POST.results.priced} of ${asked.POST.asked} a POST`));
});

test("the survey's method and limits are on the page word for word, with how to run it again", () => {
  for (const line of [...METHOD, ...LIMITS]) assert.ok(PAGE.includes(`- ${line}\n`), `the page leaves out, or changes: ${line}`);
  assert.match(PAGE, /`npm run survey`/);
  assert.equal(JSON.parse(read('package.json')).scripts.survey, 'node examples/survey/main.ts');
});

test('every dated row has a record behind it, and the one POST paid for with real funds is the price that was read', () => {
  const rows = PAGE.split('\n').filter((line) => /^\| \d{1,2} Dec 2026 \|/.test(line)).map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim()));
  assert.equal(rows.length, 7);
  const payments = EVIDENCE.entries.filter((entry: { kind: string }) => entry.kind === 'payment');
  // 24 December, both directions on a test network: four payments, each with a transaction read from the chain as a transfer of the price.
  assert.equal(payments.filter((entry: { realFunds: boolean }) => !entry.realFunds).length, 4);
  for (const direction of ["Anchor's buyer pays the official seller package", 'The official buyer client pays an Anchor seller']) {
    const made = payments.filter((entry: { direction: string }) => entry.direction === direction);
    assert.deepEqual(made.map((entry: { method: string }) => entry.method).sort(), ['GET', 'POST'], direction);
    for (const entry of made) {
      assert.equal(entry.date, '2026-12-24');
      assert.equal(entry.realFunds, false);
      assert.equal(entry.networkName, 'base-sepolia');
      assert.match(entry.transaction, /^0x[0-9a-f]{64}$/);
      assert.equal(entry.onChain.status, 'success');
      assert.equal(entry.onChain.transferUnits, entry.amountUnits);
      assert.equal(entry.onChain.finalisedWhenRead, true);
    }
  }
  assert.equal(new Set(payments.map((entry: { transaction: string }) => entry.transaction)).size, payments.length, 'each payment has a transfer of its own');
  const [toOfficial, fromOfficial] = rows;
  assert.deepEqual([toOfficial![0], toOfficial![1], toOfficial![3], toOfficial![4]], ['24 Dec 2026', 'Anchor', 'GET, POST', 'Base Sepolia, x402.org']);
  assert.match(toOfficial![2]!, /`@x402\/express` 2\.34\.0/);
  assert.match(fromOfficial![1]!, /`@x402\/core` and `@x402\/evm` 2\.34\.0/);
  assert.equal(fromOfficial![2], 'Anchor');
  for (const paid of [toOfficial!, fromOfficial!]) assert.equal(paid[5], 'Paid once each, 0.01 test USDC');
  // The versions named are the ones installed.
  for (const name of ['core', 'evm', 'express']) assert.equal(JSON.parse(read('node_modules', '@x402', name, 'package.json')).version, '2.34.0');

  // The one POST paid for with real funds: the price that was read, then paid once, to the recipient that was read.
  const quote = EVIDENCE.entries.find((entry: { kind: string }) => entry.kind === 'quote');
  assert.equal(quote.paid, false);
  const real = payments.filter((entry: { realFunds: boolean }) => entry.realFunds);
  assert.equal(real.length, 1, 'one payment with real funds, and no more');
  const [bought] = real;
  assert.deepEqual([bought.date, bought.networkName, bought.method, bought.url], ['2026-12-24', 'base-mainnet', 'POST', quote.url]);
  assert.deepEqual([bought.price, bought.amountUnits, bought.to, bought.token], [quote.asPost.price, quote.asPost.amountUnits, quote.asPost.recipient, quote.asPost.token]);
  assert.equal(bought.bodyBytes, quote.asPost.bodyBytes);
  assert.match(bought.transaction, /^0x[0-9a-f]{64}$/);
  assert.equal(bought.onChain.status, 'success');
  assert.equal(bought.onChain.transferUnits, bought.amountUnits);
  assert.equal(bought.onChain.finalisedWhenRead, true);
  assert.equal(bought.buyerRecord.delivered, true);
  // Under a rule for that one payment, and within the hard caps.
  assert.deepEqual([bought.rule.maxPerPaymentUnits, bought.rule.maxTotalUnits, bought.rule.destinations], [bought.amountUnits, bought.amountUnits, [bought.to]]);
  assert.ok(BigInt(bought.amountUnits) <= 100_000n);
  const exa = rows.find((cells) => cells[2]!.startsWith('Exa'))!;
  assert.deepEqual([exa[0], exa[3], exa[4], exa[5]], ['24 Dec 2026', bought.method, 'Base, real funds', `Paid once, ${bought.price} USDC`]);
  assert.match(flat(PAGE), /One POST has been paid for with real funds, once\./);
  assert.match(flat(read('site', 'src', 'content', 'docs', 'what-has-run.md')), /One POST has been paid for with real funds, once\./);

  // The earlier rows rest on the records of their days.
  const evidence = readdirSync(join(REPO, 'docs', 'evidence'));
  for (const file of ['sales.json', 'social-sales.json', 'base-mainnet.json']) {
    assert.ok(evidence.includes(file));
    assert.ok(PAGE.includes(`\`${file}\``));
  }
  const sales = JSON.parse(read('docs', 'evidence', 'sales.json'));
  assert.equal(sales.date, '2026-12-14');
  assert.equal(sales.network.name, 'base-sepolia');
  assert.equal(sales.runs.filter((run: { status: string; facilitator: string }) => run.status === 'done' && run.facilitator === 'https://x402.org/facilitator').length, 2);
  const social = JSON.parse(read('docs', 'evidence', 'social-sales.json'));
  assert.equal(social.date, '2026-12-16');
  assert.equal(social.seller.facilitator.use, 'payai');
  assert.deepEqual(social.sales.map((sale: { network: { name: string }; delivered: boolean }) => [sale.network.name, sale.delivered]), [['base-mainnet', true], ['base-sepolia', true], ['base-sepolia', true]]);
  assert.equal(social.alsoThatDay.length, 1, 'and one on Base that was paid and not delivered');
  const first = JSON.parse(read('docs', 'evidence', 'base-mainnet.json'));
  assert.deepEqual([first.date, first.amount, first.state], ['2026-12-07', '0.005', 'completed']);
  assert.match(first.seller, /^CoinGecko/);
  const coingecko = rows.find((cells) => cells[2]!.startsWith('CoinGecko'))!;
  assert.deepEqual([coingecko[0], coingecko[4], coingecko[5]], ['7 Dec 2026', 'Base, real funds', 'Paid once, 0.005 USDC']);
});

test("what the page says of the buyer is what the code's network list says", () => {
  const text = flat(PAGE);
  const proven = Object.values(NETWORKS).filter((network) => network.support === 'proven').map((network) => network.name);
  assert.deepEqual(proven, ['base-mainnet'], 'the page names Base as the one network with a real payment on record');
  assert.match(text, /Base, with a real payment on record, and Base Sepolia for tests\./);
  const untested = Object.values(NETWORKS).filter((network) => network.support === 'untested').map((network) => network.name);
  assert.deepEqual(untested, ['arbitrum-one', 'optimism', 'avalanche', 'polygon', 'ethereum']);
  assert.match(text, /Arbitrum One, Optimism, Avalanche, Polygon and Ethereum are \[listed and untested\]/);
});

test('"pays" is said only of what was paid, on the page, in the README and on the first page of the docs', () => {
  const fits = of('fits as listed: GET', 'fits as listed: POST');
  const percent = Math.floor((100 * fits) / survey.distinct);
  assert.ok(flat(PAGE).includes(`"${percent}% of the listings in Coinbase's x402 catalogue fit what Anchor's buyer sends and signs, as listed on 24 December 2026."`));
  assert.match(flat(PAGE), /"Pays" is said only of what was paid\./);
  const said = [read('README.md'), read('site', 'src', 'content', 'docs', 'index.mdx'), read('site', 'public', 'SKILL.md'), PAGE.slice(0, PAGE.indexOf('## What may be said'))].map(flat);
  for (const text of said) {
    assert.doesNotMatch(text, /pays? (any|every|all) x402|compatible with (any|every|all)|works with (any|every|all) x402|\d+% of (x402 )?(sellers|services|APIs)/i);
    // One payment was made. It is not a claim about the seller in general.
    assert.doesNotMatch(text, /\b[Pp]ays? Exa\b|works with Exa/);
  }
});
