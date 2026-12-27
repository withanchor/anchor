/**
 * The parts of a signer's first run: the keys, the first rule, and the
 * files, for `signer first-run` in commands.ts, which `withanchor setup`
 * starts.
 *
 * What a first run promises, and where each is held:
 *
 *   the rule signed is      one object is made, shown and signed. What is
 *   the rule shown          shown is read back out of that object, never
 *                           out of what the command was given
 *   nothing before typing   every key is made after the passphrase is in
 *                           hand, and nothing is written before each sealed
 *                           copy has been opened again
 *   one rule, once          the key that signs rules is a value inside
 *                           `makeFirst` and in nothing it returns. After
 *                           it the process has no reference to that key or
 *                           to a passphrase. Node cannot wipe what it held,
 *                           so this is "no copy the program can reach", and
 *                           not "no trace"
 *   whole or not at all     a note is the first file written and the last
 *                           removed. With the note there, what lies beside
 *                           it is half a setup: it is never finished and
 *                           never deleted, only moved aside, when a person
 *                           types that they want to start again
 *
 * It is for test networks. No option, name or file here leads to a keystore
 * for real funds or to a rule for one.
 */
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { getAddress } from 'viem';
import { decimalFromUnits, signPolicy, verifyPolicy, type Policy } from '@withanchor/core';
import { MPP_NETWORKS } from '@withanchor/mpp';
import { NETWORKS } from '@withanchor/x402';
import { Stop, Usage } from './errors.ts';
import { fingerprintOf } from './fingerprint.ts';
import { Journal } from './journal.ts';
import { createKeystore, openKeystore, openRuleKey, sealRuleKey, type OpenKeystore } from './keystore.ts';
import { LOG_FILE } from './log.ts';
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
}

/** Every file a first run writes, by a whole path. */
export interface FirstRunPaths {
  dir: string;
  note: string;
  ruleKey: string;
  keystore: string;
  count: string;
  rule: string;
  publicKey: string;
}

export function firstRunPaths(dir: string, terms: Pick<FirstRunTerms, 'rulePath' | 'publicKeyPath'>): FirstRunPaths {
  const folder = resolve(dir);
  const paths = {
    dir: folder,
    note: join(folder, SETUP_NOTE_FILE),
    ruleKey: join(folder, RULE_KEY_FILE),
    keystore: join(folder, KEYSTORE_FILE),
    count: join(folder, JOURNAL_FILE),
    rule: resolve(terms.rulePath),
    publicKey: resolve(terms.publicKeyPath),
  };
  if (new Set(Object.values(paths)).size < 7) throw new Usage('--rule and --public-key must name two files of their own');
  return paths;
}

// ---------------------------------------------------------------------------
// The rule
// ---------------------------------------------------------------------------

interface TestNetwork {
  name: string;
  token: { label: string; decimals: number };
}

const testNetworks = (): TestNetwork[] => [...Object.values(NETWORKS), ...Object.values(MPP_NETWORKS)].filter((network) => !network.realFunds);

