/**
 * A rule's terms as a person gives them, and the way from them to a signed
 * rule on a test network. `setup`, `rule` and `allow` all go through here, so
 * that an id is chosen, a rule is shown and a rule is signed in one place.
 *
 * What a new id and a new version each do to what is already spent. Two
 * things count, and both go by the rule's id, across its versions:
 *
 *   the ledger    adds up the payments under this id whose money may have
 *                 moved. One that certainly failed stops counting
 *   the signer    adds up everything it signed for under this id, for good.
 *                 Nothing takes from it
 *
 *   a new version   of the same id keeps both counts. It makes no room, unless
 *                   its total is larger. A version older than one that was
 *                   used is refused by both. `allow` signs one
 *   a new id        starts both counts at nothing, so it is a new total, on
 *                   top of what the old rule has left. The old rule is not
 *                   taken back: whoever has it can still have the signer sign
 *                   under it until its end. `rule` signs one, and `setup`
 *
 * So `rule` and `allow` both say what is spent and what is left, by both
 * counts, before anything is signed (`countsOf`, `countLine`).
 *
 * With settings for two networks there is a rule for each, with an id, a
 * total and a ledger of its own (`rulesNamed`). A command is then about both,
 * or about the one named with `--network`, and what it signs for both it has
 * shown for both, with the sum, before the one passphrase. The sum's words
 * are the signer's own (`togetherLine`), which says them at a first run.
 *
 * The signing itself is `policy create`, as a person would run it: at a
 * terminal, with the rule passphrase typed there, and the rule it replaces
 * kept under a dated name. Nothing here sees that passphrase.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { COUNTS_AS_SPENT, decimalFromUnits, Ledger, readPublicKey, readSignedPolicy, unitsFromDecimal, verifyPolicy, type Policy } from '@withanchor/core';
import { ConfigError, loadConfig, RULE_HAS_ENDED, type ServerConfig } from '@withanchor/mcp';
import { fingerprintOf, firstRule, inAll, JOURNAL_FILE, KEYSTORE_FILE, nextSetupRuleId, readSealed, RULE_KEY_FILE, ruleLines, stateDir, togetherLine } from '@withanchor/signer';
import { settingsOptions } from './new-rule.ts';
import { networksMeant, WhichNetwork } from './networks.ts';
import { runCreate, type PolicyIo } from './policy.ts';
import { findSettings, namesRealFunds, SettingsNotFound, SettingsRefused, type FoundSettings, type SettingsIo } from './settings.ts';

/** The rule that Enter takes, in whole tokens. */
export const DEFAULT_RULE = { perPayment: '0.01', total: '0.50', lasts: '7d' } as const;
/** Bad input from whoever ran the command. Exit code 2. */
export class Usage extends Error {}
/** The command cannot go on. Exit code 1. Each line is shown. */
export class Stop extends Error {}

/** The rule's terms as a person gives them: whole tokens and a length of time. */
export interface Terms {
  perPayment: string;
  total: string;
  lasts: string;
  /** Undefined: never asked. */
  approveAbove?: string;
  anySeller: boolean;
  destinations: string[];
}

/** What the options of a command say of a rule. What is not given is left to the default, or to the rule there is. */
export interface GivenTerms {
  perPayment?: string;
  total?: string;
  lasts?: string;
  /** An amount, or "never". */
  approveAbove?: string;
  anySeller?: true;
  destinations: string[];
}

/** One option for each question about a rule, and what it sets. `--any-seller` takes no value, and is beside these. */
export const TERM_OPTIONS: Readonly<Record<string, (given: GivenTerms, value: string) => void>> = {
  '--max-per-payment': (given, value) => (given.perPayment = value),
  '--max-total': (given, value) => (given.total = value),
  '--expires-in': (given, value) => (given.lasts = value),
  '--approve-above': (given, value) => (given.approveAbove = value),
  '--destination': (given, value) => given.destinations.push(value),
};

/** The same options, as a command's usage lists them. */
export const TERM_USAGE = `  --max-per-payment <amount>     the most for one payment, in whole tokens
  --max-total <amount>           the most in all
  --expires-in <30m|12h|7d>      how long it lasts
  --approve-above <amount|never> ask you before each payment above this
  --any-seller                   whoever a paid URL names may be paid
  --destination <address>        only these may be paid; may be repeated
  --accept-rule                  take the rule without being asked about it`;

