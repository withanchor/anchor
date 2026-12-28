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
import { StringDecoder } from 'node:string_decoder';

/** Whether a person can be asked: input and the stream the questions go to are both a terminal. */
export function isTerminal(): boolean {
  return Boolean(process.stdin.isTTY && process.stderr.isTTY);
}

/** The person pressed Ctrl-C at a prompt, or the terminal went away while it waited. */
export class Interrupted extends Error {}

/**
 * What came is not an answer, and was thrown away. The message is for the
 * person, before they are asked again. It says nothing of what came, its
 * length included.
 */
export class Unanswered extends Error {}

/**
 * How to paste, on a line of its own above each question for a secret, on
 * Windows. While keys are read one by one, a console window of Windows' own
 * does not paste on Ctrl+V or Shift+Insert: it passes them on as keys. Node
 * cannot set the mode in which it would, and the clipboard is never read
 * here. A right click pastes in that window and in Windows Terminal.
 */
export const TO_PASTE = process.platform === 'win32' ? 'To paste here, right-click in the window.' : undefined;
export const NOTHING_TYPED = 'Nothing was typed.';
export const NO_PASTE = process.platform === 'win32' ? 'Ctrl+V and Shift+Insert do not paste in this window.' : 'Those keys do not paste here. Use your terminal\'s own: Cmd+V on a Mac, often Ctrl+Shift+V.';
export const NOT_ONE_LINE = 'That was more than one line, so none of it is used. Paste one line.';

/** Ask until there is an answer. `say` tells the person why they are asked again. */
export async function answered(ask: (question: string) => Promise<string>, say: (why: string) => void, question: string): Promise<string> {
  for (;;) {
    let why = NOTHING_TYPED;
    try {
      const typed = await ask(question);
      if (typed !== '') return typed;
    } catch (error) {
      if (!(error instanceof Unanswered)) throw error;
      why = error.message;
    }
    say(why);
  }
}

/** A keyboard that can be read key by key: `process.stdin`, at a terminal. */
type Keyboard = NodeJS.ReadableStream & { setRawMode(on: boolean): unknown };

/** No key has come for this long: what was pressed before a question is over. A key that is held down repeats faster. */
const QUIET_MS = 100;
/** After Enter, how long the rest of a paste of several lines may take to follow. */
const REST_MS = 50;

/** Stop reading, and put the terminal back. */
function rest(input: Keyboard, gone: boolean): void {
  // A terminal that is gone cannot be set back, and says so as an error of its own.
  if (gone) input.on('error', () => {});
  input.setRawMode(false);
  input.pause();
}

/**
 * Throw away what was typed before the question, so that it answers nothing:
 * the Enter that started the command, held a moment too long, goes to a new
 * window that takes the focus. Ctrl-C is heard. Leaves the terminal being
 * read key by key.
 */
function forgetEarlier(input: Keyboard): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      input.off('data', onData);
      input.off('end', onGone);
      input.off('error', onGone);
      if (error) rest(input, true);
      if (error) reject(error);
      else resolve();
    };
    const onData = (chunk: Buffer | string) => {
      if (chunk.includes('\u0003')) return finish(new Interrupted('interrupted'));
      timer.refresh();
    };
    const onGone = () => finish(new Interrupted('the terminal is gone'));
    const timer = setTimeout(finish, QUIET_MS);
    input.once('end', onGone);
    input.once('error', onGone);
    input.setRawMode(true);
    input.on('data', onData);
    input.resume();
  });
}

/** What some terminals put around a paste. */
const PASTE_MARKS = ['\u001b[200~', '\u001b[201~'];
/** Shift+Insert, as a terminal that does not paste on it sends it. */
const SHIFT_INSERT = '\u001b[2;2~';

/**
 * Ask for a secret. Nothing typed is shown, and the answer is not kept
 * anywhere by this function. Rejects with `Unanswered` for what is no
 * answer, and the caller asks again.
 *
 * A paste comes as keys do, in one piece or in several. A line break at its
 * end is the Enter. With one in its middle none of it is an answer: the
 * first line alone would be another passphrase than the person means, and
 * the rest would answer the next question.
 */
export async function readSecret(question: string, input: Keyboard = process.stdin, output: NodeJS.WritableStream = process.stderr): Promise<string> {
  await forgetEarlier(input);
  return new Promise((resolve, reject) => {
    // A letter may be cut in two between one chunk and the next.
    const decoder = new StringDecoder('utf8');
    let typed = '';
    /** The beginning of a paste mark, when a chunk ends in one. */
    let cut = '';
    /** Set by Enter. What follows at once is the rest of a paste. */
    let entered: NodeJS.Timeout | undefined;
    const finish = (error?: Error) => {
      clearTimeout(entered);
      input.off('data', onData);
      input.off('end', onGone);
      input.off('error', onGone);
      rest(input, error instanceof Interrupted);
      output.write('\n');
      if (error) reject(error);
      else resolve(typed);
    };
    const onData = (chunk: Buffer | string) => {
      let text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
      if (PASTE_MARKS.some((mark) => (cut + text).startsWith(mark))) text = cut + text;
      cut = '';
      if (text.includes('\u0003')) return finish(new Interrupted('interrupted'));
      // Said at the key, with no Enter waited for.
      if (text.includes('\u0016') || text.includes(SHIFT_INSERT)) return finish(new Unanswered(NO_PASTE));
      const last = text.lastIndexOf('\u001b');
      if (last >= 0 && PASTE_MARKS.some((mark) => mark.startsWith(text.slice(last)))) {
        cut = text.slice(last);
        text = text.slice(0, last);
      }
      // An arrow key or the like is not part of a passphrase, and nor is a mark around a paste. What follows them is.
      text = text.replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|O.|[^[O])?/gu, '');
      for (const char of text) {
        if (char === '\r' || char === '\n' || char === '\u0004') entered ??= setTimeout(finish, REST_MS);
        else if (entered) return finish(new Unanswered(NOT_ONE_LINE));
        else if (char === '\u007f' || char === '\b') typed = [...typed].slice(0, -1).join('');
        else if (char >= ' ') typed += char;
      }
    };
    // Closed while it waits: nobody is there to type, and nobody can come back to this prompt.
    const onGone = () => finish(entered ? undefined : new Interrupted('the terminal is gone'));
    input.once('end', onGone);
    input.once('error', onGone);
    input.on('data', onData);
    output.write(`${TO_PASTE === undefined ? '' : `${TO_PASTE}\n`}${question}`);
  });
}

/** Ask for a line that may be shown as it is typed. Rejects as `readSecret` does when nobody will answer. */
export async function readLine(question: string, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stderr): Promise<string> {
  // An Enter from before the question would take a rule that nobody has read.
  if ((input as Partial<NodeJS.ReadStream>).isTTY) {
    await forgetEarlier(input as Keyboard);
    rest(input as Keyboard, false);
  }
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
