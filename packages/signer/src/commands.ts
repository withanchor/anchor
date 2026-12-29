/**
 * The signer's commands.
 *
 *   signer init    make the wallet keystore, with the rule's public key
 *                  sealed inside it, and an empty count
 *   signer start   open the keystore with a passphrase typed at a terminal,
 *                  and sign what the rules allow until stopped
 *   signer first-run
 *                  for `withanchor setup`, which starts it: show one rule,
 *                  or one for each of two networks, ask for one new
 *                  passphrase, make both keys under it, sign what was shown,
 *                  and go on as `start` does (first-run.ts). For a test
 *                  network, or with --real-funds for Base
 *
 * A signer started with `--here` stays in its terminal and ends with it.
 * `withanchor signer` starts it with `--lasting` instead: once it listens
 * it lets go of the terminal and goes on, and its lines go to `signer.log`
 * beside the keystore. On Windows, where a program ends with the window it
 * is typed into, `--lasting` is run in a window of the signer's own. It is
 * the same process that the passphrase was typed into, in every form.
 *
 * Each needs a person at a terminal. None takes a passphrase or a key from
 * an option, a variable or a file, and none shows one.
 *
 * `runSigner` is given its terminal as an object so that a test can stand in
 * for the person. `main.ts` gives it the real one.
 */
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, resolve, win32 } from 'node:path';
import { ALLOW_UNTESTED_NETWORKS, NETWORKS } from '@withanchor/x402';
import { Stop, Usage } from './errors.ts';
import {
  addressPages, CAN_BE_LOST, firstRules, firstRunPaths, halfMadeSetup, inTheWay, JOURNAL_FILE, KEYSTORE_FILE, leftovers, makeFirst, moveAside, newPassphrase as newPassphraseFrom, ruleLines, rulePaths, RULE_KEY_FILE, START_AGAIN,
  togetherLine, windowLines, writeFirst, type FirstMade, type FirstRunPaths, type FirstRunTerms, type RuleOn, type Wrote,
} from './first-run.ts';
import { DEFAULT_SIGNER_PORT, type HeldPort, holdPort, portTaken, SIGNER_HOST, stopCommand } from './http.ts';
import { Journal, JournalError } from './journal.ts';
import { spaced } from './fingerprint.ts';
import { SignerLocked, signerIn, takeSignerLock, type SignerLock } from './lock.ts';
import { LOG_FILE, oneLine, SignerLog } from './log.ts';
import { createKeystore, openKeystore, openRuleKey, sealRuleKey, type OpenKeystore } from './keystore.ts';
import { asksAboutLimits, LIMITS_ANSWER, LIMITS_FILE, LIMITS_QUESTION, limitsUnread, noteLimitsRead } from './limits.ts';
import { PAUSE_FILE, PauseSwitch } from './pause.ts';
import { answered, Interrupted } from './prompt.ts';
import { typedFromSaved } from './saved.ts';
import { MIN_PASSPHRASE_LENGTH, readSealed, SealError, writeSealed } from './seal.ts';
import { Signer } from './signer.ts';
import { NOT_THE_TOTAL, totalTyped } from './total.ts';

/** The files of a signer's folder. */
export { JOURNAL_FILE, KEYSTORE_FILE, RULE_KEY_FILE };

/** What must be typed, exactly, to start with an empty count when the count is missing. */
const FROM_ZERO = 'start from zero';

export interface SignerIo {
  /** A line for the person. Never a key or a passphrase. */
  out(line: string): void;
  /** Ask for something that must not be shown as it is typed. */
  secret(question: string): Promise<string>;
  /** Ask for a line that may be shown. */
  line(question: string): Promise<string>;
  /** Whether there is a person at a terminal to ask. */
  terminal: boolean;
  /** The options this process's runtime was started with. */
  execArgv: readonly string[];
  /** Whether a debugger is listening in this process now, however it was asked for. */
  debugger?: boolean;
  /** For `--lasting`: how this process goes on once it listens. */
  lasting?: {
    /** It is in a window of its own (Windows): the window stays, and says what it is before anything is asked. */
    window: boolean;
    /** Let go of the terminal, and of the folder it was started in, for the signer's own. Nothing is said at the terminal afterwards. */
    leave(dir: string): void;
    /** Empty the window, so that what follows begins at its top. Left out, it goes on below. */
    clear?(): void;
  };
  env: Record<string, string | undefined>;
  /** Called once the signer listens. The signer stops when this settles. */
  serving(running: { url: string }): Promise<void>;
  /** Called after each write of a first run, with what was written. For a test that stops there: `main.ts` gives none. */
  wrote?: Wrote;
}

/**
 * Where the signer's files are kept unless `--dir` says otherwise: a folder
 * of the user's own, outside any project. There they are not committed, not
 * copied with a project, and out of reach of anything confined to one.
 */
