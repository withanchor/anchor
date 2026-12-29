/**
 * `withanchor sell setup`: from an API to a seller that is running, in one
 * command and one terminal.
 *
 *   1  what is there already, the port, and what the options leave open
 *   2  the API's address, and one GET to it to see that something answers
 *   3  one URL of it to charge for, or more; GET, POST or both; one price
 *   4  who is paid, and whether that address is the person's own on Tempo too
 *   5  for POST, one example of a body, if the person wants to give one
 *   6  the refund terms, and where a buyer asks
 *   7  the file, whole or not at all
 *   8  `sell start` with that file, and `sell check` against it
 *   9  what is for sale, what was checked, every file, each step by hand
 *
 * It then goes on selling until Ctrl-C, as `sell start` does. It is `sell
 * start` that runs, and `sell check` that checks: both are handed in by
 * sell.ts, and nothing of them is written again here. The file is checked by
 * the parser that `sell start` reads it with, answer by answer and whole.
 *
 * Both protocols are on unless `--network base-sepolia` is given: x402 in
 * USDC, and MPP in OUSD on Tempo's test network. `mpp.payTo` is always
 * written out, and only after the person said that the address is their own,
 * or gave another one for Tempo.
 *
 * What is never sent: a POST to the API. It could change something there. So
 * a path may be on sale for a method the API refuses. On the order of work
 * the file has (the API before the money, the default), the proxy cancels a
 * sale whose API answer has a status of 400 or more, before `/settle` for
 * x402 and before the transaction is sent for MPP, and the buyer keeps the
 * money.
 *
 * A file that is there is never replaced and never edited: a second run
 * starts that seller and checks it, and asks nothing. A stop on the way
 * leaves no `seller.json`, or a whole one: the examples are written first,
 * and the file last, under another name and then renamed (`writeWhole`).
 *
 * It asks for an address and never for a key, and a key typed or given
 * anywhere is refused, not repeated and not kept. Test networks only: nothing
 * here writes or starts a seller for real funds. That is `sell setup
 * --real-funds` (sell-real.ts), another command, which takes a seller made
 * here as its start and shares the helpers this file exports. Without a terminal it needs
 * every answer as an option, for on a test network the same file can be
 * written by hand.
 *
 * With `--deploy <domain>` it sells nothing here: it writes a folder for a
 * server of the person's (sell-deploy.ts), from the seller that is there or
 * from the answers, and ends. The API and this machine's port are then not
 * looked at, because it is on that server that they have to be right.
 */
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { decimalFromUnits, SaleLedger } from '@withanchor/core';
import { MPP_NETWORKS, selfPaidFeeCeiling } from '@withanchor/mpp';
import type { SellerConfig } from '@withanchor/seller';
import { Interrupted, portTaken } from '@withanchor/signer';
import { fetchOnNewConnection, NETWORKS } from '@withanchor/x402';
import { plain, Stop, titleOf, Usage } from './rule-terms.ts';
import { folderFor, hostNameFrom, NOT_A_HOST_NAME, refuseOther, runDeploy, serverProblem, type Deploy } from './sell-deploy.ts';
import type { SellIo } from './sell.ts';
import { cliVersion } from './version.ts';
import { writeWhole } from './whole-file.ts';

type Seller = typeof import('@withanchor/seller');

/** What `sell setup` runs and does not have a copy of. */
export interface SellCommands {
  start: (path: string, io: SellIo) => Promise<number>;
  check: (path: string, url: string | undefined, io: SellIo) => Promise<number>;
  load: () => Promise<Seller>;
  /** The configuration, read with no value from the environment. */
  read: (path: string) => Promise<SellerConfig>;
  /** The sales ledgers of a configuration at this path: the x402 one, and the MPP one where it sells over MPP. */
  ledgers: (path: string, config: SellerConfig, env: SellIo['env']) => { x402: string; mpp?: string };
  untilStopped: () => Promise<void>;
  npx: string;
}

/** The seller file the options name, and the options that name it again in a command. */
export interface SellerNamed {
  path: string;
  naming: string;
}

const BASE = 'base-sepolia';
const TEMPO = 'tempo-moderato';
const DEFAULT_PORT = 4021;
const DEFAULT_TERMS = 'Refunded in full if the API fails after payment.';
const DEFAULT_DAYS = '7';
/** How long the API may take to answer the one GET. */
const API_WAIT_MS = 10_000;
const NONE = 'none';
const DOCS = 'https://withanchor.dev/docs/sell-setup/';

export const SELL_SETUP_USAGE = `usage: withanchor sell setup [option]...

Puts a price on an API you run, or one you are allowed to wrap, and starts
selling it, on test networks only. It asks a few questions, writes the
seller's file, starts the proxy in front of your API, runs "sell check"
against it, and goes on selling until Ctrl-C. Your API is sent one GET, to
its address, and never a POST. It asks for an address and never for a key.

Every question has an option. With all of them given it needs no terminal:
  --api <address>            the address of your API
  --charge <url>             a URL of it to charge for; may be repeated
  --method <get|post|both>   how buyers call it. Enter takes both
  --price <dollars>          the price of one request, the same both ways
  --pay-to <address>         the address payments go to
  --pay-to-is <own|exchange> whether that is your own wallet's or an exchange's
  --tempo-pay-to <address|none>
                             for an exchange's: an address of your own for Tempo,
                             or none, which sells over x402 only
  --example <file|none>      for POST: a file with one body a buyer may send, as
                             JSON, or none. With more than one --charge, one
                             --example for each, in the same order, or one "none"
  --refund-terms <text>      your refund terms, in a sentence buyers see
  --refund-contact <address> where a buyer asks: an e-mail address, or https:
  --refund-days <n>          how many days a buyer has to ask

Never asked about:
  --network <name>           ${BASE}: sell over x402 only. Default: over x402 on
                             Base Sepolia and over MPP on Tempo Moderato
  --facilitator <name>       x402org, payai or coinbase. Default: ${BASE}'s, x402org
  --port <n>                 the port the proxy listens on. Default: ${DEFAULT_PORT}
  --sale-webhook <VARIABLE>  the environment variable that holds the https address
                             to send a message to for each sale the chain confirms,
                             such as SALE_WEBHOOK_URL. Its name, never its value
  --seller <name>            another seller, kept beside the default one
  --config <file>            a seller's file of your own, named directly

To sell from a server of your own, over HTTPS:
  --deploy <domain>          write a folder to copy to that server, for this host
                             name, such as api.example.com, and end. It starts
                             nothing, and contacts neither your API nor anyone.
                             A seller that is there is used as it is; with none,
                             the questions come first
  --deploy-to <folder>       where to write it. Default: anchor-seller-<domain>,
                             in this folder

With --real-funds it is another command: it makes a second seller from one
that works here, for real USDC on Base. "withanchor sell setup --real-funds
--help" says what it does.

A seller's file that is there already is never replaced: run again, this
starts that seller and checks it, and asks nothing.

Exit 0: it sold until you stopped it, and the check passed; with --deploy, the
folder is written. 1: it could not go on, or the check did not pass. 2: a wrong
option, or an answer missing and nobody at a terminal to ask.`;

