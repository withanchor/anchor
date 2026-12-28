/**
 * `withanchor signer`: the separate signer, started as a process of its own.
 *
 *   withanchor signer          start one that goes on when this terminal closes
 *   withanchor signer --here   start one that stays in this terminal
 *   withanchor signer init     make a keystore
 *
 * The signer holds the wallet key, so it is not run inside this command's
 * process. It is started with the option that keeps a debugger from being
 * switched on from outside, and the passphrase is typed straight into it:
 * this process never has it, so there is none for it to pass on.
 *
 * How it goes on differs between systems, because how a program parts from
 * its terminal does.
 *
 *   macOS, Linux   it is started in a session of its own, with this terminal
 *                  as its input and output. It asks for the passphrase here.
 *                  Once it listens it lets go of the terminal, and neither
 *                  the terminal's end nor a Ctrl-C in it reaches it.
 *   Windows        a program ends with the window it reads from, so it is
 *                  started in a console window of its own, and asks there.
 *                  Closing this terminal does not touch that window.
 *
 * Nothing starts it at login, and nothing restarts it.
 *
 * What this process knows of the signer is what every program can: whether
 * the process it started has ended, and what `/v1/info` says at its port.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, extname, join, resolve as resolvePath, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KEYSTORE_FILE, limitsUnread, LOG_FILE, portRefusal, portTaken, readSealed, SIGNER_HOST, signerControl, signerIn, startOptions, stopCommand, type SignerInfo } from '@withanchor/signer';

/** The signer's entry point, beside its index and written in the same language: `main.ts` in this repository, `main.js` once installed. */
export function signerMainBeside(index: string): string {
  return join(dirname(index), `main${extname(index)}`);
}

/** What is run: the runtime, its options, the signer's entry point, then the arguments as they were given. */
export function signerCommand(args: string[]): { command: string; args: string[] } {
  const main = signerMainBeside(fileURLToPath(import.meta.resolve('@withanchor/signer')));
  return { command: process.execPath, args: ['--disable-sigusr1', main, ...args] };
}

/** The name of the signer's own window on Windows. */
export const WINDOW_TITLE = 'Anchor signer';

/**
 * The line that opens a console window with the signer in it, as `cmd.exe`
 * is given it, or undefined when it cannot be written safely.
 *
 * `start` is what opens a window for a program; Node cannot. The window is
 * the console host's by name, so it is one window with one program in it
 * whatever terminal is the default. Both programs are named by their whole
 * paths: a bare name would be looked for in the folder this is run in first.
 * `/wait` keeps this `cmd.exe` until the window closes, which is how the
 * command learns that no signer came of it.
 *
 * Between double quotes `cmd.exe` takes everything as it is but `%` and the
 * quote itself, so a path with either is refused rather than escaped.
 */
