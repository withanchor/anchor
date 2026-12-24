/**
 * The proxy is killed at every point of an MPP sale and started again on
 * the same files (docs/seller.md section 11, "After a restart").
 *
 * Whatever the point, after the restart: the buyer's transaction is never
 * sent a second time, nothing is delivered that the chain does not show as
 * paid (S1), the same credential is never delivered for twice (S2), and
 * what the money did is decided from the chain at its finalised block (S4).
 *
 * A kill is the proxy closed from inside the call it is waiting on: the
 * ledger takes no further line, and the files are left as they are. The
 * last test goes through every line of a finished sale and starts a proxy
 * on the ledger as it was just after that line.
 */
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { setSignEntropy } from 'viem/accounts';
import { checkSaleLedger } from '@withanchor/core';
import { PROBLEM_BASE } from '../src/index.ts';
import { challengeOf, GET_ROUTE, linesOf, MPP_PAY_TO, mppWorld, POST_ROUTE, type MppWorld } from './mpp-kit.ts';
import { offeredIn, TEMPO, TempoBuyer } from './mpp-world.ts';

const POST = { method: 'POST', body: '{"item":7}' };

/** A world, a buyer and a signed credential for `path`, not yet sent. */
async function ready(path: string = GET_ROUTE.path, init: RequestInit = {}) {
  const w = await mppWorld({ limits: { sendMs: 400, receiptMs: 400 } });
  const buyer = new TempoBuyer();
  const paid = await buyer.pay(await challengeOf(w, path, init));
  const send = () => fetch(w.seller.url + path, { ...init, headers: { authorization: paid.authorization } });
  /** How often the chain was sent this buyer's transaction, by any proxy of this world. */
  const sends = () => w.tempo.sent.filter((raw) => raw === paid.raw).length;
  const lines = () => linesOf(w.saleOf(buyer));
  return { w, buyer, paid, send, sends, lines };
}
const problemOf = async (response: Response): Promise<string> => {
  assert.equal(response.status, 402);
  return ((await response.json()) as { type: string }).type.slice(PROBLEM_BASE.length);
};
/** The answer while the outcome is not known: no fresh challenge to pay a second time under. */
const stillUnknown = async (response: Response) => {
  assert.equal(await problemOf(response), 'payment-outcome-unknown');
  assert.equal(response.headers.get('www-authenticate'), null);
};
const finish = async (w: MppWorld) => {
  assert.deepEqual(checkSaleLedger(w.mppLedger, { network: TEMPO.id, payTo: MPP_PAY_TO }).findings, [], 'every line is one the ledger allows');
  await w.close();
};
/** Every block final, the chain's time past every deadline, and one pass of the confirmer. */
const decide = async (w: MppWorld, pastDeadlines = false) => {
  w.tempo.finalise();
  if (pastDeadlines) w.tempo.ahead = 1000;
  await w.seller.confirm();
};

test('killed before the credential arrives: the challenge is still good after the restart, because the secret is on disk', async () => {
  const { w, buyer, send, sends, lines } = await ready();
  const port = new URL(w.seller.url).port;
  await w.stop();
  await w.start((file) => {
    file.listen.port = Number(port);
  });
  const response = await send();
  assert.equal(response.status, 200);
  assert.equal(sends(), 1);
  assert.deepEqual(lines(), ['received', 'verified', 'settling', 'claimed', 'seen', 'delivered']);
  assert.ok(buyer.address);
  await finish(w);
});

test('killed after `received`, as the chain is first asked: cancelled at the restart, never sent', async () => {
  const { w, buyer, send, sends, lines } = await ready();
  w.tempo.onAsk = async (what) => {
    if (what !== 'receipt@latest') return;
    w.tempo.onAsk = undefined;
    await w.stop();
  };
  await send().catch(() => undefined);
  assert.deepEqual(lines(), ['received']);
  await w.start();
  assert.deepEqual(lines(), ['received', 'cancelled']);
  assert.ok(w.lines.some((line) => /1 MPP sale the proxy stopped before sending was cancelled/.test(line)));
  // The same credential: refused, with a fresh challenge, since nothing was ever sent.
  const again = await send();
  assert.equal(await problemOf(again), 'invalid-challenge');
  assert.ok(offeredIn(again).id);
  assert.equal(sends(), 0);
  assert.equal(w.api.requests.length, 0);
  await decide(w, true);
  assert.deepEqual(lines(), ['received', 'cancelled', 'expired_unused']);
  assert.equal(w.saleOf(buyer).delivered, false);
  await finish(w);
});

