/**
 * For the tests of the entry file's Node check: the command started as a
 * process that is told which Node it runs on.
 *
 * The tests run on a Node that is new enough, so an older one is stated: a
 * module loaded before the entry file changes what `process.versions.node`
 * says, and nothing else. The entry file is the real one, whole.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const PACKAGE = join(import.meta.dirname, '..');

/** The oldest Node the command's own package.json allows, as "22.18". */
export const NEEDED = /^>=(\d+\.\d+)$/.exec((JSON.parse(readFileSync(join(PACKAGE, 'package.json'), 'utf8')) as { engines: { node: string } }).engines.node)![1]!;

/** The one sentence a person on an older Node is given. */
export const tooOld = (found: string): string =>
  `withanchor: this is Node ${found}, and Anchor needs Node ${NEEDED} or newer; get it from https://nodejs.org and run this again`;

/** A module as a `data:` address, for `--import`. */
export const moduleOf = (code: string): string => `data:text/javascript,${encodeURIComponent(code)}`;

/** The options that make a Node process say it is `version`. */
export const statedNode = (version: string): string[] => ['--import', moduleOf(`Object.defineProperty(process.versions, 'node', { value: ${JSON.stringify(version)} });`)];

/** Run an entry file with these arguments, on a Node that says it is `version`. */
export function startedOn(version: string, main: string, args: string[], before: string[] = []): { status: number | null; stdout: string; stderr: string } {
  const run = spawnSync(process.execPath, [...statedNode(version), ...before, main, ...args], { encoding: 'utf8', timeout: 60000 });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}
