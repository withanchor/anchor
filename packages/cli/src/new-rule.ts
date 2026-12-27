/**
 * The `policy create` lines a person is shown when a rule stands in the way
 * of a payment, and what they are told when the signer has less room under
 * a rule than the ledger shows.
 *
 * Two things count what is spent under a rule. A ledger counts money that
 * may have moved: a payment the chain shows to have failed stops counting.
 * The signer counts every signature it gave, for good, because it cannot
 * know what became of one. After payments that were signed for and then
 * failed, the ledger shows room that the signer does not have, and the
 * signer's count is the one that decides.
 *
 * The signer's count is by the rule's id, across its versions. So a new
 * version of the same id makes no room unless its total is larger, and a
 * rule under a new id starts a count of its own. That is also what it is: a
 * new total, on top of everything signed for before. `newRuleCommand` writes
 * the command for one, with the limits and the end of the rule in force, so
 * that a person signs for as much again and no more, until the same time.
 * Only a person can run it: it asks for the rule passphrase at a terminal.
 *
 * A rule that has ended, or is about to, is signed again as it was: the
 * same id, so that what was spent under it goes on counting, the same limits
 * and as long as it was signed for (`ruleCommandFor`). A seller it does not
 * name is added to its list, and nothing else of it changes. The sentences
 * these lines follow are the payment server's (needs-person.ts there).
 *
 * Nothing here signs, writes or asks anything. Every word of the rule that
 * goes into the command is checked first: a rule file is a file, and what it
 * holds is not pasted into a line somebody will run unless it is plainly an
 * amount, an address, a name or a time.
 */
import type { Policy } from '@withanchor/core';
import type { PersonCommands, RuleCommand } from '@withanchor/mcp';
import { namesRealFunds, type FoundSettings } from './settings.ts';

/** What a new id starts and what it is. Said wherever the command is shown. */
export const NEW_ID_IS_NEW_TOTAL = 'A rule under a new id starts a count of its own, and is a new total on top of what was signed for before.';
/** And why the shorter way does not work. */
export const NEW_VERSION_NO_ROOM = 'A new version of the same id makes no room unless its total is larger.';

/** The id after this one: `pol_agent` gives `pol_agent-2`, and `pol_agent-2` gives `pol_agent-3`. */
export function nextRuleId(id: string): string {
  const numbered = /^(.*[^0-9-])-(\d{1,6})$/.exec(id);
  return numbered ? `${numbered[1]}-${Number(numbered[2]) + 1}` : `${id}-2`;
}

/** Words that can stand in a command line as they are, in any shell: no spaces, no quotes, nothing a shell reads. */
const WORD = /^[A-Za-z0-9._\/][A-Za-z0-9._:\/+-]{0,199}$/;
/** Whether this can stand in a command line as it is. */
export const isWord = (text: string): boolean => WORD.test(text);
const UNITS = /^\d{1,40}$/;

/** The settings a command was run with, as the options that name them again. */
export function settingsOptions(found: FoundSettings, named: { env?: string; profile?: string }): string[] | undefined {
  // Named with --env: the same words again. A path with a space in it is left for the person to type.
  if (found.by === 'env') return named.env !== undefined && WORD.test(named.env) ? ['--env', named.env] : undefined;
  // A profile, named or the default one: by its name, so that a folder with .anchor/ in it changes nothing.
  if (found.by === 'profile' || found.by === 'default') return found.profile !== undefined && WORD.test(found.profile) ? ['--profile', found.profile] : undefined;
  // The .env of the folder the command was run in: found again the same way, from the same folder.
  return [];
}

/**
 * The command that signs a rule like this one under the next id, or
 * undefined when it cannot be written as a line that is safe to run: the
 * rule has expired, or something in it is not what a rule made by
 * `policy create` holds.
 */
export function newRuleCommand(policy: Policy, found: FoundSettings, named: { env?: string; profile?: string }, now: Date): string | undefined {
  const end = sameEnd(policy, now);
  return end === undefined ? undefined : createCommand({ ...policy, id: nextRuleId(policy.id) }, end, found, named);
}

/** The end of the rule in force, as an option. An expired rule is not signed again until the same time. */
function sameEnd(policy: Policy, now: Date): string[] | undefined {
  const expires = Date.parse(policy.expiresAt);
  return Number.isNaN(expires) || expires <= now.getTime() ? undefined : ['--expires-at', new Date(expires).toISOString()];
}

