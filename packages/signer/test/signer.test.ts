/**
 * The signer's decisions, asked over its own listener on 127.0.0.1.
 *
 * Real when these run: the listener, the checks, the journal on disk, and
 * EIP-712 signing with a throwaway key. Nothing touches a network.
 *
 * No test here signs anything for a network with real funds. Where such a
 * network is named, the wallet handed to the signer fails the test if it is
 * asked to sign, and only refusals are asked for.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID, type KeyObject } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { verifyTypedData } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Engine, Ledger, signPolicy, type Policy, type SignedPolicy } from '@withanchor/core';
import { AUTHORIZATION_TYPES, networkWithId, X402Adapter } from '@withanchor/x402';
import { FakeChain, FakeFacilitator, PATIENT, startSeller, USDC } from '@withanchor/x402/testing';
import { decide, Journal, listen, MAX_AUTHORIZATION_SECONDS, remoteSigner, Signer, type SignerParts } from '../src/index.ts';

type Hex = `0x${string}`;

const TEST_NETWORK = 'eip155:84532'; // Base Sepolia
const REAL_NETWORK = 'eip155:8453'; // Base. Named for refusals only.
const UNTESTED_NETWORK = 'eip155:42161'; // Arbitrum One: real funds, no payment through a signer recorded. Named for refusals only.

// Every address here is made up when the tests run. None is anybody's wallet.
const recipient = privateKeyToAccount(generatePrivateKey()).address;
const stranger = privateKeyToAccount(generatePrivateKey()).address;

const seconds = () => Math.floor(Date.now() / 1000);
const nonce = (): Hex => `0x${randomBytes(32).toString('hex')}`;

interface World {
  dir: string;
  walletKey: Hex;
  address: Hex;
  developer: { publicKey: KeyObject; privateKey: KeyObject };
  journalKey: Buffer;
  journalPath: string;
  journal: Journal;
  signer: Signer;
  logs: string[];
  /** How often the wallet key was used. */
  signatures: () => number;
  url: string;
  close: () => void;
}

/** A signer with a throwaway wallet and a throwaway rule key, listening on a free port. */
async function world(options: { realFunds?: boolean; now?: () => Date; parts?: Partial<SignerParts> } = {}): Promise<World> {
  const dir = mkdtempSync(join(tmpdir(), 'signer-'));
  const walletKey = generatePrivateKey();
  const account = privateKeyToAccount(walletKey);
  const developer = generateKeyPairSync('ed25519');
  const journalKey = randomBytes(32);
  const journalPath = join(dir, 'signatures.journal.jsonl');
  const journal = Journal.create(journalPath, { key: journalKey, keystoreId: 'keystore-under-test' });
  const logs: string[] = [];
  let signatures = 0;
  const signer = new Signer({
    address: account.address,
    // Where funds would be real, nothing is ever signed by a test.
    signTypedData: options.realFunds
      ? () => assert.fail('a test asked for a signature on a network with real funds')
      : (args) => {
          signatures += 1;
          return account.signTypedData(args);
        },
    pinned: developer.publicKey,
    realFunds: options.realFunds ?? false,
    // The networks with real funds are all untested today. The tests below
    // check the other refusals there; the untested refusal has a test of its own.
    allowUntested: options.realFunds ?? false,
    journal,
    log: (line) => logs.push(line),
    ...(options.now ? { now: options.now } : {}),
    ...options.parts,
  });
  const listening = await listen(signer, { port: 0 });
  return {
    dir,
    walletKey,
    address: account.address,
    developer,
    journalKey,
    journalPath,
    journal,
    signer,
    logs,
    signatures: () => signatures,
    url: listening.url,
    close: () => {
      listening.close();
      journal.close();
    },
  };
}

