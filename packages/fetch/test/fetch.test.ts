/**
 * `anchor.fetch`: Anchor for plain code, without an MCP client.
 *
 * Real here: the wrapper, the payment service, the engine, the ledger, the
 * x402 adapter, the separate signer on a port of its own, and the official
 * seller middleware on localhost. Faked: the facilitator and the chain. No
 * network is touched and every key is made for the run.
 */
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger, PolicyNotUsable, signPolicy, type Policy } from '@withanchor/core';
import { Journal, listen, Signer, type Listening } from '@withanchor/signer';
import { networkNamed } from '@withanchor/x402';
import { FakeChain, FakeFacilitator, startSeller, type Seller } from '@withanchor/x402/testing';
import { ConfigError, LedgerLocked, openAnchor, PaymentError, type Anchor, type AnchorOptions } from '../src/index.ts';

const buyer = privateKeyToAccount(generatePrivateKey());
const seller = privateKeyToAccount(generatePrivateKey()).address;
const stranger = privateKeyToAccount(generatePrivateKey()).address;
const developer = generateKeyPairSync('ed25519');
const BIG = 'x'.repeat(200_000);

let chain: FakeChain;
let facilitator: FakeFacilitator;
let shop: Seller;
let plain: Server;
let plainOrigin = '';
/** Every request the paid seller received, of any kind. */
let sellerRequests = 0;
/** Every request the free server received. */
let plainRequests = 0;
let signatures = 0;

const listeners: Listening[] = [];
const opened: Anchor[] = [];

before(async () => {
  chain = new FakeChain();
  facilitator = new FakeFacilitator(chain);
  shop = await startSeller(facilitator, [
    { path: '/report', price: '$0.01', payTo: seller, body: { report: 'the answer is 42' } },
    { path: '/pricey', price: '$0.05', payTo: seller, body: { report: 'gold-plated' } },
    { path: '/pays-a-stranger', price: '$0.01', payTo: stranger, body: {} },
    { path: '/big', price: '$0.01', payTo: seller, body: { filler: BIG } },
    { path: '/text', price: '$0.01', payTo: seller, body: null, respond: (res) => res.type('text/plain').send('plain words, paid for') },
    { path: '/three-seconds', price: '$0.01', payTo: seller, body: { report: 'late' }, maxTimeoutSeconds: 3 },
    // Priced and served for a POST only, and answers with what it was sent.
    {
      path: '/ask',
      method: 'POST',
      price: '$0.01',
      payTo: seller,
      body: {},
      respond: (res, received) => res.json({ asked: received!.body.toString('utf8'), type: received!.contentType }),
    },
  ]);
  shop.server.on('request', () => (sellerRequests += 1));

  // A server that asks for nothing.
  plain = createServer((req, res) => {
    plainRequests += 1;
    if (req.url === '/free') res.writeHead(200, { 'content-type': 'text/plain', 'x-from': 'the free server' }).end('free words');
    else if (req.url === '/echo') {
      // Says how it was called. Nothing here asks to be paid.
      const pieces: Buffer[] = [];
      req.on('data', (piece) => pieces.push(piece));
      req.on('end', () => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ method: req.method, type: req.headers['content-type'], body: Buffer.concat(pieces).toString('utf8') })));
    } else if (req.url === '/moved') res.writeHead(307, { location: '/echo' }).end();
    else res.writeHead(404, { 'content-type': 'text/plain' }).end('nothing here');
  }).listen(0);
  await new Promise((resolve) => plain.once('listening', resolve));
  plainOrigin = `http://127.0.0.1:${(plain.address() as AddressInfo).port}`;
});

after(async () => {
  for (const anchor of opened) await anchor.close();
  for (const listening of listeners) listening.close();
  shop.close();
  plain.closeAllConnections();
  plain.close();
});

beforeEach(() => {
  facilitator.mode = 'ok';
  facilitator.settleCalls = 0;
  chain.transfers = 0;
  chain.now = Math.floor(Date.now() / 1000);
  signatures = 0;
  sellerRequests = 0;
  plainRequests = 0;
});

/** A separate signer on a port of its own, with an empty count. */
async function startSigner(pinned: KeyObject = developer.publicKey) {
  const journal = Journal.create(join(mkdtempSync(join(tmpdir(), 'fetch-signer-')), 'signatures.journal.jsonl'), { key: randomBytes(32), keystoreId: randomUUID() });
  const signer = new Signer({
    address: buyer.address,
    signTypedData: (args) => {
      signatures += 1;
      return buyer.signTypedData(args);
    },
    pinned,
    realFunds: false,
    journal,
  });
  const listening = await listen(signer, { port: 0 });
  listeners.push(listening);
  return { ...listening, journal };
}

/** A project folder with a signed rule, and the settings that point at it. */
function project(rule: Partial<Policy> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fetch-project-'));
  mkdirSync(join(dir, '.anchor'));
  const policy: Policy = {
    id: 'pol_script',
    version: 1,
    agentId: 'script',
    asset: 'USDC',
    maxPerPayment: '20000', // 0.02
    maxTotal: '1000000',
    allowedDestinations: [seller],
    notBefore: '2026-01-01T00:00:00Z',
    expiresAt: '2100-01-01T00:00:00Z',
    ...rule,
  };
  writeFileSync(join(dir, '.anchor', 'policy.json'), JSON.stringify(signPolicy(policy, developer.privateKey)));
  writeFileSync(join(dir, '.anchor', 'public-key.pem'), developer.publicKey.export({ type: 'spki', format: 'pem' }));
  const ledgerPath = join(dir, 'anchor.ledger.jsonl');
  const env = (signerUrl: string): Record<string, string> => ({
    ANCHOR_NETWORK: 'base-sepolia',
    POLICY_FILE: join(dir, '.anchor', 'policy.json'),
    POLICY_PUBLIC_KEY_FILE: join(dir, '.anchor', 'public-key.pem'),
    LEDGER_PATH: ledgerPath,
    ANCHOR_SIGNER_URL: signerUrl,
    // Never asked: the chain is handed over in code. A port with nothing behind it, in case it is.
    RPC_URL: 'http://127.0.0.1:1',
  });
  return { dir, ledgerPath, responses: join(dir, '.anchor', 'responses'), env };
}

