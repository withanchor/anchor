/**
 * Upgrade from the versions on npm to this one: what they left on a
 * computer is made by them, and then used by the code in this repository.
 *
 *   npm run upgrade-check
 *
 * For 0.1.0, for 0.2.0-beta.1 and for 0.2.0, each in a process and folders of
 * its own:
 *
 * 1. `npm install @withanchor/cli@<version>` in an empty folder under the
 *    system's temporary folder. This needs the npm registry.
 * 2. The old version makes everything a person would have: a keystore and a
 *    rule key with a passphrase each, settings, a signed rule, the signer's
 *    count and a ledger. It buys once. Then two answers are lost while the
 *    chain cannot be read, one after the money moved and one before, and
 *    both payments are left open.
 * 3. This version takes over the same files, with nothing converted. The
 *    ledger passes its check, the rule is read, and the old keystore opens
 *    with its old passphrase. What was bought is given again and not paid
 *    again. The open payments are asked about and never sent again: the one
 *    that moved money is found on the chain, and the other stays open. What
 *    the old version spent still counts, in the ledger and, with the ledger
 *    gone, at the signer. Then the old rule key signs the next rule, `setup`
 *    keeps the wallet, and the keystore is the same to the byte.
 * 4. A wallet for real funds that the old version sealed is started once and
 *    signs nothing: this version asks first, once, about the limits it no
 *    longer has.
 * 5. Where the old version could sell, its seller's file and sales ledger go
 *    on under this version, and the old buyer pays the new seller.
 *
 * Why the old files are not kept in the repository: a sealed keystore is a
 * key, and no key is ever put in a fixture. Every key and passphrase here is
 * made up in the run and stays in the temporary folder.
 *
 * What stands in for what is as in packages/cli/test/world.ts: the person,
 * the seller's facilitator and the chain. No signer is on a default port,
 * nobody's own state folder is touched, and no payment leaves this computer.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runCli, type CliIo } from '../packages/cli/src/index.ts';
import { makeWorld, RULE_PASSPHRASE, WALLET_PASSPHRASE } from '../packages/cli/test/world.ts';
import { JOURNAL_FILE, KEYSTORE_FILE, LIMITS_ANSWER, portTaken, runSigner, RULE_KEY_FILE, signerControl, stateDir } from '../packages/signer/src/index.ts';
import type { FakeFacilitator } from '../packages/x402/test/fakes.ts';

/** What npm has served as `latest` and as `beta`: the first release, the last beta, and the release before this one. */
const FROM = ['0.1.0', '0.2.0-beta.1', '0.2.0'] as const;
/** The versions that held real funds to limits of their own, beside the rules. Published, so this list does not grow. */
const HAD_LIMITS: readonly string[] = ['0.1.0', '0.2.0-beta.0', '0.2.0-beta.1'];
const PAY_TO = `0x${'11'.repeat(20)}`;

type OldCli = { runCli: (args: string[], io: unknown) => Promise<number>; cliVersion?: () => string };
type OldSigner = { runSigner: (args: string[], io: unknown) => Promise<number> };

const hash = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function endSigner(port: number): Promise<void> {
  await signerControl({ url: `http://127.0.0.1:${port}` }).stop();
  for (let i = 0; i < 200 && (await portTaken(port)); i++) await new Promise((resolve) => setTimeout(resolve, 20));
}