/** These terms with what was given laid over them. Addresses alone are a list and nobody else: any seller beside them is asked for by name. */
export function withGiven(terms: Terms, given: GivenTerms): Terms {
  const who = given.anySeller === true || given.destinations.length > 0;
  const approveAbove = given.approveAbove === undefined ? terms.approveAbove : given.approveAbove === 'never' ? undefined : given.approveAbove;
  return {
    perPayment: given.perPayment ?? terms.perPayment,
    total: given.total ?? terms.total,
    lasts: given.lasts ?? terms.lasts,
    ...(approveAbove === undefined ? {} : { approveAbove }),
    anySeller: who ? given.anySeller === true : terms.anySeller,
    destinations: who ? given.destinations : [...terms.destinations],
  };
}

/** The terms of a rule there is, as a person would give them, for one like it: the same amounts and people, and as long as it was signed for. */
export function termsOf(policy: Policy, decimals: number): Terms {
  // A rule's end is made a whole minute, so what it was signed for is up to a minute more than what is between its two times.
  const minutes = Math.max(1, Math.ceil((Date.parse(policy.expiresAt) - Date.parse(policy.notBefore)) / 60_000));
  const hours = Math.ceil(minutes / 60);
  return {
    perPayment: decimalFromUnits(policy.maxPerPayment, decimals),
    total: decimalFromUnits(policy.maxTotal, decimals),
    lasts: minutes % 1440 === 0 ? `${minutes / 1440}d` : minutes % 60 === 0 || minutes > 99_999 ? `${hours}h` : `${minutes}m`,
    ...(policy.approveAbove === undefined ? {} : { approveAbove: decimalFromUnits(policy.approveAbove, decimals) }),
    anySeller: policy.anySeller === true,
    destinations: [...policy.allowedDestinations],
  };
}

/** What a new rule keeps of the one before it with no question about it: whose it is, and how long an approval is good for. */
export type Kept = Pick<Policy, 'agentId' | 'approvalLastsSeconds'>;

/** Where a rule goes, and what counts under it. */
export interface RulePlace {
  network: ServerConfig['network'];
  rulePath: string;
  publicKeyPath: string;
  ledgerPath: string;
  /** Other ledgers that count a rule by its id: where funds are real, those of the other networks. */
  otherLedgers?: readonly string[];
  /** The signer's folder, which has the sealed rule key and the signer's count. */
  dir: string;
}

/** What choosing a rule needs of the terminal. */
export interface ChoosingIo {
  out: (line: string) => void;
  /** Ask a question whose answer may be shown. */
  line?: (question: string) => Promise<string>;
  now?: () => Date;
}

/** Text from a file, a seller or another program, as it may be shown at a terminal. */
export const plain = (text: string, longest = 200): string => text.slice(0, longest).replace(/[^\x20-\x7e]/g, '?') + (text.length > longest ? '...' : '');

export const day = (at: string | Date): string => new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
export const titleOf = (network: string): string => network.split('-').map((word) => word[0]!.toUpperCase() + word.slice(1)).join(' ');
export const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** An amount with two decimal places or more: 0.5 is said as 0.50. */
export function money(units: string | bigint, decimals: number): string {
  const [whole, fraction = ''] = decimalFromUnits(units.toString(), decimals).split('.');
  return `${whole}.${fraction.padEnd(2, '0')}`;
}

/** What a keystore says of itself in the clear. */
export interface Keystore {
  address: string;
  /** Fingerprint of the key whose rules it obeys. */
  ruleKey: string;
}

/** The keystore in this folder, which must be of the kind asked for: one for real funds is never taken for a test wallet, or the other way round. */
export function keystoreIn(dir: string, realFunds = false): Keystore | undefined {
  const path = join(dir, KEYSTORE_FILE);
  if (!existsSync(path)) return undefined;
  let about: Record<string, unknown>;
  try {
    about = readSealed(path).about as Record<string, unknown>;
  } catch (error) {
    throw new Stop(`${path} cannot be read as a keystore: ${(error as Error).message}. It is left as it is, and nothing was made`);
  }
  if (!realFunds && about.realFunds === true) throw new Stop(`${path} is a wallet for REAL FUNDS, ${plain(String(about.address), 60)}, and this command is for test networks only. It is left as it is, and nothing was made`);
  if (realFunds && about.realFunds !== true) throw new Stop(`${path} is a test wallet, and real funds take a wallet of their own, in a folder of its own. It is left as it is, and nothing was made. Name another folder with --dir`);
  return { address: String(about.address), ruleKey: String(about.ruleKey) };
}

