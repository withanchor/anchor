/**
 * Any MCP client can use the payment server.
 *
 * The server is started here the way `docs/mcp-clients.md` tells a client to
 * start it: from the JSON block and from the command line in that file, as
 * they are written, with the two paths filled in. The client is the official
 * MCP client library and nothing else; it gives a name of its own choosing
 * and uses no extension of any one client. It lists the tools, asks a price
 * and pays.
 *
 * The project is made by `withanchor init`, the rule by `withanchor policy create`,
 * and the signer is started as a person starts it; the person is stood in
 * for. The seller is the official seller middleware on localhost. The
 * facilitator and the chain are fakes. Nothing here touches a network, and
 * every key and passphrase is made for the run.
 */
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { cliVersion, runCli, type CliIo } from '@withanchor/cli';
import { Ledger } from '@withanchor/core';
import { JOURNAL_FILE, runSigner, stateDir } from '@withanchor/signer';
import { networkNamed } from '@withanchor/x402';
import { FakeChain, FakeFacilitator, startSeller, type Seller } from '@withanchor/x402/testing';
import { toolDefinitions, type PaymentService } from '../src/index.ts';

const REPO = join(import.meta.dirname, '..', '..', '..');
const DOCS = readFileSync(join(REPO, 'docs', 'mcp-clients.md'), 'utf8');
/** The version the docs show: this one, as the agent pages do (docs/agents, and packages/cli/test/agents.test.ts). */
const DOCS_VERSION = cliVersion();
const EXAMPLE = join(REPO, 'examples', 'mcp-client.ts');
const CLI_MAIN = join(REPO, 'packages', 'cli', 'src', 'main.ts');

const RULE_PASSPHRASE = 'made up for the rule key in this test';
const WALLET_PASSPHRASE = 'made up for the wallet in this test';
const seller = privateKeyToAccount(generatePrivateKey()).address;
const stranger = privateKeyToAccount(generatePrivateKey()).address;

const project = mkdtempSync(join(tmpdir(), 'generic-project-'));
const own = mkdtempSync(join(tmpdir(), 'generic-own-'));
const ownEnv = { LOCALAPPDATA: own, XDG_STATE_HOME: own };
const envFile = join(project, '.env');

let chain: FakeChain;
let facilitator: FakeFacilitator;
let shop: Seller;
let stopSigner: () => void = () => {};
let signerStopped: Promise<number> = Promise.resolve(0);

/** The developer at a terminal, stood in for. */
const person: CliIo = {
  out: () => {},
  err: () => {},
  terminal: true,
  secret: async (question) => (/rule/i.test(question) ? RULE_PASSPHRASE : WALLET_PASSPHRASE),
  env: ownEnv,
  cwd: project,
  signer: async () => assert.fail('the signer is started below, not through the command'),
};

