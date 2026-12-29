/**
 * `withanchor sell setup --real-funds`: from a seller that works on the test
 * networks to a second one, for real USDC on Base.
 *
 *   1  the test seller's file, read with the parser. Without one there is no
 *      way in: `sell setup` comes first
 *   2  what the proxy would not start with: a wallet key beside it, a
 *      credential that is not set, a port that is taken
 *   3  what changes, in plain words
 *   4  the address that is paid, typed whole; each price, and the refund
 *      terms, kept with Enter or changed
 *   5  all of it once more, and the network's name, typed
 *   6  a file of its own, whole or not at all
 *   7  `sell start` with it, and `sell check` against it, here and at the
 *      public address where one is given
 *
 * It is always a person at a terminal who does this. No option gives the
 * address, a price or the network's name, and without a terminal nothing is
 * written, whatever the options say.
 *
 * The test seller is only read. The new one has a folder beside it, named
 * for it (`default-real-funds`), because a test network and real funds are
 * never in one file. The new file is made from the test file as the parser
 * read it, and is held against it field by field before it is written: a
 * setting that this command does not know how to carry over stops it, and is
 * not left out in silence. What does change is the network, the address, the
 * facilitator where the test one takes no real funds, and what the person
 * changed. Sales over MPP are left out, and it says so: no real payment on
 * Tempo is on record.
 *
 * A file for real funds that is there is never replaced or edited: a second
 * run asks nothing, starts that seller and checks it.
 *
 * It pays nothing and sells nothing by itself. No sale is shown to work by
 * it, and it says that too.
 *
 * With `--deploy <domain>` it writes the folder for a server instead
 * (sell-deploy.ts) and starts nothing.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, normalize, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { decimalFromUnits } from '@withanchor/core';
import type { SellerConfig, SellerRoute } from '@withanchor/seller';
import { Interrupted } from '@withanchor/signer';
import { networkNamed } from '@withanchor/x402';
import { plain, Stop, Usage } from './rule-terms.ts';
import { folderFor, hostNameFrom, NEVER_COPIED, NOT_A_HOST_NAME, refuseOther, runDeploy, schemasOf, serverProblem, type Deploy } from './sell-deploy.ts';
import { asker, asText, checkSaleWebhook, forSale, ledgersUsable, NotThis, orNot, portFree, portFrom, problemWith, refuseKey, sellAndCheck, takes, type SellCommands, type SellerNamed } from './sell-setup.ts';
import type { SellIo } from './sell.ts';
import { profileProblem } from './settings.ts';
import { cliVersion } from './version.ts';
import { writeWhole } from './whole-file.ts';

type Seller = typeof import('@withanchor/seller');

/** The one network this is for, and what a person types to say so. */
const NETWORK = networkNamed('base-mainnet');
/** Added to a test seller's name for the one with real funds. */
export const REAL_SELLER = '-real-funds';
const DOCS = 'https://withanchor.dev/docs/sell-real-funds/';

export const SELL_REAL_USAGE = `usage: withanchor sell setup --real-funds [option]...

Makes a second seller, for REAL USDC on Base, from one that works on the test
networks: run "sell setup" first. It shows what changes, asks for the address
real payments go to, reads your prices and refund terms back to you, and has
you type the network's name. Then it writes a file of its own, starts the
proxy, runs "sell check" against it, and goes on selling until Ctrl-C. It pays
nothing, and it never asks for a key.

It needs a person at a terminal. No option gives the address, a price or the
network's name. The test seller's file is read and never changed.

  --seller <name>            the test seller to start from. Default: the default
                             one. The new one is <name>${REAL_SELLER}
  --config <file>            a test seller's file of your own, named directly.
                             The new one is in a folder beside it
  --url <address>            the public address buyers use: checked too, once it
                             runs. Your HTTPS server has to pass it on already
  --port <n>                 the port the proxy listens on. Default: the test one's
  --facilitator <name>       payai or coinbase. Default: the test seller's, or
                             payai where that one is for test networks only
  --sale-webhook <VARIABLE>  the environment variable that holds the https address
                             to send a message to for each sale the chain confirms.
                             Its name, never its value

To sell from a server of your own, over HTTPS:
  --deploy <domain>          write a folder to copy to that server, for this host
                             name, and end. It starts nothing
  --deploy-to <folder>       where to write it. Default: anchor-seller-<domain>,
                             in this folder

A file for real funds that is there already is never replaced: run again, this
starts that seller and checks it, and asks nothing.

Exit 0: it sold until you stopped it, and the check passed; with --deploy, the
folder is written. 1: it could not go on, or the check did not pass. 2: a wrong
option, or nobody at a terminal.`;