type Method = 'GET' | 'POST';
const METHODS: Record<string, Method[]> = { get: ['GET'], post: ['POST'], both: ['GET', 'POST'] };

interface Options {
  api?: string;
  charge: string[];
  method?: string;
  price?: string;
  payTo?: string;
  payToIs?: string;
  tempoPayTo?: string;
  example: string[];
  refundTerms?: string;
  refundContact?: string;
  refundDays?: string;
  x402Only: boolean;
  facilitator?: string;
  port?: number;
  saleWebhook?: string;
  deploy?: Deploy;
}

/** A 32-byte key in hex. No answer here is one, so one is refused wherever it is typed. */
const LOOKS_LIKE_KEY = /^(0x)?[0-9a-fA-F]{64}$/;
/** The same inside a longer text, or a key file's first line. */
const HOLDS_A_KEY = /(?:^|[^0-9a-fA-F])(?:0x)?[0-9a-fA-F]{64}(?:[^0-9a-fA-F]|$)|-----BEGIN [A-Z ]*KEY-----/;

export function refuseKey(text: string): void {
  if (LOOKS_LIKE_KEY.test(text.trim())) {
    throw new Stop('that is a key, and this never asks for one: payments go to an address. Nothing was written and the key was not kept. If that key holds anything, treat it as seen and move what it holds');
  }
}

export function portFrom(value: string): number {
  if (!/^\d{1,5}$/.test(value) || Number(value) < 1 || Number(value) > 65535) throw new Usage('--port must be a number from 1 to 65535');
  return Number(value);
}

/** The options, without `--seller` and `--config`, which are left in `rest` for sell.ts to read as for every other command. */
export function sellSetupArgs(args: string[]): { options: Options; given: boolean; rest: string[] } {
  const options: Options = { charge: [], example: [], x402Only: false };
  const rest: string[] = [];
  let given = false;
  let domain: string | undefined;
  let to: string | undefined;
  const one = (name: string, field: 'api' | 'method' | 'price' | 'payTo' | 'payToIs' | 'tempoPayTo' | 'refundTerms' | 'refundContact' | 'refundDays' | 'facilitator' | 'saleWebhook') => (value: string) => {
    if (options[field] !== undefined) throw new Usage(`${name} is given once`);
    options[field] = value;
  };
  const values: Record<string, (value: string) => void> = {
    '--api': one('--api', 'api'),
    '--charge': (value) => void options.charge.push(value),
    '--method': one('--method', 'method'),
    '--price': one('--price', 'price'),
    '--pay-to': one('--pay-to', 'payTo'),
    '--pay-to-is': one('--pay-to-is', 'payToIs'),
    '--tempo-pay-to': one('--tempo-pay-to', 'tempoPayTo'),
    '--example': (value) => void options.example.push(value),
    '--refund-terms': one('--refund-terms', 'refundTerms'),
    '--refund-contact': one('--refund-contact', 'refundContact'),
    '--refund-days': one('--refund-days', 'refundDays'),
    '--facilitator': one('--facilitator', 'facilitator'),
    '--sale-webhook': one('--sale-webhook', 'saleWebhook'),
    '--network': (value) => {
      const known = [...Object.values(NETWORKS), ...Object.values(MPP_NETWORKS)].find((network) => network.name === value);
      if (known?.realFunds) throw new Usage(`--network: ${known.name} has real funds, and this command is for test networks only. Once a seller works there, "sell setup --real-funds" makes one for real USDC on Base from it`);
      if (value === TEMPO) throw new Usage(`--network: a seller's file always sells over x402, and MPP on ${TEMPO} is beside it, never alone. Leave --network out to sell both ways`);
      if (value !== BASE) throw new Usage(`--network takes ${BASE}, which sells over x402 only. Left out, it is sold over x402 and over MPP`);
      options.x402Only = true;
    },
    '--port': (value) => void (options.port = portFrom(value)),
    '--deploy': (value) => {
      if (domain !== undefined) throw new Usage('--deploy is given once');
      domain = hostNameFrom(value);
      if (domain === undefined) throw new Usage(NOT_A_HOST_NAME);
    },
    '--deploy-to': (value) => {
      if (to !== undefined) throw new Usage('--deploy-to is given once');
      to = value;
    },
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    refuseKey(arg.replace(/^-+/, ''));
    if (!arg.startsWith('--')) throw new Usage('unexpected argument');
    const equals = arg.indexOf('=');
    const name = equals < 0 ? arg : arg.slice(0, equals);
    const ours = Object.hasOwn(values, name);
    if (!ours && name !== '--seller' && name !== '--config') throw new Usage(`unknown option ${plain(name, 30)}`);
    const value = equals < 0 ? args[++i] : arg.slice(equals + 1);
    if (value === undefined || value.trim() === '') throw new Usage(`${name} needs a value`);
    refuseKey(value);
    if (ours) {
      values[name]!(value.trim());
      // What it does, and no answer of the seller's: never "an option that was not used".
      if (!name.startsWith('--deploy')) given = true;
    } else rest.push(name, value);
  }
  if (options.method !== undefined && !Object.hasOwn(METHODS, options.method.toLowerCase())) throw new Usage('--method must be get, post or both');
  if (options.payToIs !== undefined && !['own', 'exchange'].includes(options.payToIs.toLowerCase())) throw new Usage('--pay-to-is must be own or exchange');
  if (options.facilitator !== undefined && !['x402org', 'payai', 'coinbase'].includes(options.facilitator)) throw new Usage('--facilitator must be x402org, payai or coinbase');
  if (options.x402Only && options.tempoPayTo !== undefined && options.tempoPayTo !== NONE) throw new Usage(`--tempo-pay-to is for selling over MPP, and --network ${BASE} sells over x402 only`);
  if (to !== undefined && domain === undefined) throw new Usage('--deploy-to goes with --deploy <domain>');
  if (domain !== undefined) options.deploy = { domain, ...(to === undefined ? {} : { to }) };
  return { options, given, rest };
}