export function windowCommand(args: string[], systemRoot: string | undefined): { command: string; args: string[] } | undefined {
  const { command: node, args: argv } = signerCommand(args);
  if (!systemRoot || !win32.isAbsolute(systemRoot)) return undefined;
  const system = win32.join(systemRoot, 'System32');
  const parts = [win32.join(system, 'conhost.exe'), node, ...argv];
  if (parts.some((part) => /["%\r\n\0]/.test(part))) return undefined;
  // A backslash before the closing quote would make that quote part of the path, for the program that reads it.
  const quoted = parts.map((part) => `"${part.replace(/\\+$/, '$&$&')}"`);
  return { command: win32.join(system, 'cmd.exe'), args: ['/d', '/s', '/c', `"start "${WINDOW_TITLE}" /wait ${quoted.join(' ')}"`] };
}

/** A signer that was started and may still be asking for its passphrase. */
export interface Started {
  /** Settles when it has ended: its exit code where that is known. */
  ended: Promise<number>;
  /** Stop waiting for it, and leave it running. */
  letGo(): void;
  /** End it, if this process can: it has not started to listen. */
  end(): void;
}

export interface SignerProcessIo {
  out(line: string): void;
  err(line: string): void;
  terminal: boolean;
  env: Record<string, string | undefined>;
  cwd: string;
  platform: string;
  /** Run the signer in this terminal, and wait for it to end. */
  here(args: string[]): Promise<number>;
  /** Start one that goes on, with these arguments; `dir` is its own folder. Undefined: it cannot be started that way from here. */
  lasting(args: string[], dir: string): Started | undefined;
}

/** Run the signer in this terminal and resolve with its exit code. */
function runHere(args: string[]): Promise<number> {
  const { command, args: argv } = signerCommand(args);
  return new Promise((resolve) => {
    const child = spawn(command, argv, { stdio: 'inherit' });
    // Ctrl-C reaches both processes. The signer stops by itself; this one waits for it to.
    const wait = () => {};
    process.on('SIGINT', wait);
    process.on('SIGTERM', wait);
    const done = (code: number) => {
      process.off('SIGINT', wait);
      process.off('SIGTERM', wait);
      resolve(code);
    };
    child.once('error', () => {
      console.error('withanchor: the signer could not be started');
      done(1);
    });
    child.once('exit', (code) => done(code ?? 1));
  });
}

/** Start a signer that goes on: in a session of its own with this terminal handed to it, or on Windows in a window of its own. */
function startLasting(args: string[], dir: string): Started | undefined {
  const windows = process.platform === 'win32';
  const run = windows ? windowCommand(args, process.env.SystemRoot) : signerCommand(args);
  if (!run) return undefined;
  // `detached` is a session of its own on macOS and Linux. On Windows it keeps what is started from ending with this process.
  // And Windows lets nobody rename or delete a folder that a program is in. The window's own program stays where it was started, so that is the signer's folder and not a project.
  const child = spawn(run.command, run.args, windows ? { cwd: dir, detached: true, stdio: 'ignore', windowsVerbatimArguments: true } : { detached: true, stdio: 'inherit' });
  return {
    ended: new Promise((resolve) => {
      child.once('error', () => resolve(1));
      child.once('exit', (code) => resolve(code ?? 1));
    }),
    letGo: () => {
      child.unref();
      // On Windows this child is only the `cmd.exe` that waits for the window. Ending it touches neither the window nor the signer.
      if (windows) child.kill();
    },
    end: () => {
      if (windows) child.unref();
      child.kill('SIGTERM');
    },
  };
}

/** The real ways of starting it, for `run.ts`. */
export const realSignerProcess = { platform: process.platform, here: runHere, lasting: startLasting };

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** What answers as a signer at this address, or undefined. */
export const askedAt = (url: string): Promise<SignerInfo | undefined> =>
  signerControl({ url, timeoutMs: 1000 })
    .info()
    .catch(() => undefined);

const walletKind = (info: SignerInfo): string => (info.realFunds ? '(a wallet for REAL FUNDS)' : '(a test wallet)');

/**
 * Wait for a signer that was started to answer at its address as the one
 * meant, and let go of it then. What comes back is what it said, or how it
 * ended: with its exit code, or `'interrupted'` for a Ctrl-C here, which
 * ends what was started as far as this process can.
 */
export async function untilServing(started: Started, url: string, mine: (info: SignerInfo) => boolean, windows: boolean): Promise<SignerInfo | { ended: number } | 'interrupted'> {
  let ended: number | undefined;
  let interrupted = false;
  const interrupt = () => (interrupted = true);
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  void started.ended.then((code) => (ended = code));
  try {
    for (;;) {
      if (ended !== undefined) return { ended };
      if (interrupted) {
        started.end();
        // It puts this terminal back as it was when it ends.
        if (!windows) await Promise.race([started.ended, pause(2000)]);
        return 'interrupted';
      }
      const info = await askedAt(url);
      // Another wallet's signer took the port in the meantime. The one started here cannot have it, and says so itself.
      if (info && mine(info) && ended === undefined) {
        started.letGo();
        return info;
      }
      await pause(150);
    }
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}

/**
 * Run `withanchor signer ...`, but for `stop` (signer-stop.ts). Returns the
 * exit code. For a signer that goes on, 0 means that it is up and was asked
 * what it is.
 */
export async function runSignerProcess(args: string[], io: SignerProcessIo): Promise<number> {
  const start = startOptions(args, io.env);
  // What the signer itself would refuse is left for it to refuse, in its own words and in this terminal.
  if (start === undefined || start.here || !io.terminal) return io.here(args);
  const dir = resolvePath(io.cwd, start.dir);
  let wallet: string;
  try {
    if (!existsSync(join(dir, KEYSTORE_FILE))) return await io.here(args);
    wallet = String(readSealed(join(dir, KEYSTORE_FILE)).about.address);
  } catch {
    return io.here(args);
  }
  if (start.port === 0) {
    io.err('signer: a signer that goes on needs a port you know, to be found and stopped by. Name one with --port, or use --here');
    return 2;
  }

  // ---- Before a passphrase is asked for: is the port free, and if not, whose is it?
  const url = `http://${SIGNER_HOST}:${start.port}`;
  const found = await askedAt(url);
  if (found) {
    if (found.address.toLowerCase() === wallet.toLowerCase()) {
      io.out(`signer     running already at ${url}, signs as ${found.address} ${walletKind(found)}. Nothing was started`);
      if (found.paused) io.out('           It is PAUSED and signs nothing. A person lifts that with: npx @withanchor/cli resume');
      io.out(`           Stop it with: ${stopCommand(start.port)}`);
      return 0;
    }
    io.err(`signer: another signer is at ${url}. It signs as ${found.address} ${walletKind(found)}, and the keystore in ${dir} is for ${wallet}. Nothing was started`);
    io.err(`        Give this one another port with --port, or stop that one with: ${stopCommand(start.port)}`);
    return 1;
  }
  // On another port: the signer refuses this itself. Said here too, so that no window opens only to say it.
  const holding = await signerIn(dir).catch((error: Error) => error);
  if (holding) {
    io.err(`signer: ${holding.message}`);
    return 1;
  }
  if (await portTaken(start.port)) {
    io.err(`signer: ${portRefusal(start.port)}`);
    return 1;
  }

  // ---- Start it. The passphrase is typed into it, and this process waits.
  const asks = limitsUnread(dir);
  const started = io.lasting(['start', '--lasting', ...(start.savedPassphrase ? ['--saved-passphrase'] : []), '--dir', dir, '--port', String(start.port)], dir);
  if (!started) {
    io.err('signer: a window cannot be opened for it: a path it needs holds a character that a command line cannot carry safely. Nothing was started');
    io.err('        Start it in this terminal instead, and leave this terminal open: npx @withanchor/cli signer --here');
    return 1;
  }
  const windows = io.platform === 'win32';
  if (windows) io.out(`A window named "${WINDOW_TITLE}" is open. ${asks ? 'It asks you something about your rules first. Answer that, and type your wallet passphrase,' : 'Type your wallet passphrase'}${start.savedPassphrase ? ', from where you saved it,' : ''} there, and not here.`);

  const info = await untilServing(started, url, (answer) => answer.address.toLowerCase() === wallet.toLowerCase(), windows);
  if (info === 'interrupted') {
    io.err(windows ? `signer: not waiting any more. If the window named "${WINDOW_TITLE}" is still open, close it` : 'signer: not started');
    return 1;
  }
  if ('ended' in info) {
    if (windows) io.err('signer: not started. Its window was closed, or said why');
    return info.ended === 0 ? 1 : info.ended;
  }
  io.out(`signer     running at ${url}, signs as ${info.address} ${walletKind(info)}`);
  if (info.paused) io.out('           It is PAUSED and signs nothing. Lift that with: npx @withanchor/cli resume');
  io.out('           It goes on until you restart this computer, and holds your wallet key in memory until then.');
  io.out(windows ? `           Closing the window named "${WINDOW_TITLE}" stops it. You can minimise that one, and close this one.` : '           You can close this terminal.');
  io.out(`           Stop it with: ${stopCommand(start.port)}`);
  io.out(`           What it does is written in ${join(dir, LOG_FILE)}`);
  return 0;
}