async function world(over: { rule?: Partial<Policy>; options?: AnchorOptions; settings?: Record<string, string> } = {}) {
  const at = project(over.rule);
  const signer = await startSigner();
  const anchor = await openAnchor({ env: { ...at.env(signer.url), ...over.settings }, chain, httpTimeoutMs: 2000, submitTimeoutMs: 1500, ...over.options });
  opened.push(anchor);
  /** What the ledger file holds now, read as someone who is not its writer. */
  const payments = () => Ledger.read(at.ledgerPath, networkNamed('base-sepolia'));
  return { ...at, signer, anchor, payments };
}

const rejects = (promise: Promise<unknown>, check: (error: PaymentError) => void) =>
  assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof PaymentError, `expected a PaymentError, got ${String(error)}`);
    check(error);
    return true;
  });

test('a free resource passes through unpaid, exactly as it came', async () => {
  const w = await world();
  const response = await w.anchor.fetch(`${plainOrigin}/free`, { maxAmount: '0.05' });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'free words');
  // The seller's own response, not one made here: its headers are still on it.
  assert.equal(response.headers.get('x-from'), 'the free server');
  assert.equal(response.payment, undefined);

  // An answer that is neither a price nor a success is the answer too.
  const missing = await w.anchor.fetch(`${plainOrigin}/nope`, { maxAmount: '0.05' });
  assert.equal(missing.status, 404);
  assert.equal(await missing.text(), 'nothing here');

  assert.equal(plainRequests, 2, 'one request each');
  assert.equal(signatures, 0);
  assert.equal(chain.transfers, 0);
  assert.deepEqual(w.payments(), [], 'nothing was recorded');
  assert.equal(existsSync(w.responses), false, 'nothing was kept');
});