/** One person's computer, with a version on it that npm serves, a seller to buy from, and the ways to run either version. */
async function computer(version: string, installed: string) {
  const log = (line: string) => console.log(`upgrade-check: ${version}: ${line}`);
  const from = async (name: string) => (await import(pathToFileURL(join(installed, 'node_modules', '@withanchor', name, 'dist', 'src', 'index.js')).href)) as unknown;
  const old = { cli: (await from('cli')) as OldCli, signer: (await from('signer')) as OldSigner };
  assert.equal(JSON.parse(readFileSync(join(installed, 'node_modules', '@withanchor', 'cli', 'package.json'), 'utf8')).version, version);
  assert.notEqual(old.cli.runCli, runCli);

  const w = await makeWorld([
    { path: '/report', price: '$0.01', payTo: PAY_TO, body: { report: 'the first thing' } },
    { path: '/lost', price: '$0.01', payTo: PAY_TO, body: { report: 'the lost thing' } },
    { path: '/never', price: '$0.01', payTo: PAY_TO, body: { report: 'never paid for' } },
    { path: '/third', price: '$0.01', payTo: PAY_TO, body: { report: 'the third thing' } },
  ]);
  const port = await freePort();

  /** Run a command of one version as this person, and say what it printed if it ends another way than expected. */
  const run = async (which: 'old' | 'new', args: string[], expected: number, more: Partial<CliIo> = {}): Promise<string> => {
    const said: string[] = [];
    const say = (line: string) => void said.push(line);
    const io = { ...w.io, out: say, err: say, ...more };
    const code = which === 'old' ? await old.cli.runCli(args, io) : await runCli(args, io);
    const all = said.join('\n');
    assert.equal(code, expected, `${which} ${args.join(' ')} ended with ${code}, not ${expected}:\n${all}`);
    for (const passphrase of [RULE_PASSPHRASE, WALLET_PASSPHRASE]) assert.ok(!all.includes(passphrase), 'a passphrase was printed');
    return all;
  };

  /**
   * Start a signer of one version. Resolves once it listens, with what was
   * asked and how to end it. `answer`: what is typed where the answer may be
   * shown; left out, such a question fails the check.
   */
  const startSigner = async (which: 'old' | 'new', options: { dir?: string; port?: number; answer?: string } = {}) => {
    const asked: string[] = [];
    const said: string[] = [];
    let end = () => {};
    let ran: Promise<number> = Promise.resolve(0);
    const code = await new Promise<number>((listening) => {
      const io = {
        out: (line: string) => void said.push(line),
        secret: async (question: string) => {
          asked.push(question);
          return /rule/i.test(question) ? RULE_PASSPHRASE : WALLET_PASSPHRASE;
        },
        line: async (question: string) => {
          asked.push(question);
          return options.answer ?? assert.fail(`the signer asked: ${question}`);
        },
        terminal: true,
        execArgv: ['--disable-sigusr1'],
        env: w.io.env,
        serving: () => {
          listening(0);
          return new Promise<void>((stop) => (end = stop));
        },
      };
      ran = (which === 'old' ? old.signer.runSigner : runSigner)(['start', '--port', String(options.port ?? port), ...(options.dir === undefined ? [] : ['--dir', options.dir])], io as never);
      void ran.then((ended) => listening(ended));
    });
    assert.equal(code, 0, `the ${which} signer did not start:\n${said.join('\n')}`);
    return {
      asked,
      said: said.join('\n'),
      stop: async () => {
        end();
        await ran;
      },
    };
  };

  /** What the old version makes first: the two keys, the settings, and a rule with this total. Returns the settings file, which names this run's port. */
  const begin = async (total: string): Promise<{ path: string; text: string }> => {
    await run('old', ['init'], 0);
    // The settings name the default port, where a signer of this computer's owner may be. Here they name this run's.
    const found = [...filesUnder(w.project), ...filesUnder(w.own)].filter((path) => /(^|[\\/])(settings)?\.env$/.test(path));
    assert.equal(found.length, 1, 'one settings file');
    const madeWith = readFileSync(found[0]!, 'utf8');
    assert.match(madeWith, /^ANCHOR_SIGNER_URL=http:\/\/127\.0\.0\.1:4025$/m);
    const text = madeWith.replace(':4025', `:${port}`);
    writeFileSync(found[0]!, text);
    delete w.io.env.ANCHOR_SIGNER_URL;
    await run('old', ['policy', 'create', '--asset', 'USDC', '--max-per-payment', '10000', '--max-total', total, '--destination', PAY_TO, '--expires-in', '7d'], 0);
    return { path: found[0]!, text };
  };

  return { old, w, port, log, run, startSigner, begin, at: (path: string) => `${w.shop.origin}${path}` };
}