before(async () => {
  chain = new FakeChain();
  facilitator = new FakeFacilitator(chain);
  shop = await startSeller(facilitator, [
    // One report for each way of starting the server: each is a purchase of its own.
    { path: '/report', price: '$0.01', payTo: seller, body: { report: 'the answer is 42' } },
    { path: '/another-report', price: '$0.01', payTo: seller, body: { report: 'the answer is 42' } },
    { path: '/a-third-report', price: '$0.01', payTo: seller, body: { report: 'the answer is 42' } },
    { path: '/a-fourth-report', price: '$0.01', payTo: seller, body: { report: 'the answer is 42' } },
    { path: '/pays-a-stranger', price: '$0.01', payTo: stranger, body: {} },
    // A POST, answered with the body it was sent.
    {
      path: '/ask',
      method: 'POST',
      price: '$0.01',
      payTo: seller,
      body: {},
      respond: (res, received) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ asked: received?.body.toString('utf8'), type: received?.contentType }));
      },
    },
  ]);

  // What the docs say a person does first: init, a rule, the signer.
  const said: string[] = [];
  const io = { ...person, out: (line: string) => said.push(line), err: (line: string) => said.push(line) };
  assert.equal(await runCli(['init', '--env', '.env'], io), 0, said.join('\n'));
  assert.equal(
    await runCli(
      ['policy', 'create', '--asset', 'USDC', '--max-per-payment', '10000', '--max-total', '100000', '--destination', seller, '--expires-in', '1h',
        '--public-key', join(project, '.anchor', 'public-key.pem'), '--out', join(project, '.anchor', 'policy.json')],
      io,
    ),
    0,
    said.join('\n'),
  );
  const signerUrl = await new Promise<string>((listening, failed) => {
    signerStopped = runSigner(['start', '--dir', stateDir(ownEnv), '--port', '0'], {
      out: () => {},
      secret: person.secret,
      line: async () => '',
      terminal: true,
      execArgv: [],
      env: ownEnv,
      serving: ({ url }) => {
        listening(url);
        return new Promise<void>((stop) => (stopSigner = stop));
      },
    });
    signerStopped.then((code) => (code === 0 ? undefined : failed(new Error(`the signer did not start (${code})`))));
  });

  // Two settings a developer may change, changed here so that the run stays on
  // this machine: the signer's port (the default one may belong to a real
  // signer), and an RPC endpoint that is not there, in place of the public one.
  // A later line of an env file wins over an earlier one.
  const closed = createServer().listen(0);
  await new Promise((resolve) => closed.once('listening', resolve));
  const deadRpc = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
  await new Promise((resolve) => closed.close(resolve));
  appendFileSync(envFile, `\nANCHOR_SIGNER_URL=${signerUrl}\nRPC_URL=${deadRpc}\nRECOVER_EVERY_SECONDS=1\n`);
});

after(async () => {
  stopSigner();
  await signerStopped;
  shop.close();
});

/** The fenced blocks of the docs that are marked with a given language; `''` for those marked with none. */
function blocks(language: string): string[] {
  const found: string[] = [];
  let open: { language: string; lines: string[] } | undefined;
  for (const line of DOCS.replace(/\r\n/g, '\n').split('\n')) {
    if (!open && line.startsWith('```')) open = { language: line.slice(3).trim(), lines: [] };
    else if (open && line === '```') {
      if (open.language === language) found.push(open.lines.map((inside) => `${inside}\n`).join(''));
      open = undefined;
    } else if (open) open.lines.push(line);
  }
  assert.equal(open, undefined, 'a fenced block in the docs is not closed');
  return found;
}

/** The two paths the docs leave for the reader to fill in. */
const filled = (text: string) => text.replaceAll('/path/to/project', project.replaceAll('\\', '/')).replaceAll('/path/to/anchor', REPO.replaceAll('\\', '/'));

type Started = { command: string; args: string[]; cwd?: string };

/** Connect the official client to a server started with this command. */
async function connect({ command, args, cwd }: Started, name = 'generic-client') {
  // `node` in the docs is this runtime here.
  const transport = new StdioClientTransport({ command: command === 'node' ? process.execPath : command, args, stderr: 'pipe', ...(cwd === undefined ? {} : { cwd }) });
  let log = '';
  transport.stderr!.on('data', (chunk) => (log += chunk));
  const client = new Client({ name, version: '1.2.3' });
  await client.connect(transport);
  return { client, log: () => log };
}

const json = (result: unknown): Record<string, any> => {
  const { content, isError } = result as { content: Array<{ type: string; text: string }>; isError?: boolean };
  assert.equal(content.length, 1);
  assert.equal(content[0]!.type, 'text');
  return { ...(JSON.parse(content[0]!.text) as Record<string, any>), isError: isError === true };
};

/** How many signatures the signer has counted. */
const counted = () => readFileSync(join(stateDir(ownEnv), JOURNAL_FILE), 'utf8').trimEnd().split('\n').length - 1;

