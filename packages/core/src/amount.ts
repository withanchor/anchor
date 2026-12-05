/**
 * Exact conversion between an amount as people write it ("0.01") and the
 * asset's smallest unit ("10000" for an asset with six decimal places).
 *
 * Strings and BigInt only. A float never touches an amount.
 */

function assertDecimals(decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw new Error(`decimals must be a whole number from 0 to 36, got ${decimals}`);
}

/** "0.01" with 6 decimals -> "10000". Throws on anything that is not a plain non-negative decimal that fits. */
export function unitsFromDecimal(amount: string, decimals: number): string {
  assertDecimals(decimals);
  const match = typeof amount === 'string' ? /^(\d+)(?:\.(\d+))?$/.exec(amount) : null;
  if (!match) throw new Error('amount must be a plain decimal number written as a string, such as "0.05"');
  const [, whole, fraction = ''] = match;
  if (fraction.length > decimals) throw new Error(`amount has more than ${decimals} decimal places`);
  return BigInt(whole + fraction.padEnd(decimals, '0')).toString();
}

/** "10000" with 6 decimals -> "0.01". Trailing zeros are dropped. */
export function decimalFromUnits(units: string, decimals: number): string {
  assertDecimals(decimals);
  if (typeof units !== 'string' || !/^\d+$/.test(units)) throw new Error('units must be a non-negative integer string of smallest units');
  const digits = BigInt(units).toString().padStart(decimals + 1, '0');
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole;
}
