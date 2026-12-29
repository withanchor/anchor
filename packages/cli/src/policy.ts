/**
 * `policy create`, `policy seal-key` and `policy show`.
 *
 * `create` writes three files:
 *
 *   the signing key   the developer's Ed25519 private key, SEALED under a
 *                     passphrase, in a file of its own. Made the first time
 *                     and never rewritten. Nothing else is ever written
 *                     beside it. By default it is kept outside the project,
 *                     where the signer keeps its files.
 *   the public key    what a payment server checks signatures with
 *   the signed rule   a policy and its signature
 *
 * A payment server is configured with the last two only. This file is the
 * one place that opens the signing key, and it never prints it: not the key,
 * not a part of it, not the passphrase, not on any error path.
 *
 * Signing a rule takes a person. `create` and `seal-key` refuse to run
 * without a terminal, and the passphrase is typed there: no option, variable
 * or file supplies one. A signing key in plain text is refused; `seal-key`
 * seals one that an earlier version of this command left behind. An agent
 * that can run this command and read every file it leaves can therefore not
 * sign a rule. `show` signs nothing and needs nobody.
 *
 * `create` never writes over a rule without being told to. Over a rule that
 * is still in force it needs `--replace`; over one that has expired, a
 * person typing "replace" will do. The rule and public key it replaces are
 * kept beside the new ones under a dated name, and never deleted.
 *
 * Where the rule and its public key go, unless `--out` and `--public-key`
 * say: where the payment server's settings name them (`POLICY_FILE`,
 * `POLICY_PUBLIC_KEY_FILE`), the settings being found as every command finds
 * them (settings.ts). A folder that already keeps its rule in `.anchor/`
 * goes on keeping it there, and with no settings anywhere the rule goes in
 * `.anchor/` in the folder the command is run in, as it did before there
 * were profiles.
 *
 * Where those settings name two networks there is a rule for each, and
 * `--network` says which one is meant: without it, the first network's.
 *
 * Signing is in two parts: a rule is prepared from the options, with
 * everything checked, and then the prepared rules are signed after one
 * passphrase (`runCreate`). `policy create` prepares one. `rule` and `allow`
 * prepare one for each of two networks when both are meant, and have shown
 * both by then. The files are written one after the other, each rule whole
 * and with the one it replaces kept, so a stop between two leaves a new rule
 * and an old one that both work.
 *
 * Who the rule may pay is said on the command line and is never assumed:
 * the addresses, each with `--destination`, or any seller, with
 * `--any-seller`. Under a rule that may pay any seller no address is asked
 * about, so the amounts and the end date are its limits; `create` says that
 * in one sentence before it asks for the passphrase that signs. The two may
 * be given together: any seller may then be paid, and the addresses are
 * where `withanchor send` may send, which goes to a listed address only.
 *
 * Where funds are real the person types the rule's total, in USDC, before
 * the passphrase: see `totalOf`. Every rule of this command line is
 * signed in `sign`, so `rule`, `allow` and `setup` pass there too.
 *
 * An address is checked before anybody is asked for anything. A
 * rule signed for something that is no address pays nobody, and says so
 * only when a payment is refused. Where the settings found say which network
 * the payment server pays on, each `--destination` must be an address
 * there. Where no settings were read, nothing says what an address looks
 * like, and the engine's destinations are plain text: only what is plainly a
 * placeholder is refused.
 *
 * Amounts are whole numbers of the asset's smallest unit, as everywhere else.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, verify, type KeyObject } from 'node:crypto';
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { approvalSeconds, canonical, decimalFromUnits, PolicyNotUsable, readPublicKey, readSignedPolicy, REAL_FUNDS_ASSETS, signPolicy, type Policy } from '@withanchor/core';
import { fingerprintOf, KEYSTORE_FILE, newPassphrase, NOT_THE_TOTAL, openRuleKey, readSealed, RULE_KEY_FILE, SealError, sealRuleKey, spaced, stateDir, totalTyped, writeSealed } from '@withanchor/signer';
import { NETWORKS } from '@withanchor/x402';
import { networksIn, WhichNetwork } from './networks.ts';
import { findSettings, namesRealFunds, networkOf, SettingsNotFound, SettingsRefused, type FoundSettings } from './settings.ts';

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
  now?: () => Date;
}

/** What signing needs on top of that: a person, and where their own files are. */
export interface PolicyIo extends Io {
  /** Whether there is a person at a terminal to ask. */
  terminal: boolean;
  /** Ask for something that must not be shown as it is typed. Only ever called when `terminal` is true. */
  secret: (question: string) => Promise<string>;
  /** Ask a question whose answer may be shown. Only ever called when `terminal` is true. Without it, nothing is asked. */
  line?: (question: string) => Promise<string>;
  /** Read for where the user's own state folder is, and for nothing else. */
  env: Record<string, string | undefined>;
  /** The folder the command was run in, where settings are looked for. Default: this process's. */
  cwd?: string;
}

