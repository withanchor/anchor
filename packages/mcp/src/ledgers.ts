/**
 * The ledgers of the networks with real funds.
 *
 * Each such network has one ledger, named after it and kept in one folder.
 * The name is not a setting. The hard caps count what a ledger holds, and
 * their total is one total across all of these: a server on one network
 * reads the others' ledgers before every payment, so that choosing another
 * network cannot start the total again from zero.
 */
import { join } from 'node:path';
import { Ledger, type Payment } from '@withanchor/core';
import { NETWORKS, type X402Network } from '@withanchor/x402';

/** The file name of a network's ledger where funds are real. Fixed, and git-ignored by name. */
export function ledgerNameFor(network: X402Network): string {
  return `${network.name}.ledger.jsonl`;
}

/**
 * The name the one mainnet ledger had before each network had its own. No
 * server writes it any more, and a test network still may not take it.
 */
export const OLD_MAINNET_LEDGER = 'mainnet.ledger.jsonl';

/** Every network with real funds and where its ledger is kept, whether or not the file exists yet. */
export function realFundsLedgers(home: string): Array<{ network: X402Network; path: string }> {
  return Object.values(NETWORKS)
    .filter((network) => network.realFunds)
    .map((network) => ({ network, path: join(home, ledgerNameFor(network)) }));
}

/**
 * What the other networks with real funds have in their ledgers, for the
 * engine to count against the hard cap total. The files are read from disk
 * each time this is asked, and only read: none is created, bound or written.
 * A ledger that is not there holds nothing. One that cannot be read, or that
 * belongs to a network other than the one it is named for, throws, and the
 * engine then refuses the payment.
 *
 * On a network without real funds there is no such total, and this is empty.
 */
export function countedOnOtherNetworks(network: X402Network, home: string): () => Payment[] {
  if (!network.realFunds) return () => [];
  const others = realFundsLedgers(home).filter((other) => other.network.id !== network.id);
  return () => others.flatMap((other) => Ledger.read(other.path, other.network));
}