test('a priced resource is paid once, and the paid response comes back', async () => {
  const w = await world();
  const response = await w.anchor.fetch(`${shop.origin}/report`, { maxAmount: '0.05' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.deepEqual(await response.json(), { report: 'the answer is 42' });

  // Once: one signature, one settlement, one transfer, one payment in the ledger.
  assert.equal(signatures, 1);
  assert.equal(w.signer.journal.entries.length, 1);
  assert.equal(facilitator.settleCalls, 1);
  assert.equal(chain.transfers, 1);
  const [payment, ...others] = w.payments();
  assert.deepEqual(others, []);
  assert.equal(payment!.request.amount, '10000');
  assert.equal(payment!.request.maxAmount, '50000');
  assert.equal(payment!.request.destination, seller);
  assert.equal(payment!.submissions, 1);
  assert.equal(payment!.delivered, true);

  // What it says of the payment.
  const paid = response.payment!;
  assert.equal(paid.reference, payment!.id);
  assert.equal(paid.price, '0.01');
  assert.equal(paid.amountUnits, '10000');
  assert.equal(paid.asset, 'USDC');
  assert.equal(paid.payTo, seller);
  assert.equal(paid.replayed, false);
  assert.match(paid.providerReference ?? '', /^0x[0-9a-f]{64}$/);
  // The response was kept, whole, beside the ledger, and what came back is that file.
  assert.equal(dirname(paid.file!), w.responses);
  assert.deepEqual(JSON.parse(readFileSync(paid.file!, 'utf8')), { report: 'the answer is 42' });
  assert.equal(paid.sha256, payment!.delivery!.sha256);

  // Closing asks the chain once more, and the chain confirms it.
  assert.equal(w.anchor.state(paid.reference), payment!.state);
  await w.anchor.close();
  assert.equal(w.payments()[0]!.state, 'completed');
  assert.equal(chain.transfers, 1);
  // The Anchor says so too, after it has closed; a reference it does not hold has no state.
  assert.equal(w.anchor.state(paid.reference), 'completed');
  assert.equal(w.anchor.state('not-a-payment'), undefined);
});

test('a price above maxAmount is refused, unpaid', async () => {
  const w = await world();
  await rejects(w.anchor.fetch(`${shop.origin}/report`, { maxAmount: '0.001' }), (error) => {
    assert.equal(error.state, 'rejected');
    assert.equal(error.paid, false);
    assert.match(error.message, /not paid \(rejected\)/);
    assert.match(error.reason ?? '', /price 0\.01 USDC is above your maximum of 0\.001 USDC/);
    assert.ok(error.reference);
  });
  assert.equal(signatures, 0);
  assert.equal(facilitator.settleCalls, 0);
  assert.equal(chain.transfers, 0);
  assert.deepEqual(w.payments().map((p) => [p.state, p.submissions]), [['rejected', 0]]);
  assert.equal(existsSync(w.responses), false);
});

test('the same intentId does not pay again: it hands back what the first call bought', async () => {
  const w = await world();
  const url = `${shop.origin}/report`;
  const first = await w.anchor.fetch(url, { maxAmount: '0.05', intentId: 'order-1001' });
  const body = await first.text();
  assert.equal(chain.transfers, 1);
  const asked = sellerRequests;

  for (let again = 0; again < 3; again += 1) {
    const repeat = await w.anchor.fetch(url, { maxAmount: '0.05', intentId: 'order-1001' });
    assert.equal(repeat.status, 200);
    assert.equal(await repeat.text(), body);
    assert.equal(repeat.headers.get('content-type'), 'application/json');
    assert.equal(repeat.payment!.replayed, true);
    assert.equal(repeat.payment!.reference, first.payment!.reference);
  }
  // Nothing was paid, signed or even asked of the seller.
  assert.equal(chain.transfers, 1);
  assert.equal(facilitator.settleCalls, 1);
  assert.equal(signatures, 1);
  assert.equal(sellerRequests, asked);
  assert.equal(w.payments().length, 1);

  // The maximum is a limit, not part of what the intent stands for: another one changes nothing.
  const otherMaximum = await w.anchor.fetch(url, { maxAmount: '9', intentId: 'order-1001' });
  assert.equal(await otherMaximum.text(), body);
  assert.equal(otherMaximum.payment!.replayed, true);
  assert.equal(chain.transfers, 1);

  // The intent belongs to the URL it paid for. For another URL it buys nothing and hands nothing back:
  // one URL's content under another's name would be a wrong answer with a receipt.
  await rejects(w.anchor.fetch(`${shop.origin}/pricey`, { maxAmount: '9', intentId: 'order-1001' }), (error) => {
    assert.equal(error.state, 'not_paid');
    assert.equal(error.paid, false);
    assert.match(error.message, /already has a payment, for another URL/);
    assert.equal(error.reference, first.payment!.reference);
  });
  assert.equal(chain.transfers, 1);
  assert.equal(signatures, 1);
  assert.equal(sellerRequests, asked, 'the seller was not asked');
  assert.equal(w.payments().length, 1);

  // A second process, later: the ledger and the kept file are all it has.
  await w.anchor.close();
  const later = await openAnchor({ env: w.env(w.signer.url), chain });
  opened.push(later);
  const replayed = await later.fetch(url, { maxAmount: '0.05', intentId: 'order-1001' });
  assert.equal(await replayed.text(), body);
  assert.equal(replayed.payment!.state, 'completed');
  assert.equal(chain.transfers, 1);
  assert.equal(signatures, 1);

  // Another intent is another payment.
  const next = await later.fetch(url, { maxAmount: '0.05', intentId: 'order-1002' });
  assert.equal(next.payment!.replayed, false);
  assert.equal(chain.transfers, 2);
});

test('two calls at once for the same purchase make one payment, with an intentId or without one', async () => {
  for (const intent of [{ intentId: 'same-moment' }, {}]) {
  const w = await world();
  const url = `${shop.origin}/report`;
  const before = { transfers: chain.transfers, signatures };
  const both = await Promise.allSettled([
    w.anchor.fetch(url, { maxAmount: '0.05', ...intent }),
    w.anchor.fetch(url, { maxAmount: '0.05', ...intent }),
  ]);
  assert.equal(chain.transfers, before.transfers + 1, JSON.stringify(intent));
  assert.equal(signatures, before.signatures + 1);
  assert.equal(w.payments().length, 1);
  // One of them has the content. The other has it too, or was told the payment exists and is not to be made again.
  const answers = both.filter((result) => result.status === 'fulfilled');
  assert.ok(answers.length >= 1);
  for (const result of both) {
    if (result.status === 'rejected') {
      assert.ok(result.reason instanceof PaymentError);
      assert.equal(result.reason.paid, true);
      assert.equal(result.reason.askAgain, 'check-status');
    }
  }
  await w.anchor.close();
  }
});

test('two calls at once with one intentId and two URLs make one payment, and only its URL gets the content', async () => {
  const w = await world();
  const [report, text] = await Promise.allSettled([
    w.anchor.fetch(`${shop.origin}/report`, { maxAmount: '0.05', intentId: 'one-key-two-urls' }),
    w.anchor.fetch(`${shop.origin}/text`, { maxAmount: '0.05', intentId: 'one-key-two-urls' }),
  ]);
  assert.equal(chain.transfers, 1);
  assert.equal(signatures, 1);
  const [payment, ...others] = w.payments();
  assert.deepEqual(others, []);
  // Whichever URL the payment is for, the other call got an error and no content.
  const paidFor = payment!.request.resource;
  const outcomes = [
    { url: `${shop.origin}/report`, result: report! },
    { url: `${shop.origin}/text`, result: text! },
  ];
  for (const { url, result } of outcomes) {
    if (url === paidFor) {
      assert.equal(result.status, 'fulfilled');
    } else {
      assert.equal(result.status, 'rejected');
      const error = (result as PromiseRejectedResult).reason;
      assert.ok(error instanceof PaymentError);
      assert.equal(error.state, 'not_paid');
      assert.equal(error.paid, false);
      assert.match(error.message, /another URL/);
    }
  }
});

test('a payment refused before anything was sent is not an attempt: the same intentId can try again and is paid', async () => {
  const w = await world();
  const url = `${shop.origin}/report`;
  await rejects(w.anchor.fetch(url, { maxAmount: '0.001', intentId: 'too-low' }), (error) => {
    assert.equal(error.state, 'rejected');
    assert.equal(error.paid, false);
    assert.equal(error.askAgain, 'safe');
    assert.match(error.askAgainNote, /[Ss]afe to ask again/);
    assert.match(error.reason ?? '', /above your maximum/);
  });
  assert.equal(chain.transfers, 0);

  // The same intent with a maximum that will do.
  const paid = await w.anchor.fetch(url, { maxAmount: '0.05', intentId: 'too-low' });
  assert.deepEqual(await paid.json(), { report: 'the answer is 42' });
  assert.equal(paid.payment!.attempt, 1, 'the refused one was not an attempt');
  assert.equal(paid.payment!.intentId, 'too-low');
  // Paid on the seller's word, or already confirmed: either way, not to be paid for again.
  assert.equal(paid.payment!.askAgain, paid.payment!.state === 'completed' ? 'done' : 'check-status');
  assert.equal(chain.transfers, 1);
  assert.deepEqual(w.payments().map((p) => [p.state, p.request.intentId]), [['rejected', 'too-low'], ['completed', 'too-low']]);
});

test('what the rule does not allow is not paid: another recipient, or more than the rule', async () => {
  const w = await world();
  await rejects(w.anchor.fetch(`${shop.origin}/pays-a-stranger`, { maxAmount: '1' }), (error) => {
    assert.equal(error.state, 'rejected');
    assert.equal(error.paid, false);
    assert.match(error.reason ?? '', /not on the allowed list/);
  });
  // 0.05 is within the caller's maximum and above the rule's 0.02 a payment.
  await rejects(w.anchor.fetch(`${shop.origin}/pricey`, { maxAmount: '1' }), (error) => {
    assert.equal(error.state, 'rejected');
    assert.match(error.reason ?? '', /per-payment limit/);
  });
  assert.equal(signatures, 0);
  assert.equal(chain.transfers, 0);
});

test('under a rule that may pay any seller: a recipient on no list is paid, and more than the rule is still refused', async () => {
  const w = await world({ rule: { anySeller: true, allowedDestinations: [] } });
  const paid = await w.anchor.fetch(`${shop.origin}/pays-a-stranger`, { maxAmount: '1' });
  assert.equal(paid.status, 200);
  assert.ok(paid.payment, 'nothing was paid');
  assert.equal(w.payments().at(-1)!.request.destination, stranger);
  assert.equal(signatures, 1);
  assert.equal(chain.transfers, 1);

  // 0.05 is within the caller's maximum and above the rule's 0.02 a payment.
  await rejects(w.anchor.fetch(`${shop.origin}/pricey`, { maxAmount: '1' }), (error) => {
    assert.equal(error.state, 'rejected');
    assert.match(error.reason ?? '', /per-payment limit/);
  });
  assert.equal(signatures, 1);
  assert.equal(chain.transfers, 1);
});

test('a large response and a response that is not JSON come back whole', async () => {
  const w = await world();
  const big = await w.anchor.fetch(`${shop.origin}/big`, { maxAmount: '0.05', intentId: 'big-one' });
  assert.deepEqual(await big.json(), { filler: BIG });
  const text = await w.anchor.fetch(`${shop.origin}/text`, { maxAmount: '0.05' });
  assert.equal(text.headers.get('content-type'), 'text/plain');
  assert.equal(await text.text(), 'plain words, paid for');
  assert.equal(chain.transfers, 2);

  // The large one again, by its key: from the file, every byte.
  const again = await w.anchor.fetch(`${shop.origin}/big`, { maxAmount: '0.05', intentId: 'big-one' });
  assert.equal((await again.text()).length, JSON.stringify({ filler: BIG }).length);
  assert.equal(chain.transfers, 2);
});

test('a kept file that was changed or removed is not handed back as the purchase, and is not paid for again', async () => {
  const w = await world();
  const url = `${shop.origin}/report`;
  const first = await w.anchor.fetch(url, { maxAmount: '0.05', intentId: 'kept' });
  const file = first.payment!.file!;

  writeFileSync(file, '{"report":"something else"}');
  await rejects(w.anchor.fetch(url, { maxAmount: '0.05', intentId: 'kept' }), (error) => {
    assert.equal(error.paid, true);
    assert.match(error.message, /not what the ledger recorded/);
    assert.match(error.message, /Paying again would pay twice/);
    assert.equal(error.file, file);
  });

  rmSync(file);
  await rejects(w.anchor.fetch(url, { maxAmount: '0.05', intentId: 'kept' }), (error) => {
    assert.equal(error.paid, true);
    assert.match(error.message, /not on disk any more/);
  });
  assert.equal(chain.transfers, 1);
  assert.equal(signatures, 1);
});

test('kept hands over what a payment bought only when the whole of it is here as recorded, and pays nothing', async () => {
  const w = await world();
  const url = `${shop.origin}/report`;
  assert.equal(await w.anchor.kept('pay_no_such_payment'), undefined, 'a reference the ledger does not hold');
  const first = await w.anchor.fetch(url, { maxAmount: '0.05', intentId: 'kept-again' });
  const body = await first.text();
  const { reference, file } = first.payment!;

  const again = await w.anchor.kept(reference);
  assert.ok(again, 'what the payment bought is on disk');
  assert.equal(await again.text(), body);
  assert.equal(again.headers.get('content-type'), first.headers.get('content-type'));
  assert.equal(again.payment!.reference, reference);
  assert.equal(again.payment!.file, file);
  assert.equal(again.payment!.replayed, true, 'nothing was paid now');
  assert.equal(chain.transfers, 1);
  assert.equal(signatures, 1);

  // It reads the ledger and the file and asks nobody, so it answers after close, with the state the last look found.
  await w.anchor.close();
  const closed = await w.anchor.kept(reference);
  assert.equal(await closed!.text(), body);
  assert.equal(closed!.payment!.state, 'completed');
  assert.equal(closed!.payment!.askAgain, 'done');

  // A file that is not what the ledger recorded, or is gone, is not handed over as the purchase.
  writeFileSync(file!, '{"report":"something else"}');
  assert.equal(await w.anchor.kept(reference), undefined);
  rmSync(file!);
  assert.equal(await w.anchor.kept(reference), undefined);
  assert.equal(chain.transfers, 1);
  assert.equal(signatures, 1);
});

test('a payment whose outcome is not known says so, is never made again, and is settled by the chain', async () => {
  const w = await world();
  const url = `${shop.origin}/report`;
  // The transfer happens, and the seller never answers.
  facilitator.mode = 'hang_after_execute';
  await rejects(w.anchor.fetch(url, { maxAmount: '0.05', intentId: 'lost-answer' }), (error) => {
    assert.equal(error.state, 'unknown');
    assert.equal(error.paid, true, 'money may have moved');
    assert.match(error.message, /Do not pay again/);
    assert.equal(error.askAgain, 'check-status');
    assert.match(error.askAgainNote, /Do not ask to pay for this again/);
  });
  assert.equal(chain.transfers, 1);
  facilitator.mode = 'ok';

  // Asked again with the same intent: no second payment, whatever state recovery has reached.
  await rejects(w.anchor.fetch(url, { maxAmount: '0.05', intentId: 'lost-answer' }), (error) => {
    assert.equal(error.paid, true);
    assert.match(error.message, /a payment for this is still in progress|paid, and the content did not arrive/);
  });
  assert.equal(chain.transfers, 1);
  assert.equal(signatures, 1);

  // The chain is asked, and says the money moved.
  await w.anchor.close();
  assert.deepEqual(w.payments().map((p) => [p.state, p.delivered]), [['completed', false]]);
  assert.equal(chain.transfers, 1);
  assert.equal(await w.anchor.kept(w.payments()[0]!.id), undefined, 'paid, and nothing of the content is here to hand over');

  // Later, with the same intent: it is known to be paid now, and the content never came.
  const later = await openAnchor({ env: w.env(w.signer.url), chain });
  opened.push(later);
  await rejects(later.fetch(url, { maxAmount: '0.05', intentId: 'lost-answer' }), (error) => {
    assert.equal(error.state, 'completed');
    assert.equal(error.paid, true);
    assert.match(error.message, /paid, and the content did not arrive. Paying again would pay twice/);
  });
  assert.equal(chain.transfers, 1);
  assert.equal(signatures, 1);
});

test('with no limit given, a paid answer is waited for until the authorisation expires: not for 30 seconds, and not until the engine gives up', async () => {
  // The seller states a validity of 3 seconds, so the payment is signed for 3.
  // Its facilitator never answers. The wrapper is given no HTTP limit, and an
  // engine limit of 12 seconds. The wait has to end when the 3 seconds do.
  const w = await world({ options: { httpTimeoutMs: undefined, submitTimeoutMs: 12_000 } });
  facilitator.mode = 'hang_before_execute';
  const started = Date.now();
  await rejects(w.anchor.fetch(`${shop.origin}/three-seconds`, { maxAmount: '0.05', intentId: 'never-answered' }), (error) => {
    assert.equal(error.state, 'unknown');
    assert.equal(error.askAgain, 'check-status');
  });
  const took = Date.now() - started;
  facilitator.mode = 'ok';
  assert.ok(took >= 1500, `the wrapper stopped waiting after ${took} ms, while the authorisation could still be used`);
  assert.ok(took < 8000, `the wrapper waited ${took} ms for an authorisation that expired after 3000`);
  assert.equal(signatures, 1);
  assert.equal(chain.transfers, 0);
});

test('a response cut short is not handed back as the purchase, and what arrived is kept', async () => {
  // A ceiling far below the size of the response.
  const w = await world({ settings: { MAX_RESPONSE_BYTES: '1000' } });
  await rejects(w.anchor.fetch(`${shop.origin}/big`, { maxAmount: '0.05', intentId: 'cut-short' }), (error) => {
    assert.equal(error.paid, true);
    assert.match(error.message, /paid, and the content is incomplete: 1000 bytes arrived/);
    assert.equal(dirname(error.file!), w.responses);
    assert.equal(readFileSync(error.file!).length, 1000);
    assert.ok(error.reference);
  });
  assert.equal(chain.transfers, 1);
  // The intent has its payment. Asking again does not pay again and does not pass the part off as the whole.
  await rejects(w.anchor.fetch(`${shop.origin}/big`, { maxAmount: '0.05', intentId: 'cut-short' }), (error) => {
    assert.equal(error.paid, true);
    assert.match(error.message, /incomplete/);
  });
  assert.equal(chain.transfers, 1);
  assert.equal(signatures, 1);
});

test('an intent that has paid is answered from the ledger with no signer running', async () => {
  const w = await world();
  const url = `${shop.origin}/report`;
  const first = await w.anchor.fetch(url, { maxAmount: '0.05', intentId: 'signer-gone' });
  const body = await first.text();
  // The signer goes away.
  w.signer.close();
  const again = await w.anchor.fetch(url, { maxAmount: '0.05', intentId: 'signer-gone' });
  assert.equal(await again.text(), body);
  assert.equal(again.payment!.replayed, true);
  assert.equal(chain.transfers, 1);
  // A new payment has nothing to sign it, and says so.
  await rejects(w.anchor.fetch(url, { maxAmount: '0.05', intentId: 'signer-gone-2' }), (error) => {
    assert.equal(error.state, 'not_paid');
    assert.equal(error.paid, false);
  });
  assert.equal(chain.transfers, 1);
});

test('close waits for the chain to be asked about what this run paid', async () => {
  // A chain that answers only when let: every read waits at a gate.
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  let waiting = 0;
  const slow = new Proxy(chain, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      return async (...args: unknown[]) => {
        waiting += 1;
        await gate;
        return (value as (...given: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  const w = await world({ options: { chain: slow } });
  const response = await w.anchor.fetch(`${shop.origin}/report`, { maxAmount: '0.05' });
  assert.equal(response.payment!.state, 'submitted', 'paid on the word of the seller; the chain has not answered');
  assert.equal(w.payments()[0]!.state, 'submitted');

  let closed = false;
  const closing = w.anchor.close().then(() => (closed = true));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(closed, false, 'close is still waiting for the chain');
  assert.ok(waiting > 0, 'the chain was asked');
  open();
  await closing;
  assert.equal(w.payments()[0]!.state, 'completed');
  assert.equal(chain.transfers, 1);
});

test('with no signer nothing is paid and nothing is recorded; a free resource still comes through', async () => {
  const at = project();
  const signer = await startSigner();
  const anchor = await openAnchor({ env: at.env(signer.url), chain });
  opened.push(anchor);
  signer.close();

  await rejects(anchor.fetch(`${shop.origin}/report`, { maxAmount: '0.05' }), (error) => {
    assert.equal(error.state, 'not_paid');
    assert.equal(error.paid, false);
    assert.equal(error.reference, undefined);
  });
  assert.equal(chain.transfers, 0);
  assert.deepEqual(Ledger.read(at.ledgerPath, networkNamed('base-sepolia')), []);
  assert.equal(await (await anchor.fetch(`${plainOrigin}/free`, { maxAmount: '0.05' })).text(), 'free words');

  // A signer that obeys another key than the rule's: the same. The first is
  // closed before this one opens, since a ledger has one writer.
  await anchor.close();
  const other = await startSigner(generateKeyPairSync('ed25519').publicKey);
  const mismatched = await openAnchor({ env: at.env(other.url), chain });
  opened.push(mismatched);
  await rejects(mismatched.fetch(`${shop.origin}/report`, { maxAmount: '0.05' }), (error) => {
    assert.equal(error.state, 'not_paid');
    assert.match(error.reason ?? '', /another key/);
  });
  assert.equal(signatures, 0);
});

test('a rule that is changed while a program runs is used for its next payment; one that cannot be used is not, and nor is the old one', async () => {
  const w = await world();
  const file = join(w.dir, '.anchor', 'policy.json');
  const first = (JSON.parse(readFileSync(file, 'utf8')) as { policy: Policy }).policy;
  const put = (over: Partial<Policy>, key = developer.privateKey) => writeFileSync(file, JSON.stringify(signPolicy({ ...first, ...over }, key)));
  const url = `${shop.origin}/pays-a-stranger`;
  await rejects(w.anchor.fetch(url, { maxAmount: '0.01', intentId: 'one' }), (error) => assert.equal(error.state, 'rejected'));

  put({ version: 2, allowedDestinations: [seller, stranger] });
  assert.equal((await w.anchor.fetch(url, { maxAmount: '0.01', intentId: 'one' })).status, 200);

  const agent = generateKeyPairSync('ed25519');
  for (const plant of [() => put({ version: 3, anySeller: true }, agent.privateKey), () => put({ version: 1, allowedDestinations: [stranger] }), () => put({ version: 3, asset: 'EURC' }), () => writeFileSync(file, '{"policy":')]) {
    plant();
    const asked = signatures;
    await rejects(w.anchor.fetch(url, { maxAmount: '0.01', intentId: 'two' }), (error) => {
      assert.match(error.message, /the rule was changed and the new one cannot be used/);
      assert.equal(error.askAgain, 'safe');
    });
    assert.equal(signatures, asked);
  }
  put({ version: 3 });
  await rejects(w.anchor.fetch(url, { maxAmount: '0.01', intentId: 'two' }), (error) => assert.equal(error.state, 'rejected'));
  assert.deepEqual(w.signer.journal.entries.map((entry) => entry.policyVersion), [2]);
});

test('a ledger has one writer: a second open on it is refused, and the first goes on paying', async () => {
  const at = project();
  const signer = await startSigner();
  const anchor = await openAnchor({ env: at.env(signer.url), chain });
  opened.push(anchor);

  // Another script, or a payment server, on the same settings.
  await assert.rejects(openAnchor({ env: at.env(signer.url), chain }), (error: Error) => {
    assert.ok(error instanceof LedgerLocked, String(error));
    assert.match(error.message, /another writer/);
    assert.match(error.message, new RegExp(`process ${process.pid}\\b`));
    return true;
  });
  assert.equal(signatures, 0);

  // The refusal changed nothing for the one that holds the ledger.
  const paid = await anchor.fetch(`${shop.origin}/report`, { maxAmount: '0.05' });
  assert.equal(paid.payment?.replayed, false);
  assert.equal(signatures, 1);
  await anchor.close();

  // Once it is closed the ledger is free, and the next writer knows what was paid.
  const next = await openAnchor({ env: at.env(signer.url), chain });
  opened.push(next);
  assert.equal(Ledger.read(at.ledgerPath, networkNamed('base-sepolia')).length, 1);
  await next.close();
});

test('it holds no key and does not open where funds are real or beside a wallet key', async () => {
  const at = project();
  const signer = await startSigner();
  const settings = at.env(signer.url);

  // Real funds are paid by the payment server only.
  const { LEDGER_PATH: _ledger, ...shared } = settings;
  for (const network of ['base-mainnet', 'polygon', 'ethereum']) {
    await assert.rejects(openAnchor({ env: { ...shared, ANCHOR_NETWORK: network, ALLOW_UNTESTED_NETWORKS: '1' }, chain }), (error: Error) => error instanceof ConfigError && /real funds are paid by the payment server only/.test(error.message), network);
  }
  // A wallet key in the settings: refused, as the server refuses it, and never repeated.
  const key = generatePrivateKey();
  for (const name of ['EVM_PRIVATE_KEY', 'EVM_PRIVATE_KEY_MAINNET']) {
    await assert.rejects(openAnchor({ env: { ...settings, [name]: key }, chain }), (error: Error) => error instanceof ConfigError && error.message.startsWith(`${name} is set`) && !error.message.includes(key.slice(2)));
  }
  // A rule that was edited after signing.
  const edited = JSON.parse(readFileSync(settings.POLICY_FILE!, 'utf8')) as { policy: Policy };
  edited.policy.maxTotal = '999999999';
  writeFileSync(settings.POLICY_FILE!, JSON.stringify(edited));
  await assert.rejects(openAnchor({ env: settings, chain }), PolicyNotUsable);
  // None of those left a ledger with a payment in it, or took a signature.
  assert.equal(signatures, 0);

  // Its own sources: nothing that turns a key into a wallet, and of the signer nothing at all.
  const src = join(import.meta.dirname, '..', 'src');
  for (const name of readdirSync(src)) {
    const source = readFileSync(join(src, name), 'utf8');
    assert.ok(!/privateKeyToAccount|viem\/accounts|openKeystore|unseal|openRuleKey|@withanchor\/signer/.test(source), `${name} could hold a key`);
  }
});

test('what it is given is checked before anything is asked of anyone', async () => {
  const w = await world();
  const url = `${shop.origin}/report`;
  const bad: Array<[unknown, unknown]> = [
    [url, { maxAmount: 0.05 }],
    [url, { maxAmount: '0.05 USDC' }],
    [url, { maxAmount: '-1' }],
    [url, { maxAmount: '0' }],
    [url, { maxAmount: '0.0000001' }],
    [url, {}],
    [url, undefined],
    [url, { maxAmount: '0.05', headers: { authorization: 'x' } }],
    [url, { maxAmount: '0.05', method: 'PUT' }],
    [url, { maxAmount: '0.05', method: 'post' }],
    [url, { maxAmount: '0.05', body: 'a body with no method' }],
    [url, { maxAmount: '0.05', method: 'GET', body: 'x' }],
    [url, { maxAmount: '0.05', method: 'POST', body: { query: 'an object' } }],
    [url, { maxAmount: '0.05', method: 'POST', body: 'x'.repeat(65_537) }],
    [url, { maxAmount: '0.05', method: 'POST', body: new Uint8Array(65_537) }],
    [url, { maxAmount: '0.05', method: 'POST', contentType: 'application/json' }],
    [url, { maxAmount: '0.05', method: 'POST', body: 'x', contentType: 'text/plain\r\nx-injected: 1' }],
    [url, { maxAmount: '0.05', intentId: '' }],
    [url, { maxAmount: '0.05', intentId: 'has a space' }],
    [url, { maxAmount: '0.05', intentId: 7 }],
    [url, { maxAmount: '0.05', intentId: 'order#2' }],
    [url, { maxAmount: '0.05', intentId: 'derived:abc' }],
    [url, { maxAmount: '0.05', idempotencyKey: 'the old name' }],
    ['file:///etc/passwd', { maxAmount: '0.05' }],
    ['not a url', { maxAmount: '0.05' }],
    [new URL(url), { maxAmount: '0.05' }],
  ];
  for (const [first, second] of bad) {
    await assert.rejects((w.anchor.fetch as (a: unknown, b: unknown) => Promise<unknown>)(first, second), TypeError, JSON.stringify([String(first), second]));
  }
  assert.equal(sellerRequests, 0);
  assert.equal(signatures, 0);
  assert.deepEqual(w.payments(), []);

  await w.anchor.close();
  await assert.rejects(w.anchor.fetch(url, { maxAmount: '0.05' }), /has been closed/);
  await w.anchor.close(); // twice is once
});

// ---------------------------------------------------------------------------
// A POST.
// ---------------------------------------------------------------------------

test('a POST is paid once and its answer comes back: the body arrives as given, and the ledger holds its hash', async () => {
  const w = await world();
  const url = `${shop.origin}/ask`;
  const question = JSON.stringify({ query: 'the weather in Addis Ababa' });

  const response = await w.anchor.fetch(url, { maxAmount: '0.05', method: 'POST', body: question });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { asked: question, type: 'application/json' });
  assert.equal(signatures, 1);
  assert.equal(chain.transfers, 1);
  const [payment] = w.payments();
  assert.equal(payment!.request.method, 'POST');
  assert.equal(payment!.request.bodySha256, createHash('sha256').update(question).digest('hex'));
  assert.ok(!readFileSync(w.ledgerPath, 'utf8').includes('Addis Ababa'), 'the body is not in the ledger');

  // Bytes are sent as they are, with the content type given. Another body is another purchase.
  const bytes = await w.anchor.fetch(url, { maxAmount: '0.05', method: 'POST', body: new Uint8Array([0, 255, 10, 13]), contentType: 'application/octet-stream' });
  assert.deepEqual(await bytes.json(), { asked: Buffer.from([0, 255, 10, 13]).toString('utf8'), type: 'application/octet-stream' });
  assert.equal(w.payments().length, 2);
  assert.notEqual(bytes.payment!.reference, response.payment!.reference);

  // One intent is one request: paid once, handed back for the same body, refused for another.
  const first = await w.anchor.fetch(url, { maxAmount: '0.05', method: 'POST', body: question, intentId: 'question-1' });
  const again = await w.anchor.fetch(url, { maxAmount: '0.05', method: 'POST', body: question, intentId: 'question-1' });
  assert.equal(again.payment!.reference, first.payment!.reference);
  assert.deepEqual(await again.json(), { asked: question, type: 'application/json' });
  assert.equal(signatures, 3);
  const before = sellerRequests;
  for (const other of [{ method: 'POST' as const, body: '{"query":"something else"}' }, {}]) {
    await rejects(w.anchor.fetch(url, { maxAmount: '0.05', intentId: 'question-1', ...other }), (error) => {
      assert.equal(error.paid, false);
      assert.match(error.message, /another request to this URL/);
    });
  }
  assert.equal(sellerRequests, before, 'the seller was not asked anything');
  assert.equal(signatures, 3);
});

test('a POST above the amount that needs a person: the error has the command, which asks for the body in a file', async () => {
  const w = await world({ rule: { approveAbove: '5000' } });
  const url = `${shop.origin}/ask`;
  await rejects(w.anchor.fetch(url, { maxAmount: '0.05', method: 'POST', body: 'a question' }), (error) => {
    assert.match(error.approveWith ?? '', /^npx @withanchor\/cli approve [0-9a-f-]{36} --data-file FILE$/);
    assert.ok(!error.message.includes('a question'));
  });
  await rejects(w.anchor.fetch(url, { maxAmount: '0.05', method: 'POST' }), (error) => assert.match(error.approveWith ?? '', /^npx @withanchor\/cli approve [0-9a-f-]{36}$/));
  assert.equal(signatures, 0);
});

test('a POST that asks for no payment is sent once, with its body, and comes back as it is; a redirect is not followed for it', async () => {
  const w = await world();
  const free = await w.anchor.fetch(`${plainOrigin}/echo`, { maxAmount: '0.05', method: 'POST', body: 'plain words', contentType: 'text/plain' });
  assert.deepEqual(await free.json(), { method: 'POST', type: 'text/plain', body: 'plain words' });
  assert.equal(free.payment, undefined);
  assert.equal(plainRequests, 1);

  // Followed, the body would go to an address the caller never named.
  const moved = await w.anchor.fetch(`${plainOrigin}/moved`, { maxAmount: '0.05', method: 'POST', body: 'plain words' });
  assert.equal(moved.status, 307);
  assert.equal(plainRequests, 2, 'the redirect was not followed');
  // For a GET it is, as before.
  const got = await w.anchor.fetch(`${plainOrigin}/moved`, { maxAmount: '0.05' });
  assert.deepEqual(await got.json(), { method: 'GET', body: '' });
  assert.equal(signatures, 0);
  assert.deepEqual(w.payments(), []);
});

test('an intent that paid for a POST is not used for a GET of the same URL: it throws, unpaid, and the seller is not asked', async () => {
  const at = project();
  const url = `${shop.origin}/report`;
  // A program that uses the engine on this ledger paid for a POST to this URL, and that payment failed.
  // Its body was not the one this call gives: this call gives none.
  const ledger = new Ledger(at.ledgerPath, networkNamed('base-sepolia'));
  const id = randomUUID();
  ledger.create(id, { idempotencyKey: 'order-post', agentId: 'script', destination: seller, amount: '10000', asset: 'USDC', resource: url, maxAmount: '10000', intentId: 'order-post', method: 'POST', bodySha256: 'ab'.repeat(32) });
  ledger.transition(id, 'authorized', 'reported', { policyId: 'pol_script', policyVersion: 1 });
  ledger.transition(id, 'submitting', 'reported', { provider: 'x402', providerContext: { maxValiditySeconds: 60, payer: seller } });
  ledger.transition(id, 'unknown', 'reported', { note: 'no answer' });
  ledger.transition(id, 'failed', 'verified', { note: 'the authorisation expired unused' });
  ledger.close();

  const signer = await startSigner();
  const anchor = await openAnchor({ env: at.env(signer.url), chain, httpTimeoutMs: 2000, submitTimeoutMs: 1500 });
  opened.push(anchor);
  sellerRequests = 0;
  // After a failed attempt the next call would be the retry. It is not: a GET is not what this intent tried to buy.
  await rejects(anchor.fetch(url, { maxAmount: '0.05', intentId: 'order-post' }), (error) => {
    assert.equal(error.state, 'not_paid');
    assert.equal(error.paid, false);
    assert.match(error.message, /another request to this URL/);
    assert.equal(error.reference, id);
  });
  assert.equal(sellerRequests, 0, 'the seller was not asked anything');
  assert.equal(chain.transfers, 0);
  assert.equal(signatures, 0);
});
