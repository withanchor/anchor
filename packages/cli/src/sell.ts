/**
 * `withanchor sell init` and `withanchor sell start`: put a price on an API
 * (docs/seller.md).
 *
 *   sell setup   the questions, the file, `start` and `check` in one run, on
 *                test networks only (sell-setup.ts); with `--deploy <domain>`,
 *                the files for a server instead (sell-deploy.ts). With
 *                `--real-funds` it is another command (sell-real.ts): a second
 *                seller, for real USDC on Base, from one that works there.
 *   sell init    writes the seller's configuration by asking plain
 *                questions. It takes the address payments go to; it never
 *                makes, asks for or keeps a key. With no address, it says how
 *                to make a wallet with the signer, and writes nothing.
 *   sell start   reads the configuration and runs the proxy in front of the
 *                API, until it is stopped with Ctrl-C.
 *   sell earnings
 *                what the confirmed sales earned, by day and by route, and
 *                the sales that are not counted, listed apart (earnings.ts).
 *   sell receipt <payment>
 *                a receipt for one confirmed sale (receipt.ts).
 *   sell refund <sale>
 *                send a buyer's money back, once, by a person at a terminal
 *                (refund.ts, docs/refunds.md).
 *
 * `earnings`, `receipt` and `refund` only read the sales ledger: they open
 * nothing for writing, take no lock and need none of the proxy's
 * credentials, so they run beside a running proxy and in a shell that has
 * no credential set. `refund` leaves a refund file beside the ledger, which
 * the proxy checks against the chain before it records anything.
 *
 * The configuration lives in the person's own state folder, beside
 * `payments/`: `selling/<name>/seller.json`, `default` unless `--seller`
 * names another. `--config <file>` names a file directly instead.
 *
 * The sales ledger is kept beside the configuration on a test network
 * (`sales.ledger.jsonl`), wherever the configuration is. Where funds are
 * real it is kept in the `funds` folder beside `selling/`, at a name made
 * from the network and the receiving address, which is what the ledger is
 * bound to for ever.
 *
 * A seller whose configuration has `mpp` also sells over MPP, in OUSD on
 * Tempo (docs/seller.md section 11). Those sales have a sales ledger of
 * their own, because a sales ledger belongs to one network: beside the
 * configuration on a test network, named for the network
 * (`sales-tempo-moderato.ledger.jsonl`), and in the `funds` folder where
 * funds are real. The secret that binds MPP challenges is kept beside the
 * configuration; the proxy makes it, and it is not a wallet key. `earnings`
 * reports each ledger apart and never adds one token to another, `receipt`
 * looks in both, and `refund` is for x402 sales only.
 *
 * `sell init` writes Base Sepolia, and never real funds. A file for real
 * funds has `"realFunds": true` in it: `sell setup --real-funds` writes one
 * with a person at a terminal, or the seller writes it by hand.
 * The facilitator is Base Sepolia's default, x402.org's, unless the seller
 * names Coinbase's (or PayAI's). Credentials are never asked for:
 * Coinbase's and the API's come from the environment where `sell start`
 * runs, and `sell start` checks Coinbase's key with Coinbase before it takes
 * any request.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, posix, resolve, win32 } from 'node:path';
import { stateDir } from '@withanchor/signer';
import type { TempoReader } from '@withanchor/seller';
import type { ChainReader } from '@withanchor/x402';
import { earningsReport, plain, type StartedRefund } from './earnings.ts';
import type { PolicyIo } from './policy.ts';
import { findSale, printReceipt, saleReceipt } from './receipt.ts';
import { refundArgs, refundNeedsPerson, RefundUsage, runRefund, type RefundArgs } from './refund.ts';
import { Stop, Usage } from './rule-terms.ts';
import { realSellerFor, runSellReal, SELL_REAL_USAGE, sellRealArgs } from './sell-real.ts';
import { namingOf, runSellSetup, SELL_SETUP_USAGE, sellSetupArgs, type SellCommands } from './sell-setup.ts';
import type { SendIo } from './send.ts';
import { profileProblem } from './settings.ts';
import { cliVersion } from './version.ts';

export interface SellIo extends PolicyIo, SendIo {
  cwd: string;
  /**
   * Resolves when the running proxy should stop. Default: when the process
   * is asked to stop (Ctrl-C). A test gives its own.
   */
  stopSeller?: (seller: { url: string }) => Promise<void>;
  /** For tests: called after each thing that `sell setup` writes. A test stops there. */
  wrote?: (what: string) => void;
  /**
   * For tests: where the proxy reaches the facilitator and the chain, how
   * often it confirms, and the port it listens on, in place of the
   * configuration's. Left out, as the command line always leaves it, the
   * configuration and the network.
   */
  sellerReach?: {
    facilitatorUrl?: string;
    chain?: Pick<ChainReader, 'transferIn'>;
    finalised?: Pick<ChainReader, 'transferIn' | 'transferTo' | 'authorizationUsed' | 'findAuthorizationUse' | 'latestBlockTime'>;
    confirmEveryMs?: number;
    port?: number;
    /** How long `sell setup` waits for the API to answer its one GET. */
    apiWaitMs?: number;
    /** What reads Tempo and sends to it, for a seller with `mpp`. */
    mpp?: { reader?: TempoReader };
  };
}

