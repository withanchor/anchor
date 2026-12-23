/**
 * The seller's sales ledger (docs/seller.md section 4, invariants S2 to S5)
 * and `checkSaleLedger`, which reads one the way `checkLedger` reads a
 * buyer's. Every state and every fact is written and read back; every move
 * the design does not list is refused; neither kind of ledger opens the
 * other.
 */
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  assertSaleTransition,
  checkLedger,
  checkSaleLedger,
  InvalidSaleTransition,
  Ledger,
  LedgerKindMismatch,
  LedgerLocked,
  LedgerNetworkMismatch,
  SALE_TERMINAL,
  SALE_TRANSITIONS,
  saleIdFor,
  SaleLedger,
  TORN_SUFFIX,
  type SaleRequest,
  type SaleSource,
  type SaleState,
} from '../src/index.ts';

const NET = { id: 'eip155:84532', realFunds: false };
const PAY_TO = '0x1111111111111111111111111111111111111111';
const BINDING = { network: NET, payTo: PAY_TO };
const HASH = 'ab'.repeat(32);
const OTHER_HASH = 'cd'.repeat(32);
const tx = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;

const fresh = (name = 'sales.ledger.jsonl') => join(mkdtempSync(join(tmpdir(), 'sales-')), name);

let nonce = 0;
function request(edit: Partial<SaleRequest> = {}): SaleRequest {
  nonce += 1;
  return {
    key: `eip155:84532|0x036cbd53842c5426634e7929541ec2318f3dcf7e|0x2222222222222222222222222222222222222222|0x${nonce.toString(16).padStart(64, '0')}`,
    route: 'GET /v1/search',
    fingerprint: `sha256:${HASH}`,
    payer: '0x2222222222222222222222222222222222222222',
    payTo: PAY_TO,
    asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    authorised: '10000',
    validBefore: 1_797_674_461,
    facilitator: 'payai',
    delivery: 'included',
    flow: 'authorization',
    ...edit,
  };
}

const finalised = { finalised: true, block: 12_345_678 };
const delivery = { bytes: 2048, sha256: HASH, complete: true };

/**
 * A ledger with every state and every fact the design names, each written
 * by the source the design says writes it. Returns the sale ids by the way
 * each one ended.
 */
