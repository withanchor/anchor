/**
 * The signer under a rule that may pay any seller.
 *
 * The signer is the last line: whatever the payment server or a command
 * lets through, a signature is given here or not at all. Under an open rule
 * (`anySeller: true`) it signs for an address that is on no list, and only
 * under one. Every other limit holds as it did, and each is tried here under
 * an open rule, on both of the signer's requests: a transfer authorisation
 * (x402) and a Tempo transaction (MPP).
 *
 * The signer is asked for a transfer of an amount to an address. It is told
 * nothing that says whether something is bought with it, so it cannot keep a
 * plain transfer to the addresses on an open rule's list: the last test
 * holds that as it is, in so many words. `withanchor send` keeps to the list
 * itself.
 *
 * Real when these run: the listener, the checks, the journal on disk, and
 * signing with a throwaway key. Nothing touches a network, and where a
 * network with real funds is named the wallet fails the test if it is asked
 * to sign.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomInt, randomUUID, type KeyObject } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { verifyTypedData } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { HARD_CAPS, signApproval, signPolicy, type Approval, type Policy, type SignedApproval, type SignedPolicy } from '@withanchor/core';
import { mppNetworkWithId, readSignedTransfer, selfPaidFeeCeiling, signedTransaction, signingHash, type TempoTransfer } from '@withanchor/mpp';
import { AUTHORIZATION_TYPES, networkWithId } from '@withanchor/x402';
import { decide, decideTempo, Journal, listen, MAX_AUTHORIZATION_SECONDS, MAX_TEMPO_SECONDS, parseRequest, parseTempoRequest, Signer, type JournalOptions } from '../src/index.ts';

type Hex = `0x${string}`;

const BASE_SEPOLIA = 'eip155:84532';
const BASE = 'eip155:8453'; // Real funds. Named for refusals, and for the decision alone, which signs nothing.
const MODERATO = mppNetworkWithId('tempo:42431')!;
const TEMPO = MODERATO.id;

// Every address here is made up when the tests run. None is anybody's wallet.
const listed = privateKeyToAccount(generatePrivateKey()).address;
const stranger = privateKeyToAccount(generatePrivateKey()).address;
const another = privateKeyToAccount(generatePrivateKey()).address;

const seconds = () => Math.floor(Date.now() / 1000);
const nonce = (): Hex => `0x${randomBytes(32).toString('hex')}`;

interface World {
  address: Hex;
  developer: { publicKey: KeyObject; privateKey: KeyObject };
  journalPath: string;
  journalOptions: JournalOptions;
  journal: Journal;
  logs: string[];
  /** How often the wallet key was used, for either kind of request. */
  signatures: () => number;
  url: string;
  close: () => void;
}

/** A signer with a throwaway wallet and a throwaway rule key, listening on a free port. It signs both kinds of request. */
async function world(options: { realFunds?: boolean } = {}): Promise<World> {
  const dir = mkdtempSync(join(tmpdir(), 'signer-any-seller-'));
  const account = privateKeyToAccount(generatePrivateKey());
  const developer = generateKeyPairSync('ed25519');
  const journalPath = join(dir, 'signatures.journal.jsonl');
  const journalOptions = { key: randomBytes(32), keystoreId: 'keystore-under-test' };
  const journal = Journal.create(journalPath, journalOptions);
  const logs: string[] = [];
  let signatures = 0;
  const never = () => assert.fail('a test asked for a signature with a keystore for real funds');
  const signer = new Signer({
    address: account.address,
    signTypedData: options.realFunds
      ? never
      : (args) => {
          signatures += 1;
          return account.signTypedData(args);
        },
    signTempoTransfer: options.realFunds
      ? never
      : (transfer: TempoTransfer) => {
          signatures += 1;
          return account.sign({ hash: signingHash(transfer) });
        },
    pinned: developer.publicKey,
    realFunds: options.realFunds ?? false,
    allowUntested: options.realFunds ?? false,
    journal,
    log: (line) => logs.push(line),
  });
  const listening = await listen(signer, { port: 0 });
  return {
    address: account.address,
    developer,
    journalPath,
    journalOptions,
    journal,
    logs,
    signatures: () => signatures,
    url: listening.url,
    close: () => {
      listening.close();
      journal.close();
    },
  };
}