test('killed after `verified`, while the API works: cancelled at the restart, never sent, and the answer is not delivered', async () => {
  const { w, send, sends, lines } = await ready();
  let stopping: Promise<void> | undefined;
  w.api.answer = () => {
    stopping = w.stop();
    return { status: 200, body: 'made, and never delivered', delayMs: 200 };
  };
  await send().catch(() => undefined);
  await stopping;
  assert.deepEqual(lines(), ['received', 'verified']);
  w.api.answer = undefined;
  await w.start();
  assert.deepEqual(lines(), ['received', 'verified', 'cancelled']);
  assert.equal(sends(), 0);
  assert.equal(await problemOf(await send()), 'invalid-challenge');
  assert.equal(sends(), 0);
  assert.equal(w.api.requests.length, 1, 'the API is not called again for it');
  await finish(w);
});

test('killed after `settling`, before the bytes left: left to the chain, never sent again, failed once its deadline has passed', async () => {
  const { w, send, sends, lines } = await ready(POST_ROUTE.path, POST);
  w.tempo.mode = 'unreachable';
  w.tempo.onAsk = async (what) => {
    if (what !== 'send') return;
    w.tempo.onAsk = undefined;
    await w.stop();
  };
  await send().catch(() => undefined);
  assert.deepEqual(lines(), ['received', 'verified', 'settling']);
  assert.equal(sends(), 1, 'tried once');
  w.tempo.mode = 'include';
  await w.start();
  assert.deepEqual(lines(), ['received', 'verified', 'settling'], 'a restart does not decide it');
  await stillUnknown(await send());
  assert.equal(sends(), 1, 'the new proxy does not send it');
  await decide(w);
  assert.deepEqual(lines(), ['received', 'verified', 'settling'], 'not before its deadline');
  await decide(w, true);
  assert.deepEqual(lines(), ['received', 'verified', 'settling', 'failed']);
  assert.equal(w.api.requests.length, 0);
  await finish(w);
});

test('killed after `settling`, after the bytes left: confirmed from the chain, nothing delivered, owed back, never sent again', async () => {
  const { w, buyer, paid, send, sends, lines } = await ready();
  w.tempo.onSend = async () => {
    w.tempo.onSend = undefined;
    await w.stop();
  };
  await send().catch(() => undefined);
  assert.deepEqual(lines(), ['received', 'verified', 'settling']);
  assert.ok(w.tempo.includes(paid.hash), 'the money moved');
  await w.start();
  await stillUnknown(await send());
  await decide(w);
  assert.deepEqual(lines(), ['received', 'verified', 'settling', 'confirmed', 'delivery_failed']);
  const sale = w.saleOf(buyer);
  assert.equal(sale.transaction, paid.hash);
  assert.equal(sale.delivered, false);
  // The credential again, now that the chain has spoken: it buys nothing further, and the answer says what is owed.
  const again = await send();
  assert.equal(await problemOf(again.clone()), 'invalid-challenge');
  assert.match(((await again.json()) as { detail: string }).detail, /nothing was delivered for it: the seller owes it back/);
  assert.equal(sends(), 1);
  assert.equal(w.api.requests.length, 1, 'the API was called once, before the send, and never again');
  await finish(w);
});

test('killed after `claimed`, while the API works on an upfront route: confirmed, nothing delivered, owed back', async () => {
  const { w, buyer, send, sends, lines } = await ready(POST_ROUTE.path, POST);
  let stopping: Promise<void> | undefined;
  w.api.answer = () => {
    stopping = w.stop();
    return { status: 200, body: 'made, and never delivered', delayMs: 200 };
  };
  await send().catch(() => undefined);
  await stopping;
  assert.deepEqual(lines(), ['received', 'verified', 'settling', 'claimed', 'seen']);
  w.api.answer = undefined;
  await w.start();
  assert.equal(await problemOf(await send()), 'invalid-challenge');
  await decide(w);
  assert.deepEqual(lines(), ['received', 'verified', 'settling', 'claimed', 'seen', 'confirmed', 'delivery_failed']);
  assert.equal(w.saleOf(buyer).delivered, false);
  assert.equal(sends(), 1);
  assert.equal(w.api.requests.length, 1);
  // A second restart finds it as it is and adds nothing.
  await w.stop();
  await w.start();
  await decide(w, true);
  assert.deepEqual(lines(), ['received', 'verified', 'settling', 'claimed', 'seen', 'confirmed', 'delivery_failed']);
  await finish(w);
});