function everything(path: string) {
  const ledger = new SaleLedger(path, BINDING);
  const ids: Record<string, string> = {};
  const start = (name: string, edit: Partial<SaleRequest> = {}) => (ids[name] = ledger.receive(request(edit)).id);

  start('refused');
  ledger.move(ids.refused!, 'refused', 'facilitator', { note: 'invalid_signature' });
  ledger.record(ids.refused!, 'late_payment', 'chain', { ...finalised, transaction: tx(90), amount: '10000' });
  // What it paid is owed back, and the ledger records that it was returned (docs/refunds.md section 5).
  ledger.record(ids.refused!, 'refund_sent', 'proxy', { transaction: tx(92), amount: '10000' });
  ledger.record(ids.refused!, 'refunded', 'chain', { ...finalised, transaction: tx(92), amount: '10000' });

  start('cancelled');
  ledger.move(ids.cancelled!, 'verified', 'facilitator');
  ledger.move(ids.cancelled!, 'cancelled', 'proxy', { note: 'the API failed' });
  ledger.record(ids.cancelled!, 'expired_unused', 'chain', finalised);

  start('paid');
  ledger.move(ids.paid!, 'verified', 'facilitator');
  ledger.move(ids.paid!, 'settling', 'proxy');
  ledger.move(ids.paid!, 'claimed', 'facilitator', { transaction: tx(1) });
  ledger.record(ids.paid!, 'seen', 'chain', { transaction: tx(1), block: 12_345_678, finalised: false });
  ledger.record(ids.paid!, 'delivered', 'proxy', { delivery, status: 200 });
  ledger.move(ids.paid!, 'confirmed', 'chain', { ...finalised, transaction: tx(1), logIndex: 4, settled: '10000' });
  ledger.record(ids.paid!, 'redelivered', 'proxy', { delivery, status: 200 });
  ledger.record(ids.paid!, 'refund_sent', 'proxy', { transaction: tx(91), amount: '10000' });
  ledger.record(ids.paid!, 'refunded', 'chain', { ...finalised, transaction: tx(91), amount: '10000' });

  start('falsely');
  ledger.move(ids.falsely!, 'verified', 'facilitator');
  ledger.move(ids.falsely!, 'settling', 'proxy');
  ledger.move(ids.falsely!, 'claimed', 'facilitator', { transaction: tx(2) });
  ledger.move(ids.falsely!, 'unconfirmed', 'chain', { ...finalised, transaction: tx(2), note: 'no such transfer' });

  start('unknownPaid', { flow: 'upfront' });
  ledger.move(ids.unknownPaid!, 'verified', 'facilitator');
  ledger.move(ids.unknownPaid!, 'settling', 'proxy');
  ledger.move(ids.unknownPaid!, 'unknown', 'proxy', { note: 'settle timed out' });
  ledger.move(ids.unknownPaid!, 'confirmed', 'chain', { ...finalised, transaction: tx(3), logIndex: 1, settled: '10000' });
  ledger.record(ids.unknownPaid!, 'delivery_failed', 'proxy', { note: 'paid and nothing was delivered' });

  start('unknownFailed');
  ledger.move(ids.unknownFailed!, 'verified', 'facilitator');
  ledger.move(ids.unknownFailed!, 'settling', 'proxy');
  ledger.move(ids.unknownFailed!, 'unknown', 'proxy');
  ledger.move(ids.unknownFailed!, 'failed', 'chain', { ...finalised, note: 'expired unused' });

  start('restartPaid');
  ledger.move(ids.restartPaid!, 'verified', 'facilitator');
  ledger.move(ids.restartPaid!, 'settling', 'proxy');
  ledger.move(ids.restartPaid!, 'confirmed', 'chain', { ...finalised, transaction: tx(4), logIndex: 2, settled: '10000' });

  start('restartFailed');
  ledger.move(ids.restartFailed!, 'verified', 'facilitator');
  ledger.move(ids.restartFailed!, 'settling', 'proxy');
  ledger.move(ids.restartFailed!, 'failed', 'chain', finalised);

  start('open');
  ledger.move(ids.open!, 'verified', 'facilitator');
  ledger.move(ids.open!, 'settling', 'proxy');
  ledger.close();
  return ids;
}

test('sale states: ten, five of them final, and the listed moves are the design\'s', () => {
  assert.deepEqual(Object.keys(SALE_TRANSITIONS).sort(), ['cancelled', 'claimed', 'confirmed', 'failed', 'received', 'refused', 'settling', 'unconfirmed', 'unknown', 'verified']);
  assert.deepEqual([...SALE_TERMINAL].sort(), ['cancelled', 'confirmed', 'failed', 'refused', 'unconfirmed']);
  assert.deepEqual(SALE_TRANSITIONS, {
    received: ['verified', 'refused', 'cancelled'],
    verified: ['settling', 'cancelled'],
    settling: ['claimed', 'unknown', 'confirmed', 'failed'],
    claimed: ['confirmed', 'unconfirmed'],
    unknown: ['confirmed', 'failed'],
    refused: [],
    cancelled: [],
    confirmed: [],
    failed: [],
    unconfirmed: [],
  });
  for (const state of SALE_TERMINAL) assert.deepEqual(SALE_TRANSITIONS[state], []);
});

