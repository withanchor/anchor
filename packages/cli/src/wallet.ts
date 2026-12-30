/**
 * `withanchor wallet`: does the wallet need a refill, and where is one sent.
 *
 *   withanchor wallet
 *   withanchor wallet --wait
 *
 * Its first lines are the answer a person came for, one for each network
 * their settings name (one settings file may name two, networks.ts): yes or
 * no, with what the wallet holds. Below that is
 * what they need to act on a yes: the wallet's address in full, the network,
 * the token and its contract, the balance there, and where test money comes
 * from or, where funds are real, that only this token on this network
 * reaches the balance.
 *
 * A refill is due when the wallet holds less than a level. The level is
 * `ANCHOR_REFILL_BELOW` in the settings, an amount in whole tokens. Without
 * it, it is five payments at the most the signed rule allows for one. The
 * payment server sends its low-balance alert at the same level.
 *
 * The address is the signer's own answer and nothing else. A ledger names
 * the wallet that last paid, and `status` shows that when no signer answers,
 * but a ledger is a file that anything on this machine can write, and this
 * command shows an address for a person to send money to. So with no signer
 * it shows none.
 *
 * It holds no key and asks for no passphrase. It reads the settings, the
 * signed rule, the signer's description of itself and a balance from the
 * chain. The ledger is not opened at all. It sends, signs and moves nothing,
 * with one exception that a person asks for by name: `--faucet`, on Tempo's
 * test network only, asks Tempo's own faucet to send test money to this
 * wallet. That is one request to the network's public endpoint, the one
 * Tempo's documentation gives; it is never made where funds are real, and it
 * never goes to an address a settings file names.
 *
 * What cannot be read is said as not read. A balance that could not be read
 * is never shown as nothing.
 *
 *   exit 0   every network was answered yes or no; with --wait, money arrived
 *   exit 1   something could not be known, or the wait ended with nothing
 *   exit 2   the command or the settings could not be used
 */
import { isAbsolute, resolve } from 'node:path';
import { decimalFromUnits, readPublicKey, readSignedPolicy, verifyPolicy } from '@withanchor/core';
import { ConfigError, loadConfig, protocolOf, REFILL_SETTING, refillLevel, SECOND_REFILL_SETTING, type ServerConfig } from '@withanchor/mcp';
import { tempoChainReaderFor, type MppNetwork, type TempoChainReader } from '@withanchor/mpp';
import { signerControl, stateDir, type SignerInfo } from '@withanchor/signer';
import { chainReaderFor, type ChainReader, type X402Network } from '@withanchor/x402';
import { FAUCET_URL } from './init.ts';
import { networksMeant, WhichNetwork } from './networks.ts';
import { realFolder, walletIn } from './pause.ts';
import type { Io } from './policy.ts';
import { findSettings, SettingsNotFound, SettingsRefused, type FoundSettings } from './settings.ts';

/** The page of Tempo's documentation that describes its test faucet, and the one call this command makes of it. */
export const TEMPO_FAUCET_PAGE = 'https://tempo.com/docs/quickstart/faucet';
/** The call Tempo's test network takes for test money: one address, nothing else. */
const TEMPO_FAUCET_METHOD = 'tempo_fundAddress';

/** How long `--wait` stays, in minutes, when no number is given; and after `--faucet`. */
const WAIT_MINUTES = 15;
const WAIT_MINUTES_AFTER_FAUCET = 2;
/** How often the balance is looked at during a wait. */
const LOOK_EVERY_MS = 5000;

export interface WalletIo extends Io {
  env: Record<string, string | undefined>;
  cwd: string;
  /**
   * For tests: how the chain is read, how long a read may take, and how
   * Tempo's faucet is reached. Left out, the network. The same field `fetch` reads.
   */
  reach?: { chain?: ChainReader; tempoChain?: TempoChainReader; fetch?: typeof fetch; readTimeoutMs?: number };
  /** For tests: how a wait passes the time. Left out, a timer. */
  pause?: (ms: number) => Promise<void>;
}

