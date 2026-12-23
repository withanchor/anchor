/**
 * `checkLedger`: what a ledger file holds, said by something that only reads
 * it. One test for each thing it reports, one that it opens nothing for
 * writing, and one that it never calls sound a file the ledger itself
 * refuses to open.
 */
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkLedger, Ledger, TORN_SUFFIX, TRANSITIONS, type PaymentRequest, type State } from '../src/index.ts';

const NET = { id: 'test:one', realFunds: false };
const HASH = 'ab'.repeat(32);

const request = (key: string): PaymentRequest => ({ idempotencyKey: key, agentId: 'agent_1', destination: '0xServiceWallet', amount: '1000000', asset: 'USDC' });
const fresh = (name = 'check.ledger.jsonl') => join(mkdtempSync(join(tmpdir(), 'check-')), name);

/**
 * A ledger as its one writer leaves it: four payments that ended in the four
 * ways one can, with a reference and a delivery among them. Twenty lines:
 * the binding, then seven, two, five and five.
 */
function written(path = fresh()): string {
  const ledger = new Ledger(path, NET);
  ledger.create('paid', request('k-paid'));
  ledger.transition('paid', 'authorized', 'reported', { policyId: 'pol', policyVersion: 1 });
  ledger.transition('paid', 'submitting', 'reported', { provider: 'mock' });
  ledger.recordDelivery('paid', { bytes: 12, sha256: HASH, complete: true });
  ledger.transition('paid', 'submitted', 'reported', { providerRef: 'ref-1' });
  ledger.transition('paid', 'completed', 'verified', { providerRef: 'ref-1' });
  ledger.recordReference('paid', 'tx-1');

  ledger.create('refused', request('k-refused'));
  ledger.transition('refused', 'rejected', 'reported', { note: 'over the limit' });

  ledger.create('lost', request('k-lost'));
  ledger.transition('lost', 'authorized', 'reported');
  ledger.transition('lost', 'submitting', 'reported', { provider: 'mock' });
  ledger.transition('lost', 'unknown', 'reported', { note: 'no answer' });
  ledger.transition('lost', 'failed', 'verified');

  ledger.create('late', request('k-late'));
  ledger.transition('late', 'authorized', 'reported');
  ledger.transition('late', 'submitting', 'reported', { provider: 'mock' });
  ledger.transition('late', 'unknown', 'reported');
  ledger.transition('late', 'completed', 'verified');
  ledger.close();
  return path;
}

const REFUND = { transaction: `0x${'cd'.repeat(32)}`, amount: '1000000', sender: '0xServiceWallet' };

/** The same ledger, after the payment `late` was paid back: one line more, the last. */
function refunded(path = written()): string {
  const ledger = new Ledger(path, NET);
  ledger.recordRefund('late', REFUND);
  ledger.close();
  return path;
}

const linesOf = (path: string) => readFileSync(path, 'utf8').split('\n').filter(Boolean);
const rewrite = (path: string, lines: string[]) => writeFileSync(path, lines.map((line) => line + '\n').join(''));
const event = (fields: Record<string, unknown>) => JSON.stringify({ seq: 900, at: '2026-12-06T00:00:00.000Z', ...fields });

test('check: a ledger as its writer left it is clean, and the check says what it holds', () => {
  const path = written();
  const check = checkLedger(path);
  assert.deepEqual(check.findings, []);
  assert.deepEqual(check.needsRecovery, []);
  assert.equal(check.lines, 20);
  assert.equal(linesOf(path).length, 20);
  assert.equal(check.payments, 4);
  assert.deepEqual(check.states, { completed: 2, rejected: 1, failed: 1 });
  assert.equal(check.network, 'test:one');
});

test('check: a line that does not parse is reported with its number, and the lines after it are still checked', () => {
  const path = written();
  const lines = linesOf(path);
  lines[9] = lines[9]!.slice(0, 40); // the second line of the payment `refused`, cut short by something other than a crash
  lines.push(event({ paymentId: 'paid', from: 'completed', to: 'failed', source: 'verified' }));
  rewrite(path, lines);

  const check = checkLedger(path);
  const unreadable = check.findings.filter((finding) => finding.kind === 'unreadable-line');
  assert.equal(unreadable.length, 1);
  assert.equal(unreadable[0]!.line, 10);
  assert.match(unreadable[0]!.message, /cannot be read/);
  assert.ok(check.findings.some((finding) => finding.kind === 'illegal-event' && finding.line === lines.length), 'a problem after the unreadable line was not reported');
  assert.throws(() => Ledger.read(path, NET), /line 10 cannot be read/, 'the ledger itself refuses this file too');
});