const policy = (over: Partial<Policy> = {}): Policy => ({
  id: 'pol_signer',
  version: 1,
  agentId: 'agent_1',
  asset: 'USDC',
  maxPerPayment: '10000', // 0.01
  maxTotal: '30000', // 0.03
  allowedDestinations: [recipient],
  notBefore: new Date(Date.now() - 60_000).toISOString(),
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  ...over,
});

const rule = (w: World, over: Partial<Policy> = {}, key: KeyObject = w.developer.privateKey): SignedPolicy => signPolicy(policy(over), key);

const authorization = (w: World, over: Record<string, string> = {}) => ({
  from: w.address,
  to: recipient,
  value: '10000',
  validAfter: String(seconds() - 600),
  validBefore: String(seconds() + 60),
  nonce: nonce(),
  ...over,
});

type Answer = { status: number; body: { signature?: Hex; address?: Hex; refused?: string }; text: string };

async function post(url: string, body: unknown, headers: Record<string, string> = { 'content-type': 'application/json' }): Promise<Answer> {
  const response = await fetch(`${url}/v1/sign`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {}, text };
}

const ask = (w: World, auth: Record<string, string>, signed: SignedPolicy, network = TEST_NETWORK) => post(w.url, { network, authorization: auth, rule: signed });

/** Is this the wallet's signature over exactly this authorisation, in the token's own domain on Base Sepolia? */
async function signedBy(w: World, auth: Record<string, string>, signature: Hex): Promise<boolean> {
  const network = networkWithId(TEST_NETWORK)!;
  return verifyTypedData({
    address: w.address,
    domain: { name: network.token.eip712Name, version: network.token.eip712Version, chainId: network.chainId, verifyingContract: network.token.address },
    types: AUTHORIZATION_TYPES,
    primaryType: 'TransferWithAuthorization',
    message: {
      from: auth.from as Hex,
      to: auth.to as Hex,
      value: BigInt(auth.value!),
      validAfter: BigInt(auth.validAfter!),
      validBefore: BigInt(auth.validBefore!),
      nonce: auth.nonce as Hex,
    },
    signature,
  });
}

function refused(answer: Answer, why: RegExp): void {
  assert.equal(answer.status, 403, answer.text);
  assert.equal(answer.body.signature, undefined, 'a signature was given');
  assert.match(answer.body.refused ?? '', why);
}

test('a payment the rule allows is signed, in the token domain of the network list, and counted', async () => {
  const w = await world();
  try {
    const auth = authorization(w);
    const answer = await ask(w, auth, rule(w));
    assert.equal(answer.status, 200, answer.text);
    assert.equal(answer.body.address, w.address);
    assert.ok(await signedBy(w, auth, answer.body.signature!), 'not the wallet signature over this authorisation');
    assert.equal(w.signatures(), 1);
    assert.equal(w.journal.entries.length, 1);
    assert.equal(w.journal.entries[0]!.nonce, auth.nonce);
    assert.equal(w.journal.entries[0]!.value, '10000');
    assert.equal(w.journal.entries[0]!.policyId, 'pol_signer');
  } finally {
    w.close();
  }
});

test('wrong recipient: refused, nothing signed, nothing counted', async () => {
  const w = await world();
  try {
    refused(await ask(w, authorization(w, { to: stranger }), rule(w)), /not on the allowed list/);
    assert.equal(w.signatures(), 0);
    assert.equal(w.journal.entries.length, 0);
  } finally {
    w.close();
  }
});

test('amount above the rule: refused', async () => {
  const w = await world();
  try {
    refused(await ask(w, authorization(w, { value: '10001' }), rule(w)), /above the per-payment limit/);
    refused(await ask(w, authorization(w, { value: '0' }), rule(w)), /greater than zero/);
    assert.equal(w.signatures(), 0);
  } finally {
    w.close();
  }
});

