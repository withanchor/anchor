/**
 * Anchor's test seller: the API of api.ts, sold with Anchor's own seller,
 * for test money only.
 *
 * It is a seller as a person runs one, and not a second way of selling. It
 * writes the seller's file, the one `sell init` writes with what a person
 * adds by hand, and then runs `sell start` on it: the same command, given
 * the same arguments. Everything a sale is, the proxy does.
 *
 *   GET  /hello   one line of text                     0.005 in each token
 *   POST /echo    the size and SHA-256 of a small body  0.005 in each token
 *   GET  /        what this is                          free
 *
 * Both priced routes are sold over x402 on Base Sepolia, in USDC, and over
 * MPP on Tempo's test network, in OUSD: one process, one address, the same
 * answer either way.
 *
 * What it will not do:
 *
 * - Start on a network with real funds. The two networks are the two test
 *   networks; a setting that names any other with real funds is refused,
 *   and so is a file that would sell for them.
 * - Choose who is paid. The two receiving addresses are settings with no
 *   default, so that nobody's test money goes to an address nobody chose.
 *   It takes addresses only: it makes no wallet, and a key given where an
 *   address goes is refused and not repeated.
 * - Hold a key. The seller holds none, and does not start beside one.
 *
 * The file is written again at every start, from the settings: change a
 * setting and start again. The two sales ledgers, the kept answers and the
 * secret that binds MPP challenges are beside it, in the folder
 * `TEST_SELLER_DATA` names, and are never written over. A sales ledger is
 * bound to its network and its receiving address for good, so a seller
 * started with another address needs a folder of its own.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { join, resolve } from 'node:path';
import { runCli, type CliIo } from '@withanchor/cli';
import { MPP_NETWORKS } from '@withanchor/mpp';
import { DEFAULT_LIMITS, parseSellerConfig, SellerConfigError, type SellerConfig } from '@withanchor/seller';
import { NETWORKS } from '@withanchor/x402';
import { MAX_BODY_BYTES, startApi } from './api.ts';

/** The price of each priced route, in whole tokens: the same text in USDC and in OUSD. */
export const PRICE = '0.005';
/** The x402 network and the MPP network it sells on, unless a setting names another test network. */
export const NETWORK = 'base-sepolia';
export const MPP_NETWORK = 'tempo-moderato';
/** Where a buyer asks, when no setting says: the project's public issues. */
export const REFUND_CONTACT = 'https://github.com/withanchor/anchor/issues';
/** The file it writes, in its data folder. */
export const SELLER_FILE = 'seller.json';

/** Every setting, with the one line `.env.example` says of it. `required` ones have no default. */
export const SETTINGS = [
  { name: 'TEST_SELLER_PAY_TO', required: true, what: 'The address paid over x402, on Base Sepolia. An address only, never a key. No default.' },
  { name: 'TEST_SELLER_MPP_PAY_TO', required: true, what: "The address paid over MPP, on Tempo's test network. Written out, even when it is the same. No default." },
  { name: 'TEST_SELLER_DATA', required: true, what: 'The folder for the seller file, both sales ledgers and the kept answers. No default.' },
  { name: 'TEST_SELLER_HOST', required: false, what: 'The address the seller listens on. Default 127.0.0.1; the image sets 0.0.0.0.' },
  { name: 'TEST_SELLER_PORT', required: false, what: 'The port the seller listens on. Default 4021.' },
  { name: 'TEST_SELLER_FRONT', required: false, what: 'The HTTPS front before the seller: host names or IP addresses, with commas. Default none.' },
  { name: 'TEST_SELLER_FACILITATOR', required: false, what: "The x402 facilitator: x402org or payai. Default the network's own, x402org." },
  { name: 'TEST_SELLER_REFUND_CONTACT', required: false, what: "Where a buyer asks about a payment: a mailto: or https: address. Default the project's issues page." },
  { name: 'TEST_SELLER_NETWORK', required: false, what: 'The x402 network. Default base-sepolia. A network with real funds is refused.' },
  { name: 'TEST_SELLER_MPP_NETWORK', required: false, what: 'The MPP network. Default tempo-moderato. A network with real funds is refused.' },
] as const;

/** It must not start. The message is one sentence, safe to print: it never repeats a value that could be a key. */
export class Refused extends Error {}

export interface Settings {
  payTo: string;
  mppPayTo: string;
  /** The data folder, as an absolute path. */
  data: string;
  host: string;
  port: number;
  /** Host names and addresses of the front, as written. */
  front: string[];
  facilitator?: string;
  refundContact: string;
  network: string;
  mppNetwork: string;
}

type Env = Readonly<Record<string, string | undefined>>;

/** Something that is a 32-byte key in hex, where an address goes. As `sell init` reads one. */
const LOOKS_LIKE_KEY = /^(0x)?[0-9a-fA-F]{64}$/;

