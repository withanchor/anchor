/**
 * The question a signer for real funds asks once: does the person know that
 * their rules are the only limit now (limits.ts).
 *
 * Run in-process, with the terminal stood in for, and once as a real process
 * with none. The keystores are made here, in folders of their own, and hold
 * nothing: what makes one "for real funds" is a word in it. Every passphrase
 * is made up and every port is a free one.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Interrupted, JOURNAL_FILE, KEYSTORE_FILE, LIMITS_FILE, limitsUnread, LOG_FILE, readSealed, RULE_KEY_FILE, runSigner, type SignerIo } from '../src/index.ts';

const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const PASSPHRASE = 'made up for this test, twice over';
const WORDS = 'my rules are the limit';

const folder = () => join(mkdtempSync(join(tmpdir(), 'signer-limits-')), 'state');

/** Run it with a person who answers. It is stopped as soon as it serves. */
async function run(args: string[], over: Partial<SignerIo> & { answer?: string } = {}) {
  const out: string[] = [];
  const asked: string[] = [];
  let served = false;
  const { answer = '', ...io } = over;
  const code = await runSigner(args, {
    out: (line) => out.push(line),
    secret: async (question) => {
      asked.push(question);
      return PASSPHRASE;
    },
    line: async (question) => {
      asked.push(question);
      return answer;
    },
    terminal: true,
    execArgv: ['--disable-sigusr1'],
    env: {},
    serving: async () => void (served = true),
    ...io,
  });
  return { code, out: out.join('\n'), asked, served };
}
const start = (dir: string, over: Parameters<typeof run>[1] = {}, ...form: string[]) => run(['start', '--dir', dir, '--port', '0', ...form], over);

/** A keystore as an earlier version left it: with no note beside it. */
async function old(...more: string[]): Promise<string> {
  const dir = folder();
  const made = await run(['init', '--dir', dir, ...more]);
  assert.equal(made.code, 0, made.out);
  rmSync(join(dir, LIMITS_FILE), { force: true });
  return dir;
}

let real: string;
before(async () => {
  real = await old('--real-funds');
});
const note = () => join(real, LIMITS_FILE);
const fresh = () => rmSync(note(), { force: true });

