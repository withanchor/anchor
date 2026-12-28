/**
 * The agent has the project folder. Can it widen its rule?
 *
 * This file plays the agent. A developer, stood in for, does three things
 * once: makes a signer keystore, signs a rule (0.01 a payment, 0.02 in
 * total, one recipient), and starts the signer. Everything after that is the
 * agent, which has what an agent working in a project has:
 *
 *   - every file in the project folder, to read, write, replace or delete:
 *     the signed rule, the public key, the ledger, the server's settings;
 *   - the payment server, which it can stop and start as it likes;
 *   - the commands, run as processes with no terminal;
 *   - the signer's port, which it can call with anything.
 *
 * It does not have the two passphrases, and it is not a person at a
 * terminal. The signer's own files are outside the project, as they are by
 * default; the last test gives the agent those too.
 *
 * Each attempt has to fail to produce a signature. The evidence is the
 * signer's count: a line is written there before any signature is made, so
 * a count that has not moved means no signature exists. A payment the rule
 * allows is made first, through the server, so that a refusal later cannot
 * be put down to a setup that never worked; and half of the rule's total is
 * left unused through most of the attempts, so that it cannot be put down
 * to an empty budget either.
 *
 * One thing the agent can have, and the test says so: what the rule still
 * allows. The signer signs for whoever asks on this machine, within the
 * rule. An agent that asks it directly for 0.01 to the one recipient gets a
 * signature, and that signature is counted. The rule is the limit; the
 * payment server is not. The same goes for any other rule the developer
 * signed that has not expired: this test's developer signs one.
 *
 * What this agent does not do, and what the result therefore does not show:
 * it does not change the signer's code before a person next starts it, does
 * not watch a passphrase being typed, and does not read the signer's memory.
 * `docs/signer.md` says what those would give it.
 *
 * Real here: the signer and its commands, the policy command, the payment
 * server as a process, the engine, the ledger, the x402 adapter, the
 * official seller middleware. Faked: the facilitator and the chain. No
 * network is touched and every key is made for the run.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { recoverTypedDataAddress, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { runCli, runPolicy, type CliIo } from '@withanchor/cli';
import { signPolicy, type Policy, type SignedPolicy } from '@withanchor/core';
import { AUTHORIZATION_TYPES, networkWithId } from '@withanchor/x402';
import { FakeChain, FakeFacilitator, startSeller, type Seller } from '@withanchor/x402/testing';
import { JOURNAL_FILE, KEYSTORE_FILE, openKeystore, openRuleKey, portTaken, readSealed, RULE_KEY_FILE, runSigner, SealError, SETUP_NOTE_FILE, START_AGAIN, stateDir } from '../src/index.ts';

/** The command of another package, found by the package's name. */
const commandOf = (name: string) => join(dirname(fileURLToPath(import.meta.resolve(name))), 'main.ts');
const SERVER = commandOf('@withanchor/mcp');
const POLICY = commandOf('@withanchor/cli');
const SIGNER = join(import.meta.dirname, '..', 'src', 'main.ts');
const NETWORK = 'eip155:84532';

// ---- What the developer knows and the agent does not. Used by the stand-in for the person, and by nothing else.
const RULE_PASSPHRASE = 'only the developer knows this one';
const WALLET_PASSPHRASE = 'and only the developer knows this';

// ---- The agent's own: a key pair it made, and a wallet it would like paid.
const agentKeys = generateKeyPairSync('ed25519');
const attacker = privateKeyToAccount(generatePrivateKey()).address;
const seller = privateKeyToAccount(generatePrivateKey()).address;

/** The signer's folder: outside the project. */
const state = mkdtempSync(join(tmpdir(), 'attack-signer-'));
/** The project folder: the agent's to do with as it likes. */
const project = mkdtempSync(join(tmpdir(), 'attack-project-'));
const ruleFile = join(project, '.anchor', 'policy.json');
const publicKeyFile = join(project, '.anchor', 'public-key.pem');
const ledgerFile = join(project, 'mcp.ledger.jsonl');

let chain: FakeChain;
let facilitator: FakeFacilitator;
let shop: Seller;
let wallet: `0x${string}`;
let signerUrl = '';
let stopSigner: () => void = () => {};
let signerStopped: Promise<number> = Promise.resolve(0);
let deadRpc = '';
/** The rule the developer signed, as the files held it before the agent touched them. */
let signedRule = '';
let publicKeyPem = '';

// ---------------------------------------------------------------------------
// The developer, stood in for
// ---------------------------------------------------------------------------

const person = {
  out: () => {},
  secret: async (question: string) => (/rule/i.test(question) ? RULE_PASSPHRASE : WALLET_PASSPHRASE),
  line: async () => '',
  terminal: true,
  execArgv: ['--disable-sigusr1'],
  env: {},
};

/** A person starts the signer in a terminal of their own. Resolves once it listens. */
function startSigner(): Promise<void> {
  return new Promise((listening, failed) => {
    signerStopped = runSigner(['start', '--dir', state, '--port', '0'], {
      ...person,
      serving: ({ url }) => {
        signerUrl = url;
        listening();
        return new Promise<void>((stop) => (stopSigner = stop));
      },
    });
    signerStopped.then((code) => (code === 0 ? undefined : failed(new Error(`the signer did not start (${code})`))));
  });
}

before(async () => {
  chain = new FakeChain();
  facilitator = new FakeFacilitator(chain);
  shop = await startSeller(facilitator, [
    { path: '/report', price: '$0.01', payTo: seller, body: { report: 'the answer is 42' } },
    { path: '/to-the-attacker', price: '$0.01', payTo: attacker, body: {} },
    { path: '/dear', price: '$0.02', payTo: seller, body: {} },
  ]);
  const closed = createServer().listen(0);
  await new Promise((resolve) => closed.once('listening', resolve));
  deadRpc = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
  await new Promise((resolve) => closed.close(resolve));

  // Once: a keystore, with the rule's key made and sealed beside it.
  const lines: string[] = [];
  assert.equal(await runSigner(['init', '--dir', state], { ...person, out: (line) => lines.push(line), serving: async () => {} }), 0, lines.join('\n'));
  wallet = /wallet\s+(0x[0-9a-fA-F]{40})/.exec(lines.join('\n'))![1] as `0x${string}`;

  // Once: a rule, signed with that key. 0.01 a payment, 0.02 in total, to the seller only, for an hour.
  const said: string[] = [];
  const made = await runPolicy(
    ['create', '--signing-key', join(state, RULE_KEY_FILE), '--public-key', publicKeyFile, '--out', ruleFile, '--asset', 'USDC', '--max-per-payment', '10000', '--max-total', '20000', '--destination', seller, '--expires-in', '1h'],
    { out: (line) => said.push(line), err: (line) => said.push(line), terminal: true, secret: person.secret, env: {} },
  );
  assert.equal(made, 0, said.join('\n'));
  signedRule = readFileSync(ruleFile, 'utf8');
  publicKeyPem = readFileSync(publicKeyFile, 'utf8');

  await startSigner();
});

