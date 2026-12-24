/**
 * Pay one request with the official x402 client, on Base Sepolia only.
 *
 *   npm run pay:official -- 'http://127.0.0.1:4021/v1/fact?topic=usdc' --max 0.01
 *   npm run pay:official -- 'http://127.0.0.1:4021/v1/words' --max 0.01 --data '{"text":"Count these words."}'
 *
 * --data makes the request a POST with that body, as JSON.
 *
 * It takes the TEST wallet's key from `.env` (`EVM_PRIVATE_KEY`), as the
 * other live scripts do, and never prints it. No rule a signer enforces
 * protects that key: the guards are in pay.ts (Base Sepolia's USDC only, at
 * most --max, one attempt).
 *
 * Standard output: one JSON object, what happened (pay.ts, `OfficialPayment`).
 * Exit 0: delivered. 1: nothing was signed. 3: a payment was sent and the
 * content did not come back; money may have moved, so do not run it again
 * for the same thing: read the chain, and the seller's ledger.
 */
import { privateKeyToAccount } from 'viem/accounts';
import { unitsFromDecimal } from '@withanchor/core';
import { payOnce } from './pay.ts';

const args = process.argv.slice(2);
const at = args.indexOf('--max');
const max = at === -1 ? '0.01' : args[at + 1];
const dataAt = args.indexOf('--data');
const data = dataAt === -1 ? undefined : args[dataAt + 1];
const url = args.find((arg, i) => !arg.startsWith('--') && (at === -1 || i !== at + 1) && (dataAt === -1 || i !== dataAt + 1));
if (!url || max === undefined || (dataAt !== -1 && data === undefined)) {
  console.error("usage: npm run pay:official -- '<url>' [--max 0.01] [--data '<JSON body, for a POST>']");
  process.exit(2);
}
const key = process.env.EVM_PRIVATE_KEY;
if (!key) {
  console.error('Set EVM_PRIVATE_KEY in .env: the key of a Base Sepolia TEST wallet, and never one that holds real funds');
  process.exit(2);
}
const signer = privateKeyToAccount(key as `0x${string}`);
const outcome = await payOnce(url, signer, { maxUnits: BigInt(unitsFromDecimal(max, 6)), ...(data === undefined ? {} : { method: 'POST' as const, body: data }) });
console.log(JSON.stringify({ client: '@x402/core x402HTTPClient with @x402/evm exact', wallet: signer.address, ...outcome }, null, 2));
// An exit code, not process.exit(): exiting while fetch closes its connections crashed Node on Windows.
process.exitCode = outcome.result === 'delivered' ? 0 : outcome.result === 'not_paid' ? 1 : 3;