const USAGE = `usage:
  policy create --asset <label> --max-per-payment <units> --max-total <units>
                (--destination <address> [--destination <address> ...] | --any-seller)
                (--expires-in <30m|12h|7d> | --expires-at <ISO time>)
                [--approve-above <units>] [--approval-lasts <15m|1h>]
                [--agent <id>] [--id <policy id>] [--version <n>] [--not-before <ISO time>]
                [--signing-key <sealed file>] [--public-key <file>] [--out <file>] [--replace]
                [--env <settings file> | --profile <name>] [--network <name>]
  policy seal-key --from <signing key in PEM form> [--out <sealed file>]
  policy show   [--policy <file>] [--public-key <file>] [--decimals <n>]
                [--env <settings file> | --profile <name>] [--network <name>]

Amounts are whole numbers of the asset's smallest unit (USDC has six decimal
places, so 0.01 USDC is 10000).

Defaults: --agent agent, --id pol_<agent>, --not-before now. The rule and its
public key go where the payment server's settings name them: the settings
file named with --env, the profile named with --profile, ./.env if it is the
server's settings, then your default profile, "test". A folder that already
has .anchor/, or no settings anywhere: .anchor/policy.json and
.anchor/public-key.pem. --out and --public-key name the files outright.
policy show with no --policy shows the rule those settings name.
Settings that name two networks have a rule for each: --network says which
one. Without it, it is the first network's.
A rule already at --out is not replaced unless --replace is given, or it has
expired and you type "replace" when asked. The rule it replaces, and the
public key if the signing key changes, are kept beside the new ones under a
dated name.
Who may be paid is yours to say: there is no default. --destination names
an address, and may be given more than once; only those are paid. With
--any-seller the rule names nobody: an agent can pay whatever address a paid
URL names, within the amounts, until the rule expires. The total is then the
limit on what an agent can be talked into paying, so choose it as that.
--destination may be given with --any-seller: "withanchor send" goes only to
an address the rule lists, whatever the rule says about sellers.
Each --destination is checked before anything is asked. Where settings were
found, it must be an address on the network they name (base-sepolia when
they name none): 0x and 40 hexadecimal digits. With no settings read, only a
placeholder such as 0xRECIPIENT or <address> is refused.
With --approve-above, a payment above that amount is refused until a person
approves that one payment with "withanchor approve <payment id>". An approval is
good for 15 minutes unless --approval-lasts says otherwise. Without
--approve-above no payment ever needs one.

A rule for real funds: its amounts are shown in USDC and you type the total
before the passphrase. A wrong answer signs nothing. It is for real funds when
the settings or ANCHOR_NETWORK name such a network, or when the wallet
keystore beside the signing key was made with --real-funds.
One --id has one total, counted over every network with real funds together.
For a total of its own on each network, give each network's rule its own --id.

The signing key is sealed under a passphrase and kept, unless --signing-key
says otherwise, in your own state folder outside the project. It is made the
first time and reused after that. create and seal-key need a person at a
terminal: the passphrase is typed there, and no option takes one. seal-key
seals a signing key that was left in plain text; it does not remove the
plain file.`;

/** Bad input from whoever ran the command. The message is safe to print. */
class Usage extends Error {}
/** The command cannot go on. Exit code 1. The message is safe to print. */
class Stop extends Error {}
/** There is nobody to ask. Exit code 2, and no usage text: the input was not wrong. */
class NoTerminal extends Error {}

type Options = Map<string, string[]>;

function parse(args: string[], known: Record<string, 'one' | 'many' | 'flag'>): Options {
  const options: Options = new Map();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('--')) throw new Usage(`unexpected argument ${arg}`);
    const equals = arg.indexOf('=');
    const name = equals < 0 ? arg : arg.slice(0, equals);
    if (!(name in known)) throw new Usage(`unknown option ${name}`);
    if (known[name] === 'flag') {
      if (equals >= 0) throw new Usage(`${name} takes no value`);
      options.set(name, []);
      continue;
    }
    const value = equals < 0 ? args[++i] : arg.slice(equals + 1);
    if (value === undefined || value === '') throw new Usage(`${name} needs a value`);
    // An option that takes one value keeps the last one given.
    options.set(name, known[name] === 'many' ? [...(options.get(name) ?? []), value] : [value]);
  }
  return options;
}

const units = (options: Options, name: string): string => {
  const value = options.get(name)![0]!;
  if (!/^\d+$/.test(value)) throw new Usage(`${name} must be a whole number of smallest units, got ${value}`);
  return BigInt(value).toString();
};

function time(options: Options, name: string): Date {
  const value = options.get(name)![0]!;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new Usage(`${name} must be a time such as 2026-12-31T00:00:00Z, got ${value}`);
  return parsed;
}

const DURATION_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

function duration(options: Options, name: string): number {
  const value = options.get(name)![0]!;
  const match = /^(\d+)([mhd])$/.exec(value);
  if (!match || Number(match[1]) === 0) throw new Usage(`${name} must be a number of minutes, hours or days such as 30m, 12h or 7d, got ${typed(value)}`);
  const ms = Number(match[1]) * DURATION_MS[match[2] as keyof typeof DURATION_MS];
  // A hundred years is past any rule, and well inside what a date can hold.
  if (!(ms <= 36_525 * DURATION_MS.d)) throw new Usage(`${name} is too long: a rule ends within a hundred years, got ${typed(value)}`);
  return ms;
}

/** An address as every network on the list writes one: 20 bytes in hexadecimal. */
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** What was typed, for a message: in quotes so that a space shows, printable, and cut short. */
const typed = (value: string) => JSON.stringify((value.length > 80 ? `${value.slice(0, 80)}...` : value).replace(/[^\x20-\x7E]/g, '?'));

/**
 * Why a rule is not signed for this destination, or undefined. `settings`
 * is the settings file the command found, when it found one: the network
 * the payment server pays on with it says what an address is. `named` is the
 * one of its networks that `--network` names.
 */
function destinationProblem(value: string, settings: FoundSettings | undefined, named: string | undefined): string | undefined {
  const network = settings === undefined ? undefined : networkOf(named === undefined ? settings.settings : { ANCHOR_NETWORK: named });
  if (network !== undefined) {
    if (ADDRESS.test(value)) return undefined;
    return `is not an address on ${network.name}, the network of the settings used (${settings!.path}): an address is 0x and 40 hexadecimal digits`;
  }
  // No network is known. Another protocol may name who is paid in its own way, so only a placeholder is refused.
  const text = value.trim();
  if (text === '') return 'is blank';
  if (text.startsWith('<') && text.endsWith('>')) return 'is a placeholder for who may be paid, and not an address';
  if (/^0x/i.test(text) && !/^0x[0-9a-f]+$/i.test(text)) return 'starts as an address does and is not one: after 0x an address has hexadecimal digits only';
  return undefined;
}