/**
 * True when an import failed because the package itself is not installed:
 * not when the package is there and something inside it failed to load.
 */
export function packageMissing(error: unknown, name: string): boolean {
  return error instanceof Error && (error as { code?: string }).code === 'ERR_MODULE_NOT_FOUND' && error.message.includes(`'${name}'`);
}

/**
 * How a person runs this command again, in what it prints: from a beta,
 * `npx @withanchor/cli@beta`. Plain `npx @withanchor/cli` installs
 * the latest release that is not a beta, which may have no `sell` at all.
 */
export function npxCommand(version: string = cliVersion()): string {
  return version.includes('-beta.') ? 'npx @withanchor/cli@beta' : 'npx @withanchor/cli';
}

/**
 * The seller, loaded only when a sell command runs. The command line depends
 * on it, so it is installed beside it; an install that lacks it says how to
 * get one that has it, and any other failure to load it is not hidden.
 */
async function loadSeller() {
  try {
    return await import('@withanchor/seller');
  } catch (error) {
    if (packageMissing(error, '@withanchor/seller')) throw new Stop(`the seller, @withanchor/seller, is not installed beside this command line. Run it with "${npxCommand()} sell ..."`);
    throw error;
  }
}

/** The folder of sellers, in the person's own state folder beside `payments` and `signer`. */
export const SELLING_FOLDER = 'selling';
/** The seller used when none is named. */
export const DEFAULT_SELLER = 'default';
/** The configuration file, in a seller's folder. */
export const SELLER_FILE = 'seller.json';

/** The sales ledger's name, beside the configuration on a test network. */
export const SALES_LEDGER = 'sales.ledger.jsonl';
/** The folder of ledgers with real funds, in the person's own state folder. */
export const FUNDS_FOLDER = 'funds';

/**
 * Where a seller's sales ledger is kept: beside its configuration file on a
 * test network, and in the `funds` folder where funds are real, named for
 * the network and the receiving address it is bound to.
 */
export function salesLedgerFor(
  configFile: string,
  seller: { network: { name: string; realFunds: boolean }; payTo: string },
  env: Record<string, string | undefined>,
  platform: string = process.platform,
  home: string = homedir(),
): string {
  if (!seller.network.realFunds) return join(dirname(configFile), SALES_LEDGER);
  const path = platform === 'win32' ? win32 : posix;
  return path.join(path.dirname(stateDir(env, platform, home)), FUNDS_FOLDER, `sales-${seller.network.name}-${seller.payTo.toLowerCase()}.ledger.jsonl`);
}

/**
 * Where a seller's MPP sales are kept: a ledger of their own, because a
 * sales ledger belongs to one network. Beside the configuration on a test
 * network, named for the network; in the `funds` folder where funds are
 * real, named for the network and the receiving address, as the other is.
 */
export function mppSalesLedgerFor(
  configFile: string,
  mpp: { network: { name: string; realFunds: boolean }; payTo: string },
  env: Record<string, string | undefined>,
  platform: string = process.platform,
  home: string = homedir(),
): string {
  if (!mpp.network.realFunds) return join(dirname(configFile), `sales-${mpp.network.name}.ledger.jsonl`);
  return salesLedgerFor(configFile, mpp, env, platform, home);
}

/** A seller's folder. The name is checked by the caller. */
export function sellerDir(name: string, env: Record<string, string | undefined>, platform: string = process.platform, home: string = homedir()): string {
  const path = platform === 'win32' ? win32 : posix;
  return path.join(path.dirname(stateDir(env, platform, home)), SELLING_FOLDER, name);
}