export interface RealOptions {
  url?: string;
  port?: number;
  facilitator?: 'payai' | 'coinbase';
  saleWebhook?: string;
  deploy?: Deploy;
}

const ASKED = 'you are asked, at the terminal, for what is paid with real money';
const FROM_TEST = 'it is taken from the test seller. Change it there first, or in the new file afterwards';
/** Options of `sell setup` that have no place here, and why. */
const NOT_HERE: Readonly<Record<string, string>> = {
  '--network': `it is for ${NETWORK.name} alone, and that name is typed by you, at the end`,
  '--pay-to': ASKED,
  '--price': ASKED,
  '--refund-terms': ASKED,
  '--refund-contact': ASKED,
  '--refund-days': ASKED,
  '--pay-to-is': 'real funds on Tempo are not supported',
  '--tempo-pay-to': 'real funds on Tempo are not supported',
  '--api': FROM_TEST,
  '--charge': FROM_TEST,
  '--method': FROM_TEST,
  '--example': FROM_TEST,
};

/** The options, without `--seller` and `--config`, which are left in `rest`. `addressOf` holds `--url` to what `sell check` takes. */
export function sellRealArgs(args: string[], addressOf: (url: string) => string): { options: RealOptions; given: boolean; rest: string[] } {
  const options: RealOptions = {};
  const rest: string[] = [];
  const seen = new Set<string>();
  let domain: string | undefined;
  let to: string | undefined;
  const values: Record<string, (value: string) => void> = {
    '--url': (value) => void (options.url = addressOf(value)),
    '--port': (value) => void (options.port = portFrom(value)),
    '--facilitator': (value) => {
      if (value === 'x402org') throw new Usage('--facilitator: x402.org\'s is for test networks only. With real funds it is payai, the default, or coinbase');
      if (value !== 'payai' && value !== 'coinbase') throw new Usage('--facilitator must be payai or coinbase');
      options.facilitator = value;
    },
    '--sale-webhook': (value) => void (options.saleWebhook = value),
    '--deploy': (value) => {
      domain = hostNameFrom(value);
      if (domain === undefined) throw new Usage(NOT_A_HOST_NAME);
    },
    '--deploy-to': (value) => void (to = value),
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    refuseKey(arg.replace(/^-+/, ''));
    if (arg === '--real-funds') continue;
    if (!arg.startsWith('--')) throw new Usage('unexpected argument');
    const equals = arg.indexOf('=');
    const name = equals < 0 ? arg : arg.slice(0, equals);
    if (Object.hasOwn(NOT_HERE, name)) throw new Usage(`${name} is not for --real-funds: ${NOT_HERE[name]}`);
    const ours = Object.hasOwn(values, name);
    if (!ours && name !== '--seller' && name !== '--config') throw new Usage(name === '--real-funds' ? '--real-funds takes no value' : `unknown option ${plain(name, 30)}`);
    const value = equals < 0 ? args[++i] : arg.slice(equals + 1);
    if (value === undefined || value.trim() === '') throw new Usage(`${name} needs a value`);
    refuseKey(value);
    if (!ours) {
      rest.push(name, value);
      continue;
    }
    if (seen.has(name)) throw new Usage(`${name} is given once`);
    seen.add(name);
    values[name]!(value.trim());
  }
  if (to !== undefined && domain === undefined) throw new Usage('--deploy-to goes with --deploy <domain>');
  if (domain !== undefined) {
    if (options.url !== undefined) throw new Usage(`--url goes with a seller that is started here. With --deploy its address is https://${domain}`);
    options.deploy = { domain, ...(to === undefined ? {} : { to }) };
  }
  return { options, given: ['--port', '--facilitator', '--sale-webhook'].some((name) => seen.has(name)), rest };
}

