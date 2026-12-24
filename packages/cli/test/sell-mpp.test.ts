/**
 * The `sell` commands for a seller whose configuration has `mpp` (PLAN-4
 * task 4.11.3): `start` gives the proxy a second sales ledger and a secret
 * beside the configuration; `earnings` reports the two ledgers apart and
 * never adds one token to another; `receipt` finds a sale in either; and
 * `refund` sends nothing for an MPP sale.
 *
 * Nothing here touches a network: the Tempo endpoint is a stand-in in this
 * process, and the ledgers are written with the ledger's own writer.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SaleLedger, type SaleRequest } from '@withanchor/core';
import { mppNetworkNamed } from '@withanchor/mpp';
import { mppSaleKey, parseChallenges, type TempoReader } from '@withanchor/seller';
import { networkNamed } from '@withanchor/x402';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { runCli, type CliIo } from '../src/index.ts';
import { mppSalesLedgerFor, salesLedgerFor } from '../src/sell.ts';

const PAY_TO = privateKeyToAccount(generatePrivateKey()).address;
const MPP_PAY_TO = privateKeyToAccount(generatePrivateKey()).address;
const BUYER = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
const BASE = networkNamed('base-sepolia');
const TEMPO = mppNetworkNamed('tempo-moderato');
const HASH = 'ab'.repeat(32);
const tx = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;

function seller(mpp = true) {
  const dir = mkdtempSync(join(tmpdir(), 'sell-mpp-'));
  const own = mkdtempSync(join(tmpdir(), 'sell-mpp-own-'));
  const config = join(dir, 'seller.json');
  writeFileSync(
    config,
    JSON.stringify({
      version: 1,
      upstream: { url: 'http://127.0.0.1:9' },
      listen: { port: 0 },
      payTo: PAY_TO,
      ...(mpp ? { mpp: { network: 'tempo-moderato', payTo: MPP_PAY_TO } } : {}),
      routes: [
        { method: 'GET', path: '/v1/search', price: '0.01' },
        { method: 'POST', path: '/v1/orders', price: '0.25', flow: 'upfront' },
        { method: 'GET', path: '/health', free: true },
      ],
      refunds: { terms: 'Refunded in full if the API fails after payment.', contact: 'mailto:payments@example.com', windowDays: 7 },
    }),
  );
  return { dir, config, env: { LOCALAPPDATA: own, XDG_STATE_HOME: own } as Record<string, string | undefined>, ledger: join(dir, 'sales.ledger.jsonl'), mppLedger: join(dir, 'sales-tempo-moderato.ledger.jsonl') };
}

async function run(at: ReturnType<typeof seller>, args: string[], extra: Partial<CliIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli([...args, '--config', at.config], {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    terminal: true,
    secret: async () => assert.fail('sell never asks for anything secret'),
    line: async (question) => assert.fail(`not expected: ${question}`),
    env: at.env,
    cwd: at.dir,
    signer: async () => assert.fail('sell does not start the signer'),
    ...extra,
  } as CliIo);
  return { code, out: out.join('\n'), err: err.join('\n') };
}

/** A Tempo endpoint that answers for the right chain and has seen nothing. */
const quietTempo = (): TempoReader & { asked: string[] } => {
  const asked: string[] = [];
  return {
    asked,
    chainId: async () => (asked.push('chainId'), TEMPO.chainId),
    receipt: async () => (asked.push('receipt'), 'no_receipt'),
    blockTime: async () => (asked.push('blockTime'), Math.floor(Date.now() / 1000)),
    wouldSucceed: async () => (asked.push('wouldSucceed'), true),
    send: async () => assert.fail('nothing is sent in this test'),
  };
};

