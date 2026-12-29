/**
 * `withanchor approve <payment id>`: a person's yes to one payment.
 *
 *   withanchor approve 3f0c6a1e-...            the id a refused payment was given
 *   withanchor approve 3f0c6a1e-... --data-file body.json
 *                                              and for a POST, the body it was refused for
 *
 * A rule may say `approveAbove`: above that amount it pays nothing on its
 * own. Such a payment is refused and recorded, and the refusal names this
 * command with the payment's id. Run here, the command reads that payment
 * from the ledger, shows what would be paid, to whom and for what, and asks
 * for the rule passphrase. With it, it signs an approval for exactly that
 * payment, with the key the rule is signed with, and writes it beside the
 * rule. The next time the same thing is asked for at the same price, it is
 * paid, once.
 *
 * It needs a person at a terminal, as signing a rule does. The passphrase
 * is typed there, and no option, environment variable or file supplies one.
 * So whoever can run this command and read every file it leaves, and cannot
 * type the passphrase, cannot approve a payment.
 *
 * What is shown comes from the ledger, which the payment server wrote. It
 * is what will be signed. Read it before typing anything.
 *
 * With settings for two networks the payment is found in the ledger that
 * holds it, and that decides the rest: the rule it was refused under, the
 * token, and the folder the approval goes to, beside that rule. An approval
 * names its network, so it is good on no other.
 *
 * For a POST the approval names the body too, by its SHA-256. The ledger has
 * that hash and never the body, so the person names a file that holds it. The
 * file is hashed first. One that is not the body, to the byte, is not shown
 * and nothing is signed. The body itself is shown at the terminal, and is
 * written nowhere: not in the approval, and not in anything printed to an
 * output that could be a file.
 *
 * It sends nothing and pays nothing. It writes one file.
 *
 *   exit 0   the approval is written
 *   exit 1   this payment cannot be approved, or the key did not open
 *   exit 2   the command or the settings could not be used, or there is
 *            nobody at a terminal to ask
 */
import { createHash, createPublicKey, randomUUID, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { findSettings, SettingsNotFound, SettingsRefused } from './settings.ts';
import {
  approvalSeconds,
  checkRealFunds,
  decimalFromUnits,
  evaluate,
  Ledger,
  PolicyNotUsable,
  readPublicKey,
  readSignedPolicy,
  signApproval,
  verifyApproval,
  verifyPolicy,
  type Approval,
  type Payment,
} from '@withanchor/core';
import { approvalsDir, ConfigError, heldElsewhere, HOME, loadConfig, needsBody, requestOf } from '@withanchor/mcp';
import { fingerprintOf, openRuleKey, readSealed, SealError } from '@withanchor/signer';
import { isTransferResource } from '@withanchor/x402';
import { bodyFromFile, CallRefused } from './call.ts';
import { networkHolding, networksMeant, WhichNetwork } from './networks.ts';
import { defaultSealedKey, type PolicyIo } from './policy.ts';

export interface ApproveIo extends PolicyIo {
  /** The folder the command was run in. */
  cwd: string;
  /** For tests: the folder the ledgers of the networks with real funds are kept in. Left out, the payment server's. */
  fundsHome?: string;
}

const USAGE = `usage: withanchor approve <payment id> [--env <settings file> | --profile <name>] [--data-file <file>] [--signing-key <sealed file>] [--network <name>]
  <payment id>   the id of a payment that was refused for want of an approval.
                 The refusal gives it, and so does the ledger.
  --data-file    for a POST with a body: a file that holds that body exactly.
                 It is shown to you, and the approval is for it and no other
  --env          the settings file the payment server reads, by path. Or --profile <name>: a profile in your own state folder.
                 With neither: ./.env if it is the payment server's settings, then your default profile, "test"
  --signing-key  the sealed key rules are signed with. Default: the one in
                 your own state folder, where "withanchor policy create" keeps it
  --network      with settings for two networks, the one the payment is on.
                 Without it the payment is looked for in both ledgers
Shows the payment, asks for the rule passphrase, and writes an approval for
that one payment beside the rule. It needs a person at a terminal: the
passphrase is typed there, and no option takes one. Nothing is paid by this
command; the payment is made when it is next asked for.`;

/** Bad input from whoever ran the command. The message is safe to print. */
class Usage extends Error {}
/** The command cannot go on. Exit code 1. The message is safe to print. */
class Stop extends Error {}

/** Text from a file, as it may be shown at a terminal: nothing in it that a terminal would act on. */
const plain = (text: string, longest = 300): string => text.slice(0, longest).replace(/[^\x20-\x7e]/g, '?') + (text.length > longest ? '...' : '');

/** The most of a body that is shown: characters, and lines. The rest is in the file. */
const SHOWN_CHARACTERS = 2000;
const SHOWN_LINES = 40;
/** Columns. With the margin and the mark in front, a line fits a terminal 80 wide: one that wrapped would go on in a row with no mark. */
const LINE_WIDTH = 60;
/** The columns a piece takes. A letter from U+1100 on may be drawn two wide, so each is counted as two. */
const columns = (text: string): number => [...text].reduce((sum, letter) => sum + (letter.codePointAt(0)! >= 0x1100 ? 2 : 1), 0);

/**
 * A body, as lines for a person to read at a terminal. Each is marked and
 * short, so that nothing in a body can stand as a line of the command's own.
 * Letters of any script are shown. What a terminal would act on, and what a
 * reader would not see, is spelled out as its number.
 */
export function bodyShown(body: Uint8Array): string[] {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
  } catch {
    return ['It is not text, so only its size is shown.'];
  }
  const lines: string[] = [];
  let line = '';
  let width = 0;
  let shownBytes = 0;
  let characters = 0;
  const end = () => {
    lines.push(`| ${line}`);
    line = '';
    width = 0;
  };
  for (const [part] of text.matchAll(/\r\n|[^]/gu)) {
    if (characters >= SHOWN_CHARACTERS || lines.length >= SHOWN_LINES) break;
    characters += 1;
    shownBytes += Buffer.byteLength(part);
    if (part === '\n' || part === '\r\n') {
      end();
      continue;
    }
    const seen = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(part) ? `\\u{${part.codePointAt(0)!.toString(16)}}` : part;
    if (width + columns(seen) > LINE_WIDTH) end();
    line += seen;
    width += columns(seen);
  }
  if (line !== '') end();
  const rest = body.byteLength - shownBytes;
  if (rest > 0) lines.push(`${rest} more byte${rest === 1 ? ' is' : 's are'} not shown. Read the file before you approve.`);
  return lines;
}

