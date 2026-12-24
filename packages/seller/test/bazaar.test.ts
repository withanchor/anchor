/**
 * The `bazaar` declaration the seller builds by hand, held to the official
 * package: the same value as its builder gives, and valid by its own check.
 * `@x402/extensions` is used here only; the seller does not install it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { declareDiscoveryExtension, validateDiscoveryExtension } from '@x402/extensions/bazaar';
import { BAZAAR, MAX_SCHEMA_BYTES, SchemaRefused, declarationFor, readRouteSchemas, readSchema } from '../src/bazaar.ts';
import type { SellerRoute } from '../src/config.ts';

const route = (method: string, more: Partial<SellerRoute> = {}): SellerRoute => ({ method, path: '/v1/thing', free: false, price: '0.01', amount: '10000', flow: 'authorization', ...more });
const official = (config: object) => (declareDiscoveryExtension(config as never) as Record<string, unknown>)[BAZAAR];

const QUERY = { properties: { q: { type: 'string', description: 'What to search for' }, limit: { type: 'integer' } }, required: ['q'] };
const BODY = { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false };
const ANSWER = { type: 'object', properties: { posts: { type: 'array', items: { type: 'object' } } }, required: ['posts'] };

test('bazaar: a route with no schema declares its method, as the official builder does, for every method a route may have', () => {
  for (const method of ['GET', 'DELETE']) {
    const made = declarationFor(route(method));
    assert.deepEqual(made.extension, official({ method }), method);
    assert.deepEqual(validateDiscoveryExtension(made.extension as never), { valid: true }, method);
    assert.equal(made.said, method);
    assert.deepEqual(made.problems, []);
  }
  for (const method of ['POST', 'PUT', 'PATCH']) {
    const made = declarationFor(route(method));
    assert.deepEqual(made.extension, official({ method, bodyType: 'json' }), method);
    assert.deepEqual(validateDiscoveryExtension(made.extension as never), { valid: true }, method);
  }
});

test('bazaar: a query schema with an example is declared with it, and so is the answer', () => {
  const input = { ...QUERY, examples: [{ q: 'addis', limit: 3 }] };
  const output = { ...ANSWER, examples: [{ posts: [{ id: 1 }] }] };
  const made = declarationFor(route('GET'), { input, output });
  assert.deepEqual(made.extension, official({ method: 'GET', input: { q: 'addis', limit: 3 }, inputSchema: QUERY, output: { example: { posts: [{ id: 1 }] }, schema: ANSWER } }));
  assert.deepEqual(validateDiscoveryExtension(made.extension as never), { valid: true });
  assert.equal(made.said, 'GET, the query\'s schema, the answer\'s schema and an example');
  assert.deepEqual(made.problems, []);
  assert.equal(JSON.stringify(made.extension).includes('examples'), false, 'the examples are moved into the declaration, not repeated in the schema');
});

test('bazaar: a JSON body schema with an example is declared with it', () => {
  const input = { ...BODY, examples: [{ query: 'weather' }] };
  const output = { ...ANSWER, examples: [{ posts: [] }] };
  const made = declarationFor(route('POST'), { input, output });
  assert.deepEqual(made.extension, official({ method: 'POST', bodyType: 'json', input: { query: 'weather' }, inputSchema: BODY, output: { example: { posts: [] }, schema: ANSWER } }));
  assert.deepEqual(validateDiscoveryExtension(made.extension as never), { valid: true });
  assert.equal(made.said, 'POST, the JSON body\'s schema, the answer\'s schema and an example');
});

test('bazaar: a schema with no required field needs no example', () => {
  const optional = { properties: { limit: { type: 'integer' } } };
  const made = declarationFor(route('GET'), { input: optional });
  assert.deepEqual(made.extension, official({ method: 'GET', inputSchema: optional }));
  assert.deepEqual(validateDiscoveryExtension(made.extension as never), { valid: true });
  assert.deepEqual(made.problems, []);
});

test('bazaar: an input schema that contradicts its own example is left out, with the reason, and what is sent still passes', () => {
  // The official builder, given the same, makes a declaration its own check refuses.
  assert.equal(validateDiscoveryExtension(official({ method: 'GET', inputSchema: QUERY }) as never).valid, false);

  const none = declarationFor(route('GET'), { input: QUERY });
  assert.deepEqual(none.extension, official({ method: 'GET' }));
  assert.equal(none.said, 'GET');
  assert.match(none.problems[0]!, /^inputSchema is not declared: it requires q and gives no example\. Add "examples"/);

  const lacking = declarationFor(route('POST'), { input: { ...BODY, examples: [{ other: 1 }] } });
  assert.deepEqual(lacking.extension, official({ method: 'POST', bodyType: 'json' }));
  assert.match(lacking.problems[0]!, /^inputSchema is not declared: its first example lacks query, which it requires$/);

  const notObject = declarationFor(route('POST'), { input: { ...BODY, examples: ['weather'] } });
  assert.deepEqual(validateDiscoveryExtension(notObject.extension as never), { valid: true });
  assert.match(notObject.problems[0]!, /its first example is not an object/);
});

test('bazaar: an answer schema with no example is left out, with the reason', () => {
  const made = declarationFor(route('GET'), { output: ANSWER });
  assert.deepEqual(made.extension, official({ method: 'GET' }));
  assert.match(made.problems[0]!, /^outputSchema is not declared: it gives no example/);
});

test('bazaar: a schema is a JSON file inside the seller\'s folder, small enough to travel in a header', () => {
  const folder = mkdtempSync(join(tmpdir(), 'anchor-bazaar-'));
  const config = join(folder, 'anchor.seller.json');
  mkdirSync(join(folder, 'schemas'));
  writeFileSync(join(folder, 'schemas', 'in.json'), JSON.stringify({ ...QUERY, examples: [{ q: 'addis' }] }));
  writeFileSync(join(folder, 'schemas', 'out.json'), JSON.stringify({ ...ANSWER, examples: [{ posts: [] }] }));
  writeFileSync(join(folder, 'schemas', 'text.json'), 'Search by keyword');
  writeFileSync(join(folder, 'schemas', 'list.json'), '[1, 2]');
  writeFileSync(join(folder, 'schemas', 'big.json'), JSON.stringify({ description: 'x'.repeat(MAX_SCHEMA_BYTES) }));
  writeFileSync(join(folder, 'schemas', 'huge.json'), JSON.stringify({ description: 'x'.repeat(40 * MAX_SCHEMA_BYTES) }));
  writeFileSync(join(folder, 'schemas', 'spaced.json'), JSON.stringify({ description: 'x'.repeat(MAX_SCHEMA_BYTES - 18) }, null, 8) + '\n'.repeat(500));
  const outside = mkdtempSync(join(tmpdir(), 'anchor-bazaar-outside-'));
  writeFileSync(join(outside, 'secret.json'), '{"key":"not for a buyer"}');

  const read = readRouteSchemas(config, route('GET', { inputSchema: 'schemas/in.json', outputSchema: 'schemas/out.json' }), 'routes[0]');
  assert.deepEqual(read.input, { ...QUERY, examples: [{ q: 'addis' }] });
  assert.deepEqual(read.output, { ...ANSWER, examples: [{ posts: [] }] });
  assert.deepEqual(readRouteSchemas(config, route('GET'), 'routes[0]'), {});

  const refused = (path: string, pattern: RegExp, fromFile = true) =>
    assert.throws(() => readSchema(fromFile ? config : undefined, path, 'routes[0].inputSchema'), (error: Error) => error instanceof SchemaRefused && pattern.test(error.message), path);
  refused('schemas/none.json', /^routes\[0\]\.inputSchema: schemas\/none\.json could not be read \(ENOENT\)$/);
  refused('schemas/text.json', /is not JSON$/);
  refused('schemas/list.json', /must hold a JSON Schema, which is an object$/);
  refused('schemas/big.json', /is \d+ bytes without its spacing, and a schema is at most 1024\. It is sent with every 402 answer$/);
  refused('schemas/huge.json', /is \d+ bytes without its spacing, and a schema is at most 1024/);
  // Spacing is not counted: a schema written out over many lines is the same schema.
  assert.deepEqual(readSchema(config, 'schemas/spaced.json', 'x'), { description: 'x'.repeat(MAX_SCHEMA_BYTES - 18) });
  refused(join(outside, 'secret.json'), /must be a path inside the seller's folder/);
  refused(`../${outside.split(/[\\/]/).at(-1)}/secret.json`, /must be a file inside the seller's folder/);
  refused('.', /must be a file inside the seller's folder/);
  refused('schemas/in.json', /this configuration was not read from a file/, false);
  // A refusal never repeats what a file holds.
  assert.throws(() => readSchema(config, 'schemas/text.json', 'x'), (error: Error) => !error.message.includes('Search by keyword'));
});