/** Where the seller with real funds is kept, for the test seller that was named: a folder beside it. */
export function realSellerFor(test: SellerNamed, rest: readonly string[], fallback: string): SellerNamed {
  const at = rest.indexOf('--config');
  if (at >= 0) {
    const path = join(dirname(test.path), `${basename(test.path).replace(/\.json$/i, '')}${REAL_SELLER}`, 'seller.json');
    return { path, naming: ` --config ${/\s/.test(path) ? `"${path}"` : path}` };
  }
  const name = `${rest[rest.indexOf('--seller') + 1] ?? fallback}${REAL_SELLER}`;
  if (profileProblem(name) !== undefined) throw new Usage(`--seller: that name is too long to add "${REAL_SELLER}" to, which is what the seller with real funds is named. Copy the test seller to a folder with a shorter name`);
  return { path: join(dirname(dirname(test.path)), name, basename(test.path)), naming: ` --seller ${name}` };
}

// ---- The new file, from the test one

interface Chosen {
  payTo: string;
  /** The price of each route, in order. A free route has none. */
  prices: Array<string | undefined>;
  refunds: SellerConfig['refunds'];
  facilitator: SellerConfig['facilitator'];
  port: number;
  saleWebhook?: string;
}

/** Every setting of the test seller, written out, with what was chosen for real funds in its place. */
function fileFor(test: SellerConfig, chosen: Chosen): Record<string, unknown> {
  const { url, headersFromEnv, timeoutSeconds, maxRequestBytes, maxResponseBytes } = test.upstream;
  const { keepHours, maxTotalBytes, stated } = test.redelivery;
  return {
    version: 1,
    upstream: { url, ...(Object.keys(headersFromEnv).length === 0 ? {} : { headersFromEnv }), timeoutSeconds, maxRequestBytes, maxResponseBytes },
    listen: { host: test.listen.host, port: chosen.port },
    network: NETWORK.name,
    realFunds: true,
    payTo: chosen.payTo,
    facilitator: chosen.facilitator.use === 'other' ? { url: chosen.facilitator.url } : { use: chosen.facilitator.use },
    delivery: test.delivery,
    routes: test.routes.map((route, i) => ({
      method: route.method,
      path: route.path,
      ...(route.free ? { free: true } : { price: chosen.prices[i], ...(route.flow === 'authorization' ? {} : { flow: route.flow }) }),
      ...Object.fromEntries((['description', 'mimeType', 'inputSchema', 'outputSchema'] as const).flatMap((name) => (route[name] === undefined ? [] : [[name, route[name]]]))),
    })),
    refunds: chosen.refunds,
    ...(test.listing === undefined ? {} : { listing: test.listing }),
    limits: test.limits,
    ...(stated ? { redelivery: { keepHours, maxTotalBytes } } : {}),
    ...(chosen.saleWebhook === undefined ? {} : { saleWebhookFromEnv: chosen.saleWebhook }),
  };
}

/** What has to be the same in both. A field a later version adds is in it by itself, and stops this command until it is carried over. */
function carried(config: SellerConfig): unknown {
  const { file: _file, network: _network, realFunds: _realFunds, payTo: _payTo, mpp: _mpp, facilitator: _facilitator, refunds: _refunds, saleWebhookFromEnv: _webhook, listen, routes, ...rest } = config;
  return { ...rest, host: listen.host, routes: routes.map(({ price: _price, amount: _amount, mppAmount: _mppAmount, ...route }) => route) };
}

/** The file, read as `sell start` will read it, and held against the test seller and what was chosen. Throws `Stop`, with nothing written. */
function readBack(text: string, test: SellerConfig, chosen: Chosen, seller: Seller, env: SellIo['env']): SellerConfig {
  let made: SellerConfig;
  try {
    made = seller.parseSellerConfig(text, env);
  } catch (error) {
    if (error instanceof seller.SellerConfigError) throw new Stop(`${error.message}. Nothing was written`);
    throw error;
  }
  const right =
    made.network.name === NETWORK.name && made.realFunds && made.mpp === undefined && made.payTo.toLowerCase() === chosen.payTo.toLowerCase() &&
    made.listen.port === chosen.port && isDeepStrictEqual(made.facilitator, chosen.facilitator) && isDeepStrictEqual(made.refunds, chosen.refunds) &&
    made.saleWebhookFromEnv === chosen.saleWebhook && isDeepStrictEqual(made.routes.map((route) => route.price), chosen.prices);
  if (!right || !isDeepStrictEqual(carried(made), carried(test))) throw new Stop('the new file would not say what the test seller\'s does, so it was not written. That is a fault in this command, and not in your file');
  return made;
}

