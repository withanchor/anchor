/**
 * A paid answer after a seller restart, without the long wait (PLAN-4 task
 * 4.7.2, after the live run of 4.7.6).
 *
 * Under `included` the proxy sends an answer only once its own read of the
 * settling transaction's receipt, at the latest block, shows the exact
 * transfer (S1). A proxy stopped after it wrote `claimed` and before it
 * wrote `seen` never made that read, and until this was built nothing made
 * it later: the buyer waited for the confirmer's read at the finalised
 * block, minutes behind. Now the read is made when the buyer asks again.
 *
 * Held here:
 *
 *   a stop between `claimed` and `seen`   the re-ask makes the read, writes
 *                                         `seen`, then `delivered`, and sends
 *                                         the kept answer: one sale, paid once
 *   no receipt, or no reading the chain   503, a short wait, nothing written
 *   a receipt without the transfer        503, nothing sent, left to the
 *                                         confirmer
 *   a transaction counted for another     503, and the chain is not read
 *   many re-asks at once                  one read, one `delivered` line
 *   who can cause a read                  only the same request under the
 *                                         sale's identifier
 *   left as they were                     a sale left `settling`, and a route
 *                                         that delivers on the facilitator's
 *                                         word
 *
 * Real: the proxy, the official x402 packages inside it, EIP-712 signing,
 * HTTP, the sales ledger and the kept answers on disk. Faked: the
 * facilitator and the chain. No network is touched.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { afterEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { checkSaleLedger, SaleLedger, type Sale } from '@withanchor/core';
import type { FakeChain } from '@withanchor/x402/testing';
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { appendPaymentIdentifierToExtensions, declarePaymentIdentifierExtension } from '@x402/extensions/payment-identifier';
import { MAX_REDELIVERIES, parseSellerConfig, startSeller, type RunningSeller } from '../src/index.ts';
import { burst, buyer, FinalisedChain, freshLedger, NETWORK, startApi, startFacilitator, until, type Api, type Facilitator, type Requirements } from './world.ts';

const PAY_TO = privateKeyToAccount(generatePrivateKey()).address;
const REFUNDS = { terms: 'Refunded in full if nothing was delivered.', contact: 'mailto:payments@example.com', windowDays: 7 };
const EXTENSION = 'payment-identifier';
const WHAT_WAS_PAID_FOR = JSON.stringify({ posts: ['what was paid for'] });
/**
 * How long the proxy waits for a receipt in these tests, in milliseconds:
 * long, so that a read a test holds open is ended by the test and never by
 * the clock of a busy machine.
 */
const RECEIPT_MS = 60_000;
/** The wait in the one test where it has to run out. */
const SHORT_RECEIPT_MS = 300;

/**
 * The chain at its latest block, as the proxy reads a receipt from it, with
 * the faults a test asks for. Every read is counted.
 */
class Head {
  readonly chain: FakeChain;
  reads = 0;
  /** `no_receipt`: the transaction is not in a block yet. `fails`: the endpoint cannot be reached. */
  mode: 'ok' | 'no_receipt' | 'fails' = 'ok';
  /** Set to hold every read open until `release()` is called. */
  hold = false;
  private waiting: Array<() => void> = [];
  constructor(chain: FakeChain) {
    this.chain = chain;
  }
  release() {
    this.hold = false;
    for (const go of this.waiting.splice(0)) go();
  }
  async transferIn(token: string, from: string, to: string, value: string, nonce: string, transaction: string) {
    this.reads += 1;
    if (this.hold) await new Promise<void>((resolve) => this.waiting.push(resolve));
    if (this.mode === 'fails') throw new Error('rpc: the endpoint cannot be reached');
    if (this.mode === 'no_receipt') return 'no_receipt' as const;
    return this.chain.transferIn(token, from, to, value, nonce, transaction);
  }
}

interface World {
  api: Api;
  facilitator: Facilitator;
  head: Head;
  final: FinalisedChain;
  seller: RunningSeller;
  salesFile: string;
  lines: string[];
  edit?: (file: any) => void;
  /** How long this proxy waits for a receipt, in milliseconds. */
  receiptMs: number;
  payer: ReturnType<typeof buyer>;
}

