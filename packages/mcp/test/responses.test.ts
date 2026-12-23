/**
 * What was paid for is kept. The whole paid response is written to disk as
 * it arrives, under a name the seller has no say in, and the caller is never
 * handed a cut piece of it as if it were the response.
 *
 * Real in these tests: the payment service, the engine, the ledger, the x402
 * adapter, the HTTP exchange with the official seller middleware, the files
 * on disk. Faked: the facilitator and the chain. No network is touched.
 */
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger, signPolicy, type SignedPolicy } from '@withanchor/core';
import { networkNamed, type TypedDataSigner } from '@withanchor/x402';
import { FakeChain, FakeFacilitator, NETWORK, startSeller, USDC, type Seller } from '@withanchor/x402/testing';
import {
  DEFAULT_CEILING_BYTES,
  DEFAULT_INLINE_BYTES,
  fileNameFor,
  keepResponse,
  keptFileFor,
  loadConfig,
  callTool,
  PaymentService,
  readKept,
  toolDefinitions,
  type PaymentServiceOptions,
} from '../src/index.ts';

const buyer = privateKeyToAccount(generatePrivateKey());
const seller = privateKeyToAccount(generatePrivateKey()).address;
const developer = generateKeyPairSync('ed25519');

const SMALL = { report: 'the answer is 42' };
const BIG = { filler: 'x'.repeat(200_000), tail: 'the last word' };
const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
/** How much of BIG the seller at `/cut` sends before its connection goes away. Less than the inline limit. */
const CUT_AT = 5_000;
/** Long enough for what was sent to be read before the connection is dropped. */
const DROP_AFTER_MS = 100;
/** Paths whose connection the seller really did drop. */
let drops: string[] = [];

/**
 * Drop the connection a little after the response's last write has gone out.
 * The socket is taken now: by the time `finish` is heard the response has let
 * go of it, and a drop through `res.socket` would do nothing.
 */
function dropAfterSending(res: ServerResponse, path: string): void {
  const socket = res.socket;
  res.on('finish', () =>
    setTimeout(() => {
      if (!socket || socket.destroyed) return;
      socket.destroy();
      drops.push(path);
    }, DROP_AFTER_MS),
  );
}

let chain: FakeChain;
let facilitator: FakeFacilitator;
let shop: Seller;
let signatures = 0;
/** Requests that carried a payment, by path. */
let paidRequests: string[] = [];

const signer: TypedDataSigner = {
  address: buyer.address,
  signTypedData: (args) => {
    signatures += 1;
    return buyer.signTypedData(args);
  },
};

const countingFetch: typeof fetch = (input, init) => {
  const headers = new Headers(init?.headers);
  if (headers.has('PAYMENT-SIGNATURE')) paidRequests.push(new URL(String(input)).pathname);
  return fetch(input, init);
};

before(async () => {
  chain = new FakeChain();
  facilitator = new FakeFacilitator(chain);
  shop = await startSeller(facilitator, [
    { path: '/small', price: '$0.01', payTo: seller, body: SMALL },
    { path: '/big', price: '$0.01', payTo: seller, body: BIG },
    {
      // A seller that tries to say where its answer should be kept.
      path: '/named',
      price: '$0.01',
      payTo: seller,
      body: null,
      respond: (res) => {
        res.setHeader('Content-Type', 'application/json; name="..\\\\..\\\\evil.cmd"; filename=../../evil.sh');
        res.setHeader('Content-Disposition', 'attachment; filename="../../../evil.sh"; filename*=UTF-8\'\'..%2F..%2Fevil.sh');
        res.setHeader('X-Filename', '/etc/cron.d/evil');
        res.setHeader('Content-Location', '../../evil.json');
        res.end(JSON.stringify(SMALL));
      },
    },
    {
      // A content type that is a path.
      path: '/odd-type',
      price: '$0.01',
      payTo: seller,
      body: null,
      respond: (res) => {
        res.setHeader('Content-Type', '../../../evil/sh');
        res.end('#!/bin/sh\necho paid\n');
      },
    },
    {
      path: '/words',
      price: '$0.01',
      payTo: seller,
      body: null,
      respond: (res) => {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end('plain words');
      },
    },
    {
      // A seller that is paid, promises the whole body, sends the start of it, and then its connection drops.
      path: '/cut',
      price: '$0.01',
      payTo: seller,
      body: null,
      respond: (res) => {
        const whole = Buffer.from(JSON.stringify(BIG));
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Content-Length', String(whole.length));
        dropAfterSending(res, '/cut');
        res.end(whole.subarray(0, CUT_AT));
      },
    },
    {
      // The same, but the connection drops before any of the body is sent.
      path: '/cut-at-once',
      price: '$0.01',
      payTo: seller,
      body: null,
      respond: (res) => {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Content-Length', String(Buffer.byteLength(JSON.stringify(BIG))));
        dropAfterSending(res, '/cut-at-once');
        res.end();
      },
    },
  ]);
});