/** A rule that may pay any seller: 0.01 a payment, 0.03 in all, nobody on its list. */
const open = (over: Partial<Policy> = {}): Policy => ({
  id: 'pol_open',
  version: 1,
  agentId: 'agent_1',
  asset: 'USDC',
  maxPerPayment: '10000',
  maxTotal: '30000',
  anySeller: true,
  allowedDestinations: [],
  notBefore: new Date(Date.now() - 60_000).toISOString(),
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  ...over,
});
/** The same limits, a list of one, and no word about any seller. */
const closed = (over: Partial<Policy> = {}): Policy => {
  const { anySeller: _none, ...rest } = open({ id: 'pol_closed', allowedDestinations: [listed] });
  return { ...rest, ...over };
};
const sign = (w: World, policy: Policy, key: KeyObject = w.developer.privateKey): SignedPolicy => signPolicy(policy, key);

type Fields = Record<string, string>;
const authorization = (w: World, over: Fields = {}): Fields => ({
  from: w.address,
  to: stranger,
  value: '10000',
  validAfter: String(seconds() - 600),
  validBefore: String(seconds() + 60),
  nonce: nonce(),
  ...over,
});
const transfer = (w: World, over: Fields = {}): Fields => ({
  from: w.address,
  to: stranger,
  value: '10000',
  memo: nonce(),
  nonce: String(randomInt(1, 2 ** 48) * 16 + randomInt(0, 16)),
  validAfter: String(seconds() - 600),
  validBefore: String(seconds() + 60),
  ...over,
});

