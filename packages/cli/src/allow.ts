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
 * Only a person runs this. The rule passphrase is typed at a terminal, into
 * `policy create`, which signs. Test networks only.
 */
import { decimalFromUnits, type Policy } from '@withanchor/core';
import { askedNetworks, requestFor, setupCommandFor, watchingAnswers } from '@withanchor/mcp';
import { MPP_NETWORKS, quoteMpp } from '@withanchor/mpp';
import { fetchOnNewConnection, quote } from '@withanchor/x402';
import { CALL_OPTIONS, CALL_USAGE, callFrom, CallRefused } from './call.ts';
import type { PolicyIo } from './policy.ts';
import { countLine, ending, leftUnder, money, plain, readOptions, ruleNamed, same, signAsShown, Stop, titleOf, Usage } from './rule-terms.ts';
import { usedFromNow } from './rule.ts';

export interface AllowIo extends PolicyIo {
  cwd: string;
  /** For tests: how the seller is reached, and how long to wait. Left out, the network. The same field `fetch` reads. */
  reach?: { fetch?: typeof fetch; httpTimeoutMs?: number };
}

const USAGE = `usage: withanchor allow <url> [--env <settings file> | --profile <name>]

Adds the seller of a paid URL to the rule you have. Reads its price and the
address it is paid at, pays nothing, and shows the rule before and after. You
type the rule passphrase to sign it. The amounts, the end and what is already
spent stay as they are. The old rule is kept beside the new one.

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

/** Run `withanchor allow ...`. Returns the exit code. */
export async function runAllow(args: string[], io: AllowIo): Promise<number> {
  return ending('allow', USAGE, io.err, async () => {
    const { given, rest, named } = readOptions(args, [], CALL_OPTIONS);
    if (rest.length !== 1) throw new Usage(rest.length === 0 ? 'missing the URL' : `one URL at a time, got ${rest.length}`);
    const url = rest[0]!;
    const target = URL.parse(url);
    if (!target || !/^https?:$/.test(target.protocol)) throw new Usage('the URL must be a whole one, starting with https:// or http://');
    let call;
    try {
      call = callFrom(new Map(given), io.cwd);
    } catch (error) {
      if (error instanceof CallRefused) throw new Usage(error.message);
      throw error;
    }
    if (!io.terminal) {
      io.err('allow: this needs a person at a terminal. The rule passphrase is typed there, and is taken from nowhere else. Nothing was signed');
      return 2;
    }

    // ---- The rule there is.
    const { place, settings, options, ruleKey, rule, counts } = ruleNamed(named, io);
    const { network } = place;
    const { token } = network;
    const newRule = `npx @withanchor/cli rule${options}`;
    if (rule.is === 'none') throw new Stop(`there is no rule at ${place.rulePath} to add a seller to. ${NOTHING}. Sign one with: ${newRule}`);
    if (rule.is === 'of no use') throw new Stop(`the rule in ${place.rulePath} cannot be used: ${rule.why}. ${NOTHING}. Sign a new one with: ${newRule}`);
    const old = rule.policy;
    const id = plain(old.id, 60);
    if (rule.is === 'ended') throw new Stop(`the rule ${id} has ended, so a seller added to it would not be paid. ${NOTHING}. Sign a new one with: ${newRule}`);
    if (old.version < counts!.highestVersion) {
      throw new Stop(`the rule in ${place.rulePath} is version ${old.version} of ${id}, and version ${counts!.highestVersion} was used already, so nothing is paid under this one. ${NOTHING}. Put the newer rule back, or sign a new one with: ${newRule}`);
    }
    if (old.anySeller === true) {
      io.out(`Nothing is needed: the rule ${id} lets any seller be paid, this one too. The seller was not asked, and nothing was signed.`);
      return 0;
    }

    // ---- What the seller asks, and nothing it says.
    const host = plain(target.host, 100);
    let theirs: string[] = [];
    const asking = {
      network: network.id,
      asset: token.address,
      fetch: watchingAnswers(io.reach?.fetch ?? fetchOnNewConnection, (headers) => (theirs = askedNetworks(headers).names)),
      ...(io.reach?.httpTimeoutMs === undefined ? {} : { httpTimeoutMs: io.reach.httpTimeoutMs }),
    };
    const request = requestFor(url, call).call;
    const asked = Object.hasOwn(MPP_NETWORKS, network.name) ? await quoteMpp(url, asking, request) : await quote(url, asking, request);
    if (asked.status !== 'priced') {
      const elsewhere = theirs.filter((name) => name !== network.name);
      if (!theirs.includes(network.name) && elsewhere.length > 0) {
        const setup = setupCommandFor(elsewhere);
        throw new Stop(`${host} is paid on ${elsewhere.join(' or ')}, and this rule is for ${network.name}. ${NOTHING}${setup === undefined ? '' : `. Set that network up with: ${setup}`}`);
      }
      if (asked.cause === 'not_payable') throw new Stop(`${host} asked for no payment there, so there is no address to add. ${NOTHING}`);
      if ('method' in asked && asked.method !== undefined) throw new Stop(`${host} sells that URL for another method than the one it was asked with. ${NOTHING}. Say how it is called with --method and --data`);
      if (asked.cause === 'unsupported') throw new Stop(`${host} does not take ${token.label} on ${network.name}, which is what this rule pays with. ${NOTHING}`);
      if (/^could not read (?:payment requirements|the payment challenge): /.test(asked.reason)) throw new Stop(`${host} did not answer. ${NOTHING}`);
      throw new Stop(`${host} asked for a payment in a way that cannot be read, or named no address to pay. ${NOTHING}`);
    }
    const added = asked.destination;
    if (!/^0x[0-9a-fA-F]{40}$/.test(added) || NOBODY.test(added)) throw new Stop(`${host} named no address that somebody can be paid at. ${NOTHING}`);
    if (old.allowedDestinations.some((address) => same(address, added))) {
      io.out(`Nothing is needed: the rule ${id} names ${added} already, the address ${host} is paid at. Nothing was signed.`);
      return 0;
    }

    // ---- The rule with that address, and with nothing else changed.
    const next: Policy = { ...old, version: Math.max(old.version, counts!.highestVersion) + 1, allowedDestinations: [...old.allowedDestinations, added] };
    const left = leftUnder(old, counts!);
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

    const signed = await signAsShown(next, settings, place, ruleKey, io);
    if (signed.code !== 0) return signed.code;
    io.out('');
    io.out(usedFromNow(signed.keyChanged));
    return 0;
  });
}
