/**
 * The buyer finds out about a refund (docs/refunds.md, section 6, and the
 * tests of section 8):
 *
 *   withanchor receipt <payment> --ask-seller          asks an Anchor seller
 *   withanchor receipt <payment> --refund <transaction>  checks one a person names
 *
 * A buyer buys through the real proxy with `withanchor fetch`. The seller
 * refunds with `withanchor sell refund`, through its own signer. The buyer
 * then asks, reads the chain itself, and records what the chain shows.
 *
 * Held here:
 *
 *   both ledgers    a refund is in the seller's sales ledger, in the buyer's
 *                   ledger and on the chain, once each
 *   the chain       a transaction for another amount, address or token, one
 *                   from before the payment, the payment's own and one
 *                   already recorded for another payment record nothing,
 *                   whether a person names it or the seller does
 *   not yet         a transaction that is not final records nothing, and is
 *                   recorded when asked again later
 *   who sent it     the receipt says whether the refund came from the
 *                   address that was paid or from another
 *   asking          asking for a status sends no content, is not a
 *                   redelivery, and writes nothing in the sales ledger
 *   one writer      while another program holds the ledger, the receipt
 *                   shows the refund and says it was not recorded; the
 *                   same for a ledger that belongs with another network's
 *
 * All offline: the chain and the facilitator are fakes on localhost, the
 * signers are started in this process, and every passphrase is made up here.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger, type Payment, type Sale } from '@withanchor/core';
import { PAIR_SUFFIX } from '@withanchor/mcp';
import { createRefundFile, removeRefundFile, type RefundFile } from '@withanchor/seller';
import { CLI_USAGE, INIT_LEDGER } from '../src/index.ts';
import { makeRefundWorld, PRICE, TESTNET, type RefundWorld } from './refund-world.ts';

const stranger = privateKeyToAccount(generatePrivateKey()).address;
const OTHER_TOKEN = '0x000000000000000000000000000000000000dEaD';

let w: RefundWorld;
let ledgerPath: string;

before(async () => {
  w = await makeRefundWorld();
  ledgerPath = join(w.buyer.project, INIT_LEDGER);
});

after(async () => {
  await w?.close();
});

const same = (a: string | undefined, b: string) => a !== undefined && a.toLowerCase() === b.toLowerCase();
/** The buyer's payment for a sale. */
const paymentFor = (sale: Sale): Payment => w.bought().find((payment) => same(payment.verifiedRef, sale.transaction!))!;
const paymentNow = (id: string): Payment => w.bought().find((payment) => payment.id === id)!;
const ledgerText = () => readFileSync(ledgerPath, 'utf8');
const refundedLine = /^refunded {4}/m;

