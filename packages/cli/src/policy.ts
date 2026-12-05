/**
 * `policy create` and `policy show`.
 *
 * `create` writes three files:
 *
 *   the signing key   the developer's Ed25519 private key, in a file of its
 *                     own. Made the first time and never rewritten. Nothing
 *                     else is ever written beside it.
 *   the public key    what a payment server checks signatures with
 *   the signed rule   a policy and its signature
 *
 * A payment server is configured with the last two only. This file is the
 * one place that reads the signing key, and it never prints it: not the key,
 * not a part of it, not on any error path.
 *
 * Amounts are whole numbers of the asset's smallest unit, as everywhere else.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, verify, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { canonical, decimalFromUnits, PolicyNotUsable, readPublicKey, readSignedPolicy, signPolicy, type Policy } from '@withanchor/core';

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
  now?: () => Date;
}

const USAGE = `usage:
  policy create --asset <label> --max-per-payment <units> --max-total <units>
                --destination <address> [--destination <address> ...]
                (--expires-in <30m|12h|7d> | --expires-at <ISO time>)
                [--agent <id>] [--id <policy id>] [--version <n>] [--not-before <ISO time>]
                [--signing-key <file>] [--public-key <file>] [--out <file>]
  policy show   --policy <file> [--public-key <file>] [--decimals <n>]

Amounts are whole numbers of the asset's smallest unit (USDC has six decimal
places, so 0.01 USDC is 10000).

Defaults: --signing-key .anchor/signing-key.pem, --public-key .anchor/public-key.pem,
--out .anchor/policy.json, --agent agent, --id pol_<agent>, --not-before now.
The signing key is made the first time and reused after that. Keep it away
from the agent and from the payment server, which needs only the other two files.`;

/** Bad input from whoever ran the command. The message is safe to print. */
class Usage extends Error {}

type Options = Map<string, string[]>;

function parse(args: string[], known: Record<string, 'one' | 'many'>): Options {
  const options: Options = new Map();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('--')) throw new Usage(`unexpected argument ${arg}`);
    const equals = arg.indexOf('=');
    const name = equals < 0 ? arg : arg.slice(0, equals);
    if (!(name in known)) throw new Usage(`unknown option ${name}`);
    const value = equals < 0 ? args[++i] : arg.slice(equals + 1);
    if (value === undefined || value === '') throw new Usage(`${name} needs a value`);
    // An option that takes one value keeps the last one given.
    options.set(name, known[name] === 'many' ? [...(options.get(name) ?? []), value] : [value]);
  }
  return options;
}

const units = (options: Options, name: string): string => {
  const value = options.get(name)![0]!;
  if (!/^\d+$/.test(value)) throw new Usage(`${name} must be a whole number of smallest units, got ${value}`);
  return BigInt(value).toString();
};

function time(options: Options, name: string): Date {
  const value = options.get(name)![0]!;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new Usage(`${name} must be a time such as 2026-12-31T00:00:00Z, got ${value}`);
  return parsed;
}

const DURATION_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

function duration(options: Options, name: string): number {
  const value = options.get(name)![0]!;
  const match = /^(\d+)([mhd])$/.exec(value);
  if (!match || Number(match[1]) === 0) throw new Usage(`${name} must be a number of minutes, hours or days such as 30m, 12h or 7d, got ${value}`);
  return Number(match[1]) * DURATION_MS[match[2] as keyof typeof DURATION_MS];
}

/** Write a file, making its folder if needed. `wx` fails if the file exists, so a key is never overwritten. */
function write(path: string, text: string, options: { mode?: number; flag?: string } = {}): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, options);
}

function loadSigningKey(path: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey(readFileSync(path, 'utf8'));
  } catch {
    // Never pass the underlying error on: it could quote what it failed to parse.
    throw new Usage(`${path} is not a private key in PEM form`);
  }
  if (key.asymmetricKeyType !== 'ed25519') throw new Usage(`${path} is not an Ed25519 private key`);
  return key;
}

