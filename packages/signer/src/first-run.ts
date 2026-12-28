/**
 * The parts of a signer's first run: the keys, the first rule or the first
 * two, and the files, for `signer first-run` in commands.ts, which
 * `withanchor setup` starts.
 *
 * What a first run promises, and where each is held:
 *
 *   the rule signed is      one object is made, shown and signed. What is
 *   the rule shown          shown is read back out of that object, never
 *                           out of what the command was given
 *   nothing before typing   every key is made after the passphrase is in
 *                           hand, and nothing is written before each sealed
 *                           copy has been opened again
 *   one typing, once        the rule shown is signed, or the two shown, one
 *                           for each network: both whole, with their sum.
 *                           The key that signs rules is a value inside
 *                           `makeFirst` and in nothing it returns. After
 *                           it the process has no reference to that key or
 *                           to a passphrase. Node cannot wipe what it held,
 *                           so this is "no copy the program can reach", and
 *                           not "no trace"
 *   whole or not at all     a note is the first file written and the last
 *                           removed. With the note there, what lies beside
 *                           it is half a setup: it is never finished and
 *                           never deleted, only moved aside, when a person
 *                           types that they want to start again. All of it
 *                           is moved, or nothing is and it is said why
 *
 * It is for test networks, unless it is told `--real-funds`. Then it is for
 * Base alone, with one rule and a new rule key, and two things are typed that
 * no option gives: the rule's total before it is signed (total.ts), and after
 * the files are written the passphrase once more, from where the person saved
 * it (saved.ts). The kind is one value, `FirstRunTerms.realFunds`: it picks
 * the networks a rule may be for and what is sealed in the keystore, so that
 * neither can be for real funds without the other.
 */
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { getAddress } from 'viem';
import { decimalFromUnits, signPolicy, verifyPolicy, type Policy } from '@withanchor/core';
import { MPP_NETWORKS } from '@withanchor/mpp';
import { NETWORKS } from '@withanchor/x402';
import { Stop, Usage } from './errors.ts';
import { fingerprintOf } from './fingerprint.ts';
import { Journal } from './journal.ts';
import { createKeystore, openKeystore, openRuleKey, sealRuleKey, type OpenKeystore } from './keystore.ts';
import { LOG_FILE } from './log.ts';
import { PAUSE_FILE } from './pause.ts';
import { answered } from './prompt.ts';
import { MIN_PASSPHRASE_LENGTH, type Sealed } from './seal.ts';

export const KEYSTORE_FILE = 'wallet.keystore.json';
export const RULE_KEY_FILE = 'rule-key.sealed.json';
export const JOURNAL_FILE = 'signatures.journal.jsonl';
/** The note that a setup is under way. While it is there, the folder holds half a setup. */
export const SETUP_NOTE_FILE = 'setup-under-way.json';

/** What must be typed, exactly, to move half a setup aside. */
export const START_AGAIN = 'start again';

/** What a first run is told: the rule's terms, and where its two files go. None of it is secret. */
export interface FirstRunTerms {
  network: string;
  /** Whole numbers of the token's smallest unit, as text. */
  maxPerPayment: string;
  maxTotal: string;
  /** Without it no payment is ever asked about. */
  approveAbove?: string;
  lastsMs: number;
  anySeller: boolean;
  destinations: string[];
  /** The number the rule's id ends in. */
  number: number;
  rulePath: string;
  publicKeyPath: string;
  /** A passphrase for each key, in place of one for both. */
  twoPassphrases: boolean;
  /** For real funds, on Base. Left out or false: for a test network. */
  realFunds?: boolean;
  /**
   * A second network, with a rule of its own. The amounts, the time and who
   * may be paid are those above, for each of the two: given once, so that
   * nothing can differ that a person was not shown.
   */
  second?: { network: string; rulePath: string; number: number };
}

/** Every file a first run writes, by a whole path. */
export interface FirstRunPaths {
  dir: string;
  note: string;
  ruleKey: string;
  keystore: string;
  count: string;
  rule: string;
  /** The rule for the second network, where there is one. */
  secondRule?: string;
  publicKey: string;
}

/**
 * One name for each place on the disk: links to its folder followed, and
 * short names and the case of letters put right where the system takes them
 * for the same. A folder that is not there yet is named from the nearest one
 * that is.
 */
function placeOf(path: string): string {
  const rest = [basename(path)];
  for (let folder = dirname(path); ; folder = dirname(folder)) {
    try {
      const place = join(realpathSync.native(folder), ...rest);
      return process.platform === 'linux' ? place : place.toLowerCase();
    } catch {
      if (dirname(folder) === folder) return path;
      rest.unshift(basename(folder));
    }
  }
}

