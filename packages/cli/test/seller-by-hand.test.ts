/**
 * "Selling by hand" (site/src/content/docs/sell-by-hand.mdx), run here line by
 * line, as it is written (PLAN-4 task 4.6.7; a page of its own since the 0.2.0
 * plan's step 8.1). The page that leads, sell.mdx, is run by
 * seller-quickstart.test.ts. The small API is the one sell.mdx shows.
 *
 * Every command line in the page's fenced `bash` blocks is read from the
 * file and run in a clean temporary folder, in order: the small API the
 * page points to is saved and started, `sell init` is answered as the page shows, `sell start` is left
 * running, a buyer pays one priced request, and `sell earnings` and `sell
 * receipt` are read. It ends with one sale confirmed in the seller's ledger
 * and a receipt for it. If the page changes a command, this test runs the
 * new one. If it adds a command this test does not know, the test fails.
 *
 * What stands in for what, because a test has no terminal, no faucet and no
 * network:
 *
 *   the person              passphrases made up for the run, and the answers
 *                           to `sell init`'s questions read from the page
 *   `npx @withanchor/cli@beta <args>`
 *                           `runCli(<args>)` in this process: the function the
 *                           command's entry point calls with the same arguments.
 *                           The beta is what this repository's version is
 *   `node fact-api.mjs`     sell.mdx's `fact-api.mjs` block, saved in an empty
 *                           folder of its own and run there as a process of its
 *                           own, on a free port (`PORT=0`). The page answers
 *                           `sell init` with the address it prints by default;
 *                           here, with the address it printed
 *   `sell start`            left running, as in its own terminal. The proxy is
 *                           the real one, on a free port; the page's requests to
 *                           its default address reach it there. x402.org's
 *                           facilitator is a fake one on localhost, the chain a
 *                           fake chain
 *   `npx @withanchor/cli signer`
 *                           the signer started in this process on a port of its own
 *   the faucet              nothing: the fake chain does not look at balances
 *
 * Two words in the page are the reader's own, and the page says so where
 * they appear. They are the only words this test changes, and it changes
 * them the way the page tells the reader to:
 *
 *   0xYourAddress     the address the seller is paid at: a made-up address here
 *   sale_YourSaleId   the sale's id, which the proxy prints once the chain
 *                     confirms the sale: read here from what it printed
 *
 * A reader who leaves either in is refused, with nothing signed, written or
 * paid; the last test shows that.
 *
 * So this shows that the commands, with the files and defaults each of them
 * leaves for the next, add up to one confirmed sale and its receipt. It does
 * not show x402.org's facilitator, the real chain or the faucet.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { decimalFromUnits, Ledger, SaleLedger, unitsFromDecimal } from '@withanchor/core';
import { parseSellerConfig } from '@withanchor/seller';
import { fetchOnNewConnection, networkNamed } from '@withanchor/x402';
import type { FakeFacilitator } from '@withanchor/x402/testing';
import { FAUCET_URL, INIT_LEDGER, profileDir, runCli, sellerDir, type CliIo } from '../src/index.ts';
import { makeWorld, RULE_PASSPHRASE, WALLET_PASSPHRASE, type World } from './world.ts';

const REPO = join(import.meta.dirname, '..', '..', '..');
const read = (...path: string[]) => readFileSync(join(REPO, ...path), 'utf8').replace(/\r\n/g, '\n');
const PAGE = read('site', 'src', 'content', 'docs', 'sell-by-hand.mdx');
/** The page that shows the small API, which this page points to. */
const API_PAGE = read('site', 'src', 'content', 'docs', 'sell.mdx');
const home = process.cwd();

/** The version of this repository: npm's `beta` tag while it is a pre-release, and no tag after that. */
const RUN = `npx @withanchor/cli${(JSON.parse(read('packages', 'cli', 'package.json')) as { version: string }).version.includes('-') ? '@beta' : ''} `;
const YOUR_ADDRESS = '0xYourAddress';
const YOUR_SALE = 'sale_YourSaleId';
const NET = networkNamed('base-sepolia');

