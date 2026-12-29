/**
 * `withanchor setup --real-funds`: a wallet for real USDC on Base, a rule,
 * the signer, the settings and an agent tool, in one run. It makes no
 * payment, and no option makes it do so.
 *
 *   1  checks: a person at a terminal, what is there already, the ledgers of
 *      real funds as their registry has them, the port
 *   2  the rule: what can be lost, then the limits. None has a default, and
 *      none is suggested. The whole rule is shown, and taken or changed
 *   3  the signer's first run, which shows the rule again, has its total
 *      typed, then a new passphrase twice, makes both keys, signs, and then
 *      has the passphrase typed once more, from where it was saved
 *   4  settings, with paths and no key, and no ledger named in them
 *   5  an agent tool, if one is wanted: the network's name is typed
 *   6  how things stand, the address to fund, and how to pause and stop
 *   7  a price, read from a URL the person gives
 *
 * Beside a test setup, never over it: another folder for the signer, another
 * port, another profile. A wallet for real funds that is in the folder of
 * the test wallet is named and left alone. It is set up only when the person
 * names its folder with `--dir`.
 *
 * The wallet's address is not shown before the passphrase was typed that
 * third time (saved.ts in the signer). What this run finds by the note is a
 * wallet where it was. Where it was not, the signer is started so that it
 * asks, and a signer that runs already is to be stopped first.
 *
 * What is the same as in `setup` is in setup.ts and rule-terms.ts, and is
 * used from there. A rule for a wallet that is there is signed by `policy
 * create`, which has the total typed as well.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { readPublicKey, type Policy } from '@withanchor/core';
import { assertLedgersAsRecorded, HOME, loadConfig, realFundsLedgers, type ServerConfig } from '@withanchor/mcp';
import { MPP_NETWORKS } from '@withanchor/mpp';
import {
  CAN_BE_LOST, fingerprintOf, halfMadeSetup, Interrupted, JOURNAL_FILE, KEYSTORE_FILE, LOG_FILE, passphraseSaved, readSealed, RULE_KEY_FILE, SETUP_NOTE_FILE, SIGNER_HOST, stateDir, stopCommand, type SignerInfo,
} from '@withanchor/signer';
import { networkNamed, NETWORKS } from '@withanchor/x402';
import { realFundsSettings } from './init.ts';
import { AGENT_TOOLS } from './mcp.ts';
import { runQuote } from './quote.ts';
import {
  checkRuleKey, chooseRules, day, keystoreIn, money, nextNumber, plain, ruleFrom, ruleOf, sayOnTop, signAllAsShown, Stop, TERM_OPTIONS, titleOf, Usage, withGiven, type GivenTerms, type Keystore, type Rule, type Terms,
} from './rule-terms.ts';
import { findSettings, PROFILE_SETTINGS, profileDir, REAL_SIGNER_FOLDER } from './settings.ts';
import { agentTool, checkSigner, checkStanding, firstRun, ownSignerAt, refuseSetInTerminal, toolNamed, type Chosen, type Place, type SetupIo } from './setup.ts';
import { askedAt, runSignerProcess } from './signer-process.ts';

/** The one network it is for: where a real payment through the signer is on record. */
const NETWORK = networkNamed('base-mainnet');
/** Its profile. Never the default one, so every command that uses it names it. */
const PROFILE = NETWORK.name;
/** The signer's folder, beside the one of the test wallet. */
export { REAL_SIGNER_FOLDER };
/** Not the test signer's port, so that the two can run at one moment. */
export const REAL_SIGNER_PORT = 4027;
const COMMAND = 'npx @withanchor/cli setup --real-funds';