test('assertSaleTransition: a move not listed is refused, and so is one from the wrong source or from a read that was not final (S4, S5)', () => {
  const writer: Record<SaleState, SaleSource> = {
    received: 'proxy',
    refused: 'facilitator',
    verified: 'facilitator',
    cancelled: 'proxy',
    settling: 'proxy',
    claimed: 'facilitator',
    unknown: 'proxy',
    confirmed: 'chain',
    failed: 'chain',
    unconfirmed: 'chain',
  };
  const states = Object.keys(SALE_TRANSITIONS) as SaleState[];
  const sources: SaleSource[] = ['proxy', 'facilitator', 'chain'];
  let allowed = 0;
  for (const from of states) {
    for (const to of states) {
      for (const source of sources) {
        for (const final of [true, false]) {
          const legal = SALE_TRANSITIONS[from].includes(to) && source === writer[to] && (source !== 'chain' || final);
          if (legal) {
            assert.doesNotThrow(() => assertSaleTransition('sale_x', from, to, source, final), `${from} -> ${to} by ${source}`);
            allowed += 1;
          } else {
            assert.throws(() => assertSaleTransition('sale_x', from, to, source, final), InvalidSaleTransition, `${from} -> ${to} by ${source}, final ${final}`);
          }
        }
      }
    }
  }
  // 13 listed moves: the seven the proxy or the facilitator writes pass either way, the chain's six only when final.
  assert.equal(allowed, 7 * 2 + 6);
  assert.throws(() => assertSaleTransition('sale_x', 'claimed', 'confirmed', 'facilitator', true), /claim/);
  assert.throws(() => assertSaleTransition('sale_x', 'unknown', 'confirmed', 'chain', false), /finalised/);
});

test('every state and every fact is written, and the ledger reopens and says the same', () => {
  const path = fresh();
  const ids = everything(path);
  for (const read of [SaleLedger.read(path, BINDING), new SaleLedger(path, BINDING).sales()]) {
    const byId = new Map(read.map((sale) => [sale.id, sale]));
    const state = (name: string) => byId.get(ids[name]!)!.state;
    assert.equal(state('refused'), 'refused');
    assert.equal(state('cancelled'), 'cancelled');
    assert.equal(state('paid'), 'confirmed');
    assert.equal(state('falsely'), 'unconfirmed');
    assert.equal(state('unknownPaid'), 'confirmed');
    assert.equal(state('unknownFailed'), 'failed');
    assert.equal(state('restartPaid'), 'confirmed');
    assert.equal(state('restartFailed'), 'failed');
    assert.equal(state('open'), 'settling');

    const paid = byId.get(ids.paid!)!;
    assert.deepEqual(paid.amounts, { authorised: '10000', settled: '10000', refunded: '10000' });
    assert.equal(paid.transaction, tx(1));
    assert.equal(paid.delivered, true);
    assert.deepEqual(paid.delivery, delivery);
    assert.deepEqual(paid.facts, ['seen', 'delivered', 'redelivered', 'refund_sent', 'refunded']);
    assert.equal(paid.id, saleIdFor(paid.request.key));
    assert.deepEqual(byId.get(ids.refused!)!.facts, ['late_payment', 'refund_sent', 'refunded']);
    assert.deepEqual(byId.get(ids.refused!)!.amounts, { authorised: '10000', refunded: '10000' }, 'refused, paid late, and paid back: nothing was ever settled as a sale');
    assert.deepEqual(byId.get(ids.cancelled!)!.facts, ['expired_unused']);
    assert.deepEqual(byId.get(ids.unknownPaid!)!.facts, ['delivery_failed']);
    assert.equal(byId.get(ids.falsely!)!.amounts.settled, undefined, 'an unconfirmed sale settled nothing');
    assert.equal(byId.get(ids.falsely!)!.delivered, false);
  }
  const check = checkSaleLedger(path, { network: NET.id, payTo: PAY_TO });
  assert.deepEqual(check.findings, []);
  assert.equal(check.sales, 9);
  assert.deepEqual(check.states, { refused: 1, cancelled: 1, confirmed: 3, unconfirmed: 1, failed: 2, settling: 1 });
  assert.deepEqual(check.open.map((sale) => [sale.saleId, sale.state]), [[ids.open, 'settling']]);
  assert.equal(check.network, NET.id);
  assert.equal(check.payTo?.toLowerCase(), PAY_TO);
});

test('the first line binds the file to its network and its receiving address, and names its kind', () => {
  const path = fresh();
  new SaleLedger(path, BINDING).close();
  const [first] = readFileSync(path, 'utf8').split('\n');
  const binding = JSON.parse(first!);
  assert.deepEqual(binding.ledger, { kind: 'sales', network: NET.id, payTo: PAY_TO });
  assert.equal(binding.seq, 1);
  // It opens again on the same, with the address written in any case.
  new SaleLedger(path, { network: NET, payTo: PAY_TO.toUpperCase().replace('0X', '0x') }).close();
  assert.throws(() => new SaleLedger(path, { network: { id: 'eip155:8453', realFunds: true }, payTo: PAY_TO }), LedgerNetworkMismatch);
  assert.throws(() => new SaleLedger(path, { network: NET, payTo: '0x3333333333333333333333333333333333333333' }), (error: Error) => error instanceof LedgerNetworkMismatch && /receiving address/.test(error.message));
  assert.equal(readFileSync(path, 'utf8').split('\n').filter(Boolean).length, 1, 'a refusal writes nothing');
});

