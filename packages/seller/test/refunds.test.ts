/**
 * Refunds on the seller's proxy (docs/refunds.md, sections 1 to 3).
 *
 * `withanchor sell refund` leaves a refund file beside the sales ledger. The
 * proxy is the ledger's one writer, and it does not trust the file: on its
 * confirmer pass, and at start, it reads the chain at the finalised block,
 * and writes `refund_sent` and `refunded` only for a transfer of exactly the
 * amount the sale received, in the sale's token, to the buyer, made after
 * the sale, in a transaction no other sale uses, and, for a refund made
 * through the signer, from the wallet the file names.
 *
 * Held here:
 *
 *   the files        one per sale, whole or not at all, changed whole
 *   a refund the     is written, once, and the sale stays what it was
 *   chain shows
 *   a file the chain writes nothing, whatever it says
 *   does not bear out
 *   a re-ask         of a sale with a refund file is answered 410, and its
 *                    kept answer is not sent, before the ledger has a line
 *
 * Real: the proxy, the sales ledger and the refund files on disk, HTTP.
 * Faked: the facilitator and the chain. No network is touched, nothing is
 * signed but the test buyer's own payments, and no refund is sent by
 * anything here: the transfers are made on the pretend chain directly.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { checkSaleLedger, SaleLedger, type Sale } from '@withanchor/core';
import { decodePaymentRequiredHeader, decodePaymentSignatureHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { appendPaymentIdentifierToExtensions } from '@x402/extensions/payment-identifier';
import {
  answersFolderFor,
  createRefundFile,
  hasRefundFile,
  parseSellerConfig,
  readRefundFile,
  RefundFileExists,
  refundFileSales,
  refundOwed,
  refundsFolderFor,
  refundTransferName,
  removeRefundFile,
  startSeller,
  updateRefundFile,
  type RefundFile,
  type RunningSeller,
} from '../src/index.ts';
import { buyer, FinalisedChain, freshLedger, NETWORK, startApi, startFacilitator, USDC, type Api, type Facilitator, type Requirements } from './world.ts';

const PAY_TO = privateKeyToAccount(generatePrivateKey()).address;
/** The wallet the seller refunds from. Often not the address it is paid at. */
const WALLET = privateKeyToAccount(generatePrivateKey()).address;
const SOMEONE = privateKeyToAccount(generatePrivateKey()).address;
const OTHER_TOKEN = '0x000000000000000000000000000000000000dEaD';
const REFUNDS = { terms: 'Refunded in full if nothing was delivered.', contact: 'mailto:payments@example.com', windowDays: 7 };
const PRICE = '10000';
const ANSWER = JSON.stringify({ posts: ['what was paid for'] });

interface World {
  api: Api;
  facilitator: Facilitator;
  final: FinalisedChain;
  seller: RunningSeller;
  salesFile: string;
  /** The folder of refund files, beside the sales ledger. */
  folder: string;
  lines: string[];
  payer: ReturnType<typeof buyer>;
}

const worlds: World[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) {
    await w.seller.close();
    w.api.close();
    w.facilitator.close();
  }
});

/** A proxy in front of an API. `from` starts it again on another world's ledger, files, API and chain: a restart. */
async function world(from?: World): Promise<World> {
  const api = from?.api ?? (await startApi());
  const facilitator = from?.facilitator ?? (await startFacilitator());
  if (!from) api.answer = () => ({ status: 200, headers: { 'content-type': 'application/json' }, body: ANSWER });
  const file = {
    version: 1,
    upstream: { url: api.url },
    listen: { port: 0 },
    payTo: PAY_TO,
    facilitator: { use: 'payai' },
    routes: [{ method: 'GET', path: '/v1/search', price: '0.01' }],
    refunds: REFUNDS,
    limits: { perSource: false, perBuyer: false },
  };
  const salesFile = from?.salesFile ?? freshLedger();
  const final = from?.final ?? new FinalisedChain(facilitator.chain);
  const lines: string[] = from?.lines ?? [];
  const seller = await startSeller(parseSellerConfig(JSON.stringify(file), {}), {
    env: {},
    ledger: salesFile,
    facilitatorUrl: facilitator.url,
    chain: facilitator.chain,
    finalised: final,
    confirmEveryMs: 0,
    log: (line) => lines.push(line),
  });
  const w: World = { api, facilitator, final, seller, salesFile, folder: refundsFolderFor(salesFile), lines, payer: from?.payer ?? buyer() };
  if (from) worlds.splice(worlds.indexOf(from), 1);
  worlds.push(w);
  return w;
}