function create(args: string[], io: Io): number {
  const options = parse(args, {
    '--signing-key': 'one',
    '--public-key': 'one',
    '--out': 'one',
    '--id': 'one',
    '--version': 'one',
    '--agent': 'one',
    '--asset': 'one',
    '--max-per-payment': 'one',
    '--max-total': 'one',
    '--destination': 'many',
    '--expires-in': 'one',
    '--expires-at': 'one',
    '--not-before': 'one',
  });
  const one = (name: string, fallback: string) => options.get(name)?.[0] ?? fallback;
  const now = io.now?.() ?? new Date();

  // ---- Everything is checked before anything is written.
  const missing = ['--asset', '--max-per-payment', '--max-total', '--destination'].filter((name) => !options.has(name));
  if (!options.has('--expires-in') && !options.has('--expires-at')) missing.push('--expires-in or --expires-at');
  if (missing.length > 0) throw new Usage(`missing ${missing.join(', ')}`);
  if (options.has('--expires-in') && options.has('--expires-at')) throw new Usage('give --expires-in or --expires-at, not both');

  const signingKeyPath = one('--signing-key', '.anchor/signing-key.pem');
  const publicKeyPath = one('--public-key', '.anchor/public-key.pem');
  const outPath = one('--out', '.anchor/policy.json');
  if (new Set([signingKeyPath, publicKeyPath, outPath]).size < 3) throw new Usage('the signing key, the public key and the rule must be three different files');

  const agentId = one('--agent', 'agent');
  const id = one('--id', `pol_${agentId}`);
  const maxPerPayment = units(options, '--max-per-payment');
  const maxTotal = units(options, '--max-total');
  if (BigInt(maxPerPayment) > BigInt(maxTotal)) throw new Usage('--max-per-payment is above --max-total');
  const notBefore = options.has('--not-before') ? time(options, '--not-before') : now;
  const expiresAt = options.has('--expires-at') ? time(options, '--expires-at') : new Date(now.getTime() + duration(options, '--expires-in'));
  if (expiresAt.getTime() <= now.getTime()) throw new Usage(`the rule would expire at ${expiresAt.toISOString()}, which is already in the past`);
  if (expiresAt.getTime() <= notBefore.getTime()) throw new Usage('the rule would expire before it starts');

  // The engine refuses a version older than one it has used, so a new rule
  // for the same id must move the version up. The file being replaced says
  // where it stands.
  let previous = 0;
  if (existsSync(outPath)) {
    const existing = readSignedPolicy(outPath).policy;
    if (existing.id === id) previous = existing.version;
  }
  let version = previous + 1;
  if (options.has('--version')) {
    const given = options.get('--version')![0]!;
    if (!/^[1-9]\d*$/.test(given)) throw new Usage(`--version must be a whole number above zero, got ${given}`);
    version = Number(given);
    if (version <= previous) throw new Usage(`--version must be above ${previous}, the version in ${outPath}`);
  }

  const policy: Policy = {
    id,
    version,
    agentId,
    asset: one('--asset', ''),
    maxPerPayment,
    maxTotal,
    allowedDestinations: options.get('--destination')!,
    notBefore: notBefore.toISOString(),
    expiresAt: expiresAt.toISOString(),
  };

  // ---- The signing key: read it, or make it once.
  const madeKey = !existsSync(signingKeyPath);
  let signingKey: KeyObject;
  if (madeKey) {
    signingKey = generateKeyPairSync('ed25519').privateKey;
    write(signingKeyPath, signingKey.export({ type: 'pkcs8', format: 'pem' }) as string, { mode: 0o600, flag: 'wx' });
  } else {
    signingKey = loadSigningKey(signingKeyPath);
  }

  write(publicKeyPath, createPublicKey(signingKey).export({ type: 'spki', format: 'pem' }) as string);
  write(outPath, JSON.stringify(signPolicy(policy, signingKey), null, 2) + '\n');

  io.out(`signed rule    ${outPath}  (${id}, version ${version})`);
  io.out(`public key     ${publicKeyPath}`);
  io.out(`signing key    ${signingKeyPath}  (${madeKey ? 'created now' : 'already there, reused'}; keep it away from the agent)`);
  io.out('');
  describe(policy, io, now);
  io.out('');
  io.out('Settings for the payment server. It needs these two files and nothing else:');
  io.out(`  POLICY_FILE=${outPath}`);
  io.out(`  POLICY_PUBLIC_KEY_FILE=${publicKeyPath}`);
  return 0;
}