test('a refund is in both ledgers and on the chain: the seller sends it, the buyer asks, checks the chain itself, and records it with who sent it', async () => {
  assert.match(CLI_USAGE, /receipt <payment>/);
  const sale = await w.sale();
  const payment = paymentFor(sale);
  assert.equal(payment.state, 'completed');
  const buyer = sale.request.payer;

  // Before any refund: the receipt has none, and the seller, asked, speaks of none. Asking is not a redelivery.
  const plain = await w.buy(['receipt', payment.id]);
  assert.equal(plain.code, 0, plain.all);
  assert.doesNotMatch(plain.out, /refund/i);
  const sales = readFileSync(w.salesFile, 'utf8');
  const text = ledgerText();
  const none = await w.buy(['receipt', payment.id, '--ask-seller']);
  assert.equal(none.code, 0, none.all);
  assert.match(none.err, /^receipt: the seller was asked, and speaks of no refund of this payment/m);
  assert.equal(none.out, plain.out, 'the receipt is the same');
  assert.doesNotMatch(none.all, /what was paid for/, 'no content came with the answer');
  assert.equal(readFileSync(w.salesFile, 'utf8'), sales, 'the seller wrote nothing: it was not a redelivery');
  assert.equal(ledgerText(), text);

  // The seller refunds, with its own signer and a rule for this buyer.
  const rule = await w.sell(['policy', 'create', '--asset', 'USDC', '--max-per-payment', PRICE, '--max-total', '2000000', '--destination', buyer, '--expires-in', '1h', '--id', 'refunds', '--replace']);
  assert.equal(rule.code, 0, rule.all);
  const transfers = w.chain.transfers;
  const sent = await w.sell(['sell', 'refund', sale.id], ['refund']);
  assert.equal(sent.code, 0, sent.all);
  assert.equal(w.chain.transfers, transfers + 1, 'on the chain, once');
  await w.proxy.confirm();
  const refunded = w.saleNow(sale.id);
  assert.equal(refunded.amounts.refunded, PRICE, 'in the seller\'s sales ledger');
  const transaction = refunded.history.find((event) => event.kind === 'refunded')!.transaction!;
  const onChain = await w.chain.transferTo!(TESTNET.token.address as `0x${string}`, buyer as `0x${string}`, PRICE, transaction as `0x${string}`);
  assert.ok(onChain !== undefined && onChain !== 'no_receipt');
  const wallet = onChain.from;
  assert.ok(!same(wallet, w.payTo), 'the seller refunds from another wallet than the one it is paid at');

  // The buyer asks. The seller's word is a pointer; the chain is read, and what it shows is recorded.
  const told = await w.buy(['receipt', payment.id, '--ask-seller']);
  assert.equal(told.code, 0, told.all);
  assert.match(told.out, /^REFUNDED: 0\.01 USDC came back to the address that paid\.$/m);
  const line = told.out.split('\n').find((each) => refundedLine.test(each))!;
  assert.ok(line.includes(`0.01 USDC, by ${transaction}, from ${wallet.toLowerCase()}, which is not the address that was paid`), line);
  assert.match(line, /The chain shows that transfer; it cannot show that it was meant as this refund/);
  assert.match(told.err, /^receipt: recorded in the ledger/m);
  assert.deepEqual(paymentNow(payment.id).refund, { transaction, amount: PRICE, sender: wallet.toLowerCase() });
  assert.equal(paymentNow(payment.id).state, 'completed');

  // From then on the receipt has it, read from the ledger alone.
  const recorded = ledgerText();
  const after = await w.buy(['receipt', payment.id]);
  assert.equal(after.code, 0, after.all);
  assert.equal(after.out, told.out);
  // Asked again, or named by hand: it is recorded once, and nothing more is written.
  for (const again of [['--ask-seller'], ['--refund', transaction]]) {
    const ran = await w.buy(['receipt', payment.id, ...again]);
    assert.equal(ran.code, 0, ran.all);
    assert.match(ran.err, /already recorded/);
    assert.equal(ran.out, told.out);
  }
  // A payment is refunded once: another transfer of the same amount is not a second refund.
  const second = w.chain.transfer({ from: wallet, to: buyer, value: PRICE });
  const twice = await w.buy(['receipt', payment.id, '--refund', second]);
  assert.equal(twice.code, 1, twice.all);
  assert.match(twice.err, /A payment is refunded once/);
  assert.equal(ledgerText(), recorded);
  assert.equal(paymentNow(payment.id).history.filter((event) => event.kind === 'refund').length, 1);
  const check = await w.buy(['ledger', 'check', ledgerPath]);
  assert.equal(check.code, 0, check.all);
});