/** How a rule that has not begun is refused. The whole reason: any other says that the rule is not one to go by. */
const NOT_YET = 'policy is not valid yet';

/** The rule on disk, against the key whose rules the signer obeys. */
export type Rule =
  | { is: 'in force'; policy: Policy }
  | { is: 'ended'; policy: Policy }
  | { is: 'none' }
  /** There, and not one this signer signs under. */
  | { is: 'of no use'; why: string };

export function ruleOf(place: RulePlace, ruleKey: string, now: Date): Rule {
  if (!existsSync(place.rulePath)) return { is: 'none' };
  let signed;
  try {
    signed = readSignedPolicy(place.rulePath);
  } catch {
    throw new Stop(`${place.rulePath} cannot be read as a signed rule. It is left as it is. Move it away yourself, and run this again to sign a new one`);
  }
  let publicKey;
  try {
    publicKey = readPublicKey(place.publicKeyPath);
  } catch {
    return { is: 'of no use', why: `its public key, ${place.publicKeyPath}, cannot be read` };
  }
  if (fingerprintOf(publicKey) !== ruleKey) return { is: 'of no use', why: 'it is signed with a key that your signer does not obey' };
  if (signed.policy.asset !== place.network.token.label) return { is: 'of no use', why: `it is for ${plain(signed.policy.asset, 20)}, and not for ${place.network.token.label}` };
  const usable = verifyPolicy(signed, publicKey, now, 0);
  // The signature is checked before the dates are, so a rule that has not begun, or has ended, is one that this key signed.
  if (usable.allowed || usable.reason === NOT_YET) return { is: 'in force', policy: signed.policy };
  if (usable.reason === RULE_HAS_ENDED) return { is: 'ended', policy: signed.policy };
  return { is: 'of no use', why: plain(usable.reason) };
}

/**
 * Every rule id that was ever used here, as far as the files show: the rule
 * and those it replaced, the setups that were moved aside, the signer's
 * count and the ledger. The signer counts by id for good, and so does the
 * ledger, so a new rule takes an id that none of them has.
 */
export function usedIds(place: RulePlace): string[] {
  const ids: string[] = [];
  const read = (path: string): string => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return '';
    }
  };
  const list = (dir: string): string[] => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  };
  const folder = dirname(place.rulePath);
  const name = basename(place.rulePath);
  for (const entry of list(folder)) {
    const path = entry.startsWith('setup-set-aside-') ? join(folder, entry, name) : entry.startsWith(name) ? join(folder, entry) : undefined;
    if (path === undefined) continue;
    try {
      ids.push(String((JSON.parse(read(path)) as { policy: { id: unknown } }).policy.id));
    } catch {
      /* not a rule */
    }
  }
  for (const [path, field] of [[join(place.dir, JOURNAL_FILE), 'policyId'], ...[place.ledgerPath, ...(place.otherLedgers ?? [])].map((path) => [path, 'policyId'] as const)] as const) {
    for (const line of read(path).split('\n')) {
      try {
        const id = (JSON.parse(line) as Record<string, unknown>)[field];
        if (typeof id === 'string') ids.push(id);
      } catch {
        /* not a whole line */
      }
    }
  }
  return ids;
}

/** The number of the next rule here: one above every number that was used. */
export const nextNumber = (place: RulePlace): number => Number(nextSetupRuleId(place.network.name, usedIds(place)).slice(`pol_${place.network.name}-`.length));

const LASTS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

/** The rule these terms make, from now: checked, shown and signed as one thing. Throws with what is wrong with them. */
export function ruleFrom(terms: Terms, place: RulePlace, number: number, now: Date, kept?: Kept): Policy {
  const { decimals } = place.network.token;
  const units = (name: string, amount: string) => {
    try {
      return unitsFromDecimal(amount, decimals);
    } catch (error) {
      throw new Usage(`${name}: ${(error as Error).message}`);
    }
  };
  const lasts = /^([1-9]\d{0,4})([mhd])$/.exec(terms.lasts);
  if (!lasts) throw new Usage('--expires-in must be a number of minutes, hours or days such as 30m, 12h or 7d');
  try {
    const policy = firstRule(
      {
        network: place.network.name,
        maxPerPayment: units('--max-per-payment', terms.perPayment),
        maxTotal: units('--max-total', terms.total),
        ...(terms.approveAbove === undefined ? {} : { approveAbove: units('--approve-above', terms.approveAbove) }),
        lastsMs: Number(lasts[1]) * LASTS[lasts[2]!]!,
        anySeller: terms.anySeller,
        destinations: terms.destinations,
        number,
        rulePath: place.rulePath,
        publicKeyPath: place.publicKeyPath,
        twoPassphrases: false,
        realFunds: place.network.realFunds,
      },
      now,
    );
    if (kept === undefined) return policy;
    const goodFor = policy.approveAbove === undefined ? undefined : kept.approvalLastsSeconds;
    return { ...policy, agentId: kept.agentId, ...(goodFor === undefined ? {} : { approvalLastsSeconds: goodFor }) };
  } catch (error) {
    throw error instanceof Usage ? error : new Usage((error as Error).message);
  }
}