type Answer = { status: number; body: { signature?: Hex; address?: Hex; refused?: string }; text: string };
async function post(w: World, path: string, body: unknown): Promise<Answer> {
  const response = await fetch(`${w.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {}, text };
}
/** Ask for a transfer authorisation, as a payment over x402 does. */
const ask = (w: World, auth: Fields, rule: SignedPolicy, more: Record<string, unknown> = {}) => post(w, '/v1/sign', { network: BASE_SEPOLIA, authorization: auth, rule, ...more });
/** Ask for a Tempo transaction, as a payment over MPP does. */
const askTempo = (w: World, asked: Fields, rule: SignedPolicy, more: Record<string, unknown> = {}) => post(w, '/v1/sign/tempo', { network: TEMPO, transfer: asked, rule, ...more });

function refused(answer: Answer, why: RegExp): void {
  assert.equal(answer.status, 403, answer.text);
  assert.equal(answer.body.signature, undefined, 'a signature was given');
  assert.match(answer.body.refused ?? '', why);
}
function signed(answer: Answer): Hex {
  assert.equal(answer.status, 200, answer.text);
  return answer.body.signature!;
}

/** Is this the wallet's signature over exactly this authorisation, in the token's own domain on Base Sepolia? */
function signedBy(w: World, auth: Fields, signature: Hex): Promise<boolean> {
  const network = networkWithId(BASE_SEPOLIA)!;
  return verifyTypedData({
    address: w.address,
    domain: { name: network.token.eip712Name, version: network.token.eip712Version, chainId: network.chainId, verifyingContract: network.token.address },
    types: AUTHORIZATION_TYPES,
    primaryType: 'TransferWithAuthorization',
    message: { from: auth.from as Hex, to: auth.to as Hex, value: BigInt(auth.value!), validAfter: BigInt(auth.validAfter!), validBefore: BigInt(auth.validBefore!), nonce: auth.nonce as Hex },
    signature,
  });
}
/** Who signed the Tempo transaction built from exactly these values with this signature. */
const tempoSignerOf = async (asked: Fields, signature: Hex) =>
  (
    await readSignedTransfer(
      MODERATO,
      signedTransaction({ network: MODERATO, form: 'sponsored', to: asked.to as Hex, value: BigInt(asked.value!), memo: asked.memo as Hex, nonce: BigInt(asked.nonce!), validBefore: Number(asked.validBefore), validAfter: Number(asked.validAfter) }, signature),
    )
  ).from;

// ---------- who is signed for ----------

test('under an open rule the signer signs for an address on no list, for that address and no other, and counts it as any signature', async () => {
  const w = await world();
  try {
    const rule = sign(w, open());
    const first = authorization(w);
    const signature = signed(await ask(w, first, rule));
    assert.ok(await signedBy(w, first, signature), 'not the wallet signature over this authorisation');
    assert.ok(!(await signedBy(w, { ...first, to: another }, signature)), 'the signature stands for another address too');

    const second = authorization(w, { to: another });
    signed(await ask(w, second, rule));
    assert.equal(w.signatures(), 2);
    assert.deepEqual(
      w.journal.entries.map((entry) => [entry.to, entry.value, entry.policyId, entry.policyVersion, entry.nonce]),
      [
        [stranger, '10000', 'pol_open', 1, first.nonce],
        [another, '10000', 'pol_open', 1, second.nonce],
      ],
    );
    // What the person reading the signer's terminal is told: that this rule pays any address.
    const lines = w.logs.filter((line) => line.startsWith('signed:'));
    assert.equal(lines.length, 2);
    for (const line of lines) assert.match(line, /under pol_open v1, a rule that pays any address/);
  } finally {
    w.close();
  }
});

test('and only then: without the word, or with it false, an address off the list gets no signature', async () => {
  const w = await world();
  try {
    for (const rule of [closed(), closed({ anySeller: false }), closed({ allowedDestinations: [] }), closed({ anySeller: false, allowedDestinations: [] })]) {
      refused(await ask(w, authorization(w), sign(w, rule)), /is not on the allowed list/);
    }
    assert.equal(w.signatures(), 0);
    assert.equal(w.journal.entries.length, 0);

    // The address on the list is signed for, as before, and the line in the log says nothing of any address.
    signed(await ask(w, authorization(w, { to: listed }), sign(w, closed())));
    assert.ok(!w.logs.some((line) => /any address/.test(line)));
  } finally {
    w.close();
  }
});

test('only the word true opens a rule: anything else in its place is not a rule the signer signs under', async () => {
  const w = await world();
  try {
    for (const value of ['true', 'yes', 1, null, [], {}]) {
      const odd = sign(w, { ...closed(), anySeller: value } as unknown as Policy);
      const auth = authorization(w);
      const answer = await ask(w, auth, odd);
      assert.equal(answer.status, 400, `${JSON.stringify(value)}: ${answer.text}`);
      assert.match(answer.text, /rule is not a signed rule/);

      // Past the listener's reading of the request, the decision itself refuses it too.
      assert.ok('problem' in parseRequest({ network: BASE_SEPOLIA, authorization: auth, rule: odd }));
      const decision = decide({ network: BASE_SEPOLIA, authorization: auth as never, rule: odd }, { address: w.address, pinned: w.developer.publicKey, realFunds: false, now: new Date(), entries: [] });
      assert.equal(decision.allowed, false);
      assert.match(decision.allowed ? '' : decision.reason, /anySeller is not true or false/);
    }
    assert.equal(w.signatures(), 0);
    assert.equal(w.journal.entries.length, 0);
  } finally {
    w.close();
  }
});

test('a rule is opened by the pinned key and by nothing else: signed by another key, or edited after signing, it gets no signature', async () => {
  const w = await world();
  try {
    const other = generateKeyPairSync('ed25519');
    refused(await ask(w, authorization(w), sign(w, open(), other.privateKey)), /signature is not valid/);

    // A rule with a list, as the developer signed it, with the word added afterwards.
    const edited = sign(w, closed());
    edited.policy.anySeller = true;
    refused(await ask(w, authorization(w), edited), /signature is not valid/);
    // And with its list emptied as well.
    const emptied = sign(w, closed());
    emptied.policy.anySeller = true;
    emptied.policy.allowedDestinations = [];
    refused(await ask(w, authorization(w), emptied), /signature is not valid/);

    // An open rule the developer signed, with a limit of it raised afterwards.
    const raised = sign(w, open());
    raised.policy.maxPerPayment = '1000000';
    refused(await ask(w, authorization(w, { value: '1000000' }), raised), /signature is not valid/);
    assert.equal(w.signatures(), 0);
    assert.equal(w.journal.entries.length, 0);
  } finally {
    w.close();
  }
});

test('an older open rule is not signed under once a newer rule with a list has been', async () => {
  const w = await world();
  try {
    const was = sign(w, open({ id: 'pol_one', version: 1 }));
    const is = sign(w, closed({ id: 'pol_one', version: 2 }));
    signed(await ask(w, authorization(w), was));
    signed(await ask(w, authorization(w, { to: listed }), is));
    refused(await ask(w, authorization(w), was), /older than version 2 already used/);
    refused(await ask(w, authorization(w), is), /is not on the allowed list/);
    assert.equal(w.signatures(), 2);
  } finally {
    w.close();
  }
});

// ---------- every other limit, under an open rule ----------

test('under an open rule: the most for one payment holds, to the unit', async () => {
  const w = await world();
  try {
    const rule = sign(w, open());
    refused(await ask(w, authorization(w, { value: '10001' }), rule), /above the per-payment limit/);
    refused(await ask(w, authorization(w, { value: '0' }), rule), /greater than zero/);
    assert.equal(w.signatures(), 0);
    signed(await ask(w, authorization(w, { value: '10000' }), rule));
  } finally {
    w.close();
  }
});

test('under an open rule: the total holds across every address, whatever the nonce, a new version, or a restart', async () => {
  const w = await world();
  try {
    const rule = sign(w, open()); // 0.03 in total, 0.01 a payment
    for (const to of [stranger, another, listed]) signed(await ask(w, authorization(w, { to }), rule));
    for (const to of [stranger, privateKeyToAccount(generatePrivateKey()).address]) {
      refused(await ask(w, authorization(w, { to }), rule), /exceed the total budget/);
      refused(await ask(w, authorization(w, { to, value: '1' }), rule), /exceed the total budget/);
    }
    // A new version of the same rule does not start the total again, open or with a list.
    refused(await ask(w, authorization(w), sign(w, open({ version: 2 }))), /exceed the total budget/);
    refused(await ask(w, authorization(w, { to: listed }), sign(w, closed({ id: 'pol_open', version: 3 }))), /exceed the total budget/);
    assert.equal(w.signatures(), 3);

    // The count is the journal on disk: a signer started again over it refuses the same way.
    w.close();
    const journal = Journal.open(w.journalPath, w.journalOptions);
    try {
      assert.equal(journal.entries.length, 3);
      const decision = decide(
        { network: BASE_SEPOLIA, authorization: authorization(w, { value: '1' }) as never, rule },
        { address: w.address, pinned: w.developer.publicKey, realFunds: false, now: new Date(), entries: journal.entries },
      );
      assert.equal(decision.allowed, false);
      assert.match(decision.allowed ? '' : decision.reason, /exceed the total budget/);
    } finally {
      journal.close();
    }
  } finally {
    w.close();
  }
});

test('under an open rule: an expired rule, and one that is not valid yet, get no signature', async () => {
  const w = await world();
  try {
    const expired = sign(w, open({ notBefore: new Date(Date.now() - 7_200_000).toISOString(), expiresAt: new Date(Date.now() - 1000).toISOString() }));
    refused(await ask(w, authorization(w), expired), /expired/);
    const early = sign(w, open({ notBefore: new Date(Date.now() + 60_000).toISOString() }));
    refused(await ask(w, authorization(w), early), /not valid yet/);
    assert.equal(w.signatures(), 0);
  } finally {
    w.close();
  }
});

test('under an open rule: above the approval amount nothing is signed without a person\'s approval, for that address and amount, once', async () => {
  const w = await world();
  try {
    const rule = sign(w, open({ approveAbove: '5000', maxPerPayment: '20000', maxTotal: '100000' }));
    const approval = (over: Partial<Approval> = {}, key: KeyObject = w.developer.privateKey): SignedApproval =>
      signApproval(
        {
          id: `apr_${randomUUID()}`,
          policyId: 'pol_open',
          policyVersion: 1,
          network: BASE_SEPOLIA,
          resource: 'https://seller.example/report',
          destination: stranger,
          amount: '9000',
          asset: 'USDC',
          approvedAt: new Date(Date.now() - 1000).toISOString(),
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          ...over,
        },
        key,
      );

    // At the amount: nobody is needed. One unit above: a person is.
    signed(await ask(w, authorization(w, { value: '5000' }), rule));
    refused(await ask(w, authorization(w, { value: '5001' }), rule), /above 5000, the most this rule pays without a person's approval/);
    const asked = authorization(w, { value: '9000' });
    refused(await ask(w, asked, rule), /It needs an approval for this one payment/);

    // An approval for another address, another amount, or from another key is not one for this payment.
    refused(await ask(w, asked, rule, { approval: approval({ destination: another }) }), /it is for another destination/);
    refused(await ask(w, asked, rule, { approval: approval({ amount: '8999' }) }), /it is for another amount/);
    refused(await ask(w, asked, rule, { approval: approval({}, generateKeyPairSync('ed25519').privateKey) }), /its signature is not valid/);
    // And the approval for the stranger is no approval for anybody else under the open rule.
    refused(await ask(w, authorization(w, { value: '9000', to: another }), rule, { approval: approval() }), /it is for another destination/);
    assert.equal(w.signatures(), 1);

    const yes = approval();
    signed(await ask(w, asked, rule, { approval: yes }));
    assert.equal(w.journal.entries.at(-1)!.approvalId, yes.approval.id);
    refused(await ask(w, authorization(w, { value: '9000' }), rule, { approval: yes }), /already been used/);

    // An approval lifts no other limit of an open rule.
    refused(await ask(w, authorization(w, { value: '20001' }), rule, { approval: approval({ amount: '20001' }) }), /above the per-payment limit/);
    assert.equal(w.signatures(), 2);
  } finally {
    w.close();
  }
});

test('under an open rule: the network, the asset, the wallet, the nonce and the time a signature may be held are checked as before', async () => {
  const w = await world();
  try {
    const rule = sign(w, open());
    const on = (network: string, auth = authorization(w), with_ = rule) => post(w, '/v1/sign', { network, authorization: auth, rule: with_ });

    refused(await on('eip155:56'), /is not one this signer signs on/);
    refused(await on(BASE), /has real funds, and this keystore is for test networks/);
    // A Tempo network at the address for transfer authorisations, and the other way round.
    refused(await on(TEMPO), /is not one this signer signs on/);
    refused(await post(w, '/v1/sign/tempo', { network: BASE_SEPOLIA, transfer: transfer(w), rule }), /is not one this signer signs a Tempo transaction on/);

    // The rule names one asset, and the network pays in one.
    refused(await ask(w, authorization(w), sign(w, open({ asset: 'OUSD' }))), /the rule is for the asset OUSD, and base-sepolia pays in USDC/);
    refused(await askTempo(w, transfer(w), rule), /the rule is for the asset USDC, and .* pays in OUSD/);

    refused(await ask(w, authorization(w, { from: stranger }), rule), /from another wallet than this signer holds/);
    refused(await ask(w, authorization(w, { validBefore: String(seconds() + MAX_AUTHORIZATION_SECONDS + 60) }), rule), /valid for longer than/);
    refused(await ask(w, authorization(w, { validBefore: String(seconds() - 1) }), rule), /already expired/);
    assert.equal(w.signatures(), 0);

    const once = authorization(w);
    signed(await ask(w, once, rule));
    refused(await ask(w, once, rule), /this nonce has been signed before/);
    refused(await ask(w, { ...once, to: another }, rule), /this nonce has been signed before/);
    assert.equal(w.signatures(), 1);
  } finally {
    w.close();
  }
});

test('under an open rule, with a keystore for real funds: a test network is refused, and the hard caps hold whatever the rule says', async () => {
  const w = await world({ realFunds: true });
  try {
    const cap = HARD_CAPS.USDC!;
    const generous = sign(w, open({ maxPerPayment: '1000000', maxTotal: '100000000' }));
    const on = (network: string, over: Fields = {}) => post(w, '/v1/sign', { network, authorization: authorization(w, over), rule: generous });

    refused(await on(BASE_SEPOLIA), /is a test network, and this keystore is for real funds/);
    refused(await on(BASE, { value: (BigInt(cap.maxPerPayment) + 1n).toString() }), /above the hard cap of 0\.1 USDC per payment/);

    // What is already counted on such a network is put in the journal by hand: no test signs there.
    const payments = Number(BigInt(cap.maxTotal) / BigInt(cap.maxPerPayment));
    for (let i = 0; i < payments; i++) {
      w.journal.append({ network: BASE, realFunds: true, asset: 'USDC', payer: w.address, to: privateKeyToAccount(generatePrivateKey()).address, value: cap.maxPerPayment, validBefore: seconds() + 60, nonce: nonce(), policyId: 'pol_open', policyVersion: 1 });
    }
    refused(await on(BASE, { value: '1' }), /pass the hard cap of 2 USDC in total/);
    refused(await on(BASE, { value: '1', to: another }), /pass the hard cap of 2 USDC in total/);
    assert.equal(w.signatures(), 0);
  } finally {
    w.close();
  }
});

test('the decision alone, which signs nothing: where funds are real an open rule is allowed up to the cap, to any address, and not a unit above', () => {
  const developer = generateKeyPairSync('ed25519');
  const address = privateKeyToAccount(generatePrivateKey()).address;
  const cap = HARD_CAPS.USDC!;
  const generous = signPolicy(open({ maxPerPayment: '1000000', maxTotal: '100000000' }), developer.privateKey);
  const context = { address, pinned: developer.publicKey, realFunds: true, allowUntested: true, now: new Date(), entries: [] };
  const auth = (value: string) => ({ from: address, to: stranger, value, validAfter: '0', validBefore: String(seconds() + 60), nonce: nonce() });

  assert.equal(decide({ network: BASE, authorization: auth(cap.maxPerPayment), rule: generous }, context).allowed, true);
  assert.equal(decide({ network: BASE, authorization: auth((BigInt(cap.maxPerPayment) + 1n).toString()), rule: generous }, context).allowed, false);
  // The same rule with a list instead: the stranger is refused there, as before.
  const withList = signPolicy(closed({ maxPerPayment: '1000000', maxTotal: '100000000' }), developer.privateKey);
  const refusal = decide({ network: BASE, authorization: auth(cap.maxPerPayment), rule: withList }, context);
  assert.match(refusal.allowed ? '' : refusal.reason, /is not on the allowed list/);
});

// ---------- the second request: a Tempo transaction ----------

test('a Tempo transaction under an open rule: signed for an address on no list, and only under one', async () => {
  const w = await world();
  try {
    const rule = sign(w, open({ asset: 'OUSD' }));
    const asked = transfer(w);
    const signature = signed(await askTempo(w, asked, rule));
    assert.equal((await tempoSignerOf(asked, signature)).toLowerCase(), w.address.toLowerCase());
    assert.notEqual((await tempoSignerOf({ ...asked, to: another }, signature)).toLowerCase(), w.address.toLowerCase());
    assert.equal(w.journal.entries.at(-1)!.to, stranger);
    assert.match(w.logs.filter((line) => line.startsWith('signed:')).at(-1)!, /a rule that pays any address/);

    for (const rule of [closed({ asset: 'OUSD' }), closed({ asset: 'OUSD', anySeller: false })]) {
      refused(await askTempo(w, transfer(w), sign(w, rule)), /is not on the allowed list/);
    }
    const odd = sign(w, { ...closed({ asset: 'OUSD' }), anySeller: 'true' } as unknown as Policy);
    assert.equal((await askTempo(w, transfer(w), odd)).status, 400);
    assert.ok('problem' in parseTempoRequest({ network: TEMPO, transfer: transfer(w), rule: odd }));
    assert.equal(w.signatures(), 1);
  } finally {
    w.close();
  }
});

test('a Tempo transaction under an open rule: each limit holds, with the fee the wallet pays counted in', async () => {
  const w = await world();
  try {
    const fee = selfPaidFeeCeiling(MODERATO);
    const rule = sign(w, open({ asset: 'OUSD' })); // 0.01 a payment, 0.03 in all

    // The most for one payment: the value alone, and the value with the fee's ceiling when the wallet pays it.
    refused(await askTempo(w, transfer(w, { value: '10001' }), rule), /above the per-payment limit/);
    refused(await askTempo(w, transfer(w, { value: (10000n - fee + 1n).toString(), form: 'self-paid' }), rule), /above the per-payment limit/);
    refused(await askTempo(w, transfer(w, { value: '0' }), rule), /a transfer of nothing is not signed/);

    // The dates, and how long a transaction may be held.
    refused(await askTempo(w, transfer(w), sign(w, open({ asset: 'OUSD', expiresAt: new Date(Date.now() - 1000).toISOString(), notBefore: new Date(Date.now() - 7_200_000).toISOString() }))), /expired/);
    refused(await askTempo(w, transfer(w), sign(w, open({ asset: 'OUSD', notBefore: new Date(Date.now() + 60_000).toISOString() }))), /not valid yet/);
    refused(await askTempo(w, transfer(w, { validBefore: String(seconds() + MAX_TEMPO_SECONDS + 60) }), rule), /valid for longer than/);
    refused(await askTempo(w, transfer(w, { from: stranger }), rule), /from another wallet than this signer holds/);
    assert.equal(w.signatures(), 0);

    // The total, across addresses. The wallet's fee counts against it at its ceiling.
    signed(await askTempo(w, transfer(w, { value: (10000n - fee).toString(), form: 'self-paid' }), rule));
    signed(await askTempo(w, transfer(w, { to: another }), rule));
    signed(await askTempo(w, transfer(w, { to: listed }), rule));
    assert.deepEqual(w.journal.entries.map((entry) => entry.value), ['10000', '10000', '10000']);
    refused(await askTempo(w, transfer(w, { value: '1' }), rule), /exceed the total budget/);
    refused(await askTempo(w, transfer(w, { value: '1', to: privateKeyToAccount(generatePrivateKey()).address }), rule), /exceed the total budget/);
    assert.equal(w.signatures(), 3);

    // The approval amount.
    const asking = sign(w, open({ id: 'pol_asks', asset: 'OUSD', approveAbove: '5000', maxPerPayment: '20000', maxTotal: '100000' }));
    const asked = transfer(w, { value: '9000' });
    refused(await askTempo(w, asked, asking), /needs an approval for this one payment/);
    const approval = (over: Partial<Approval> = {}) =>
      signApproval(
        { id: `apr_${randomUUID()}`, policyId: 'pol_asks', policyVersion: 1, network: TEMPO, resource: 'https://seller.example/report', destination: stranger, amount: '9000', asset: 'OUSD', approvedAt: new Date(Date.now() - 1000).toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString(), ...over },
        w.developer.privateKey,
      );
    refused(await askTempo(w, asked, asking, { approval: approval({ destination: another }) }), /it is for another destination/);
    const yes = approval();
    signed(await askTempo(w, asked, asking, { approval: yes }));
    refused(await askTempo(w, transfer(w, { value: '9000' }), asking, { approval: yes }), /already been used/);
    assert.equal(w.signatures(), 4);

    // The decision alone says the same of a keystore for real funds: this network is a test network.
    const request = parseTempoRequest({ network: TEMPO, transfer: transfer(w), rule: sign(w, open({ id: 'pol_fresh', asset: 'OUSD' })) });
    assert.ok(!('problem' in request));
    const context = { address: w.address, pinned: w.developer.publicKey, now: new Date(), entries: [] };
    assert.equal(decideTempo(request, { ...context, realFunds: false }).allowed, true);
    assert.equal(decideTempo(request, { ...context, realFunds: true }).allowed, false);
  } finally {
    w.close();
  }
});

// ---------- what the signer cannot hold ----------

test('a limit, said as it is: the signer cannot tell a purchase from a plain transfer, so under an open rule it signs either to any address', async () => {
  const w = await world();
  try {
    // An open rule that keeps a list, as one that `withanchor send` may send under.
    const rule = sign(w, open({ allowedDestinations: [listed] }));
    // What a payment asks for and what `send` asks for are the same request: six values and the rule.
    // Nothing in it says what the money is for, so the signer has nothing to hold a transfer to the list by.
    const body = { network: BASE_SEPOLIA, authorization: authorization(w), rule, resource: 'transfer', purpose: 'transfer', transfer: true };
    const parsed = parseRequest(body);
    assert.ok(!('problem' in parsed));
    assert.deepEqual(Object.keys(parsed).sort(), ['authorization', 'network', 'rule']);

    // So an address off the list is signed for under the open rule, whatever the caller meant by it.
    // Keeping a transfer to the list is the command's part (`withanchor send`), and the rule's total is what bounds the rest.
    signed(await post(w, '/v1/sign', body));
    assert.equal(w.journal.entries.at(-1)!.to, stranger);
  } finally {
    w.close();
  }
});