test('receipt --refund: a transaction the chain does not show as this payment\'s refund records nothing, and one that is not final is recorded later', async () => {
  const first = paymentFor(await w.sale());
  const sale = await w.sale();
  const payment = paymentFor(sale);
  const buyer = sale.request.payer;
  // A transfer of the right amount to the buyer, made before the third payment and after the first two.
  const before = w.chain.transfer({ from: stranger, to: buyer, value: PRICE });
  const later = paymentFor(await w.sale());

  const receipt = (await w.buy(['receipt', later.id])).out;
  const text = ledgerText();
  const wrong: Array<[string, string, RegExp]> = [
    ['one unit less', w.chain.transfer({ from: w.payTo, to: buyer, value: '9999' }), /does not show 10000 of/],
    ['to another address', w.chain.transfer({ from: w.payTo, to: stranger, value: PRICE }), /does not show 10000 of/],
    ['in another token', w.chain.transfer({ from: w.payTo, to: buyer, value: PRICE, token: OTHER_TOKEN }), /does not show 10000 of/],
    ['from before the payment', before, /not after the payment/],
    ['the payment itself', later.verifiedRef!, /it is the transaction that paid/],
    ['a transaction the chain does not have', `0x${'9d'.repeat(32)}`, /no receipt/],
  ];
  for (const [what, transaction, why] of wrong) {
    const ran = await w.buy(['receipt', later.id, '--refund', transaction]);
    assert.equal(ran.code, what === 'a transaction the chain does not have' ? 3 : 1, `${what}: ${ran.all}`);
    assert.match(ran.err, why, what);
    assert.match(ran.err, /Nothing was recorded/, what);
    assert.equal(ran.out, receipt, `${what}: the receipt has no refund`);
    assert.equal(ledgerText(), text, `${what}: nothing was written`);
  }
  // Not a transaction at all, no value, both ways at once: the command is refused before anything is read.
  for (const args of [['--refund', 'the one from Tuesday'], ['--refund'], ['--refund', before, '--ask-seller'], ['--refund', `0x${'ab'.repeat(31)}`]]) {
    const ran = await w.buy(['receipt', later.id, ...args]);
    assert.equal(ran.code, 2, ran.all);
    assert.equal(ran.out, '');
  }
  assert.equal(ledgerText(), text);

  // A real refund that is not final yet: nothing is recorded, and the exit code says to ask again.
  const transaction = w.chain.transfer({ from: w.payTo, to: buyer, value: PRICE });
  w.chain.notFinal.add(transaction);
  const soon = await w.buy(['receipt', payment.id, '--refund', transaction]);
  assert.equal(soon.code, 3, soon.all);
  assert.match(soon.err, /no receipt for .* at its finalised block yet/);
  assert.match(soon.err, /Nothing was recorded/);
  assert.equal(ledgerText(), text);
  w.chain.notFinal.delete(transaction);
  const done = await w.buy(['receipt', payment.id, '--refund', transaction]);
  assert.equal(done.code, 0, done.all);
  // This one came from the address that was paid, and the receipt says so.
  const line = done.out.split('\n').find((each) => refundedLine.test(each))!;
  assert.ok(line.includes(`0.01 USDC, by ${transaction}, from ${w.payTo.toLowerCase()}, the address that was paid`), line);
  assert.deepEqual(paymentNow(payment.id).refund, { transaction, amount: PRICE, sender: w.payTo.toLowerCase() });

  // One transfer is one payment's refund: it is not taken again for another payment of the same amount.
  const recorded = ledgerText();
  for (const other of [first, later]) {
    const ran = await w.buy(['receipt', other.id, '--refund', transaction]);
    assert.equal(ran.code, 1, ran.all);
    assert.match(ran.err, /already recorded as the refund of another payment/);
    assert.equal(paymentNow(other.id).refund, undefined);
  }
  assert.equal(ledgerText(), recorded);
});

