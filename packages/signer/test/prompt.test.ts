/**
 * The prompt for a passphrase, key by key, as a terminal sends them: pastes,
 * keys that mean something else, and keys from before the question.
 *
 * The keyboard is a stream that says it is a terminal. What a console window
 * of Windows' own does with Ctrl+V and a right click is not shown here: that
 * was tried by hand, or is still to be.
 */
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { answered, Interrupted, NO_PASTE, NOT_ONE_LINE, NOTHING_TYPED, readLine, readSecret, TO_PASTE, Unanswered } from '../src/prompt.ts';

const SOON = { timeout: 60_000 };
const LONG = 'heron lantern otter, made up';
const after = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function keyboard() {
  const input = Object.assign(new PassThrough(), { isTTY: true, raw: false, setRawMode: (on: boolean) => (input.raw = on) });
  const output = new PassThrough();
  let shown = '';
  output.on('data', (chunk) => (shown += chunk));
  return {
    input, output,
    shown: () => shown,
    /** Wait for the question to be there this many times, then send these chunks, each by itself. */
    async type(chunks: Array<string | Buffer>, times = 1) {
      const end = Date.now() + 20_000;
      while (shown.split('? ').length - 1 < times) {
        if (Date.now() > end) assert.fail(`it was not asked ${times} times. Shown: ${JSON.stringify(shown)}`);
        await after(5);
      }
      for (const chunk of chunks) {
        input.write(chunk);
        await after(1);
      }
    },
  };
}

/** One question, and what these chunks answer it with. */
async function asked(...chunks: Array<string | Buffer>): Promise<string> {
  const k = keyboard();
  const answer = readSecret('? ', k.input, k.output);
  void k.type(chunks);
  const typed = await answer.finally(() => assert.equal(k.input.raw, false, 'the terminal was not put back'));
  assert.equal(k.shown(), `${TO_PASTE === undefined ? '' : `${TO_PASTE}\n`}? \n`);
  return typed;
}

test('typed key by key, and pasted in one piece or several, with or without a line break at the end', SOON, async () => {
  assert.equal(await asked(...LONG, '\r'), LONG);
  for (const end of ['\r', '\n', '\r\n']) assert.equal(await asked(LONG + end), LONG);
  assert.equal(await asked(LONG, '\r'), LONG);
  assert.equal(await asked(LONG.slice(0, 9), LONG.slice(9), '\r', '\n'), LONG);
  assert.equal(await asked('ab', '\u007f', 'c\bd', '\r'), 'ad');
});

test('the marks some terminals put around a paste are not part of it, cut in two or not', SOON, async () => {
  const pasted = `\u001b[200~${LONG}\u001b[201~`;
  assert.equal(await asked(pasted, '\r'), LONG);
  assert.equal(await asked(`${pasted}\r`), LONG);
  assert.equal(await asked(`\u001b[200~${LONG}\r\u001b[201~`), LONG);
  for (let at = 1; at < pasted.length; at++) assert.equal(await asked(pasted.slice(0, at), pasted.slice(at), '\r'), LONG, `cut at ${at}`);
});

test('a letter that is not ASCII, cut between two pieces', SOON, async () => {
  const word = 'ሽመላ ና otter 🦦 été';
  const bytes = Buffer.from(`${word}\r`);
  for (let at = 1; at < bytes.length; at++) assert.equal(await asked(bytes.subarray(0, at), bytes.subarray(at)), word, `cut at byte ${at}`);
});

test('arrow keys and the like are left out, and what follows them is not', SOON, async () => {
  assert.equal(await asked('ab', '\u001b[D', '\u001b[1;5C', '\u001bOP', '\u001b', 'cd', '\u001b[3~e', '\r'), 'abcde');
});

test('more than one line is no answer, in one piece or several, and none of it reaches the next question', SOON, async () => {
  for (const chunks of [[`${LONG}\r${LONG}\r`], [`${LONG}\n`, `${LONG}\n`], [`\r\n${LONG}`], [`\u001b[200~${LONG}\n${LONG}\u001b[201~`, '\r']]) {
    const k = keyboard();
    const first = readSecret('? ', k.input, k.output);
    void k.type(chunks);
    await assert.rejects(first, (error: Error) => error instanceof Unanswered && error.message === NOT_ONE_LINE);
    const next = readSecret('? ', k.input, k.output);
    void k.type(['the next', '\r'], 2);
    assert.equal(await next, 'the next');
    assert.ok(!k.shown().includes(LONG));
  }
});

test('Ctrl+V and Shift+Insert that the terminal passes on: that they do not paste is said at once, with no Enter, and it is asked again', SOON, async () => {
  for (const key of ['\u0016', '\u001b[2;2~', 'ab\u0016\r']) {
    const k = keyboard();
    const said: string[] = [];
    const answer = answered((question) => readSecret(question, k.input, k.output), (why) => said.push(why), '? ');
    await k.type([key]);
    await k.type([`${LONG}\r`], 2);
    assert.equal(await answer, LONG);
    assert.deepEqual(said, [NO_PASTE]);
  }
  // On Windows the way that does paste is on the line above every question.
  assert.match(TO_PASTE ?? NO_PASTE, process.platform === 'win32' ? /right-click in the window/ : /Cmd\+V.*Ctrl\+Shift\+V/);
});

test('Enter alone: nothing was typed, which is said, and it is asked again', SOON, async () => {
  const k = keyboard();
  const said: string[] = [];
  const answer = answered((question) => readSecret(question, k.input, k.output), (why) => said.push(why), '? ');
  await k.type(['\r']);
  await k.type(['\r'], 2);
  await k.type([`${LONG}\r`], 3);
  assert.equal(await answer, LONG);
  assert.deepEqual(said, [NOTHING_TYPED, NOTHING_TYPED]);
});

test('keys from before the question answer nothing, held down or not, at either kind of question', SOON, async () => {
  for (const read of [readSecret, readLine] as const) {
    const k = keyboard();
    k.input.write('typed too early\r');
    let held = true;
    const holding = (async () => {
      while (held) {
        k.input.write('\r');
        await after(30);
      }
    })();
    const answer = read('? ', k.input as never, k.output);
    void answer.catch(() => {});
    await after(400);
    const early = k.shown();
    held = false;
    await holding;
    assert.equal(early, '', 'it asked while a key was held down');
    await k.type([`${LONG}\r`]);
    assert.equal(await answer, LONG);
  }
});

test('Ctrl-C and a terminal that goes away end it, before the question, at it, and between two pieces', SOON, async () => {
  for (const leave of [(k: ReturnType<typeof keyboard>) => k.input.write('\u0003'), (k: ReturnType<typeof keyboard>) => k.input.end()]) {
    for (const read of [readSecret, readLine] as const) {
      const early = keyboard();
      leave(early);
      await assert.rejects(read('? ', early.input as never, early.output), Interrupted);
    }
    const k = keyboard();
    const answer = readSecret('? ', k.input, k.output);
    await k.type(['half of it']);
    leave(k);
    await assert.rejects(answer, Interrupted);
    assert.equal(k.input.raw, false);
  }
  // Enter was pressed, and then the terminal went: what was typed was meant.
  const k = keyboard();
  const answer = readSecret('? ', k.input, k.output);
  await k.type([`${LONG}\r`]);
  k.input.end();
  assert.equal(await answer, LONG);
});