/** Ask the five things a rule says, one at a time. Enter keeps what is there. For two networks each thing is asked once, and is for both. */
async function changeTerms(terms: Terms, places: readonly RulePlace[], io: ChoosingIo): Promise<Terms> {
  const label = places.map(({ network }) => network.token.label).join(' and in ');
  const next: Terms = { ...terms, destinations: [...terms.destinations] };
  const ask = async (question: string, was: string, take: (answer: string) => void) => {
    const answer = (await io.line!(`${question} [${was}]: `)).trim();
    if (answer !== '') take(answer);
  };
  await ask(`The most for one payment, in ${label}`, next.perPayment, (answer) => (next.perPayment = answer));
  await ask(`The most in all${places.length > 1 ? ' from each wallet' : ''}, in ${label}`, next.total, (answer) => (next.total = answer));
  await ask('For how long, such as 12h or 7d', next.lasts, (answer) => (next.lasts = answer));
  await ask(`Ask you before each payment above, in ${label}, or never`, next.approveAbove ?? 'never', (answer) => (next.approveAbove = answer.toLowerCase() === 'never' ? undefined : answer));
  await ask('Who may be paid: any, or addresses with a space between', next.anySeller ? 'any' : next.destinations.join(' '), (answer) => {
    next.anySeller = answer.toLowerCase() === 'any';
    next.destinations = next.anySeller ? [] : answer.split(/[\s,]+/).filter((address) => address !== '');
  });
  return next;
}

/** One rule to be chosen: where it goes, its number, and what it keeps of the one before it. */
export interface Choosing {
  place: RulePlace;
  number: number;
  kept?: Kept;
}

/** Show one set of terms as a rule on each of these networks, whole, and with more than one their sum, and have them taken or changed. What comes back is the rules to be signed, and their terms. */
export async function chooseRules(options: { terms: Terms; acceptRule: boolean }, each: readonly Choosing[], shownNext: boolean, io: ChoosingIo): Promise<{ policies: Policy[]; terms: Terms }> {
  const now = () => io.now?.() ?? new Date();
  const [it, them, those] = each.length === 1 ? ['this rule', 'it', 'The rule is as it was'] : ['these rules', 'them', 'The rules are as they were'];
  const made = (from: Terms) => {
    // Both begin and end at the same moment.
    const at = now();
    return each.map(({ place, number, kept }) => ruleFrom(from, place, number, at, kept));
  };
  let terms = options.terms;
  // Wrong options are said before anything is asked.
  let policies = made(terms);
  // `shownNext`: the signer's first run shows the whole rule itself, in this terminal, above its passphrase.
  if (options.acceptRule && shownNext) return { policies, terms };
  for (;;) {
    for (const [at, policy] of policies.entries()) {
      for (const line of ruleLines(policy, each[at]!.place.network.name)) io.out(line);
      if (policy.approvalLastsSeconds !== undefined) io.out(`An approval is good for ${policy.approvalLastsSeconds / 60} minutes, as before.`);
    }
    if (each.length > 1) {
      io.out(togetherLine(policies.map((policy, at) => ({ policy, network: each[at]!.place.network }))));
      io.out('');
    }
    if (options.acceptRule) return { policies, terms };
    const answer = (await io.line!(`Press Enter to take ${it}, or type c to change ${them}: `)).trim().toLowerCase();
    if (answer === '') return { policies, terms };
    if (answer !== 'c') continue;
    const changed = await changeTerms(terms, each.map(({ place }) => place), io);
    io.out('');
    try {
      policies = made(changed);
      terms = changed;
    } catch (error) {
      if (!(error instanceof Usage)) throw error;
      io.out(`That is not a rule: ${error.message}. ${those}.`);
      io.out('');
    }
  }
}

