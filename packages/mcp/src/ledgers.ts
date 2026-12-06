/**
 * The ledgers of the networks with real funds.
 *
 * Each such network has one ledger, named after it and kept in one folder.
 * The name is not a setting. The hard caps count what a ledger holds, and
 * their total is one total across all of these: a server on one network
 * reads the others' ledgers before every payment, so that choosing another
 * network cannot start the total again from zero.
 *
 * Two servers on two of these networks could each read the other's ledger
 * before either had recorded its payment. So the reading, the checks and the
 * record of the payment as authorised are one step, and a lock file in the
 * same folder lets one server at a time take it. See `sharedTotal`.
 */
import { closeSync, openSync, unlinkSync, writeSync } from 'node:fs';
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

/** The file that says a server is counting the total. Kept beside the ledgers, fixed, and git-ignored by name. */
export const TOTAL_LOCK = 'real-funds.lock';

/** How long a server waits for another to finish counting before it gives up on a payment. The step itself takes milliseconds. */
const LOCK_WAIT_MS = 2000;

const pause = new Int32Array(new SharedArrayBuffer(4));

/**
 * Run `section` while holding the lock file in `home`, and let go of it
 * afterwards whatever the section did. The file is made with a call that
 * fails if it is already there, which is what makes one holder at a time.
 *
 * If the lock cannot be had within `waitMs` this throws without running the
 * section. It never takes a lock away from whoever holds it: a server that
 * was killed inside the step leaves the file behind, and every payment on
 * every network with real funds is then refused until a person removes it.
 * Waiting blocks this process, which is the point: nothing else may happen
 * between the count and the record.
 */
function holdingLock<T>(home: string, waitMs: number, section: () => T): T {
  const path = join(home, TOTAL_LOCK);
  const deadline = Date.now() + waitMs;
  let fd: number | undefined;
  let last: unknown;
  for (;;) {
    try {
      fd = openSync(path, 'wx');
      break;
    } catch (error) {
      last = error;
    }
    if (Date.now() >= deadline) break;
    Atomics.wait(pause, 0, 0, 5);
  }
  if (fd === undefined) {
    const code = (last as NodeJS.ErrnoException | undefined)?.code;
    throw new Error(
      code === 'EEXIST'
        ? `another payment server is counting the total, or one stopped while it was (${TOTAL_LOCK}). If none is running, remove that file from the folder that holds the ledgers`
        : `the lock for counting the total could not be taken (${TOTAL_LOCK}): ${code ?? 'unknown error'}`,
    );
  }
  try {
    try {
      writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
    } catch {
      // Who holds it is for a person reading the file. Holding it does not depend on that.
    }
    return section();
  } finally {
    // Never an error from here: the section has run, and what it decided stands.
    // A lock that could not be removed stays, and stops the next payment.
    try {
      closeSync(fd);
    } catch {
      /* stays held */
    }
    for (let tries = 0; tries < 50; tries++) {
      try {
        unlinkSync(path);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
        Atomics.wait(pause, 0, 0, 5);
      }
    }
  }
}

/**
 * What an engine on a network with real funds needs to keep the one total
 * with the other networks: `countedElsewhere`, as above, and `exclusive`,
 * which runs the engine's count-check-and-authorise step while no other
 * server in the same folder runs its own. Pass both to the engine together.
 *
 * On a network without real funds there is no such total, and this is empty.
 */
export function sharedTotal(
  network: X402Network,
  home: string,
  options: { waitMs?: number } = {},
): { countedElsewhere?: () => Payment[]; exclusive?: <T>(section: () => T) => T } {
  if (!network.realFunds) return {};
  const waitMs = options.waitMs ?? LOCK_WAIT_MS;
  return {
    countedElsewhere: countedOnOtherNetworks(network, home),
    exclusive: (section) => holdingLock(home, waitMs, section),
  };
}