test('killed after `delivered`: confirmed from the chain, and never delivered a second time', async () => {
  const { w, send, sends, lines } = await ready();
  assert.equal((await send()).status, 200);
  await w.stop();
  await w.start();
  assert.equal(await problemOf(await send()), 'invalid-challenge');
  await decide(w);
  assert.deepEqual(lines(), ['received', 'verified', 'settling', 'claimed', 'seen', 'delivered', 'confirmed']);
  assert.equal(sends(), 1);
  assert.equal(w.api.requests.length, 1);
  await finish(w);
});

test('killed after `unknown`: still unknown after the restart, then decided by the chain', async () => {
  const { w, send, sends, lines } = await ready();
  w.tempo.mode = 'include-then-unreachable';
  await stillUnknown(await send());
  await w.stop();
  w.tempo.mode = 'include';
  await w.start();
  assert.deepEqual(lines(), ['received', 'verified', 'settling', 'unknown']);
  await stillUnknown(await send());
  assert.equal(sends(), 1);
  await decide(w);
  assert.deepEqual(lines(), ['received', 'verified', 'settling', 'unknown', 'confirmed', 'delivery_failed']);
  await finish(w);
});

test('killed after `confirmed`, before the line that says nothing was delivered: the restart writes it', async () => {
  const { w, buyer, send, sends, lines } = await ready();
  w.tempo.mode = 'include-then-unreachable';
  await stillUnknown(await send());
  w.tempo.mode = 'include';
  await decide(w);
  assert.deepEqual(lines(), ['received', 'verified', 'settling', 'unknown', 'confirmed', 'delivery_failed']);
  await w.stop();
  // The file as it was one line earlier.
  const whole = readFileSync(w.mppLedger, 'utf8').split('\n').filter(Boolean);
  assert.ok(whole.at(-1)!.includes('"kind":"delivery_failed"'));
  writeFileSync(w.mppLedger, `${whole.slice(0, -1).join('\n')}\n`);
  assert.deepEqual(lines(), ['received', 'verified', 'settling', 'unknown', 'confirmed']);
  await w.start();
  assert.deepEqual(lines(), ['received', 'verified', 'settling', 'unknown', 'confirmed', 'delivery_failed']);
  assert.ok(w.lines.some((line) => line.includes(`${w.saleOf(buyer).id} was paid over MPP and nothing was delivered`)));
  // And once only, however often it starts.
  await w.stop();
  await w.start();
  assert.deepEqual(lines(), ['received', 'verified', 'settling', 'unknown', 'confirmed', 'delivery_failed']);
  assert.equal(sends(), 1);
  await finish(w);
});

test('a sold transaction signed a second time and offered after a restart, under its still-good challenge: refused from the ledger, never sent, the API not called', async () => {
  const w = await mppWorld({ limits: { sendMs: 400, receiptMs: 400 } });
  const buyer = new TempoBuyer();
  const offered = await challengeOf(w);
  const at = Math.floor(Date.now() / 1000);
  const first = await buyer.pay(offered, { nonce: 31_337n, now: at });
  // The same key signs the same bytes again with fresh randomness: another signature, so another transaction hash.
  setSignEntropy(true);
  const second = await buyer.pay(offered, { nonce: 31_337n, now: at });
  assert.equal(second.signedHash, first.signedHash);
  assert.notEqual(second.hash, first.hash);
  assert.equal((await fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: first.authorization } })).status, 200);
  // The proxy that remembered the challenge as used is gone. What the ledger holds is what the buyer signed.
  const port = new URL(w.seller.url).port;
  await w.stop();
  await w.start((file) => {
    file.listen.port = Number(port);
  });
  assert.equal(await problemOf(await fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: second.authorization } })), 'invalid-challenge');
  assert.equal(w.tempo.sent.includes(second.raw), false, 'the second signature is never sent');
  assert.equal(w.api.requests.length, 1, 'and the API is not called for it');
  assert.equal(w.sales().filter((sale) => sale.request.payer === buyer.address).length, 1);
  await finish(w);
});

