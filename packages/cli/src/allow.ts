/**
 * `withanchor allow <url>`: let one more seller be paid under the rule there
 * is, and change nothing else.
 *
 * It asks the URL for its price, as `quote` does and paying nothing, and
 * takes one thing from the answer: the address that would be paid. Then it
 * shows the rule as it is beside the rule as it would be, and has a person
 * sign the second: the next VERSION of the SAME id, with the same amounts,
 * the same end and that address added. The ledger and the signer both count
 * what is spent by the id, across its versions, so this adds no room.
 *
 * A seller is a stranger. The address it names is checked to be one, on this
 * rule's network and for its token, and is shown whole: it is the seller's to
 * choose, and nothing here can tell whose it is. None of the seller's words
 * reach the terminal: every sentence below is Anchor's own.
 *
 * With settings for two networks the seller's one answer says where it is
 * paid. It is added to the rule of each network it is paid on that lacks it,
 * and one passphrase signs both. `--network` leaves the other rule alone.
 *
 * Only a person runs this. The rule passphrase is typed at a terminal, into
 * `policy create`, which signs. Test networks only.
 */
import { decimalFromUnits, type Policy } from '@withanchor/core';
import { askedNetworks, requestFor, setupCommandFor } from '@withanchor/mcp';
import { togetherLine } from '@withanchor/signer';
import { CALL_OPTIONS, CALL_USAGE, callFrom, CallRefused } from './call.ts';
import type { PolicyIo } from './policy.ts';
import { countLine, ending, leftUnder, money, plain, readOptions, rulesNamed, same, signAllAsShown, Stop, titleOf, Usage, type NamedRule, type Shown } from './rule-terms.ts';
import { usedFromNow } from './rule.ts';
import { pricesOn } from './seller-prices.ts';

export interface AllowIo extends PolicyIo {
  cwd: string;
  /** For tests: how the seller is reached, and how long to wait. Left out, the network. The same field `fetch` reads. */
  reach?: { fetch?: typeof fetch; httpTimeoutMs?: number };
}

const USAGE = `usage: withanchor allow <url> [--env <settings file> | --profile <name>] [--network <name>]

Adds the seller of a paid URL to the rule you have. Reads its price and the
address it is paid at, pays nothing, and shows the rule before and after. You
type the rule passphrase to sign it. The amounts, the end and what is already
spent stay as they are. The old rule is kept beside the new one.

Where your settings name two networks, a seller that is paid on both is added
to both rules, and one passphrase signs both. --network <name> is for one.

${CALL_USAGE}

For another total, a later end or any seller: withanchor rule.
Test networks only.

Exit 0: signed, or nothing was needed. 1: it could not go on, and nothing was
signed. 2: a wrong option, or nobody at a terminal.`;

const NOTHING = 'Nothing was signed';
const NOBODY = /^0x0{40}$/;

const until = (at: string): string => new Date(at).toLocaleString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });

/** The rule as it is beside the rule as it would be. Every address is whole, on a line of its own. */
function sideBySide(old: Policy, next: Policy, added: string, decimals: number): string[] {
  const row = (name: string, now: string, then: string) => `  ${name.padEnd(17)}${now.padEnd(30)}${then}`;
  const amount = (units: string) => `${money(units, decimals)} ${plain(old.asset, 12)}`;
  const approval = (policy: Policy) => (policy.approveAbove === undefined ? 'never asked' : `above ${amount(policy.approveAbove)}`);
  const listed = (policy: Policy) => `${policy.allowedDestinations.length} address${policy.allowedDestinations.length === 1 ? '' : 'es'}`;
  return [
    row('', 'the rule now', 'the rule to sign'),
    row('its name', plain(old.id, 60), plain(next.id, 60)),
    row('its version', String(old.version), String(next.version)),
    row('one payment', `up to ${amount(old.maxPerPayment)}`, `up to ${amount(next.maxPerPayment)}`),
    row('in all', `up to ${amount(old.maxTotal)}`, `up to ${amount(next.maxTotal)}`),
    row('until', until(old.expiresAt), until(next.expiresAt)),
    row('your approval', approval(old), approval(next)),
    row('who may be paid', listed(old), listed(next)),
    ...next.allowedDestinations.map((address) => `    ${address}   ${address === added ? 'ADDED' : 'in both'}`),
  ];
}

