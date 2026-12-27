/**
 * The CLI on a Tempo network, where sellers are paid over MPP: `quote`,
 * `fetch`, `status` and `receipt` work as on any network, and the two
 * things that are x402's say so and do nothing.
 *
 * Real in these tests: the commands, the settings, the fetch wrapper, the
 * payment service, the ledger and the separate signer, which holds the test
 * wallet and checks the rule. The rule is signed in code with a key made
 * here: no command that needs a person is run.
 *
 * Faked: the seller and the chain (the MPP package's test fakes). No network
 * is touched, and nothing here says how Tempo or a real seller behaves.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger, signPolicy, type Policy } from '@withanchor/core';
import { signingHash, type TempoTransfer } from '@withanchor/mpp';
import { FakeTempo, MODERATO, startMppSeller, type MppSeller } from '@withanchor/mpp/testing';
import { Journal, listen, Signer, type Listening } from '@withanchor/signer';
import { FakeChain, FakeFacilitator, startSeller } from '@withanchor/x402/testing';
import { namesRealFunds, networkOf, runCli, runQuote } from '../src/index.ts';

const buyer = privateKeyToAccount(generatePrivateKey());
const seller = privateKeyToAccount(generatePrivateKey()).address;
const developer = generateKeyPairSync('ed25519');

let chain: FakeTempo;
let shop: MppSeller;
let signer: Listening;
const signed: TempoTransfer[] = [];

before(async () => {
  chain = await new FakeTempo().start();
  shop = await startMppSeller(chain, [
    { path: '/report', amount: '10000', recipient: seller, body: { report: 'the answer is 42' } },
    { path: '/buyer-pays-fee', amount: '10000', recipient: seller, body: { report: 'the answer is 42' }, feePayer: false },
  ]);
  const journal = Journal.create(join(mkdtempSync(join(tmpdir(), 'cli-mpp-signer-')), 'signatures.journal.jsonl'), { key: randomBytes(32), keystoreId: randomUUID() });
  signer = await listen(
    new Signer({
      address: buyer.address,
      signTypedData: () => assert.fail('an x402 authorisation was asked for'),
      signTempoTransfer: (transfer) => {
        signed.push(transfer);
        return buyer.sign({ hash: signingHash(transfer) });
      },
      pinned: developer.publicKey,
      realFunds: false,
      journal,
    }),
    { port: 0 },
  );
});

after(() => {
  signer.close();
  shop.close();
  chain.close();
});

beforeEach(() => {
  shop.mode = 'ok';
  chain.now = Math.floor(Date.now() / 1000);
  chain.included.length = 0;
  chain.balances.clear();
  signed.length = 0;
});

/** A project folder whose settings name the Tempo test network, with a rule for OUSD signed in code. */
function project() {
  const dir = mkdtempSync(join(tmpdir(), 'cli-mpp-'));
  mkdirSync(join(dir, '.anchor'));
  const policy: Policy = {
    id: 'pol_cli',
    version: 1,
    agentId: 'cli',
    asset: 'OUSD',
    maxPerPayment: '20000', // 0.02
    maxTotal: '1000000',
    allowedDestinations: [seller],
    notBefore: '2026-01-01T00:00:00Z',
    expiresAt: '2100-01-01T00:00:00Z',
  };
  writeFileSync(join(dir, '.anchor', 'policy.json'), JSON.stringify(signPolicy(policy, developer.privateKey)));
  writeFileSync(join(dir, '.anchor', 'public-key.pem'), developer.publicKey.export({ type: 'spki', format: 'pem' }));
  const ledgerPath = join(dir, 'anchor.ledger.jsonl');
  writeFileSync(
    join(dir, '.env'),
    [
      'ANCHOR_NETWORK=tempo-moderato',
      `POLICY_FILE=${join(dir, '.anchor', 'policy.json')}`,
      `POLICY_PUBLIC_KEY_FILE=${join(dir, '.anchor', 'public-key.pem')}`,
      `LEDGER_PATH=${ledgerPath}`,
      `ANCHOR_SIGNER_URL=${signer.url}`,
      `RPC_URL=${chain.url}`,
      '',
    ].join('\n'),
  );
  const out: string[] = [];
  const err: string[] = [];
  // A chain reader of the x402 kind, as the tests of the other networks hand one over. On Tempo it is not what is read: it holds another balance, so a test would show it.
  const notTempo = new FakeChain();
  notTempo.balance = 777n;
  const io = { out: (line: string) => out.push(line), err: (line: string) => err.push(line), env: {}, cwd: dir, reach: { httpTimeoutMs: 2000, submitTimeoutMs: 1500, chain: notTempo } };
  const run = async (...args: string[]) => {
    out.length = 0;
    err.length = 0;
    const code = await runCli(args, io as never);
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  return { dir, ledgerPath, run };
}

function plainIo() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (line: string) => out.push(line), err: (line: string) => err.push(line) }, out, err };
}

