/**
 * `withanchor pause` and `withanchor resume`: the switch that stops every
 * payment, and the one that lets them go on.
 *
 *   withanchor pause     stop the signer from signing anything, now
 *   withanchor resume    let it sign again. Asks for the rule passphrase
 *
 * The pause is the signer's (see `pause.ts` in `@withanchor/signer`). The
 * signer holds the wallet key, so a signer that signs nothing is a wallet
 * that pays nothing: whatever asks, whatever rule it shows, on every
 * network that signer signs on.
 *
 * Pausing takes nobody's permission. It can be run from any terminal, by a
 * script or by an agent: it only ever stops money. If no signer answers,
 * the pause is written to the signer's folder, and the next signer started
 * from there starts paused.
 *
 * Resuming takes a person at a terminal. The command asks for the rule
 * passphrase, signs a statement that names the one pause in force, with the
 * key rules are signed with, and hands it to the signer, which checks it
 * against the key sealed in its keystore. No option, variable or file
 * supplies the passphrase. So whoever can run this command and cannot type
 * the passphrase cannot lift a pause.
 *
 *   exit 0   paused; or resumed; or there was nothing to lift
 *   exit 1   it could not be done, and the message says why
 *   exit 2   the command could not be used, or there is nobody at a terminal
 *            to ask
 */
import { createPublicKey, type KeyObject } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { findSettings, namesRealFunds, paymentsDir, PROFILE_SETTINGS, REAL_SIGNER_FOLDER, SettingsNotFound, SettingsRefused } from './settings.ts';
import {
  DEFAULT_SIGNER_PORT,
  DEFAULT_SIGNER_URL,
  fingerprintOf,
  KEYSTORE_FILE,
  openRuleKey,
  PAUSE_FILE,
  readPauseFile,
  readSealed,
  RULE_KEY_FILE,
  SealError,
  signerControl,
  signerIn,
  signerOrigin,
  SignerRefused,
  SignerUnreachable,
  signResume,
  SIGNER_HOST,
  stateDir,
  writePauseFile,
  type Pause,
  type SignerInfo,
} from '@withanchor/signer';
import { defaultSealedKey, type PolicyIo } from './policy.ts';

export interface PauseIo extends PolicyIo {
  /** The folder the command was run in. */
  cwd: string;
}

const PAUSE_USAGE = `usage: withanchor pause [--env <settings file> | --profile <name>] [--dir <signer folder>]

Stops the signer from signing anything, at once: no payment is made on any
network until "withanchor resume" lifts it. Needs no passphrase.

With no option it stops every signer of yours on this computer: the test
wallet's, the one for real funds, and any other your profiles name. It says
which wallets it stopped, and the line that lifts each. With an option it
stops the one signer the option names.

  --env   the settings file that says where the signer listens, by path. Or --profile <name>: a profile in your own state folder
  --dir   the signer's folder. The signer that runs from it is stopped, and
          the one your settings name is asked too. If neither signs for the
          wallet there, the pause is written there, and the next signer
          started from it starts paused. Default: the folder of the
          settings' wallet in your own state folder`;

const RESUME_USAGE = `usage: withanchor resume [--env <settings file> | --profile <name>] [--dir <signer folder>] [--signing-key <sealed file>]

Lifts a pause. It needs a person at a terminal: it asks for the rule
passphrase, and no option takes one.

  --env          the settings file that says where the signer listens, by path. Or --profile <name>: a profile in your own state folder.
                 With neither: ./.env in this folder if it names a signer, then your default profile,
                 "test", else the signer's usual address
  --dir          the signer's folder. Given alone, the signer that runs from
                 it is the one resumed and no other is asked; with none
                 running, the pause on file there is lifted. Default: the
                 folder of the settings' wallet in your own state folder
  --signing-key  the sealed key rules are signed with. Default: the one in
                 the signer's folder`;

class Usage extends Error {}
/** The command cannot go on. Exit code 1. */
export class Stop extends Error {}

/** A time a signer stated, as it may be shown at a terminal. */
const shown = (text: string): string => text.slice(0, 40).replace(/[^\x20-\x7e]/g, '?') || 'a time it did not state';

