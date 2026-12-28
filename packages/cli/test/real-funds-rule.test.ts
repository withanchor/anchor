/**
 * Signing a rule for real funds: the person types its total before the
 * passphrase is asked for. Nothing is suggested, and a wrong answer signs
 * nothing. A rule for a test network is signed as it always was.
 *
 * Everything is in temporary folders. The keystores are made for the test,
 * hold wallets nobody uses, and are read here for one thing: what each says
 * of itself in the clear.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { SignedPolicy } from '@withanchor/core';
import { createKeystore, KEYSTORE_FILE } from '@withanchor/signer';
import { runCreate, runPolicy } from '../src/policy.ts';

const DESTINATION = '0x5085249D9cf732f9B54cCd7991A5799Ef86F509e';
const T0 = new Date('2026-12-05T12:00:00Z');
const PASSPHRASE = 'a passphrase made up for this test';
/** 0.05 USDC a payment, 5 in total. */
const TERMS = ['--asset', 'USDC', '--max-per-payment', '50000', '--max-total', '5000000', '--destination', DESTINATION, '--expires-in', '1h'];
const QUESTION = 'This rule is for REAL FUNDS: up to 0.05 USDC a payment and 5 USDC in total, until 2026-12-05T13:00:00.000Z. Type the total, in USDC, to sign it: ';

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'real-rule-'));
  const key = join(dir, 'keys', 'rule-key.sealed.json');
  const files = ['--signing-key', key, '--public-key', join(dir, 'public-key.pem'), '--out', join(dir, 'policy.json')];
  return { dir, key, rule: join(dir, 'policy.json'), create: ['create', ...files, ...TERMS] };
}
/** Put a wallet keystore beside the rule key, as `signer init` leaves them. */
function keystoreBeside(key: string, realFunds: boolean): void {
  mkdirSync(dirname(key), { recursive: true });
  const { sealed } = createKeystore({ rulePublicKey: generateKeyPairSync('ed25519').publicKey, realFunds }, PASSPHRASE);
  writeFileSync(join(dirname(key), KEYSTORE_FILE), JSON.stringify(sealed));
}

/** Run it with a person who answers the plain questions with `answers`, in order, and presses Enter after that. */
async function run(args: string[] | [string[], ...string[][]], answers: string[] = [], over: { line?: boolean; env?: Record<string, string> } = {}) {
  const events: Array<['out' | 'err' | 'line' | 'secret', string]> = [];
  const left = [...answers];
  const io = {
    out: (line: string) => void events.push(['out', line]),
    err: (line: string) => void events.push(['err', line]),
    now: () => T0,
    terminal: true,
    secret: async (question: string) => {
      events.push(['secret', question]);
      return PASSPHRASE;
    },
    ...(over.line === false ? {} : {
      line: async (question: string) => {
        events.push(['line', question]);
        return left.shift() ?? '';
      },
    }),
    env: over.env ?? {},
  };
  const code = Array.isArray(args[0]) ? await runCreate(args as [string[], ...string[][]], io) : await runPolicy(args as string[], io);
  const of = (kind: string) => events.filter(([one]) => one === kind).map(([, text]) => text);
  return { code, events, lines: of('line'), secrets: of('secret'), out: of('out').join('\n'), err: of('err').join('\n') };
}
const signedIn = (path: string) => (JSON.parse(readFileSync(path, 'utf8')) as SignedPolicy).policy;

test('a rule for real funds: both amounts are shown in USDC, and the total is typed before the passphrase', async () => {
  const w = workspace();
  keystoreBeside(w.key, true);
  const made = await run(w.create, ['5']);
  assert.equal(made.code, 0, made.err);
  assert.deepEqual(made.lines, [QUESTION]);
  assert.ok(made.events.findIndex(([kind]) => kind === 'line') < made.events.findIndex(([kind]) => kind === 'secret'), 'asked before the passphrase');
  assert.equal(signedIn(w.rule).maxTotal, '5000000');

  // The same amount written another way is the same amount.
  for (const answer of ['5.0', '5.000000', ' 5 ', '05']) assert.equal((await run([...w.create, '--replace'], [answer])).code, 0, answer);
});

test('anything but the total signs nothing, and the passphrase is never asked for', async () => {
  const w = workspace();
  keystoreBeside(w.key, true);
  for (const answer of ['', 'yes', 'y', '5000000', '0.05', '4.999999', '5.0000001', '50', '-5', '5 USD', '5,0', '5e0', '0x5', '٥']) {
    const refused = await run(w.create, [answer]);
    assert.equal(refused.code, 1, JSON.stringify(answer));
    assert.equal(refused.err, "policy: that is not this rule's total. Nothing was signed");
    assert.deepEqual(refused.secrets, [], 'no passphrase was asked for');
    assert.equal(refused.lines.length, 1, 'and it is not asked twice');
    assert.ok(!existsSync(w.rule) && !existsSync(w.key), 'nothing was made');
  }
  // Nobody to ask that question: nothing is signed either.
  const nobody = await run(w.create, [], { line: false });
  assert.equal(nobody.code, 1);
  assert.match(nobody.err, /this rule is for real funds, and there is nobody to type its total\. Nothing was signed/);
  assert.deepEqual(nobody.secrets, []);
});