test('a buyer told of a refund by the seller that the chain does not show records nothing; a payment with no seller to ask is not asked', async () => {
  const sale = await w.sale();
  const payment = paymentFor(sale);
  const text = ledgerText();
  // The seller's refund file names a transfer of less than was paid. Its proxy answers "refunded" with that pointer.
  const short = w.chain.transfer({ from: w.payTo, to: sale.request.payer, value: '9999' });
  const file: RefundFile = { version: 1, sale: sale.id, network: TESTNET.id, asset: sale.request.asset, amount: PRICE, buyer: sale.request.payer, by: 'sent', transaction: short, startedAt: new Date().toISOString() };
  createRefundFile(w.refundsFolder, file);
  const told = await w.buy(['receipt', payment.id, '--ask-seller']);
  assert.equal(told.code, 1, told.all);
  assert.match(told.err, new RegExp(`the seller says it refunded this payment, by ${short}`));
  assert.match(told.err, /does not show 10000 of/);
  assert.match(told.err, /Nothing was recorded/);
  assert.doesNotMatch(told.out, /refund/i);
  assert.equal(ledgerText(), text);
  assert.equal(paymentNow(payment.id).refund, undefined);
  removeRefundFile(w.refundsFolder, sale.id);

  // A refund the seller started and names no transaction for yet: nothing to check, and nothing recorded.
  createRefundFile(w.refundsFolder, { ...file, by: 'send', wallet: stranger, ledger: join(tmpdir(), 'a-payment-ledger.jsonl'), transfers: [`refund-${sale.id}`], transaction: undefined });
  const started = await w.buy(['receipt', payment.id, '--ask-seller']);
  removeRefundFile(w.refundsFolder, sale.id);
  assert.equal(started.code, 3, started.all);
  assert.match(started.err, /the seller says it is refunding this payment, and names no transaction yet\. Nothing was recorded/);
  assert.doesNotMatch(started.out, /refund/i);
  assert.equal(ledgerText(), text);

  // A payment the ledger does not hold, and one that is a transfer: nobody is asked. The transfer is the
  // seller's own refund from the first test, in its payment ledger.
  const unknown = await w.buy(['receipt', `0x${'77'.repeat(32)}`, '--ask-seller']);
  assert.equal(unknown.code, 1);
  assert.match(unknown.err, /holds no payment/);
  const transfer = w.payments().find((each) => each.state === 'completed' && each.request.resource?.startsWith('transfer'));
  assert.ok(transfer, 'the seller\'s own refund transfer, in its payment ledger');
  const asked = await w.sell(['receipt', transfer.id, '--ask-seller']);
  assert.equal(asked.code, 1, asked.all);
  assert.match(asked.err, /a transfer has no seller to ask/);
});

test('while another program holds the ledger, the receipt shows the refund and says it was not recorded', async () => {
  const sale = await w.sale();
  const payment = paymentFor(sale);
  const transaction = w.chain.transfer({ from: w.payTo, to: sale.request.payer, value: PRICE });
  const text = ledgerText();
  // A payment server on these settings: the ledger's one writer, for as long as it runs.
  const server = new Ledger(ledgerPath, TESTNET);
  try {
    const held = await w.buy(['receipt', payment.id, '--refund', transaction]);
    assert.equal(held.code, 0, held.all);
    const line = held.out.split('\n').find((each) => refundedLine.test(each))!;
    assert.ok(line.includes(`0.01 USDC, by ${transaction}, from ${w.payTo.toLowerCase()}, the address that was paid`), held.out);
    assert.match(line, /NOT RECORDED/);
    assert.match(held.err, /^receipt: not recorded: /m);
    assert.match(held.err, /holds the ledger/);
    assert.equal(ledgerText(), text, 'nothing was written');
    assert.equal(server.get(payment.id)!.refund, undefined);
  } finally {
    server.close();
  }
  // Once it is free, the same command records it.
  const free = await w.buy(['receipt', payment.id, '--refund', transaction]);
  assert.equal(free.code, 0, free.all);
  assert.doesNotMatch(free.out, /NOT RECORDED/);
  assert.deepEqual(paymentNow(payment.id).refund, { transaction, amount: PRICE, sender: w.payTo.toLowerCase() });
});

