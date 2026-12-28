/**
 * The passphrase of a wallet for real funds, typed once more from where the
 * person saved it, before they are told where to send money.
 *
 * Money sent to a wallet whose passphrase is lost is gone. A new passphrase
 * typed twice shows that it was typed the same way twice, and not that it
 * was kept. So `withanchor setup --real-funds` has it typed a third time,
 * from the place it was saved in, and shows the wallet's address only then.
 * It is checked against the sealed keystore on the disk.
 *
 * That it was done is noted in a file beside the keystore, so that a run
 * that stopped before it asks again. The file holds the wallet's address,
 * the rule key's fingerprint and a hash of the keystore's file, and no
 * secret. It is not sealed: whoever can write in that folder can write one
 * and keep the question from being asked. It is a guard against a mistake
 * and holds no money back. A note that is missing, that cannot be read, or
 * that is for another keystore is no note.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Stop } from './errors.ts';
import { KEYSTORE_FILE } from './first-run.ts';
import { openKeystore, type OpenKeystore } from './keystore.ts';
import { answered } from './prompt.ts';
import { readSealed, SealError } from './seal.ts';

export const SAVED_FILE = 'passphrase-saved.json';

/** How often a person may type it before the command ends. */
const TRIES = 3;

/** What a note says of the keystore in this folder. */
function noteFor(dir: string): { version: 1; wallet: string; ruleKey: string; keystore: string } {
  const path = join(dir, KEYSTORE_FILE);
  const { about } = readSealed(path);
  return { version: 1, wallet: String(about.address), ruleKey: String(about.ruleKey), keystore: createHash('sha256').update(readFileSync(path)).digest('hex') };
}

/** Whether the passphrase of the keystore in this folder was typed from where it was saved, as far as the note says. */
export function passphraseSaved(dir: string): boolean {
  try {
    const note = JSON.parse(readFileSync(join(dir, SAVED_FILE), 'utf8')) as Record<string, unknown> | null;
    return Object.entries(noteFor(dir)).every(([name, value]) => note?.[name] === value);
  } catch {
    return false;
  }
}

/** What the person is told first. `what` names the passphrase. */
export const saveLines = (what: string): string[] => [
  `Without the ${what}, the money sent to this wallet cannot be`,
  'recovered by anyone. Save it now: in a password manager, or on paper.',
  'Then type it once more, from where you saved it. The address to send money',
  'to is shown after that.',
];

/**
 * Ask for it, check it against the sealed keystore, and note that it was
 * right. Throws `Stop` when it was not: the address is then not to be shown.
 * Enter alone is no try. `empty` empties a window of the signer's own, so
 * that the question stays in sight.
 */
export async function typedFromSaved(dir: string, what: string, io: { out(line: string): void; secret(question: string): Promise<string> }, empty?: () => void, now: Date = new Date()): Promise<OpenKeystore> {
  const sealed = readSealed(join(dir, KEYSTORE_FILE));
  const tell = () => {
    for (const line of [...saveLines(what), '']) io.out(line);
  };
  const say = (why: string) => {
    if (empty) {
      empty();
      tell();
    }
    io.out(why);
  };
  tell();
  for (let left = TRIES - 1; left >= 0; left--) {
    const typed = await answered((question) => io.secret(question), say, `The ${what}, from where you saved it (nothing is shown): `);
    let open: OpenKeystore;
    try {
      open = openKeystore(sealed, typed);
    } catch (error) {
      if (!(error instanceof SealError)) throw error;
      if (left > 0) say('That does not open your wallet. Try again.');
      continue;
    }
    try {
      writeFileSync(join(dir, SAVED_FILE), `${JSON.stringify({ ...noteFor(dir), at: now.toISOString() })}\n`, { mode: 0o600 });
    } catch {
      io.out(`That it was right could not be noted (${join(dir, SAVED_FILE)}), so the next run of setup asks it again.`);
    }
    return open;
  }
  const again = `npx @withanchor/cli setup --real-funds --dir "${resolve(dir)}"`;
  throw new Stop(
    `that does not open your wallet, so its address is not shown. Send nothing to it. If you find the passphrase, run this and type it then: ${again}. ` +
      'To start over with a new wallet, move that folder away yourself and run the same. Keep the folder if anything was ever sent to its wallet',
  );
}
