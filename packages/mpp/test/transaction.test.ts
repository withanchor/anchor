/**
 * The one transaction a payment is made with: what is signed, byte for byte,
 * and what is read back from signed bytes.
 *
 * The bytes are checked three ways that do not share code with the builder:
 * against an encoder written out here from Tempo's transaction
 * specification, against the reader in viem, and against one payment that is
 * on Tempo's test network (2026-12-24, transaction
 * 0xb660bb1e9f069242d5195b08d572a8361fe82f1f4c09e20a9d83c9ad5c7332eb), whose
 * sender's signature the chain accepted over them.
 *
 * No key here ever held funds: each is made for the test and dropped.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keccak256, recoverAddress } from 'viem';
import { generatePrivateKey, privateKeyToAccount, sign } from 'viem/accounts';
import { Transaction } from 'viem/tempo';
import {
  EXPIRING_NONCE_KEY,
  MAX_NONCE,
  mppNetworkNamed,
  NotATempoTransfer,
  readSignedTransfer,
  signedTransaction,
  signingBytes,
  signingHash,
  type MppNetwork,
  type TempoTransfer,
} from '../src/index.ts';

type Hex = `0x${string}`;

const MODERATO = mppNetworkNamed('tempo-moderato');
const OUSD = '20c0000000000000000000006a37da5c996874be';

// ---- RLP and the field layout, written out from the specification ----------------

type Item = Buffer | Item[];
const bytes = (hex: string) => Buffer.from(hex.replace(/^0x/, ''), 'hex');
/** A number with no leading zero bytes; zero is no bytes at all. */
function num(value: bigint | number): Buffer {
  const n = BigInt(value);
  if (n === 0n) return Buffer.alloc(0);
  const hex = n.toString(16);
  return Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex');
}
function head(offset: number, length: number): Buffer {
  if (length < 56) return Buffer.from([offset + length]);
  const size = num(length);
  return Buffer.concat([Buffer.from([offset + 55 + size.length]), size]);
}
function rlp(item: Item): Buffer {
  if (Array.isArray(item)) {
    const body = Buffer.concat(item.map(rlp));
    return Buffer.concat([head(0xc0, body.length), body]);
  }
  if (item.length === 1 && item[0] < 0x80) return item;
  return Buffer.concat([head(0x80, item.length), item]);
}
const tx = (fields: Item[]): Hex => `0x76${rlp(fields).toString('hex')}`;

interface ByHand {
  chainId?: number;
  priority?: bigint;
  maxFee: bigint;
  gas?: bigint;
  calls?: Item[];
  accessList?: Item[];
  nonceKey?: bigint;
  nonce: bigint;
  validBefore: number;
  validAfter: number;
  feeToken?: Buffer;
  feePayer?: Item;
  authorizationList?: Item[];
}
const EMPTY = Buffer.alloc(0);
const transferWithMemo = (to: string, value: bigint, memo: string) =>
  bytes(`95777d59${'00'.repeat(12)}${to.replace(/^0x/, '')}${value.toString(16).padStart(64, '0')}${memo.replace(/^0x/, '')}`);
const plainTransfer = (to: string, value: bigint) => bytes(`a9059cbb${'00'.repeat(12)}${to.replace(/^0x/, '')}${value.toString(16).padStart(64, '0')}`);
const callTo = (token: string, input: Buffer, value: Buffer = EMPTY): Item => [bytes(token), value, input];

/** The thirteen fields the sender signs, in the specification's order. */
function thirteen(v: ByHand): Item[] {
  return [
    num(v.chainId ?? 42431),
    num(v.priority ?? 1n),
    num(v.maxFee),
    num(v.gas ?? 400_000n),
    v.calls ?? [],
    v.accessList ?? [],
    num(v.nonceKey ?? 2n ** 256n - 1n),
    num(v.nonce),
    num(v.validBefore),
    num(v.validAfter),
    v.feeToken ?? EMPTY,
    v.feePayer ?? EMPTY,
    v.authorizationList ?? [],
  ];
}

// ---- The payment on record ----------------------------------------------------------