test('settings that name a Tempo network are read as that network, and it is not one with real funds', () => {
  assert.equal(networkOf({ ANCHOR_NETWORK: 'tempo-moderato' }), MODERATO);
  assert.equal(namesRealFunds({ ANCHOR_NETWORK: 'tempo-moderato' }), undefined);
  assert.equal(networkOf({ ANCHOR_NETWORK: 'tempo' }), undefined);
  assert.equal(networkOf({})!.name, 'base-sepolia');
});

test('quote --network tempo-moderato reads the price of a URL that charges over MPP, and pays nothing', async () => {
  const run = plainIo();
  assert.equal(await runQuote([`${shop.origin}/report`, '--network', 'tempo-moderato'], run.io), 0, run.err.join('\n'));
  assert.deepEqual(run.out.slice(0, 4), [
    'price      0.01 OUSD (10000 in the smallest unit)',
    `pay to     ${seller}`,
    'network    tempo-moderato (tempo:42431)  test network',
    `token      ${MODERATO.token.address}`,
  ]);
  assert.ok(run.out.includes('protocol   MPP (a Tempo charge)'));
  assert.equal(run.out.at(-1), 'Nothing was paid.');
  assert.equal(signed.length, 0);
  assert.equal(shop.credentials, 0);

  // A seller that pays the fee has no line about one.
  assert.ok(!run.out.some((line) => /network fee/.test(line)));
  // One that does not: the price is what a payment is counted at, and the line under it says of what it is made.
  const own = plainIo();
  assert.equal(await runQuote([`${shop.origin}/buyer-pays-fee`, '--network', 'tempo-moderato'], own.io), 0, own.err.join('\n'));
  assert.deepEqual(own.out.slice(0, 2), [
    'price      0.010576 OUSD (10576 in the smallest unit)',
    'of which   0.01 OUSD to the seller, and at most 0.000576 OUSD for the network fee, which the wallet pays',
  ]);
  assert.equal(signed.length, 0);

  // A URL that asks nothing over MPP has no price on that network.
  const missing = plainIo();
  assert.equal(await runQuote([`${shop.origin}/nothing-here`, '--network', 'tempo-moderato'], missing.io), 1);
  assert.equal(missing.err.at(-1), 'Nothing was paid.');

  // An x402 seller is not priced by naming a Tempo network, and the other way round.
  const facilitator = new FakeFacilitator(new FakeChain());
  const x402Shop = await startSeller(facilitator, [{ path: '/report', price: '$0.05', payTo: seller, body: {} }]);
  try {
    const wrong = plainIo();
    assert.equal(await runQuote([`${x402Shop.origin}/report`, '--network', 'tempo-moderato'], wrong.io), 1);
    const other = plainIo();
    assert.equal(await runQuote([`${shop.origin}/report`, '--network', 'base-sepolia'], other.io), 1, 'Base is paid on over x402');
    // With no network named both test networks are read, and a seller on one of them has its price.
    const either = plainIo();
    assert.equal(await runQuote([`${shop.origin}/report`], either.io), 0, either.err.join('\n'));
    assert.deepEqual([either.out[0], either.out[2]], ['price      0.01 OUSD (10000 in the smallest unit)', 'network    tempo-moderato (tempo:42431)  test network']);
  } finally {
    x402Shop.close();
  }

  // A name on neither list: the refusal names both.
  const unknown = plainIo();
  assert.equal(await runQuote([`${shop.origin}/report`, '--network', 'tempo'], unknown.io), 2);
  assert.match(unknown.err[0]!, /^quote: unknown network "tempo"\. The networks are: .*base-sepolia.*, tempo-moderato$/);
});