const USAGE = `usage:
  sell setup    [option]... [--seller <name> | --config <file>]
  sell setup    --real-funds [option]... [--seller <name> | --config <file>]
  sell init     [--seller <name> | --config <file>]
  sell start    [--seller <name> | --config <file>]
  sell check    [--url <address>] [--seller <name> | --config <file>]
  sell earnings [--seller <name> | --config <file>]
  sell receipt <payment> [--seller <name> | --config <file>]
  sell refund <sale> [--env <settings file> | --profile <name>] [--wait <seconds>] [--seller <name> | --config <file>]
  sell refund <sale> --sent <transaction>   [--seller <name> | --config <file>]
  sell refund <sale> --cancel               [--seller <name> | --config <file>]

setup does it all in one run, on test networks only: it asks, writes the
seller's configuration, starts the proxy, checks it, and goes on selling
until Ctrl-C. It sells over x402 and over MPP. With --deploy <domain> it writes
the files for a server of yours instead. Its options: sell setup --help

setup --real-funds makes a second seller from one that works there, for real
USDC on Base. It needs a person at a terminal: sell setup --real-funds --help

init asks a few plain questions and writes the seller's configuration: the
API to put a price on, the address payments go to, the routes and their
prices, and your refund terms. It takes an address and never makes or keeps
a key. It writes Base Sepolia, through x402.org's facilitator (Base
Sepolia's default, no account) unless you choose Coinbase's (a CDP API key)
or PayAI's. Choosing a facilitator: https://withanchor.dev/docs/facilitators/

start runs the proxy in front of your API until you stop it with Ctrl-C.
With Coinbase's facilitator it first checks, with one read that pays
nothing, that CDP_API_KEY_ID and CDP_API_KEY_SECRET are set and that
Coinbase accepts them, and does not start if not.
A request to a priced route is asked to pay; a paid one reaches the API.
Paths that are not listed are answered 404. The proxy holds no key. Every
sale is recorded in the sales ledger beside the configuration, and counted
as paid only once the chain shows it at its finalised block. Check that
ledger with "ledger check <file>".

check asks a running seller for the price of each priced route, once, and
hands each answer to the official x402 client, which Anchor did not write.
A route passes when that client reads the terms, builds a payment from
them, and would pay what the configuration says. Nothing is paid: the
payment is signed with a key made for the check, which holds nothing, and
is never sent. It also says how each route tells a buyer it is called, and
what is worth fixing. --url is where the seller answers: its public
address, to check it through whatever is in front of it. Default: the
address the configuration listens on. Exit 0: every priced route can be
paid by the official client; exit 1: one cannot, or nothing answered.

earnings shows what the sales the chain confirmed earned, by day (UTC) and
by route, with refunds taken off. Sales not confirmed yet, those a
facilitator claimed and the chain does not show, and payments that arrived
after a sale was cancelled are listed apart and never added in.

receipt shows the receipt for one sale, named by its id or its transaction:
who was paid, the buyer's address, what was bought, how much, when, the
transaction, whether it was delivered and whether it was refunded, with your
refund terms. Only for a sale the chain confirmed. Exit 1: the ledger holds
no such sale, or holds one that was never paid; exit 3: not confirmed yet.

refund sends a buyer's money back, once: the whole amount the sale received,
to the address that paid. A sale is named by its id or its transaction. It
needs a person at a terminal, who is shown the sale and types "refund": a
transfer cannot be taken back, and no option stands in for that person. The
transfer is made by "send", from the wallet your signer holds, under a rule
you signed that lists the buyer's address; without one, the command prints
the "policy create" line to run. --env or --profile name the payment
settings to send with, and --wait how long to keep asking the chain, as for
"send". The proxy then checks the chain at its finalised
block and records the refund; until then earnings and receipt show it as
started. A sale the chain has not confirmed yet, one no money arrived for
and one already refunded are refused, with the reason.
  --sent    record a refund you already made with any wallet. It sends
            nothing, and the proxy makes the same check on the chain
  --cancel  give up a refund that was started, so the buyer's kept answer is
            handed out again. Only when the ledger it was started with shows
            nothing was sent
Exit 3: the refund may have been sent and the chain has not confirmed it;
run it again later, and do not send it any other way. How to refund:
docs/seller.md.

earnings, receipt and refund only read the sales ledger, and can run while the
proxy does.

A configuration with "mpp" also sells over MPP, in OUSD on Tempo. Those
sales are kept in a sales ledger of their own. earnings reports them apart
and never adds one token to another, receipt finds a sale in either ledger,
refund is for x402 sales only, and check reads each route's MPP challenge
as well and holds it against the file.
To move what you earned to a safer wallet: docs/earnings.md.

--seller   another seller's configuration, kept beside the default one
--config   a configuration file of your own, named directly`;

/** The configuration file the arguments name, and the one argument a command may take besides (`receipt`'s payment). */
function parse(args: string[], io: SellIo, takes?: string): { path: string; argument?: string } {
  let seller: string | undefined;
  let config: string | undefined;
  let argument: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (takes !== undefined && !arg.startsWith('--') && argument === undefined) {
      argument = arg;
      continue;
    }
    if (arg !== '--seller' && arg !== '--config') throw new Usage(arg.startsWith('--') ? `unknown option ${arg.split('=')[0]!.slice(0, 30)}` : 'unexpected argument');
    const value = args[++i];
    if (value === undefined || value === '') throw new Usage(`${arg} needs a value`);
    if (arg === '--seller') seller = value;
    else config = value;
  }
  if (seller !== undefined && config !== undefined) throw new Usage('--seller names a seller in your own folder and --config a file: give one of them, not both');
  if (takes !== undefined && argument === undefined) throw new Usage(`name ${takes}`);
  const named = argument === undefined ? {} : { argument };
  if (config !== undefined) return { path: resolve(io.cwd, config), ...named };
  const name = seller ?? DEFAULT_SELLER;
  const problem = profileProblem(name);
  if (problem !== undefined) throw new Usage(`--seller: ${problem.replace('profile', 'seller')}`);
  return { path: resolve(sellerDir(name, io.env), SELLER_FILE), ...named };
}