after(() => shop.close());

beforeEach(() => {
  facilitator.mode = 'ok';
  facilitator.verifyCalls = 0;
  facilitator.settleCalls = 0;
  chain.transfers = 0;
  chain.now = Math.floor(Date.now() / 1000);
  signatures = 0;
  paidRequests = [];
  drops = [];
});

const rule = (): SignedPolicy =>
  signPolicy(
    {
      id: 'pol_agent',
      version: 1,
      agentId: 'agent',
      asset: 'USDC',
      maxPerPayment: '20000',
      maxTotal: '1000000',
      allowedDestinations: [seller],
      notBefore: '2026-01-01T00:00:00Z',
      expiresAt: '2100-01-01T00:00:00Z',
    },
    developer.privateKey,
  );

/** A service with a folder of its own: `root` holds the ledger and the `responses` folder and nothing else. */
function world(over: Partial<PaymentServiceOptions> = {}, root = mkdtempSync(join(tmpdir(), 'kept-'))) {
  const ledgerPath = join(root, 'mcp.ledger.jsonl');
  const responsesDir = join(root, 'responses');
  const ledger = new Ledger(ledgerPath);
  const service = new PaymentService({
    signer,
    chain,
    ledger,
    developerPublicKey: developer.publicKey,
    signedPolicy: rule(),
    network: NETWORK,
    asset: USDC,
    assetLabel: 'USDC',
    decimals: 6,
    fetch: countingFetch,
    httpTimeoutMs: 2000,
    submitTimeoutMs: 4000,
    recoverEveryMs: 0,
    responsesDir,
    log: () => {},
    ...over,
  });
  return { root, ledger, ledgerPath, responsesDir, service };
}