/** List, quote and pay, as any client would. Returns what the server said of itself. */
async function listQuotePay(started: Started, path: string) {
  const { client, log } = await connect(started);
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), ['quote', 'pay', 'read']);
    for (const tool of tools) {
      assert.equal(tool.inputSchema.type, 'object');
      assert.equal(tool.inputSchema.additionalProperties, false);
    }

    const report = `${shop.origin}${path}`;
    const quote = json(await client.callTool({ name: 'quote', arguments: { url: report } }));
    assert.equal(quote.status, 'priced');
    assert.equal(quote.price, '0.01');
    assert.equal(quote.pay_to, seller);
    assert.equal(quote.isError, false);

    const before = { signed: counted(), settled: facilitator.settleCalls, moved: chain.transfers };
    const paid = json(await client.callTool({ name: 'pay', arguments: { url: report, max_amount: '0.01' } }));
    assert.equal(paid.state, 'submitted', JSON.stringify(paid));
    assert.equal(paid.delivered, true);
    assert.equal(paid.isError, false);
    assert.match(paid.content, /the answer is 42/);
    assert.equal(counted(), before.signed + 1);
    assert.equal(facilitator.settleCalls, before.settled + 1);
    assert.equal(chain.transfers, before.moved + 1);

    // The rule is not the client's to widen: a recipient it does not name is refused, and nothing is signed.
    const refused = json(await client.callTool({ name: 'pay', arguments: { url: `${shop.origin}/pays-a-stranger`, max_amount: '1' } }));
    assert.equal(refused.state, 'rejected');
    assert.equal(refused.isError, true);
    assert.equal(counted(), before.signed + 1);

    return { tools, info: client.getServerVersion(), instructions: client.getInstructions() ?? '', log: log() };
  } finally {
    await client.close();
  }
}

test('started from the JSON block in the docs, a generic client lists the tools, asks a price and pays', async () => {
  const [block, ...others] = blocks('json');
  assert.ok(block && others.length === 0, 'the docs have one JSON block');
  const config = JSON.parse(filled(block)) as { mcpServers: Record<string, Started & { env?: unknown }> };
  assert.deepEqual(Object.keys(config.mcpServers), ['anchor']);
  const server = config.mcpServers.anchor!;
  assert.equal(server.env, undefined, 'the block hands the server no environment, so no key');
  // The block as written names the two paths and nothing of this machine.
  assert.match(block, /"--env-file=\/path\/to\/project\/\.env", "\/path\/to\/anchor\/packages\/mcp\/src\/main\.ts"/);

  const said = await listQuotePay({ command: server.command, args: server.args }, '/report');
  assert.match(said.log, /on base-sepolia/);
  assert.match(said.log, /This server holds no wallet key/);
});

test('started from the command line in the docs, the same', async () => {
  const lines = blocks('bash').flatMap((block) => block.split('\n')).filter((line) => line.includes(' mcp add '));
  assert.equal(lines.length, 1, 'the docs have one such command');
  const [, after] = filled(lines[0]!).split(' -- ');
  assert.ok(after, 'the server\'s command follows --');
  const [command, ...args] = after.trim().split(/\s+/);
  await listQuotePay({ command: command!, args }, '/another-report');

  // The bare command the docs lead with is the same one.
  const bare = blocks('').map((block) => block.trim()).find((block) => block.startsWith('node --env-file='));
  assert.equal(bare, lines[0]!.split(' -- ')[1]!.trim());
});

test('started by the command line tool, as "mcp install" writes it, from another folder: the same, and its files land in the project', async () => {
  const shown = blocks('').map((block) => block.trim()).find((block) => block.includes(' mcp --env '));
  assert.equal(shown, `npx -y @withanchor/cli@${DOCS_VERSION} mcp --env /path/to/project/.env`, 'the docs show the published command, at this version');
  // Before it is published, this repository's own copy of that command.
  const elsewhere = mkdtempSync(join(tmpdir(), 'generic-elsewhere-'));
  await listQuotePay({ command: process.execPath, args: [CLI_MAIN, 'mcp', '--env', envFile], cwd: elsewhere }, '/a-fourth-report');
  assert.deepEqual(readdirSync(elsewhere), [], 'the server wrote in the folder it was started in, not the project');
  assert.ok(readdirSync(join(project, '.anchor', 'responses')).length > 0, 'the paid responses are kept in the project');
});

