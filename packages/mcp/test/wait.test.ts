/**
 * The payment server's limits for one payment, as numbers.
 *
 * The x402 adapter waits for a paid answer until the authorisation it
 * carries has expired (packages/x402/test/wait.test.ts). The engine gives the
 * whole call a limit of its own, and a call that outlasts it is recorded as
 * unknown whatever the adapter was doing. So the engine's limit has to be the
 * longer of the two, or the buyer would again stop waiting while a seller may
 * still settle.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_MAX_VALIDITY_SECONDS } from '@withanchor/x402';
import { SUBMIT_TIMEOUT_MS } from '../src/service.ts';

test('the engine gives a payment longer than its authorisation can be used, so the adapter\'s wait is the one that ends a call', () => {
  const validityMs = DEFAULT_MAX_VALIDITY_SECONDS * 1000;
  assert.equal(validityMs, 60_000);
  assert.equal(SUBMIT_TIMEOUT_MS, 75_000);
  assert.ok(SUBMIT_TIMEOUT_MS >= validityMs + 10_000, 'there is room past the expiry for the answer to be read and saved');
});
