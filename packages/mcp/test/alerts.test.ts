/**
 * The webhook that alerts are sent to, against a real HTTP listener on
 * 127.0.0.1.
 *
 * What these tests hold it to: an alert is one POST of JSON with a sentence
 * a chat service shows as it comes; a webhook that is slow, down or
 * redirecting never throws and is given up on; and the webhook's URL, which
 * is a secret with most services, is in no log line and no error.
 */
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import { alertWebhookProblem, ConfigError, loadConfig, webhookAlerts, withoutQuery } from '../src/index.ts';

const SECRET_PATH = '/hooks/T000/B000/made-up-token-for-this-test';
const network = { name: 'base-sepolia', realFunds: false };

let server: Server;
let url: string;
let received: { method: string; path: string; type: string; body: Record<string, unknown> }[] = [];
/** How the listener answers each request, in turn. The last one repeats. */
let answers: ((req: IncomingMessage, res: ServerResponse) => void)[] = [];
const ok = (_req: IncomingMessage, res: ServerResponse) => void res.writeHead(200).end('ok');
const status = (code: number) => (_req: IncomingMessage, res: ServerResponse) => void res.writeHead(code).end();

before(async () => {
  server = createServer((req, res) => {
    let text = '';
    req.on('data', (chunk) => (text += chunk));
    req.on('end', () => {
      received.push({ method: req.method!, path: req.url!, type: req.headers['content-type'] ?? '', body: text ? JSON.parse(text) : {} });
      const answer = answers.length > 1 ? answers.shift()! : (answers[0] ?? ok);
      answer(req, res);
    });
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${SECRET_PATH}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
});

beforeEach(() => {
  received = [];
  answers = [ok];
});

test('an alert is one POST of JSON: a sentence for a person, twice over for chat services, and the rest for a program', async () => {
  const logs: string[] = [];
  const alerts = webhookAlerts({ url, network, now: () => new Date('2026-12-11T10:00:00.000Z'), log: (line) => logs.push(line) });
  const sent = await alerts.deliver({ event: 'payment.refused', text: 'payment refused, nothing was paid.', details: { payment: { reference: 'pay_1', state: 'rejected' } } });
  assert.deepEqual(sent, { delivered: true });
  assert.equal(received.length, 1);
  const [got] = received;
  assert.equal(got!.method, 'POST');
  assert.equal(got!.path, SECRET_PATH);
  assert.match(got!.type, /^application\/json/);
  assert.deepEqual(got!.body, {
    text: 'Anchor (base-sepolia, test network): payment refused, nothing was paid.',
    content: 'Anchor (base-sepolia, test network): payment refused, nothing was paid.',
    event: 'payment.refused',
    at: '2026-12-11T10:00:00.000Z',
    network: 'base-sepolia',
    real_funds: false,
    payment: { reference: 'pay_1', state: 'rejected' },
  });
  assert.deepEqual(logs, []);
  assert.equal(alerts.destination, new URL(url).host, 'what may be shown is the host, not the path');
});

test('where funds are real, every alert says so', async () => {
  await webhookAlerts({ url, network: { name: 'base', realFunds: true } }).deliver({ event: 'test', text: 'hello.' });
  assert.equal(received[0]!.body.text, 'Anchor (base, REAL FUNDS): hello.');
  assert.equal(received[0]!.body.real_funds, true);
});

test('a webhook that is down for a moment is tried once more; one that says no is not', async () => {
  const logs: string[] = [];
  const alerts = webhookAlerts({ url, network, retryAfterMs: 10, log: (line) => logs.push(line) });

  answers = [status(503), ok];
  assert.deepEqual(await alerts.deliver({ event: 'test', text: 'one.' }), { delivered: true });
  assert.equal(received.length, 2);

  received = [];
  answers = [status(404)];
  assert.deepEqual(await alerts.deliver({ event: 'test', text: 'two.' }), { delivered: false, why: 'HTTP 404' });
  assert.equal(received.length, 1, 'a plain no is not asked twice');

  received = [];
  answers = [status(500)];
  assert.deepEqual(await alerts.deliver({ event: 'test', text: 'three.' }), { delivered: false, why: 'HTTP 500' });
  assert.equal(received.length, 2, 'two tries, then it is given up on');
  assert.equal(logs.length, 2);
  assert.match(logs[1]!, /^alerts: a test alert did not arrive \(HTTP 500\)\. The ledger has what happened$/);
});

test('a webhook that hangs, redirects or is not there never throws, and its URL is in no log line', async () => {
  const logs: string[] = [];
  const said = (alert: { delivered: boolean; why?: string }) => JSON.stringify(alert) + logs.join('\n');

  answers = [() => {}]; // never answers
  const slow = await webhookAlerts({ url, network, timeoutMs: 60, retryAfterMs: 10, log: (line) => logs.push(line) }).deliver({ event: 'test', text: 'slow.' });
  assert.deepEqual(slow, { delivered: false, why: 'no answer within 60 ms' });

  answers = [(_req, res) => void res.writeHead(302, { location: 'https://example.com/elsewhere' }).end()];
  received = [];
  const moved = await webhookAlerts({ url, network, retryAfterMs: 10, log: (line) => logs.push(line) }).deliver({ event: 'test', text: 'moved.' });
  assert.equal(moved.delivered, false, 'a redirect is not followed: the alert goes where the developer said, or nowhere');

  const gone = await webhookAlerts({ url: `http://127.0.0.1:9${SECRET_PATH}`, network, retryAfterMs: 10, log: (line) => logs.push(line) }).deliver({ event: 'test', text: 'gone.' });
  assert.deepEqual(gone, { delivered: false, why: 'it could not be reached' });

  for (const text of [said(slow), said(moved), said(gone)]) {
    assert.ok(!text.includes('made-up-token'), 'the webhook path was shown');
    assert.ok(!text.includes('/hooks/'), 'the webhook path was shown');
  }
  assert.ok(logs.length >= 3);
});

test('send does not wait, and flush waits for everything sent', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  answers = [(_req, res) => void held.then(() => res.writeHead(200).end())];
  const alerts = webhookAlerts({ url, network });
  alerts.send({ event: 'test', text: 'one.' });
  alerts.send({ event: 'test', text: 'two.' });
  let flushed = false;
  const flushing = alerts.flush().then(() => (flushed = true));
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(flushed, false, 'it is still on its way');
  release();
  await flushing;
  assert.equal(received.length, 2);
  await alerts.flush(); // nothing left: at once
});

test('what can be a webhook: https anywhere, http on this machine only, and no credentials', () => {
  assert.equal(alertWebhookProblem('https://hooks.example.com/services/T/B/x'), undefined);
  assert.equal(alertWebhookProblem('http://127.0.0.1:8080/hook'), undefined);
  assert.equal(alertWebhookProblem('http://localhost/hook'), undefined);
  assert.match(alertWebhookProblem('http://hooks.example.com/x')!, /https/);
  assert.match(alertWebhookProblem('ftp://example.com/x')!, /https/);
  assert.match(alertWebhookProblem('not a url')!, /not a URL/);
  assert.match(alertWebhookProblem('https://user:word@example.com/x')!, /user name or a password/);
});

test('a URL in an alert carries no query string, fragment or credentials', () => {
  assert.equal(withoutQuery('https://api.example.com/report?key=private&q=1#part'), 'https://api.example.com/report');
  assert.equal(withoutQuery('https://user:word@api.example.com/a/b'), 'https://api.example.com/a/b');
  assert.equal(withoutQuery('not a url'), undefined);
  assert.equal(withoutQuery(undefined), undefined);
});

test('the settings take a webhook, and refuse one that cannot be used without quoting it', () => {
  const settings = { ANCHOR_NETWORK: 'base-sepolia', POLICY_FILE: 'policy.signed.json', POLICY_PUBLIC_KEY_FILE: 'policy.pub.pem' };
  assert.equal(loadConfig(settings).alertWebhook, undefined);
  assert.equal(loadConfig({ ...settings, ANCHOR_ALERT_WEBHOOK: '' }).alertWebhook, undefined);
  assert.equal(loadConfig({ ...settings, ANCHOR_ALERT_WEBHOOK: 'https://hooks.example.com/T/B/x' }).alertWebhook, 'https://hooks.example.com/T/B/x');
  assert.throws(
    () => loadConfig({ ...settings, ANCHOR_ALERT_WEBHOOK: 'http://hooks.example.com/T/B/made-up-token' }),
    (error: Error) => error instanceof ConfigError && /ANCHOR_ALERT_WEBHOOK cannot be used: it must be an https URL/.test(error.message) && !error.message.includes('made-up-token'),
  );
});