const worlds: World[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) {
    w.head.release();
    await w.seller.close();
    w.api.close();
    w.facilitator.close();
  }
});

/** A proxy in front of an API. `from` starts it again on another world's ledger, kept answers, API, facilitator and chain: a restart. */
async function world(edit?: (file: any) => void, from?: World, receiptMs = from?.receiptMs ?? RECEIPT_MS): Promise<World> {
  const api = from?.api ?? (await startApi());
  const facilitator = from?.facilitator ?? (await startFacilitator());
  if (!from) api.answer = () => ({ status: 200, headers: { 'content-type': 'application/json' }, body: WHAT_WAS_PAID_FOR });
  const head = from?.head ?? new Head(facilitator.chain);
  const final = from?.final ?? new FinalisedChain(facilitator.chain);
  const file: any = {
    version: 1,
    upstream: { url: api.url },
    listen: { port: 0 },
    payTo: PAY_TO,
    facilitator: { use: 'payai' },
    routes: [{ method: 'GET', path: '/v1/search', price: '0.01' }],
    refunds: REFUNDS,
    limits: { perSource: false, perBuyer: false },
  };
  edit?.(file);
  const salesFile = from?.salesFile ?? freshLedger();
  const lines: string[] = [];
  const seller = await startSeller(parseSellerConfig(JSON.stringify(file), {}), {
    env: {},
    ledger: salesFile,
    facilitatorUrl: facilitator.url,
    chain: head,
    finalised: final,
    confirmEveryMs: 0,
    log: (line) => lines.push(line),
    limits: { receiptMs },
  });
  const w: World = { api, facilitator, head, final, seller, salesFile, lines, ...(edit ? { edit } : {}), receiptMs, payer: from?.payer ?? buyer() };
  if (from) worlds.splice(worlds.indexOf(from), 1);
  worlds.push(w);
  return w;
}

/** Stop the proxy and start it again on the same ledger and the same kept answers. */
async function restart(w: World): Promise<World> {
  await w.seller.close();
  return world(w.edit, w);
}

const sales = (w: World) => SaleLedger.read(w.salesFile, { network: { id: NETWORK.id, realFunds: false }, payTo: PAY_TO });
const only = (w: World): Sale => {
  const all = sales(w);
  assert.equal(all.length, 1, 'one sale in the ledger');
  return all[0]!;
};
/** The states a sale went through, and its facts, in the order written. */
const pathOf = (sale: Sale) => sale.history.map((event) => (event.kind ? `+${event.kind}` : event.to));
const facts = (sale: Sale, kind: string) => sale.facts.filter((fact) => fact === kind).length;
/** What has been asked of the facilitator and the API, and what moved on the chain, so far. */
const asked = (w: World) => ({ verify: w.facilitator.count('/verify'), settle: w.facilitator.count('/settle'), api: w.api.requests.length, transfers: w.facilitator.chain.transfers });
const newId = () => `ap_${randomBytes(32).toString('hex')}`;
const sound = (w: World) => assert.deepEqual(checkSaleLedger(w.salesFile, { network: NETWORK.id, payTo: PAY_TO }).findings, []);