export function firstRunPaths(dir: string, terms: Pick<FirstRunTerms, 'rulePath' | 'publicKeyPath' | 'second'>): FirstRunPaths {
  const folder = resolve(dir);
  const paths: FirstRunPaths = {
    dir: folder,
    note: join(folder, SETUP_NOTE_FILE),
    ruleKey: join(folder, RULE_KEY_FILE),
    keystore: join(folder, KEYSTORE_FILE),
    count: join(folder, JOURNAL_FILE),
    rule: resolve(terms.rulePath),
    ...(terms.second === undefined ? {} : { secondRule: resolve(terms.second.rulePath) }),
    publicKey: resolve(terms.publicKeyPath),
  };
  if (paths.secondRule === undefined) {
    if (new Set(Object.values(paths)).size < 7) throw new Usage('--rule and --public-key must name two files of their own');
    return paths;
  }
  // By the place on the disk, and with the files the signer writes later: a clash found while writing would leave half a setup.
  const taken = [...Object.values(paths) as string[], ...[LOG_FILE, `${LOG_FILE}.1`, PAUSE_FILE].map((name) => join(folder, name))].map(placeOf);
  const under = [paths.rule, paths.secondRule, paths.publicKey].map((path) => `${placeOf(path)}${sep}`);
  if (new Set(taken).size < taken.length || taken.some((place) => under.some((file) => place.startsWith(file)))) throw new Usage('--rule, --second-rule and --public-key must name three files of their own');
  return paths;
}

// ---------------------------------------------------------------------------
// The rule
// ---------------------------------------------------------------------------

/** What is needed of a network to say a rule for it. */
interface RuleNetwork {
  name: string;
  token: { label: string; decimals: number };
  realFunds?: boolean;
}

const testNetworks = (): RuleNetwork[] => [...Object.values(NETWORKS), ...Object.values(MPP_NETWORKS)].filter((network) => !network.realFunds);

/** The networks with real funds that a first run makes a rule for: the one where a real payment through the signer is on record. */
const realNetworks = (): RuleNetwork[] => [NETWORKS['base-mainnet']!];

const networksFor = ({ realFunds }: Pick<FirstRunTerms, 'realFunds'>): RuleNetwork[] => (realFunds === true ? realNetworks() : testNetworks());

function networkIn(networks: readonly RuleNetwork[], name: string, option = '--network'): RuleNetwork {
  const network = networks.find((one) => one.name === name);
  if (!network && networks.every((one) => one.realFunds)) throw new Usage(`${option} must be ${networks.map((one) => one.name).join(' or ')} with --real-funds`);
  if (!network) throw new Usage(`${option} must be a test network: ${networks.map((one) => one.name).join(' or ')}`);
  return network;
}

/**
 * The id of the rule with this number on this network. A signer counts by id
 * for good, so every new rule has the next number and never a new version of
 * an old id, which would keep the old count.
 */
export const setupRuleId = (network: string, number: number): string => `pol_${network}-${number}`;

/** The next free id on this network, after the ids already used. */
export function nextSetupRuleId(network: string, used: Iterable<string>): string {
  let highest = 0;
  for (const id of used) {
    const match = id.startsWith(`pol_${network}-`) ? /^[1-9]\d{0,8}$/.exec(id.slice(`pol_${network}-`.length)) : null;
    if (match) highest = Math.max(highest, Number(match[0]));
  }
  return setupRuleId(network, highest + 1);
}

const MINUTE = 60_000;

/**
 * The first rule, dated from now. Made once, then shown and signed as it is.
 * Its end is a whole minute, so that the time shown is the time signed.
 */