function remaining(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  return days > 0 ? `${days} d ${hours} h` : `${hours} h ${minutes % 60} min`;
}

function describe(policy: Policy, io: Io, now: Date, decimals?: number): { live: boolean } {
  const amount = (value: string) => (decimals === undefined ? value : `${value} (${decimalFromUnits(value, decimals)} ${policy.asset})`);
  const notBefore = Date.parse(policy.notBefore);
  const expiresAt = Date.parse(policy.expiresAt);
  const expired = !(now.getTime() < expiresAt);
  const early = now.getTime() < notBefore;
  io.out(`id               ${policy.id}`);
  io.out(`version          ${policy.version}`);
  io.out(`agent            ${policy.agentId}`);
  io.out(`asset            ${policy.asset}`);
  io.out(`max per payment  ${amount(policy.maxPerPayment)}`);
  io.out(`max in total     ${amount(policy.maxTotal)}`);
  for (const [i, destination] of policy.allowedDestinations.entries()) {
    io.out(`${i === 0 ? 'may pay         ' : '                '} ${destination}`);
  }
  io.out(`not before       ${policy.notBefore}${early ? ' (NOT YET VALID)' : ''}`);
  io.out(`expires          ${policy.expiresAt} (${expired ? 'EXPIRED' : `in ${remaining(expiresAt - now.getTime())}`})`);
  return { live: !expired && !early };
}

function show(args: string[], io: Io): number {
  // There is deliberately no option here that takes the signing key.
  const options = parse(args, { '--policy': 'one', '--public-key': 'one', '--decimals': 'one' });
  if (!options.has('--policy')) throw new Usage('missing --policy');
  let decimals: number | undefined;
  if (options.has('--decimals')) {
    const given = options.get('--decimals')![0]!;
    if (!/^\d{1,2}$/.test(given)) throw new Usage(`--decimals must be a whole number, got ${given}`);
    decimals = Number(given);
  }
  const now = io.now?.() ?? new Date();
  const signed = readSignedPolicy(options.get('--policy')![0]!);
  const { live } = describe(signed.policy, io, now, decimals);

  if (!options.has('--public-key')) {
    io.out('signature        not checked (give --public-key to check it)');
    return live ? 0 : 1;
  }
  const publicKey = readPublicKey(options.get('--public-key')![0]!);
  let signatureOk = false;
  try {
    signatureOk = verify(null, canonical(signed.policy), publicKey, Buffer.from(signed.signature, 'base64'));
  } catch {
    signatureOk = false;
  }
  io.out(`signature        ${signatureOk ? 'valid for this public key' : 'NOT VALID for this public key: the rule was edited after signing, or signed by another key'}`);
  return live && signatureOk ? 0 : 1;
}

/**
 * Run `policy <create|show> ...`. Returns the exit code: 0 done (for `show`:
 * the rule is usable now), 1 the rule or a file is not usable, 2 bad input.
 */
export function runPolicy(args: string[], io: Io): number {
  try {
    const [command, ...rest] = args;
    if (command === 'create') return create(rest, io);
    if (command === 'show') return show(rest, io);
    throw new Usage(command ? `unknown command ${command}` : 'missing command');
  } catch (error) {
    if (error instanceof Usage) {
      io.err(`policy: ${error.message}`);
      io.err(USAGE);
      return 2;
    }
    if (error instanceof PolicyNotUsable) {
      io.err(`policy: ${error.message}`);
      return 1;
    }
    throw error;
  }
}
