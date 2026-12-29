/**
 * `withanchor setup`: from nothing to a first test payment, with one command
 * and one passphrase typed twice.
 *
 *   1  checks: a person at a terminal, what is there already, the port
 *   2  the rule: shown, and taken with Enter or changed
 *   3  the signer's first run, which has the passphrase typed into it, makes
 *      both keys, signs that rule and goes on as the signer
 *   4  settings, as `withanchor init` writes them
 *   5  an agent tool, if one is wanted
 *   6  the wallet's address, and a wait for test money
 *   7  one test payment
 *   8  what there is now, every file, and the command for each step by hand
 *
 * This process never has a key. The passphrase of a new keystore is typed
 * into the signer, which is a process of its own; this one learns whether it
 * ended, what `/v1/info` answers, and what the files say in the clear. Only
 * a later rule, for a keystore that is there already, is signed here, by
 * `policy create` as a person would run it. No option takes a passphrase.
 *
 * Running it again. What is there is kept, and only what is missing is made:
 * a whole keystore is never replaced or moved, a settings file is left as it
 * is, a rule in force stays. A half-made setup is the signer's to explain,
 * and is moved aside when a person types so.
 *
 * Two test networks. A setup is for both, Base Sepolia first and Tempo
 * Moderato second, unless `--network` names one. It is one wallet address,
 * one signer, one settings file and one entry in the agent tool; the rule,
 * the ledger and the money are each network's own. One set of terms is asked
 * for, both rules are shown with their sum, and one passphrase signs both.
 *
 * Adding the second network to a setup for one (`--network <the other>`). Its
 * rule is signed first, into a file no settings name yet. The settings are
 * the last thing written, whole and at once (`addSettings`). So a stop at any
 * point leaves the setup for one as it was, and the next run goes on. Where
 * the person has a profile for that network from before, its rule and its
 * ledger are the ones named, for a new ledger would not know what is open or
 * paid there (`joinable`).
 *
 * The first payment has one name for good, `FIRST_PAYMENT`. The ledgers, and
 * not this file, are what keep it from being made twice: one that is open in
 * either is asked about and never sent again, on either network, and one that
 * completed is only reported.
 *
 * Test networks only. `setup --real-funds` is another command, in
 * setup-real.ts. It takes from here how the signer is started and asked, how
 * a rule on disk is checked and how an agent tool is added.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path';
import { isDeepStrictEqual, parseEnv } from 'node:util';
import { decimalFromUnits, intentStatus, Ledger, NEEDS_RECOVERY, readPublicKey, unitsFromDecimal, type Payment, type Policy } from '@withanchor/core';
import { assertPair, loadConfig, PairedLedger, protocolOf, SECOND_SETTINGS, type ServerConfig } from '@withanchor/mcp';
import { MPP_NETWORKS, type MppNetwork } from '@withanchor/mpp';
import {
  DEFAULT_SIGNER_PORT, fingerprintOf, halfMadeForTwo, halfMadeSetup, inAll, Interrupted, JOURNAL_FILE, KEYSTORE_FILE, LOG_FILE, portRefusal, portTaken, RULE_KEY_FILE, SETUP_NOTE_FILE, SIGNER_HOST, signerIn,
  START_AGAIN, stateDir, stopCommand, type SignerInfo,
} from '@withanchor/signer';
import { NETWORKS } from '@withanchor/x402';
import { runFetch, type FetchIo } from './fetch.ts';
import { FAUCET_URL, ignore, INIT_LEDGER, INIT_NETWORK, profileSettings, secondSettings, type InitIo } from './init.ts';
import { AGENT_TOOLS, planEntry, runMcp, type McpIo } from './mcp.ts';
import { networksOf } from './networks.ts';
import { DEFAULT_PROFILE, findSettings, PROFILE_SETTINGS, profileDir, type FoundSettings } from './settings.ts';
import {
  checkRuleKey, chooseRules, day, DEFAULT_RULE, keystoreIn, money, nextNumber, plain, ruleOf, same, sayOnTop, signAllAsShown, Stop, TERM_OPTIONS, TERM_USAGE, titleOf, Usage, withGiven, type GivenTerms, type Keystore,
  type Rule, type RulePlace, type Shown, type Terms,
} from './rule-terms.ts';
import { askedAt, runSignerProcess, untilServing, WINDOW_TITLE, type SignerProcessIo } from './signer-process.ts';
import { cliVersion } from './version.ts';
import { askTempoFaucet, balanceReader, TEMPO_FAUCET_PAGE } from './wallet.ts';

/**
 * Anchor's own test seller (examples/test-seller), as the whole URL to pay
 * for. It sells one line of text for test money, on both test networks, and
 * is what the first payment buys unless `--pay-url` names something else.
 */
export const TEST_SELLER_URL = 'https://test.withanchor.dev/hello';
/** The name of the first payment, for good. One name is one purchase, however often `setup` is run. */
export const FIRST_PAYMENT = 'setup-first-payment';
/** The most the first payment may cost, in whole tokens. */
const MOST_FOR_FIRST_PAYMENT = '0.01';
/** The network that a new setup has beside the first. */
const SECOND_NETWORK = 'tempo-moderato';
const WAIT_MINUTES = 15;
const LOOK_EVERY_MS = 5000;

export interface SetupIo extends InitIo, FetchIo, McpIo {
  cwd: string;
  env: Record<string, string | undefined>;
  /** How the signer is started. Without it, nothing can be set up from here. */
  signerProcess?: Pick<SignerProcessIo, 'platform' | 'here' | 'lasting'>;
  /** Show a line over the one shown before it; with nothing, end that line. Left out, such lines are not shown. */
  progress?: (line?: string) => void;
  /** For tests: how the wait for money passes the time. Left out, a timer. */
  pause?: (ms: number) => Promise<void>;
  /** For tests: the folder of the real-funds ledgers. Left out, this computer's own. Only `setup --real-funds` reads it. */
  fundsHome?: string;
  /** For tests: what the first payment buys where `--pay-url` is not given, so that no test asks a real seller. Empty is none. Left out, `TEST_SELLER_URL`. */
  testSeller?: string;
  /** For tests: called after each thing that adding a network writes. A test stops there. */
  wrote?: (what: string) => void;
}

const testNetworks = () => [...Object.values(NETWORKS), ...Object.values(MPP_NETWORKS)].filter((network) => !network.realFunds);
const OWN_CODE = 'own-code';
const SKIP = 'skip';

const USAGE = `usage: withanchor setup [option]...

Makes a test wallet and a rule for your agent, starts the signer, writes the
settings, adds Anchor to your agent tool if you want it to, and makes one
payment with test money. Your passphrase is typed twice, and is the only
thing with no option. Run it again to go on from where it stopped: what is
there already is kept.

It sets up two test networks, ${testNetworks().map((network) => titleOf(network.name)).join(' and ')}: one wallet address,
and for each network a rule, a ledger and money of its own. The rule you are
asked about is for both, and you are shown what the two allow together. To
add the second network to a setup for one, name it with --network.

With --real-funds it is another command: a wallet for real USDC on Base, in
a folder of its own. It makes no payment. It has options of its own, and
"withanchor setup --real-funds --help" lists them.

The rule. Enter takes ${DEFAULT_RULE.perPayment} a payment, ${DEFAULT_RULE.total} in all, for 7 days, to any seller:
${TERM_USAGE}
  --new-rule                     sign a new rule though one is in force

The rest:
  --network <name>               ${testNetworks().map((network) => network.name).join(' or ')}, to set up that one only, or to
                                 add it to the one you have. With both set up: whose rule to sign
  --tool <name>                  the agent tool to add Anchor to, or ${OWN_CODE}, or ${SKIP}
                                 (${AGENT_TOOLS.slice(0, 5).map((tool) => tool.id).join(', ')},
                                 ${AGENT_TOOLS.slice(5).map((tool) => tool.id).join(', ')})
  --pay-url <url>                what the test payment buys, in place of Anchor's test
                                 seller. Never more than ${MOST_FOR_FIRST_PAYMENT}
  --wait <minutes>               how long to wait for test money. Default: ${WAIT_MINUTES}; 0 does not wait
  --two-passphrases              a passphrase for each key, in place of one for both
  --port <n>                     the port the signer listens on. Default: ${DEFAULT_SIGNER_PORT}

Exit 0: set up. 1: it could not go on. 2: a wrong option, or nobody at a
terminal. 3: set up, and the payment was sent and is not confirmed yet.`;