export function firstRule(terms: FirstRunTerms, now: Date): Policy {
  const network = networkIn(networksFor(terms), terms.network);
  const perPayment = BigInt(terms.maxPerPayment);
  if (perPayment <= 0n) throw new Usage('--max-per-payment must be above zero');
  if (perPayment > BigInt(terms.maxTotal)) throw new Usage('--max-per-payment is above --max-total');
  if (terms.approveAbove !== undefined && BigInt(terms.approveAbove) >= perPayment) throw new Usage('--approve-above must be below --max-per-payment, or no payment would ever need an approval');
  if (!terms.anySeller && terms.destinations.length === 0) throw new Usage('missing --destination or --any-seller: who may be paid is never assumed');
  const allowedDestinations = terms.destinations.map((address) => {
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Usage('--destination must be an address: 0x and 40 hexadecimal digits');
    // As the signer and the server write it, or the rule would name nobody.
    return getAddress(address.toLowerCase());
  });
  const expiresAt = new Date(Math.floor((now.getTime() + terms.lastsMs) / MINUTE) * MINUTE);
  if (Number.isNaN(expiresAt.getTime()) || expiresAt.getUTCFullYear() > 9999) throw new Usage('--expires-in is too long');
  if (expiresAt.getTime() - now.getTime() < 4 * MINUTE) throw new Usage('--expires-in must be 5 minutes or more');
  return {
    id: setupRuleId(network.name, terms.number),
    version: 1,
    agentId: 'agent',
    asset: network.token.label,
    maxPerPayment: perPayment.toString(),
    maxTotal: BigInt(terms.maxTotal).toString(),
    ...(terms.approveAbove === undefined ? {} : { approveAbove: BigInt(terms.approveAbove).toString() }),
    ...(terms.anySeller ? { anySeller: true } : {}),
    allowedDestinations,
    notBefore: now.toISOString(),
    expiresAt: expiresAt.toISOString(),
  };
}

/** A rule and the network it is for. */
export interface RuleOn {
  network: RuleNetwork;
  policy: Policy;
}

/**
 * The first rule, and the second where there is a second network, both dated
 * from the same moment. Made once, then shown and signed as they are.
 */
export function firstRules(terms: FirstRunTerms, now: Date, networks: readonly RuleNetwork[] = networksFor(terms)): RuleOn[] {
  const first: RuleOn = { network: networkIn(networks, terms.network), policy: firstRule(terms, now) };
  const { second } = terms;
  if (second === undefined) return [first];
  if (terms.realFunds) throw new Usage('--real-funds is for one network, and --second-network names another');
  const network = networkIn(networks, second.network, '--second-network');
  if (network.name === first.network.name) throw new Usage('--second-network is the same network as --network');
  if (network.token.decimals !== first.network.token.decimals) {
    const [one, other] = [first.network, network].map(({ name, token }) => `${token.label} on ${titleOf(name)}`);
    throw new Usage(`the amounts are given once, in the token's smallest unit, and ${one} and ${other} do not have the same smallest unit`);
  }
  return [first, { network, policy: firstRule({ ...terms, network: second.network, number: second.number }, now) }];
}

const titleOf = (network: string): string => network.split('-').map((word) => word[0]!.toUpperCase() + word.slice(1)).join(' ');

/** An amount with two decimal places or more: 0.5 is said as 0.50. */
function dollars(units: string | bigint, decimals: number): string {
  const [whole, fraction = ''] = decimalFromUnits(units.toString(), decimals).split('.');
  return `${whole}.${fraction.padEnd(2, '0')}`;
}

/** What rules on several networks allow together, before anything is spent. `rule` and `allow` say it too, in these words. */
export function togetherLine(rules: readonly RuleOn[]): string {
  return `Two wallets, two rules. Together they allow up to ${inAll(rules.map(({ network, policy }) => ({ network, units: BigInt(policy.maxTotal) })))}.`;
}

/** Amounts on several networks as one sum, a dollar of one token counted as a dollar of the other, and what it is made of. */
export function inAll(parts: ReadonlyArray<{ network: RuleNetwork; units: bigint }>): string {
  const each = parts.map(({ network, units }) => `${dollars(units, network.token.decimals)} ${network.token.label} on ${titleOf(network.name)}`);
  return `${sumOf(parts)}: ${each.join(' and ')}`;
}