/** Write a file, making its folder if needed. `wx` fails if the file exists, so a key is never overwritten. */
function write(path: string, text: string, options: { mode?: number; flag?: string } = {}): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, options);
}

/** Read a signing key left in plain text, to seal it. */
function loadPlainKey(path: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey(readFileSync(path, 'utf8'));
  } catch {
    // Never pass the underlying error on: it could quote what it failed to parse.
    throw new Usage(`${path} is not a private key in PEM form`);
  }
  if (key.asymmetricKeyType !== 'ed25519') throw new Usage(`${path} is not an Ed25519 private key`);
  return key;
}

/** Whether a file is a private key in plain text. Says nothing of what is in it. */
function isPlainKey(path: string): boolean {
  try {
    return /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(readFileSync(path, 'utf8'));
  } catch {
    return false;
  }
}

/** Where the sealed signing key is kept unless `--signing-key` says otherwise: with the signer's files, outside the project. */
export const defaultSealedKey = (io: PolicyIo) => join(stateDir(io.env), RULE_KEY_FILE);

function needPerson(io: PolicyIo, command: string): void {
  if (!io.terminal) throw new NoTerminal(`policy ${command} needs a person at a terminal. The rule passphrase is typed there, and is taken from nowhere else`);
}

/** Ask for a new rule passphrase, twice, until it can be used. Nothing is made until it is in hand. */
const newRulePassphrase = (io: PolicyIo): Promise<string> => newPassphrase((question) => io.secret(question), io.err, 'rule');

async function sealKey(args: string[], io: PolicyIo): Promise<number> {
  const options = parse(args, { '--from': 'one', '--out': 'one' });
  if (!options.has('--from')) throw new Usage('missing --from');
  const from = options.get('--from')![0]!;
  const outPath = options.get('--out')?.[0] ?? defaultSealedKey(io);
  if (from === outPath) throw new Usage('the plain key and the sealed key must be two different files');
  needPerson(io, 'seal-key');
  if (existsSync(outPath)) throw new Stop(`${outPath} is already there. A sealed key is never replaced; name another file with --out, or move the old one away yourself`);
  const key = loadPlainKey(from);

  writeSealed(outPath, sealRuleKey(key, await newRulePassphrase(io)));
  io.out(`sealed key     ${outPath}`);
  io.out(`rule key       ${spaced(fingerprintOf(createPublicKey(key)))}`);
  io.out(`plain key      ${from} is still there, and whoever can read it can sign a rule. Delete it yourself once the sealed key has signed one.`);
  io.out('               Nobody can recover a lost passphrase. Whoever can read the sealed file can guess at it for as long as they like; its length is what that costs.');
  return 0;
}

/** Where a rule and its public key went before there were profiles: in the folder the command is run in. */
const IN_FOLDER = { policy: '.anchor/policy.json', publicKey: '.anchor/public-key.pem' } as const;

/**
 * The rule file these settings name for this network. The file decides it,
 * as it does without `--network`: a name that this terminal's environment
 * changed is not one to sign for.
 */
function ruleFileFor(network: string, settings: FoundSettings): string | undefined {
  for (const name of ['ANCHOR_NETWORK', 'ANCHOR_SECOND_NETWORK']) {
    if (settings.settings[name] !== settings.file[name]) throw new Stop(`${name} is set in this terminal's environment, and is not what ${settings.path} says. Nothing was written`);
  }
  return settings.file[networksIn(settings.file, network) === 'first' ? 'POLICY_FILE' : 'ANCHOR_SECOND_POLICY_FILE'];
}

/**
 * Where the rule and its public key go when the command line does not name
 * them: see the top of this file. `settings` is the settings file that
 * decided it, when one did. Reads names and paths only.
 */
function rulePlace(named: { env?: string; profile?: string }, io: PolicyIo, bothNamed: boolean, network: string | undefined): { policy: string; publicKey: string; settings?: FoundSettings } {
  const place = placeOf(named, io, bothNamed, network);
  if (network !== undefined && place.settings === undefined) {
    throw new Stop('--network names one of the networks of your settings, and none were read here: the rule would go to .anchor/ in this folder. Name the settings with --env or --profile. Nothing was written');
  }
  return place;
}

