/**
 * The pages about MPP, held to the code and to the two records of what was
 * paid (PLAN-4 task 4.11, the pages):
 *
 *   - the three pages are in the sidebar, each beside its x402 neighbour;
 *   - the numbers on them are the network list's, and the file names the
 *     seller's code uses;
 *   - what they say has run is what docs/evidence/mpp-sale.json,
 *     mpp-mppx-seller.json and mpp-payment-server.json record, and no more;
 *   - none says MPP is for real funds: no Tempo network with real funds is
 *     on the list;
 *   - the limits the owner decided to leave and document are on them.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { MPP_NETWORKS, selfPaidFeeCeiling } from '@withanchor/mpp';

const REPO = join(import.meta.dirname, '..', '..', '..');
const read = (...path: string[]) => readFileSync(join(REPO, ...path), 'utf8').replace(/\r\n/g, '\n');
const flat = (text: string) => text.replace(/\s+/g, ' ');
const doc = (name: string) => read('site', 'src', 'content', 'docs', `${name}.md`);
const BUYER = flat(doc('mpp'));
const SELLER = flat(doc('sell-mpp'));
const COMPATIBILITY = doc('mpp-compatibility');
const SALE = JSON.parse(read('docs', 'evidence', 'mpp-sale.json'));
const TO_MPPX = JSON.parse(read('docs', 'evidence', 'mpp-mppx-seller.json'));
const BY_SERVER = JSON.parse(read('docs', 'evidence', 'mpp-payment-server.json'));
const network = MPP_NETWORKS['tempo-moderato']!;
/** Units of the token as the pages write an amount: 10576 is "0.010576". */
const amount = (units: bigint | string) => {
  const text = BigInt(units).toString().padStart(network.token.decimals + 1, '0');
  return `${text.slice(0, -network.token.decimals)}.${text.slice(-network.token.decimals)}`.replace(/0+$/, '').replace(/\.$/, '');
};

test('the three pages are in the sidebar, each beside its x402 neighbour, and say what Anchor is', async () => {
  const { sidebar } = await import('../../../site/src/data/sidebar.ts');
  const links = sidebar.flatMap((group) => group.items.map((item) => item.link as string));
  assert.equal(links[links.indexOf('/docs/x402/') + 1], '/docs/mpp/', 'the MPP adapter follows the x402 adapter');
  const selling = sidebar.find((group) => group.label === 'Selling')!.items.map((item) => item.link as string);
  assert.equal(selling[selling.indexOf('/docs/sell-limits/') - 1], '/docs/sell-mpp/', "selling over MPP comes before the seller's limits");
  assert.equal(links[links.indexOf('/docs/compatibility/') + 1], '/docs/mpp-compatibility/', 'compatibility over MPP follows compatibility');
  for (const page of [BUYER, SELLER, flat(COMPATIBILITY)]) assert.match(page, /Anchor, the open-source payments engine/);
  // The x402 page of compatibility keeps its seven rows and sends a reader on for MPP.
  assert.match(doc('compatibility'), /\]\(\/docs\/mpp-compatibility\/\)/);
  assert.match(COMPATIBILITY, /\]\(\/docs\/compatibility\/\)/);
  // Each page leads to the other, and the seller's to the quickstart.
  assert.match(BUYER, /\]\(\/docs\/sell-mpp\/\)/);
  assert.match(SELLER, /\]\(\/docs\/mpp\/\)/);
  assert.match(SELLER, /\]\(\/docs\/sell\/\)/);
});

