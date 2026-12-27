/**
 * `withanchor rule`: sign the next rule, with the one there is as the
 * default. A longer end, another total, any seller or named ones.
 *
 * It asks what `setup` asks about a rule, through the same code
 * (rule-terms.ts), and Enter throughout signs the same terms again, for as
 * long as they were signed for. The rule takes the next id, and not a new
 * version of the old one: both the ledger and the signer count what is spent
 * by the id, so a new version would keep the old count and make no room. That
 * also makes it a new total, on top of what the old rule has left, and the
 * old rule is obeyed until its own end. The command says both, with the
 * numbers, before anything is signed. To add one seller and no room there is
 * `withanchor allow`.
 *
 * With settings for two networks it signs the next rule of both, with one
 * set of terms: both are shown whole, with their sum, and one passphrase
 * signs both. `--network` signs that one only, which is how two rules come
 * to differ. Two that differ are not made the same unasked.
 *
 * Only a person runs this. The rule passphrase is typed at a terminal, into
 * `policy create`, which signs. Test networks only: a rule for real funds is
 * signed as docs/mainnet.md says.
 */
import { inAll } from '@withanchor/signer';
import type { PolicyIo } from './policy.ts';
import {
  chooseRules, countLine, day, DEFAULT_RULE, ending, leftUnder, nextNumber, onTopLines, plain, readOptions, rulesNamed, signAllAsShown, stillObeyed, Stop, TERM_OPTIONS, TERM_USAGE, termsOf,
  titleOf, Usage, withGiven, type GivenTerms, type NamedRule, type Shown, type Terms,
} from './rule-terms.ts';

export interface RuleIo extends PolicyIo {
  cwd: string;
}

const USAGE = `usage: withanchor rule [option]... [--env <settings file> | --profile <name>] [--network <name>]

Signs a new spending rule, with the one you have as the default: Enter takes
the same limits again, for as long. It is a new total, on top of what the old
rule has left, and is shown before it is signed. The old rule is kept beside
the new one. You type the rule passphrase; no option takes it.

Each question has an option:
${TERM_USAGE}

Where your settings name two networks, one set of terms is for both rules, and
one passphrase signs both. --network <name> signs the rule for that one only.

To add one seller to the rule you have, and no money: withanchor allow <url>.
Test networks only.

Exit 0: signed. 1: it could not go on, and nothing was signed. 2: a wrong
option, or nobody at a terminal.`;

/** Said once a rule is signed: what has to happen for it to be used. */
export const usedFromNow = (keyChanged: boolean): string =>
  keyChanged
    ? 'The public key beside the rule changed too. A payment server that is running checks rules with the key it started with, so restart your agent tool.'
    : 'A payment server that is running uses it from the next payment on. It needs no restart.';

/** What two sets of terms differ in, in words. */
function differIn(a: Terms, b: Terms): string[] {
  const listed = ({ destinations }: Terms) => destinations.map((one) => one.toLowerCase()).sort().join(' ');
  return [
    ...(a.perPayment === b.perPayment ? [] : ['the most for one payment']),
    ...(a.total === b.total ? [] : ['the most in all']),
    ...(a.lasts === b.lasts ? [] : ['how long it lasts']),
    ...(a.approveAbove === b.approveAbove ? [] : ['when you are asked']),
    ...(a.anySeller === b.anySeller && listed(a) === listed(b) ? [] : ['who may be paid']),
  ];
}

/** The one set of terms to go on from: what was given, over the rules there are. Two that still differ are the person's to settle. */
function startFrom(each: readonly NamedRule[], asked: GivenTerms): Terms {
  const there = each.flatMap(({ rule, place }) => (rule.is === 'in force' || rule.is === 'ended' ? [withGiven(termsOf(rule.policy, place.network.token.decimals), asked)] : []));
  const [first, second] = there;
  const differ = first === undefined || second === undefined ? [] : differIn(first, second);
  if (differ.length > 0) {
    const which = each.map(({ place }) => `--network ${place.network.name}`).join(' or ');
    throw new Stop(`your two rules differ in ${differ.join(' and in ')}, so there is no one set of terms to go on from. Nothing was signed. Sign one of them with ${which}, or give what they differ in as options, for both`);
  }
  return first ?? withGiven({ ...DEFAULT_RULE, anySeller: true, destinations: [] }, asked);
}

