/**
 * What never reaches the API and what never leaves it, for MPP
 * (docs/seller.md section 11): a credential holds a signed transaction that
 * is good until its deadline, so it goes nowhere but the chain; and on a
 * priced route the proxy alone speaks for payment.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { headersForApi, headersFromApi } from '../src/forward.ts';

test('an MPP credential is never passed to the API, whatever the case of its scheme', () => {
  for (const value of ['Payment eyJhIjoxfQ', 'payment eyJhIjoxfQ', '  PAYMENT eyJhIjoxfQ', 'Payment']) {
    const out = headersForApi({ authorization: value, accept: 'text/plain' }, {});
    assert.equal(out.authorization, undefined, value);
    assert.equal(out.accept, 'text/plain');
  }
});

test('any other Authorization goes to the API as before', () => {
  for (const value of ['Bearer abc', 'Basic dXNlcjpwYXNz', 'Paymentish abc', 'PaymentX abc']) {
    assert.equal(headersForApi({ authorization: value }, {}).authorization, value);
  }
});

test('a Payment-Authorization header is never passed to the API', () => {
  const out = headersForApi({ 'payment-authorization': 'Payment eyJhIjoxfQ', 'x-kept': '1' }, {});
  assert.equal(out['payment-authorization'], undefined);
  assert.equal(out['x-kept'], '1');
});

test('a header that asks the API to treat the request as another method is never passed on', () => {
  // A route is priced by its method: a paid POST must not buy what a PUT costs.
  const out = headersForApi({ 'x-http-method-override': 'PUT', 'X-HTTP-Method': 'DELETE', 'x-method-override': 'PATCH', 'x-kept': '1' }, {});
  assert.deepEqual(out, { 'x-kept': '1' });
});

test('an answer of a priced route is marked private unless the API already keeps it out of shared caches', () => {
  assert.equal(headersFromApi({}, true)['cache-control'], 'private');
  assert.equal(headersFromApi({ 'cache-control': 'public, max-age=600' }, true)['cache-control'], 'private');
  assert.equal(headersFromApi({ 'cache-control': 'no-store' }, true)['cache-control'], 'no-store');
  assert.equal(headersFromApi({ 'cache-control': 'private, max-age=60' }, true)['cache-control'], 'private, max-age=60');
  // A free route's answer is the API's own, as it is.
  assert.equal(headersFromApi({ 'cache-control': 'public, max-age=600' }, false)['cache-control'], 'public, max-age=600');
  assert.equal(headersFromApi({}, false)['cache-control'], undefined);
});

test('the API\'s own credential still replaces whatever the buyer sent', () => {
  const out = headersForApi({ authorization: 'Payment eyJhIjoxfQ' }, { Authorization: 'Bearer the-api-key' });
  assert.equal(out.Authorization, 'Bearer the-api-key');
  assert.equal(out.authorization, undefined);
});

test('on a priced route the API cannot hand out a Payment challenge or a receipt', () => {
  const out = headersFromApi({ 'www-authenticate': 'Payment id="x", realm="api", method="tempo", intent="charge", request="e30"', 'payment-receipt': 'eyJhIjoxfQ', 'content-type': 'text/plain' }, true);
  assert.equal(out['www-authenticate'], undefined);
  assert.equal(out['payment-receipt'], undefined);
  assert.equal(out['content-type'], 'text/plain');
});

test('on a priced route a challenge of another scheme still passes, and a Payment one beside it does not', () => {
  assert.equal(headersFromApi({ 'www-authenticate': 'Basic realm="api"' }, true)['www-authenticate'], 'Basic realm="api"');
  assert.deepEqual(headersFromApi({ 'www-authenticate': ['Basic realm="api"', 'Payment id="x", realm="api"'] as never }, true)['www-authenticate'], ['Basic realm="api"']);
  // One value holding both: the whole value is dropped, for there is no safe way to cut it.
  assert.equal(headersFromApi({ 'www-authenticate': 'Basic realm="api", Payment id="x", realm="api"' }, true)['www-authenticate'], undefined);
});

test('a free route passes the API\'s headers as before', () => {
  const out = headersFromApi({ 'www-authenticate': 'Payment id="x", realm="api"', 'payment-receipt': 'eyJhIjoxfQ' }, false);
  assert.equal(out['www-authenticate'], 'Payment id="x", realm="api"');
  assert.equal(out['payment-receipt'], 'eyJhIjoxfQ');
});