const given = (env: Env, name: string): string | undefined => {
  const value = env[name]?.trim();
  return value === undefined || value === '' ? undefined : value;
};

/** The one sentence said to whoever names a network with real funds. */
const realFundsSentence = (name: string) => `this seller takes test money only, and ${name} has real funds, so it does not start.`;

/** Read the settings. Throws `Refused` for one that is missing or cannot be used, before anything is written or started. */
export function readSettings(env: Env): Settings {
  const address = (name: string, where: string): string => {
    const value = given(env, name);
    if (value === undefined) {
      throw new Refused(
        `${name} is not set, so nothing was started: it is the address this seller is paid at on ${where}, and it has no default, so that nobody's test money goes to an address nobody chose. ` +
          'This program never makes or keeps a key: give it the address of a wallet you hold.',
      );
    }
    if (LOOKS_LIKE_KEY.test(value)) {
      throw new Refused(`${name} holds a key, and it takes an address. Nothing was started or written, and the key was not kept. If that key holds anything, treat it as seen and move what it holds.`);
    }
    return value;
  };
  const payTo = address('TEST_SELLER_PAY_TO', 'Base Sepolia');
  // Never taken from the other: an address on one chain is not known to be the same person's on another.
  const mppPayTo = address('TEST_SELLER_MPP_PAY_TO', "Tempo's test network");

  const network = given(env, 'TEST_SELLER_NETWORK') ?? NETWORK;
  const mppNetwork = given(env, 'TEST_SELLER_MPP_NETWORK') ?? MPP_NETWORK;
  // Before anything else is looked at: a network with real funds is not sold on, whatever else is set.
  for (const [name, list] of [[network, NETWORKS], [mppNetwork, MPP_NETWORKS]] as const) {
    if (Object.hasOwn(list, name) && list[name]!.realFunds) throw new Refused(realFundsSentence(name));
  }

  const data = given(env, 'TEST_SELLER_DATA');
  if (data === undefined) throw new Refused('TEST_SELLER_DATA is not set, so nothing was started: it is the folder the sales ledgers are kept in, and without one a restart would lose every sale.');
  const port = given(env, 'TEST_SELLER_PORT') ?? '4021';
  if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) throw new Refused('TEST_SELLER_PORT must be a port, a whole number from 0 to 65535. Nothing was started.');
  const facilitator = given(env, 'TEST_SELLER_FACILITATOR');
  return {
    payTo,
    mppPayTo,
    data: resolve(data),
    host: given(env, 'TEST_SELLER_HOST') ?? '127.0.0.1',
    port: Number(port),
    front: (given(env, 'TEST_SELLER_FRONT') ?? '').split(',').map((one) => one.trim()).filter(Boolean),
    ...(facilitator === undefined ? {} : { facilitator }),
    refundContact: given(env, 'TEST_SELLER_REFUND_CONTACT') ?? REFUND_CONTACT,
    network,
    mppNetwork,
  };
}

/**
 * The seller's file for these settings, as `sell init` writes one: every
 * limit written out. What a person would add by hand is marked.
 * `forwardedFrom` is the front's addresses, when a front was found.
 */
export function sellerFile(settings: Settings, apiUrl: string, forwardedFrom?: string[]): Record<string, unknown> {
  const sold = 'Sold for test money only, to try a first payment with Anchor.';
  return {
    version: 1,
    // By hand: a small API that answers at once needs less time and far less room than the defaults give.
    upstream: { url: apiUrl, timeoutSeconds: 5, maxRequestBytes: MAX_BODY_BYTES, maxResponseBytes: 4096 },
    // By hand: where it listens.
    listen: { host: settings.host, port: settings.port },
    network: settings.network,
    payTo: settings.payTo,
    // By hand: the same routes over MPP, paid at an address written out.
    mpp: { network: settings.mppNetwork, payTo: settings.mppPayTo },
    facilitator: { use: settings.facilitator ?? 'x402org' },
    delivery: 'included',
    routes: [
      // By hand: what each route is, in words a buyer reads in the 402 answer.
      { method: 'GET', path: '/hello', price: PRICE, description: `One line of plain text. ${sold}`, mimeType: 'text/plain' },
      { method: 'POST', path: '/echo', price: PRICE, description: `The size and the SHA-256 of the body sent, up to ${MAX_BODY_BYTES} bytes. ${sold}`, mimeType: 'text/plain' },
      { method: 'GET', path: '/', free: true },
    ],
    refunds: { terms: 'This seller is paid in test money, which is worth nothing, so no refund is owed. Ask at the contact if a test needs one.', contact: settings.refundContact, windowDays: 7 },
    limits: { ...DEFAULT_LIMITS, ...(forwardedFrom === undefined ? {} : { forwardedFrom }) },
    // By hand: an answer here is a line of text, so the kept ones never need the default's gigabyte of disk.
    redelivery: { keepHours: 24, maxTotalBytes: 50_000_000 },
  };
}