/** Make sure that the rule key here is the one rules are checked with. `policy create` would make a new key where there is none, and no signer would obey it. */
export function checkRuleKey(place: RulePlace, ruleKey: string, whose: string): void {
  const path = join(place.dir, RULE_KEY_FILE);
  let holds: string | undefined;
  try {
    holds = String(readSealed(path).about.fingerprint);
  } catch {
    /* said below */
  }
  if (holds !== ruleKey) throw new Stop(`a rule has to be signed, and ${path} is ${holds === undefined ? 'not there, or cannot be read' : 'not the key your keystore obeys'}. ${whose}, and nothing was made. Put the right key back there and run this again`);
}

/** What is spent under one rule id, by the two that count it. */
export interface Counts {
  /** By the ledger: payments whose money may have moved. */
  ledger: bigint;
  /** By the signer: everything it signed for. Undefined where its count is not in the folder. */
  signer: bigint | undefined;
  /** The highest version of this id that either has seen. 0: none. */
  highestVersion: number;
}

/** Read both counts for this rule id. Reads only. Throws `Stop` when one is there and cannot be read: what is spent is then not known, and no rule is signed on a guess. */
export function countsOf(place: RulePlace, id: string): Counts {
  let ledger = 0n;
  let highestVersion = 0;
  if (existsSync(place.ledgerPath)) {
    let payments;
    try {
      payments = Ledger.read(place.ledgerPath, place.network);
    } catch (error) {
      throw new Stop(`the ledger ${place.ledgerPath} cannot be read (${plain((error as Error).message)}), so what is spent is not known. Nothing was signed`);
    }
    for (const payment of payments) {
      if (payment.policyId !== id) continue;
      if (COUNTS_AS_SPENT.has(payment.state)) ledger += BigInt(payment.request.amount);
      highestVersion = Math.max(highestVersion, payment.policyVersion ?? 0);
    }
  }
  const path = join(place.dir, JOURNAL_FILE);
  if (!existsSync(path)) return { ledger, signer: undefined, highestVersion };
  let signer = 0n;
  try {
    const lines = readFileSync(path, 'utf8').split('\n');
    for (const [at, line] of lines.entries()) {
      // What follows the last line ending is a line still being written.
      if (line === '' || at === lines.length - 1) continue;
      const entry = JSON.parse(line) as { policyId?: unknown; policyVersion?: unknown; value?: unknown };
      if (entry.policyId !== id) continue;
      signer += BigInt(entry.value as string);
      highestVersion = Math.max(highestVersion, Number(entry.policyVersion));
    }
  } catch {
    throw new Stop(`the signer's count, ${path}, cannot be read, so what is spent is not known. Nothing was signed`);
  }
  return { ledger, signer, highestVersion };
}

/** What both leave of a rule's total: the smaller of the two, since a payment has to pass both. */
export function leftUnder(policy: Pick<Policy, 'maxTotal'>, counts: Counts): bigint {
  const spent = counts.signer !== undefined && counts.signer > counts.ledger ? counts.signer : counts.ledger;
  const total = BigInt(policy.maxTotal);
  return total > spent ? total - spent : 0n;
}

/** What is spent and left under a rule, in one line. */
export function countLine(policy: Policy, counts: Counts, place: RulePlace): string {
  const { label, decimals } = place.network.token;
  const amount = (units: bigint | string) => `${money(units, decimals)} ${label}`;
  const by = counts.signer === undefined ? 'by your ledger. The signer\'s own count is not here to be read' : counts.signer === counts.ledger ? 'by your ledger and by the signer\'s count' : `by your ledger, and ${amount(counts.signer)} by the signer's count, which holds`;
  return `${plain(policy.id, 60)} has ${amount(leftUnder(policy, counts))} left of ${amount(policy.maxTotal)}: ${amount(counts.ledger)} is spent ${by}.`;
}

/** A rule that the signer still obeys, and what is spent under it. */
export interface StillObeyed {
  policy: Policy;
  counts: Counts;
}

/**
 * Every rule the signer goes on obeying: the one in force, and those it or an
 * earlier one replaced under another id, which are kept beside it and run to
 * their own end. The newest version of each id. A file that is no rule, or
 * that this key did not sign, is not one.
 */