async function offer(w: World, path: string) {
  const response = await fetch(w.seller.url + path);
  await response.arrayBuffer();
  assert.equal(response.status, 402);
  const required = decodePaymentRequiredHeader(response.headers.get('payment-required')!);
  return { accepts: required.accepts[0] as unknown as Requirements, extensions: required.extensions as Record<string, any> | undefined, resource: required.resource };
}
function echoed(extensions: Record<string, any> | undefined, id: string): Record<string, unknown> {
  const copy: Record<string, unknown> = structuredClone(extensions ?? {});
  if (!(EXTENSION in copy)) copy[EXTENSION] = declarePaymentIdentifierExtension(false);
  return appendPaymentIdentifierToExtensions(copy, id);
}
/** A signed payment for `path`, carrying `id`. */
async function payment(w: World, path: string, id: string, payer = w.payer): Promise<string> {
  const o = await offer(w, path);
  return payer.pay(o.accepts, { extensions: echoed(o.extensions, id) });
}
const send = (w: World, path: string, header: string, init: RequestInit = {}) => fetch(w.seller.url + path, { ...init, headers: { 'payment-signature': header } });
/** The re-ask: the paid request again, with the identifier and an empty payment. `more` is added to its extensions. */
async function reaskHeader(w: World, path: string, id: string, more: Record<string, unknown> = {}): Promise<string> {
  const o = await offer(w, path);
  return encodePaymentSignatureHeader({ x402Version: 2, resource: o.resource, accepted: o.accepts, payload: {}, extensions: { ...echoed(o.extensions, id), ...more } } as any);
}
const reask = async (w: World, path: string, id: string) => send(w, path, await reaskHeader(w, path, id));

/**
 * Pay with an identifier, and stop the proxy while it reads the receipt:
 * after `claimed` is on disk and before `seen`. Start it again. The money
 * has moved, the answer is kept, and nothing was sent.
 */
async function stoppedBetweenClaimedAndSeen(w: World, path: string, id: string): Promise<World> {
  const header = await payment(w, path, id);
  const readsBefore = w.head.reads;
  w.head.hold = true;
  const lost = send(w, path, header).then(
    (response) => response.arrayBuffer().then(() => assert.fail('the buyer was answered, and the test needs the proxy to have stopped first')),
    () => undefined,
  );
  await until(() => w.head.reads === readsBefore + 1);
  const again = await restart(w);
  await lost;
  // The read the stopped proxy was waiting for ends now, and comes to nothing: its ledger is closed.
  w.head.release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  return again;
}

test('a proxy stopped between `claimed` and `seen`, and started again: the re-ask makes the read, and the answer is delivered once', async () => {
  const first = await world();
  // The finalised block trails by hours, as it trailed by minutes in the live run: the confirmer cannot decide yet.
  first.final.behind = 10_000;
  const id = newId();
  const w = await stoppedBetweenClaimedAndSeen(first, '/v1/search?q=addis', id);
  assert.deepEqual(pathOf(only(w)), ['received', 'verified', 'settling', 'claimed'], 'stopped after `claimed`, before `seen`');
  assert.equal(w.facilitator.chain.transfers, 1, 'the money moved');
  await w.seller.confirm();
  assert.equal(only(w).state, 'claimed', 'the confirmer cannot decide it before the finalised block holds it');

  const before = asked(w);
  const reads = w.head.reads;
  const again = await reask(w, '/v1/search?q=addis', id);
  assert.equal(again.status, 200, 'the answer the buyer paid for, without the wait for a finalised block');
  assert.equal(await again.text(), WHAT_WAS_PAID_FOR);
  assert.equal(w.head.reads, reads + 1, 'one read of the receipt, at the latest block');
  assert.deepEqual(asked(w), before, 'nothing was verified, settled, asked of the API or moved');

  // S1: the proxy's own read is in the ledger before the delivery. S2: delivered once.
  let sale = only(w);
  assert.deepEqual(pathOf(sale), ['received', 'verified', 'settling', 'claimed', '+seen', '+delivered']);
  const seen = sale.history.find((event) => event.kind === 'seen')!;
  assert.equal(seen.source, 'chain');
  assert.equal(seen.finalised, false, 'a read at the latest block, and recorded as one');
  assert.equal(seen.transaction, sale.transaction);
  assert.equal(sale.state, 'claimed', 'what the money did is still for the confirmer to decide (S4)');

  // Asked once more: sent again from the kept answer, and the chain is not read again.
  const third = await reask(w, '/v1/search?q=addis', id);
  assert.equal(third.status, 200);
  assert.equal(await third.text(), WHAT_WAS_PAID_FOR);
  assert.equal(w.head.reads, reads + 1);
  sale = only(w);
  assert.equal(facts(sale, 'delivered'), 1);
  assert.equal(facts(sale, 'redelivered'), 1);

  // The finalised block catches up, and the confirmer confirms the one sale.
  w.final.behind = 0;
  await w.seller.confirm();
  sale = only(w);
  assert.equal(sale.state, 'confirmed');
  assert.equal(sale.facts.includes('delivery_failed'), false, 'it was delivered, so it is not listed for redelivery or refund');
  assert.deepEqual(asked(w), before, 'one payment, one transfer');
  sound(w);
});

