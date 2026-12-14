/**
 * Which network a payment is made on, as far as the core needs to know.
 *
 * The core never looks inside the identifier. An adapter package decides what
 * its networks are called and what else is true of them (a chain, a token, an
 * endpoint); the core is told two things only: which one, and whether the
 * money on it is real.
 *
 * A ledger is bound to one network for life (see `Ledger`), so a record of
 * payments made on one network can never be continued, recovered or budgeted
 * on another.
 */
export interface Network {
  /** Unique per network, and stable for ever: it is written into every ledger bound to it. */
  readonly id: string;
  /** True when the money on this network is real. Never true for a test network. */
  readonly realFunds: boolean;
}

/** The ledger file belongs to a different network, or to none that was recorded. */
export class LedgerNetworkMismatch extends Error {}

/**
 * The file is the other kind of ledger: a buyer ledger was opened on a
 * seller's sales file, or a sales ledger on a buyer's file. Nothing was
 * opened and nothing was written. It is a kind of `LedgerNetworkMismatch`,
 * so code that already refuses a ledger of another network refuses this too.
 */
export class LedgerKindMismatch extends LedgerNetworkMismatch {}

const NETWORK_ID = /^[\x21-\x7E]{1,100}$/;

/** Throws unless `network` is something a ledger can be bound to. */
export function assertNetwork(network: Network): void {
  if (typeof network !== 'object' || network === null) throw new Error('network must be an object with an id and a realFunds flag');
  if (typeof network.id !== 'string' || !NETWORK_ID.test(network.id)) {
    throw new Error('network id must be 1 to 100 printable characters with no spaces');
  }
  if (typeof network.realFunds !== 'boolean') throw new Error('network realFunds must be true or false');
}