/** The variables whose values the proxy needs, given a stand-in: on its way to a server they are set there, and not here. */
function withServerValues(test: SellerConfig, options: RealOptions, seller: Seller): Record<string, string> {
  const names = [...Object.values(test.upstream.headersFromEnv), ...seller.CDP_VARIABLES, ...[options.saleWebhook, test.saleWebhookFromEnv].filter((name) => name !== undefined)];
  return Object.fromEntries(names.map((name) => [name, 'set on the server']));
}

// ---- The questions

/** The priced routes that are sold at one address for one price: one question for each. */
function priceGroups(routes: readonly SellerRoute[]): Array<{ path: string; methods: string[]; at: number[]; amount: string }> {
  const groups = new Map<string, { path: string; methods: string[]; at: number[]; amount: string }>();
  routes.forEach((route, i) => {
    if (route.free) return;
    const key = `${route.path}\n${route.amount}`;
    const group = groups.get(key) ?? { path: route.path, methods: [], at: [], amount: route.amount! };
    group.methods.push(route.method);
    group.at.push(i);
    groups.set(key, group);
  });
  return [...groups.values()];
}

async function askReal(test: SellerConfig, seller: Seller, io: SellIo): Promise<Pick<Chosen, 'payTo' | 'prices' | 'refunds'>> {
  const answer = asker(io);
  const take = takes(seller);
  io.out('');
  io.out(`Who is paid. The test seller is paid at ${test.payTo}.`);
  io.out('That address is not taken over by itself: real money sent to a wrong one is gone. Give one of a');
  io.out('wallet whose key you hold and have at hand. At an address an exchange gave you, or one whose key');
  io.out('you do not have, what buyers pay can be lost.');
  const payTo = await answer('', undefined, 'The address real payments go to, typed or pasted whole (0x...)', undefined, (text) => {
    if (text === '') throw new NotThis('there is no default here. Give the whole address, also when it is the one above');
    return take.address(text);
  });
  if (payTo === payTo.toLowerCase()) io.out('  Written without capitals, an address does not show a mistyped digit. Compare it with your wallet.');

  io.out('');
  io.out('The prices are now real money. Enter keeps the one in brackets.');
  const prices: Chosen['prices'] = test.routes.map(() => undefined);
  for (const { path, methods, at, amount } of priceGroups(test.routes)) {
    const price = await answer('', undefined, `The price of ${methods.join(' or ')} ${path} in ${NETWORK.token.label}`, decimalFromUnits(amount, test.network.token.decimals), (text) => {
      const typed = text.replace(/^\$\s*/, '');
      orNot(problemWith(seller, { network: NETWORK.name, realFunds: true, routes: [{ method: 'GET', path: '/', price: typed }] }));
      return typed;
    });
    for (const i of at) prices[i] = price;
  }

  io.out('');
  io.out('Buyers see your refund terms with every price and on every receipt. A refund is paid by you, from a');
  io.out('wallet of yours. Enter keeps what is in brackets.');
  const terms = await answer('', undefined, 'Your refund terms, in a sentence', test.refunds.terms, take.terms);
  const contact = await answer('', undefined, 'Where a buyer asks for one: an e-mail address, or an https: page', test.refunds.contact, take.contact);
  const windowDays = await answer('', undefined, 'How many days a buyer has to ask', String(test.refunds.windowDays), take.days);
  return { payTo, prices, refunds: { terms, contact, windowDays } };
}

/** Where the money passes, in a sentence: the facilitator, and why it is another one than the test seller's. */
function throughWhom(test: SellerConfig, chosen: SellerConfig['facilitator']): string {
  const names = { payai: 'PayAI\'s facilitator', coinbase: 'Coinbase\'s facilitator', x402org: 'x402.org\'s facilitator', other: `the facilitator at ${chosen.url}, not one that Anchor tests against` };
  return `${names[chosen.use]}${test.facilitator.use === 'x402org' ? '. x402.org\'s, which the test seller uses, is for test networks only' : ''}`;
}

/** The network's name, typed: the one thing that lets a file for real funds be written. */
async function confirmNetwork(deploy: Deploy | undefined, io: SellIo): Promise<void> {
  const typed = (await io.line!(`Type ${NETWORK.name} to write this file${deploy ? '' : ' and start selling for real USDC'}. Anything else writes nothing: `)).trim();
  refuseKey(typed);
  if (typed !== NETWORK.name) throw new Stop(`that is not ${NETWORK.name}. Nothing was written, and nothing was started`);
}