/** The questions a run without a terminal has no answer to, as the options that answer them. */
function unanswered(options: Options): string[] {
  const missing: string[] = [];
  const need = (name: string, there: boolean) => void (there || missing.push(name));
  need('--api', options.api !== undefined);
  need('--charge', options.charge.length > 0);
  need('--method', options.method !== undefined);
  need('--price', options.price !== undefined);
  need('--pay-to', options.payTo !== undefined);
  if (!options.x402Only && options.tempoPayTo === undefined) {
    need('--pay-to-is', options.payToIs !== undefined);
    need('--tempo-pay-to', options.payToIs?.toLowerCase() !== 'exchange');
  }
  if (options.method?.toLowerCase() !== 'get') need('--example', options.example.length > 0);
  need('--refund-terms', options.refundTerms !== undefined);
  need('--refund-contact', options.refundContact !== undefined);
  need('--refund-days', options.refundDays !== undefined);
  return missing;
}

// ---- What an answer is held to: the parser `sell start` reads the file with, asked about one part of a file that is otherwise right.

type Part = Record<string, unknown>;

export function problemWith(seller: Seller, part: Part, env: SellIo['env'] = {}): string | undefined {
  const file = {
    version: 1,
    upstream: { url: 'http://127.0.0.1:8080' },
    payTo: `0x${'11'.repeat(20)}`,
    routes: [{ method: 'GET', path: '/', price: '0.01' }],
    refunds: { terms: DEFAULT_TERMS, contact: 'mailto:a@example.com', windowDays: 7 },
    ...part,
  };
  try {
    seller.parseSellerConfig(JSON.stringify(file), env);
    return undefined;
  } catch (error) {
    if (!(error instanceof seller.SellerConfigError)) throw error;
    return error.message
      .replace(/^upstream\.url/, 'the address of the API')
      .replace(/^routes\[\d+\]\.path/, 'the path')
      .replace(/^routes\[\d+\]\.price/, 'the price')
      .replace(/^(mpp\.)?payTo/, 'that')
      .replace(/^refunds\.terms/, 'the terms')
      .replace(/^refunds\.contact must be a mailto: or https: address/, 'that must be an e-mail address, or an address that starts with https://')
      .replace(/^refunds\.(contact|windowDays)/, 'that');
  }
}

/** An answer that cannot be used, and why. At a terminal the question is asked again; from an option it ends the command. */
export class NotThis extends Error {}

export const orNot = (problem: string | undefined): void => {
  if (problem !== undefined) throw new NotThis(problem);
};

/** The questions of one run: each asked again until its answer can be used, and none asked whose answer is an option. */
export function asker(io: SellIo) {
  /** The option's value, or the person's answer, held to `take`. An answer that cannot be used is asked for again, and an option that cannot be used ends it. */
  return async <T>(name: string, given: string | undefined, question: string, fallback: string | undefined, take: (text: string) => T): Promise<T> => {
    if (given !== undefined) {
      try {
        return take(given);
      } catch (error) {
        if (error instanceof NotThis) throw new Usage(`${name}: ${error.message}`);
        throw error;
      }
    }
    for (;;) {
      const typed = (await io.line!(`${question}${fallback === undefined ? '' : ` [${fallback}]`}: `)).trim();
      refuseKey(typed);
      try {
        return take(typed === '' && fallback !== undefined ? fallback : typed);
      } catch (error) {
        if (!(error instanceof NotThis)) throw error;
        io.out(`  ${error.message}.`);
      }
    }
  };
}

/** What takes an answer about refunds, and an address, as the parser takes them. */
export const takes = (seller: Seller) => ({
  address: (text: string): string => {
    orNot(problemWith(seller, { payTo: text }));
    return text;
  },
  terms: (text: string): string => {
    orNot(problemWith(seller, { refunds: { terms: text, contact: 'mailto:a@example.com', windowDays: 7 } }));
    return text;
  },
  contact: (text: string): string => {
    const address = /^[^\s@:/]+@[^\s@:/]+$/.test(text) ? `mailto:${text}` : text;
    orNot(problemWith(seller, { refunds: { terms: DEFAULT_TERMS, contact: address, windowDays: 7 } }));
    return address;
  },
  days: (text: string): number => {
    if (!/^\d{1,3}$/.test(text) || Number(text) > 365) throw new NotThis('that must be a whole number of days from 0 to 365');
    return Number(text);
  },
});

/**
 * Holds the variable that names the sale webhook to what the parser and the
 * proxy hold it to, before anything is asked. On its way to a server (`there`)
 * its value is set there, and is not looked at.
 */
