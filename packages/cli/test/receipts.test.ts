/**
 * `sell earnings`, `sell receipt <payment>` and, on the buyer's side,
 * `receipt <payment>` (PLAN-4 task 4.6.4).
 *
 * Earnings count confirmed sales only: a sale is confirmed from a read of
 * the chain at its finalised block (S4), and nothing else is money the
 * seller has. Sales that are not confirmed are listed apart, never added
 * in. A receipt is made from a sale or a payment the ledger holds, and from
 * nothing else.
 *
 * The ledgers are written here with the ledger classes, at times set by a
 * mocked clock. These commands only read: nothing is signed, sent or moved,
 * and no network is reached.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { decimalFromUnits, Ledger, SaleLedger, saleIdFor, type PaymentRequest, type SaleRequest } from '@withanchor/core';
import { networkNamed, paymentIdentifierFor } from '@withanchor/x402';
import { earningsOf } from '../src/earnings.ts';
import { CLI_USAGE, runCli, type CliIo } from '../src/index.ts';

const PAY_TO = '0x1111111111111111111111111111111111111111';
const BUYER = '0x2222222222222222222222222222222222222222';
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const NET = { id: 'eip155:84532', realFunds: false };
const HASH = 'ab'.repeat(32);
/** A payment's delivery secret, as the x402 adapter writes it on the submitting line. */
const DELIVERY_SECRET = 'c4'.repeat(32);
const tx = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const finalised = { finalised: true, block: 12_345_678 };

/** Run with the clock at `iso`, so the ledger writes that time. */
function at<T>(iso: string, work: () => T): T {
  mock.timers.enable({ apis: ['Date'], now: Date.parse(iso) });
  try {
    return work();
  } finally {
    mock.timers.reset();
  }
}

/** A seller's configuration, as a person would keep it: Coinbase's facilitator and an API credential, both from an environment these commands never need. */
function sellerFolder(): { dir: string; config: string; ledger: string } {
  const dir = mkdtempSync(join(tmpdir(), 'receipts-seller-'));
  const config = join(dir, 'seller.json');
  writeFileSync(
    config,
    JSON.stringify({
      version: 1,
      upstream: { url: 'http://127.0.0.1:8080', headersFromEnv: { Authorization: 'UPSTREAM_AUTHORIZATION' } },
      network: 'base-sepolia',
      payTo: PAY_TO,
      facilitator: { use: 'coinbase' },
      routes: [
        { method: 'GET', path: '/v1/search', price: '0.01' },
        { method: 'GET', path: '/v1/reports/*', price: '0.05' },
      ],
      refunds: { terms: 'Refunded in full if the API fails after payment.', contact: 'mailto:payments@example.com', windowDays: 7 },
      listing: { name: 'Example data API', domain: 'api.example.com' },
    }),
  );
  return { dir, config, ledger: join(dir, 'sales.ledger.jsonl') };
}

let nonce = 0;
function request(route: string, authorised: string): SaleRequest {
  nonce += 1;
  return {
    key: `eip155:84532|${USDC.toLowerCase()}|${BUYER}|0x${nonce.toString(16).padStart(64, '0')}`,
    route,
    fingerprint: `sha256:${HASH}`,
    payer: BUYER,
    payTo: PAY_TO,
    asset: USDC,
    authorised,
    validBefore: 1_797_674_461,
    facilitator: 'coinbase',
    delivery: 'included',
    flow: 'authorization',
  };
}

/**
 * A sales ledger with a sale in every way a sale can end or wait, on two
 * days. Four are confirmed: 0.01 and 0.05 (refunded in full) on the 14th,
 * 0.01 and 0.01 (never delivered) on the 15th.
 */