const USAGE = `usage: withanchor setup --real-funds [option]...

Makes a wallet for real USDC on Base and a rule for your agent, starts the
signer, writes the settings, and adds Anchor to your agent tool if you want
it to. It makes no payment. The wallet, its signer and its settings are
apart from a test setup, and neither touches the other. Run it again to go
on from where it stopped: what is there already is kept.

Nothing about the rule has a default. What you do not give here you are
asked. The rule's total is typed again before it is signed, and your
passphrase once more, from where you saved it, before the wallet's address
is shown. No option does either.

  --max-per-payment <amount>     the most for one payment, in USDC
  --max-total <amount>           the most in all
  --expires-in <30m|12h|7d>      how long the rule lasts
  --approve-above <amount|never> ask you before each payment above this
  --any-seller                   whoever a paid URL names may be paid
  --destination <address>        only these may be paid; may be repeated
  --new-rule                     sign a new rule though one is in force

  --tool <name>                  the agent tool to add Anchor to, or skip
                                 (${AGENT_TOOLS.slice(0, 5).map((tool) => tool.id).join(', ')},
                                 ${AGENT_TOOLS.slice(5).map((tool) => tool.id).join(', ')})
  --quote-url <url>              a paid URL to read a price from at the end
  --dir <folder>                 the signer's folder. Default: ${REAL_SIGNER_FOLDER}, in
                                 your own state folder. Name it if your wallet for
                                 real funds is somewhere else
  --port <n>                     the port the signer listens on. Default: ${REAL_SIGNER_PORT}
  --two-passphrases              a passphrase for each key, in place of one for both

To use the key of a wallet you hold elsewhere, first run
  npx @withanchor/cli signer init --real-funds --import --dir <folder>
and then this command with the same --dir.

Exit 0: set up. 1: it could not go on. 2: a wrong option, or nobody at a
terminal.`;

interface Options {
  given: GivenTerms;
  termsGiven: boolean;
  newRule: boolean;
  tool?: string;
  quoteUrl?: string;
  dir?: string;
  port?: number;
  twoPassphrases: boolean;
}

/** Options of `setup` that have no place here, and why. */
const NOT_HERE: Readonly<Record<string, string>> = {
  '--accept-rule': 'a rule for real funds is taken by you, once you have read it',
  '--pay-url': 'this command makes no payment where funds are real. --quote-url reads a price',
  '--wait': 'this command waits for no money. "withanchor wallet --wait" does',
};

/** Why this command is not for that network, as a sentence's end. */
function notFor(name: string): string {
  const only = `--real-funds is for Base alone (${NETWORK.name}), with sellers paid over x402`;
  if (/^tempo/.test(name)) return `${only}. Real funds on Tempo are not supported: no real payment there is on record`;
  if (Object.hasOwn(NETWORKS, name) && NETWORKS[name]!.realFunds) return `${only}. No real payment through the signer is on record on ${titleOf(name)}. docs/mainnet.md says how such a network is used by hand`;
  if (Object.hasOwn(NETWORKS, name) || Object.hasOwn(MPP_NETWORKS, name)) return `${only}. ${titleOf(name)} is a test network: leave --real-funds out`;
  return only;
}

function parse(args: string[]): Options {
  const options: Options = { given: { destinations: [] }, termsGiven: false, newRule: false, twoPassphrases: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('--')) throw new Usage('unexpected argument');
    const equals = arg.indexOf('=');
    const name = equals < 0 ? arg : arg.slice(0, equals);
    if (Object.hasOwn(NOT_HERE, name)) throw new Usage(`${name} is not for --real-funds: ${NOT_HERE[name]}`);
    const flags: Record<string, () => void> = {
      '--real-funds': () => {},
      '--any-seller': () => (options.given.anySeller = options.termsGiven = true),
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
        if (value !== NETWORK.name) throw new Usage(notFor(value));
      },
      '--tool': (value) => {
        if (toolNamed(value, false) === undefined) throw new Usage(`--tool must be skip or one of ${AGENT_TOOLS.map((tool) => tool.id).join(', ')}. Code of your own, with @withanchor/fetch, pays on test networks only`);
        options.tool = value;
      },
      '--quote-url': (value) => {
        if (!isUrl(value)) throw new Usage('--quote-url must be a whole URL, starting with https:// or http://');
        options.quoteUrl = value;
      },
      '--dir': (value) => (options.dir = value),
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
      term(options.given, value);
      options.termsGiven = true;
    }
  }
  return options;
}