export function stateDir(env: Record<string, string | undefined>, platform: string = process.platform, home: string = homedir()): string {
  if (platform === 'win32') return win32.join(env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local'), 'Anchor', 'signer');
  return posix.join(env.XDG_STATE_HOME || posix.join(home, '.local', 'state'), 'anchor', 'signer');
}

/** The option of Node's that keeps a debugger from being switched on from outside while the signer runs. It can only be given when Node starts. */
export const NO_DEBUGGER = '--disable-sigusr1';

/** The first lines in a window of the signer's own. Any program could have opened one in front of a person, so they say when not to type into it. */
const windowTop = (command: 'start' | 'first-run') => [
  'Anchor signer. It holds your wallet key and signs the payments your rules allow.',
  `If you did not just run ${command === 'start' ? '"withanchor signer" or "withanchor setup"' : '"withanchor setup"'} yourself, close this window.`,
  '',
];

const USAGE = `usage:
  signer init  [--dir <folder>] [--import] [--real-funds]
  signer start [--dir <folder>] [--port <n>] [--here]
  signer stop  [--port <n>]

init makes a wallet and seals it, with the rule's public key, under a
passphrase you type. --import takes an existing wallet key at a prompt
instead of making one. --real-funds makes a keystore that signs on networks
with real funds, and only there.

start asks for the passphrase and signs until you stop it. "withanchor
signer" starts one that goes on when its terminal is closed, until the
computer restarts (on Windows it runs in a window of its own). With --here
it stays in this terminal, and ends with it or with Ctrl-C.
"withanchor signer stop" ends a signer. It needs no passphrase.
A signer that was paused ("withanchor pause") starts paused, and signs
nothing until "withanchor resume" lifts that.
It listens on 127.0.0.1, port ${DEFAULT_SIGNER_PORT} unless --port says otherwise.

first-run is started by "withanchor setup", with the terms of the first rule.
It is for test networks, or with --real-funds for Base.

Passphrases and keys are typed at the terminal. No option takes one.`;

interface Options {
  dir: string;
  port: number;
  importKey: boolean;
  realFunds: boolean;
  here: boolean;
  lasting: boolean;
  /** Ask for the wallet passphrase as one typed from where it was saved, and note that it was right (saved.ts). `withanchor setup` gives it. */
  savedPassphrase: boolean;
}

function parse(args: string[], env: Record<string, string | undefined>): Options {
  const options: Options = { dir: stateDir(env), port: DEFAULT_SIGNER_PORT, importKey: false, realFunds: false, here: false, lasting: false, savedPassphrase: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    // Only the name of an option is ever repeated back, never what came with it.
    if (arg === '--import') options.importKey = true;
    else if (arg === '--real-funds') options.realFunds = true;
    else if (arg === '--here') options.here = true;
    else if (arg === '--lasting') options.lasting = true;
    else if (arg === '--saved-passphrase') options.savedPassphrase = true;
    else if (arg === '--dir' || arg === '--port') {
      const value = args[++i];
      if (value === undefined || value === '') throw new Usage(`${arg} needs a value`);
      if (arg === '--dir') options.dir = value;
      else if (!/^\d{1,5}$/.test(value) || Number(value) > 65535) throw new Usage('--port must be a port number');
      else options.port = Number(value);
    } else if (arg.startsWith('--')) throw new Usage(`unknown option ${arg.split('=')[0]!.slice(0, 30)}`);
    else throw new Usage('unexpected argument');
  }
  return options;
}

const DURATION_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/**
 * The arguments of `first-run`. All of a rule's terms are given to it: it has
 * no default for any of them. `--second-network` and `--second-rule` make a
 * rule with the same terms for a second network, as `ANCHOR_SECOND_NETWORK`
 * and its lines do in the settings.
 */
function parseFirstRun(args: string[], env: Record<string, string | undefined>): { options: Options; terms: FirstRunTerms } {
  const shared: string[] = [];
  const given = new Map<string, string>();
  const destinations: string[] = [];
  let anySeller = false;
  let twoPassphrases = false;
  let realFunds = false;
  const VALUED = ['--network', '--max-per-payment', '--max-total', '--expires-in', '--approve-above', '--rule', '--public-key', '--rule-number', '--second-network', '--second-rule', '--second-rule-number'];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--any-seller') anySeller = true;
    else if (arg === '--two-passphrases') twoPassphrases = true;
    else if (arg === '--real-funds') realFunds = true;
    else if (VALUED.includes(arg) || arg === '--destination') {
      const value = args[++i];
      if (value === undefined || value === '') throw new Usage(`${arg} needs a value`);
      if (arg === '--destination') destinations.push(value);
      else if (given.has(arg)) throw new Usage(`${arg} was given twice`);
      else given.set(arg, value);
    } else if (arg === '--dir' || arg === '--port') shared.push(arg, ...args.slice(++i, i + 1));
    else if (arg === '--lasting') shared.push(arg);
    else throw new Usage(arg.startsWith('--') ? `first-run has no option ${arg.split('=')[0]!.slice(0, 30)}` : 'unexpected argument');
  }
  const missing = ['--network', '--max-per-payment', '--max-total', '--expires-in', '--rule', '--public-key'].filter((name) => !given.has(name));
  if (missing.length > 0) throw new Usage(`missing ${missing.join(', ')}`);
  const secondNetwork = given.get('--second-network');
  if (secondNetwork === undefined) {
    const stray = ['--second-rule', '--second-rule-number'].find((name) => given.has(name));
    if (stray !== undefined) throw new Usage(`${stray} is for a second network: name it with --second-network`);
  } else if (!given.has('--second-rule')) throw new Usage('missing --second-rule');
  const units = (name: string): string => {
    const value = given.get(name)!;
    if (!/^\d{1,30}$/.test(value)) throw new Usage(`${name} must be a whole number of the token's smallest unit`);
    return value;
  };
  const lasts = /^(\d{1,6})([mhd])$/.exec(given.get('--expires-in')!);
  if (!lasts) throw new Usage('--expires-in must be a number of minutes, hours or days such as 30m, 12h or 7d');
  const number = (name: string): number => {
    const value = given.get(name) ?? '1';
    if (!/^[1-9]\d{0,8}$/.test(value)) throw new Usage(`${name} must be a whole number above zero`);
    return Number(value);
  };
  return {
    options: parse(shared, env),
    terms: {
      network: given.get('--network')!,
      maxPerPayment: units('--max-per-payment'),
      maxTotal: units('--max-total'),
      ...(given.has('--approve-above') ? { approveAbove: units('--approve-above') } : {}),
      lastsMs: Number(lasts[1]) * DURATION_MS[lasts[2] as keyof typeof DURATION_MS],
      anySeller,
      destinations,
      number: number('--rule-number'),
      rulePath: given.get('--rule')!,
      publicKeyPath: given.get('--public-key')!,
      twoPassphrases,
      ...(realFunds ? { realFunds } : {}),
      ...(secondNetwork === undefined ? {} : { second: { network: secondNetwork, rulePath: given.get('--second-rule')!, number: number('--second-rule-number') } }),
    },
  };
}