async function restart(w: World): Promise<World> {
  await w.seller.close();
  return world(w);
}

const BINDING = { network: { id: NETWORK.id, realFunds: false }, payTo: PAY_TO };
const sales = (w: World) => SaleLedger.read(w.salesFile, BINDING);
const saleNow = (w: World, id: string): Sale => sales(w).find((sale) => sale.id === id)!;
const pathOf = (sale: Sale) => sale.history.map((event) => (event.kind ? `+${event.kind}` : event.to));
const newId = () => `ap_${randomBytes(32).toString('hex')}`;
const keptAnswers = (w: World) => (existsSync(answersFolderFor(w.salesFile)) ? readdirSync(answersFolderFor(w.salesFile)).filter((name) => name.endsWith('.answer')) : []);
const clean = (w: World) => assert.deepEqual(checkSaleLedger(w.salesFile, { network: NETWORK.id, payTo: PAY_TO }).findings, []);

async function offer(w: World) {
  const response = await fetch(`${w.seller.url}/v1/search`);
  await response.arrayBuffer();
  assert.equal(response.status, 402);
  const required = decodePaymentRequiredHeader(response.headers.get('payment-required')!);
  return { accepts: required.accepts[0] as unknown as Requirements, extensions: required.extensions as Record<string, unknown> | undefined, resource: required.resource };
}
const send = (w: World, header: string) => fetch(`${w.seller.url}/v1/search`, { headers: { 'payment-signature': header } });

/** Pay for the route with an identifier, take the answer, and have the chain confirm it. Returns the sale. */
async function sold(w: World, id: string = newId()): Promise<Sale> {
  const o = await offer(w);
  const header = await w.payer.pay(o.accepts, { extensions: appendPaymentIdentifierToExtensions(structuredClone(o.extensions ?? {}), id) });
  const answer = await send(w, header);
  assert.equal(answer.status, 200);
  assert.equal(await answer.text(), ANSWER);
  await w.seller.confirm();
  const sale = sales(w).at(-1)!;
  assert.equal(sale.state, 'confirmed');
  return sale;
}

/** Ask again for a sale's answer: the identifier and an empty payment. */
async function reask(w: World, id: string) {
  const o = await offer(w);
  const header = encodePaymentSignatureHeader({ x402Version: 2, resource: o.resource, accepted: o.accepts, payload: {}, extensions: appendPaymentIdentifierToExtensions(structuredClone(o.extensions ?? {}), id) } as any);
  return send(w, header);
}

/** A refund file as `sell refund` writes one for a transfer made through the signer. */
const sendFile = (sale: Sale, over: Partial<RefundFile> = {}): RefundFile => ({
  version: 1,
  sale: sale.id,
  network: NETWORK.id,
  asset: USDC,
  amount: sale.amounts.settled ?? sale.amounts.authorised,
  buyer: sale.request.payer,
  by: 'send',
  wallet: WALLET,
  ledger: join(tmpdir(), 'a-payment-ledger.jsonl'),
  transfers: [refundTransferName(sale.id)],
  startedAt: new Date().toISOString(),
  ...over,
});
/** One for a refund the person made with another wallet. */
const sentFile = (sale: Sale, transaction: string, over: Partial<RefundFile> = {}): RefundFile => ({
  version: 1,
  sale: sale.id,
  network: NETWORK.id,
  asset: USDC,
  amount: sale.amounts.settled ?? sale.amounts.authorised,
  buyer: sale.request.payer,
  by: 'sent',
  transaction,
  startedAt: new Date().toISOString(),
  ...over,
});
/** A transfer on the pretend chain, as a wallet makes one. Returns its transaction. */
const transfer = (w: World, moved: { from?: string; to: string; value?: string; token?: string }) =>
  w.facilitator.chain.transfer({ from: moved.from ?? WALLET, to: moved.to, value: moved.value ?? PRICE, ...(moved.token ? { token: moved.token } : {}) });