function placeOf(named: { env?: string; profile?: string }, io: PolicyIo, bothNamed: boolean, network: string | undefined): { policy: string; publicKey: string; settings?: FoundSettings } {
  const cwd = resolve(io.cwd ?? process.cwd());
  const wasNamed = named.env !== undefined || named.profile !== undefined;
  // Both files are named on the command line, and no settings were: there is nothing to look for.
  if (bothNamed && !wasNamed) return IN_FOLDER;

  const from = (settings: FoundSettings) => {
    const { POLICY_PUBLIC_KEY_FILE: publicKey } = settings.file;
    const policy = network === undefined ? settings.file.POLICY_FILE : ruleFileFor(network, settings);
    if (!policy || !publicKey) throw new Stop(`${settings.path} does not say where the rule goes: it has no ${policy ? 'POLICY_PUBLIC_KEY_FILE' : network === undefined || network === settings.file.ANCHOR_NETWORK ? 'POLICY_FILE' : 'ANCHOR_SECOND_POLICY_FILE'}. Name the files with --out and --public-key`);
    // The server reads a path that is not whole from the folder its settings are in. So does this.
    const whole = (path: string) => (isAbsolute(path) ? path : resolve(settings.folder, path));
    // The folder's own .anchor/, named as it always was.
    const shown = (path: string, usual: string) => (relative(resolve(cwd, usual), whole(path)) === '' ? usual : whole(path));
    return { policy: shown(policy, IN_FOLDER.policy), publicKey: shown(publicKey, IN_FOLDER.publicKey), settings };
  };

  let found: FoundSettings | undefined;
  try {
    found = findSettings(named, { cwd, env: io.env });
  } catch (error) {
    if (error instanceof SettingsNotFound) {
      if (wasNamed) throw new Usage(error.message);
      // No settings anywhere.
      return IN_FOLDER;
    }
    if (!(error instanceof SettingsRefused)) throw error;
    if (wasNamed) throw named.env !== undefined && named.profile !== undefined ? new Usage(error.message) : new Stop(error.message);
    // A folder that already keeps its rule in .anchor/ is not asked anything new.
    if (error.walletKeyInProject && existsSync(join(cwd, '.anchor'))) return IN_FOLDER;
    throw new Stop(`${error.message}. Or say where the rule and its public key go with --out and --public-key. Nothing was written`);
  }
  if (found.by === 'default' && existsSync(join(cwd, '.anchor'))) return IN_FOLDER;
  return from(found);
}

/** A rule that is ready to be signed: everything about it was checked, and nothing is written. */
interface Prepared {
  policy: Policy;
  signingKeyPath: string;
  publicKeyPath: string;
  outPath: string;
  /** The rule that is in that file now. */
  existing: Policy | undefined;
  /** What is there may be replaced without a question: the person was told of it. */
  replace: boolean;
  settings?: FoundSettings;
  /** Whether the settings found name these two files, so that nothing is left to set. */
  settingsNameThem: boolean;
}

function prepare(args: string[], io: PolicyIo, now: Date): Prepared {
  const options = parse(args, {
    '--signing-key': 'one',
    '--public-key': 'one',
    '--out': 'one',
    '--id': 'one',
    '--version': 'one',
    '--agent': 'one',
    '--asset': 'one',
    '--max-per-payment': 'one',
    '--max-total': 'one',
    '--approve-above': 'one',
    '--approval-lasts': 'one',
    '--destination': 'many',
    '--any-seller': 'flag',
    '--expires-in': 'one',
    '--expires-at': 'one',
    '--not-before': 'one',
    '--replace': 'flag',
    '--env': 'one',
    '--profile': 'one',
    '--network': 'one',
  });
  const one = (name: string, fallback: string) => options.get(name)?.[0] ?? fallback;

  // ---- Everything is checked before anything is written.
  const missing = ['--asset', '--max-per-payment', '--max-total'].filter((name) => !options.has(name));
  // Who may be paid is never assumed, on a test network or where funds are real: a list, or any seller asked for by name.
  const anySeller = options.has('--any-seller');
  if (!options.has('--destination') && !anySeller) missing.push('--destination or --any-seller');
  if (!options.has('--expires-in') && !options.has('--expires-at')) missing.push('--expires-in or --expires-at');
  if (missing.length > 0) throw new Usage(`missing ${missing.join(', ')}`);
  if (options.has('--expires-in') && options.has('--expires-at')) throw new Usage('give --expires-in or --expires-at, not both');

  const signingKeyPath = one('--signing-key', defaultSealedKey(io));
  const network = options.get('--network')?.[0];
  if (network !== undefined && (options.has('--out') || options.has('--public-key'))) throw new Usage('name the files with --out and --public-key, or with --network the network whose rule it is, not both');
  const place = rulePlace({ env: options.get('--env')?.[0], profile: options.get('--profile')?.[0] }, io, options.has('--out') && options.has('--public-key'), network);
  const publicKeyPath = one('--public-key', place.publicKey);
  const outPath = one('--out', place.policy);
  if (new Set([signingKeyPath, publicKeyPath, outPath]).size < 3) throw new Usage('the signing key, the public key and the rule must be three different files');
  const destinations = options.get('--destination') ?? [];
  for (const destination of destinations) {
    const problem = destinationProblem(destination, place.settings, network);
    if (problem !== undefined) throw new Usage(`--destination ${typed(destination)} ${problem}. Nothing was signed`);
  }

  const agentId = one('--agent', 'agent');
  const id = one('--id', `pol_${agentId}`);
  const maxPerPayment = units(options, '--max-per-payment');
  const maxTotal = units(options, '--max-total');
  if (BigInt(maxPerPayment) > BigInt(maxTotal)) throw new Usage('--max-per-payment is above --max-total');
  // Above this amount a person approves each payment. Only a rule that says so asks for it.
  const approveAbove = options.has('--approve-above') ? units(options, '--approve-above') : undefined;
  if (approveAbove !== undefined && BigInt(approveAbove) >= BigInt(maxPerPayment)) {
    throw new Usage('--approve-above is not below --max-per-payment, so no payment the rule allows would ever need an approval');
  }
  if (options.has('--approval-lasts') && approveAbove === undefined) throw new Usage('--approval-lasts says how long an approval is good for, and without --approve-above there are none');
  const approvalLastsSeconds = options.has('--approval-lasts') ? duration(options, '--approval-lasts') / 1000 : undefined;
  const notBefore = options.has('--not-before') ? time(options, '--not-before') : now;
  const expiresAt = options.has('--expires-at') ? time(options, '--expires-at') : new Date(now.getTime() + duration(options, '--expires-in'));
  if (expiresAt.getTime() <= now.getTime()) throw new Usage(`the rule would expire at ${expiresAt.toISOString()}, which is already in the past`);
  if (expiresAt.getTime() <= notBefore.getTime()) throw new Usage('the rule would expire before it starts');

  // The engine refuses a version older than one it has used, so a new rule
  // for the same id must move the version up. The file being replaced says
  // where it stands.
  const existing = existsSync(outPath) ? readSignedPolicy(outPath).policy : undefined;
  const previous = existing?.id === id ? existing.version : 0;
  let version = previous + 1;
  if (options.has('--version')) {
    const given = options.get('--version')![0]!;
    if (!/^[1-9]\d*$/.test(given)) throw new Usage(`--version must be a whole number above zero, got ${given}`);
    version = Number(given);
    if (version <= previous) throw new Usage(`--version must be above ${previous}, the version in ${outPath}`);
  }

  const policy: Policy = {
    id,
    version,
    agentId,
    asset: one('--asset', ''),
    maxPerPayment,
    maxTotal,
    ...(approveAbove === undefined ? {} : { approveAbove }),
    ...(approvalLastsSeconds === undefined ? {} : { approvalLastsSeconds }),
    ...(anySeller ? { anySeller: true } : {}),
    allowedDestinations: destinations,
    notBefore: notBefore.toISOString(),
    expiresAt: expiresAt.toISOString(),
  };
  return {
    policy, signingKeyPath, publicKeyPath, outPath, existing,
    replace: options.has('--replace'),
    ...(place.settings === undefined ? {} : { settings: place.settings }),
    settingsNameThem: place.settings !== undefined && !options.has('--out') && !options.has('--public-key'),
  };
}

