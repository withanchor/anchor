/**
 * `withanchor quote <url> [--network <name>]`: what a paid URL costs, and
 * who would be paid, on one network.
 *
 * It reads the seller's price and nothing else: no rule, no signer, no
 * wallet and no ledger are needed, nothing is signed, written or paid. So
 * it is the step before a rule is signed: the rule names the recipient this
 * prints, unless it is a rule that may pay any seller. Reading a price on
 * a network with real funds is allowed whether or not that network is
 * proven; paying there is another matter.
 *
 * The URL is asked with GET, or with POST and a body (`--method`, `--data`,
 * `--data-file`, `--content-type`: see call.ts). A seller may price a POST
 * and not a GET, so the price is read with the request that will be paid for.
 */
import { decimalFromUnits } from '@withanchor/core';
import { requestFor } from '@withanchor/mcp';
import { CALL_OPTIONS, CALL_USAGE, callFrom, CallRefused, callSaid } from './call.ts';
import { MPP_NETWORKS, quoteMpp, type MppNetwork } from '@withanchor/mpp';
import { networkNamed, quote, UnknownNetwork, type X402Network } from '@withanchor/x402';

export interface QuoteIo {
  out: (line: string) => void;
  err: (line: string) => void;
  /** For tests: how the seller is reached, and how long to wait. Left out, the network. The same field `fetch` reads. */
  reach?: { fetch?: typeof fetch; httpTimeoutMs?: number };
}

/** The network read when none is named. Never one with real funds. */
export const QUOTE_NETWORK = 'base-sepolia';

const USAGE = `usage: withanchor quote <url> [--network <name>] [--method POST] [--data <text> | --data-file <path>] [--content-type <type>]

Reads the price of a paid URL and who would be paid. Pays nothing, signs
nothing and writes nothing. --network is the network to read the price for,
by name (default ${QUOTE_NETWORK}). A seller is asked over x402, in USDC, or
over MPP, in OUSD, when the network named is a Tempo one (${Object.keys(MPP_NETWORKS).sort().join(', ')}).

${CALL_USAGE}

Exit codes: 0 priced, 1 the URL cannot be paid this way, 2 bad input.`;

class Usage extends Error {}

/** Run `quote ...`. Returns the exit code. */
export async function runQuote(args: string[], io: QuoteIo): Promise<number> {
  let url: string;
  let network: X402Network | MppNetwork;
  // Set when the network is a Tempo one: the seller is asked over MPP there.
  let tempo: MppNetwork | undefined;
  let call: ReturnType<typeof callFrom>;
  try {
    const positional: string[] = [];
    let named: string | undefined;
    const how = new Map<string, string>();
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (!arg.startsWith('--')) {
        positional.push(arg);
        continue;
      }
      const equals = arg.indexOf('=');
      const name = equals < 0 ? arg : arg.slice(0, equals);
      if (name !== '--network' && !CALL_OPTIONS.includes(name)) throw new Usage(`unknown option ${name.slice(0, 30)}`);
      const value = equals < 0 ? args[++i] : arg.slice(equals + 1);
      if (value === undefined || value === '') throw new Usage(`${name} needs a value`);
      if (name === '--network') named = value;
      else how.set(name, value);
    }
    if (positional.length !== 1) throw new Usage(positional.length === 0 ? 'missing the URL' : `one URL at a time, got ${positional.length}`);
    url = positional[0]!;
    let parsed: URL | undefined;
    try {
      parsed = new URL(url);
    } catch {
      parsed = undefined;
    }
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) throw new Usage('the URL must be an http or https URL');
    tempo = named !== undefined && Object.hasOwn(MPP_NETWORKS, named) ? MPP_NETWORKS[named] : undefined;
    try {
      network = tempo ?? networkNamed(named ?? QUOTE_NETWORK);
    } catch (error) {
      // The list in the message is the x402 one. The Tempo networks are named after it.
      if (error instanceof UnknownNetwork) throw new Usage(`${error.message}, ${Object.keys(MPP_NETWORKS).sort().join(', ')}`);
      throw error;
    }
    try {
      call = callFrom(how, process.cwd());
    } catch (error) {
      if (error instanceof CallRefused) throw new Usage(error.message);
      throw error;
    }
  } catch (error) {
    if (!(error instanceof Usage)) throw error;
    io.err(`quote: ${error.message}`);
    io.err(USAGE);
    return 2;
  }

  const { token } = network;
  const asking = {
    network: network.id,
    asset: token.address,
    ...(io.reach?.fetch ? { fetch: io.reach.fetch } : {}),
    ...(io.reach?.httpTimeoutMs !== undefined ? { httpTimeoutMs: io.reach.httpTimeoutMs } : {}),
  };
  const priced = await (tempo ? quoteMpp : quote)(url, asking, requestFor(url, call).call);
  if (priced.status !== 'priced') {
    io.err(`quote: ${priced.reason}`);
    io.err('Nothing was paid.');
    return 1;
  }
  io.out(`price      ${decimalFromUnits(priced.amount, token.decimals)} ${token.label} (${priced.amount} in the smallest unit)`);
  // A seller that does not pay the network fee leaves it to the wallet. The price above is what a payment is counted at, so it holds the most the fee can cost.
  if ('feeCeiling' in priced && priced.feeCeiling !== undefined) {
    const sellers = (BigInt(priced.amount) - BigInt(priced.feeCeiling)).toString();
    io.out(`of which   ${decimalFromUnits(sellers, token.decimals)} ${token.label} to the seller, and at most ${decimalFromUnits(priced.feeCeiling, token.decimals)} ${token.label} for the network fee, which the wallet pays`);
  }
  io.out(`pay to     ${priced.destination}`);
  io.out(`network    ${network.name} (${network.id})${network.realFunds ? '  REAL FUNDS' : '  test network'}`);
  io.out(`token      ${token.address}`);
  if (tempo) io.out('protocol   MPP (a Tempo charge)');
  // How it was asked, without the body: the price is the price of this request.
  const called = callSaid(call);
  if (called) io.out(`called     ${called}`);
  if (network.support === 'untested') io.out(`untested   no real payment through a signer is recorded on ${network.name}: paying there needs ALLOW_UNTESTED_NETWORKS=1`);
  io.out('Nothing was paid.');
  return 0;
}