/** Run `withanchor sell ...`. Returns the exit code. */
export async function runSell(args: string[], io: SellIo): Promise<number> {
  const [command, ...rest] = args;
  /** `sell setup --real-funds` is a command of its own, with its own options. */
  const real = command === 'setup' && rest.some((arg) => arg === '--real-funds' || arg.startsWith('--real-funds='));
  try {
    // `sell init --help` and the like explain every sell command, and do nothing else.
    if (command !== undefined && ['init', 'start', 'check', 'earnings', 'receipt', 'refund'].includes(command) && rest.some((arg) => arg === '--help' || arg === '-h')) {
      io.out(USAGE);
      return 0;
    }
    if (command === 'setup') {
      if (rest.some((arg) => arg === '--help' || arg === '-h')) {
        io.out(real ? SELL_REAL_USAGE : SELL_SETUP_USAGE);
        return 0;
      }
      const ledgers = (at: string, config: Parameters<typeof salesLedgerFor>[1] & { mpp?: Parameters<typeof mppSalesLedgerFor>[1] }, env: SellIo['env']) => ({
        x402: salesLedgerFor(at, config, env),
        ...(config.mpp ? { mpp: mppSalesLedgerFor(at, config.mpp, env) } : {}),
      });
      const commands: SellCommands = { start, check, load: loadSeller, read: configForReading, ledgers, untilStopped, npx: npxCommand() };
      if (real) {
        const { options, given, rest: named } = sellRealArgs(rest, publicAddress);
        const test = { path: parse(named, io).path, naming: namingOf(named) };
        return await runSellReal(options, given, test, realSellerFor(test, named, DEFAULT_SELLER), commands, io);
      }
      const { options, given, rest: named } = sellSetupArgs(rest);
      return await runSellSetup(options, given, { path: parse(named, io).path, naming: namingOf(named) }, commands, io);
    }
    if (command === 'init') return await init(parse(rest, io).path, io);
    if (command === 'start') return await start(parse(rest, io).path, io);
    if (command === 'check') {
      const { url, others } = urlOption(rest);
      return await check(parse(others, io).path, url, io);
    }
    if (command === 'earnings') return await earnings(parse(rest, io).path, io);
    if (command === 'receipt') {
      const { path, argument } = parse(rest, io, 'the sale: its id, or its transaction');
      return await receipt(path, argument!, io);
    }
    if (command === 'refund') {
      let options: RefundArgs;
      try {
        options = refundArgs(rest);
      } catch (error) {
        if (error instanceof RefundUsage) throw new Usage(error.message);
        throw error;
      }
      const { path, argument } = parse(options.rest, io, 'the sale: its id, or its transaction');
      // A person at a terminal, before anything is read.
      if (refundNeedsPerson(io)) return 2;
      const { config, ledger, sales } = await salesOf(path, io);
      // An MPP sale is paid on Tempo, where this command sends nothing: say so, and do nothing.
      const mpp = findSale(sales, argument!) ? undefined : await mppSalesOf(path, config, io);
      const mppSale = mpp ? findSale(mpp.sales, argument!) : undefined;
      if (mpp && mppSale) {
        throw new Stop(
          `sale ${mppSale.id} was paid over MPP, in ${mpp.network.token.label} on ${mpp.network.name}. This command sends refunds for x402 sales only. ` +
            `Pay the buyer, ${plain(mppSale.request.payer, 60)}, back from a wallet of your own on ${mpp.network.name}; nothing records it in the sales ledger in this release. Nothing was done`,
        );
      }
      const named = options.rest.findIndex((arg) => arg === '--seller' || arg === '--config');
      const naming = named < 0 ? '' : ` ${options.rest[named]} ${options.rest[named + 1]}`;
      return await runRefund(argument!, options, { config, ledger, sales, npx: npxCommand(), naming, seller: await loadSeller() }, io);
    }
    if (command === '--help' || command === '-h' || command === 'help' || command === undefined) {
      (command === undefined ? io.err : io.out)(USAGE);
      return command === undefined ? 2 : 0;
    }
    throw new Usage(`unknown command sell ${command.slice(0, 30)}`);
  } catch (error) {
    if (error instanceof Usage) {
      io.err(`sell${command === 'setup' ? ' setup' : ''}: ${error.message}`);
      io.err(real ? SELL_REAL_USAGE : command === 'setup' ? SELL_SETUP_USAGE : USAGE);
      return 2;
    }
    if (error instanceof Stop) {
      io.err(`sell ${command}: ${error.message}`);
      return 1;
    }
    throw error;
  }
}

/** Something that is a 32-byte key in hex, typed where an address goes. */
const LOOKS_LIKE_KEY = /^(0x)?[0-9a-fA-F]{64}$/;

