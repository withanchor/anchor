/**
 * One-off: create a new wallet for the networks where funds are real. An
 * address is the same on all of them, so there is one wallet; the file it
 * writes names Base mainnet, and ANCHOR_NETWORK there can be changed to any
 * other network with real funds.
 *
 * Generates a private key, writes it to an env file of its own under
 * EVM_PRIVATE_KEY_MAINNET, and prints only the wallet's address. The key is
 * never printed or logged, and there is no other copy of it: no recovery
 * phrase, no backup. It signs nothing and sends nothing.
 *
 * A payment server does not start from the file this writes: the server
 * takes no wallet key. To pay with this wallet, a person seals its key into
 * a signer keystore for real funds (`npm run signer -- init --import
 * --real-funds`, typed at the prompt) and removes it from the file.
 *
 *   node examples/live/new-mainnet-wallet.ts            writes .env.mainnet here
 *   node examples/live/new-mainnet-wallet.ts <file>     writes that file
 *
 * It refuses:
 *   - a file that already holds a mainnet wallet, so it cannot replace (and
 *     lose) one that may hold funds;
 *   - a test-network env file, or one that names a network that is not on
 *     the list, so the two wallets never share a file;
 *   - a file git is not ignoring, so the key cannot be committed.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { NETWORKS } from '@withanchor/x402';

const VARIABLE = 'EVM_PRIVATE_KEY_MAINNET';
/** The network a new file names. */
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
  // Every network the file names must be one with real funds.
  const named = [...existing.matchAll(/^\s*ANCHOR_NETWORK\s*=\s*(.*?)\s*$/gm)].map((match) => match[1]!);
  const notReal = named.some((name) => !Object.hasOwn(NETWORKS, name) || !NETWORKS[name]!.realFunds);
  if (/^\s*EVM_PRIVATE_KEY\s*=/m.test(existing) || notReal) {
    stop(`${target} is a test-network env file, or names a network that is not one with real funds. A mainnet wallet gets a file of its own`);
  }
}

// 0: ignored. 1: git would see the file. Anything else: not a repository, or no git, so nothing to commit it to.
const ignored = spawnSync('git', ['check-ignore', '-q', basename(target)], { cwd: dirname(target) });
if (ignored.status === 1) stop(`${target} is not ignored by git, and a key written there could be committed. Add it to .gitignore first`);

const key = generatePrivateKey();
const address = privateKeyToAccount(key).address;

if (existing === undefined) {
  const lines = [
    '# REAL FUNDS. Never commit this file and never paste it anywhere.',
    '# Written by examples/live/new-mainnet-wallet.ts. The key below exists only here.',
    '# The network: base-mainnet, arbitrum-one, optimism, avalanche, polygon or ethereum.',
    '# The wallet below has the same address on each, and holds on each only what was sent to it there.',
    `ANCHOR_NETWORK=${NETWORK}`,
    `${VARIABLE}=${key}`,
    '',
    "# The signed rule for mainnet payments and the developer's public key.",
    '# POLICY_FILE=.anchor/mainnet-policy.json',
    '# POLICY_PUBLIC_KEY_FILE=.anchor/public-key.pem',
    '',
    '# Optional. Must be an endpoint of the network above that can read finalised blocks.',
    '# RPC_URL=https://mainnet.base.org',
    '',
    '# No ledger path, on purpose: where funds are real the ledger is always',
    '# <network name>.ledger.jsonl at the root of the repository.',
    '',
  ];
  // "wx": fail if the file appeared in the meantime, never overwrite.
  writeFileSync(target, lines.join('\n'), { mode: 0o600, flag: 'wx' });
} else {
  // A file that already names its network keeps it. One that names none gets Base mainnet.
  const names = /^\s*ANCHOR_NETWORK\s*=\s*\S/m.test(existing);
  const kept = existing === '' || existing.endsWith('\n') ? existing : `${existing}\n`;
  writeFileSync(target, `${kept}${names ? '' : `ANCHOR_NETWORK=${NETWORK}\n`}${VARIABLE}=${key}\n`, { mode: 0o600 });
}

// Standard output: the address, and nothing else.
console.log(address);
console.error(`the key is in ${target}, under ${VARIABLE}, and nowhere else. There is no copy and no recovery phrase.`);
console.error('this is a wallet for networks with REAL FUNDS. Anything sent to it is real money.');
