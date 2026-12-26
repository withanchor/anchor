/**
 * The signer's two commands.
 *
 *   signer init    make the wallet keystore, with the rule's public key
 *                  sealed inside it, and an empty count
 *   signer start   open the keystore with a passphrase typed at a terminal,
 *                  and sign what the rules allow until stopped
 *
 * Both need a person at a terminal. Neither takes a passphrase or a key from
 * an option, a variable or a file, and neither shows one.
 *
 * `runSigner` is given its terminal as an object so that a test can stand in
 * for the person. `main.ts` gives it the real one.
 */
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { decimalFromUnits, HARD_CAPS } from '@withanchor/core';
import { ALLOW_UNTESTED_NETWORKS, NETWORKS } from '@withanchor/x402';
import { DEFAULT_SIGNER_PORT, listen } from './http.ts';
import { Journal, JournalError } from './journal.ts';
import { spaced } from './fingerprint.ts';
import { createKeystore, openKeystore, openRuleKey, sealRuleKey, type OpenKeystore } from './keystore.ts';
import { PAUSE_FILE, PauseSwitch } from './pause.ts';
import { MIN_PASSPHRASE_LENGTH, readSealed, SealError, writeSealed } from './seal.ts';
import { Signer } from './signer.ts';

export const KEYSTORE_FILE = 'wallet.keystore.json';
export const RULE_KEY_FILE = 'rule-key.sealed.json';
export const JOURNAL_FILE = 'signatures.journal.jsonl';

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
  env: Record<string, string | undefined>;
  /** Called once the signer listens. The signer stops when this settles. */
  serving(running: { url: string }): Promise<void>;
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

const USAGE = `usage:
  signer init  [--dir <folder>] [--import] [--real-funds]
  signer start [--dir <folder>] [--port <n>]

init makes a wallet and seals it, with the rule's public key, under a
passphrase you type. --import takes an existing wallet key at a prompt
instead of making one. --real-funds makes a keystore that signs on networks
with real funds, and only there.

start asks for the passphrase and signs until you stop it with Ctrl-C.
A signer that was paused ("withanchor pause") starts paused, and signs
nothing until "withanchor resume" lifts that.
It listens on 127.0.0.1, port ${DEFAULT_SIGNER_PORT} unless --port says otherwise.

Passphrases and keys are typed at the terminal. No option takes one.`;

/** Bad input from whoever ran the command. Exit code 2. The message never quotes a value. */
class Usage extends Error {}
/** The command cannot go on. Exit code 1. */
class Stop extends Error {}

interface Options {
  dir: string;
  port: number;
  importKey: boolean;
  realFunds: boolean;
}