/** Run `withanchor rule ...`. Returns the exit code. */
export async function runRule(args: string[], io: RuleIo): Promise<number> {
  return ending('rule', USAGE, io.err, async () => {
    const { given, rest, named } = readOptions(args, ['--any-seller', '--accept-rule'], [...Object.keys(TERM_OPTIONS), '--network']);
    if (rest.length > 0) throw new Usage('unexpected argument');
    const asked: GivenTerms = { destinations: [] };
    let network: string | undefined;
    for (const [name, value] of given) {
      if (name === '--network') network = value;
      else if (name === '--any-seller') asked.anySeller = true;
      else TERM_OPTIONS[name]?.(asked, value);
    }
    const acceptRule = given.some(([name]) => name === '--accept-rule');
    if (!io.terminal || (!io.line && !acceptRule)) {
      io.err('rule: this needs a person at a terminal. The rule passphrase is typed there, and is taken from nowhere else. Nothing was signed');
      return 2;
    }

    const each = rulesNamed(named, network, io);
    const { ruleKey } = each[0];
    const now = io.now?.() ?? new Date();
    for (const { place, rule, counts } of each) {
      if (each.length > 1) io.out(`${titleOf(place.network.name)}:`);
      if (rule.is === 'in force') {
        io.out(`The rule in force is ${plain(rule.policy.id, 60)}, until ${day(rule.policy.expiresAt)}.`);
        io.out(countLine(rule.policy, counts!, place));
      }
      if (rule.is === 'ended') io.out(`The rule ${plain(rule.policy.id, 60)} ended on ${day(rule.policy.expiresAt)}, so nothing more is paid under it. This is a new one, with a total of its own.`);
      if (rule.is === 'of no use') io.out(`The rule in ${place.rulePath} cannot be used: ${rule.why}. It is kept under another name when a new one is signed.`);
      if (each.length > 1 && rule.is === 'none') io.out(`There is no rule at ${place.rulePath} yet.`);
      if (each.length > 1 || rule.is !== 'none') io.out('');
    }

    const { policies } = await chooseRules(
      { terms: startFrom(each, asked), acceptRule },
      each.map(({ place, rule }) => {
        const old = rule.is === 'in force' || rule.is === 'ended' ? rule.policy : undefined;
        return {
          place,
          number: nextNumber(place),
          ...(old === undefined ? {} : { kept: { agentId: old.agentId, ...(old.approvalLastsSeconds === undefined ? {} : { approvalLastsSeconds: old.approvalLastsSeconds }) } }),
        };
      }),
      false, io,
    );
    const next = each.map(({ place, settings, rule }, i) => ({ place, settings, rule, policy: policies[i]!, obeyed: each.length > 1 || rule.is === 'in force' ? stillObeyed(place, ruleKey, now) : [] }));
    for (const { place, rule, policy, obeyed } of next) {
      if (rule.is !== 'in force') continue;
      if (each.length > 1) io.out(`${titleOf(place.network.name)}:`);
      for (const line of onTopLines(policy, rule.policy, obeyed, place)) io.out(line);
      io.out('');
    }
    if (each.length > 1 && next.some(({ obeyed }) => obeyed.length > 0)) {
      const sum = inAll(next.map(({ place, policy, obeyed }) => ({ network: place.network, units: obeyed.reduce((left, one) => left + leftUnder(one.policy, one.counts), BigInt(policy.maxTotal)) })));
      io.out(`With both new rules, up to ${sum.replace(':', ' can be spent in all:')}.`);
      io.out('');
    }

    const [first, ...more] = next satisfies Shown[];
    const signed = await signAllAsShown([first!, ...more], ruleKey, io);
    if (signed.unsigned !== undefined) {
      const { place } = signed.unsigned[0]!;
      const { options } = each.find((one) => one.place === place)!;
      io.err(`rule: the rule for ${place.network.name} was not signed. Sign it with: npx @withanchor/cli rule${options}`);
    }
    if (signed.code !== 0) return signed.code;
    io.out('');
    io.out(usedFromNow(signed.keyChanged));
    return 0;
  });
}