test('neither kind of ledger opens the other (LedgerKindMismatch), and nothing is written to either', () => {
  const sales = fresh();
  everything(sales);
  const before = readFileSync(sales);
  assert.throws(() => new Ledger(sales, NET), LedgerKindMismatch);
  assert.throws(() => Ledger.read(sales, NET), LedgerKindMismatch);
  assert.throws(() => new Ledger(sales), LedgerKindMismatch);
  assert.ok(readFileSync(sales).equals(before));
  assert.equal(existsSync(sales + '.lock'), false, 'the refusal leaves no lock');

  // A sales file with only its binding line in it is refused too.
  const empty = fresh();
  new SaleLedger(empty, BINDING).close();
  assert.throws(() => new Ledger(empty, NET), LedgerKindMismatch);

  const buyer = fresh('buyer.ledger.jsonl');
  const ledger = new Ledger(buyer, NET);
  ledger.create('p1', { idempotencyKey: 'k1', agentId: 'a', destination: '0xS', amount: '1', asset: 'USDC' });
  ledger.close();
  const buyerBytes = readFileSync(buyer);
  assert.throws(() => new SaleLedger(buyer, BINDING), LedgerKindMismatch);
  assert.throws(() => SaleLedger.read(buyer, BINDING), LedgerKindMismatch);
  assert.ok(readFileSync(buyer).equals(buyerBytes));

  // The buyer's binding is written as it always was: no kind, no address.
  assert.deepEqual(JSON.parse(readFileSync(buyer, 'utf8').split('\n')[0]!).ledger, { network: NET.id });
  // And the check of the wrong kind says which to use.
  assert.match(checkLedger(sales).findings.map((f) => f.message).join('\n'), /sales ledger.*checkSaleLedger/);
  assert.match(checkSaleLedger(buyer).findings.map((f) => f.message).join('\n'), /buyer.*checkLedger/);
});

test('S2: one key is one sale, for ever, and its id is derived from the key', () => {
  const path = fresh();
  const ledger = new SaleLedger(path, BINDING);
  const first = request();
  const sale = ledger.receive(first);
  assert.equal(sale.id, saleIdFor(first.key));
  assert.equal(ledger.byKey(first.key)?.id, sale.id);
  assert.throws(() => ledger.receive({ ...first }), /already/);
  ledger.move(sale.id, 'refused', 'facilitator');
  assert.throws(() => ledger.receive({ ...first }), /already/, 'a refused authorisation is still one sale');
  ledger.close();
  const again = new SaleLedger(path, BINDING);
  assert.throws(() => again.receive({ ...first }), /already/, 'and after a restart');
  again.close();
});

