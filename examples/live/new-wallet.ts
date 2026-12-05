/**
 * One-off: create a fresh TEST wallet for the live Base Sepolia run.
 *
 * Generates a private key with viem, writes it to .env as EVM_PRIVATE_KEY and
 * prints only the wallet address. The key is never printed or logged.
 *
 * Refuses to run if .env already holds a real-looking EVM_PRIVATE_KEY, so it
 * cannot silently overwrite (and lose) a wallet that may already hold test funds.
 *
 * Run:  node examples/live/new-wallet.ts
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const ENV = '.env';
const lines = existsSync(ENV)
  ? readFileSync(ENV, 'utf8').split(/\r?\n/)
  : readFileSync('.env.example', 'utf8').split(/\r?\n/);

const index = lines.findIndex((l) => /^\s*EVM_PRIVATE_KEY\s*=/.test(l));
if (index >= 0) {
  const current = lines[index].split('=')[1]?.trim() ?? '';
  if (/^0x[0-9a-fA-F]{64}$/.test(current)) {
    console.error('.env already has an EVM_PRIVATE_KEY. Not overwriting it. Remove that line yourself if you mean to replace the wallet.');
    process.exit(1);
  }
}

const key = generatePrivateKey();
const line = `EVM_PRIVATE_KEY=${key}`;
if (index >= 0) lines[index] = line;
else lines.push(line);
writeFileSync(ENV, lines.join('\n'), { mode: 0o600 });

console.log(privateKeyToAccount(key).address);