/** As long as the rule was signed for, counted from when the new one is signed, in whole minutes, hours or days. */
function sameLength(policy: Policy): string[] | undefined {
  const minutes = Math.floor((Date.parse(policy.expiresAt) - Date.parse(policy.notBefore)) / 60_000);
  if (!Number.isSafeInteger(minutes) || minutes < 1) return undefined;
  return ['--expires-in', minutes % 1440 === 0 ? `${minutes / 1440}d` : minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`];
}

/**
 * Writes the line for each need the payment server has a sentence for.
 * None is written where funds are real: the rule there is signed with a key
 * this cannot know the place of, and docs/mainnet.md has the whole command.
 */
export function ruleCommandFor(found: FoundSettings, named: { env?: string; profile?: string }, now: () => Date = () => new Date()): RuleCommand {
  return (policy, need) => {
    if (namesRealFunds(found.settings) !== undefined) return undefined;
    if (need === 'new-total') return newRuleCommand(policy, found, named, now());
    if (need === 'again') {
      const end = sameLength(policy);
      return end === undefined ? undefined : createCommand(policy, end, found, named);
    }
    const end = sameEnd(policy, now());
    return end === undefined ? undefined : createCommand({ ...policy, allowedDestinations: [...policy.allowedDestinations, need.addSeller] }, end, found, named);
  };
}

/** How the commands a person is told of name these settings again, and the rule's own line. */
export function personCommandsFor(found: FoundSettings, named: { env?: string; profile?: string }, now?: () => Date): PersonCommands {
  const settings = settingsOptions(found, named);
  return { ...(settings === undefined ? {} : { settings: settings.join(' ') }), newRule: ruleCommandFor(found, named, now) };
}

/** The line that signs this rule until this end, under these settings, or undefined when it cannot be written safely. */
function createCommand(policy: Policy, end: string[], found: FoundSettings, named: { env?: string; profile?: string }): string | undefined {
  const settings = settingsOptions(found, named);
  if (settings === undefined) return undefined;
  const { id } = policy;
  const words = [policy.asset, policy.agentId, id, ...policy.allowedDestinations];
  if (!words.every((word) => typeof word === 'string' && WORD.test(word))) return undefined;
  if (![policy.maxPerPayment, policy.maxTotal, ...(policy.approveAbove === undefined ? [] : [policy.approveAbove])].every((units) => typeof units === 'string' && UNITS.test(units))) return undefined;
  if (policy.anySeller !== true && policy.allowedDestinations.length === 0) return undefined;
  // How long an approval is good for is given in whole minutes, as the command takes it.
  const lasts = policy.approvalLastsSeconds;
  if (lasts !== undefined && (!Number.isInteger(lasts) || lasts <= 0 || lasts % 60 !== 0 || policy.approveAbove === undefined)) return undefined;

  return [
    'npx @withanchor/cli policy create',
    '--asset', policy.asset,
    '--max-per-payment', policy.maxPerPayment,
    '--max-total', policy.maxTotal,
    ...(policy.anySeller === true ? ['--any-seller'] : []),
    ...policy.allowedDestinations.flatMap((to) => ['--destination', to]),
    ...(policy.approveAbove === undefined ? [] : ['--approve-above', policy.approveAbove]),
    ...(lasts === undefined ? [] : ['--approval-lasts', `${lasts / 60}m`]),
    ...(policy.agentId === 'agent' ? [] : ['--agent', policy.agentId]),
    ...end,
    '--id', id,
    '--replace',
    ...settings,
  ].join(' ');
}

/**
 * The lines that say what to do, after whatever said that the signer has no
 * room: the command when it can be written, and what a person does without
 * it when it cannot.
 */
export function newRuleLines(policy: Policy, found: FoundSettings, named: { env?: string; profile?: string }, now: Date): string[] {
  const command = newRuleCommand(policy, found, named, now);
  return command === undefined
    ? [
        'A rule under a new id starts a count of its own, and is a new total on top of what was signed for before.',
        `Sign one with "npx @withanchor/cli policy create", giving --id ${WORD.test(nextRuleId(policy.id)) ? nextRuleId(policy.id) : '<a new id>'} and --replace with this rule's limits ("npx @withanchor/cli policy" lists its options).`,
        NEW_VERSION_NO_ROOM,
      ]
    : [`${NEW_ID_IS_NEW_TOTAL} It asks for the rule passphrase:`, `  ${command}`, NEW_VERSION_NO_ROOM];
}