// --- The files ----------------------------------------------------------------

test('a refund file: one per sale, whole or not at all, changed whole, and read back only when it is one', () => {
  const ledgerPath = join(mkdtempSync(join(tmpdir(), 'refund-files-')), 'sales.ledger.jsonl');
  const folder = refundsFolderFor(ledgerPath);
  assert.equal(folder, join(ledgerPath, '..', 'sales.refunds'), 'beside the ledger, and named for it');
  assert.equal(refundsFolderFor(join(tmpdir(), 'sales-base-0xabc.ledger.jsonl')), join(tmpdir(), 'sales-base-0xabc.refunds'));
  const id = `sale_${'a1'.repeat(16)}`;
  const file: RefundFile = { version: 1, sale: id, network: NETWORK.id, asset: USDC, amount: PRICE, buyer: SOMEONE, by: 'send', wallet: WALLET, ledger: ledgerPath, transfers: [refundTransferName(id)], startedAt: '2026-12-24T10:00:00.000Z' };
  assert.equal(refundTransferName(id), `refund-${id}`);
  assert.equal(refundTransferName(id, 2), `refund-${id}-2`);

  assert.deepEqual(refundFileSales(folder), [], 'a folder that is not there holds none');
  assert.equal(readRefundFile(folder, id), undefined);
  assert.equal(hasRefundFile(folder, id), false);
  createRefundFile(folder, file);
  assert.deepEqual(readRefundFile(folder, id), file);
  assert.equal(hasRefundFile(folder, id), true);
  assert.deepEqual(refundFileSales(folder), [id]);
  assert.deepEqual(readdirSync(folder), [`${id}.json`], 'nothing is left under a temporary name');

  // A second run cannot make a second file, and the first is as it was.
  assert.throws(() => createRefundFile(folder, { ...file, wallet: SOMEONE, amount: '1' }), RefundFileExists);
  assert.deepEqual(readRefundFile(folder, id), file);
  assert.deepEqual(readdirSync(folder), [`${id}.json`]);

  // Changed whole: the transaction, and a new name for the transfer.
  const noted = { ...file, transfers: [refundTransferName(id), refundTransferName(id, 2)], transaction: `0x${'cd'.repeat(32)}` };
  updateRefundFile(folder, noted);
  assert.deepEqual(readRefundFile(folder, id), noted);
  assert.deepEqual(readdirSync(folder), [`${id}.json`]);
  const other = `sale_${'b2'.repeat(16)}`;
  assert.throws(() => updateRefundFile(folder, { ...file, sale: other }), /no refund file/, 'a refund is never started by changing a file');
  assert.equal(hasRefundFile(folder, other), false);

  // A file that is not one is never written, and one that is there and is not one says why.
  for (const bad of [{ ...file, amount: '0' }, { ...file, buyer: 'somebody' }, { ...file, by: 'sent' }, { ...file, wallet: undefined }, { ...file, transfers: [] }, { ...file, sale: 'elsewhere' }, { ...file, more: true }]) {
    assert.throws(() => createRefundFile(folder, { ...(bad as RefundFile), sale: (bad as RefundFile).sale === id ? other : (bad as RefundFile).sale }), /refund file/);
  }
  assert.deepEqual(refundFileSales(folder), [id]);
  for (const [text, why] of [['not json', /not JSON/], ['[]', /not a refund file/], [JSON.stringify({ ...file, sale: other }), /another sale/], [JSON.stringify({ ...file, amount: 10000 }), /amount/], ['x'.repeat(20_000), /larger/]] as const) {
    writeFileSync(join(folder, `${id}.json`), text);
    const read = readRefundFile(folder, id) as { problem: string };
    assert.match(read.problem, why);
    assert.equal(hasRefundFile(folder, id), true, 'a file that cannot be read still means a refund was started');
  }
  // Names that are not a sale's are not files, and are not looked for.
  writeFileSync(join(folder, '.tmp-1-2-3'), 'half a file');
  writeFileSync(join(folder, 'notes.json'), '{}');
  assert.deepEqual(refundFileSales(folder), [id]);
  assert.equal(readRefundFile(folder, '../sales.ledger'), undefined);
  removeRefundFile(folder, id);
  assert.equal(hasRefundFile(folder, id), false);
  assert.deepEqual(refundFileSales(folder), []);
});