async function init(path: string, io: SellIo): Promise<number> {
  if (existsSync(path)) throw new Stop(`${path} is already there, and is never replaced. Edit it, or name another with --seller <name>`);
  if (!io.terminal || !io.line) throw new Stop('this asks a few questions, at a terminal. Without one, write the file yourself: docs/seller.md section 3 says what it holds');
  const ask = async (question: string, fallback?: string): Promise<string> => {
    const answer = (await io.line!(`${question}${fallback !== undefined ? ` [${fallback}]` : ''}: `)).trim();
    return answer === '' && fallback !== undefined ? fallback : answer;
  };

  io.out('Anchor puts a price on an API you run, or one you are allowed to wrap. A few questions; nothing is written until the end.');
  const upstream = await ask('The address of the API, as the proxy reaches it', 'http://127.0.0.1:8080');
  const payTo = await ask('The address payments go to (0x...). An address only, never a key');
  if (payTo === '') {
    throw new Stop(
      'no address was given, so nothing was written. This command never makes or keeps a key. ' +
        `If you have no wallet yet, make one with the signer, at your own terminal: "${npxCommand()} signer init" seals a new wallet under a passphrase you type and prints its address. ` +
        `Then run "${npxCommand()} sell init" again with that address`,
    );
  }
  if (LOOKS_LIKE_KEY.test(payTo)) {
    throw new Stop('that is a key, and this asks for an address, not a key. Nothing was written and the key was not kept. If that key holds anything, treat it as seen and move what it holds');
  }

  const routes: Array<Record<string, unknown>> = [];
  for (;;) {
    const route = await ask(routes.length === 0 ? 'A route to put a price on, as METHOD /path (for example GET /v1/search, or GET /v1/reports/* for everything under it)' : 'Another route, as METHOD /path (leave empty when done)');
    if (route === '') {
      if (routes.length === 0) throw new Stop('at least one route is needed. Nothing was written');
      break;
    }
    const match = /^(\S+)\s+(\S+)$/.exec(route);
    if (!match) throw new Stop('a route is a method and a path, such as GET /v1/search. Nothing was written');
    const [, method, routePath] = match;
    const price = await ask(`Its price in USDC, such as 0.01, or "free" to pass it through unpriced`);
    routes.push(price.toLowerCase() === 'free' ? { method: method!.toUpperCase(), path: routePath, free: true } : { method: method!.toUpperCase(), path: routePath, price });
  }
  const terms = await ask('Your refund terms, in a sentence buyers will see (for example: Refunded in full if the API fails after payment)');
  const contact = await ask('Where a buyer asks for a refund (a mailto: or https: address)');
  const days = await ask('How many days a buyer has to ask', '7');
  const facilitator = await ask(
    'The facilitator: x402org (Base Sepolia\'s default, no account), coinbase (needs a CDP API key) or payai',
    'x402org',
  );
  if (facilitator !== 'x402org' && facilitator !== 'coinbase' && facilitator !== 'payai') throw new Stop('the facilitator is x402org, coinbase or payai. Nothing was written');

  const { DEFAULT_LIMITS, DEFAULT_UPSTREAM_LIMITS, parseSellerConfig, SellerConfigError } = await loadSeller();
  const file = {
    version: 1,
    // Every limit is written out, on at its default, so the seller sees what there is to change (docs/seller.md section 6).
    upstream: { url: upstream, ...DEFAULT_UPSTREAM_LIMITS },
    network: 'base-sepolia',
    payTo,
    facilitator: { use: facilitator },
    delivery: 'included',
    routes,
    refunds: { terms, contact, windowDays: /^\d+$/.test(days) ? Number(days) : days },
    limits: DEFAULT_LIMITS,
  };
  // Checked as `sell start` will check it. Coinbase's credential is set where the proxy starts, not now.
  const forTheCheck = facilitator === 'coinbase' ? { ...io.env, CDP_API_KEY_ID: 'set where the proxy starts', CDP_API_KEY_SECRET: 'set where the proxy starts' } : io.env;
  try {
    parseSellerConfig(JSON.stringify(file), forTheCheck);
  } catch (error) {
    if (error instanceof SellerConfigError) throw new Stop(`${error.message}. Nothing was written`);
    throw error;
  }
  mkdirSync(resolve(path, '..'), { recursive: true });
  writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`, { flag: 'wx' });

  io.out(`Written: ${path}`);
  io.out('It is for Base Sepolia, a test network. Once it works, "sell setup --real-funds" makes one for real USDC on Base from it.');
  if (facilitator === 'coinbase') {
    io.out('Coinbase\'s facilitator needs a CDP API key. Make a Secret API key at https://portal.cdp.coinbase.com/api-keys/secret, then set CDP_API_KEY_ID and CDP_API_KEY_SECRET in the terminal where you run sell start; they are never written in this file.');
    io.out('sell start checks the key with Coinbase before it takes any request. Step by step: https://withanchor.dev/docs/facilitators/');
  }
  io.out(`Next: ${npxCommand()} sell start${path.endsWith(`${DEFAULT_SELLER}${win32.sep}${SELLER_FILE}`) || path.endsWith(`${DEFAULT_SELLER}/${SELLER_FILE}`) ? '' : ` --config ${path}`}`);
  return 0;
}

async function start(path: string, io: SellIo): Promise<number> {
  if (!existsSync(path)) throw new Stop(`there is no seller configuration at ${path}. Make one with "${npxCommand()} sell init", or name a file with --config`);
  const { loadSellerConfig, MPP_SECRET_FILE, SellerConfigError, SellerStartRefused, startSeller } = await loadSeller();
  const { decimalFromUnits } = await import('@withanchor/core');
  let config: ReturnType<typeof loadSellerConfig>;
  try {
    config = loadSellerConfig(path, io.env);
  } catch (error) {
    if (error instanceof SellerConfigError) throw new Stop(error.message);
    throw error;
  }
  const ledger = salesLedgerFor(path, config, io.env);
  mkdirSync(dirname(ledger), { recursive: true });
  // MPP sales have a ledger of their own, and the secret that binds their challenges is kept beside the configuration.
  const mpp = config.mpp ? { ledger: mppSalesLedgerFor(path, config.mpp, io.env), secret: join(dirname(path), MPP_SECRET_FILE) } : undefined;
  if (mpp) mkdirSync(dirname(mpp.ledger), { recursive: true });
  let seller: Awaited<ReturnType<typeof startSeller>>;
  try {
    const { port, mpp: mppReach, ...reach } = io.sellerReach ?? {};
    seller = await startSeller(port === undefined ? config : { ...config, listen: { ...config.listen, port } }, {
      env: io.env,
      ledger,
      log: (line) => io.err(line),
      ...reach,
      ...(mpp ? { mpp: { ...mpp, ...mppReach } } : {}),
    });
  } catch (error) {
    if (error instanceof SellerStartRefused) throw new Stop(error.message);
    throw error;
  }
  io.out(`Selling ${config.upstream.url} on ${config.network.name}${config.realFunds ? ' (REAL FUNDS)' : ''}, paid to ${config.payTo}, through ${config.facilitator.use}${config.facilitator.use === 'other' ? ` at ${config.facilitator.url} (not one of the three facilitators Anchor tests against)` : ''}`);
  if (config.mpp) io.out(`Also over MPP on ${config.mpp.network.name}${config.mpp.network.realFunds ? ' (REAL FUNDS)' : ''}, paid in ${config.mpp.network.token.label} to ${config.mpp.payTo}.`);
  io.out(`Listening on ${seller.url}. Delivery: ${config.delivery}. Any path not listed is answered 404.`);
  io.out(`Sales are recorded in ${ledger}, and counted as paid once the chain shows them at its finalised block.`);
  if (mpp) io.out(`MPP sales are recorded apart, in ${mpp.ledger}: a sales ledger belongs to one network. They are delivered once the proxy has read the transfer from Tempo itself.`);
  const width = Math.max(...config.routes.map((route) => `${route.method} ${route.path}`.length));
  for (const route of config.routes) {
    const name = `${route.method} ${route.path}`.padEnd(width);
    const overMpp = config.mpp && route.mppAmount !== undefined ? `, or ${decimalFromUnits(route.mppAmount, config.mpp.network.token.decimals)} ${config.mpp.network.token.label} over MPP` : '';
    io.out(`  ${name}  ${route.free ? 'free' : `${decimalFromUnits(route.amount!, config.network.token.decimals)} ${config.token}${overMpp}${route.flow === 'upfront' ? ', settled before the API is called' : ''}`}`);
  }
  const { limits, upstream } = config;
  const rate = (rule: false | { requests: number; seconds: number }, per: string) => (rule === false ? `no limit per ${per}` : `${rule.requests} per ${per} in ${rule.seconds} s`);
  io.out(
    `Limits: ${rate(limits.perSource, 'source')}, ${rate(limits.perBuyer, 'buyer')}, ${limits.blockedBuyers.length} buyer${limits.blockedBuyers.length === 1 ? '' : 's'} blocked; ` +
      `requests up to ${upstream.maxRequestBytes} bytes, the API ${upstream.timeoutSeconds} s and ${upstream.maxResponseBytes} bytes.`,
  );
  if (!seller.ready()) io.out(`The facilitator is not answering yet: priced routes ${config.mpp && seller.mppReady() ? 'are on offer over MPP alone' : 'answer 503'} until it does.`);
  if (config.mpp && !seller.mppReady()) io.out('The Tempo endpoint is not answering yet, or answers for another chain: no MPP payment is taken until it answers for the right one.');
  io.out('Stop it with Ctrl-C.');
  await (io.stopSeller ?? untilStopped)(seller);
  await seller.close();
  return 0;
}

/**
 * The configuration, read to find the sales ledger and to describe the
 * seller, and for nothing else. The proxy's credentials are not needed to
 * read a ledger: the variables the file names, and Coinbase's, are given
 * stand-ins, and no value from the environment is read at all.
 */
async function configForReading(path: string) {
  if (!existsSync(path)) throw new Stop(`there is no seller configuration at ${path}. "${npxCommand()} sell setup" makes one. Or name the seller with --seller, or its file with --config`);
  const { CDP_VARIABLES, loadSellerConfig, SellerConfigError } = await loadSeller();
  const names: string[] = [...CDP_VARIABLES];
  try {
    const file = JSON.parse(readFileSync(path, 'utf8')) as { upstream?: { headersFromEnv?: unknown }; saleWebhookFromEnv?: unknown } | null;
    const named = file?.upstream?.headersFromEnv;
    if (typeof named === 'object' && named !== null) for (const variable of Object.values(named)) if (typeof variable === 'string') names.push(variable);
    if (typeof file?.saleWebhookFromEnv === 'string') names.push(file.saleWebhookFromEnv);
  } catch {
    // Not JSON: the loader says so.
  }
  const standIns = Object.fromEntries(names.map((name) => [name, 'not read: not needed to read the sales ledger']));
  try {
    return loadSellerConfig(path, standIns);
  } catch (error) {
    if (error instanceof SellerConfigError) throw new Stop(error.message);
    throw error;
  }
}

/** The seller's sales, read without opening the ledger for writing. A ledger that is not there holds none. */
async function salesOf(path: string, io: SellIo) {
  const config = await configForReading(path);
  const ledger = salesLedgerFor(path, config, io.env);
  const { SaleLedger } = await import('@withanchor/core');
  try {
    return { config, ledger, sales: SaleLedger.read(ledger, { network: config.network, payTo: config.payTo }) };
  } catch (error) {
    throw new Stop(`the sales ledger ${ledger} cannot be read (${plain((error as Error).message)}). Check it with: ${npxCommand()} ledger check ${ledger}`);
  }
}

/** The seller's MPP sales, for a configuration with `mpp`, read the same way from their own ledger. Undefined without `mpp`. */
async function mppSalesOf(path: string, config: Awaited<ReturnType<typeof configForReading>>, io: SellIo) {
  if (!config.mpp) return undefined;
  const { network, payTo } = config.mpp;
  const ledger = mppSalesLedgerFor(path, config.mpp, io.env);
  const { SaleLedger } = await import('@withanchor/core');
  try {
    return { network, payTo, ledger, sales: SaleLedger.read(ledger, { network: { id: network.id, realFunds: network.realFunds }, payTo }) };
  } catch (error) {
    throw new Stop(`the sales ledger ${ledger} cannot be read (${plain((error as Error).message)}). Check it with: ${npxCommand()} ledger check ${ledger}`);
  }
}

/**
 * The refunds a person started with `sell refund` that the ledger does not
 * record yet, by sale: what each refund file says. A file is a claim, and
 * is shown as one.
 */
async function startedRefunds(ledger: string, sales: readonly { id: string; facts: readonly string[] }[]): Promise<Map<string, StartedRefund>> {
  const { readRefundFile, refundFileSales, refundsFolderFor } = await loadSeller();
  const folder = refundsFolderFor(ledger);
  const started = new Map<string, StartedRefund>();
  let ids: string[];
  try {
    ids = refundFileSales(folder);
  } catch {
    return started;
  }
  for (const id of ids) {
    if (sales.find((sale) => sale.id === id)?.facts.includes('refunded')) continue;
    const file = readRefundFile(folder, id);
    if (file === undefined) continue;
    started.set(id, 'problem' in file ? { unreadable: true } : { amount: file.amount, startedAt: file.startedAt, ...(file.transaction ? { transaction: file.transaction } : {}) });
  }
  return started;
}

/** An address a seller answers at, as `--url` takes it. */
function publicAddress(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Usage('--url must be an address such as https://api.example.com');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Usage('--url must start with http:// or https://');
  if (parsed.username !== '' || parsed.password !== '') throw new Usage('--url must not carry a name or a password');
  if (parsed.search !== '' || parsed.hash !== '') throw new Usage('--url is the address the seller answers at, with no query and no fragment');
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

/** `sell check`'s own option, taken out of the arguments: `--url <address>`. */
function urlOption(args: string[]): { url?: string; others: string[] } {
  const others: string[] = [];
  let url: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '--url') {
      others.push(args[i]!);
      continue;
    }
    const value = args[++i];
    if (value === undefined || value === '') throw new Usage('--url needs a value');
    if (url !== undefined) throw new Usage('--url is given once');
    url = publicAddress(value);
  }
  return { ...(url === undefined ? {} : { url }), others };
}

/**
 * `sell check`: whether the official x402 client can pay each priced route
 * of a running seller. It reads the configuration as `earnings` does, with
 * no credential, sends one unpaid request for each priced route, and pays
 * nothing. For a configuration with `mpp` each answer's MPP challenge is
 * read too and held against the file; the check passes only when every
 * priced route can be paid over both.
 */
async function check(path: string, given: string | undefined, io: SellIo): Promise<number> {
  const config = await configForReading(path);
  const { checkSeller } = await loadSeller();
  const { decimalFromUnits } = await import('@withanchor/core');
  const { host, port } = config.listen;
  // An address that means "every interface" is listened on and not called.
  const local = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host.includes(':') ? `[${host}]` : host;
  const url = given ?? `http://${local}:${port}`;
  const priced = config.routes.filter((route) => !route.free);
  if (priced.length === 0) {
    io.out(`${path} has no priced route, so there is nothing for a buyer to pay and nothing to check.`);
    return 0;
  }
  io.out(`Checking the seller at ${url} with the official x402 client (@x402/core and @x402/evm, not Anchor's own buyer).`);
  io.out(`One unpaid request for each priced route. Nothing is paid.`);
  if (config.mpp) io.out(`Each answer is also read for its MPP challenge, in ${config.mpp.network.token.label} on ${config.mpp.network.name}, which is held against this file. Nothing is signed for it.`);
  io.out('');
  const checks = await checkSeller(config, { url });
  const priceOf = (route: (typeof checks)[number]['route']) => `${decimalFromUnits(route.amount!, config.network.token.decimals)} ${config.token}`;
  const width = Math.max(...checks.map((one) => `${one.route.method} ${one.route.path}`.length));
  const priceWidth = Math.max(...checks.map((one) => priceOf(one.route).length));
  for (const one of checks) {
    const name = `${one.route.method} ${one.route.path}`.padEnd(width);
    const price = priceOf(one.route).padEnd(priceWidth);
    const verdict = one.result === 'payable' ? 'the official client can pay' : one.result === 'no_answer' ? 'no answer' : one.result === 'differs' ? 'NOT what the configuration says' : 'the official client CANNOT pay';
    io.out(`  ${name}  ${price}  ${verdict}`);
    if (one.reason !== undefined) io.out(`      ${one.reason}`);
    if (one.declares !== undefined) io.out(`      says it is called with: ${one.declares}`);
    for (const note of one.notes) io.out(`      to fix: ${note}`);
    if (config.mpp && one.mpp !== undefined) {
      const mppPrice = `${decimalFromUnits(one.route.mppAmount!, config.mpp.network.token.decimals)} ${config.mpp.network.token.label}`;
      const mppVerdict = { offered: 'the challenge is what this file says', differs: 'NOT what this file says', not_offered: 'NOT offered', unreadable: 'the challenge CANNOT be read' }[one.mpp.result];
      io.out(`      over MPP: ${mppPrice}, ${mppVerdict}`);
      if (one.mpp.reason !== undefined) io.out(`          ${one.mpp.reason}`);
    }
  }
  io.out('');
  const payable = checks.filter((one) => one.result === 'payable').length;
  const offered = checks.filter((one) => one.mpp?.result === 'offered').length;
  if (checks.every((one) => one.result === 'no_answer')) {
    io.err(`sell check: nothing answered at ${url}. Start the seller with "${npxCommand()} sell start", or name where it answers with --url`);
    return 1;
  }
  io.out(`${payable} of ${checks.length} priced route${checks.length === 1 ? '' : 's'} can be paid by the official x402 client.`);
  if (config.mpp) io.out(`${offered} of ${checks.length} priced route${checks.length === 1 ? '' : 's'} offer${checks.length === 1 ? 's' : ''} MPP as this file says. This reads the challenge; it does not show a client paying it.`);
  if (payable === checks.length && (!config.mpp || offered === checks.length)) {
    io.out(`This shows that a buyer can read the terms and build a payment. It does not show a payment settling: for that, pay a route once on a test network.`);
    return 0;
  }
  return 1;
}