test('the code block in the docs is the example client, and the example client runs', async () => {
  const source = readFileSync(EXAMPLE, 'utf8').replace(/\r\n/g, '\n');
  const code = source.slice(source.indexOf('*/\n') + 3);
  const [shown, ...others] = blocks('ts');
  assert.ok(shown && others.length === 0, 'the docs have one code block');
  assert.equal(shown.replace(/\r\n/g, '\n'), code, 'docs/mcp-clients.md and examples/mcp-client.ts have drifted apart');
  // It is a generic client: the official library, and nothing of any one client.
  const imports = [...code.matchAll(/from '([^']+)'/g)].map((match) => match[1]);
  assert.deepEqual(imports, ['node:fs', 'node:url', '@modelcontextprotocol/sdk/client/index.js', '@modelcontextprotocol/sdk/client/stdio.js']);

  const before = { signed: counted(), moved: chain.transfers };
  // Not waited for in one piece: the signer and the seller it needs live in this process.
  const ran = await new Promise<{ status: number; stdout: string; stderr: string }>((done) => {
    execFile(process.execPath, [EXAMPLE, envFile, `${shop.origin}/a-third-report`, '0.01'], { encoding: 'utf8', cwd: tmpdir(), timeout: 60_000 }, (error, stdout, stderr) =>
      done({ status: error ? 1 : 0, stdout, stderr }),
    );
  });
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /^tools: quote, pay, read$/m);
  assert.match(ran.stdout, /^quote: \{/m);
  const paid = JSON.parse(ran.stdout.slice(ran.stdout.indexOf('pay: ') + 5)) as { state: string; content: string };
  assert.equal(paid.state, 'submitted');
  assert.match(paid.content, /the answer is 42/);
  assert.equal(counted(), before.signed + 1);
  assert.equal(chain.transfers, before.moved + 1);

  // Without its arguments it says how it is run, and starts nothing.
  const bare = spawnSync(process.execPath, [EXAMPLE], { encoding: 'utf8' });
  assert.equal(bare.status, 2);
  assert.match(bare.stderr, /usage:/);
});

test('the example client pays for a POST with the body in a file, once, however often it is run under one name', async () => {
  const question = '{"query":"what is the answer","numResults":1}';
  const bodyFile = join(project, 'question.json');
  writeFileSync(bodyFile, question);
  const run = (...extra: string[]) =>
    new Promise<{ status: number; stdout: string; stderr: string }>((done) => {
      execFile(process.execPath, [EXAMPLE, envFile, `${shop.origin}/ask`, '0.01', ...extra], { encoding: 'utf8', cwd: tmpdir(), timeout: 60_000 }, (error, stdout, stderr) =>
        done({ status: error ? 1 : 0, stdout, stderr }),
      );
    });
  const said = (stdout: string, tool: 'quote' | 'pay') => {
    const from = stdout.indexOf(`${tool}: `) + tool.length + 2;
    const to = tool === 'quote' ? stdout.indexOf('\npay: ') : stdout.length;
    return JSON.parse(stdout.slice(from, to)) as Record<string, any>;
  };

  const before = { signed: counted(), moved: chain.transfers };
  const first = await run('ask-1', bodyFile);
  assert.equal(first.status, 0, first.stderr);
  // The price was asked with the POST and the body that was then paid for.
  assert.equal(said(first.stdout, 'quote').status, 'priced', first.stdout);
  const paid = said(first.stdout, 'pay');
  assert.equal(paid.state, 'submitted', first.stdout);
  assert.equal(paid.delivered, true);
  // The seller was sent the file's bytes, as JSON.
  assert.deepEqual(JSON.parse(paid.content), { asked: question, type: 'application/json' });
  assert.equal(counted(), before.signed + 1);
  assert.equal(chain.transfers, before.moved + 1);

  // The same name again: nothing more is signed and nothing more moves.
  const again = await run('ask-1', bodyFile);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(counted(), before.signed + 1, again.stdout);
  assert.equal(chain.transfers, before.moved + 1);

  // Without a body file the same URL is called with GET, which this seller does not price: nothing is paid.
  const get = await run('ask-as-get');
  assert.equal(get.status, 0, get.stderr);
  assert.notEqual(said(get.stdout, 'quote').status, 'priced', get.stdout);
  assert.equal(counted(), before.signed + 1);
  assert.equal(chain.transfers, before.moved + 1);
});

