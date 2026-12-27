/**
 * The two counts under a rule, and what a person is told when they differ.
 *
 * The ledger counts money that may have moved: a payment the chain shows to
 * have failed stops counting. The signer counts every signature it gave, for
 * good. So after payments that were signed for and then failed, the ledger
 * shows room that the signer does not have. These tests use up a rule's room
 * at the signer that way and hold what `status`, `send` and `fetch` then say:
 * which count decides, why the two differ, and the command that signs a rule
 * under a new id, which is then run as printed.
 *
 * The project is made by `withanchor init` and `withanchor policy create`, the
 * signer is started as `withanchor signer` starts it, and the person is stood
 * in for. The seller, the facilitator and the chain are local fakes. Nothing
 * here touches a network or the default signer port.
 */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger, type Payment } from '@withanchor/core';
import { networkNamed } from '@withanchor/x402';
import { startFacilitator, type FacilitatorServer } from '@withanchor/x402/testing';
import { INIT_LEDGER, runCli } from '../src/index.ts';
import { makeWorld, RULE_PASSPHRASE, WALLET_PASSPHRASE, type World } from './world.ts';

const friend = privateKeyToAccount(generatePrivateKey()).address;
const seller = privateKeyToAccount(generatePrivateKey()).address;
const home = process.cwd();
const TESTNET = networkNamed('base-sepolia');

let w: World;
let relay: FacilitatorServer;
const elsewhere: string[] = [];

const payments = (): Payment[] => Ledger.read(join(w.project, INIT_LEDGER), TESTNET);
const settles = () => relay.requests.length;

async function anchor(...args: string[]) {
  w.out.length = 0;
  w.err.length = 0;
  const code = await runCli(args, w.io);
  return { code, out: w.out.join('\n'), err: w.err.join('\n'), all: [...w.out, ...w.err].join('\n') };
}

/** The line of the status that begins with this word. */
const line = (out: string, word: string): string => out.split('\n').find((text) => text.startsWith(word)) ?? assert.fail(`no "${word}" line in:\n${out}`);

/** The `policy create` command a message shows, as the words a person would type after `npx @withanchor/cli`. */
function commandIn(text: string): string[] {
  const shown = /npx @withanchor\/cli (policy create \S.*)$/m.exec(text);
  assert.ok(shown, `no policy create command in:\n${text}`);
  return shown[1]!.trim().split(/\s+/);
}

before(async () => {
  w = await makeWorld([{ path: '/report', price: '$0.01', payTo: seller, body: { report: 'the answer is 42' } }]);
  w.chain.balance = 5_000_000n;
  relay = await startFacilitator(w.facilitator);
  const through = w.io.reach!.fetch!;
  w.io.reach = {
    ...w.io.reach,
    fetch: (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(relay.url) || url.startsWith(w.shop.origin)) return through(url, init);
      elsewhere.push(url);
      return Promise.reject(new Error('a test reached for the network'));
    },
  };
  w.io.env.ANCHOR_FACILITATOR_URL = relay.url;

  process.chdir(w.project);
  assert.equal((await anchor('init', '--env', '.env')).code, 0, w.said.join('\n'));
  // 0.01 a payment and 0.02 in all: room for two signatures, and no more.
  const rule = await anchor('policy', 'create', '--asset', 'USDC', '--max-per-payment', '10000', '--max-total', '20000', '--destination', friend, '--destination', seller, '--expires-in', '7d');
  assert.equal(rule.code, 0, w.said.join('\n'));
  assert.equal(await w.io.signer([]), 0, w.said.join('\n'));
});

after(async () => {
  process.chdir(home);
  relay.close();
  await w.close();
});