function shop(path: string) {
  const ids: Record<string, string> = {};
  let n = 0;
  const ledger = at('2026-12-14T09:00:00.000Z', () => new SaleLedger(path, { network: NET, payTo: PAY_TO }));
  const settle = (name: string, route: string, amount: string) => {
    const id = (ids[name] = ledger.receive(request(route, amount)).id);
    ledger.move(id, 'verified', 'facilitator');
    ledger.move(id, 'settling', 'proxy');
    ledger.move(id, 'claimed', 'facilitator', { transaction: tx(++n) });
    return id;
  };
  const deliver = (id: string) => ledger.record(id, 'delivered', 'proxy', { delivery: { bytes: 2048, sha256: HASH, complete: true }, status: 200 });
  const confirm = (id: string, amount: string) => ledger.move(id, 'confirmed', 'chain', { ...finalised, transaction: ledger.sale(id)!.transaction!, logIndex: 4, settled: amount });

  at('2026-12-14T10:00:00.000Z', () => {
    deliver(settle('search', 'GET /v1/search', '10000'));
    deliver(settle('report', 'GET /v1/reports/*', '50000'));
  });
  at('2026-12-14T10:21:00.000Z', () => {
    confirm(ids.search!, '10000');
    confirm(ids.report!, '50000');
  });
  at('2026-12-14T12:00:00.000Z', () => {
    ledger.record(ids.report!, 'refund_sent', 'proxy', { transaction: tx(100), amount: '50000' });
  });
  at('2026-12-14T12:30:00.000Z', () => {
    ledger.record(ids.report!, 'refunded', 'chain', { ...finalised, transaction: tx(100), amount: '50000' });
  });

  at('2026-12-15T09:00:00.000Z', () => {
    deliver(settle('again', 'GET /v1/search', '10000'));
    settle('undelivered', 'GET /v1/search', '10000');
    ledger.record(ids.undelivered!, 'delivery_failed', 'proxy', { note: 'the answer could not be sent' });
    deliver(settle('claimed', 'GET /v1/search', '10000'));
    const unknown = (ids.unknown = ledger.receive(request('GET /v1/search', '10000')).id);
    ledger.move(unknown, 'verified', 'facilitator');
    ledger.move(unknown, 'settling', 'proxy');
    ledger.move(unknown, 'unknown', 'proxy', { note: '/settle timed out' });
    const settling = (ids.settling = ledger.receive(request('GET /v1/reports/*', '50000')).id);
    ledger.move(settling, 'verified', 'facilitator');
    ledger.move(settling, 'settling', 'proxy');
    deliver(settle('unconfirmed', 'GET /v1/search', '10000'));
    const refused = (ids.refused = ledger.receive(request('GET /v1/search', '10000')).id);
    ledger.move(refused, 'refused', 'facilitator', { note: 'invalid_signature' });
    const cancelled = (ids.cancelled = ledger.receive(request('GET /v1/search', '10000')).id);
    ledger.move(cancelled, 'verified', 'facilitator');
    ledger.move(cancelled, 'cancelled', 'proxy', { note: 'the API failed' });
    const failed = (ids.failed = ledger.receive(request('GET /v1/search', '10000')).id);
    ledger.move(failed, 'verified', 'facilitator');
    ledger.move(failed, 'settling', 'proxy');
    ledger.move(failed, 'unknown', 'proxy');
  });
  at('2026-12-15T09:25:00.000Z', () => {
    confirm(ids.again!, '10000');
    confirm(ids.undelivered!, '10000');
    ledger.move(ids.unconfirmed!, 'unconfirmed', 'chain', { ...finalised, note: 'no such transfer' });
    ledger.record(ids.refused!, 'late_payment', 'chain', { ...finalised, transaction: tx(90), amount: '10000' });
    ledger.move(ids.failed!, 'failed', 'chain', { ...finalised, note: 'expired unused' });
  });
  ledger.close();
  return ids;
}

async function run(args: string[], extra: Partial<CliIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    terminal: true,
    secret: async () => assert.fail('nothing secret is asked'),
    line: async () => assert.fail('nothing is asked'),
    env: {},
    cwd: tmpdir(),
    signer: async () => assert.fail('no signer is started'),
    ...extra,
  } as CliIo);
  return { code, out: out.join('\n'), err: err.join('\n') };
}