export function checkSaleWebhook(variable: string | undefined, seller: Seller, there: boolean, io: SellIo): void {
  if (variable === undefined) return;
  // Any value: what is looked at here is the name.
  if (!/^[A-Z_][A-Z0-9_]*$/.test(variable)) throw new Usage('--sale-webhook takes the name of an environment variable, in capitals, such as SALE_WEBHOOK_URL, and not the address itself: whoever has that address can post there. Nothing was written');
  const problem = problemWith(seller, { saleWebhookFromEnv: variable }, { [variable]: 'set' });
  if (problem !== undefined) throw new Usage(`--sale-webhook: ${problem}`);
  if (there) return;
  const value = io.env[variable];
  if (value === undefined || value === '') throw new Stop(`--sale-webhook names ${variable}, and it is not set in this terminal. Set it to the address the messages go to, and run this again. Nothing was written`);
  const why = seller.saleWebhookProblem(value);
  if (why !== undefined) throw new Stop(`the value of ${variable} cannot be the address of a webhook: ${why}. Nothing was written`);
}

// ---- The API

type Answered = { status: number } | { why: string };

/** One GET to the API's own address. Whatever it answers, it answers. Its answer is not read. */
async function answers(api: string, waitMs: number): Promise<Answered> {
  try {
    const response = await fetchOnNewConnection(api, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(waitMs) });
    await response.body?.cancel().catch(() => {});
    return { status: response.status };
  } catch (error) {
    if ((error as Error)?.name === 'TimeoutError') return { why: `no answer in ${waitMs / 1000} seconds` };
    const code = ((error as Error)?.cause as { code?: unknown } | undefined)?.code;
    return { why: code === 'ECONNREFUSED' ? 'nothing listens there' : typeof code === 'string' ? plain(code, 40) : 'it could not be reached' };
  }
}

/** The path the proxy sells for a URL of the API: what comes after the API's own address. The query is the buyer's, and is no part of it. */
function pathOf(typed: string, api: string): { path: string; query: boolean } {
  const base = new URL(api);
  const under = base.pathname.replace(/\/+$/, '');
  // A path alone is taken as one under the API's address.
  const url = URL.parse(typed.startsWith('/') && !typed.startsWith('//') ? `${api}${typed}` : typed);
  if (url === null || !/^https?:$/.test(url.protocol)) throw new NotThis(`give a whole URL of your API, such as ${api}/v1/search`);
  if (url.username !== '' || url.password !== '') throw new NotThis('that URL carries a name or a password. Give it without them');
  if (url.origin !== base.origin || !(url.pathname === under || url.pathname.startsWith(`${under}/`))) throw new NotThis(`that is not a URL of the API at ${api}`);
  return { path: url.pathname.slice(under.length) || '/', query: url.search !== '' };
}

// ---- The example of a POST body

type Json = Record<string, unknown>;

/** What a field of the example holds, as JSON Schema names it. */
const kindOf = (value: unknown): string => (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);

/**
 * The schema of a body like this one: each field with the kind of value it
 * has here, and the body itself as the example, in the form that
 * `packages/seller/src/bazaar.ts` declares. Which fields a buyer has to send
 * is not known from one example, so it says of none that it is required.
 */
function schemaFor(seller: Seller, text: string): Json {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new NotThis('that is not JSON. A body looks like {"query": "weather"}, with double quotes');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new NotThis('the body has to be one JSON object, such as {"query": "weather"}');
  if (HOLDS_A_KEY.test(JSON.stringify(body))) throw new NotThis('that holds something that looks like a key, and every buyer would see it. If it is one, treat it as seen. Put a made-up value in its place');
  const schema = { type: 'object', properties: Object.fromEntries(Object.entries(body).map(([name, value]) => [name, { type: kindOf(value) }])), examples: [body] };
  const size = Buffer.byteLength(JSON.stringify(schema));
  if (size > seller.MAX_SCHEMA_BYTES) throw new NotThis(`that is too long: with its description it is ${size} bytes, and ${seller.MAX_SCHEMA_BYTES} is the most, because it goes out with every price. Give a shorter one`);
  return schema;
}