export function stillObeyed(place: RulePlace, ruleKey: string, now: Date): StillObeyed[] {
  const folder = dirname(place.rulePath);
  const name = basename(place.rulePath);
  const byId = new Map<string, Policy>();
  let files: string[] = [];
  try {
    files = readdirSync(folder).filter((entry) => entry === name || entry.startsWith(`${name}.replaced-`));
  } catch {
    /* there is no folder, so there is no rule */
  }
  for (const file of files) {
    let rule: Rule;
    try {
      rule = ruleOf({ ...place, rulePath: join(folder, file) }, ruleKey, now);
    } catch {
      continue;
    }
    if (rule.is !== 'in force') continue;
    const known = byId.get(rule.policy.id);
    if (known === undefined || known.version < rule.policy.version) byId.set(rule.policy.id, rule.policy);
  }
  return [...byId.values()].map((policy) => ({ policy, counts: countsOf(place, policy.id) }));
}

/** What signing this rule under a new id does while `old` is in force. Said before anything is signed. */
export function onTopLines(next: Policy, old: Policy, obeyed: StillObeyed[], place: RulePlace): string[] {
  const { label, decimals } = place.network.token;
  const amount = (units: bigint | string) => `${money(units, decimals)} ${label}`;
  const id = plain(old.id, 60);
  const others = obeyed.filter((one) => one.policy.id !== old.id);
  const left = obeyed.reduce((sum, one) => sum + leftUnder(one.policy, one.counts), 0n);
  return [
    `This is a new rule, with a total of its own: ${amount(next.maxTotal)}, on top of what ${id} has left.`,
    `The signer obeys both until ${day(old.expiresAt)}, when ${id} ends.`,
    ...obeyed.map((one) => countLine(one.policy, one.counts, place)),
    ...others.map((one) => `${plain(one.policy.id, 60)}, which was replaced before, is obeyed until ${day(one.policy.expiresAt)}.`),
    `With the new rule, up to ${amount(left + BigInt(next.maxTotal))} can be spent in all.`,
  ];
}

/** One network's rule, and the one that is about to be signed for it, where there is one. */
export interface Next {
  place: RulePlace;
  rule: Rule;
  policy?: Policy;
}

/** Say what the new rules here do beside those in force, and of two networks what they come to in all. Before anything is signed. */
export function sayOnTop(each: readonly Next[], ruleKey: string, now: Date, io: Pick<ChoosingIo, 'out'>): void {
  const two = each.length > 1;
  const all = each.map((one) => ({ ...one, obeyed: two || one.rule.is === 'in force' ? stillObeyed(one.place, ruleKey, now) : [] }));
  for (const { place, rule, policy, obeyed } of all) {
    if (policy === undefined || rule.is !== 'in force') continue;
    if (two) io.out(`${titleOf(place.network.name)}:`);
    for (const line of onTopLines(policy, rule.policy, obeyed, place)) io.out(line);
    io.out('');
  }
  if (two && all.some(({ obeyed }) => obeyed.length > 0)) {
    const sum = inAll(all.map(({ place, policy, obeyed }) => ({ network: place.network, units: obeyed.reduce((left, one) => left + leftUnder(one.policy, one.counts), BigInt(policy?.maxTotal ?? 0)) })));
    io.out(`With ${all.every(({ policy }) => policy !== undefined) ? 'both new rules' : 'the new rule'}, up to ${sum.replace(':', ' can be spent in all:')}.`);
    io.out('');
  }
}

/** The same rule, whichever way its times are written. */
const written = (policy: Policy): string => {
  const at = (time: string) => new Date(time).toISOString();
  return JSON.stringify([
    policy.id, policy.version, policy.agentId, policy.asset, policy.maxPerPayment, policy.maxTotal, policy.approveAbove ?? null, policy.approvalLastsSeconds ?? null,
    policy.anySeller === true, policy.allowedDestinations, at(policy.notBefore), at(policy.expiresAt),
  ]);
};

/** A rule that was shown, and where it goes. `settings` names the settings, and the network where there are two, to `policy create`. */
export interface Shown {
  policy: Policy;
  settings: string[];
  place: RulePlace;
}

/**
 * Have exactly these rules signed by `policy create`, after one passphrase,
 * each over the one that is there. Returns that command's exit code, 0 only
 * once what is on disk is what was shown, and whether the public key beside
 * them is another than before. They are written one after the other, and each
 * is whole by itself: `unsigned` has those that were not, when it stopped
 * between two. `how` is `runCreate`'s own.
 */
