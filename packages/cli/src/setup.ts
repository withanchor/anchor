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
 * The first payment has one name for good, `FIRST_PAYMENT`. The ledger, and
 * not this file, is what keeps it from being made twice: one that is open is
 * asked about and never sent again, and one that completed is only reported.
 *
 * Test networks only. Nothing here leads to a wallet or a rule for real funds.
 */
import { existsSync, mkdirSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { decimalFromUnits, intentStatus, Ledger, unitsFromDecimal, type Payment, type Policy } from '@withanchor/core';
import { loadConfig, protocolOf, SECOND_SETTINGS, type ServerConfig } from '@withanchor/mcp';
import { MPP_NETWORKS, type MppNetwork } from '@withanchor/mpp';
import {
  DEFAULT_SIGNER_PORT, halfMadeSetup, Interrupted, JOURNAL_FILE, KEYSTORE_FILE, LOG_FILE, portRefusal, portTaken, RULE_KEY_FILE, SETUP_NOTE_FILE, SIGNER_HOST, signerIn,
  stateDir, stopCommand, type SignerInfo,
} from '@withanchor/signer';
import { NETWORKS } from '@withanchor/x402';
import { runFetch, type FetchIo } from './fetch.ts';
import { FAUCET_URL, INIT_LEDGER, INIT_NETWORK, profileSettings, type InitIo } from './init.ts';
import { AGENT_TOOLS, planEntry, runMcp, serverCommand, type McpIo } from './mcp.ts';
import { DEFAULT_PROFILE, findSettings, PROFILE_SETTINGS, profileDir, type FoundSettings } from './settings.ts';
import {
  checkRuleKey, chooseRule, day, DEFAULT_RULE, keystoreIn, money, nextNumber, onTopLines, plain, ruleOf, same, signAsShown, stillObeyed, Stop, TERM_OPTIONS, TERM_USAGE, titleOf, Usage, withGiven, type GivenTerms, type Keystore,
  type Rule, type RulePlace, type Terms,
} from './rule-terms.ts';
import { askedAt, runSignerProcess, untilServing, WINDOW_TITLE, type SignerProcessIo } from './signer-process.ts';
import { cliVersion } from './version.ts';
import { askTempoFaucet, balanceReader, TEMPO_FAUCET_PAGE } from './wallet.ts';

/**
 * The project's own test seller (examples/test-seller), as the whole URL to
 * pay for. Empty until it is deployed: `setup` then makes no payment unless
 * it is given `--pay-url`, and says so.
 */
export const TEST_SELLER_URL = '';
/** The name of the first payment, for good. One name is one purchase, however often `setup` is run. */
export const FIRST_PAYMENT = 'setup-first-payment';
/** The most the first payment may cost, in whole tokens. */
const MOST_FOR_FIRST_PAYMENT = '0.01';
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

The rule. Enter takes ${DEFAULT_RULE.perPayment} a payment, ${DEFAULT_RULE.total} in all, for 7 days, to any seller:
${TERM_USAGE}
  --new-rule                     sign a new rule though one is in force

The rest:
  --network <name>               ${testNetworks().map((network) => network.name).join(' or ')}. Default: ${INIT_NETWORK}
  --tool <name>                  the agent tool to add Anchor to, or ${OWN_CODE}, or ${SKIP}
                                 (${AGENT_TOOLS.slice(0, 5).map((tool) => tool.id).join(', ')},
                                 ${AGENT_TOOLS.slice(5).map((tool) => tool.id).join(', ')})
  --pay-url <url>                what the test payment buys. Never more than ${MOST_FOR_FIRST_PAYMENT}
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
        if (!testNetworks().some((network) => network.name === value)) throw new Usage(`--network must be a test network: ${testNetworks().map((network) => network.name).join(' or ')}`);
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
function toolNamed(typed: string): string | undefined {
  const ids = [...AGENT_TOOLS.map((tool) => tool.id), OWN_CODE, SKIP];
  const answer = typed.trim().toLowerCase();
  if (/^\d{1,2}$/.test(answer)) return ids[Number(answer) - 1];
  return ids.find((id) => id === answer);
}

/** Settings that a terminal's environment would lay over the ones written here. With one of them set, what is set up is not what the commands would use. */
const IN_THE_WAY = ['ANCHOR_NETWORK', 'POLICY_FILE', 'POLICY_PUBLIC_KEY_FILE', 'LEDGER_PATH', 'ANCHOR_SIGNER_URL', 'EVM_PRIVATE_KEY', 'EVM_PRIVATE_KEY_MAINNET', ...SECOND_SETTINGS];

/** Where everything is, or will be. */
interface Place extends RulePlace {
  profile: string;
  settingsPath: string;
  /** What the settings file will hold. Undefined: one is there, and is left as it is. */
  settingsText?: string;
  port: number;
  url: string;
}

function settingsIn(profile: string, io: SetupIo): { found: FoundSettings; config: ServerConfig } | undefined {
  if (!existsSync(join(profileDir(profile, io.env), PROFILE_SETTINGS))) return undefined;
  const found = findSettings({ profile }, io);
  return { found, config: loadConfig(found.settings) };
}

/** Find what is there. A second test network has a profile named for it, since the default profile is the first one's. */
function locate(options: Options, io: SetupIo): Place {
  const set = IN_THE_WAY.filter((name) => io.env[name]);
  if (set.length > 0) {
    throw new Stop(`${set.join(' and ')} ${set.length === 1 ? 'is' : 'are'} set in this terminal's environment, and would win over the settings made here. Nothing was made. Run this in a terminal where ${set.length === 1 ? 'it is' : 'they are'} not set`);
  }
  let standard: ReturnType<typeof settingsIn>;
  let named: ReturnType<typeof settingsIn>;
  let profile = DEFAULT_PROFILE;
  let network = options.network ?? INIT_NETWORK;
  try {
    standard = settingsIn(DEFAULT_PROFILE, io);
    network = options.network ?? standard?.config.network.name ?? INIT_NETWORK;
    if (standard?.config.network.name !== network) {
      named = settingsIn(network, io);
      if (standard !== undefined || named !== undefined) profile = network;
    }
  } catch (error) {
    throw new Stop(`${(error as Error).message}. Nothing was made`);
  }
  const have = profile === DEFAULT_PROFILE ? standard : named;
  const folder = profileDir(profile, io.env);
  const settingsPath = join(folder, PROFILE_SETTINGS);
  if (have !== undefined && have.config.network.name !== network) {
    throw new Stop(`${settingsPath} names the network ${have.config.network.name}, and not ${network}. It is left as it is, and nothing was made`);
  }
  const portOf = (config: ServerConfig | undefined) => (config === undefined ? undefined : Number(new URL(config.signerUrl).port || 80));
  // One signer serves both test networks, so a second profile names the port the first one does.
  const port = portOf(have?.config) ?? options.port ?? portOf(standard?.config) ?? DEFAULT_SIGNER_PORT;
  if (options.port !== undefined && options.port !== port) {
    throw new Stop(`your settings, ${settingsPath}, say that the signer is at port ${port}, and that file is left as it is. Nothing was made. To use another port, change its line ANCHOR_SIGNER_URL yourself to http://${SIGNER_HOST}:${options.port}, and run this again`);
  }
  const at = (path: string) => (isAbsolute(path) ? path : resolve(folder, path));
  let settingsText: string | undefined;
  if (have === undefined) {
    try {
      settingsText = profileSettings(folder, profile, network, port);
    } catch (error) {
      throw new Stop(`${(error as Error).message}. Nothing was made`);
    }
  }
  return {
    network: testNetworks().find((one) => one.name === network)!,
    profile,
    settingsPath,
    ...(settingsText === undefined ? {} : { settingsText }),
    rulePath: have ? at(have.config.policyFile) : join(folder, 'policy.json'),
    publicKeyPath: have ? at(have.config.publicKeyFile) : join(folder, 'public-key.pem'),
    ledgerPath: have ? at(have.config.ledgerPath) : join(folder, INIT_LEDGER),
    port,
    url: `http://${SIGNER_HOST}:${port}`,
    dir: stateDir(io.env),
  };
}

/** A name of its own for a file that is moved out of the way, as `policy create` names what it replaces. */
function asideName(path: string, now: Date): string {
  const stamp = now.toISOString().replace(/\.\d{3}Z$/, 'Z').replaceAll(':', '-');
  let target = `${path}.replaced-${stamp}`;
  for (let n = 2; existsSync(target); n++) target = `${path}.replaced-${stamp}-${n}`;
  return target;
}

/**
 * The signer's first run: it makes both keys, signs this rule and goes on as
 * the signer. What was typed there is not known here.
 */
async function firstRun(policy: Policy, lasts: string, number: number, options: Options, place: Place, io: SetupIo): Promise<{ info: SignerInfo; keystore: Keystore }> {
  const process = io.signerProcess!;
  const windows = process.platform === 'win32';
  const args = [
    'first-run', '--network', place.network.name, '--max-per-payment', policy.maxPerPayment, '--max-total', policy.maxTotal, '--expires-in', lasts,
    ...(policy.anySeller ? ['--any-seller'] : []), ...policy.allowedDestinations.flatMap((address) => ['--destination', address]),
    ...(policy.approveAbove === undefined ? [] : ['--approve-above', policy.approveAbove]),
    '--rule', place.rulePath, '--public-key', place.publicKeyPath, '--rule-number', String(number),
    ...(options.twoPassphrases ? ['--two-passphrases'] : []),
    '--dir', place.dir, '--port', String(place.port), '--lasting',
  ];
  // The window on Windows is opened from this folder, so it is there first. Nothing is in it yet.
  mkdirSync(place.dir, { recursive: true, mode: 0o700 });

  // A rule with no keystore is one that no signer obeys. A first run replaces nothing, so it goes to another name; beside a setup that stopped it is a part of that setup, and the signer's to move.
  const moved: Array<[string, string]> = [];
  if (!existsSync(join(place.dir, SETUP_NOTE_FILE))) {
    for (const path of [place.rulePath, place.publicKeyPath]) {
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
    throw new Stop('a window cannot be opened for the signer: a path it needs holds a character that a command line cannot carry safely. Nothing was made. Set up by hand instead, beginning with: npx @withanchor/cli init');
  }
  if (windows) io.out(`A window named "${WINDOW_TITLE}" is open. It shows this rule again. Type your new passphrase there, and not here.`);
  const whole = (info: SignerInfo): boolean => {
    try {
      return !existsSync(join(place.dir, SETUP_NOTE_FILE)) && same(keystoreIn(place.dir)?.address ?? '', info.address);
    } catch {
      return false;
    }
  };
  const answer = await untilServing(started, place.url, whole, windows);
  if (answer === 'interrupted' || 'ended' in answer) {
    const how = answer !== 'interrupted' ? (windows ? 'the signer\'s window was closed, or said why it could not go on' : 'the signer did not start; it said why above') : windows ? `not waiting any more. If the window named "${WINDOW_TITLE}" is still open, close it` : 'stopped';
    throw new Stop(`${how}. ${nothingMade() ? 'Nothing was made' : 'What was made stays. Run "npx @withanchor/cli setup" again: it goes on from there, or offers to start again'}`);
  }
  for (const [path, aside] of moved) io.out(`moved      ${path}, which no signer here obeys, to ${aside}`);
  return { info: answer, keystore: keystoreIn(place.dir)! };
}

/** Whether what answers is this keystore's signer, for this network. Anything else is said, and nothing goes on. */
function checkSigner(info: SignerInfo, keystore: Keystore, place: Place): void {
  const wrong = !same(info.address, keystore.address)
    ? 'signs for another wallet than your keystore\'s'
    : info.realFunds
      ? 'says that it holds real funds'
      : info.ruleKey !== keystore.ruleKey
        ? 'obeys another rule key than your keystore names'
        : !info.networks.includes(place.network.id)
          ? `does not sign on ${titleOf(place.network.name)}`
          : undefined;
  if (wrong !== undefined) throw new Stop(`the signer at ${place.url} ${wrong}. Nothing goes on with it. End it with: ${stopCommand(place.port)}`);
}

/** The lines that say how to pay from a program of the person's own. */
const ownCode = (place: Place): string[] => [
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
async function agentTool(options: Options, place: Place, io: SetupIo): Promise<{ said: string; file?: string }> {
  const byHand = `npx @withanchor/cli mcp install ${options.tool !== undefined && AGENT_TOOLS.some((tool) => tool.id === options.tool) ? options.tool : '<tool>'} --profile ${place.profile}`;
  let choice = options.tool === undefined ? undefined : toolNamed(options.tool);
  if (choice === undefined) {
    io.out('');
    io.out('Which agent tool will pay with Anchor?');
    io.out('');
    AGENT_TOOLS.forEach((tool, index) => io.out(`  ${String(index + 1).padStart(2)}  ${tool.title.split(' (')[0]}`));
    io.out(`  ${AGENT_TOOLS.length + 1}  my own code`);
    io.out(`  ${AGENT_TOOLS.length + 2}  none now`);
    io.out('');
    while (choice === undefined) {
      const answer = await io.line!('Its number, or Enter for none now: ');
      choice = answer.trim() === '' ? SKIP : toolNamed(answer);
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

/** Wait until the wallet holds enough for the test payment. Returns what it holds, as last read. */
async function waitForMoney(address: `0x${string}`, enough: bigint, config: ServerConfig, options: Options, io: SetupIo): Promise<{ held: bigint | undefined; arrived: boolean }> {
  const look = balanceReader(config, io.reach);
  const { network } = config;
  let held = await look(address);
  if (held !== undefined && held >= enough) return { held, arrived: true };

  io.out('');
  io.out('Your wallet needs test money. It is free, and worth nothing.');
  io.out('');
  if (protocolOf(network) === 'mpp') {
    const why = options.waitMinutes === 0 ? 'nothing waits for it' : await askTempoFaucet(network as MppNetwork, address, io.reach);
    io.out(`  your wallet  ${address}`);
    io.out(why === undefined ? `  Tempo's faucet was asked to send it test ${network.token.label}.` : `  Tempo's faucet was not asked: ${why}. Its page: ${TEMPO_FAUCET_PAGE}`);
  } else {
    io.out(`  1  open    ${FAUCET_URL}`);
    io.out(`  2  choose  ${titleOf(network.name)}, and ${network.token.label}`);
    io.out(`  3  paste   ${address}`);
  }
  if (options.waitMinutes === 0) return { held, arrived: false };
  io.out('');
  io.out(`Waiting for it, for up to ${options.waitMinutes} minute${options.waitMinutes === 1 ? '' : 's'}. Ctrl-C ends the wait and nothing else.`);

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
      // A look that could not be read is no news: not money, and not an empty wallet.
      const seen = await look(address);
      if (seen !== undefined) held = seen;
      if (held !== undefined && held >= enough) return { held, arrived: true };
      io.progress?.(`  ${new Date().toLocaleTimeString('en-GB')}  ${seen === undefined ? 'the chain could not be read just now' : `the wallet holds ${money(seen, network.token.decimals)} ${network.token.label}`}`);
    }
    return { held, arrived: false };
  } finally {
    process.off('SIGINT', interrupt);
    io.progress?.();
  }
}

/** How the first payment stands, as the ledger has it. */
type First =
  | { is: 'paid'; payment: Payment; now: boolean; answer?: string }
  | { is: 'open'; payment: Payment }
  /** `why` is a sentence. `next`: what would make it, or that nothing here should. */
  | { is: 'not made'; why: string; next: 'run this again' | 'fetch by hand' | 'nothing' };

const sameUrl = (a: string, b: string): boolean => (URL.parse(a)?.href ?? a) === (URL.parse(b)?.href ?? b);

const firstPaymentIn = (config: ServerConfig) => intentStatus(Ledger.read(config.ledgerPath, config.network), FIRST_PAYMENT);

/**
 * Make the first payment, once. What is on record decides: a payment that
 * completed is not asked about again, and one that is open goes back to
 * `fetch` under its own name and URL, which asks the chain and sends nothing.
 */
async function payOnce(url: string, most: string, place: Place, config: ServerConfig, io: SetupIo): Promise<First> {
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
    after = firstPaymentIn(config);
  } catch {
    return { is: 'not made', why: `The ledger ${config.ledgerPath} cannot be read, so whether something was paid is not known. Do not pay again. Check it with: npx @withanchor/cli ledger check ${config.ledgerPath}`, next: 'nothing' };
  }
  if (after.completed) return { is: 'paid', payment: after.completed, now: true, ...(content.trim() === '' ? {} : { answer: plain(content.trim().split(/\r?\n/)[0]!, 160) }) };
  if (after.open) return { is: 'open', payment: after.open };
  const reason = thrown === undefined ? (said[0] ?? 'nothing was said').replace(/^fetch: (?:not paid \([a-z_]+\): )?/, '') : `it could not go on (${plain((thrown as Error).message)})`;
  for (const line of said.slice(1)) io.err(plain(line, 400));
  return { is: 'not made', why: `${plain(reason, 300)}${/[.!?]$/.test(reason) ? '' : '.'}`, next: after.next === 'attempts-used' ? 'fetch by hand' : 'run this again' };
}

/** Run `withanchor setup ...`. Returns the exit code. */
export async function runSetup(args: string[], io: SetupIo): Promise<number> {
  /** What this run did. Empty at the end of a run that found everything in place. */
  const did: string[] = [];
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
    const { network } = place;
    const { token } = network;
    const noKeystore = `${join(place.dir, KEYSTORE_FILE)} is not there`;
    let keystore = halfMadeSetup(place.dir) ? undefined : keystoreIn(place.dir);
    if (keystore === undefined && existsSync(join(place.dir, JOURNAL_FILE)) && !existsSync(join(place.dir, SETUP_NOTE_FILE))) {
      throw new Stop(`${noKeystore}, and ${join(place.dir, JOURNAL_FILE)} is: the count of a keystore that is gone. Put that keystore back, or move the count away yourself. Nothing was made`);
    }
    const rule: Rule = keystore === undefined ? { is: 'none' } : ruleOf(place, keystore.ruleKey, now());
    const signRule = keystore === undefined || rule.is !== 'in force' || options.newRule;
    if (keystore !== undefined && signRule) {
      checkRuleKey(place, keystore.ruleKey, `Your wallet ${keystore.address} is left as it is`);
    }

    // The port: this keystore's own signer, nobody's, or somebody else's.
    let info = await askedAt(place.url);
    const elsewhere = place.settingsText === undefined ? `, once ANCHOR_SIGNER_URL in ${place.settingsPath} names it` : '';
    if (info && !(keystore !== undefined && same(info.address, keystore.address) && !info.realFunds)) {
      throw new Stop(`another signer is at ${place.url}: it signs as ${plain(info.address, 60)} (${info.realFunds ? 'a wallet for REAL FUNDS' : 'a test wallet'}). It is left running, and nothing was made. Give this one another port with --port <n>${elsewhere}`);
    }
    if (!info) {
      const holding = await signerIn(place.dir).catch((error: Error) => error);
      if (holding) throw new Stop(`${holding.message}. Nothing was made`);
      if (await portTaken(place.port)) {
        throw new Stop(`${portRefusal(place.port)}${elsewhere}. Nothing was made${io.signerProcess.platform === 'win32' ? `. A window named "${WINDOW_TITLE}" that an earlier run left open holds the port too: close it` : ''}`);
      }
    } else checkSigner(info, keystore!, place);

    // ---- 2 and 3. The rule, the keys and the signer.
    const newKeys = keystore === undefined;
    let chosen: { policy: Policy; terms: Terms } | undefined;
    let number = 1;
    if (keystore !== undefined) {
      io.out(`Your wallet ${keystore.address} is there already, and is kept.`);
      if (rule.is === 'ended') io.out(`Its rule ${plain(rule.policy.id, 60)} ended on ${day(rule.policy.expiresAt)}, so nothing more is paid under it.`);
      if (rule.is === 'of no use') io.out(`The rule in ${place.rulePath} cannot be used: ${rule.why}. It is kept under another name when a new one is signed.`);
      if (rule.is === 'in force' && options.termsGiven && !signRule) io.out(`Its rule ${plain(rule.policy.id, 60)} is in force, so what you gave for a rule is not used. To sign another, add --new-rule.`);
      io.out('');
    }
    if (signRule) {
      number = nextNumber(place);
      chosen = await chooseRule(options, place, number, newKeys, io);
      if (rule.is === 'in force') {
        for (const line of onTopLines(chosen.policy, rule.policy, stillObeyed(place, keystore!.ruleKey, now()), place)) io.out(line);
        io.out('');
      }
    }
    if (newKeys) {
      const made = await firstRun(chosen!.policy, chosen!.terms.lasts, number, options, place, io);
      ({ info, keystore } = made);
      did.push('keys', 'rule', 'signer');
    }
    const wallet = keystore!;

    // ---- 4. Settings. Before a later rule, which is signed to where they say.
    if (place.settingsText !== undefined) {
      mkdirSync(dirname(place.settingsPath), { recursive: true, mode: 0o700 });
      writeFileSync(place.settingsPath, place.settingsText, { flag: 'wx' });
      did.push('settings');
    }
    const config = loadConfig(findSettings({ profile: place.profile }, io).settings);

    if (!newKeys && chosen !== undefined) {
      const { code } = await signAsShown(chosen.policy, ['--profile', place.profile], place, wallet.ruleKey, io);
      if (code !== 0) return code;
      io.out('');
      did.push('rule');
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
    const inForce = ruleOf(place, wallet.ruleKey, now());
    if (inForce.is !== 'in force') throw new Stop(`the rule in ${place.rulePath} cannot be used${inForce.is === 'of no use' ? `: ${inForce.why}` : ''}. Run this again to sign another`);
    const { policy } = inForce;
    if (chosen !== undefined) {
      const terms = ({ id, asset, maxPerPayment, maxTotal, approveAbove, anySeller, allowedDestinations }: Policy) => JSON.stringify([id, asset, maxPerPayment, maxTotal, approveAbove ?? null, anySeller === true, allowedDestinations]);
      if (terms(policy) !== terms(chosen.policy)) throw new Stop(`the rule in ${place.rulePath} is not the one that was shown. Nothing goes on with it. Look at it with: npx @withanchor/cli policy show`);
    }

    // ---- 5. The agent tool. Before the wait, so that the file is in place when the money comes. A run that made nothing asks nothing.
    const second = place.profile !== DEFAULT_PROFILE;
    let agent: { said: string; file?: string } = { said: `add one with: npx @withanchor/cli mcp install <tool> --profile ${place.profile}` };
    if (options.tool !== undefined || (!second && (newKeys || did.includes('settings')))) {
      agent = await agentTool(options, place, io);
      if (agent.file !== undefined) did.push('agent');
    } else if (second) {
      const { command, args: argv } = serverCommand(place.settingsPath, false);
      agent = { said: `for a second entry, under another name than "anchor", the command is: ${[command, ...argv].map((part) => (/\s/.test(part) ? `"${part}"` : part)).join(' ')}` };
    }

    // ---- 6 and 7. Money, then one payment: what the ledger has of it decides what is left to do.
    const address = wallet.address as `0x${string}`;
    const cap = BigInt(unitsFromDecimal(MOST_FOR_FIRST_PAYMENT, token.decimals));
    const most = cap < BigInt(policy.maxPerPayment) ? cap : BigInt(policy.maxPerPayment);
    let first: First;
    let held: bigint | undefined;
    let before: ReturnType<typeof firstPaymentIn> | undefined;
    try {
      before = firstPaymentIn(config);
    } catch (error) {
      first = { is: 'not made', why: `The ledger ${config.ledgerPath} cannot be read (${plain((error as Error).message)}).`, next: 'nothing' };
    }
    const earlier = before?.payments.at(-1)?.request.resource;
    const sellerUrl = options.payUrl ?? earlier ?? (TEST_SELLER_URL || undefined);
    if (before?.completed) {
      first = { is: 'paid', payment: before.completed, now: false };
      held = await balanceReader(config, io.reach)(address);
    } else if (before?.open) {
      // Its money may have moved. Nothing new is sent: its own name and URL are asked about again.
      first = await payOnce(before.open.request.resource ?? '', decimalFromUnits(most.toString(), token.decimals), place, config, io);
      held = await balanceReader(config, io.reach)(address);
    } else {
      const money = await waitForMoney(address, most, config, options, io);
      if (before === undefined) first ??= { is: 'not made', why: 'The ledger cannot be read.', next: 'nothing' };
      else if (info.paused) first = { is: 'not made', why: 'The signer is paused and signs nothing. Lift that with: npx @withanchor/cli resume', next: 'run this again' };
      else if (!money.arrived) first = { is: 'not made', why: money.held === undefined ? 'What the wallet holds could not be read from the chain.' : 'There is no test money in the wallet yet.', next: 'run this again' };
      else if (sellerUrl === undefined) first = { is: 'not made', why: 'There is no test seller to pay yet.', next: 'run this again' };
      else if (earlier !== undefined && !sameUrl(earlier, sellerUrl)) {
        // One name is one purchase. Under another name this could one day be a second payment, so there is no other name.
        first = { is: 'not made', why: `This command makes one payment, and an earlier run tried it at ${plain(earlier)}, which was not paid.`, next: 'fetch by hand' };
      } else {
        io.out('');
        io.out(`Paying for ${plain(sellerUrl)}, once, with test money...`);
        first = await payOnce(sellerUrl, decimalFromUnits(most.toString(), token.decimals), place, config, io);
        if (first.is === 'paid') did.push('payment');
      }
      held = first!.is === 'not made' ? money.held : await balanceReader(config, io.reach)(address);
    }

    // ---- 8. What there is now.
    showEnd({ io, place, options, policy, address, held, first: first!, agent, did, paused: info.paused !== undefined, sellerUrl });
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
  policy: Policy;
  address: string;
  held: bigint | undefined;
  first: First;
  agent: { said: string; file?: string };
  did: string[];
  paused: boolean;
  sellerUrl: string | undefined;
}

/** The last screen: how things stand, the files, and the command for each step by hand. */
function showEnd({ io, place, options, policy, address, held, first, agent, did, paused, sellerUrl }: End): void {
  const { token } = place.network;
  const amount = (units: string | bigint) => `${money(units, token.decimals)} ${token.label}`;
  const line = (name: string, text: string) => io.out(`  ${name.padEnd(9)}${text}`);
  // The name of the settings, for a command that would not find them by itself: a second network's, or one run where a project has its own.
  const naming = place.profile !== DEFAULT_PROFILE || existsSync(resolve(io.cwd, '.env')) ? ` --profile ${place.profile}` : '';
  const listed = policy.allowedDestinations;
  const who = policy.anySeller ? 'any seller' : listed.length === 1 ? `only ${listed[0]}` : `only ${listed.length} addresses`;

  io.out('');
  io.out(did.length === 0 ? 'Everything is set up already. Nothing was changed.' : 'Done.');
  line('wallet', `${address}  ${titleOf(place.network.name)}, test money. ${held === undefined ? 'What it holds could not be read' : `Holds ${amount(held)}`}`);
  line('rule', `${money(policy.maxPerPayment, token.decimals)} a payment, ${money(policy.maxTotal, token.decimals)} in all, ${who}, until ${day(policy.expiresAt)}${policy.approveAbove === undefined ? '' : `; asks you above ${money(policy.approveAbove, token.decimals)}`}`);
  line('signer', paused ? 'PAUSED: it signs nothing. Lift that with: npx @withanchor/cli resume' : `running until you restart this computer. Stop: ${stopCommand(place.port)}`);
  if (first.is === 'paid') {
    const { request, history, delivered } = first.payment;
    const url = request.resource ?? '';
    const to = TEST_SELLER_URL !== '' && url === TEST_SELLER_URL ? "Anchor's test seller" : plain(URL.parse(url)?.host ?? request.destination, 80);
    const answered = first.now ? (first.answer === undefined ? (delivered ? 'It answered' : 'Its answer did not arrive') : `It answered: "${first.answer}"`) : `That was on ${day(history.at(-1)!.at)}, and it is made once`;
    line('paid', `${amount(request.amount)} to ${to}. ${answered}`);
  } else if (first.is === 'open') {
    line('payment', `sent, and not confirmed yet: ${amount(first.payment.request.amount)}. Do not pay again. Run this command again later: it sends nothing, and says what the chain shows`);
  } else {
    line('payment', `NOT MADE. ${first.why}`);
    if (first.next === 'fetch by hand') line('', `Pay for something by itself with: npx @withanchor/cli fetch ${sellerUrl === undefined ? '<url>' : `"${plain(sellerUrl, 2000)}"`} --max ${MOST_FOR_FIRST_PAYMENT}${naming}`);
    if (first.next === 'run this again') {
      const network = place.profile === DEFAULT_PROFILE ? '' : ` --network ${place.network.name}`;
      line('', `Make it later with: npx @withanchor/cli setup${network}${options.payUrl !== undefined ? ` --pay-url "${plain(options.payUrl, 2000)}"` : sellerUrl === undefined ? ' --pay-url <url>' : ''}`);
      if (sellerUrl === undefined) line('', `<url> is anything sold over ${protocolOf(place.network) === 'mpp' ? 'MPP' : 'x402'} on ${titleOf(place.network.name)} for ${MOST_FOR_FIRST_PAYMENT} ${token.label} or less`);
    }
  }
  line('agent', agent.said);
  io.out('');
  const port = place.port === DEFAULT_SIGNER_PORT ? '' : ` --port ${place.port}`;
  io.out(`After a restart:  npx @withanchor/cli signer${port}   (asks for your passphrase${options.twoPassphrases ? ' for the wallet' : ''})`);
  io.out(`Keep two things:  your passphrase${options.twoPassphrases ? 's' : ''}, and a copy of ${join(place.dir, KEYSTORE_FILE)}`);

  io.out('');
  io.out('The files:');
  const file = (path: string, what: string) => {
    if (existsSync(path)) io.out(`  ${path}\n      ${what}`);
  };
  file(join(place.dir, KEYSTORE_FILE), 'your wallet, sealed under your passphrase');
  file(join(place.dir, RULE_KEY_FILE), 'the key that signs rules, sealed too');
  file(join(place.dir, JOURNAL_FILE), 'the signer\'s count of what it signed');
  file(join(place.dir, LOG_FILE), 'what the signer did');
  file(place.settingsPath, 'the settings. No key is in them');
  file(place.rulePath, 'the signed rule');
  file(place.publicKeyPath, 'the public key it is checked with');
  file(place.ledgerPath, 'every payment');
  if (agent.file !== undefined) file(agent.file, 'your agent tool\'s, with an entry for Anchor');

  io.out('');
  io.out('Each step by hand:');
  const network = place.network.name === INIT_NETWORK ? '' : '   (writes Base Sepolia; change ANCHOR_NETWORK)';
  for (const [what, command] of [
    ['keys and settings', `init${place.profile === DEFAULT_PROFILE ? '' : ` --profile ${place.profile}`}${network}`],
    ['a rule', `policy create${naming} --asset ${token.label} --max-per-payment ${policy.maxPerPayment} --max-total ${policy.maxTotal} ${policy.anySeller ? '--any-seller' : '--destination <address>'} --expires-in 7d --id pol_${place.network.name}-<next number>`],
    ['the signer', `signer${port}`],
    ['an agent tool', `mcp install <tool>${naming}`],
    ['test money', `wallet --wait${naming}`],
    ['a payment', `fetch <url> --max ${MOST_FOR_FIRST_PAYMENT}${naming}`],
    ['how it stands', `status${naming}`],
  ] as const) {
    io.out(`  ${what.padEnd(18)} npx @withanchor/cli ${command}`);
  }
}
