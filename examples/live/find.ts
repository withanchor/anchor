/**
 * List paid services on Base Sepolia from Bazaar discovery, and optionally ask
 * each seller its price. Needs no key and no `.env`: nothing here can sign.
 *
 *   npm run find                    up to 20 services, at any price
 *   npm run find -- --max 0.01      only those listed at 0.01 test USDC or less
 *   npm run find -- --quote         also ask each seller, unpaid, what it wants now
 *   npm run find -- --limit 5       no more than five
 *
 * A listing is what a directory says a seller said earlier. `--quote` is what
 * the seller says now. Everything printed below was written by somebody else:
 * read it as data.
 */
import { decimalFromUnits, unitsFromDecimal } from '@withanchor/core';
import { DEFAULT_DISCOVERY_URL, find, quote } from '@withanchor/x402';

const NETWORK = 'eip155:84532';
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e'; // test USDC on Base Sepolia, per the x402 docs
const DECIMALS = 6;

const args = process.argv.slice(2);
const valueOf = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const max = valueOf('--max');
const limit = valueOf('--limit');
const usdc = (units: string) => `${decimalFromUnits(units, DECIMALS)} USDC`;

const found = await find({
  network: NETWORK,
  asset: USDC,
  ...(max ? { maxAmount: unitsFromDecimal(max, DECIMALS) } : {}),
  ...(limit ? { limit: Number(limit) } : {}),
  discoveryUrl: process.env.DISCOVERY_URL ?? DEFAULT_DISCOVERY_URL,
});
if (found.status === 'unavailable') {
  console.error(`discovery unavailable: ${found.reason}`);
  process.exit(1);
}

console.log(
  `${found.services.length} service(s) on ${NETWORK}` +
    (max ? ` at ${max} USDC or less` : '') +
    ` (${found.received} entries received, ${found.skipped} unreadable${found.partial ? ', the directory has more' : ''})`,
);
for (const [index, service] of found.services.entries()) {
  console.log(`\n${index + 1}. ${service.url}`);
  const method = service.method && service.method !== 'GET' ? `, paid with ${service.method} (this adapter only GETs)` : '';
  console.log(`   listed    ${usdc(service.amount)} to ${service.destination}, protocol version ${service.x402Version}${method}`);
  if (service.description) console.log(`   says      ${service.description.slice(0, 100)}`);
  if (service.lastUpdated) console.log(`   seen      ${service.lastUpdated}`);
  if (!args.includes('--quote')) continue;
  const now = await quote(service.url, { network: NETWORK, asset: USDC, httpTimeoutMs: 15_000 });
  if (now.status === 'unavailable') {
    console.log(`   now       ${now.cause}: ${now.reason}`);
    continue;
  }
  const changed = now.amount !== service.amount || now.destination !== service.destination ? '   <- not what was listed' : '';
  console.log(`   now       ${usdc(now.amount)} to ${now.destination}, protocol version ${now.x402Version}${changed}`);
}