export async function signAllAsShown(rules: readonly [Shown, ...Shown[]], ruleKey: string, io: PolicyIo, how?: Parameters<typeof runCreate>[2]): Promise<{ code: number; keyChanged: boolean; unsigned?: Shown[] }> {
  const { publicKeyPath } = rules[0].place;
  const keyFile = () => (existsSync(publicKeyPath) ? readFileSync(publicKeyPath, 'utf8') : undefined);
  const before = keyFile();
  const [first, ...more] = rules;
  const code = await runCreate([createOptions(first), ...more.map(createOptions)], io, how);
  const there = ({ policy, place }: Shown): boolean => {
    const now = ruleOf(place, ruleKey, io.now?.() ?? new Date());
    return now.is === 'in force' && written(now.policy) === written(policy);
  };
  if (code !== 0) {
    if (more.length === 0) return { code, keyChanged: false };
    const unsigned = rules.filter((rule) => {
      try {
        return !there(rule);
      } catch {
        return true;
      }
    });
    return { code, keyChanged: false, ...(unsigned.length === rules.length ? {} : { unsigned }) };
  }
  for (const rule of rules) {
    if (!there(rule)) {
      const { place, settings } = rule;
      const network = settings.includes('--network') ? ` --network ${place.network.name}` : '';
      throw new Stop(`the rule in ${place.rulePath} is not the one that was shown. Nothing goes on with it. Look at it with: npx @withanchor/cli policy show${network}`);
    }
  }
  return { code, keyChanged: before !== undefined && before !== keyFile() };
}

/** The options that have `policy create` sign exactly this rule. */
function createOptions({ policy, settings }: Shown): string[] {
  const lasts = policy.approvalLastsSeconds;
  if (lasts !== undefined && (policy.approveAbove === undefined || lasts % 60 !== 0)) throw new Stop('how long an approval is good for under this rule is not a whole number of minutes, and is not one this command can sign again. Nothing was signed. Sign the rule with: npx @withanchor/cli policy create');
  return [
    ...settings, '--id', policy.id, '--version', String(policy.version), '--agent', policy.agentId, '--asset', policy.asset,
    '--max-per-payment', policy.maxPerPayment, '--max-total', policy.maxTotal,
    '--not-before', policy.notBefore, '--expires-at', policy.expiresAt,
    ...(policy.anySeller ? ['--any-seller'] : []), ...policy.allowedDestinations.flatMap((address) => ['--destination', address]),
    ...(policy.approveAbove === undefined ? [] : ['--approve-above', policy.approveAbove]),
    ...(lasts === undefined ? [] : ['--approval-lasts', `${lasts / 60}m`]),
    // The person has just seen it, and what it replaces is kept beside it.
    '--replace',
  ];
}

/** Where the settings a command was given say the rule is, and the options that name those settings to `policy create`. */
export interface NamedRule {
  place: RulePlace;
  /** Names the settings file to `policy create`, and the network where the file names two, so that it writes where this read. */
  settings: string[];
  /** The options as a person would add them to another command. Empty: none are needed, or none can be written. */
  options: string;
  /** Fingerprint of the key whose rules are obeyed here. */
  ruleKey: string;
  /** The rule there is. */
  rule: Rule;
  /** What is spent under it, when there is one. */
  counts?: Counts;
  /** Every network the settings name, this one among them. */
  networks: string[];
}

/**
 * Find the rule a command is about, on a test network, and check that the
 * rule key that would sign the next one is the key its rules are checked
 * with. With settings for two networks it is both rules, in the order of the
 * settings, or the one of `network`. Reads only. Throws `Stop` with the
 * reason, or `WhichNetwork` for a network the settings do not name.
 */
