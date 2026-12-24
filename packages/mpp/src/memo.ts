/**
 * The attribution memo: 32 bytes that tie a transfer on the chain to the one
 * challenge it answers. Laid out by the Tempo charge specification
 * (draft-tempo-charge-00, "Attribution Memo"):
 *
 *   offset  length  value
 *   0       4       keccak256("mpp")[0..4], which is 0xef1ed712
 *   4       1       version, 0x01
 *   5       10      keccak256(realm)[0..10]
 *   15      10      keccak256(clientId)[0..10], or 10 zero bytes
 *   25      7       keccak256(challengeId)[0..7]
 *
 * A hash is of the UTF-8 bytes of the text.
 */
import { keccak256, stringToHex } from 'viem';

type Hex = `0x${string}`;

const TAG = 'ef1ed712';
const VERSION = '01';
const NO_CLIENT = '00'.repeat(10);

const first = (text: string, bytes: number) => keccak256(stringToHex(text)).slice(2, 2 + bytes * 2);

/** What a 32-byte memo looks like. */
export const isMemo = (value: unknown): value is Hex => typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value);

/**
 * The memo for a challenge, with no client identifier: this project names no
 * client on the chain.
 */
export function attributionMemo(realm: string, challengeId: string): Hex {
  if (typeof realm !== 'string' || realm === '') throw new Error('a challenge has a realm');
  if (typeof challengeId !== 'string' || challengeId === '') throw new Error('a challenge has an id');
  return `0x${TAG}${VERSION}${first(realm, 10)}${NO_CLIENT}${first(challengeId, 7)}`;
}

/**
 * Whether a memo is the attribution memo of this challenge, whoever the
 * client says it is. A seller asks this of a transfer it did not build: the
 * client's ten bytes are the client's own and are not compared.
 */
export function isAttributionMemoFor(memo: unknown, realm: string, challengeId: string): boolean {
  if (!isMemo(memo)) return false;
  const expected = attributionMemo(realm, challengeId).toLowerCase();
  const given = memo.toLowerCase();
  return given.slice(0, 32) === expected.slice(0, 32) && given.slice(52) === expected.slice(52);
}
