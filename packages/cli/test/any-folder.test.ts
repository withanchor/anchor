/**
 * From any folder: a person runs `init` and `policy create` once, and after
 * that every command, and the payment server an agent tool starts, finds
 * the same settings, rule and ledger whatever folder it is run in.
 *
 * Real here: the commands, the signer, the payment server as a process of
 * its own started in an empty folder, and the official MCP client. The
 * seller is local, and the facilitator and the chain are fakes. The
 * person's own state folder is a made-up one.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger, LOCK_SUFFIX } from '@withanchor/core';
import { networkNamed } from '@withanchor/x402';
import { profileDir, runCli } from '../src/index.ts';
import { makeWorld, type World } from './world.ts';

const MAIN = join(import.meta.dirname, '..', 'src', 'main.ts');
const seller = privateKeyToAccount(generatePrivateKey()).address;
const home = process.cwd();
let w: World;
let profile: string;

/** Every file under a folder, as paths from it. */
function filesUnder(dir: string, prefix = ''): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? filesUnder(join(dir, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]));
}

/** Run `withanchor <args>` in a folder, and say what it printed. */
async function anchorIn(folder: string, ...args: string[]) {
  w.out.length = 0;
  w.err.length = 0;
  const code = await runCli(args, { ...w.io, cwd: folder });
  return { code, out: w.out.join('\n'), err: w.err.join('\n') };
}

const emptyFolder = () => mkdtempSync(join(tmpdir(), 'cli-elsewhere-'));
const payments = () => Ledger.read(join(profile, 'anchor.ledger.jsonl'), networkNamed('base-sepolia'));

before(async () => {
  w = await makeWorld([
    { path: '/report', price: '$0.01', payTo: seller, body: { report: 'the answer is 42' } },
    { path: '/another', price: '$0.01', payTo: seller, body: { report: 'and 43' } },
  ]);
  // No seller here is made to hang, so no test waits for a limit. The ones in world.ts are for tests in which one is,
  // and a payment on a slow machine takes longer than they allow: 1.5 seconds with the answer still on its way is `unknown`.
  w.io.reach = { ...w.io.reach, httpTimeoutMs: 30_000, submitTimeoutMs: 60_000 };
  profile = profileDir('test', w.io.env);

  // Once, in whatever folder the person happens to be in. Nothing names a file or a folder.
  process.chdir(w.project);
  assert.equal((await anchorIn(w.project, 'init')).code, 0, w.said.join('\n'));
  const rule = await anchorIn(w.project, 'policy', 'create', '--asset', 'USDC', '--max-per-payment', '20000', '--max-total', '100000', '--destination', seller, '--expires-in', '1h');
  assert.equal(rule.code, 0, w.said.join('\n'));
  assert.equal(await w.io.signer([]), 0, w.said.join('\n'));
});

after(async () => {
  process.chdir(home);
  await w.close();
});

test('init and policy create left nothing in the folder they were run in', () => {
  assert.deepEqual(filesUnder(w.project), []);
  assert.deepEqual(filesUnder(profile).sort(), ['policy.json', 'public-key.pem', 'settings.env']);
});

test('fetch and status, run in another folder, use the person\'s own settings, rule and ledger', async () => {
  const elsewhere = emptyFolder();
  const paid = await anchorIn(elsewhere, 'fetch', `${w.shop.origin}/report`, '--max', '0.01');
  assert.equal(paid.code, 0, paid.err);
  assert.match(paid.out, /the answer is 42/);
  assert.equal(w.chain.transfers, 1);
  assert.equal(payments().length, 1);

  const status = await anchorIn(emptyFolder(), 'status');
  assert.equal(status.code, 0, status.err);
  assert.ok(status.out.includes(join(profile, 'settings.env')), status.out);
  assert.match(status.out, /the profile "test"/);
  assert.match(status.out, /0\.01 USDC/);

  // The paid response is kept beside the ledger, and nothing was written where the commands were run.
  assert.deepEqual(filesUnder(elsewhere), []);
  assert.equal(filesUnder(join(profile, '.anchor', 'responses')).length, 1);
  assert.equal(existsSync(join(profile, `anchor.ledger.jsonl${LOCK_SUFFIX}`)), false, 'the command let go of the ledger');
});

test('the payment server, started by a client in an empty folder, finds the same settings and pays into the same ledger', { timeout: 120_000 }, async () => {
  const elsewhere = emptyFolder();
  // A local port with nothing listening: the server process can reach no chain.
  const dead = createServer().listen(0);
  await new Promise((resolve) => dead.once('listening', resolve));
  const rpcUrl = `http://127.0.0.1:${(dead.address() as AddressInfo).port}`;
  await new Promise((resolve) => dead.close(resolve));

  // What an agent tool does: the command, with no file named and no folder of the project's.
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MAIN, 'mcp'],
    cwd: elsewhere,
    env: { LOCALAPPDATA: w.own, XDG_STATE_HOME: w.own, ANCHOR_SIGNER_URL: w.io.env.ANCHOR_SIGNER_URL!, RPC_URL: rpcUrl, RECOVER_EVERY_SECONDS: '1' },
    stderr: 'pipe',
  });
  let log = '';
  transport.stderr!.on('data', (chunk) => (log += chunk));
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  try {
    await client.connect(transport).catch((error) => assert.fail(`the server did not start: ${error.message}\n${log}`));
    assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), ['quote', 'pay', 'read']);
    const before = payments().length;
    const paid = (await client.callTool({ name: 'pay', arguments: { url: `${w.shop.origin}/another`, max_amount: '0.01' } })) as { content: Array<{ text: string }> };
    const answer = JSON.parse(paid.content[0]!.text) as { delivered: boolean; content?: string };
    assert.equal(answer.delivered, true, paid.content[0]!.text);
    assert.match(answer.content ?? '', /and 43/);
    assert.equal(payments().length, before + 1, 'the payment is in the ledger of the profile');
    assert.ok(log.includes(join(profile, 'anchor.ledger.jsonl').replaceAll('\\', '/')) || log.includes(join(profile, 'anchor.ledger.jsonl')), log);
  } finally {
    await client.close();
  }
  assert.deepEqual(filesUnder(elsewhere), [], 'the server wrote nothing in the folder it was started in');
});