test('a sale whose answer could not be sent, and was delivered later, shows as delivered in earnings and on its receipt', async () => {
  // What redelivery writes: `delivery_failed` when the buyer had gone, then `delivered` when it asked
  // again with its payment identifier, then `redelivered` each time after that.
  const seller = sellerFolder();
  const ledger = at('2026-12-16T09:00:00.000Z', () => new SaleLedger(seller.ledger, { network: NET, payTo: PAY_TO }));
  const delivery = { bytes: 2048, sha256: HASH, complete: true };
  const sold = (transaction: string) => {
    const id = ledger.receive(request('GET /v1/search', '10000')).id;
    ledger.move(id, 'verified', 'facilitator');
    ledger.move(id, 'settling', 'proxy');
    ledger.move(id, 'claimed', 'facilitator', { transaction });
    ledger.record(id, 'delivery_failed', 'proxy', { note: 'the buyer\'s connection had closed before the answer could be sent' });
    ledger.move(id, 'confirmed', 'chain', { ...finalised, transaction, logIndex: 4, settled: '10000' });
    return id;
  };
  const later = at('2026-12-16T09:10:00.000Z', () => sold(tx(201)));
  const never = at('2026-12-16T09:11:00.000Z', () => sold(tx(202)));
  at('2026-12-16T09:30:00.000Z', () => {
    ledger.record(later, 'delivered', 'proxy', { delivery, status: 200 });
    ledger.record(later, 'redelivered', 'proxy', { delivery, status: 200 });
  });
  ledger.close();

  const sales = SaleLedger.read(seller.ledger, { network: NET, payTo: PAY_TO });
  assert.deepEqual(earningsOf(sales).undelivered.map((sale) => sale.id), [never], 'only the sale that was never delivered is listed as owed a delivery');

  const earnings = await run(['sell', 'earnings', '--config', seller.config]);
  assert.equal(earnings.code, 0, earnings.err);
  assert.match(earnings.out, new RegExp(`${never}.*nothing was delivered`));
  assert.doesNotMatch(earnings.out, new RegExp(later), 'a sale delivered later is not listed as undelivered');

  const receipt = await run(['sell', 'receipt', later, '--config', seller.config]);
  assert.equal(receipt.code, 0, receipt.err);
  assert.match(receipt.out, /delivered\s+yes, 2048 bytes, HTTP 200, sha256 abab.*and sent again once/);
  assert.doesNotMatch(receipt.out, /Owed a delivery/);
  const owed = await run(['sell', 'receipt', never, '--config', seller.config]);
  assert.match(owed.out, /delivered\s+no: the answer could not be sent\. Owed a delivery or a refund/);
});