/**
 * What `signer start` would be started with, read from its arguments the way
 * it reads them itself, for the command that starts it. Undefined for
 * anything that is not a start, or that it would refuse: that is left for
 * the signer to say.
 */
export function startOptions(args: string[], env: Record<string, string | undefined>): { dir: string; port: number; here: boolean; savedPassphrase: boolean } | undefined {
  if (args[0] !== undefined && args[0] !== 'start' && !args[0].startsWith('--')) return undefined;
  try {
    const { dir, port, here, lasting, importKey, realFunds, savedPassphrase } = parse(args[0] === 'start' ? args.slice(1) : args, env);
    return importKey || realFunds || lasting ? undefined : { dir, port, here, savedPassphrase };
  } catch {
    return undefined;
  }
}

/** Ask for something secret, until something is typed. */
const typedSecret = (io: SignerIo, question: string): Promise<string> => answered((text) => io.secret(text), io.out, question);

/** Ask for a new passphrase, twice, until it can be used. */
const newPassphrase = (io: SignerIo, what: string): Promise<string> => newPassphraseFrom((question) => io.secret(question), io.out, what);

/**
 * What a person is told before the first passphrase prompt of `init`: how
 * many are coming, what each one protects, that they should differ, how long
 * they must be, and that none can be recovered. It names no passphrase.
 */
function passphraseGuide(haveRuleKey: boolean, ruleKeyPath: string): string[] {
  const wallet = '  wallet passphrase  protects the wallet key, which signs payments. The signer asks for it each time it starts.';
  const rule = '  rule passphrase    protects the rule key, which signs spending rules. "policy create" and "approve" ask for it.';
  const lines = haveRuleKey
    ? [
        `You will be asked for the rule passphrase you chose before, for ${ruleKeyPath},`,
        'then for one new passphrase, typed twice:',
        wallet,
        '',
        'Make it different from the rule passphrase, so that whoever learns one does not have both.',
      ]
    : [
        'You will be asked for two new passphrases, each typed twice:',
        rule,
        wallet,
        '',
        'Make the two different, so that whoever learns one does not have both.',
      ];
  return [
    ...lines,
    `Each must be at least ${MIN_PASSPHRASE_LENGTH} characters. Nothing you type is shown. Several random words are`,
    'a good choice; a password manager can make one and keep it for you.',
    'A passphrase cannot be recovered, by you or by anyone: write it down or keep it in a password manager.',
    'Without the wallet passphrase the wallet and what it holds are lost; without the rule passphrase no new rule can be signed.',
    '',
  ];
}

