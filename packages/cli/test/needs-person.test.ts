/**
 * One plain sentence when something needs the person, at a terminal.
 *
 * `withanchor status` and `withanchor fetch` say what only a person can put
 * right in the payment server's own sentences, from the same code. Each test
 * here reaches a case, asks both, and holds that they said the same words
 * with the same command. Where the command signs a rule it is then run as it
 * was printed, and the payment that was refused goes through.
 *
 * The person is stood in for, with made-up passphrases. The seller, the
 * facilitator and the chain are local fakes. Nothing here touches a network
 * or the default signer port.
 */
import assert from 'node:assert/strict';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { parseEnv } from 'node:util';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger, type Policy } from '@withanchor/core';
import {
  otherNetwork,
  PAYMENTS_PAUSED,
  PERSON_COMMANDS,
  ruleEnded,
  ruleEndsSoon,
  ruleTotalUsedUp,
  sellerNotNamed,
  SIGNER_NOT_RUNNING,
  signerTotalUsedUp,
  walletTooLittle,
  type ForPerson,
  type PersonCommands,
} from '@withanchor/mcp';
import { networkNamed } from '@withanchor/x402';
import { INIT_LEDGER, runCli } from '../src/index.ts';
import { commandsFromAnywhere } from '../src/mcp.ts';
import { ruleCommandFor } from '../src/new-rule.ts';
import type { FoundSettings } from '../src/settings.ts';
import { makeWorld, RULE_PASSPHRASE, WALLET_PASSPHRASE, type World } from './world.ts';

const seller = privateKeyToAccount(generatePrivateKey()).address;
const other = privateKeyToAccount(generatePrivateKey()).address;
const home = process.cwd();
let w: World;
let settings: string;

async function anchor(args: string[], over: Partial<World['io']> = {}) {
  w.out.length = 0;
  w.err.length = 0;
  const code = await runCli(args, { ...w.io, ...over });
  return { code, out: w.out.join('\n'), err: w.err.join('\n'), all: [...w.out, ...w.err].join('\n') };
}
const fetch = (path: string, ...more: string[]) => anchor(['fetch', `${w.shop.origin}${path}`, '--max', '0.03', ...more]);
const status = (over: Partial<World['io']> = {}) => anchor(['status'], over);

/** Sign a rule as the person would, with these limits. */
async function sign(...over: string[]) {
  const signed = await anchor(['policy', 'create', '--asset', 'USDC', '--max-per-payment', '30000', '--destination', seller, '--replace', ...over]);
  assert.equal(signed.code, 0, signed.all);
}

/** What was said to a person: the sentence that starts so, and the command on the line below it. */
function told(text: string, start: string): { sentence: string; command: string } {
  const lines = text.split('\n').map((line) => line.trim());
  const at = lines.findIndex((line) => line.startsWith(start));
  assert.ok(at >= 0, `nothing starts with "${start}" in:\n${text}`);
  assert.equal(lines.filter((line) => line.startsWith(start)).length, 1, 'said once');
  assert.ok(lines[at + 1]!.startsWith('npx @withanchor/cli '), `no command under it in:\n${text}`);
  return { sentence: lines[at]!, command: lines[at + 1]! };
}

/** A command as it was printed, as the words after `npx @withanchor/cli`. */
const words = (command: string) => command.replace('npx @withanchor/cli ', '').split(' ');

before(async () => {
  w = await makeWorld([
    { path: '/report', price: '$0.01', payTo: seller, body: { report: 'the answer is 42' } },
    { path: '/other', price: '$0.01', payTo: other, body: { report: 'from another seller' } },
  ]);
  w.chain.balance = 5_000_000n;
  process.chdir(w.project);
  assert.equal((await anchor(['init', '--env', '.env'])).code, 0, w.said.join('\n'));
  settings = join(w.project, '.env');
  await sign('--max-total', '100000', '--expires-in', '7d');
});