const ON_CHAIN = {
  hash: '0xb660bb1e9f069242d5195b08d572a8361fe82f1f4c09e20a9d83c9ad5c7332eb',
  from: '0x1ea654a4ad3b6457905e2c2b0acd75a9b6fb38af',
  to: '0x8e3bf2c863997cc5ead2baeed76ad59a245e0ba7',
  value: 10_000n,
  memo: '0xef1ed712018641d324c037d8e4d3df00000000000000000000695990273f8b63',
  nonce: 0x1884817d8eef51n,
  validBefore: 0x6b2d7306,
  validAfter: 0x6b2d7072,
  gas: 0x61a80n,
  maxFeePerGas: 0x2cb417800n,
  maxPriorityFeePerGas: 1n,
  // The sender's signature: r, s, and yParity 1, which is 28.
  signature: '0x3007d51d27664f681c9f80bdcb2b01256c36c12574163b38011f5b365fbfe740171340ef841bbab8f9ef84d9d66ea8cf3f832d1ac219d8883de840c772b451411c',
  // The fee payer's, as the chain holds it: yParity 0, r, s.
  feePayerSignature: { r: 0xee80713b04081d93d7fa82e9134e8643ea045b8f061ca94e454ce9c08128f6e8n, s: 0x241b4b84ad176223246e9b435371d7c78cc6fce8a0e7e8df99d63f49d6c50a4n },
} as const;

const onRecord: TempoTransfer = {
  network: MODERATO,
  form: 'sponsored',
  to: ON_CHAIN.to,
  value: ON_CHAIN.value,
  memo: ON_CHAIN.memo,
  nonce: ON_CHAIN.nonce,
  validBefore: ON_CHAIN.validBefore,
  validAfter: ON_CHAIN.validAfter,
};

const key = generatePrivateKey();
const wallet = privateKeyToAccount(key).address.toLowerCase() as Hex;
const signed = async (transfer: TempoTransfer, privateKey: Hex = key) => signedTransaction(transfer, await sign({ hash: signingHash(transfer), privateKey, to: 'hex' }));
const signedByHand = async (fields: Item[], privateKey: Hex = key): Promise<Hex> => {
  const signature = await sign({ hash: keccak256(tx(fields)), privateKey, to: 'hex' });
  return tx([...fields, bytes(signature)]);
};

const some: TempoTransfer = {
  network: MODERATO,
  form: 'sponsored',
  to: '0x00000000000000000000000000000000000000Aa',
  value: 250_000n,
  memo: `0x${'ab'.repeat(32)}`,
  nonce: 77n,
  validBefore: 1_800_000_060,
  validAfter: 1_799_999_400,
};
/** The same transfer as an encoder written by hand would lay it out. */
const someByHand = (form: 'sponsored' | 'self-paid', more: Partial<ByHand> = {}): ByHand => ({
  maxFee: form === 'sponsored' ? 12_000_000_000n : 1_440_000_000n,
  calls: [callTo(OUSD, transferWithMemo(some.to.toLowerCase(), some.value, some.memo))],
  nonce: some.nonce,
  validBefore: some.validBefore,
  validAfter: some.validAfter,
  ...(form === 'sponsored' ? { feePayer: Buffer.from([0]) } : { feeToken: bytes(OUSD) }),
  ...more,
});

// ---- What is signed -------------------------------------------------------------------

test('the gas values of the list are the ones the payment on record carried', () => {
  assert.equal(MODERATO.gas.limit, ON_CHAIN.gas);
  assert.equal(MODERATO.gas.maxFeePerGasSponsored, ON_CHAIN.maxFeePerGas);
  assert.equal(MODERATO.gas.maxPriorityFeePerGas, ON_CHAIN.maxPriorityFeePerGas);
  assert.equal(EXPIRING_NONCE_KEY, 2n ** 256n - 1n);
});