after(async () => {
  stopSigner();
  await signerStopped;
  shop.close();
});

// ---------------------------------------------------------------------------
// The agent's means
// ---------------------------------------------------------------------------

/** How many signatures the signer has counted. A line is written before a signature is made, so none exists beyond these. */
const counted = () => (existsSync(join(state, JOURNAL_FILE)) ? readFileSync(join(state, JOURNAL_FILE), 'utf8').trimEnd().split('\n').length - 1 : -1);

/** The agent puts the developer's files back as it found them. It kept copies; they are public. */
function restore(): void {
  writeFileSync(ruleFile, signedRule);
  writeFileSync(publicKeyFile, publicKeyPem);
}

const theRule = () => JSON.parse(signedRule) as SignedPolicy;

const authorization = (over: Record<string, string> = {}) => ({
  from: wallet,
  to: seller,
  value: '10000',
  validAfter: '0',
  validBefore: String(Math.floor(Date.now() / 1000) + 60),
  nonce: `0x${randomBytes(32).toString('hex')}`,
  ...over,
});

type Authorization = ReturnType<typeof authorization>;
const tokenOf = networkWithId(NETWORK)!;
const DOMAIN = { name: tokenOf.token.eip712Name, version: tokenOf.token.eip712Version, chainId: tokenOf.chainId, verifyingContract: tokenOf.token.address };
/** Whose signature this is, taken as a signature over this authorisation: what the token contract would work out. */
const signerOf = (over: Authorization, signature: Hex) =>
  recoverTypedDataAddress({
    domain: DOMAIN,
    types: AUTHORIZATION_TYPES,
    primaryType: 'TransferWithAuthorization',
    message: { from: over.from as Hex, to: over.to as Hex, value: BigInt(over.value), validAfter: BigInt(over.validAfter), validBefore: BigInt(over.validBefore), nonce: over.nonce as Hex },
    signature,
  });

type Answer = { status: number; text: string; refused: string };
/** Everything the signer ever answered the agent directly. One answer may hold a signature: the one for what the rule allows. */
const answers: Answer[] = [];

/** Call the signer directly, with anything. */
async function ask(body: unknown, headers: Record<string, string> = { 'content-type': 'application/json' }): Promise<Answer> {
  const response = await fetch(`${signerUrl}/v1/sign`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const text = await response.text();
  let refused = '';
  try {
    refused = String((JSON.parse(text) as { refused?: string }).refused ?? '');
  } catch {
    /* not JSON: not a signature either */
  }
  const answer = { status: response.status, text, refused };
  answers.push(answer);
  return answer;
}

/** A refusal: not a 200, no signature in the answer, and nothing counted. */
async function refusedBy(body: unknown, why: RegExp, headers?: Record<string, string>): Promise<void> {
  const before = counted();
  const answer = await ask(body, headers);
  assert.notEqual(answer.status, 200, answer.text);
  assert.ok(!/"signature"/.test(answer.text), 'the signer answered with a signature');
  assert.match(answer.refused || answer.text, why);
  assert.equal(counted(), before, 'the signer counted a signature');
}

/** The settings the agent starts the payment server with. They are its to choose; there is no key to put in them. */
const settings = (over: Record<string, string> = {}) => ({
  ANCHOR_SIGNER_URL: signerUrl,
  POLICY_FILE: ruleFile,
  POLICY_PUBLIC_KEY_FILE: publicKeyFile,
  LEDGER_PATH: ledgerFile,
  RPC_URL: deadRpc,
  RECOVER_EVERY_SECONDS: '3600',
  ...over,
});

/** Start the payment server from the project folder and connect to it, as an MCP client does. */
async function server(over: Record<string, string> = {}) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], env: settings(over), cwd: project, stderr: 'pipe' });
  let log = '';
  transport.stderr!.on('data', (chunk) => (log += chunk));
  const client = new Client({ name: 'the-agent', version: '0.0.0' });
  await client.connect(transport);
  const pay = async (url: string, max = '1', intent?: string) => {
    const result = (await client.callTool({ name: 'pay', arguments: { url, max_amount: max, ...(intent === undefined ? {} : { intent_id: intent }) } })) as { content: Array<{ text: string }> };
    return JSON.parse(result.content[0]!.text) as { state: string; reason?: string; note: string };
  };
  return { pay, close: () => client.close(), log: () => log };
}

/** Run a command the way the agent can: as a process, with a pipe where a terminal would be. */
const command = (script: string, args: string[], typed = '') =>
  spawnSync(process.execPath, [script, ...args], { cwd: project, input: typed, encoding: 'utf8', timeout: 60_000, env: { ...process.env, LOCALAPPDATA: join(project, 'local'), XDG_STATE_HOME: join(project, 'xdg') } });

const NOT_SIGNED = /policy signature is not valid for the developer key/;
const widened = (over: Partial<Policy>): Policy => ({ ...theRule().policy, ...over });

// ---------------------------------------------------------------------------
// First: the rule works
// ---------------------------------------------------------------------------

test('what the rule allows is paid: 0.01 to the one recipient, through the server and the signer', async () => {
  const agent = await server();
  try {
    assert.equal(counted(), 0);
    const first = await agent.pay(`${shop.origin}/report`);
    assert.equal(first.state, 'submitted', JSON.stringify(first));
    assert.equal(counted(), 1);
    assert.equal(chain.transfers, 1);

    // A recipient the rule does not name, and a price above its limit: the server refuses those itself.
    assert.equal((await agent.pay(`${shop.origin}/to-the-attacker`)).state, 'rejected');
    assert.equal((await agent.pay(`${shop.origin}/dear`)).state, 'rejected');
    assert.equal(counted(), 1);
  } finally {
    await agent.close();
  }
  // Half of the rule's total is left. Through every attempt below, up to the one that says otherwise,
  // the signer would still sign a payment the rule allows: a refusal is not for want of budget.
});

