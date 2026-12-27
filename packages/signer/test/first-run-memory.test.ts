/**
 * After a first run the signer goes on in the same process. What of the
 * passphrase and of the key that signs rules can that process still reach?
 *
 * Real: the program, its prompts, Node's own snapshot of everything the
 * program can reach, taken once it serves, after a forced clean-up. What
 * this shows is "no copy the program can reach". It does not show that no
 * trace is left in memory that was freed: Node has no way to wipe that.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { seal, unseal } from '../src/seal.ts';
import { firstArgs, madeUp, place, runProcess, twoArgs } from './first-run-help.ts';

const SLOW = { timeout: 120_000 };

interface Reached {
  strings: string;
  privateKeys: number;
  blocks: Buffer;
}

function read(folder: string): Reached {
  const heap = JSON.parse(readFileSync(join(folder, 'heap.json'), 'utf8')) as { snapshot: { meta: { node_fields: string[]; node_types: [string[]] } }; nodes: number[]; strings: string[] };
  const { node_fields: fields, node_types: types } = heap.snapshot.meta;
  const [type, name] = [fields.indexOf('type'), fields.indexOf('name')];
  let privateKeys = 0;
  for (let i = 0; i < heap.nodes.length; i += fields.length) {
    if (types[0][heap.nodes[i + type]!] === 'object' && heap.strings[heap.nodes[i + name]!] === 'PrivateKeyObject') privateKeys += 1;
  }
  return { strings: heap.strings.join('\n'), privateKeys, blocks: readFileSync(join(folder, 'blocks.bin')) };
}

/** Node keeps a long text that was typed letter by letter in pieces, the first of them 12 letters long. */
const holds = (text: string, secret: string) => text.includes(secret) || text.includes(secret.slice(0, 12));

for (const [args, rules, two] of [[firstArgs, '', false], [firstArgs, '', true], [twoArgs, ', two rules', false], [twoArgs, ', two rules', true]] as const) {
  test(`once it serves, the process reaches no passphrase and no key that signs rules (${two ? 'two passphrases' : 'one passphrase'}${rules})`, SLOW, async () => {
    const at = place();
    const [first, second] = [madeUp().slice(6), madeUp().slice(6)];
    const folder = mkdtempSync(join(tmpdir(), 'signer-memory-'));
    const ran = await runProcess(args(at, ['--any-seller', ...(two ? ['--two-passphrases'] : [])]), two ? [first, first, second, second] : [first, first], { FIRST_RUN_MEMORY: folder });
    try {
      assert.notEqual(ran.url, '', ran.shown);
      const reached = read(folder);
      for (const secret of two ? [first, second] : [first]) {
        assert.ok(!holds(reached.strings, secret), 'a passphrase is within reach');
        assert.ok(!reached.blocks.includes(secret), 'a passphrase is in a block that short buffers are cut from');
      }
      assert.equal(reached.privateKeys, reference, 'a key that signs rules is within reach');
      // It is the signer that was looked at, and it can still sign: its wallet key is there, as it has to be.
      assert.ok(reached.strings.includes('signTempoTransfer'));
    } finally {
      await ran.end();
    }
  });
}

test('sealing and opening wipe the bytes of the passphrase', () => {
  const passphrase = madeUp();
  /** The block that the next short buffer is cut from. */
  const block = () => Buffer.from(Buffer.from('a').buffer);
  const looked = [block()];
  const sealed = seal(Buffer.from('nothing'), passphrase, {});
  looked.push(block());
  unseal(sealed, passphrase);
  looked.push(block());
  assert.ok(!looked.some((bytes) => bytes.includes(passphrase)), 'a passphrase is in a block that short buffers are cut from');
  // The same look finds one that was not wiped.
  const left = Buffer.from(passphrase);
  assert.ok(Buffer.from(left.buffer).includes(passphrase));
});

/** Objects of that name in a program that holds no such key: none. */
const reference = 0;

test('the same look finds both when they are kept', SLOW, async () => {
  const passphrase = madeUp().slice(6);
  const folder = mkdtempSync(join(tmpdir(), 'signer-memory-'));
  const ran = await runProcess(firstArgs(place()), [passphrase, passphrase], { FIRST_RUN_MEMORY: folder, FIRST_RUN_LEAK: '1' });
  try {
    const reached = read(folder);
    assert.ok(holds(reached.strings, passphrase), 'this test would not see a passphrase');
    assert.ok(reached.privateKeys > reference, 'this test would not see a key');
  } finally {
    await ran.end();
  }
});