after(async () => {
  process.chdir(home);
  await w.close();
});

afterEach(() => {
  w.chain.balance = 5_000_000n;
});

test('every command a sentence names is one the command line has', async () => {
  const address = '0x1111111111111111111111111111111111111111';
  const ends = { expiresAt: '2026-12-31T00:00:00Z' };
  const every: ForPerson[] = [
    SIGNER_NOT_RUNNING,
    PAYMENTS_PAUSED,
    ruleEnded(ends),
    ruleEndsSoon(ends),
    sellerNotNamed(address)!,
    ruleTotalUsedUp(undefined),
    ruleTotalUsedUp({ left: '0.01 USDC', price: '0.02 USDC' }),
    signerTotalUsedUp(),
    walletTooLittle({ holds: '0 USDC', network: 'base-sepolia' }),
    otherNetwork(['base-mainnet'], 'base-sepolia'),
  ];
  const commands = new Set([...every.map((one) => one.command).filter((command) => command !== undefined), ...Object.values(PERSON_COMMANDS)]);
  assert.equal(commands.size, 5);
  for (const command of commands) {
    assert.match(command, /^npx @withanchor\/cli [a-z]+( create)?$/);
    // Given an option that no command has, a command that is there refuses the option, and one that is not is unknown.
    const signer: string[][] = [];
    const { code, err } = await anchor([...words(command), '--no-such-option'], {
      signer: async (args) => {
        signer.push(args);
        return 2;
      },
    });
    assert.equal(code, 2, command);
    assert.doesNotMatch(err, /unknown command/, command);
    assert.equal(signer.length, command === PERSON_COMMANDS.signer ? 1 : 0);
  }
  // And each sentence holds no command of its own, and is one sentence.
  for (const { sentence } of every) {
    assert.doesNotMatch(sentence, /npx|withanchor|\. /);
    assert.match(sentence, /\ba person\b/);
  }
});

test('no signer is running, and payments are paused: fetch and status say the same', async () => {
  const down = await fetch('/report');
  assert.equal(down.code, 1);
  const start = told(down.err, 'The signer is not running');
  assert.deepEqual(start, { sentence: 'The signer is not running, so a person has to start it, in a terminal of its own:', command: 'npx @withanchor/cli signer' });
  assert.deepEqual(told((await status()).out, 'The signer is not running'), start);
  // `send` says it too, on one line.
  const sent = await anchor(['send', seller, '0.01', '--intent', 'no-signer']);
  assert.match(sent.err, /Nothing was signed or recorded\. The signer is not running, so a person has to start it, in a terminal of its own: npx @withanchor\/cli signer$/m);

  assert.equal(await w.io.signer([]), 0, w.said.join('\n'));
  assert.equal((await anchor(['pause'])).code, 0);
  const paused = await fetch('/report');
  assert.equal(paused.code, 1);
  const lift = told(paused.err, 'Payments are paused');
  assert.deepEqual(lift, { sentence: 'Payments are paused, so a person has to lift the pause at a terminal:', command: 'npx @withanchor/cli resume' });
  assert.deepEqual(told((await status()).out, 'Payments are paused'), lift);
  const held = await anchor(['send', seller, '0.01', '--intent', 'paused']);
  assert.match(held.err, /Nothing was signed or recorded\. Payments are paused, so a person has to lift the pause at a terminal: npx @withanchor\/cli resume$/m);
  assert.equal((await anchor(words(lift.command))).code, 0);
  assert.doesNotMatch((await status()).out, /Payments are paused|The signer is not running/);
});