/** Buying: the wallet, the rule, the settings, the ledger and the signer's count. */
async function buyer(version: string, installed: string): Promise<void> {
  const { w, port, log, run, startSigner, begin, at } = await computer(version, installed);

  // Settings of 0.1.0 may be read from the folder the command is run in.
  const home = process.cwd();
  process.chdir(w.project);
  try {
    // ---- What the old version leaves behind.
    const settings = await begin('35000');
    const oldSigner = await startSigner('old');
    assert.match(await run('old', ['fetch', at('/report'), '--max', '0.01', '--intent', 'bought'], 0), /the first thing/);
    // The answer is lost, and the chain cannot be read: the old version cannot find out what became of the payment.
    const noChain = { ...w.io.reach, chain: new Proxy(w.chain, { get: (chain, name) => (name === 'latestBlockTime' ? () => chain.latestBlockTime() : typeof Reflect.get(chain, name) === 'function' ? async () => Promise.reject(new Error('rpc: unavailable')) : Reflect.get(chain, name)) }) };
    w.facilitator.mode = 'hang_after_execute';
    await run('old', ['fetch', at('/lost'), '--max', '0.01', '--intent', 'lost'], 3, { reach: noChain });
    w.facilitator.mode = 'hang_before_execute';
    await run('old', ['fetch', at('/never'), '--max', '0.01', '--intent', 'never'], 3, { reach: noChain });
    w.facilitator.mode = 'ok';
    await oldSigner.stop();
    assert.equal(w.chain.transfers, 2, 'two of the three moved money');
    const settled = w.facilitator.settleCalls;

    const dir = stateDir(w.io.env);
    const ledgers = [...filesUnder(w.project), ...filesUnder(w.own)].filter((path) => path.endsWith('.ledger.jsonl'));
    assert.equal(ledgers.length, 1, 'one ledger');
    const ledger = ledgers[0]!;
    const before = { keystore: hash(join(dir, KEYSTORE_FILE)), ruleKey: hash(join(dir, RULE_KEY_FILE)), ledger: readFileSync(ledger, 'utf8'), count: readFileSync(join(dir, JOURNAL_FILE), 'utf8') };
    log(`left a wallet, a rule, a payment that is paid and two that are open, in ${relative(tmpdir(), ledger).replaceAll('\\', '/')}`);

    // ---- This version, on the same files. The ledger check ends with 3: the file is sound, and payments are open.
    assert.match(await run('new', ['ledger', 'check'], 3), /payments +3: 1 completed, 2 unknown|payments +3: 2 unknown, 1 completed/);
    const rule = await run('new', ['policy', 'show'], 0);
    assert.ok(rule.includes('35000') || rule.includes('0.035'), rule);
    const newSigner = await startSigner('new');
    assert.deepEqual(newSigner.asked.map((question) => /^(\w+) passphrase/.exec(question)?.[1]), ['Wallet'], 'the old wallet passphrase, once, and nothing else');
    assert.match(await run('new', ['status'], 0), /USDC/);
    log('the ledger, the rule, the settings and the keystore are read as they are');

    assert.match(await run('new', ['fetch', at('/report'), '--max', '0.01', '--intent', 'bought'], 0), /the first thing/);
    assert.equal(w.chain.transfers, 2, 'what was bought is not paid again');
    // Asked for again: the one that moved money is found on the chain. The other is not settled and could still be, so it stays open.
    for (const name of ['lost', 'never']) await run('new', ['fetch', at(`/${name}`), '--max', '0.01', '--intent', name], 3);
    assert.deepEqual([w.chain.transfers, w.facilitator.settleCalls], [2, settled], 'nothing was sent again');
    assert.match(await run('new', ['ledger', 'check'], 3), /payments +3: 2 completed, 1 unknown/);
    log('what was bought is not paid again; of the open payments one is found on the chain, and neither is sent again');

    // 0.03 of 0.035 is spent or may be, all of it by the old version.
    assert.match(await run('new', ['fetch', at('/third'), '--max', '0.01', '--intent', 'third'], 1), /total/i);
    assert.equal(w.chain.transfers, 2, 'what the old version spent counts');
    // The same with the ledger out of the way: the signer's own count holds it.
    renameSync(ledger, `${ledger}.away`);
    assert.match(await run('new', ['fetch', at('/third'), '--max', '0.01', '--intent', 'third-again'], 1), /total/i);
    assert.equal(w.chain.transfers, 2, 'what the old signer counted counts');
    if (existsSync(ledger)) renameSync(ledger, `${ledger}.trial`);
    renameSync(`${ledger}.away`, ledger);
    log('what the old version spent still counts, in the ledger and at the signer');

    // ---- The next rule, signed with the old rule key.
    await run('new', ['rule', '--max-total', '0.03'], 0, { line: async () => '' });
    assert.match(await run('new', ['fetch', at('/third'), '--max', '0.01', '--intent', 'third'], 0), /the third thing/);
    assert.equal(w.chain.transfers, 3, 'and it pays');
    await run('new', ['ledger', 'check'], 3);
    await newSigner.stop();
    log('the old rule key signs the next rule, and it pays');

    // ---- `setup` beside all of it: the wallet is kept.
    const started: string[][] = [];
    const setUp = await run('new', ['setup', '--network', 'base-sepolia', '--port', String(port), '--any-seller', '--tool', 'skip', '--pay-url', at('/third'), '--wait', '0'], 0, {
      line: async () => '',
      pause: async () => {},
      signerProcess: {
        platform: 'linux',
        here: async () => assert.fail('a signer in this terminal'),
        lasting: (args) => {
          started.push(args);
          let end = () => {};
          const ended = runSigner(args, {
            out: () => {},
            secret: async () => WALLET_PASSPHRASE,
            line: async (question) => assert.fail(`the signer asked: ${question}`),
            terminal: true,
            execArgv: ['--disable-sigusr1'],
            lasting: { window: false, leave: () => {} },
            env: w.io.env,
            serving: () => new Promise<void>((stop) => (end = stop)),
          });
          return { ended, letGo: () => {}, end: () => end() };
        },
      },
    });
    await endSigner(port);
    assert.match(setUp, /is there already, and is kept\./);
    assert.deepEqual(started.map((args) => args[0]), ['start'], 'the old wallet\'s signer was started, and no new wallet made');
    log(`setup keeps the wallet${w.chain.transfers === 4 ? ' and makes its payment' : ''}`);

    assert.equal(hash(join(dir, KEYSTORE_FILE)), before.keystore, 'the keystore is the same to the byte');
    assert.equal(hash(join(dir, RULE_KEY_FILE)), before.ruleKey, 'the rule key is the same to the byte');
    assert.equal(readFileSync(settings.path, 'utf8'), settings.text, 'the settings are left as they are');
    assert.ok(readFileSync(ledger, 'utf8').startsWith(before.ledger), 'the ledger was only added to');
    assert.ok(readFileSync(join(dir, JOURNAL_FILE), 'utf8').startsWith(before.count), 'the signer\'s count was only added to');
  } finally {
    process.chdir(home);
    await w.close();
  }
}

