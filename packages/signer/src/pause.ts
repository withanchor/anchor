/**
 * The pause: a switch that stops the signer from signing anything.
 *
 * Pausing takes nobody's permission. Whoever can reach the signer can pause
 * it, an agent included: a pause only ever stops money, and the worst an
 * unwanted one does is make a person lift it.
 *
 * Lifting it takes the rule key. A pause is lifted by a statement that names
 * that one pause and is signed with the key rules are signed with, so it is
 * made where a rule is made: by a person at a terminal who types the rule
 * passphrase. Whoever cannot sign a rule cannot lift a pause. Each pause has
 * an id of its own, so a statement that lifted one pause lifts no other.
 *
 * A running signer holds the pause in memory: nothing done to a file lifts
 * it. It is also written to a file beside the keystore, so that a signer
 * that is stopped and started again starts paused. That file is what a
 * restart goes by, and it is not sealed: whoever can delete files in the
 * signer's own folder can make the NEXT start an unpaused one. They cannot
 * lift the pause of a signer that is running. The start says whether it is
 * paused, for the person starting it to read.
 */
import { randomUUID, sign, verify, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const PAUSE_FILE = 'paused.json';

/** One pause: its own id, and when it began. */
export interface Pause {
  id: string;
  at: string;
}

/** A person's word that one pause is over. */
export interface Resume {
  /** The id of the pause this lifts, and of no other. */
  pauseId: string;
  resumedAt: string;
}

export interface SignedResume {
  resume: Resume;
  /** Base64 Ed25519 signature over the statement's bytes: a fixed first line, then its fields with keys sorted. */
  signature: string;
}

/**
 * The first line of what is signed. A rule's bytes begin with `{` and an
 * approval's with a line of its own, so a signature over either can never
 * stand as one over this, or the other way round.
 */
const RESUME_FIRST_LINE = 'anchor resume v1\n';

const PAUSE_ID = /^pause_[0-9a-f-]{36}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

function resumeBytes(resume: Resume): Buffer {
  return Buffer.concat([Buffer.from(RESUME_FIRST_LINE), Buffer.from(JSON.stringify({ pauseId: resume.pauseId, resumedAt: resume.resumedAt }))]);
}

/** Sign the statement that lifts one pause. The key is the one rules are signed with. */
export function signResume(resume: Resume, ruleKey: KeyObject): SignedResume {
  return { resume, signature: sign(null, resumeBytes(resume), ruleKey).toString('base64') };
}

const isPause = (value: unknown): value is Pause =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as Pause).id === 'string' &&
  PAUSE_ID.test((value as Pause).id) &&
  typeof (value as Pause).at === 'string' &&
  // Exactly the form this writes: it is shown at a terminal, and nothing else belongs there.
  ISO_TIME.test((value as Pause).at) &&
  !Number.isNaN(Date.parse((value as Pause).at));

/**
 * The pause a file records, or undefined if the file is not there. A file
 * that is there and cannot be read as a pause is still a pause: it is given
 * an id of its own, so that it can be lifted like any other.
 */
export function readPauseFile(file: string, now: Date = new Date()): Pause | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const stated: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (isPause(stated)) return { id: stated.id, at: stated.at };
  } catch {
    // Not a pause as this writes one. It is there, and that is what counts.
  }
  return { id: `pause_${randomUUID()}`, at: now.toISOString() };
}

/** Write a pause to its file, for a signer that is not running to find when it starts. Never over one that is there. */
export function writePauseFile(file: string, now: Date = new Date()): Pause {
  const held = readPauseFile(file, now);
  if (held) return held;
  const pause: Pause = { id: `pause_${randomUUID()}`, at: now.toISOString() };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(pause) + '\n');
  return pause;
}

export type ResumeAnswer = { resumed: true; pause: Pause } | { resumed: false; reason: string };

export class PauseSwitch {
  private held?: Pause;
  private readonly file?: string;

  /** `file`: where the pause is kept between runs. Without one, it lasts as long as this object. */
  constructor(file?: string, now: Date = new Date()) {
    this.file = file;
    this.held = file === undefined ? undefined : readPauseFile(file, now);
    // A file that could not be read as a pause is put right, so that what is lifted later is what is on disk.
    if (this.held && file !== undefined) this.write(this.held);
  }

  /** The pause in force, if there is one. */
  get current(): Pause | undefined {
    return this.held;
  }

  private write(pause: Pause): boolean {
    if (this.file === undefined) return true;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file, JSON.stringify(pause) + '\n');
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Pause. Asking again while paused changes nothing and answers with the
   * pause in force. `kept` is false when the pause could not be written to
   * its file: it holds for as long as this signer runs, and a restart would
   * not know of it.
   */
  pause(now: Date): { pause: Pause; kept: boolean; already: boolean } {
    if (this.held) return { pause: this.held, kept: true, already: true };
    this.held = { id: `pause_${randomUUID()}`, at: now.toISOString() };
    return { pause: this.held, kept: this.write(this.held), already: false };
  }

  /**
   * Lift the pause in force, on a statement signed by the pinned key that
   * names it. It takes whatever it is handed and never throws.
   */
  resume(signed: unknown, pinned: KeyObject): ResumeAnswer {
    const no = (reason: string): ResumeAnswer => ({ resumed: false, reason });
    const held = this.held;
    if (!held) return no('the signer is not paused');
    if (typeof signed !== 'object' || signed === null || Array.isArray(signed)) return no('that is not a signed statement');
    const { resume, signature } = signed as { resume?: unknown; signature?: unknown };
    if (typeof resume !== 'object' || resume === null || typeof signature !== 'string' || signature.length > 1000) return no('that is not a signed statement');
    const { pauseId, resumedAt } = resume as Record<string, unknown>;
    if (typeof pauseId !== 'string' || pauseId.length > 100 || typeof resumedAt !== 'string' || resumedAt.length > 40) return no('that is not a signed statement');

    // The signature first, so that nothing is said about a statement nobody signed.
    let ok = false;
    try {
      ok = verify(null, resumeBytes({ pauseId, resumedAt }), pinned, Buffer.from(signature, 'base64'));
    } catch {
      ok = false;
    }
    if (!ok) return no('the statement is not signed by the key this signer obeys');
    if (pauseId !== held.id) return no('the statement lifts another pause than the one in force');

    this.held = undefined;
    if (this.file !== undefined) {
      try {
        rmSync(this.file, { force: true });
      } catch {
        // Left on disk, the next start is a paused one: the safe way to be wrong.
      }
    }
    return { resumed: true, pause: held };
  }
}