// --- A refund the chain shows --------------------------------------------------

test('a refund made through the signer: the proxy checks the chain itself, writes refund_sent and refunded once, and the sale stays confirmed', async () => {
  const w = await world();
  const id = newId();
  const sale = await sold(w, id);
  assert.equal(keptAnswers(w).length, 1);

  // The file is there before anything is sent: nothing is written, and the kept answer is no longer handed out.
  createRefundFile(w.folder, sendFile(sale));
  await w.seller.confirm();
  assert.deepEqual(saleNow(w, sale.id).facts.filter((fact) => fact.startsWith('refund')), []);
  const held = await reask(w, id);
  assert.equal(held.status, 410);
  const said = (await held.json()) as { error: string; refund: { transaction?: string; amount?: string; confirmed: boolean }; refunds: unknown };
  assert.match(said.error, /^refunded: this sale is being refunded/);
  assert.deepEqual(said.refund, { amount: PRICE, confirmed: false });
  assert.deepEqual(said.refunds, REFUNDS);
  assert.equal(saleNow(w, sale.id).facts.includes('redelivered'), false, 'the kept answer was not sent');
  assert.equal(keptAnswers(w).length, 1, 'and it is still kept: the refund may yet be cancelled');

  // The transfer is made, and the command notes its transaction.
  const transaction = transfer(w, { to: sale.request.payer });
  updateRefundFile(w.folder, sendFile(sale, { transaction }));
  const pointed = (await (await reask(w, id)).json()) as { refund: unknown };
  assert.deepEqual(pointed.refund, { transaction, amount: PRICE, confirmed: false }, 'the buyer is pointed at it, before the ledger has a line');

  await w.seller.confirm();
  const after = saleNow(w, sale.id);
  assert.equal(after.state, 'confirmed', 'a refund moves nothing (S5)');
  assert.deepEqual(after.amounts, { authorised: PRICE, settled: PRICE, refunded: PRICE });
  assert.deepEqual(pathOf(after).slice(-2), ['+refund_sent', '+refunded']);
  const [sent, made] = after.history.slice(-2);
  assert.deepEqual([sent!.source, sent!.transaction, sent!.amount], ['proxy', transaction, PRICE]);
  assert.deepEqual([made!.source, made!.finalised, made!.transaction, made!.amount], ['chain', true, transaction, PRICE]);
  assert.ok(w.lines.some((line) => line.includes(sale.id) && /refunded/.test(line)));
  assert.equal(keptAnswers(w).length, 0, 'a refunded sale\'s answer is removed');
  const done = await reask(w, id);
  assert.equal(done.status, 410);
  assert.deepEqual(((await done.json()) as { refund: unknown }).refund, { transaction, amount: PRICE, confirmed: true });

  // Pass after pass, and after a restart, nothing more is written.
  const lines = readFileSync(w.salesFile, 'utf8');
  await w.seller.confirm();
  const again = await restart(w);
  await again.seller.confirm();
  assert.equal(readFileSync(w.salesFile, 'utf8'), lines);
  assert.deepEqual(refundOwed(saleNow(again, sale.id)), { refused: `it was already refunded, by ${transaction}. A sale is refunded once`, later: false });
  clean(again);
});

test('a proxy that was not running finds the refund when it next starts', async () => {
  const w = await world();
  const sale = await sold(w);
  await w.seller.close();
  const transaction = transfer(w, { from: SOMEONE, to: sale.request.payer });
  createRefundFile(w.folder, sentFile(sale, transaction));
  const again = await world(w);
  // The pass at start is what `sell start` runs; here it is asked for, as the tests turn the timer off.
  await again.seller.confirm();
  const after = saleNow(again, sale.id);
  assert.deepEqual(pathOf(after).slice(-2), ['+refund_sent', '+refunded']);
  assert.equal(after.amounts.refunded, PRICE);
  clean(again);
});