test('no receipt yet, or a chain that cannot be read: 503 with a short wait, nothing sent and nothing written; delivered once the receipt is there', async () => {
  const w = await world(undefined, undefined, SHORT_RECEIPT_MS);
  const id = newId();
  // The facilitator names the transaction before the chain has a receipt for it, for longer than the proxy waits.
  w.head.mode = 'no_receipt';
  const paid = await send(w, '/v1/search', await payment(w, '/v1/search', id));
  assert.equal(paid.status, 402);
  assert.match(((await paid.json()) as { error: string }).error, /^settlement_unconfirmed: /);
  assert.deepEqual(pathOf(only(w)), ['received', 'verified', 'settling', 'claimed']);
  const before = asked(w);

  for (const mode of ['no_receipt', 'fails'] as const) {
    w.head.mode = mode;
    const reads = w.head.reads;
    const early = await reask(w, '/v1/search', id);
    assert.equal(early.status, 503, mode);
    assert.equal(early.headers.get('retry-after'), '5', 'the receipt may be there in a moment: a short wait');
    const body = (await early.json()) as { error: string };
    assert.match(body.error, /^sale_in_progress: /);
    assert.ok(!JSON.stringify(body).includes('what was paid for'), 'nothing of the answer is sent');
    assert.ok(w.head.reads > reads, 'the chain was asked');
    assert.deepEqual(pathOf(only(w)), ['received', 'verified', 'settling', 'claimed'], 'nothing was written');
  }

  // The receipt is there now.
  w.head.mode = 'ok';
  const reads = w.head.reads;
  const again = await reask(w, '/v1/search', id);
  assert.equal(again.status, 200);
  assert.equal(await again.text(), WHAT_WAS_PAID_FOR);
  assert.equal(w.head.reads, reads + 1);
  assert.deepEqual(pathOf(only(w)), ['received', 'verified', 'settling', 'claimed', '+seen', '+delivered']);
  assert.deepEqual(asked(w), before);
  sound(w);
});

test('a receipt that does not show the transfer: 503, nothing sent, and the sale is left to the confirmer', async () => {
  const w = await world();
  const id = newId();
  // A real transaction, of someone else's payment to someone else. The facilitator names it for this sale, and moves nothing.
  const stranger = buyer();
  const elsewhere = privateKeyToAccount(generatePrivateKey()).address;
  const now = Math.floor(Date.now() / 1000);
  const theirs = w.facilitator.chain.execute({ from: stranger.address, to: elsewhere, value: '10000', validAfter: String(now - 5), validBefore: String(now + 60), nonce: `0x${randomBytes(32).toString('hex')}` });
  w.facilitator.claimTransaction = theirs;
  const paid = await send(w, '/v1/search', await payment(w, '/v1/search', id));
  assert.equal(paid.status, 402);
  await paid.arrayBuffer();
  w.facilitator.claimTransaction = undefined;
  const sale = only(w);
  assert.deepEqual(pathOf(sale), ['received', 'verified', 'settling', 'claimed']);
  assert.equal(sale.transaction, theirs);

  const again = await restart(w);
  const reads = again.head.reads;
  const response = await reask(again, '/v1/search', id);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('retry-after'), '60', 'only the confirmer can decide it now: one pass of it');
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /^sale_in_progress: /);
  assert.ok(!JSON.stringify(body).includes('what was paid for'), 'nothing of the answer is sent');
  assert.equal(again.head.reads, reads + 1, 'the receipt was read, and it does not show the transfer');
  assert.deepEqual(pathOf(only(again)), ['received', 'verified', 'settling', 'claimed'], 'no `seen`, no `delivered`');

  // The confirmer decides: the authorisation expires unused, and the claim ends unconfirmed (S4).
  again.facilitator.chain.now += 3600;
  await again.seller.confirm();
  assert.equal(only(again).state, 'unconfirmed');
  assert.equal(only(again).delivered, false);
  sound(again);
});