test('MPP is said to be for a test network only, on every page that names it and in the README', () => {
  assert.deepEqual(Object.values(MPP_NETWORKS).map((one) => [one.name, one.realFunds]), [['tempo-moderato', false]], 'the list holds one Tempo network, a test network');
  const pages = ['mpp', 'sell-mpp', 'mpp-compatibility', 'compatibility', 'what-has-run', 'signer', 'sell-limits', 'promise', 'status'].map(doc);
  for (const text of [...pages, read('README.md'), read('packages', 'mpp', 'README.md')].map(flat)) {
    assert.match(text, /MPP/, 'the page names MPP');
    assert.match(text, /test network/);
    assert.doesNotMatch(text, /MPP (works|runs|is live|is proven) (with|for|on) real|real (funds|OUSD) (on|over) (Tempo|MPP) (work|are paid|have been paid)|Tempo's main network is (listed|supported)/i);
  }
  for (const page of [BUYER, SELLER]) {
    assert.match(page, /No Tempo network with real funds is on the list/);
    assert.match(page, /`tempo-moderato`/);
    // It is in the beta since 0.2.0-beta.1. The first beta does not have it, and the pages say so.
    assert.match(page, /in the beta since 0\.2\.0-beta\.1: 0\.2\.0-beta\.0 does not have it/);
  }
});

test("the numbers on the buyer's page are the network list's", () => {
  const ceiling = selfPaidFeeCeiling(network);
  assert.ok(BUYER.includes(`${amount(ceiling)} ${network.token.label}`), 'the fee ceiling');
  assert.ok(BUYER.includes(`${Number(network.gas.limit).toLocaleString('en-US')} gas`), 'the gas limit');
  assert.ok(BUYER.includes('`ANCHOR_NETWORK=tempo-moderato`'));
  assert.ok(BUYER.includes('withanchor policy create --asset OUSD`'));
  assert.ok(BUYER.includes('--network tempo-moderato`'));
  // What was counted and what moved, from the record of the sale where the wallet paid the fee.
  const counted = SALE.amounts.countedUnits as string;
  const moved = BigInt(SALE.amounts.priceUnits) + BigInt(SALE.chain.feeUnits);
  assert.ok(BUYER.includes(`${amount(counted)} ${network.token.label} was counted and ${amount(moved)} left the wallet`), 'the example is the record');
});

test('what the pages say has run is what the three records hold, and each is named', () => {
  for (const record of [SALE, TO_MPPX]) {
    assert.equal(record.date, '2026-12-25');
    assert.equal(record.network.name, 'tempo-moderato');
    assert.equal(record.network.realFunds, false);
    assert.equal(record.amounts.priceUnits, '10000');
    assert.equal(record.chain.status, '0x1');
  }
  const rows = COMPATIBILITY.split('\n').filter((line) => /^\| 25 Dec 2026 \|/.test(line)).map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim()));
  assert.equal(rows.length, 3, 'one row for each record');
  const [toAnchor, toMppx, byServer] = rows;
  assert.deepEqual([toAnchor![1], toAnchor![2], toAnchor![3], toAnchor![4]], ['Anchor', 'Anchor', 'GET', 'Tempo Moderato, a test network']);
  assert.equal(toAnchor![5], 'Paid once, 0.01 test OUSD. The wallet paid the network fee');
  assert.deepEqual([toMppx![1], toMppx![3], toMppx![4]], ['Anchor', 'GET', 'Tempo Moderato, a test network']);
  assert.equal(toMppx![2], `The reference SDK's seller, \`mppx\` ${TO_MPPX.setup.sdk.version}`);
  assert.equal(toMppx![5], 'Paid once, 0.01 test OUSD. The seller paid the network fee');
  // The third row is the run through the payment server: four cases, three transactions, one payment failed.
  assert.deepEqual([byServer![1], byServer![2], byServer![3], byServer![4]], ['Anchor, through the payment server', 'Anchor', 'GET', 'Tempo Moderato, a test network']);
  assert.equal(byServer![5], 'Paid three times, 0.01 test OUSD each: plainly, with the answer lost, and with the server killed. A fourth, never sent, ended `failed`. The wallet paid the network fee');
  assert.equal(BY_SERVER.date, '2026-12-25');
  assert.equal(BY_SERVER.network.realFunds, false);
  assert.equal(BY_SERVER.chain.transactions.length, 3);
  assert.deepEqual(BY_SERVER.cases.map((one: { buyerLedger: { to: string }[] }) => one.buyerLedger.at(-1)!.to), ['completed', 'completed', 'completed', 'failed']);
  for (const tx of BY_SERVER.chain.transactions) assert.equal(tx.feePayer.toLowerCase(), tx.from.toLowerCase());
  // The fee forms in the rows are the ones the chain showed.
  assert.equal(SALE.chain.feePayer.toLowerCase(), SALE.chain.from.toLowerCase());
  assert.notEqual(TO_MPPX.chain.feePayer.toLowerCase(), TO_MPPX.chain.from.toLowerCase());

  for (const page of [COMPATIBILITY, doc('what-has-run'), doc('mpp'), doc('sell-mpp')]) {
    assert.ok(page.includes('docs/evidence/mpp-sale.json') || page.includes('`mpp-sale.json`'), 'the record of the sale is named');
  }
  for (const page of [COMPATIBILITY, doc('what-has-run'), doc('mpp')]) {
    assert.ok(page.includes('docs/evidence/mpp-mppx-seller.json') || page.includes('`mpp-mppx-seller.json`'), 'the record of the payment to the SDK seller is named');
  }
  for (const page of [COMPATIBILITY, doc('what-has-run'), doc('mpp'), doc('sell-mpp')]) {
    assert.ok(page.includes('docs/evidence/mpp-payment-server.json') || page.includes('`mpp-payment-server.json`'), 'the record of the run through the payment server is named');
  }
  // Five payments moved money and one failed: the pages count them as the records do.
  assert.equal(2 + BY_SERVER.chain.transactions.length, 5);
  assert.match(flat(doc('what-has-run')), /Over MPP, on a test network only: five payments, and one that ended `failed` with nothing moved\./);
  assert.match(BUYER, /none was paid twice/);
  // The seller's page counts sales: the one of the first record and the three of this one, two of them with the answer lost on its way.
  assert.equal(1 + BY_SERVER.cases.filter((one: { sale: string | null }) => one.sale).length, 4);
  assert.match(SELLER, /Four sales, on 25 December 2026, on Tempo's test network/);
  assert.match(SELLER, /In two of them the buyer never received the answer/);
  // An answer lost on its way still does not arrive, and the pages say so where they say the run was made.
  assert.equal(BY_SERVER.cases[1].answers.at(-1).delivered, false);
  assert.equal(BY_SERVER.cases[2].answers.at(-1).delivered, false);
  assert.match(flat(doc('what-has-run')), /In the two paid cases that were interrupted the content did not arrive: over MPP none is sent again/);
  assert.match(flat(COMPATIBILITY), /In the two paid cases it interrupted, the content did not arrive: over MPP none is sent again/);
  // What has not run is said where what has run is said.
  assert.match(BUYER, /An `mppx` client has not paid Anchor's seller on a network/);
  assert.match(SELLER, /An `mppx` client has not paid it on a network/);
  assert.match(flat(COMPATIBILITY), /No payment over MPP has been made with real funds/);
  assert.match(flat(COMPATIBILITY), /An `mppx` client has not paid Anchor's seller on a network/);
  // The one sentence that may be said of it, and what may not.
  assert.match(flat(COMPATIBILITY), /once each, in test OUSD on Tempo's test network, on 25 December 2026/);
  assert.match(flat(COMPATIBILITY), /Not to be said: that Anchor supports MPP without saying which method and that it is a test network/);
  assert.match(read('packages', 'mpp', 'README.md'), /Payments on Tempo's test network have been made through it/);
  assert.doesNotMatch(read('packages', 'mpp', 'README.md'), /Nothing has been paid through this adapter/);
});

test('the limits left and documented are on the pages: the memo, a lost answer, and what the seller refuses', () => {
  // The memo: decided on 25 December 2026, left as it is and documented.
  assert.match(BUYER, /A seller's challenge may name the memo, and the buyer signs it/);
  assert.match(BUYER, /No rule, approval, quote or ledger line holds the memo/);
  assert.match(BUYER, /a shared address that credits by memo must not be in a rule/i);
  assert.match(BUYER, /A passed-on challenge is not stopped by any setting/);
  assert.match(SELLER, /never an address shared among customers/);
  // A lost answer is not sent again over MPP, and the commands that would ask refuse.
  assert.match(BUYER, /A lost answer is not sent again over MPP/);
  assert.match(SELLER, /A lost answer is not sent again/);
  assert.match(SELLER, /`withanchor sell refund` refunds x402 sales only/);
  // The seller: what it refuses, and where it departs from the specification, said as such.
  assert.match(SELLER, /A wallet that signs with a passkey or an access key cannot pay this seller/);
  assert.equal(SELLER.match(/against the letter of the specification/g)?.length, 2, 'the two departures are named as departures');
  assert.match(SELLER, /holds no wallet key/);
});

test("the names on the seller's page are the code's", () => {
  const secret = read('packages', 'seller', 'src', 'mpp-secret.ts');
  assert.match(secret, /MPP_SECRET_FILE = 'mpp-challenge\.secret'/);
  assert.ok(SELLER.includes('`mpp-challenge.secret`'));
  assert.match(read('.gitignore'), /^mpp-challenge\.secret$/m);
  assert.ok(SELLER.includes('`sales-tempo-moderato.ledger.jsonl`'));
  assert.match(read('packages', 'cli', 'src', 'sell.ts'), /sales-tempo-moderato\.ledger\.jsonl/);
  const checks = read('packages', 'seller', 'src', 'mpp-checks.ts');
  assert.match(checks, /CHALLENGE_SECONDS = 300/);
  assert.match(SELLER, /A challenge lasts five minutes/);
  // The field, as the configuration reads it.
  assert.match(doc('sell-mpp'), /"mpp": \{\s+"network": "tempo-moderato",\s+"payTo": "0x[0-9a-fA-F]{40}"\s+\}/);
});

test("the signer's page says it signs two things, and what is counted for each", () => {
  const page = flat(doc('signer'));
  assert.match(page, /## A payment on Tempo/);
  assert.match(page, /eight values/);
  assert.doesNotMatch(page, /It builds what it signs from the six values and its own network list\. It never signs/, 'the old sentence spoke of one request only');
  assert.match(page, /300 seconds/);
});
