/**
 * `withanchor sell refund <sale>`: a buyer's money sent back, once
 * (docs/refunds.md, sections 1 to 4 and the tests of section 8).
 *
 * A buyer buys through the real proxy with `withanchor fetch`. The seller
 * refunds with `withanchor sell refund`, which sends through `withanchor
 * send`, the seller's own signer and a rule the seller signed. The proxy
 * then reads the chain and records the refund in the sales ledger.
 *
 * Held here:
 *
 *   a person       without one at a terminal, or without the typed word,
 *                  nothing happens, in every form of the command
 *   which sales    unknown, not confirmed yet, unpaid and already refunded
 *                  are refused, each with its reason
 *   the rule       no rule for the buyer's address: nothing is sent, and the
 *                  exact `policy create` line is printed. Run as printed, it
 *                  is enough
 *   once           a refund is in the seller's payment ledger, on the chain
 *                  and in the sales ledger once. A second run, a run from
 *                  another ledger and one with another wallet send nothing
 *   a kill         at each point of a run, running it again never sends twice
 *   three tries    after the chain showed three attempts failed, the next
 *                  name is in the refund file before it is used
 *   --sent         a transaction for another amount, address or token, one
 *                  from before the sale, and one already used record nothing
 *   --cancel       is refused once anything was or may have been sent
 *
 * All offline: the chain and the facilitator are fakes on localhost, the
 * signers are started in this process, and every passphrase is made up here.
 * A kill is the command stopped by an error thrown at that point: what is
 * on disk is what a killed process leaves.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { checkSaleLedger, decimalFromUnits, hardCapFor, SaleLedger, type Sale } from '@withanchor/core';
import { createRefundFile, refundTransferName, removeRefundFile, type RefundFile } from '@withanchor/seller';
import { networkNamed } from '@withanchor/x402';
import { CLI_USAGE, runCli, type CliIo } from '../src/index.ts';
import { salesLedgerFor } from '../src/sell.ts';
import { makeRefundWorld, PRICE, TESTNET, type RefundWorld } from './refund-world.ts';
import { RULE_PASSPHRASE, WALLET_PASSPHRASE } from './world.ts';

const friend = privateKeyToAccount(generatePrivateKey()).address;
const stranger = privateKeyToAccount(generatePrivateKey()).address;
const OTHER_TOKEN = '0x000000000000000000000000000000000000dEaD';

let w: RefundWorld;
/** The buyer's address: who paid, and who is refunded. */
let buyerAddress: string;
/** The seller's wallet: where refunds come from. Known once the first refund is on the chain. */
let wallet: string;

before(async () => {
  w = await makeRefundWorld();
  // The seller's everyday rule: it lists a friend, and not any buyer.
  const rule = await w.sell(['policy', 'create', '--asset', 'USDC', '--max-per-payment', '20000', '--max-total', '500000', '--destination', friend, '--expires-in', '1h']);
  assert.equal(rule.code, 0, rule.all);
});

after(async () => {
  await w?.close();
});

beforeEach(() => {
  // Whatever an earlier test did to the pretend chain's clock, this one starts at the present.
  w.chain.now = Math.floor(Date.now() / 1000);
  w.facilitator.mode = 'ok';
  delete w.relay.answer;
  delete w.relay.at;
});

/** What has moved, been asked and been written so far. */
const state = () => ({ transfers: w.chain.transfers, settles: w.settles(), payments: w.payments().length, sales: readFileSync(w.salesFile, 'utf8') });
const fileOf = (sale: Sale) => w.file(sale.id) as RefundFile | undefined;
const refundFacts = (sale: Sale) => w.saleNow(sale.id).facts.filter((fact) => fact.startsWith('refund'));
const clean = () => assert.deepEqual(checkSaleLedger(w.salesFile, { network: TESTNET.id, payTo: w.payTo }).findings, []);
/** The seller's payments made under a sale's refund names. */
const sentFor = (sale: Sale) => w.payments().filter((payment) => payment.request.intentId?.startsWith(refundTransferName(sale.id)));
/** A rule for the seller that allows refunds to the buyer, with room for every signature these tests ask for. */
const allowBuyer = async () => {
  const rule = await w.sell(['policy', 'create', '--asset', 'USDC', '--max-per-payment', PRICE, '--max-total', '2000000', '--destination', buyerAddress, '--expires-in', '1h', '--id', 'refunds', '--replace']);
  assert.equal(rule.code, 0, rule.all);
};

