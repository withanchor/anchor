/**
 * One-off: create a new wallet for Base MAINNET, where funds are real.
 *
 * Generates a private key, writes it to an env file of its own under
 * EVM_PRIVATE_KEY_MAINNET, and prints only the wallet's address. The key is
 * never printed or logged, and there is no other copy of it: no recovery
 * phrase, no backup. It signs nothing and sends nothing.
 *
 *   node examples/live/new-mainnet-wallet.ts            writes .env.mainnet here
 *   node examples/live/new-mainnet-wallet.ts <file>     writes that file
 *
 * It refuses:
 *   - a file that already holds a mainnet wallet, so it cannot replace (and
 *     lose) one that may hold funds;
 *   - a test-network env file, so the two wallets never share a file;
 *   - a file git is not ignoring, so the key cannot be committed.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const VARIABLE = 'EVM_PRIVATE_KEY_MAINNET';
const NETWORK = 'base-mainnet';

function stop(why: string): never {
  console.error(`not written: ${why}`);
  process.exit(1);
}

if (process.argv.length > 3) stop('give one file, or none for .env.mainnet');
const target = resolve(process.argv[2] ?? '.env.mainnet');
if (!existsSync(dirname(target))) stop(`the folder ${dirname(target)} does not exist`);

const existing = existsSync(target) ? readFileSync(target, 'utf8') : undefined;
if (existing !== undefined) {
  if (new RegExp(`^\\s*${VARIABLE}\\s*=\\s*\\S`, 'm').test(existing)) {
    stop(`${target} already holds a mainnet wallet. It is left as it is. Remove that line yourself if you mean to replace the wallet, and only once it is empty`);
  }
  const otherNetwork = new RegExp(`^\\s*ANCHOR_NETWORK\\s*=\\s*(?!${NETWORK}\\s*$)\\S`, 'm').test(existing);
  if (/^\s*EVM_PRIVATE_KEY\s*=/m.test(existing) || otherNetwork) {
    stop(`${target} is a test-network env file. A mainnet wallet gets a file of its own`);
  }
}

// 0: ignored. 1: git would see the file. Anything else: not a repository, or no git, so nothing to commit it to.
const ignored = spawnSync('git', ['check-ignore', '-q', basename(target)], { cwd: dirname(target) });
if (ignored.status === 1) stop(`${target} is not ignored by git, and a key written there could be committed. Add it to .gitignore first`);

const key = generatePrivateKey();
const address = privateKeyToAccount(key).address;

if (existing === undefined) {
  const lines = [
    '# Base MAINNET. Real funds. Never commit this file and never paste it anywhere.',
    '# Written by examples/live/new-mainnet-wallet.ts. The key below exists only here.',
    `ANCHOR_NETWORK=${NETWORK}`,
    `${VARIABLE}=${key}`,
    '',
    "# The signed rule for mainnet payments and the developer's public key.",
    '# POLICY_FILE=.anchor/mainnet-policy.json',
    '# POLICY_PUBLIC_KEY_FILE=.anchor/public-key.pem',
    '',
    '# Optional. Must be a Base mainnet endpoint that can read finalised blocks.',
    '# RPC_URL=https://mainnet.base.org',
    '',
    '# No ledger path, on purpose: on mainnet the ledger is always',
    '# mainnet.ledger.jsonl at the root of the repository.',
    '',
  ];
  // "wx": fail if the file appeared in the meantime, never overwrite.
  writeFileSync(target, lines.join('\n'), { mode: 0o600, flag: 'wx' });
} else {
  const names = new RegExp(`^\\s*ANCHOR_NETWORK\\s*=\\s*${NETWORK}\\s*$`, 'm').test(existing);
  const kept = existing === '' || existing.endsWith('\n') ? existing : `${existing}\n`;
  writeFileSync(target, `${kept}${names ? '' : `ANCHOR_NETWORK=${NETWORK}\n`}${VARIABLE}=${key}\n`, { mode: 0o600 });
}

// Standard output: the address, and nothing else.
console.log(address);
console.error(`the key is in ${target}, under ${VARIABLE}, and nowhere else. There is no copy and no recovery phrase.`);
console.error('this is a Base MAINNET wallet. Anything sent to it is real money.');