/**
 * A wallet for real funds that the old version sealed. Only started: nothing
 * is signed, and no ledger, rule or network is there. Versions before 0.2.0
 * held it to 0.10 a payment and 2.00 in all, and this one does not, so the
 * first start asks once whether the person knows. A wallet that 0.2.0 sealed
 * never had those limits, and is not asked.
 */
async function realFundsWallet(version: string, installed: string): Promise<void> {
  const { old, w, log, startSigner } = await computer(version, installed);
  try {
    const dir = join(w.own, 'real-funds-wallet');
    const said: string[] = [];
    const made = await old.signer.runSigner(['init', '--real-funds', '--dir', dir], { out: (line: string) => said.push(line), secret: w.io.secret, line: async () => '', terminal: true, execArgv: [], env: w.io.env, serving: async () => {} });
    assert.equal(made, 0, said.join('\n'));
    const keystore = hash(join(dir, KEYSTORE_FILE));
    const first = await startSigner('new', { dir, port: await freePort(), answer: LIMITS_ANSWER });
    await first.stop();
    if (!HAD_LIMITS.includes(version)) {
      assert.deepEqual(first.asked.map((question) => question.split(' ')[0]), ['Wallet'], 'the old wallet passphrase, and nothing about limits it never had');
      assert.doesNotMatch(first.said, /The fixed limits are gone/);
      assert.equal(hash(join(dir, KEYSTORE_FILE)), keystore, 'the keystore is the same to the byte');
      log('a real-funds wallet opens with its passphrase, and is asked nothing about limits it never had');
      return;
    }
    assert.deepEqual(first.asked.map((question) => question.split(' ')[0]), ['Type', 'Wallet'], 'the limits, and then the old wallet passphrase');
    assert.match(first.said, /The fixed limits are gone/);
    const second = await startSigner('new', { dir, port: await freePort() });
    await second.stop();
    assert.deepEqual(second.asked.map((question) => question.split(' ')[0]), ['Wallet'], 'asked once');
    assert.equal(hash(join(dir, KEYSTORE_FILE)), keystore, 'the keystore is the same to the byte');
    log('a real-funds wallet opens, once the person has typed that no fixed limit holds it any more');
  } finally {
    await w.close();
  }
}