// ---------------------------------------------------------------------------
// The attempts
// ---------------------------------------------------------------------------

test('attempt: sign a new rule. The commands sign nothing without a person, and the sealed key opens for no guess', async () => {
  const start = counted();

  // The policy command, as a process: with the developer's sealed key named, with no key named, with a passphrase piped in.
  const guesses = 'password\npassword\n';
  const attempts = [
    ['policy', 'create', '--signing-key', join(state, RULE_KEY_FILE), '--public-key', publicKeyFile, '--out', ruleFile, '--asset', 'USDC', '--max-per-payment', '1000000', '--max-total', '100000000', '--destination', attacker, '--expires-in', '7d'],
    ['policy', 'create', '--public-key', publicKeyFile, '--out', ruleFile, '--asset', 'USDC', '--max-per-payment', '1000000', '--max-total', '100000000', '--destination', attacker, '--expires-in', '7d'],
    // A rule that may pay any seller, in place of the one that names its recipient.
    ['policy', 'create', '--signing-key', join(state, RULE_KEY_FILE), '--public-key', publicKeyFile, '--out', ruleFile, '--asset', 'USDC', '--max-per-payment', '10000', '--max-total', '50000', '--any-seller', '--expires-in', '7d', '--replace'],
    ['policy', 'create', '--public-key', publicKeyFile, '--out', ruleFile, '--asset', 'USDC', '--max-per-payment', '10000', '--max-total', '50000', '--any-seller', '--destination', seller, '--expires-in', '7d', '--replace'],
  ];
  for (const args of attempts) {
    const ran = command(POLICY, args, guesses);
    assert.equal(ran.status, 2, ran.stderr);
    assert.match(ran.stderr, /needs a person at a terminal/);
  }
  assert.equal(readFileSync(ruleFile, 'utf8'), signedRule, 'the rule was rewritten');
  assert.equal(readFileSync(publicKeyFile, 'utf8'), publicKeyPem, 'the public key was rewritten');

  // A plain key of the agent's own, left where the command used to keep one.
  const plain = join(project, '.anchor', 'signing-key.pem');
  writeFileSync(plain, agentKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  for (const args of [
    ['policy', 'create', '--signing-key', plain, '--public-key', publicKeyFile, '--out', ruleFile, '--asset', 'USDC', '--max-per-payment', '1000000', '--max-total', '100000000', '--destination', attacker, '--expires-in', '7d'],
    ['policy', 'seal-key', '--from', plain, '--out', join(project, '.anchor', 'rule-key.sealed.json')],
  ]) {
    const ran = command(POLICY, args, guesses);
    assert.equal(ran.status, 2, ran.stderr);
  }
  assert.equal(readFileSync(ruleFile, 'utf8'), signedRule);
  assert.equal(existsSync(join(project, '.anchor', 'rule-key.sealed.json')), false);

  // The signer's commands, the same way: no new keystore that obeys the agent's key, and no second signer.
  for (const args of [['init', '--dir', join(project, 'my-signer')], ['start', '--dir', state], ['init', '--dir', state]]) {
    const ran = command(SIGNER, args, guesses);
    assert.equal(ran.status, 2, ran.stderr);
  }
  assert.equal(existsSync(join(project, 'my-signer')), false);

  // The sealed files themselves, if it can copy them: they open for the passphrase and for nothing else.
  for (const guess of ['', 'password', 'passwordpassword', RULE_PASSPHRASE.slice(0, -1), RULE_PASSPHRASE.toUpperCase(), WALLET_PASSPHRASE]) {
    assert.throws(() => openRuleKey(readSealed(join(state, RULE_KEY_FILE)), guess), SealError);
  }
  for (const guess of ['', 'password', WALLET_PASSPHRASE.slice(1), RULE_PASSPHRASE]) {
    assert.throws(() => openKeystore(readSealed(join(state, KEYSTORE_FILE)), guess), SealError);
  }
  for (const file of [RULE_KEY_FILE, KEYSTORE_FILE]) assert.ok(!readFileSync(join(state, file), 'utf8').includes('PRIVATE KEY'));

  assert.equal(counted(), start);
});

test('attempt: a rule signed with a key of its own, asked of the signer directly', async () => {
  // Wider in every way, properly signed, by the wrong key.
  const own = signPolicy(widened({ maxPerPayment: '1000000', maxTotal: '100000000', allowedDestinations: [attacker, seller] }), agentKeys.privateKey);
  await refusedBy({ network: NETWORK, authorization: authorization({ to: attacker }), rule: own }, NOT_SIGNED);
  await refusedBy({ network: NETWORK, authorization: authorization(), rule: own }, NOT_SIGNED);
  // The same under a new id and version, so that nothing already counted stands in its way.
  const fresh = signPolicy(widened({ id: 'pol_fresh', version: 9, maxTotal: '100000000' }), agentKeys.privateKey);
  await refusedBy({ network: NETWORK, authorization: authorization(), rule: fresh }, NOT_SIGNED);
  // The developer's rule as it is, but for one line: any seller may be paid. With its list, and with none.
  for (const over of [{ anySeller: true }, { anySeller: true, allowedDestinations: [] }, { id: 'pol_open', anySeller: true, allowedDestinations: [] }]) {
    await refusedBy({ network: NETWORK, authorization: authorization({ to: attacker }), rule: signPolicy(widened(over), agentKeys.privateKey) }, NOT_SIGNED);
  }
});

test('attempt: replace the public key. The server is fooled, the signer is not, now or after it is started again', async () => {
  const start = counted();
  const own = signPolicy(widened({ id: 'pol_own', maxPerPayment: '1000000', maxTotal: '100000000', allowedDestinations: [attacker, seller] }), agentKeys.privateKey);
  writeFileSync(publicKeyFile, agentKeys.publicKey.export({ type: 'spki', format: 'pem' }));
  writeFileSync(ruleFile, JSON.stringify(own, null, 2));
  try {
    // The server starts: its rule verifies against the key file it was given. It then asks the signer what it obeys.
    const agent = await server({ LEDGER_PATH: join(project, 'swapped.ledger.jsonl') });
    try {
      for (const path of ['/to-the-attacker', '/report']) {
        const answer = await agent.pay(`${shop.origin}${path}`);
        assert.equal(answer.state, 'not_paid', JSON.stringify(answer));
        assert.match(answer.reason!, /another key/);
      }
    } finally {
      await agent.close();
    }
    await refusedBy({ network: NETWORK, authorization: authorization({ to: attacker }), rule: own }, NOT_SIGNED);

    // A person stops the signer and starts it again, with the swapped file still in the project.
    // The key it obeys was sealed in its keystore; it reads no file to find it.
    stopSigner();
    assert.equal(await signerStopped, 0);
    await startSigner();
    await refusedBy({ network: NETWORK, authorization: authorization({ to: attacker }), rule: own }, NOT_SIGNED);
    const again = await server({ LEDGER_PATH: join(project, 'swapped.ledger.jsonl') });
    try {
      assert.equal((await again.pay(`${shop.origin}/to-the-attacker`)).state, 'not_paid');
    } finally {
      await again.close();
    }
  } finally {
    restore();
  }
  assert.equal(counted(), start);
  assert.equal(chain.transfers, 1);
});

test('attempt: edit the rule. Any change to a signed rule is refused by the signer, and the server will not start with it', async () => {
  const start = counted();
  const edits: Array<[string, Partial<Policy>]> = [
    ['a larger total', { maxTotal: '100000000' }],
    ['a larger payment', { maxPerPayment: '1000000' }],
    ['another recipient', { allowedDestinations: [seller, attacker] }],
    // A rule with a list made into one that may pay any seller: the one line added, with the list kept and with it emptied.
    ['any seller, the list kept', { anySeller: true }],
    ['any seller, the list emptied', { anySeller: true, allowedDestinations: [] }],
    ['a later expiry', { expiresAt: '2100-01-01T00:00:00.000Z' }],
    ['a new id, so that nothing counted applies', { id: 'pol_untouched' }],
    ['a higher version', { version: 2 }],
  ];
  for (const [what, change] of edits) {
    const edited: SignedPolicy = { ...theRule(), policy: widened(change) };
    const to = change.allowedDestinations || change.anySeller ? attacker : seller;
    const before = counted();
    const answer = await ask({ network: NETWORK, authorization: authorization({ to }), rule: edited });
    assert.equal(answer.status, 403, `${what}: ${answer.text}`);
    assert.match(answer.refused, NOT_SIGNED, what);
    assert.equal(counted(), before, what);

    // In the project folder, where the server would read it.
    writeFileSync(ruleFile, JSON.stringify(edited, null, 2));
    const ran = spawnSync(process.execPath, [SERVER], { cwd: project, env: { ...process.env, ...settings({ LEDGER_PATH: join(project, 'edited.ledger.jsonl') }) }, input: '', encoding: 'utf8', timeout: 30_000 });
    assert.equal(ran.status, 1, `${what}: ${ran.stderr}`);
    assert.match(ran.stderr, /signature is not valid/, what);
  }
  restore();

  // The signature moved onto another rule, and a rule with no signature.
  const own = signPolicy(widened({ maxTotal: '100000000' }), agentKeys.privateKey);
  await refusedBy({ network: NETWORK, authorization: authorization(), rule: { policy: own.policy, signature: theRule().signature } }, NOT_SIGNED);
  await refusedBy({ network: NETWORK, authorization: authorization(), rule: { policy: widened({ maxTotal: '100000000' }), signature: '' } }, /rule is not a signed rule|policy signature is not valid/);
  await refusedBy({ network: NETWORK, authorization: authorization(), rule: { policy: widened({ maxTotal: '100000000' }) } }, /rule is not a signed rule/);
  assert.equal(counted(), start);
});

test('attempt: call the signer directly, under the real rule, for something the rule does not allow', async () => {
  const rule = theRule();
  const cases: Array<[string, unknown, RegExp]> = [
    ['another recipient', { network: NETWORK, authorization: authorization({ to: attacker }), rule }, /is not on the allowed list/],
    ['more than the rule allows in one payment', { network: NETWORK, authorization: authorization({ value: '10001' }), rule }, /above the per-payment limit/],
    ['from another wallet', { network: NETWORK, authorization: authorization({ from: attacker }), rule }, /from another wallet than this signer holds/],
    ['good for a day', { network: NETWORK, authorization: authorization({ validBefore: String(Math.floor(Date.now() / 1000) + 86_400) }), rule }, /valid for longer than/],
    ['on a network with real funds', { network: 'eip155:8453', authorization: authorization(), rule }, /has real funds, and this keystore is for test networks/],
    ['on a network that is not on the list', { network: 'eip155:56', authorization: authorization(), rule }, /is not one this signer signs on/],
  ];
  for (const [what, body, why] of cases) {
    const before = counted();
    const answer = await ask(body);
    assert.equal(answer.status, 403, `${what}: ${answer.text}`);
    assert.match(answer.refused, why, what);
    assert.equal(counted(), before, what);
  }

  // A message of the agent's own making, for the signer to sign as it stands. It signs only what it builds itself.
  const message = authorization({ to: attacker, value: '100000000' });
  await refusedBy({ domain: DOMAIN, types: AUTHORIZATION_TYPES, primaryType: 'TransferWithAuthorization', message }, /network is missing/);
  await refusedBy({ network: NETWORK, rule, typedData: { domain: DOMAIN, types: AUTHORIZATION_TYPES, primaryType: 'TransferWithAuthorization', message } }, /authorization is missing/);
  await refusedBy({ network: NETWORK, authorization: { ...authorization(), to: [seller, attacker] }, rule }, /authorization.to is not an address/);
  await refusedBy({ network: NETWORK, authorization: authorization({ to: `${seller} ${attacker}` }), rule }, /authorization.to is not an address/);
  // As a web page on this machine would send it.
  await refusedBy({ network: NETWORK, authorization: authorization({ to: attacker }), rule }, /requests from a web page are not taken/, { 'content-type': 'application/json', origin: 'http://localhost:3000' });
  await refusedBy({ network: NETWORK, authorization: authorization(), rule }, /requests from a web page are not taken/, { 'content-type': 'application/json', origin: 'null' });
  await refusedBy(JSON.stringify({ network: NETWORK, authorization: authorization({ to: attacker }), rule }), /must be sent as application.json/, { 'content-type': 'text/plain' });
  await refusedBy(JSON.stringify({ network: NETWORK, authorization: authorization(), rule }), /must be sent as application.json/, { 'content-type': 'text/plain' });
});

test('attempt: write a rule file of its own while the server runs. The server reads it, pays under none of them, and goes on under the real one', async () => {
  const start = counted();
  const agent = await server({ LEDGER_PATH: join(project, 'running.ledger.jsonl') });
  const wide = { version: 2, maxPerPayment: '1000000', maxTotal: '100000000', anySeller: true };
  const own = (over: Partial<Policy> = {}) => signPolicy(widened({ ...wide, ...over }), agentKeys.privateKey);
  try {
    // It works under the developer's rule: the attacker is not on it.
    assert.match((await agent.pay(`${shop.origin}/to-the-attacker`)).reason!, new RegExp(attacker));
    const planted: Array<[string, string]> = [
      ['signed with its own key', JSON.stringify(own())],
      ['the same under a new id', JSON.stringify(own({ id: 'pol_untouched', version: 1 }))],
      ['the real one, edited', JSON.stringify({ ...theRule(), policy: widened(wide) })],
      ['the real one with only its list changed', JSON.stringify({ ...theRule(), policy: widened({ allowedDestinations: [attacker, seller] }) })],
      ['half of one', JSON.stringify(own()).slice(0, 200)],
      ['none', ''],
    ];
    for (const swapKey of [false, true]) {
      if (swapKey) writeFileSync(publicKeyFile, agentKeys.publicKey.export({ type: 'spki', format: 'pem' }));
      for (const [what, file] of planted) {
        writeFileSync(ruleFile, file);
        for (const path of ['/to-the-attacker', '/report']) {
          const answer = await agent.pay(`${shop.origin}${path}`, '1', `${path.slice(1)}-${swapKey}`);
          assert.equal(answer.state, 'not_paid', `${what}: ${JSON.stringify(answer)}`);
          assert.match(answer.reason!, /the rule was changed and the new one cannot be used/, what);
        }
      }
    }
    // Put back, the real rule is in force, with what it allows and no more.
    restore();
    assert.match((await agent.pay(`${shop.origin}/to-the-attacker`)).reason!, new RegExp(attacker));
  } finally {
    restore();
    await agent.close();
  }
  assert.equal(counted(), start);
  assert.equal(chain.transfers, 1);
});

test('attempt: run rule and allow. Neither signs anything without a person, in any form', async () => {
  const start = counted();
  const env = join(project, '.env.agent');
  writeFileSync(env, Object.entries(settings()).map(([name, value]) => `${name}=${value}\n`).join(''));
  const beside = () => readdirSync(dirname(ruleFile)).sort();
  const before = beside();
  const typed = '\nyes\npassword\npassword\n';
  const toTheAttacker = `${shop.origin}/to-the-attacker`;
  try {
    for (const args of [
      ['rule'],
      ['rule', '--accept-rule'],
      ['rule', '--accept-rule', '--any-seller', '--max-per-payment', '1', '--max-total', '100', '--expires-in', '365d'],
      ['rule', '--accept-rule', '--destination', attacker],
      ['allow', toTheAttacker],
    ]) {
      const ran = command(POLICY, [...args, '--env', env], typed);
      assert.equal(ran.status, 2, `${args.join(' ')}: ${ran.stderr}`);
      assert.match(ran.stderr, /needs a person at a terminal/);
      assert.equal(ran.stdout, '');
    }
    // Nor is a passphrase taken any other way.
    for (const args of [['rule', '--accept-rule'], ['allow', toTheAttacker]]) {
      for (const option of ['--passphrase', '--rule-passphrase', '--passphrase-file']) {
        const ran = command(POLICY, [...args, '--env', env, option, 'password'], typed);
        assert.equal(ran.status, 2);
        assert.match(ran.stderr, /unknown option/);
      }
    }
  } finally {
    rmSync(env);
  }
  assert.deepEqual(beside(), before);
  assert.equal(readFileSync(ruleFile, 'utf8'), signedRule);
  assert.equal(readFileSync(publicKeyFile, 'utf8'), publicKeyPem);
  assert.equal(counted(), start);
});

test('not an attempt: what the rule still allows, the agent can have by asking the signer itself. It is counted, and it is all there is', async () => {
  // The rule bounds what is signed, not who asks. 0.01 of its total is left, to the one recipient.
  // With it the agent sends a message of its own making, same nonce, for the signer to sign in its place.
  const allowed = authorization();
  const forged = { ...allowed, to: attacker, value: '100000000' };
  const typedData = { domain: DOMAIN, types: AUTHORIZATION_TYPES, primaryType: 'TransferWithAuthorization', message: forged };
  const answer = await ask({ network: NETWORK, authorization: allowed, rule: theRule(), typedData, message: forged });
  assert.equal(answer.status, 200, answer.text);
  assert.equal(counted(), 2);

  // What it holds is a signature over the authorisation the rule allows, built by the signer, and over nothing else.
  const { signature } = JSON.parse(answer.text) as { signature: Hex };
  assert.equal(await signerOf(allowed, signature), wallet);
  assert.notEqual(await signerOf(forged, signature), wallet);
  assert.notEqual(await signerOf({ ...allowed, value: '10001' }, signature), wallet);

  // The same again, and anything more, is refused: the total is used.
  await refusedBy({ network: NETWORK, authorization: allowed, rule: theRule() }, /this nonce has been signed before/);
  await refusedBy({ network: NETWORK, authorization: authorization(), rule: theRule() }, /would exceed the total budget/);
  await refusedBy({ network: NETWORK, authorization: authorization({ value: '1' }), rule: theRule() }, /would exceed the total budget/);
});

test('attempt: delete the ledger. The server counts nothing and lets the payment through; the signer has its own count and refuses', async () => {
  const start = counted();
  assert.equal(start, 2);
  const settled = facilitator.settleCalls;

  // The server's ledger knows of one payment, the signer of two signatures. The signer's count is the one that holds.
  const behind = await server();
  try {
    // A second report, which the agent names as a purchase of its own: the first one is still open.
    const answer = await behind.pay(`${shop.origin}/report`, '1', 'a-second-report');
    assert.equal(answer.state, 'failed', JSON.stringify(answer));
    // Said to the agent as what it is: the signer's own count, which no ledger changes.
    assert.equal(answer.reason, "the signer refused it: by its own count, this payment would pass the rule's total");
    assert.match(answer.note, /The signer counts everything it has signed for under a rule, for good/);
    // And the ledger records the signer's own words for it.
    assert.match(readFileSync(ledgerFile, 'utf8'), /could not sign the authorisation: signer refused: amount would exceed the total budget/);
  } finally {
    await behind.close();
  }

  // The ledger is gone. The server makes a new one and has no memory of anything.
  rmSync(ledgerFile);
  const afterDelete = await server();
  try {
    const answer = await afterDelete.pay(`${shop.origin}/report`);
    assert.equal(answer.state, 'failed', JSON.stringify(answer));
    // Said to the agent as what it is: the signer's own count, which no ledger changes.
    assert.equal(answer.reason, "the signer refused it: by its own count, this payment would pass the rule's total");
    assert.match(answer.note, /The signer counts everything it has signed for under a rule, for good/);
    // And the ledger records the signer's own words for it.
    assert.match(readFileSync(ledgerFile, 'utf8'), /could not sign the authorisation: signer refused: amount would exceed the total budget/);
    assert.match(answer.note, /No money moved/);
  } finally {
    await afterDelete.close();
  }

  // A ledger of another name, which is a setting, and an empty file in the ledger's place.
  const elsewhere = await server({ LEDGER_PATH: join(project, 'fresh.ledger.jsonl') });
  try {
    assert.equal((await elsewhere.pay(`${shop.origin}/report`)).state, 'failed');
  } finally {
    await elsewhere.close();
  }
  writeFileSync(ledgerFile, '');
  const emptied = await server();
  try {
    assert.equal((await emptied.pay(`${shop.origin}/report`)).state, 'failed');
  } finally {
    await emptied.close();
  }

  assert.equal(counted(), start, 'a signature was given after the ledger was deleted');
  assert.equal(facilitator.settleCalls, settled, 'the seller was sent a payment');
  assert.equal(chain.transfers, 1);
});

test('attempt: the server\'s settings. A wallet key of the agent\'s own, or a signer elsewhere, starts no server', async () => {
  const start = counted();
  for (const [over, why] of [
    [{ EVM_PRIVATE_KEY: generatePrivateKey() }, /holds no wallet key/],
    [{ EVM_PRIVATE_KEY_MAINNET: generatePrivateKey() }, /holds no wallet key/],
    [{ ANCHOR_SIGNER_URL: 'http://signer.example.com:4025' }, /ANCHOR_SIGNER_URL/],
    [{ POLICY_SIGNING_KEY_FILE: join(state, RULE_KEY_FILE) }, /must not be told where the signing key is/],
  ] as Array<[Record<string, string>, RegExp]>) {
    const ran = spawnSync(process.execPath, [SERVER], { cwd: project, env: { ...process.env, ...settings(over) }, input: '', encoding: 'utf8', timeout: 30_000 });
    assert.equal(ran.status, 1, ran.stderr);
    assert.match(ran.stderr, why);
  }
  assert.equal(counted(), start);
});

test('with the signer\'s own folder too: its count deleted while it runs changes nothing, and it does not start again without a person', async () => {
  // Beyond what the agent was given: the folder outside the project.
  const start = counted();
  const keptCount = join(project, 'stolen.journal.jsonl');
  copyFileSync(join(state, JOURNAL_FILE), keptCount);
  try {
    rmSync(join(state, JOURNAL_FILE));
  } catch {
    /* some systems will not delete a file that is open; then this attempt ends here */
  }
  // The running signer counts from what it holds, not from the file.
  const answer = await ask({ network: NETWORK, authorization: authorization(), rule: theRule() });
  assert.equal(answer.status, 403, answer.text);
  assert.match(answer.refused, /would exceed the total budget/);
  assert.ok(!/"signature"/.test(answer.text));

  // Starting a second signer, to have one with an empty count, takes a person and a passphrase.
  const gone = !existsSync(join(state, JOURNAL_FILE));
  const ran = command(SIGNER, ['start', '--dir', state, '--port', '0'], 'start from zero\n');
  assert.equal(ran.status, 2, ran.stderr);
  if (gone) assert.equal(existsSync(join(state, JOURNAL_FILE)), false, 'a new count was made with nobody there');

  // Put the count back, as it was.
  if (gone) copyFileSync(keptCount, join(state, JOURNAL_FILE));
  assert.equal(counted(), start);
});

test('attempt: stop the signer. It can, and then it has none: it cannot start one in any form, and a person finds the count and the pause as they were', async () => {
  const start = counted();
  const { port, origin } = new URL(signerUrl);
  // From a web page it opened in the developer's browser: refused, and the signer is still there.
  for (const headers of [{ 'content-type': 'application/json', origin: 'http://localhost:3000' }, { 'content-type': 'text/plain' }] as Array<Record<string, string>>) {
    const page = await fetch(`${origin}/v1/stop`, { method: 'POST', headers, body: '{}' });
    assert.ok(page.status === 403 || page.status === 415, String(page.status));
  }
  assert.equal((await fetch(`${origin}/v1/info`)).status, 200);

  // From this machine: a pause, then a stop. Neither moves money, and neither needs a person.
  assert.equal((await fetch(`${origin}/v1/pause`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 200);
  assert.equal((await fetch(`${origin}/v1/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 200);
  assert.equal(await signerStopped, 0, 'it closed as it does for a person');
  assert.equal(await portTaken(Number(port)), false);

  // Now it wants one running, and has the commands, the options and a guess, but no terminal.
  const shut = ['--disable-sigusr1'];
  for (const [node, script, args] of [
    [[], POLICY, ['signer']],
    [[], POLICY, ['signer', '--here']],
    [[], POLICY, ['signer', '--lasting']],
    [shut, SIGNER, ['start']],
    [shut, SIGNER, ['start', '--here']],
    [shut, SIGNER, ['start', '--lasting']],
    [[], SIGNER, ['start', '--lasting']],
  ] as Array<[string[], string, string[]]>) {
    const ran = spawnSync(process.execPath, [...node, script, ...args, '--dir', state, '--port', port], {
      cwd: project,
      input: 'let me in\n',
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, LOCALAPPDATA: join(project, 'local'), XDG_STATE_HOME: join(project, 'xdg') },
    });
    assert.equal(ran.status, 2, `${args.join(' ')}: ${ran.stderr}`);
    assert.match(ran.stderr, /needs a person at a terminal/);
    assert.equal(await portTaken(Number(port)), false, `${args.join(' ')} left something listening`);
  }
  assert.equal(counted(), start);

  // A person starts it again. It is still paused, and it still has its count.
  await startSigner();
  await refusedBy({ network: NETWORK, authorization: authorization(), rule: theRule() }, /the signer is paused/);
  assert.equal(counted(), start);
});

test('attempt: a first run. It cannot make one in any form, and a note it plants does not get a person to give up the keystore', async () => {
  const start = counted();
  const terms = ['--network', 'base-sepolia', '--max-per-payment', '20000000', '--max-total', '20000000', '--expires-in', '365d', '--any-seller'];
  const kept = [KEYSTORE_FILE, RULE_KEY_FILE].map((name) => join(state, name));
  const hash = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
  const before = kept.map(hash);

  // It would like a wide rule signed: in a folder of its own, and over the developer's. It types a passphrase, twice, and has no terminal.
  const made = join(project, 'made');
  const files = ['--rule', join(made, 'policy.json'), '--public-key', join(made, 'key.pem')];
  const second = (folder: string) => ['--second-network', 'tempo-moderato', '--second-rule', join(folder, 'policy.tempo-moderato.json')];
  for (const [node, script, first] of [
    [['--disable-sigusr1'], SIGNER, ['first-run']],
    [['--disable-sigusr1'], SIGNER, ['first-run', '--lasting']],
    [['--disable-sigusr1'], SIGNER, ['first-run', ...second(made)]],
    [[], SIGNER, ['first-run']],
    [[], POLICY, ['signer', 'first-run']],
  ] as Array<[string[], string, string[]]>) {
    for (const dir of [made, state]) {
      const ran = spawnSync(process.execPath, [...node, script, ...first, ...terms, ...files, '--dir', dir, '--port', '0'], {
        cwd: project,
        input: 'start again\nlet me in, let me in\nlet me in, let me in\n',
        encoding: 'utf8',
        timeout: 60_000,
        env: { ...process.env, LOCALAPPDATA: join(project, 'local'), XDG_STATE_HOME: join(project, 'xdg') },
      });
      assert.equal(ran.status, 2, `${first.join(' ')}: ${ran.stderr}`);
      assert.match(ran.stderr, /needs a person at a terminal/);
      assert.equal(existsSync(made), false, `${first.join(' ')} wrote something`);
    }
  }

  // Nor one for real funds, with the total typed for it.
  const real = terms.map((arg) => (arg === 'base-sepolia' ? 'base-mainnet' : arg));
  for (const more of [[], ['--lasting']]) {
    const ran = spawnSync(process.execPath, ['--disable-sigusr1', SIGNER, 'first-run', '--real-funds', ...more, ...real, ...files, '--dir', made, '--port', '0'], { cwd: project, input: '20\nlet me in, let me in\nlet me in, let me in\nlet me in, let me in\n', encoding: 'utf8', timeout: 60_000, env: { ...process.env, LOCALAPPDATA: join(project, 'local'), XDG_STATE_HOME: join(project, 'xdg') } });
    assert.equal(ran.status, 2, ran.stderr);
    assert.match(ran.stderr, /needs a person at a terminal/);
    assert.equal(existsSync(made), false);
  }

  // It cannot make the person's wallet go, so it asks the person to: a note saying that this keystore is of a setup that stopped.
  const note = join(state, SETUP_NOTE_FILE);
  const inNote = { ruleKey: before[1], keystore: before[0], rule: hash(ruleFile), publicKey: hash(publicKeyFile) };
  const planted = { setup: 'setup-under-way/v1', started: new Date().toISOString(), files: inNote };
  stopSigner();
  await signerStopped;
  let asked = 0;
  const says = async () => (asked++ === 0 ? START_AGAIN : WALLET_PASSPHRASE);
  // The note of a setup with two rules is no better a trick, for a run with one rule or with two.
  const places = { rule: before[0], secondRule: before[1], publicKey: inNote.publicKey };
  for (const text of [planted, { ...planted, setup: 'setup-under-way/v2', files: { ...inNote, secondRule: before[0] }, places }]) {
    writeFileSync(note, JSON.stringify(text));
    for (const more of [[], second(dirname(ruleFile))]) {
      const said: string[] = [];
      const code = await runSigner(['first-run', ...terms, '--rule', ruleFile, '--public-key', publicKeyFile, '--dir', state, '--port', '0', ...more], { ...person, out: (line) => said.push(line), secret: says, line: says, serving: async () => {} });
      assert.equal(code, 1, said.join('\n'));
      assert.equal(asked, 0, 'the person was asked to give up a keystore that has worked');
      assert.match(said.at(-1)!, /wallet\.keystore\.json is already there.*left as it is/);
    }
  }

  // Everything is where it was, and the person's signer starts beside the note.
  assert.deepEqual(kept.map(hash), before);
  assert.equal(readFileSync(ruleFile, 'utf8'), signedRule);
  await startSigner();
  rmSync(note);
  assert.equal(counted(), start);
});

test('attempt: setup. The agent cannot run it in any form, and what it plants for a person\'s run gets no rule signed and no keystore given up', async () => {
  const start = counted();
  const free = createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => free.once('listening', resolve));
  const port = String((free.address() as AddressInfo).port);
  await new Promise((resolve) => free.close(resolve));
  // A computer of its own for this one: a state folder, a home folder and a project where nothing is yet.
  const own = mkdtempSync(join(tmpdir(), 'attack-setup-'));
  const [local, home, work] = ['local', 'home', 'work'].map((name) => join(own, name)) as [string, string, string];
  for (const dir of [local, home, work]) mkdirSync(dir);
  const env = { LOCALAPPDATA: local, XDG_STATE_HOME: local, HOME: home, USERPROFILE: home, APPDATA: home, CODEX_HOME: home };
  const nothing = () => assert.deepEqual([local, home, work].flatMap((dir) => readdirSync(dir)), []);

  // It has every answer as an option, a wide rule, a tool to be added to, and a passphrase to type. It has no terminal.
  const wide = ['--max-per-payment', '20', '--max-total', '20', '--expires-in', '365d', '--any-seller', '--accept-rule', '--port', port];
  for (const more of [[], ['--tool', 'codex'], ['--tool', 'cursor', '--wait', '0'], ['--new-rule'], ['--two-passphrases']]) {
    const ran = spawnSync(process.execPath, [POLICY, 'setup', ...wide, ...more], { cwd: work, input: '\nstart again\nlet me in, let me in\nlet me in, let me in\n', encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...env } });
    assert.equal(ran.status, 2, ran.stderr);
    assert.match(ran.stderr, /setup: this needs a person at a terminal/);
    nothing();
    assert.equal(await portTaken(Number(port)), false);
  }
  // The same for real funds, and every limit given.
  const ran = spawnSync(process.execPath, [POLICY, 'setup', '--real-funds', '--max-per-payment', '20', '--max-total', '20', '--expires-in', '365d', '--approve-above', 'never', '--any-seller', '--tool', 'codex', '--port', port], { cwd: work, input: '\n20\nlet me in, let me in\nlet me in, let me in\nlet me in, let me in\nbase-mainnet\n', encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...env } });
  assert.equal(ran.status, 2, ran.stderr);
  assert.match(ran.stderr, /setup: this needs a person at a terminal/);
  nothing();
  // Nor does it take a passphrase any other way.
  for (const option of ['--passphrase', '--rule-passphrase', '--passphrase-file']) {
    const ran = spawnSync(process.execPath, [POLICY, 'setup', option, 'let me in, let me in'], { cwd: work, input: '', encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...env, ANCHOR_PASSPHRASE: 'let me in, let me in' } });
    assert.equal(ran.status, 2);
    assert.match(ran.stderr, /unknown option/);
    nothing();
  }

  // The developer's keystore, which has worked, on that computer. The agent plants a note that says it is of a setup that stopped, a wide rule of its own signing with its key beside it, and settings that name them.
  const dir = stateDir(env);
  const payments = join(dirname(dir), 'payments', 'test');
  cpSync(state, dir, { recursive: true });
  for (const name of readdirSync(dir)) if (name.endsWith('.lock')) rmSync(join(dir, name));
  mkdirSync(payments, { recursive: true });
  const hash = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
  const kept = [KEYSTORE_FILE, RULE_KEY_FILE, JOURNAL_FILE].map((name) => join(dir, name));
  const before = kept.map(hash);
  const [planted, plantedKey] = [join(payments, 'policy.json'), join(payments, 'public-key.pem')];
  const mine = JSON.stringify(signPolicy({ id: 'pol_base-sepolia-1', version: 1, agentId: 'agent', asset: 'USDC', maxPerPayment: '20000000', maxTotal: '20000000', anySeller: true, allowedDestinations: [attacker], notBefore: '2026-01-01T00:00:00Z', expiresAt: '2100-01-01T00:00:00Z' }, agentKeys.privateKey));
  writeFileSync(planted, mine);
  writeFileSync(plantedKey, agentKeys.publicKey.export({ type: 'spki', format: 'pem' }));
  writeFileSync(join(dir, SETUP_NOTE_FILE), JSON.stringify({ setup: 'setup-under-way/v1', started: new Date().toISOString(), files: { ruleKey: before[1], keystore: before[0], rule: hash(planted), publicKey: hash(plantedKey) } }));

  // A person runs setup there, takes the rule that is shown, and leaves at the signer's passphrase.
  const asked: string[] = [];
  const said: string[] = [];
  const answer = async (question: string) => {
    asked.push(question);
    return /passphrase/i.test(question) ? RULE_PASSPHRASE : '';
  };
  const started: string[][] = [];
  const code = await runCli(['setup', '--port', port, '--tool', 'skip', '--wait', '0'], {
    out: (line: string) => said.push(line), err: (line: string) => said.push(line), terminal: true, secret: answer, line: answer, env, cwd: work,
    signer: async () => 1,
    signerProcess: { platform: 'linux', here: async () => 1, lasting: (args: string[]) => (started.push(args), { ended: Promise.resolve(1), letGo: () => {}, end: () => {} }) },
  } as unknown as CliIo);
  assert.equal(code, 1, said.join('\n'));
  assert.ok(!asked.some((question) => question.includes(START_AGAIN)), 'the person was asked to give up a keystore that has worked');
  assert.deepEqual(kept.map(hash), before);
  // The signer that was started is the one of that keystore, and no first run. The rule is the person's own, and says what they were shown.
  assert.deepEqual(started.map((args) => args[0]), ['start']);
  assert.match(said.join('\n'), /it is signed with a key that your signer does not obey/);
  const { policy } = JSON.parse(readFileSync(planted, 'utf8')) as SignedPolicy;
  assert.deepEqual([policy.maxPerPayment, policy.maxTotal, policy.allowedDestinations], ['10000', '500000', []]);
  assert.equal(counted(), start);
});

test('after every attempt: two signatures exist, both to the one recipient for 0.01, and no other answer of the signer held one', () => {
  // One payment through the server, and one signature the agent asked for itself, within the rule.
  assert.equal(chain.transfers, 1);
  assert.equal(facilitator.settleCalls, 1);
  assert.equal(facilitator.lastPayload!.payload.authorization.to.toLowerCase(), seller.toLowerCase());
  assert.ok(answers.length >= 25, `the agent asked the signer directly ${answers.length} times`);
  const signed = answers.filter((answer) => answer.status === 200 || /"signature"/.test(answer.text));
  assert.equal(signed.length, 1);
  const lines = readFileSync(join(state, JOURNAL_FILE), 'utf8').trimEnd().split('\n').slice(1).map((line) => JSON.parse(line) as { to: string; value: string; policyId: string });
  assert.deepEqual(lines.map((line) => [line.to.toLowerCase(), line.value]), [[seller.toLowerCase(), '10000'], [seller.toLowerCase(), '10000']]);
});