interface Options {
  network?: string;
  terms: Terms;
  /** Whether any option says something about the rule. */
  termsGiven: boolean;
  acceptRule: boolean;
  newRule: boolean;
  tool?: string;
  payUrl?: string;
  waitMinutes: number;
  twoPassphrases: boolean;
  port?: number;
}

function parse(args: string[]): Options {
  const given: GivenTerms = { destinations: [] };
  const options: Options = { terms: { ...DEFAULT_RULE, anySeller: true, destinations: [] }, termsGiven: false, acceptRule: false, newRule: false, waitMinutes: WAIT_MINUTES, twoPassphrases: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('--')) throw new Usage('unexpected argument');
    const equals = arg.indexOf('=');
    const name = equals < 0 ? arg : arg.slice(0, equals);
    const flags: Record<string, () => void> = {
      '--any-seller': () => (given.anySeller = options.termsGiven = true),
      '--accept-rule': () => (options.acceptRule = true),
      '--new-rule': () => (options.newRule = true),
      '--two-passphrases': () => (options.twoPassphrases = true),
    };
    if (Object.hasOwn(flags, name)) {
      if (equals >= 0) throw new Usage(`${name} takes no value`);
      flags[name]!();
      continue;
    }
    const values: Record<string, (value: string) => void> = {
      '--network': (value) => {
        if (!testNetworks().some((network) => network.name === value)) throw new Usage(`--network must be a test network: ${testNetworks().map((network) => network.name).join(' or ')}. For real funds on Base there is: npx @withanchor/cli setup --real-funds`);
        options.network = value;
      },
      '--tool': (value) => {
        if (toolNamed(value) === undefined) throw new Usage(`--tool must be ${OWN_CODE}, ${SKIP} or one of ${AGENT_TOOLS.map((tool) => tool.id).join(', ')}`);
        options.tool = value;
      },
      '--pay-url': (value) => {
        if (!/^https?:$/.test(URL.parse(value)?.protocol ?? '')) throw new Usage('--pay-url must be a whole URL, starting with https:// or http://');
        options.payUrl = value;
      },
      '--wait': (value) => {
        if (!/^\d{1,4}$/.test(value) || Number(value) > 1440) throw new Usage('--wait takes a number of minutes from 0 to 1440');
        options.waitMinutes = Number(value);
      },
      '--port': (value) => {
        if (!/^\d{1,5}$/.test(value) || Number(value) < 1 || Number(value) > 65535) throw new Usage('--port must be a number from 1 to 65535');
        options.port = Number(value);
      },
    };
    const term = Object.hasOwn(TERM_OPTIONS, name) ? TERM_OPTIONS[name]! : undefined;
    if (term === undefined && !Object.hasOwn(values, name)) throw new Usage(`unknown option ${name.slice(0, 30)}`);
    const value = equals < 0 ? args[++i] : arg.slice(equals + 1);
    if (value === undefined || value === '') throw new Usage(`${name} needs a value`);
    if (term === undefined) values[name]!(value);
    else {
      term(given, value);
      options.termsGiven = true;
    }
  }
  options.terms = withGiven(options.terms, given);
  return options;
}

/** The choice typed: a tool's id or its number in the list, the person's own code, or none. */
export function toolNamed(typed: string, ownCodeToo = true): string | undefined {
  const ids = [...AGENT_TOOLS.map((tool) => tool.id), ...(ownCodeToo ? [OWN_CODE] : []), SKIP];
  const answer = typed.trim().toLowerCase();
  if (/^\d{1,2}$/.test(answer)) return ids[Number(answer) - 1];
  return ids.find((id) => id === answer);
}

/** Settings that a terminal's environment would lay over the ones written here. With one of them set, what is set up is not what the commands would use. */
const IN_THE_WAY = ['ANCHOR_NETWORK', 'POLICY_FILE', 'POLICY_PUBLIC_KEY_FILE', 'LEDGER_PATH', 'ANCHOR_SIGNER_URL', 'EVM_PRIVATE_KEY', 'EVM_PRIVATE_KEY_MAINNET', ...SECOND_SETTINGS];

/** Nothing is set up under settings that this terminal lays over the ones written here. */
export function refuseSetInTerminal(io: Pick<SetupIo, 'env'>): void {
  const set = IN_THE_WAY.filter((name) => io.env[name]);
  if (set.length > 0) {
    throw new Stop(`${set.join(' and ')} ${set.length === 1 ? 'is' : 'are'} set in this terminal's environment, and would win over the settings made here. Nothing was made. Run this in a terminal where ${set.length === 1 ? 'it is' : 'they are'} not set`);
  }
}

/** Where everything is, or will be. */
export interface Place extends RulePlace {
  profile: string;
  settingsPath: string;
  /** What the settings file will hold. Undefined: one is there, and is left as it is. */
  settingsText?: string;
  port: number;
  url: string;
  /** What is typed to run this again. */
  again: string;
  /** The second network's rule and ledger, where this is a setup for two. The signer, the public key and the settings are one. */
  second?: RulePlace;
  /** What is added to settings that name one network, so that they name the second too. Written last. */
  adds?: string;
  /** An earlier setup of the second network, whose rule and ledger go on being used. */
  joins?: Earlier;
}

/** A profile of its own for one network, as `setup --network` made for a second one before one setup could have two. */
interface Earlier {
  settingsPath: string;
  config: ServerConfig;
}

function settingsIn(profile: string, io: SetupIo): { found: FoundSettings; config: ServerConfig } | undefined {
  if (!existsSync(join(profileDir(profile, io.env), PROFILE_SETTINGS))) return undefined;
  const found = findSettings({ profile }, io);
  return { found, config: loadConfig(found.settings) };
}

/** The profile named for this network, if it is a setup for that network with a rule or a ledger to go on using. */
function earlierFor(network: string, io: SetupIo): Earlier | undefined {
  const one = settingsIn(network, io);
  if (one === undefined || one.config.network.name !== network || !(existsSync(one.config.policyFile) || existsSync(one.config.ledgerPath))) return undefined;
  return { settingsPath: one.found.path, config: one.config };
}

/** Find what is there, and what this run is for: one network, two, or a second beside the one there is. */
function locate(options: Options, io: SetupIo): Place {
  refuseSetInTerminal(io);
  let have: ReturnType<typeof settingsIn>;
  let profile = DEFAULT_PROFILE;
  let joins: Earlier | undefined;
  /** The one network, or the first of the two. */
  let network: string;
  let second: string | undefined;
  try {
    have = settingsIn(DEFAULT_PROFILE, io);
    if (have === undefined) {
      // With no settings of the usual name, a profile named for the network is the setup there is.
      const named = options.network ?? INIT_NETWORK;
      have = settingsIn(named, io);
      if (have !== undefined) profile = named;
      if (have !== undefined && have.config.network.name !== named) throw new Stop(`${have.found.path} names the network ${have.config.network.name}, and not ${named}. It is left as it is, and nothing was made`);
    }
    network = have?.config.network.name ?? options.network ?? INIT_NETWORK;
    if (have === undefined) second = options.network === undefined ? SECOND_NETWORK : undefined;
    else second = have.config.second?.network.name ?? (options.network === network ? undefined : options.network);
    if (second !== undefined && have?.config.second === undefined) joins = earlierFor(second, io);
  } catch (error) {
    throw error instanceof Stop ? error : new Stop(`${(error as Error).message}. Nothing was made`);
  }
  const folder = profileDir(profile, io.env);
  const settingsPath = join(folder, PROFILE_SETTINGS);
  const port = (have === undefined ? options.port : Number(new URL(have.config.signerUrl).port || 80)) ?? DEFAULT_SIGNER_PORT;
  if (options.port !== undefined && options.port !== port) {
    throw new Stop(`your settings, ${settingsPath}, say that the signer is at port ${port}, and that file is left as it is. Nothing was made. To use another port, change its line ANCHOR_SIGNER_URL yourself to http://${SIGNER_HOST}:${options.port}, and run this again`);
  }
  const at = (path: string) => (isAbsolute(path) ? path : resolve(folder, path));
  const listed = (name: string) => testNetworks().find((one) => one.name === name)!;
  const dir = stateDir(io.env);
  const publicKeyPath = have ? at(have.config.publicKeyFile) : join(folder, 'public-key.pem');
  /** The second network's own files: where the settings say, where an earlier setup has them, or beside the first's. The same two networks have the same files on every run. */
  const own = have?.config.second ?? joins?.config;
  const secondPlace: RulePlace | undefined = second === undefined ? undefined : {
    network: listed(second),
    rulePath: own ? at(own.policyFile) : join(folder, `policy.${second}.json`),
    publicKeyPath,
    ledgerPath: own ? at(own.ledgerPath) : join(folder, `${second}.ledger.jsonl`),
    dir,
  };
  let settingsText: string | undefined;
  let adds: string | undefined;
  try {
    const more = secondPlace === undefined || have?.config.second !== undefined ? '' : secondSettings(secondPlace.network.name, secondPlace.rulePath, secondPlace.ledgerPath);
    if (have === undefined) settingsText = profileSettings(folder, profile, network, port) + more;
    else if (more !== '') adds = more;
  } catch (error) {
    throw new Stop(`${(error as Error).message}. Nothing was made`);
  }
  return {
    network: listed(network),
    profile,
    settingsPath,
    ...(settingsText === undefined ? {} : { settingsText }),
    rulePath: have ? at(have.config.policyFile) : join(folder, 'policy.json'),
    publicKeyPath,
    ledgerPath: have ? at(have.config.ledgerPath) : join(folder, INIT_LEDGER),
    port,
    url: `http://${SIGNER_HOST}:${port}`,
    again: 'npx @withanchor/cli setup',
    dir,
    ...(secondPlace === undefined ? {} : { second: secondPlace }),
    ...(adds === undefined ? {} : { adds }),
    ...(joins === undefined ? {} : { joins }),
  };
}