const isUrl = (text: string): boolean => /^https?:$/.test(URL.parse(text)?.protocol ?? '');

/** Whether a keystore says in the clear that it is for real funds. */
function holdsRealFunds(dir: string): boolean {
  try {
    return readSealed(join(dir, KEYSTORE_FILE)).about.realFunds === true;
  } catch {
    return false;
  }
}

/** Where everything is or will be, and the wallet that is there. Reads only. */
function locate(options: Options, home: string, io: SetupIo): { place: Place; keystore: Keystore | undefined } {
  refuseSetInTerminal(io);
  const usual = stateDir(io.env);
  const standard = join(dirname(usual), REAL_SIGNER_FOLDER);
  const dir = options.dir === undefined ? standard : resolve(io.cwd, options.dir);
  const again = `${COMMAND}${dir === standard ? '' : ` --dir "${dir}"`}`;
  const nothing = 'It is left as it is, and nothing was made';

  const half = halfMadeSetup(dir);
  const keystore = half ? undefined : keystoreIn(dir, true);
  if (keystore === undefined && !half) {
    if (options.dir === undefined && holdsRealFunds(usual)) {
      throw new Stop(
        `there is a wallet for REAL FUNDS in ${usual} already. ${nothing}. ` +
          `To set that one up, name its folder: ${COMMAND} --dir "${usual}". To make another wallet beside it, name a new folder with --dir`,
      );
    }
    for (const [file, what] of [[JOURNAL_FILE, 'the count of a keystore that is gone'], [RULE_KEY_FILE, 'a rule key with no wallet beside it']] as const) {
      if (existsSync(join(dir, file)) && !existsSync(join(dir, SETUP_NOTE_FILE))) throw new Stop(`${join(dir, file)} is there: ${what}. ${nothing}. Put the keystore back, or name another folder with --dir`);
    }
  }

  const folder = profileDir(PROFILE, io.env);
  const settingsPath = join(folder, PROFILE_SETTINGS);
  let have: ServerConfig | undefined;
  if (existsSync(settingsPath)) {
    try {
      have = loadConfig(findSettings({ profile: PROFILE }, io).settings, home);
    } catch (error) {
      throw new Stop(`${(error as Error).message}. That is in ${settingsPath}. ${nothing}`);
    }
    if (have.network.name !== NETWORK.name || have.second !== undefined) throw new Stop(`${settingsPath} is not a file of settings for ${titleOf(NETWORK.name)} alone. ${nothing}`);
    let obeyed: string | undefined;
    try {
      obeyed = fingerprintOf(readPublicKey(have.publicKeyFile));
    } catch {
      /* no wallet's, then */
    }
    if (keystore === undefined || obeyed !== keystore.ruleKey) {
      throw new Stop(
        `${settingsPath} is there already, and is for ${keystore === undefined ? 'a wallet that is not' : 'another wallet than the one'} in ${dir}. ${nothing}. ` +
          'Name the folder of its wallet with --dir. To set up another wallet in its place, move that settings file away yourself first',
      );
    }
  }
  const port = (have === undefined ? options.port : Number(new URL(have.signerUrl).port || 80)) ?? REAL_SIGNER_PORT;
  if (options.port !== undefined && options.port !== port) {
    throw new Stop(`your settings, ${settingsPath}, say that the signer is at port ${port}. ${nothing}. To use another port, change its line ANCHOR_SIGNER_URL yourself to http://${SIGNER_HOST}:${options.port}, and run this again`);
  }
  let settingsText: string | undefined;
  try {
    if (have === undefined) settingsText = realFundsSettings(folder, PROFILE, NETWORK.name, port, dir);
  } catch (error) {
    throw new Stop(`${(error as Error).message}. Nothing was made`);
  }
  const ledgers = realFundsLedgers(home);
  const at = (path: string) => (isAbsolute(path) ? path : resolve(folder, path));
  return {
    keystore,
    place: {
      network: NETWORK,
      profile: PROFILE,
      settingsPath,
      ...(settingsText === undefined ? {} : { settingsText }),
      rulePath: have ? at(have.policyFile) : join(folder, 'policy.json'),
      publicKeyPath: have ? at(have.publicKeyFile) : join(folder, 'public-key.pem'),
      ledgerPath: ledgers.find(({ network }) => network.id === NETWORK.id)!.path,
      otherLedgers: ledgers.filter(({ network }) => network.id !== NETWORK.id).map(({ path }) => path),
      port,
      url: `http://${SIGNER_HOST}:${port}`,
      again,
      dir,
    },
  };
}

