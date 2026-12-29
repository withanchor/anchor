/**
 * `ledger check <file>`: the command around `checkLedger` from
 * `@withanchor/core`. What it prints and what it exits with. The findings
 * themselves are tested in the core package.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ledger, SaleLedger, type PaymentRequest, type SaleRequest } from '@withanchor/core';
import { MPP_NETWORKS } from '@withanchor/mpp';
import { NETWORKS } from '@withanchor/x402';
import { runLedger } from '../src/ledger.ts';

const NET = { id: 'test:one', realFunds: false };
const request = (key: string): PaymentRequest => ({ idempotencyKey: key, agentId: 'agent_1', destination: '0xServiceWallet', amount: '1000000', asset: 'USDC' });

/** A ledger with one completed payment and, if asked, one left in `submitting`. */
function ledgerFile(open = false): string {
  const path = join(mkdtempSync(join(tmpdir(), 'ledger-check-')), 'some.ledger.jsonl');
  const ledger = new Ledger(path, NET);
  ledger.create('paid', request('k-paid'));
  ledger.transition('paid', 'authorized', 'reported');
  ledger.transition('paid', 'submitting', 'reported', { provider: 'mock' });
  ledger.transition('paid', 'completed', 'verified');
  if (open) {
    ledger.create('sent', request('k-sent'));
    ledger.transition('sent', 'authorized', 'reported');
    ledger.transition('sent', 'submitting', 'reported', { provider: 'mock' });
  }
  ledger.close();
  return path;
}