test('S5: every move the ledger refuses is refused before anything is written', () => {
  const path = fresh();
  const ledger = new SaleLedger(path, BINDING);
  const id = ledger.receive(request()).id;
  const size = () => readFileSync(path).length;
  const refused = (what: string, act: () => unknown, pattern?: RegExp | (new (...args: any[]) => Error)) => {
    const before = size();
    assert.throws(act, pattern ?? Error, what);
    assert.equal(size(), before, `${what}: nothing written`);
  };
  refused('not listed', () => ledger.move(id, 'settling', 'proxy'), InvalidSaleTransition);
  refused('verified by the proxy', () => ledger.move(id, 'verified', 'proxy'), InvalidSaleTransition);
  ledger.move(id, 'verified', 'facilitator');
  ledger.move(id, 'settling', 'proxy');
  refused('claimed by the proxy', () => ledger.move(id, 'claimed', 'proxy'), InvalidSaleTransition);
  refused('confirmed at a block that is not final', () => ledger.move(id, 'confirmed', 'chain', { finalised: false, transaction: tx(7), logIndex: 0, block: 1, settled: '10000' }), InvalidSaleTransition);
  refused('confirmed with no transaction', () => ledger.move(id, 'confirmed', 'chain', { ...finalised, logIndex: 0, settled: '10000' }));
  refused('settled more than authorised', () => ledger.move(id, 'confirmed', 'chain', { ...finalised, transaction: tx(7), logIndex: 0, settled: '10001' }), /settled/);
  refused('delivered before any settlement (S1)', () => ledger.record(id, 'delivered', 'proxy', { delivery, status: 200 }), /deliver/);
  refused('a fact from the wrong source', () => ledger.record(id, 'seen', 'proxy', { transaction: tx(7), block: 1, finalised: false }));
  refused('an unknown sale', () => ledger.move('sale_nope', 'verified', 'facilitator'), /no sale/);
  ledger.move(id, 'claimed', 'facilitator', { transaction: tx(7) });
  ledger.record(id, 'delivered', 'proxy', { delivery, status: 200 });
  refused('delivered twice (S2)', () => ledger.record(id, 'delivered', 'proxy', { delivery, status: 200 }), /once/);
  refused('redelivered with other content', () => ledger.record(id, 'redelivered', 'proxy', { delivery: { ...delivery, sha256: OTHER_HASH }, status: 200 }), /same content/);
  ledger.move(id, 'confirmed', 'chain', { ...finalised, transaction: tx(7), logIndex: 0, settled: '10000' });
  refused('out of a final state', () => ledger.move(id, 'unconfirmed', 'chain', finalised), InvalidSaleTransition);
  refused('refunded more than settled', () => ledger.record(id, 'refunded', 'chain', { ...finalised, transaction: tx(8), amount: '10001' }), /refunded/);
  refused('a closing fact on a paid sale', () => ledger.record(id, 'expired_unused', 'chain', finalised));

  // S4: one transaction confirms one sale.
  const other = ledger.receive(request()).id;
  ledger.move(other, 'verified', 'facilitator');
  ledger.move(other, 'settling', 'proxy');
  refused('a transaction already counted for another sale', () => ledger.move(other, 'confirmed', 'chain', { ...finalised, transaction: tx(7), logIndex: 0, settled: '10000' }), /another sale/);
  refused('a request for another receiving address', () => ledger.receive(request({ payTo: '0x3333333333333333333333333333333333333333' })), /receiving address/);
  refused('an amount that is not a whole number', () => ledger.receive(request({ authorised: '0.01' })), /authorised/);
  ledger.close();
  assert.deepEqual(checkSaleLedger(path).findings, []);
});

/** A sale that was verified and then cancelled, with nothing else said of it. */
function cancelledSale(ledger: SaleLedger, edit: Partial<SaleRequest> = {}): string {
  const id = ledger.receive(request(edit)).id;
  ledger.move(id, 'verified', 'facilitator');
  ledger.move(id, 'cancelled', 'proxy', { note: 'the API failed' });
  return id;
}