/** Sign these rules after one passphrase, and write each where it goes. They are signed with one key and name one public key file. */
async function sign(rules: readonly [Prepared, ...Prepared[]], io: PolicyIo, now: Date, settingsFollow: boolean): Promise<number> {
  const { signingKeyPath, publicKeyPath } = rules[0];
  if (rules.some((rule) => rule.signingKeyPath !== signingKeyPath || rule.publicKeyPath !== publicKeyPath) || new Set(rules.map((rule) => rule.outPath)).size < rules.length) {
    throw new Stop('rules signed together have one signing key, one public key and a file each, and these do not. Nothing was signed');
  }

  // ---- The signing key: open it with its passphrase, or make it once and seal it.
  // Signing takes a person. Nothing is asked, and nothing below is written, without one.
  needPerson(io, 'create');
  const madeKey = !existsSync(signingKeyPath);
  // A key in plain text is one the agent can sign with. It is not used, and not touched.
  if (!madeKey && isPlainKey(signingKeyPath)) {
    throw new Stop(
      `${signingKeyPath} is a signing key in plain text. Whoever can read it can sign a rule, so rules are not signed with it. ` +
        `Seal it under a passphrase with: policy seal-key --from ${signingKeyPath}`,
    );
  }
  const sealedKey = madeKey ? undefined : readSealed(signingKeyPath);

  // ---- What is already there, and whether it may be replaced. Settled before any passphrase is asked.
  // The sealed key names its fingerprint in the clear, so a change of key is known before it is opened.
  const oldKey = existsSync(publicKeyPath) ? publicKeyFingerprint(publicKeyPath) : undefined;
  const signingWith = sealedKey === undefined ? undefined : String(sealedKey.about.fingerprint ?? '');
  const keyChanges = oldKey !== undefined && oldKey !== signingWith;
  for (const { outPath, existing, replace } of rules) {
    if ((existing !== undefined || keyChanges) && !replace) await mayReplace({ io, now, outPath, existing, publicKeyPath, oldKey, keyChanges });
  }

  // ---- What an open rule is, in one sentence, before the passphrase that signs it is asked for.
  for (const { policy, settings } of rules) if (policy.anySeller === true) io.out(anySellerSentence(policy, settings));

  // ---- Where funds are real, the person types the total. It is the most that can be lost under the rule.
  for (const rule of rules) await totalOf(rule, io);

  let signingKey: KeyObject;
  if (sealedKey === undefined) {
    const passphrase = await newRulePassphrase(io);
    signingKey = generateKeyPairSync('ed25519').privateKey;
    writeSealed(signingKeyPath, sealRuleKey(signingKey, passphrase));
  } else {
    signingKey = openRuleKey(sealedKey, await io.secret(`Rule passphrase, for ${signingKeyPath} (nothing is shown): `));
  }
  const publicKey = createPublicKey(signingKey);
  const newKey = fingerprintOf(publicKey);
  // Opening the key shows what it is. A change of key that was not agreed to above is not made.
  if (oldKey !== undefined && oldKey !== newKey && !keyChanges) throw new Stop(`${signingKeyPath} does not hold the key it names. Nothing was changed`);

  // ---- What is replaced is kept under a dated name before anything is written over it.
  const signed = rules.map(({ policy }) => JSON.stringify(signPolicy(policy, signingKey), null, 2) + '\n');
  let keptKey: string | undefined;
  const written: Array<{ rule: Prepared; kept?: string }> = [];
  for (const [at, rule] of rules.entries()) {
    let kept: string | undefined;
    try {
      if (rule.existing !== undefined) kept = keep(rule.outPath, now);
      if (at === 0) {
        if (oldKey !== undefined && oldKey !== newKey) keptKey = keep(publicKeyPath, now);
        // The same key is not written again: a stop in the middle of that would take the key from rules that are in force.
        if (oldKey !== newKey) write(publicKeyPath, publicKey.export({ type: 'spki', format: 'pem' }) as string);
      }
      write(rule.outPath, signed[at]!);
      written.push({ rule, ...(kept === undefined ? {} : { kept }) });
    } catch (error) {
      if (at === 0) throw error;
      // What is signed by now is whole. This one is as it was, unless the writing of it began.
      const asItWas = kept === undefined ? !existsSync(rule.outPath) || rule.existing !== undefined : readFileSync(rule.outPath).equals(readFileSync(kept));
      const before = written.map((one) => `${one.rule.outPath} holds its new rule, ${one.rule.policy.id}, version ${one.rule.policy.version}`).join(', and ');
      throw new Stop(`${rule.outPath} could not be written (${(error as NodeJS.ErrnoException).code ?? 'no reason given'}). ${before}. ${asItWas ? `${rule.outPath} is as it was` : `${rule.outPath} may hold half a rule, under which nothing is paid${kept === undefined ? '' : `. The rule it held is at ${kept}`}`}`);
    }
  }

  for (const { rule, kept } of written) {
    io.out(`signed rule    ${rule.outPath}  (${rule.policy.id}, version ${rule.policy.version})`);
    if (kept) io.out(`               the rule it replaces is kept at ${kept}`);
  }
  if (keptKey) io.out(`               the public key it replaces is kept at ${keptKey}`);
  io.out(`public key     ${publicKeyPath}`);
  io.out(`signing key    ${signingKeyPath}  (${madeKey ? 'created now, sealed under the passphrase you typed' : 'already there, sealed, reused'})`);
  io.out(`rule key       ${spaced(fingerprintOf(publicKey))}`);
  io.out('               The signer shows the key it obeys when it starts. It signs under this rule only if the two are the same.');
  for (const { policy } of rules) {
    io.out('');
    describe(policy, io, now);
  }
  if (!settingsFollow) io.out('');
  const { settings, settingsNameThem, outPath } = rules[0];
  if (settingsFollow) {
    // Whoever called this writes them next, and says so.
  } else if (settings !== undefined && settingsNameThem) {
    io.out(`The payment server's settings, ${settings.path}, name these ${rules.length === 1 ? 'two files' : 'files'} already.`);
    io.out(`  They were used because ${settings.why}.`);
  } else {
    io.out('Settings for the payment server. It needs these two files and nothing else:');
    io.out(`  POLICY_FILE=${outPath}`);
    io.out(`  POLICY_PUBLIC_KEY_FILE=${publicKeyPath}`);
  }
  if (keptKey) {
    io.out('');
    io.out(`THE RULE KEY HAS CHANGED, from ${oldKey === 'unreadable' ? 'a public key file that cannot be read' : spaced(oldKey!)}`);
    io.out(`                            to   ${spaced(newKey)}`);
    io.out('A running signer still has the old public key pinned, and refuses every rule signed with the new one.');
    io.out('Restarting it as it is does not help: the key it obeys is sealed in its keystore. Stop it, make a keystore');
    io.out(`pinned to the new key (copy ${signingKeyPath} into a new folder as ${RULE_KEY_FILE}, then run`);
    io.out('"npx @withanchor/cli signer init --dir <that folder>"), and restart the signer with "npx @withanchor/cli signer start --dir <that folder>".');
    io.out('A payment server that is running also checks rules with the old key until it is restarted.');
  }
  return 0;
}