test('a refund that is mined and not yet final is not written; it is once the finalised block reaches it', async () => {
  const w = await world();
  const sale = await sold(w);
  const chain = w.facilitator.chain;
  chain.now += 100;
  const transaction = transfer(w, { to: sale.request.payer });
  createRefundFile(w.folder, sendFile(sale, { transaction }));
  w.final.behind = 60;
  await w.seller.confirm();
  assert.deepEqual(saleNow(w, sale.id).facts.filter((fact) => fact.startsWith('refund')), [], 'not final yet: nothing is said of it');
  // A chain that cannot be read is not an answer either.
  w.final.behind = 0;
  w.final.fails = true;
  await w.seller.confirm();
  assert.deepEqual(saleNow(w, sale.id).facts.filter((fact) => fact.startsWith('refund')), []);
  w.final.fails = false;
  await w.seller.confirm();
  assert.equal(saleNow(w, sale.id).amounts.refunded, PRICE);
  clean(w);
});

test('a sale that was refused or cancelled and paid anyway is refunded the same way, and stays what it was', async () => {
  const w = await world();
  w.api.answer = () => ({ status: 500, body: 'broken' });
  const o = await offer(w);
  const header = await w.payer.pay(o.accepts);
  assert.equal((await send(w, header)).status, 500);
  // A facilitator settles it all the same, without being asked, and the authorisation runs out.
  const chain = w.facilitator.chain;
  chain.execute((decodePaymentSignatureHeader(header) as any).payload.authorization);
  chain.now += 3600;
  await w.seller.confirm();
  const late = sales(w).at(-1)!;
  assert.deepEqual(pathOf(late), ['received', 'verified', 'cancelled', '+late_payment']);
  const owed = refundOwed(late);
  assert.ok(!('refused' in owed) && owed.amount === PRICE && owed.buyer === late.request.payer);

  const transaction = transfer(w, { to: late.request.payer });
  createRefundFile(w.folder, sendFile(late, { transaction }));
  await w.seller.confirm();
  const after = saleNow(w, late.id);
  assert.deepEqual(pathOf(after), ['received', 'verified', 'cancelled', '+late_payment', '+refund_sent', '+refunded']);
  assert.deepEqual(after.amounts, { authorised: PRICE, refunded: PRICE });
  clean(w);
});

// --- A file the chain does not bear out ---------------------------------------

