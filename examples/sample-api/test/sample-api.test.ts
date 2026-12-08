import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { MAX_BODY, startSampleApi, words } from '../server.ts';

let server: Server;
let base: string;

before(async () => {
  server = await startSampleApi(0);
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  base = `http://127.0.0.1:${address.port}`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

test('the index lists every route, and health answers', async () => {
  const index = await (await fetch(`${base}/`)).json();
  assert.deepEqual(
    index.routes.map((route: { method: string; path: string }) => `${route.method} ${route.path.split('?')[0]}`),
    ['GET /', 'GET /health', 'GET /v1/fact', 'POST /v1/words'],
  );
  assert.deepEqual(await (await fetch(`${base}/health`)).json(), { ok: true });
});

test('a fact is returned for a known topic, and a 404 names the topics for an unknown one', async () => {
  const known = await fetch(`${base}/v1/fact?topic=USDC`);
  assert.equal(known.status, 200);
  assert.match((await known.json()).fact, /six decimal places/);

  const unknown = await fetch(`${base}/v1/fact?topic=weather`);
  assert.equal(unknown.status, 404);
  assert.ok((await unknown.json()).topics.includes('x402'));
});

test('words counts a text and hashes it, and the same text always gives the same answer', async () => {
  // Two spaces and a line break between words: words are split on any run of white space.
  const TEXT = 'One  payment.\nOne delivery! ';
  const ask = () => fetch(`${base}/v1/words`, { method: 'POST', body: JSON.stringify({ text: TEXT }) }).then((r) => r.json());
  const first = await ask();
  assert.deepEqual(first, words(TEXT));
  assert.equal(first.words, 4);
  assert.equal(first.sentences, 2);
  assert.match(first.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(await ask(), first);
});

test('a bad body is refused, and one over the size limit is refused without being read whole', async () => {
  assert.equal((await fetch(`${base}/v1/words`, { method: 'POST', body: 'not json' })).status, 400);
  assert.equal((await fetch(`${base}/v1/words`, { method: 'POST', body: '{"text": 7}' })).status, 400);
  const big = await fetch(`${base}/v1/words`, { method: 'POST', body: JSON.stringify({ text: 'a'.repeat(MAX_BODY) }) }).catch(
    (error: Error) => error,
  );
  // The API either answers 413 or closes the connection once the limit is passed.
  if (big instanceof Response) assert.equal(big.status, 413);
});

test('an unknown route is a 404 that names it', async () => {
  const response = await fetch(`${base}/v1/nothing`, { method: 'DELETE' });
  assert.equal(response.status, 404);
  assert.equal((await response.json()).error, 'no route DELETE /v1/nothing');
});