/**
 * What a rule that may pay any seller is, in one sentence: said to the
 * person before they type the passphrase that signs it. `settings` is the
 * settings file the command found, when it found one: where it names a
 * network with real funds, the sentence says that funds are real.
 */
function anySellerSentence(policy: Policy, settings: FoundSettings | undefined): string {
  const real = settings === undefined ? undefined : namesRealFunds(settings.settings);
  const where = real === undefined ? '' : `, on ${real}, where FUNDS ARE REAL`;
  const person = policy.approveAbove === undefined ? '' : `, with your approval for each payment above ${policy.approveAbove}`;
  return (
    `Any seller may be paid under this rule${where}: an agent can pay whatever address a paid URL names, ` +
    `up to ${policy.maxPerPayment} a payment and ${policy.maxTotal} in total (smallest units of ${typed(policy.asset).slice(1, -1)})${person}, until ${policy.expiresAt}.`
  );
}

/**
 * Whether a rule is for real funds. A rule names no network, so this is told
 * by what is around it: the settings it is for, ANCHOR_NETWORK in this
 * terminal, and the wallet keystore beside the key that signs it, which says
 * in the clear what kind it is. Any one that says "real" is enough, and a
 * keystore that cannot be read is not taken to be one for tests. Undefined
 * when there is none of them.
 */
function forRealFunds({ settings, signingKeyPath }: Prepared, io: PolicyIo): boolean | undefined {
  const names = [settings?.settings.ANCHOR_NETWORK, settings?.settings.ANCHOR_SECOND_NETWORK, io.env.ANCHOR_NETWORK].filter((name) => name !== undefined && name !== '');
  if (names.some((name) => namesRealFunds({ ANCHOR_NETWORK: name }) !== undefined)) return true;
  const keystore = join(dirname(signingKeyPath), KEYSTORE_FILE);
  if (existsSync(keystore)) {
    try {
      return readSealed(keystore).about.realFunds !== false;
    } catch {
      return true;
    }
  }
  return settings === undefined && names.length === 0 ? undefined : false;
}

/** The decimals of an asset that is paid where funds are real, from the list of networks. Undefined for any other. */
function realDecimals(asset: string): number | undefined {
  if (!REAL_FUNDS_ASSETS.includes(asset)) return undefined;
  return Object.values(NETWORKS).find((network) => network.realFunds && network.token.label === asset)?.token.decimals;
}

/**
 * For a rule for real funds, have the person type its total, in the asset
 * and not in smallest units. No answer is suggested, and Enter alone is a
 * wrong one. Returns when it is the rule's total, or when the rule is not
 * for real funds. Throws otherwise: nothing has been signed or written by
 * then, and no passphrase asked for.
 */