test('the MPP sales ledger is beside the configuration on a test network, named for the network, and in the funds folder where funds are real', () => {
  const env = { LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' };
  const file = join('some', 'where', 'seller.json');
  assert.equal(mppSalesLedgerFor(file, { network: { name: 'tempo-moderato', realFunds: false }, payTo: MPP_PAY_TO }, env, 'win32'), join('some', 'where', 'sales-tempo-moderato.ledger.jsonl'));
  assert.notEqual(mppSalesLedgerFor(file, { network: { name: 'tempo-moderato', realFunds: false }, payTo: MPP_PAY_TO }, env, 'win32'), salesLedgerFor(file, { network: { name: 'base-sepolia', realFunds: false }, payTo: PAY_TO }, env, 'win32'));
  // Where funds are real: never beside the file, and named for the network and the address the ledger is bound to.
  const real = mppSalesLedgerFor(file, { network: { name: 'tempo', realFunds: true }, payTo: MPP_PAY_TO }, env, 'win32');
  assert.equal(real, `C:\\Users\\a\\AppData\\Local\\Anchor\\funds\\sales-tempo-${MPP_PAY_TO.toLowerCase()}.ledger.jsonl`);
});

test('sell start with `mpp` offers MPP, keeps a second ledger and the secret beside the configuration, and prints neither secret nor key', async () => {
  const at = seller();
  const tempo = quietTempo();
  let offered: ReturnType<typeof parseChallenges> = [];
  let status = 0;
  const started = await run(at, ['sell', 'start'], {
    // The facilitator is at an address nothing listens on: the route is on offer over MPP alone.
    sellerReach: { facilitatorUrl: 'http://127.0.0.1:9', confirmEveryMs: 0, port: 0, mpp: { reader: tempo } },
    stopSeller: async (running) => {
      const response = await fetch(`${running.url}/v1/search`);
      status = response.status;
      offered = parseChallenges(response.headers.get('www-authenticate') ?? '');
    },
  } as Partial<CliIo>);
  assert.equal(started.code, 0, started.err);
  assert.equal(status, 402);
  assert.equal(offered.length, 1);
  assert.equal(offered[0]!.method, 'tempo');
  assert.deepEqual(JSON.parse(Buffer.from(offered[0]!.request!, 'base64url').toString()), {
    amount: '10000',
    currency: TEMPO.token.address,
    methodDetails: { chainId: 42431, supportedModes: ['pull'] },
    recipient: MPP_PAY_TO,
  });
  // What it says at the start.
  assert.ok(started.out.includes(`Also over MPP on tempo-moderato, paid in OUSD to ${MPP_PAY_TO}.`), started.out);
  assert.ok(started.out.includes(`MPP sales are recorded apart, in ${at.mppLedger}`), started.out);
  assert.match(started.out, /GET \/v1\/search\s+0\.01 USDC, or 0\.01 OUSD over MPP/);
  assert.match(started.out, /POST \/v1\/orders\s+0\.25 USDC, or 0\.25 OUSD over MPP, settled before the API is called/);
  assert.match(started.out, /GET \/health\s+free$/m);
  assert.match(started.out, /The facilitator is not answering yet: priced routes are on offer over MPP alone until it does\./);
  // Two ledgers, each bound to its own network and address.
  const binding = (file: string) => JSON.parse(readFileSync(file, 'utf8').split('\n')[0]!).ledger;
  assert.deepEqual(binding(at.ledger), { kind: 'sales', network: 'eip155:84532', payTo: PAY_TO });
  assert.deepEqual(binding(at.mppLedger), { kind: 'sales', network: 'tempo:42431', payTo: MPP_PAY_TO });
  // The secret: made beside the configuration, and in nothing printed.
  const secret = readFileSync(join(at.dir, 'mpp-challenge.secret'), 'utf8').trim();
  assert.match(secret, /^[0-9a-f]{64}$/);
  assert.equal((started.out + started.err).includes(secret), false);
  assert.deepEqual(tempo.asked, ['chainId'], 'asked which chain it is, and nothing else');
});

test('sell start says when the Tempo endpoint does not answer for the right chain, and still sells over x402', async () => {
  const at = seller();
  const tempo = { ...quietTempo(), chainId: async () => 1 };
  const started = await run(at, ['sell', 'start'], {
    sellerReach: { facilitatorUrl: 'http://127.0.0.1:9', confirmEveryMs: 0, port: 0, mpp: { reader: tempo } },
    stopSeller: async () => {},
  } as Partial<CliIo>);
  assert.equal(started.code, 0, started.err);
  assert.match(started.out, /The facilitator is not answering yet: priced routes answer 503 until it does\./);
  assert.match(started.out, /The Tempo endpoint is not answering yet, or answers for another chain: no MPP payment is taken until it answers for the right one\./);
});

test('sell start without `mpp` is as it was: one ledger, no secret, no word of MPP', async () => {
  const at = seller(false);
  const started = await run(at, ['sell', 'start'], {
    sellerReach: { facilitatorUrl: 'http://127.0.0.1:9', confirmEveryMs: 0, port: 0 },
    stopSeller: async () => {},
  } as Partial<CliIo>);
  assert.equal(started.code, 0, started.err);
  assert.doesNotMatch(started.out + started.err, /MPP|Tempo|OUSD/);
  assert.deepEqual(readdirSync(at.dir).filter((name) => /mpp|tempo|secret/.test(name)), [], 'no second ledger and no secret');
  assert.ok(existsSync(at.ledger));
});

/** The two ledgers of a seller that sold over both: one x402 sale, and MPP sales in the ways that matter to earnings. */
function sold(at: ReturnType<typeof seller>) {
  const finalised = { finalised: true, block: 900 };
  const delivery = { delivery: { bytes: 64, sha256: HASH, complete: true }, status: 200 };
  const x402 = new SaleLedger(at.ledger, { network: BASE, payTo: PAY_TO });
  const request: SaleRequest = {
    key: `eip155:84532|${BASE.token.address.toLowerCase()}|${BUYER}|0x${'01'.padStart(64, '0')}`,
    route: 'GET /v1/search',
    fingerprint: `sha256:${HASH}`,
    payer: BUYER,
    payTo: PAY_TO,
    asset: BASE.token.address,
    authorised: '10000',
    validBefore: 1_797_674_461,
    facilitator: 'x402.org',
    delivery: 'included',
    flow: 'authorization',
  };
  const base = x402.receive(request).id;
  x402.move(base, 'verified', 'facilitator');
  x402.move(base, 'settling', 'proxy');
  x402.move(base, 'claimed', 'facilitator', { transaction: tx(1) });
  x402.record(base, 'delivered', 'proxy', delivery);
  x402.move(base, 'confirmed', 'chain', { ...finalised, transaction: tx(1), logIndex: 2, settled: '10000' });
  x402.close();

  const mpp = new SaleLedger(at.mppLedger, { network: { id: TEMPO.id, realFunds: false }, payTo: MPP_PAY_TO });
  const token = TEMPO.token.address.toLowerCase();
  const make = (n: number, route: string, authorised: string) => {
    const id = mpp.receive({
      ...request,
      key: mppSaleKey(TEMPO.id, token, BUYER, tx(1000 + n), tx(n)),
      route,
      payTo: MPP_PAY_TO,
      asset: token,
      authorised,
      facilitator: 'tempo-rpc:rpc.moderato.tempo.xyz',
      flow: route.startsWith('POST') ? 'upfront' : 'authorization',
    }).id;
    mpp.move(id, 'verified', 'facilitator');
    mpp.move(id, 'settling', 'proxy', { transaction: tx(n) });
    return id;
  };
  const claim = (id: string, n: number) => {
    mpp.move(id, 'claimed', 'facilitator', { transaction: tx(n) });
    mpp.record(id, 'seen', 'chain', { transaction: tx(n), block: 890, finalised: false });
  };
  const confirm = (id: string, n: number, settled: string) => mpp.move(id, 'confirmed', 'chain', { ...finalised, transaction: tx(n), logIndex: 0, settled });
  // Delivered and confirmed.
  const delivered = make(11, 'GET /v1/search', '10000');
  claim(delivered, 11);
  mpp.record(delivered, 'delivered', 'proxy', delivery);
  confirm(delivered, 11, '10000');
  // Paid, and the API failed after: confirmed, nothing delivered.
  const undelivered = make(12, 'POST /v1/orders', '250000');
  claim(undelivered, 12);
  mpp.record(undelivered, 'delivery_failed', 'proxy', { note: 'the API answered 500 after the transaction was sent' });
  confirm(undelivered, 12, '250000');
  // Sent, and not known yet.
  const unknown = make(13, 'GET /v1/search', '10000');
  mpp.move(unknown, 'unknown', 'proxy', { note: 'the endpoint did not answer the send' });
  mpp.close();
  return { base, delivered, undelivered, unknown };
}

test('sell earnings reports the two ledgers apart, each in its own token, and never adds them', async () => {
  const at = seller();
  const ids = sold(at);
  const result = await run(at, ['sell', 'earnings']);
  assert.equal(result.code, 0, result.err);
  const [x402, mpp] = result.out.split('\n\n');
  assert.ok(x402 && mpp, result.out);
  // x402, as it was.
  assert.ok(x402.includes(`sales ledger  ${at.ledger}`));
  assert.match(x402, /total\s+1 sale\s+0\.01 USDC/);
  assert.doesNotMatch(x402, /OUSD|MPP|Tempo|tempo/);
  // MPP, apart.
  assert.match(mpp, /^over MPP, in OUSD: another token on another network, counted apart and never added to the above$/m);
  assert.ok(mpp.includes(`sales ledger  ${at.mppLedger}`));
  assert.ok(mpp.includes(`paid to       ${MPP_PAY_TO} on tempo-moderato (tempo:42431), a test network`));
  assert.match(mpp, /total\s+2 sales\s+0\.26 OUSD/);
  assert.match(mpp, /GET \/v1\/search\s+1 sale\s+0\.01 OUSD/);
  assert.match(mpp, /POST \/v1\/orders\s+1 sale\s+0\.25 OUSD/);
  assert.match(mpp, new RegExp(`${ids.undelivered}\\s+0\\.25 OUSD\\s+POST /v1/orders.*nothing was delivered`));
  assert.match(mpp, new RegExp(`${ids.unknown}\\s+unknown\\s+0\\.01 OUSD`));
  assert.doesNotMatch(mpp.replace(/0\.2[56] OUSD/g, ''), /USDC/);
  assert.match(mpp, /sell refund" sends refunds for x402 sales only\.$/);
  // No line anywhere holds a sum of the two tokens. (An amount, not the digits: a time of day can end in .271Z.)
  assert.doesNotMatch(result.out, /(?<![\d.])0\.27(?!\d)/);
  assert.match('total  0.27 OUSD', /(?<![\d.])0\.27(?!\d)/);
  assert.doesNotMatch('since 2026-12-24T21:43:30.271Z', /(?<![\d.])0\.27(?!\d)/);
});

test('sell earnings for a seller with `mpp` and no MPP sale yet says so, and without `mpp` says nothing of it', async () => {
  const at = seller();
  const result = await run(at, ['sell', 'earnings']);
  assert.equal(result.code, 0, result.err);
  assert.equal(result.out.split('\n\n').length, 2);
  assert.match(result.out.split('\n\n')[1]!, /no sales yet$/);
  const plain = seller(false);
  const before = await run(plain, ['sell', 'earnings']);
  assert.doesNotMatch(before.out, /MPP|OUSD/);
  assert.equal(before.out.includes('\n\n'), false);
});

test('sell receipt finds a sale in either ledger, by its id or its transaction, and names both when neither has it', async () => {
  const at = seller();
  const ids = sold(at);
  for (const asked of [ids.delivered, tx(11)]) {
    const receipt = await run(at, ['sell', 'receipt', asked]);
    assert.equal(receipt.code, 0, receipt.err);
    assert.match(receipt.out, new RegExp(`^seller\\s+paid at ${MPP_PAY_TO}$`, 'm'));
    assert.match(receipt.out, /^amount\s+0\.01 OUSD on tempo-moderato \(tempo:42431\)$/m);
    assert.match(receipt.out, new RegExp(`^transaction\\s+${tx(11)}, block 900, at the finalised block$`, 'm'));
    assert.match(receipt.out, /^delivered\s+yes, 64 bytes, HTTP 200/m);
    assert.match(receipt.out, new RegExp(`^sale\\s+${ids.delivered}$`, 'm'));
    assert.doesNotMatch(receipt.out, /USDC/);
  }
  const owed = await run(at, ['sell', 'receipt', ids.undelivered]);
  assert.equal(owed.code, 0, owed.err);
  assert.match(owed.out, /^amount\s+0\.25 OUSD/m);
  assert.match(owed.out, /^delivered\s+no: the answer could not be sent\. Owed a delivery or a refund under the terms below$/m);
  // Not confirmed yet: no receipt, exit 3, as for an x402 sale.
  const waiting = await run(at, ['sell', 'receipt', ids.unknown]);
  assert.equal(waiting.code, 3);
  assert.match(waiting.err, /no receipt yet: sale .* is unknown/);
  // The x402 sale, as before.
  const x402 = await run(at, ['sell', 'receipt', ids.base]);
  assert.equal(x402.code, 0, x402.err);
  assert.match(x402.out, /^amount\s+0\.01 USDC on base-sepolia \(eip155:84532\)$/m);
  // In neither.
  const none = await run(at, ['sell', 'receipt', tx(77)]);
  assert.equal(none.code, 1);
  assert.ok(none.err.includes(at.ledger) && none.err.includes(at.mppLedger), none.err);
});

test('sell refund sends nothing for an MPP sale: it says where the sale was paid, and leaves no refund file', async () => {
  const at = seller();
  const ids = sold(at);
  const before = readdirSync(at.dir).sort();
  for (const asked of [ids.undelivered, tx(12)]) {
    const result = await run(at, ['sell', 'refund', asked]);
    assert.equal(result.code, 1);
    assert.match(result.err, new RegExp(`sale ${ids.undelivered} was paid over MPP, in OUSD on tempo-moderato\\. This command sends refunds for x402 sales only`));
    assert.ok(result.err.includes(BUYER));
    assert.match(result.err, /Nothing was done$/);
  }
  assert.deepEqual(readdirSync(at.dir).sort(), before, 'nothing was written');
  assert.equal(existsSync(join(at.dir, 'refunds')), false);
});
