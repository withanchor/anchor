/**
 * Which network a command is about, when the settings name two.
 *
 * Settings for two networks name a rule and a ledger for each
 * (packages/mcp/src/config.ts). A command works on one of them at a time, so
 * here they are taken apart into settings for one network each. With one
 * network in the settings that is the settings as they are, and a command
 * goes the way it always went.
 *
 *   --network <name>   the one that is meant. A name the settings do not hold
 *                      is refused, and nothing is looked for elsewhere
 *   without it         a command that shows things shows both. One that is
 *                      given a payment finds it in the ledger that holds it.
 *                      One that cannot tell asks for `--network`: it never
 *                      takes one of the two for the other
 *
 * What comes out of `networksOf` is for reading. A ledger that belongs to a
 * pair is not opened for writing by itself (packages/mcp/src/pair.ts), so
 * what writes to one is given the settings whole.
 */
import { existsSync } from 'node:fs';
import { Ledger, type Payment } from '@withanchor/core';
import type { ServerConfig } from '@withanchor/mcp';
import { NETWORK_WHEN_UNNAMED } from './settings.ts';

/** The network that is meant cannot be told, or is not one the settings name. The message is safe to print. */
export class WhichNetwork extends Error {
  /** What the command ends with: 2 when a person has to name another network, 1 when a ledger is in the way. */
  readonly code: 1 | 2;
  constructor(message: string, code: 1 | 2 = 2) {
    super(message);
    this.code = code;
  }
}

/** Text from a file or a command line, as it may be shown at a terminal. */
const plain = (text: string, longest: number): string => text.slice(0, longest).replace(/[^\x20-\x7e]/g, '?') + (text.length > longest ? '...' : '');

/** The settings of each network they name, in their order, each as settings for that network alone. What is for both is in each. */
export function networksOf(config: ServerConfig): [ServerConfig, ...ServerConfig[]] {
  const { second, ...first } = config;
  if (second === undefined) return [config];
  // The level a wallet is refilled at is an amount of one network's token, and says nothing of the other's.
  const { refillBelow: _ofTheFirst, ...shared } = first;
  return [first, { ...shared, ...second }];
}

/** The networks a command is to work on: the one named with `--network`, or each that the settings name. */
export function networksMeant(config: ServerConfig, named: string | undefined): [ServerConfig, ...ServerConfig[]] {
  const each = networksOf(config);
  if (named === undefined) return each;
  const meant = each.find(({ network }) => network.name === named);
  if (meant !== undefined) return [meant];
  throw notOne(each.map(({ network }) => network.name), named);
}

const notOne = (names: string[], named: string) => new WhichNetwork(`these settings name ${names.length === 1 ? `${names[0]} only` : names.map((name) => plain(name, 40)).join(' and ')}, and not ${plain(named, 40)}`);

/** Which of the networks a settings file names this is, for a command that reads names and paths only. Refused as `networksMeant` refuses. */
export function networksIn(file: Record<string, string | undefined>, named: string): 'first' | 'second' {
  const first = file.ANCHOR_NETWORK || NETWORK_WHEN_UNNAMED;
  if (named === first) return 'first';
  const second = file.ANCHOR_SECOND_NETWORK || undefined;
  if (named === second) return 'second';
  throw notOne(second === undefined ? [first] : [first, second], named);
}

/**
 * The one of two networks whose ledger holds this payment, or undefined when
 * neither does. Reads both ledgers and opens neither. A ledger that cannot
 * be read may hold it, and an id may be in both: then nobody can say which
 * is meant, and the person is asked.
 */
export function networkHolding(each: readonly ServerConfig[], asked: string, holds: (payments: Payment[]) => boolean, at: (path: string) => string): ServerConfig | undefined {
  const found = each.filter(({ network, ledgerPath }) => {
    const path = at(ledgerPath);
    if (!existsSync(path)) return false;
    let payments: Payment[];
    try {
      payments = Ledger.read(path, network);
    } catch (error) {
      const others = each.filter((one) => one.network !== network).map((one) => `--network ${one.network.name}`);
      throw new WhichNetwork(
        `the ledger ${path} (${network.name}) cannot be read (${plain((error as Error).message, 200)}), so whether it holds payment ${plain(asked, 80)} is not known. ` +
          `Check it with: npx @withanchor/cli ledger check ${path}. To look in the other ledger only, add ${others.join(' or ')}`,
        1,
      );
    }
    return holds(payments);
  });
  if (found.length > 1) throw new WhichNetwork(`payment ${plain(asked, 80)} is in both ledgers. Say which network you mean, with ${found.map(({ network }) => `--network ${network.name}`).join(' or ')}`);
  return found[0];
}