async function earnings(path: string, io: SellIo): Promise<number> {
  const { config, ledger, sales } = await salesOf(path, io);
  const facts = { payTo: config.payTo, network: { name: config.network.name, id: config.network.id, realFunds: config.realFunds }, token: config.network.token };
  for (const line of earningsReport(sales, facts, ledger, await startedRefunds(ledger, sales))) io.out(line);
  // MPP sales: another token on another network, from another ledger. Reported apart, and never added to the above.
  const mpp = await mppSalesOf(path, config, io);
  if (mpp) {
    io.out('');
    io.out(`over MPP, in ${mpp.network.token.label}: another token on another network, counted apart and never added to the above`);
    for (const line of earningsReport(mpp.sales, { payTo: mpp.payTo, network: { name: mpp.network.name, id: mpp.network.id, realFunds: mpp.network.realFunds }, token: mpp.network.token }, mpp.ledger)) io.out(line);
    if (mpp.sales.length > 0) io.out(`What is owed back for an MPP sale is paid back from a wallet of your own: "${npxCommand()} sell refund" sends refunds for x402 sales only.`);
  }
  return 0;
}
async function receipt(path: string, asked: string, io: SellIo): Promise<number> {
  const { config, ledger, sales } = await salesOf(path, io);
  const seller = { payTo: config.payTo, network: config.network, token: config.network.token, refunds: config.refunds, ...(config.listing ? { listing: config.listing } : {}) };
  // A sale the x402 ledger does not hold may be an MPP sale: those are in their own ledger.
  const mpp = findSale(sales, asked) ? undefined : await mppSalesOf(path, config, io);
  if (mpp) {
    if (findSale(mpp.sales, asked)) {
      return printReceipt(saleReceipt(mpp.sales, asked, { ...seller, payTo: mpp.payTo, network: mpp.network, token: mpp.network.token }, mpp.ledger), io, 'sell receipt');
    }
    return printReceipt({ refused: `no receipt: neither sales ledger, ${ledger} nor ${mpp.ledger}, holds a sale ${plain(asked, 80)}. A receipt is made only from a sale a ledger holds`, code: 1 }, io, 'sell receipt');
  }
  return printReceipt(saleReceipt(sales, asked, seller, ledger, await startedRefunds(ledger, sales)), io, 'sell receipt');
}

/** Until the process is asked to stop. */
function untilStopped(): Promise<void> {
  return new Promise((resolve) => {
    const stop = () => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      resolve();
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
}