/** Said by every command that would use what a setup that stopped left behind. */
function halfMade(dir: string): string {
  let real = '';
  try {
    if (readSealed(join(dir, KEYSTORE_FILE)).about.realFunds === true) real = ` --real-funds --dir "${resolve(dir)}"`;
  } catch {
    /* it stopped before the keystore was written */
  }
  return `a setup in ${resolve(dir)} stopped part-way, and what it left is not used. Run that setup again with ${real === '' ? '"npx @withanchor/cli setup"' : `npx @withanchor/cli setup${real}`}, and it will offer to start again`;
}

async function init(options: Options, io: SignerIo): Promise<number> {
  const keystorePath = join(options.dir, KEYSTORE_FILE);
  const ruleKeyPath = join(options.dir, RULE_KEY_FILE);
  const journalPath = join(options.dir, JOURNAL_FILE);
  if (halfMadeSetup(options.dir)) throw new Stop(halfMade(options.dir));
  if (existsSync(keystorePath)) throw new Stop(`${keystorePath} is already there. A keystore is never replaced; use another folder with --dir, or move the old one away yourself`);
  if (existsSync(journalPath)) throw new Stop(`${journalPath} is already there without its keystore. It is another keystore's count; move it away yourself`);

  // ---- Before the first prompt: what is coming, and what each passphrase is for.
  const haveRuleKey = existsSync(ruleKeyPath);
  for (const line of passphraseGuide(haveRuleKey, ruleKeyPath)) io.out(line);

  // ---- Everything is asked before anything is written.
  // The key to pin comes out of the sealed rule key, or is made here. It is
  // never read from a public key file: a file could have been swapped a
  // moment ago, and the pin would then be someone else's key for good.
  let ruleKey: KeyObject;
  let ruleSealed;
  if (haveRuleKey) {
    ruleKey = openRuleKey(readSealed(ruleKeyPath), await typedSecret(io, `Rule passphrase, for ${ruleKeyPath} (nothing is shown): `));
  } else {
    ruleKey = generateKeyPairSync('ed25519').privateKey;
    ruleSealed = sealRuleKey(ruleKey, await newPassphrase(io, 'rule'));
  }

  let walletKey: `0x${string}` | undefined;
  if (options.importKey) {
    const typed = (await typedSecret(io, 'Wallet key to import, as 64 hex digits (nothing is shown): ')).trim();
    const hex = typed.startsWith('0x') ? typed : `0x${typed}`;
    if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) throw new Stop('that is not a 32-byte hex key. Nothing was made');
    walletKey = hex as `0x${string}`;
  }
  const made = createKeystore({ walletKey, rulePublicKey: ruleKey, realFunds: options.realFunds }, await newPassphrase(io, 'wallet'));

  if (ruleSealed) writeSealed(ruleKeyPath, ruleSealed);
  writeSealed(keystorePath, made.sealed);
  // The count starts with the keystore, so that a missing count is never the ordinary case.
  Journal.create(journalPath, { key: made.journalKey, keystoreId: made.id }).close();
  // Nothing was signed under a new rule key, so there is no old rule to ask about. An older one is asked about at the first start.
  if (options.realFunds && ruleSealed) noteLimitsRead(options.dir, made.sealed.about);

  io.out(`wallet     ${made.address}`);
  io.out(`           ${options.realFunds ? 'REAL FUNDS: this keystore signs on networks with real funds, and only there' : 'for a test network. It never signs where funds are real'}`);
  io.out(`rule key   ${spaced(made.fingerprint)}`);
  io.out(`           ${ruleSealed ? 'made now' : 'already there'}: ${ruleKeyPath}`);
  io.out('           The signer obeys rules signed by this key and no others. Changing that means making a new keystore.');
  io.out(`keystore   ${keystorePath}`);
  io.out(`count      ${journalPath}`);
  io.out('');
  io.out('The keystore and its passphrase together are the wallet. Copy the keystore somewhere safe:');
  io.out('it is sealed, so a copy gives nothing away. Nobody can recover a lost passphrase.');
  io.out('Whoever can read these files can guess at the passphrase for as long as they like; its length is what that costs.');
  return 0;
}

/** Why nothing starts on a port that cannot be had, and what to do. */
export const portRefusal = (port: number): string =>
  `something listens at ${SIGNER_HOST}:${port} already, or the port cannot be used. If it is a signer, end it with: ${stopCommand(port)}. Or give this one another port with --port`;

function describeCount(journal: Journal, say: (line: string) => void): void {
  const entries = journal.entries;
  if (entries.length === 0) {
    say('count      no signature counted yet');
    return;
  }
  say(`count      ${entries.length} signature${entries.length === 1 ? '' : 's'} counted, the last at ${entries.at(-1)!.at}`);
  const byRule = new Map<string, bigint>();
  for (const entry of entries) byRule.set(`${entry.policyId} (${entry.asset})`, (byRule.get(`${entry.policyId} (${entry.asset})`) ?? 0n) + BigInt(entry.value));
  for (const [rule, total] of byRule) say(`           ${rule}: ${total} in smallest units`);
}