function testNetwork(name: string): TestNetwork {
  const network = testNetworks().find((one) => one.name === name);
  if (!network) throw new Usage(`--network must be a test network: ${testNetworks().map((one) => one.name).join(' or ')}`);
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
  const network = testNetwork(terms.network);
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

/** Everything a first rule says, in a person's words, read out of the rule itself. */
export function ruleLines(policy: Policy, networkName: string): string[] {
  const network = testNetwork(networkName);
  const money = (units: string) => {
    const amount = decimalFromUnits(units, network.token.decimals);
    const [whole, fraction = ''] = amount.split('.');
    return `${whole}.${fraction.padEnd(2, '0')} ${policy.asset}`;
  };
  const listed = policy.allowedDestinations;
  const title = network.name.split('-').map((word) => word[0]!.toUpperCase() + word.slice(1)).join(' ');
  return [
    `The rule your agent will pay under. ${title}, test money.`,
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

// ---------------------------------------------------------------------------
// The keys
// ---------------------------------------------------------------------------

type Ask = (question: string) => Promise<string>;

/** Ask for a new passphrase, twice. */
export async function newPassphrase(ask: Ask, what: string): Promise<string> {
  const first = await ask(`New ${what === '' ? '' : `${what} `}passphrase (at least ${MIN_PASSPHRASE_LENGTH} characters, nothing is shown): `);
  if ([...first.normalize('NFKC')].length < MIN_PASSPHRASE_LENGTH) throw new Stop(`a passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters. Nothing was made`);
  const second = await ask(`The ${what === '' ? '' : `${what} `}passphrase again: `);
  if (first !== second) throw new Stop('the two passphrases are not the same. Nothing was made');
  return first;
}

/** What a first run made, in memory: the files' texts, and the wallet, opened from its own sealed copy. No key that signs a rule. */
export interface FirstMade {
  /** Left out when the sealed rule key was there already. */
  ruleKey?: string;
  keystore: string;
  rule: string;
  publicKey: string;
  open: OpenKeystore;
}

const fileText = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/**
 * Ask for the passphrase, make both keys, seal each, open each sealed copy
 * again, and sign this one rule with the rule key that came out of its copy.
 * Nothing is written.
 *
 * The passphrases and the rule key live in this call and end with it.
 * `sealedRuleKey`: one that is there already and is kept. Its passphrase is
 * asked for once, because opening it proves it.
 */
export async function makeFirst(ask: Ask, policy: Policy, options: { sealedRuleKey?: Sealed; ruleKeyPath: string; twoPassphrases: boolean }): Promise<FirstMade> {
  const kept = options.sealedRuleKey;
  const rulePassphrase = kept
    ? await ask(`Passphrase of the rule key that is there, ${options.ruleKeyPath} (nothing is shown): `)
    : await newPassphrase(ask, options.twoPassphrases ? 'rule' : '');
  // Before anything else is typed: a wrong one is said now.
  let ruleKey: KeyObject = kept ? openRuleKey(kept, rulePassphrase) : generateKeyPairSync('ed25519').privateKey;
  const walletPassphrase = options.twoPassphrases ? await newPassphrase(ask, 'wallet') : rulePassphrase;
  if (options.twoPassphrases && walletPassphrase.normalize('NFKC') === rulePassphrase.normalize('NFKC')) throw new Stop('two passphrases were asked for, and the two typed are the same. Nothing was made');

  let ruleKeyText: string | undefined;
  if (!kept) {
    ruleKeyText = fileText(sealRuleKey(ruleKey, rulePassphrase));
    ruleKey = openRuleKey(JSON.parse(ruleKeyText), rulePassphrase);
  }
  const made = createKeystore({ rulePublicKey: ruleKey, realFunds: false }, walletPassphrase);
  const keystoreText = fileText(made.sealed);
  const open = openKeystore(JSON.parse(keystoreText), walletPassphrase);
  const publicKey = createPublicKey(ruleKey);
  const signed = signPolicy(policy, ruleKey);
  // The copies must hold what was made, and the wallet's copy must obey the rule: else the files would be a setup that cannot pay.
  if (open.address !== made.address || open.realFunds || open.fingerprint !== fingerprintOf(publicKey)) throw new Stop('a sealed copy does not hold what was sealed. Nothing was made');
  const usable = verifyPolicy(signed, open.pinned, new Date(), 0);
  if (!usable.allowed) throw new Stop(`the rule shown cannot be used any more: ${usable.reason}. Nothing was made`);
  return { ruleKey: ruleKeyText, keystore: keystoreText, rule: fileText(signed), publicKey: publicKey.export({ type: 'spki', format: 'pem' }) as string, open };
}

// ---------------------------------------------------------------------------
// The files
// ---------------------------------------------------------------------------

const NOTE_KIND = 'setup-under-way/v1';
const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/** What the note says: when, and what the files it is about to write hold, so that no other file is ever taken for one of them. It names no path. */
interface Note {
  started: string;
  files: { ruleKey?: string; keystore: string; rule: string; publicKey: string };
}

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

/** What is in the way of a first run, for its own message. Undefined: nothing is. A sealed rule key with no keystore is not in the way. */
export function inTheWay(paths: FirstRunPaths): string | undefined {
  if (existsSync(paths.keystore)) return `${paths.keystore} is already there. A keystore is never replaced, and is left as it is. Start its signer with: npx @withanchor/cli signer`;
  if (existsSync(paths.count)) return `${paths.count} is already there without its keystore. It is another keystore's count; move it away yourself`;
  for (const path of [paths.rule, paths.publicKey]) if (existsSync(path)) return `${path} is already there. A first run never replaces a rule or its public key; move it away yourself`;
  return undefined;
}

/**
 * Write everything that was made. In this order: the note, the sealed rule
 * key, the keystore, the empty count, the signed rule, its public key; then
 * the note is removed. Whatever stops this leaves the note.
 */
export function writeFirst(paths: FirstRunPaths, made: FirstMade, wrote: Wrote = () => {}): void {
  const id = randomBytes(8).toString('hex');
  const note: Note & { setup: string; process: number } = {
    setup: NOTE_KIND,
    started: new Date().toISOString(),
    process: process.pid,
    files: { ...(made.ruleKey === undefined ? {} : { ruleKey: sha256(made.ruleKey) }), keystore: sha256(made.keystore), rule: sha256(made.rule), publicKey: sha256(made.publicKey) },
  };
  let begun = false;
  try {
    for (const dir of new Set([paths.dir, dirname(paths.rule), dirname(paths.publicKey)])) mkdirSync(dir, { recursive: true, mode: 0o700 });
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
    place(paths.rule, made.rule, id, wrote);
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
    const { setup, started, files } = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    const { ruleKey, keystore, rule, publicKey } = files as Record<string, unknown>;
    const isHash = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
    if (setup !== NOTE_KIND || typeof started !== 'string' || Number.isNaN(Date.parse(started)) || !(ruleKey === undefined || isHash(ruleKey)) || !isHash(keystore) || !isHash(rule) || !isHash(publicKey)) throw new Error();
    return { started: new Date(started).toISOString(), files: { ...(ruleKey === undefined ? {} : { ruleKey }), keystore, rule, publicKey } };
  } catch {
    throw new Stop(`${path} says that a setup is under way and cannot be read. Nothing was moved. If no setup of yours stopped part-way, remove that file yourself; if one did, move what is in the folder away yourself`);
  }
}

/** What a setup that stopped left behind. */
export interface Leftovers {
  started: string;
  /** Whole paths, in the order they are moved: the note is the last. */
  files: string[];
}

/**
 * The files the setup that stopped here wrote, and no others. Each is known
 * by what it holds: a file that is not what the note says it wrote is
 * somebody's own, and then nothing is moved at all. The note is a file that
 * anybody could have written, so no path is ever taken from it.
 */
export function leftovers(paths: FirstRunPaths): Leftovers {
  const note = readNote(paths.note);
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
  written(paths.rule, note.files.rule);
  written(paths.publicKey, note.files.publicKey);
  unfinished(paths.note);
  files.push(paths.note);
  return { started: note.started, files };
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