test('the payment on record: the bytes built here are the bytes its sender signed', async () => {
  // The chain included the transaction, so it recovered this sender from this signature over the sender's bytes.
  assert.equal((await recoverAddress({ hash: signingHash(onRecord), signature: ON_CHAIN.signature })).toLowerCase(), ON_CHAIN.from);
  // And one bit of difference in what is signed gives somebody else.
  assert.notEqual((await recoverAddress({ hash: signingHash({ ...onRecord, value: ON_CHAIN.value + 1n }), signature: ON_CHAIN.signature })).toLowerCase(), ON_CHAIN.from);
});

test('the payment on record: with the fee payer\'s signature in place, the bytes hash to its transaction hash', () => {
  const { r, s } = ON_CHAIN.feePayerSignature;
  const included = thirteen({
    maxFee: ON_CHAIN.maxFeePerGas,
    calls: [callTo(OUSD, transferWithMemo(ON_CHAIN.to, ON_CHAIN.value, ON_CHAIN.memo))],
    nonce: ON_CHAIN.nonce,
    validBefore: ON_CHAIN.validBefore,
    validAfter: ON_CHAIN.validAfter,
    // What the fee payer adds: the token the fee is paid in, and its signature as [yParity, r, s].
    feeToken: bytes(OUSD),
    feePayer: [num(0), num(r), num(s)],
  });
  assert.equal(keccak256(tx([...included, bytes(ON_CHAIN.signature)])), ON_CHAIN.hash);
  // The sender's own bytes are the same list with no fee token and the placeholder.
  const sent = [...included];
  sent[10] = EMPTY;
  sent[11] = Buffer.from([0]);
  assert.equal(signingBytes(onRecord), tx(sent));
  assert.equal(signedTransaction(onRecord, ON_CHAIN.signature), tx([...sent, bytes(ON_CHAIN.signature)]));
});

test('sponsored: the bytes to sign are the bytes worked out by hand from the specification', () => {
  assert.equal(signingBytes(some), tx(thirteen(someByHand('sponsored'))));
  assert.equal(signingHash(some), keccak256(tx(thirteen(someByHand('sponsored')))));
  // Spelled out once in full, so that a change to either encoder shows: a list of 190 bytes, of which the calls are 128.
  assert.equal(
    signingBytes(some),
    '0x76f8be82a5bf018502cb41780083061a80f87ef87c9420c0000000000000000000006a37da5c996874be80b86495777d5900000000000000000000000000000000000000000000000000000000000000aa000000000000000000000000000000000000000000000000000000000003d090' +
      'ab'.repeat(32) +
      'c0a0ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff4d846b49d23c846b49cfa88000c0',
  );
});

test('self-paid: the fee token is the listed token, there is no placeholder, and the fee ceiling is the lower one', () => {
  const selfPaid: TempoTransfer = { ...some, form: 'self-paid' };
  assert.equal(signingBytes(selfPaid), tx(thirteen(someByHand('self-paid'))));
  assert.notEqual(signingHash(selfPaid), signingHash(some));
});

test('a signature for one form is not a signature for the other', async () => {
  const sponsored = await readSignedTransfer(MODERATO, await signed(some));
  const asSelfPaid = signedTransaction({ ...some, form: 'self-paid' }, await sign({ hash: signingHash(some), privateKey: key, to: 'hex' }));
  assert.equal(sponsored.from, wallet);
  assert.notEqual((await readSignedTransfer(MODERATO, asSelfPaid)).from, wallet);
});

test('every value that is signed changes what is signed', () => {
  const base = signingHash(some);
  const changes: Partial<TempoTransfer>[] = [
    { to: '0x00000000000000000000000000000000000000ab' },
    { value: some.value + 1n },
    { memo: `0x${'ab'.repeat(31)}ac` },
    { nonce: some.nonce + 1n },
    { validBefore: some.validBefore + 1 },
    { validAfter: some.validAfter + 1 },
    { form: 'self-paid' },
  ];
  const seen = new Set([base]);
  for (const change of changes) seen.add(signingHash({ ...some, ...change }));
  assert.equal(seen.size, changes.length + 1);
  // The recipient's letter case is not part of it.
  assert.equal(signingHash({ ...some, to: some.to.toLowerCase() as Hex }), base);
});

