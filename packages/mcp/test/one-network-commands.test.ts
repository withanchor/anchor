/**
 * The commands a person runs, on settings that name one network, held letter
 * for letter to what they said before any of them could name two.
 *
 * `one-network-commands.expected.json` was written by the commands of the
 * commit before that work began (81316de), and is not made by any switch
 * here. What is compared: the exit code, both streams, how often a
 * passphrase was asked for, and the files left in the folder. What differs
 * from one run to the next (ids, times, ports, hashes, folders) is written
 * as what it is. The usage text under a wrong option is left out: it is
 * where a new option is told of.
 *
 * Faked: the seller, the facilitator, both chains, and the person, whose
 * passphrase is made up. No network is touched.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { stateDir } from '@withanchor/signer';
import type { Way } from './both-kit.ts';
import { makeFolder, NAMES, personIn, seller, startNetworks, stranger, WAYS, type Asked, type Networks } from './two-networks.ts';

const expected = JSON.parse(readFileSync(join(import.meta.dirname, 'one-network-commands.expected.json'), 'utf8')) as Record<Way, unknown>;
const DAY_MS = 86_400_000;
let n: Networks;

before(async () => {
  n = await startNetworks();
});
after(() => n.close());
beforeEach(() => n.reset());

/** Every command, one after the other, in one folder. */
async function run(way: Way): Promise<unknown> {
  const folder = makeFolder(n);
  const person = personIn(n, folder);
  const settings = folder.one[way];
  const wallet = (await (await fetch(`${n.signer.url}/v1/info`)).json() as { address: string }).address;
  const names: Array<[string | RegExp, string]> = [
    [realpathSync.native(folder.dir), '<folder>'], [folder.dir, '<folder>'], [stateDir({ LOCALAPPDATA: n.own, XDG_STATE_HOME: n.own }), '<own>'], [wallet, '<wallet>'], [seller, '<seller>'], [stranger, '<stranger>'],
    [/(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '<id>'], [/\b(0x)?[0-9a-f]{64}\b/g, '<hash>'], [/([0-9a-f]{4} ){15}[0-9a-f]{4}/g, '<key>'], [/(pol_[a-z-]+)-[0-9a-f]{8}\b/g, '$1-<folder id>'],
    [/\b\d{4}-\d\d-\d\dT\d\d[:-]\d\d[:-]\d\d(\.\d+)?Z(-\d+)?/g, '<time>'], [/\b\d{1,2} [A-Z][a-z]+ \d{4}(( at|,) \d\d:\d\d)?( UTC([+-][\d:]+)?)? */g, '<day> '], [/\b\d+ (days|h|min)\b(?= from now)/g, '<while>'], [/\bin \d+ d \d+ h\b/g, 'in <while>'],
    [/127\.0\.0\.1:\d+/g, '127.0.0.1:<port>'],
  ];
  const plain = (text: string): string => {
    let said = text.replaceAll('\\\\', '\\');
    for (const [what, as] of names) said = typeof what === 'string' ? said.replaceAll(what, as).replaceAll(what.toLowerCase(), as) : said.replace(what, as);
    return said.replaceAll('\\', '/');
  };
  const ran: unknown[] = [];
  const ask = async (args: string[], over: Parameters<typeof person.run>[2] = {}): Promise<Asked> => {
    const did = await person.run(args, settings, over);
    const lines = (text: string) => plain(text.replace(/\nusage:[^]*$/, '\n<usage>')).split('\n');
    ran.push({ asked: plain(args.join(' ')), code: did.code, typed: did.typed, out: lines(did.out), err: lines(did.err) });
    return did;
  };
  const url = (path: string) => n.shop.origin + path;
  const last = () => folder.held(way).at(-1)!;
  /** Not compared: what buys something. */
  const buy = (path: string) => person.run(['fetch', url(path), '--max', '0.02'], settings);
  // From one moment: a clock read twice for one rule can make it a millisecond longer, and it is then told in minutes and not in hours.
  const start = Date.now();
  const inDays = (days: number) => new Date(start + days * DAY_MS).toISOString();
  const sign = (over: Parameters<typeof folder.rule>[1]) => writeFileSync(folder.rules[way], JSON.stringify(folder.rule(way, over)));

  // A rule for a week, and nothing paid yet.
  sign({ notBefore: inDays(-0.01), expiresAt: inDays(6.99) });
  for (const args of [['status'], ['wallet'], ['wallet', '--json'], ['receipt', 'none'], ['approve', 'none'], ['policy', 'show'], ['policy', 'show', '--decimals', '6']]) await ask(args);
  for (const command of ['status', 'wallet', 'receipt', 'approve', 'rule', 'allow', 'quote']) await ask([command, '--no-such-option']);
  // Money arrives while it is waited for.
  const holds = (units: bigint) => (way === 'x402' ? n.base.rpc.balances : n.tempo.balances).set(wallet.toLowerCase(), units);
  holds(0n);
  await ask(['wallet', '--wait', '1'], { pause: async () => void holds(20_000n) });
  await ask(['wallet', '--wait', '1', '--json'], { pause: async () => {} });
  n.reset();

  // Something paid.
  assert.equal((await buy('/report')).code, 0);
  const { id, verifiedRef, providerRef } = last();
  await ask(['status']);
  await ask(['receipt', id]);
  await ask(['receipt', String(verifiedRef ?? providerRef)]);
  await ask(['receipt', id, '--ask-seller']);
  if (way === 'mpp') await ask(['receipt', id, '--refund', `0x${'1'.repeat(64)}`]);
  await ask(['approve', id]);

  // A rule that asks a person, refused for it, approved, paid.
  sign({ version: 2, approveAbove: '5000', notBefore: inDays(-0.01), expiresAt: inDays(6.99) });
  assert.equal((await buy('/other')).code, 1);
  const refused = last().id;
  assert.equal(last().state, 'rejected');
  await ask(['status']);
  await ask(['receipt', refused]);
  await ask(['approve', refused], { terminal: false });
  await ask(['approve', refused]);
  assert.equal((await buy('/other')).code, 0);
  await ask(['status']);
  await ask(['approve', 'none']);

  // Signing: a seller added, the next rule, one from its options.
  await ask(['allow', url('/report')]);
  await ask(['allow', url(way === 'x402' ? '/ousd-only' : '/usdc-only')]);
  await ask(['allow', url('/nothing')]);
  await ask(['allow', url('/stranger')], { terminal: false });
  await ask(['allow', url('/stranger')]);
  await ask(['rule'], { answers: [''] });
  await ask(['rule', '--accept-rule', '--any-seller', '--max-per-payment', '0.02', '--approve-above', 'never']);
  await ask(['allow', url('/report')]);
  const create = ['policy', 'create', '--asset', way === 'x402' ? 'USDC' : 'OUSD', '--max-per-payment', '10000', '--max-total', '20000', '--destination', seller, '--expires-in', '7d', '--id', `pol_${NAMES[way]}-by-hand`];
  await ask(create);
  await ask([...create, '--replace']);
  await ask(['policy', 'show']);
  // It reads no settings.
  await person.run(['quote', url('/report'), '--network', NAMES[way]]).then((did) => ran.push({ asked: 'quote', code: did.code, out: plain(did.out).split('\n'), err: did.err }));

  // What a person is told of a rule: a seller it does not name, a total that is used up, an end that is near, an end that has passed.
  assert.equal((await buy('/stranger')).code, 1);
  await ask(['status']);
  sign({ id: `pol_${NAMES[way]}-spent`, maxTotal: '10000', maxPerPayment: '10000', notBefore: inDays(-0.01), expiresAt: inDays(6.99) });
  assert.equal((await buy('/report')).code, 0);
  await ask(['status']);
  sign({ version: 9, notBefore: inDays(-6.9), expiresAt: inDays(0.5) });
  await ask(['status']);
  sign({ version: 9, notBefore: inDays(-7), expiresAt: inDays(-0.5) });
  for (const args of [['status'], ['wallet'], ['policy', 'show'], ['allow', url('/stranger')], ['approve', refused]]) await ask(args);
  await ask(['rule'], { answers: ['c', '0.01', '0.03', '2h', 'never', stranger, ''] });
  writeFileSync(folder.rules[way], '{');
  for (const args of [['status'], ['wallet'], ['rule'], ['allow', url('/stranger')]]) await ask(args);
  return { ran, files: readdirSync(folder.dir, { recursive: true }).map((name) => plain(String(name))).sort() };
}

for (const way of WAYS) {
  test(`one network, ${NAMES[way]}: every command a person runs says and leaves what it did before`, { timeout: 120_000 }, async () => {
    assert.deepEqual(JSON.parse(JSON.stringify(await run(way))), expected[way]);
  });
}
