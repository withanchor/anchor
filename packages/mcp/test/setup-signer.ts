/**
 * The signer in a process of its own, for the test of the whole setup: the
 * real `runSigner`, with a terminal's keyboard played by a pipe. What is typed
 * for a passphrase comes down that pipe and is in no argument, variable or
 * file. It serves until it is stopped, as a signer that outlives its terminal
 * does.
 *
 *   node --disable-sigusr1 setup-signer.ts <the signer's arguments>
 */
import { createInterface } from 'node:readline';
import { runSigner } from '@withanchor/signer';

const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const typed = async (question: string): Promise<string> => {
  console.log(question);
  const { value, done } = await lines.next();
  if (done) throw new Error('nothing more was typed');
  return value as string;
};

process.exitCode = await runSigner(process.argv.slice(2), {
  out: (line) => console.log(line),
  secret: typed,
  line: typed,
  terminal: true,
  execArgv: process.execArgv,
  env: process.env,
  lasting: { window: false, leave: () => {} },
  serving: () => new Promise(() => {}),
});
process.stdin.destroy();
