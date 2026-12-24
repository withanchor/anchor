/**
 * The contributor basics (PLAN-4 task 4.5.1): CONTRIBUTING.md, the
 * "Contribute" page of the docs, and the two issue forms that go with them.
 * What a test can hold of them:
 *
 *   - the table of where help is wanted has the seven areas, in
 *     CONTRIBUTING.md and on the docs page, with the same difficulty, and
 *     the first issue form offers the same seven;
 *   - every file the guide names is in the repository;
 *   - the seller invariants S1 to S5 stand beside I1 to I7, word for word
 *     as the seller's design has them;
 *   - the five things that are not open without a design agreed first are
 *     named in the guide, on the page and in the design proposal form;
 *   - the review rules are said;
 *   - the one kit that exists is named with how to run it, and no other
 *     kit is promised.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const REPO = join(import.meta.dirname, '..', '..', '..');
const read = (...path: string[]) => readFileSync(join(REPO, ...path), 'utf8').replace(/\r\n/g, '\n');
const flat = (text: string) => text.replace(/\s+/g, ' ');

const GUIDE = read('CONTRIBUTING.md');
const PAGE = existsSync(join(REPO, 'site', 'src', 'content', 'docs', 'contribute.md')) ? read('site', 'src', 'content', 'docs', 'contribute.md') : '';
const form = (name: string) => (existsSync(join(REPO, '.github', 'ISSUE_TEMPLATE', name)) ? read('.github', 'ISSUE_TEMPLATE', name) : '');

const AREAS = ['Networks', 'Protocols', 'Facilitators', 'Wallets and signers', 'Agent tools', 'Sellers', 'Docs and translations'];
const NOT_OPEN = ['the invariants', 'the ledger format', 'the rule format', "the signer's checks", 'the nonce prefix'];

/** The rows of the table whose header starts with "Area", as cells. */
function areaTable(text: string): string[][] {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => /^\| Area \|/.test(line));
  assert.ok(start >= 0, 'there is no table of areas');
  const rows: string[][] = [];
  for (const line of lines.slice(start + 2)) {
    if (!line.startsWith('|')) break;
    rows.push(line.split('|').slice(1, -1).map((cell) => cell.trim()));
  }
  return rows;
}

test('where help is wanted: the same seven areas, with the same difficulty, in the guide, on the docs page and in the issue form', () => {
  const guide = areaTable(GUIDE);
  const page = areaTable(PAGE);
  assert.deepEqual(guide.map((row) => row[0]), AREAS);
  assert.deepEqual(page.map((row) => row[0]), AREAS);
  for (const row of [...guide, ...page]) {
    assert.equal(row.length, 4, `${row[0]}: area, where it lives, difficulty, proof`);
    for (const cell of row) assert.ok(cell.length > 0, `${row[0]} has an empty cell`);
  }
  // The difficulty is said once, and the same in both.
  assert.deepEqual(page.map((row) => row[2]), guide.map((row) => row[2]));
  // The form offers the same areas, in the same order.
  const offered = [...(/label: Area\n\s+options:\n((?:\s+- .+\n)+)/.exec(form('add_something.yml'))?.[1] ?? '').matchAll(/- (.+)/g)].map((match) => match[1]!);
  assert.deepEqual(offered, AREAS);
});

test('every file and folder the guide and the page name is in the repository', () => {
  let checked = 0;
  for (const text of [GUIDE, PAGE]) {
    for (const [, path] of text.matchAll(/`((?:packages|docs|site|bench|examples)\/[A-Za-z0-9_./-]+)`/g)) {
      if (path!.includes('<')) continue;
      assert.ok(existsSync(join(REPO, path!)), `${path} is named and is not there`);
      checked++;
    }
  }
  assert.ok(checked >= 15, `only ${checked} paths were checked`);
});