/** One network's place, or both, in the order of the settings. */
const placesOf = (place: Place): [RulePlace, ...RulePlace[]] => [place, ...(place.second === undefined ? [] : [place.second])];

/**
 * Make sure that an earlier setup of the second network can go on as a part
 * of this one: the same wallet, and rules signed with the same key. Its
 * ledger is not passed over for a new one, which would not know what is open
 * there or was paid. Reads only. Returns how many payments in it are open.
 */
async function joinable({ settingsPath, config }: Earlier, place: Place, keystore: Keystore | undefined): Promise<number> {
  const network = config.network.name;
  const no = (why: string) =>
    new Stop(
      `you have an earlier setup for ${titleOf(network)}, ${settingsPath}, and it cannot become a part of this one: ${why}. Its ledger may hold payments that are open or were made already, so it is not passed over either. Nothing was changed. ` +
        `If you do not want it any more, move its folder, ${dirname(settingsPath)}, away yourself, and run this again`,
    );
  if (config.second !== undefined) throw no('its settings name two networks');
  if (keystore === undefined) throw no('there is no wallet here, so it is another wallet\'s');
  let ruleKey: string | undefined;
  try {
    ruleKey = fingerprintOf(readPublicKey(config.publicKeyFile));
  } catch {
    /* said below */
  }
  if (ruleKey !== keystore.ruleKey) throw no(ruleKey === undefined ? `its public key, ${config.publicKeyFile}, cannot be read` : 'its rules are signed with another key than the one your signer obeys');
  if (config.signerUrl !== place.url) {
    const info = await askedAt(config.signerUrl);
    if (!info || !same(info.address, keystore.address)) throw no(`it names another signer, ${config.signerUrl}, ${info ? `which signs for another wallet, ${plain(info.address, 60)}` : 'which does not answer, so whether that is the same wallet is not known'}`);
  }
  let payments: Payment[];
  try {
    payments = Ledger.read(config.ledgerPath, config.network);
  } catch (error) {
    throw no(`its ledger, ${config.ledgerPath}, cannot be read (${plain((error as Error).message)})`);
  }
  const other = payments.map(({ providerContext }) => providerContext?.payer).find((payer) => typeof payer === 'string' && !same(payer, keystore.address));
  if (other !== undefined) throw no(`payments in it were made from another wallet, ${plain(String(other), 60)}`);
  return payments.filter(({ state }) => NEEDS_RECOVERY.has(state)).length;
}

/**
 * Add the second network to settings that name one: every byte that is there
 * stays, and the new lines come after them. The whole is written under
 * another name, read back, and then takes the old file's name, so that at any
 * moment the settings are the old ones or the new ones.
 */