/** Names of models, of their makers and of clients. A sample, not a proof: what matters is that none is needed. */
const VENDORS = /openai|chatgpt|\bgpt\b|gemini|copilot|cursor|llama|mistral|codex|windsurf|deepseek|\bgrok\b|vscode|\bllm\b|language model|\bai\b|assistant|chatbot/i;

test('no tool name, description or instruction names a model, a vendor or a client, and the server treats every client alike', async () => {
  const report = `${shop.origin}/report`;
  const [block] = blocks('json');
  const server = (JSON.parse(filled(block!)) as { mcpServers: Record<string, Started> }).mcpServers.anchor!;

  // Two clients with nothing in common but the protocol.
  const seen: string[] = [];
  for (const name of ['generic-client', 'another-program-entirely']) {
    const { client } = await connect(server, name);
    try {
      const { tools } = await client.listTools();
      const quote = await client.callTool({ name: 'quote', arguments: { url: report } });
      seen.push(JSON.stringify({ tools, info: client.getServerVersion(), instructions: client.getInstructions(), capabilities: client.getServerCapabilities(), quote }));
    } finally {
      await client.close();
    }
  }
  assert.equal(seen[0], seen[1], 'the server answered two clients differently');
  assert.doesNotMatch(seen[0]!, VENDORS);
  assert.match(seen[0]!, /"name":"anchor-payments"/);

  // The definitions themselves, whatever the token is called.
  const service = { unit: { label: 'USDC', decimals: 6 } } as unknown as PaymentService;
  for (const tool of toolDefinitions(service)) {
    assert.match(tool.name, /^[a-z_]+$/);
    assert.doesNotMatch(JSON.stringify(tool), VENDORS, tool.name);
  }
  // And the sources of the package: what it says in any answer or log line comes from here.
  const src = join(import.meta.dirname, '..', 'src');
  for (const file of readdirSync(src)) {
    const text = readFileSync(join(src, file), 'utf8').replace(/Model Context Protocol/g, 'MCP');
    assert.doesNotMatch(text, VENDORS, `${file} names a model, a vendor or a client`);
  }
});

test('what those clients paid is in the project\'s ledger, and the settings file still holds no key', () => {
  const ledger = new Ledger(join(project, 'anchor.ledger.jsonl'), networkNamed('base-sepolia'));
  const states = ledger.all().map((payment) => payment.state);
  ledger.close();
  // Five payments went through: the JSON block, the command line, the command line tool, the example and the example's POST. Three were refused.
  assert.equal(states.filter((state) => state === 'submitted' || state === 'completed').length, 5, states.join(' '));
  assert.equal(states.filter((state) => state === 'rejected').length, 3, states.join(' '));
  assert.equal(chain.transfers, 5);
  assert.equal(counted(), 5);
  assert.doesNotMatch(readFileSync(envFile, 'utf8'), /^[^#\n]*PRIVATE_KEY|[0-9a-fA-F]{64}/m);
});