test('earnings equal the sum of the confirmed sales in the ledger, by day and by route, and nothing else is added in', async () => {
  const seller = sellerFolder();
  shop(seller.ledger);
  const sales = SaleLedger.read(seller.ledger, { network: NET, payTo: PAY_TO });
  const confirmed = sales.filter((sale) => sale.state === 'confirmed');
  const sum = confirmed.reduce((total, sale) => total + BigInt(sale.amounts.settled!), 0n);
  assert.equal(confirmed.length, 4);
  assert.equal(sum, 80_000n);

  const earnings = earningsOf(sales);
  assert.equal(earnings.total.settled, sum.toString());
  assert.equal(earnings.total.sales, 4);
  assert.equal(earnings.total.refunded, '50000');
  assert.deepEqual(earnings.byDay.map((row) => [row.key, row.sales, row.settled]), [['2026-12-14', 2, '60000'], ['2026-12-15', 2, '20000']]);
  assert.deepEqual(earnings.byRoute.map((row) => [row.key, row.sales, row.settled]), [['GET /v1/reports/*', 1, '50000'], ['GET /v1/search', 3, '30000']]);
  const rows = (list: { settled: string }[]) => list.reduce((total, row) => total + BigInt(row.settled), 0n);
  assert.equal(rows(earnings.byDay), sum, 'the days add up to the total');
  assert.equal(rows(earnings.byRoute), sum, 'the routes add up to the total');

  const { code, out, err } = await run(['sell', 'earnings', '--config', seller.config]);
  assert.equal(code, 0, err);
  assert.match(out, new RegExp(`^total\\s+4 sales\\s+${decimalFromUnits(sum.toString(), 6).replace('.', '\\.')} USDC$`, 'm'));
  assert.match(out, /^ {2}2026-12-14\s+2 sales\s+0\.06 USDC$/m);
  assert.match(out, /^ {2}2026-12-15\s+2 sales\s+0\.02 USDC$/m);
  assert.match(out, /^ {2}GET \/v1\/search\s+3 sales\s+0\.03 USDC$/m);
  assert.match(out, /^ {2}GET \/v1\/reports\/\*\s+1 sale\s+0\.05 USDC$/m);
  assert.match(out, /^refunded\s+0\.05 USDC/m);
  assert.match(out, /^net\s+0\.03 USDC/m);
  assert.match(out, /UTC/, 'it says which days');
});

test('sales that are not confirmed are listed apart from earnings, each with what is known of it', async () => {
  const seller = sellerFolder();
  const ids = shop(seller.ledger);
  const { code, out } = await run(['sell', 'earnings', '--config', seller.config]);
  assert.equal(code, 0);
  const [counted, apart] = out.split(/^not counted/m);
  assert.ok(apart, `a part for what is not counted:\n${out}`);
  for (const name of ['claimed', 'unknown', 'settling', 'unconfirmed', 'refused']) {
    assert.ok(!counted!.includes(ids[name]!), `${name} is not among the earnings`);
    assert.ok(apart.includes(ids[name]!), `${name} is listed apart`);
  }
  assert.match(apart, new RegExp(`${ids.claimed}.*claimed.*0\\.01 USDC`));
  assert.match(apart, new RegExp(`${ids.unconfirmed}.*${tx(6)}`), 'the transaction the facilitator named');
  assert.match(apart, new RegExp(`${ids.refused}.*${tx(90)}`), 'a late payment, with the transaction that paid');
  // Final with no money: nothing to list.
  for (const name of ['cancelled', 'failed']) assert.ok(!out.includes(ids[name]!), name);
  // Counted, and owed a delivery or a refund.
  assert.match(out, new RegExp(`${ids.undelivered}.*nothing was delivered`));
});

test('a receipt for a confirmed sale names the seller, the buyer, what was bought, the amount, the time, the transaction and the delivery', async () => {
  const seller = sellerFolder();
  const ids = shop(seller.ledger);
  for (const asked of [ids.search!, tx(1)]) {
    const { code, out, err } = await run(['sell', 'receipt', asked, '--config', seller.config]);
    assert.equal(code, 0, err);
    assert.match(out, /^seller\s+Example data API \(api\.example\.com\), paid at 0x1111111111111111111111111111111111111111$/m);
    assert.match(out, new RegExp(`^buyer\\s+${BUYER}$`, 'm'));
    assert.match(out, /^bought\s+GET \/v1\/search$/m);
    assert.match(out, /^amount\s+0\.01 USDC on base-sepolia \(eip155:84532\)$/m);
    assert.match(out, /^time\s+2026-12-14T10:00:00\.000Z/m);
    assert.match(out, /confirmed 2026-12-14T10:21:00\.000Z/);
    assert.match(out, new RegExp(`^transaction\\s+${tx(1)}, block 12345678`, 'm'));
    assert.match(out, /^delivered\s+yes, 2048 bytes, HTTP 200/m);
    assert.match(out, /^refunded\s+no$/m);
    assert.match(out, /^refunds\s+Refunded in full if the API fails after payment\. Ask within 7 days: mailto:payments@example\.com$/m);
    assert.match(out, new RegExp(`^sale\\s+${ids.search}$`, 'm'));
  }
});