/** Why a seller cannot be added to this rule, or undefined when it can. */
function cannotTakeOne({ place, options, rule, counts }: NamedRule): string | undefined {
  const newRule = `npx @withanchor/cli rule${options}`;
  if (rule.is === 'none') return `there is no rule at ${place.rulePath} to add a seller to. ${NOTHING}. Sign one with: ${newRule}`;
  if (rule.is === 'of no use') return `the rule in ${place.rulePath} cannot be used: ${rule.why}. ${NOTHING}. Sign a new one with: ${newRule}`;
  const id = plain(rule.policy.id, 60);
  if (rule.is === 'ended') return `the rule ${id} has ended, so a seller added to it would not be paid. ${NOTHING}. Sign a new one with: ${newRule}`;
  if (rule.policy.version < counts!.highestVersion) {
    return `the rule in ${place.rulePath} is version ${rule.policy.version} of ${id}, and version ${counts!.highestVersion} was used already, so nothing is paid under this one. ${NOTHING}. Put the newer rule back, or sign a new one with: ${newRule}`;
  }
  return undefined;
}

/** Run `withanchor allow ...`. Returns the exit code. */
export async function runAllow(args: string[], io: AllowIo): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    io.out(USAGE);
    return 0;
  }
  return ending('allow', USAGE, io.err, async () => {
    const { given, rest, named } = readOptions(args, [], [...CALL_OPTIONS, '--network']);
    if (rest.length !== 1) throw new Usage(rest.length === 0 ? 'missing the URL' : `one URL at a time, got ${rest.length}`);
    const url = rest[0]!;
    const target = URL.parse(url);
    if (!target || !/^https?:$/.test(target.protocol)) throw new Usage('the URL must be a whole one, starting with https:// or http://');
    let call;
    try {
      call = callFrom(new Map(given.filter(([name]) => name !== '--network')), io.cwd);
    } catch (error) {
      if (error instanceof CallRefused) throw new Usage(error.message);
      throw error;
    }
    if (!io.terminal) {
      io.err('allow: this needs a person at a terminal. The rule passphrase is typed there, and is taken from nowhere else. Nothing was signed');
      return 2;
    }

    // ---- The rule there is, or both.
    const each = rulesNamed(named, new Map(given).get('--network'), io);
    const two = each.length > 1;
    const names = each.map(({ place }) => place.network.name);
    const these = two ? 'these rules are' : 'this rule is';
    /** A rule by its name: of two, with its network. */
    const theRule = ({ place }: NamedRule, id: string) => (two ? `the rule for ${place.network.name}, ${id},` : `the rule ${id}`);
    const ready = each.map((one) => ({ one, why: cannotTakeOne(one) }));
    if (ready.every(({ why }) => why !== undefined)) throw new Stop(ready.map(({ why }) => why).join('\n'));
    // A rule for any seller needs nobody added. Where every rule that can be used is one, the seller is not asked.
    const open = ({ rule }: NamedRule) => (rule.is === 'in force' && rule.policy.anySeller === true ? rule.policy : undefined);
    if (each.every((one) => open(one) !== undefined)) {
      for (const one of each) io.out(`Nothing is needed: ${theRule(one, plain(open(one)!.id, 60))} lets any seller be paid, this one too. The seller was not asked, and nothing was signed.`);
      return 0;
    }

    // ---- What the seller asks, and nothing it says.
    const host = plain(target.host, 100);
    let theirs: string[] = [];
    const prices = await pricesOn(url, each.map(({ place }) => place.network), requestFor(url, call).call, io.reach, (headers) => (theirs = askedNetworks(headers).names));
    const unpriced = prices.flatMap((asked) => (asked.status === 'priced' ? [] : [asked]));
    if (unpriced.length === prices.length) {
      const elsewhere = theirs.filter((name) => !names.includes(name));
      if (elsewhere.length > 0 && elsewhere.length === theirs.length) {
        // The other network of these settings, when `--network` left it out: its rule is there to be named.
        const here = elsewhere.find((name) => each[0].networks.includes(name));
        const setup = setupCommandFor(elsewhere);
        const next = here !== undefined ? `. To add it to the rule for ${here}, run this with --network ${here}` : setup === undefined ? '' : `. Set that network up with: ${setup}`;
        throw new Stop(`${host} is paid on ${elsewhere.join(' or ')}, and ${these} for ${names.join(' and ')}. ${NOTHING}${next}`);
      }
      if (unpriced.some(({ cause }) => cause === 'not_payable')) throw new Stop(`${host} asked for no payment there, so there is no address to add. ${NOTHING}`);
      if (unpriced.some((asked) => 'method' in asked && asked.method !== undefined)) throw new Stop(`${host} sells that URL for another method than the one it was asked with. ${NOTHING}. Say how it is called with --method and --data`);
      if (unpriced.some(({ cause }) => cause === 'unsupported')) {
        const what = each.map(({ place: { network } }) => `${network.token.label} on ${network.name}`).join(' or ');
        throw new Stop(`${host} does not take ${what}, which is what ${two ? 'these rules pay' : 'this rule pays'} with. ${NOTHING}`);
      }
      if (unpriced.some(({ reason }) => /^could not read (?:payment requirements|the payment challenge): /.test(reason))) throw new Stop(`${host} did not answer. ${NOTHING}`);
      throw new Stop(`${host} asked for a payment in a way that cannot be read, or named no address to pay. ${NOTHING}`);
    }

    // ---- Each rule for a network the seller is paid on: with that address, and with nothing else changed.
    const adding: Array<Shown & { ruleKey: string }> = [];
    const refused: string[] = [];
    for (const [i, { one, why }] of ready.entries()) {
      const asked = prices[i]!;
      if (asked.status !== 'priced') continue;
      const { place, settings, options, ruleKey, rule, counts } = one;
      const { network } = place;
      const { token } = network;
      const added = asked.destination;
      if (!/^0x[0-9a-fA-F]{40}$/.test(added) || NOBODY.test(added)) throw new Stop(`${host} named no address that somebody can be paid at. ${NOTHING}`);
      if (why !== undefined || rule.is !== 'in force') {
        refused.push(why!);
        continue;
      }
      const old = rule.policy;
      const id = plain(old.id, 60);
      const nothingIsNeeded = two ? `Nothing is needed on ${titleOf(network.name)}: ` : 'Nothing is needed: ';
      if (old.anySeller === true) {
        io.out(`${nothingIsNeeded}the rule ${id} lets any seller be paid, this one too.`);
        io.out('');
        continue;
      }
      if (old.allowedDestinations.some((address) => same(address, added))) {
        io.out(`${nothingIsNeeded}the rule ${id} names ${added} already, the address ${host} is paid at.${two ? '' : ' Nothing was signed.'}`);
        if (two) io.out('');
        continue;
      }

      const next: Policy = { ...old, version: Math.max(old.version, counts!.highestVersion) + 1, allowedDestinations: [...old.allowedDestinations, added] };
      const left = leftUnder(old, counts!);
      const newRule = `npx @withanchor/cli rule${options}`;
      io.out(`${host} asks ${decimalFromUnits(asked.amount, token.decimals)} ${token.label} on ${titleOf(network.name)}, to be paid to`);
      io.out(`    ${added}`);
      io.out('The seller chose that address, and Anchor cannot tell whose it is. Nothing was paid.');
      io.out('');
      for (const line of sideBySide(old, next, added, token.decimals)) io.out(line);
      io.out('');
      io.out(countLine(old, counts!, place));
      io.out('That goes on counting: this is the next version of the same rule, and adds no money to it.');
      if (BigInt(asked.amount) > BigInt(old.maxPerPayment)) io.out(`This price is above the most for one payment, so it is not paid under this rule even so. For another limit: ${newRule}`);
      else if (BigInt(asked.amount) > left) io.out(`This price is more than what is left, so it is not paid under this rule even so. For another total: ${newRule}`);
      io.out('');
      adding.push({ policy: next, settings, place, ruleKey });
    }
    const [first, ...more] = adding;
    if (first === undefined) {
      if (refused.length > 0) throw new Stop(refused.join('\n'));
      if (two) io.out('Nothing was signed.');
      return 0;
    }
    for (const why of refused) {
      io.out(`Left as it is: ${why.replace(` ${NOTHING}.`, '')}`);
      io.out('');
    }
    if (more.length > 0) {
      io.out(`${togetherLine(adding.map(({ place, policy }) => ({ network: place.network, policy })))} That is what they allowed before.`);
      io.out('');
    }

    const signed = await signAllAsShown([first, ...more], first.ruleKey, io);
    if (signed.unsigned !== undefined) io.err('allow: the seller was added to one rule and not to the other. Run the same command again, and it is added there too');
    if (signed.code !== 0) return signed.code;
    io.out('');
    io.out(usedFromNow(signed.keyChanged));
    return 0;
  });
}