/** Why a checked file must not be run here, or undefined: the one sentence, when any of its networks has real funds. */
export function realFundsRefusal(config: Pick<SellerConfig, 'network' | 'realFunds' | 'mpp'>): string | undefined {
  if (config.network.realFunds || config.realFunds) return realFundsSentence(config.network.name);
  if (config.mpp?.network.realFunds) return realFundsSentence(config.mpp.network.name);
  return undefined;
}

/** The file as the seller itself checks it. Throws `Refused`, in the seller's own words, or for real funds. */
function checked(file: Record<string, unknown>, env: Env): SellerConfig {
  let config: SellerConfig;
  try {
    config = parseSellerConfig(JSON.stringify(file), env);
  } catch (error) {
    if (!(error instanceof SellerConfigError)) throw error;
    throw new Refused(`the seller refuses these settings: ${error.message}. Nothing was started or written (payTo is TEST_SELLER_PAY_TO, and mpp.payTo is TEST_SELLER_MPP_PAY_TO).`);
  }
  const refusal = realFundsRefusal(config);
  if (refusal !== undefined) throw new Refused(refusal);
  return config;
}

export interface TestSellerOptions {
  /** The settings, and the environment the seller starts in. */
  env: Env;
  out: (line: string) => void;
  err: (line: string) => void;
  /** For tests: what stands in for the facilitator, the chain and Tempo, handed to `sell start` as its own tests hand them. */
  reach?: CliIo['sellerReach'];
  /** For tests: resolves when the seller should stop. Default: when the process is asked to stop. */
  stopSeller?: CliIo['stopSeller'];
  /** For tests: the addresses a host name has. Default: this machine's own lookup. */
  lookup?: (name: string) => Promise<string[]>;
}

/**
 * The addresses of the HTTPS front, whose word on where a request came from
 * and whether it was asked over https the seller believes. A name is looked
 * up now, at each start: behind a container's name the address changes
 * when that container is made again. Undefined when no front is set or none
 * was found: then the seller believes nobody but this machine, every buyer
 * shares one rate limit, and a 402 names an http address. Stricter, never
 * looser.
 */
async function frontAddresses(settings: Settings, options: TestSellerOptions): Promise<string[] | undefined> {
  if (settings.front.length === 0) return undefined;
  const lookup = options.lookup ?? (async (name: string) => (await dnsLookup(name, { all: true })).map((entry) => entry.address));
  const found = new Set<string>();
  for (const one of settings.front) {
    if (isIP(one) !== 0) {
      found.add(one);
      continue;
    }
    try {
      for (const address of await lookup(one)) found.add(address);
    } catch {
      options.err(`test seller: the front ${one.slice(0, 80)} could not be looked up; until the next start every buyer shares one rate limit, and a 402 answer names an http address`);
    }
  }
  return found.size > 0 ? [...found] : undefined;
}

/**
 * Run the test seller until it is stopped. Returns the exit code: 0 when it
 * ran and was stopped, 1 when it did not start, with one sentence on `err`
 * saying why.
 */
export async function runTestSeller(options: TestSellerOptions): Promise<number> {
  const { env, out, err } = options;
  let settings: Settings;
  try {
    settings = readSettings(env);
    // Checked as `sell start` will check it, before anything is started or written. The API's port is not known yet.
    checked(sellerFile(settings, 'http://127.0.0.1:1'), env);
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    err(`test seller: ${error.message}`);
    return 1;
  }
  const forwardedFrom = await frontAddresses(settings, options);
  const api = await startApi();
  try {
    const file = sellerFile(settings, api.url, forwardedFrom);
    checked(file, env);
    mkdirSync(settings.data, { recursive: true });
    const path = join(settings.data, SELLER_FILE);
    writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`);
    out(`Anchor's test seller: test money only. Its API answers at ${api.url}, on this machine only. Its file is ${path}, written again at each start; the sales ledgers beside it are kept.`);
    // The command a person runs, with the arguments a person gives it. It asks nothing: there is no terminal here.
    return await runCli(['sell', 'start', '--config', path], {
      out,
      err,
      terminal: false,
      secret: async () => {
        throw new Error('the test seller is never asked for anything secret');
      },
      env: { ...env },
      cwd: settings.data,
      signer: async () => {
        throw new Error('the test seller never starts a signer');
      },
      ...(options.reach ? { sellerReach: options.reach } : {}),
      ...(options.stopSeller ? { stopSeller: options.stopSeller } : {}),
    });
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    err(`test seller: ${error.message}`);
    return 1;
  } finally {
    await api.close();
  }
}