async function start(given: Options, io: SignerIo): Promise<number> {
  // One that goes on leaves the folder it was started in, so its own is named whole.
  const options = given.lasting ? { ...given, dir: resolve(given.dir) } : given;
  const keystorePath = join(options.dir, KEYSTORE_FILE);
  const journalPath = join(options.dir, JOURNAL_FILE);
  if (halfMadeSetup(options.dir)) throw new Stop(halfMade(options.dir));
  if (!existsSync(keystorePath)) throw new Stop(`there is no keystore at ${keystorePath}. Make one with: signer init`);
  const sealed = readSealed(keystorePath);
  // Before anything is typed. Both are asked again below, where they are held: this is only so that nobody types a passphrase for nothing.
  const other = await signerIn(options.dir);
  if (other) throw other;
  if (await portTaken(options.port)) throw new Stop(portRefusal(options.port));

  // Rules signed before this version may allow more than their signer counted on. Asked before the passphrase, so that a "no" opens nothing.
  const asks = asksAboutLimits(options.dir, sealed.about);
  if (asks) {
    for (const line of LIMITS_QUESTION) io.out(line);
    if ((await io.line(`Type "${LIMITS_ANSWER}" to go on: `)) !== LIMITS_ANSWER) throw new Stop('not started. Nothing was signed and nothing was changed');
  }

  const keystore: OpenKeystore = options.savedPassphrase
    ? await typedFromSaved(options.dir, 'wallet passphrase', io, emptied('start', io))
    : openKeystore(sealed, await typedSecret(io, `Wallet passphrase, for ${keystorePath} (nothing is shown): `));
  if (asks && !noteLimitsRead(options.dir, sealed.about)) io.out(`The note that you read this could not be written (${join(options.dir, LIMITS_FILE)}), so it is asked again at the next start.`);

  return holding(options, async (held, lock) => {
    await lock();
    if (existsSync(journalPath)) return serve(options, io, held, keystore, Journal.open(journalPath, { key: keystore.journalKey, keystoreId: keystore.id }));
    // `init` makes the count with the keystore. If it is not there now, it was removed.
    io.out(`The count of signatures is missing: ${journalPath} is not there.`);
    io.out('If this keystore has ever signed, its totals would start again from zero.');
    io.out('Do not go on unless you know why the file is gone.');
    const answer = await io.line(`Type "${FROM_ZERO}" to go on with an empty count: `);
    if (answer !== FROM_ZERO) throw new Stop('not started. The count is still missing and nothing was made in its place');
    return serve(options, io, held, keystore, Journal.create(journalPath, { key: keystore.journalKey, keystoreId: keystore.id }));
  });
}

/**
 * Do something as the one signer of this folder: with the port held, then,
 * from when it asks for it, the lock, and both let go of in the other order
 * (lock.ts says why). The count is opened after the lock is taken, and is
 * closed again before it is gone.
 */
async function holding(options: Options, run: (held: HeldPort, lock: () => Promise<void>) => Promise<number>): Promise<number> {
  const held = await holdPort({ port: options.port }).catch(() => {
    // Taken since it was looked at, while the passphrase was typed.
    throw new Stop(portRefusal(options.port));
  });
  let lock: SignerLock | undefined;
  try {
    return await run(held, async () => {
      lock ??= await takeSignerLock(options.dir, held.port);
    });
  } finally {
    lock?.release();
    held.close();
  }
}

/** Ask whether to start again, and move aside what a setup that stopped left. Nothing is deleted, and nothing of it is used. */
async function startAgain(paths: FirstRunPaths, io: SignerIo, lock: () => Promise<void>): Promise<void> {
  // Held before it is looked at closely: a setup that is writing at this moment has the note there too.
  await lock();
  const left = leftovers(paths);
  io.out(`A setup stopped part-way here, on ${left.started}. A half-made setup is not used and not finished.`);
  io.out('It never showed its wallet\'s address, so nothing can have been paid into it. It left:');
  for (const file of left.files) io.out(`  ${file}`);
  if (left.unseen.length > 0) {
    const [was, is, stays] = left.unseen.length === 1 ? ['it was', 'it is', 'it stays'] : ['they were', 'they are', 'they stay'];
    io.out(`Not found where this run looks: ${left.unseen.join(' and ')}. If ${was} written, ${is} where that run was told to put ${left.unseen.length === 1 ? 'it' : 'them'}, and ${stays} there.`);
  }
  io.out('These are moved, as they are, into a dated folder beside them. Nothing is deleted.');
  io.out(`If you have ever used the wallet in ${paths.dir}, do not go on: this is then no setup that stopped.`);
  const answer = await io.line(`Type "${START_AGAIN}" to do that and begin from nothing: `);
  if (answer !== START_AGAIN) throw new Stop('not started. Nothing was moved and nothing was made');
  for (const folder of moveAside(left.files, new Date(), io.wrote)) io.out(`moved to   ${folder}`);
  io.out('');
}