test('a refused or cancelled sale that was paid late can be refunded, up to what it paid, and stays what it was', () => {
  const path = fresh();
  const ledger = new SaleLedger(path, BINDING);
  const size = () => readFileSync(path).length;
  const refused = (what: string, act: () => unknown, pattern: RegExp) => {
    const before = size();
    assert.throws(act, pattern, what);
    assert.equal(size(), before, `${what}: nothing written`);
  };
  const refund = (id: string, amount: string, n: number) => {
    ledger.record(id, 'refund_sent', 'proxy', { transaction: tx(n), amount });
    return ledger.record(id, 'refunded', 'chain', { ...finalised, transaction: tx(n), amount });
  };

  // Cancelled, and its authorisation paid the seller anyway.
  const late = cancelledSale(ledger);
  refused('before the late payment is on record', () => ledger.record(late, 'refund_sent', 'proxy', { transaction: tx(50), amount: '10000' }), /late_payment|no money/);
  refused('before the late payment is on record', () => ledger.record(late, 'refunded', 'chain', { ...finalised, transaction: tx(50), amount: '10000' }), /late_payment|no money/);
  ledger.record(late, 'late_payment', 'chain', { ...finalised, transaction: tx(40), amount: '10000' });
  refused('more than was paid', () => ledger.record(late, 'refunded', 'chain', { ...finalised, transaction: tx(50), amount: '10001' }), /more than/);
  refused('from a read that was not final', () => ledger.record(late, 'refunded', 'chain', { finalised: false, block: 1, transaction: tx(50), amount: '10000' }), /finalised/);
  refused('refunded by the proxy\'s word', () => ledger.record(late, 'refunded', 'proxy', { transaction: tx(50), amount: '10000' }), /chain/);
  refused('with no transaction', () => ledger.record(late, 'refunded', 'chain', { ...finalised, amount: '10000' }), /transaction/);
  refused('with no amount', () => ledger.record(late, 'refunded', 'chain', { ...finalised, transaction: tx(50) }), /how much/);
  const after = refund(late, '10000', 50);
  assert.equal(after.state, 'cancelled', 'a refund moves nothing (S5)');
  assert.deepEqual(after.amounts, { authorised: '10000', refunded: '10000' });
  assert.deepEqual(after.facts, ['late_payment', 'refund_sent', 'refunded']);
  refused('a second refund of what was already paid back', () => ledger.record(late, 'refunded', 'chain', { ...finalised, transaction: tx(51), amount: '1' }), /more than/);

  // A late payment whose line says no amount paid what was authorised: `paidIn` finds exactly that.
  const unnamed = cancelledSale(ledger, { authorised: '7000' });
  ledger.record(unnamed, 'late_payment', 'chain', { ...finalised, transaction: tx(41) });
  refused('more than was authorised', () => ledger.record(unnamed, 'refunded', 'chain', { ...finalised, transaction: tx(52), amount: '7001' }), /more than/);
  assert.equal(refund(unnamed, '7000', 52).amounts.refunded, '7000');

  // Refused or cancelled and never paid: there is nothing to give back.
  const unpaid = cancelledSale(ledger);
  refused('a cancelled sale nobody paid', () => ledger.record(unpaid, 'refunded', 'chain', { ...finalised, transaction: tx(53), amount: '10000' }), /late_payment|no money/);
  ledger.record(unpaid, 'expired_unused', 'chain', finalised);
  refused('a cancelled sale that expired unused', () => ledger.record(unpaid, 'refund_sent', 'proxy', { transaction: tx(53), amount: '10000' }), /late_payment|no money/);
  refused('a cancelled sale that expired unused', () => ledger.record(unpaid, 'refunded', 'chain', { ...finalised, transaction: tx(53), amount: '10000' }), /late_payment|no money/);

  // The states money never reached are as before: no refund.
  const failed = ledger.receive(request()).id;
  ledger.move(failed, 'verified', 'facilitator');
  ledger.move(failed, 'settling', 'proxy');
  refused('a sale still settling', () => ledger.record(failed, 'refunded', 'chain', { ...finalised, transaction: tx(54), amount: '10000' }), /not a fact about/);
  ledger.move(failed, 'failed', 'chain', finalised);
  refused('a failed sale', () => ledger.record(failed, 'refunded', 'chain', { ...finalised, transaction: tx(54), amount: '10000' }), /not a fact about/);
  ledger.close();
  assert.deepEqual(checkSaleLedger(path, { network: NET.id, payTo: PAY_TO }).findings, []);
});

test('a ledger that holds a late sale\'s refund replays to the same sales every time it is read', () => {
  const path = fresh();
  everything(path);
  const text = readFileSync(path, 'utf8');
  assert.match(text, /"refused","to":"refused","source":"chain","kind":"refunded"/, 'the new line is in the file');
  const first = SaleLedger.read(path, BINDING);
  for (let round = 0; round < 3; round += 1) {
    // Once as a reader, once as the writer, which appends nothing to a sound file.
    assert.deepEqual(SaleLedger.read(path, BINDING), first);
    const writer = new SaleLedger(path, BINDING);
    assert.deepEqual(writer.sales(), first);
    writer.close();
  }
  assert.equal(readFileSync(path, 'utf8'), text, 'reading it and opening it wrote nothing');
});