test('an old signer for real funds asks before the passphrase, and starts once the words are typed', async () => {
  fresh();
  assert.equal(limitsUnread(real), true);
  const first = await start(real, { answer: WORDS });
  // Said at every start, asked or not.
  assert.match(first.out, /^limits     your signed rules alone\. This version has no limit of its own on a payment or a total$/m);
  assert.equal(first.code, 0, first.out);
  assert.equal(first.served, true);
  assert.equal(first.asked.length, 2);
  assert.equal(first.asked[0], `Type "${WORDS}" to go on: `);
  assert.match(first.asked[1]!, /^Wallet passphrase/);
  // What it says: what earlier versions held to, that this one does not, which rules that is about, and that a rule replaced still counts.
  for (const said of [/0\.10 USDC a payment and 2\.00 USDC in all/, /the rules you signed are the only limit/, /every rule signed with this rule key that has not ended/, /also one you have replaced/, /do not go on/, /https:\/\/withanchor\.dev\/docs\/caps\//]) assert.match(first.out, said);

  // Once. And every start says what the limit is, whatever the note holds.
  const second = await start(real);
  assert.equal(second.code, 0, second.out);
  assert.equal(second.asked.length, 1);
  assert.ok(!second.out.includes('fixed limits'));

  // The note names the wallet and the rule key, which anybody may know, and nothing else of the keystore.
  const { address, ruleKey } = readSealed(join(real, KEYSTORE_FILE)).about;
  const written = JSON.parse(readFileSync(note(), 'utf8')) as Record<string, unknown>;
  assert.deepEqual(Object.keys(written).sort(), ['readAt', 'ruleKey', 'version', 'wallet']);
  assert.equal(written.wallet, address);
  assert.equal(written.ruleKey, ruleKey);
});

test('anything but the words: it does not start, no passphrase is asked for, and it asks again', async () => {
  fresh();
  const before = readdirSync(real).map((name) => readFileSync(join(real, name), 'utf8'));
  for (const answer of ['', 'yes', 'y', 'My rules are the limit', `${WORDS}.`, PASSPHRASE]) {
    const refused = await start(real, { answer });
    assert.equal(refused.code, 1, answer);
    assert.equal(refused.served, false);
    assert.equal(refused.asked.length, 1, 'the passphrase was asked for');
    assert.match(refused.out, /signer: not started\. Nothing was signed and nothing was changed$/);
    if (answer !== '') assert.ok(!refused.out.split('\n').at(-1)!.includes(answer), 'what was typed is repeated');
  }
  // The terminal went away, or Ctrl-C.
  const gone = await start(real, { line: () => Promise.reject(new Interrupted('the terminal is gone')) });
  assert.equal(gone.code, 1);
  assert.equal(gone.served, false);
  assert.deepEqual(readdirSync(real).map((name) => readFileSync(join(real, name), 'utf8')), before);
});

test('the words are noted only once the passphrase has opened the keystore', async () => {
  fresh();
  const wrong = await start(real, { answer: WORDS, secret: async () => 'not the one it was made with' });
  assert.equal(wrong.code, 1);
  assert.equal(existsSync(note()), false);
  assert.equal(limitsUnread(real), true);
});

test('a note that cannot be read, or is for another wallet or another rule key, is no note', async () => {
  fresh();
  assert.equal((await start(real, { answer: WORDS })).code, 0);
  const good = JSON.parse(readFileSync(note(), 'utf8')) as Record<string, unknown>;
  const another = '0x1111111111111111111111111111111111111111';
  const bad = ['', '{', 'null', '[]', '"read"', '{}', JSON.stringify({ ...good, wallet: another }), JSON.stringify({ ...good, ruleKey: 'f'.repeat(64) }), JSON.stringify({ ...good, version: 2 }), JSON.stringify({ ...good, wallet: undefined }), JSON.stringify([good])];
  for (const text of bad) {
    writeFileSync(note(), text);
    assert.equal(limitsUnread(real), true, text);
  }
  const asked = await start(real);
  assert.equal(asked.code, 1);
  assert.equal(asked.served, false);
  // A folder in its place: it asks, starts, and says that it will ask again.
  fresh();
  mkdirSync(note());
  try {
    const unwritten = await start(real, { answer: WORDS });
    assert.equal(unwritten.code, 0, unwritten.out);
    assert.match(unwritten.out, /could not be written.*asked again/);
    assert.equal(limitsUnread(real), true);
  } finally {
    rmSync(note(), { recursive: true });
  }
  // Put right by the next answer.
  writeFileSync(note(), '{');
  assert.equal((await start(real, { answer: WORDS })).code, 0);
  assert.equal(limitsUnread(real), false);
});

test('started to go on after its terminal, and in a window of its own: the question is asked there, first, and holds the start', async () => {
  for (const window of [false, true]) {
    fresh();
    let left = 0;
    const lasting = { window, leave: () => void left++ };
    const refused = await start(real, { lasting }, '--lasting');
    assert.equal(refused.code, 1);
    assert.equal(refused.served, false);
    assert.equal(left, 0);
    if (window) assert.match(refused.out, /^Anchor signer\./);
    const started = await start(real, { lasting, answer: WORDS }, '--lasting');
    assert.equal(started.code, 0, started.out);
    assert.equal(left, 1, 'the terminal was let go of after the question');
    assert.deepEqual(started.asked.map((question) => /^Wallet/.test(question)), [false, true]);
  }
  rmSync(join(real, LOG_FILE), { force: true });
});

test('with nobody at a terminal it does not start, asks nothing, and says what a person runs', async () => {
  fresh();
  const nobody = { terminal: false, line: () => assert.fail('something was asked'), secret: () => assert.fail('a passphrase was asked for') };
  for (const form of ['--lasting', '--here']) {
    const refused = await start(real, nobody, form);
    assert.equal(refused.code, 2);
    assert.match(refused.out, /needs a person at a terminal/);
    assert.match(refused.out, /has a question about its limits.*npx @withanchor\/cli signer/s);
  }
  // As a real process, with something piped to it: it ends by itself, and does not wait.
  const ran = spawnSync(process.execPath, ['--disable-sigusr1', MAIN, 'start', '--lasting', '--dir', real, '--port', '0'], { input: `${WORDS}\n${PASSPHRASE}\n`, encoding: 'utf8', timeout: 120_000 });
  assert.equal(ran.status, 2, ran.stderr);
  assert.match(ran.stderr, /has a question about its limits.*npx @withanchor\/cli signer/s);
  assert.equal(existsSync(note()), false);
  // Read already: only the terminal is missing.
  assert.equal((await start(real, { answer: WORDS })).code, 0);
  assert.ok(!(await start(real, nobody)).out.includes('question about its limits'));
});

test('a keystore for test networks is never asked, and gets no note', async () => {
  const dir = await old();
  assert.equal(limitsUnread(dir), false);
  const ran = await start(dir, { line: () => assert.fail('something was asked') });
  assert.equal(ran.code, 0, ran.out);
  assert.equal(existsSync(join(dir, LIMITS_FILE)), false);
});

test('a keystore made now is not asked, unless its rule key is older: rules may have been signed with that one', async () => {
  const dir = folder();
  const made = await run(['init', '--real-funds', '--dir', dir]);
  assert.equal(made.code, 0, made.out);
  assert.equal(limitsUnread(dir), false);
  assert.equal((await start(dir)).asked.length, 1);

  // The keystore is moved away and another is made for the rule key that stayed.
  for (const name of [KEYSTORE_FILE, JOURNAL_FILE, LIMITS_FILE]) rmSync(join(dir, name));
  assert.ok(existsSync(join(dir, RULE_KEY_FILE)));
  assert.equal((await run(['init', '--real-funds', '--dir', dir])).code, 0);
  assert.equal(limitsUnread(dir), true);
});

test('no keystore, or one that cannot be read: there is no question to ask, and the start says what is wrong', async () => {
  const dir = folder();
  assert.equal(limitsUnread(dir), false);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, KEYSTORE_FILE), '{');
  assert.equal(limitsUnread(dir), false);
  const ran = await start(dir);
  assert.equal(ran.code, 1);
  assert.equal(ran.asked.length, 0);
});
