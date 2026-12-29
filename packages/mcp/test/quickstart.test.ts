/**
 * The quickstart, run here line by line as the docs page shows it
 * (site/src/content/docs/quickstart.mdx). The README shows the same lines, and
 * packages/cli/test/quickstart.test.ts holds the two together.
 *
 * Every command line in the page's `bash` blocks is read from the file and run
 * in order on one person's empty computer, through to one payment. If the page
 * changes a command, this runs the new one.
 *
 * What stands in for what is said in setup-person.ts: the person, who presses
 * Enter at the rules and at the agent tool and types a passphrase made up for
 * these tests; both chains; Tempo's faucet. Added here: Anchor's test seller,
 * https://test.withanchor.dev, for which local sellers stand in with its path
 * and its price, on both networks as it sells. `npm install` is not run: the
 * command is this tree's. `setup` is given a free port, because its own may belong to a
 * real signer. No real seller, chain or faucet is shown by this.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { intentStatus, Ledger } from '@withanchor/core';
import { fetchOnNewConnection } from '@withanchor/x402';
import { startMppSeller, type MppSeller } from '@withanchor/mpp/testing';
import { startSeller, type Seller } from '@withanchor/x402/testing';
import { TEST_SELLER_URL } from '@withanchor/cli';
import { startTwoWayShop, type TwoWayShop } from './both-kit.ts';
import { computer, type Did, endSigners, filesOf } from './setup-person.ts';
import { MODERATO, type Networks, startNetworks } from './two-networks.ts';

const DOCS = join(import.meta.dirname, '..', '..', '..', 'site', 'src', 'content', 'docs');
const read = (name: string) => readFileSync(join(DOCS, name), 'utf8').replace(/\r\n/g, '\n');
const PAGE = read('quickstart.mdx');
const LINES = [...PAGE.matchAll(/^( *)```bash\n([\s\S]*?)\n\1```$/gm)].flatMap((block) => block[2]!.split('\n').map((line) => line.replace(/\s+#.*$/, '').trim())).filter((line) => line !== '');
const SELLER = new URL(TEST_SELLER_URL).origin;
/** Made up: whose the test seller's address is does not matter here. */
const PAY_TO = '0x1111111111111111111111111111111111111111';

let n: Networks;
let overX402: Seller;
let overMpp: MppSeller;
let shop: TwoWayShop;
before(async () => {
  n = await startNetworks();
  const body = { page: 'paid content' };
  overX402 = await startSeller(n.facilitator, [{ path: '/hello', price: '$0.005', payTo: PAY_TO, body }]);
  overMpp = await startMppSeller(n.tempo, [{ path: '/hello', amount: '5000', recipient: PAY_TO, body }]);
  shop = await startTwoWayShop({ x402: overX402.origin, mpp: overMpp.origin });
});
after(() => {
  shop.close();
  overX402.close();
  overMpp.close();
  n.close();
});
afterEach(endSigners);
beforeEach(() => {
  n.reset();
  n.tempo.balance = 0n;
});

test("run as written on an empty computer, the page ends in two payments to the test seller, setup's and the person's own, and a ledger that is whole", { timeout: 120_000 }, async () => {
  const c = await computer(n);
  const asked: string[] = [];
  const reach = {
    fetch: async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === MODERATO.rpcUrl) {
        const { method, params } = JSON.parse(String(init?.body)) as { method: string; params: string[] };
        assert.equal(method, 'tempo_fundAddress');
        n.tempo.balances.set(params[0]!.toLowerCase(), 1_000_000_000_000n);
        return Response.json({ jsonrpc: '2.0', id: 1, result: [] });
      }
      assert.ok(url.startsWith(`${SELLER}/`), `asked for ${url}`);
      asked.push(url);
      return fetchOnNewConnection(url.replace(SELLER, shop.origin), init);
    },
  };

  const ran = new Map<string, Did>();
  for (const line of LINES) {
    if (line.startsWith('npm install -g @withanchor/cli')) continue;
    const [command, ...args] = line.split(/\s+/);
    assert.equal(command, 'withanchor', `the page has a command this test does not know how to run: ${line}`);
    const did = args[0] === 'setup' ? await c.setup(args.slice(1), ['', ''], { reach, testSeller: undefined }) : await c.run(args, [], { reach });
    assert.equal(did.code, 0, `${line}\n${did.screen}`);
    ran.set(args[0]!, did);
    if (args[0] === 'setup') {
      // The page: two questions and one passphrase typed twice, test money that comes by itself, and a payment, said among the last lines.
      assert.equal(did.typings.length, 2);
      assert.match(did.screen, /\n {2}paid {5}0\.00\d+ OUSD to Anchor's test seller, from your Tempo Moderato wallet\. It answered: "/, did.screen);
      assert.deepEqual(n.moved(), { x402: 0, mpp: 1 });
    }
  }
  assert.deepEqual([...ran.keys()], ['setup', 'quote', 'fetch', 'ledger']);

  assert.match(ran.get('quote')!.out, /0\.005/);
  assert.deepEqual(JSON.parse(ran.get('fetch')!.out), { page: 'paid content' });
  assert.match(ran.get('fetch')!.err, /paid 0\.00\d+ OUSD/);
  assert.ok(asked.length > 0 && asked.every((url) => url === TEST_SELLER_URL), asked.join(' '));
  assert.deepEqual(n.moved(), { x402: 0, mpp: 2 }, 'one transfer each, on the network with money');

  const f = filesOf(c);
  const payments = Ledger.read(f.ledgers.mpp, MODERATO);
  assert.equal(payments.length, 2);
  for (const payment of payments) {
    assert.equal(payment.state, 'completed');
    assert.equal(payment.request.destination.toLowerCase(), PAY_TO.toLowerCase());
    assert.equal(payment.submissions, 1);
    assert.equal(intentStatus(payments, payment.request.intentId!).completed?.id, payment.id);
  }

  // "What setup makes" names these files, and each is where its table says.
  const rows = [...read('setup.md').matchAll(/^\| [^|]+ \| ([^|]+) \|/gm)].map((row) => row[1]!);
  const named = rows.flatMap((cell) => [...cell.matchAll(/`([a-z./-]+\.(?:json|jsonl|env))`/g)].map((match) => match[1]!));
  assert.equal(named.length, 8, named.join(' '));
  for (const name of named) {
    const at = name.includes('/') ? join(c.dir, '..', name) : join(c.payments, 'test', name);
    assert.ok(existsSync(at), `setup.md names ${name}, which is not at ${at}`);
  }

  // "When everything is there it asks nothing, changes nothing."
  const again = await c.setup([], [], { reach, testSeller: undefined });
  assert.equal(again.code, 0, again.screen);
  assert.deepEqual([again.questions, again.typings, again.started], [[], [], []]);
  assert.deepEqual(n.moved(), { x402: 0, mpp: 2 }, 'and pays nothing again');
});
