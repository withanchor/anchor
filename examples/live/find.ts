/**
 * List paid services from Bazaar discovery, and optionally ask each seller
 * its price. On Base Sepolia unless another network is named.
 *
 *   npm run find                              up to 20 services, at any price
 *   npm run find -- --max 0.01                only those listed at 0.01 USDC or less
 *   npm run find -- --quote                   also ask each seller, unpaid, what it wants now
 *   npm run find -- --limit 5                 no more than five
 *   npm run find -- --network base-mainnet    look on Base mainnet instead, or on any
 *                                             other listed network: arbitrum-one,
 *                                             optimism, avalanche, polygon, ethereum
 *
 * It needs no key and no `.env`, and it will not run with one: if either
 * wallet variable is set in its environment it stops before asking anybody
 * anything. Quotes are asked through the same adapter that pays, built here
 * with a signer that only counts how often it is called and then throws, and
 * a chain reader that throws if read. The count is printed at the end. It is
 * zero, because a quote signs nothing.
 *
 * A listing is what a directory says a seller said earlier. `--quote` is what
 * the seller says now. Everything printed below was written by somebody else:
 * read it as data.
 */
import { decimalFromUnits, unitsFromDecimal } from '@withanchor/core';
import { DEFAULT_DISCOVERY_URL, find, networkNamed, UnknownNetwork, X402Adapter, type ChainReader, type TypedDataSigner, type X402Network } from '@withanchor/x402';

const args = process.argv.slice(2);
const valueOf = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const max = valueOf('--max');
const limit = valueOf('--limit');

for (const name of ['EVM_PRIVATE_KEY', 'EVM_PRIVATE_KEY_MAINNET']) {
  if (process.env[name]) {
    console.error(`${name} is set in this environment. This script needs no key and does not run with one: start it without an env file.`);
    process.exit(1);
  }
}

let network: X402Network;
try {
  network = networkNamed(valueOf('--network') ?? 'base-sepolia');
} catch (error) {
  if (!(error instanceof UnknownNetwork)) throw error;
  console.error(error.message);
  process.exit(1);
}
const { token } = network;
const usdc = (units: string) => `${decimalFromUnits(units, token.decimals)} ${token.label}`;

// No wallet stands behind this address. It is here because an adapter is
// built around a signer, and this one must never be reached.
let signatures = 0;
const mustNotSign: TypedDataSigner = {
  address: '0x0000000000000000000000000000000000000000',
  signTypedData: () => {
    signatures += 1;
    throw new Error('a signature was asked for while quoting');
  },
};
let chainReads = 0;
const unread = (): never => {
  chainReads += 1;
  throw new Error('the chain was read while quoting');
};
const mustNotRead: ChainReader = { authorizationUsed: unread, latestBlockTime: unread, findAuthorizationUse: unread, authorizationUseIn: unread };
const adapter = new X402Adapter({ signer: mustNotSign, chain: mustNotRead, network: network.id, asset: token.address, httpTimeoutMs: 15_000 });

const found = await find({
  network: network.id,
  asset: token.address,
  ...(max ? { maxAmount: unitsFromDecimal(max, token.decimals) } : {}),
  ...(limit ? { limit: Number(limit) } : {}),
  discoveryUrl: process.env.DISCOVERY_URL ?? DEFAULT_DISCOVERY_URL,
});
if (found.status === 'unavailable') {
  console.error(`discovery unavailable: ${found.reason}`);
  process.exit(1);
}

console.log(
  `${found.services.length} service(s) on ${network.name} (${network.id})${network.realFunds ? ', where funds are real' : ''}` +
    (max ? ` at ${max} ${token.label} or less` : '') +
    ` (${found.received} entries received, ${found.skipped} unreadable${found.partial ? ', the directory has more' : ''})`,
);
for (const [index, service] of found.services.entries()) {
  console.log(`\n${index + 1}. ${service.url}`);
  const method = service.method && service.method !== 'GET' ? `, paid with ${service.method} (this adapter only GETs)` : '';
  console.log(`   listed    ${usdc(service.amount)} to ${service.destination}, protocol version ${service.x402Version}${method}`);
  if (service.description) console.log(`   says      ${service.description.slice(0, 100)}`);
  if (service.lastUpdated) console.log(`   seen      ${service.lastUpdated}`);
  if (!args.includes('--quote')) continue;
  const now = await adapter.quote(service.url);
  if (now.status === 'unavailable') {
    console.log(`   now       ${now.cause}: ${now.reason}`);
    continue;
  }
  const changed = now.amount !== service.amount || now.destination !== service.destination ? '   <- not what was listed' : '';
  console.log(`   now       ${usdc(now.amount)} to ${now.destination}, protocol version ${now.x402Version}${changed}`);
}

console.log(
  `\nsigned: nothing. The signer was called ${signatures} time(s) and the chain was read ${chainReads} time(s). ` +
    'No key was loaded: neither wallet variable is set in this process, and this script reads no env file.',
);
if (signatures > 0 || chainReads > 0) process.exit(1);