/** The text of the file `--example` names. */
function exampleFile(path: string, io: SellIo): string {
  try {
    const file = resolve(io.cwd, path);
    if (statSync(file).size > 64 * 1024) throw new Usage('--example: that file is larger than any body that could be shown to buyers');
    // Windows PowerShell writes UTF-8 with a mark at the front, which is not JSON.
    return readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (error) {
    if (error instanceof Usage) throw error;
    throw new Usage(`--example: the file could not be read (${(error as NodeJS.ErrnoException).code ?? 'error'}). It is a file with one body as JSON, or none`);
  }
}

// ---- The questions

interface Priced {
  path: string;
  /** The schema with the example in it, for the POST route. */
  schema?: Json;
}

interface Answers {
  api: string;
  priced: Priced[];
  methods: Method[];
  price: string;
  payTo: string;
  /** The address on Tempo, when it is sold over MPP too. */
  tempoPayTo?: string;
  refunds: { terms: string; contact: string; windowDays: number };
}

async function askAll(options: Options, seller: Seller, commands: SellCommands, io: SellIo): Promise<Answers> {
  const person = io.terminal && io.line !== undefined;
  const answer = asker(io);
  const take = takes(seller);

  if (unanswered(options).length > 0) {
    io.out(`Put a price on an API of yours, and sell it${options.deploy ? ` at https://${options.deploy.domain}` : ''}. Test networks only: what buyers pay is test money.`);
    io.out('Nothing is written until the last question. Enter takes what is in brackets.');
    io.out('');
  }

  // The API, and one GET to it. Any answer is an answer.
  const waitMs = io.sellerReach?.apiWaitMs ?? API_WAIT_MS;
  const apiFrom = (text: string): string => {
    orNot(problemWith(seller, { upstream: { url: text } }));
    return new URL(text).href.replace(/\/+$/, '');
  };
  const there = options.deploy ? ', as the server will reach it' : '';
  let api = await answer('--api', options.api, `The address of your API${there}, such as http://127.0.0.1:8080`, undefined, apiFrom);
  // On its way to a server, what answers at that address on this machine says nothing.
  while (options.deploy === undefined) {
    const found = await answers(api, waitMs);
    if ('status' in found) {
      io.out(`  It answers: ${found.status} to GET ${new URL(api).pathname}. Any answer will do here.`);
      break;
    }
    if (!person) throw new Stop(`nothing answered at ${api} (${found.why}). Start your API, or name where it is with --api. Nothing was written`);
    io.out(`  Nothing answered at ${api} (${found.why}).`);
    const other = await answer('--api', undefined, '  Press Enter to go on all the same, or type another address', undefined, (text) => (text === '' ? undefined : apiFrom(text)));
    if (other === undefined) break;
    api = other;
  }

  // What to charge for. The path is what comes after the API's address.
  const paths: string[] = [];
  const add = (text: string): void => {
    const { path, query } = pathOf(text, api);
    if (paths.includes(path)) throw new NotThis(`${path} is on the list already`);
    orNot(problemWith(seller, { routes: [...paths, path].map((one) => ({ method: 'GET', path: one, price: '0.01' })) }));
    paths.push(path);
    io.out(`  The path is ${path}${query ? '. What comes after the ? is for the buyer to choose, and has no part in the price' : ''}`);
  };
  if (options.charge.length > 0) for (const url of options.charge) await answer('--charge', url, '', undefined, add);
  else {
    await answer('--charge', undefined, `A URL of it to charge for, such as ${api}/v1/search`, undefined, add);
    while (await answer('--charge', undefined, 'Another URL to charge for (Enter when there are no more)', undefined, (text) => (text === '' ? false : (add(text), true))));
  }

  if (options.method === undefined) {
    io.out('');
    io.out('Buyers may call it with GET, with POST, or with either. Your API is not sent a POST to find');
    io.out('out: that could change something there. If it refuses one, with a status of 400 or more, the');
    io.out('sale is cancelled before any money moves, and the buyer is not charged.');
  }
  const methods = await answer('--method', options.method, 'get, post or both', 'both', (text) => {
    if (!Object.hasOwn(METHODS, text.toLowerCase())) throw new NotThis('type get, post or both');
    return METHODS[text.toLowerCase()]!;
  });

  const both = options.x402Only ? '' : ', in USDC or in OUSD';
  const price = await answer('--price', options.price, `The price of one request in dollars${both}, such as 0.01`, undefined, (text) => {
    const amount = text.replace(/^\$\s*/, '');
    orNot(problemWith(seller, { routes: [{ method: 'GET', path: '/', price: amount }], mpp: { network: TEMPO, payTo: `0x${'11'.repeat(20)}` } }));
    return amount;
  });

  // Who is paid.
  const payTo = await answer('--pay-to', options.payTo, 'The address payments go to (0x...). An address only, never a key', undefined, (text) => {
    if (text === '') {
      throw new Stop(
        'no address was given, so nothing was written. This command never makes or keeps a key. If you have no wallet yet, ' +
          `"${commands.npx} setup" makes a test wallet at your own terminal and shows its address. Then run this again with that address`,
      );
    }
    return take.address(text);
  });
  let tempoPayTo: string | undefined;
  if (!options.x402Only) {
    const onTempo = (text: string): string | undefined => {
      if (text === '' || text.toLowerCase() === NONE) return undefined;
      return take.address(text);
    };
    if (options.tempoPayTo !== undefined) tempoPayTo = await answer('--tempo-pay-to', options.tempoPayTo, '', undefined, onTempo);
    else {
      if (options.payToIs === undefined) {
        io.out('');
        io.out(`You are paid on two test networks at once: ${titleOf(BASE)}, and ${titleOf(TEMPO)}. The address of`);
        io.out('a wallet whose key you hold, such as MetaMask, is yours on both. An address that an exchange');
        io.out('gave you, or a wallet that is a contract, may not be: money sent there on Tempo could be stuck.');
      }
      const kind = await answer('--pay-to-is', options.payToIs, 'Your own wallet, or not? Type own or exchange', 'own', (text) => {
        if (!['own', 'exchange'].includes(text.toLowerCase())) throw new NotThis('type own or exchange');
        return text.toLowerCase();
      });
      if (kind === 'exchange') io.out('  Do not expect an exchange to credit test money: what buyers pay here is only to try it.');
      tempoPayTo =
        kind === 'own'
          ? payTo
          : await answer('--tempo-pay-to', undefined, 'An address of your own wallet, for Tempo (Enter if you have none)', undefined, (text) => {
              if (text.toLowerCase() === payTo.toLowerCase()) throw new NotThis('that is the same address. Give one of a wallet you hold yourself, or press Enter');
              return onTempo(text);
            });
    }
    if (tempoPayTo !== undefined && options.payToIs?.toLowerCase() === 'exchange' && tempoPayTo.toLowerCase() === payTo.toLowerCase()) {
      throw new Usage('--tempo-pay-to: that is the exchange\'s address. Give one of a wallet you hold yourself, or none');
    }
    if (tempoPayTo === undefined) io.out('  Then it is sold over x402 only, in USDC on Base Sepolia. Money sent to an address on Tempo that is not yours there could be stuck.');
  }

  // One example of a body for each path sold by POST. Never asked of the API.
  const priced: Priced[] = paths.map((path) => ({ path }));
  if (methods.includes('POST')) {
    const read = (text: string): Json | undefined => (text === '' || text.toLowerCase() === NONE ? undefined : schemaFor(seller, text));
    if (options.example.length > 0) {
      const none = options.example.length === 1 && options.example[0]!.toLowerCase() === NONE;
      if (!none && options.example.length !== paths.length) throw new Usage(`--example: there are ${paths.length} URLs to charge for and ${options.example.length} examples. Give one for each, in the same order, or one "none"`);
      if (!none) for (const [i, file] of options.example.entries()) if (file.toLowerCase() !== NONE) priced[i]!.schema = await answer('--example', exampleFile(file, io), '', undefined, read);
    } else {
      io.out('');
      io.out('For POST you can show buyers one example of what to send, as JSON on one line, such as');
      io.out('{"query": "weather"}. Everyone who asks the price sees it: no key, no secret, nothing private.');
      for (const one of priced) one.schema = await answer('--example', undefined, `An example body for ${one.path} (Enter for none)`, undefined, read);
    }
  } else if (options.example.some((one) => one.toLowerCase() !== NONE)) throw new Usage('--example is for POST, and --method get sells no POST');

  // Refunds.
  if (options.refundTerms === undefined || options.refundContact === undefined || options.refundDays === undefined) {
    io.out('');
    io.out('Buyers see your refund terms with every price and on every receipt.');
    if (tempoPayTo !== undefined) io.out('"sell refund" sends back an x402 sale. An MPP sale you pay back by hand, from a wallet of your own.');
  }
  const terms = await answer('--refund-terms', options.refundTerms, 'Your refund terms, in a sentence', DEFAULT_TERMS, take.terms);
  const contact = await answer('--refund-contact', options.refundContact, 'Where a buyer asks for one: an e-mail address, or an https: page', undefined, take.contact);
  const windowDays = await answer('--refund-days', options.refundDays, 'How many days a buyer has to ask', DEFAULT_DAYS, take.days);
  return { api, priced, methods, price, payTo, ...(tempoPayTo === undefined ? {} : { tempoPayTo }), refunds: { terms, contact, windowDays } };
}

// ---- The files

/** A name for a path's example, beside the seller's file. One of the same content is used as it is, there already or about to be written; another one is never replaced. */
function exampleName(dir: string, path: string, text: string, toWrite: ReadonlyMap<string, string>): string {
  const words = path.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'root';
  for (let n = 1; ; n++) {
    const name = `schemas/post-${words}${n === 1 ? '' : `-${n}`}.json`;
    const file = join(dir, name);
    if (toWrite.has(name) ? toWrite.get(name) === text : !existsSync(file)) return name;
    try {
      if (!toWrite.has(name) && readFileSync(file, 'utf8') === text) return name;
    } catch {
      /* not a file that can be read: another name */
    }
  }
}

export const asText = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/** A sales ledger left here by an earlier seller belongs to its address for good, and the proxy would not open it for another. */
export function ledgersUsable(path: string, config: SellerConfig, commands: SellCommands, io: SellIo): void {
  const ledgers = commands.ledgers(path, config, io.env);
  for (const [ledger, network, payTo] of [[ledgers.x402, config.network, config.payTo], ...(config.mpp && ledgers.mpp ? [[ledgers.mpp, config.mpp.network, config.mpp.payTo] as const] : [])] as const) {
    if (!existsSync(ledger)) continue;
    try {
      SaleLedger.read(ledger, { network: { id: network.id, realFunds: network.realFunds }, payTo });
    } catch (error) {
      throw new Stop(`there is a sales ledger here already, ${ledger}, and this seller cannot use it (${plain((error as Error).message)}). ${network.realFunds ? 'Check it with "ledger check"' : 'Name a seller of its own with --seller <name>'}. Nothing was written`);
    }
  }
}

const NOW_THERE = 'Run this again to start that seller';

async function write(path: string, answers: Answers, options: Options, seller: Seller, commands: SellCommands, io: SellIo): Promise<void> {
  const dir = dirname(path);
  const examples = new Map<string, string>();
  const routes = answers.priced.flatMap(({ path: route, schema }) =>
    answers.methods.map((method) => {
      if (method !== 'POST' || schema === undefined) return { method, path: route, price: answers.price };
      const text = asText(schema);
      const name = exampleName(dir, route, text, examples);
      if (!existsSync(join(dir, name))) examples.set(name, text);
      return { method, path: route, price: answers.price, inputSchema: name };
    }),
  );
  const file = {
    version: 1,
    upstream: { url: answers.api, ...seller.DEFAULT_UPSTREAM_LIMITS },
    ...(options.port === undefined ? {} : { listen: { host: '127.0.0.1', port: options.port } }),
    network: BASE,
    payTo: answers.payTo,
    // Written out, and never taken from payTo by the proxy: the person said that this address is theirs on Tempo.
    ...(answers.tempoPayTo === undefined ? {} : { mpp: { network: TEMPO, payTo: answers.tempoPayTo } }),
    ...(options.facilitator === undefined ? {} : { facilitator: { use: options.facilitator } }),
    delivery: 'included',
    routes,
    refunds: answers.refunds,
    limits: seller.DEFAULT_LIMITS,
    ...(options.saleWebhook === undefined ? {} : { saleWebhookFromEnv: options.saleWebhook }),
  };
  // Read as `sell start` will read it, before anything is written.
  let config: SellerConfig;
  try {
    // On its way to a server, a credential is set there and not here.
    const standIns = options.deploy ? Object.fromEntries([...seller.CDP_VARIABLES, ...(options.saleWebhook === undefined ? [] : [options.saleWebhook])].map((name) => [name, 'set on the server'])) : {};
    config = seller.parseSellerConfig(JSON.stringify(file), { ...io.env, ...standIns });
  } catch (error) {
    if (error instanceof seller.SellerConfigError) throw new Stop(`${error.message}. Nothing was written`);
    throw error;
  }
  const problem = options.deploy ? serverProblem(config) : undefined;
  if (problem !== undefined) throw new Stop(`${problem}. Nothing was written`);
  ledgersUsable(path, config, commands, io);
  if (options.deploy === undefined) await portFree(options.port ?? DEFAULT_PORT, 'Name another with --port <n>. Nothing was written', io);

  const wrote: string[] = [];
  try {
    mkdirSync(examples.size > 0 ? join(dir, 'schemas') : dir, { recursive: true });
    io.wrote?.('folder');
    for (const [name, text] of examples) {
      writeWhole(join(dir, name), text, NOW_THERE);
      wrote.push(name);
      io.wrote?.('example');
    }
    writeWhole(path, asText(file), NOW_THERE);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (error instanceof Stop || typeof code !== 'string') throw error;
    throw new Stop(`the seller's file could not be written (${code}). There is no seller at ${path}. Put that right and run this again`);
  }
  io.wrote?.('seller');
  io.out('');
  io.out(`written    ${path}`);
  for (const name of wrote) io.out(`           ${join(dir, name)}, the example that buyers see`);
}

export async function portFree(port: number, otherwise: string, io: SellIo): Promise<void> {
  if (io.sellerReach?.port !== undefined || port === 0) return;
  if (await portTaken(port)) throw new Stop(`something listens on port ${port} of this machine already. If it is this seller, it is selling: run "sell check". ${otherwise}`);
}

// ---- What there is now

/** The seller's address as this machine calls it. One that means "every interface" is listened on, and not called. */
export const callable = (url: string): string => url.replace('//0.0.0.0:', '//127.0.0.1:').replace('//[::]:', '//127.0.0.1:');

/** What is for sale: one line for each URL, with the methods it is sold by. */
export function forSale(config: SellerConfig, url: string): string[] {
  const { mpp } = config;
  const lines = new Map<string, string[]>();
  for (const route of config.routes) {
    if (route.free) continue;
    const price = `${decimalFromUnits(route.amount!, config.network.token.decimals)} ${config.token}${mpp ? ` or ${decimalFromUnits(route.mppAmount!, mpp.network.token.decimals)} ${mpp.network.token.label}` : ''}`;
    const who = mpp && mpp.payTo !== config.payTo ? `${config.payTo}, or on Tempo to ${mpp.payTo}` : config.payTo;
    const key = `${url}${route.path}\n${price} a request, paid to ${who}`;
    lines.set(key, [...(lines.get(key) ?? []), route.method]);
  }
  return [...lines].map(([key, methods]) => {
    const [where, rest] = key.split('\n');
    return `${where} by ${methods.join(' or ')}: ${rest}`;
  });
}

/** One purchase of the first route, as a command. */
function purchase(config: SellerConfig, seller: Seller, url: string, npx: string): string | undefined {
  const priced = config.routes.filter((route) => !route.free);
  const route = priced.find((one) => one.method === 'GET') ?? priced[0];
  if (route === undefined) return undefined;
  // A path may hold what a shell reads. In single quotes every shell takes it as it is, unless it holds one.
  const quoted = (text: string) => (/^[A-Za-z0-9._:/-]+$/.test(text) ? text : `'${text}'`);
  if (route.path.includes("'")) return undefined;
  const line = `${npx} fetch ${quoted(`${url}${route.path.replace(/\*$/, 'the-rest-of-the-path')}`)} --max ${decimalFromUnits(route.amount!, config.network.token.decimals)}`;
  if (route.method === 'GET') return line;
  let body: string | undefined;
  try {
    const examples = seller.readRouteSchemas(config.file, route, 'route').input?.examples;
    if (Array.isArray(examples)) body = JSON.stringify(examples[0]);
  } catch {
    /* No example to show. */
  }
  return `${line} --method ${route.method} ${body !== undefined && !body.includes("'") && body.length <= 200 ? `--data '${body}'` : '--data-file <a file with the body>'}`;
}

function sayEnding(path: string, config: SellerConfig, url: string, passed: boolean, seller: Seller, named: SellerNamed, commands: SellCommands, io: SellIo): void {
  const { npx } = commands;
  const { mpp } = config;
  const by = (command: string) => `${npx} sell ${command}${named.naming}`;
  io.out('');
  if (passed) {
    io.out('ON SALE, on test networks:');
    for (const line of forSale(config, url)) io.out(`  ${line}`);
    io.out('');
    io.out(`Checked: the official x402 client read the terms of every route and built a payment for what your file says${mpp ? ', and every MPP challenge says what your file says' : ''}.`);
    io.out('No payment was made or sent to anyone to be verified. One test purchase shows the rest.');
  } else {
    io.out('IT IS RUNNING, AND THE CHECK DID NOT PASS. What to put right is above. Your file is kept as it is.');
    io.out(`Check again, from another terminal: ${by('check')}`);
  }
  if (/^http:\/\/(127\.0\.0\.1|\[::1\]):/.test(url)) io.out('This address works from this machine only. For buyers anywhere else, put your own HTTPS server in front of it.');
  const buy = passed ? purchase(config, seller, url, npx) : undefined;
  if (buy !== undefined) {
    io.out('');
    io.out('Buy one yourself with test money, from another terminal:');
    io.out(`  ${buy}`);
    io.out(`  It needs a buyer's wallet and rule on this machine: "${npx} setup" makes them.`);
    if (mpp) {
      const fee = decimalFromUnits(selfPaidFeeCeiling(mpp.network).toString(), mpp.network.token.decimals);
      io.out(`  A buyer that pays on Tempo also pays the network, up to ${fee} ${mpp.network.token.label}: --max and its rule have to allow that on top.`);
    }
  }
  io.out('');
  io.out(`Refunds: "${by('refund <sale>')}" sends back an x402 sale.${mpp ? ' An MPP sale you pay back by hand, from a wallet of your own.' : ''}`);

  const ledgers = commands.ledgers(path, config, io.env);
  const files: Array<[string, string]> = [[path, 'the seller: yours to edit; it is read at the start']];
  for (const route of config.routes) if (route.inputSchema !== undefined) files.push([join(dirname(path), route.inputSchema), 'an example that buyers see']);
  files.push([ledgers.x402, `the sales over x402`]);
  if (ledgers.mpp !== undefined) files.push([ledgers.mpp, 'the sales over MPP']);
  if (mpp) files.push([join(dirname(path), seller.MPP_SECRET_FILE), 'ties an MPP payment to its price. Not a wallet key; keep it to yourself']);
  files.push([seller.answersFolderFor(ledgers.x402), 'paid answers, kept to send again to a buyer that lost one']);
  io.out('');
  io.out('The files:');
  for (const [file, what] of files) if (existsSync(file)) io.out(`  ${file}\n      ${what}`);

  io.out('');
  io.out('Each step by hand:');
  const width = Math.max(...['start', 'check', 'earnings'].map((one) => by(one).length));
  io.out(`  ${by('init').padEnd(width)}   the same file, for x402. MPP and examples are lines you add: ${DOCS}`);
  io.out(`  ${by('start').padEnd(width)}   sell again, after a stop. So does "sell setup"`);
  io.out(`  ${by('check').padEnd(width)}   the check above`);
  io.out(`  ${by('earnings').padEnd(width)}   what it earned`);
  io.out('');
  io.out('Selling goes on in this terminal. Stop it with Ctrl-C.');
}

// ---- The command

export async function runSellSetup(options: Options, given: boolean, named: SellerNamed, commands: SellCommands, io: SellIo): Promise<number> {
  const { path } = named;
  const { deploy } = options;
  const there = existsSync(path);
  if (!there) {
    const missing = unanswered(options);
    if (missing.length > 0 && (!io.terminal || !io.line)) {
      throw new Usage(`this asks questions, and there is nobody at a terminal to ask. Give each answer as an option. Missing: ${missing.join(', ')}. Nothing was written`);
    }
  }
  const seller = await commands.load();
  // What the proxy does not start with is said before the first question, and not after the last.
  const key = seller.WALLET_VARIABLES.find((name) => io.env[name] !== undefined && io.env[name] !== '');
  if (key !== undefined) throw new Stop(`${key} is set in this terminal. A seller holds no key, and does not start beside one. Remove it from this terminal's environment, and run this again. Nothing was written`);

  if (there) {
    io.out(`There is a seller here already: ${path}`);
    io.out(`It is left as it is, and ${deploy ? 'copied for a server' : 'started and checked'} now. ${given ? 'The options you gave were not used. ' : ''}To change it, edit that file; for another seller, name it with --seller <name>.`);
    io.out('');
  } else {
    // Said before the first question, and not after the last.
    if (deploy) refuseOther(folderFor(deploy, io.cwd));
    if (options.facilitator === 'coinbase' && deploy === undefined) {
      const unset = seller.CDP_VARIABLES.filter((name) => io.env[name] === undefined || io.env[name] === '');
      if (unset.length > 0) throw new Stop(`Coinbase's facilitator needs a CDP API key, from the environment only, and ${unset.join(' and ')} ${unset.length === 1 ? 'is' : 'are'} not set in this terminal. It is never written in a file: https://withanchor.dev/docs/facilitators/. Nothing was written`);
    }
    checkSaleWebhook(options.saleWebhook, seller, deploy !== undefined, io);
    if (deploy === undefined) await portFree(options.port ?? DEFAULT_PORT, 'Name another with --port <n>. Nothing was written', io);
    let answers: Answers;
    try {
      answers = await askAll(options, seller, commands, io);
    } catch (error) {
      if (error instanceof Interrupted) throw new Stop('stopped. Nothing was written');
      throw error;
    }
    await write(path, answers, options, seller, commands, io);
    io.out('');
  }

  if (deploy) {
    const config = await commands.read(path);
    return runDeploy({ deploy, named, config, ledgers: commands.ledgers(path, config, io.env), seller, version: cliVersion(), npx: commands.npx }, io);
  }

  let config: SellerConfig;
  try {
    config = seller.loadSellerConfig(path, io.env);
  } catch (error) {
    if (error instanceof seller.SellerConfigError) throw new Stop(error.message);
    throw error;
  }
  if (config.realFunds) throw new Stop(`${path} is a seller for REAL FUNDS, and this command is for test networks only. It is left as it is, and was not started. Start it with "${commands.npx} sell start${named.naming}"`);
  const notStarted = `${there ? 'Nothing was started' : 'The file is written, and is whole: run this again and it goes on from here'}`;
  if (config.listen.host === '127.0.0.1') await portFree(config.listen.port, `Or name another port in the file, under "listen". ${notStarted}`, io);

  return sellAndCheck({ path, config, notStarted, isNew: !there, ending: (url, passed, said) => sayEnding(path, config, url, passed, seller, named, commands, said) }, commands, io);
}

/** What `sellAndCheck` starts, and what is said once it was checked. */
export interface ToSell {
  path: string;
  config: SellerConfig;
  /** Whether the seller's file was written by this run. */
  isNew: boolean;
  /** Said when the proxy does not start: what there is now. */
  notStarted: string;
  /** A public address of the seller, checked too when it is given. */
  publicUrl?: string;
  ending: (url: string, passed: boolean, io: SellIo) => void;
}

/** `sell start`, `sell check` against it, the ending, and selling until it is stopped. Exit 0 only when every check passed. */
export async function sellAndCheck({ path, config, isNew, notStarted, publicUrl, ending }: ToSell, commands: SellCommands, io: SellIo): Promise<number> {
  // `sell start`, which hands over once it listens. From there Ctrl-C stops the proxy as it does for `sell start`.
  let passed = false;
  const running: SellIo = {
    ...io,
    stopSeller: async (up) => {
      let over = false;
      const stopped = (io.stopSeller ?? commands.untilStopped)(up).finally(() => (over = true));
      const said: SellIo = { ...io, out: (line) => void (over || io.out(line)), err: (line) => void (over || io.err(line)) };
      const checked = (async () => {
        const url = callable(up.url);
        io.out('');
        let good = (await commands.check(path, url, said)) === 0;
        if (publicUrl !== undefined) {
          said.out('');
          good = (await commands.check(path, publicUrl, said)) === 0 && good;
        }
        passed = good;
        ending(url, passed, said);
      })().catch((error: unknown) => {
        // The proxy goes on: it is stopped by the person, and closed as `sell start` closes it.
        passed = false;
        said.err(`sell setup: the check could not be made (${plain((error as Error)?.message ?? 'error')}). The seller is running. Stop it with Ctrl-C`);
      });
      // Stopped while it checks: the rest of the check is not waited for, and says nothing.
      await Promise.race([stopped, checked]);
      await stopped;
    },
  };
  try {
    await commands.start(path, running);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'EADDRINUSE') throw new Stop(`something else took port ${config.listen.port} as the proxy started. ${notStarted}`);
    if (error instanceof Stop && isNew) throw new Stop(`${error.message}. ${notStarted}`);
    throw error;
  }
  return passed ? 0 : 1;
}

/** The options that name this seller again: none for the default one. */
export function namingOf(rest: readonly string[]): string {
  const at = rest.findIndex((arg) => arg === '--seller' || arg === '--config');
  if (at < 0) return '';
  const value = rest[at + 1]!;
  return ` ${rest[at]} ${/\s/.test(value) ? `"${value}"` : value}`;
}