/**
 * The first run. Everything is checked, then each rule is shown, then the
 * passphrase is asked for; only then is anything made. It goes on as the
 * signer of what it made, in this process.
 */
async function firstRun(given: Options, terms: FirstRunTerms, io: SignerIo): Promise<number> {
  const options = { ...given, dir: resolve(given.dir) };
  const paths = firstRunPaths(options.dir, terms);
  // Every term, before anything is asked. The rules that count are made below, when they are shown.
  firstRules(terms, new Date());
  const other = await signerIn(options.dir);
  if (other) throw other;
  const refuseWhatIsThere = () => {
    const there = inTheWay(paths);
    if (there !== undefined) throw new Stop(`${there}. Nothing was made`);
    // Whoever has used that key may have signed rules with it that a new wallet would obey. Making one for it is asked for by name.
    if (terms.realFunds && existsSync(paths.ruleKey) && !halfMadeSetup(options.dir)) {
      throw new Stop(`${paths.ruleKey} is there already, with no wallet beside it. A new wallet for real funds gets a new rule key, and this one is left as it is. Nothing was made. To make a wallet that obeys that key: npx @withanchor/cli signer init --real-funds --dir "${paths.dir}"`);
    }
  };
  if (!halfMadeSetup(options.dir)) refuseWhatIsThere();

  return holding(options, async (held, lock) => {
    if (halfMadeSetup(options.dir)) await startAgain(paths, io, lock);
    refuseWhatIsThere();
    const made = await askAndMake(paths, terms, io);
    await lock();
    // Looked at again now that no other signer can be writing here: a person may have taken a while to type.
    refuseWhatIsThere();
    writeFirst(paths, made, io.wrote);
    // From here this folder's signer is one that has worked, and a note that turns up beside it later is nobody's setup.
    new SignerLog(join(options.dir, LOG_FILE)).write(`first run: wallet ${made.open.address} and the rule${paths.secondRule === undefined ? '' : 's'} in ${rulePaths(paths).join(' and ')} were made`);

    io.out('');
    io.out(`made       ${paths.keystore}`);
    io.out('           your wallet, sealed. Keep a copy of this file: with your passphrase it is the wallet');
    if (made.ruleKey !== undefined) io.out(`           ${paths.ruleKey}, the key that signs rules, sealed`);
    for (const path of rulePaths(paths)) io.out(`signed     ${path}`);
    if (terms.realFunds) {
      // No rule was ever signed with a key made a moment ago, so there is no old one to ask about.
      noteLimitsRead(options.dir, readSealed(paths.keystore).about);
      io.out('');
      const top = emptied('first-run', io);
      top?.();
      await typedFromSaved(options.dir, terms.twoPassphrases ? 'wallet passphrase' : 'passphrase', io, top);
      io.out('');
    }
    return serve(options, io, held, made.open, Journal.open(paths.count, { key: made.open.journalKey, keystoreId: made.open.id }));
  });
}

/** Show each rule, ask, and make everything in memory. The rules shown are the objects that are signed. */
async function askAndMake(paths: FirstRunPaths, terms: FirstRunTerms, io: SignerIo): Promise<FirstMade> {
  const sealedRuleKey = existsSync(paths.ruleKey) ? readSealed(paths.ruleKey) : undefined;
  const rules = firstRules(terms, new Date());
  try {
    let say = io.out;
    if (io.lasting?.window) say = await sayInWindow(rules, terms.twoPassphrases, io);
    else await sayWhole(rules, terms.twoPassphrases, io);
    return await makeFirst((question) => io.secret(question), say, rules.map(({ policy }) => policy), { sealedRuleKey, ruleKeyPath: paths.ruleKey, twoPassphrases: terms.twoPassphrases, realFunds: terms.realFunds === true });
  } catch (error) {
    if (error instanceof Interrupted) throw new Stop('stopped. Nothing was made');
    throw error;
  }
}

/** Where funds are real, say what can be lost and have each rule's total typed. A wrong one ends the run before anything is made. */
async function realTotals(rules: RuleOn[], io: SignerIo): Promise<boolean> {
  const real = rules.filter(({ network }) => network.realFunds);
  if (real.length === 0) return false;
  io.out(CAN_BE_LOST);
  for (const { network, policy } of real) if (!(await totalTyped(policy, network.token.decimals, (question) => io.line(question)))) throw new Stop(`${NOT_THE_TOTAL}. Nothing was signed and nothing was made`);
  return true;
}

/** How to empty a window of the signer's own and say again what it is. Undefined where there is none. */
function emptied(command: 'start' | 'first-run', io: SignerIo): (() => void) | undefined {
  const clear = io.lasting?.window ? io.lasting.clear : undefined;
  if (clear === undefined) return undefined;
  return () => {
    clear();
    for (const line of windowTop(command)) io.out(line);
  };
}

