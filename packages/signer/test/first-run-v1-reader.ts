/**
 * What reads the note of a setup that stopped, as it was at 827e700, before
 * there was a note for two rules. Copied, not imported: it stands for a copy
 * of Anchor from then, which reads what this one writes. It is not to follow
 * a change in `first-run.ts`.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { Stop } from '../src/errors.ts';

export interface FirstRunPaths {
  dir: string;
  note: string;
  ruleKey: string;
  keystore: string;
  count: string;
  rule: string;
  publicKey: string;
}

const NOTE_KIND = 'setup-under-way/v1';
const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/** What the note says: when, and what the files it is about to write hold, so that no other file is ever taken for one of them. It names no path. */
interface Note {
  started: string;
  files: { ruleKey?: string; keystore: string; rule: string; publicKey: string };
}

function readNote(path: string): Note {
  try {
    const { setup, started, files } = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    const { ruleKey, keystore, rule, publicKey } = files as Record<string, unknown>;
    const isHash = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
    if (setup !== NOTE_KIND || typeof started !== 'string' || Number.isNaN(Date.parse(started)) || !(ruleKey === undefined || isHash(ruleKey)) || !isHash(keystore) || !isHash(rule) || !isHash(publicKey)) throw new Error();
    return { started: new Date(started).toISOString(), files: { ...(ruleKey === undefined ? {} : { ruleKey }), keystore, rule, publicKey } };
  } catch {
    throw new Stop(`${path} says that a setup is under way and cannot be read. Nothing was moved. If no setup of yours stopped part-way, remove that file yourself; if one did, move what is in the folder away yourself`);
  }
}

/** What a setup that stopped left behind. */
export interface Leftovers {
  started: string;
  /** Whole paths, in the order they are moved: the note is the last. */
  files: string[];
}

/**
 * The files the setup that stopped here wrote, and no others. Each is known
 * by what it holds: a file that is not what the note says it wrote is
 * somebody's own, and then nothing is moved at all. The note is a file that
 * anybody could have written, so no path is ever taken from it.
 */
export function leftovers(paths: FirstRunPaths): Leftovers {
  const note = readNote(paths.note);
  const files: string[] = [];
  const unfinished = (path: string) => {
    if (!existsSync(dirname(path))) return;
    const start = `${basename(path)}.`;
    for (const name of readdirSync(dirname(path))) if (name.startsWith(start) && /^[0-9a-f]{16}\.unfinished$/.test(name.slice(start.length))) files.push(join(dirname(path), name));
  };
  const written = (path: string, hash: string | undefined) => {
    unfinished(path);
    // No hash: the rule key was there before that setup, and stays.
    if (hash === undefined || !existsSync(path)) return;
    if (sha256(readFileSync(path)) !== hash) throw new Stop(`${path} is not what the setup that stopped wrote, so nothing was moved. Move it away yourself if it is not wanted, or remove ${paths.note} if no setup of yours stopped`);
    files.push(path);
  };
  written(paths.ruleKey, note.files.ruleKey);
  written(paths.keystore, note.files.keystore);
  unfinished(paths.count);
  if (existsSync(paths.count)) files.push(paths.count);
  written(paths.rule, note.files.rule);
  written(paths.publicKey, note.files.publicKey);
  unfinished(paths.note);
  files.push(paths.note);
  return { started: note.started, files };
}