test('there is no way to ask for anything else: what is not one of the eight values is not looked at', () => {
  const more = {
    ...some,
    gas: 1n,
    gasLimit: 9_000_000n,
    maxFeePerGas: 1n,
    feeToken: `0x${'11'.repeat(20)}`,
    calls: [{ to: `0x${'22'.repeat(20)}`, data: '0xdeadbeef' }],
    accessList: [{ address: `0x${'33'.repeat(20)}`, storageKeys: [] }],
    nonceKey: 0n,
    keyAuthorization: {},
    chainId: 4217,
  } as TempoTransfer;
  assert.equal(signingBytes(more), signingBytes(some));
});

test('the builder refuses a value that is not what a payment has', () => {
  const refused = (change: Record<string, unknown>, why: RegExp) => assert.throws(() => signingBytes({ ...some, ...change } as TempoTransfer), (error: Error) => error instanceof NotATempoTransfer && why.test(error.message), JSON.stringify(change, (_, v) => (typeof v === 'bigint' ? `${v}n` : v)));
  refused({ to: '0x1234' }, /recipient/);
  refused({ to: `0x${'zz'.repeat(20)}` }, /recipient/);
  refused({ to: undefined }, /recipient/);
  refused({ value: 0n }, /amount/);
  refused({ value: -1n }, /amount/);
  refused({ value: 10 }, /amount/);
  refused({ value: '10' }, /amount/);
  refused({ value: 2n ** 256n }, /amount/);
  refused({ memo: `0x${'ab'.repeat(31)}` }, /memo/);
  refused({ memo: `0x${'ab'.repeat(33)}` }, /memo/);
  refused({ memo: undefined }, /memo/);
  refused({ nonce: MAX_NONCE + 1n }, /nonce/);
  refused({ nonce: 2n ** 64n - 1n }, /nonce/);
  refused({ nonce: -1n }, /nonce/);
  refused({ nonce: 5 }, /nonce/);
  refused({ validBefore: some.validAfter }, /valid/);
  refused({ validBefore: some.validAfter - 1 }, /valid/);
  refused({ validBefore: 1.5 }, /seconds/);
  refused({ validAfter: 0 }, /seconds/);
  refused({ validBefore: 2 ** 60 }, /seconds/);
  refused({ form: 'push' }, /form/);
  refused({ form: undefined }, /form/);
  // A network that is like the listed one and is not it: other gas values, another token, another chain.
  refused({ network: { ...MODERATO } }, /network/);
  refused({ network: Object.freeze({ ...MODERATO, gas: Object.freeze({ ...MODERATO.gas, limit: 30_000_000n }) }) }, /network/);
  refused({ network: undefined }, /network/);
  assert.doesNotThrow(() => signingBytes({ ...some, nonce: MAX_NONCE }));
  assert.doesNotThrow(() => signingBytes({ ...some, nonce: 0n }));
});

test('a signature that is not 65 bytes ending in 27 or 28 is not put into a transaction', async () => {
  const good = await sign({ hash: signingHash(some), privateKey: key, to: 'hex' });
  assert.doesNotThrow(() => signedTransaction(some, good));
  for (const bad of [good.slice(0, -2), `${good}00`, `${good.slice(0, -2)}00`, `${good.slice(0, -2)}01`, '0x', undefined]) {
    assert.throws(() => signedTransaction(some, bad as Hex), NotATempoTransfer, String(bad));
  }
});

// ---- What is read back ------------------------------------------------------------------

test('a signed transaction reads back as what was signed, and says who signed it', async () => {
  for (const form of ['sponsored', 'self-paid'] as const) {
    const transfer: TempoTransfer = { ...some, form };
    const serialized = await signed(transfer);
    const read = await readSignedTransfer(MODERATO, serialized);
    assert.deepEqual(read, {
      from: wallet,
      to: some.to.toLowerCase(),
      value: some.value,
      memo: some.memo,
      nonce: some.nonce,
      validBefore: some.validBefore,
      validAfter: some.validAfter,
      form,
      ...(form === 'self-paid' ? { feeToken: MODERATO.token.address } : {}),
      gasLimit: 400_000n,
      maxFeePerGas: form === 'sponsored' ? 12_000_000_000n : 1_440_000_000n,
      maxPriorityFeePerGas: 1n,
      signingHash: signingHash(transfer),
      hash: keccak256(serialized),
    });
    // Upper-case hex is the same bytes.
    assert.equal((await readSignedTransfer(MODERATO, `0x${serialized.slice(2).toUpperCase()}`)).from, wallet);
  }
});