test('the seller invariants S1 to S5 stand beside I1 to I7, word for word as the design has them', () => {
  const design = read('docs', 'seller.md');
  const section = design.slice(design.indexOf('## 7. Invariants S1 to S5'), design.indexOf('## 8. '));
  for (const n of [1, 2, 3, 4, 5]) {
    const bullet = new RegExp(`- \\*\\*S${n}\\*\\* ([\\s\\S]*?)(?=\\n- \\*\\*S|\\n\\n)`);
    const designed = flat(bullet.exec(section)?.[1] ?? '');
    const guided = flat(bullet.exec(GUIDE)?.[1] ?? '');
    assert.ok(designed.length > 40, `the design has no S${n}`);
    assert.equal(guided, designed, `S${n} in CONTRIBUTING.md is not the design's`);
  }
  for (const n of [1, 2, 3, 4, 5, 6, 7]) assert.ok(GUIDE.includes(`**I${n}**`), `I${n}`);
  // Where each set lives, and what holds a seller to its own.
  assert.match(flat(GUIDE), /`packages\/core\/src\/state\.ts`/);
  assert.match(flat(GUIDE), /`packages\/core\/src\/sale\.ts`/);
  const sale = read('packages', 'core', 'src', 'sale.ts');
  for (const n of [1, 2, 3, 4, 5]) assert.match(sale, new RegExp(`S${n}  `), `core's sale.ts does not state S${n}`);
});

test('what is not open without a design agreed first is named, the same five, in the guide, on the page and in the form', () => {
  const guide = flat(GUIDE);
  assert.match(guide, /the invariants, the ledger format, the rule format, the signer's checks and the nonce prefix/);
  assert.match(guide, /design agreed first/);
  const page = flat(PAGE).toLowerCase();
  const proposal = form('design_proposal.yml').toLowerCase();
  for (const thing of NOT_OPEN) {
    assert.ok(page.includes(thing), `the page does not name ${thing}`);
    assert.ok(proposal.includes(thing), `the design proposal form does not name ${thing}`);
  }
  // The form asks what happens to ledgers and rules that exist, and about each invariant.
  assert.match(form('design_proposal.yml'), /label: What happens to what exists/);
  assert.match(form('design_proposal.yml'), /label: The invariants, one by one/);
});

test('the review rules are said, and what stays in the open still is', () => {
  for (const text of [flat(GUIDE), flat(PAGE)]) {
    assert.match(text, /Changes to `packages\/core` and to the signer need the owner's review/);
    // In quotes in the guide; on the docs page as the code's own word, `proven`.
    assert.match(text, /called ["`]proven["`] only with an evidence file/);
    assert.match(text, /Every change brings its tests/);
  }
  assert.match(flat(GUIDE), /touches keys, or decides whether money moves, stays in the/);
  // The test the guide leans on is there: a network is not proven without its evidence.
  assert.match(read('packages', 'x402', 'test', 'support.test.ts'), /a network marked proven has its evidence file/);
});

test('the one kit that exists is named with how to run it, and no other is promised', () => {
  for (const text of [GUIDE, PAGE]) {
    assert.ok(text.includes('packages/seller/test/kit.ts'), 'the seller kit is not named');
    assert.ok(text.includes('node --test packages/seller/test/kit.test.ts'), 'how to run it is not said');
    assert.match(flat(text), /For every other area the kit is not written yet/);
    assert.match(flat(text), /success, timeout after execution, timeout before execution, duplicate request, restart/);
    // No date, and no promise of one.
    assert.doesNotMatch(flat(text), /\b(soon|coming|planned for|by (January|February|March|Q[1-4])|will be written)\b/i);
  }
  const kit = read('packages', 'seller', 'test', 'kit.ts');
  assert.match(kit, /export const SELLER_KIT/);
  assert.match(kit, /StartSeller/);
});

test('the Contribute page is in the sidebar, says what Anchor is, and sends a reader to the guide and the forms', async () => {
  const { sidebar } = await import('../../../site/src/data/sidebar.ts');
  const links = sidebar.flatMap((group) => group.items.map((item) => item.link as string));
  assert.ok(links.includes('/docs/contribute/'), 'the sidebar has no Contribute page');
  assert.match(flat(PAGE), /Anchor, the open-source payments engine/);
  assert.ok(PAGE.includes('https://github.com/withanchor/anchor/blob/main/CONTRIBUTING.md'));
  assert.ok(PAGE.includes('https://github.com/withanchor/anchor/issues/new/choose'));
});
