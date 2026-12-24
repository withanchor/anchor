/**
 * The signer's second request: one Tempo transaction, for an MPP charge.
 *
 * A transaction can do far more than a transfer, so what is tested here is
 * mostly what cannot be asked for. The signer is sent eight values and a
 * signed rule. It builds the bytes itself, and the only bytes it can build
 * are one transfer of the listed token.
 *
 * Real when these run: the listener, the checks, the journal on disk, and a
 * signature made with a throwaway key. Nothing touches a network, and the one
 * network there is has no real funds.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomInt, randomUUID, type KeyObject } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { signApproval, signPolicy, type Approval, type Policy, type SignedApproval, type SignedPolicy } from '@withanchor/core';
import { MAX_NONCE, mppNetworkWithId, readSignedTransfer, signedTransaction, signingHash, type TempoTransfer } from '@withanchor/mpp';
import {
  createKeystore,
  decideTempo,
  Journal,
  listen,
  MAX_TEMPO_SECONDS,
  openKeystore,
  parseTempoRequest,
  remoteTempoSigner,
  Signer,
  SignerRefused,
  SignerUnreachable,
  type SignerParts,
} from '../src/index.ts';

type Hex = `0x${string}`;

const MODERATO = mppNetworkWithId('tempo:42431')!;
const TEMPO = MODERATO.id;
const BASE_SEPOLIA = 'eip155:84532';

// Every address here is made up when the tests run. None is anybody's wallet.
const recipient = privateKeyToAccount(generatePrivateKey()).address;
const stranger = privateKeyToAccount(generatePrivateKey()).address;

const seconds = () => Math.floor(Date.now() / 1000);
const aNonce = () => String(randomInt(1, 2 ** 48) * 16 + randomInt(0, 16));
const memo = (): Hex => `0x${randomBytes(32).toString('hex')}`;

interface World {
  dir: string;
  walletKey: Hex;
  address: Hex;
  developer: { publicKey: KeyObject; privateKey: KeyObject };
  journalPath: string;
  journal: Journal;
  signer: Signer;
  logs: string[];
  /** How often the wallet key was used, and for what. */
  signed: TempoTransfer[];
  url: string;
  close: () => void;
}

