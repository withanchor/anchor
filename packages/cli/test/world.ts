/**
 * What the command-line tests that pay need around them: a clean project
 * folder, a state folder that is not the real one, a person who types
 * made-up passphrases, a signer on a port of its own, and a seller on
 * localhost with a fake facilitator and a fake chain behind it.
 *
 * Nothing here touches a network, the default signer port, or the state
 * folder of whoever runs the tests.
 */
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSigner } from '@withanchor/signer';
import { fetchOnNewConnection } from '@withanchor/x402';
import { FakeChain, FakeFacilitator, startSeller, type Seller } from '@withanchor/x402/testing';
import type { CliIo } from '../src/index.ts';

export const RULE_PASSPHRASE = 'made up for the rule key in this test';
export const WALLET_PASSPHRASE = 'made up for the wallet in this test';

type Routes = Parameters<typeof startSeller>[1];

export interface World {
  /** The clean folder the commands are run in. */
  project: string;
  /** The stand-in for the person's own state folder. */
  own: string;
  chain: FakeChain;
  facilitator: FakeFacilitator;
  shop: Seller;
  /** Every line the commands printed, to either stream. */
  said: string[];
  /** Lines printed to standard output only. */
  out: string[];
  /** Lines printed to standard error only. */
  err: string[];
  /** What a command is given: the person, the folder, and how the seller and the chain are reached. */
  io: CliIo;
  /** How many times `withanchor signer` was run. */
  signersStarted: () => number;
  /** How many requests the commands made to the seller, through `io.reach`. */
  sellerAsked: () => number;
  close: () => Promise<void>;
}

/**
 * `sellerAt`, when given, is an origin the commands will name (the one the
 * README uses). Requests to it go to the local seller instead.
 */
export async function makeWorld(routes: Routes, sellerAt?: string): Promise<World> {
  const project = mkdtempSync(join(tmpdir(), 'cli-project-'));
  const own = mkdtempSync(join(tmpdir(), 'cli-own-'));
  const chain = new FakeChain();
  const facilitator = new FakeFacilitator(chain);
  const shop = await startSeller(facilitator, routes);

  const said: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const stops: (() => void)[] = [];
  const stopped: Promise<number>[] = [];
  let started = 0;
  let asked = 0;

  // The person's environment. The signer's address is added once a signer is
  // listening: the default port may belong to a real signer, so the one here
  // is on a port of its own, and the environment says where.
  // Until then it names a port with nothing behind it, so that nothing here ever asks the default one.
  const closed = createServer().listen(0);
  await new Promise((resolve) => closed.once('listening', resolve));
  const nobody = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
  await new Promise((resolve) => closed.close(resolve));
  const env: Record<string, string | undefined> = { LOCALAPPDATA: own, XDG_STATE_HOME: own, ANCHOR_SIGNER_URL: nobody };

  const secret = async (question: string) => (/rule/i.test(question) ? RULE_PASSPHRASE : WALLET_PASSPHRASE);

  const io: CliIo = {
    testSeller: '',
    out: (line) => {
      said.push(line);
      out.push(line);
    },
    err: (line) => {
      said.push(line);
      err.push(line);
    },
    terminal: true,
    secret,
    env,
    cwd: project,
    // `withanchor signer`, in a terminal of its own and left running: here it is
    // started in this process, and this resolves once it is listening.
    signer: (args) =>
      new Promise<number>((listening) => {
        started += 1;
        const run = runSigner(['start', ...args, '--port', '0'], {
          out: (line) => said.push(line),
          secret,
          line: async () => '',
          terminal: true,
          execArgv: ['--disable-sigusr1'],
          env,
          serving: ({ url }) => {
            env.ANCHOR_SIGNER_URL = url;
            listening(0);
            return new Promise<void>((stop) => stops.push(stop));
          },
        });
        stopped.push(run);
        // It ended without ever listening.
        void run.then((code) => listening(code));
      }),
    reach: {
      chain,
      // Short, for the tests in which the seller is made to hang.
      httpTimeoutMs: 2000,
      submitTimeoutMs: 1500,
      // Only the address is changed here. The seller is reached as it is by default: a new
      // connection for every request, never a pooled one the seller may be closing.
      fetch: (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.startsWith(sellerAt ?? shop.origin)) asked += 1;
        return fetchOnNewConnection(sellerAt !== undefined && url.startsWith(sellerAt) ? shop.origin + url.slice(sellerAt.length) : url, init);
      },
    },
  };

  return {
    project,
    own,
    chain,
    facilitator,
    shop,
    said,
    out,
    err,
    io,
    signersStarted: () => started,
    sellerAsked: () => asked,
    close: async () => {
      for (const stop of stops) stop();
      await Promise.all(stopped);
      shop.close();
    },
  };
}