test('a seller the rule does not name: the same words, and the command as printed adds it and nothing else', async () => {
  const refused = await fetch('/other');
  assert.equal(refused.code, 1);
  const add = told(refused.err, 'The rule does not name');
  assert.equal(add.sentence, `The rule does not name ${other}, the address this seller is paid at, so it is paid only if a person signs a rule that does, at a terminal:`);
  assert.match(add.command, new RegExp(`^npx @withanchor/cli policy create --asset USDC --max-per-payment 30000 --max-total 100000 --destination ${seller} --destination ${other} --expires-at \\S+ --id pol_agent --replace$`));
  assert.deepEqual(told((await status()).out, 'The rule does not name'), add);
  // A day later status has let it go.
  assert.doesNotMatch((await status({ now: () => new Date(Date.now() + 25 * 3_600_000) })).out, /does not name/);

  assert.equal((await anchor(words(add.command))).code, 0, w.said.join('\n'));
  assert.doesNotMatch((await status()).out, /does not name/);
  const paid = await fetch('/other');
  assert.equal(paid.code, 0, paid.err);
  // A rule that names it, in force since before the refusal: that refusal is not brought up again either.
  await sign('--destination', other, '--max-total', '100000', '--expires-in', '7d', '--not-before', new Date(Date.now() - 3_600_000).toISOString());
  assert.doesNotMatch((await status()).out, /does not name/);
  // Neither the seller's URL nor its words are in what was said.
  assert.ok(!add.sentence.includes(w.shop.origin) && !add.command.includes(w.shop.origin));
});

test("the wallet holds too little: the same words, until the wallet holds the price", async () => {
  w.chain.balance = 5000n;
  const short = await fetch('/report');
  assert.equal(short.code, 1);
  const top = told(short.err, 'The wallet holds');
  assert.deepEqual(top, {
    sentence: 'The wallet holds 0.005 USDC on base-sepolia, less than the price of 0.01 USDC, so a person has to top it up; where to send the money is shown by:',
    command: 'npx @withanchor/cli wallet',
  });
  assert.deepEqual(told((await status()).out, 'The wallet holds'), top);
  w.chain.balance = 0n;
  assert.match(told((await status()).out, 'The wallet holds').sentence, /^The wallet holds 0 USDC on base-sepolia, less than the price of 0\.01 USDC, /);
  w.chain.balance = 10_000n;
  assert.doesNotMatch((await status()).out, /The wallet holds/);
});

test("the rule's total is used up: the same words, and the command as printed signs a new total under a new id", async () => {
  await sign('--max-total', '35000', '--max-per-payment', '10000', '--expires-in', '7d', '--id', 'pol_small');
  for (const name of ['one', 'two', 'three']) assert.equal((await fetch('/report', '--intent', name)).code, 0, w.said.join('\n'));
  const over = await fetch('/report', '--intent', 'four');
  assert.equal(over.code, 1);
  const full = told(over.err, 'The rule has');
  assert.equal(full.sentence, 'The rule has 0.005 USDC left of its total, too little for a payment of 0.01 USDC, so a person has to sign a rule with a new total at a terminal:');
  assert.match(full.command, /^npx @withanchor\/cli policy create .* --expires-at \S+ --id pol_small-2 --replace$/);
  assert.deepEqual(told((await status()).out, 'The rule has'), full);

  assert.equal((await anchor(words(full.command))).code, 0, w.said.join('\n'));
  assert.doesNotMatch((await status()).out, /The rule has/);
  const paid = await fetch('/report', '--intent', 'four');
  assert.equal(paid.code, 0, paid.err);
});

test('a total with nothing left is said by status before any payment is refused for it', async () => {
  await sign('--max-total', '10000', '--max-per-payment', '10000', '--expires-in', '7d', '--id', 'pol_once');
  assert.equal((await fetch('/report', '--intent', 'once')).code, 0, w.said.join('\n'));
  const { out } = await status();
  assert.equal(told(out, "The rule's total is used up").sentence, "The rule's total is used up, so a person has to sign a rule with a new total at a terminal:");
  // The second is refused by the ledger's count, with nothing left at all: the same words.
  const over = await fetch('/report', '--intent', 'twice');
  assert.deepEqual(told(over.err, "The rule's total is used up"), told((await status()).out, "The rule's total is used up"));
});