test('expired rule, and a rule that is not valid yet: refused', async () => {
  const w = await world();
  try {
    const expired = rule(w, { notBefore: new Date(Date.now() - 7_200_000).toISOString(), expiresAt: new Date(Date.now() - 1000).toISOString() });
    refused(await ask(w, authorization(w), expired), /expired/);
    const early = rule(w, { notBefore: new Date(Date.now() + 60_000).toISOString() });
    refused(await ask(w, authorization(w), early), /not valid yet/);
    assert.equal(w.signatures(), 0);
  } finally {
    w.close();
  }
});

test('a rule signed by another key, and a rule edited after signing: refused', async () => {
  const w = await world();
  try {
    const other = generateKeyPairSync('ed25519');
    refused(await ask(w, authorization(w, { to: stranger }), rule(w, { allowedDestinations: [stranger] }, other.privateKey)), /signature is not valid/);

    const edited = rule(w);
    edited.policy.allowedDestinations = [stranger];
    refused(await ask(w, authorization(w, { to: stranger }), edited), /signature is not valid/);

    const widened = rule(w);
    widened.policy.maxPerPayment = '1000000';
    refused(await ask(w, authorization(w, { value: '1000000' }), widened), /signature is not valid/);
    assert.equal(w.signatures(), 0);
  } finally {
    w.close();
  }
});

test('a rule with a field this signer does not know is refused: nothing signed, nothing counted, and the field is named', async () => {
  const w = await world();
  try {
    // Signed by the right key, and within every limit the signer knows. The
    // field may be a limit a later version enforces, so the rule is not used.
    const newer = signPolicy({ ...policy(), holdAbove: '5000' } as Policy, w.developer.privateKey);
    const auth = authorization(w);
    refused(await ask(w, auth, newer), /does not know.*holdAbove/);
    assert.equal(w.signatures(), 0);
    assert.equal(w.journal.entries.length, 0);

    // The decision alone says the same, so it is the signer's own check and not only the listener's.
    const decision = decide({ network: TEST_NETWORK, authorization: auth, rule: newer }, { address: w.address, pinned: w.developer.publicKey, realFunds: false, now: new Date(), entries: [] });
    assert.equal(decision.allowed, false);
    assert.match(decision.allowed ? '' : decision.reason, /does not know.*holdAbove/);

    // The same rule without the field is signed under: it was the field and nothing else.
    const known = await ask(w, auth, rule(w));
    assert.equal(known.status, 200, known.text);
    assert.equal(w.signatures(), 1);
  } finally {
    w.close();
  }
});

test('the total holds: the signature that would pass it is refused, whatever the nonce', async () => {
  const w = await world();
  try {
    const signed = rule(w); // 0.03 in total, 0.01 a payment
    for (let i = 0; i < 3; i++) assert.equal((await ask(w, authorization(w), signed)).status, 200);
    refused(await ask(w, authorization(w), signed), /exceed the total budget/);
    refused(await ask(w, authorization(w, { value: '1' }), signed), /exceed the total budget/);
    assert.equal(w.signatures(), 3);

    // A new version of the same rule does not start the total again.
    refused(await ask(w, authorization(w), rule(w, { version: 2 })), /exceed the total budget/);
  } finally {
    w.close();
  }
});

