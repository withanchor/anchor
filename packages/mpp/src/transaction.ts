/**
 * The one transaction an MPP charge on Tempo is paid with, and nothing else
 * a Tempo transaction can be.
 *
 * A Tempo transaction (type 0x76) can hold many calls to any contract, hand
 * out access keys and pay its fee in any token. A payment needs one thing:
 * one transfer of the listed token, to one recipient, with a memo. So this
 * file builds exactly that from a handful of checked values, and there is no
 * way to ask it for anything more. The signer signs what this builds and
 * never bytes it was handed.
 *
 * The layout follows Tempo's transaction specification
 * (docs.tempo.xyz/protocol/transactions/spec-tempo-transaction). What the
 * sender signs is keccak256(0x76 || rlp(fields)), with these thirteen fields:
 *
 *    1  chain_id
 *    2  max_priority_fee_per_gas
 *    3  max_fee_per_gas
 *    4  gas_limit
 *    5  calls                     a list of [to, value, input]
 *    6  access_list               empty here, always
 *    7  nonce_key                 2^256 - 1: an expiring transaction
 *    8  nonce
 *    9  valid_before
 *   10  valid_after
 *   11  fee_token                 empty when a fee payer will sign
 *   12  fee_payer_signature       the single byte 0x00 when a fee payer will
 *                                 sign, empty when the sender pays the fee
 *   13  authorization_list        empty here, always
 *
 * A number is written with no leading zero bytes, and zero as empty. The
 * signed transaction is the same list with the signature as a fourteenth
 * field: 65 bytes, r, s, then 27 or 28.
 *
 * There are two forms. In the **sponsored** form the seller pays the fee: the
 * sender signs with field 12 set to 0x00, and the bytes are not a valid
 * transaction until a fee payer adds its own signature, so the wallet can
 * never be charged a fee for it. In the **self-paid** form field 11 names the
 * listed token and the wallet pays the fee from it, up to the network's
 * fixed ceiling.
 */
import { concat, fromRlp, keccak256, numberToHex, recoverAddress, toRlp } from 'viem';
import { MAX_NONCE } from './derive.ts';
import { isMemo } from './memo.ts';
import { mppNetworkWithId, type MppNetwork } from './networks.ts';

type Hex = `0x${string}`;
type Rlp = Hex | Rlp[];

/** Who pays the network fee: the seller (`sponsored`) or the wallet (`self-paid`). */
export type TempoForm = 'sponsored' | 'self-paid';

/** The checked values a payment's transaction is built from. There are no others. */
export interface TempoTransfer {
  readonly network: MppNetwork;
  readonly form: TempoForm;
  /** The recipient. */
  readonly to: Hex;
  /** The amount, in the token's smallest units. More than zero. */
  readonly value: bigint;
  /** 32 bytes. */
  readonly memo: Hex;
  /** At most `MAX_NONCE`. */
  readonly nonce: bigint;
  /** Seconds since 1970. The transaction cannot be included at or after this. */
  readonly validBefore: number;
  /** Seconds since 1970. The transaction cannot be included before this. */
  readonly validAfter: number;
}

/** The transaction is not one this file builds or reads. The message is safe to print. */
export class NotATempoTransfer extends Error {}

const TYPE = '0x76';
/** `nonce_key` of an expiring transaction: it has no place in a sequence, and the chain remembers its hash until its deadline. */
export const EXPIRING_NONCE_KEY = 2n ** 256n - 1n;
const EXPIRING_NONCE_KEY_HEX = numberToHex(EXPIRING_NONCE_KEY);
/** `transferWithMemo(address,uint256,bytes32)` and `transfer(address,uint256)` on a TIP-20 token. */
const TRANSFER_WITH_MEMO = '95777d59';
const TRANSFER = 'a9059cbb';
const MAX_UINT256 = 2n ** 256n - 1n;
/** The longest signed transaction that is read: a transfer is under 300 bytes. */
const MAX_SIGNED_BYTES = 1024;

const isAddress = (value: unknown): value is Hex => typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value);
const isSeconds = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const quantity = (value: bigint | number): Hex => (BigInt(value) === 0n ? '0x' : numberToHex(BigInt(value)));
const word = (value: bigint) => value.toString(16).padStart(64, '0');

function refuse(reason: string): never {
  throw new NotATempoTransfer(reason);
}

function assertTransfer(transfer: TempoTransfer): void {
  if (typeof transfer !== 'object' || transfer === null) refuse('a transfer is an object of checked values');
  const { network, form, to, value, memo, nonce, validBefore, validAfter } = transfer;
  if (typeof network !== 'object' || network === null || mppNetworkWithId(network.id) !== network) refuse('the network must be one from the list');
  if (form !== 'sponsored' && form !== 'self-paid') refuse('the form is "sponsored" or "self-paid"');
  if (!isAddress(to)) refuse('the recipient must be an address');
  if (typeof value !== 'bigint' || value <= 0n || value > MAX_UINT256) refuse('the amount must be a whole number of units above zero');
  if (!isMemo(memo)) refuse('the memo must be 32 bytes');
  if (typeof nonce !== 'bigint' || nonce < 0n || nonce > MAX_NONCE) refuse('the nonce must be a whole number from 0 to 2^53 - 1');
  if (!isSeconds(validBefore) || !isSeconds(validAfter)) refuse('the two times must be whole seconds');
  if (validAfter >= validBefore) refuse('the transaction must become valid before it stops being valid');
}