test('the rule ends within a day: a payment is made all the same, and the command signs one as long again', async () => {
  await sign('--max-total', '100000', '--expires-in', '12h', '--id', 'pol_short');
  const paid = await fetch('/report', '--intent', 'soon');
  assert.equal(paid.code, 0, paid.err);
  assert.match(paid.err, /^fetch: paid 0\.01 USDC to /m);
  const soon = told(paid.err, 'The rule ends at');
  assert.match(soon.sentence, /^The rule ends at \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ, within a day, and nothing is paid after that until a person signs a new one at a terminal:$/);
  assert.match(soon.command, new RegExp(`--destination ${seller} --expires-in 12h --id pol_short --replace$`));
  assert.deepEqual(told((await status()).out, 'The rule ends at'), soon);
});

test('the rule has ended: the same words, and the command as printed puts one like it in force', async () => {
  const later = { now: () => new Date(Date.now() + 13 * 3_600_000) };
  const ended = told((await status(later)).out, 'The rule ended at');
  assert.match(ended.sentence, /^The rule ended at \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ, so a person has to sign a new one at a terminal:$/);
  assert.match(ended.command, /--expires-in 12h --id pol_short --replace$/);
  // `fetch` does not open the ledger under a rule that has ended. One signed for a moment is let run out.
  await sign('--max-total', '100000', '--id', 'pol_moment', '--expires-at', new Date(Date.now() + 1500).toISOString());
  await new Promise((done) => setTimeout(done, 1600));
  const refused = await fetch('/report', '--intent', 'too-late');
  assert.equal(refused.code, 2);
  // It was signed for less than a minute, which the command cannot say: the bare one is named, by both.
  const bare = told(refused.err, 'The rule ended at');
  assert.equal(bare.command, 'npx @withanchor/cli policy create');
  assert.deepEqual(told((await status()).out, 'The rule ended at'), bare);

  assert.equal((await anchor(words(ended.command))).code, 0, w.said.join('\n'));
  const { out } = await status();
  assert.match(out, /^rule {7}pol_short, version 1$/m);
  assert.doesNotMatch(out, /The rule ended/);
});

test('what an edited rule file holds is not offered to be signed', async () => {
  await sign('--max-total', '100000', '--expires-in', '12h');
  const file = resolve(w.project, parseEnv(readFileSync(settings, 'utf8')).POLICY_FILE!);
  const signed = readFileSync(file, 'utf8');
  writeFileSync(file, signed.replace('"100000"', '"900000"'));
  const { out } = await status({ now: () => new Date(Date.now() + 13 * 3_600_000) });
  writeFileSync(file, signed);
  assert.match(out, /IT CANNOT BE USED: policy signature is not valid/);
  assert.equal(told(out, 'The rule ended at').command, 'npx @withanchor/cli policy create');
  assert.ok(!out.includes('--max-total'));
});

// ---- What the payment server is told of its settings

const policy: Policy = {
  id: 'pol_agent',
  version: 1,
  agentId: 'agent',
  asset: 'USDC',
  maxPerPayment: '10000',
  maxTotal: '500000',
  allowedDestinations: [seller],
  notBefore: '2026-12-01T00:00:00.000Z',
  expiresAt: '2026-12-31T00:00:00.000Z',
};

