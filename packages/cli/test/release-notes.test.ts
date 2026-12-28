/**
 * The release notes (PLAN-3 task 3.5) say what is true today: the
 * benchmark as its results file has it, no network proven without its
 * evidence file, what limits real funds as that version has it, and links
 * that lead somewhere.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { NETWORKS } from '@withanchor/x402';

const REPO = join(import.meta.dirname, '..', '..', '..');
const read = (...path: string[]) => readFileSync(join(REPO, ...path), 'utf8').replace(/\r\n/g, '\n');
const version = (JSON.parse(read('packages', 'cli', 'package.json')) as { version: string }).version;
const NOTES_PATH = join('docs', 'releases', `${version}.md`);
const NOTES = read(NOTES_PATH);

test('there are release notes for this version, and the changelog points at the same release', () => {
  assert.ok(NOTES.startsWith(`# Anchor ${version}\n`));
  assert.match(NOTES, /Anchor, the open-source payments engine/);
  assert.match(read('CHANGELOG.md'), new RegExp(`## ${version.replaceAll('.', '\\.')} `));
});

test('the benchmark table is the one in bench/results.md, with its limits beside it', () => {
  const table = (text: string) => text.slice(text.indexOf('| Payer |'), text.indexOf('\n\n', text.indexOf('| Payer |')));
  assert.equal(table(NOTES), table(read('bench', 'results.md')));
  for (const limit of ['the facilitator and the chain are fakes', 'not how often it happens', 'not the best a careful', 'ledger file surviving']) {
    assert.ok(NOTES.replace(/\s+/g, ' ').includes(limit), `the limit "${limit}" is missing`);
  }
});

/** The versions that had a limit of their own on real funds, beside the rules: 0.10 USDC a payment and 2.00 in all. Published, so this list does not grow. */
const HAD_LIMITS = ['0.1.0', '0.2.0-beta.0', '0.2.0-beta.1'];

test('a network is called proven only with its evidence file, and what limits real funds is said as that version has it', () => {
  const proven = Object.values(NETWORKS).filter((network) => network.support === 'proven');
  if (proven.length === 0) assert.match(NOTES, /No network with real funds is proven in this release/);
  for (const network of proven) assert.ok(NOTES.includes(`docs/evidence/${network.name}.json`), `${network.name} is proven: link its evidence`);
  const flat = NOTES.replace(/\s+/g, ' ');
  if (HAD_LIMITS.includes(version)) {
    assert.ok(flat.includes('0.10 USDC a payment'));
    assert.ok(flat.includes('2.00 USDC in total'));
  } else {
    // From 0.2.0 on the signed rules are the only limit, and whoever upgrades has to read that.
    assert.match(flat, /no limit of its own on real funds/, 'say that the rules are the only limit');
  }
});

test('it says how to report a problem, and every link in it leads to a file', () => {
  assert.match(NOTES, /security@withanchor\.dev/);
  assert.match(NOTES, /never the ledger itself/);
  for (const [, target] of NOTES.matchAll(/\]\(([^)#]+)\)/g)) {
    if (/^https?:/.test(target!)) continue;
    assert.ok(existsSync(join(REPO, dirname(NOTES_PATH), target!)), `${target} leads nowhere`);
  }
});