test('a transaction already counted for another sale: 503, nothing sent, and the chain is not read', async () => {
  const w = await world();
  const firstId = newId();
  const delivered = await send(w, '/v1/search?n=1', await payment(w, '/v1/search?n=1', firstId));
  assert.equal(delivered.status, 200);
  await delivered.arrayBuffer();
  const [counted] = [...w.facilitator.chain.executed.keys()];
  // A second sale, for which the facilitator names the first sale's transaction and moves nothing.
  const id = newId();
  w.facilitator.claimTransaction = counted;
  const refused = await send(w, '/v1/search?n=2', await payment(w, '/v1/search?n=2', id, buyer()));
  assert.equal(refused.status, 402);
  await refused.arrayBuffer();
  w.facilitator.claimTransaction = undefined;

  const again = await restart(w);
  const second = sales(again)[1]!;
  assert.deepEqual(pathOf(second), ['received', 'verified', 'settling', 'claimed']);
  assert.equal(second.transaction, counted);
  const reads = again.head.reads;
  const response = await reask(again, '/v1/search?n=2', id);
  assert.equal(response.status, 503);
  assert.ok(!(await response.text()).includes('what was paid for'));
  assert.equal(again.head.reads, reads, 'a transaction counted for another sale is not read for this one');
  assert.deepEqual(pathOf(sales(again)[1]!), ['received', 'verified', 'settling', 'claimed']);
  assert.equal(again.facilitator.chain.transfers, 1, 'one transfer, and it paid for one sale');
});

test('many re-asks at once: one read of the chain, and one `delivered` line', async () => {
  const id = newId();
  const w = await stoppedBetweenClaimedAndSeen(await world(), '/v1/search', id);
  const before = asked(w);
  const reads = w.head.reads;
  const header = await reaskHeader(w, '/v1/search', id);
  // The read is held open until every other re-ask has been answered: no clock decides this test.
  w.head.hold = true;
  const all = burst(w.seller.url, '/v1/search', 200, () => ({ 'payment-signature': header }));
  await until(() => w.lines.filter((line) => line.includes(' 503 (the sale is still being settled or confirmed)')).length === 199, 30_000);
  assert.equal(w.head.reads, reads + 1, 'one read is under way, and 199 were asked to wait');
  w.head.release();
  const answers = await all;
  const byStatus = new Map<number, number>();
  for (const answer of answers) byStatus.set(answer.status, (byStatus.get(answer.status) ?? 0) + 1);
  assert.deepEqual([...byStatus].sort(), [[200, 1], [503, 199]], 'the one that made the read is answered; the others are asked to wait');
  assert.equal(answers.find((answer) => answer.status === 200)!.body, WHAT_WAS_PAID_FOR);
  for (const answer of answers) if (answer.status !== 200) assert.ok(!answer.body.includes('what was paid for'));
  assert.equal(w.head.reads, reads + 1, 'one read, however many asked');
  let sale = only(w);
  assert.equal(facts(sale, 'seen'), 1);
  assert.equal(facts(sale, 'delivered'), 1);
  assert.equal(facts(sale, 'redelivered'), 0);

  // Asked again at once by all of them: sent again five times at most, and never read again.
  const more = await burst(w.seller.url, '/v1/search', 200, () => ({ 'payment-signature': header }));
  assert.equal(more.filter((answer) => answer.status === 200).length, MAX_REDELIVERIES);
  assert.equal(w.head.reads, reads + 1);
  sale = only(w);
  assert.equal(facts(sale, 'seen'), 1);
  assert.equal(facts(sale, 'delivered'), 1);
  assert.equal(facts(sale, 'redelivered'), MAX_REDELIVERIES);
  assert.deepEqual(asked(w), before, 'nothing was verified, settled, asked of the API or moved');
  sound(w);
});

