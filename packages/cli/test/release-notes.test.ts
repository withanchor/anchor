/**
 * The release notes (PLAN-3 task 3.5) say what is true today: the
 * benchmark as its results file has it, no network proven without its
 * evidence file, the caps as the code has them, and links that lead
 * somewhere.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { HARD_CAPS, decimalFromUnits } from '@withanchor/core';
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

test('a network is called proven only with its evidence file, and the caps are the code\'s', () => {
  const proven = Object.values(NETWORKS).filter((network) => network.support === 'proven');
  if (proven.length === 0) assert.match(NOTES, /No network with real funds is proven in this release/);
  for (const network of proven) assert.ok(NOTES.includes(`docs/evidence/${network.name}.json`), `${network.name} is proven: link its evidence`);
  const usdc = HARD_CAPS.USDC!;
  const two = (units: string) => Number(decimalFromUnits(units, usdc.decimals)).toFixed(2);
  assert.ok(NOTES.includes(`${two(usdc.maxPerPayment)} USDC a\npayment`) || NOTES.includes(`${two(usdc.maxPerPayment)} USDC a payment`));
  assert.ok(NOTES.replace(/\s+/g, ' ').includes(`${two(usdc.maxTotal)} USDC in total`));
});

test('it says how to report a problem, and every link in it leads to a file', () => {
  assert.match(NOTES, /security@withanchor\.dev/);
  assert.match(NOTES, /never the ledger itself/);
  for (const [, target] of NOTES.matchAll(/\]\(([^)#]+)\)/g)) {
    if (/^https?:/.test(target!)) continue;
    assert.ok(existsSync(join(REPO, dirname(NOTES_PATH), target!)), `${target} leads nowhere`);
  }
});