/** The rules whole, in the terminal the command runs in, and what typing does. */
async function sayWhole(rules: RuleOn[], twoPassphrases: boolean, io: SignerIo): Promise<void> {
  for (const { network, policy } of rules) for (const line of ruleLines(policy, network.name)) io.out(line);
  if (rules.length > 1) {
    io.out(togetherLine(rules));
    io.out('');
  }
  if (await realTotals(rules, io)) io.out('');
  io.out(`Typing your passphrase${twoPassphrases ? 's' : ''} makes your wallet, signs ${rules.length > 1 ? 'both rules' : 'this rule'} and starts`);
  io.out('the signer. Nothing is made before that. Nobody can recover it.');
  if (twoPassphrases) io.out('The rule passphrase signs rules; the wallet passphrase starts the signer. Make them different.');
  else io.out('It protects both your wallet and the key that signs your rules. Several random words are a good choice.');
  io.out('');
}

/**
 * The same in a window of the signer's own, which opens with few rows: brief,
 * so that the question below is in sight. Returns how to say why a question
 * comes again: with the window emptied and the rules shown once more above
 * it, so that no number of tries moves the question out of sight.
 */
async function sayInWindow(rules: RuleOn[], twoPassphrases: boolean, io: SignerIo): Promise<(why: string) => void> {
  const top = emptied('first-run', io) ?? (() => {});
  const brief = () => {
    for (const line of windowLines(rules)) io.out(line);
    const signed = rules.length > 1 ? 'both rules' : 'this rule';
    io.out(twoPassphrases ? `Your passphrases make your wallet, sign ${signed} and start the signer.` : `Typing a passphrase makes your wallet, signs ${signed} and starts the signer.`);
    io.out('Nothing is made before that. Use several random words. Nobody can recover them.');
    if (twoPassphrases) io.out('One signs rules, the other starts the signer. Make them different.');
  };
  const pages = addressPages(rules[0]!.policy);
  for (const [at, page] of pages.entries()) {
    if (at > 0) top();
    for (const line of page) io.out(line);
    await io.line('Press Enter to go on: ');
  }
  if (pages.length > 0) top();
  // The question took some rows, so the rule is shown again above the passphrase.
  if (rules.some(({ network }) => network.realFunds)) {
    for (const line of windowLines(rules)) io.out(line);
    await realTotals(rules, io);
    top();
  }
  brief();
  return (why) => {
    if (io.lasting?.clear !== undefined) {
      top();
      brief();
    }
    io.out(why);
  };
}

/** Sign what the rules allow, at a port that is held, until told to stop. Closes the count. */
async function serve(options: Options, io: SignerIo, listening: HeldPort, keystore: OpenKeystore, journal: Journal): Promise<number> {
  const allowUntested = io.env[ALLOW_UNTESTED_NETWORKS] === '1';
  const log = options.lasting ? new SignerLog(join(options.dir, LOG_FILE)) : undefined;
  /** Whether the terminal is still this signer's to write to. */
  let there = true;
  const say = (line: string) => {
    if (there) io.out(line);
    log?.write(line);
  };
  /** A line about something that happened, which may hold a caller's words. */
  const event = (line: string) => say(oneLine(`${new Date().toISOString()}  ${line}`));
  try {
    if (log?.problem) io.out(`log        ${log.path} could not be opened (${log.problem}): what this signer does is written nowhere but in its count`);
    log?.write(`started, as process ${process.pid}`);
    // A pause set before this start, by a signer that was stopped or by `withanchor pause` while none ran, still holds.
    const pause = new PauseSwitch(join(options.dir, PAUSE_FILE));
    const signer = new Signer({
      address: keystore.address,
      signTypedData: keystore.signTypedData,
      signTempoTransfer: keystore.signTempoTransfer,
      pinned: keystore.pinned,
      realFunds: keystore.realFunds,
      allowUntested,
      journal,
      pause,
      log: event,
    });
    say(`wallet     ${keystore.address}${keystore.realFunds ? '  REAL FUNDS' : '  (test networks only)'}`);
    say(`rule key   ${spaced(keystore.fingerprint)}`);
    say('           Rules signed by this key are obeyed, and no others. It was sealed in the keystore; no file changes it.');
    // Which rule is in force is not known here: a rule comes with each request. So what an open rule means is said once, at every start.
    say('           A rule may say that any seller may be paid. Under one, this signer signs for any address, a plain transfer included:');
    say('           what is left of that rule\'s total is the limit, with its amount for one payment, its end date and its approval amount.');
    if (keystore.realFunds) {
      const untested = Object.values(NETWORKS).filter((network) => network.support === 'untested').map((network) => network.name);
      if (untested.length > 0) {
        say(
          allowUntested
            ? `untested   ALLOW_UNTESTED_NETWORKS=1: signs on ${untested.join(', ')} too, where no real payment through a signer has been recorded`
            : `untested   not signed on: ${untested.join(', ')}. No real payment through a signer is recorded there. ALLOW_UNTESTED_NETWORKS=1 allows them`,
        );
      }
      say('limits     your signed rules alone. This version has no limit of its own on a payment or a total');
    }
    describeCount(journal, say);
    if (pause.current) {
      say(`PAUSED     since ${pause.current.at}. Nothing is signed until you resume it, from another terminal:`);
      say('           npx @withanchor/cli resume');
    }
    listening.serve(signer);
    if (!options.lasting) {
      say(`listening  ${listening.url}  (this machine only). Stop with Ctrl-C.`);
    } else {
      say(`listening  ${listening.url}  (this machine only). Stop with: ${stopCommand(listening.port)}`);
      if (io.lasting?.window) {
        io.out('           It runs until you restart this computer or close this window. You can minimise it.');
        io.out(`           What it does from here is written in ${log!.path}, and no longer shown here.`);
      }
      // Not in a window either: a program that writes to a Windows console waits for as long as somebody has text selected in it.
      there = false;
      io.lasting?.leave(options.dir);
    }
    await Promise.race([io.serving({ url: listening.url }), listening.stopAsked.then(() => event('stopping: it was asked to at its port'))]);
  } catch (error) {
    if (log) log.write(`not running: ${error instanceof Stop ? error.message : 'it could not go on'}`);
    throw error;
  } finally {
    journal.close();
  }
  say('stopped');
  return 0;
}