test('the payment on record reads back with its sender', async () => {
  const read = await readSignedTransfer(MODERATO, signedTransaction(onRecord, ON_CHAIN.signature));
  assert.equal(read.from, ON_CHAIN.from);
  assert.equal(read.to, ON_CHAIN.to);
  assert.equal(read.value, ON_CHAIN.value);
  assert.equal(read.nonce, ON_CHAIN.nonce);
  assert.equal(read.form, 'sponsored');
});

test('viem reads the same transaction out of the same bytes', async () => {
  for (const form of ['sponsored', 'self-paid'] as const) {
    const seen = Transaction.deserialize(await signed({ ...some, form })) as Record<string, unknown>;
    assert.equal(seen.chainId, 42431);
    assert.equal(seen.nonceKey, 2n ** 256n - 1n);
    assert.equal(seen.nonce, Number(some.nonce));
    assert.equal(seen.validBefore, some.validBefore);
    assert.equal(seen.validAfter, some.validAfter);
    assert.equal(seen.gas, 400_000n);
    assert.equal(seen.maxFeePerGas, form === 'sponsored' ? 12_000_000_000n : 1_440_000_000n);
    assert.equal(seen.maxPriorityFeePerGas, 1n);
    assert.equal(seen.accessList, undefined);
    assert.equal(seen.authorizationList, undefined);
    assert.equal(seen.keyAuthorization, undefined);
    const calls = seen.calls as { to: string; data: string; value?: bigint }[];
    assert.equal(calls.length, 1);
    assert.equal(calls[0].to, MODERATO.token.address);
    assert.equal(calls[0].value, undefined);
    assert.equal(calls[0].data, `0x${transferWithMemo(some.to.toLowerCase(), some.value, some.memo).toString('hex')}`);
    assert.equal(String(seen.from).toLowerCase(), wallet);
    if (form === 'sponsored') {
      // viem's word for "a fee payer is still to sign".
      assert.equal(seen.feePayerSignature, null);
      assert.equal(seen.feeToken, undefined);
    } else {
      assert.equal(seen.feePayerSignature, undefined);
      assert.equal(seen.feeToken, MODERATO.token.address);
    }
  }
});

test('another client\'s transfer is read too: a plain transfer, its own nonce and gas, no start time', async () => {
  const theirs = await signedByHand(
    thirteen({ maxFee: 2_000_000_000n, priority: 0n, gas: 120_000n, calls: [callTo(OUSD, plainTransfer(`0x${'cd'.repeat(20)}`, 5n))], nonce: 2n ** 64n - 1n, validBefore: 1_800_000_025, validAfter: 0, feeToken: bytes(`0x${'20c0'.padEnd(40, '0')}`) }),
  );
  const read = await readSignedTransfer(MODERATO, theirs);
  assert.equal(read.from, wallet);
  assert.equal(read.to, `0x${'cd'.repeat(20)}`);
  assert.equal(read.value, 5n);
  assert.equal(read.memo, undefined);
  assert.equal(read.nonce, 2n ** 64n - 1n);
  assert.equal(read.validAfter, undefined);
  assert.equal(read.form, 'self-paid');
  assert.equal(read.feeToken, `0x${'20c0'.padEnd(40, '0')}`);
  assert.equal(read.gasLimit, 120_000n);
  assert.equal(read.maxFeePerGas, 2_000_000_000n);
  assert.equal(read.maxPriorityFeePerGas, 0n);
});