/** The fenced blocks of a page with their language, as a person sees them: the indentation of a step taken off. */
function blocks(text: string): { language: string; lines: string[] }[] {
  const found: { language: string; lines: string[] }[] = [];
  let open: { language: string; lines: string[]; indent: number } | undefined;
  for (const line of text.split('\n')) {
    const bare = line.trim();
    if (open === undefined && bare.startsWith('```')) open = { language: bare.slice(3).trim(), lines: [], indent: line.indexOf('```') };
    else if (open !== undefined && bare === '```') {
      found.push({ language: open.language, lines: open.lines });
      open = undefined;
    } else if (open !== undefined) open.lines.push(line.slice(Math.min(open.indent, line.length - line.trimStart().length)).trimEnd());
  }
  assert.equal(open, undefined, 'a fenced block in the page is not closed');
  return found;
}

/** The command lines in the `bash` blocks, in order, as a shell reads them: comments and empty lines are not commands. */
function commands(text: string): string[] {
  return blocks(text)
    .filter((block) => block.language === 'bash')
    .flatMap((block) => block.lines.map((line) => line.replace(/\s+#.*$/, '').trim()))
    .filter((line) => line !== '' && !line.startsWith('#'));
}

/**
 * A line's words, as every shell a reader may use (bash, zsh, PowerShell)
 * reads them: split on spaces, and a word in single quotes taken as it is.
 * Anything else a shell would read differently fails the test.
 */
function words(line: string): string[] {
  return line.split(/\s+/).map((word) => {
    const quoted = /^'([^']*)'$/.exec(word);
    if (quoted) return quoted[1]!;
    assert.doesNotMatch(word, /["'`\\$|&;<>(){}[\]*?~]/, `the line needs a shell to read it: ${line}`);
    return word;
  });
}

/** Lines of the page that are not `npx @withanchor/cli`, and what is done for each. */
const NOT_THE_COMMAND: Record<string, string> = {
  'node fact-api.mjs': 'sell.mdx\'s fact-api.mjs, saved in a folder of its own and run there as a process of its own, on a free port',
};

/** The arguments of a line that runs the command, or undefined. */
const argsOf = (line: string): string[] | undefined => (line.startsWith(RUN) ? words(line.slice(RUN.length)) : undefined);

/** The facilitator's HTTP interface, over the fake facilitator and the fake chain: x402.org's, as the proxy reaches it. */
async function facilitatorAt(facilitator: FakeFacilitator): Promise<{ url: string; server: Server; asked: string[] }> {
  const asked: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');
    const body = text === '' ? undefined : JSON.parse(text);
    const path = new URL(req.url ?? '/', 'http://facilitator.invalid').pathname;
    asked.push(`${req.method} ${path}`);
    const answer = async () => {
      if (req.method === 'GET' && path === '/supported') return facilitator.getSupported();
      if (req.method === 'POST' && path === '/verify') return facilitator.verify(body.paymentPayload, body.paymentRequirements);
      if (req.method === 'POST' && path === '/settle') return facilitator.settle(body.paymentPayload);
      return undefined;
    };
    const result = await answer();
    res.writeHead(result === undefined ? 404 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result ?? { errorMessage: 'not found' }));
  });
  server.keepAliveTimeout = 60_000;
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, asked };
}

/** `fact-api.mjs`, as a reader copies it from the page this one points to. */
const API_BLOCK = blocks(API_PAGE).filter((block) => block.language === 'js title="fact-api.mjs"');
const API_FILE = `${(API_BLOCK[0]?.lines ?? []).join('\n')}\n`;
const SAMPLE_PORT = /process\.env\.PORT \?\? (\d+)/.exec(API_FILE)?.[1];

