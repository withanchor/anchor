/**
 * "Sell an API" (site/src/content/docs/sell.mdx), run here line by line, as it
 * is written (0.2.0 plan, step 8.1).
 *
 * Every command line in the page's `bash` blocks is read from the file and run
 * in order: the small API the page shows is saved and started, `sell setup` is
 * answered with the answers the page shows, a buyer pays one priced request
 * while it sells, and `sell earnings` and `sell receipt` are read. It ends with
 * one sale confirmed in the seller's ledger, and its receipt. A command this
 * test does not know fails it.
 *
 * Stood in for: the person, whose answers are read from the page; `npx
 * @withanchor/cli@beta <args>`, which is `runCli(<args>)` in this process; the
 * facilitator and both chains, which are fakes; and the buyer, who is given a
 * wallet, a rule and a signer here where the page sends the reader to the
 * Quickstart. The proxy is the real one, on a free port in place of its
 * default, and the page's request to the default address reaches it there.
 *
 * Two words are the reader's own, `0xYourAddress` and `sale_YourSaleId`. This
 * test fills them in as the page says, and shows that the address left as it
 * is is refused.
 *
 * It does not show the live test networks, their faucet or x402.org.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseSellerConfig } from '@withanchor/seller';
import { buyerOn, freePort, LONG, PAY_TO, shop, until } from './sell-setup-world.ts';

const REPO = join(import.meta.dirname, '..', '..', '..');
const PAGE = readFileSync(join(REPO, 'site', 'src', 'content', 'docs', 'sell.mdx'), 'utf8').replace(/\r\n/g, '\n');
const FLAT = PAGE.replace(/\s+/g, ' ');
/** The version of this repository: npm's `beta` tag while it is a pre-release, and no tag after that. */
const RUN = `npx @withanchor/cli${(JSON.parse(readFileSync(join(REPO, 'packages', 'cli', 'package.json'), 'utf8')) as { version: string }).version.includes('-') ? '@beta' : ''} `;
const YOUR_ADDRESS = '0xYourAddress';
const YOUR_SALE = 'sale_YourSaleId';

/** The page's fenced blocks of one language, each step's indentation taken off. */
const blocks = (language: string): string[][] =>
  [...PAGE.matchAll(/^([ ]*)```([^\n]*)\n([\s\S]*?)\n\1```$/gm)]
    .filter((match) => match[2] === language)
    .map((match) => match[3]!.split('\n').map((line) => (line.startsWith(match[1]!) ? line.slice(match[1]!.length) : line)));

const LINES = blocks('bash').flat().filter((line) => line.trim() !== '');
const ANSWERS = blocks('text');
const API = blocks('js title="fact-api.mjs"');
/** A line's words. A word in single quotes is taken as it is, as bash, zsh and PowerShell do. */
const words = (line: string) =>
  line.split(/\s+/).map((word) => {
    const quoted = /^'([^']*)'$/.exec(word);
    if (quoted) return quoted[1]!;
    assert.doesNotMatch(word, /["'`\\$|&;<>(){}[\]*?~]/, `the line needs a shell to read it: ${line}`);
    return word;
  });