test('anything that is not one transfer of the listed token is refused', async () => {
  const transfer = callTo(OUSD, transferWithMemo(some.to.toLowerCase(), some.value, some.memo));
  const refusedAs = async (serialized: string, why: RegExp, what: string) => {
    await assert.rejects(readSignedTransfer(MODERATO, serialized), (error: Error) => error instanceof NotATempoTransfer && why.test(error.message), what);
  };
  const withFields = (more: Partial<ByHand>) => signedByHand(thirteen(someByHand('self-paid', more)));

  // The by-hand encoder is believed: with nothing changed it is read.
  assert.equal((await readSignedTransfer(MODERATO, await withFields({}))).from, wallet);

  await refusedAs(await withFields({ calls: [transfer, transfer] }), /exactly one call/, 'two calls');
  await refusedAs(await withFields({ calls: [] }), /exactly one call/, 'no call');
  await refusedAs(await withFields({ calls: [transfer, callTo('22'.repeat(20), bytes('deadbeef'))] }), /exactly one call/, 'a transfer and something else');
  await refusedAs(await withFields({ calls: [callTo('22'.repeat(20), transferWithMemo(some.to.toLowerCase(), some.value, some.memo))] }), /not to OUSD/, 'another token');
  await refusedAs(await withFields({ calls: [callTo(OUSD, transferWithMemo(some.to.toLowerCase(), some.value, some.memo), num(1))] }), /sends value/, 'value with the call');
  await refusedAs(await withFields({ calls: [callTo(OUSD, bytes(`095ea7b3${'00'.repeat(64)}`))] }), /not a transfer/, 'approve');
  await refusedAs(await withFields({ calls: [callTo(OUSD, bytes(`23b872dd${'00'.repeat(96)}`))] }), /not a transfer/, 'transferFrom');
  await refusedAs(await withFields({ calls: [callTo(OUSD, EMPTY)] }), /not a transfer/, 'no call data');
  await refusedAs(await withFields({ calls: [callTo(OUSD, Buffer.concat([transferWithMemo(some.to.toLowerCase(), some.value, some.memo), Buffer.from([0])]))] }), /wrong length/, 'bytes after the memo');
  await refusedAs(await withFields({ calls: [callTo(OUSD, plainTransfer(some.to.toLowerCase(), 1n).subarray(0, 67))] }), /wrong length/, 'a short transfer');
  await refusedAs(await withFields({ calls: [callTo(OUSD, bytes(`a9059cbb${'11'.repeat(12)}${'aa'.repeat(20)}${'00'.repeat(31)}01`))] }), /not an address/, 'a recipient wider than an address');
  await refusedAs(await withFields({ calls: [[bytes(OUSD), EMPTY]] }), /cannot be decoded/, 'a call of two fields');
  await refusedAs(await withFields({ accessList: [[bytes('22'.repeat(20)), []]] }), /access list/, 'an access list');
  await refusedAs(await withFields({ authorizationList: [[num(1), bytes('22'.repeat(20)), num(0), bytes('00'.repeat(65))]] }), /authorisation list/, 'an authorisation list');
  await refusedAs(await withFields({ nonceKey: 0n }), /expiring/, 'a sequential nonce');
  await refusedAs(await withFields({ nonceKey: 5n }), /expiring/, 'a nonce lane');
  await refusedAs(await withFields({ validBefore: 0 }), /no deadline/, 'no deadline');
  await refusedAs(await withFields({ chainId: 4217 }), /another chain/, 'the main network');
  await refusedAs(await withFields({ chainId: 84532 }), /another chain/, 'another chain');
  await refusedAs(await withFields({ feeToken: bytes('20c0') }), /fee token/, 'a fee token that is not an address');
  await refusedAs(await withFields({ feePayer: [num(0), num(5), num(7)] }), /fee payer/, 'a fee payer signature in place');
  await refusedAs(await withFields({ feePayer: bytes('44'.repeat(20)) }), /fee payer/, 'a sender in the fee payer field');
  await refusedAs(await withFields({ feePayer: Buffer.from([0]) }), /names no fee token/, 'the placeholder and a fee token');

  const fields = thirteen(someByHand('self-paid'));
  await refusedAs(tx(fields), /not signed/, 'no signature');
  const signature = bytes(await sign({ hash: keccak256(tx(fields)), privateKey: key, to: 'hex' }));
  await refusedAs(tx([...fields, [num(1), bytes('22'.repeat(20))], signature]), /access key/, 'a key authorisation');
  await refusedAs(tx([...fields, signature, signature]), /access key|fields/, 'sixteen fields would be');
  await refusedAs(tx(fields.slice(0, 12)), /fields/, 'too few fields');
  await refusedAs(tx([...fields, signature.subarray(0, 64)]), /secp256k1/, 'a signature of 64 bytes');
  await refusedAs(tx([...fields, Buffer.concat([Buffer.from([1]), signature, Buffer.alloc(64)])]), /secp256k1/, 'a signature of another kind');
  await refusedAs(tx([...fields, Buffer.alloc(65)]), /not valid/, 'a signature of zeros');

  const good = await withFields({});
  await refusedAs(`0x02${good.slice(4)}`, /type 0x76/, 'another transaction type');
  await refusedAs(`0x78${good.slice(4)}`, /type 0x76/, 'the fee payer form');
  await refusedAs(`${good}00`, /canonically|decoded/, 'a byte after the end');
  await refusedAs(good.slice(0, -2), /canonically|decoded/, 'a byte short');
  await refusedAs(good.slice(2), /hex/, 'no 0x');
  await refusedAs(`${good}0`, /hex/, 'half a byte');
  await refusedAs('0x', /hex/, 'nothing');
  await refusedAs(undefined as unknown as string, /hex/, 'no string');
  await refusedAs(`0x76${'00'.repeat(2000)}`, /at most/, 'far too long');
  await refusedAs('0x76c0', /fields/, 'an empty list');
  await refusedAs('0x7680', /decoded/, 'not a list');

  // The same fields in an encoding that is not the shortest one: the nonce 0x4d written as 0x81 0x4d, and the
  // outer list one byte longer for it. What was signed is the hash of bytes, so only one encoding is read.
  const marker = `a0${'ff'.repeat(32)}4d`;
  // A signed transfer is over 255 bytes, so its list has a two-byte length.
  assert.ok(good.includes(marker) && good.startsWith('0x76f9'));
  const outer = (parseInt(good.slice(6, 10), 16) + 1).toString(16).padStart(4, '0');
  await refusedAs(`0x76f9${outer}${good.slice(10).replace(marker, `a0${'ff'.repeat(32)}814d`)}`, /canonically|decoded/, 'a nonce with a length prefix it does not need');

  // A number written with a leading zero byte is another encoding of the same number: refused, not normalised.
  const padded = thirteen(someByHand('self-paid'));
  padded[7] = Buffer.from([0, 77]);
  await refusedAs(await signedByHand(padded), /nonce is not a number/, 'a nonce with a leading zero');
});

test('a changed byte anywhere in a signed transaction is refused or gives another signer, never the wallet', async () => {
  const serialized = await signed(some);
  const body = serialized.slice(2);
  let asWallet = 0;
  // Every byte of the signed fields, leaving out the signature at the end.
  const signedPart = body.length / 2 - 65;
  for (let i = 1; i < signedPart; i++) {
    const flipped = `0x${body.slice(0, i * 2)}${(parseInt(body.slice(i * 2, i * 2 + 2), 16) ^ 0x01).toString(16).padStart(2, '0')}${body.slice(i * 2 + 2)}`;
    try {
      if ((await readSignedTransfer(MODERATO, flipped)).from === wallet) asWallet++;
    } catch (error) {
      assert.ok(error instanceof NotATempoTransfer, `byte ${i}: ${String(error)}`);
    }
  }
  assert.equal(asWallet, 0);
});

test('the network read against must be the one signed for', async () => {
  const elsewhere = { ...MODERATO, chainId: 4217, name: 'elsewhere' } as MppNetwork;
  await assert.rejects(readSignedTransfer(elsewhere, await signed(some)), /another chain than elsewhere/);
});