function parse(args: string[], env: Record<string, string | undefined>): Options {
  const options: Options = { dir: stateDir(env), port: DEFAULT_SIGNER_PORT, importKey: false, realFunds: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    // Only the name of an option is ever repeated back, never what came with it.
    if (arg === '--import') options.importKey = true;
    else if (arg === '--real-funds') options.realFunds = true;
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

/** Ask for a new passphrase, twice. */
async function newPassphrase(io: SignerIo, what: string): Promise<string> {
  const first = await io.secret(`New ${what} passphrase (at least ${MIN_PASSPHRASE_LENGTH} characters, nothing is shown): `);
  if ([...first.normalize('NFKC')].length < MIN_PASSPHRASE_LENGTH) throw new Stop(`a passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters. Nothing was made`);
  const second = await io.secret(`The ${what} passphrase again: `);
  if (first !== second) throw new Stop('the two passphrases are not the same. Nothing was made');
  return first;
}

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

async function init(options: Options, io: SignerIo): Promise<number> {
  const keystorePath = join(options.dir, KEYSTORE_FILE);
  const ruleKeyPath = join(options.dir, RULE_KEY_FILE);
  const journalPath = join(options.dir, JOURNAL_FILE);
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
    ruleKey = openRuleKey(readSealed(ruleKeyPath), await io.secret(`Rule passphrase, for ${ruleKeyPath} (nothing is shown): `));
  } else {
    ruleKey = generateKeyPairSync('ed25519').privateKey;
    ruleSealed = sealRuleKey(ruleKey, await newPassphrase(io, 'rule'));
  }

  let walletKey: `0x${string}` | undefined;
  if (options.importKey) {
    const typed = (await io.secret('Wallet key to import, as 64 hex digits (nothing is shown): ')).trim();
    const hex = typed.startsWith('0x') ? typed : `0x${typed}`;
    if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) throw new Stop('that is not a 32-byte hex key. Nothing was made');
    walletKey = hex as `0x${string}`;
  }
  const made = createKeystore({ walletKey, rulePublicKey: ruleKey, realFunds: options.realFunds }, await newPassphrase(io, 'wallet'));

  if (ruleSealed) writeSealed(ruleKeyPath, ruleSealed);
  writeSealed(keystorePath, made.sealed);
  // The count starts with the keystore, so that a missing count is never the ordinary case.
  Journal.create(journalPath, { key: made.journalKey, keystoreId: made.id }).close();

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

function describeCount(journal: Journal, io: SignerIo): void {
  const entries = journal.entries;
  if (entries.length === 0) {
    io.out('count      no signature counted yet');
    return;
  }
  io.out(`count      ${entries.length} signature${entries.length === 1 ? '' : 's'} counted, the last at ${entries.at(-1)!.at}`);
  const byRule = new Map<string, bigint>();
  for (const entry of entries) byRule.set(`${entry.policyId} (${entry.asset})`, (byRule.get(`${entry.policyId} (${entry.asset})`) ?? 0n) + BigInt(entry.value));
  for (const [rule, total] of byRule) io.out(`           ${rule}: ${total} in smallest units`);
}

async function start(options: Options, io: SignerIo): Promise<number> {
  const keystorePath = join(options.dir, KEYSTORE_FILE);
  const journalPath = join(options.dir, JOURNAL_FILE);
  if (!existsSync(keystorePath)) throw new Stop(`there is no keystore at ${keystorePath}. Make one with: signer init`);
  const sealed = readSealed(keystorePath);

  const keystore: OpenKeystore = openKeystore(sealed, await io.secret(`Wallet passphrase, for ${keystorePath} (nothing is shown): `));

  let journal: Journal;
  if (existsSync(journalPath)) {
    journal = Journal.open(journalPath, { key: keystore.journalKey, keystoreId: keystore.id });
  } else {
    // `init` makes the count with the keystore. If it is not there now, it was removed.
    io.out(`The count of signatures is missing: ${journalPath} is not there.`);
    io.out('If this keystore has ever signed, its totals would start again from zero.');
    io.out('Do not go on unless you know why the file is gone.');
    const answer = await io.line(`Type "${FROM_ZERO}" to go on with an empty count: `);
    if (answer !== FROM_ZERO) throw new Stop('not started. The count is still missing and nothing was made in its place');
    journal = Journal.create(journalPath, { key: keystore.journalKey, keystoreId: keystore.id });
  }

  const allowUntested = io.env[ALLOW_UNTESTED_NETWORKS] === '1';
  try {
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
      log: (line) => io.out(`${new Date().toISOString()}  ${line}`),
    });
    io.out(`wallet     ${keystore.address}${keystore.realFunds ? '  REAL FUNDS' : '  (test networks only)'}`);
    io.out(`rule key   ${spaced(keystore.fingerprint)}`);
    io.out('           Rules signed by this key are obeyed, and no others. It was sealed in the keystore; no file changes it.');
    // Which rule is in force is not known here: a rule comes with each request. So what an open rule means is said once, at every start.
    io.out('           A rule may say that any seller may be paid. Under one, this signer signs for any address, a plain transfer included:');
    io.out('           what is left of that rule\'s total is the limit, with its amount for one payment, its end date and its approval amount.');
    if (keystore.realFunds) {
      const untested = Object.values(NETWORKS).filter((network) => network.support === 'untested').map((network) => network.name);
      if (untested.length > 0) {
        io.out(
          allowUntested
            ? `untested   ALLOW_UNTESTED_NETWORKS=1: signs on ${untested.join(', ')} too, where no real payment through a signer has been recorded`
            : `untested   not signed on: ${untested.join(', ')}. No real payment through a signer is recorded there. ALLOW_UNTESTED_NETWORKS=1 allows them`,
        );
      }
      for (const [asset, cap] of Object.entries(HARD_CAPS)) {
        io.out(`hard caps  ${decimalFromUnits(cap.maxPerPayment, cap.decimals)} ${asset} a payment, ${decimalFromUnits(cap.maxTotal, cap.decimals)} ${asset} in total. No rule raises them`);
      }
    }
    describeCount(journal, io);
    if (pause.current) {
      io.out(`PAUSED     since ${pause.current.at}. Nothing is signed until you resume it, from another terminal:`);
      io.out('           npx @withanchor/cli resume');
    }
    const listening = await listen(signer, { port: options.port });
    try {
      io.out(`listening  ${listening.url}  (this machine only). Stop with Ctrl-C.`);
      await io.serving({ url: listening.url });
    } finally {
      listening.close();
    }
  } finally {
    journal.close();
  }
  io.out('stopped');
  return 0;
}

/**
 * Run `signer <init|start> ...`. Returns the exit code: 0 done, 1 could not
 * go on, 2 bad input, no terminal, or a debugger.
 */
export async function runSigner(args: string[], io: SignerIo): Promise<number> {
  try {
    const command = args[0] === undefined || args[0].startsWith('--') ? 'start' : args[0];
    const rest = command === args[0] ? args.slice(1) : args;
    if (command !== 'init' && command !== 'start') throw new Usage('unknown command');
    const options = parse(rest, io.env);
    if (command === 'start' && (options.importKey || options.realFunds)) throw new Usage('--import and --real-funds belong to init');
    if (command === 'init' && rest.includes('--port')) throw new Usage('--port belongs to start');

    if (!io.terminal) {
      io.out('signer: this needs a person at a terminal. Its passphrase is typed, and is taken from nowhere else');
      return 2;
    }
    if (command === 'start') {
      // A debugger attached to this process can read the wallet key out of it.
      const debugging = [...io.execArgv, ...(io.env.NODE_OPTIONS ?? '').split(/\s+/)].some((option) => /^--inspect/.test(option));
      if (debugging) {
        io.out('signer: not started under a debugger (--inspect). A debugger can read the key');
        return 2;
      }
    }
    return command === 'init' ? await init(options, io) : await start(options, io);
  } catch (error) {
    if (error instanceof Usage) {
      io.out(`signer: ${error.message}`);
      io.out(USAGE);
      return 2;
    }
    if (error instanceof Stop || error instanceof SealError || error instanceof JournalError) {
      io.out(`signer: ${error.message}`);
      return 1;
    }
    // Only its name: an unexpected error's text is not ours to vouch for.
    io.out(`signer: unexpected error (${error instanceof Error ? error.name : 'unknown'})`);
    return 1;
  }
}