/** `node fact-api.mjs`, saved in an empty folder and run there on a free port. */
function startSampleApi(): Promise<{ process: ChildProcess; url: string }> {
  const folder = mkdtempSync(join(tmpdir(), 'fact-api-'));
  writeFileSync(join(folder, 'fact-api.mjs'), `${API[0]!.join('\n')}\n`);
  const child = spawn(process.execPath, ['fact-api.mjs'], { cwd: folder, env: { ...process.env, PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'] });
  return new Promise((resolve, reject) => {
    let printed = '';
    child.stdout!.on('data', (chunk: Buffer) => {
      printed += chunk.toString('utf8');
      const url = /Fact API on (http:\/\/\S+)/.exec(printed)?.[1];
      if (url) resolve({ process: child, url });
    });
    child.once('exit', (code) => reject(new Error(`fact-api.mjs ended (${code}) before it listened: ${printed}`)));
  });
}

test('the page leads with the one command, says what it has sold, and gives one way to begin', () => {
  assert.deepEqual(
    LINES.map((line) => (line.startsWith(RUN) ? words(line.slice(RUN.length)).filter((word) => /^[a-z]+$/.test(word)).join(' ') : line)),
    ['node fact-api.mjs', 'sell setup', 'fetch', 'sell earnings', 'sell receipt'],
  );
  assert.equal(API.length, 1, 'the page shows fact-api.mjs, once');
  assert.equal(ANSWERS.length, 1, 'the page shows what sell setup asks, in one text block');
  assert.match(FLAT, /Anchor's seller has sold on Base Sepolia/);
  assert.match(FLAT, /for real USDC in \[an example\]\(\/docs\/example-social\/\), with a file written by hand/);
  assert.match(FLAT, /Nobody has sold with it yet/, 'nobody has sold for real money with sell setup');
  assert.match(FLAT, /\[Quickstart\]\(\/docs\/quickstart\/\)/, 'where the buyer comes from');
  assert.ok(PAGE.includes('/docs/sell-by-hand/'), 'the parts are on a page of their own');
  assert.doesNotMatch(PAGE, /policy create|cli(@beta)? init|cli(@beta)? signer|sell init|sell start/, 'the parts are not on this one');
});

test('run as written, the page ends in one sale confirmed by the chain, and a receipt for it', { timeout: LONG }, async () => {
  const s = await shop();
  const api = await startSampleApi();
  const buyer = await buyerOn(s, 'base-sepolia', PAY_TO);
  try {
    // The page's address for the sample API is the one it prints by default; here, the one it printed.
    const shown = `http://127.0.0.1:${/process\.env\.PORT \?\? (\d+)/.exec(API[0]!.join('\n'))![1]}`;
    const answers = [...ANSWERS[0]!];
    const own = (text: string) => text.replaceAll(shown, api.url).replace(YOUR_ADDRESS, PAY_TO);
    const line = async (question: string): Promise<string> => {
      const next = answers.shift();
      assert.ok(next !== undefined, `sell setup asked what the page does not show: ${question}`);
      const asked = question.replaceAll(api.url, shown);
      assert.ok(next === asked.trimEnd() || next.startsWith(asked), `the page shows\n  ${next}\nwhere sell setup asks\n  ${asked}`);
      return own(next.slice(asked.length));
    };

    const [, setup, fetch, earnings, receipt] = LINES as [string, string, string, string, string];
    let bought = { code: -1, out: '', err: '' };
    let sale = '';
    const port = await freePort();
    const ran = await s.run([...words(setup.slice(RUN.length)), '--port', String(port)], {
      io: { line },
      while: async (url, said) => {
        assert.deepEqual(answers, [], 'sell setup asked every question the page shows');
        assert.match(said(), /ON SALE, on test networks/, 'the line the page says to wait for');
        const [, asked, ...rest] = words(fetch.slice(RUN.length));
        // The proxy listens by default where the page's request goes.
        const { host, port: byDefault } = parseSellerConfig(JSON.stringify({ ...s.file(), listen: undefined }), {}).listen;
        assert.ok(asked!.startsWith(`http://${host}:${byDefault}/`), `${asked} is not the proxy's own address`);
        bought = await buyer.fetch(asked!.replace(`http://${host}:${byDefault}`, url), ...rest);
        await until(() => /sale_[0-9a-f]{32} confirmed at the finalised block/.test(said()), () => `the sale to be confirmed, after:\n${said()}`);
        assert.match(said(), /GET \/v1\/fact 200 delivered/);
        sale = /(sale_[0-9a-f]{32}) confirmed at the finalised block/.exec(said())![1]!;
      },
    });
    assert.equal(ran.code, 0, ran.all);

    assert.equal(bought.code, 0, bought.err);
    assert.equal(JSON.parse(bought.out).topic, 'usdc');
    assert.match(bought.err, /paid 0\.01 USDC/);
    assert.equal(s.base.transfers, 1);
    const [only, ...others] = s.sales();
    assert.deepEqual(others, []);
    assert.equal(only!.id, sale);
    assert.equal(only!.state, 'confirmed');
    assert.equal(only!.amounts.settled, '10000');

    const earned = await s.run(words(earnings.slice(RUN.length)));
    assert.equal(earned.code, 0, earned.all);
    assert.match(earned.out, /^total\s+1 sale\s+0\.01 USDC$/m);
    const receipted = await s.run(words(receipt.slice(RUN.length)).map((word) => (word === YOUR_SALE ? sale : word)));
    assert.equal(receipted.code, 0, receipted.all);
    for (const fact of [PAY_TO, buyer.address, only!.transaction!, 'GET /v1/fact', '0.01 USDC']) {
      assert.ok(receipted.out.toLowerCase().includes(fact.toLowerCase()), `the receipt does not say ${fact}:\n${receipted.out}`);
    }

    // "To sell again after a stop, run sell setup again. It asks nothing."
    const again = await s.run([...words(setup.slice(RUN.length)), '--port', String(port)]);
    assert.equal(again.code, 0, again.all);
    assert.deepEqual(again.asked, []);
  } finally {
    api.process.kill();
    await buyer.close();
    s.close();
  }
});

test('0xYourAddress left as the page shows it is refused, and nothing is written', { timeout: LONG }, async () => {
  const s = await shop();
  try {
    const asked: string[] = [];
    const typed = [s.apiUrl, `${s.apiUrl}/v1/fact`, '', 'get', '0.01', YOUR_ADDRESS];
    const ran = await s
      .run(['sell', 'setup'], {
        io: {
          line: async (question) => {
            asked.push(question);
            if (typed.length === 0) throw new Error('the person stops here');
            return typed.shift()!;
          },
        },
      })
      .catch((error: Error) => ({ code: 1, all: error.message }));
    assert.notEqual(ran.code, 0, ran.all);
    assert.equal(asked.at(-1), asked.at(-2), 'the address is asked for again');
    assert.equal(s.there(), false, 'nothing was written');
  } finally {
    s.close();
  }
});