test('a ledger that belongs with another network\'s is not written to by itself: the receipt shows the refund and says it was not recorded', async () => {
  const sale = await w.sale();
  const payment = paymentFor(sale);
  const transaction = w.chain.transfer({ from: w.payTo, to: sale.request.payer, value: PRICE });
  const text = ledgerText();
  // Damaged, it still says that there is a second ledger: what cannot be read is not taken for nothing.
  const pair = `${ledgerPath}${PAIR_SUFFIX}`;
  writeFileSync(pair, 'not readable');
  try {
    const shown = await w.buy(['receipt', payment.id, '--refund', transaction]);
    assert.equal(shown.code, 0, shown.all);
    assert.match(shown.out, /NOT RECORDED/);
    assert.match(shown.err, /^receipt: not recorded: /m);
    // By the folder's real name, which is not always the one a temporary folder is reached by.
    assert.ok(shown.err.includes(realpathSync.native(pair)), shown.err);
    assert.equal(ledgerText(), text, 'nothing was written');
    // What only reads goes on working.
    assert.equal((await w.buy(['receipt', payment.id])).code, 0);
  } finally {
    rmSync(pair);
  }
  assert.doesNotMatch((await w.buy(['receipt', payment.id, '--refund', transaction])).out, /NOT RECORDED/);
});

test('a ledger that changes while the chain is read: the transfer is checked again under the lock, and is not recorded for two payments', async () => {
  const first = paymentFor(await w.sale());
  const sale = await w.sale();
  const second = paymentFor(sale);
  const transaction = w.chain.transfer({ from: w.payTo, to: sale.request.payer, value: PRICE });
  // Another program records this transfer as the first payment's refund while this command is reading the chain.
  let raced = false;
  const racing = new Proxy(w.chain, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property !== 'transferTo') return typeof value === 'function' ? value.bind(target) : value;
      return async (...args: Parameters<NonNullable<typeof target.transferTo>>) => {
        if (!raced) {
          raced = true;
          const other = new Ledger(ledgerPath, TESTNET);
          try {
            other.recordRefund(first.id, { transaction, amount: PRICE, sender: w.payTo.toLowerCase() });
          } finally {
            other.close();
          }
        }
        return target.transferTo!(...args);
      };
    },
  });
  const ran = await w.buy(['receipt', second.id, '--refund', transaction], { reach: { ...w.buyer.io.reach, chain: racing } });
  assert.equal(raced, true);
  assert.equal(ran.code, 1, ran.all);
  assert.match(ran.err, /already recorded as the refund of another payment/);
  assert.match(ran.err, /Nothing was recorded/);
  assert.doesNotMatch(ran.out, /refund/i);
  assert.equal(paymentNow(second.id).refund, undefined);
  assert.equal(paymentNow(first.id).refund!.transaction, transaction);
  assert.equal(w.bought().filter((payment) => payment.refund?.transaction === transaction).length, 1, 'one transfer, one payment\'s refund');
});

test('a payment for a POST: the seller is not asked for its status, because the body is not kept', async () => {
  // A payment for a POST, as the engine records one: the method and the body's hash, never the body.
  const ledger = new Ledger(ledgerPath, TESTNET);
  const id = randomUUID();
  // A port nothing listens on: if the seller were asked, the answer would be "could not be asked now", exit 3.
  ledger.create(id, { idempotencyKey: 'question-1', agentId: 'agent', destination: w.payTo, amount: PRICE, asset: 'USDC', resource: 'http://127.0.0.1:9/v1/ask', maxAmount: PRICE, intentId: 'question-1', method: 'POST', bodySha256: 'ab'.repeat(32) });
  ledger.transition(id, 'authorized', 'reported', { policyId: 'pol_test', policyVersion: 1 });
  ledger.transition(id, 'submitting', 'reported', { provider: 'x402', providerContext: { maxValiditySeconds: 60, payer: stranger, deliverySecret: 'cd'.repeat(32) } });
  ledger.transition(id, 'submitted', 'reported', { providerRef: `0x${'ab'.repeat(32)}` });
  ledger.transition(id, 'completed', 'verified', { providerRef: `0x${'ab'.repeat(32)}` });
  ledger.close();

  const asked = await w.buy(['receipt', id, '--ask-seller']);
  assert.equal(asked.code, 1, asked.all);
  assert.match(asked.err, /the seller was not asked: this payment was for a POST, and its body is not kept/);
  assert.match(asked.err, /--refund <transaction>/);
});