test('a refund file the chain does not bear out writes nothing: another amount, address, token or wallet, a transfer from before the sale, or one already used', async () => {
  const w = await world();
  const chain = w.facilitator.chain;
  // Made before any sale: the same amount, to the same buyer, from the same wallet.
  const before = transfer(w, { to: w.payer.address });
  const sale = await sold(w);
  const buyerAddress = sale.request.payer;
  const none = `0x${'e'.repeat(64)}`;
  const untouched = () => assert.deepEqual(saleNow(w, sale.id).facts.filter((fact) => fact.startsWith('refund')), []);
  const tried = async (what: string, file: RefundFile, why: RegExp) => {
    removeRefundFile(w.folder, sale.id);
    createRefundFile(w.folder, file);
    const from = w.lines.length;
    await w.seller.confirm();
    untouched();
    assert.ok(w.lines.slice(from).some((line) => line.includes(sale.id) && why.test(line)), `${what}: the proxy says why\n${w.lines.slice(from).join('\n')}`);
  };

  await tried('one unit less', sendFile(sale, { transaction: transfer(w, { to: buyerAddress, value: '9999' }) }), /does not show/);
  await tried('one unit more', sendFile(sale, { transaction: transfer(w, { to: buyerAddress, value: '10001' }) }), /does not show/);
  await tried('to another address', sendFile(sale, { transaction: transfer(w, { to: SOMEONE }) }), /does not show/);
  await tried('in another token', sendFile(sale, { transaction: transfer(w, { to: buyerAddress, token: OTHER_TOKEN }) }), /does not show/);
  await tried('from another wallet than the file names', sendFile(sale, { transaction: transfer(w, { from: SOMEONE, to: buyerAddress }) }), /not from the wallet/);
  await tried('made before the sale', sendFile(sale, { transaction: before }), /not after the sale/);
  await tried('made before the sale, by the person', sentFile(sale, before), /not after the sale/);
  await tried('the transaction that paid the sale', sentFile(sale, sale.transaction!), /paid this sale/);
  await tried('a file that says another amount than the sale received', sendFile(sale, { amount: '9999', transaction: transfer(w, { to: buyerAddress, value: '9999' }) }), /a refund is all of it/);
  await tried('a file that names another buyer', sendFile(sale, { buyer: SOMEONE, transaction: transfer(w, { to: SOMEONE }) }), /another buyer/);
  await tried('a file for another network', sendFile(sale, { network: 'eip155:8453', transaction: transfer(w, { to: buyerAddress }) }), /another network/);
  await tried('a file for another token', sendFile(sale, { asset: OTHER_TOKEN, transaction: transfer(w, { to: buyerAddress, token: OTHER_TOKEN }) }), /another token/);

  // A transaction the chain does not have: not final yet, as far as anyone can tell. Nothing is written, and nothing is refused for good.
  removeRefundFile(w.folder, sale.id);
  createRefundFile(w.folder, sentFile(sale, none));
  await w.seller.confirm();
  untouched();

  // A file that cannot be read.
  writeFileSync(join(w.folder, `${sale.id}.json`), '{ not json');
  const from = w.lines.length;
  await w.seller.confirm();
  untouched();
  assert.ok(w.lines.slice(from).some((line) => /cannot be used/.test(line)));
  // And it still holds the kept answer back: a refund was started, as far as the proxy can tell.
  assert.equal(chain.transfers > 0, true);

  // One transfer is one refund. The buyer bought twice; one transfer is named for both sales.
  removeRefundFile(w.folder, sale.id);
  const second = await sold(w);
  assert.equal(second.request.payer, buyerAddress);
  const one = transfer(w, { to: buyerAddress });
  createRefundFile(w.folder, sendFile(sale, { transaction: one }));
  createRefundFile(w.folder, sentFile(second, one));
  const mark = w.lines.length;
  await w.seller.confirm();
  const refunded = sales(w).filter((each) => each.facts.includes('refunded'));
  assert.equal(refunded.length, 1, 'one transfer refunds one sale');
  assert.ok(w.lines.slice(mark).some((line) => /already recorded as the refund of another sale/.test(line)));
  // The same after a restart, where nothing is remembered but the ledger.
  const again = await restart(w);
  await again.seller.confirm();
  assert.equal(sales(again).filter((each) => each.facts.includes('refunded')).length, 1);
  clean(again);
});

test('a refund file for a sale the ledger does not hold, or one no money arrived for, writes nothing; one still being confirmed waits', async () => {
  const w = await world();
  const chain = w.facilitator.chain;
  // A sale nobody paid: the facilitator refuses it.
  w.facilitator.facilitator.mode = 'refuse';
  const refusedHeader = await w.payer.pay((await offer(w)).accepts);
  assert.equal((await send(w, refusedHeader)).status, 402);
  w.facilitator.facilitator.mode = 'ok';
  const unpaid = sales(w).at(-1)!;
  assert.equal(unpaid.state, 'refused');
  assert.match((refundOwed(unpaid) as { refused: string }).refused, /no money arrived/);
  createRefundFile(w.folder, sentFile(unpaid, transfer(w, { to: unpaid.request.payer })));

  // A sale the ledger does not hold.
  const ghost = { ...unpaid, id: `sale_${'0f'.repeat(16)}` } as Sale;
  createRefundFile(w.folder, sentFile(ghost, transfer(w, { to: unpaid.request.payer })));

  // A sale paid and not yet confirmed: the finalised block trails.
  w.final.behind = 1000;
  const header = await w.payer.pay((await offer(w)).accepts);
  assert.equal((await send(w, header)).status, 200);
  const waiting = sales(w).at(-1)!;
  assert.equal(waiting.state, 'claimed');
  assert.deepEqual(refundOwed(waiting), { refused: 'it is claimed, still being confirmed: money may have moved, and the chain has not been read at its finalised block yet. Ask again later', later: true });
  chain.now += 10;
  const early = transfer(w, { to: waiting.request.payer });
  createRefundFile(w.folder, sentFile(waiting, early));

  const text = readFileSync(w.salesFile, 'utf8');
  await w.seller.confirm();
  assert.equal(readFileSync(w.salesFile, 'utf8'), text, 'nothing was written for any of them');

  // Once the chain confirms the sale, its refund is checked like any other.
  w.final.behind = 0;
  await w.seller.confirm();
  const after = saleNow(w, waiting.id);
  assert.equal(after.state, 'confirmed');
  assert.equal(after.amounts.refunded, PRICE);
  assert.deepEqual(saleNow(w, unpaid.id).facts.filter((fact) => fact.startsWith('refund')), []);
  assert.equal(sales(w).some((sale) => sale.id === ghost.id), false);
  clean(w);
});

