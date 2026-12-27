/**
 * What may be paid at all where funds are real.
 *
 * A limit in smallest units means nothing until the asset's decimals are
 * known: a rule's "5000000" is 5 USDC, and in an asset with two decimals it
 * is fifty thousand. So the assets paid with real funds are written here, in
 * code, and nothing in a setting, a rule or a request adds one.
 */
import type { Network } from './network.ts';
import type { Decision } from './policy.ts';

/** By the name a policy uses. */
export const REAL_FUNDS_ASSETS: readonly string[] = Object.freeze(['USDC']);

/**
 * May this asset be paid on this network? Always, where funds are not real.
 * It says nothing about how much: that is the signed policy's to say.
 */
export function checkRealFunds(network: Network | undefined, asset: string): Decision {
  if (!network?.realFunds || REAL_FUNDS_ASSETS.includes(asset)) return { allowed: true };
  return { allowed: false, reason: `${asset} is not an asset Anchor pays in where funds are real, so nothing is paid in it on ${network.id}` };
}
