/**
 * A buyer for the seller's MPP tests: it signs Tempo transactions, honest
 * ones through the builder in `@withanchor/mpp` and dishonest ones field
 * by field.
 *
 * No key here ever held funds: each is made for the test and dropped.
 */
import { attributionMemo, EXPIRING_NONCE_KEY, mppNetworkNamed, signedTransaction, signingHash, type MppNetwork, type TempoTransfer } from '@withanchor/mpp';
import { concat, keccak256, numberToHex, toRlp } from 'viem';
import { generatePrivateKey, privateKeyToAccount, sign } from 'viem/accounts';
import { credentialHeader, parseChallenges } from '../src/mpp-wire.ts';

type Hex = `0x${string}`;
type Rlp = Hex | Rlp[];

export const TEMPO: MppNetwork = mppNetworkNamed('tempo-moderato');
export const OUSD = TEMPO.token.address;

const quantity = (value: bigint | number): Hex => (BigInt(value) === 0n ? '0x' : numberToHex(BigInt(value)));
const word = (value: bigint) => value.toString(16).padStart(64, '0');
export const transferInput = (to: string, value: bigint): Hex => `0xa9059cbb${'0'.repeat(24)}${to.slice(2).toLowerCase()}${word(value)}`;
export const transferWithMemoInput = (to: string, value: bigint, memo: string): Hex => `0x95777d59${'0'.repeat(24)}${to.slice(2).toLowerCase()}${word(value)}${memo.slice(2).toLowerCase()}`;

/** The thirteen fields the sender signs, each one open to a test. */
export interface ByHand {
  chainId: number;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  gas: bigint;
  /** Each call is [to, value, input]. */
  calls: Array<[Hex, Hex, Hex]>;
  accessList: Rlp[];
  nonceKey: bigint;
  nonce: bigint;
  validBefore: number;
  validAfter: number;
  feeToken: Hex;
  feePayer: Rlp;
  authorizationList: Rlp[];
  /** A fifteenth field, as a transaction that hands out an access key has. */
  keyAuthorization?: Rlp;
}

const fieldsOf = (by: ByHand): Rlp[] => [
  quantity(by.chainId),
  quantity(by.maxPriorityFeePerGas),
  quantity(by.maxFeePerGas),
  quantity(by.gas),
  by.calls.map((call) => [...call]),
  by.accessList,
  quantity(by.nonceKey),
  quantity(by.nonce),
  quantity(by.validBefore),
  quantity(by.validAfter),
  by.feeToken,
  by.feePayer,
  by.authorizationList,
];

/** The secp256k1 group order: a signature's `s` is canonical when it is at most half of it. */
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/** A challenge as a buyer reads it from a 402: its parameters. */
export type Offered = Record<string, string>;

/** The Payment challenge in a 402 answer's `WWW-Authenticate`. Throws when there is none. */
export function offeredIn(response: Response): Offered {
  const header = response.headers.get('www-authenticate');
  const found = header ? parseChallenges(header) : [];
  if (found.length !== 1) throw new Error(`expected one Payment challenge, found ${found.length}`);
  return found[0]!;
}

/** The charge a challenge asks for: its `request`, decoded. */
export function chargeIn(offered: Offered): { amount: string; currency: string; recipient: string; methodDetails: { chainId: number; supportedModes: string[] } } {
  return JSON.parse(Buffer.from(offered.request!, 'base64url').toString('utf8'));
}

export interface PayOptions {
  /** The time the buyer signs at, in seconds. Default: this machine's clock. */
  now?: number;
  /** How long the transaction is good for. Default 60 seconds, as Anchor's buyer signs. */
  validity?: number;
  nonce?: bigint;
  /** Change the honest transfer before it is built: the recipient, the amount or the memo. */
  transfer?: Partial<Pick<TempoTransfer, 'to' | 'value' | 'memo' | 'validBefore' | 'validAfter' | 'form'>>;
  /** Build the transaction field by field in place of the honest one. Given the honest fields to change. */
  byHand?: (honest: ByHand) => ByHand;
  /** Sign with the signature's other form: the same signer, `s` above half the order. */
  highS?: boolean;
  /** What the credential says of its payer. Default: the buyer, as a did:pkh. `null` leaves it out. */
  source?: string | null;
  /** Change the echoed challenge before it is sent. */
  echo?: (challenge: Offered) => Record<string, unknown>;
  /** The payload in place of the signed transaction. */
  payload?: Record<string, unknown>;
}

let nonces = 1n;

/** A buyer with a key of its own, made for the test. */
export class TempoBuyer {
  readonly #key = generatePrivateKey();
  readonly address: Hex = privateKeyToAccount(this.#key).address.toLowerCase() as Hex;

  /** The signed transaction for a challenge, as hex, and the `Authorization` value that carries it. */
  async pay(offered: Offered, options: PayOptions = {}): Promise<{ authorization: string; raw: Hex; hash: Hex; signedHash: Hex }> {
    const charge = chargeIn(offered);
    const now = options.now ?? Math.floor(Date.now() / 1000);
    const honest: TempoTransfer = {
      network: TEMPO,
      form: 'self-paid',
      to: charge.recipient as Hex,
      value: BigInt(charge.amount),
      memo: attributionMemo(offered.realm!, offered.id!),
      nonce: options.nonce ?? nonces++,
      validBefore: now + (options.validity ?? 60),
      validAfter: now - 600,
      ...options.transfer,
    };
    let raw: Hex;
    let signedHash: Hex;
    if (options.byHand || options.highS) {
      const base: ByHand = {
        chainId: TEMPO.chainId,
        maxPriorityFeePerGas: TEMPO.gas.maxPriorityFeePerGas,
        maxFeePerGas: TEMPO.gas.maxFeePerGasSelfPaid,
        gas: TEMPO.gas.limit,
        calls: [[OUSD, '0x', transferWithMemoInput(honest.to, honest.value, honest.memo)]],
        accessList: [],
        nonceKey: EXPIRING_NONCE_KEY,
        nonce: honest.nonce,
        validBefore: honest.validBefore,
        validAfter: honest.validAfter,
        feeToken: OUSD,
        feePayer: '0x',
        authorizationList: [],
      };
      const by = options.byHand ? options.byHand(base) : base;
      const fields = fieldsOf(by);
      signedHash = keccak256(concat(['0x76', toRlp(fields)]));
      let signature = await sign({ hash: signedHash, privateKey: this.#key, to: 'hex' });
      if (options.highS) {
        // The same point, mirrored: s becomes N - s and the recovery bit flips. It recovers the same address.
        const r = signature.slice(2, 66);
        const s = N - BigInt(`0x${signature.slice(66, 130)}`);
        const v = signature.slice(130) === '1b' ? '1c' : '1b';
        signature = `0x${r}${word(s)}${v}`;
      }
      raw = concat(['0x76', toRlp([...fields, signature, ...(by.keyAuthorization === undefined ? [] : [by.keyAuthorization])])]);
    } else {
      signedHash = signingHash(honest);
      raw = signedTransaction(honest, await sign({ hash: signedHash, privateKey: this.#key, to: 'hex' }));
    }
    const source = options.source === null ? undefined : (options.source ?? `did:pkh:eip155:${TEMPO.chainId}:${this.address}`);
    const authorization = credentialHeader({
      challenge: options.echo ? options.echo(offered) : offered,
      payload: options.payload ?? { type: 'transaction', signature: raw },
      ...(source === undefined ? {} : { source }),
    });
    return { authorization, raw, hash: keccak256(raw), signedHash };
  }
}