/** Every file under a folder, as paths relative to it, with forward slashes. */
function filesUnder(dir: string, prefix = ''): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? filesUnder(join(dir, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`],
  );
}

const deliveryLine = (ledgerPath: string) =>
  readFileSync(ledgerPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((event) => event.kind === 'delivery');

// ---------------------------------------------------------------------------
// Under the limit
// ---------------------------------------------------------------------------

test('a body under the limit comes back inline and is also saved; the hashes match', async () => {
  const { service, ledger, ledgerPath, responsesDir } = world();
  const answer = await service.pay(`${shop.origin}/small`, '0.02');
  const body = JSON.stringify(SMALL);

  assert.equal(answer.state, 'submitted');
  assert.equal(answer.delivered, true);
  assert.equal(answer.content, body, 'the whole body, inline');
  assert.equal(answer.truncated, false);
  assert.equal(answer.incomplete, undefined);
  assert.equal(answer.preview, undefined, 'a whole body needs no preview');
  assert.equal(answer.bytes, Buffer.byteLength(body));
  assert.equal(answer.content_type, 'application/json');
  assert.equal(answer.sha256, sha256(body));

  // Saved too, before the answer was given, under the payment's reference.
  assert.equal(answer.file, resolve(responsesDir, `${answer.reference}.json`));
  assert.equal(readFileSync(answer.file!, 'utf8'), body);
  assert.equal(sha256(readFileSync(answer.file!)), answer.sha256);
  assert.deepEqual(filesUnder(responsesDir), [`${answer.reference}.json`]);

  // The ledger says what arrived, and holds none of it.
  const lines = deliveryLine(ledgerPath);
  assert.equal(lines.length, 1);
  assert.deepEqual(lines[0].delivery, { bytes: Buffer.byteLength(body), sha256: sha256(body), complete: true });
  assert.equal(lines[0].source, 'reported');
  assert.ok(!readFileSync(ledgerPath, 'utf8').includes('the answer is 42'), 'no content in the ledger');
  assert.deepEqual(ledger.get(answer.reference!)!.delivery, lines[0].delivery);
  assert.equal(chain.transfers, 1);
});

test('a small body that is not JSON is saved under its own kind of name', async () => {
  const { service, responsesDir } = world();
  const answer = await service.pay(`${shop.origin}/words`, '0.02');
  assert.equal(answer.content, 'plain words');
  assert.equal(answer.content_type, 'text/plain');
  assert.equal(answer.file, resolve(responsesDir, `${answer.reference}.txt`));
  assert.equal(readFileSync(answer.file!, 'utf8'), 'plain words');
});

// ---------------------------------------------------------------------------
// Over the limit
// ---------------------------------------------------------------------------

test('a body over the limit: the file holds every byte, and the answer carries the path, size and hash with a preview marked as one', async () => {
  const { service, ledgerPath, responsesDir } = world({ maxContentBytes: 1000 });
  const answer = await service.pay(`${shop.origin}/big`, '0.02');
  const body = JSON.stringify(BIG);

  assert.equal(answer.state, 'submitted');
  assert.equal(answer.delivered, true);
  assert.equal(answer.truncated, true);
  assert.equal(answer.content, undefined, 'a cut piece is never handed over as the response');
  assert.equal(answer.incomplete, undefined, 'all of it arrived');
  assert.equal(answer.bytes, Buffer.byteLength(body));
  assert.equal(answer.content_type, 'application/json');
  assert.equal(answer.sha256, sha256(body));

  // Every byte, on disk, and it parses.
  assert.equal(answer.file, resolve(responsesDir, `${answer.reference}.json`));
  assert.equal(statSync(answer.file!).size, Buffer.byteLength(body));
  assert.deepEqual(JSON.parse(readFileSync(answer.file!, 'utf8')), BIG);
  assert.equal(sha256(readFileSync(answer.file!)), answer.sha256);

  // The inline part is a preview and says so.
  assert.equal(typeof answer.preview, 'string');
  assert.ok(answer.preview!.length > 0 && answer.preview!.length <= 1000);
  assert.ok(body.startsWith(answer.preview!), 'the preview is the start of the body');
  assert.match(answer.preview_note!, /preview/i);
  assert.match(answer.preview_note!, /not the response/i);
  assert.match(answer.note, /file/i);
  assert.match(answer.note, /pay(ing)? again/i);
  assert.ok(JSON.stringify(answer).length < 3000, 'the whole answer stays small');

  assert.deepEqual(deliveryLine(ledgerPath)[0].delivery, { bytes: Buffer.byteLength(body), sha256: sha256(body), complete: true });
  assert.ok(!readFileSync(ledgerPath, 'utf8').includes('the last word'), 'no content in the ledger');
  assert.equal(chain.transfers, 1);
});

test('with the default limit, the same holds: 16 kB inline at most, the rest in the file', async () => {
  const { service } = world();
  const answer = await service.pay(`${shop.origin}/big`, '0.02');
  assert.equal(answer.truncated, true);
  assert.equal(answer.content, undefined);
  assert.equal(answer.bytes, Buffer.byteLength(JSON.stringify(BIG)));
  assert.deepEqual(JSON.parse(readFileSync(answer.file!, 'utf8')), BIG);
  assert.equal(DEFAULT_INLINE_BYTES, 16 * 1024);
});

// ---------------------------------------------------------------------------
// Over the ceiling
// ---------------------------------------------------------------------------

test('a body over the ceiling: reading stops, what arrived is kept, incomplete is reported, and the payment is unaffected', async () => {
  const { service, ledger, ledgerPath, responsesDir } = world({ maxContentBytes: 1000, maxResponseBytes: 50_000 });
  const answer = await service.pay(`${shop.origin}/big`, '0.02');
  const body = Buffer.from(JSON.stringify(BIG));

  assert.equal(answer.state, 'submitted', 'the payment is what it would have been');
  assert.equal(answer.delivered, true);
  assert.equal(answer.incomplete, true);
  assert.equal(answer.bytes_received, 50_000);
  assert.equal(answer.bytes, undefined, 'the full size is not known');
  assert.equal(answer.truncated, true);
  assert.equal(answer.content, undefined);
  assert.match(answer.note, /stopped/i);
  assert.match(answer.note, /pay(ing)? again/i);

  // What arrived was kept: the first 50 000 bytes, and no more.
  assert.equal(answer.file, resolve(responsesDir, `${answer.reference}.json`));
  const kept = readFileSync(answer.file!);
  assert.equal(kept.length, 50_000);
  assert.ok(kept.equals(body.subarray(0, 50_000)));
  assert.equal(answer.sha256, sha256(kept), 'the hash is of what was kept');
  assert.deepEqual(deliveryLine(ledgerPath)[0].delivery, { bytes: 50_000, sha256: sha256(kept), complete: false });

  // Nothing crashed, and the money side goes on as usual.
  const payment = ledger.get(answer.reference!)!;
  await service.recover();
  assert.equal(payment.state, 'completed');
  assert.equal(payment.submissions, 1);
  assert.equal(chain.transfers, 1);
  assert.equal(DEFAULT_CEILING_BYTES, 10 * 1024 * 1024);
});

// ---------------------------------------------------------------------------
// The connection drops part-way
// ---------------------------------------------------------------------------

/** Timeouts no test here waits out: a read that ends was ended by the seller. */
const PATIENT = { httpTimeoutMs: 20_000, submitTimeoutMs: 30_000 };

test('the connection drops part-way through the body after payment: what arrived is kept and reported as incomplete, and nothing is paid again', async () => {
  // The default inline limit: the piece that arrives would fit inside it. The
  // timeouts are far longer than the test, so only the drop can end the read.
  const first = world(PATIENT);
  const answer = await first.service.pay(`${shop.origin}/cut`, '0.02');
  const arrived = Buffer.from(JSON.stringify(BIG)).subarray(0, CUT_AT);
  assert.ok(CUT_AT < DEFAULT_INLINE_BYTES);
  assert.deepEqual(drops, ['/cut'], 'the seller dropped the connection, and that is what ended the read');

  // The payment is what it would have been.
  assert.equal(answer.state, 'submitted');
  assert.equal(answer.delivered, true);

  // The answer says it is not all of it, and does not hand the piece over as the response.
  assert.equal(answer.incomplete, true);
  assert.equal(answer.bytes_received, CUT_AT);
  assert.equal(answer.bytes, undefined, 'the full size is not known');
  assert.equal(answer.truncated, true);
  assert.equal(answer.content, undefined, 'a cut piece is never handed over as the response, however small');
  assert.equal(answer.content_type, 'application/json');
  assert.ok(arrived.toString().startsWith(answer.preview!) && answer.preview!.length > 0);
  assert.match(answer.preview_note!, /not the response/i);
  assert.match(answer.note, /incomplete/i);
  assert.match(answer.note, /stopped arriving/i);
  assert.match(answer.note, /pay(ing)? again/i);

  // The bytes that arrived are in the file: those, and no more.
  assert.equal(answer.file, resolve(first.responsesDir, `${answer.reference}.json`));
  const kept = readFileSync(answer.file!);
  assert.ok(kept.equals(arrived), `the file holds ${kept.length} bytes`);
  assert.equal(answer.sha256, sha256(arrived), 'the hash is of what was kept');
  assert.deepEqual(filesUnder(first.responsesDir), [`${answer.reference}.json`]);

  // The ledger's delivery line says it was not complete, and holds none of it.
  const lines = deliveryLine(first.ledgerPath);
  assert.equal(lines.length, 1);
  assert.deepEqual(lines[0].delivery, { bytes: CUT_AT, sha256: sha256(arrived), complete: false });
  assert.equal(lines[0].source, 'reported');
  assert.ok(!readFileSync(first.ledgerPath, 'utf8').includes('xxxxxxxx'), 'no content in the ledger');

  // The money side goes on as usual.
  await first.service.recover();
  const payment = first.ledger.get(answer.reference!)!;
  assert.equal(payment.state, 'completed');
  assert.equal(payment.submissions, 1);
  assert.equal(chain.transfers, 1);
  first.service.stop();
  first.ledger.close();

  // And nothing is paid again for the rest, now or after a restart.
  const again = world(PATIENT, first.root);
  await again.service.start();
  await again.service.recover();
  again.service.stop();
  const after = again.ledger.get(answer.reference!)!;
  assert.equal(after.state, 'completed');
  assert.equal(after.submissions, 1, 'I3');
  assert.equal(after.delivered, true);
  assert.deepEqual(after.delivery, { bytes: CUT_AT, sha256: sha256(arrived), complete: false });
  assert.deepEqual(paidRequests, ['/cut'], 'the seller was sent one paid request, ever');
  assert.equal(signatures, 1, 'one signature');
  assert.equal(facilitator.settleCalls, 1);
  assert.equal(chain.transfers, 1);
  assert.ok(readFileSync(answer.file!).equals(arrived), 'and the file is as it was');
  assert.deepEqual(filesUnder(again.responsesDir), [`${answer.reference}.json`]);
});

test('the connection drops before any of the body arrives: paid, not delivered, no file, and nothing is paid again', async () => {
  const { service, ledger, ledgerPath, responsesDir } = world(PATIENT);
  const answer = await service.pay(`${shop.origin}/cut-at-once`, '0.02');
  assert.deepEqual(drops, ['/cut-at-once']);

  assert.equal(answer.state, 'submitted', 'the payment is what it would have been');
  assert.equal(answer.delivered, false);
  assert.equal(answer.content, undefined);
  assert.equal(answer.file, undefined);
  assert.equal(answer.preview, undefined);
  assert.match(answer.note, /did not arrive/i);
  assert.match(answer.note, /pay(ing)? again/i);

  // Nothing arrived, so nothing is kept and no delivery is recorded.
  assert.deepEqual(filesUnder(responsesDir), [], 'no empty file is left under the payment\'s name');
  assert.deepEqual(deliveryLine(ledgerPath), []);

  await service.recover();
  const payment = ledger.get(answer.reference!)!;
  assert.equal(payment.state, 'completed');
  assert.equal(payment.submissions, 1);
  assert.equal(payment.delivered, false);
  assert.deepEqual(paidRequests, ['/cut-at-once']);
  assert.equal(signatures, 1);
  assert.equal(chain.transfers, 1);
});

test('a body that fails part-way is kept as far as it came; one that fails before its first byte leaves nothing', async () => {
  const failing = (pieces: string[]) => {
    let next = 0;
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (next < pieces.length) controller.enqueue(new TextEncoder().encode(pieces[next++]!));
          else controller.error(new TypeError('terminated'));
        },
      }),
      { headers: { 'Content-Type': 'text/plain' } },
    );
  };

  const dir = mkdtempSync(join(tmpdir(), 'kept-part-'));
  const part = await keepResponse(failing(['one ', 'two ']), { dir, reference: 'ref-part-1', inlineBytes: 100, ceilingBytes: 1000 });
  assert.equal(part.complete, false);
  assert.equal(part.bytes, 8);
  assert.equal(part.sha256, sha256('one two '));
  assert.equal(part.saveError, undefined);
  assert.equal(readFileSync(part.file!, 'utf8'), 'one two ');
  assert.equal(part.head.toString(), 'one two ');

  await assert.rejects(keepResponse(failing([]), { dir, reference: 'ref-part-2', inlineBytes: 100, ceilingBytes: 1000 }), /terminated/);
  assert.deepEqual(filesUnder(dir), ['ref-part-1.txt'], 'nothing is left for the one of which nothing arrived');
});

test('over a real connection: pieces that came before a drop are kept, and so are those that came before a stall was given up on', async () => {
  const one = Buffer.alloc(4000, 'a');
  const two = Buffer.alloc(4000, 'b');
  let stall = false;
  const server = createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/plain');
    res.setHeader('Content-Length', '200000');
    const socket = res.socket;
    res.write(one);
    // The second piece a moment later, and then: nothing more, or no connection.
    setTimeout(() => res.write(two, () => setTimeout(() => (stall ? undefined : socket?.destroy()), DROP_AFTER_MS)), 30);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', () => done(null)));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const dir = mkdtempSync(join(tmpdir(), 'kept-wire-'));
  const both = Buffer.concat([one, two]);
  try {
    const dropped = await keepResponse(await fetch(origin), { dir, reference: 'ref-dropped', inlineBytes: 100, ceilingBytes: 1_000_000 });
    assert.equal(dropped.complete, false);
    assert.equal(dropped.bytes, 8000);
    assert.ok(readFileSync(dropped.file!).equals(both));
    assert.equal(dropped.sha256, sha256(both));

    stall = true;
    const stalled = await keepResponse(await fetch(origin, { signal: AbortSignal.timeout(1000) }), {
      dir,
      reference: 'ref-stalled',
      inlineBytes: 100,
      ceilingBytes: 1_000_000,
    });
    assert.equal(stalled.complete, false);
    assert.equal(stalled.bytes, 8000);
    assert.ok(readFileSync(stalled.file!).equals(both));
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

// ---------------------------------------------------------------------------
// Where the file goes
// ---------------------------------------------------------------------------

test('a file name or path the seller sends in its headers has no effect on where the file is written', async () => {
  const { root, service, responsesDir } = world();
  const named = await service.pay(`${shop.origin}/named`, '0.02');
  const odd = await service.pay(`${shop.origin}/odd-type`, '0.02');

  assert.equal(named.delivered, true);
  assert.equal(named.file, resolve(responsesDir, `${named.reference}.json`), 'the reference, and the kind of content from a fixed list');
  assert.equal(named.content_type, 'application/json');
  assert.equal(odd.delivered, true);
  assert.equal(odd.file, resolve(responsesDir, `${odd.reference}.bin`), 'a content type that is not one is not used');
  assert.equal(odd.content_type, 'application/octet-stream');
  assert.equal(readFileSync(odd.file!, 'utf8'), '#!/bin/sh\necho paid\n');

  // Two files, in the one folder, and nothing anywhere else under the root
  // but the ledger and the lock its one writer holds while it is open.
  assert.deepEqual(filesUnder(root).sort(), ['mcp.ledger.jsonl', 'mcp.ledger.jsonl.lock', `responses/${named.reference}.json`, `responses/${odd.reference}.bin`].sort());
  for (const name of filesUnder(root)) assert.ok(!/evil|cron/.test(name), name);
  for (const answer of [named, odd]) assert.ok(!/evil|cron/.test(JSON.stringify({ file: answer.file, type: answer.content_type })));
});

test('the file name comes from the reference and a fixed list of kinds, whatever either holds', () => {
  const id = '3f2b6c1e-8d4a-4b7f-9a10-5c2e7d9f0b61';
  assert.equal(fileNameFor(id, 'application/json'), `${id}.json`);
  assert.equal(fileNameFor(id, 'application/problem+json'), `${id}.json`);
  assert.equal(fileNameFor(id, 'text/html'), `${id}.html`);
  assert.equal(fileNameFor(id, 'image/png'), `${id}.png`);
  assert.equal(fileNameFor(id, 'application/x-sh'), `${id}.bin`, 'not on the list');
  assert.equal(fileNameFor(id, '../../x'), `${id}.bin`);
  // A reference that is not a plain identifier is never used as a name itself.
  for (const reference of ['../../evil', 'a/b', 'a\\b', 'con', '', '.', '..', 'x'.repeat(300), 'a b', 'a:b', 'nul.txt']) {
    const name = fileNameFor(reference, 'application/json');
    assert.match(name, /^[A-Za-z0-9][A-Za-z0-9_-]*\.json$/, JSON.stringify(reference));
    assert.ok(name.length < 100);
  }
});

test('a saved response is never written over', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kept-once-'));
  const first = await keepResponse(new Response('first'), { dir, reference: 'ref-1', inlineBytes: 100, ceilingBytes: 1000 });
  assert.equal(readFileSync(first.file!, 'utf8'), 'first');
  const second = await keepResponse(new Response('second'), { dir, reference: 'ref-1', inlineBytes: 100, ceilingBytes: 1000 });
  assert.equal(second.file, undefined, 'not saved over the first');
  assert.match(second.saveError!, /./);
  assert.equal(readFileSync(first.file!, 'utf8'), 'first');
  assert.equal(second.head.toString(), 'second', 'what arrived is still in hand');
});

test('an answer fetched again is kept whole beside a partial file, which is not written over; the whole one is the one read back', async () => {
  const cut = (pieces: string[]) => {
    let next = 0;
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (next < pieces.length) controller.enqueue(new TextEncoder().encode(pieces[next++]!));
          else controller.error(new TypeError('terminated'));
        },
      }),
      { headers: { 'Content-Type': 'text/plain' } },
    );
  };
  const text = (body: string) => new Response(body, { headers: { 'Content-Type': 'text/plain' } });
  const dir = mkdtempSync(join(tmpdir(), 'kept-again-'));
  const options = { dir, reference: 'pay_again_0001', inlineBytes: 100, ceilingBytes: 1000 };

  // The payment's own answer, cut short.
  const partial = await keepResponse(cut(['one ', 'two ']), options);
  assert.equal(partial.complete, false);
  assert.equal(keptFileFor(dir, 'pay_again_0001'), partial.file);

  // Fetched again and cut short again: nothing new is kept, and no unfinished file is left.
  const cutAgain = await keepResponse(cut(['one ']), { ...options, again: true });
  assert.equal(cutAgain.complete, false);
  assert.equal(cutAgain.file, undefined);
  assert.match(cutAgain.saveError!, /incomplete again/);
  assert.deepEqual(filesUnder(dir), ['pay_again_0001.txt']);
  assert.equal(readFileSync(partial.file!, 'utf8'), 'one two ');

  // Fetched again, whole: kept beside the partial file under a name of its own.
  const whole = await keepResponse(text('one two three'), { ...options, again: true });
  assert.equal(whole.complete, true);
  assert.equal(whole.saveError, undefined);
  assert.equal(whole.sha256, sha256('one two three'));
  assert.deepEqual(filesUnder(dir), ['pay_again_0001.complete.txt', 'pay_again_0001.txt']);
  assert.equal(whole.file, resolve(dir, 'pay_again_0001.complete.txt'));
  assert.equal(readFileSync(partial.file!, 'utf8'), 'one two ', 'the partial file is as it was');
  assert.equal(readFileSync(whole.file!, 'utf8'), 'one two three');
  assert.equal(keptFileFor(dir, 'pay_again_0001'), whole.file, 'the whole one is the one read back');
  assert.equal(readKept(keptFileFor(dir, 'pay_again_0001')!, 0, 100, true).bytes.toString(), 'one two three');

  // And the whole one is never written over either.
  const third = await keepResponse(text('something else'), { ...options, again: true });
  assert.equal(third.file, undefined);
  assert.match(third.saveError!, /./);
  assert.deepEqual(filesUnder(dir), ['pay_again_0001.complete.txt', 'pay_again_0001.txt']);
  assert.equal(readFileSync(whole.file!, 'utf8'), 'one two three');

  // With nothing kept yet, an answer fetched again is kept under the payment's plain name, as any paid answer is.
  const fresh = await keepResponse(text('all of it'), { ...options, reference: 'pay_again_0002', again: true });
  assert.equal(fresh.file, resolve(dir, 'pay_again_0002.txt'));
  assert.equal(readFileSync(fresh.file!, 'utf8'), 'all of it');
  // Another payment's reference that begins the same way is not taken for it.
  assert.equal(keptFileFor(dir, 'pay_again_000'), undefined);
});

// ---------------------------------------------------------------------------
// The disk fails
// ---------------------------------------------------------------------------

test('the disk write fails: the payment is still recorded correctly, and the answer says the content could not be saved', async () => {
  // A folder that cannot be made: its parent is a file.
  const root = mkdtempSync(join(tmpdir(), 'kept-nodisk-'));
  writeFileSync(join(root, 'in-the-way'), 'a file, not a folder');
  const responsesDir = join(root, 'in-the-way', 'responses');
  const { service, ledger, ledgerPath } = world({ responsesDir, maxContentBytes: 1000 }, root);

  // Small: it still comes back whole, inline.
  const small = await service.pay(`${shop.origin}/small`, '0.02');
  assert.equal(small.state, 'submitted');
  assert.equal(small.delivered, true);
  assert.equal(small.content, JSON.stringify(SMALL));
  assert.equal(small.content_saved, false);
  assert.match(small.save_error!, /./);
  assert.equal(small.file, undefined);
  assert.match(small.note, /could not be saved/i);

  // Large: there is no file to point at, and the answer says so instead of pretending.
  const big = await service.pay(`${shop.origin}/big`, '0.02');
  assert.equal(big.state, 'submitted');
  assert.equal(big.delivered, true);
  assert.equal(big.truncated, true);
  assert.equal(big.content, undefined);
  assert.equal(big.content_saved, false);
  assert.equal(big.file, undefined);
  assert.match(big.note, /could not be saved/i);
  assert.match(big.note, /pay(ing)? again/i);
  assert.equal(big.sha256, sha256(JSON.stringify(BIG)), 'what arrived was still measured');

  // The ledger has both payments and both deliveries, as they were.
  assert.deepEqual(
    deliveryLine(ledgerPath).map((line) => line.delivery),
    [
      { bytes: Buffer.byteLength(JSON.stringify(SMALL)), sha256: sha256(JSON.stringify(SMALL)), complete: true },
      { bytes: Buffer.byteLength(JSON.stringify(BIG)), sha256: sha256(JSON.stringify(BIG)), complete: true },
    ],
  );
  await service.recover();
  for (const answer of [small, big]) {
    const payment = ledger.get(answer.reference!)!;
    assert.equal(payment.state, 'completed');
    assert.equal(payment.submissions, 1);
  }
  assert.equal(chain.transfers, 2, 'one transfer for each payment, no more');
  assert.equal(readFileSync(join(root, 'in-the-way'), 'utf8'), 'a file, not a folder');
});

// ---------------------------------------------------------------------------
// Never paid twice for it
// ---------------------------------------------------------------------------

test('a payment whose content was saved is never paid again to fetch it', async () => {
  const first = world({ maxContentBytes: 1000 });
  const answer = await first.service.pay(`${shop.origin}/big`, '0.02');
  assert.equal(answer.truncated, true);
  const saved = readFileSync(answer.file!);
  assert.deepEqual(paidRequests, ['/big']);
  first.service.stop();
  first.ledger.close();

  // The server starts again on the same ledger and the same folder, and recovers.
  const again = world({ maxContentBytes: 1000 }, first.root);
  await again.service.start();
  await again.service.recover();
  again.service.stop();

  const payment = again.ledger.get(answer.reference!)!;
  assert.equal(payment.state, 'completed');
  assert.equal(payment.submissions, 1, 'I3');
  assert.equal(payment.delivered, true);
  assert.deepEqual(payment.delivery, { bytes: saved.length, sha256: sha256(saved), complete: true });
  assert.deepEqual(paidRequests, ['/big'], 'the seller was sent one paid request, ever');
  assert.equal(signatures, 1, 'one signature');
  assert.equal(facilitator.settleCalls, 1);
  assert.equal(chain.transfers, 1);
  assert.ok(readFileSync(answer.file!).equals(saved), 'and the file is as it was');
  assert.deepEqual(filesUnder(again.responsesDir), [`${answer.reference}.json`]);
});

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

test('the inline limit and the ceiling are settings, with defaults of 16 kB and 10 MB', () => {
  const base = { POLICY_FILE: 'p.json', POLICY_PUBLIC_KEY_FILE: 'k.pem' };
  const plain = loadConfig(base);
  assert.equal(plain.maxContentBytes, 16 * 1024);
  assert.equal(plain.maxResponseBytes, 10 * 1024 * 1024);
  assert.equal(plain.responsesDir, join('.anchor', 'responses'));

  const set = loadConfig({ ...base, MAX_CONTENT_BYTES: '4096', MAX_RESPONSE_BYTES: '2000000' });
  assert.equal(set.maxContentBytes, 4096);
  assert.equal(set.maxResponseBytes, 2_000_000);

  for (const bad of ['0', '-1', 'ten', '1.5', '99999999999999']) {
    assert.throws(() => loadConfig({ ...base, MAX_RESPONSE_BYTES: bad }), /MAX_RESPONSE_BYTES must be a whole number/, bad);
  }

  // Where funds are real the folder is beside the ledgers, and is not a setting.
  const home = mkdtempSync(join(tmpdir(), 'kept-home-'));
  const real = loadConfig({ ...base, ANCHOR_NETWORK: 'base-mainnet', ALLOW_UNTESTED_NETWORKS: '1', RESPONSES_DIR: '/somewhere/else' }, home);
  assert.equal(real.network, networkNamed('base-mainnet'));
  assert.equal(real.responsesDir, join(home, '.anchor', 'responses'));
});

// ---------------------------------------------------------------------------
// Reading a kept response back, for an agent that cannot open files (PLAN-3 task 2.6)
// ---------------------------------------------------------------------------

/** Call a tool as an agent would, and parse what it answers. */
async function tool(service: PaymentService, name: string, args: unknown) {
  const result = await callTool(service, name, args, () => {});
  assert.ok(result, `${name} is a tool`);
  const text = result.content[0]!.text;
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    parsed = undefined;
  }
  return { isError: result.isError, text, answer: parsed };
}

test('a response too large to return is read back whole with `read`, in pieces no larger than the inline limit, and nothing is paid again', async () => {
  const { service } = world({ maxContentBytes: 1000 });
  const paid = await service.pay(`${shop.origin}/big`, '0.02');
  assert.equal(paid.truncated, true);
  const body = JSON.stringify(BIG);

  assert.deepEqual(toolDefinitions(service).map((t) => t.name), ['quote', 'pay', 'read']);
  const definition = toolDefinitions(service).find((t) => t.name === 'read')!;
  assert.equal(definition.annotations.readOnlyHint, true);
  assert.match(definition.description, /pays nothing/i);

  let offset = 0;
  let whole = '';
  let pieces = 0;
  for (;;) {
    const { isError, answer } = await tool(service, 'read', { reference: paid.reference, offset });
    assert.equal(isError, false);
    assert.ok(answer);
    assert.equal(answer.reference, paid.reference);
    assert.equal(answer.total_bytes, Buffer.byteLength(body));
    assert.equal(answer.sha256, sha256(body));
    assert.equal(answer.encoding, 'utf8');
    assert.ok((answer.bytes as number) <= 1000, 'no piece is larger than the inline limit');
    whole += answer.content as string;
    pieces += 1;
    if (answer.done) {
      assert.equal(answer.next_offset, null);
      break;
    }
    assert.equal(answer.next_offset, offset + (answer.bytes as number));
    offset = answer.next_offset as number;
  }
  assert.equal(whole, body);
  assert.ok(pieces > 100);
  assert.equal(chain.transfers, 1, 'reading paid for nothing');
  assert.equal(facilitator.settleCalls, 1);

  // A smaller piece can be asked for; a larger one is cut to the limit.
  assert.equal((await tool(service, 'read', { reference: paid.reference, offset: 10, length: 5 })).answer!.content, body.slice(10, 15));
  assert.equal((await tool(service, 'read', { reference: paid.reference, length: 50_000 })).answer!.bytes, 1000);
  // Past the end: nothing, and done.
  const past = (await tool(service, 'read', { reference: paid.reference, offset: 10_000_000 })).answer!;
  assert.equal(past.bytes, 0);
  assert.equal(past.done, true);
});

test('`read` gives back only a response this server kept for one of its own payments, and says why it will not otherwise', async () => {
  const { service, responsesDir } = world({ maxContentBytes: 1000 });
  const paid = await service.pay(`${shop.origin}/big`, '0.02');

  for (const [args, why] of [
    [{ reference: 'pay_not_in_this_ledger_000' }, /no payment .* in this ledger/i],
    [{ reference: '../../mcp.ledger.jsonl' }, /no payment .* in this ledger/i],
    [{ reference: paid.reference, path: '/etc/passwd' }, /takes only reference, offset and length/],
    [{ reference: paid.reference, offset: -1 }, /offset must be a whole number/],
    [{ reference: paid.reference, offset: 1.5 }, /offset must be a whole number/],
    [{ reference: paid.reference, length: 0 }, /length must be a whole number above zero/],
    [{}, /reference is missing/],
  ] as const) {
    const { isError, text } = await tool(service, 'read', args);
    assert.equal(isError, true, JSON.stringify(args));
    assert.match(text, why, JSON.stringify(args));
    assert.match(text, /no money moved|nothing was paid/i, 'every refusal says whether money moved');
  }

  // A payment of this ledger whose content is not on disk (removed by someone): said so, and paying again is not suggested.
  const quotedOnly = await service.pay(`${shop.origin}/small`, '0.02');
  for (const name of readdirSync(responsesDir)) if (name.startsWith(quotedOnly.reference!)) writeFileSync(join(responsesDir, name), '');
  const gone = await tool(service, 'read', { reference: quotedOnly.reference });
  assert.equal(gone.isError, false, gone.text);
  assert.equal(gone.answer!.total_bytes, 0);
});

test('text read back in pieces is never cut inside a character, and the pieces put together are the file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kept-text-'));
  const path = join(dir, 'pay_text_00000000.txt');
  const text = 'é€😀a'.repeat(300);
  writeFileSync(path, text);
  for (const size of [1, 2, 3, 5, 7, 64]) {
    let offset = 0;
    let whole = '';
    for (let guard = 0; offset < Buffer.byteLength(text) && guard < 10_000; guard++) {
      const piece = readKept(path, offset, size, true);
      const decoded = piece.bytes.toString('utf8');
      assert.ok(!decoded.includes('�') || size < 4, `size ${size}: a piece split a character`);
      whole += decoded;
      offset += piece.bytes.length;
    }
    if (size >= 4) assert.equal(whole, text, `size ${size}`);
  }
});