test('the total holds after the ledger is deleted: the engine counts nothing, the signer still refuses, and nothing is sent', async () => {
  const w = await world();
  const chain = new FakeChain();
  const facilitator = new FakeFacilitator(chain);
  const shop = await startSeller(facilitator, [{ path: '/report', price: '$0.01', payTo: recipient, body: { report: 'the answer is 42' } }]);
  try {
    const signed = rule(w, { maxTotal: '20000' }); // two payments of 0.01
    const ledgerPath = join(w.dir, 'payments.ledger.jsonl');
    const remote = remoteSigner({ url: w.url, network: TEST_NETWORK, rule: signed });
    await remote.info(); // a payment server asks before every payment; see the client
    const paying = (ledger: Ledger) =>
      new Engine({
        ledger,
        developerPublicKey: w.developer.publicKey,
        provider: new X402Adapter({ signer: remote, chain, network: TEST_NETWORK, asset: USDC, ...PATIENT }),
      });
    const pay = (engine: Engine) =>
      engine.payUpTo({ idempotencyKey: randomUUID(), agentId: 'agent_1', asset: 'USDC', resource: `${shop.origin}/report`, maxAmount: '10000' }, signed);

    let ledger = new Ledger(ledgerPath);
    let engine = paying(ledger);
    assert.equal((await pay(engine)).payment?.state, 'submitted');
    assert.equal((await pay(engine)).payment?.state, 'submitted');
    // With its ledger in place the engine itself refuses the third.
    assert.equal((await pay(engine)).payment?.state, 'rejected');
    assert.equal(chain.transfers, 2);
    ledger.close();

    // The agent deletes the ledger. The engine now counts nothing and lets the payment through to the adapter.
    rmSync(ledgerPath);
    ledger = new Ledger(ledgerPath);
    engine = paying(ledger);
    const sentBefore = facilitator.verifyCalls;
    const third = await pay(engine);
    assert.equal(third.payment?.state, 'failed', third.reason);
    assert.match(third.reason ?? '', /could not sign.*exceed the total budget/);
    assert.equal(chain.transfers, 2, 'a third transfer was made');
    assert.equal(facilitator.verifyCalls, sentBefore, 'something was sent to the seller');
    assert.equal(w.signatures(), 2);
    ledger.close();
  } finally {
    shop.close();
    w.close();
  }
});

test("on networks with real funds a rule is held to its own limits, counted over all of them, and no other limit is there", async () => {
  const w = await world({ realFunds: true });
  try {
    // 1.00 a payment and 20.00 in total.
    const wide = rule(w, { maxPerPayment: '1000000', maxTotal: '20000000' });
    refused(await ask(w, authorization(w, { value: '1000001' }), wide, REAL_NETWORK), /^amount is above the per-payment limit$/);

    // What is already counted on such networks is put in the journal by hand: no test signs there.
    for (let i = 0; i < 20; i++) {
      w.journal.append({ network: i % 2 === 0 ? REAL_NETWORK : UNTESTED_NETWORK, realFunds: true, asset: 'USDC', payer: w.address, to: recipient, value: '1000000', validBefore: seconds() + 60, nonce: nonce(), policyId: 'pol_signer', policyVersion: 1 });
    }
    for (const network of [REAL_NETWORK, UNTESTED_NETWORK]) refused(await ask(w, authorization(w, { value: '1' }), wide, network), /^amount would exceed the total budget$/);
    assert.equal(w.signatures(), 0);
  } finally {
    w.close();
  }
});

test('the decision alone, which signs nothing: where funds are real a payment is allowed up to the rule and not a unit above', async () => {
  const developer = generateKeyPairSync('ed25519');
  const address = privateKeyToAccount(generatePrivateKey()).address;
  const signed = signPolicy(policy({ maxPerPayment: '1000000', maxTotal: '100000000' }), developer.privateKey);
  const context = { address, pinned: developer.publicKey, realFunds: true, allowUntested: true, now: new Date(), entries: [] };
  const auth = (value: string) => ({ from: address, to: recipient, value, validAfter: '0', validBefore: String(seconds() + 60), nonce: nonce() });

  assert.equal(decide({ network: REAL_NETWORK, authorization: auth('100000'), rule: signed }, context).allowed, true);
  assert.equal(decide({ network: REAL_NETWORK, authorization: auth('1000000'), rule: signed }, context).allowed, true);
  const above = decide({ network: REAL_NETWORK, authorization: auth('1000001'), rule: signed }, context);
  assert.deepEqual(above, { allowed: false, reason: 'amount is above the per-payment limit' });
  // Another rule has a total of its own, whatever was signed under this one.
  const spent = { ...context, entries: [{ seq: 1, at: new Date().toISOString(), network: REAL_NETWORK, realFunds: true, asset: 'USDC', payer: address, to: recipient, value: '100000000', validBefore: seconds() + 60, nonce: nonce(), policyId: 'pol_signer', policyVersion: 1 }] };
  assert.equal(decide({ network: REAL_NETWORK, authorization: auth('1'), rule: signed }, spent).allowed, false);
  const another = signPolicy(policy({ id: 'pol_another', maxPerPayment: '1000000', maxTotal: '100000000' }), developer.privateKey);
  assert.equal(decide({ network: REAL_NETWORK, authorization: auth('1000000'), rule: another }, spent).allowed, true);
  // A test network is no different.
  assert.equal(decide({ network: TEST_NETWORK, authorization: auth('1000000'), rule: signed }, { ...context, realFunds: false }).allowed, true);
});

