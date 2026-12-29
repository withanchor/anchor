/**
 * `withanchor setup --network <name>`: a setup for one network, held letter
 * for letter to what it was before `setup` made two.
 *
 * `setup-one-network.expected.json` was written by the code of the commit
 * before that work began (9b15b1e), and is not made by any switch here. Since
 * then one thing was changed in it on purpose, by moving its lines: the last
 * screen ends with how things stand, and has the files before it. What
 * is compared: the exit code, everything shown and asked, how often a
 * passphrase was typed and into which program, the signer's arguments, the
 * settings file, and the names of the files left. What differs from one run
 * to the next (ids, times, ports, hashes, folders) is written as what it is.
 * The usage text under a wrong option is left out: it is where a new option
 * is told of.
 */
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import type { Way } from './both-kit.ts';
import { computer, type Computer, type Did, endSigner, endSigners, filesIn, type Over } from './setup-person.ts';
import { Interrupted } from '@withanchor/signer';
import { NAMES, type Networks, startNetworks, WAYS } from './two-networks.ts';

const expected = JSON.parse(readFileSync(join(import.meta.dirname, 'setup-one-network.expected.json'), 'utf8')) as Record<Way, unknown>;
let n: Networks;
before(async () => {
  n = await startNetworks();
  n.reset();
  n.tempo.balance = 0n;
});
after(() => n.close());
afterEach(endSigners);

async function runs(way: Way): Promise<unknown> {
  const c: Computer = await computer(n);
  c.env.RPC_URL = way === 'x402' ? n.base.rpc.url : n.tempo.url;
  const plain = (text: string): string => {
    let said = text.replaceAll('\\\\', '\\').replaceAll(c.root, '<folder>').replaceAll('\\', '/').replaceAll(c.root.replaceAll('\\', '/'), '<folder>').replaceAll(`127.0.0.1:${c.port}`, '127.0.0.1:<port>').replaceAll(`--port ${c.port}`, '--port <port>');
    for (const [what, as] of [
      [/([0-9a-f]{4} ){15}[0-9a-f]{4}/g, '<key>'], [/\b0x[0-9a-fA-F]{40}\b/g, '<address>'], [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '<id>'], [/\b(0x)?[0-9a-f]{64}\b/g, '<hash>'],
      [/\b\d{4}-\d\d-\d\dT\d\d[:-]\d\d[:-]\d\d(\.\d+)?Z(-\d+)?/g, '<time>'], [/\b\d{1,2} [A-Z][a-z]+ \d{4}(, \d\d:\d\d UTC([+-][\d:]+)?)?/g, '<day>'], [/as process \d+/g, 'as process <n>'], [/127\.0\.0\.1:\d+/g, '127.0.0.1:<shop>'],
      [/\bsigner-[0-9a-f]{16}\.lock/g, 'signer-<id>.lock'], [/\bown\/Anchor\//g, 'own/anchor/'],
      [/@withanchor\/(cli|fetch)@[\w.-]+/g, '@withanchor/$1@<version>'],
    ] as Array<[RegExp, string]>) said = said.replace(what, as);
    return said;
  };
  const ran: unknown[] = [];
  const network = ['--network', NAMES[way]];
  const setup = async (args: string[], answers: string[] = [], over: Over = {}): Promise<Did> => {
    const did = await c.setup([...args, ...network], answers, over);
    ran.push({
      asked: args.map(plain).join(' '), code: did.code, questions: did.questions.length, typed: did.typings.map(({ into }) => into), started: did.started.map((given) => plain(given.join(' '))),
      screen: plain(did.screen.replace(/\nusage:[^]*$/, '\n<usage>')).split('\n'),
    });
    return did;
  };
  const url = `${n.shop.origin}/report`;
  const money = (units: bigint) => (way === 'x402' ? n.base.rpc.balances : n.tempo.balances).set(c.wallet().toLowerCase(), units);

  await setup(['--no-such-option']);
  // Left at the passphrase; then the whole of it, with money that comes at the second look.
  const typed = ['short'];
  await setup(['--accept-rule', '--tool', 'skip'], [], { secret: async () => typed.shift() ?? Promise.reject(new Interrupted('interrupted')) });
  let looks = 0;
  await setup(['--pay-url', url], ['', '4', ''], { faucetGives: false, pause: async () => { if (++looks === 2) money(20_000_000n); } });
  await setup([]);
  // A rule beside the one in force; the last rule gone and the signer ended; terms that sign nothing.
  await setup(['--new-rule'], ['c', '0.005', '0.2', '1d', '0.001', 'any', '']);
  await endSigner(c.port);
  rmSync(join(c.payments, 'test', 'policy.json'));
  await setup(['--accept-rule', '--tool', 'own-code']);
  await setup(['--max-total', '3']);
  const files = Object.keys(filesIn(c.root)).map(plain).sort();
  const settings = plain(readFileSync(join(c.payments, 'test', 'settings.env'), 'utf8')).split('\n');

  // Another computer: no wait and no seller, then a wallet that stays empty.
  const other = await computer(n);
  other.env.RPC_URL = c.env.RPC_URL;
  const first = c.port;
  Object.assign(c, other);
  await endSigner(first);
  await setup(['--accept-rule', '--tool', 'skip', '--wait', '0', '--two-passphrases'], [], { secret: async (question) => (/rule/i.test(question) ? 'made up for the rule key alone' : 'made up for the wallet alone') });
  await setup(['--wait', '1', '--pay-url', url], [], { faucetGives: false });
  return { ran, files, settings };
}

for (const way of WAYS) {
  test(`setup for ${NAMES[way]} alone asks, shows, starts and leaves what it did before`, { timeout: 120_000 }, async () => {
    const did = JSON.parse(JSON.stringify(await runs(way)));
    assert.deepEqual(did, expected[way]);
  });
}