/** That sum alone. */
function sumOf(parts: ReadonlyArray<{ network: RuleNetwork; units: bigint }>): string {
  const finest = Math.max(...parts.map(({ network }) => network.token.decimals));
  return dollars(parts.reduce((all, { network, units }) => all + units * 10n ** BigInt(finest - network.token.decimals), 0n), finest);
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** A time as this computer's clock shows it, to the minute, with how far that clock is from UTC. */
function clock(at: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  const ahead = -at.getTimezoneOffset();
  const away = Math.abs(ahead);
  const zone = ahead === 0 ? 'UTC' : `UTC${ahead > 0 ? '+' : '-'}${Math.floor(away / 60)}${away % 60 === 0 ? '' : `:${two(away % 60)}`}`;
  return `${at.getDate()} ${MONTHS[at.getMonth()]} ${at.getFullYear()}, ${two(at.getHours())}:${two(at.getMinutes())} ${zone}`;
}

function span(policy: Policy): string {
  const minutes = Math.ceil((Date.parse(policy.expiresAt) - Date.parse(policy.notBefore)) / MINUTE);
  const [n, unit] = minutes % 1440 === 0 ? [minutes / 1440, 'day'] : minutes % 60 === 0 ? [minutes / 60, 'hour'] : [minutes, 'minute'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}

const kindOf = (network: RuleNetwork): string => (network.realFunds ? 'REAL FUNDS' : 'test money');

/** Said before a rule for real funds is chosen, and before it is signed. */
export const CAN_BE_LOST = 'All that your rules allow can be lost, up to all that the wallet holds.';

/** Everything a first rule says, in a person's words, read out of the rule itself. */
export function ruleLines(policy: Policy, networkName: string): string[] {
  const network = networkIn([...testNetworks(), ...realNetworks()], networkName);
  const money = (units: string) => `${dollars(units, network.token.decimals)} ${policy.asset}`;
  const listed = policy.allowedDestinations;
  return [
    `The rule your agent will pay under. ${titleOf(network.name)}, ${kindOf(network)}.`,
    '',
    `  one payment      up to ${money(policy.maxPerPayment)}`,
    `  in all           up to ${money(policy.maxTotal)}`,
    `  until            ${clock(new Date(policy.expiresAt))}   (${span(policy)})`,
    `  your approval    ${policy.approveAbove === undefined ? 'never asked' : `asked for each payment above ${money(policy.approveAbove)}`}`,
    ...(policy.anySeller
      ? ['  who may be paid  any seller', ...listed.map((address, i) => `  ${i === 0 ? 'and on its list ' : '                '} ${address}`)]
      : listed.map((address, i) => `  ${i === 0 ? 'who may be paid ' : '                '} ${address}`)),
    `  its name         ${policy.id}, version ${policy.version}, for "${policy.agentId}"`,
    '',
    ...(policy.anySeller
      ? ['Any seller means any address a paid URL names. The total, ' + `${money(policy.maxTotal)},`, 'is the most an agent can be talked into paying under this rule.', '']
      : []),
  ];
}

/** How many addresses a window shows above the passphrase. More are read first, a page at a time. */
const ADDRESSES_IN_SIGHT = 4;
const ADDRESSES_ON_A_PAGE = 12;

/** Rows for a window of the signer's own: a name in front of the first, and nothing in front of the rest. */
const rows = (name: string, lines: string[]): string[] => lines.map((line, i) => `  ${(i === 0 ? name : '').padEnd(16)} ${line}`);

/**
 * The same rules in few lines, for a window of the signer's own. It opens
 * with some 30 rows, or 25, and the question under the rules has to be in
 * sight. The command that opened it has shown them whole (`ruleLines`). Read
 * out of the rules too, and nothing they allow is left out. What two rules
 * have in common, which is all but the network and its token, is said once.
 */
export function windowLines(rules: readonly RuleOn[]): string[] {
  const [{ policy }] = rules as [RuleOn];
  const shared = ({ expiresAt, notBefore, approveAbove, anySeller, allowedDestinations }: Policy) => JSON.stringify([expiresAt, notBefore, approveAbove, anySeller, allowedDestinations]);
  if (rules.some((rule) => shared(rule.policy) !== shared(policy))) throw new Error('two rules made from one set of terms differ in them');
  const amount = ({ network, policy: { asset } }: RuleOn, units: string) => `${dollars(units, network.token.decimals)} ${asset}`;
  const listed = policy.allowedDestinations;
  const addresses = listed.length > ADDRESSES_IN_SIGHT ? [`${policy.anySeller ? 'and ' : ''}the ${listed.length} addresses you have just seen`] : listed;
  return [
    rules.length > 1 ? 'You are about to sign two rules:' : 'You are about to sign one rule:',
    ...rules.flatMap((rule) =>
      rows(titleOf(rule.network.name), [`${kindOf(rule.network)}. ${rule.policy.id}, version ${rule.policy.version}, for "${rule.policy.agentId}"`, `up to ${amount(rule, rule.policy.maxPerPayment)} a payment, ${amount(rule, rule.policy.maxTotal)} in all`]),
    ),
    ...(rules.length > 1 ? rows('together', [`up to ${sumOf(rules.map((rule) => ({ network: rule.network, units: BigInt(rule.policy.maxTotal) })))}`]) : []),
    ...rows('until', [`${clock(new Date(policy.expiresAt))} (${span(policy)})`]),
    ...rows('your approval', [policy.approveAbove === undefined ? 'never asked' : `asked for each payment above ${rules.map((rule) => amount(rule, policy.approveAbove!)).join(' or ')}`]),
    ...rows('who may be paid', [...(policy.anySeller ? ['any seller: whatever address a paid URL names'] : []), ...addresses]),
  ];
}

/** The addresses a rule lists, in pages that a window shows whole, where they are too many to stand above the passphrase. */
export function addressPages({ allowedDestinations }: Policy): string[][] {
  if (allowedDestinations.length <= ADDRESSES_IN_SIGHT) return [];
  const pages: string[][] = [];
  for (let at = 0; at < allowedDestinations.length; at += ADDRESSES_ON_A_PAGE) {
    const page = allowedDestinations.slice(at, at + ADDRESSES_ON_A_PAGE);
    pages.push([`Who may be paid, ${at + 1} to ${at + page.length} of ${allowedDestinations.length}:`, ...page.map((address) => `  ${address}`)]);
  }
  return pages;
}

// ---------------------------------------------------------------------------
// The keys
// ---------------------------------------------------------------------------

type Ask = (question: string) => Promise<string>;

/** How a person is told why they are asked again. */
type Say = (why: string) => void;

/**
 * Ask for a new passphrase, twice, until it is long enough and typed the
 * same both times. Ctrl-C is the way out. What is said tells the rule, and
 * never what was typed or how long it was.
 */
export async function newPassphrase(ask: Ask, say: Say, what: string): Promise<string> {
  const named = what === '' ? '' : `${what} `;
  for (;;) {
    const first = await answered(ask, say, `New ${named}passphrase (at least ${MIN_PASSPHRASE_LENGTH} characters, nothing is shown): `);
    if ([...first.normalize('NFKC')].length < MIN_PASSPHRASE_LENGTH) {
      say(`That is too short: a passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters. Try again.`);
      continue;
    }
    if ((await answered(ask, say, `The ${named}passphrase again: `)) === first) return first;
    say('The two passphrases are not the same. Type both again.');
  }
}

/** What a first run made, in memory: the files' texts, and the wallet, opened from its own sealed copy. No key that signs a rule. */
export interface FirstMade {
  /** Left out when the sealed rule key was there already. */
  ruleKey?: string;
  keystore: string;
  /** The signed rules, in the order they were shown. */
  rules: string[];
  publicKey: string;
  open: OpenKeystore;
}

const fileText = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/**
 * Ask for the passphrase, make both keys, seal each, open each sealed copy
 * again, and sign the rules that were shown, and no others, with the rule key
 * that came out of its copy. Nothing is written.
 *
 * The passphrases and the rule key live in this call and end with it.
 * `sealedRuleKey`: one that is there already and is kept. Its passphrase is
 * asked for once, because opening it proves it. `say`: why a question comes again.
 */
export async function makeFirst(ask: Ask, say: Say, policies: readonly Policy[], options: { sealedRuleKey?: Sealed; ruleKeyPath: string; twoPassphrases: boolean; realFunds: boolean }): Promise<FirstMade> {
  const kept = options.sealedRuleKey;
  const rulePassphrase = kept
    ? await answered(ask, say, `Passphrase of the rule key that is there, ${options.ruleKeyPath} (nothing is shown): `)
    : await newPassphrase(ask, say, options.twoPassphrases ? 'rule' : '');
  // Before anything else is typed: a wrong one is said now.
  let ruleKey: KeyObject = kept ? openRuleKey(kept, rulePassphrase) : generateKeyPairSync('ed25519').privateKey;
  // In a window this clears the four rows that are done with, too.
  if (options.twoPassphrases) say('The rule passphrase is taken. Now one for the wallet.');
  let walletPassphrase = options.twoPassphrases ? await newPassphrase(ask, say, 'wallet') : rulePassphrase;
  while (options.twoPassphrases && walletPassphrase.normalize('NFKC') === rulePassphrase.normalize('NFKC')) {
    say('That is the rule passphrase, and the wallet has one of its own here. Try again.');
    walletPassphrase = await newPassphrase(ask, say, 'wallet');
  }

  let ruleKeyText: string | undefined;
  if (!kept) {
    ruleKeyText = fileText(sealRuleKey(ruleKey, rulePassphrase));
    ruleKey = openRuleKey(JSON.parse(ruleKeyText), rulePassphrase);
  }
  const made = createKeystore({ rulePublicKey: ruleKey, realFunds: options.realFunds }, walletPassphrase);
  const keystoreText = fileText(made.sealed);
  const open = openKeystore(JSON.parse(keystoreText), walletPassphrase);
  const publicKey = createPublicKey(ruleKey);
  const signed = policies.map((policy) => signPolicy(policy, ruleKey));
  // The copies must hold what was made, and the wallet's copy must obey the rules: else the files would be a setup that cannot pay.
  if (open.address !== made.address || open.realFunds !== options.realFunds || open.fingerprint !== fingerprintOf(publicKey)) throw new Stop('a sealed copy does not hold what was sealed. Nothing was made');
  for (const rule of signed) {
    const usable = verifyPolicy(rule, open.pinned, new Date(), 0);
    if (!usable.allowed) throw new Stop(`the rule shown cannot be used any more: ${usable.reason}. Nothing was made`);
  }
  return { ruleKey: ruleKeyText, keystore: keystoreText, rules: signed.map(fileText), publicKey: publicKey.export({ type: 'spki', format: 'pem' }) as string, open };
}

// ---------------------------------------------------------------------------
// The files
// ---------------------------------------------------------------------------

const NOTE_KIND = 'setup-under-way/v1';
/** The note of a setup with two rules. A version from before there were two cannot read it, and then moves nothing. */
const NOTE_KIND_TWO = 'setup-under-way/v2';
const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/** What the note says: when, and what the files it is about to write hold, so that no other file is ever taken for one of them. It names no path. */
interface Note {
  started: string;
  files: { ruleKey?: string; keystore: string; rule: string; secondRule?: string; publicKey: string };
  /**
   * With two rules only: a hash of where each of these goes. The next run may
   * be for one network, or have its files elsewhere. By these it can tell
   * that it does not look everywhere, and it learns no path from them.
   */
  places?: { rule: string; secondRule: string; publicKey: string };
}

const placeHash = (path: string): string => sha256(placeOf(path));

/** Flush a folder, so that a name in it outlives a loss of power. Windows has no such call, and does it by itself. */
function flushFolder(dir: string): void {
  if (process.platform === 'win32') return;
  const fd = openSync(dir, 'r');
  try {
    fsyncSync(fd);
  } catch {
    /* some file systems have no such thing */
  } finally {
    closeSync(fd);
  }
}

/** Called after each write. A test stops there. */
export type Wrote = (what: string) => void;

/** Give a file that is whole under one name its own name, never over a file that is there. */
function giveName(from: string, path: string, wrote: Wrote): void {
  try {
    linkSync(from, path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') throw new Stop(`${path} is already there and is not replaced`);
    // A file system with no second names for a file. The lock keeps every other signer out between these two.
    if (existsSync(path)) throw new Stop(`${path} is already there and is not replaced`);
    renameSync(from, path);
  }
  flushFolder(dirname(path));
  wrote(`${basename(path)} named`);
  try {
    unlinkSync(from);
  } catch {
    /* renamed above, or it stays: a second name for the same file */
  }
  wrote(basename(path));
}

/** Write a file whole under a name of its own, flush it, then give it its name. */
function place(path: string, text: string, id: string, wrote: Wrote): void {
  const unfinished = `${path}.${id}.unfinished`;
  const fd = openSync(unfinished, 'wx', 0o600);
  try {
    const bytes = Buffer.from(text, 'utf8');
    let done = 0;
    while (done < bytes.length) done += writeSync(fd, bytes, done, bytes.length - done);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  wrote(`${basename(path)} unfinished`);
  giveName(unfinished, path, wrote);
}

/** Where this run's rules go: one, or one for each network. */
export const rulePaths = (paths: FirstRunPaths): string[] => [paths.rule, ...(paths.secondRule === undefined ? [] : [paths.secondRule])];

/** What is in the way of a first run, for its own message. Undefined: nothing is. A sealed rule key with no keystore is not in the way. */
export function inTheWay(paths: FirstRunPaths): string | undefined {
  if (existsSync(paths.keystore)) return `${paths.keystore} is already there. A keystore is never replaced, and is left as it is. Start its signer with: npx @withanchor/cli signer`;
  if (existsSync(paths.count)) return `${paths.count} is already there without its keystore. It is another keystore's count; move it away yourself`;
  for (const path of [...rulePaths(paths), paths.publicKey]) if (existsSync(path)) return `${path} is already there. A first run never replaces a rule or its public key; move it away yourself`;
  return undefined;
}

/**
 * Write everything that was made. In this order: the note, the sealed rule
 * key, the keystore, the empty count, the signed rule, the second one if
 * there is one, their public key; then the note is removed. Whatever stops
 * this leaves the note.
 */
export function writeFirst(paths: FirstRunPaths, made: FirstMade, wrote: Wrote = () => {}): void {
  const id = randomBytes(8).toString('hex');
  const { secondRule } = paths;
  const [rule, second] = made.rules;
  if (rule === undefined || made.rules.length !== rulePaths(paths).length) throw new Error('a file for each rule, and a rule for each file');
  let begun = false;
  try {
    for (const dir of new Set([paths.dir, ...rulePaths(paths).map(dirname), dirname(paths.publicKey)])) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const note: Note & { setup: string; process: number } = {
      setup: second === undefined ? NOTE_KIND : NOTE_KIND_TWO,
      started: new Date().toISOString(),
      process: process.pid,
      files: { ...(made.ruleKey === undefined ? {} : { ruleKey: sha256(made.ruleKey) }), keystore: sha256(made.keystore), rule: sha256(rule), ...(second === undefined ? {} : { secondRule: sha256(second) }), publicKey: sha256(made.publicKey) },
      ...(secondRule === undefined ? {} : { places: { rule: placeHash(paths.rule), secondRule: placeHash(secondRule), publicKey: placeHash(paths.publicKey) } }),
    };
    place(paths.note, fileText(note), id, (what) => {
      begun ||= what.endsWith(' named');
      wrote(what);
    });
    if (made.ruleKey !== undefined) place(paths.ruleKey, made.ruleKey, id, wrote);
    place(paths.keystore, made.keystore, id, wrote);
    const count = `${paths.count}.${id}.unfinished`;
    Journal.create(count, { key: made.open.journalKey, keystoreId: made.open.id }).close();
    wrote(`${JOURNAL_FILE} unfinished`);
    giveName(count, paths.count, wrote);
    place(paths.rule, rule, id, wrote);
    if (secondRule !== undefined && second !== undefined) place(secondRule, second, id, wrote);
    place(paths.publicKey, made.publicKey, id, wrote);
    unlinkSync(paths.note);
    flushFolder(paths.dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!(error instanceof Stop) && code === undefined) throw error;
    const why = error instanceof Stop ? error.message : `a file could not be written (${code})`;
    throw new Stop(begun ? `${why}. The setup stopped part-way, and nothing was signed for. Put that right and run it again: it will offer to start again` : `${why}. Nothing was made`);
  }
  wrote('note removed');
}

/**
 * Whether the keystore in this folder has been at work: its signer has kept
 * a log, or has counted a signature. A first run writes to the log as soon
 * as it is whole. So a note beside such a keystore is not the note of a
 * setup that stopped, whoever put it there.
 */
function hasWorked(dir: string): boolean {
  if (existsSync(join(dir, LOG_FILE))) return true;
  try {
    // The first line names the keystore. Each one after it is a signature.
    return readFileSync(join(dir, JOURNAL_FILE), 'utf8').split('\n').filter((line) => line !== '').length > 1;
  } catch (error) {
    // A count that is there and cannot be read may be anything.
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/** Whether this folder holds a setup that stopped part-way. What is in it is then not to be used. */
export const halfMadeSetup = (dir: string): boolean => existsSync(join(dir, SETUP_NOTE_FILE)) && !hasWorked(dir);

function readNote(path: string): Note {
  try {
    const { setup, started, files, places } = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    const { ruleKey, keystore, rule, secondRule, publicKey } = files as Record<string, unknown>;
    const isHash = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
    if ((setup !== NOTE_KIND && setup !== NOTE_KIND_TWO) || typeof started !== 'string' || Number.isNaN(Date.parse(started)) || !(ruleKey === undefined || isHash(ruleKey)) || !isHash(keystore) || !isHash(rule) || !isHash(publicKey)) throw new Error();
    const one: Note = { started: new Date(started).toISOString(), files: { ...(ruleKey === undefined ? {} : { ruleKey }), keystore, rule, publicKey } };
    if (setup === NOTE_KIND) return one;
    const at = places as Record<string, unknown>;
    if (!isHash(secondRule) || !isHash(at.rule) || !isHash(at.secondRule) || !isHash(at.publicKey) || new Set([at.rule, at.secondRule, at.publicKey]).size < 3) throw new Error();
    return { ...one, files: { ...one.files, secondRule }, places: { rule: at.rule, secondRule: at.secondRule, publicKey: at.publicKey } };
  } catch {
    throw new Stop(`${path} says that a setup is under way and cannot be read. Nothing was moved. If no setup of yours stopped part-way, remove that file yourself; if one did, move what is in the folder away yourself`);
  }
}

/** Whether the setup that stopped here was for two networks. False too for a note that cannot be read: a first run says that itself. */
export function halfMadeForTwo(dir: string): boolean {
  if (!halfMadeSetup(dir)) return false;
  try {
    return readNote(join(dir, SETUP_NOTE_FILE)).places !== undefined;
  } catch {
    return false;
  }
}

/** What a setup that stopped left behind. */
export interface Leftovers {
  started: string;
  /** Whole paths, in the order they are moved: the note is the last. */
  files: string[];
  /** What the note of one rule lists and a run for two does not see where it looks: `its rule`, `its public key`. */
  unseen: string[];
}

/**
 * The files the setup that stopped here wrote, and no others. Each is known
 * by what it holds: a file that is not what the note says it wrote is
 * somebody's own, and then nothing is moved at all. The note is a file that
 * anybody could have written, so no path is ever taken from it.
 *
 * This run looks only where its own files go. A note of two rules says by
 * hashes where that setup's went, in either order: if this run would not
 * look at one of them, nothing is moved, for it would be left behind with no
 * note beside it. Whether anything was written there yet cannot be told, so
 * that is not asked.
 */
export function leftovers(paths: FirstRunPaths): Leftovers {
  const note = readNote(paths.note);
  const rules = rulePaths(paths);
  /** What each rule's file must hold, by where it is. */
  const ruleAt = new Map(note.places && note.files.secondRule !== undefined ? [[note.places.rule, note.files.rule], [note.places.secondRule, note.files.secondRule]] : []);
  if (note.places && (placeHash(paths.publicKey) !== note.places.publicKey || rules.length < 2 || !rules.every((path) => ruleAt.has(placeHash(path))))) {
    throw new Stop(
      'The setup that stopped was for two networks, and this run does not name every place it wrote to, or was about to. Nothing was moved: something of it would be left behind. '
      + `Run it again for both networks, with its files where they were, and type "${START_AGAIN}"; you can leave when the passphrase is asked for, and then run this one. `
      + `If you no longer know where they were, move away yourself what it left, and remove ${paths.note} last`,
    );
  }
  const files: string[] = [];
  const unfinished = (path: string) => {
    if (!existsSync(dirname(path))) return;
    const start = `${basename(path)}.`;
    for (const name of readdirSync(dirname(path))) if (name.startsWith(start) && /^[0-9a-f]{16}\.unfinished$/.test(name.slice(start.length))) files.push(join(dirname(path), name));
  };
  const written = (path: string, hash: string | undefined) => {
    unfinished(path);
    // No hash: the rule key was there before that setup, and stays.
    if (hash === undefined || !existsSync(path)) return;
    if (sha256(readFileSync(path)) !== hash) throw new Stop(`${path} is not what the setup that stopped wrote, so nothing was moved. Move it away yourself if it is not wanted, or remove ${paths.note} if no setup of yours stopped`);
    files.push(path);
  };
  written(paths.ruleKey, note.files.ruleKey);
  written(paths.keystore, note.files.keystore);
  unfinished(paths.count);
  if (existsSync(paths.count)) files.push(paths.count);
  const beforeRules = files.length;
  for (const path of rules) written(path, note.places ? ruleAt.get(placeHash(path)) : note.files.rule);
  const beforeKey = files.length;
  written(paths.publicKey, note.files.publicKey);
  // The note of one rule says nothing of places. A run for two may look elsewhere, and then the person is told.
  const unseen = note.places || rules.length < 2 ? [] : [...(beforeKey === beforeRules ? ['its rule'] : []), ...(files.length === beforeKey ? ['its public key'] : [])];
  unfinished(paths.note);
  files.push(paths.note);
  return { started: note.started, files, unseen };
}

/**
 * Move these files, as they are, into a new dated folder beside each. The
 * note goes last, so a stop in the middle leaves the rest marked. Returns
 * the folders.
 */
export function moveAside(files: string[], now: Date, wrote: Wrote = () => {}): string[] {
  const folders = new Map<string, string>();
  const day = `setup-set-aside-${now.toISOString().slice(0, 19).replaceAll(':', '-')}Z`;
  for (const path of files) {
    const beside = dirname(path);
    let folder = folders.get(beside);
    for (let n = 1; folder === undefined; n++) {
      const name = join(beside, n === 1 ? day : `${day}-${n}`);
      try {
        mkdirSync(name, { mode: 0o700 });
        folder = name;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') throw new Stop(`cannot make a folder in ${beside} to move files into (${code ?? 'error'})`);
      }
    }
    folders.set(beside, folder);
    try {
      renameSync(path, join(folder, basename(path)));
    } catch (error) {
      throw new Stop(`${path} could not be moved (${(error as NodeJS.ErrnoException).code ?? 'error'}). Nothing was deleted; run this again`);
    }
    wrote(`${basename(path)} moved`);
  }
  for (const beside of folders.keys()) flushFolder(beside);
  return [...folders.values()];
}