test('check: a line that parses and is not an event is reported', () => {
  const path = written();
  rewrite(path, [...linesOf(path), '42', '{"seq":901,"at":"2026-12-06T00:00:00.000Z","paymentId":"paid","from":"completed","to":"nowhere","source":"reported"}']);
  const kinds = checkLedger(path).findings.map((finding) => [finding.kind, finding.line]);
  assert.deepEqual(kinds, [
    ['unreadable-line', 21],
    ['illegal-event', 22],
  ]);
});

test('check: an illegal transition is reported with its line and its payment, whichever invariant it breaks', () => {
  const illegal: Array<[string, Record<string, unknown>, RegExp]> = [
    ['I1, a transition that is not listed', { paymentId: 'refused', from: 'rejected', to: 'authorized', source: 'reported' }, /rejected -> authorized is not allowed/],
    ['I2, something leaves a final state', { paymentId: 'paid', from: 'completed', to: 'failed', source: 'verified' }, /completed -> failed is not allowed/],
    ['the event starts from a state the payment is not in', { paymentId: 'paid', from: 'submitted', to: 'completed', source: 'verified' }, /expects submitted but the payment is completed/],
    ['a first event that does not create the payment', { paymentId: 'new', from: 'authorized', to: 'submitting', source: 'reported' }, /first event .* must create it/],
    ['I6, a second payment under a key already used', { paymentId: 'new', from: null, to: 'created', source: 'reported', request: request('k-paid') }, /idempotency key k-paid already belongs to payment paid \(I6\)/],
    ['a fact that moves a payment', { paymentId: 'paid', from: 'completed', to: 'failed', source: 'verified', kind: 'reference', providerRef: 'tx-2' }, /cannot move payment paid/],
    ['a reference that is not verified', { paymentId: 'paid', from: 'completed', to: 'completed', source: 'reported', kind: 'reference', providerRef: 'tx-2' }, /must be verified/],
  ];
  for (const [what, fields, message] of illegal) {
    const path = written();
    rewrite(path, [...linesOf(path), event(fields)]);
    const check = checkLedger(path);
    assert.equal(check.findings.length, 1, what);
    const [finding] = check.findings;
    assert.equal(finding!.kind, 'illegal-event', what);
    assert.equal(finding!.line, 21, what);
    assert.equal(finding!.paymentId, fields.paymentId, what);
    assert.match(finding!.message, message, what);
  }
});

test('check: a payment that enters submitting twice is reported (I3), and so is an unknown resolved without evidence (I5)', () => {
  const twice = fresh();
  rewrite(twice, [
    event({ seq: 1, paymentId: 'p', from: null, to: 'created', source: 'reported', request: request('k') }),
    event({ seq: 2, paymentId: 'p', from: 'created', to: 'authorized', source: 'reported' }),
    event({ seq: 3, paymentId: 'p', from: 'authorized', to: 'submitting', source: 'reported' }),
    event({ seq: 4, paymentId: 'p', from: 'submitting', to: 'unknown', source: 'reported' }),
    event({ seq: 5, paymentId: 'p', from: 'unknown', to: 'submitting', source: 'reported' }),
  ]);
  const first = checkLedger(twice);
  assert.equal(first.findings.length, 1);
  assert.equal(first.findings[0]!.line, 5);
  assert.match(first.findings[0]!.message, /unknown -> submitting is not allowed/);

  const guessed = fresh();
  rewrite(guessed, [...linesOf(twice).slice(0, 4), event({ seq: 5, paymentId: 'p', from: 'unknown', to: 'failed', source: 'reported' })]);
  const second = checkLedger(guessed);
  assert.equal(second.findings.length, 1);
  assert.match(second.findings[0]!.message, /unknown can only be resolved by a verified event/);
});

test('check: after a finding, the later lines of that payment are counted and not judged, and other payments are', () => {
  const path = written();
  const lines = linesOf(path);
  // The payment `paid`: its `submitted` line (line 6 of the file) is taken out. Its `completed` line is now
  // line 6 and starts from a state the payment is not in. One more line of that payment follows it.
  assert.match(lines[5]!, /"to":"submitted"/);
  lines.splice(5, 1);
  rewrite(path, lines);

  const check = checkLedger(path);
  assert.equal(check.findings.length, 1);
  assert.equal(check.findings[0]!.paymentId, 'paid');
  assert.equal(check.findings[0]!.line, 6);
  assert.equal(check.linesNotJudged, 1, 'the one line of that payment after the finding');
  assert.equal(check.payments, 4);
  assert.deepEqual(check.states, { rejected: 1, failed: 1, completed: 1 }, 'a payment with a finding has no state to count');
});