/** The thirteen fields the sender signs, in order. */
function fields(transfer: TempoTransfer): Rlp[] {
  assertTransfer(transfer);
  const { network, form, to, value, memo, nonce, validBefore, validAfter } = transfer;
  const token = network.token.address.toLowerCase() as Hex;
  const input = `0x${TRANSFER_WITH_MEMO}${'0'.repeat(24)}${to.slice(2).toLowerCase()}${word(value)}${memo.slice(2).toLowerCase()}` as Hex;
  const sponsored = form === 'sponsored';
  return [
    quantity(network.chainId),
    quantity(network.gas.maxPriorityFeePerGas),
    quantity(sponsored ? network.gas.maxFeePerGasSponsored : network.gas.maxFeePerGasSelfPaid),
    quantity(network.gas.limit),
    [[token, '0x', input]],
    [],
    EXPIRING_NONCE_KEY_HEX,
    quantity(nonce),
    quantity(validBefore),
    quantity(validAfter),
    sponsored ? '0x' : token,
    sponsored ? '0x00' : '0x',
    [],
  ];
}

/** The bytes whose hash the sender signs. */
export function signingBytes(transfer: TempoTransfer): Hex {
  return concat([TYPE, toRlp(fields(transfer))]);
}

/** What the sender's key signs: keccak256 of `signingBytes`. */
export function signingHash(transfer: TempoTransfer): Hex {
  return keccak256(signingBytes(transfer));
}

const isSignature = (value: unknown): value is Hex => typeof value === 'string' && /^0x[0-9a-fA-F]{128}(1b|1c)$/i.test(value);

/**
 * The signed transaction, as it is written into a credential: the same
 * fields with the sender's signature added. `signature` is 65 bytes: r, s,
 * then 27 or 28. Whether the signature is the wallet's is not checked here;
 * `readSignedTransfer` says who signed.
 */
export function signedTransaction(transfer: TempoTransfer, signature: Hex): Hex {
  if (!isSignature(signature)) refuse('a signature is 65 bytes: r, s, then 27 or 28');
  return concat([TYPE, toRlp([...fields(transfer), signature.toLowerCase() as Hex])]);
}

/** One signed transfer, as read from its bytes. */
export interface SignedTransfer {
  /** Who signed it, recovered from the signature. In lower case. */
  readonly from: Hex;
  /** The recipient. In lower case. */
  readonly to: Hex;
  readonly value: bigint;
  /** The memo of a `transferWithMemo`. Absent for a plain `transfer`. */
  readonly memo?: Hex;
  readonly nonce: bigint;
  readonly validBefore: number;
  /** Absent when the sender set none. */
  readonly validAfter?: number;
  /** `sponsored`: it waits for a fee payer's signature. `self-paid`: the sender pays the fee. */
  readonly form: TempoForm;
  /** The token the fee is paid in, when the sender named one. In lower case. */
  readonly feeToken?: Hex;
  readonly gasLimit: bigint;
  readonly maxFeePerGas: bigint;
  readonly maxPriorityFeePerGas: bigint;
  /** What the sender signed. */
  readonly signingHash: Hex;
  /**
   * keccak256 of the bytes given. For the self-paid form this is the
   * transaction's hash on the chain. For the sponsored form it is not: the
   * fee payer's signature changes the hash.
   */
  readonly hash: Hex;
}

const isBytes = (value: Rlp | undefined): value is Hex => typeof value === 'string' && /^0x([0-9a-f]{2})*$/.test(value);
const isEmptyList = (value: Rlp | undefined) => Array.isArray(value) && value.length === 0;

/** A number as the chain writes one: no leading zero byte, at most `bytes` long. */
function number(value: Rlp | undefined, name: string, bytes = 32): bigint {
  if (!isBytes(value) || value.length > 2 + bytes * 2 || value.startsWith('0x00')) refuse(`${name} is not a number`);
  return value === '0x' ? 0n : BigInt(value);
}

/**
 * Read a signed transaction that pays with one transfer of this network's
 * token, and say who signed it. Anything else is refused with
 * `NotATempoTransfer`: another type, another chain, more than one call, a
 * call to another contract or of another function, value sent with the call,
 * an access list, an authorisation list, a key authorisation, a nonce that
 * is not an expiring one, a fee payer's signature already in place, and a
 * signature that is not a plain secp256k1 one.
 *
 * It does not judge the amount, the recipient, the times, the fee token or
 * the gas values: it returns them, for the caller to judge. It reads; it
 * sends nothing.
 */
