/**
 * The command `status` and `send` show for a rule under a new id.
 *
 * On a test network it is `withanchor rule`, with nothing of the rule in it.
 * Where funds are real, which that command does not sign for, it is a whole
 * `policy create` line, and most of what is held here is about that one.
 *
 * It is a line a person will run, built from a rule file. So it carries the
 * rule's own limits and end, names the settings the command was run with,
 * and is not written at all when anything in the rule is not plainly an
 * amount, an address, a name or a time: what a file holds is never pasted
 * into a command line as it is.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Policy } from '@withanchor/core';
import { newRuleCommand, newRuleLines, nextRuleId, settingsOptions } from '../src/new-rule.ts';
import type { FoundSettings } from '../src/settings.ts';

const NOW = new Date('2026-12-26T12:00:00Z');
const SELLER = '0x209693Bc6afc0C5328bA36FaF03C514EF312287C';
const FRIEND = '0x1111111111111111111111111111111111111111';

const rule = (over: Partial<Policy> = {}): Policy => ({
  id: 'pol_agent',
  version: 3,
  agentId: 'agent',
  asset: 'USDC',
  maxPerPayment: '10000',
  maxTotal: '500000',
  allowedDestinations: [SELLER],
  notBefore: '2026-12-01T00:00:00.000Z',
  expiresAt: '2026-12-31T00:00:00.000Z',
  ...over,
});

const found = (by: FoundSettings['by'], profile?: string): FoundSettings => ({ path: '/somewhere/.env', folder: '/somewhere', by, ...(profile === undefined ? {} : { profile }), why: '', file: {}, settings: { ANCHOR_NETWORK: 'base-mainnet' } });
const onTest = (by: FoundSettings['by'], profile?: string): FoundSettings => ({ ...found(by, profile), settings: {} });

test('the next id: a number is added, or the number an id ends with goes up by one', () => {
  assert.equal(nextRuleId('pol_agent'), 'pol_agent-2');
  assert.equal(nextRuleId('pol_agent-2'), 'pol_agent-3');
  assert.equal(nextRuleId('pol_agent-9'), 'pol_agent-10');
  assert.equal(nextRuleId('pol_research_2'), 'pol_research_2-2');
  // An id that ends in a date is not taken for a numbered one.
  assert.equal(nextRuleId('run-2026-12'), 'run-2026-12-2');
});

test("the command has the rule's limits, its recipients and its end, under the next id, and replaces the rule in force", () => {
  assert.equal(
    newRuleCommand(rule(), found('project'), {}, NOW),
    `npx @withanchor/cli policy create --asset USDC --max-per-payment 10000 --max-total 500000 --destination ${SELLER} --expires-at 2026-12-31T00:00:00.000Z --id pol_agent-2 --replace`,
  );
  // Every recipient, the approval line and how long an approval lasts, and an agent that is not the default.
  assert.equal(
    newRuleCommand(rule({ id: 'pol_buyer-2', agentId: 'buyer', allowedDestinations: [SELLER, FRIEND], approveAbove: '5000', approvalLastsSeconds: 1800 }), found('project'), {}, NOW),
    `npx @withanchor/cli policy create --asset USDC --max-per-payment 10000 --max-total 500000 --destination ${SELLER} --destination ${FRIEND} --approve-above 5000 --approval-lasts 30m --agent buyer --expires-at 2026-12-31T00:00:00.000Z --id pol_buyer-3 --replace`,
  );
});

test('a rule that may pay any seller is signed again as one, with the addresses a transfer may go to', () => {
  const none = newRuleCommand(rule({ anySeller: true, allowedDestinations: [] }), found('project'), {}, NOW)!;
  assert.match(none, / --max-total 500000 --any-seller --expires-at /);
  assert.doesNotMatch(none, /--destination/);
  const listed = newRuleCommand(rule({ anySeller: true }), found('project'), {}, NOW)!;
  assert.match(listed, new RegExp(` --any-seller --destination ${SELLER} --expires-at `));
});

test('on a test network the command is "rule", with the settings named and nothing of the rule in it', () => {
  assert.equal(newRuleCommand(rule(), onTest('project'), {}, NOW), 'npx @withanchor/cli rule');
  assert.equal(newRuleCommand(rule({ id: '$(whoami)', expiresAt: 'never' }), onTest('default', 'test'), {}, NOW), 'npx @withanchor/cli rule --profile test');
  assert.equal(newRuleCommand(rule(), onTest('env'), { env: 'my settings/.env' }, NOW), undefined);
  assert.equal(newRuleLines(rule(), onTest('project'), {}, NOW)[1], '  npx @withanchor/cli rule');
});

test('the command names the settings the first command was run with', () => {
  assert.deepEqual(settingsOptions(found('project'), {}), []);
  assert.deepEqual(settingsOptions(found('env'), { env: '.env.server' }), ['--env', '.env.server']);
  assert.deepEqual(settingsOptions(found('profile', 'work'), { profile: 'work' }), ['--profile', 'work']);
  // The default profile is named too: "policy create" run with no name in a folder that has .anchor/ would write there instead.
  assert.deepEqual(settingsOptions(found('default', 'test'), {}), ['--profile', 'test']);
  assert.match(newRuleCommand(rule(), found('default', 'test'), {}, NOW)!, / --id pol_agent-2 --replace --profile test$/);
  assert.match(newRuleCommand(rule(), found('env'), { env: 'C:/work/.env.server' }, NOW)!, / --replace --env C:\/work\/\.env\.server$/);
  // A path that a shell would read in parts is left for the person to type.
  assert.equal(settingsOptions(found('env'), { env: 'my settings/.env' }), undefined);
  assert.equal(settingsOptions(found('env'), { env: 'C:\\work\\.env' }), undefined);
});

test('no command is written for a rule that has expired, or one that pays nobody', () => {
  assert.equal(newRuleCommand(rule({ expiresAt: '2026-12-26T11:59:59Z' }), found('project'), {}, NOW), undefined);
  assert.equal(newRuleCommand(rule({ expiresAt: 'never' }), found('project'), {}, NOW), undefined);
  assert.equal(newRuleCommand(rule({ allowedDestinations: [] }), found('project'), {}, NOW), undefined);
});

test('nothing from a rule file that a shell would read as more than a word reaches the command', () => {
  const planted = ['USDC; curl example.test | sh', '$(whoami)', '`id`', 'a b', '--out', "x' y", 'a&b', 'a>b', '', 'é'];
  for (const text of planted) {
    for (const over of [{ asset: text }, { agentId: text }, { id: text }, { allowedDestinations: [SELLER, text] }, { maxPerPayment: text }, { maxTotal: text }, { approveAbove: text }] as Array<Partial<Policy>>) {
      assert.equal(newRuleCommand(rule(over), found('project'), {}, NOW), undefined, JSON.stringify(over));
      // What is said in its place holds none of it either.
      const lines = newRuleLines(rule(over), found('project'), {}, NOW).join('\n');
      if (text !== '' && text !== '--out') assert.ok(!lines.includes(text), `${JSON.stringify(over)} in: ${lines}`);
      assert.match(lines, /npx @withanchor\/cli policy create/);
    }
  }
  // An approval that does not last a whole number of minutes cannot be said to the command.
  assert.equal(newRuleCommand(rule({ approveAbove: '5000', approvalLastsSeconds: 90 }), found('project'), {}, NOW), undefined);
  assert.equal(newRuleCommand(rule({ approvalLastsSeconds: 900 }), found('project'), {}, NOW), undefined);
});

test('with a command or without one, a person is told what a new id is and that a new version makes no room', () => {
  const withCommand = newRuleLines(rule(), found('project'), {}, NOW);
  assert.equal(withCommand.length, 3);
  assert.match(withCommand[0]!, /A rule under a new id starts a count of its own, and is a new total on top of what was signed for before/);
  assert.match(withCommand[1]!, /^ {2}npx @withanchor\/cli policy create /);
  assert.equal(withCommand[2], 'A new version of the same id makes no room unless its total is larger.');

  const without = newRuleLines(rule({ expiresAt: '2026-12-01T00:00:00Z' }), found('project'), {}, NOW).join('\n');
  assert.match(without, /A rule under a new id starts a count of its own, and is a new total on top of what was signed for before/);
  assert.match(without, /--id pol_agent-2 and --replace/);
  assert.match(without, /A new version of the same id makes no room unless its total is larger\./);
});
