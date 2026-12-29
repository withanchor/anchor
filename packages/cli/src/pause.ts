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
import { existsSync, rmSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { findSettings, SettingsNotFound, SettingsRefused } from './settings.ts';
import {
  DEFAULT_SIGNER_URL,
  fingerprintOf,
  KEYSTORE_FILE,
  openRuleKey,
  PAUSE_FILE,
  readPauseFile,
  readSealed,
  SealError,
  signerControl,
  signerOrigin,
  SignerRefused,
  SignerUnreachable,
  signResume,
  SIGNER_HOST,
  stateDir,
  writePauseFile,
} from '@withanchor/signer';
import { defaultSealedKey, type PolicyIo } from './policy.ts';

export interface PauseIo extends PolicyIo {
  /** The folder the command was run in. */
  cwd: string;
}

const PAUSE_USAGE = `usage: withanchor pause [--env <settings file> | --profile <name>] [--dir <signer folder>]

Stops the signer from signing anything, at once: no payment is made on any
network until "withanchor resume" lifts it. Needs no passphrase.

  --env   the settings file that says where the signer listens, by path. Or --profile <name>: a profile in your own state folder.
          With neither: ./.env if it is the payment server's settings, then your default profile, "test"
          in this folder if there is one, else the signer's usual address
  --dir   the signer's folder, for when no signer answers: the pause is
          written there, and the next signer started from it starts paused.
          Default: your own state folder`;

const RESUME_USAGE = `usage: withanchor resume [--env <settings file> | --profile <name>] [--dir <signer folder>] [--signing-key <sealed file>]

Lifts a pause. It needs a person at a terminal: it asks for the rule
passphrase, and no option takes one.

  --env          the settings file that says where the signer listens, by path. Or --profile <name>: a profile in your own state folder.
                 With neither: ./.env if it is the payment server's settings, then your default profile, "test"
  --dir          the signer's folder, for a pause set while no signer ran
  --signing-key  the sealed key rules are signed with. Default: the one in
                 your own state folder`;

class Usage extends Error {}
/** The command cannot go on. Exit code 1. */
export class Stop extends Error {}

/** A time a signer stated, as it may be shown at a terminal. */
const shown = (text: string): string => text.slice(0, 40).replace(/[^\x20-\x7e]/g, '?') || 'a time it did not state';

interface Options {
  url: string;
  dir: string;
  signingKey?: string;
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
  try {
    settings = findSettings({ env: options.get('--env'), profile: options.get('--profile') }, io, { lenient: true })?.settings ?? { ...io.env };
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
  const dir = options.get('--dir') ?? stateDir(io.env);
  return { url, dir: isAbsolute(dir) ? dir : resolve(io.cwd, dir), ...(options.has('--signing-key') ? { signingKey: options.get('--signing-key')! } : {}) };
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
    const { url, dir } = signerAsked(args, io, ['--env', '--profile', '--dir']);
    try {
      const pause = await signerControl({ url }).pause();
      io.out(`paused     since ${shown(pause.at)}`);
      io.out(`           The signer at ${url} signs nothing: no payment is made until a person lifts this.`);
      io.out('           Lift it at a terminal with: npx @withanchor/cli resume');
      return 0;
    } catch (error) {
      if (!(error instanceof SignerUnreachable)) throw error;
      // No signer answers. A signer that is not running signs nothing; what is left to do is make sure the next one does not either.
      if (!existsSync(join(dir, KEYSTORE_FILE))) {
        throw new Stop(`${error.message}. And there is no keystore in ${dir}, so there is no signer there to pause. Name the signer's folder with --dir`);
      }
      const pause = writePauseFile(join(dir, PAUSE_FILE), io.now?.() ?? new Date());
      io.out(`paused     since ${shown(pause.at)}`);
      io.out(`           No signer answers at ${url}, so nothing is being signed now. The pause is written in ${dir}:`);
      io.out('           the next signer started from that folder starts paused.');
      io.out('           A signer that is running somewhere else was not reached by this. Stop that one with: npx @withanchor/cli signer stop --port <its port>');
      io.out('           Lift the pause at a terminal with: npx @withanchor/cli resume');
      return 0;
    }
  } catch (error) {
    return report(error, io, 'pause', PAUSE_USAGE);
  }
}

/** Run `withanchor resume ...`. Returns the exit code. */
export async function runResume(args: string[], io: PauseIo): Promise<number> {
  try {
    const { url, dir, signingKey } = signerAsked(args, io, ['--env', '--profile', '--dir', '--signing-key']);
    // Lifting a pause takes a person. Nothing is asked, signed or removed without one.
    if (!io.terminal) {
      io.err('resume: this needs a person at a terminal. The rule passphrase is typed there, and is taken from nowhere else. Nothing was resumed');
      return 2;
    }
    const now = io.now?.() ?? new Date();
    const control = signerControl({ url });

    /** The key rules are signed with, opened by the person. */
    const ruleKey = async (): Promise<KeyObject> => {
      const path = signingKey ?? defaultSealedKey(io);
      if (!existsSync(path)) throw new Stop(`the sealed signing key ${path} is not there. It is made by "withanchor init"; name another with --signing-key`);
      return openRuleKey(readSealed(path), await io.secret('Rule passphrase, to lift the pause (nothing is shown): '));
    };

    let info;
    try {
      info = await control.info();
    } catch (error) {
      if (!(error instanceof SignerUnreachable)) throw error;
      // No signer runs. A pause on file would hold the next one; that is what there is to lift.
      const file = join(dir, PAUSE_FILE);
      const held = readPauseFile(file, now);
      if (!held) {
        io.out(`not paused No signer answers at ${url}, and no pause is on file in ${dir}. There is nothing to lift.`);
        io.out('           Start the signer with: npx @withanchor/cli signer');
        return 0;
      }
      io.out(`paused     since ${shown(held.at)}, on file in ${dir}. No signer answers at ${url}.`);
      await ruleKey(); // opening it is the person's yes
      rmSync(file, { force: true });
      io.out('resumed    The pause is lifted: the next signer started from that folder signs.');
      io.out('           Start it with: npx @withanchor/cli signer');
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
      throw new Stop('that is not the key this signer obeys, so a statement signed with it would be refused. Nothing was resumed');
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
