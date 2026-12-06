/**
 * Asking a person, at a terminal.
 *
 * A passphrase is typed at a terminal and comes from nowhere else: there is
 * no option, no variable and no file that supplies one, and none is to be
 * added for convenience. What is typed is not echoed.
 *
 * Refusing to run without a terminal stops a passphrase from being piped in
 * by accident or by a script. It is a tripwire and not the control: a
 * program with a shell can make a pseudo-terminal. What it cannot do is know
 * the passphrase.
 */
import { createInterface } from 'node:readline';

/** Whether a person can be asked: input and the stream the questions go to are both a terminal. */
export function isTerminal(): boolean {
  return Boolean(process.stdin.isTTY && process.stderr.isTTY);
}

/** The person pressed Ctrl-C at a prompt. */
export class Interrupted extends Error {}

/** Ask for a secret. Nothing typed is shown, and the answer is not kept anywhere by this function. */
export function readSecret(question: string): Promise<string> {
  const input = process.stdin;
  return new Promise((resolve, reject) => {
    let typed = '';
    const finish = (error?: Error) => {
      input.off('data', onData);
      input.setRawMode(false);
      input.pause();
      process.stderr.write('\n');
      if (error) reject(error);
      else resolve(typed);
    };
    const onData = (chunk: Buffer | string) => {
      const text = chunk.toString('utf8');
      // An arrow key or the like arrives as one chunk that starts with escape. It is not part of a passphrase.
      if (text.startsWith('\u001b')) return;
      for (const char of text) {
        if (char === '\r' || char === '\n' || char === '\u0004') return finish();
        if (char === '\u0003') return finish(new Interrupted('interrupted'));
        if (char === '\u007f' || char === '\b') typed = [...typed].slice(0, -1).join('');
        else if (char >= ' ') typed += char;
      }
    };
    process.stderr.write(question);
    input.setRawMode(true);
    input.resume();
    input.on('data', onData);
  });
}

/** Ask for a line that may be shown as it is typed. */
export function readLine(question: string): Promise<string> {
  const lines = createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => {
    lines.question(question, (answer) => {
      lines.close();
      process.stdin.pause();
      resolve(answer);
    });
  });
}
