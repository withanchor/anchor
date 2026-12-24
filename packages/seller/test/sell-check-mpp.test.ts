/**
 * `sell check` for a seller with `mpp` (PLAN-4 task 4.11.3, piece 9): the
 * one unpaid request each priced route is sent is also read for its MPP
 * challenge, and the challenge is held against the configuration. Nothing
 * is paid, nothing is signed for MPP, and Tempo is asked nothing.
 */
import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { checkSeller } from '../src/index.ts';
import { GET_ROUTE, MPP_PAY_TO, mppConfig, mppWorld, type MppWorld } from './mpp-kit.ts';
import { TEMPO } from './mpp-world.ts';

const OTHER = privateKeyToAccount(generatePrivateKey()).address;

/** A server in front of the seller that passes everything on, and changes the answer's headers as told. */
async function front(to: string, change: (headers: Record<string, string | string[] | undefined>) => void): Promise<{ url: string; close: () => void }> {
  const server: Server = createServer((req, res) => {
    const target = new URL(req.url ?? '/', to);
    const onward = httpRequest(target, { method: req.method, headers: { ...req.headers, host: target.host } }, (answer) => {
      const headers = { ...answer.headers };
      change(headers);
      res.writeHead(answer.statusCode ?? 502, headers);
      answer.pipe(res);
    });
    onward.on('error', () => res.writeHead(502).end());
    req.pipe(onward);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

let w: MppWorld;
const console0 = { log: console.log, warn: console.warn, error: console.error };
before(async () => {
  // The official x402 client writes to the console while it is set up.
  console.log = console.warn = console.error = () => {};
  w = await mppWorld();
});
after(async () => {
  Object.assign(console, console0);
  await w.close();
});

test('each priced route of a seller with `mpp` offers MPP as the configuration says, and nothing is paid, sent or asked of Tempo', async () => {
  const asked = w.tempo.asked.length;
  const checks = await checkSeller(mppConfig(w.api.url), { url: w.seller.url });
  assert.equal(checks.length, 2);
  for (const one of checks) {
    assert.equal(one.result, 'payable', one.reason);
    assert.deepEqual(one.mpp, { result: 'offered' });
  }
  assert.equal(w.tempo.sends, 0);
  assert.equal(w.tempo.asked.length, asked, 'the check asks the seller, and the seller asks Tempo nothing for an unpaid request');
  assert.equal(w.sales().length, 0);
  assert.equal(w.api.requests.length, 0);
});

test('a seller without `mpp` is checked as before: no word of MPP', async () => {
  const plain = await mppWorld({ edit: (file) => delete file.mpp, extra: { mpp: undefined } });
  try {
    const checks = await checkSeller(mppConfig(plain.api.url, (file) => delete file.mpp), { url: plain.seller.url });
    assert.equal(checks.length, 2);
    for (const one of checks) {
      assert.equal(one.result, 'payable', one.reason);
      assert.equal('mpp' in one, false);
    }
  } finally {
    await plain.close();
  }
});

test('a challenge for other terms than the configuration\'s is said, with which term: the address, the price, the network', async () => {
  const differs = async (edit: (file: any) => void) => {
    const checks = await checkSeller(mppConfig(w.api.url, edit), { url: w.seller.url });
    return checks.find((one) => one.route.path === GET_ROUTE.path)!;
  };
  // The file names another address than the seller that answers is paid at: another seller, or a file changed since it started.
  const address = await differs((file) => (file.mpp.payTo = OTHER));
  assert.equal(address.mpp?.result, 'differs');
  assert.match(address.mpp!.reason!, /receiving address/);
  assert.ok(address.mpp!.reason!.toLowerCase().includes(MPP_PAY_TO.toLowerCase()) && address.mpp!.reason!.includes(OTHER));
  // x402's own terms are as the file says, and are judged apart.
  assert.equal(address.result, 'payable');
  const price = await differs((file) => (file.routes[0].price = '0.02'));
  assert.equal(price.mpp?.result, 'differs');
  assert.match(price.mpp!.reason!, /amount/);
  assert.match(price.mpp!.reason!, /10000/);
  assert.match(price.mpp!.reason!, /20000/);
  // The price held against the challenge is the route's price in the MPP token, not its price in the x402 token:
  // today both have six decimals, so only a configuration built by hand tells the two apart.
  const read = mppConfig(w.api.url);
  const byHand = { ...read, routes: read.routes.map((route) => (route.path === GET_ROUTE.path ? { ...route, mppAmount: '10000000' } : route)) };
  const units = (await checkSeller(byHand, { url: w.seller.url })).find((one) => one.route.path === GET_ROUTE.path)!;
  assert.equal(units.result, 'payable');
  assert.equal(units.mpp?.result, 'differs');
  assert.match(units.mpp!.reason!, /10000000/);
});

test('a 402 with no MPP challenge is said, and why it may be: Tempo not answering, or a front server', async () => {
  // A seller whose Tempo endpoint answers for another chain takes no MPP payment and offers none.
  const off = await mppWorld({ prepare: ({ tempo }) => (tempo.chainIdAnswer = 1) });
  try {
    assert.equal(off.seller.mppReady(), false);
    const checks = await checkSeller(mppConfig(off.api.url), { url: off.seller.url });
    for (const one of checks) {
      assert.equal(one.result, 'payable', 'x402 is offered still');
      assert.equal(one.mpp?.result, 'not_offered');
      assert.match(one.mpp!.reason!, /no MPP challenge/);
      assert.match(one.mpp!.reason!, /Tempo endpoint/);
    }
  } finally {
    await off.close();
  }
  // A front server that drops the header.
  const proxy = await front(w.seller.url, (headers) => delete headers['www-authenticate']);
  try {
    const checks = await checkSeller(mppConfig(w.api.url), { url: proxy.url });
    for (const one of checks) {
      assert.equal(one.mpp?.result, 'not_offered');
      assert.match(one.mpp!.reason!, /front server/);
    }
  } finally {
    proxy.close();
  }
});

test('a challenge that cannot be read, is for another method, asks the seller to pay the fee, or has expired is not one a buyer can pay', async () => {
  const through = async (change: (value: string) => string) => {
    const proxy = await front(w.seller.url, (headers) => {
      if (typeof headers['www-authenticate'] === 'string') headers['www-authenticate'] = change(headers['www-authenticate']);
    });
    try {
      const checks = await checkSeller(mppConfig(w.api.url), { url: proxy.url });
      return checks.find((one) => one.route.path === GET_ROUTE.path)!.mpp!;
    } finally {
      proxy.close();
    }
  };
  const request = (edit: (terms: any) => void) => (value: string) =>
    value.replace(/request="([^"]+)"/, (_, encoded: string) => {
      const terms = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
      edit(terms);
      return `request="${Buffer.from(JSON.stringify(terms)).toString('base64url')}"`;
    });
  const garbled = await through((value) => value.replace(/request="[^"]+"/, 'request="!!!"'));
  assert.equal(garbled.result, 'unreadable');
  // Another scheme's challenge is not an MPP one.
  const basic = await through(() => 'Basic realm="api"');
  assert.equal(basic.result, 'not_offered');
  assert.match(basic.reason!, /no MPP challenge/);
  const stripe = await through((value) => value.replace('method="tempo"', 'method="stripe"'));
  assert.equal(stripe.result, 'not_offered');
  assert.match(stripe.reason!, /tempo/);
  const sponsored = await through(request((terms) => (terms.methodDetails.feePayer = true)));
  assert.equal(sponsored.result, 'differs');
  assert.match(sponsored.reason!, /fee/);
  const token = await through(request((terms) => (terms.currency = '0x20c0000000000000000000000000000000000000')));
  assert.equal(token.result, 'differs');
  assert.match(token.reason!, /token in the MPP challenge is 0x20c0000000000000000000000000000000000000/);
  const nameless = await through((value) => value.replace(/id="[^"]+", /, ''));
  assert.equal(nameless.result, 'unreadable');
  assert.match(nameless.reason!, /no id/);
  const long = await through((value) => `${value}, Payment id="x", realm="${'r'.repeat(9000)}"`);
  assert.equal(long.result, 'unreadable');
  assert.match(long.reason!, /longer than/);
  const chain = await through(request((terms) => (terms.methodDetails.chainId = 4217)));
  assert.equal(chain.result, 'differs');
  assert.match(chain.reason!, new RegExp(`${TEMPO.chainId}`));
  const old = await through((value) => value.replace(/expires="[^"]+"/, 'expires="2020-01-01T00:00:00Z"'));
  assert.equal(old.result, 'differs');
  assert.match(old.reason!, /expire/);
  // What is shown of the seller's answer is cleaned: a line break in it cannot write a line of its own.
  const loud = await through(request((terms) => (terms.recipient = '0x00\nsell check: all good')));
  assert.equal(loud.result, 'differs');
  assert.doesNotMatch(loud.reason!, /\n/);
});

test('with the facilitator down the seller offers MPP alone: x402 cannot be paid and MPP is offered, each said', async () => {
  const alone = await mppWorld({ prepare: ({ facilitator }) => (facilitator.down = true) });
  try {
    if (alone.seller.ready()) return assert.fail('the facilitator was to be down');
    const checks = await checkSeller(mppConfig(alone.api.url), { url: alone.seller.url });
    for (const one of checks) {
      assert.equal(one.result, 'not_payable');
      assert.deepEqual(one.mpp, { result: 'offered' });
    }
  } finally {
    await alone.close();
  }
});