interface Options {
  url: string;
  dir: string;
  signingKey?: string;
  /** The settings or the folder were named: the command is about that one signer. */
  one: boolean;
  /** Only the folder was named, so the signer is the one that runs from it. */
  byFolder: boolean;
  /** The options that name this signer again, for the line that says what to run next. Empty, or with a space before. */
  again: string;
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const kindOf = (realFunds: boolean): string => (realFunds ? 'a wallet for REAL FUNDS' : 'a test wallet');

/** The folder `setup --real-funds` keeps its signer in, beside the test wallet's. */
export const realFolder = (io: Pick<PauseIo, 'env'>): string => join(dirname(stateDir(io.env)), REAL_SIGNER_FOLDER);

/** Whose keystore is in a folder, as the keystore says in the clear. Undefined with no keystore; no address when it cannot be read. */
export function walletIn(dir: string): { address?: string; realFunds?: boolean } | undefined {
  const path = join(dir, KEYSTORE_FILE);
  if (!existsSync(path)) return undefined;
  try {
    const about = readSealed(path).about as Record<string, unknown>;
    return typeof about.address === 'string' && /^0x[0-9a-fA-F]{40}$/.test(about.address) ? { address: about.address, realFunds: about.realFunds === true } : {};
  } catch {
    return {};
  }
}

/** Where the signer that runs from this folder listens, by the folder's own lock. Undefined when none runs from it on this computer. */
async function runningFrom(dir: string): Promise<string | undefined> {
  const holder = (await signerIn(dir).catch(() => undefined))?.holder;
  return holder !== undefined && holder.host === hostname() && holder.platform === process.platform ? `http://${SIGNER_HOST}:${holder.port}` : undefined;
}

/** Where the signers of the person's profiles listen, each with its profile's name and whether that profile is for real funds. A profile that cannot be read names none. */
function profileSigners(io: PauseIo): Map<string, { name: string; realFunds: boolean }> {
  const signers = new Map<string, { name: string; realFunds: boolean }>();
  let names: string[];
  try {
    names = readdirSync(paymentsDir(io.env)).sort();
  } catch {
    return signers;
  }
  for (const name of names) {
    try {
      // As the settings are read everywhere: what the environment sets stands in for what the file says.
      const file = parseEnv(readFileSync(join(paymentsDir(io.env), name, PROFILE_SETTINGS), 'utf8'));
      const url = io.env.ANCHOR_SIGNER_URL || file.ANCHOR_SIGNER_URL;
      if (url) signers.set(signerOrigin(url), { name, realFunds: namesRealFunds(file) !== undefined });
    } catch {
      // Not a profile, or one that names no signer that can be asked.
    }
  }
  return signers;
}

/** The line that starts the signer of this folder, at this address. */
function startLine(dir: string, url: string, io: PauseIo): string {
  const port = Number(new URL(url).port || 80);
  return dir === stateDir(io.env) && port === DEFAULT_SIGNER_PORT ? 'npx @withanchor/cli signer' : `npx @withanchor/cli signer --dir "${dir}" --port ${port}`;
}

/** Which signer a command is about: the options it was given, checked, and the address its settings name. */
export function signerAsked(args: string[], io: PauseIo, allowed: readonly string[]): Options {
  const options = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('--')) throw new Usage('unexpected argument');
    const equals = arg.indexOf('=');
    const name = equals < 0 ? arg : arg.slice(0, equals);
    if (!allowed.includes(name)) throw new Usage(`unknown option ${name.slice(0, 30)}`);
    const value = equals < 0 ? args[++i] : arg.slice(equals + 1);
    if (value === undefined || value === '') throw new Usage(`${name} needs a value`);
    options.set(name, value);
  }
  // Where the signer listens: the settings, if there are any, found as the payment server finds them.
  // With none, the environment and then the signer's usual address: a pause is never held up for want of a file.
  let settings: Record<string, string | undefined>;
  let realFunds = false;
  try {
    const found = findSettings({ env: options.get('--env'), profile: options.get('--profile') }, io, { lenient: true });
    settings = found?.settings ?? { ...io.env };
    realFunds = found !== undefined && namesRealFunds(found.settings) !== undefined;
  } catch (error) {
    if (error instanceof SettingsNotFound || error instanceof SettingsRefused) throw new Usage(error.message);
    throw error;
  }
  const port = options.get('--port');
  if (port !== undefined && (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535)) throw new Usage('--port must be a port number');
  let url: string;
  try {
    url = port !== undefined ? `http://${SIGNER_HOST}:${Number(port)}` : signerOrigin(settings.ANCHOR_SIGNER_URL || DEFAULT_SIGNER_URL);
  } catch (error) {
    throw new Usage(`ANCHOR_SIGNER_URL: ${(error as Error).message}`);
  }
  // The signer's folder: the one named, or the one the settings' wallet is kept in. Where funds are real that is a folder of its own.
  const dir = options.get('--dir') ?? (realFunds ? realFolder(io) : stateDir(io.env));
  const settingsNamed = options.has('--env') || options.has('--profile') || options.has('--port');
  const again = ['--env', '--profile', '--dir']
    .filter((name) => options.has(name))
    .map((name) => ` ${name} ${name === '--profile' ? options.get(name)! : `"${name === '--dir' && !isAbsolute(options.get(name)!) ? resolve(io.cwd, options.get(name)!) : options.get(name)!}"`}`)
    .join('');
  return {
    url,
    dir: isAbsolute(dir) ? dir : resolve(io.cwd, dir),
    ...(options.has('--signing-key') ? { signingKey: options.get('--signing-key')! } : {}),
    one: settingsNamed || options.has('--dir'),
    byFolder: options.has('--dir') && !settingsNamed,
    again,
  };
}