// --- Asked for a sale's status only (docs/redelivery.md) ------------------------

/** Ask what became of a sale, and for nothing else: the re-ask, with `ask: "status"` under the `anchor` extension. */
async function askStatus(w: World, id: string, path = '/v1/search') {
  const o = await offer(w);
  const extensions = { ...appendPaymentIdentifierToExtensions(structuredClone(o.extensions ?? {}), id), anchor: { info: { ask: 'status' } } };
  const header = encodePaymentSignatureHeader({ x402Version: 2, resource: o.resource, accepted: o.accepts, payload: {}, extensions } as any);
  return fetch(`${w.seller.url}${path}`, { headers: { 'payment-signature': header } });
}

test('asked for a sale\'s status only, the proxy sends no content, writes nothing and counts nothing; a refund is said as on any re-ask', async () => {
  const w = await world();
  const id = newId();
  const sale = await sold(w, id);
  const lines = readFileSync(w.salesFile, 'utf8');
  const calls = w.api.requests.length;

  // Asked more often than an answer is ever sent again: no content, and no refund to speak of.
  for (let n = 0; n < 8; n++) {
    const answer = await askStatus(w, id);
    assert.equal(answer.status, 204);
    assert.equal(await answer.text(), '', 'no content');
  }
  assert.equal(readFileSync(w.salesFile, 'utf8'), lines, 'nothing was written: it is not a delivery, and not a redelivery');
  assert.equal(w.api.requests.length, calls, 'the API was not called');
  assert.equal(w.facilitator.requests.filter((request) => request.path === '/settle').length, 1, 'and nothing was settled');
  assert.equal(keptAnswers(w).length, 1);
  // Another request under the same identifier is told nothing of the sale, as on any re-ask.
  const other = await askStatus(w, id, '/v1/search?q=another');
  assert.equal(other.status, 409);
  await other.arrayBuffer();
  // An identifier no sale has is no question about a sale: it is a request without a payment.
  const unknown = await askStatus(w, newId());
  assert.equal(unknown.status, 402);
  await unknown.arrayBuffer();
  assert.equal(readFileSync(w.salesFile, 'utf8'), lines);

  // The eight questions took nothing from how often the answer is sent again.
  const again = await reask(w, id);
  assert.equal(again.status, 200);
  assert.equal(await again.text(), ANSWER);
  assert.equal(saleNow(w, sale.id).facts.filter((fact) => fact === 'redelivered').length, 1);

  // A refund that was started: said at once, with what its file says of the transfer.
  createRefundFile(w.folder, sendFile(sale));
  const started = await askStatus(w, id);
  assert.equal(started.status, 410);
  assert.deepEqual(((await started.json()) as { refund: unknown }).refund, { amount: PRICE, confirmed: false });
  const transaction = transfer(w, { to: sale.request.payer });
  updateRefundFile(w.folder, sendFile(sale, { transaction }));
  await w.seller.confirm();
  const made = await askStatus(w, id);
  assert.equal(made.status, 410);
  const said = (await made.json()) as { error: string; refund: unknown };
  assert.match(said.error, /^refunded: this sale was refunded/);
  assert.deepEqual(said.refund, { transaction, amount: PRICE, confirmed: true });
  clean(w);
});