function lasting(seconds: number): string {
  if (seconds % 3600 === 0) return `${seconds / 3600} h`;
  if (seconds % 60 === 0) return `${seconds / 60} min`;
  return `${seconds} s`;
}

const bytesOf = (body: Uint8Array): string => `${body.byteLength} byte${body.byteLength === 1 ? '' : 's'}`;

/** Run `withanchor approve ...`. Returns the exit code. */
export async function runApprove(args: string[], io: ApproveIo): Promise<number> {
  try {
    return await approve(args, io);
  } catch (error) {
    if (error instanceof Usage || error instanceof SettingsNotFound) {
      io.err(`approve: ${error.message}`);
      io.err(USAGE);
      return 2;
    }
    if (error instanceof ConfigError || error instanceof SettingsRefused) {
      io.err(`approve: ${error.message}`);
      return 2;
    }
    if (error instanceof WhichNetwork) {
      io.err(`approve: ${error.message}. Nothing was approved`);
      return error.code;
    }
    // A sealed file that does not open says so in words of its own, which name the file and nothing from it.
    if (error instanceof Stop || error instanceof PolicyNotUsable || error instanceof SealError) {
      io.err(`approve: ${error.message}`);
      return 1;
    }
    throw error;
  }
}

async function approve(args: string[], io: ApproveIo): Promise<number> {
  const positional: string[] = [];
  const options = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const equals = arg.indexOf('=');
    const name = equals < 0 ? arg : arg.slice(0, equals);
    if (name !== '--env' && name !== '--profile' && name !== '--signing-key' && name !== '--data-file' && name !== '--network') throw new Usage(`unknown option ${name.slice(0, 30)}`);
    const value = equals < 0 ? args[++i] : arg.slice(equals + 1);
    if (value === undefined || value === '') throw new Usage(`${name} needs a value`);
    options.set(name, value);
  }
  if (positional.length === 0) throw new Usage('missing the payment id');
  if (positional.length > 1) throw new Usage(`one payment at a time, got ${positional.length}`);
  const paymentId = positional[0]!;
  if (!/^[\x21-\x7e]{1,100}$/.test(paymentId)) throw new Usage('that is not a payment id');

  // An approval takes a person. Nothing is read, asked or written without one.
  if (!io.terminal) {
    io.err('approve: this needs a person at a terminal. The rule passphrase is typed there, and is taken from nowhere else. Nothing was approved');
    return 2;
  }

  // ---- The settings the payment server runs on: which network, which rule, which ledger.
  // Found as every command finds them: the file or profile named, ./.env, then the default profile. The environment wins over the file.
  const settings = loadConfig(findSettings({ env: options.get('--env'), profile: options.get('--profile') }, io).settings, io.fundsHome ?? HOME);
  const here = (path: string) => (isAbsolute(path) ? path : resolve(io.cwd, path));
  const meant = networksMeant(settings, options.get('--network'));
  // Two networks: the ledger that holds the payment says which one this is about, and so which rule. With one there is nothing to choose.
  const config = meant.length === 1 ? meant[0] : networkHolding(meant, paymentId, (payments) => payments.some(({ id }) => id === paymentId), here);
  if (config === undefined) throw new Stop(`neither ledger has a payment ${paymentId}: ${meant.map((one) => `${here(one.ledgerPath)} (${one.network.name})`).join(', ')}`);
  const { network } = config;
  const { token } = network;
  const now = io.now?.() ?? new Date();
  const amount = (units: string) => `${decimalFromUnits(units, token.decimals)} ${token.label}`;

  // ---- The rule, as the server would load it, signed by the key in the public key file.
  const publicKey = readPublicKey(here(config.publicKeyFile));
  const signedPolicy = readSignedPolicy(here(config.policyFile));
  const { policy } = signedPolicy;
  const usable = verifyPolicy(signedPolicy, publicKey, now, 0);
  if (!usable.allowed) throw new Stop(`the rule in ${here(config.policyFile)} cannot be used (${usable.reason}), so an approval under it would pay nothing`);
  if (policy.approveAbove === undefined) throw new Stop(`the rule ${plain(policy.id, 60)} asks for no approval at any amount. There is nothing to approve`);

  // ---- The payment, read from the ledger without opening it for writing.
  const ledgerPath = here(config.ledgerPath);
  if (!existsSync(ledgerPath)) throw new Stop(`the ledger ${ledgerPath} is not there, so there is no payment to approve`);
  const payments: Payment[] = Ledger.read(ledgerPath, network);
  const payment = payments.find((candidate) => candidate.id === paymentId);
  if (!payment) throw new Stop(`the ledger ${ledgerPath} has no payment ${paymentId}`);
  const { request } = payment;
  if (payment.state !== 'rejected') {
    throw new Stop(`payment ${paymentId} is ${payment.state}, not refused. Only a payment that was refused for want of an approval is approved`);
  }
  if (request.resource === undefined) throw new Stop(`payment ${paymentId} does not say what it was for, so an approval cannot name it`);
  // An approval for a POST names its body, by the hash the ledger has of it.
  const asked = requestOf(payment)!;
  if (asked.method !== 'GET' && asked.method !== 'POST') throw new Stop(`payment ${paymentId} was for neither a GET nor a POST, and nothing else is approved`);
  const post = asked.method === 'POST';
  if (post && request.bodySha256 === undefined) throw new Stop(`payment ${paymentId} was for a POST and the ledger does not say with which body, so an approval cannot name it`);
  const file = options.get('--data-file');
  if (!post && file !== undefined) throw new Stop(`payment ${paymentId} was for a GET, which has no body. Leave out --data-file`);
  if (!/^\d+$/.test(request.amount) || BigInt(request.amount) <= BigInt(policy.approveAbove)) {
    throw new Stop(`payment ${paymentId} is for ${amount(request.amount)}, which is not above ${amount(policy.approveAbove)}. It needs no approval: ask again`);
  }
  // Would the approval be what was missing? Every other limit is asked first, as the server asks it,
  // with the rule as it is but for the one line this approval answers.
  const others = payments.filter((other) => other.id !== payment.id);
  const { approveAbove: _answered, ...otherLimits } = policy;
  const { approval: _old, ...wanted } = request;
  // Where funds are real, what the other networks' ledgers hold counts too, as it does for the server.
  let elsewhere: Payment[];
  try {
    elsewhere = heldElsewhere(network, ledgerPath);
  } catch (error) {
    throw new Stop(`what the rule has left is not known, so nothing was approved: the ledgers of the networks with real funds could not be counted (${plain((error as Error).message, 1000)})`);
  }
  const payable = checkRealFunds(network, wanted.asset);
  const within = payable.allowed ? evaluate(otherLimits, wanted, [...others, ...elsewhere]) : payable;
  if (!within.allowed) throw new Stop(`an approval would not get payment ${paymentId} paid: ${within.reason}`);

  // ---- For a POST, the body, from the person's own file. It is the one that was refused, or it is not looked at any further.
  let body: Uint8Array | undefined;
  if (post && file === undefined && needsBody(payment)) {
    throw new Stop(`payment ${paymentId} was for a POST with a body, and you approve that body. The ledger has only its hash, so name a file that holds the body exactly: --data-file <file>`);
  }
  if (post && file !== undefined) {
    try {
      body = bodyFromFile(file, io.cwd);
    } catch (error) {
      if (error instanceof CallRefused) throw new Stop(error.message);
      throw error;
    }
    if (createHash('sha256').update(body).digest('hex') !== asked.bodySha256) {
      throw new Stop(
        `${plain(file)} (${bytesOf(body)}) is not the body payment ${paymentId} was refused for. One byte more or less is another body, and so is a line end that an editor added. Nothing was signed`,
      );
    }
  }

  // ---- What is being approved, for the person to read.
  const seconds = approvalSeconds(policy);
  const expiresAt = new Date(now.getTime() + seconds * 1000);
  const refusedAt = payment.history.at(-1)?.at ?? '';
  io.out('Approve one payment');
  io.out(`  for          ${post ? 'POST ' : ''}${plain(request.resource, 2048)}`);
  if (post) {
    if (body === undefined || body.byteLength === 0) io.out('  body         none');
    else {
      io.out(`  body         ${bytesOf(body)}, from ${plain(file!)}. It is the body that was refused:`);
      // To standard error, which is a terminal here (`io.terminal`): standard output may be a file, and a body may hold a secret.
      for (const line of bodyShown(body)) io.err(`               ${line}`);
    }
  }
  io.out(`  pay          ${amount(request.amount)} (${request.amount} units)`);
  io.out(`  to           ${plain(request.destination)}`);
  io.out(`  on           ${network.name}${network.realFunds ? ', where FUNDS ARE REAL' : ', a test network'}`);
  io.out(`  under rule   ${plain(policy.id, 60)}, version ${policy.version}, which asks for a person above ${amount(policy.approveAbove)}`);
  io.out(`  refused as   payment ${paymentId}${refusedAt ? `, at ${plain(refusedAt, 40)}` : ''}`);
  io.out(`  good for     ${lasting(seconds)}, until ${expiresAt.toISOString()}, and for one payment`);
  if (isTransferResource(request.resource)) {
    io.out('This is a transfer: nothing is bought. The approval is for this amount to this address, recorded as above, and for nothing else.');
  } else {
    io.out('The price is the seller\'s, read when the payment was refused. If it has changed when the payment is asked for again, this approval pays nothing.');
  }

  // ---- The key the rule is signed with, opened with its passphrase.
  const signingKeyPath = options.get('--signing-key') ?? defaultSealedKey(io);
  if (!existsSync(signingKeyPath)) throw new Stop(`the sealed signing key ${signingKeyPath} is not there. It is made by "withanchor policy create"; name another with --signing-key`);
  const sealed = readSealed(signingKeyPath);
  const signingKey: KeyObject = openRuleKey(sealed, await io.secret(`Rule passphrase, to approve this payment (nothing is shown): `));
  if (fingerprintOf(createPublicKey(signingKey)) !== fingerprintOf(publicKey)) {
    throw new Stop(`${signingKeyPath} is not the key this rule was signed with, so an approval signed with it would be refused. Nothing was approved`);
  }

  const approval: Approval = {
    id: `apr_${randomUUID()}`,
    policyId: policy.id,
    policyVersion: policy.version,
    network: network.id,
    resource: request.resource,
    ...(post ? { method: 'POST' as const, bodySha256: asked.bodySha256 } : {}),
    destination: request.destination,
    amount: BigInt(request.amount).toString(),
    asset: request.asset,
    approvedAt: now.toISOString(),
    expiresAt: expiresAt.toISOString(),
  };
  const signed = signApproval(approval, signingKey);
  // What was just made must be what the server will accept. If it is not, say so here and not at the next payment.
  const fits = verifyApproval(signed, publicKey, now, { policy, network: network.id, resource: request.resource, method: request.method, bodySha256: request.bodySha256, destination: request.destination, amount: request.amount, asset: request.asset });
  if (!fits.allowed) throw new Stop(`the approval that was made would be refused (${fits.reason}). Nothing was written`);

  const dir = approvalsDir(here(config.policyFile));
  const written = join(dir, `${approval.id}.json`);
  mkdirSync(dir, { recursive: true });
  // `wx`: an approval is never written over another.
  writeFileSync(written, JSON.stringify(signed, null, 2) + '\n', { flag: 'wx' });

  io.out('');
  io.out(`approved       ${written}`);
  io.out(`               Ask for it again within ${lasting(seconds)}. That is a new payment: it is paid, once, and the approval is then used up.`);
  return 0;
}

/** What `approve --help` prints (cli.ts). */
export { USAGE as APPROVE_USAGE };