/** More than anybody has, in place of a limit that is not given yet, so that the others can be looked at. */
const NO_LIMIT_YET = '1000000000000';

/** The rule's terms, complete: what was given as options, and an answer to each question that was not. Every one is checked as it is given. */
async function termsFor(options: Options, place: Place, number: number, io: SetupIo): Promise<Terms> {
  const { label } = place.network.token;
  let given: GivenTerms = { ...options.given };
  /** These terms, with nothing in the way where one is missing. Throws `Usage` with what is wrong with those that are there. */
  const terms = (from: GivenTerms): Terms => {
    const whole = withGiven({ perPayment: from.total ?? NO_LIMIT_YET, total: NO_LIMIT_YET, lasts: '1d', anySeller: true, destinations: [] }, from);
    ruleFrom(whole, place, number, io.now?.() ?? new Date());
    return whole;
  };
  // Wrong options are said before anything is asked.
  terms(given);
  const ask = async (is: boolean, question: string, take: (answer: string) => Partial<GivenTerms>) => {
    while (!is) {
      const answer = (await io.line!(`${question}: `)).trim();
      if (answer === '') {
        io.out('This has no default. Type your answer, or press Ctrl-C to leave.');
        continue;
      }
      const next = { ...given, ...take(answer) };
      try {
        terms(next);
        given = next;
        return;
      } catch (error) {
        if (!(error instanceof Usage)) throw error;
        io.out(`That cannot be: ${error.message}.`);
      }
    }
  };
  await ask(given.perPayment !== undefined, `The most for one payment, in ${label}`, (perPayment) => ({ perPayment }));
  await ask(given.total !== undefined, `The most in all, in ${label}`, (total) => ({ total }));
  await ask(given.lasts !== undefined, 'For how long: a number, then m, h or d for minutes, hours or days', (lasts) => ({ lasts }));
  await ask(given.approveAbove !== undefined, `Ask you before each payment above how much, in ${label}, or the word never`, (answer) => ({ approveAbove: answer.toLowerCase() === 'never' ? 'never' : answer }));
  const who = given.anySeller === true || given.destinations.length > 0;
  if (!who) {
    io.out('');
    io.out('Who may be paid. Either the addresses you name, and nobody else. Or any seller:');
    io.out('an agent can then pay whatever address a paid URL names, and the total is the');
    io.out('most it can be talked into paying.');
  }
  await ask(who, 'Addresses with a space between, or the word any', (answer) => (answer.toLowerCase() === 'any' ? { anySeller: true, destinations: [] } : { destinations: answer.split(/[\s,]+/).filter((address) => address !== '') }));
  return terms(given);
}

/** Read the price of a URL the person gives, or say how. Pays nothing. */
async function readPrice(url: string, io: SetupIo): Promise<void> {
  io.out('');
  const code = await runQuote([url, '--network', NETWORK.name], io);
  if (code !== 0) io.out(`No price was read. Everything is set up all the same. Ask again with: npx @withanchor/cli quote <url> --network ${NETWORK.name}`);
}