export function report(error: unknown, io: PauseIo, command: string, usage: string): number {
  if (error instanceof Usage) {
    io.err(`${command}: ${error.message}`);
    io.err(usage);
    return 2;
  }
  // A sealed file that does not open says so in words of its own, which name the file and nothing from it.
  if (error instanceof Stop || error instanceof SealError) {
    io.err(`${command}: ${error.message}`);
    return 1;
  }
  throw error;
}

/** Run `withanchor pause ...`. Returns the exit code. */
export async function runPause(args: string[], io: PauseIo): Promise<number> {
  try {
    const asked = signerAsked(args, io, ['--env', '--profile', '--dir']);
    const now = io.now?.() ?? new Date();

    // ---- Which signers, and which folders. With nothing named: every one there is on this computer.
    const profiles = asked.one ? new Map<string, { name: string; realFunds: boolean }>() : profileSigners(io);
    const folders = asked.one ? [asked.dir] : [...new Set([asked.dir, stateDir(io.env), realFolder(io)])];
    const urls = [asked.url];
    const from = new Map<string, string>(); // a signer's address, to the folder whose lock names it
    for (const dir of folders) {
      const url = await runningFrom(dir);
      if (url === undefined) continue;
      from.set(url, dir);
      if (!urls.includes(url)) urls.push(url);
    }
    for (const url of profiles.keys()) if (!urls.includes(url)) urls.push(url);

    // ---- Ask each to stop. One that does not answer, or does not take it, never holds up the others.
    const reached: Array<{ url: string; pause: Pause; info?: SignerInfo }> = [];
    const silent: Array<{ url: string; why: string }> = [];
    const refused: string[] = [];
    let unreachable: SignerUnreachable | undefined;
    for (const url of urls) {
      const control = signerControl({ url });
      try {
        const pause = await control.pause();
        const info = await control.info().catch(() => undefined);
        reached.push({ url, pause, ...(info ? { info } : {}) });
      } catch (error) {
        if (error instanceof SignerUnreachable) {
          unreachable ??= error;
          silent.push({ url, why: error.message });
        } else if (error instanceof SignerRefused) {
          refused.push(`what answers at ${url} did not take the pause: ${error.message}`);
        } else throw error;
      }
    }

    // ---- A keystore whose signer was not among them: the pause is written beside it, for the next signer started from there.
    const onFile: Array<{ dir: string; pause: Pause; wallet: { address?: string; realFunds?: boolean } }> = [];
    for (const dir of folders) {
      const wallet = walletIn(dir);
      if (wallet === undefined) continue;
      // Stopped for certain: the signer that runs from this folder took the pause, or one that took it says it holds this wallet.
      // A signer that did not say which wallet it is stands for no keystore. A pause on file too many costs one more "resume".
      const stopped = reached.some(({ url, info }) => from.get(url) === dir || (info !== undefined && wallet.address !== undefined && same(info.address, wallet.address)));
      if (stopped) continue;
      const file = join(dir, PAUSE_FILE);
      try {
        onFile.push({ dir, pause: readPauseFile(file, now) ?? writePauseFile(file, now), wallet });
      } catch (error) {
        // One folder that cannot be written keeps no other from being paused, and is said.
        refused.push(`the pause could not be written in ${dir} (${(error as NodeJS.ErrnoException).code ?? 'the write failed'}), so the next signer started from that folder starts unpaused`);
      }
    }

    // ---- What this did not stop, said as that. A signer the folder's own lock names is running: if it did not take the pause, it may be signing now.
    const live = silent.filter(({ url }) => from.has(url));
    for (const { url, why } of live) {
      refused.push(`a signer runs from ${from.get(url)!}, at ${url}, and did not take the pause (${why}). It may still be signing. Stop it with: npx @withanchor/cli signer stop --port ${new URL(url).port}, or with Ctrl-C in its terminal`);
    }
    // A profile's signer that does not answer, with its keystore in none of the folders looked in: nothing holds its next start.
    for (const { url } of silent) {
      const profile = profiles.get(url);
      if (profile === undefined || from.has(url)) continue;
      const held = onFile.some(({ wallet }) => wallet.address === undefined || wallet.realFunds === profile.realFunds) || reached.some(({ info }) => info?.realFunds === profile.realFunds);
      if (!held) refused.push(`no signer answers at ${url}, which your profile "${profile.name}" names, and its keystore is in no folder this command looks in. Nothing was written for it: started now, it starts unpaused. Pause it by its folder: npx @withanchor/cli pause --dir <its signer folder>`);
    }

    if (reached.length === 0 && onFile.length === 0) {
      if (refused.length > 0) throw new Stop(`${refused.join('. ')}. Nothing was paused`);
      throw new Stop(`${unreachable!.message}. And there is no keystore in ${asked.dir}, so there is no signer there to pause. Name the signer's folder with --dir`);
    }

    // ---- Say what was stopped, wallet by wallet, and the line that lifts each.
    const usual = stateDir(io.env);
    const known = [...new Set([...folders, usual, realFolder(io)])];
    const folderOf = (info: SignerInfo | undefined, url: string): string | undefined =>
      from.get(url) ?? (info === undefined ? undefined : known.find((dir) => same(walletIn(dir)?.address ?? '', info.address)));
    for (const { url, pause, info } of reached) {
      const dir = folderOf(info, url);
      const lift =
        url === asked.url && !asked.byFolder
          ? asked.again
          : dir !== undefined
            ? url === asked.url && dir === usual ? '' : ` --dir "${dir}"`
            : profiles.has(url)
              ? ` --profile ${profiles.get(url)!.name}`
              : undefined;
      io.out(`paused     since ${shown(pause.at)}`);
      io.out(`           The signer at ${url} signs nothing: no payment is made until a person lifts this.`);
      if (info) io.out(`           It signs as ${/^0x[0-9a-fA-F]{40}$/.test(info.address) ? info.address : shown(info.address)}, ${kindOf(info.realFunds)}.`);
      io.out(lift === undefined ? '           Lift it at a terminal with "npx @withanchor/cli resume", naming the settings that name this signer with --env' : `           Lift it at a terminal with: npx @withanchor/cli resume${lift}`);
    }
    for (const { dir, pause, wallet } of onFile) {
      const whose = wallet.address === undefined ? '' : ` as ${wallet.address}, ${kindOf(wallet.realFunds === true)}`;
      const lift = `npx @withanchor/cli resume${dir === asked.dir ? asked.again : ` --dir "${dir}"`}`;
      if (live.some(({ url }) => from.get(url) === dir)) {
        // Not "paused": the signer that runs from this folder is the one that did not take it.
        io.out(`on file    since ${shown(pause.at)}, in ${dir}: the next signer started from that folder starts paused.`);
        io.out(`           THE SIGNER THAT RUNS FROM IT NOW IS NOT PAUSED${whose ? `. It signs${whose}` : ''}. What to do is said below.`);
        io.out(`           Lift what is on file at a terminal with: ${lift}`);
        continue;
      }
      io.out(`paused     since ${shown(pause.at)}`);
      if (reached.length === 0) io.out(`           No signer answers at ${silent.map(({ url }) => url).join(' or ')}, so nothing is being signed${whose} now. The pause is written in ${dir}:`);
      else io.out(`           No signer that was reached signs${whose || ' for the keystore there'}. The pause is written in ${dir}:`);
      io.out('           the next signer started from that folder starts paused.');
      io.out(`           Lift the pause at a terminal with: ${lift}`);
    }
    if (onFile.length > 0) io.out('           A signer that is running somewhere else was not reached by this. Stop that one with: npx @withanchor/cli signer stop --port <its port>');
    for (const line of refused) io.err(`pause: ${line}`);
    return refused.length > 0 ? 1 : 0;
  } catch (error) {
    return report(error, io, 'pause', PAUSE_USAGE);
  }
}

