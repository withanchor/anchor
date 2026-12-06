/**
 * The files the signer keeps: a sealed secret, the wallet keystore, the
 * sealed rule key, and the journal that is its count.
 *
 * Every key here is made when the tests run and thrown away.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  createKeystore,
  fingerprintOf,
  Journal,
  JournalError,
  MIN_PASSPHRASE_LENGTH,
  openKeystore,
  openRuleKey,
  readSealed,
  seal,
  SealError,
  sealRuleKey,
  unseal,
  writeSealed,
  type Sealed,
} from '../src/index.ts';

const PASSPHRASE = 'nine slow herons at dusk';
const folder = () => mkdtempSync(join(tmpdir(), 'signer-keys-'));

test('a sealed secret opens with its passphrase and with nothing else', () => {
  const secret = randomBytes(32);
  const sealed = seal(secret, PASSPHRASE, { kind: 'test' });
  assert.deepEqual(unseal(sealed, PASSPHRASE).secret, secret);
  assert.deepEqual(unseal(JSON.parse(JSON.stringify(sealed)), PASSPHRASE).about, { kind: 'test' });

  const text = JSON.stringify(sealed);
  assert.ok(!text.includes(secret.toString('hex')) && !text.includes(secret.toString('base64')), 'the secret is in the file');
  assert.ok(!text.includes(PASSPHRASE));

  for (const wrong of ['nine slow herons at dawn', '', PASSPHRASE.toUpperCase()]) {
    assert.throws(
      () => unseal(sealed, wrong),
      (error: Error) => error instanceof SealError && !error.message.includes(PASSPHRASE) && !error.message.includes(wrong || 'never'),
    );
  }
});

test('a sealed file that was edited does not open, and says no more than a wrong passphrase does', () => {
  const sealed = seal(randomBytes(32), PASSPHRASE, { kind: 'wallet', address: '0xabc', realFunds: false });
  const wrong = (() => {
    try {
      unseal(sealed, 'not the passphrase at all');
    } catch (error) {
      return (error as Error).message;
    }
    return assert.fail('opened');
  })();

  const edits: Array<(file: Sealed) => void> = [
    (file) => (file.about = { ...file.about, realFunds: true }),
    (file) => (file.about = { ...file.about, address: '0xdef' }),
    (file) => (file.ciphertext = Buffer.from(file.ciphertext, 'base64').reverse().toString('base64')),
    (file) => (file.salt = randomBytes(16).toString('base64')),
    (file) => (file.tag = randomBytes(16).toString('base64')),
  ];
  for (const edit of edits) {
    const copy = JSON.parse(JSON.stringify(sealed)) as Sealed;
    edit(copy);
    assert.throws(() => unseal(copy, PASSPHRASE), (error: Error) => error instanceof SealError && error.message === wrong);
  }
  for (const notOne of [null, 'sealed', {}, { ...sealed, anchor: 'sealed/v0' }, { ...sealed, kdf: 'pbkdf2' }]) {
    assert.throws(() => unseal(notOne, PASSPHRASE), SealError);
  }
});

test('a sealed file asking for less work than the constant, or absurdly more, is refused before any is done', () => {
  const sealed = seal(randomBytes(32), PASSPHRASE, { kind: 'test' });
  for (const n of [2, 1024, sealed.n / 2, sealed.n * 64]) {
    assert.throws(() => unseal({ ...sealed, n }, PASSPHRASE), /work/);
  }
  assert.throws(() => unseal({ ...sealed, r: 1 }, PASSPHRASE), /work/);
  assert.throws(() => unseal({ ...sealed, p: 64 }, PASSPHRASE), /work/);
});

test('a passphrase shorter than the floor seals nothing', () => {
  assert.equal(MIN_PASSPHRASE_LENGTH, 14);
  assert.throws(() => seal(randomBytes(32), 'thirteen char', { kind: 'test' }), /at least 14 characters/);
  assert.throws(() => seal(randomBytes(32), '', { kind: 'test' }), /at least 14 characters/);
});

test('a sealed file is written once and never over another', () => {
  const path = join(folder(), 'deep', 'wallet.keystore.json');
  const first = seal(randomBytes(32), PASSPHRASE, { kind: 'test' });
  writeSealed(path, first);
  assert.deepEqual(readSealed(path), first);
  assert.throws(() => writeSealed(path, seal(randomBytes(32), PASSPHRASE, { kind: 'test' })), /already/);
  assert.deepEqual(readSealed(path), first);
  assert.throws(() => readSealed(join(folder(), 'missing.json')), SealError);
  const junk = join(folder(), 'junk.json');
  writeFileSync(junk, 'not json');
  assert.throws(() => readSealed(junk), SealError);
});

test('the keystore holds the wallet key and the pinned rule key together, and gives the wallet key to nobody', async () => {
  const walletKey = generatePrivateKey();
  const developer = generateKeyPairSync('ed25519');
  const made = createKeystore({ walletKey, rulePublicKey: developer.publicKey }, PASSPHRASE);
  assert.equal(made.address, privateKeyToAccount(walletKey).address);
  assert.equal(made.fingerprint, fingerprintOf(developer.publicKey));
  assert.match(made.fingerprint, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(made).toLowerCase().includes(walletKey.slice(2).toLowerCase()));

  const open = openKeystore(JSON.parse(JSON.stringify(made.sealed)), PASSPHRASE);
  assert.equal(open.address, made.address);
  assert.equal(open.id, made.id);
  assert.equal(open.realFunds, false);
  assert.equal(open.fingerprint, made.fingerprint);
  assert.equal(open.journalKey.length, 32);
  // The pinned key is the developer's: what the developer signs, it verifies.
  const message = Buffer.from('a rule');
  assert.ok(verify(null, message, open.pinned, sign(null, message, developer.privateKey)));
  // Nothing it hands back, and nothing it prints as, holds the key.
  const shown = JSON.stringify(open, (_key, value) => (typeof value === 'bigint' ? String(value) : value)) + Object.keys(open).join(',');
  assert.ok(!shown.toLowerCase().includes(walletKey.slice(2).toLowerCase()), 'the opened keystore shows the wallet key');
  assert.equal(typeof open.signTypedData, 'function');

  assert.throws(() => openKeystore(made.sealed, 'some other passphrase'), SealError);
  // A sealed file of another kind is not a keystore, even with the right passphrase.
  assert.throws(() => openKeystore(sealRuleKey(developer.privateKey, PASSPHRASE), PASSPHRASE), /not a wallet keystore/);

  // A keystore made without a key makes its own, and a different one each time.
  const fresh = createKeystore({ rulePublicKey: developer.publicKey }, PASSPHRASE);
  assert.notEqual(fresh.address, made.address);
  assert.notEqual(fresh.id, made.id);
  assert.throws(() => createKeystore({ walletKey: '0x1234' as `0x${string}`, rulePublicKey: developer.publicKey }, PASSPHRASE), /32-byte/);
  assert.throws(() => createKeystore({ rulePublicKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey }, PASSPHRASE), /Ed25519/);
});

test('the sealed rule key signs what the pinned key verifies, and is not a PEM anyone can read', () => {
  const developer = generateKeyPairSync('ed25519');
  const sealed = sealRuleKey(developer.privateKey, PASSPHRASE);
  const text = JSON.stringify(sealed);
  assert.ok(!text.includes('PRIVATE KEY'));
  const raw = (developer.privateKey.export({ format: 'jwk' }) as { d: string }).d;
  assert.ok(!text.includes(raw) && !text.includes(Buffer.from(raw, 'base64url').toString('base64')));
  assert.equal(sealed.about.fingerprint, fingerprintOf(developer.publicKey));

  const opened = openRuleKey(sealed, PASSPHRASE);
  const message = Buffer.from('a rule');
  assert.ok(verify(null, message, developer.publicKey, sign(null, message, opened)));
  assert.throws(() => openRuleKey(sealed, 'some other passphrase'), SealError);
  assert.throws(() => openRuleKey(createKeystore({ rulePublicKey: developer.publicKey }, PASSPHRASE).sealed, PASSPHRASE), /not a rule key/);
});

const entry = (over: Record<string, unknown> = {}) => ({
  network: 'eip155:84532',
  realFunds: false,
  asset: 'USDC',
  payer: '0x00000000000000000000000000000000000000aa',
  to: '0x00000000000000000000000000000000000000bb',
  value: '10000',
  validBefore: 1_800_000_000,
  nonce: `0x${randomBytes(32).toString('hex')}`,
  policyId: 'pol_a',
  policyVersion: 1,
  ...over,
});

test('the journal: what is appended is on disk at once and is there when it is opened again', () => {
  const path = join(folder(), 'signatures.journal.jsonl');
  const key = randomBytes(32);
  const journal = Journal.create(path, { key, keystoreId: 'ks_1' });
  const first = journal.append(entry());
  assert.equal(readFileSync(path, 'utf8').trimEnd().split('\n').length, 2, 'the line is not on disk');
  journal.append(entry({ policyId: 'pol_b', policyVersion: 3 }));
  assert.ok(journal.has(first.nonce));
  assert.ok(journal.has(first.nonce.toUpperCase().replace('0X', '0x')));
  assert.ok(!journal.has(`0x${'0'.repeat(64)}`));
  assert.equal(journal.highestVersion('pol_b'), 3);
  assert.equal(journal.highestVersion('pol_none'), 0);
  journal.close();
  journal.close();
  assert.throws(() => journal.append(entry()), JournalError);

  const again = Journal.open(path, { key, keystoreId: 'ks_1' });
  assert.equal(again.entries.length, 2);
  assert.deepEqual(again.entries[0], first);
  again.append(entry());
  again.close();
  assert.equal(Journal.open(path, { key, keystoreId: 'ks_1' }).entries.length, 3);

  assert.throws(() => Journal.create(path, { key, keystoreId: 'ks_1' }), /already/);
  assert.throws(() => Journal.open(join(folder(), 'none.jsonl'), { key, keystoreId: 'ks_1' }), (error: Error) => error instanceof JournalError && /not there/.test(error.message));
});

test('the journal: a line that was edited, added, removed from the middle or reordered stops it from opening', () => {
  const key = randomBytes(32);
  const make = () => {
    const path = join(folder(), 'signatures.journal.jsonl');
    const journal = Journal.create(path, { key, keystoreId: 'ks_1' });
    for (let i = 0; i < 4; i++) journal.append(entry({ value: String(10000 + i) }));
    journal.close();
    return { path, lines: readFileSync(path, 'utf8').trimEnd().split('\n') };
  };
  const write = (path: string, lines: string[]) => writeFileSync(path, lines.join('\n') + '\n');
  const refusedToOpen = (path: string) => assert.throws(() => Journal.open(path, { key, keystoreId: 'ks_1' }), JournalError);

  // A smaller amount written into a line, to make room in a total.
  let j = make();
  write(j.path, j.lines.map((line, i) => (i === 2 ? line.replace('"10001"', '"1"') : line)));
  refusedToOpen(j.path);

  // A line taken out of the middle.
  j = make();
  write(j.path, j.lines.filter((_line, i) => i !== 2));
  refusedToOpen(j.path);

  // Two lines swapped.
  j = make();
  write(j.path, [j.lines[0]!, j.lines[2]!, j.lines[1]!, j.lines[3]!, j.lines[4]!]);
  refusedToOpen(j.path);

  // A line added by someone without the key: a copy of a real one, and one made up.
  j = make();
  write(j.path, [...j.lines, j.lines[4]!]);
  refusedToOpen(j.path);
  j = make();
  write(j.path, [...j.lines, JSON.stringify({ ...JSON.parse(j.lines[4]!), seq: 5, value: '1' })]);
  refusedToOpen(j.path);

  // The first line, which ties the journal to its keystore.
  j = make();
  write(j.path, j.lines.slice(1));
  refusedToOpen(j.path);

  // Another keystore's key, and another keystore's id.
  j = make();
  assert.throws(() => Journal.open(j.path, { key: randomBytes(32), keystoreId: 'ks_1' }), JournalError);
  assert.throws(() => Journal.open(j.path, { key, keystoreId: 'ks_2' }), JournalError);

  // Not JSON at all, in the middle.
  j = make();
  write(j.path, [j.lines[0]!, 'not json', ...j.lines.slice(1)]);
  refusedToOpen(j.path);
});

test('the journal: an unfinished last line is a signature that was never given; it is set aside, not lost and not counted', () => {
  const path = join(folder(), 'signatures.journal.jsonl');
  const key = randomBytes(32);
  const journal = Journal.create(path, { key, keystoreId: 'ks_1' });
  journal.append(entry());
  journal.close();
  appendFileSync(path, '{"seq":2,"at":"2026-12-06T12:00:00.000Z","network":"eip155:845');

  const opened = Journal.open(path, { key, keystoreId: 'ks_1' });
  assert.equal(opened.entries.length, 1);
  assert.ok(existsSync(`${path}.torn`));
  assert.match(readFileSync(`${path}.torn`, 'utf8'), /"network":"eip155:845/);
  assert.ok(readFileSync(path, 'utf8').endsWith('\n'));
  opened.append(entry());
  opened.close();
  assert.equal(Journal.open(path, { key, keystoreId: 'ks_1' }).entries.length, 2);
});

test('the journal: a limit, shown and not hidden. An older copy of the whole file still opens', () => {
  const path = join(folder(), 'signatures.journal.jsonl');
  const key = randomBytes(32);
  const journal = Journal.create(path, { key, keystoreId: 'ks_1' });
  journal.append(entry());
  const older = readFileSync(path);
  journal.append(entry());
  journal.append(entry());
  journal.close();

  // Whoever can write the file can put an earlier copy back. The chain of
  // MACs cannot tell: every line in it is one the signer wrote. The start
  // banner shows the count so that a person can.
  writeFileSync(path, older);
  assert.equal(Journal.open(path, { key, keystoreId: 'ks_1' }).entries.length, 1);
});