test('sell refund is in the usage; without a person at a terminal, or without the typed word, nothing happens', async () => {
  assert.match(CLI_USAGE, /^ {2}sell refund <sale>/m);
  const help = await w.sell(['sell', 'refund', '--help']);
  assert.equal(help.code, 0);
  assert.match(help.out, /sell refund <sale> --sent <transaction>/);
  assert.match(help.out, /sell refund <sale> --cancel/);

  const sale = await w.sale();
  buyerAddress = sale.request.payer;
  const transaction = w.chain.transfer({ from: stranger, to: buyerAddress, value: PRICE });
  const before = state();
  const untouched = (what: string) => {
    assert.deepEqual(state(), before, `${what}: nothing moved, nothing was asked of the facilitator, nothing was written`);
    assert.equal(w.file(sale.id), undefined, `${what}: no refund file`);
  };
  const forms = [['sell', 'refund', sale.id], ['sell', 'refund', sale.id, '--sent', transaction], ['sell', 'refund', sale.id, '--cancel']];

  // Nobody at a terminal: a program, an agent, a pipe.
  for (const args of forms) {
    for (const nobody of [{ terminal: false }, { line: undefined }, { terminal: false, line: undefined }]) {
      const ran = await w.sell(args, [], nobody);
      assert.equal(ran.code, 2, ran.all);
      assert.match(ran.err, /^sell refund: this needs a person at a terminal/);
      assert.match(ran.err, /Nothing was done/);
      assert.equal(ran.out, '');
      assert.deepEqual(ran.asked, []);
      untouched(args.join(' '));
    }
  }
  // No option, variable or input says yes for the person.
  for (const extra of [['--yes'], ['--force'], ['-y'], ['--confirm', 'refund'], ['refund']]) {
    const ran = await w.sell(['sell', 'refund', sale.id, ...extra], [], { terminal: false });
    assert.equal(ran.code, 2, ran.all);
    untouched(extra.join(' '));
  }
  w.seller.io.env.ANCHOR_REFUND = 'refund';
  w.seller.io.env.ANCHOR_YES = '1';
  assert.equal((await w.sell(['sell', 'refund', sale.id], [], { terminal: false })).code, 2);
  delete w.seller.io.env.ANCHOR_REFUND;
  delete w.seller.io.env.ANCHOR_YES;
  untouched('a variable');

  // A person who types anything but the word.
  await allowBuyer();
  for (const typed of ['', 'yes', 'y', 'Refund', 'refund it', 'REFUND']) {
    const ran = await w.sell(['sell', 'refund', sale.id], [typed]);
    assert.equal(ran.code, 1, ran.all);
    assert.match(ran.err, /not sent\. Nothing was changed/);
    assert.equal(ran.asked.length, 1);
    assert.match(ran.asked[0]!, /Type "refund" to send it/);
    untouched(`typed "${typed}"`);
    const recorded = await w.sell(['sell', 'refund', sale.id, '--sent', transaction], [typed]);
    assert.equal(recorded.code, 1, recorded.all);
    assert.match(recorded.err, /not recorded\. Nothing was changed/);
    untouched(`--sent, typed "${typed}"`);
  }
  // What the person is shown before they type: the sale, as it is.
  const shown = await w.sell(['sell', 'refund', sale.id], ['no']);
  for (const part of [`Refund sale ${sale.id}`, '0.01 USDC', buyerAddress, 'base-sepolia', 'GET /v1/search', /delivered\s+yes/, 'A transfer cannot be taken back.']) {
    assert.match(shown.out, typeof part === 'string' ? new RegExp(part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) : part);
  }
  assert.doesNotMatch(shown.out, /window you state/);
  // Eight days on, the seller's seven-day window has passed, and it says so. It is still the person's to decide.
  const later = await w.sell(['sell', 'refund', sale.id], ['no'], { now: () => new Date(Date.now() + 8 * 86_400_000) });
  assert.match(later.out, /The refund window you state, 7 days, has passed for this sale/);
  untouched('shown');

  // --cancel with nothing started says so. With a refund started, only the word cancels it.
  const nothing = await w.sell(['sell', 'refund', sale.id, '--cancel']);
  assert.equal(nothing.code, 1);
  assert.match(nothing.err, /no refund was started/);
  // A refund that was started and not sent: the run is stopped as soon as its file is written.
  class Stopped extends Error {}
  await assert.rejects(
    w.sell(['sell', 'refund', sale.id], ['refund'], {
      out: (line) => {
        if (line.startsWith('The refund file is written')) throw new Stopped();
      },
    }),
    Stopped,
  );
  const mine = fileOf(sale)!;
  assert.deepEqual([mine.by, mine.transfers, mine.transaction], ['send', [refundTransferName(sale.id)], undefined]);
  for (const typed of ['', 'yes', 'refund', 'Cancel']) {
    const ran = await w.sell(['sell', 'refund', sale.id, '--cancel'], [typed]);
    assert.equal(ran.code, 1, ran.all);
    assert.match(ran.err, /not cancelled\. Nothing was changed/);
    assert.deepEqual(w.file(sale.id), mine);
  }
  const cancelled = await w.sell(['sell', 'refund', sale.id, '--cancel'], ['cancel']);
  assert.equal(cancelled.code, 0, cancelled.all);
  assert.equal(w.file(sale.id), undefined);
  untouched('cancelled');
});

test('a sale that is not in the ledger, not confirmed yet, or that no money arrived for is refused, and nobody is asked to type', async () => {
  const before = state();
  const unknown = await w.sell(['sell', 'refund', `sale_${'0'.repeat(32)}`]);
  assert.equal(unknown.code, 1, unknown.all);
  assert.match(unknown.err, /holds no sale/);
  assert.deepEqual(unknown.asked, []);
  assert.deepEqual(state(), before);

  // Paid a moment ago: the facilitator says settled, and the chain has not been read at its finalised block.
  const waiting = await w.sale(false);
  const early = await w.sell(['sell', 'refund', waiting.id]);
  assert.equal(early.code, 3, early.all);
  assert.match(early.err, /cannot be refunded: it is claimed, still being confirmed/);
  assert.match(early.err, /Ask again later/);
  assert.deepEqual(early.asked, []);
  const tx = w.chain.transfer({ from: stranger, to: buyerAddress, value: PRICE });
  assert.equal((await w.sell(['sell', 'refund', waiting.id, '--sent', tx])).code, 3);
  assert.equal(w.file(waiting.id), undefined);

  // The facilitator refuses the payment: a sale in the ledger that nobody paid.
  w.facilitator.mode = 'refuse';
  const sales = w.sales().length;
  const refused = await w.buy(['fetch', `${w.proxy.url}/v1/search?q=unpaid`, '--max', '0.01']);
  assert.notEqual(refused.code, 0);
  w.facilitator.mode = 'ok';
  const unpaid = w.sales().at(-1)!;
  assert.equal(w.sales().length, sales + 1);
  assert.equal(unpaid.state, 'refused');
  const mark = { transfers: w.chain.transfers, settles: w.settles(), payments: w.payments().length };
  for (const args of [['sell', 'refund', unpaid.id], ['sell', 'refund', unpaid.id, '--sent', tx]]) {
    const ran = await w.sell(args);
    assert.equal(ran.code, 1, ran.all);
    assert.match(ran.err, /cannot be refunded: it is refused, and no money arrived for it/);
    assert.deepEqual(ran.asked, []);
    assert.equal(w.file(unpaid.id), undefined);
  }
  assert.deepEqual({ transfers: w.chain.transfers, settles: w.settles(), payments: w.payments().length }, mark);
  await w.proxy.confirm();
  assert.equal(w.saleNow(waiting.id).state, 'confirmed');
});