test('a receipt for a refunded sale says it was refunded, how much and by which transaction', async () => {
  const seller = sellerFolder();
  const ids = shop(seller.ledger);
  const { code, out, err } = await run(['sell', 'receipt', ids.report!, '--config', seller.config]);
  assert.equal(code, 0, err);
  assert.match(out, /^REFUNDED\b/m, 'said first, where it cannot be missed');
  assert.match(out, new RegExp(`^refunded\\s+0\\.05 USDC, in full, by ${tx(100)}`, 'm'));
  assert.match(out, /^amount\s+0\.05 USDC/m);

  const undelivered = await run(['sell', 'receipt', ids.undelivered!, '--config', seller.config]);
  assert.equal(undelivered.code, 0);
  assert.match(undelivered.out, /^delivered\s+no\b/m);
});

test('no receipt is made for a payment the ledger does not hold, or for one it holds that was not paid', async () => {
  const seller = sellerFolder();
  const ids = shop(seller.ledger);
  for (const asked of [saleIdFor('not in this ledger'), tx(999), 'pay_x']) {
    const { code, out, err } = await run(['sell', 'receipt', asked, '--config', seller.config]);
    assert.equal(code, 1, asked);
    assert.equal(out, '', 'nothing that looks like a receipt');
    assert.match(err, /holds no sale/);
  }
  // A ledger that is not there holds nothing.
  const empty = sellerFolder();
  const none = await run(['sell', 'receipt', ids.search!, '--config', empty.config]);
  assert.equal(none.code, 1);
  assert.equal(none.out, '');

  // Held, and never paid: no receipt, and why.
  for (const name of ['cancelled', 'failed', 'unconfirmed', 'refused']) {
    const { code, out, err } = await run(['sell', 'receipt', ids[name]!, '--config', seller.config]);
    assert.equal(code, 1, name);
    assert.equal(out, '', name);
    assert.match(err, /no receipt/, name);
  }
  assert.match((await run(['sell', 'receipt', ids.refused!, '--config', seller.config])).err, /owed back/);
  // Held, and not decided yet.
  for (const name of ['claimed', 'unknown', 'settling']) {
    const { code, out, err } = await run(['sell', 'receipt', ids[name]!, '--config', seller.config]);
    assert.equal(code, 3, name);
    assert.equal(out, '', name);
    assert.match(err, /not confirmed yet/, name);
  }
});

test('earnings and receipts only read: beside a running writer, with no credential in the environment, and the file is left as it was', async () => {
  const seller = sellerFolder();
  const ids = shop(seller.ledger);
  const before = readFileSync(seller.ledger);
  const writer = new SaleLedger(seller.ledger, { network: NET, payTo: PAY_TO }); // holds the lock, as a running proxy does
  try {
    assert.equal((await run(['sell', 'earnings', '--config', seller.config])).code, 0);
    assert.equal((await run(['sell', 'receipt', ids.search!, '--config', seller.config])).code, 0);
  } finally {
    writer.close();
  }
  assert.deepEqual(readFileSync(seller.ledger), before);

  const empty = sellerFolder();
  const nothing = await run(['sell', 'earnings', '--config', empty.config]);
  assert.equal(nothing.code, 0);
  assert.match(nothing.out, /no sales yet/);
});

test('the usage names earnings and receipts, on both sides', async () => {
  assert.match(CLI_USAGE, /^ {2}receipt <payment>/m);
  assert.match(CLI_USAGE, /^ {2}sell earnings/m);
  assert.match(CLI_USAGE, /^ {2}sell receipt <payment>/m);
  const help = await run(['sell', '--help']);
  assert.match(help.out, /sell earnings/);
  assert.match(help.out, /sell receipt <payment>/);
});

// ---- The buyer's side.

