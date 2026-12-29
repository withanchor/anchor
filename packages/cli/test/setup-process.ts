/**
 * `withanchor setup` as a process of its own, to be killed by a test: with a
 * person who answers nothing, a wallet that holds plenty, and a signer that
 * runs already, so that all there is left to do is the first payment.
 *
 *   node setup-process.ts <option>...
 */
import { runSetup, type SetupIo } from '../src/index.ts';

const nobody = async (question: string): Promise<string> => {
  throw new Error(`asked: ${question}`);
};

process.exitCode = await runSetup(process.argv.slice(2), {
  out: (line: string) => console.log(line),
  err: (line: string) => console.error(line),
  terminal: true,
  secret: nobody,
  line: nobody,
  env: process.env,
  cwd: process.cwd(),
  testSeller: '',
  signerProcess: { platform: 'linux', here: async () => 1, lasting: () => undefined },
  reach: { chain: { balanceOf: async () => 10n ** 9n, authorizationUsed: async () => false, latestBlockTime: async () => Math.floor(Date.now() / 1000), findAuthorizationUse: async () => undefined } },
} as unknown as SetupIo);