/** Run `withanchor setup --real-funds ...`. Returns the exit code. */
export async function runRealSetup(args: string[], io: SetupIo): Promise<number> {
  /** What this run did. Empty at the end of a run that found everything in place. */
  const did: string[] = [];
  let again = COMMAND;
  let port = REAL_SIGNER_PORT;
  try {
    if (args.includes('--help') || args.includes('-h')) {
      io.out(USAGE);
      return 0;
    }
    const options = parse(args);
    // ---- 1. Checks. Nothing is asked or written before all of them.
    if (!io.terminal || !io.line) {
      io.err('setup: this needs a person at a terminal. The limits, a rule\'s total and a passphrase are typed there, and are taken from nowhere else. Nothing was made');
      return 2;
    }
    if (!io.signerProcess) throw new Stop('the signer cannot be started from here');
    if (io.reach !== undefined && io.fundsHome === undefined) throw new Error('setup: a test for real funds must name its own folder for the ledgers');
    const home = io.fundsHome ?? HOME;
    const now = () => io.now?.() ?? new Date();
    const { place, keystore: there } = locate(options, home, io);
    let keystore = there;
    ({ again, port } = place);
    try {
      assertLedgersAsRecorded(home);
    } catch (error) {
      throw new Stop(`${(error as Error).message}. Nothing was made`);
    }
    const rule: Rule = keystore === undefined ? { is: 'none' } : ruleOf(place, keystore.ruleKey, now());
    const signs = rule.is !== 'in force' || options.newRule;
    if (keystore !== undefined && signs) checkRuleKey(place, keystore.ruleKey, 'Your wallet is left as it is');
    let info = await ownSignerAt(place, keystore, io);
    const saved = keystore !== undefined && passphraseSaved(place.dir);
    if (info && !saved) {
      // It is running, so its passphrase was typed. That it is kept anywhere was never shown, and only a start asks for it.
      throw new Stop(`the signer of this wallet is running, and its passphrase was never typed from where you saved it. This command asks for that before it says where to send money. Stop the signer with: ${stopCommand(place.port)}. Then run this again: ${again}`);
    }

    // ---- 2 and 3. The rule, the keys and the signer.
    io.out(`REAL FUNDS, on ${titleOf(NETWORK.name)}. This command makes no payment.`);
    if (keystore !== undefined) {
      io.out(`Your wallet in ${place.dir} is there already, and is kept.`);
      if (rule.is === 'ended') io.out(`Its rule ${plain(rule.policy.id, 60)} ended on ${day(rule.policy.expiresAt)}, so nothing more is paid under it.`);
      if (rule.is === 'of no use') io.out(`The rule in ${place.rulePath} cannot be used: ${rule.why}. It is kept under another name when a new one is signed.`);
      if (rule.is === 'in force' && options.termsGiven && !options.newRule) io.out(`Its rule ${plain(rule.policy.id, 60)} is in force, so what you gave for a rule is not used. To sign another, add --new-rule.`);
    } else if (!existsSync(join(place.dir, SETUP_NOTE_FILE))) {
      io.out(`A new wallet is made for it, in ${place.dir}. To use a wallet you hold already, press Ctrl-C and see: ${COMMAND} --help`);
    }
    io.out('');
    let chosen: Chosen | undefined;
    let lasts = '';
    if (signs) {
      const number = nextNumber(place);
      io.out(CAN_BE_LOST);
      io.out('');
      const asked = await termsFor(options, place, number, io);
      io.out('');
      const { policies, terms } = await chooseRules({ terms: asked, acceptRule: false }, [{ place, number }], false, io);
      chosen = { place, number, policy: policies[0]! };
      lasts = terms.lasts;
      if (keystore !== undefined) sayOnTop([{ place, rule, policy: chosen.policy }], keystore.ruleKey, now(), io);
    }
    if (keystore === undefined) {
      const made = await firstRun([chosen!], lasts, options, place, io);
      ({ info, keystore } = made);
      did.push('keys', 'rule', 'signer');
    } else {
      if (chosen !== undefined) {
        // `policy create` asks for the total itself: it finds the keystore for real funds beside the key it signs with.
        const files = ['--out', place.rulePath, '--public-key', place.publicKeyPath, '--signing-key', join(place.dir, RULE_KEY_FILE)];
        const { code } = await signAllAsShown([{ place, policy: chosen.policy, settings: files }], keystore.ruleKey, io, { settingsFollow: true });
        if (code !== 0) return code;
        io.out('');
        did.push('rule');
      }
      if (!info) {
        const code = await runSignerProcess(['start', '--dir', place.dir, '--port', String(place.port), ...(saved ? [] : ['--saved-passphrase'])], { ...io, ...io.signerProcess });
        if (code !== 0) {
          if (!saved) io.err(`setup: the wallet's address is not shown, because its passphrase was not typed from where you saved it. Send nothing to this wallet. To go on, run this again: ${again}`);
          return code;
        }
        info = await askedAt(place.url);
        if (!info) throw new Stop(`the signer at ${place.url} does not answer any more. Run this again: ${again}`);
        did.push('signer');
      }
    }
    checkSigner(info!, keystore, place);
    const standing = ruleOf(place, keystore.ruleKey, now());
    checkStanding(place, standing, chosen?.policy, `policy show --policy "${place.rulePath}" --public-key "${place.publicKeyPath}"`);

    // ---- 4. Settings, last of what makes it usable: no command finds this wallet before its passphrase was typed again.
    if (place.settingsText !== undefined) {
      mkdirSync(dirname(place.settingsPath), { recursive: true, mode: 0o700 });
      writeFileSync(place.settingsPath, place.settingsText, { flag: 'wx' });
      did.push('settings');
    }
    const config = loadConfig(findSettings({ profile: PROFILE }, io).settings, home);

    // ---- 5. The agent tool. A run that made nothing asks nothing.
    let agent: { said: string; file?: string } = { said: `add one with: npx @withanchor/cli mcp install <tool> --profile ${PROFILE}` };
    if (options.tool !== undefined || did.includes('keys') || did.includes('settings')) {
      agent = await agentTool(options, place, io);
      if (agent.file !== undefined) did.push('agent');
    }

    // ---- 6 and 7. How it stands, then a price.
    showEnd({ io, place, config, options, policy: (standing as Extract<Rule, { is: 'in force' }>).policy, address: keystore.address, info: info!, agent, did });
    let url = options.quoteUrl;
    while (url === undefined && did.some((what) => what !== 'signer')) {
      let answer: string;
      try {
        answer = (await io.line('A paid URL to read a price from, or Enter for none now: ')).trim();
      } catch (error) {
        // Everything is made and said by now.
        if (!(error instanceof Interrupted)) throw error;
        answer = '';
      }
      if (answer === '') break;
      if (isUrl(answer)) url = answer;
      else io.out('That is not a whole URL, starting with https:// or http://.');
    }
    if (url !== undefined) await readPrice(url, io);
    return 0;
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
      io.err(`setup: stopped. What was made stays${did.includes('signer') ? `, and the signer goes on. Stop it with: ${stopCommand(port)}` : ''}. To go on from here, run this again: ${again}`);
      return 1;
    }
    throw error;
  }
}