function addSettings(place: Place, second: RulePlace, adds: string, io: SetupIo): void {
  const asItWas = `${place.settingsPath} is as it was, for one network`;
  let unfinished: string | undefined;
  try {
    const path = realpathSync(place.settingsPath);
    const before = readFileSync(path);
    const lines = before.includes('\r\n') ? adds.replaceAll('\n', '\r\n') : adds;
    const text = Buffer.concat([before, Buffer.from(before.length === 0 || before.at(-1) === 0x0a ? lines : `${lines.includes('\r\n') ? '\r\n' : '\n'}${lines}`)]);
    // This is the person's file, so what it will say is read before it takes the place of what it says.
    const wanted = { ...parseEnv(before.toString('utf8')), ...parseEnv(adds) };
    if (!isDeepStrictEqual({ ...parseEnv(text.toString('utf8')) }, wanted)) throw new Stop(`the lines for ${titleOf(second.network.name)} cannot be added to ${place.settingsPath}: with them it would not be read as it is now. ${asItWas}. Add these yourself, and run this again:\n${adds.trim()}`);
    unfinished = `${path}.unfinished`;
    // One that an earlier run was stopped with.
    rmSync(unfinished, { force: true });
    writeFileSync(unfinished, text, { flag: 'wx', mode: statSync(path).mode });
    const file = openSync(unfinished, 'r+');
    try {
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    io.wrote?.('settings unfinished');
    renameSync(unfinished, path);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (error instanceof Stop || code === undefined) throw error;
    try {
      if (unfinished !== undefined) rmSync(unfinished, { force: true });
    } catch {
      /* What is left is under another name, and the next run takes it away. */
    }
    throw new Stop(`the settings could not be written (${code}). ${asItWas}. Put that right and run this again: it goes on from here`);
  }
  io.wrote?.('settings');
}

/** A name of its own for a file that is moved out of the way, as `policy create` names what it replaces. */
function asideName(path: string, now: Date): string {
  const stamp = now.toISOString().replace(/\.\d{3}Z$/, 'Z').replaceAll(':', '-');
  let target = `${path}.replaced-${stamp}`;
  for (let n = 2; existsSync(target); n++) target = `${path}.replaced-${stamp}-${n}`;
  return target;
}

/** A rule that was shown and taken, where it goes, and the number in its id. */
export interface Chosen {
  place: RulePlace;
  number: number;
  policy: Policy;
}

/**
 * The signer's first run: it makes both keys, signs this rule, or these two,
 * and goes on as the signer. What was typed there is not known here.
 */
export async function firstRun([{ policy, number }, second]: readonly [Chosen, ...Chosen[]], lasts: string, options: { twoPassphrases: boolean }, place: Place, io: SetupIo): Promise<{ info: SignerInfo; keystore: Keystore }> {
  const process = io.signerProcess!;
  const windows = process.platform === 'win32';
  const real = place.network.realFunds;
  const args = [
    'first-run', '--network', place.network.name, '--max-per-payment', policy.maxPerPayment, '--max-total', policy.maxTotal, '--expires-in', lasts,
    ...(policy.anySeller ? ['--any-seller'] : []), ...policy.allowedDestinations.flatMap((address) => ['--destination', address]),
    ...(policy.approveAbove === undefined ? [] : ['--approve-above', policy.approveAbove]),
    '--rule', place.rulePath, '--public-key', place.publicKeyPath, '--rule-number', String(number),
    ...(second === undefined ? [] : ['--second-network', second.place.network.name, '--second-rule', second.place.rulePath, '--second-rule-number', String(second.number)]),
    ...(options.twoPassphrases ? ['--two-passphrases'] : []), ...(real ? ['--real-funds'] : []),
    '--dir', place.dir, '--port', String(place.port), '--lasting',
  ];
  // The window on Windows is opened from this folder, so it is there first. Nothing is in it yet.
  mkdirSync(place.dir, { recursive: true, mode: 0o700 });

  // A rule with no keystore is one that no signer obeys. A first run replaces nothing, so it goes to another name; beside a setup that stopped it is a part of that setup, and the signer's to move.
  const moved: Array<[string, string]> = [];
  if (!existsSync(join(place.dir, SETUP_NOTE_FILE))) {
    for (const path of [...placesOf(place).map(({ rulePath }) => rulePath), place.publicKeyPath]) {
      if (!existsSync(path)) continue;
      const aside = asideName(path, io.now?.() ?? new Date());
      renameSync(path, aside);
      moved.push([path, aside]);
    }
  }
  const nothingMade = () => {
    if (existsSync(join(place.dir, KEYSTORE_FILE)) || existsSync(join(place.dir, SETUP_NOTE_FILE))) return false;
    for (const [path, aside] of moved) if (!existsSync(path)) renameSync(aside, path);
    try {
      // Only an empty folder goes this way.
      rmdirSync(place.dir);
    } catch {
      /* not empty, or a window is still in it */
    }
    return true;
  };

  const started = process.lasting(args, place.dir);
  if (!started) {
    nothingMade();
    throw new Stop('a window cannot be opened for the signer: a path it needs holds a character that a command line cannot carry safely. Nothing was made. ' + (real ? 'docs/mainnet.md says how each step is done by hand' : 'Set up by hand instead, beginning with: npx @withanchor/cli init'));
  }
  if (windows) io.out(`A window named "${WINDOW_TITLE}" is open. It shows ${second === undefined ? 'this rule' : 'these rules'} again. ${real ? 'Type its total there, then your new passphrase' : 'Type your new passphrase there'}, and not here.`);
  if (windows && real) io.out('It asks for the passphrase once more at the end, from where you saved it.');
  const whole = (info: SignerInfo): boolean => {
    try {
      return !existsSync(join(place.dir, SETUP_NOTE_FILE)) && same(keystoreIn(place.dir, real)?.address ?? '', info.address);
    } catch {
      return false;
    }
  };
  const answer = await untilServing(started, place.url, whole, windows);
  if (answer === 'interrupted' || 'ended' in answer) {
    const how = answer !== 'interrupted' ? (windows ? 'the signer\'s window was closed, or said why it could not go on' : 'the signer did not start; it said why above') : windows ? `not waiting any more. If the window named "${WINDOW_TITLE}" is still open, close it` : 'stopped';
    throw new Stop(`${how}. ${nothingMade() ? 'Nothing was made' : `What was made stays. Run ${real ? place.again : `"${place.again}"`} again: it goes on from there, or offers to start again`}`);
  }
  for (const [path, aside] of moved) io.out(`moved      ${path}, which no signer here obeys, to ${aside}`);
  return { info: answer, keystore: keystoreIn(place.dir, real)! };
}

/** Whether what answers is this keystore's signer, for every network here. Anything else is said, and nothing goes on. */
export function checkSigner(info: SignerInfo, keystore: Keystore, place: Place): void {
  const missing = placesOf(place).find(({ network }) => !info.networks.includes(network.id));
  const wrong = !same(info.address, keystore.address)
    ? 'signs for another wallet than your keystore\'s'
    : info.realFunds !== place.network.realFunds
      ? (info.realFunds ? 'says that it holds real funds' : 'says that it holds a test wallet')
      : info.ruleKey !== keystore.ruleKey
        ? 'obeys another rule key than your keystore names'
        : missing !== undefined
          ? `does not sign on ${titleOf(missing.network.name)}`
          : undefined;
  if (wrong !== undefined) throw new Stop(`the signer at ${place.url} ${wrong}. Nothing goes on with it. End it with: ${stopCommand(place.port)}`);
}

/**
 * What is at the signer's port: this keystore's own signer, or nobody.
 * Anything else is said, and nothing goes on.
 */
export async function ownSignerAt(place: Place, keystore: Keystore | undefined, io: SetupIo): Promise<SignerInfo | undefined> {
  const info = await askedAt(place.url);
  const elsewhere = place.settingsText === undefined ? `, once ANCHOR_SIGNER_URL in ${place.settingsPath} names it` : '';
  if (info && !(keystore !== undefined && same(info.address, keystore.address) && info.realFunds === place.network.realFunds)) {
    throw new Stop(`another signer is at ${place.url}: it signs as ${plain(info.address, 60)} (${info.realFunds ? 'a wallet for REAL FUNDS' : 'a test wallet'}). It is left running, and nothing was made. Give this one another port with --port <n>${elsewhere}`);
  }
  if (info) {
    checkSigner(info, keystore!, place);
    return info;
  }
  const holding = await signerIn(place.dir).catch((error: Error) => error);
  if (holding) throw new Stop(`${holding.message}. Nothing was made`);
  if (await portTaken(place.port)) {
    throw new Stop(`${portRefusal(place.port)}${elsewhere}. Nothing was made${io.signerProcess!.platform === 'win32' ? `. A window named "${WINDOW_TITLE}" that an earlier run left open holds the port too: close it` : ''}`);
  }
  return undefined;
}

/** Make sure that the rule on disk is in force, and is the one that was shown where one was. `show` is the command that reads it. */
export function checkStanding({ rulePath }: RulePlace, rule: Rule, shown: Policy | undefined, show: string): void {
  if (rule.is !== 'in force') throw new Stop(`the rule in ${rulePath} cannot be used${rule.is === 'of no use' ? `: ${rule.why}` : ''}. Run this again to sign another`);
  const terms = ({ id, asset, maxPerPayment, maxTotal, approveAbove, anySeller, allowedDestinations }: Policy) => JSON.stringify([id, asset, maxPerPayment, maxTotal, approveAbove ?? null, anySeller === true, allowedDestinations]);
  if (shown !== undefined && terms(rule.policy) !== terms(shown)) throw new Stop(`the rule in ${rulePath} is not the one that was shown. Nothing goes on with it. Look at it with: npx @withanchor/cli ${show}`);
}

/** The lines that say how to pay from a program of the person's own. */
const ownCode = (place: Pick<Place, 'settingsPath'>): string[] => [
  `npm install @withanchor/fetch@${cliVersion()}`,
  '',
  "import { openAnchor } from '@withanchor/fetch';",
  '',
  'const anchor = await openAnchor();',
  `const response = await anchor.fetch('https://...', { maxAmount: '${MOST_FOR_FIRST_PAYMENT}' });`,
  'console.log(await response.text());',
  'await anchor.close();',
  '',
  'Run it with your settings:',
  `node "--env-file=${place.settingsPath}" your-file.js`,
];

/** Add Anchor to an agent tool, or show how a program pays. Returns what the last screen says of it, and the file that was written. */
export async function agentTool(options: { tool?: string }, place: Pick<Place, 'profile' | 'settingsPath' | 'network'>, io: SetupIo): Promise<{ said: string; file?: string }> {
  const byHand = `npx @withanchor/cli mcp install ${options.tool !== undefined && AGENT_TOOLS.some((tool) => tool.id === options.tool) ? options.tool : '<tool>'} --profile ${place.profile}`;
  // Code of the person's own pays through @withanchor/fetch, which pays on test networks only.
  const ownCodeToo = !place.network.realFunds;
  let choice = options.tool === undefined ? undefined : toolNamed(options.tool, ownCodeToo);
  if (choice === undefined) {
    io.out('');
    io.out(`Which agent tool will pay with Anchor${ownCodeToo ? '' : ', with REAL FUNDS'}?`);
    io.out('');
    AGENT_TOOLS.forEach((tool, index) => io.out(`  ${String(index + 1).padStart(2)}  ${tool.title.split(' (')[0]}`));
    if (ownCodeToo) io.out(`  ${AGENT_TOOLS.length + 1}  my own code`);
    io.out(`  ${AGENT_TOOLS.length + (ownCodeToo ? 2 : 1)}  none now`);
    io.out('');
    while (choice === undefined) {
      const answer = await io.line!('Its number, or Enter for none now: ');
      choice = answer.trim() === '' ? SKIP : toolNamed(answer, ownCodeToo);
    }
  }
  if (choice === SKIP) return { said: `none. Add one with: npx @withanchor/cli mcp install <tool> --profile ${place.profile}` };
  if (choice === OWN_CODE) {
    io.out('');
    for (const line of ownCode(place)) io.out(line === '' ? '' : `  ${line}`);
    return { said: 'your own code, with @withanchor/fetch: the lines are above' };
  }

  const refused = (why: string) => {
    io.err(`setup: nothing was added to an agent tool. ${why}`);
    return { said: `none. Add one with: ${byHand.replace('<tool>', choice!)}` };
  };
  let plan;
  try {
    plan = planEntry(choice, { profile: place.profile }, io);
  } catch (error) {
    return refused((error as Error).message);
  }
  const title = plan.tool.title.split(' (')[0]!;
  const added = { said: `${title}: restart it, and it lists quote, pay and read`, file: plan.file };
  // A choice typed here was made without seeing the file, so it is shown and asked about once. One given as an option was the answer. An entry that differs is asked about by `mcp install` itself, for the word "replace".
  if (options.tool === undefined && plan.change.existing === 'none') {
    io.out('');
    io.out(`${title}, ${plan.tool.scope === 'project' ? 'for this project' : 'for every project of yours'}. This would be added to ${plan.file}:`);
    io.out('');
    for (const line of plan.change.shown.replace(/\n$/, '').split('\n')) io.out(`  ${line}`);
    io.out('');
    if ((await io.line!('Press Enter to add it, or type n to leave the file as it is: ')).trim() !== '') return refused('The file is as it was.');
  }
  io.out('');
  const code = await runMcp(['install', choice, '--profile', place.profile], io);
  return code === 0 ? added : refused('The reason is above.');
}

/** One network as the money and the payment see it: its settings by themselves, and the most the first payment may cost there. */
interface Side {
  config: ServerConfig;
  most: bigint;
  /** Whether there is a rule here to pay under. */
  canPay: boolean;
}

/** What the wallet holds on each network, as last read. A balance that was never read is not there. */
type Held = Map<ServerConfig, bigint>;

const readHeld = async (address: `0x${string}`, sides: readonly Side[], io: SetupIo): Promise<Held> => {
  const each = await Promise.all(sides.map(async ({ config }) => [config, await balanceReader(config, io.reach)(address)] as const));
  return new Map(each.filter((one): one is [ServerConfig, bigint] => one[1] !== undefined));
};

/** Say where test money comes from on these networks, and ask for it where a command can. */
async function sayWhereMoneyIs(address: `0x${string}`, sides: readonly Side[], options: Options, io: SetupIo): Promise<void> {
  io.out('');
  io.out('Your wallet needs test money. It is free, and worth nothing.');
  if (sides.length > 1) {
    io.out('It is one address on both networks, and the money on each is its own.');
    io.out('');
    io.out(`  your wallet  ${address}`);
  }
  for (const { config: { network } } of sides) {
    io.out('');
    if (sides.length > 1) io.out(`${titleOf(network.name)}:`);
    if (protocolOf(network) === 'mpp') {
      const why = options.waitMinutes === 0 ? 'nothing waits for it' : await askTempoFaucet(network as MppNetwork, address, io.reach);
      if (sides.length === 1) io.out(`  your wallet  ${address}`);
      io.out(why === undefined ? `  Tempo's faucet was asked to send it test ${network.token.label}.` : `  Tempo's faucet was not asked: ${why}. Its page: ${TEMPO_FAUCET_PAGE}`);
    } else {
      io.out(`  1  open    ${FAUCET_URL}`);
      io.out(`  2  choose  ${titleOf(network.name)}, and ${network.token.label}`);
      io.out(`  3  paste   ${address}`);
    }
  }
}

/** Wait until the wallet holds enough for the test payment, on any network it could be made on. Returns what it holds, as last read. */
async function waitForMoney(address: `0x${string}`, sides: readonly Side[], options: Options, io: SetupIo): Promise<{ held: Held; arrived: boolean }> {
  const readers = sides.map(({ config }) => balanceReader(config, io.reach));
  const held: Held = new Map();
  const enough = () => sides.some(({ config, most, canPay }) => canPay && (held.get(config) ?? -1n) >= most);
  /** Look once on every network. A look that could not be read is no news: not money, and not an empty wallet. */
  const look = async (): Promise<Array<bigint | undefined>> => {
    const seen = await Promise.all(readers.map((read) => read(address)));
    seen.forEach((units, i) => units !== undefined && held.set(sides[i]!.config, units));
    return seen;
  };
  await look();
  if (enough()) return { held, arrived: true };

  await sayWhereMoneyIs(address, sides, options, io);
  if (options.waitMinutes === 0) return { held, arrived: false };
  io.out('');
  io.out(`Waiting for it, for up to ${options.waitMinutes} minute${options.waitMinutes === 1 ? '' : 's'}${sides.length > 1 ? '. Money on either network is enough' : ''}. Ctrl-C ends the wait and nothing else.`);

  let interrupt!: () => void;
  const interrupted = new Promise<'interrupted'>((done) => (interrupt = () => done('interrupted')));
  process.on('SIGINT', interrupt);
  const now = () => (io.now?.() ?? new Date()).getTime();
  const began = now();
  const limit = options.waitMinutes * 60_000;
  try {
    for (let looks = 1; looks * LOOK_EVERY_MS <= limit && now() - began < limit; looks++) {
      let timer: NodeJS.Timeout | undefined;
      const passed = io.pause?.(LOOK_EVERY_MS) ?? new Promise<void>((done) => (timer = setTimeout(done, LOOK_EVERY_MS)));
      const ended = await Promise.race([passed, interrupted]);
      clearTimeout(timer);
      if (ended === 'interrupted') break;
      const seen = await look();
      if (enough()) return { held, arrived: true };
      const said = seen.map((units, i) => {
        const { network } = sides[i]!.config;
        const on = sides.length > 1 ? ` on ${titleOf(network.name)}` : '';
        return units === undefined ? `the chain could not be read just now${on}` : `the wallet holds ${money(units, network.token.decimals)} ${network.token.label}${on}`;
      });
      io.progress?.(`  ${new Date().toLocaleTimeString('en-GB')}  ${said.join(', ')}`);
    }
    return { held, arrived: false };
  } finally {
    process.off('SIGINT', interrupt);
    io.progress?.();
  }
}

/** A payment, and the settings of the network whose ledger has it. */
interface Recorded {
  payment: Payment;
  config: ServerConfig;
}

/** How the first payment stands, as the ledgers have it. */
type First =
  | ({ is: 'paid'; now: boolean; answer?: string } & Recorded)
  | ({ is: 'open' } & Recorded)
  /** `why` is a sentence. `next`: what would make it, or that nothing here should. */
  | { is: 'not made'; why: string; next: 'run this again' | 'fetch by hand' | 'nothing' };

const sameUrl = (a: string, b: string): boolean => (URL.parse(a)?.href ?? a) === (URL.parse(b)?.href ?? b);

class Unreadable extends Error {
  readonly ledger: string;
  constructor(ledger: string, message: string) {
    super(message);
    this.ledger = ledger;
  }
}

/**
 * The first payment, read from every ledger there is. One that is open in
 * either comes before anything else: its money may have moved. Throws
 * `Unreadable` if one of them cannot be read, for then nobody knows.
 */
function firstPaymentIn(sides: readonly Side[]): { open?: Recorded; completed?: Recorded; last?: Payment; attemptsUsed: boolean } {
  const each = sides.map(({ config }) => {
    try {
      return { config, ...intentStatus(Ledger.read(config.ledgerPath, config.network), FIRST_PAYMENT) };
    } catch (error) {
      throw new Unreadable(config.ledgerPath, (error as Error).message);
    }
  });
  const open = each.find((one) => one.open !== undefined);
  const completed = each.find((one) => one.completed !== undefined);
  const lasts = each.flatMap(({ payments }) => payments.slice(-1)).sort((a, b) => Date.parse(a.history[0]!.at) - Date.parse(b.history[0]!.at));
  return {
    ...(open ? { open: { payment: open.open!, config: open.config } } : {}),
    ...(completed ? { completed: { payment: completed.completed!, config: completed.config } } : {}),
    ...(lasts.length > 0 ? { last: lasts.at(-1)! } : {}),
    attemptsUsed: each.some(({ next }) => next === 'attempts-used'),
  };
}

/**
 * Make the first payment, once. What is on record decides: a payment that
 * completed is not asked about again, and one that is open goes back to
 * `fetch` under its own name and URL, which asks the chain and sends nothing.
 * With two networks `fetch` holds both ledgers, and pays from the wallet
 * that can.
 */
async function payOnce(url: string, most: string, place: Place, sides: readonly Side[], io: SetupIo): Promise<First> {
  let content = '';
  const said: string[] = [];
  let thrown: unknown;
  try {
    await runFetch([url, '--max', most, '--intent', FIRST_PAYMENT, '--profile', place.profile], { ...io, out: (line) => (content ||= line), err: (line) => said.push(line) });
  } catch (error) {
    // Whatever went wrong, only the ledger says whether something was sent.
    thrown = error;
  }
  let after;
  try {
    after = firstPaymentIn(sides);
  } catch (error) {
    const { ledger } = error as Unreadable;
    return { is: 'not made', why: `The ledger ${ledger} cannot be read, so whether something was paid is not known. Do not pay again. Check it with: npx @withanchor/cli ledger check ${ledger}`, next: 'nothing' };
  }
  if (after.open) return { is: 'open', ...after.open };
  if (after.completed) return { is: 'paid', ...after.completed, now: true, ...(content.trim() === '' ? {} : { answer: plain(content.trim().split(/\r?\n/)[0]!, 160) }) };
  const reason = thrown === undefined ? (said[0] ?? 'nothing was said').replace(/^fetch: (?:not paid \([a-z_]+\): )?/, '') : `it could not go on (${plain((thrown as Error).message)})`;
  for (const line of said.slice(1)) io.err(plain(line, 400));
  return { is: 'not made', why: `${plain(reason, 300)}${/[.!?]$/.test(reason) ? '' : '.'}`, next: after.attemptsUsed ? 'fetch by hand' : 'run this again' };
}

/** Run `withanchor setup ...`. Returns the exit code. */
export async function runSetup(args: string[], io: SetupIo): Promise<number> {
  /** What this run did. Empty at the end of a run that found everything in place. */
  const did: string[] = [];
  if (args.includes('--help') || args.includes('-h')) {
    io.out(USAGE);
    return 0;
  }
  try {
    const options = parse(args);
    // ---- 1. Checks. Nothing is asked or written before all of them.
    if (!io.terminal || !io.line) {
      io.err('setup: this needs a person at a terminal. A passphrase is typed there, and is taken from nowhere else. Nothing was made');
      return 2;
    }
    if (!io.signerProcess) throw new Stop('the signer cannot be started from here');
    const now = () => io.now?.() ?? new Date();
    const place = locate(options, io);
    const { second, adds, joins } = place;
    const places = placesOf(place);
    if (second === undefined && halfMadeForTwo(place.dir)) {
      // The signer would refuse this, in its own window. A person is told here, before one opens.
      throw new Stop(
        `an earlier setup for two test networks stopped part-way, and this one is for ${titleOf(place.network.name)} only. It is left as it is, and nothing was made. ` +
          `First run "npx @withanchor/cli setup" with no --network, and type "${START_AGAIN}" when it asks: what was half made is moved aside. Go on with that setup, or leave it when it asks for the passphrase, and then run this one again`,
      );
    }
    const noKeystore = `${join(place.dir, KEYSTORE_FILE)} is not there`;
    let keystore = halfMadeSetup(place.dir) ? undefined : keystoreIn(place.dir);
    if (keystore === undefined && existsSync(join(place.dir, JOURNAL_FILE)) && !existsSync(join(place.dir, SETUP_NOTE_FILE))) {
      throw new Stop(`${noKeystore}, and ${join(place.dir, JOURNAL_FILE)} is: the count of a keystore that is gone. Put that keystore back, or move the count away yourself. Nothing was made`);
    }
    if (keystore === undefined && adds !== undefined) {
      throw new Stop(`the setup for ${titleOf(place.network.name)} is not whole: ${noKeystore}. Run "npx @withanchor/cli setup" first, and then this again. Nothing was made`);
    }
    const openThere = joins === undefined ? 0 : await joinable(joins, place, keystore);
    if (second !== undefined && (adds !== undefined || joins !== undefined)) {
      try {
        assertPair([{ path: place.ledgerPath, network: place.network }, { path: second.ledgerPath, network: second.network }]);
      } catch (error) {
        throw new Stop(`${(error as Error).message}${error instanceof PairedLedger ? '' : '.'} ${adds === undefined ? 'Nothing was made' : 'The settings are as they were, for one network'}`);
      }
    }
    const rules = places.map((at) => ({ place: at, rule: (keystore === undefined ? { is: 'none' } : ruleOf(at, keystore.ruleKey, now())) as Rule }));
    /** The rules this run is about. With both networks set up, `--network` says whose. A first run makes both, whatever it says. */
    const meant = rules.filter((one) => keystore === undefined || options.network === undefined || one.place.network.name === options.network);
    const toSign = meant.filter(({ rule }) => rule.is !== 'in force' || options.newRule);
    if (keystore !== undefined && toSign.length > 0) {
      checkRuleKey(place, keystore.ruleKey, `Your wallet ${keystore.address} is left as it is`);
    }

    // The port: this keystore's own signer, nobody's, or somebody else's.
    let info = await ownSignerAt(place, keystore, io);

    // ---- 2 and 3. The rule, or one for each network, the keys and the signer.
    const newKeys = keystore === undefined;
    if (keystore !== undefined) {
      io.out(`Your wallet ${keystore.address} is there already, and is kept.`);
      if (joins !== undefined) {
        io.out(`Your earlier setup for ${titleOf(second!.network.name)}, ${joins.settingsPath}, becomes a part of this one: its rule and its ledger go on being used.`);
        if (openThere > 0) io.out(`${openThere === 1 ? 'One payment in its ledger is' : `${openThere} payments in its ledger are`} open. The payment server asks the chain what became of ${openThere === 1 ? 'it' : 'them'}, and never pays for ${openThere === 1 ? 'it' : 'them'} again.`);
      }
      for (const { place: at, rule } of meant) {
        if (rule.is === 'ended') io.out(`Its rule ${plain(rule.policy.id, 60)} ended on ${day(rule.policy.expiresAt)}, so nothing more is paid under it.`);
        if (rule.is === 'of no use') io.out(`The rule in ${at.rulePath} cannot be used: ${rule.why}. It is kept under another name when a new one is signed.`);
        if (rule.is === 'in force' && options.termsGiven && !options.newRule) io.out(`Its rule ${plain(rule.policy.id, 60)} is in force, so what you gave for a rule is not used. To sign another, add --new-rule.`);
      }
      io.out('');
    }
    let chosen: [Chosen, ...Chosen[]] | undefined;
    let lasts = '';
    if (toSign.length > 0) {
      const each = toSign.map(({ place: at }) => ({ place: at, number: nextNumber(at) }));
      // In a window of its own the signer says the rules briefly, so there they are always shown whole here.
      const { policies, terms } = await chooseRules(options, each, newKeys && io.signerProcess.platform !== 'win32', io);
      const [one, ...more] = each.map((choosing, i): Chosen => ({ ...choosing, policy: policies[i]! }));
      chosen = [one!, ...more];
      lasts = terms.lasts;
      if (!newKeys) sayOnTop(rules.map(({ place: at, rule }) => ({ place: at, rule, policy: chosen!.find((next) => next.place === at)?.policy })), keystore!.ruleKey, now(), io);
    }
    if (newKeys) {
      const made = await firstRun(chosen!, lasts, options, place, io);
      ({ info, keystore } = made);
      did.push('keys', 'rule', 'signer');
    }
    const wallet = keystore!;

    // ---- 4. Settings. Before a later rule, which is signed to where they say. The lines for a network that is added come after its rule.
    if (place.settingsText !== undefined) {
      mkdirSync(dirname(place.settingsPath), { recursive: true, mode: 0o700 });
      writeFileSync(place.settingsPath, place.settingsText, { flag: 'wx' });
      did.push('settings');
    }

    if (!newKeys && chosen !== undefined) {
      const named = (at: RulePlace) => (adds !== undefined ? ['--out', at.rulePath, '--public-key', at.publicKeyPath] : ['--profile', place.profile, ...(second === undefined ? [] : ['--network', at.network.name])]);
      const [one, ...more] = chosen.map(({ place: at, policy }): Shown => ({ place: at, policy, settings: named(at) }));
      const { code, unsigned } = await signAllAsShown([one!, ...more], wallet.ruleKey, io, { settingsFollow: adds !== undefined });
      if (unsigned !== undefined) io.err(`setup: the rule for ${titleOf(unsigned[0]!.place.network.name)} was not signed. Run this again to sign it`);
      if (code !== 0) return code;
      io.out('');
      did.push('rule');
      io.wrote?.('rule');
    }
    if (!info) {
      const code = await runSignerProcess(['start', '--port', String(place.port)], { ...io, ...io.signerProcess });
      if (code !== 0) return code;
      info = await askedAt(place.url);
      if (!info) throw new Stop(`the signer at ${place.url} does not answer any more. Run this again`);
      did.push('signer');
    }
    checkSigner(info, wallet, place);

    // What is on disk is what was asked for, under the key the signer obeys.
    const standing = places.map((at) => ({ place: at, rule: ruleOf(at, wallet.ruleKey, now()) }));
    for (const { place: at, rule } of standing) {
      if (!meant.some((one) => one.place === at)) continue;
      checkStanding(at, rule, chosen?.find((one) => one.place === at)?.policy, `policy show${second === undefined || adds !== undefined ? '' : ` --network ${at.network.name}`}`);
    }

    // The second network's lines, last of all that adding it writes.
    if (second !== undefined && adds !== undefined) {
      const ignorePath = join(resolve(io.cwd), '.gitignore');
      if (existsSync(join(resolve(io.cwd), '.git'))) {
        const { added } = ignore(ignorePath);
        if (added > 0) io.out(`ignored    ${ignorePath}: ${added} line${added === 1 ? '' : 's'} added, for files that Anchor makes`);
        io.wrote?.('ignore lines');
      }
      addSettings(place, second, adds, io);
      did.push('settings');
      io.out(`settings   ${place.settingsPath} names ${titleOf(second.network.name)} too. What was in it is as it was.`);
      io.out('');
      io.out('RESTART YOUR AGENT TOOL. A payment server that is running goes on with one network until then.');
      io.out(`Its entry must start this version, ${cliVersion()}. If an earlier version of Anchor wrote it, put it right first: npx @withanchor/cli mcp install <tool> --profile ${place.profile}`);
      if (joins !== undefined) io.out(`If an agent tool has an entry of its own for ${titleOf(second.network.name)}, with ${joins.settingsPath}, remove that entry. The two cannot run at one moment: they pay from one ledger.`);
    }
    const config = loadConfig(findSettings({ profile: place.profile }, io).settings);

    // ---- 5. The agent tool. Before the wait, so that the file is in place when the money comes. A run that made nothing asks nothing.
    let agent: { said: string; file?: string } = {
      said: adds === undefined ? `add one with: npx @withanchor/cli mcp install <tool> --profile ${place.profile}` : `restart it, if it has Anchor already. If not, add it with: npx @withanchor/cli mcp install <tool> --profile ${place.profile}`,
    };
    if (options.tool !== undefined || newKeys || place.settingsText !== undefined) {
      agent = await agentTool(options, place, io);
      if (agent.file !== undefined) did.push('agent');
    }

    // ---- 6 and 7. Money, then one payment: what the ledgers have of it decides what is left to do.
    const address = wallet.address as `0x${string}`;
    const sides = networksOf(config).map((one, i): Side => {
      const { rule } = standing[i]!;
      const cap = BigInt(unitsFromDecimal(MOST_FOR_FIRST_PAYMENT, one.network.token.decimals));
      const allowed = rule.is === 'in force' ? BigInt(rule.policy.maxPerPayment) : cap;
      return { config: one, most: cap < allowed ? cap : allowed, canPay: rule.is === 'in force' };
    });
    // Each side's own rule holds it to less. This is the most for whichever pays, as an amount of either token.
    const most = sides.map((side) => ({ units: side.most, said: decimalFromUnits(side.most.toString(), side.config.network.token.decimals) })).reduce((a, b) => (Number(a.said) >= Number(b.said) ? a : b)).said;
    let first: First;
    let held: Held = new Map();
    let before: ReturnType<typeof firstPaymentIn> | undefined;
    try {
      before = firstPaymentIn(sides);
    } catch (error) {
      first = { is: 'not made', why: `The ledger ${(error as Unreadable).ledger} cannot be read (${plain((error as Error).message)}).`, next: 'nothing' };
    }
    const earlier = before?.last?.request.resource;
    const sellerUrl = options.payUrl ?? earlier ?? ((io.testSeller ?? TEST_SELLER_URL) || undefined);
    if (before?.open) {
      // Its money may have moved. Nothing new is sent: its own name and URL are asked about again.
      first = await payOnce(before.open.payment.request.resource ?? '', most, place, sides, io);
      held = await readHeld(address, sides, io);
    } else if (before?.completed) {
      first = { is: 'paid', ...before.completed, now: false };
      held = await readHeld(address, sides, io);
      // Nothing is left to pay, so nothing is waited for. A wallet on a network that is new here is empty all the same.
      const fresh = adds === undefined ? undefined : sides[1]!;
      const has = fresh && held.get(fresh.config);
      if (fresh !== undefined && has !== undefined && has < fresh.most) {
        await sayWhereMoneyIs(address, [fresh], options, io);
        held = await readHeld(address, sides, io);
      }
    } else {
      const money = await waitForMoney(address, sides, options, io);
      if (before === undefined) first ??= { is: 'not made', why: 'The ledger cannot be read.', next: 'nothing' };
      else if (info.paused) first = { is: 'not made', why: 'The signer is paused and signs nothing. Lift that with: npx @withanchor/cli resume', next: 'run this again' };
      else if (!money.arrived) first = { is: 'not made', why: money.held.size === 0 ? 'What the wallet holds could not be read from the chain.' : 'There is no test money in the wallet yet.', next: 'run this again' };
      else if (sellerUrl === undefined) first = { is: 'not made', why: 'There is no test seller to pay yet.', next: 'run this again' };
      else if (earlier !== undefined && !sameUrl(earlier, sellerUrl)) {
        // One name is one purchase. Under another name this could one day be a second payment, so there is no other name.
        first = { is: 'not made', why: `This command makes one payment, and an earlier run tried it at ${plain(earlier)}, which was not paid.`, next: 'fetch by hand' };
      } else {
        io.out('');
        io.out(`Paying for ${plain(sellerUrl)}, once, with test money...`);
        first = await payOnce(sellerUrl, most, place, sides, io);
        if (first.is === 'paid') did.push('payment');
      }
      held = first!.is === 'not made' ? money.held : await readHeld(address, sides, io);
    }

    // ---- 8. What there is now.
    showEnd({ io, place, options, standing: standing.map((one, i) => ({ ...one, held: held.get(sides[i]!.config) })), address, first: first!, agent, did, paused: info.paused !== undefined, sellerUrl });
    return first!.is === 'open' ? 3 : 0;
  } catch (error) {
    if (error instanceof Usage) {
      io.err(`setup: ${error.message}`);
      io.err(USAGE);
      return 2;
    }
    if (error instanceof Stop) {
      io.err(`setup: ${error.message}`);
      return 1;
    }
    // Ctrl-C at a question. Before anything was made it is the command's ordinary end.
    if (error instanceof Interrupted && did.length > 0) {
      io.err(`setup: stopped. What was made stays${did.includes('signer') ? ', and the signer goes on' : ''}. Run "npx @withanchor/cli setup" again to go on from here`);
      return 1;
    }
    throw error;
  }
}

interface End {
  io: SetupIo;
  place: Place;
  options: Options;
  /** Each network: its rule as it stands, and what the wallet holds there. */
  standing: Array<{ place: RulePlace; rule: Rule; held: bigint | undefined }>;
  address: string;
  first: First;
  agent: { said: string; file?: string };
  did: string[];
  paused: boolean;
  sellerUrl: string | undefined;
}

/** The last screen: the files, the command for each step by hand, and then how things stand. */
function showEnd({ io, place, options, standing, address, first, agent, did, paused, sellerUrl }: End): void {
  const { second } = place;
  const line = (name: string, text: string) => io.out(`  ${name.padEnd(9)}${text}`);
  // The name of the settings, for a command that would not find them by itself: a second network's, or one run where a project has its own.
  const naming = place.profile !== DEFAULT_PROFILE || existsSync(resolve(io.cwd, '.env')) ? ` --profile ${place.profile}` : '';
  /** A rule in one line: what it allows, whom, and until when. */
  const allows = (at: RulePlace, rule: Rule): string => {
    const { decimals } = at.network.token;
    if (rule.is !== 'in force') return `none in force${rule.is === 'ended' ? `: ${plain(rule.policy.id, 60)} ended on ${day(rule.policy.expiresAt)}` : ''}. Sign one with: npx @withanchor/cli rule${naming} --network ${at.network.name}`;
    const { policy } = rule;
    const listed = policy.allowedDestinations;
    const who = policy.anySeller ? 'any seller' : listed.length === 1 ? `only ${listed[0]}` : `only ${listed.length} addresses`;
    return `${money(policy.maxPerPayment, decimals)} a payment, ${money(policy.maxTotal, decimals)} in all, ${who}, until ${day(policy.expiresAt)}${policy.approveAbove === undefined ? '' : `; asks you above ${money(policy.approveAbove, decimals)}`}`;
  };
  const holds = (at: RulePlace, held: bigint | undefined) => (held === undefined ? 'What it holds could not be read' : `Holds ${money(held, at.network.token.decimals)} ${at.network.token.label}`);

  // How things stand comes last, where the screen stops: what there is to read up on is above it.
  const port = place.port === DEFAULT_SIGNER_PORT ? '' : ` --port ${place.port}`;
  io.out('');
  io.out('The files:');
  const file = (path: string, what: string) => {
    // As this system writes a path: the settings keep theirs with forward slashes, and one list reads better in one way.
    if (existsSync(path)) io.out(`  ${normalize(path)}\n      ${what}`);
  };
  const on = (at: RulePlace) => (second === undefined ? '' : ` on ${titleOf(at.network.name)}`);
  file(join(place.dir, KEYSTORE_FILE), 'your wallet, sealed under your passphrase');
  file(join(place.dir, RULE_KEY_FILE), 'the key that signs rules, sealed too');
  file(join(place.dir, JOURNAL_FILE), 'the signer\'s count of what it signed');
  file(join(place.dir, LOG_FILE), 'what the signer did');
  file(place.settingsPath, 'the settings. No key is in them');
  for (const { place: at } of standing) file(at.rulePath, `the signed rule${on(at)}`);
  file(place.publicKeyPath, `the public key ${second === undefined ? 'it is' : 'both are'} checked with`);
  for (const { place: at } of standing) file(at.ledgerPath, `every payment${on(at)}`);
  if (second !== undefined && standing.some(({ place: at }) => existsSync(at.ledgerPath))) io.out('      The two ledgers belong together, each with the .pair file beside it. Move or copy them together');
  if (agent.file !== undefined) file(agent.file, 'your agent tool\'s, with an entry for Anchor');

  io.out('');
  io.out('Each step by hand:');
  const network = place.network.name === INIT_NETWORK ? '' : '   (writes Base Sepolia; change ANCHOR_NETWORK)';
  const byHand = ({ place: at, rule }: End['standing'][number]) => {
    const { maxPerPayment, maxTotal, anySeller } = rule.is === 'in force' || rule.is === 'ended' ? rule.policy : { maxPerPayment: '<units>', maxTotal: '<units>', anySeller: true };
    return `policy create${naming}${second === undefined ? '' : ` --network ${at.network.name}`} --asset ${at.network.token.label} --max-per-payment ${maxPerPayment} --max-total ${maxTotal} ${anySeller ? '--any-seller' : '--destination <address>'} --expires-in 7d --id pol_${at.network.name}-<next number>`;
  };
  for (const [what, command] of [
    ['keys and settings', `init${place.profile === DEFAULT_PROFILE ? '' : ` --profile ${place.profile}`}${second === undefined ? network : `   (writes ${titleOf(INIT_NETWORK)}; the other network is the ANCHOR_SECOND_ lines)`}`],
    ...standing.map((one, i) => [i === 0 ? (second === undefined ? 'a rule' : 'a rule for each') : '', byHand(one)] as const),
    ['the signer', `signer${port}`],
    ['an agent tool', `mcp install <tool>${naming}`],
    ['test money', `wallet --wait${naming}`],
    ['a payment', `fetch <url> --max ${MOST_FOR_FIRST_PAYMENT}${naming}`],
    ['how it stands', `status${naming}`],
  ] as const) {
    io.out(`  ${what.padEnd(18)} npx @withanchor/cli ${command}`);
  }

  io.out('');
  io.out(did.length === 0 ? 'Everything is set up already. Nothing was changed.' : 'Done.');
  if (second === undefined) {
    const { rule, held } = standing[0]!;
    line('wallet', `${address}  ${titleOf(place.network.name)}, test money. ${holds(place, held)}`);
    line('rule', allows(place, rule));
  } else {
    const names = standing.map(({ place: at }) => titleOf(at.network.name));
    const wide = Math.max(...names.map((name) => name.length)) + 2;
    line('wallet', `${address}  one address on both networks, test money`);
    for (const [i, { place: at, held }] of standing.entries()) {
      const fill = protocolOf(at.network) === 'mpp' ? `npx @withanchor/cli wallet --faucet --network ${at.network.name}${naming}` : `${FAUCET_URL}, choosing ${names[i]} and ${at.network.token.label}`;
      line('', `${names[i]!.padEnd(wide)}${held === 0n ? `EMPTY. Fill it ${protocolOf(at.network) === 'mpp' ? 'with' : 'at'}: ${fill}` : holds(at, held)}`);
    }
    for (const [i, { place: at, rule }] of standing.entries()) line(i === 0 ? 'rules' : '', `${names[i]!.padEnd(wide)}${allows(at, rule)}`);
    const inForce = standing.flatMap(({ place: at, rule }) => (rule.is === 'in force' ? [{ network: at.network, units: BigInt(rule.policy.maxTotal) }] : []));
    if (inForce.length > 1) line('', `Together they allow up to ${inAll(inForce)}`);
  }
  line('signer', paused ? 'PAUSED: it signs nothing. Lift that with: npx @withanchor/cli resume' : `running until you restart this computer. Stop: ${stopCommand(place.port)}`);
  const amount = ({ config: { network }, payment }: Recorded) => `${money(payment.request.amount, network.token.decimals)} ${network.token.label}`;
  if (first.is === 'paid') {
    const { request, history, delivered } = first.payment;
    const url = request.resource ?? '';
    const to = url !== '' && url === (io.testSeller ?? TEST_SELLER_URL) ? "Anchor's test seller" : plain(URL.parse(url)?.host ?? request.destination, 80);
    const answered = first.now ? (first.answer === undefined ? (delivered ? 'It answered' : 'Its answer did not arrive') : `It answered: "${first.answer}"`) : `That was on ${day(history.at(-1)!.at)}, and it is made once`;
    // Over MPP the amount on record holds the most the network fee could come to, where the buyer pays it. What it came to is on the chain.
    const most = protocolOf(first.config.network) === 'mpp' ? '. That amount is the most it could cost, with any network fee' : '';
    line('paid', `${amount(first)} to ${to}${second === undefined ? '' : `, from your ${titleOf(first.config.network.name)} wallet`}. ${answered}${most}`);
  } else if (first.is === 'open') {
    line('payment', `sent${second === undefined ? '' : ` from your ${titleOf(first.config.network.name)} wallet`}, and not confirmed yet: ${amount(first)}. Do not pay again. Run this command again later: it sends nothing, and says what the chain shows`);
  } else {
    line('payment', `NOT MADE. ${first.why}`);
    if (first.next === 'fetch by hand') line('', `Pay for something by itself with: npx @withanchor/cli fetch ${sellerUrl === undefined ? '<url>' : `"${plain(sellerUrl, 2000)}"`} --max ${MOST_FOR_FIRST_PAYMENT}${naming}`);
    if (first.next === 'run this again') {
      const network = place.profile === DEFAULT_PROFILE ? '' : ` --network ${place.network.name}`;
      line('', `Make it later with: npx @withanchor/cli setup${network}${options.payUrl !== undefined ? ` --pay-url "${plain(options.payUrl, 2000)}"` : sellerUrl === undefined ? ' --pay-url <url>' : ''}`);
      if (sellerUrl === undefined) {
        const sold = standing.map(({ place: at }) => `over ${protocolOf(at.network) === 'mpp' ? 'MPP' : 'x402'} on ${titleOf(at.network.name)}`).join(' or ');
        line('', `<url> is anything sold ${sold} for ${MOST_FOR_FIRST_PAYMENT} ${standing.map(({ place: at }) => at.network.token.label).join(' or ')} or less`);
      }
    }
  }
  line('agent', agent.said);
  io.out('');
  io.out(`After a restart:  npx @withanchor/cli signer${port}   (asks for your passphrase${options.twoPassphrases ? ' for the wallet' : ''})`);
  io.out(`Keep two things:  your passphrase${options.twoPassphrases ? 's' : ''}, and a copy of ${join(place.dir, KEYSTORE_FILE)}`);
  // A setup for one network, run again with nothing said of a network: how to have the other too.
  const other = testNetworks().find(({ name }) => name !== place.network.name);
  if (second === undefined && options.network === undefined && place.profile === DEFAULT_PROFILE && other !== undefined) {
    io.out(`${titleOf(other.name)} too:  npx @withanchor/cli setup --network ${other.name}   (adds that network: a rule and a ledger of its own, the same wallet address)`);
  }
}