async function totalOf(rule: Prepared, io: PolicyIo): Promise<void> {
  const { policy } = rule;
  const real = forRealFunds(rule, io);
  if (real === false) return;
  const decimals = realDecimals(policy.asset);
  const amount = (units: string) => decimalFromUnits(units, decimals!);
  if (real === undefined) {
    if (decimals !== undefined) io.out(`It is not known here whether this rule is for real funds: nothing read here names a network. In ${policy.asset} it allows up to ${amount(policy.maxPerPayment)} a payment and ${amount(policy.maxTotal)} in total.`);
    return;
  }
  if (decimals === undefined) throw new Stop(`this rule is for real funds, and ${typed(policy.asset).slice(1, -1)} is not an asset Anchor pays in there (${REAL_FUNDS_ASSETS.join(', ')} is). Nothing was signed`);
  if (io.line === undefined) throw new Stop('this rule is for real funds, and there is nobody to type its total. Nothing was signed');
  if (!(await totalTyped(policy, decimals, (question) => io.line!(question)))) throw new Stop(`${NOT_THE_TOTAL}. Nothing was signed`);
}

/** The fingerprint of the public key in a file, or 'unreadable'. Never what the file holds. */
function publicKeyFingerprint(path: string): string {
  try {
    return fingerprintOf(readPublicKey(path));
  } catch {
    return 'unreadable';
  }
}

/** Copy a file that is about to be replaced to `<file>.replaced-<time>`, never over another copy. Returns where. */
function keep(path: string, now: Date): string {
  const stamp = now.toISOString().replace(/\.\d{3}Z$/, 'Z').replaceAll(':', '-');
  let target = `${path}.replaced-${stamp}`;
  for (let n = 2; existsSync(target); n++) target = `${path}.replaced-${stamp}-${n}`;
  copyFileSync(path, target, constants.COPYFILE_EXCL);
  return target;
}

interface Replacing {
  io: PolicyIo;
  now: Date;
  outPath: string;
  existing: Policy | undefined;
  publicKeyPath: string;
  oldKey: string | undefined;
  keyChanges: boolean;
}

/**
 * Without --replace: a rule still in force (or not yet started) is never
 * replaced, and one that has expired only if the person types "replace".
 * Throws if it may not be replaced; nothing has been written by then.
 */
async function mayReplace(at: Replacing): Promise<void> {
  const { io, now, outPath, existing } = at;
  if (existing !== undefined && now.getTime() < Date.parse(existing.expiresAt)) {
    throw new Stop(
      `${outPath} already holds a rule (${existing.id}, version ${existing.version}) that is in force until ${existing.expiresAt}. Nothing was changed. ` +
        'To replace it, run this again with --replace; the old rule is kept beside the new one under a dated name',
    );
  }
  if (existing !== undefined) io.out(`${outPath} holds a rule (${existing.id}, version ${existing.version}) that expired at ${existing.expiresAt}.`);
  if (at.keyChanges) {
    const was = at.oldKey === 'unreadable' ? 'a public key that cannot be read' : `the public key ${spaced(at.oldKey!)}`;
    io.out(`${at.publicKeyPath} holds ${was}, and the new rule would be signed with another key.`);
  }
  io.out('What is replaced is kept beside the new files under a dated name, and is not deleted.');
  if (io.line === undefined) throw new Stop('there is nobody to ask whether to replace it. Nothing was changed. To replace it, run this again with --replace');
  const answer = await io.line('Type "replace" to replace it: ');
  if (answer !== 'replace') throw new Stop('not replaced. Nothing was changed');
}

function remaining(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  return days > 0 ? `${days} d ${hours} h` : `${hours} h ${minutes % 60} min`;
}

