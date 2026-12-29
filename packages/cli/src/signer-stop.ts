/**
 * `withanchor signer stop`: end a signer that is running.
 *
 *   withanchor signer stop [--port <n>]
 *
 * It asks the signer itself, at its port, and touches no process: a file
 * with a process's number in it can end the wrong program. The signer
 * closes its count, lets its port go and ends.
 *
 * It takes nobody's permission, for the reason `pause` takes none: it only
 * ever stops money. Whoever ran it cannot start a signer again unless they
 * can type the passphrase at a terminal. A pause that was in force is in
 * force again when the next one starts.
 *
 *   exit 0   it has ended; or none was running
 *   exit 1   it could not be ended, and the message says why
 *   exit 2   the command could not be used
 */
import { portTaken, signerControl, SignerUnreachable } from '@withanchor/signer';
import { report, signerAsked, Stop, type PauseIo } from './pause.ts';

const USAGE = `usage: withanchor signer stop [--port <n> | --env <settings file> | --profile <name>]

Ends the signer. Nothing is signed until a person starts one again, with the
passphrase. Needs no passphrase itself.

  --port  the port of the signer to end
  --env   the settings file that says where the signer listens, by path. Or --profile <name>: a profile in your own state folder.
          With none of these: ./.env if it is the payment server's settings, then your default profile, "test"
          in this folder if there is one, else the signer's usual address`;

/** How long to wait for the port to be free after the signer said it would stop. */
const WAIT_MS = 10_000;

/** Run `withanchor signer stop ...`. Returns the exit code. */
export async function runSignerStop(args: string[], io: PauseIo): Promise<number> {
  try {
    const { url } = signerAsked(args, io, ['--port', '--env', '--profile']);
    const port = Number(new URL(url).port);
    const control = signerControl({ url });
    let wallet: string;
    try {
      const info = await control.info();
      wallet = `${info.address}${info.realFunds ? ' (a wallet for REAL FUNDS)' : ' (a test wallet)'}`;
    } catch (error) {
      if (!(error instanceof SignerUnreachable)) throw error;
      if (await portTaken(port)) throw new Stop(`something listens at ${url} and does not answer as a signer does. It was left alone`);
      io.out(`not running No signer answers at ${url}. There is nothing to stop.`);
      return 0;
    }
    try {
      await control.stop();
    } catch (error) {
      if (error instanceof SignerUnreachable) throw new Stop(error.message);
      throw error;
    }
    // It has said that it will. It has when its port is free.
    const until = Date.now() + WAIT_MS;
    while (await portTaken(port)) {
      if (Date.now() > until) throw new Stop(`the signer at ${url} said it would stop, and its port is still in use after ${WAIT_MS / 1000} seconds`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    io.out(`stopped    The signer at ${url} has ended. It signed as ${wallet}.`);
    io.out('           Nothing is signed until a person starts one again, at a terminal: npx @withanchor/cli signer');
    return 0;
  } catch (error) {
    return report(error, io, 'signer stop', USAGE);
  }
}

/** What `signer stop --help` prints (cli.ts). */
export { USAGE as SIGNER_STOP_USAGE };