test('on a network that is configured but untested nothing is signed, unless the signer was started allowing it', async () => {
  const strict = await world({ realFunds: true, parts: { allowUntested: false } });
  const allowing = await world({ realFunds: true });
  try {
    assert.equal(networkWithId(UNTESTED_NETWORK)!.support, 'untested');
    refused(await ask(strict, authorization(strict), rule(strict), UNTESTED_NETWORK), /arbitrum-one is configured but untested.*ALLOW_UNTESTED_NETWORKS=1/);
    assert.ok(!strict.signer.info().networks.includes(UNTESTED_NETWORK), 'it offers no untested network');
    assert.ok(allowing.signer.info().networks.includes(UNTESTED_NETWORK));
    // Base is proven: offered without the setting, and a payment there meets the other checks, here the rule's own.
    assert.equal(networkWithId(REAL_NETWORK)!.support, 'proven');
    assert.deepEqual(strict.signer.info().networks, [REAL_NETWORK], 'it offers the proven network and no other');
    refused(await ask(strict, authorization(strict, { value: '1000001' }), rule(strict, { maxPerPayment: '1000000', maxTotal: '100000000' }), REAL_NETWORK), /per-payment limit/);
    // Allowed, the untested network meets the same checks. Still nothing is signed by a test.
    refused(await ask(allowing, authorization(allowing, { value: '1000001' }), rule(allowing, { maxPerPayment: '1000000', maxTotal: '100000000' }), UNTESTED_NETWORK), /per-payment limit/);
    assert.equal(strict.signatures(), 0);
    assert.equal(allowing.signatures(), 0);
  } finally {
    strict.close();
    allowing.close();
  }
});

test('a keystore signs on networks of its own kind only', async () => {
  const test_ = await world();
  const real = await world({ realFunds: true });
  try {
    refused(await ask(test_, authorization(test_), rule(test_), REAL_NETWORK), /real funds/);
    refused(await ask(real, authorization(real), rule(real), TEST_NETWORK), /test network/);
    refused(await ask(test_, authorization(test_), rule(test_), 'eip155:1337'), /not one this signer signs on/);
    assert.equal(test_.signatures(), 0);
  } finally {
    test_.close();
    real.close();
  }
});

test('it signs for its own wallet only, once for each nonce, and for a short time only', async () => {
  const w = await world();
  try {
    const signed = rule(w, { maxTotal: '1000000' });
    refused(await ask(w, authorization(w, { from: stranger }), signed), /another wallet/);

    const auth = authorization(w);
    assert.equal((await ask(w, auth, signed)).status, 200);
    refused(await ask(w, auth, signed), /nonce has been signed before/);
    refused(await ask(w, { ...auth, value: '1' }, signed), /nonce has been signed before/);

    refused(await ask(w, authorization(w, { validBefore: String(seconds() + MAX_AUTHORIZATION_SECONDS + 30) }), signed), /valid for longer/);
    refused(await ask(w, authorization(w, { validBefore: String(seconds() - 1) }), signed), /already expired/);
    assert.equal((await ask(w, authorization(w, { validBefore: String(seconds() + MAX_AUTHORIZATION_SECONDS - 30) }), signed)).status, 200);
    assert.equal(w.signatures(), 2);
  } finally {
    w.close();
  }
});

