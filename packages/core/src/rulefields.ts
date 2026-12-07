/**
 * The fields a rule may have, and what to say about one that has more.
 *
 * A rule is a list of limits. A field this version does not know may be a
 * limit that a later version enforces, and to ignore a limit is to act under
 * a wider rule than the one that was signed. So a rule with such a field is
 * not used at all: not by the engine, not by a signer, not by a server at
 * start. The message names the field, so that whoever reads it knows whether
 * to update the code or to sign the rule again.
 *
 * Not part of the package's interface: `verifyPolicy` and `readSignedPolicy`
 * are where this is asked.
 */
import type { Policy } from './policy.ts';

/** Every field of `Policy`. The type makes this list and the interface the same list. */
const KNOWN: Record<keyof Policy, true> = {
  id: true,
  version: true,
  agentId: true,
  asset: true,
  maxPerPayment: true,
  maxTotal: true,
  allowedDestinations: true,
  notBefore: true,
  expiresAt: true,
};

/** How many names a message lists before it only counts the rest. */
const NAMED_AT_MOST = 5;

/** A field's name as it may be shown: short, and with nothing in it that a terminal or a log would act on. */
const shown = (name: string): string => (name === '' ? '(a field with no name)' : name.slice(0, 40).replace(/[^\x21-\x7e]/g, '?'));

/** The fields of this rule that are not fields of `Policy`, in a fixed order. */
export function unknownRuleFields(policy: object): string[] {
  return Object.keys(policy)
    .filter((name) => !Object.hasOwn(KNOWN, name))
    .sort();
}

/**
 * Why this rule cannot be used, if it has a field this version does not
 * know; nothing if every field is known. `what` is how the message calls
 * the thing: "the rule", or a file by its path.
 */
export function unknownFieldsProblem(policy: object, what = 'the rule'): string | undefined {
  const unknown = unknownRuleFields(policy);
  if (unknown.length === 0) return undefined;
  const named = unknown.slice(0, NAMED_AT_MOST).map(shown).join(', ');
  const rest = unknown.length > NAMED_AT_MOST ? ` and ${unknown.length - NAMED_AT_MOST} more` : '';
  const fields = unknown.length === 1 ? 'a field' : 'fields';
  return `${what} has ${fields} this version does not know: ${named}${rest}. A field that is not understood may be a limit, so the rule is not used.`;
}