test('withanchor mcp hands the server commands that work from any folder', async () => {
  let given: PersonCommands | undefined;
  const serveMcp: World['io']['serveMcp'] = async (_env, _folder, commands) => {
    given = commands;
    return 0;
  };
  // Started in the project, with no option: a person's terminal may be anywhere, so the file is named whole.
  // By its long name: Windows may give the temporary folder a short one with a ~ in it, which is not put in a command.
  const cwd = realpathSync.native(w.project);
  assert.equal((await anchor(['mcp'], { serveMcp, cwd })).code, 0, w.said.join('\n'));
  const named = `--env ${join(cwd, '.env').replaceAll('\\', '/')}`;
  assert.equal(given!.settings, named);
  assert.ok(given!.newRule!(policy, 'again')!.endsWith(` --expires-in 30d --id pol_agent --replace ${named}`));
  // The rule moved by the environment, which a terminal does not have: no settings are named, and no line is written.
  assert.equal((await anchor(['mcp'], { serveMcp, env: { ...w.io.env, POLICY_FILE: '/somewhere/else.json' } })).code, 0, w.said.join('\n'));
  assert.deepEqual(given, {});
});

const found = (over: Partial<FoundSettings> = {}): FoundSettings => ({ path: '/work/.env', folder: '/work', by: 'project', why: '', file: {}, settings: {}, ...over });
const NOW = () => new Date('2026-12-26T12:00:00Z');

test('a profile is named by its name, and a path a shell would read in parts is not named', () => {
  const profile = commandsFromAnywhere(found({ by: 'default', profile: 'test' }));
  assert.equal(profile.settings, '--profile test');
  for (const path of ['C:\\My work\\.env', 'C:\\Users\\RUNNER~1\\.env']) {
    const refused = commandsFromAnywhere(found({ path }));
    assert.equal(refused.settings, undefined);
    assert.equal(refused.newRule!(policy, 'again'), undefined);
  }
});

test('the lines: as long again, one seller more, a new total; and none where funds are real or a rule is not plainly one', () => {
  const line = ruleCommandFor(found(), {}, NOW);
  const start = `npx @withanchor/cli policy create --asset USDC --max-per-payment 10000 --max-total 500000 --destination ${seller}`;
  assert.equal(line(policy, 'again'), `${start} --expires-in 30d --id pol_agent --replace`);
  assert.equal(line({ ...policy, expiresAt: '2026-12-01T05:00:00.000Z' }, 'again'), `${start} --expires-in 5h --id pol_agent --replace`);
  assert.equal(line({ ...policy, expiresAt: '2026-12-01T01:30:59.000Z' }, 'again'), `${start} --expires-in 90m --id pol_agent --replace`);
  assert.equal(line(policy, { addSeller: other }), `${start} --destination ${other} --expires-at 2026-12-31T00:00:00.000Z --id pol_agent --replace`);
  assert.equal(line(policy, 'new-total'), `${start} --expires-at 2026-12-31T00:00:00.000Z --id pol_agent-2 --replace`);

  assert.equal(line(policy, { addSeller: '0x00; run this' }), undefined);
  assert.equal(line({ ...policy, asset: 'USDC; run this' }, 'again'), undefined);
  assert.equal(line({ ...policy, expiresAt: 'never' }, 'again'), undefined);
  assert.equal(line({ ...policy, expiresAt: '2026-12-01T00:00:30.000Z' }, 'again'), undefined);
  assert.equal(line({ ...policy, expiresAt: '2026-12-02T00:00:00.000Z' }, { addSeller: other }), undefined);
  const real = ruleCommandFor(found({ settings: { ANCHOR_NETWORK: 'base-mainnet' } }), {}, NOW);
  for (const need of ['again', 'new-total', { addSeller: other }] as const) assert.equal(real(policy, need), undefined);
});

test('the ledger holds what it always held, and nothing printed is a passphrase', () => {
  const notes = Ledger.read(join(w.project, INIT_LEDGER), networkNamed('base-sepolia')).flatMap((payment) => payment.history.map((event) => event.note ?? ''));
  assert.ok(notes.includes(`destination ${other} is not on the allowed list`));
  assert.ok(notes.every((note) => !note.includes('a person has to') && !note.includes('npx')));
  for (const said of w.said) assert.ok(!said.includes(RULE_PASSPHRASE) && !said.includes(WALLET_PASSPHRASE));
});
