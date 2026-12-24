/**
 * The `mpp` field of the seller's configuration (docs/seller.md section 11):
 * one file, both protocols, and every refusal made before a proxy may start.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSellerConfig, SellerConfigError, type SellerConfig } from '../src/index.ts';

const PAY_TO = '0x1111111111111111111111111111111111111111';
const TEMPO_PAY_TO = '0x2222222222222222222222222222222222222222';
const CHECKSUMMED = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';

function file(): any {
  return {
    version: 1,
    upstream: { url: 'http://127.0.0.1:8080' },
    payTo: PAY_TO,
    mpp: { network: 'tempo-moderato', payTo: TEMPO_PAY_TO },
    routes: [
      { method: 'GET', path: '/v1/posts/search', price: '0.01' },
      { method: 'POST', path: '/v1/reports', price: '1.5', flow: 'upfront' },
      { method: 'GET', path: '/health', free: true },
    ],
    refunds: { terms: 'Refunded in full if the API fails after payment.', contact: 'mailto:payments@example.com', windowDays: 7 },
  };
}
const parse = (value: unknown): SellerConfig => parseSellerConfig(JSON.stringify(value), {});
function refused(value: unknown, message: RegExp) {
  assert.throws(() => parse(value), (error: unknown) => {
    assert.ok(error instanceof SellerConfigError, `a SellerConfigError, got ${String(error)}`);
    assert.match((error as Error).message, message);
    return true;
  });
}
const change = (edit: (f: any) => void) => {
  const f = file();
  edit(f);
  return f;
};

test('a file without mpp is the seller it was: x402 only', () => {
  const config = parse(change((f) => delete f.mpp));
  assert.equal(config.mpp, undefined);
  assert.equal(config.routes[0]!.mppAmount, undefined);
});

test('mpp names a network from the list and an address to be paid at', () => {
  const config = parse(file());
  assert.equal(config.mpp!.network.name, 'tempo-moderato');
  assert.equal(config.mpp!.network.id, 'tempo:42431');
  assert.equal(config.mpp!.network.token.label, 'OUSD');
  assert.equal(config.mpp!.payTo, TEMPO_PAY_TO);
  // x402 is untouched by it.
  assert.equal(config.network.name, 'base-sepolia');
  assert.equal(config.payTo, PAY_TO);
});

test('one price, worked out for each token: every priced route is offered over both', () => {
  const [search, reports, health] = parse(file()).routes;
  assert.equal(search!.amount, '10000');
  assert.equal(search!.mppAmount, '10000', '0.01 OUSD, with OUSD\'s 6 decimals');
  assert.equal(reports!.mppAmount, '1500000');
  assert.equal(health!.mppAmount, undefined, 'a free route has no price on either');
});

test('mpp.payTo is always written out, never taken from payTo', () => {
  refused(change((f) => delete f.mpp.payTo), /mpp\.payTo is required/);
  refused(change((f) => (f.mpp.payTo = 42)), /mpp\.payTo is required/);
});

test('mpp.payTo is an address, with a right checksum, and not zero', () => {
  refused(change((f) => (f.mpp.payTo = '0x1234')), /mpp\.payTo is not an address/);
  refused(change((f) => (f.mpp.payTo = CHECKSUMMED.replace('5aAeb', '5AAeb'))), /mpp\.payTo has a wrong checksum/);
  refused(change((f) => (f.mpp.payTo = `0x${'0'.repeat(40)}`)), /mpp\.payTo is the zero address/);
  assert.equal(parse(change((f) => (f.mpp.payTo = CHECKSUMMED))).mpp!.payTo, CHECKSUMMED);
  assert.equal(parse(change((f) => (f.mpp.payTo = CHECKSUMMED.toLowerCase()))).mpp!.payTo, CHECKSUMMED, 'kept with its checksum');
});

test('a network that is not on the MPP list is refused, by name', () => {
  refused(change((f) => (f.mpp.network = 'tempo')), /mpp\.network: unknown network "tempo"/);
  refused(change((f) => (f.mpp.network = 'base-sepolia')), /mpp\.network: unknown network "base-sepolia"/);
  refused(change((f) => delete f.mpp.network), /mpp\.network is required/);
  refused(change((f) => (f.mpp.network = 42431)), /mpp\.network is required/);
});

test('mpp takes its two fields and nothing else', () => {
  refused(change((f) => (f.mpp = 'tempo-moderato')), /mpp must be an object/);
  refused(change((f) => (f.mpp = [])), /mpp must be an object/);
  refused(change((f) => (f.mpp.rpcUrl = 'https://example.com')), /unknown field "mpp\.rpcUrl"/);
  refused(change((f) => (f.mpp.feePayer = true)), /unknown field "mpp\.feePayer"/);
});

test('a test network and a real one are never mixed in one file', () => {
  // Base has real funds and Moderato has none.
  refused(change((f) => {
    f.network = 'base-mainnet';
    f.realFunds = true;
    f.facilitator = { use: 'payai' };
  }), /base-mainnet has real funds and tempo-moderato is a test network/);
});

test('a key or a secret in mpp is refused like anywhere else in the file', () => {
  refused(change((f) => (f.mpp.secret = 'x')), /secret/i);
  refused(change((f) => (f.mpp.payTo = `0x${'ab'.repeat(32)}`)), /looks like a key|not an address/);
});