/** `node fact-api.mjs`, saved in an empty folder and run there on a free port. Resolves with the address it printed. */
function startSampleApi(): Promise<{ process: ChildProcess; url: string }> {
  const folder = mkdtempSync(join(tmpdir(), 'fact-api-'));
  writeFileSync(join(folder, 'fact-api.mjs'), API_FILE);
  const child = spawn(process.execPath, ['fact-api.mjs'], { cwd: folder, env: { ...process.env, PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  return new Promise((resolve, reject) => {
    let printed = '';
    child.stdout!.on('data', (chunk: Buffer) => {
      printed += chunk.toString('utf8');
      const url = /Fact API on (http:\/\/\S+)/.exec(printed)?.[1];
      if (url) resolve({ process: child, url });
    });
    child.once('exit', (code) => reject(new Error(`fact-api.mjs ended (${code}) before it listened: ${printed}`)));
    child.once('error', reject);
  });
}

/** Wait until `condition` holds, looking every few milliseconds. */
async function until(condition: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const QUESTIONS = blocks(PAGE).filter((block) => block.language === 'text');
const LINES = commands(PAGE);
const at = (start: string) => LINES.findIndex((line) => line === `${RUN}${start}`.trim() || line.startsWith(`${RUN}${start} `));

describe('selling by hand', () => {
  const sellerPayTo = privateKeyToAccount(generatePrivateKey()).address;
  let w: World;
  let facilitator: Awaited<ReturnType<typeof facilitatorAt>>;
  let api: Awaited<ReturnType<typeof startSampleApi>> | undefined;
  let stopProxy: () => void = () => {};
  let proxyRun: Promise<number> | undefined;
  const proxyLog: string[] = [];

  before(async () => {
    assert.equal(API_BLOCK.length, 1, 'sell.mdx shows fact-api.mjs, once');
    assert.ok(SAMPLE_PORT, 'fact-api.mjs no longer says its default port in the form this test reads');
    w = await makeWorld([]);
    facilitator = await facilitatorAt(w.facilitator);
    process.chdir(w.project);
  });

  after(async () => {
    process.chdir(home);
    stopProxy();
    await proxyRun;
    api?.process.kill();
    facilitator?.server.close();
    await w?.close();
  });

  test('it names every step, in an order that can work, on Base Sepolia through x402.org\'s facilitator', () => {
    assert.equal(QUESTIONS.length, 1, 'the page shows what sell init asks, in one text block');
    const order = ['sell init', 'sell start', 'init', 'policy create', 'signer', 'fetch', 'sell earnings', 'sell receipt'].map((step) => [step, at(step)] as const);
    for (const [step, index] of order) assert.ok(index >= 0, `the page has no "${RUN}${step}" line`);
    for (let i = 1; i < order.length; i++) assert.ok(order[i - 1]![1] < order[i]![1], `"${order[i - 1]![0]}" comes before "${order[i]![0]}"`);
    assert.equal(LINES[0], 'node fact-api.mjs', 'the API is started first');
    assert.ok(LINES.indexOf('node fact-api.mjs') < at('sell init'), 'the API is running before a price is put on it');
    // Nothing on the page needs a clone of the repository, and every command is the beta's.
    assert.doesNotMatch(PAGE, /git clone|npm install|npm run /);
    for (const line of LINES) assert.ok(!line.startsWith('npx ') || line.startsWith(RUN), `not the beta's command line: ${line}`);
    // It sends a beginner to the one command, and to the page with the small API.
    const opening = PAGE.slice(0, PAGE.indexOf('<Steps>')).replace(/\s+/g, ' ');
    assert.match(opening, /begin with \[Sell an API\]\(\/docs\/sell\/\): one command, `sell setup`/);
    assert.match(PAGE.replace(/\s+/g, ' '), /the sample `fact-api\.mjs` from \[Sell an API\]\(\/docs\/sell\/\)/, 'it says where fact-api.mjs is');
    for (const line of LINES) {
      assert.ok(argsOf(line) !== undefined || line in NOT_THE_COMMAND, `the page has a command this test does not know how to run: ${line}`);
    }
    // The prose says where the buyer's test USDC comes from, which network and facilitator, and where earnings go.
    assert.ok(PAGE.includes(FAUCET_URL), 'the page names the faucet');
    assert.match(PAGE, /Base Sepolia/);
    assert.match(PAGE, /x402\.org/);
    assert.match(PAGE, /the facilitator \(x402org\) answered; priced routes are open/, 'the page names the line the proxy prints');
    // It says where to read about the other facilitators, Coinbase's among them.
    assert.match(PAGE, /\/docs\/facilitators\//);
    assert.match(PAGE, /confirmed at the finalised block/, 'the page says which line to wait for before the earnings');
    // The reader's own words are where the page says, and nowhere else.
    assert.ok(QUESTIONS[0]!.lines.some((line) => line.endsWith(`: ${YOUR_ADDRESS}`)), 'sell init is answered with the reader\'s address');
    assert.deepEqual(LINES.filter((line) => line.includes(YOUR_ADDRESS)).map((line) => argsOf(line)?.[0]), ['policy'], 'the buyer\'s rule names the seller\'s address');
    assert.deepEqual(LINES.filter((line) => line.includes(YOUR_SALE)), [`${RUN}sell receipt ${YOUR_SALE}`]);
  });

  test('run as written in a clean folder, the commands end in one sale confirmed in the seller\'s ledger, and a receipt for it', async () => {
    assert.deepEqual(readdirSync(w.project), [], 'the folder is clean');
    const transcript = [...QUESTIONS[0]!.lines];
    let proxyUrl: string | undefined;
    let defaultProxy: string | undefined;
    let saleId: string | undefined;
    const ran: { line: string; code: number; out: string; err: string }[] = [];

    // The person's own words, as the page tells them to fill them in.
    const own = (word: string) => word.replace(YOUR_ADDRESS, sellerPayTo).replace(YOUR_SALE, saleId ?? YOUR_SALE);

    // `sell init` is answered with what the page shows, question by question.
    w.io.line = async (question: string) => {
      const line = transcript.shift();
      assert.ok(line !== undefined, `sell init asked what the page does not show: ${question}`);
      assert.ok(line === question.trimEnd() || line.startsWith(question), `the page shows\n  ${line}\nwhere sell init asks\n  ${question}`);
      const answer = line.length > question.trimEnd().length ? line.slice(question.length) : '';
      // The API's address: the one fact-api.mjs printed, which by default is the one the page shows.
      if (answer === `http://127.0.0.1:${SAMPLE_PORT}`) return api!.url;
      return own(answer);
    };
    // The buyer's requests to the proxy's default address reach it where it listens.
    w.io.reach = {
      ...w.io.reach,
      fetch: (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        return fetchOnNewConnection(defaultProxy !== undefined && proxyUrl !== undefined && url.startsWith(defaultProxy) ? proxyUrl + url.slice(defaultProxy.length) : url, init);
      },
    };

    for (const line of LINES) {
      if (line === 'node fact-api.mjs') {
        api = await startSampleApi();
        continue;
      }
      const args = argsOf(line)!.map(own);
      w.out.length = 0;
      w.err.length = 0;

      if (args[0] === 'sell' && args[1] === 'start') {
        // Left running in a terminal of its own: what it prints is that terminal's.
        let listening: (url: string) => void = () => {};
        const listened = new Promise<string>((resolve) => (listening = resolve));
        const io: CliIo = {
          ...w.io,
          out: (said) => (w.said.push(said), proxyLog.push(said)),
          err: (said) => (w.said.push(said), proxyLog.push(said)),
          sellerReach: { facilitatorUrl: facilitator.url, chain: w.chain, finalised: w.chain, confirmEveryMs: 50, port: 0 },
          stopSeller: (seller) => {
            listening(seller.url);
            return new Promise<void>((stop) => (stopProxy = stop));
          },
        };
        proxyRun = runCli(args, io);
        proxyUrl = await Promise.race([listened, proxyRun.then((code) => assert.fail(`sell start ended (${code}): ${proxyLog.join('\n')}`))]);
        await until(() => proxyLog.some((said) => said.includes('priced routes are open')), 'the facilitator to answer');
        continue;
      }
      // The person waits for the line the page names before reading the earnings.
      if (args[0] === 'sell' && args[1] === 'earnings') {
        await until(() => proxyLog.some((said) => / confirmed at the finalised block, in 0x/.test(said)), 'the sale to be confirmed');
        saleId = /(sale_[0-9a-f]{32}) confirmed at the finalised block/.exec(proxyLog.join('\n'))?.[1];
      }
      if (args[0] === 'sell' && args[1] === 'receipt') args[2] = own(argsOf(line)![2]!);
      // Never a request to anywhere but the proxy.
      if (args[0] === 'fetch') assert.ok(args[1]!.startsWith(`${defaultProxy}/`), `${args[1]} is not the proxy, and this test asks nothing else`);

      const code = await runCli(args, w.io);
      ran.push({ line, code, out: w.out.join('\n'), err: w.err.join('\n') });
      assert.equal(code, 0, `${line}\n${w.said.join('\n')}`);

      if (args[0] === 'sell' && args[1] === 'init') {
        assert.deepEqual(transcript, [], 'sell init asked every question the page shows');
        // The proxy listens by default where the page's requests go.
        const config = parseSellerConfig(readFileSync(join(sellerDir('default', w.io.env), 'seller.json'), 'utf8'), {});
        defaultProxy = `http://${config.listen.host}:${config.listen.port}`;
      }
    }

    // The file sell init wrote: Base Sepolia, x402.org's facilitator, the reader's address, the API fact-api.mjs printed.
    const file = JSON.parse(readFileSync(join(sellerDir('default', w.io.env), 'seller.json'), 'utf8'));
    assert.equal(file.network, 'base-sepolia');
    assert.deepEqual(file.facilitator, { use: 'x402org' });
    assert.equal(file.payTo, sellerPayTo);
    assert.equal(file.upstream.url, api!.url);
    assert.ok(proxyLog.some((said) => said.includes(`paid to ${sellerPayTo}, through x402org`)), proxyLog.join('\n'));
    // The facilitator was asked to verify and settle, once each.
    assert.equal(facilitator.asked.filter((call) => call === 'POST /verify').length, 1);
    assert.equal(facilitator.asked.filter((call) => call === 'POST /settle').length, 1);
    assert.equal(w.chain.transfers, 1);

    // The buyer got fact-api.mjs's answer, and paid 0.01 USDC to the seller.
    const paid = ran.filter((step) => step.line.startsWith(`${RUN}fetch `));
    assert.equal(paid.length, 1, 'one payment on the page');
    const answer = JSON.parse(paid[0]!.out);
    assert.equal(answer.topic, 'usdc');
    assert.match(answer.fact, /USDC has six decimal places/);
    assert.match(paid[0]!.err, /paid 0\.01 USDC/);
    const [payment, ...otherPayments] = Ledger.read(join(profileDir('test', w.io.env), INIT_LEDGER), NET);
    assert.deepEqual(otherPayments, []);
    assert.equal(payment!.state, 'completed');
    assert.equal(payment!.request.destination.toLowerCase(), sellerPayTo.toLowerCase());

    // One sale in the seller's ledger, confirmed from the chain at its finalised block.
    const ledger = join(sellerDir('default', w.io.env), 'sales.ledger.jsonl');
    const [sale, ...otherSales] = SaleLedger.read(ledger, { network: { id: NET.id, realFunds: false }, payTo: sellerPayTo });
    assert.deepEqual(otherSales, []);
    assert.equal(sale!.state, 'confirmed');
    assert.equal(sale!.id, saleId);
    assert.equal(sale!.amounts.settled, unitsFromDecimal('0.01', 6));
    assert.equal(sale!.request.route, 'GET /v1/fact');
    // Paid by the wallet the buyer's init made, which init printed.
    const wallet = /0x[0-9a-fA-F]{40}/.exec(ran.find((step) => step.line === `${RUN}init`)!.out)?.[0];
    assert.equal(sale!.request.payer.toLowerCase(), wallet?.toLowerCase());

    // The earnings count it, and the receipt is for it.
    const earnings = ran.find((step) => step.line === `${RUN}sell earnings`)!;
    assert.match(earnings.out, /^total\s+1 sale\s+0\.01 USDC$/m);
    const receipt = ran.find((step) => step.line.startsWith(`${RUN}sell receipt `))!;
    for (const fact of [sellerPayTo, sale!.request.payer, sale!.transaction!, 'GET /v1/fact', `${decimalFromUnits(sale!.amounts.settled!, 6)} USDC`]) {
      assert.ok(receipt.out.toLowerCase().includes(fact.toLowerCase()), `the receipt does not say ${fact}:\n${receipt.out}`);
    }
  });

  test('what the commands left behind is in the person\'s own folder, and no secret is in the project or was printed', () => {
    assert.deepEqual(readdirSync(w.project), [], 'the folder the commands were run in is as it was');
    const selling = sellerDir('default', w.io.env);
    for (const file of ['seller.json', 'sales.ledger.jsonl']) assert.ok(existsSync(join(selling, file)), `${file} is in the seller's folder`);
    assert.ok(!selling.startsWith(w.project));
    const all = w.said.join('\n');
    assert.ok(!all.includes(RULE_PASSPHRASE) && !all.includes(WALLET_PASSPHRASE));
    const config = readFileSync(join(selling, 'seller.json'), 'utf8');
    assert.doesNotMatch(config, /PRIVATE KEY|[0-9a-fA-F]{64}/, 'the seller\'s file holds no key');
  });
});

describe('the reader\'s own words, left in as the page shows them', () => {
  test('are refused, with nothing signed, written or paid', async () => {
    const own = mkdtempSync(join(tmpdir(), 'sell-own-'));
    const said: string[] = [];
    const io = {
      out: (line: string) => said.push(line),
      err: (line: string) => said.push(line),
      terminal: true,
      secret: async () => assert.fail('nothing secret is asked before the address is checked'),
      env: { LOCALAPPDATA: own, XDG_STATE_HOME: own } as Record<string, string | undefined>,
      cwd: mkdtempSync(join(tmpdir(), 'sell-project-')),
      signer: async () => assert.fail('no signer is started'),
    } as CliIo;

    // The rule, with the seller's address not filled in.
    const rule = argsOf(LINES[at('policy create')]!)!;
    assert.ok(rule.includes(YOUR_ADDRESS));
    assert.equal(await runCli(rule, io), 2, said.join('\n'));

    // sell init, answered with the page's words as they are.
    const transcript = [...QUESTIONS[0]!.lines];
    io.line = async (question) => {
      const line = transcript.shift()!;
      return line.length > question.trimEnd().length ? line.slice(question.length) : '';
    };
    said.length = 0;
    assert.equal(await runCli(argsOf(LINES[at('sell init')]!)!, io), 1, said.join('\n'));
    assert.equal(existsSync(join(sellerDir('default', io.env), 'seller.json')), false, 'nothing was written');

    // The receipt, with the sale's id not filled in.
    const receipt = argsOf(LINES[at('sell receipt')]!)!;
    assert.ok(receipt.includes(YOUR_SALE));
    said.length = 0;
    assert.notEqual(await runCli(receipt, io), 0);
    assert.doesNotMatch(said.join('\n'), /^(seller|buyer|amount) /m, 'nothing that could pass for a receipt');
  });
});