// ---- The files

/** The examples the routes name, by their path from the seller's folder, held to what the proxy holds them to. */
function examplesOf(test: SellerConfig, seller: Seller): Map<string, string> {
  const examples = new Map<string, string>();
  try {
    for (const route of test.routes) seller.readRouteSchemas(test.file, route, `the route ${route.method} ${route.path}`);
    for (const file of schemasOf(test)) {
      if (NEVER_COPIED.test(normalize(file).replaceAll('\\', '/')) || resolve(dirname(test.file!), file) === resolve(test.file!)) throw new Error(`a route names ${plain(file, 100)} as an example, and that file is never copied. Name another one`);
      examples.set(file, readFileSync(join(dirname(test.file!), file), 'utf8'));
    }
  } catch (error) {
    throw new Stop(`${plain((error as Error).message, 300)}. Nothing was written`);
  }
  return examples;
}

function writeReal(path: string, text: string, examples: ReadonlyMap<string, string>, io: SellIo): string[] {
  const dir = dirname(path);
  const next = 'Run this again to see what is there';
  const wrote: string[] = [];
  for (const [name, example] of examples) {
    const file = join(dir, name);
    if (existsSync(file) && readFileSync(file, 'utf8') !== example) throw new Stop(`${file} is there already and says something else. Nothing is ever replaced: move it away, and run this again. There is no seller for real funds yet`);
  }
  try {
    mkdirSync(dir, { recursive: true });
    io.wrote?.('folder');
    for (const [name, example] of examples) {
      const file = join(dir, name);
      if (existsSync(file)) continue;
      mkdirSync(dirname(file), { recursive: true });
      writeWhole(file, example, next);
      wrote.push(file);
      io.wrote?.('example');
    }
    writeWhole(path, text, next);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (error instanceof Stop || typeof code !== 'string') throw error;
    throw new Stop(`the seller's file could not be written (${code}). There is no seller at ${path}. Put that right and run this again`);
  }
  io.wrote?.('seller');
  return wrote;
}

// ---- The ending

function sayEnding(test: SellerNamed, real: SellerNamed, config: SellerConfig, url: string, publicUrl: string | undefined, passed: boolean, seller: Seller, commands: SellCommands, io: SellIo): void {
  const by = (command: string) => `${commands.npx} sell ${command}${real.naming}`;
  io.out('');
  if (passed) {
    io.out(`ON SALE FOR REAL FUNDS, on ${config.network.name}:`);
    for (const line of forSale(config, publicUrl ?? url)) io.out(`  ${line}`);
    io.out('');
    io.out(`Checked${publicUrl === undefined ? '' : ', here and at your public address'}: the official x402 client read the terms of every route and built a payment for`);
    io.out('what your file says. No payment was made, so no sale with real USDC has been shown to work. The');
    io.out('first one shows it. Once the chain has it, at its finalised block, so does:');
    io.out(`  ${by('earnings')}`);
  } else {
    io.out('IT IS RUNNING, FOR REAL FUNDS, AND THE CHECK DID NOT PASS. What to put right is above. Your file is');
    io.out('kept as it is. To take no payments until then, stop it with Ctrl-C.');
  }
  io.out('');
  if (publicUrl === undefined && /^http:\/\/(127\.0\.0\.1|\[::1\]):/.test(url)) io.out('This address works from this machine only. For buyers, put your own HTTPS server in front of it.');
  io.out(`${publicUrl === undefined ? 'Then check what buyers get' : 'Check it again'}, from another terminal. It pays nothing:`);
  io.out(`  ${commands.npx} sell check --url ${publicUrl ?? '<public address>'}${real.naming}`);
  io.out('');
  io.out(`Paid to ${config.payTo}. Anchor has no key for it, and nobody can call a payment back.`);
  io.out(`Refunds: "${by('refund <sale>')}" sends one back, from a wallet of yours.`);

  const ledger = commands.ledgers(real.path, config, io.env).x402;
  const files: Array<[string, string]> = [
    [real.path, 'this seller: yours to edit; it is read at the start'],
    ...schemasOf(config).map((name): [string, string] => [join(dirname(real.path), name), 'an example that buyers see']),
    [ledger, 'the sales with real funds. Back it up'],
    [seller.answersFolderFor(ledger), 'paid answers, kept to send again to a buyer that lost one'],
    [test.path, 'your test seller, as it was'],
  ];
  io.out('');
  io.out('The files:');
  for (const [file, what] of files) if (existsSync(file)) io.out(`  ${file}\n      ${what}`);
  io.out('');
  io.out('After a crash or a power cut the lock beside the sales may be left, and with real funds no start');
  io.out('takes it over. Once you are sure that no other seller writes those sales, remove it:');
  io.out(`  ${ledger}.lock`);
  io.out('');
  io.out('By hand:');
  const width = Math.max(...['start', 'earnings'].map((one) => by(one).length));
  io.out(`  ${by('start').padEnd(width)}   sell again, after a stop`);
  io.out(`  ${by('earnings').padEnd(width)}   what it earned`);
  io.out(`More: ${DOCS}`);
  io.out('');
  io.out('Selling goes on in this terminal. Stop it with Ctrl-C.');
}