test('a sales ledger written before a late payment could be refunded opens and reads as it did', () => {
  // As 0.2.0-beta.0 wrote it: a cancelled sale paid late, and a confirmed sale refunded.
  const key = (n: number) => `eip155:84532|0x036cbd53842c5426634e7929541ec2318f3dcf7e|0x2222222222222222222222222222222222222222|0x${n.toString(16).padStart(64, 'e')}`;
  const made = (n: number) => ({ ...request(), key: key(n) });
  const [late, paid] = [saleIdFor(key(1)), saleIdFor(key(2))];
  const at = '2026-12-18T10:00:00.000Z';
  const lines = [
    { seq: 1, at, ledger: { kind: 'sales', network: NET.id, payTo: PAY_TO } },
    { seq: 2, at, saleId: late, from: null, to: 'received', source: 'proxy', request: made(1) },
    { seq: 3, at, saleId: late, from: 'received', to: 'verified', source: 'facilitator' },
    { seq: 4, at, saleId: late, from: 'verified', to: 'cancelled', source: 'proxy', note: 'the API failed (timeout); settle was never asked' },
    { seq: 5, at, saleId: late, from: 'cancelled', to: 'cancelled', source: 'chain', kind: 'late_payment', finalised: true, transaction: tx(60), block: 7, amount: '10000' },
    { seq: 6, at, saleId: paid, from: null, to: 'received', source: 'proxy', request: made(2) },
    { seq: 7, at, saleId: paid, from: 'received', to: 'verified', source: 'facilitator' },
    { seq: 8, at, saleId: paid, from: 'verified', to: 'settling', source: 'proxy' },
    { seq: 9, at, saleId: paid, from: 'settling', to: 'claimed', source: 'facilitator', transaction: tx(61) },
    { seq: 10, at, saleId: paid, from: 'claimed', to: 'confirmed', source: 'chain', transaction: tx(61), logIndex: 0, block: 8, finalised: true, settled: '10000' },
    { seq: 11, at, saleId: paid, from: 'confirmed', to: 'confirmed', source: 'proxy', kind: 'refund_sent', transaction: tx(62), amount: '10000' },
    { seq: 12, at, saleId: paid, from: 'confirmed', to: 'confirmed', source: 'chain', kind: 'refunded', finalised: true, block: 9, transaction: tx(62), amount: '10000' },
  ];
  const path = fresh();
  writeFileSync(path, lines.map((line) => JSON.stringify(line) + '\n').join(''));
  const before = readFileSync(path, 'utf8');
  const sales = new Map(SaleLedger.read(path, BINDING).map((sale) => [sale.id, sale]));
  assert.equal(sales.get(late)!.state, 'cancelled');
  assert.deepEqual(sales.get(late)!.facts, ['late_payment']);
  assert.deepEqual(sales.get(late)!.amounts, { authorised: '10000', refunded: '0' });
  assert.deepEqual(sales.get(paid)!.amounts, { authorised: '10000', settled: '10000', refunded: '10000' });
  assert.deepEqual(checkSaleLedger(path, { network: NET.id, payTo: PAY_TO }).findings, []);
  // And it is written on from there: the late payment is paid back.
  const ledger = new SaleLedger(path, BINDING);
  ledger.record(late, 'refund_sent', 'proxy', { transaction: tx(63), amount: '10000' });
  ledger.record(late, 'refunded', 'chain', { ...finalised, transaction: tx(63), amount: '10000' });
  ledger.close();
  assert.ok(readFileSync(path, 'utf8').startsWith(before), 'nothing that was there was changed');
  assert.equal(SaleLedger.read(path, BINDING).find((sale) => sale.id === late)!.amounts.refunded, '10000');
});

test('a reader takes no lock and writes nothing; a second writer is refused', () => {
  const path = fresh();
  everything(path);
  const writer = new SaleLedger(path, BINDING);
  assert.throws(() => new SaleLedger(path, BINDING), LedgerLocked);
  const before = readFileSync(path);
  assert.equal(SaleLedger.read(path, BINDING).length, 9);
  assert.ok(readFileSync(path).equals(before));
  writer.close();
  new SaleLedger(path, BINDING).close();
});