test('only the same request under the sale\'s identifier causes a read: not another request, another identifier, or a question about its status', async () => {
  const id = newId();
  const w = await stoppedBetweenClaimedAndSeen(await world(), '/v1/search?q=addis', id);
  const reads = w.head.reads;
  const history = only(w).history.length;

  const otherRequest = await reask(w, '/v1/search?q=elsewhere', id);
  assert.equal(otherRequest.status, 409);
  await otherRequest.arrayBuffer();
  const otherIdentifier = await reask(w, '/v1/search?q=addis', newId());
  assert.equal(otherIdentifier.status, 402);
  await otherIdentifier.arrayBuffer();
  const status = await send(w, '/v1/search?q=addis', await reaskHeader(w, '/v1/search?q=addis', id, { anchor: { info: { ask: 'status' } } }));
  assert.equal(status.status, 204);
  await status.arrayBuffer();

  assert.equal(w.head.reads, reads, 'none of them reached the chain');
  assert.equal(only(w).history.length, history, 'and none wrote a line');
});

test('a claim that names no transaction has nothing to read: 503, as it was', async () => {
  const w = await world();
  const id = newId();
  // The facilitator moves the money, and says it settled without saying where.
  w.facilitator.settleAnswer = (body) => {
    const auth = body.paymentPayload.payload.authorization;
    w.facilitator.chain.execute(auth);
    return { json: { success: true, transaction: '', network: NETWORK.id, payer: auth.from } };
  };
  const paid = await send(w, '/v1/search', await payment(w, '/v1/search', id));
  assert.equal(paid.status, 402);
  await paid.arrayBuffer();
  w.facilitator.settleAnswer = undefined;
  const sale = only(w);
  assert.equal(sale.state, 'claimed');
  assert.equal(sale.transaction, undefined);

  const reads = w.head.reads;
  const response = await reask(w, '/v1/search', id);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('retry-after'), '60');
  await response.arrayBuffer();
  assert.equal(w.head.reads, reads);
  assert.deepEqual(pathOf(only(w)), ['received', 'verified', 'settling', 'claimed']);

  // The confirmer finds the transfer by its authorisation, and the answer is sent then.
  await w.seller.confirm();
  const after = await reask(w, '/v1/search', id);
  assert.equal(after.status, 200);
  assert.equal(await after.text(), WHAT_WAS_PAID_FOR);
  sound(w);
});

test('the confirmer decides the sale while the re-ask reads: no `seen` is written after its decision, and the answer is delivered once', async () => {
  const id = newId();
  const w = await stoppedBetweenClaimedAndSeen(await world(), '/v1/search', id);
  // The confirmer is at work on the sale, waiting for the chain at its finalised block, when the buyer asks again.
  let letConfirmerRead = () => {};
  const readAtFinalised = w.final.transferIn.bind(w.final);
  w.final.transferIn = async (...read) => {
    await new Promise<void>((resolve) => (letConfirmerRead = resolve));
    return readAtFinalised(...read);
  };
  const finalReads = w.final.reads;
  const pass = w.seller.confirm();
  await until(() => w.final.reads === finalReads + 1);
  const reads = w.head.reads;
  w.head.hold = true;
  const asking = reask(w, '/v1/search', id);
  await until(() => w.head.reads === reads + 1);
  letConfirmerRead();
  await pass;
  assert.deepEqual(pathOf(only(w)).slice(-2), ['confirmed', '+delivery_failed'], 'the confirmer decided it first');
  w.head.release();
  const response = await asking;
  assert.equal(response.status, 200);
  assert.equal(await response.text(), WHAT_WAS_PAID_FOR);
  assert.deepEqual(pathOf(only(w)), ['received', 'verified', 'settling', 'claimed', 'confirmed', '+delivery_failed', '+delivered']);
  sound(w);
});