// ---- The command

export async function runSellReal(options: RealOptions, given: boolean, test: SellerNamed, real: SellerNamed, commands: SellCommands, io: SellIo): Promise<number> {
  const { deploy } = options;
  if (!io.terminal || !io.line) throw new Usage(`--real-funds needs a person at a terminal, and there is none. Nothing was written. A seller for real funds that is there already is started with "sell start${real.naming}"`);
  const seller = await commands.load();
  const wallet = seller.WALLET_VARIABLES.find((name) => io.env[name] !== undefined && io.env[name] !== '');
  if (wallet !== undefined) throw new Stop(`${wallet} is set in this terminal. A seller holds no key, and does not start beside one. Remove it from this terminal's environment, and run this again. Nothing was written`);

  const there = existsSync(real.path);
  if (there) {
    const config = await commands.read(real.path);
    if (!config.realFunds || config.network.name !== NETWORK.name) throw new Stop(`${real.path} is there already, and is not a seller for real funds on ${NETWORK.name}. It is never replaced. Move it away, and run this again`);
    io.out(`There is a seller for REAL FUNDS here already: ${real.path}`);
    io.out(`It is left as it is, and ${deploy ? 'copied for a server' : 'started and checked'} now. ${given ? 'The options you gave for it were not used. ' : ''}What you changed in the`);
    io.out('test seller since then is not in it: edit that file for that.');
    io.out('');
  } else if (await makeReal(options, test, real, seller, commands, io)) {
    io.out('');
  }

  if (deploy) {
    const config = await commands.read(real.path);
    return runDeploy({ deploy, named: real, config, ledgers: commands.ledgers(real.path, config, io.env), seller, version: cliVersion(), npx: commands.npx, realFunds: true }, io);
  }
  let config: SellerConfig;
  try {
    config = seller.loadSellerConfig(real.path, io.env);
  } catch (error) {
    if (error instanceof seller.SellerConfigError) throw new Stop(error.message);
    throw error;
  }
  const notStarted = there ? 'Nothing was started' : 'The file is written, and is whole: run this again and it goes on from here';
  if (config.listen.host === '127.0.0.1') await portFree(config.listen.port, `If it is the test seller, stop it with Ctrl-C in its terminal, or name another port in the file, under "listen". ${notStarted}`, io);
  return sellAndCheck(
    {
      path: real.path, config, isNew: !there, notStarted, ...(options.url === undefined ? {} : { publicUrl: options.url }),
      ending: (url, passed, said) => sayEnding(test, real, config, url, options.url, passed, seller, commands, said),
    },
    commands,
    io,
  );
}

