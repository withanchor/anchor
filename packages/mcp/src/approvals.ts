/**
 * Where a person's approvals are found: a folder beside the signed rule.
 *
 * A rule may ask for a person's approval above a set amount. The person
 * gives it at a terminal with `withanchor approve`, which writes one small file
 * here for one payment, signed with the key the rule is signed with. The
 * payment server reads the folder before it pays and hands what it finds to
 * the engine, which uses the one that fits the payment exactly, if any.
 *
 * Nothing here is a control. A file in this folder allows nothing by being
 * there: the engine checks its signature, what it is for, its time and
 * whether it has been used, and the signer checks all of that again with a
 * key and a count this process cannot reach. So the folder may hold
 * anything, and anyone who can write to the project may write to it. What
 * they cannot do is sign.
 *
 * The server never writes here and never removes a file.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Payment, SignedApproval } from '@withanchor/core';
import { EMPTY_BODY_SHA256, requestOf } from './request.ts';

/** The folder's name. It sits beside the signed rule: `.anchor/approvals/` for a rule in `.anchor/policy.json`. */
export const APPROVALS_FOLDER = 'approvals';

/** No approval is anywhere near this size. A larger file is not read. */
const LARGEST_FILE = 16 * 1024;
/** The newest this many files are looked at. An approval lasts minutes, so an old one is of no use anyway. */
const MOST_FILES = 200;

/** Stands, in a command a person is to run, for the file that holds the body of the POST they approve. */
export const BODY_FILE = 'FILE';

/** Whether approving this payment takes the body it was refused for: it was for a POST that had one. */
export function needsBody(payment: Payment): boolean {
  const request = requestOf(payment);
  return request?.method === 'POST' && request.bodySha256 !== EMPTY_BODY_SHA256;
}

/**
 * The command a person runs to approve a refused payment. The ledger has
 * the hash of a body and never the body, so for a POST with one the person
 * names a file that holds it. `file` is that file, where it is known.
 */
export const approveCommand = (payment: Payment, file: string = BODY_FILE): string => `npx @withanchor/cli approve ${payment.id}${needsBody(payment) ? ` --data-file ${file}` : ''}`;

/** Where the approvals for the rule in `policyFile` are kept. */
export function approvalsDir(policyFile: string): string {
  return join(dirname(resolve(policyFile)), APPROVALS_FOLDER);
}

/**
 * Every signed approval in the folder that can be read, newest first. A
 * folder that is not there holds none. A file that is not an approval is
 * passed over. Never throws: that an approval could not be read is the same,
 * to a payment, as there being none.
 */
export function readApprovals(dir: string): SignedApproval[] {
  let files: Array<{ path: string; at: number }>;
  try {
    files = readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .flatMap((name) => {
        try {
          const path = join(dir, name);
          const stat = statSync(path);
          return stat.isFile() && stat.size <= LARGEST_FILE ? [{ path, at: stat.mtimeMs }] : [];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
  const found: SignedApproval[] = [];
  for (const { path } of files.sort((a, b) => b.at - a.at).slice(0, MOST_FILES)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as { approval?: unknown; signature?: unknown } | null;
      if (typeof parsed === 'object' && parsed !== null && typeof parsed.approval === 'object' && parsed.approval !== null && typeof parsed.signature === 'string') {
        found.push(parsed as SignedApproval);
      }
    } catch {
      // Not an approval. Nothing depends on it.
    }
  }
  return found;
}