function describe(read: Policy, io: Io, now: Date, decimals?: number): { live: boolean } {
  // The file is text anybody can write, and it is shown before its signature is checked: every word of it as plain text, on one line.
  const text = (value: unknown): string => {
    const whole = typeof value === 'string' ? value : JSON.stringify(value) ?? 'not stated';
    return (whole.length > 200 ? `${whole.slice(0, 200)}...` : whole).replace(/[^\x20-\x7e]/g, '?');
  };
  const policy = {
    ...read,
    id: text(read.id),
    agentId: text(read.agentId),
    asset: text(read.asset),
    notBefore: text(read.notBefore),
    expiresAt: text(read.expiresAt),
    allowedDestinations: (Array.isArray(read.allowedDestinations) ? read.allowedDestinations : []).map(text),
  };
  const amount = (value: string) => (decimals === undefined ? text(value) : `${text(value)} (${/^\d{1,78}$/.test(value) ? decimalFromUnits(value, decimals) : 'not an amount'} ${policy.asset})`);
  const notBefore = Date.parse(read.notBefore);
  const expiresAt = Date.parse(read.expiresAt);
  const expired = !(now.getTime() < expiresAt);
  const early = now.getTime() < notBefore;
  io.out(`id               ${policy.id}`);
  io.out(`version          ${text(policy.version)}`);
  io.out(`agent            ${policy.agentId}`);
  io.out(`asset            ${policy.asset}`);
  io.out(`max per payment  ${amount(policy.maxPerPayment)}`);
  io.out(`max in total     ${amount(policy.maxTotal)}`);
  if (policy.approveAbove !== undefined) {
    const seconds = approvalSeconds(policy);
    io.out(`approve above    ${amount(policy.approveAbove)}: a person approves each payment above this, and an approval is good for ${seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} s`}`);
  }
  if (policy.anySeller === true) {
    // No address is asked about. The list, if there is one, is where a transfer with no seller may go.
    io.out('may pay          any seller: whatever address a paid URL names, within the limits above');
    if (policy.allowedDestinations.length === 0) io.out('send may go to   nobody: this rule lists no address, and "withanchor send" goes only to a listed one');
    for (const [i, destination] of policy.allowedDestinations.entries()) {
      io.out(`${i === 0 ? 'send may go to  ' : '                '} ${destination}`);
    }
  } else {
    for (const [i, destination] of policy.allowedDestinations.entries()) {
      io.out(`${i === 0 ? 'may pay         ' : '                '} ${destination}`);
    }
  }
  io.out(`not before       ${policy.notBefore}${early ? ' (NOT YET VALID)' : ''}`);
  io.out(`expires          ${policy.expiresAt} (${expired ? 'EXPIRED' : `in ${remaining(expiresAt - now.getTime())}`})`);
  return { live: !expired && !early };
}

function show(args: string[], io: PolicyIo): number {
  // There is deliberately no option here that takes the signing key.
  const options = parse(args, { '--policy': 'one', '--public-key': 'one', '--decimals': 'one', '--env': 'one', '--profile': 'one', '--network': 'one' });
  const network = options.get('--network')?.[0];
  const named = { env: options.get('--env')?.[0], profile: options.get('--profile')?.[0] };
  if (options.has('--policy')) {
    if (named.env !== undefined || named.profile !== undefined) throw new Usage('name the rule with --policy, or the settings that name it, not both');
    if (network !== undefined) throw new Usage('name the rule with --policy, or with --network the network whose rule it is, not both');
  } else {
    // No file named: the rule the payment server's settings name, and its public key beside it.
    let found: FoundSettings;
    try {
      found = findSettings(named, { cwd: resolve(io.cwd ?? process.cwd()), env: io.env });
    } catch (error) {
      if (error instanceof SettingsNotFound) throw new Usage(named.env === undefined && named.profile === undefined ? `missing --policy, and ${error.message}` : error.message);
      if (error instanceof SettingsRefused) throw new Usage(error.message);
      throw error;
    }
    const whole = (path: string) => (isAbsolute(path) ? path : resolve(found.folder, path));
    const file = network === undefined ? found.file.POLICY_FILE : ruleFileFor(network, found);
    if (!file) throw new Usage(`${found.path} names no rule: it has no POLICY_FILE`);
    options.set('--policy', [whole(file)]);
    if (!options.has('--public-key') && found.file.POLICY_PUBLIC_KEY_FILE) options.set('--public-key', [whole(found.file.POLICY_PUBLIC_KEY_FILE)]);
    io.out(`rule             ${options.get('--policy')![0]}`);
    io.out(`                 named by ${found.path}`);
  }
  let decimals: number | undefined;
  if (options.has('--decimals')) {
    const given = options.get('--decimals')![0]!;
    if (!/^\d{1,2}$/.test(given)) throw new Usage(`--decimals must be a whole number, got ${given}`);
    decimals = Number(given);
  }
  const now = io.now?.() ?? new Date();
  const signed = readSignedPolicy(options.get('--policy')![0]!);
  const { live } = describe(signed.policy, io, now, decimals);

  if (!options.has('--public-key')) {
    io.out('signature        not checked (give --public-key to check it)');
    return live ? 0 : 1;
  }
  const publicKey = readPublicKey(options.get('--public-key')![0]!);
  let signatureOk = false;
  try {
    signatureOk = verify(null, canonical(signed.policy), publicKey, Buffer.from(signed.signature, 'base64'));
  } catch {
    signatureOk = false;
  }
  io.out(`signature        ${signatureOk ? 'valid for this public key' : 'NOT VALID for this public key: the rule was edited after signing, or signed by another key'}`);
  return live && signatureOk ? 0 : 1;
}

/**
 * `policy create` for each of these, signed together after one passphrase:
 * nothing is asked or written unless every one can be signed. Whoever calls
 * this with more than one has shown them all. Returns the exit code, as
 * `runPolicy` does. `settingsFollow`: the caller writes the settings that
 * name these files once they are signed, so nobody is told to.
 */
export async function runCreate(each: readonly [string[], ...string[][]], io: PolicyIo, { settingsFollow = false }: { settingsFollow?: boolean } = {}): Promise<number> {
  return ending(io, () => {
    const now = io.now?.() ?? new Date();
    const [first, ...more] = each;
    return sign([prepare(first, io, now), ...more.map((args) => prepare(args, io, now))], io, now, settingsFollow);
  });
}

/**
 * Run `policy <create|seal-key|show> ...`. Returns the exit code: 0 done (for
 * `show`: the rule is usable now), 1 the rule, a key or a file is not usable,
 * 2 bad input, or nobody at a terminal to ask.
 */
export async function runPolicy(args: string[], io: PolicyIo): Promise<number> {
  const [command, ...rest] = args;
  if (command === 'create') return runCreate([rest], io);
  return ending(io, async () => {
    if (command === 'seal-key') return await sealKey(rest, io);
    if (command === 'show') return show(rest, io);
    throw new Usage(command ? `unknown command ${command}` : 'missing command');
  });
}

async function ending(io: PolicyIo, body: () => Promise<number>): Promise<number> {
  try {
    return await body();
  } catch (error) {
    if (error instanceof Usage) {
      io.err(`policy: ${error.message}`);
      io.err(USAGE);
      return 2;
    }
    if (error instanceof NoTerminal || error instanceof WhichNetwork) {
      io.err(`policy: ${error.message}`);
      return 2;
    }
    // A sealed file that does not open says so in words of its own, which name the file and nothing from it.
    if (error instanceof PolicyNotUsable || error instanceof Stop || error instanceof SealError) {
      io.err(`policy: ${error.message}`);
      return 1;
    }
    throw error;
  }
}

/** What `policy --help` prints (cli.ts). */
export { USAGE as POLICY_USAGE };