test('with nothing paid, status says whose count it shows and that the signer keeps its own', async () => {
  const { code, out } = await anchor('status');
  assert.equal(code, 0);
  assert.match(line(out, 'spent'), /^spent {6}0 USDC of 0\.02 USDC under this rule; 0\.02 USDC left$/);
  assert.match(out, /That is this ledger's count\. The signer keeps its own, and its count decides: it may allow less than is shown here\./);
  assert.match(out, /The signer counts everything it has signed for under this rule, for good, payments that failed afterwards included\./);
  // Nothing has failed and nothing was refused: no warning, and no rule to sign.
  assert.doesNotMatch(out, /failed after the signer|THE SIGNER REFUSED|policy create/);
});

test('two transfers that were signed for and then failed: the ledger counts neither, and status says the signer still does', async () => {
  // The facilitator fails each one, and the chain's clock is past the end of each authorisation, so the chain
  // shows at once that neither was made. The signer signed for both.
  relay.answer = { status: 500, body: '{"error":"internal"}' };
  w.chain.now += 600;
  try {
    for (const name of ['first', 'second']) {
      const failed = await anchor('send', friend, '0.01', '--intent', name, '--wait', '0');
      assert.equal(failed.code, 1, failed.all);
      assert.match(failed.err, /the chain shows the transfer was not made/);
    }
  } finally {
    delete relay.answer;
    w.chain.now -= 600;
  }
  assert.deepEqual(payments().map((payment) => payment.state), ['failed', 'failed']);
  assert.equal(w.chain.transfers, 0);

  const { code, out } = await anchor('status');
  assert.equal(code, 0);
  // The ledger's count, as before: nothing that failed is counted.
  assert.match(line(out, 'spent'), /^spent {6}0 USDC of 0\.02 USDC under this rule; 0\.02 USDC left$/);
  // And what the signer still counts, with the number that follows from it.
  assert.match(out, /2 payments under this rule failed after the signer may have signed for them: 0\.02 USDC in all\. Counting those, 0 USDC is left, not 0\.02 USDC\./);
  // Nothing is left by that count, so the way out is shown: a rule under a new id, said as what it is.
  assert.match(out, /A rule under a new id starts a count of its own, and is a new total on top of what was signed for before/);
  assert.deepEqual(commandIn(out).slice(0, 2), ['policy', 'create']);
  assert.match(out, /A new version of the same id makes no room unless its total is larger\./);
  // The signer has refused nothing yet, and status does not say it has.
  assert.doesNotMatch(out, /THE SIGNER REFUSED/);
});

test('the next transfer: the ledger allows it, the signer refuses it, and send says why and what to do', async () => {
  const [asked, recorded] = [settles(), payments().length];
  const refused = await anchor('send', friend, '0.01', '--intent', 'third');
  assert.equal(refused.code, 1, refused.all);
  assert.equal(refused.out, '');
  assert.match(refused.err, /^send: nothing was sent: the signer refused it: by its own count, this transfer would pass the rule's total$/m);
  assert.match(refused.err, /The signer counts everything it has signed for under a rule, for good, payments that failed afterwards included\./);
  assert.match(refused.err, /The ledger does not count those, so it showed room the signer does not have\./);
  assert.match(refused.err, /No money moved\. Running this again will be refused the same way: the signer's count does not go down\./);
  assert.match(refused.err, /A rule under a new id starts a count of its own, and is a new total on top of what was signed for before/);
  assert.match(refused.err, /npx @withanchor\/cli policy create .* --id pol_agent-2 --replace$/m);
  // Not the bare words, and not an invitation to try again.
  assert.doesNotMatch(refused.err, /total budget|Safe to run again/);
  assert.equal(settles(), asked, 'nothing was sent to the facilitator');
  const payment = payments().at(-1)!;
  assert.equal(payments().length, recorded + 1);
  assert.equal(payment.state, 'failed');

  // For a program: one line, the same reason, and no money moved.
  const json = await anchor('send', friend, '0.01', '--intent', 'fourth', '--json');
  assert.equal(json.code, 1, json.all);
  const said = JSON.parse(json.out);
  assert.deepEqual([said.state, said.sent_now, said.ask_again], ['failed', false, 'safe']);
  assert.equal(said.reason, "the signer refused it: by its own count, this transfer would pass the rule's total");
  assert.equal(settles(), asked);
});

test('after the refusal, status says the signer refused, by how much, and shows the command', async () => {
  const { code, out } = await anchor('status');
  assert.equal(code, 0);
  assert.match(line(out, 'spent'), /^spent {6}0 USDC of 0\.02 USDC under this rule; 0\.02 USDC left$/);
  assert.match(out, /THE SIGNER REFUSED a payment of 0\.01 USDC under this rule at \S+: by its own count, less than that is left\./);
  assert.match(out, /npx @withanchor\/cli policy create --asset USDC --max-per-payment 10000 --max-total 20000 --destination 0x[0-9a-fA-F]{40} --destination 0x[0-9a-fA-F]{40} --expires-at \S+ --id pol_agent-2 --replace$/m);
  assert.match(out, /By the signer's own count too little is left of the rule's total, so a person has to sign a rule with a new id and a new total at a terminal:\n +npx @withanchor\/cli policy create /);
  assert.match(out, /The signer's terminal shows each refusal, and its count when it starts\./);
});

test('a purchase is refused the same way: fetch says it is the signer\'s count, and that asking again changes nothing', async () => {
  const transfers = w.chain.transfers;
  const refused = await anchor('fetch', `${w.shop.origin}/report`, '--max', '0.01');
  assert.equal(refused.code, 1, refused.all);
  assert.match(refused.err, /^fetch: not paid \(failed\): the signer refused it: by its own count, this payment would pass the rule's total$/m);
  assert.match(refused.err, /Asking again will be refused the same way: the signer's count does not go down\./);
  // And where the way out is shown, for the person this is run by or told to.
  assert.match(refused.err, /only a person can sign a rule the signer has room under, and "npx @withanchor\/cli status" shows them the command\./);
  assert.doesNotMatch(refused.err, /total budget|Safe to ask again/);
  assert.equal(w.chain.transfers, transfers);
});

test('the command status shows, run as shown, signs a rule under a new id, and the next transfer is sent', async () => {
  const shown = commandIn((await anchor('status')).out);
  const signed = await anchor(...shown);
  assert.equal(signed.code, 0, signed.all);

  const sent = await anchor('send', friend, '0.01', '--intent', 'fifth');
  assert.equal(sent.code, 0, sent.all);
  assert.equal(payments().at(-1)!.state, 'completed');
  assert.equal(payments().at(-1)!.policyId, 'pol_agent-2');

  // The same limits and the same end as the rule it replaced, and both counts start again.
  const { out } = await anchor('status');
  assert.match(line(out, 'rule'), /^rule {7}pol_agent-2, version 1$/);
  assert.match(out, new RegExp(`up to 0\\.01 USDC a payment, 0\\.02 USDC in total, to ${friend}, ${seller}`));
  assert.match(line(out, 'spent'), /^spent {6}0\.01 USDC of 0\.02 USDC under this rule; 0\.01 USDC left$/);
  assert.doesNotMatch(out, /THE SIGNER REFUSED|failed after the signer|policy create/);
});

test('a new version of the same id, with the same total, makes no room: status goes on saying so', async () => {
  // Back to the first id, as `policy create` signs it when no id is given: the signer has counted 0.02 under it.
  const again = await anchor('policy', 'create', '--asset', 'USDC', '--max-per-payment', '10000', '--max-total', '20000', '--destination', friend, '--destination', seller, '--expires-in', '7d', '--replace');
  assert.equal(again.code, 0, again.all);
  const { out } = await anchor('status');
  assert.match(line(out, 'rule'), /^rule {7}pol_agent, version 1$/);
  assert.match(out, /2 payments under this rule failed after the signer may have signed for them: 0\.02 USDC in all\. Counting those, 0 USDC is left, not 0\.02 USDC\./);

  const refused = await anchor('send', friend, '0.01', '--intent', 'sixth');
  assert.equal(refused.code, 1, refused.all);
  assert.match(refused.err, /the signer refused it: by its own count/);
});

test('nothing reached for the network, and nothing printed is a passphrase', () => {
  assert.deepEqual(elsewhere, []);
  for (const said of w.said) assert.ok(!said.includes(RULE_PASSPHRASE) && !said.includes(WALLET_PASSPHRASE));
});