/** A project whose settings name a ledger of the buyer's, with a payment that completed, one left open and one refused. */
function buyerProject() {
  const cwd = mkdtempSync(join(tmpdir(), 'receipts-buyer-'));
  writeFileSync(join(cwd, '.env'), ['ANCHOR_NETWORK=base-sepolia', 'POLICY_FILE=rule.json', 'POLICY_PUBLIC_KEY_FILE=rule.pub', 'LEDGER_PATH=buyer.ledger.jsonl', ''].join('\n'));
  const network = networkNamed('base-sepolia');
  const ledger = at('2026-12-14T10:00:00.000Z', () => new Ledger(join(cwd, 'buyer.ledger.jsonl'), network));
  const pay = (id: string, edit: Partial<PaymentRequest> = {}) => {
    ledger.create(id, { idempotencyKey: `k-${id}`, agentId: 'agent_1', destination: PAY_TO, amount: '10000', asset: 'USDC', resource: 'https://api.example.com/v1/search?q=coffee', ...edit });
    ledger.transition(id, 'authorized', 'reported', { policyId: 'rule_1', policyVersion: 1 });
    ledger.transition(id, 'submitting', 'reported', { provider: 'x402', providerContext: { payer: BUYER, maxValiditySeconds: 60, deliverySecret: DELIVERY_SECRET } });
  };
  at('2026-12-14T10:00:00.000Z', () => {
    pay('pay_done');
    ledger.transition('pay_done', 'submitted', 'reported', { providerRef: tx(7) });
  });
  at('2026-12-14T10:00:05.000Z', () => {
    ledger.transition('pay_done', 'completed', 'verified', { providerRef: tx(7) });
    ledger.recordDelivery('pay_done', { bytes: 512, sha256: HASH, complete: true });
    pay('pay_transfer', { resource: 'transfer:refund-17' });
    ledger.transition('pay_transfer', 'completed', 'verified', { providerRef: tx(8) });
    pay('pay_open');
    ledger.transition('pay_open', 'unknown', 'reported', { note: 'timed out' });
    ledger.create('pay_refused', { idempotencyKey: 'k-refused', agentId: 'agent_1', destination: PAY_TO, amount: '10000', asset: 'USDC' });
    ledger.transition('pay_refused', 'rejected', 'reported', { note: 'over the rule' });
  });
  ledger.close();
  return cwd;
}

test('the buyer gets the same receipt from its own ledger', async () => {
  const cwd = buyerProject();
  for (const asked of ['pay_done', tx(7)]) {
    const { code, out, err } = await run(['receipt', asked], { cwd });
    assert.equal(code, 0, err);
    assert.match(out, /^seller\s+api\.example\.com, paid at 0x1111111111111111111111111111111111111111$/m);
    assert.match(out, new RegExp(`^buyer\\s+${BUYER}$`, 'm'));
    assert.match(out, /^bought\s+https:\/\/api\.example\.com\/v1\/search\?q=coffee$/m);
    assert.match(out, /^amount\s+0\.01 USDC on base-sepolia \(eip155:84532\)$/m);
    assert.match(out, /^time\s+2026-12-14T10:00:00\.000Z/m);
    assert.match(out, /confirmed 2026-12-14T10:00:05\.000Z/);
    assert.match(out, new RegExp(`^transaction\\s+${tx(7)}$`, 'm'), 'confirmed, and not said to be only reported');
    assert.match(out, /^delivered\s+yes, 512 bytes/m);
    assert.match(out, /^payment\s+pay_done$/m);
    // What fetches the answer again is on no receipt: not the secret, and not the identifier made from it.
    assert.equal((out + err).includes(DELIVERY_SECRET), false);
    assert.equal((out + err).includes(paymentIdentifierFor('pay_done', DELIVERY_SECRET).slice(3)), false);
  }
  for (const command of [['status'], ['receipt', 'pay_open']]) {
    const shown = await run(command, { cwd });
    assert.equal((shown.out + shown.err).includes(DELIVERY_SECRET), false, `${command.join(' ')} shows the delivery secret`);
  }
  const transfer = await run(['receipt', 'pay_transfer'], { cwd });
  assert.equal(transfer.code, 0, transfer.err);
  assert.match(transfer.out, /^bought\s+nothing: a transfer \(refund-17\)$/m);
  assert.match(transfer.out, new RegExp(`^transaction\\s+${tx(8)}$`, 'm'));
});