/** Run `withanchor resume ...`. Returns the exit code. */
export async function runResume(args: string[], io: PauseIo): Promise<number> {
  try {
    const asked = signerAsked(args, io, ['--env', '--profile', '--dir', '--signing-key']);
    const { dir, signingKey } = asked;
    // Lifting a pause takes a person. Nothing is asked, signed or removed without one.
    if (!io.terminal) {
      io.err('resume: this needs a person at a terminal. The rule passphrase is typed there, and is taken from nowhere else. Nothing was resumed');
      return 2;
    }
    const now = io.now?.() ?? new Date();
    // With only its folder named, the signer is the one that runs from there, and no other is asked: with none running,
    // what there is to lift is the pause on file in that folder, whatever answers at the address the settings name.
    const running = asked.byFolder ? await runningFrom(dir) : undefined;
    const noneFromFolder = asked.byFolder && running === undefined;
    const url = running ?? asked.url;
    const control = signerControl({ url });
    const nobody = noneFromFolder ? `No signer runs from ${dir}` : `No signer answers at ${url}`;
    const start = noneFromFolder && dir !== stateDir(io.env) ? `npx @withanchor/cli signer --dir "${dir}", with the --port its settings name` : startLine(dir, url, io);

    /** The key rules are signed with, opened by the person. */
    const ruleKey = async (): Promise<KeyObject> => {
      // Beside the keystore, where every setup puts it. An older layout has one key for all, in the test wallet's folder.
      const beside = join(dir, RULE_KEY_FILE);
      const path = signingKey ?? (existsSync(beside) ? beside : defaultSealedKey(io));
      if (!existsSync(path)) throw new Stop(`the sealed signing key ${path} is not there. It is made by "withanchor init"; name another with --signing-key`);
      return openRuleKey(readSealed(path), await io.secret('Rule passphrase, to lift the pause (nothing is shown): '));
    };

    let info;
    try {
      if (noneFromFolder) throw new SignerUnreachable(nobody);
      info = await control.info();
    } catch (error) {
      if (!(error instanceof SignerUnreachable)) throw error;
      // No signer runs. A pause on file would hold the next one; that is what there is to lift.
      const file = join(dir, PAUSE_FILE);
      const held = readPauseFile(file, now);
      if (!held) {
        io.out(`not paused ${nobody}, and no pause is on file in ${noneFromFolder ? 'it' : dir}. There is nothing to lift.`);
        io.out(`           Start the signer with: ${start}`);
        return 0;
      }
      io.out(`paused     since ${shown(held.at)}, on file in ${dir}. ${nobody}.`);
      await ruleKey(); // opening it is the person's yes
      rmSync(file, { force: true });
      io.out('resumed    The pause is lifted: the next signer started from that folder signs.');
      io.out(`           Start it with: ${start}`);
      return 0;
    }

    if (!info.paused) {
      io.out(`not paused The signer at ${url} is signing. There is nothing to lift.`);
      return 0;
    }
    if (!info.paused.id) throw new Stop(`the signer at ${url} says it is paused in a way this command cannot read. Stop it with "npx @withanchor/cli signer stop" and start it again`);
    io.out(`paused     since ${shown(info.paused.at)}. The signer at ${url} signs as ${info.address}${info.realFunds ? ', where FUNDS ARE REAL' : ', on test networks'}.`);
    io.out('           Lifting the pause lets every payment its rules allow go ahead again.');

    const key = await ruleKey();
    if (fingerprintOf(createPublicKey(key)) !== info.ruleKey) {
      throw new Stop('that is not the key this signer obeys, so a statement signed with it would be refused. Nothing was resumed. Name this signer\'s folder with --dir, or its key with --signing-key');
    }
    try {
      await control.resume(signResume({ pauseId: info.paused.id, resumedAt: now.toISOString() }, key));
    } catch (error) {
      if (error instanceof SignerRefused || error instanceof SignerUnreachable) throw new Stop(`the signer did not lift the pause: ${error.message}`);
      throw error;
    }
    io.out('resumed    The signer signs again, as its rules allow.');
    return 0;
  } catch (error) {
    return report(error, io, 'resume', RESUME_USAGE);
  }
}

/** What `pause --help` and `resume --help` print (cli.ts). */
export { PAUSE_USAGE, RESUME_USAGE };