const USAGE = `usage: withanchor wallet [--wait [<minutes>]] [--faucet] [--json] [--env <settings file> | --profile <name>]... [--network <name>]

Says whether the wallet needs a refill, yes or no, on each network your
settings name. Then the wallet's address in full, the network, the token and
its contract, and what the wallet holds there. Reads only: it holds no key,
asks for no passphrase, and pays, signs and sends nothing.

  --wait    stay until money arrives, then say how much and end. Gives up after ${WAIT_MINUTES} minutes, or the number given
            Where your settings name two networks, it ends when either wallet has money
  --faucet  on Tempo's test network only: ask Tempo's faucet for test money for this wallet, then wait ${WAIT_MINUTES_AFTER_FAUCET} minutes for it
  --json    one line of JSON for a program
  --env     the settings file the payment server reads, by path. Or --profile <name>: a profile in your own state folder.
            Either may be given more than once, one for each network.
            With neither: ./.env if it is the payment server's settings, then your default profile, "test"
  --network where your settings name two networks, show this one only, and wait for this one only

A refill is due when the wallet holds less than ${REFILL_SETTING} in your settings, an amount such as 0.05.
Without that setting: five payments at the most your rule allows for one.`;

class Usage extends Error {}

/** Text from a file or from another program, as it may be shown at a terminal. */
const plain = (text: string, longest = 200): string => text.slice(0, longest).replace(/[^\x20-\x7e]/g, '?') + (text.length > longest ? '...' : '');

/** The promise's answer, or undefined once `ms` have passed or it failed. */
async function soon<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout;
  const late = new Promise<undefined>((done) => {
    timer = setTimeout(() => done(undefined), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer!);
  }
}

const minutesSaid = (minutes: number) => `${minutes} minute${minutes === 1 ? '' : 's'}`;

/** The level a wallet is held against, or why there is none. */
type Level = { units: bigint; from: 'settings' } | { units: bigint; from: 'rule'; perPayment: string } | { none: string };

/** One network a settings file names, and what is known of the wallet there. */
interface Place {
  found: FoundSettings;
  /** The settings for this network alone. */
  config: ServerConfig;
  /** The setting that says at what level the wallet is refilled here. */
  refillSetting: string;
  /** Whether these settings name another network too. */
  two: boolean;
  /** The wallet, when a signer that pays on this network said which it is. */
  wallet?: `0x${string}`;
  /** Why the wallet is not known, as the rest of a sentence. */
  noWallet?: string;
  level: Level;
  /** What the wallet held at the last look that could be read. */
  held?: bigint;
}

/**
 * How a wallet's balance is read on the network these settings name: each
 * network as its own package reads it, with one reader however often it is
 * asked. What could not be read is undefined, and never nothing.
 */
export function balanceReader(config: Pick<ServerConfig, 'network' | 'rpcUrl'>, reach?: WalletIo['reach']): (wallet: `0x${string}`) => Promise<bigint | undefined> {
  const { network, rpcUrl } = config;
  let chain: Pick<ChainReader, 'balanceOf'> | undefined;
  return async (wallet) => {
    try {
      chain ??= protocolOf(network) === 'mpp' ? (reach?.tempoChain ?? tempoChainReaderFor(network as MppNetwork, rpcUrl)) : (reach?.chain ?? chainReaderFor(network as X402Network, rpcUrl));
      if (!chain.balanceOf) return undefined;
      const held = await soon(chain.balanceOf(network.token.address, wallet), reach?.readTimeoutMs ?? 5000);
      return typeof held === 'bigint' ? held : undefined;
    } catch {
      return undefined;
    }
  };
}

/**
 * Ask Tempo's faucet for test money for one wallet: one request to the
 * network's own public endpoint, from the fixed list, never to an address a
 * settings file names. Undefined once it was asked, or why it was not.
 */
export async function askTempoFaucet(network: MppNetwork, wallet: string, reach?: WalletIo['reach']): Promise<string | undefined> {
  if (network.realFunds || network.support !== 'test') return 'there is no faucet there';
  try {
    const response = await (reach?.fetch ?? fetch)(network.rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: TEMPO_FAUCET_METHOD, params: [wallet] }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = response.ok ? ((await response.json()) as { result?: unknown; error?: unknown } | null) : null;
    if (body === null || typeof body !== 'object' || body.error !== undefined || body.result === undefined || body.result === null) return 'it did not take the request';
    return undefined;
  } catch {
    return 'it did not answer';
  }
}