test('an older version of a rule is refused once a newer one has been signed under', async () => {
  const w = await world();
  try {
    assert.equal((await ask(w, authorization(w), rule(w, { version: 2 }))).status, 200);
    refused(await ask(w, authorization(w), rule(w, { version: 1 })), /older than version 2/);
    assert.equal((await ask(w, authorization(w), rule(w, { version: 2 }))).status, 200);
  } finally {
    w.close();
  }
});

test('a rule for another asset than the network pays in is refused', async () => {
  const w = await world();
  try {
    refused(await ask(w, authorization(w), rule(w, { asset: 'DAI' })), /asset/);
  } finally {
    w.close();
  }
});

test('the count is on disk before the key is used', async () => {
  let w!: World;
  let checked = false;
  const account = privateKeyToAccount(generatePrivateKey());
  w = await world({
    parts: {
      address: account.address,
      signTypedData: (args) => {
        // The moment the key is about to be used: the line must already be in the file.
        const onDisk = readFileSync(w.journalPath, 'utf8');
        assert.ok(onDisk.includes(args.message.nonce), 'the key was used before the count was written');
        assert.ok(onDisk.endsWith('\n'));
        checked = true;
        return account.signTypedData(args);
      },
    },
  });
  try {
    const auth = { ...authorization(w), from: account.address };
    assert.equal((await ask(w, auth, rule(w))).status, 200);
    assert.ok(checked);
  } finally {
    w.close();
  }
});

test('a count that cannot be written means no signature', async () => {
  const w = await world();
  try {
    w.journal.close(); // the file is gone from under the signer
    const answer = await ask(w, authorization(w), rule(w));
    refused(answer, /count/);
    assert.equal(w.signatures(), 0);
  } finally {
    w.close();
  }
});

test('requests that are not signing requests are refused, and none is signed', async () => {
  const w = await world();
  try {
    const good = { network: TEST_NETWORK, authorization: authorization(w), rule: rule(w) };
    const bad: unknown[] = [
      {},
      [],
      'sign this',
      { ...good, authorization: { ...good.authorization, nonce: '0x1234' } },
      { ...good, authorization: { ...good.authorization, value: '1e4' } },
      { ...good, authorization: { ...good.authorization, value: '-1' } },
      { ...good, authorization: { ...good.authorization, value: 10000 } },
      { ...good, authorization: { ...good.authorization, to: 'the seller' } },
      { ...good, authorization: { ...good.authorization, validBefore: 'tomorrow' } },
      { ...good, rule: { policy: good.rule.policy } },
      { ...good, rule: 'trust me' },
      { ...good, network: 84532 },
      // What a general signing service would take: a domain and a type of the caller's choosing.
      { ...good, domain: { name: 'Permit2', chainId: 1 }, primaryType: 'Permit' },
    ];
    for (const body of bad.slice(0, -1)) {
      const answer = await post(w.url, body);
      assert.equal(answer.status, 400, JSON.stringify(body));
      assert.equal(answer.body.signature, undefined);
    }
    // Extra fields change nothing: what is signed is built by the signer from the six values.
    const withExtras = await post(w.url, bad.at(-1));
    assert.equal(withExtras.status, 200);
    assert.ok(await signedBy(w, good.authorization, withExtras.body.signature!));

    const notJson = await post(w.url, '{"network":');
    assert.equal(notJson.status, 400);
    const huge = await post(w.url, { ...good, padding: 'x'.repeat(200_000) });
    assert.equal(huge.status, 413);
    assert.equal(w.signatures(), 1);
  } finally {
    w.close();
  }
});