test('an unfinished last line is moved aside by the writer; any other bad line stops the open, for writing and for reading', () => {
  const path = fresh();
  everything(path);
  appendFileSync(path, '{"seq":99,"at":"2026');
  const reader = SaleLedger.read(path, BINDING);
  assert.equal(reader.length, 9, 'a reader passes over a line its writer has not finished');
  new SaleLedger(path, BINDING).close();
  assert.ok(readFileSync(path, 'utf8').endsWith('\n'));
  assert.match(readFileSync(path + TORN_SUFFIX, 'utf8'), /"seq\\":99/);

  const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean);
  lines.splice(3, 0, 'not json');
  writeFileSync(path, lines.map((line) => line + '\n').join(''));
  assert.throws(() => new SaleLedger(path, BINDING), /line 4/);
  assert.throws(() => SaleLedger.read(path, BINDING), /line 4/);
  assert.equal(existsSync(path + '.lock'), false);
  const check = checkSaleLedger(path);
  assert.deepEqual(check.findings.map((f) => [f.kind, f.line]), [['unreadable-line', 4]]);
});

test('checkSaleLedger reports every problem with its line, and never calls sound a file the ledger refuses', () => {
  const path = fresh();
  everything(path);
  const sound = readFileSync(path, 'utf8').split('\n').filter(Boolean);
  const variants: string[][] = [];
  for (let i = 0; i < sound.length; i += 1) {
    variants.push(sound.filter((_, j) => j !== i)); // a line missing
    variants.push([...sound.slice(0, i + 1), sound[i]!, ...sound.slice(i + 1)]); // a line twice
    const changed = JSON.parse(sound[i]!);
    if (changed.source) variants.push(sound.map((line, j) => (j === i ? JSON.stringify({ ...changed, source: changed.source === 'chain' ? 'proxy' : 'chain' }) : line)));
    if (changed.to) variants.push(sound.map((line, j) => (j === i ? JSON.stringify({ ...changed, to: 'confirmed' }) : line)));
  }
  let refusedCount = 0;
  for (const lines of variants) {
    const file = fresh();
    writeFileSync(file, lines.map((line) => line + '\n').join(''));
    let refused = false;
    try {
      SaleLedger.read(file, BINDING);
    } catch {
      refused = true;
    }
    const findings = checkSaleLedger(file, { network: NET.id, payTo: PAY_TO }).findings;
    assert.equal(findings.length > 0, refused, `the check and the ledger disagree about:\n${lines.join('\n')}\n${JSON.stringify(findings)}`);
    if (refused) refusedCount += 1;
  }
  assert.ok(refusedCount > variants.length / 2, `most changes are refused (${refusedCount} of ${variants.length})`);
});

test('checkSaleLedger: a file that is not there, another network, another address, and a binding written twice are findings', () => {
  assert.equal(checkSaleLedger(fresh()).findings[0]?.kind, 'file');
  const path = fresh();
  everything(path);
  assert.match(checkSaleLedger(path, { network: 'eip155:8453' }).findings[0]!.message, /eip155:84532/);
  assert.match(checkSaleLedger(path, { payTo: '0x3333333333333333333333333333333333333333' }).findings[0]!.message, /receiving address/);
  appendFileSync(path, JSON.stringify({ seq: 200, at: 'x', ledger: { kind: 'sales', network: NET.id, payTo: '0x3333333333333333333333333333333333333333' } }) + '\n');
  assert.equal(checkSaleLedger(path).findings[0]?.kind, 'network');
  assert.throws(() => SaleLedger.read(path, BINDING), LedgerNetworkMismatch);
});

test('a ledger written to after it is closed writes nothing, and never into a file opened since', () => {
  const first = fresh();
  const ledger = new SaleLedger(first, BINDING);
  ledger.close();
  const second = fresh();
  const next = new SaleLedger(second, BINDING);
  const before = readFileSync(second);
  assert.throws(() => ledger.receive(request()), /closed/);
  assert.ok(readFileSync(second).equals(before), 'the file opened since is untouched');
  assert.equal(readFileSync(first, 'utf8').split('\n').filter(Boolean).length, 1);
  next.close();
});