/** Run `withanchor wallet ...`. Returns the exit code. */
export async function runWallet(args: string[], io: WalletIo): Promise<number> {
  const named: { env?: string; profile?: string }[] = [];
  let waitAsked = false;
  let minutes: number | undefined;
  let faucet = false;
  let json = false;
  let network: string | undefined;
  const places: Place[] = [];
  try {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (!arg.startsWith('--')) throw new Usage('unexpected argument');
      const equals = arg.indexOf('=');
      const name = equals < 0 ? arg : arg.slice(0, equals);
      if (name === '--json' || name === '--faucet') {
        if (equals >= 0) throw new Usage(`${name} takes no value`);
        if (name === '--json') json = true;
        else faucet = true;
      } else if (name === '--wait') {
        // The number is optional: "--wait" alone, "--wait 5" and "--wait=5".
        let value = equals < 0 ? undefined : arg.slice(equals + 1);
        if (value === undefined && /^\d+$/.test(args[i + 1] ?? '')) value = args[++i];
        if (value !== undefined) {
          if (!/^\d{1,4}$/.test(value) || Number(value) < 1 || Number(value) > 1440) throw new Usage('--wait takes a number of minutes from 1 to 1440');
          minutes = Number(value);
        }
        waitAsked = true;
      } else if (name === '--env' || name === '--profile' || name === '--network') {
        const value = equals < 0 ? args[++i] : arg.slice(equals + 1);
        if (value === undefined || value === '') throw new Usage(`${name} needs a value`);
        if (name === '--network') network = value;
        else named.push(name === '--env' ? { env: value } : { profile: value });
      } else {
        throw new Usage(`unknown option ${name.slice(0, 30)}`);
      }
    }
    // Each is found as every command finds its settings. One settings file names one network, or two.
    for (const one of named.length === 0 ? [{}] : named) {
      const found = findSettings(one, io);
      const settings = loadConfig(found.settings);
      for (const config of networksMeant(settings, network)) {
        places.push({ found, config, refillSetting: config.network === settings.network ? REFILL_SETTING : SECOND_REFILL_SETTING, two: settings.second !== undefined, level: { none: '' } });
      }
    }
  } catch (error) {
    if (error instanceof Usage || error instanceof SettingsNotFound) {
      io.err(`wallet: ${error.message}`);
      io.err(USAGE);
      return 2;
    }
    if (error instanceof ConfigError || error instanceof SettingsRefused || error instanceof WhichNetwork) {
      io.err(`wallet: ${error.message}`);
      return 2;
    }
    throw error;
  }

  const now = io.now ?? (() => new Date());
  const here = (path: string) => (isAbsolute(path) ? path : resolve(io.cwd, path));
  const amount = (place: Place, units: bigint | string) => `${decimalFromUnits(units.toString(), place.config.network.token.decimals)} ${place.config.network.token.label}`;
  const whole = (place: Place, units: bigint) => decimalFromUnits(units.toString(), place.config.network.token.decimals);
  const tempo = (place: Place) => protocolOf(place.config.network) === 'mpp';

  /** What the wallet holds on this place's network, asked of the chain now. Undefined when it could not be read. */
  const readers = new Map(places.map((place) => [place, balanceReader(place.config, io.reach)]));
  const look = (place: Place): Promise<bigint | undefined> => readers.get(place)!(place.wallet!);

  // ---- For each network: the wallet, the level, and what the wallet holds.
  const signers = new Map<string, Promise<SignerInfo | undefined>>();
  const wallets = new Map<string, boolean>();
  /** Addresses that only a signer stated: no keystore of the person's own was there to check them against. */
  const unchecked = new Set<string>();
  for (const place of places) {
    const { config } = place;
    const { network } = config;

    // The signer: asked what it is, and nothing else. One signer is asked once, however many networks name it.
    if (!signers.has(config.signerUrl)) {
      signers.set(
        config.signerUrl,
        signerControl({ url: config.signerUrl, timeoutMs: 3000 })
          .info()
          .catch(() => undefined),
      );
    }
    const info = await signers.get(config.signerUrl)!;
    if (!info) {
      place.noWallet = `no signer answers at ${config.signerUrl}, so the wallet is not known. A person starts it at a terminal: npx @withanchor/cli signer`;
    } else if (!/^0x[0-9a-fA-F]{40}$/.test(info.address)) {
      place.noWallet = `the signer at ${config.signerUrl} did not say which wallet it holds`;
    } else if (info.realFunds !== network.realFunds) {
      // A signer that pays nothing on this network: its address is not offered as a place to send this network's money.
      place.noWallet = network.realFunds
        ? `the signer at ${config.signerUrl} holds a test wallet, and on ${network.name} funds are real. It pays nothing here, so its address is not shown as a place to send money`
        : `the signer at ${config.signerUrl} holds a wallet for real funds, and ${network.name} is a test network. It pays nothing here, so its address is not shown as a place to send test money`;
    } else if (!info.networks.includes(network.id)) {
      place.noWallet = `the signer at ${config.signerUrl} does not sign on ${network.name}. It pays nothing here, so its address is not shown as a place to send money`;
    } else {
      // A keystore says in the clear which wallet it holds. One of the person's own, of this kind, is what a signer's word is checked against:
      // anything on this computer can listen at a port and answer as a signer, and this address is where money is sent.
      const own = [stateDir(io.env), realFolder(io)].map((dir) => ({ dir, wallet: walletIn(dir) })).filter(({ wallet }) => wallet?.address !== undefined && wallet.realFunds === info.realFunds);
      const mine = own.some(({ wallet }) => wallet!.address!.toLowerCase() === info.address.toLowerCase());
      if (network.realFunds && own.length > 0 && !mine) {
        place.noWallet = `the signer at ${config.signerUrl} says it holds another wallet than your keystore for real funds, in ${own[0]!.dir}. Its address is not shown as a place to send money. If that signer is not yours, end it: npx @withanchor/cli signer stop --port ${new URL(config.signerUrl).port || 80}`;
      } else {
        place.wallet = info.address;
        wallets.set(info.address, info.realFunds);
        if (!mine) unchecked.add(info.address);
      }
    }

    // The level: the one the settings set, or five payments at the most the rule allows for one.
    if (config.refillBelow !== undefined) {
      place.level = { units: BigInt(config.refillBelow), from: 'settings' };
    } else {
      try {
        // The rule as the payment server would load it: signed with the key this project names, and for this network's token.
        const signed = readSignedPolicy(here(config.policyFile));
        const usable = verifyPolicy(signed, readPublicKey(here(config.publicKeyFile)), now(), 0);
        // A rule that has expired still says what one payment was allowed to be.
        if (!usable.allowed && !usable.reason.includes('expired') && !usable.reason.includes('not valid yet')) throw new Error('the rule cannot be used');
        if (signed.policy.asset !== network.token.label) {
          place.level = { none: `the signed rule is for ${plain(signed.policy.asset, 20)}, not ${network.token.label}, and your settings set none. Set one: ${place.refillSetting} in ${place.found.path}` };
        } else {
          place.level = { units: refillLevel(signed.policy)!, from: 'rule', perPayment: signed.policy.maxPerPayment };
        }
      } catch {
        place.level = { none: `no signed rule could be read, and your settings set none. Sign a rule: npx @withanchor/cli policy create${place.two ? ` --network ${place.config.network.name}` : ''}` };
      }
    }

    if (place.wallet !== undefined) place.held = await look(place);
  }

  /** The answer for one network: yes, no, or not known, and the sentence that says it. */
  const answer = (place: Place, read: boolean): { needs: boolean | null; said: string } => {
    const { level } = place;
    if (place.wallet === undefined) return { needs: null, said: place.noWallet! };
    if (!read || place.held === undefined) return { needs: null, said: 'what the wallet holds could not be read from the chain just now. It was not read as empty. Run this again in a moment' };
    const holds = `the wallet holds ${amount(place, place.held)}`;
    if ('none' in level) return { needs: null, said: `${holds}, and there is no level to hold that against: ${level.none}` };
    if (level.units === 0n) return { needs: false, said: `${holds}, and your settings ask for no refill (${place.refillSetting} is 0)` };
    if (place.held < level.units) return { needs: true, said: `${holds}, less than the ${amount(place, level.units)} it is to be refilled at` };
    return { needs: false, said: `${holds}, and a refill is due below ${amount(place, level.units)}` };
  };
  const answerLine = (place: Place, read = true) => {
    const { needs, said } = answer(place, read);
    return `refill     ${needs === null ? 'NOT KNOWN' : needs ? 'YES' : 'NO'} on ${place.config.network.name}: ${said}`;
  };
  /** Where test money for this network comes from, when it is a test network. */
  const faucetOf = (place: Place): string | undefined => (place.config.network.realFunds ? undefined : tempo(place) ? TEMPO_FAUCET_PAGE : place.config.network.name === 'base-sepolia' ? FAUCET_URL : undefined);
  /** The same, for a program. What is not known is left out or null, never a zero. */
  const forProgram = (place: Place, read = true) => {
    const { network } = place.config;
    const { level } = place;
    const { needs, said } = answer(place, read);
    const held = read ? place.held : undefined;
    const faucetAt = faucetOf(place);
    return {
      settings: place.found.path,
      ...(place.found.profile === undefined ? {} : { profile: place.found.profile }),
      network: network.name,
      network_id: network.id,
      real_funds: network.realFunds,
      asset: network.token.label,
      token: network.token.address,
      ...(place.wallet === undefined ? {} : { address: place.wallet }),
      // Where funds are real: whether the address is the one in the person's own keystore, or only what the signer says.
      ...(place.wallet === undefined || !network.realFunds ? {} : { address_checked: !unchecked.has(place.wallet) }),
      ...(held === undefined ? {} : { holds: whole(place, held), holds_units: held.toString() }),
      ...('none' in level ? {} : { refill_below: whole(place, level.units), refill_below_units: level.units.toString(), refill_level_from: level.from }),
      needs_refill: needs,
      ...(needs === null ? { problem: said } : {}),
      ...(faucetAt === undefined ? {} : { faucet: faucetAt }),
    };
  };

  // Whether each balance shown is one that was read. A look that fails during a wait leaves the last one read in place.
  const readNow = new Map<Place, boolean>(places.map((place) => [place, place.held !== undefined]));
  let code = places.every((place) => answer(place, readNow.get(place)!).needs !== null) ? 0 : 1;

  if (!json) {
    // ---- First, the answer.
    for (const place of places) io.out(answerLine(place, readNow.get(place)));

    // ---- The address, in full. One signer is one wallet, whatever the network.
    io.out('');
    if (wallets.size === 0) io.out('address    not shown: only a signer that pays on the network says which wallet it is. The first line says what is missing');
    for (const [address, realFunds] of wallets) {
      const on = wallets.size === 1 ? '' : `, on ${places.filter((place) => place.wallet === address).map((place) => place.config.network.name).join(', ')}`;
      io.out(`address    ${address}  (${realFunds ? 'a wallet for REAL FUNDS' : 'a test wallet'})${on}`);
      if (realFunds && unchecked.has(address)) io.out('           This is what the signer says, not checked against a keystore: none for real funds is in your own state folder. Before you send money, compare it with the address your setup showed.');
    }
    if ([...wallets.values()].some((realFunds) => !realFunds)) {
      io.out('           It is the same address on Base and on Tempo. The money is not: what is sent on one network is held on that network, and cannot pay a seller on another.');
    }

    // ---- Each network: its name, the token and its contract, and the balance there.
    for (const place of places) {
      const { network } = place.config;
      const { token } = network;
      const { level } = place;
      const line = (name: string, text: string) => io.out(`  ${name.padEnd(11)}${text}`);
      io.out('');
      io.out(network.realFunds ? `${network.name}, where FUNDS ARE REAL` : `${network.name}, a test network: nothing held here is real money`);
      line('settings', `${place.found.path}${place.found.profile === undefined ? '' : ` (the profile "${place.found.profile}")`}`);
      line('token', `${token.label}, the contract ${token.address}`);
      if (place.wallet !== undefined) line('holds', place.held === undefined ? 'not read' : amount(place, place.held));
      if ('none' in level) line('refill', `no level: ${level.none}`);
      else if (level.units === 0n) line('refill', `never: your settings ask for none (${place.refillSetting} is 0)`);
      else if (level.from === 'settings') line('refill', `below ${amount(place, level.units)}: the level your settings set (${place.refillSetting})`);
      else line('refill', `below ${amount(place, level.units)}: five payments at the most this rule allows for one, ${amount(place, level.perPayment)}`);
      if (network.realFunds) {
        line('top up', `send ${token.label} on ${network.name} only, and this token only: the contract above. ${token.label} sent on another network, or another token sent here, does not reach this balance. Send a small amount first and see it arrive`);
      } else if (tempo(place)) {
        line('top up', `test ${token.label} comes from Tempo's faucet (${TEMPO_FAUCET_PAGE}). This command asks it for you when it is run with --faucet`);
      } else if (network.name === 'base-sepolia') {
        line('top up', `test ${token.label} is handed out free at ${FAUCET_URL}: choose Base Sepolia, choose ${token.label}, and paste the address above. No ETH is needed`);
      } else {
        line('top up', `test ${token.label} comes from a faucet for ${network.name}`);
      }
    }
    io.out('');
    io.out('Only read: nothing was sent, signed or changed. Anchor puts no money into a wallet: you send it.');
  }

  // ---- Tempo's faucet, when a person asked for it by name. Test network only, and one request.
  const asked: { network: string; asked: boolean; said: string }[] = [];
  if (faucet) {
    if (!json) io.out('');
    for (const place of places) {
      const { network } = place.config;
      let ok = false;
      let said: string;
      if (network.realFunds) {
        said = `there is no faucet on ${network.name}: funds are real there`;
      } else if (!tempo(place) || network.support !== 'test') {
        const at = faucetOf(place);
        said = `${network.name} has no faucet a command can ask.${at === undefined ? '' : ` A person gets test ${network.token.label} at ${at}`}`;
      } else if (place.wallet === undefined) {
        said = `Tempo's faucet was not asked: the wallet on ${network.name} is not known`;
      } else {
        const why = await askTempoFaucet(network as MppNetwork, place.wallet, io.reach);
        ok = why === undefined;
        said = ok
          ? `Tempo's faucet was asked for test ${network.token.label} for ${place.wallet} on ${network.name}. Test money: it is worth nothing`
          : `Tempo's faucet could not be asked just now: ${why}. Nothing was changed. Its own page: ${TEMPO_FAUCET_PAGE}`;
      }
      asked.push({ network: network.name, asked: ok, said });
      if (!json) io.out(`faucet     ${said}`);
    }
    // A faucet that was not asked is not waited for, unless the person asked for the wait too.
    if (!asked.some((one) => one.asked)) code = 1;
  }

  // ---- The wait: until a balance is higher than it was, or the time stated is over.
  let waited: Record<string, unknown> | undefined;
  const watched = places.filter((place) => place.wallet !== undefined);
  if ((waitAsked || asked.some((one) => one.asked)) && watched.length > 0) {
    const limit = minutes ?? (waitAsked ? WAIT_MINUTES : WAIT_MINUTES_AFTER_FAUCET);
    const pause = io.pause ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
    if (!json) {
      if (!faucet) io.out('');
      io.out(`waiting    for money to arrive, for up to ${minutesSaid(limit)}. Ctrl-C stops the wait and changes nothing`);
    }
    // What arriving is measured from: the last balance read. One that went down, as a payment makes it, is measured from there.
    const from = new Map<Place, bigint | undefined>(watched.map((place) => [place, place.held]));
    const started = now().getTime();
    let arrived: Place | undefined;
    for (let looks = 0; arrived === undefined && looks * LOOK_EVERY_MS < limit * 60_000 && now().getTime() - started < limit * 60_000; looks++) {
      await pause(LOOK_EVERY_MS);
      for (const place of watched) {
        const held = await look(place);
        // A look that could not be read is no news: not money, and not an empty wallet.
        if (held === undefined) continue;
        const before = from.get(place);
        from.set(place, held);
        place.held = held;
        readNow.set(place, true);
        if (before !== undefined && held > before) {
          arrived = place;
          const came = held - before;
          waited = { outcome: 'arrived', minutes: limit, network: place.config.network.name, arrived: whole(place, came), arrived_units: came.toString(), holds: whole(place, held), holds_units: held.toString() };
          if (!json) {
            io.out(`arrived    ${amount(place, came)} on ${place.config.network.name}: the wallet now holds ${amount(place, held)}`);
            io.out(answerLine(place));
          }
          break;
        }
      }
    }
    if (arrived === undefined) {
      waited = { outcome: 'gave_up', minutes: limit };
      if (!json) io.out(`gave up    after ${minutesSaid(limit)}: nothing arrived. Nothing was changed. Money that comes later is not lost: run this again to see it`);
    }
    code = arrived === undefined ? 1 : 0;
  }

  if (json) {
    io.out(
      JSON.stringify({
        wallets: places.map((place) => forProgram(place, readNow.get(place))),
        ...(faucet ? { faucet_asked: asked.map((one) => ({ network: one.network, asked: one.asked, said: one.said })) } : {}),
        ...(waited === undefined ? {} : { waited }),
      }),
    );
  }
  return code;
}

/** What `wallet --help` prints (cli.ts). */
export { USAGE as WALLET_USAGE };