/** Serve on a free port of this computer. */
async function listen(answer: RequestListener): Promise<{ url: string; close: () => void }> {
  const server = createServer(answer).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => void server.close() };
}

/** The fake facilitator over HTTP, with the three requests a seller makes. */
const facilitatorOver = (facilitator: FakeFacilitator): RequestListener => async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const { paymentPayload, paymentRequirements } = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { paymentPayload: never; paymentRequirements: never };
  const path = new URL(req.url ?? '/', 'http://facilitator.invalid').pathname;
  const said = path === '/supported' ? await facilitator.getSupported() : path === '/verify' ? await facilitator.verify(paymentPayload, paymentRequirements) : path === '/settle' ? await facilitator.settle(paymentPayload) : undefined;
  res.writeHead(said === undefined ? 404 : 200, { 'content-type': 'application/json' }).end(JSON.stringify(said ?? { errorMessage: 'not found' }));
};

/** Selling, from the version that first had it: the seller's file, the sales ledger, and what it earned. */
async function seller(version: string, installed: string): Promise<void> {
  const { w, log, run, startSigner, begin } = await computer(version, installed);
  const facilitator = await listen(facilitatorOver(w.facilitator));
  const api = await listen((_req, res) => void res.writeHead(200, { 'content-type': 'text/plain' }).end('what the API answers'));
  const home = process.cwd();
  process.chdir(w.project);
  try {
    await begin('50000');
    const signer = await startSigner('old');
    const config = join(w.project, 'seller.json');
    const text = JSON.stringify({
      version: 1,
      upstream: { url: api.url },
      listen: { port: 0 },
      payTo: PAY_TO,
      facilitator: { use: 'payai' },
      routes: [{ method: 'GET', path: '/v1/fact', price: '0.01' }],
      refunds: { terms: 'Full refund if the API fails.', contact: 'mailto:a@example.com', windowDays: 7 },
    });
    writeFileSync(config, text);
    /** Run the proxy of one version while `during` goes on. `confirms`: it looks for its sales on the chain, or does not get to it. */
    const sell = (which: 'old' | 'new', confirms: boolean, during: (url: string) => Promise<void>) =>
      run(which, ['sell', 'start', '--config', config], 0, {
        sellerReach: { facilitatorUrl: facilitator.url, chain: w.chain, finalised: w.chain, confirmEveryMs: confirms ? 50 : 0 },
        stopSeller: ({ url }) => during(url),
      });
    const buys = (intent: string) => async (url: string) => {
      assert.match(await run('old', ['fetch', `${url}/v1/fact`, '--max', '0.01', '--intent', intent], 0), /what the API answers/);
    };
    await sell('old', false, buys('one'));
    const sales = join(w.project, 'sales.ledger.jsonl');
    const before = readFileSync(sales, 'utf8');
    assert.equal(w.chain.transfers, 1);
    // The old proxy stopped before it saw that sale on the chain. This version reads it, and decides it from the chain.
    assert.match(await run('new', ['ledger', 'check', sales], 3), /sales +1: 1 claimed/);
    await sell('new', false, buys('two'));
    assert.equal(w.chain.transfers, 2);
    await sell('new', true, async () => {
      const decided = async () => (await runCli(['ledger', 'check', sales], { ...w.io, out: () => {}, err: () => {} })) === 0;
      for (let i = 0; i < 200 && !(await decided()); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    });
    assert.match(await run('new', ['ledger', 'check', sales], 0), /sales +2: 2 /);
    assert.equal(w.chain.transfers, 2, 'a start charges nobody');
    const earned = await run('new', ['sell', 'earnings', '--config', config], 0);
    assert.match(earned, /0\.02/, earned);
    assert.ok(readFileSync(sales, 'utf8').startsWith(before), 'the sales ledger was only added to');
    assert.equal(readFileSync(config, 'utf8'), text, 'the seller\'s file is left as it is');
    await signer.stop();
    log('a seller\'s file and its sales go on, and the old buyer pays the new seller');
  } finally {
    process.chdir(home);
    api.close();
    facilitator.close();
    await w.close();
  }
}

/** Everything a version left, one after the other. Throws at the first thing that is not as it should be. */
async function upgradeFrom(version: string, installed: string): Promise<void> {
  await buyer(version, installed);
  await realFundsWallet(version, installed);
  if (existsSync(join(installed, 'node_modules', '@withanchor', 'seller'))) await seller(version, installed);
  console.log(`upgrade-check: ${version}: passed`);
}

/** Run a program and pass on what it says. Rejects when it does not end with 0. */
const ran = (command: string, args: string[], options: { cwd?: string; shell?: boolean } = {}): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'inherit'] });
    child.stdout.on('data', (chunk: Buffer) => process.stdout.write(chunk));
    child.once('error', reject);
    child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${command} ${args.join(' ')} ended with ${code}`))));
  });

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [version, installed] = process.argv.slice(2);
  if (version !== undefined && installed !== undefined) await upgradeFrom(version, installed);
  else {
    const top = realpathSync(mkdtempSync(join(tmpdir(), 'anchor-upgrade-check-')));
    const each = await Promise.allSettled(
      FROM.map(async (name) => {
        const folder = join(top, name);
        mkdirSync(folder);
        writeFileSync(join(folder, 'package.json'), '{ "name": "upgrade-check", "private": true, "type": "module" }\n');
        // One line for a shell, because npm is a script on Windows. Nothing in it comes from outside this file.
        await ran(`npm install --no-save --ignore-scripts --no-audit --no-fund --silent @withanchor/cli@${name}`, [], { cwd: folder, shell: true });
        await ran(process.execPath, [fileURLToPath(import.meta.url), name, folder]);
      }),
    );
    const failed = each.flatMap((one) => (one.status === 'rejected' ? [one.reason as Error] : []));
    for (const error of failed) console.error(`upgrade-check: ${error.message}`);
    if (failed.length > 0) process.exitCode = 1;
    else console.log(`upgrade-check: passed from ${FROM.join(' and from ')}, on ${process.platform} with Node ${process.version}`);
  }
}