test('check: an unfinished last line is reported, and nothing is moved or written', () => {
  const path = written();
  const whole = readFileSync(path);
  const torn = '{"seq":99,"at":"2026-12-06T00:00:00Z","paymentId":"paid","from":"comple';
  appendFileSync(path, torn);
  const before = readFileSync(path);

  const check = checkLedger(path);
  assert.equal(check.findings.length, 1);
  const [finding] = check.findings;
  assert.equal(finding!.kind, 'unfinished-last-line');
  assert.equal(finding!.line, linesOf(path).length);
  assert.match(finding!.message, new RegExp(`${Buffer.byteLength(torn)} bytes`));
  assert.equal(check.lines, whole.toString('utf8').split('\n').filter(Boolean).length, 'the unfinished line is not counted as a line');
  assert.deepEqual(readFileSync(path), before, 'the check changed the file');
  assert.equal(existsSync(path + TORN_SUFFIX), false, 'the check moved the line aside: only a writer does that');

  // A last line that is all there but for its ending is unfinished too: its append never returned.
  const complete = written();
  appendFileSync(complete, event({ paymentId: 'refused', from: 'rejected', to: 'rejected', source: 'reported', kind: 'delivery' }));
  const all = checkLedger(complete);
  assert.deepEqual(all.findings.map((f) => f.kind), ['unfinished-last-line']);
});

test('check: a payment left in submitting is listed as needing recovery, and one with a later state is not', () => {
  const path = fresh();
  const ledger = new Ledger(path, NET);
  for (const id of ['sent', 'asked', 'gone', 'done', 'never']) {
    ledger.create(id, request(`k-${id}`));
    ledger.transition(id, 'authorized', 'reported');
    if (id !== 'never') ledger.transition(id, 'submitting', 'reported', { provider: 'mock' });
  }
  ledger.transition('asked', 'submitted', 'reported');
  ledger.transition('gone', 'unknown', 'reported');
  ledger.transition('done', 'completed', 'verified');
  ledger.close();

  const check = checkLedger(path);
  assert.deepEqual(check.findings, [], 'a payment that needs recovery is not damage');
  assert.deepEqual(
    check.needsRecovery.map(({ paymentId, state, line }) => [paymentId, state, line]),
    [
      ['sent', 'submitting', 4],
      ['asked', 'submitted', 16],
      ['gone', 'unknown', 17],
    ],
  );
  assert.ok(check.needsRecovery.every((open) => !Number.isNaN(Date.parse(open.at))));
  assert.deepEqual(check.states, { submitting: 1, submitted: 1, unknown: 1, completed: 1, authorized: 1 });
});

test('check: the network binding is reported, and a ledger that belongs to another network, to two, or to none that it names is a finding', () => {
  const path = written();
  assert.equal(checkLedger(path, { network: 'test:one' }).findings.length, 0);

  const other = checkLedger(path, { network: 'test:two' });
  assert.deepEqual(other.findings.map((f) => f.kind), ['network']);
  assert.match(other.findings[0]!.message, /belongs to the network test:one, not test:two/);

  const two = written();
  rewrite(two, [...linesOf(two), JSON.stringify({ seq: 901, at: '2026-12-06T00:00:00.000Z', ledger: { network: 'test:two' } })]);
  const both = checkLedger(two);
  assert.deepEqual(both.findings.map((f) => [f.kind, f.line]), [['network', 21]]);
  assert.match(both.findings[0]!.message, /bound to two networks, test:one and test:two/);
  assert.throws(() => Ledger.read(two, NET), /bound to two networks/);

  const nameless = written();
  rewrite(nameless, [...linesOf(nameless), JSON.stringify({ seq: 901, at: '2026-12-06T00:00:00.000Z', ledger: {} })]);
  assert.match(checkLedger(nameless).findings[0]!.message, /binding that names no network/);

  // A ledger from before bindings: payments and no binding. Sound by itself, and not the ledger of any network it is asked about.
  const old = written();
  rewrite(old, linesOf(old).slice(1));
  const unbound = checkLedger(old);
  assert.deepEqual(unbound.findings, []);
  assert.equal(unbound.network, undefined);
  const asked = checkLedger(old, { network: 'test:one' });
  assert.deepEqual(asked.findings.map((f) => f.kind), ['network']);
  assert.match(asked.findings[0]!.message, /does not say which network/);
});

test('check: a file that is not there is a finding, not an empty ledger, and it is not created', () => {
  const path = fresh();
  const check = checkLedger(path);
  assert.deepEqual(check.findings.map((f) => f.kind), ['file']);
  assert.match(check.findings[0]!.message, /no such file/);
  assert.equal(existsSync(path), false);
});