/** From the test seller to a file for real funds, with a person's word at each step. Returns true once it is written; anything else throws, with no such file made. */
async function makeReal(options: RealOptions, test: SellerNamed, real: SellerNamed, seller: Seller, commands: SellCommands, io: SellIo): Promise<true> {
  const { deploy } = options;
  const first = `Real funds start from a seller that works on the test networks: run "${commands.npx} sell setup${test.naming}" first, and buy from it once. Nothing was written`;
  if (!existsSync(test.path)) throw new Stop(`there is no test seller at ${test.path}. ${first}`);
  let config: SellerConfig;
  try {
    config = await commands.read(test.path);
  } catch (error) {
    if (error instanceof Stop) throw new Stop(`the test seller cannot be read: ${error.message}. ${first}`);
    throw error;
  }
  if (config.realFunds) throw new Stop(`${test.path} is a seller for real funds already. Start it with "${commands.npx} sell start${test.naming}", or name the test seller it was made from. Nothing was written`);
  if (config.routes.every((route) => route.free)) throw new Stop(`${test.path} has no priced route, so there is nothing to sell. Nothing was written`);

  // Said before the first question, and not after the last: what it would not start with.
  if (deploy) refuseOther(folderFor(deploy, io.cwd));
  const webhook = options.saleWebhook ?? config.saleWebhookFromEnv;
  checkSaleWebhook(webhook, seller, deploy !== undefined, io);
  const facilitator: SellerConfig['facilitator'] =
    options.facilitator !== undefined ? { use: options.facilitator, url: seller.FACILITATORS[options.facilitator] } : config.facilitator.use === 'x402org' ? { use: 'payai', url: seller.FACILITATORS.payai } : config.facilitator;
  const port = options.port ?? config.listen.port;
  const env = deploy ? { ...io.env, ...withServerValues(config, options, seller) } : io.env;
  const known = { facilitator, port, ...(webhook === undefined ? {} : { saleWebhook: webhook }) };
  const asItIs: Chosen = { ...known, payTo: config.payTo, prices: config.routes.map((route) => route.price), refunds: config.refunds };
  const draft = readBack(asText(fileFor(config, asItIs)), config, asItIs, seller, env);
  const problem = deploy ? serverProblem(draft, true) : undefined;
  if (problem !== undefined) throw new Stop(`${test.path}: ${problem}. Nothing was written`);
  const examples = examplesOf(config, seller);
  const free = () => (deploy ? undefined : portFree(port, 'If it is the test seller, stop it with Ctrl-C in its terminal, or give this one a port of its own with --port <n>. Nothing was written', io));
  await free();

  let chosen: Chosen;
  let made: SellerConfig;
  let text: string;
  try {
    io.out('REAL FUNDS. This makes a second seller, for real USDC on Base, from the one you tried on test money.');
    io.out('');
    io.out(`  the test seller   ${test.path}`);
    io.out('                    It is read, and never changed. It stays, for trying things.');
    io.out(`  the new one       ${real.path}`);
    io.out(`  your API          ${config.upstream.url}`);
    io.out('');
    io.out('What changes:');
    io.out('  - Buyers pay real USDC on Base. It goes straight to the address you give now.');
    io.out('  - Anchor holds no key for that address. Nobody can call a payment back, Anchor included.');
    io.out(`  - Payments are settled through ${throughWhom(config, facilitator)}.`);
    if (config.mpp) io.out('  - It sells over x402 only. MPP is left out: real funds on Tempo are not supported by Anchor yet.');
    io.out('Nothing is written until the last question.');
    chosen = { ...known, ...(await askReal(config, seller, io)) };
    text = asText(fileFor(config, chosen));
    made = readBack(text, config, chosen, seller, env);
    ledgersUsable(real.path, made, commands, io);

    io.out('');
    io.out(`This goes on sale for REAL USDC${deploy ? `, at https://${deploy.domain}` : ''}:`);
    for (const line of forSale(made, deploy ? `https://${deploy.domain}` : '')) io.out(`  ${line}`);
    for (const route of made.routes) if (route.free) io.out(`  ${route.method} ${route.path}: free, as before`);
    io.out(`  Refunds: "${plain(made.refunds.terms, 300)}" Asked for at ${plain(made.refunds.contact, 200)}, within ${made.refunds.windowDays} days.`);
    if (webhook !== undefined) io.out(`  A message for each confirmed sale goes to the address in ${webhook}.`);
    await confirmNetwork(deploy, io);
  } catch (error) {
    if (error instanceof Interrupted) throw new Stop('stopped. Nothing was written');
    throw error;
  }
  await free();

  const wrote = writeReal(real.path, text, examples, io);
  // Read again from the disk, as the start will read it.
  try {
    readBack(readFileSync(real.path, 'utf8'), config, chosen, seller, env);
  } catch (error) {
    throw new Stop(`${real.path} was written and does not read back as it should (${plain((error as Error).message)}). Nothing was started. Move it away, and run this again`);
  }
  io.out('');
  io.out(`written    ${real.path}`);
  for (const file of wrote) io.out(`           ${file}, an example that buyers see`);
  return true;
}