test('the secret is lost between two runs: old challenges are worth nothing, and a used transaction is still refused, by the ledger', async () => {
  const { w, buyer, send, sends } = await ready();
  const unused = await new TempoBuyer().pay(await challengeOf(w));
  assert.equal((await send()).status, 200);
  const port = new URL(w.seller.url).port;
  await w.stop();
  const before = readFileSync(w.secret, 'utf8');
  rmSync(w.secret);
  await w.start((file) => {
    file.listen.port = Number(port);
  });
  assert.notEqual(readFileSync(w.secret, 'utf8'), before);
  // A challenge of the old secret: not this proxy's any more. Nothing is sent for it.
  const old = await fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: unused.authorization } });
  assert.equal(await problemOf(old), 'invalid-challenge');
  assert.equal(w.tempo.sent.includes(unused.raw), false);
  // The delivered sale's credential: refused all the same.
  assert.equal(await problemOf(await send()), 'invalid-challenge');
  assert.equal(sends(), 1);
  assert.equal(w.api.requests.length, 1);
  assert.ok(buyer.address);
  await finish(w);
});

test('a proxy started on the ledger as it was after each line of a sale never sends, never delivers twice, and ends where the chain says', async () => {
  // One whole sale, on an API-first route.
  const { w, buyer, paid, send, sends } = await ready();
  assert.equal((await send()).status, 200);
  await w.stop();
  const whole = readFileSync(w.mppLedger, 'utf8').split('\n').filter(Boolean);
  const first = whole.findIndex((line) => line.includes('"to":"received"'));
  assert.equal(whole.length - first, 6, 'the six lines of one sale, after whatever heads the file');
  const expected: Record<string, { atStart: string[]; early: 'cancelled' | 'unknown' | 'used'; end: string[] }> = {
    received: { atStart: ['received', 'cancelled'], early: 'cancelled', end: ['received', 'cancelled', 'expired_unused'] },
    verified: { atStart: ['received', 'verified', 'cancelled'], early: 'cancelled', end: ['received', 'verified', 'cancelled', 'expired_unused'] },
    settling: { atStart: ['received', 'verified', 'settling'], early: 'unknown', end: ['received', 'verified', 'settling', 'confirmed', 'delivery_failed'] },
    claimed: { atStart: ['received', 'verified', 'settling', 'claimed'], early: 'used', end: ['received', 'verified', 'settling', 'claimed', 'confirmed', 'delivery_failed'] },
    seen: { atStart: ['received', 'verified', 'settling', 'claimed', 'seen'], early: 'used', end: ['received', 'verified', 'settling', 'claimed', 'seen', 'confirmed', 'delivery_failed'] },
    delivered: { atStart: ['received', 'verified', 'settling', 'claimed', 'seen', 'delivered'], early: 'used', end: ['received', 'verified', 'settling', 'claimed', 'seen', 'delivered', 'confirmed'] },
  };
  const names = Object.keys(expected);
  for (let kept = 1; kept <= 6; kept += 1) {
    const name = names[kept - 1]!;
    const want = expected[name]!;
    writeFileSync(w.mppLedger, `${whole.slice(0, first + kept).join('\n')}\n`);
    // Killed before the send, the chain never had the transaction. From `settling` on, it has.
    if (kept <= 2) w.tempo.forget(paid.hash);
    else if (!w.tempo.includes(paid.hash)) await w.tempo.includeDirectly(paid.raw);
    w.tempo.ahead = 0;
    await w.start();
    const lines = () => linesOf(w.saleOf(buyer));
    assert.deepEqual(lines(), want.atStart, `after ${name}: what the restart leaves`);
    const again = await send();
    if (want.early === 'unknown') await stillUnknown(again);
    else assert.equal(await problemOf(again), 'invalid-challenge', `after ${name}: the credential again`);
    await decide(w, true);
    assert.deepEqual(lines(), want.end, `after ${name}: what the chain decides`);
    assert.equal(w.saleOf(buyer).delivered, name === 'delivered');
    assert.equal(sends(), 1, `after ${name}: sent once, by the first proxy, and never again`);
    assert.equal(w.api.requests.length, 1, `after ${name}: the API is not called again`);
    assert.deepEqual(checkSaleLedger(w.mppLedger, { network: TEMPO.id, payTo: MPP_PAY_TO }).findings, []);
    await w.stop();
  }
  await w.close();
});