test('fetch pays over MPP with the project\'s settings, and receipt and status read what it left', async () => {
  const p = project();
  chain.balances.set(buyer.address.toLowerCase(), 5_000_000n);
  const paid = await p.run('fetch', `${shop.origin}/report`, '--max', '0.02', '--intent', 'order-1');
  assert.equal(paid.code, 0, paid.err);
  assert.deepEqual(JSON.parse(paid.out), { report: 'the answer is 42' });
  assert.match(paid.err, /0\.01 OUSD/);
  assert.equal(signed.length, 1);
  assert.equal(chain.included.length, 1);
  assert.equal(chain.included[0]!.receiver, seller.toLowerCase());

  // The ledger is bound to Tempo, and the payment in it was confirmed from the chain when the command closed.
  const [payment] = Ledger.read(p.ledgerPath, MODERATO);
  assert.equal(payment!.state, 'completed');
  assert.equal(payment!.provider, 'mpp');

  // The same purchase again pays nothing.
  const again = await p.run('fetch', `${shop.origin}/report`, '--max', '0.02', '--intent', 'order-1');
  assert.equal(again.code, 0, again.err);
  assert.equal(chain.included.length, 1);

  const receipt = await p.run('receipt', payment!.id);
  assert.equal(receipt.code, 0, receipt.err);
  assert.match(receipt.out, /0\.01 OUSD/);
  assert.match(receipt.out, /tempo-moderato/);
  assert.match(receipt.out, new RegExp(chain.included[0]!.hash));
  assert.match(receipt.out, new RegExp(seller, 'i'));

  // Asking a seller about a sale, and checking a refund, are built for x402 sellers.
  for (const more of [['--ask-seller'], ['--refund', `0x${'ab'.repeat(32)}`]]) {
    const asked = await p.run('receipt', payment!.id, ...more);
    assert.equal(asked.code, 2, more.join(' '));
    assert.match(asked.err, /receipt: .*tempo-moderato.*MPP/);
  }

  const status = await p.run('status');
  assert.equal(status.code, 0, status.err);
  assert.match(status.out, /tempo-moderato/);
  assert.match(status.out, new RegExp(`wallet     ${buyer.address} holds 4\\.99 OUSD on tempo-moderato`));
  assert.doesNotMatch(status.out, /does not sign on/);
  assert.doesNotMatch(status.out, /faucet\.circle\.com|USDC/);
});

test('status on Tempo with an empty wallet points at Tempo\'s faucet, not at the one for USDC', async () => {
  const p = project();
  chain.balances.set(buyer.address.toLowerCase(), 0n);
  const status = await p.run('status');
  assert.equal(status.code, 0, status.err);
  assert.match(status.out, new RegExp(`wallet     ${buyer.address} holds 0 OUSD on tempo-moderato`));
  assert.match(status.out, /Tempo's faucet/);
  assert.doesNotMatch(status.out, /faucet\.circle\.com|Base Sepolia/);
});

test('send does nothing on a Tempo network: a transfer with no seller is built for x402 only', async () => {
  const p = project();
  const credentials = shop.credentials;
  const sent = await p.run('send', seller, '0.01');
  assert.equal(sent.code, 2);
  assert.match(sent.err, /send: .*tempo-moderato.*MPP.*Nothing was sent/s);
  assert.equal(signed.length, 0);
  assert.equal(chain.included.length, 0);
  assert.equal(shop.credentials, credentials);
});