/** A request with headers `fetch` will not send. */
function raw(url: string, method: string, path: string, headers: Record<string, string>, body = ''): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = httpRequest({ host: target.hostname, port: target.port, method, path, headers, setHost: false }, (res) => {
      let text = '';
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('the listener is for local programs: a web page cannot use it', async () => {
  const w = await world();
  try {
    const body = JSON.stringify({ network: TEST_NETWORK, authorization: authorization(w), rule: rule(w) });
    const host = new URL(w.url).host;
    assert.match(host, /^127\.0\.0\.1:\d+$/);
    const json = { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) };

    // A page on another site.
    assert.equal((await raw(w.url, 'POST', '/v1/sign', { ...json, host, origin: 'https://example.com' }, body)).status, 403);
    // A page that reached this address under a name of its own (DNS rebinding).
    assert.equal((await raw(w.url, 'POST', '/v1/sign', { ...json, host: `attacker.example:${new URL(w.url).port}` }, body)).status, 403);
    assert.equal((await raw(w.url, 'POST', '/v1/sign', { ...json, host: `localhost:${new URL(w.url).port}` }, body)).status, 403);
    // A form or a simple cross-site request cannot send JSON.
    assert.equal((await raw(w.url, 'POST', '/v1/sign', { host, 'content-type': 'text/plain', 'content-length': json['content-length'] }, body)).status, 415);
    assert.equal((await raw(w.url, 'OPTIONS', '/v1/sign', { host, origin: 'https://example.com', 'access-control-request-method': 'POST' })).status, 403);
    // Nothing else is served.
    assert.equal((await raw(w.url, 'GET', '/', { host })).status, 404);
    assert.equal((await raw(w.url, 'GET', '/v1/sign', { host })).status, 405);
    assert.equal(w.signatures(), 0);

    const info = await raw(w.url, 'GET', '/v1/info', { host });
    assert.equal(info.status, 200);
    const told = JSON.parse(info.text) as { address: string; networks: string[]; ruleKey: string; realFunds: boolean };
    assert.equal(told.address, w.address);
    assert.equal(told.realFunds, false);
    assert.ok(told.networks.includes(TEST_NETWORK) && !told.networks.includes(REAL_NETWORK));
    assert.match(told.ruleKey, /^[0-9a-f]{64}$/);
  } finally {
    w.close();
  }
});

test('the key never appears in logs, answers, errors or the journal', async () => {
  const leaky = privateKeyToAccount(generatePrivateKey());
  let leak = '';
  const w = await world();
  // A second signer whose wallet fails with the key in the error text, as a careless library might.
  const breaking = await world({
    parts: {
      address: leaky.address,
      signTypedData: () => Promise.reject(new Error(`cannot sign with ${leak}`)),
    },
  });
  leak = breaking.walletKey;
  const seen: string[] = [];
  try {
    const signed = rule(w);
    const answers = [
      await ask(w, authorization(w), signed),
      await ask(w, authorization(w, { to: stranger }), signed),
      await ask(w, authorization(w, { value: '99999999' }), signed),
      await ask(w, authorization(w), rule(w, {}, generateKeyPairSync('ed25519').privateKey)),
      await ask(w, authorization(w), signed, REAL_NETWORK),
      await post(w.url, 'not json'),
      await post(w.url, { network: TEST_NETWORK }),
    ];
    for (const answer of answers) seen.push(answer.text);

    const broken = await ask(breaking, { ...authorization(breaking), from: leaky.address }, rule(breaking));
    assert.equal(broken.status, 500, broken.text);
    assert.equal(broken.body.signature, undefined);
    seen.push(broken.text, ...breaking.logs, readFileSync(breaking.journalPath, 'utf8'));

    seen.push(...w.logs, readFileSync(w.journalPath, 'utf8'), (await (await fetch(`${w.url}/v1/info`)).text()));
    const everything = seen.join('\n').toLowerCase();
    for (const world_ of [w, breaking]) {
      const raw = world_.walletKey.slice(2).toLowerCase();
      assert.ok(!everything.includes(raw), 'the wallet key is in an output');
      assert.ok(!everything.includes(Buffer.from(raw, 'hex').toString('base64').toLowerCase()), 'the wallet key is in an output, in base64');
      assert.ok(!everything.includes(world_.journalKey.toString('hex')), 'the journal key is in an output');
      assert.ok(!everything.includes(world_.journalKey.toString('base64').toLowerCase()), 'the journal key is in an output');
    }
    assert.ok(w.logs.some((line) => /signed/.test(line)) && w.logs.some((line) => /refused/.test(line)), 'the log does not say what was decided');
    // A signature is as good as money until it expires: it is returned to the caller and written nowhere.
    const signature = answers[0]!.body.signature!.toLowerCase();
    assert.ok(![...w.logs, readFileSync(w.journalPath, 'utf8')].join('\n').toLowerCase().includes(signature.slice(2)), 'a signature was logged');
  } finally {
    w.close();
    breaking.close();
  }
});

test('the client: a refusal, a signer that is not there, and one that is slow all mean nothing was signed for the adapter to send', async () => {
  const w = await world();
  try {
    const signed = rule(w);
    const message = (to: Hex = recipient) => ({
      domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC as Hex },
      types: AUTHORIZATION_TYPES,
      primaryType: 'TransferWithAuthorization' as const,
      message: { from: w.address, to, value: 10000n, validAfter: BigInt(seconds() - 600), validBefore: BigInt(seconds() + 60), nonce: nonce() },
    });

    const client = remoteSigner({ url: w.url, network: TEST_NETWORK, rule: signed });
    assert.throws(() => client.address, /not been reached/);
    const info = await client.info();
    assert.equal(info.address, w.address);
    assert.equal(client.address, w.address);

    const args = message();
    const signature = await client.signTypedData(args);
    assert.ok(await signedBy(w, { ...args.message, value: '10000', validAfter: String(args.message.validAfter), validBefore: String(args.message.validBefore) }, signature));

    await assert.rejects(client.signTypedData(message(stranger)), /signer refused.*not on the allowed list/);

    // Only this machine, by its address.
    assert.throws(() => remoteSigner({ url: 'http://signer.example.com:4025', network: TEST_NETWORK, rule: signed }), /127\.0\.0\.1/);
    assert.throws(() => remoteSigner({ url: 'http://localhost:4025', network: TEST_NETWORK, rule: signed }), /127\.0\.0\.1/);
    assert.throws(() => remoteSigner({ url: 'https://127.0.0.1:4025', network: TEST_NETWORK, rule: signed }), /127\.0\.0\.1/);

    w.close();
    await assert.rejects(client.signTypedData(message()), /signer.*(not answer|unreachable)/);
    await assert.rejects(client.info(), /signer.*(not answer|unreachable)/);
  } finally {
    w.close();
  }
});

test('the client: a signature from another wallet than the one it was told about is not passed on', async () => {
  const w = await world();
  try {
    const elsewhere = privateKeyToAccount(generatePrivateKey()).address;
    // A signer that answers for one wallet and then signs as another, as after a restart with another keystore.
    const client = remoteSigner({
      url: w.url,
      network: TEST_NETWORK,
      rule: rule(w),
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        if (!String(input).endsWith('/v1/sign')) return response;
        const body = (await response.json()) as { signature: Hex };
        return new Response(JSON.stringify({ signature: body.signature, address: elsewhere }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    await client.info();
    const args = {
      domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC as Hex },
      types: AUTHORIZATION_TYPES,
      primaryType: 'TransferWithAuthorization' as const,
      message: { from: w.address, to: recipient, value: 10000n, validAfter: 0n, validBefore: BigInt(seconds() + 60), nonce: nonce() },
    };
    await assert.rejects(client.signTypedData(args), /another wallet/);
  } finally {
    w.close();
  }
});
