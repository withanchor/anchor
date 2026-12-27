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
import { closeSync, openSync } from 'node:fs';
import { createInterface } from 'node:readline';

/** Whether a person can be asked: input and the stream the questions go to are both a terminal. */
export function isTerminal(): boolean {
  return Boolean(process.stdin.isTTY && process.stderr.isTTY);
}

/** The person pressed Ctrl-C at a prompt, or the terminal went away while it waited. */
export class Interrupted extends Error {}

/** Ask for a secret. Nothing typed is shown, and the answer is not kept anywhere by this function. */
export function readSecret(question: string): Promise<string> {
  const input = process.stdin;
  return new Promise((resolve, reject) => {
    let typed = '';
    const finish = (error?: Error) => {
      input.off('data', onData);
      input.off('end', onGone);
      input.off('error', onGone);
      // A terminal that is gone cannot be set back, and says so as an error of its own.
      if (error) input.on('error', () => {});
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
    // Closed while it waits: nobody is there to type, and nobody can come back to this prompt.
    const onGone = () => finish(new Interrupted('the terminal is gone'));
    input.once('end', onGone);
    input.once('error', onGone);
    process.stderr.write(question);
    input.setRawMode(true);
    input.resume();
    input.on('data', onData);
  });
}

/** Ask for a line that may be shown as it is typed. Rejects as `readSecret` does when nobody will answer. */
export function readLine(question: string, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stderr): Promise<string> {
  const lines = createInterface({ input, output });
  return new Promise((resolve, reject) => {
    // Whichever comes first settles it. Without the first two, Ctrl-C would leave a program that holds a port waiting for good.
    lines.once('SIGINT', () => {
      reject(new Interrupted('interrupted'));
      lines.close();
    });
    lines.once('close', () => {
      input.pause();
      reject(new Interrupted('the terminal is gone'));
    });
    lines.question(question, (answer) => {
      resolve(answer);
      lines.close();
    });
  });
}

/**
 * Let go of the terminal this process was started in, on macOS and Linux,
 * for good: nothing is read from it or written to it again. The program
 * goes on, and the terminal is somebody else's from here.
 *
 * Three things have to be so. Input is no longer waited for. A write that
 * comes anyway (a warning of Node's own) and finds the terminal closed is
 * let go; without that it would end the program. And the three standard
 * streams lead nowhere: when a program ends, Node puts the terminal it
 * started in back as it found it, and that may be days later, with another
 * program using it.
 */
export function leaveTerminal(): void {
  const noone = () => {};
  process.stdin.on('error', noone);
  process.stderr.on('error', noone);
  process.stdin.destroy();
  for (const [fd, how] of [[0, 'r'], [1, 'w'], [2, 'w']] as const) {
    closeSync(fd);
    // The lowest free number is the one given out, which is the one just closed.
    openSync('/dev/null', how);
  }
}