interface End {
  io: SetupIo;
  place: Place;
  config: ServerConfig;
  options: Options;
  policy: Policy;
  address: string;
  info: SignerInfo;
  agent: { said: string; file?: string };
  did: string[];
}

/** The last screen: how things stand, where to send money, how to pause and to stop, the files, and the command for each step by hand. */
function showEnd({ io, place, config, options, policy, address, info, agent, did }: End): void {
  const { token } = NETWORK;
  const amount = (units: string) => `${money(units, token.decimals)} ${token.label}`;
  const line = (name: string, text: string) => io.out(`  ${name.padEnd(9)}${text}`);
  const listed = policy.allowedDestinations;
  const who = policy.anySeller ? 'any seller' : listed.length === 1 ? `only ${listed[0]}` : `only ${listed.length} addresses`;
  const asks = policy.approveAbove;
  const named = `--profile ${PROFILE}`;
  const key = `--signing-key "${join(place.dir, RULE_KEY_FILE)}"`;

  io.out('');
  io.out(did.length === 0 ? 'Everything is set up already. Nothing was changed, and nothing was paid.' : 'Done. Nothing was paid.');
  line('wallet', `${address}  ${titleOf(NETWORK.name)}, REAL FUNDS`);
  line('rule', `${amount(policy.maxPerPayment)} a payment, ${amount(policy.maxTotal)} in all, ${who}, until ${day(policy.expiresAt)}`);
  if (info.paused) line('signer', `PAUSED: it signs nothing. Lift that with: npx @withanchor/cli resume ${named} --dir "${place.dir}" ${key}`);
  else {
    line('signer', 'ON. It signs by itself whatever your rule allows, and does not ask you first.');
    if (asks !== undefined) line('', `Only a payment above ${amount(asks)} waits for your approval.`);
    line('', 'It goes on until you stop it or restart this computer.');
    // The profile finds the signer's usual folder by itself. One of the person's choosing is named.
    line('', `Pause every payment:  npx @withanchor/cli pause ${named}${place.dir === join(dirname(stateDir(io.env)), REAL_SIGNER_FOLDER) ? '' : ` --dir "${place.dir}"`}`);
  }
  line('', `Stop the signer:      ${stopCommand(place.port)}`);
  line('agent', agent.said);

  io.out('');
  io.out(`To put money in the wallet, send ${token.label} on Base to the address above. Send no more`);
  io.out('than you can lose, and a small amount first.');
  io.out(`  network  Base, chain ${NETWORK.id.split(':')[1]}. What is sent on another network cannot be used here`);
  io.out(`  token    ${token.label}, contract ${token.address}, and no other token`);
  io.out(`  see it   npx @withanchor/cli wallet --wait ${named}`);
  io.out('');
  io.out(`After a restart:  npx @withanchor/cli signer --dir "${place.dir}" --port ${place.port}   (asks for your passphrase${options.twoPassphrases ? ' for the wallet' : ''})`);
  io.out(`Keep two things:  your passphrase${options.twoPassphrases ? 's' : ''}, and a copy of ${join(place.dir, KEYSTORE_FILE)}`);

  io.out('');
  io.out('The files:');
  const file = (path: string, what: string, always = false) => {
    if (always || existsSync(path)) io.out(`  ${path}\n      ${what}`);
  };
  file(join(place.dir, KEYSTORE_FILE), 'your wallet, sealed under your passphrase');
  file(join(place.dir, RULE_KEY_FILE), 'the key that signs rules, sealed too');
  file(join(place.dir, JOURNAL_FILE), 'the signer\'s count of what it signed');
  file(join(place.dir, LOG_FILE), 'what the signer did');
  file(place.settingsPath, 'the settings. No key is in them');
  file(place.rulePath, 'the signed rule');
  file(place.publicKeyPath, 'the public key it is checked with');
  file(config.ledgerPath, existsSync(config.ledgerPath) ? 'every payment with real funds on Base' : 'every payment with real funds on Base, from the first one on', true);
  if (agent.file !== undefined) file(agent.file, 'your agent tool\'s, with an entry for Anchor');

  io.out('');
  io.out('Later:');
  for (const [what, command] of [
    ['a price', `quote <url> --network ${NETWORK.name}   (pays nothing)`],
    ['how it stands', `status ${named}`],
    ['another rule', `${place.again.replace('npx @withanchor/cli ', '')} --new-rule`],
    ...(asks === undefined ? [] : [['an approval', `approve <payment id> ${named} ${key}`] as const]),
    ['lift a pause', `resume ${named} --dir "${place.dir}" ${key}`],
    ['an agent tool', `mcp install <tool> ${named}`],
  ] as const) {
    io.out(`  ${what.padEnd(15)} npx @withanchor/cli ${command}`);
  }
  io.out('');
}
