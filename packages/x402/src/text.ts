/**
 * Small helpers for reading what somebody else sent. Used by the adapter and
 * by discovery, so the two treat a seller's text the same way.
 */

/** Text from a seller or a directory is untrusted: keep it printable, on one line and short. */
export const quoted = (text: unknown) => String(text).replace(/[^\x20-\x7E]/g, '?').slice(0, 200);

export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Addresses and token contracts are compared without regard to case. */
export const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export const isAddress = (value: unknown): value is `0x${string}` => typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value);

/** A whole number of an asset's smallest units, written in digits. */
export const isUnits = (value: unknown): value is string => typeof value === 'string' && /^\d+$/.test(value);
