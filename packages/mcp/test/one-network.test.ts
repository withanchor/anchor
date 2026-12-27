/**
 * A payment server with one network, held letter for letter to what it was
 * before a server could hold two.
 *
 * `one-network.expected.json` was written by the real process and the real
 * `loadConfig` of the commit before that work began (fa337dd), and is not
 * made by any switch here. What is compared: the settings as they are read,
 * the tools' texts, every answer, the log, the ledger's lines and the files
 * that are left. What differs from one run to the next (ids, times, ports,
 * hashes, folders) is written as what it is.
 *
 * Faked: the seller, the facilitator and both chains. No network is touched.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { signPolicy } from '@withanchor/core';
import { signingHash, type TempoTransfer } from '@withanchor/mpp';
import { FakeTempo, startMppSeller } from '@withanchor/mpp/testing';
import { FakeChain, FakeFacilitator, FakeRpc, startSeller } from '@withanchor/x402/testing';
import { Journal, listen, Signer } from '@withanchor/signer';
import { loadConfig } from '../src/index.ts';
import { endChildren, onEnd, REAL_PROCESS } from './processes.ts';

const MAIN = join(import.meta.dirname, '..', 'src', 'main.ts');
const expected = JSON.parse(readFileSync(join(import.meta.dirname, 'one-network.expected.json'), 'utf8')) as Record<string, unknown>;

afterEach(endChildren);

/** The settings a file could hold before there was a second network, each with what `loadConfig` made of it. */
const SETTINGS: Record<string, Record<string, string>> = {
  'the least': { POLICY_FILE: 'policy.json', POLICY_PUBLIC_KEY_FILE: 'key.pem' },
  'every setting, on Base Sepolia': {
    ANCHOR_NETWORK: 'base-sepolia', ANCHOR_SIGNER_URL: 'http://127.0.0.1:4999', POLICY_FILE: 'a/policy.json', POLICY_PUBLIC_KEY_FILE: 'a/key.pem', LEDGER_PATH: 'a/anchor.ledger.jsonl', RPC_URL: 'http://127.0.0.1:1',
    RECOVER_EVERY_SECONDS: '7', MAX_CONTENT_BYTES: '100', MAX_RESPONSE_BYTES: '1000', ANCHOR_ALERT_WEBHOOK: 'https://hooks.example/x', ANCHOR_REFILL_BELOW: '0.05',
  },
  'on Tempo': { ANCHOR_NETWORK: 'tempo-moderato', POLICY_FILE: 'policy.json', POLICY_PUBLIC_KEY_FILE: 'key.pem', LEDGER_PATH: 'tempo.ledger.jsonl' },
  'with real funds': { ANCHOR_NETWORK: 'base-mainnet', POLICY_FILE: 'policy.json', POLICY_PUBLIC_KEY_FILE: 'key.pem' },
  'a network that is on no list': { ANCHOR_NETWORK: 'base', POLICY_FILE: 'policy.json', POLICY_PUBLIC_KEY_FILE: 'key.pem' },
  'no rule': { POLICY_PUBLIC_KEY_FILE: 'key.pem' },
  'a ledger with real funds': { POLICY_FILE: 'policy.json', POLICY_PUBLIC_KEY_FILE: 'key.pem', LEDGER_PATH: 'base-mainnet.ledger.jsonl' },
};

function configs(): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(SETTINGS).map(([name, env]) => {
      try {
        const config = loadConfig(env, '/home');
        return [name, JSON.parse(JSON.stringify({ ...config, network: config.network.name }).replaceAll('\\\\', '/'))];
      } catch (error) {
        return [name, `${(error as Error).constructor.name}: ${(error as Error).message}`];
      }
    }),
  );
}