export async function readSignedTransfer(network: MppNetwork, serialized: string): Promise<SignedTransfer> {
  if (typeof serialized !== 'string' || !/^0x([0-9a-fA-F]{2})+$/.test(serialized)) refuse('a signed transaction is hex bytes');
  if (serialized.length > 2 + MAX_SIGNED_BYTES * 2) refuse(`a signed transfer is at most ${MAX_SIGNED_BYTES} bytes`);
  const bytes = serialized.toLowerCase() as Hex;
  if (!bytes.startsWith(TYPE)) refuse('not a Tempo transaction (type 0x76)');
  let list: Rlp;
  try {
    list = fromRlp(`0x${bytes.slice(4)}`, 'hex') as Rlp;
  } catch {
    refuse('the transaction cannot be decoded');
  }
  if (!Array.isArray(list)) refuse('the transaction cannot be decoded');
  // The encoding must be the only one there is for these fields, or the
  // bytes hashed below would not be the bytes that were sent.
  if (concat([TYPE, toRlp(list)]) !== bytes) refuse('the transaction is not encoded canonically');
  if (list.length === 13) refuse('the transaction is not signed');
  if (list.length === 15) refuse('the transaction hands out an access key, which a payment never does');
  if (list.length !== 14) refuse('the transaction does not have the fields of a Tempo transaction');
  const [chainId, maxPriorityFeePerGas, maxFeePerGas, gasLimit, calls, accessList, nonceKey, nonce, validBefore, validAfter, feeToken, feePayer, authorizationList, signature] = list;

  if (number(chainId, 'the chain id', 8) !== BigInt(network.chainId)) refuse(`the transaction is for another chain than ${network.name}`);
  if (!isEmptyList(accessList)) refuse('the transaction has an access list');
  if (!isEmptyList(authorizationList)) refuse('the transaction has an authorisation list');
  if (nonceKey !== EXPIRING_NONCE_KEY_HEX) refuse('the transaction is not an expiring one');
  const before = number(validBefore, 'the deadline', 6);
  if (before === 0n) refuse('the transaction has no deadline');
  const after = number(validAfter, 'the start time', 6);

  if (!Array.isArray(calls) || calls.length !== 1) refuse('the transaction must hold exactly one call');
  const call = calls[0];
  if (!Array.isArray(call) || call.length !== 3) refuse('the call cannot be decoded');
  const [callTo, callValue, input] = call;
  if (callTo !== network.token.address.toLowerCase()) refuse(`the call is not to ${network.token.label} on ${network.name}`);
  if (callValue !== '0x') refuse('the call sends value');
  if (!isBytes(input)) refuse('the call cannot be decoded');
  const selector = input.slice(2, 10);
  const withMemo = selector === TRANSFER_WITH_MEMO;
  if (!withMemo && selector !== TRANSFER) refuse('the call is not a transfer');
  if (input.length !== 10 + (withMemo ? 3 : 2) * 64) refuse('the transfer has the wrong length');
  if (input.slice(10, 34) !== '0'.repeat(24)) refuse('the recipient is not an address');
  const to = `0x${input.slice(34, 74)}` as Hex;
  const value = BigInt(`0x${input.slice(74, 138)}`);

  let form: TempoForm;
  if (feePayer === '0x') form = 'self-paid';
  else if (feePayer === '0x00') form = 'sponsored';
  else refuse('the transaction already names or carries a fee payer');
  if (!isBytes(feeToken) || (feeToken !== '0x' && feeToken.length !== 42)) refuse('the fee token is not an address');
  if (form === 'sponsored' && feeToken !== '0x') refuse('a transaction that waits for a fee payer names no fee token');

  if (!isBytes(signature) || signature.length !== 132) refuse('the signature is not a plain secp256k1 one');
  const signed = list.slice(0, 13);
  const hash = keccak256(concat([TYPE, toRlp(signed)]));
  let from: Hex;
  try {
    from = (await recoverAddress({ hash, signature })).toLowerCase() as Hex;
  } catch {
    refuse('the signature is not valid');
  }

  return {
    from,
    to,
    value,
    ...(withMemo ? { memo: `0x${input.slice(138)}` as Hex } : {}),
    nonce: number(nonce, 'the nonce', 8),
    validBefore: Number(before),
    ...(after === 0n ? {} : { validAfter: Number(after) }),
    form,
    ...(feeToken === '0x' ? {} : { feeToken }),
    gasLimit: number(gasLimit, 'the gas limit', 8),
    maxFeePerGas: number(maxFeePerGas, 'the fee ceiling', 16),
    maxPriorityFeePerGas: number(maxPriorityFeePerGas, 'the priority fee', 16),
    signingHash: hash,
    hash: keccak256(bytes),
  };
}