test('no rule for the buyer: nothing is sent, and the policy create line it prints is enough. Then the refund is in the payment ledger, on the chain and in the sales ledger, once', async () => {
  const sale = await w.sale();
  // Back to the everyday rule, which lists a friend and no buyer.
  assert.equal((await w.sell(['policy', 'create', '--asset', 'USDC', '--max-per-payment', '20000', '--max-total', '500000', '--destination', friend, '--expires-in', '1h', '--replace'])).code, 0);
  const before = state();
  const stopped = await w.sell(['sell', 'refund', sale.id, '--wait', '0'], ['refund']);
  assert.equal(stopped.code, 1, stopped.all);
  assert.match(stopped.err, /does not list the buyer's address/);
  assert.match(stopped.err, /Nothing was signed or recorded/);
  assert.deepEqual(state(), before);
  assert.equal(w.file(sale.id), undefined, 'no refund file: nothing was started');

  // The exact line: this address, this amount, one hour. These settings have a rule in force, which is replaced only when told to.
  const line = stopped.err.split('\n').find((each) => each.includes('policy create'))!.trim();
  assert.equal(line, `npx @withanchor/cli@beta policy create --asset USDC --max-per-payment ${PRICE} --max-total ${PRICE} --destination ${buyerAddress} --expires-in 1h --id refund-${sale.id} --replace`);
  assert.match(stopped.err, /give refunds a profile of their own/);
  // A rule that lists the buyer and allows less than the refund is not enough either, and nothing is recorded for it.
  assert.equal((await w.sell(['policy', 'create', '--asset', 'USDC', '--max-per-payment', '9999', '--max-total', '9999', '--destination', buyerAddress, '--expires-in', '1h', '--replace'])).code, 0);
  const small = await w.sell(['sell', 'refund', sale.id, '--wait', '0'], ['refund']);
  assert.equal(small.code, 1, small.all);
  assert.match(small.err, /allows at most 0\.009999 USDC a payment, and the refund is 0\.01 USDC/);
  assert.ok(small.err.includes(line));
  assert.deepEqual(state(), before);

  // Run as printed, by the person, at their terminal.
  const signed = await w.sell(line.slice('npx @withanchor/cli@beta '.length).split(' '));
  assert.equal(signed.code, 0, signed.all);

  const sent = await w.sell(['sell', 'refund', sale.id], ['refund']);
  assert.equal(sent.code, 0, sent.all);
  assert.match(sent.out, /The refund file is written/);
  assert.match(sent.out, /Refund sent: 0\.01 USDC to /);
  assert.match(sent.out, /The proxy reads the chain at its finalised block and then records the refund/);
  assert.equal(w.settles(), before.settles + 1);
  assert.equal(w.chain.transfers, before.transfers + 1);

  // In the seller's payment ledger: one completed transfer, under the refund's name, with every mark `send` leaves.
  const [payment, ...others] = sentFor(sale);
  assert.deepEqual(others, []);
  assert.equal(payment!.state, 'completed');
  assert.equal(payment!.request.intentId, `refund-${sale.id}`);
  assert.equal(payment!.request.resource, `transfer:refund-${sale.id}`);
  assert.equal(payment!.request.amount, PRICE);
  assert.equal(payment!.request.destination.toLowerCase(), buyerAddress.toLowerCase());
  const transaction = payment!.verifiedRef!;
  // On the chain: exactly that amount, to the buyer, from the seller's wallet.
  const moved = w.chain.received.get(transaction)!;
  assert.deepEqual([moved.to.toLowerCase(), moved.value], [buyerAddress.toLowerCase(), PRICE]);
  wallet = moved.from;
  assert.notEqual(wallet.toLowerCase(), w.payTo.toLowerCase(), 'the wallet that refunds is not the address that is paid');
  // In the refund file: the wallet, the ledger, the name, and the transaction.
  const file = fileOf(sale)!;
  assert.equal(file.by, 'send');
  assert.equal(file.wallet!.toLowerCase(), wallet.toLowerCase());
  assert.equal(file.transaction, transaction);
  assert.deepEqual(file.transfers, [`refund-${sale.id}`]);
  assert.ok(existsSync(file.ledger!));

  // The sales ledger has nothing yet: the proxy is its one writer. Earnings and the receipt show the refund as started.
  assert.deepEqual(refundFacts(sale), []);
  const pending = await w.sell(['sell', 'earnings']);
  assert.match(pending.out, /refunds started and not confirmed by the chain yet/);
  assert.ok(pending.out.includes(`${sale.id}  a refund of 0.01 USDC was started on`));
  assert.ok(pending.out.includes(`sent by ${transaction}, and the chain has not confirmed it yet`));
  assert.doesNotMatch(pending.out, /^refunded {6}/m);
  const receiptBefore = await w.sell(['sell', 'receipt', sale.id]);
  assert.match(receiptBefore.out, /^refunded {4}not yet: a refund of 0\.01 USDC was started on /m);

  // Run again before the proxy has looked: `send` knows the name, and nothing is sent.
  const again = await w.sell(['sell', 'refund', sale.id], ['refund']);
  assert.equal(again.code, 0, again.all);
  assert.match(again.out, /The refund was already sent, and nothing was sent now/);
  assert.equal(w.settles(), before.settles + 1);
  assert.equal(w.chain.transfers, before.transfers + 1);

  // The proxy's pass: it reads the chain itself, and records the refund.
  await w.proxy.confirm();
  const after = w.saleNow(sale.id);
  assert.equal(after.state, 'confirmed');
  assert.deepEqual(after.facts.filter((fact) => fact.startsWith('refund')), ['refund_sent', 'refunded']);
  assert.deepEqual(after.amounts, { authorised: PRICE, settled: PRICE, refunded: PRICE });
  assert.equal(after.history.at(-1)!.transaction, transaction);
  const earnings = await w.sell(['sell', 'earnings']);
  assert.match(earnings.out, /^refunded {6}0\.01 USDC, confirmed by the chain/m);
  assert.doesNotMatch(earnings.out, new RegExp(`${sale.id}  a refund`));
  const receipt = await w.sell(['sell', 'receipt', sale.id]);
  assert.match(receipt.out, /^REFUNDED: 0\.01 USDC of 0\.01 USDC was paid back to the buyer, in full\./m);
  assert.ok(receipt.out.includes(transaction));

  // After the sales ledger says refunded, every form refuses, and nobody is asked to type.
  const mark = state();
  for (const args of [['sell', 'refund', sale.id], ['sell', 'refund', sale.transaction!], ['sell', 'refund', sale.id, '--sent', w.chain.transfer({ from: stranger, to: buyerAddress, value: PRICE })]]) {
    const second = await w.sell(args);
    assert.equal(second.code, 1, second.all);
    assert.match(second.err, /cannot be refunded: it was already refunded, by 0x[0-9a-f]{64}\. A sale is refunded once/);
    assert.deepEqual(second.asked, []);
  }
  const kept = await w.sell(['sell', 'refund', sale.id, '--cancel']);
  assert.equal(kept.code, 1);
  assert.match(kept.err, /not cancelled: the sales ledger already records it/);
  assert.deepEqual({ ...state(), transfers: mark.transfers }, { ...mark });
  clean();
  await allowBuyer();
});

test('a rule that may pay any seller is not a rule for a refund: the buyer must be on its list, and then the refund is sent once', async () => {
  const sale = await w.sale();
  const open = (id: string, ...listed: string[]) =>
    w.sell(['policy', 'create', '--asset', 'USDC', '--max-per-payment', '20000', '--max-total', '500000', '--any-seller', ...listed.flatMap((to) => ['--destination', to]), '--expires-in', '1h', '--id', id, '--replace']);

  // Any seller may be paid, and the buyer is on no list: once with a friend listed, once with nobody.
  const before = state();
  for (const listed of [[friend], []]) {
    assert.equal((await open(`open-${listed.length}`, ...listed)).code, 0);
    const stopped = await w.sell(['sell', 'refund', sale.id, '--wait', '0'], ['refund']);
    assert.equal(stopped.code, 1, stopped.all);
    assert.match(stopped.err, /does not list the buyer's address/);
    assert.match(stopped.err, /A refund is a transfer, and a transfer goes only to an address that a rule you signed lists/);
    assert.match(stopped.err, /Nothing was signed or recorded/);
    assert.ok(stopped.err.includes(`--destination ${buyerAddress} --expires-in 1h --id refund-${sale.id} --replace`), 'the line that signs a rule for this refund');
    assert.deepEqual(state(), before);
    assert.equal(w.file(sale.id), undefined, 'no refund file: nothing was started');
  }

  // The same rule with the buyer on its list.
  assert.equal((await open('open-with-the-buyer', buyerAddress)).code, 0);
  const sent = await w.sell(['sell', 'refund', sale.id], ['refund']);
  assert.equal(sent.code, 0, sent.all);
  assert.match(sent.out, /Refund sent: 0\.01 USDC to /);
  assert.equal(w.settles(), before.settles + 1);
  assert.equal(w.chain.transfers, before.transfers + 1);
  const [payment, ...others] = sentFor(sale);
  assert.deepEqual(others, []);
  assert.deepEqual([payment!.state, payment!.request.amount, payment!.request.destination.toLowerCase()], ['completed', PRICE, buyerAddress.toLowerCase()]);

  await w.proxy.confirm();
  assert.deepEqual(refundFacts(sale), ['refund_sent', 'refunded']);
  clean();
  await allowBuyer();
});

test('a second refund from another ledger, or with another wallet, is refused before the signer is asked for anything', async () => {
  const sale = await w.sale();
  // The first run: the facilitator fails, and whether the transfer was sent is not known.
  w.relay.answer = { status: 500, body: '{"error":"internal"}' };
  const first = await w.sell(['sell', 'refund', sale.id, '--wait', '0'], ['refund']);
  assert.equal(first.code, 3, first.all);
  assert.match(first.err, /may have been sent, and the chain has not confirmed it\. Do not send it any other way/);
  delete w.relay.answer;
  const file = fileOf(sale)!;
  assert.equal(file.transaction, undefined);
  const before = state();

  // Other settings, and so another ledger, which knows nothing of the first run.
  const settings = readFileSync(join(w.seller.project, '.env'), 'utf8');
  assert.match(settings, /^LEDGER_PATH=/m);
  writeFileSync(join(w.seller.project, 'other.env'), settings.replace(/^LEDGER_PATH=.*$/m, 'LEDGER_PATH=other.ledger.jsonl'));
  const elsewhere = await w.sell(['sell', 'refund', sale.id, '--env', 'other.env', '--wait', '0'], ['refund']);
  assert.equal(elsewhere.code, 1, elsewhere.all);
  assert.match(elsewhere.err, /this sale's refund was started with another ledger/);
  assert.match(elsewhere.err, /Nothing was signed or recorded/);
  assert.deepEqual(state(), before);
  assert.deepEqual(fileOf(sale), file);

  // The first transfer turns out never to have happened, and the signer now holds another wallet than the file names.
  w.chain.now += 600;
  removeRefundFile(w.refundsFolder, sale.id);
  createRefundFile(w.refundsFolder, { ...file, wallet: stranger });
  const other = await w.sell(['sell', 'refund', sale.id, '--wait', '0'], ['refund']);
  w.chain.now -= 600;
  assert.equal(other.code, 1, other.all);
  assert.match(other.err, /this sale's refund was started from another wallet/);
  assert.equal(w.settles(), before.settles, 'nothing was handed to the facilitator');
  assert.equal(w.chain.transfers, before.transfers);
  assert.deepEqual(sentFor(sale).map((payment) => payment.state), ['failed'], 'the chain showed the first never happened, and no second was recorded');

  // With the wallet it was started with, it goes on: one transfer, attempt 2 of the same name.
  removeRefundFile(w.refundsFolder, sale.id);
  createRefundFile(w.refundsFolder, file);
  const sent = await w.sell(['sell', 'refund', sale.id], ['refund']);
  assert.equal(sent.code, 0, sent.all);
  assert.equal(w.chain.transfers, before.transfers + 1);
  assert.deepEqual(sentFor(sale).map((payment) => payment.state), ['failed', 'completed']);
  await w.proxy.confirm();
  assert.deepEqual(refundFacts(sale), ['refund_sent', 'refunded']);
  clean();
});

test('a transfer sent by hand under a refund\'s name, before any refund was started, is not taken for the refund', async () => {
  const sale = await w.sale();
  const name = `refund-${sale.id}`;
  // Someone ran `send` themselves, under the name the refund would use. No refund file was written before it.
  const byHand = await w.sell(['send', buyerAddress, '0.01', '--intent', name, '--label', name]);
  assert.equal(byHand.code, 0, byHand.all);
  const transaction = sentFor(sale)[0]!.verifiedRef!;
  const before = state();
  const ran = await w.sell(['sell', 'refund', sale.id], ['refund']);
  assert.equal(ran.code, 1, ran.all);
  assert.match(ran.err, /the ledger already held a transfer under the name refund-sale_[0-9a-f]{32}, sent before this command started a refund/);
  assert.ok(ran.err.includes(`sell refund ${sale.id} --sent ${transaction}`), 'it says how to record it');
  assert.equal(w.file(sale.id), undefined, 'no refund file is made up after the fact');
  assert.deepEqual(state(), before, 'and nothing was sent');
  await w.proxy.confirm();
  assert.deepEqual(refundFacts(sale), [], 'the proxy records nothing for it');

  // The person says it is the refund. The chain shows it, and the proxy records it.
  const recorded = await w.sell(['sell', 'refund', sale.id, '--sent', transaction], ['refund']);
  assert.equal(recorded.code, 0, recorded.all);
  assert.equal(w.chain.transfers, before.transfers);
  await w.proxy.confirm();
  assert.deepEqual(refundFacts(sale), ['refund_sent', 'refunded']);
  clean();
});

test('a kill at each point of a run: running it again never sends twice', async () => {
  class Killed extends Error {}
  const kill = (): never => {
    throw new Killed('killed here');
  };

  // Before the file is written: it starts from the beginning.
  const a = await w.sale();
  let before = state();
  await assert.rejects(w.sell(['sell', 'refund', a.id], [], { line: async () => kill() }), Killed);
  assert.equal(w.file(a.id), undefined);
  assert.deepEqual(state(), before);
  assert.equal((await w.sell(['sell', 'refund', a.id], ['refund'])).code, 0);
  assert.equal(w.chain.transfers, before.transfers + 1);
  assert.equal(sentFor(a).length, 1);

  // After the file, before sending: it sends once.
  const b = await w.sale();
  before = state();
  const afterFile = (line: string) => (line.startsWith('The refund file is written') ? kill() : undefined);
  await assert.rejects(w.sell(['sell', 'refund', b.id], ['refund'], { out: afterFile }), Killed);
  assert.equal(fileOf(b)!.by, 'send');
  assert.equal(fileOf(b)!.transaction, undefined);
  assert.equal(w.chain.transfers, before.transfers, 'the file is on disk before anything is sent');
  assert.equal(w.settles(), before.settles);
  assert.deepEqual(sentFor(b), []);
  const second = await w.sell(['sell', 'refund', b.id], ['refund']);
  assert.equal(second.code, 0, second.all);
  assert.match(second.out, /A refund of this sale was started on /);
  assert.doesNotMatch(second.out, /The refund file is written/);
  assert.equal(w.chain.transfers, before.transfers + 1);
  assert.equal((await w.sell(['sell', 'refund', b.id], ['refund'])).code, 0);
  assert.equal(w.chain.transfers, before.transfers + 1, 'and a third run sends nothing');
  assert.equal(sentFor(b).length, 1);

  // While sending, and the transfer went through: the reply is lost, and the run is killed. Run again, it asks the chain.
  const c = await w.sale();
  before = state();
  w.relay.answer = { status: 502, body: 'bad gateway' };
  await assert.rejects(w.sell(['sell', 'refund', c.id, '--wait', '0'], ['refund'], { err: (line) => (line.startsWith('send: the outcome is not known') ? kill() : undefined) }), Killed);
  delete w.relay.answer;
  w.chain.execute(w.relay.requests.at(-1)!.body.paymentPayload.payload.authorization);
  assert.equal(w.chain.transfers, before.transfers + 1);
  assert.equal(fileOf(c)!.transaction, undefined);
  const found = await w.sell(['sell', 'refund', c.id], ['refund']);
  assert.equal(found.code, 0, found.all);
  assert.match(found.out, /The refund was already sent, and nothing was sent now/);
  assert.equal(w.settles(), before.settles + 1, 'nothing more was handed to the facilitator');
  assert.equal(w.chain.transfers, before.transfers + 1);
  assert.equal(fileOf(c)!.transaction, sentFor(c)[0]!.verifiedRef);

  // While sending, and the transfer never happened: nothing is sent while that is not known, and once the chain proves it, one is.
  const d = await w.sale();
  before = state();
  w.relay.answer = { status: 500, body: '{}' };
  await assert.rejects(w.sell(['sell', 'refund', d.id, '--wait', '0'], ['refund'], { err: (line) => (line.startsWith('send: the outcome is not known') ? kill() : undefined) }), Killed);
  delete w.relay.answer;
  const open = await w.sell(['sell', 'refund', d.id, '--wait', '0'], ['refund']);
  assert.equal(open.code, 3, open.all);
  assert.equal(w.settles(), before.settles + 1, 'while the first is open, nothing is sent');
  assert.equal(w.chain.transfers, before.transfers);
  // Its authorisation runs out unused: the chain proves the first never happened.
  w.chain.now += 600;
  w.relay.at = (point) => {
    if (point !== 'received') return;
    delete w.relay.at;
    w.chain.now -= 600;
  };
  const retried = await w.sell(['sell', 'refund', d.id], ['refund']);
  assert.equal(retried.code, 0, retried.all);
  assert.equal(w.chain.transfers, before.transfers + 1);
  assert.deepEqual(sentFor(d).map((payment) => payment.state), ['failed', 'completed']);

  // After sending, before the transaction is noted: it finds it in the ledger and notes it.
  const e = await w.sale();
  before = state();
  await assert.rejects(w.sell(['sell', 'refund', e.id], ['refund'], { err: (line) => (line.startsWith('send: sent ') ? kill() : undefined) }), Killed);
  assert.equal(w.chain.transfers, before.transfers + 1, 'it was sent');
  assert.equal(fileOf(e)!.transaction, undefined, 'and not noted');
  const noted = await w.sell(['sell', 'refund', e.id], ['refund']);
  assert.equal(noted.code, 0, noted.all);
  assert.equal(w.chain.transfers, before.transfers + 1);
  assert.equal(w.settles(), before.settles + 1);
  assert.equal(fileOf(e)!.transaction, sentFor(e)[0]!.verifiedRef);

  // The proxy records each of them once.
  await w.proxy.confirm();
  await w.proxy.confirm();
  for (const sale of [a, b, c, d, e]) {
    assert.deepEqual(refundFacts(sale), ['refund_sent', 'refunded'], sale.id);
    assert.equal(w.saleNow(sale.id).amounts.refunded, PRICE);
  }
  clean();
});

test('after the chain showed three attempts failed, it goes on under the next name, written in the refund file first', async () => {
  const sale = await w.sale();
  const before = state();
  const name = `refund-${sale.id}`;
  // What the refund file named each time a transfer was handed to the facilitator.
  const onDisk: string[][] = [];
  const reach = w.seller.io.reach!;
  const watching = {
    reach: {
      ...reach,
      fetch: ((input, init) => {
        if (String(input).startsWith(w.relay.url)) onDisk.push([...(fileOf(sale)?.transfers ?? [])]);
        return reach.fetch!(input, init);
      }) as NonNullable<typeof reach.fetch>,
    },
  };

  // The facilitator fails every time. The first attempt is left open: whether it was sent is not known.
  w.relay.answer = { status: 500, body: '{}' };
  const first = await w.sell(['sell', 'refund', sale.id, '--wait', '0'], ['refund'], watching);
  assert.equal(first.code, 3, first.all);
  // Time passes: an authorisation that was not used can no longer be, and the chain says so at once.
  w.chain.now += 600;
  const second = await w.sell(['sell', 'refund', sale.id, '--wait', '0'], ['refund'], watching);
  assert.equal(second.code, 1, second.all);
  assert.match(second.err, /attempt 2/);
  assert.deepEqual(fileOf(sale)!.transfers, [name]);
  assert.deepEqual(sentFor(sale).map((payment) => payment.state), ['failed', 'failed']);

  // The third attempt fails too. The name has used its attempts, so the command goes on under the next one, in the same run.
  const third = await w.sell(['sell', 'refund', sale.id, '--wait', '0'], ['refund'], watching);
  assert.equal(third.code, 1, third.all);
  assert.match(third.out, new RegExp(`All 3 attempts under the name ${name} failed, and the chain shows no money moved\\. Going on under ${name}-2, which is written in the refund file first`));
  assert.deepEqual(fileOf(sale)!.transfers, [name, `${name}-2`]);
  assert.deepEqual(onDisk, [[name], [name], [name], [name, `${name}-2`]], 'the next name was on disk before anything was sent under it');
  assert.deepEqual(sentFor(sale).map((payment) => [payment.request.intentId, payment.state]), [[name, 'failed'], [name, 'failed'], [name, 'failed'], [`${name}-2`, 'failed']]);
  assert.equal(w.chain.transfers, before.transfers, 'and no money has moved');

  // The facilitator works again: one transfer, under the second name.
  delete w.relay.answer;
  w.relay.at = (point) => {
    if (point !== 'received') return;
    delete w.relay.at;
    w.chain.now -= 600;
  };
  const sent = await w.sell(['sell', 'refund', sale.id], ['refund'], watching);
  assert.equal(sent.code, 0, sent.all);
  assert.deepEqual(sentFor(sale).map((payment) => [payment.request.intentId, payment.state]).slice(-2), [[`${name}-2`, 'failed'], [`${name}-2`, 'completed']]);
  assert.equal(w.chain.transfers, before.transfers + 1, 'one transfer in all');
  assert.equal(fileOf(sale)!.transaction, sentFor(sale).at(-1)!.verifiedRef);
  // A cancel now is refused: under one of its names, it was sent.
  assert.match((await w.sell(['sell', 'refund', sale.id, '--cancel'])).err, /is not cancelled: it was sent/);
  await w.proxy.confirm();
  assert.deepEqual(refundFacts(sale), ['refund_sent', 'refunded']);
  clean();
});

test('--sent records a refund made with another wallet, and only one the chain shows: another amount, address or token, one from before the sale, or one already used records nothing', async () => {
  // A transfer of the right amount to the buyer, made before the sale.
  const early = w.chain.transfer({ from: stranger, to: buyerAddress, value: PRICE });
  const sale = await w.sale();
  const other = await w.sale();
  const before = state();
  const nothing = async (what: string, transaction: string, why: RegExp, code = 1) => {
    const ran = await w.sell(['sell', 'refund', sale.id, '--sent', transaction]);
    assert.equal(ran.code, code, `${what}\n${ran.all}`);
    assert.match(ran.err, why, what);
    assert.match(ran.err, /Nothing was recorded/, what);
    assert.deepEqual(ran.asked, [], `${what}: nobody is asked to type`);
    assert.equal(w.file(sale.id), undefined, `${what}: no refund file`);
  };
  await nothing('one unit less', w.chain.transfer({ from: stranger, to: buyerAddress, value: '9999' }), /does not show 0\.01 USDC/);
  await nothing('one unit more', w.chain.transfer({ from: stranger, to: buyerAddress, value: '10001' }), /does not show 0\.01 USDC/);
  await nothing('to another address', w.chain.transfer({ from: stranger, to: friend, value: PRICE }), /does not show 0\.01 USDC/);
  await nothing('in another token', w.chain.transfer({ from: stranger, to: buyerAddress, value: PRICE, token: OTHER_TOKEN }), /does not show 0\.01 USDC/);
  await nothing('made before the sale', early, /not after the sale's payment/);
  await nothing('the transaction that paid the sale', sale.transaction!, /it is the transaction that paid this sale/);
  await nothing('the transaction that paid another sale', other.transaction!, /it is the transaction that paid another sale/);
  await nothing('a transaction the chain does not have', `0x${'e'.repeat(64)}`, /has no receipt for 0x/, 3);
  const notFinal = w.chain.transfer({ from: stranger, to: buyerAddress, value: PRICE });
  w.chain.notFinal.add(notFinal);
  await nothing('mined and not final yet', notFinal, /has no receipt for 0x/, 3);
  w.chain.transferToFails = true;
  await nothing('a chain that cannot be read', notFinal, /the chain could not be read at its finalised block/);
  w.chain.transferToFails = false;
  for (const bad of ['0x1234', 'somewhere', `0x${'g'.repeat(64)}`]) {
    const ran = await w.sell(['sell', 'refund', sale.id, '--sent', bad]);
    assert.equal(ran.code, 2, ran.all);
    assert.match(ran.err, /--sent takes the refund's transaction/);
  }
  assert.deepEqual(state(), { ...before, transfers: w.chain.transfers }, 'nothing was sent, and nothing was written in the ledger');

  // One the chain shows: recorded for the proxy, and nothing is sent.
  const made = w.chain.transfer({ from: stranger, to: buyerAddress, value: PRICE });
  const settles = w.settles();
  const recorded = await w.sell(['sell', 'refund', sale.id, '--sent', made.toUpperCase().replace('0X', '0x')], ['refund']);
  assert.equal(recorded.code, 0, recorded.all);
  assert.match(recorded.out, /This sends nothing/);
  assert.ok(recorded.out.includes(`from ${stranger.toLowerCase()}`), 'it says who sent it');
  assert.match(recorded.out, /It cannot show that it was meant as this refund/);
  assert.equal(w.settles(), settles);
  assert.deepEqual(w.payments().length, before.payments);
  const file = fileOf(sale)!;
  assert.deepEqual([file.by, file.transaction, file.wallet, file.ledger, file.transfers], ['sent', made, undefined, undefined, undefined]);
  // Once recorded: the same again is no news, another transaction is refused, and so is sending one.
  assert.equal((await w.sell(['sell', 'refund', sale.id, '--sent', made])).code, 0);
  const twice = await w.sell(['sell', 'refund', sale.id, '--sent', w.chain.transfer({ from: stranger, to: buyerAddress, value: PRICE })]);
  assert.equal(twice.code, 1, twice.all);
  assert.match(twice.err, /already has a refund recorded/);
  const sending = await w.sell(['sell', 'refund', sale.id]);
  assert.equal(sending.code, 1, sending.all);
  assert.match(sending.err, /already has a refund recorded, made by 0x/);
  assert.equal(w.settles(), settles);
  // The same transfer cannot be named for a second sale, while the first waits for the proxy or after.
  const reused = await w.sell(['sell', 'refund', other.id, '--sent', made]);
  assert.equal(reused.code, 1, reused.all);
  assert.match(reused.err, /already named as the refund of another sale/);
  assert.equal(w.file(other.id), undefined);
  // The chain shows it, so it cannot be cancelled.
  const kept = await w.sell(['sell', 'refund', sale.id, '--cancel']);
  assert.equal(kept.code, 1, kept.all);
  assert.match(kept.err, /not cancelled: the chain shows it/);

  await w.proxy.confirm();
  assert.deepEqual(refundFacts(sale), ['refund_sent', 'refunded']);
  assert.equal(w.saleNow(sale.id).history.at(-1)!.transaction, made);
  const after = await w.sell(['sell', 'refund', other.id, '--sent', made]);
  assert.equal(after.code, 1, after.all);
  assert.match(after.err, /already recorded as the refund of another sale/);
  assert.deepEqual(refundFacts(other), []);
  clean();
});

test('--cancel is refused once anything was or may have been sent, and removes a refund that was started and never sent', async () => {
  class Killed extends Error {}
  // Started and never sent: the run was killed after the file was written.
  const idle = await w.sale();
  await assert.rejects(
    w.sell(['sell', 'refund', idle.id], ['refund'], {
      out: (line) => {
        if (line.startsWith('The refund file is written')) throw new Killed();
      },
    }),
    Killed,
  );
  assert.equal(fileOf(idle)!.by, 'send');

  // May have been sent: the facilitator failed, and the chain has not said.
  const open = await w.sale();
  w.relay.answer = { status: 500, body: '{}' };
  assert.equal((await w.sell(['sell', 'refund', open.id, '--wait', '0'], ['refund'])).code, 3);
  delete w.relay.answer;
  const before = state();
  const refusedOpen = await w.sell(['sell', 'refund', open.id, '--cancel']);
  assert.equal(refusedOpen.code, 1, refusedOpen.all);
  assert.match(refusedOpen.err, /is not cancelled: a transfer for it is open\. Payment \S+ is unknown, and its money may have moved/);
  assert.deepEqual(refusedOpen.asked, [], 'nobody is asked to type');
  assert.ok(fileOf(open));

  // A ledger that is not there, or cannot be read, does not show that nothing was sent.
  const file = fileOf(open)!;
  for (const [ledger, why] of [[join(w.seller.project, 'gone.jsonl'), /is not there, and a ledger that is missing does not show that nothing was sent/], [w.salesFile, /cannot be read/]] as const) {
    removeRefundFile(w.refundsFolder, open.id);
    createRefundFile(w.refundsFolder, { ...file, ledger });
    const ran = await w.sell(['sell', 'refund', open.id, '--cancel']);
    assert.equal(ran.code, 1, ran.all);
    assert.match(ran.err, why);
    assert.ok(fileOf(open));
  }
  // A file that cannot be read shows nothing either.
  writeFileSync(join(w.refundsFolder, `${open.id}.json`), '{ not json');
  const unreadable = await w.sell(['sell', 'refund', open.id, '--cancel']);
  assert.equal(unreadable.code, 1, unreadable.all);
  assert.match(unreadable.err, /its refund file cannot be read/);
  assert.ok(w.file(open.id));
  const stuck = await w.sell(['sell', 'refund', open.id]);
  assert.equal(stuck.code, 1, stuck.all);
  assert.match(stuck.err, /its refund file cannot be read/);
  assert.equal(w.settles(), before.settles);
  removeRefundFile(w.refundsFolder, open.id);
  createRefundFile(w.refundsFolder, file);

  // Sent, and not noted yet: the run was killed as `send` said so.
  const done = await w.sale();
  await assert.rejects(
    w.sell(['sell', 'refund', done.id], ['refund'], {
      err: (line) => {
        if (line.startsWith('send: sent ')) throw new Killed();
      },
    }),
    Killed,
  );
  const sent = await w.sell(['sell', 'refund', done.id, '--cancel']);
  assert.equal(sent.code, 1, sent.all);
  assert.match(sent.err, /is not cancelled: it was sent\. Payment \S+ is completed, transaction 0x[0-9a-f]{64}/);
  assert.match(sent.err, /sends nothing, and notes the transaction for the proxy/);
  assert.deepEqual(sent.asked, []);
  assert.equal((await w.sell(['sell', 'refund', done.id], ['refund'])).code, 0);
  assert.equal(fileOf(done)!.transaction, sentFor(done).at(-1)!.verifiedRef);

  // The open one's authorisation runs out unused, and a run that is stopped before it signs asks the chain:
  // the ledger now shows the transfer was never made. Now it can be given up.
  w.chain.now += 600;
  removeRefundFile(w.refundsFolder, open.id);
  createRefundFile(w.refundsFolder, { ...file, wallet: stranger });
  assert.equal((await w.sell(['sell', 'refund', open.id, '--wait', '0'], ['refund'])).code, 1);
  w.chain.now -= 600;
  removeRefundFile(w.refundsFolder, open.id);
  createRefundFile(w.refundsFolder, file);
  assert.deepEqual(sentFor(open).map((payment) => payment.state), ['failed']);
  const settles = w.settles();
  const proved = await w.sell(['sell', 'refund', open.id, '--cancel'], ['cancel']);
  assert.equal(proved.code, 0, proved.all);
  assert.match(proved.out, /shows 1 try, and no money moved in any/);
  assert.equal(w.file(open.id), undefined);

  // The one that was never sent is given up too: the file goes, and nothing was sent.
  const cancelled = await w.sell(['sell', 'refund', idle.id, '--cancel'], ['cancel']);
  assert.equal(cancelled.code, 0, cancelled.all);
  assert.match(cancelled.out, /shows no transfer for it/);
  assert.match(cancelled.out, /Cancelled: the refund file for sale \S+ is removed\. Nothing was sent\./);
  assert.equal(w.file(idle.id), undefined);
  assert.equal(w.settles(), settles);
  assert.deepEqual(sentFor(idle), []);

  // A sale whose refund was given up can be refunded afresh, once.
  const transfers = w.chain.transfers;
  assert.equal((await w.sell(['sell', 'refund', idle.id], ['refund'])).code, 0);
  assert.equal(w.chain.transfers, transfers + 1);

  await w.proxy.confirm();
  assert.deepEqual(refundFacts(done), ['refund_sent', 'refunded']);
  assert.deepEqual(refundFacts(idle), ['refund_sent', 'refunded']);
  assert.deepEqual(refundFacts(open), []);
  clean();
});

test('where funds are real, a sale that received more than one transfer may carry is refused before anybody is asked, and the cap is not touched', async () => {
  // A made-up sales ledger for a network with real funds, under a state folder made for this test: where funds are real a
  // sales ledger has a fixed place under the state folder, and this must never be the one of the person running the tests.
  const base = networkNamed('base-mainnet');
  assert.equal(base.realFunds, true);
  const cap = hardCapFor(base, base.token.label)!;
  const paid = (BigInt(cap.maxPerPayment) + 1n).toString();
  const dir = mkdtempSync(join(tmpdir(), 'refund-cap-'));
  const own = mkdtempSync(join(tmpdir(), 'refund-cap-own-'));
  const env = { LOCALAPPDATA: own, XDG_STATE_HOME: own };
  const config = join(dir, 'seller.json');
  const payTo = '0x1111111111111111111111111111111111111111';
  const payer = '0x2222222222222222222222222222222222222222';
  writeFileSync(
    config,
    JSON.stringify({
      version: 1,
      upstream: { url: 'http://127.0.0.1:8080' },
      network: 'base-mainnet',
      realFunds: true,
      payTo,
      facilitator: { use: 'coinbase' },
      routes: [{ method: 'GET', path: '/v1/report', price: decimalFromUnits(paid, base.token.decimals) }],
      refunds: { terms: 'Refunded in full if the API fails after payment.', contact: 'mailto:payments@example.com', windowDays: 7 },
    }),
  );
  const salesFile = salesLedgerFor(config, { network: base, payTo }, env);
  assert.ok(salesFile.startsWith(own), 'the made-up ledger is under the folder made for this test');
  mkdirSync(dirname(salesFile), { recursive: true });
  const ledger = new SaleLedger(salesFile, { network: { id: base.id, realFunds: true }, payTo });
  const transaction = `0x${'ab'.repeat(32)}`;
  const sale = ledger.receive({
    key: `${base.id}|${base.token.address.toLowerCase()}|${payer}|0x${'01'.repeat(32)}`,
    route: 'GET /v1/report',
    fingerprint: `sha256:${'cd'.repeat(32)}`,
    payer,
    payTo,
    asset: base.token.address,
    authorised: paid,
    validBefore: 1_797_674_461,
    facilitator: 'coinbase',
    delivery: 'included',
    flow: 'authorization',
  });
  ledger.move(sale.id, 'verified', 'facilitator');
  ledger.move(sale.id, 'settling', 'proxy');
  ledger.move(sale.id, 'claimed', 'facilitator', { transaction });
  ledger.move(sale.id, 'confirmed', 'chain', { finalised: true, block: 12_345_678, transaction, logIndex: 4, settled: paid });
  ledger.close();

  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(['sell', 'refund', sale.id, '--config', config], {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    terminal: true,
    secret: async () => assert.fail('nothing secret is asked'),
    line: async () => assert.fail('nobody is asked to type: the command cannot send this'),
    env,
    cwd: dir,
    signer: async () => assert.fail('no signer is started'),
  } as CliIo);
  assert.equal(code, 1, [...out, ...err].join('\n'));
  assert.deepEqual(out, []);
  const said = err.join('\n');
  const shown = (units: string) => `${decimalFromUnits(units, base.token.decimals)} ${base.token.label}`;
  assert.ok(said.includes(`received ${shown(paid)}, and where funds are real one transfer is at most ${shown(cap.maxPerPayment)}`), said);
  assert.match(said, /nothing changes that limit\. Nothing was sent/);
  assert.ok(said.includes(`sell refund ${sale.id} --config`) && said.includes('--sent <transaction>'), 'it says how to record a refund made with another wallet');
  assert.deepEqual(readdirSync(dir), ['seller.json']);
  assert.deepEqual(readdirSync(dirname(salesFile)), [basename(salesFile)], 'no refund file, no ledger of payments, nothing else');
});

test('nothing the commands printed is a passphrase', () => {
  for (const side of [w.seller, w.buyer]) {
    for (const line of side.said) {
      assert.ok(!line.includes(RULE_PASSPHRASE) && !line.includes(WALLET_PASSPHRASE), 'a passphrase was printed');
    }
  }
});