test('check: the ledger is never opened for writing', () => {
  const path = written();
  appendFileSync(path, '{"seq":99,"at":"2026');
  const before = readFileSync(path);
  const fs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
  const real = { openSync: fs.openSync, writeSync: fs.writeSync, ftruncateSync: fs.ftruncateSync, writeFileSync: fs.writeFileSync, appendFileSync: fs.appendFileSync };
  const opened: string[] = [];
  const refuse = (name: string) => () => {
    throw new Error(`the check called ${name}`);
  };
  fs.openSync = ((file: string, flags?: string | number, mode?: number) => {
    opened.push(String(flags ?? 'r'));
    return real.openSync(file, flags ?? 'r', mode);
  }) as typeof fs.openSync;
  fs.writeSync = refuse('writeSync') as typeof fs.writeSync;
  fs.ftruncateSync = refuse('ftruncateSync') as typeof fs.ftruncateSync;
  fs.writeFileSync = refuse('writeFileSync') as typeof fs.writeFileSync;
  fs.appendFileSync = refuse('appendFileSync') as typeof fs.appendFileSync;
  syncBuiltinESMExports();
  let check;
  try {
    check = checkLedger(path, { network: 'test:one' });
  } finally {
    Object.assign(fs, real);
    syncBuiltinESMExports();
  }
  assert.deepEqual(check.findings.map((f) => f.kind), ['unfinished-last-line']);
  assert.ok(opened.every((flags) => flags === 'r' || flags === String(fs.constants.O_RDONLY)), `the file was opened with ${opened.join(', ')}`);
  assert.deepEqual(readFileSync(path), before);
  assert.equal(existsSync(path + TORN_SUFFIX), false);
});

test('check: a ledger that holds a refund is clean, and the payment is as it was', () => {
  const path = refunded();
  assert.equal(linesOf(path).length, 21);
  const check = checkLedger(path, { network: NET.id });
  assert.deepEqual(check.findings, []);
  assert.equal(check.lines, 21);
  const before = checkLedger(written(), { network: NET.id });
  assert.deepEqual({ ...check, lines: 20, path: before.path }, before, 'a refund changes nothing the check counts but the lines');
});

test('check: it never calls sound a file the ledger itself refuses to open', () => {
  const base = linesOf(refunded());
  const states = Object.keys(TRANSITIONS) as State[];
  const mutants: string[][] = [];
  for (const [index, line] of base.entries()) {
    mutants.push(base.filter((_, at) => at !== index)); //                         the line is gone
    mutants.push([...base.slice(0, index + 1), line, ...base.slice(index + 1)]); // the line is there twice
    mutants.push(base.map((other, at) => (at === index ? line.slice(0, Math.max(1, line.length >> 1)) : other))); // half the line
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if ('ledger' in parsed) continue;
    const changed = (fields: Record<string, unknown>) => mutants.push(base.map((other, at) => (at === index ? JSON.stringify({ ...parsed, ...fields }) : other)));
    for (const state of states) changed({ to: state });
    for (const state of [...states, null]) changed({ from: state });
    changed({ source: parsed.source === 'verified' ? 'reported' : 'verified' });
    changed({ paymentId: 'someone-else' });
    changed({ kind: 'reference' });
    changed({ kind: 'delivery' });
    changed({ kind: 'refund' });
    changed({ kind: undefined });
    changed({ refund: REFUND });
    if (parsed.kind === 'refund') {
      for (const refund of [undefined, null, 'yes', {}, { ...REFUND, amount: '0' }, { ...REFUND, amount: '1000001' }, { ...REFUND, amount: 5 }, { ...REFUND, transaction: '' }, { ...REFUND, sender: '' }, { ...REFUND, sender: undefined }]) {
        changed({ refund });
      }
    }
  }

  const path = fresh();
  let refused = 0;
  let sound = 0;
  for (const lines of mutants) {
    rewrite(path, lines);
    let opens = true;
    try {
      Ledger.read(path, NET);
    } catch {
      opens = false;
    }
    const check = checkLedger(path, { network: NET.id });
    if (!opens) {
      refused += 1;
      assert.ok(check.findings.length > 0, `the ledger refuses this file and the check found nothing:\n${lines.join('\n')}`);
    } else if (check.findings.length === 0) {
      sound += 1;
    }
  }
  assert.ok(refused > 100, `only ${refused} of ${mutants.length} changed files were refused: the test did not test much`);
  assert.ok(sound > 10, `only ${sound} changed files were sound to both: every change was a finding, which is not believable`);
});
