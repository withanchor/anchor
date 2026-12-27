/** Write a file whole or not at all: under another name, onto the disk, and then to its own name. */
import { closeSync, existsSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { Stop } from './rule-terms.ts';

/** Added to a file's name while it is written. */
export const UNFINISHED = '.unfinished';

/** A file already at that name is never replaced: then it stops, and `next` is what to do. */
export function writeWhole(path: string, text: string, next: string): void {
  const unfinished = `${path}${UNFINISHED}`;
  try {
    const fd = openSync(unfinished, 'w');
    try {
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (existsSync(path)) throw new Stop(`${path} was made in the meantime, and is never replaced. ${next}`);
    renameSync(unfinished, path);
  } catch (error) {
    rmSync(unfinished, { force: true });
    throw error;
  }
}