/** One run of the real process on this network: started, asked, stopped. Everything it said and left behind. */
async function run(network: 'base-sepolia' | 'tempo-moderato'): Promise<unknown> {
  const over = network === 'base-sepolia' ? 'x402' : 'mpp';
  const wallet = privateKeyToAccount(generatePrivateKey());
  const seller = privateKeyToAccount(generatePrivateKey()).address;
  const stranger = privateKeyToAccount(generatePrivateKey()).address;
  const developer = generateKeyPairSync('ed25519');
  const dir = mkdtempSync(join(tmpdir(), 'one-network-'));
  const journal = Journal.create(join(mkdtempSync(join(tmpdir(), 'one-network-signer-')), 'signatures.journal.jsonl'), { key: randomBytes(32), keystoreId: randomUUID() });
  const signer = await listen(
    new Signer({
      address: wallet.address,
      signTypedData: (args) => wallet.signTypedData(args),
      signTempoTransfer: (transfer: TempoTransfer) => wallet.sign({ hash: signingHash(transfer) }),
      pinned: developer.publicKey,
      realFunds: false,
      journal,
    }),
    { port: 0 },
  );
  onEnd(() => signer.close());

  const body = { report: 'the answer is 42' };
  let shop: { origin: string; close(): void };
  let rpcUrl: string;
  if (over === 'x402') {
    const chain = new FakeChain();
    shop = await startSeller(new FakeFacilitator(chain), [
      { path: '/report', price: '$0.01', payTo: seller, body },
      { path: '/dear', price: '$0.05', payTo: seller, body },
      { path: '/stranger', price: '$0.01', payTo: stranger, body },
      { path: '/ask', method: 'POST', price: '$0.01', payTo: seller, body },
    ]);
    // An endpoint that knows what the wallet holds, and never comes to show a payment: one that was made stays `submitted`.
    const rpc = await new FakeRpc().start();
    rpc.balances.set(wallet.address.toLowerCase(), 10n ** 9n);
    rpcUrl = rpc.url;
    onEnd(() => rpc.close());
  } else {
    const chain = await new FakeTempo().start();
    shop = await startMppSeller(chain, [
      { path: '/report', amount: '10000', recipient: seller, body },
      { path: '/dear', amount: '50000', recipient: seller, body },
      { path: '/stranger', amount: '10000', recipient: stranger, body },
      { path: '/ask', method: 'POST', amount: '10000', recipient: seller, body },
    ]);
    for (const method of ['eth_blockNumber', 'eth_getBlockByNumber', 'eth_getLogs', 'eth_getTransactionByHash', 'eth_getTransactionReceipt']) chain.failing.add(method);
    rpcUrl = chain.url;
    onEnd(() => chain.close());
  }
  onEnd(() => shop.close());

  const [policyFile, publicKeyFile] = [join(dir, 'policy.json'), join(dir, 'public-key.pem')];
  const terms = { id: 'pol_one', version: 1, agentId: 'agent', asset: over === 'x402' ? 'USDC' : 'OUSD', maxPerPayment: '20000', maxTotal: '1000000', allowedDestinations: [seller], notBefore: '2026-01-01T00:00:00Z', expiresAt: '2100-01-01T00:00:00Z' };
  writeFileSync(policyFile, JSON.stringify(signPolicy(terms, developer.privateKey)));
  writeFileSync(publicKeyFile, developer.publicKey.export({ type: 'spki', format: 'pem' }));

  const names: Array<[string | RegExp, string]> = [
    // The folder's real name first: on a Mac it is the other one with something before it, and a server started in it knows it by that.
    [realpathSync.native(dir), '<folder>'], [dir, '<folder>'], [wallet.address, '<wallet>'], [seller, '<seller>'], [stranger, '<stranger>'],
    [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '<id>'], [/\b(0x)?[0-9a-f]{64}\b/g, '<hash>'], [/\b\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, '<time>'],
    [/127\.0\.0\.1:\d+/g, '127.0.0.1:<port>'], [/"(deadline|validBefore|validAfter|now|intentSeconds|fromBlock|block)": ?\d+/g, '"$1":"<number>"'],
  ];
  const plain = (text: string): string => {
    let said = text.replaceAll('\\\\', '\\');
    for (const [what, as] of names) said = typeof what === 'string' ? said.replaceAll(what, as).replaceAll(what.toLowerCase(), as) : said.replace(what, as);
    return said.replaceAll('\\', '/').replaceAll('\r', '');
  };

  const settings = { ANCHOR_NETWORK: network, ANCHOR_SIGNER_URL: signer.url, POLICY_FILE: policyFile, POLICY_PUBLIC_KEY_FILE: publicKeyFile, LEDGER_PATH: join(dir, 'anchor.ledger.jsonl'), RPC_URL: rpcUrl, RECOVER_EVERY_SECONDS: '3600' };
  const start = async () => {
    const transport = new StdioClientTransport({ command: process.execPath, args: [MAIN], cwd: dir, env: settings, stderr: 'pipe' });
    onEnd(() => transport.close());
    const log = { text: '' };
    transport.stderr!.on('data', (chunk) => (log.text += chunk));
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    await client.connect(transport).catch((error: Error) => assert.fail(`the server did not start: ${error.message}\n${log.text}`));
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
      return { text: result.content[0]!.text, isError: result.isError === true };
    };
    return { client, log, call };
  };
  const first = await start();
  const tools = (await first.client.listTools()).tools;
  const answers: unknown[] = [];
  const ask = async (who: typeof first, name: string, args: Record<string, unknown>) => {
    const { text, isError } = await who.call(name, args);
    answers.push({ asked: `${name} ${plain(JSON.stringify(args))}`, isError, answer: plain(text).split('\n') });
    return text;
  };
  const url = (path: string) => shop.origin + path;
  await ask(first, 'quote', { url: url('/report') });
  await ask(first, 'quote', { url: url('/nothing-here') });
  const paid = JSON.parse(await ask(first, 'pay', { url: url('/report'), max_amount: '0.02', intent_id: 'order-1' })) as { reference: string };
  await ask(first, 'pay', { url: url('/report'), max_amount: '0.02', intent_id: 'order-1' });
  await ask(first, 'pay', { url: url('/dear'), max_amount: '0.02', intent_id: 'order-1' });
  await ask(first, 'pay', { url: url('/dear'), max_amount: '1' });
  await ask(first, 'pay', { url: url('/dear'), max_amount: '0.01' });
  await ask(first, 'pay', { url: url('/stranger'), max_amount: '0.02' });
  await ask(first, 'pay', { url: url('/ask'), max_amount: '0.02', method: 'POST', body: '{"q":1}' });
  await ask(first, 'pay', { url: url('/ask'), max_amount: '0.02', method: 'POST', body: '{"q":1}' });
  await ask(first, 'read', { reference: paid.reference });
  await ask(first, 'read', { reference: 'none' });
  // A second one on the same settings stands by.
  const second = await start();
  const waiting = await second.call('pay', { url: url('/report'), max_amount: '0.02' });
  // Each says in its log which wallet the signer signs as once the signer has answered, which nothing above waits for.
  for (const { log } of [first, second]) {
    for (const end = Date.now() + 60_000; !log.text.includes(' signs as ') && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const files = readdirSync(dir, { recursive: true }).map((name) => plain(String(name))).sort();
  await second.client.close();
  await first.client.close();
  const lines = (text: string) => plain(text).replace(/process \d+/g, 'process <pid>').split('\n').filter((line) => line !== '').sort();
  return {
    instructions: first.client.getInstructions(),
    tools,
    answers,
    waiting: plain(waiting.text).replace(/process \d+/g, 'process <pid>').split('\n'),
    log: lines(first.log.text),
    waitingLog: lines(second.log.text),
    files,
    ledger: plain(readFileSync(join(dir, 'anchor.ledger.jsonl'), 'utf8')).split('\n').filter((line) => line !== ''),
  };
}

test('one network: every settings file from before gives the same settings, and the same refusals', () => {
  assert.deepEqual(configs(), expected.configs);
});

for (const network of ['base-sepolia', 'tempo-moderato'] as const) {
  test(`one network, ${network}: the real process has the same tool texts, answers, log, ledger and files as before`, REAL_PROCESS, async () => {
    // Through JSON, as the record was: a field that is undefined is one that is not there.
    assert.deepEqual(JSON.parse(JSON.stringify(await run(network))), expected[network]);
  });
}