export function rulesNamed(named: { env?: string; profile?: string }, network: string | undefined, io: SettingsIo & { now?: () => Date }): [NamedRule, ...NamedRule[]] {
  const nothing = 'Nothing was signed';
  let found: FoundSettings;
  let config: ServerConfig;
  try {
    found = findSettings(named, io);
    const real = namesRealFunds(found.settings);
    if (real !== undefined) {
      throw new Stop(`${found.path} names ${real}, where FUNDS ARE REAL, and this command signs rules for test networks only. ${nothing}. docs/mainnet.md says how a rule is signed there, with: npx @withanchor/cli policy create`);
    }
    config = loadConfig(found.settings);
  } catch (error) {
    if (error instanceof SettingsNotFound || error instanceof SettingsRefused || error instanceof ConfigError) throw new Stop(`${error.message}. ${nothing}`);
    throw error;
  }
  const at = (path: string) => (isAbsolute(path) ? path : resolve(found.folder, path));
  const each = networksMeant(config, network);
  const second = config.second;
  for (const [name, used] of [['POLICY_FILE', config.policyFile], ['POLICY_PUBLIC_KEY_FILE', config.publicKeyFile], ...(second ? [['ANCHOR_SECOND_POLICY_FILE', second.policyFile] as const] : [])] as const) {
    const file = found.file[name];
    if (file === undefined || at(file) !== at(used)) throw new Stop(`${name} is ${file === undefined ? `not in ${found.path}` : `set in this terminal's environment, and is not what ${found.path} says`}. ${nothing}`);
  }
  const dir = stateDir(io.env);
  const publicKeyPath = at(config.publicKeyFile);
  const places = each.map((one): RulePlace => ({ network: one.network, rulePath: at(one.policyFile), publicKeyPath, ledgerPath: at(one.ledgerPath), dir }));

  let ruleKey = keystoreIn(dir)?.ruleKey;
  if (ruleKey === undefined) {
    // The signer's files may be in a folder of the person's choosing. The public key then says whose rules count.
    try {
      ruleKey = fingerprintOf(readPublicKey(publicKeyPath));
    } catch {
      throw new Stop(`there is no wallet in ${dir} and no public key at ${publicKeyPath}. ${nothing}. Set one up with: npx @withanchor/cli setup`);
    }
  }
  const obeyed = ruleKey;
  const rules = places.map((place) => ruleOf(place, obeyed, io.now?.() ?? new Date()));
  checkRuleKey(places[0]!, obeyed, 'The rule is left as it is');
  const words = settingsOptions(found, named) ?? [];
  const [first, ...more] = places.map((place, i): NamedRule => {
    const rule = rules[i]!;
    const policy = rule.is === 'in force' || rule.is === 'ended' ? rule.policy : undefined;
    const which = second === undefined ? [] : ['--network', place.network.name];
    return {
      place,
      settings: [...(found.profile === undefined ? ['--env', found.path] : ['--profile', found.profile]), ...which],
      options: [...words, ...which].map((word) => ` ${word}`).join(''),
      ruleKey: obeyed,
      rule,
      ...(policy === undefined ? {} : { counts: countsOf(place, policy.id) }),
      networks: [config.network.name, ...(second === undefined ? [] : [second.network.name])],
    };
  });
  return [first!, ...more];
}

/** What a command is run with: `--env` and `--profile`, its own options, and what is neither. Throws `Usage`. */
export function readOptions(args: string[], flags: readonly string[], values: readonly string[]): { given: Array<[string, string]>; rest: string[]; named: { env?: string; profile?: string } } {
  const given: Array<[string, string]> = [];
  const rest: string[] = [];
  const named: { env?: string; profile?: string } = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('--')) {
      rest.push(arg);
      continue;
    }
    const equals = arg.indexOf('=');
    const name = equals < 0 ? arg : arg.slice(0, equals);
    if (flags.includes(name)) {
      if (equals >= 0) throw new Usage(`${name} takes no value`);
      given.push([name, '']);
      continue;
    }
    if (name !== '--env' && name !== '--profile' && !values.includes(name)) throw new Usage(`unknown option ${plain(name, 30)}`);
    const value = equals < 0 ? args[++i] : arg.slice(equals + 1);
    if (value === undefined || value === '') throw new Usage(`${name} needs a value`);
    if (name === '--env') named.env = value;
    else if (name === '--profile') named.profile = value;
    else given.push([name, value]);
  }
  return { given, rest, named };
}

/** Run a command's body, and say what stopped it: exit code 2 for wrong input, 1 for what cannot go on. */
export async function ending(command: string, usage: string, err: (line: string) => void, body: () => Promise<number>): Promise<number> {
  try {
    return await body();
  } catch (error) {
    if (error instanceof Usage) {
      err(`${command}: ${error.message}`);
      err(usage);
      return 2;
    }
    if (error instanceof Stop) {
      err(`${command}: ${error.message}`);
      return 1;
    }
    if (error instanceof WhichNetwork) {
      err(`${command}: ${error.message}. Nothing was signed`);
      return error.code;
    }
    throw error;
  }
}