test('a proxy stopped while it reads for a re-ask writes nothing, and the next start answers the re-ask', async () => {
  const id = newId();
  const w = await stoppedBetweenClaimedAndSeen(await world(), '/v1/search', id);
  const reads = w.head.reads;
  w.head.hold = true;
  const lost = reask(w, '/v1/search', id).then(
    (response) => response.arrayBuffer().then(() => assert.fail('the buyer was answered, and the test needs the proxy to have stopped first')),
    () => undefined,
  );
  await until(() => w.head.reads === reads + 1);
  const again = await restart(w);
  await lost;
  w.head.release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(pathOf(only(again)), ['received', 'verified', 'settling', 'claimed'], 'nothing was written by the stopped proxy');
  assert.ok(!w.lines.some((line) => /STOPPED/.test(line)), 'and it did not report its ledger as broken');

  const response = await reask(again, '/v1/search', id);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), WHAT_WAS_PAID_FOR);
  assert.deepEqual(pathOf(only(again)), ['received', 'verified', 'settling', 'claimed', '+seen', '+delivered']);
  assert.equal(again.facilitator.chain.transfers, 1);
  sound(again);
});

test('a sale left `settling` is as it was: 503 until the confirmer has read it at the finalised block, and the latest block is not read for it', async () => {
  const first = await world();
  const id = newId();
  const header = await payment(first, '/v1/search', id);
  // The facilitator moves the money as soon as it is asked, and is slow to say so. The proxy stops before it hears.
  first.facilitator.onRequest = (path, body) => {
    if (path === '/settle') first.facilitator.chain.execute(body.paymentPayload.payload.authorization);
  };
  first.facilitator.settleDelayMs = 1200;
  const lost = send(first, '/v1/search', header).then(
    (response) => response.arrayBuffer().then(() => assert.fail('the buyer was answered, and the test needs the proxy to have stopped first')),
    () => undefined,
  );
  await until(() => first.facilitator.count('/settle') === 1);
  const w = await restart(first);
  await lost;
  w.facilitator.onRequest = undefined;
  w.facilitator.settleDelayMs = 0;
  const sale = only(w);
  assert.equal(sale.state, 'settling');
  assert.equal(sale.transaction, undefined, 'the proxy never heard which transaction');

  const reads = w.head.reads;
  const early = await reask(w, '/v1/search', id);
  assert.equal(early.status, 503);
  assert.equal(early.headers.get('retry-after'), '60');
  await early.arrayBuffer();
  assert.equal(w.head.reads, reads, 'there is no transaction to read');
  assert.equal(only(w).state, 'settling');

  await w.seller.confirm();
  const after = await reask(w, '/v1/search', id);
  assert.equal(after.status, 200);
  assert.equal(await after.text(), WHAT_WAS_PAID_FOR);
  assert.deepEqual(pathOf(only(w)).slice(-3), ['confirmed', '+delivery_failed', '+delivered']);
  assert.equal(w.head.reads, reads);
  sound(w);
});

test('a route that delivers on the facilitator\'s word is as it was: the re-ask is answered without a read, and no `seen` is written', async () => {
  const w = await world((file) => {
    file.delivery = 'facilitator';
  });
  const id = newId();
  const header = await payment(w, '/v1/search', id);
  // The buyer leaves while the payment settles: the money moves and the answer is lost.
  w.facilitator.settleDelayMs = 300;
  const leaving = new AbortController();
  const gone = send(w, '/v1/search', header, { signal: leaving.signal }).then(
    () => assert.fail('the buyer was answered, and the test needs it to have left'),
    () => undefined,
  );
  await until(() => w.facilitator.count('/settle') === 1);
  leaving.abort();
  await gone;
  await until(() => sales(w).some((sale) => sale.facts.includes('delivery_failed')));
  w.facilitator.settleDelayMs = 0;
  assert.deepEqual(pathOf(only(w)), ['received', 'verified', 'settling', 'claimed', '+delivery_failed']);

  const again = await restart(w);
  const response = await reask(again, '/v1/search', id);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), WHAT_WAS_PAID_FOR);
  assert.equal(again.head.reads, 0, 'the latest block was never read');
  assert.deepEqual(pathOf(only(again)), ['received', 'verified', 'settling', 'claimed', '+delivery_failed', '+delivered']);
  sound(again);
});
