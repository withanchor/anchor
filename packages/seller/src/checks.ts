/**
 * The proxy's own checks of a payment, before any facilitator sees it
 * (docs/seller.md, section 6). In this order, each refusing with a reason
 * the 402 answer carries:
 *
 *   1. x402 version 2, scheme `exact`, on the configured network
 *   2. the asset is the configured token's contract
 *   3. `payTo` and the authorisation's `to` are both the configured address
 *   4. the authorisation's `value` equals the matched route's price exactly
 *   5. `validAfter` has passed, the validity left covers the time the
 *      proxy may need (the API's limit, settle, the receipt read, a margin),
 *      and it is no longer than `LONGEST_VALIDITY_SECONDS`
 *   6. the signature is 65 bytes and recovers to the authorisation's `from`
 *      over the token's EIP-712 domain. Contract-wallet signatures (ERC-1271)
 *      and ERC-6492 wrapped ones are refused.
 *
 * Check 7, that the authorisation is not already held, is the proxy's: it
 * needs the reservation, which is taken in the same turn as the check.
 *
 * Nothing here calls out. Everything is read from the payment and compared
 * with the configuration and the matched route, never with what the
 * payment says about itself.
 */
import { AUTHORIZATION_TYPES, saleKey } from '@withanchor/x402';
import { recoverTypedDataAddress } from 'viem';
import { LONGEST_VALIDITY_SECONDS, type SellerConfig, type SellerRoute } from './config.ts';

type Hex = `0x${string}`;

export interface Authorization {
  from: Hex;
  to: Hex;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: Hex;
}

export type Checked =
  | { ok: true; authorization: Authorization; signature: Hex; key: string }
  | { ok: false; reason: string };

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** A whole number written one way: no sign, no zero in front. What the sales ledger keeps is what was signed. */
const UINT = /^(0|[1-9]\d{0,77})$/;
const same = (a: unknown, b: string) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
const refuse = (reason: string): Checked => ({ ok: false, reason });

/** The six local checks of one decoded payment against the route it is for. `now` is in seconds. */
export async function checkPayment(payment: unknown, route: SellerRoute, config: SellerConfig, now: number): Promise<Checked> {
  const p = payment as any;
  if (typeof p !== 'object' || p === null) return refuse('invalid_payment: the payment header does not hold a payment');
  // 1. Version, scheme, network.
  if (p.x402Version !== 2) return refuse('invalid_x402_version: only x402 version 2 is taken here');
  const accepted = p.accepted;
  if (typeof accepted !== 'object' || accepted === null) return refuse('invalid_payment: the payment names no requirements it accepted');
  if (accepted.scheme !== 'exact') return refuse('unsupported_scheme: only the exact scheme is taken here');
  if (accepted.network !== config.network.id) return refuse(`invalid_network: this seller takes payments on ${config.network.name} (${config.network.id}) only`);
  const authorization = p.payload?.authorization;
  const signature = p.payload?.signature;
  if (typeof authorization !== 'object' || authorization === null) return refuse('invalid_payment: the payment holds no EIP-3009 authorisation');
  const { from, to, value, validAfter, validBefore, nonce } = authorization;
  if (!ADDRESS.test(String(from)) || !ADDRESS.test(String(to)) || !UINT.test(String(value)) || !UINT.test(String(validAfter)) || !UINT.test(String(validBefore)) || !/^0x[0-9a-fA-F]{64}$/.test(String(nonce))) {
    return refuse('invalid_payment: the authorisation is not well formed');
  }
  // 2. The token.
  if (!same(accepted.asset, config.network.token.address)) return refuse(`invalid_asset: this seller takes ${config.network.token.label} at ${config.network.token.address} only`);
  // 3. Who is paid.
  if (!same(accepted.payTo, config.payTo) || !same(to, config.payTo)) return refuse('invalid_recipient: the payment is not made out to this seller\'s address');
  // 4. How much, for this route.
  const price = route.amount!;
  if (accepted.amount !== price || BigInt(value) !== BigInt(price)) return refuse(`invalid_amount: this route's price is ${price} in the token's smallest unit, exactly`);
  // 5. When.
  if (BigInt(validAfter) > BigInt(now)) return refuse('authorization_not_yet_valid: its validAfter has not passed');
  if (BigInt(validBefore) <= BigInt(now)) return refuse('authorization_expired: its validBefore has passed');
  if (BigInt(validBefore) - BigInt(now) < BigInt(config.minimumValiditySeconds)) {
    return refuse(`authorization_expires_too_soon: it is valid for less than the ${config.minimumValiditySeconds} seconds this seller may need to call the API, settle and read the transfer`);
  }
  if (BigInt(validBefore) - BigInt(now) > BigInt(LONGEST_VALIDITY_SECONDS)) {
    return refuse(`authorization_valid_too_long: it is valid for more than the ${LONGEST_VALIDITY_SECONDS} seconds this seller takes at most. Sign for the maxTimeoutSeconds the 402 answer states`);
  }
  // 6. The signature: the payer's own, from a plain address.
  if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]*$/.test(signature)) return refuse('invalid_signature: the signature is not 65 bytes of hex');
  if (signature.length !== 132) {
    return refuse('invalid_signature: the signature is not 65 bytes. Contract-wallet signatures (ERC-1271, ERC-6492) are not taken here');
  }
  let signer: string;
  try {
    signer = await recoverTypedDataAddress({
      domain: { name: config.network.token.eip712Name, version: config.network.token.eip712Version, chainId: config.network.chainId, verifyingContract: config.network.token.address },
      types: AUTHORIZATION_TYPES,
      primaryType: 'TransferWithAuthorization',
      message: { from, to, value: BigInt(value), validAfter: BigInt(validAfter), validBefore: BigInt(validBefore), nonce },
      signature: signature as Hex,
    });
  } catch {
    return refuse('invalid_signature: the signature cannot be read');
  }
  if (!same(signer, from)) return refuse('invalid_signature: the signature is not the payer\'s, over this token\'s signing domain');
  return {
    ok: true,
    authorization: { from, to, value: String(value), validAfter: String(validAfter), validBefore: String(validBefore), nonce },
    signature: signature as Hex,
    key: saleKey(config.network.id, config.network.token.address, from, nonce),
  };
}