/**
 * Run `signer <init|start|first-run> ...`. Returns the exit code: 0 done, 1 could not
 * go on, 2 bad input, no terminal, or a debugger.
 */
export async function runSigner(args: string[], io: SignerIo): Promise<number> {
  try {
    const command = args[0] === undefined || args[0].startsWith('--') ? 'start' : args[0];
    const rest = command === args[0] ? args.slice(1) : args;
    if (command === 'stop') throw new Usage('stop is asked of a running signer, by "withanchor signer stop"');
    if (command !== 'init' && command !== 'start' && command !== 'first-run') throw new Usage('unknown command');
    const first = command === 'first-run' ? parseFirstRun(rest, io.env) : undefined;
    const options = first?.options ?? parse(rest, io.env);
    if (command === 'start' && (options.importKey || options.realFunds)) throw new Usage('--import and --real-funds belong to init');
    if (command === 'init' && rest.includes('--port')) throw new Usage('--port belongs to start');
    if (command === 'init' && (options.here || options.lasting)) throw new Usage('--here belongs to start');
    if (command === 'init' && options.savedPassphrase) throw new Usage('--saved-passphrase belongs to start');
    if (options.here && options.lasting) throw new Usage('--here stays in this terminal, and --lasting does not');

    if (!io.terminal) {
      io.out('signer: this needs a person at a terminal. Its passphrase is typed, and is taken from nowhere else');
      if (command === 'start' && limitsUnread(options.dir)) io.out('        This one, for real funds, also has a question about its limits before its first start. Run this at a terminal: npx @withanchor/cli signer');
      return 2;
    }
    if (command !== 'init') {
      if (options.lasting && io.lasting?.window) for (const line of windowTop(command)) io.out(line);
      // A debugger attached to this process can read the wallet key out of it.
      const debugging = io.debugger === true || [...io.execArgv, ...(io.env.NODE_OPTIONS ?? '').split(/\s+/)].some((option) => /^--inspect/.test(option));
      if (debugging) {
        io.out('signer: not started under a debugger (--inspect). A debugger can read the key');
        return 2;
      }
      // And none can be attached later. The option only works from the start of a process, so a signer without it is started again, not put right.
      const asked = io.execArgv.map((option) => option.replaceAll('_', '-'));
      if (!asked.includes(NO_DEBUGGER) || asked.includes(`--no-${NO_DEBUGGER.slice(2)}`)) {
        io.out(`signer: not started. Node was started without ${NO_DEBUGGER}, so a debugger could be attached later, and a debugger can read the key`);
        io.out(first ? '        "npx @withanchor/cli setup" starts it with that option' : '        Start it with: npx @withanchor/cli signer');
        return 2;
      }
    }
    if (first) return await firstRun(options, first.terms, io);
    return command === 'init' ? await init(options, io) : await start(options, io);
  } catch (error) {
    if (error instanceof Usage) {
      io.out(`signer: ${error.message}`);
      io.out(USAGE);
      return 2;
    }
    if (error instanceof Stop || error instanceof SealError || error instanceof JournalError || error instanceof SignerLocked) {
      io.out(`signer: ${error.message}`);
      return 1;
    }
    // Ctrl-C at a question, or its terminal is gone.
    if (error instanceof Interrupted) {
      io.out('signer: stopped');
      return 1;
    }
    // Only its name: an unexpected error's text is not ours to vouch for.
    io.out(`signer: unexpected error (${error instanceof Error ? error.name : 'unknown'})`);
    return 1;
  }
}

/** What `signer --help` prints. */
export { USAGE as SIGNER_USAGE };