/** A signer with a throwaway wallet and a throwaway rule key, listening on a free port. */
async function world(options: { realFunds?: boolean; now?: () => Date; parts?: Partial<SignerParts> } = {}): Promise<World> {
  const dir = mkdtempSync(join(tmpdir(), 'signer-tempo-'));
  const walletKey = generatePrivateKey();
  const account = privateKeyToAccount(walletKey);
  const developer = generateKeyPairSync('ed25519');
  const journalPath = join(dir, 'signatures.journal.jsonl');
  const journal = Journal.create(journalPath, { key: randomBytes(32), keystoreId: 'keystore-under-test' });
  const logs: string[] = [];
  const signed: TempoTransfer[] = [];
  const signer = new Signer({
    address: account.address,
    signTypedData: () => assert.fail('an x402 authorisation was asked for'),
    signTempoTransfer: options.realFunds
      ? () => assert.fail('a test asked for a signature with a keystore for real funds')
      : (transfer) => {
          signed.push(transfer);
          return account.sign({ hash: signingHash(transfer) });
        },
    pinned: developer.publicKey,
    realFunds: options.realFunds ?? false,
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
    journalPath,
    journal,
    signer,
    logs,
    signed,
    url: listening.url,
    close: () => {
      listening.close();
      journal.close();
    },
  };
}

const policy = (over: Partial<Policy> = {}): Policy => ({
  id: 'pol_tempo',
  version: 1,
  agentId: 'agent_1',
  asset: 'OUSD',
  maxPerPayment: '10000', // 0.01
  maxTotal: '30000', // 0.03
  allowedDestinations: [recipient],
  notBefore: new Date(Date.now() - 60_000).toISOString(),
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  ...over,
});

const rule = (w: World, over: Partial<Policy> = {}, key: KeyObject = w.developer.privateKey): SignedPolicy => signPolicy(policy(over), key);

type Asked = Record<string, string>;
const transfer = (w: World, over: Asked = {}): Asked => ({
  from: w.address,
  to: recipient,
  value: '10000',
  memo: memo(),
  nonce: aNonce(),
  validAfter: String(seconds() - 600),
  validBefore: String(seconds() + 60),
  ...over,
});

type Answer = { status: number; body: { signature?: Hex; address?: Hex; refused?: string }; text: string };

async function post(url: string, body: unknown, path = '/v1/sign/tempo', headers: Record<string, string> = { 'content-type': 'application/json' }): Promise<Answer> {
  const response = await fetch(`${url}${path}`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {}, text };
}

const ask = (w: World, asked: Asked, signed: SignedPolicy, more: Record<string, unknown> = {}) => post(w.url, { network: TEMPO, transfer: asked, rule: signed, ...more });

/** The transaction these values make, and no other. */
const built = (asked: Asked): TempoTransfer => ({
  network: MODERATO,
  form: 'sponsored',
  to: asked.to as Hex,
  value: BigInt(asked.value!),
  memo: asked.memo as Hex,
  nonce: BigInt(asked.nonce!),
  validBefore: Number(asked.validBefore),
  validAfter: Number(asked.validAfter),
});

/** Who signed the transaction built from exactly these values with this signature. */
const signerOf = async (asked: Asked, signature: Hex) => (await readSignedTransfer(MODERATO, signedTransaction(built(asked), signature))).from;

function refused(answer: Answer, why: RegExp): void {
  assert.equal(answer.status, 403, answer.text);
  assert.equal(answer.body.signature, undefined, 'a signature was given');
  assert.match(answer.body.refused ?? '', why);
}

const padded = (nonce: string) => `0x${BigInt(nonce).toString(16).padStart(64, '0')}`;

test('a payment the rule allows is signed, as one transfer of the listed token, and counted', async () => {
  const w = await world();
  try {
    const asked = transfer(w);
    const answer = await ask(w, asked, rule(w));
    assert.equal(answer.status, 200, answer.text);
    assert.equal(answer.body.address, w.address);
    assert.match(answer.body.signature ?? '', /^0x[0-9a-f]{128}(1b|1c)$/);
    // The signature is over the transaction the signer built from the values, in the sponsored form: the wallet cannot be charged a fee.
    assert.equal(await signerOf(asked, answer.body.signature!), w.address.toLowerCase());
    assert.equal(w.signed.length, 1);
    assert.deepEqual(w.signed[0], { ...built(asked), to: recipient });

    assert.equal(w.journal.entries.length, 1);
    const [entry] = w.journal.entries;
    assert.equal(entry.network, 'tempo:42431');
    assert.equal(entry.realFunds, false);
    assert.equal(entry.asset, 'OUSD');
    assert.equal(entry.payer, w.address);
    assert.equal(entry.to, recipient);
    assert.equal(entry.value, '10000');
    assert.equal(entry.validBefore, Number(asked.validBefore));
    assert.equal(entry.nonce, padded(asked.nonce!));
    assert.equal(entry.policyId, 'pol_tempo');
    assert.match(w.logs.at(-1)!, /^signed: 0\.01 OUSD to 0x[0-9a-fA-F]{40} on tempo-moderato under pol_tempo v1/);
  } finally {
    w.close();
  }
});

test('nothing a caller adds reaches what is signed: no calls, no gas, no fee token, no other form', async () => {
  const w = await world();
  try {
    const asked = transfer(w);
    const extra = {
      calls: [{ to: stranger, data: '0xdeadbeef' }],
      data: '0xdeadbeef',
      gas: '30000000',
      gasLimit: '30000000',
      maxFeePerGas: '1',
      feeToken: stranger,
      feePayer: false,
      form: 'self-paid',
      accessList: [{ address: stranger, storageKeys: [] }],
      keyAuthorization: { keyId: stranger },
      nonceKey: '0',
      chainId: 4217,
      token: stranger,
    };
    const answer = await post(w.url, { network: TEMPO, transfer: { ...asked, ...extra }, rule: rule(w), ...extra });
    assert.equal(answer.status, 200, answer.text);
    // Exactly the transaction of the eight values, and so not one with anything above in it.
    assert.equal(await signerOf(asked, answer.body.signature!), w.address.toLowerCase());
    assert.deepEqual(Object.keys(w.signed[0]).sort(), ['form', 'memo', 'network', 'nonce', 'to', 'validAfter', 'validBefore', 'value']);
    assert.equal(w.signed[0].network, MODERATO);
    assert.equal(w.signed[0].form, 'sponsored');
  } finally {
    w.close();
  }
});

test('wrong recipient, an amount above the rule, and a total that would be passed: refused, nothing signed, nothing counted', async () => {
  const w = await world();
  try {
    refused(await ask(w, transfer(w, { to: stranger }), rule(w)), /destination|recipient|not allowed/i);
    refused(await ask(w, transfer(w, { value: '10001' }), rule(w)), /per payment|maxPerPayment|above|more than/i);
    assert.equal(w.signed.length, 0);
    assert.equal(w.journal.entries.length, 0);

    for (let i = 0; i < 3; i++) assert.equal((await ask(w, transfer(w), rule(w))).status, 200);
    // 0.03 signed for under a total of 0.03: the fourth is refused whatever its nonce.
    refused(await ask(w, transfer(w, { value: '1' }), rule(w)), /total/i);
    assert.equal(w.signed.length, 3);
    assert.equal(w.journal.entries.length, 3);
  } finally {
    w.close();
  }
});

test('every signature is a line in the journal on disk', async () => {
  const w = await world();
  try {
    for (let i = 0; i < 3; i++) assert.equal((await ask(w, transfer(w), rule(w))).status, 200);
    const before = readFileSync(w.journalPath, 'utf8');
    assert.equal(before.trim().split('\n').length, 4, 'a first line, and one for each signature');
  } finally {
    w.close();
  }
});

test('it signs for its own wallet only, once for each nonce, and only for a time the chain would take', async () => {
  const now = seconds();
  const w = await world({ now: () => new Date(now * 1000) });
  try {
    refused(await ask(w, transfer(w, { from: stranger }), rule(w)), /another wallet/);
    refused(await ask(w, transfer(w, { validBefore: String(now) }), rule(w)), /expired/);
    refused(await ask(w, transfer(w, { validBefore: String(now - 5) }), rule(w)), /expired/);
    assert.equal(MAX_TEMPO_SECONDS, 300);
    refused(await ask(w, transfer(w, { validBefore: String(now + 301) }), rule(w)), /longer than 300 seconds/);
    refused(await ask(w, transfer(w, { validAfter: String(now + 60), validBefore: String(now + 60) }), rule(w)), /before it stops/);
    refused(await ask(w, transfer(w, { validAfter: String(now + 61), validBefore: String(now + 60) }), rule(w)), /before it stops/);
    refused(await ask(w, transfer(w, { value: '0' }), rule(w)), /nothing/);
    assert.equal(w.signed.length, 0);

    const asked = transfer(w, { validBefore: String(now + 300) });
    assert.equal((await ask(w, asked, rule(w))).status, 200);
    // The same nonce again: the same request, and one with another recipient amount and memo.
    refused(await ask(w, asked, rule(w)), /nonce has been signed before/);
    refused(await ask(w, transfer(w, { nonce: asked.nonce!, value: '1' }), rule(w)), /nonce has been signed before/);
    assert.equal(w.signed.length, 1);
    assert.equal(w.journal.entries.length, 1);
  } finally {
    w.close();
  }
});

test('a nonce a seller could not hold exactly is not signed', async () => {
  const w = await world();
  try {
    for (const nonce of [(MAX_NONCE + 1n).toString(), (2n ** 64n - 1n).toString(), '14714039758798348000']) {
      const answer = await ask(w, transfer(w, { nonce }), rule(w));
      assert.equal(answer.status, 400, answer.text);
      assert.match(answer.body.refused ?? '', /nonce/);
    }
    assert.equal((await ask(w, transfer(w, { nonce: MAX_NONCE.toString() }), rule(w))).status, 200);
    assert.equal((await ask(w, transfer(w, { nonce: '0' }), rule(w))).status, 200);
    assert.equal(w.signed.length, 2);
  } finally {
    w.close();
  }
});

test('the network: only one on the MPP list, of this keystore\'s kind, and each request only at its own address', async () => {
  const w = await world();
  const real = await world({ realFunds: true });
  try {
    const signed = rule(w);
    // Tempo's main network is not on the list.
    refused(await post(w.url, { network: 'tempo:4217', transfer: transfer(w), rule: signed }), /not one this signer signs/);
    // An x402 network is not paid with a Tempo transaction, and the other way round.
    refused(await post(w.url, { network: BASE_SEPOLIA, transfer: transfer(w), rule: signed }), /not one this signer signs/);
    refused(await post(w.url, { network: 'eip155:42431', transfer: transfer(w), rule: signed }), /not one this signer signs/);
    const x402 = await post(w.url, { network: TEMPO, authorization: { from: w.address, to: recipient, value: '10000', validAfter: '0', validBefore: String(seconds() + 60), nonce: `0x${'11'.repeat(32)}` }, rule: signed }, '/v1/sign');
    refused(x402, /not one this signer signs/);
    // A Tempo request sent to the x402 address is not a request there at all.
    assert.equal((await post(w.url, { network: TEMPO, transfer: transfer(w), rule: signed }, '/v1/sign')).status, 400);
    assert.equal((await post(w.url, { network: BASE_SEPOLIA, authorization: { from: w.address }, rule: signed })).status, 400);
    // A keystore for real funds signs nothing on a test network.
    refused(await ask(real, transfer(real), rule(real)), /test network, and this keystore is for real funds/);
    assert.equal(w.signed.length, 0);
    assert.equal(w.journal.entries.length + real.journal.entries.length, 0);
  } finally {
    w.close();
    real.close();
  }
});

test('what the signer says it is: the MPP networks of its kind, beside the x402 ones', async () => {
  const w = await world();
  const real = await world({ realFunds: true });
  try {
    const info = (await (await fetch(`${w.url}/v1/info`)).json()) as { networks: string[] };
    assert.ok(info.networks.includes('tempo:42431'));
    assert.ok(info.networks.includes(BASE_SEPOLIA));
    const realInfo = (await (await fetch(`${real.url}/v1/info`)).json()) as { networks: string[] };
    assert.ok(!realInfo.networks.some((id) => id.startsWith('tempo:')), 'no Tempo network has real funds');
  } finally {
    w.close();
    real.close();
  }
});

test('the rule: signed by the pinned key, in its time, and for the asset the network pays in', async () => {
  const w = await world();
  try {
    const other = generateKeyPairSync('ed25519');
    refused(await ask(w, transfer(w), rule(w, {}, other.privateKey)), /signature|signed/i);
    const edited = rule(w);
    edited.policy.maxPerPayment = '1000000';
    refused(await ask(w, transfer(w), edited), /signature|signed/i);
    refused(await ask(w, transfer(w), rule(w, { expiresAt: new Date(Date.now() - 1000).toISOString() })), /expired/i);
    refused(await ask(w, transfer(w), rule(w, { notBefore: new Date(Date.now() + 60_000).toISOString() })), /not valid yet|not yet/i);
    // A rule for USDC says nothing about OUSD, however alike the two are.
    refused(await ask(w, transfer(w), rule(w, { asset: 'USDC' })), /rule is for the asset USDC, and tempo-moderato pays in OUSD/);
    assert.equal(w.signed.length, 0);
    assert.equal(w.journal.entries.length, 0);
  } finally {
    w.close();
  }
});

test('an older version of a rule is refused once a newer one has been signed under', async () => {
  const w = await world();
  try {
    assert.equal((await ask(w, transfer(w), rule(w, { version: 2 }))).status, 200);
    refused(await ask(w, transfer(w), rule(w, { version: 1 })), /version|older|newer/i);
  } finally {
    w.close();
  }
});

test('a rule that asks for a person\'s approval: no signature without one for exactly this payment, and one signature on each', async () => {
  const w = await world();
  try {
    const signed = rule(w, { approveAbove: '5000', maxPerPayment: '20000', maxTotal: '100000' });
    const asked = transfer(w, { value: '9000' });
    refused(await ask(w, asked, signed), /approval/i);

    const approval = (over: Partial<Approval> = {}): SignedApproval =>
      signApproval(
        {
          id: randomUUID(),
          policyId: 'pol_tempo',
          policyVersion: 1,
          network: TEMPO,
          resource: 'https://seller.example/report',
          destination: recipient,
          amount: '9000',
          asset: 'OUSD',
          approvedAt: new Date(Date.now() - 1000).toISOString(),
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          ...over,
        },
        w.developer.privateKey,
      );
    refused(await ask(w, asked, signed, { approval: approval({ network: BASE_SEPOLIA }) }), /approval/i);
    refused(await ask(w, asked, signed, { approval: approval({ amount: '8999' }) }), /approval/i);
    assert.equal(w.signed.length, 0);

    const good = approval();
    assert.equal((await ask(w, asked, signed, { approval: good })).status, 200);
    assert.equal(w.journal.entries.at(-1)!.approvalId, good.approval.id);
    // The same approval again, for another transaction of the same amount.
    refused(await ask(w, transfer(w, { value: '9000' }), signed, { approval: good }), /approval/i);
    assert.equal(w.signed.length, 1);
  } finally {
    w.close();
  }
});

test('the count is on disk before the key is used, and a count that cannot be written means no signature', async () => {
  let onDisk = '';
  let journalPath = '';
  const account = privateKeyToAccount(generatePrivateKey());
  const w = await world({
    parts: {
      address: account.address,
      signTempoTransfer: (given) => {
        onDisk = readFileSync(journalPath, 'utf8');
        return account.sign({ hash: signingHash(given) });
      },
    },
  });
  journalPath = w.journalPath;
  try {
    const asked = transfer(w, { from: account.address });
    assert.equal((await ask(w, asked, rule(w))).status, 200);
    assert.ok(onDisk.includes(padded(asked.nonce!)), 'the line was not there when the key was used');
    assert.ok(onDisk.endsWith('\n'));

    w.journal.close();
    refused(await ask(w, transfer(w, { from: account.address }), rule(w)), /nothing is signed without the count/);
  } finally {
    w.close();
  }
});

test('a signer that is paused signs no transaction, and one that was given no way to sign one says so', async () => {
  const w = await world();
  const without = await world({ parts: { signTempoTransfer: undefined } });
  try {
    w.signer.pause();
    refused(await ask(w, transfer(w), rule(w)), /paused/);
    assert.equal(w.signed.length, 0);
    assert.equal(w.journal.entries.length, 0);

    refused(await ask(without, transfer(without), rule(without)), /cannot sign a Tempo transaction/);
    assert.equal(without.journal.entries.length, 0, 'nothing is counted for a signature that cannot be made');
  } finally {
    w.close();
    without.close();
  }
});

test('a signature that could not be made is still counted, and says nothing of why', async () => {
  const w = await world({ parts: { signTempoTransfer: () => Promise.reject(new Error('secret detail 0xabc')) } });
  try {
    const answer = await ask(w, transfer(w), rule(w));
    assert.equal(answer.status, 500);
    assert.doesNotMatch(answer.text, /secret detail/);
    assert.equal(w.journal.entries.length, 1);
    assert.ok(!w.logs.some((line) => line.includes('secret detail')));
  } finally {
    w.close();
  }
});

test('requests that are not signing requests are refused, and none is signed', async () => {
  const w = await world();
  try {
    const signed = rule(w);
    const good = transfer(w);
    const malformed = async (body: unknown, why: RegExp) => {
      const answer = await post(w.url, body);
      assert.equal(answer.status, 400, `${JSON.stringify(body).slice(0, 120)}: ${answer.text}`);
      assert.match(answer.body.refused ?? '', why);
    };
    await malformed([], /not an object/);
    await malformed({ transfer: good, rule: signed }, /network/);
    await malformed({ network: TEMPO, rule: signed }, /transfer is missing/);
    await malformed({ network: TEMPO, transfer: 'all of it', rule: signed }, /transfer is missing/);
    await malformed({ network: TEMPO, transfer: { ...good, from: 'me' }, rule: signed }, /transfer\.from/);
    await malformed({ network: TEMPO, transfer: { ...good, to: '0x1234' }, rule: signed }, /transfer\.to/);
    await malformed({ network: TEMPO, transfer: { ...good, value: 10000 }, rule: signed }, /transfer\.value/);
    await malformed({ network: TEMPO, transfer: { ...good, value: '0x2710' }, rule: signed }, /transfer\.value/);
    await malformed({ network: TEMPO, transfer: { ...good, value: '1e4' }, rule: signed }, /transfer\.value/);
    await malformed({ network: TEMPO, transfer: { ...good, value: '-1' }, rule: signed }, /transfer\.value/);
    await malformed({ network: TEMPO, transfer: { ...good, value: '010' }, rule: signed }, /transfer\.value/);
    await malformed({ network: TEMPO, transfer: { ...good, memo: '0x1234' }, rule: signed }, /transfer\.memo/);
    await malformed({ network: TEMPO, transfer: { ...good, memo: undefined }, rule: signed }, /transfer\.memo/);
    await malformed({ network: TEMPO, transfer: { ...good, nonce: `0x${'11'.repeat(32)}` }, rule: signed }, /transfer\.nonce/);
    await malformed({ network: TEMPO, transfer: { ...good, nonce: 5 }, rule: signed }, /transfer\.nonce/);
    await malformed({ network: TEMPO, transfer: { ...good, validBefore: 'soon' }, rule: signed }, /transfer\.validBefore/);
    await malformed({ network: TEMPO, transfer: { ...good, validBefore: '9'.repeat(20) }, rule: signed }, /transfer\.validBefore/);
    await malformed({ network: TEMPO, transfer: { ...good, validAfter: '0' }, rule: signed }, /transfer\.validAfter/);
    await malformed({ network: TEMPO, transfer: good }, /rule/);
    await malformed({ network: TEMPO, transfer: good, rule: { policy: { ...signed.policy, maxTotal: 30000 }, signature: signed.signature } }, /rule/);
    await malformed({ network: TEMPO, transfer: good, rule: signed, approval: 'yes' }, /approval/);
    assert.equal((await post(w.url, '{"network":', '/v1/sign/tempo')).status, 400);
    assert.equal((await post(w.url, { network: TEMPO, transfer: good, rule: signed }, '/v1/sign/tempo', { 'content-type': 'text/plain' })).status, 415);
    assert.equal((await fetch(`${w.url}/v1/sign/tempo`)).status, 405);
    assert.equal((await post(w.url, {}, '/v1/sign/tempo/')).status, 404);
    assert.equal((await post(w.url, {}, '/v1/sign/other')).status, 404);
    assert.equal(w.signed.length, 0);
    assert.equal(w.journal.entries.length, 0);
    // What parses is the eight values and nothing more.
    const parsed = parseTempoRequest({ network: TEMPO, transfer: { ...good, gas: '1' }, rule: signed, calls: [] });
    assert.ok(!('problem' in parsed));
    assert.deepEqual(Object.keys((parsed as { transfer: object }).transfer).sort(), ['from', 'memo', 'nonce', 'to', 'validAfter', 'validBefore', 'value']);
  } finally {
    w.close();
  }
});

test('the decision alone, which signs nothing, is a function of what it is given', async () => {
  const w = await world();
  try {
    const request = parseTempoRequest({ network: TEMPO, transfer: transfer(w), rule: rule(w) });
    assert.ok(!('problem' in request));
    const context = { address: w.address, pinned: w.developer.publicKey, realFunds: false, now: new Date(), entries: [] };
    const decision = decideTempo(request, context);
    assert.ok(decision.allowed);
    assert.equal(decision.transfer.network, MODERATO);
    assert.equal(decision.transfer.form, 'sponsored');
    assert.equal(decision.entry.asset, 'OUSD');
    assert.equal(decideTempo(request, { ...context, realFunds: true }).allowed, false);
    assert.equal(decideTempo(request, { ...context, address: stranger }).allowed, false);
    assert.equal(decideTempo(request, { ...context, now: new Date(Date.now() + 3_700_000) }).allowed, false);
    assert.equal(w.signed.length, 0);
  } finally {
    w.close();
  }
});

test('the key never appears in logs, answers, errors or the journal', async () => {
  const w = await world();
  try {
    const answers = [
      await ask(w, transfer(w), rule(w)),
      await ask(w, transfer(w, { to: stranger }), rule(w)),
      await post(w.url, { network: TEMPO, transfer: { from: w.walletKey }, rule: rule(w) }),
      await post(w.url, `{"network":"${w.walletKey}"`),
    ];
    const key = w.walletKey.slice(2).toLowerCase();
    for (const text of [...answers.map((answer) => answer.text), ...w.logs, readFileSync(w.journalPath, 'utf8')]) {
      assert.ok(!text.toLowerCase().includes(key));
    }
  } finally {
    w.close();
  }
});

test('an opened keystore signs a transfer it builds itself, and has no way to sign a hash it is handed', async () => {
  const developer = generateKeyPairSync('ed25519');
  // A made-up passphrase, for a keystore that exists only in this test.
  const made = createKeystore({ rulePublicKey: developer.publicKey }, 'a made-up passphrase for a test');
  const open = openKeystore(made.sealed, 'a made-up passphrase for a test');
  const given: TempoTransfer = { network: MODERATO, form: 'sponsored', to: recipient, value: 1n, memo: memo(), nonce: 5n, validBefore: seconds() + 60, validAfter: seconds() - 600 };
  const signature = await open.signTempoTransfer(given);
  assert.equal((await readSignedTransfer(MODERATO, signedTransaction(given, signature))).from, made.address.toLowerCase());
  // What cannot be built is not signed: the builder refuses it before the key is reached.
  await assert.rejects(async () => open.signTempoTransfer({ ...given, nonce: MAX_NONCE + 1n }), /nonce/);
  await assert.rejects(async () => open.signTempoTransfer({ ...given, network: { ...MODERATO } }), /network/);
  await assert.rejects(async () => open.signTempoTransfer({ hash: `0x${'11'.repeat(32)}` } as unknown as TempoTransfer));
  // Two functions sign, each over something it builds, and nothing else of the keystore can.
  const functions = Object.entries(open).filter(([, value]) => typeof value === 'function').map(([name]) => name).sort();
  assert.deepEqual(functions, ['signTempoTransfer', 'signTypedData']);
  assert.ok(!JSON.stringify(Object.keys(open)).match(/sign(Hash|Message|Raw|Transaction)\b|privateKey|walletKey/));
});

test('the client: what an adapter holds in place of a key, and every way it can fail means nothing was signed to send', async () => {
  const w = await world();
  try {
    const client = remoteTempoSigner({ url: w.url, rule: rule(w) });
    assert.throws(() => client.address, SignerUnreachable, 'the wallet is not assumed before the signer has said it');
    const given = built(transfer(w));
    await assert.rejects(client.signTempoTransfer(given), SignerUnreachable);
    assert.equal(w.signed.length, 0);

    const info = await client.info();
    assert.equal(client.address, w.address);
    assert.ok(info.networks.includes(TEMPO));
    const signature = await client.signTempoTransfer(given);
    assert.equal((await readSignedTransfer(MODERATO, signedTransaction(given, signature))).from, w.address.toLowerCase());

    // A refusal carries the signer's reason.
    await assert.rejects(client.signTempoTransfer({ ...given, nonce: given.nonce + 1n, to: stranger }), (error: Error) => error instanceof SignerRefused && /signer refused/.test(error.message));
    // The self-paid form is not one this signer is asked for yet.
    await assert.rejects(client.signTempoTransfer({ ...given, nonce: given.nonce + 2n, form: 'self-paid' }), (error: Error) => error instanceof SignerRefused && /form/.test(error.message));
    assert.equal(w.signed.length, 1);

    // A signer that is not there, and one that is slow.
    const gone = remoteTempoSigner({ url: 'http://127.0.0.1:9', rule: rule(w), timeoutMs: 500 });
    await assert.rejects(gone.info(), SignerUnreachable);
    assert.throws(() => remoteTempoSigner({ url: 'http://signer.example:4025', rule: rule(w) }), /127\.0\.0\.1/);
  } finally {
    w.close();
  }
});

test('the client: a signature from another wallet than the one it was told about is not passed on', async () => {
  const w = await world();
  const other = await world();
  try {
    let target = w.url;
    const redirecting: typeof fetch = (input, init) => fetch(String(input).replace(w.url, target), init);
    const client = remoteTempoSigner({ url: w.url, rule: rule(w), fetch: redirecting });
    await client.info();
    // The signer is started again with another keystore.
    target = other.url;
    await assert.rejects(client.signTempoTransfer(built(transfer(w))), SignerRefused);
    assert.equal(other.signed.length, 0, 'the other signer refuses a transfer from a wallet that is not its own');

    // And a signer that answers with a signature all the same: the client holds it to the wallet it was told about.
    let answer: unknown = { signature: `0x${'11'.repeat(64)}1b`, address: stranger };
    const lying: typeof fetch = async (input, init) => (String(input).endsWith('/v1/sign/tempo') ? Response.json(answer) : fetch(String(input), init));
    const fooled = remoteTempoSigner({ url: w.url, rule: rule(w), fetch: lying });
    await fooled.info();
    await assert.rejects(fooled.signTempoTransfer(built(transfer(w))), (error: Error) => error instanceof SignerRefused && /another wallet/.test(error.message));
    // And one whose answer is not a signature at all.
    for (answer of [{ signature: '0x1234', address: w.address }, { address: w.address }, { signature: 7, address: w.address }, { signature: `0x${'11'.repeat(65)}` }]) {
      await assert.rejects(fooled.signTempoTransfer(built(transfer(w))), SignerUnreachable, JSON.stringify(answer));
    }
  } finally {
    w.close();
    other.close();
  }
});