test('what tells that funds are real: the keystore, the settings or the environment, and any one is enough', async () => {
  // Settings that name a network with real funds, beside a keystore for test networks.
  const w = workspace();
  keystoreBeside(w.key, false);
  const settings = join(w.dir, 'settings.env');
  writeFileSync(settings, `ANCHOR_NETWORK=base-mainnet\nPOLICY_FILE=${w.rule}\nPOLICY_PUBLIC_KEY_FILE=${join(w.dir, 'public-key.pem')}\n`);
  assert.deepEqual((await run(['create', '--signing-key', w.key, '--env', settings, ...TERMS])).lines, [QUESTION]);
  // The environment, where no settings are read.
  const e = workspace();
  assert.deepEqual((await run(e.create, [], { env: { ANCHOR_NETWORK: 'polygon' } })).lines, [QUESTION]);
  // A keystore that cannot be read is not taken to be one for tests.
  const broken = workspace();
  keystoreBeside(broken.key, false);
  writeFileSync(join(dirname(broken.key), KEYSTORE_FILE), '{"about":{"realFunds":false}}');
  assert.deepEqual((await run(broken.create)).lines, [QUESTION]);
});

test('a rule for a test network is signed as before, with no question', async () => {
  const w = workspace();
  keystoreBeside(w.key, false);
  const made = await run(w.create);
  assert.equal(made.code, 0, made.err);
  assert.deepEqual(made.lines, []);
  assert.ok(!made.out.includes('REAL FUNDS') && !made.out.includes('not known'));
});

test('where nothing says whether funds are real, that is said, with the amounts in USDC', async () => {
  const w = workspace();
  const made = await run(w.create);
  assert.equal(made.code, 0, made.err);
  assert.deepEqual(made.lines, []);
  const said = made.events.findIndex(([kind, text]) => kind === 'out' && text === 'It is not known here whether this rule is for real funds: nothing read here names a network. In USDC it allows up to 0.05 a payment and 5 in total.');
  assert.ok(said >= 0 && said < made.events.findIndex(([kind]) => kind === 'secret'), made.out);
});

test('a rule for real funds in an asset that is not paid with real funds is not signed', async () => {
  const w = workspace();
  keystoreBeside(w.key, true);
  const refused = await run(w.create.map((arg) => (arg === 'USDC' ? 'OUSD' : arg)), ['5']);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /this rule is for real funds, and OUSD is not an asset Anchor pays in there \(USDC is\)\. Nothing was signed/);
  assert.deepEqual([...refused.lines, ...refused.secrets], []);
});

test('two rules signed together: each total is typed, and one wrong answer signs neither', async () => {
  const w = workspace();
  keystoreBeside(w.key, true);
  const [, ...first] = w.create;
  const second = first.map((arg) => (arg === w.rule ? join(w.dir, 'second.json') : arg === '5000000' ? '7000000' : arg));
  const refused = await run([first, second], ['5', '5']);
  assert.equal(refused.code, 1);
  assert.equal(refused.lines.length, 2);
  assert.deepEqual(refused.secrets, []);
  assert.ok(!existsSync(w.rule) && !existsSync(join(w.dir, 'second.json')));
  assert.equal((await run([first, second], ['5', '7'])).code, 0);
  assert.equal(signedIn(join(w.dir, 'second.json')).maxTotal, '7000000');
});

test('a rule is signed in two places in the packages: here, and in the first run, which types its total too where funds are real', () => {
  const packages = join(import.meta.dirname, '..', '..');
  const sources = readdirSync(packages, { recursive: true, encoding: 'utf8' })
    .map((path) => path.replaceAll('\\', '/'))
    .filter((path) => /^[a-z0-9-]+\/src\/.*\.ts$/.test(path));
  assert.ok(sources.length > 50, 'the sources were found');
  const signing = sources.filter((path) => /(?<!function )\bsignPolicy\(/.test(readFileSync(join(packages, path), 'utf8')));
  assert.deepEqual(signing.sort(), ['cli/src/policy.ts', 'signer/src/first-run.ts']);
  // Without --real-funds the first run offers test networks alone. One value picks the networks and what is sealed, so neither is for real funds without the other.
  const firstRun = readFileSync(join(packages, 'signer', 'src', 'first-run.ts'), 'utf8');
  assert.match(firstRun, /filter\(\(network\) => !network\.realFunds\)/);
  assert.match(firstRun, /createKeystore\(\{ rulePublicKey: ruleKey, realFunds: options\.realFunds \}/);
  // What asks for the total is one function, and both ask with it.
  const asking = sources.filter((path) => /(?<!function )\btotalTyped\(/.test(readFileSync(join(packages, path), 'utf8')));
  assert.deepEqual(asking.sort(), ['cli/src/policy.ts', 'signer/src/commands.ts']);
});