function run(args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = runLedger(args, { out: (line) => out.push(line), err: (line) => err.push(line) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

test('ledger check: a clean ledger exits 0 and says what it holds', () => {
  const path = ledgerFile();
  const { code, out, err } = run(['check', path]);
  assert.equal(code, 0, err);
  assert.match(out, /lines\s+5/);
  assert.match(out, /network\s+test:one/);
  assert.match(out, /payments\s+1: 1 completed/);
  assert.match(out, /needs recovery\s+none/);
  assert.match(out, /^clean$/m);
  assert.equal(err, '');
});

test('ledger check: findings exit 1, each on a line of its own with its line number', () => {
  const path = ledgerFile();
  const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean);
  lines[2] = lines[2]!.slice(0, 30);
  writeFileSync(path, lines.map((line) => line + '\n').join(''));
  appendFileSync(path, '{"seq":99,"at":"2026');

  const { code, out, err } = run(['check', path]);
  assert.equal(code, 1);
  assert.match(err, /^ {2}line 3: .*cannot be read/m);
  assert.match(err, /^ {2}line 4: payment paid: /m);
  assert.match(err, /^ {2}line 6: .*no line ending/m);
  assert.match(err, /^NOT CLEAN: 3 findings$/m);
  assert.doesNotMatch(out, /^clean$/m);
});

test('ledger check: a sound ledger with a payment that needs recovery exits 3 and lists it', () => {
  const path = ledgerFile(true);
  const { code, out, err } = run(['check', path]);
  assert.equal(code, 3);
  assert.match(out, /needs recovery\s+1/);
  assert.match(out, /^ {2}payment sent: submitting since \S+ \(line 8\)/m);
  assert.match(err, /^NOT SETTLED: 1 payment needs recovery/m);
  assert.doesNotMatch(out, /^clean$/m);
});

test('ledger check: --network must be the one the ledger is bound to', () => {
  const path = ledgerFile();
  assert.equal(run(['check', path, '--network', 'test:one']).code, 0);
  const other = run(['check', path, '--network=test:two']);
  assert.equal(other.code, 1);
  assert.match(other.err, /belongs to the network test:one, not test:two/);
});

/** Settings that name two test networks, as `setup` leaves them, and a ledger for each. `open`: the second one has a payment that needs recovery. */
function twoNetworks(open = false) {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-check-two-'));
  const paths = { first: join(dir, 'anchor.ledger.jsonl'), second: join(dir, 'tempo-moderato.ledger.jsonl') };
  const pay = (ledger: Ledger, id: string, last: 'completed' | 'submitting') => {
    ledger.create(id, request(`k-${id}`));
    ledger.transition(id, 'authorized', 'reported');
    ledger.transition(id, 'submitting', 'reported', { provider: 'mock' });
    if (last === 'completed') ledger.transition(id, 'completed', 'verified');
  };
  const first = new Ledger(paths.first, NETWORKS['base-sepolia']!);
  first.close();
  const second = new Ledger(paths.second, MPP_NETWORKS['tempo-moderato']!);
  pay(second, 'on-tempo', 'completed');
  if (open) pay(second, 'sent-on-tempo', 'submitting');
  second.close();
  const settings = join(dir, 'settings.env');
  writeFileSync(
    settings,
    [
      'ANCHOR_NETWORK=base-sepolia', `POLICY_FILE=${join(dir, 'policy.json')}`, `POLICY_PUBLIC_KEY_FILE=${join(dir, 'public-key.pem')}`, `LEDGER_PATH=${paths.first}`,
      'ANCHOR_SECOND_NETWORK=tempo-moderato', `ANCHOR_SECOND_POLICY_FILE=${join(dir, 'tempo-moderato.policy.json')}`, `ANCHOR_SECOND_LEDGER_PATH=${paths.second}`, '',
    ].join('\n'),
  );
  const check = (...more: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = runLedger(['check', '--env', settings, ...more], { out: (line) => out.push(line), err: (line) => err.push(line), cwd: dir, env: {} });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  return { paths, check };
}

test('ledger check: settings that name two networks have two ledgers, and both are checked', () => {
  const two = twoNetworks();
  const both = two.check();
  assert.equal(both.code, 0, both.err);
  assert.ok(both.out.includes(`ledger ${two.paths.first}`) && both.out.includes(`ledger ${two.paths.second}`), `one of the two was not checked:\n${both.out}`);
  assert.match(both.out, /payments\s+1: 1 completed/, 'the payment made on the second network is not shown');
  assert.equal(both.out.match(/^clean$/gm)?.length, 2);

  // One of them, by the network's name.
  const one = two.check('--network', 'tempo-moderato');
  assert.equal(one.code, 0, one.err);
  assert.ok(one.out.includes(two.paths.second) && !one.out.includes(two.paths.first), one.out);
  const other = two.check('--network=base-sepolia');
  assert.ok(other.out.includes(two.paths.first) && !other.out.includes(two.paths.second), other.out);
  const none = two.check('--network', 'base-mainnet');
  assert.equal(none.code, 2);
  assert.match(none.err, /these settings name base-sepolia and tempo-moderato, and not base-mainnet/);
});

test('ledger check: a payment that needs recovery on the second network is not passed over', () => {
  const two = twoNetworks(true);
  const both = two.check();
  assert.equal(both.code, 3, `${both.out}\n${both.err}`);
  assert.match(both.out, /payment sent-on-tempo: submitting since /);
  assert.match(both.err, /NOT SETTLED: 1 payment needs recovery/);
});

test('ledger check: a file that is not there exits 1, and bad input exits 2 with the usage', () => {
  const missing = run(['check', join(tmpdir(), 'no-such-folder-for-anchor', 'none.ledger.jsonl')]);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /no such file/);

  for (const args of [[], ['check'], ['check', 'a', 'b'], ['check', 'a', '--nonsense'], ['check', 'a', '--network'], ['repair', 'a']]) {
    const bad = run(args);
    assert.equal(bad.code, 2, args.join(' '));
    assert.match(bad.err, /usage:\s+ledger check \[<file>\]/, args.join(' '));
  }
});

test('ledger check: as a real process, and the file is left byte for byte', () => {
  const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  const path = ledgerFile(true);
  appendFileSync(path, '{"seq":99');
  const before = readFileSync(path);
  const ran = spawnSync(process.execPath, [main, 'ledger', 'check', path], { encoding: 'utf8' });
  assert.equal(ran.status, 1, ran.stderr);
  assert.match(ran.stderr, /no line ending/);
  assert.match(ran.stdout, /payment sent: submitting/);
  assert.deepEqual(readFileSync(path), before);

  const clean = spawnSync(process.execPath, [main, 'ledger', 'check', ledgerFile()], { encoding: 'utf8' });
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /^clean$/m);
});


const SALES_BINDING = { network: { id: 'eip155:84532', realFunds: false }, payTo: '0x1111111111111111111111111111111111111111' };
let nonces = 0;
const saleRequest = (): SaleRequest => {
  nonces += 1;
  return {
    key: `eip155:84532|0x036cbd53842c5426634e7929541ec2318f3dcf7e|0x2222222222222222222222222222222222222222|0x${nonces.toString(16).padStart(64, '0')}`,
    route: 'GET /v1/search',
    fingerprint: `sha256:${'ab'.repeat(32)}`,
    payer: '0x2222222222222222222222222222222222222222',
    payTo: SALES_BINDING.payTo,
    asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    authorised: '10000',
    validBefore: 1_797_674_461,
    facilitator: 'payai',
    delivery: 'included',
    flow: 'authorization',
  };
};

test('ledger check: a seller\'s sales ledger is checked by its own rules, and says so', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'ledger-check-')), 'sales.ledger.jsonl');
  const sales = new SaleLedger(path, SALES_BINDING);
  const refused = sales.receive(saleRequest());
  sales.move(refused.id, 'refused', 'facilitator');
  sales.close();
  const before = readFileSync(path);

  const clean = run(['check', path]);
  assert.equal(clean.code, 0, clean.err);
  assert.match(clean.out, /^sales ledger /);
  assert.match(clean.out, /network\s+eip155:84532/);
  assert.match(clean.out, /paid to\s+0x1111111111111111111111111111111111111111/);
  assert.match(clean.out, /sales\s+1: 1 refused/);
  assert.match(clean.out, /clean$/);

  // A sale the proxy has asked to settle and the chain has not decided: sound, and not final.
  const again = new SaleLedger(path, SALES_BINDING);
  const open = again.receive(saleRequest());
  again.move(open.id, 'verified', 'facilitator');
  again.move(open.id, 'settling', 'proxy');
  again.close();
  const notFinal = run(['check', path]);
  assert.equal(notFinal.code, 3);
  assert.match(notFinal.out, new RegExp(`sale ${open.id}: settling since`));
  assert.match(notFinal.err, /NOT FINAL: 1 sale is not final/);

  assert.equal(run(['check', path, '--network', 'eip155:8453']).code, 1, 'bound to another network');

  // A line the sales ledger would never write: delivered before any settlement (S1).
  appendFileSync(path, JSON.stringify({ seq: 99, at: '2026-12-14T00:00:00.000Z', saleId: open.id, from: 'settling', to: 'settling', source: 'proxy', kind: 'delivered', delivery: { bytes: 1, sha256: 'ab'.repeat(32), complete: true } }) + '\n');
  const damaged = run(['check', path]);
  assert.equal(damaged.code, 1);
  assert.match(damaged.err, /line \d+: sale sale_[0-9a-f]+: nothing is delivered for a sale that is settling/);
  assert.ok(readFileSync(path).subarray(0, before.length).equals(before), 'read only');
});