test('the buyer gets no receipt for a payment its ledger does not hold, or for one that was not paid', async () => {
  const cwd = buyerProject();
  for (const asked of ['pay_nowhere', tx(999)]) {
    const { code, out, err } = await run(['receipt', asked], { cwd });
    assert.equal(code, 1, asked);
    assert.equal(out, '');
    assert.match(err, /holds no payment/);
  }
  const refused = await run(['receipt', 'pay_refused'], { cwd });
  assert.equal(refused.code, 1);
  assert.equal(refused.out, '');
  assert.match(refused.err, /no receipt/);
  const open = await run(['receipt', 'pay_open'], { cwd });
  assert.equal(open.code, 3);
  assert.equal(open.out, '');
  assert.match(open.err, /not confirmed yet/);
  assert.equal((await run(['receipt'], { cwd })).code, 2);
});

// ---- docs/earnings.md, the guide to moving earnings.

const GUIDE = readFileSync(join(import.meta.dirname, '..', '..', '..', 'docs', 'earnings.md'), 'utf8').replace(/\r\n/g, '\n');

/** The version of this repository: npm's `beta` tag while it is a pre-release, and no tag after that. */
const GUIDE_RUN = `npx @withanchor/cli${(JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { version: string }).version.includes('-') ? '@beta' : ''} `;

test('the guide to moving earnings gives only Anchor\'s own commands, and moves funds only with send, named, through the signer', () => {
  const commands = [...GUIDE.matchAll(/```([a-z]*)\n([\s\S]*?)```/g)].flatMap((block) => block[2]!.split('\n').map((line) => line.trim()).filter(Boolean));
  assert.ok(commands.length >= 5);
  const allowed = ['sell earnings', 'sell setup', 'policy create', 'signer', 'send'];
  for (const command of commands) {
    // 0.1.0 has neither selling nor send: the guide runs this version's command line, which has both.
    assert.ok(command.startsWith(GUIDE_RUN), `not an Anchor command of this version: ${command}`);
    const rest = command.slice(GUIDE_RUN.length);
    assert.ok(allowed.some((name) => rest === name || rest.startsWith(`${name} `)), `not a command the guide may give: ${command}`);
    if (rest.startsWith('send ')) assert.match(rest, /--intent \S+/, 'a transfer is named, so that running it again sends nothing twice');
  }
  // No other way of moving funds, and no key.
  assert.doesNotMatch(GUIDE, /npx anchor\b|cast send|private key|EVM_PRIVATE_KEY|mnemonic|seed phrase|export(?:s|ing)? the key/i);
  // The rule is the limit; what the published beta also stops at is said of the beta.
  assert.match(GUIDE, /`send` pays what your rule allows and no more/);
  assert.match(GUIDE, /the beta\s+also stops at 0\.10 USDC a transfer and 2\.00 USDC in all/);
});

test('as the guide says, a sales ledger keeps its receiving address: a configuration paid elsewhere does not read it', async () => {
  const seller = sellerFolder();
  shop(seller.ledger);
  const config = JSON.parse(readFileSync(seller.config, 'utf8'));
  writeFileSync(seller.config, JSON.stringify({ ...config, payTo: '0x3333333333333333333333333333333333333333' }));
  const { code, out, err } = await run(['sell', 'earnings', '--config', seller.config]);
  assert.equal(code, 1);
  assert.equal(out, '');
  assert.match(err, /belongs to the receiving address 0x1111111111111111111111111111111111111111/);
});
