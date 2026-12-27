/**
 * `withanchor sell setup --deploy <domain>` (0.2.0 plan, step 5.2): the
 * folder that runs a seller on a server, with HTTPS in front.
 *
 * Real: the command, every file it writes, the parser that reads the seller's
 * file in the folder, and the proxy started from a copy of the folder on a
 * loopback port, with both sales ledgers and the MPP secret. Stood in for:
 * the API, the facilitator, both chains (sell-setup-world.ts), and the HTTPS
 * front, which here sets the headers that the written Caddyfile says.
 *
 * Not run here, because nothing may be downloaded or started for it: Docker,
 * Caddy, the image, a server, DNS and a certificate. The compose file is read
 * by `docker compose config` where that command is there. The Caddyfile is
 * checked as text.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { hostname, networkInterfaces, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { parseSellerConfig } from '@withanchor/seller';
import { fetchOnNewConnection } from '@withanchor/x402';
import { sellerDir } from '../src/index.ts';
import { CADDY_IMAGE, hostNameFrom, NODE_IMAGE, SERVER_USER, serverFiles } from '../src/sell-deploy.ts';
import { cliVersion } from '../src/version.ts';
import { address, buyerOn, CONTACT, everyOption, freePort, LONG, PAY_TO, shop, until, type Shop } from './sell-setup-world.ts';

const DOMAIN = 'api.example.com';
const KEY = `0x${'5e'.repeat(32)}`; // Nobody's: made up here, and it opens nothing.
const MARK = 'never-in-the-folder';

let s: Shop;
beforeEach(async () => {
  s = await shop();
});
afterEach(() => s.close());

const folder = (name = `anchor-seller-${DOMAIN}`) => join(s.cwd, name);
/** Every file under a folder, by its path from there with `/`. */
const filesIn = (dir: string, under = ''): string[] =>
  readdirSync(join(dir, under), { withFileTypes: true })
    .flatMap((entry) => (entry.isDirectory() ? filesIn(dir, `${under}${entry.name}/`) : [`${under}${entry.name}`]))
    .sort();
const read = (name: string, dir = folder()) => readFileSync(join(dir, name), 'utf8');
/** Written with its fields in the order a person would, with `over` in place of what is there. */
const sellerFile = (over: Record<string, unknown> = {}) => ({
  version: 1,
  upstream: { url: s.apiUrl },
  network: 'base-sepolia',
  payTo: PAY_TO,
  routes: [{ method: 'GET', path: '/v1/search', price: '0.01' }],
  refunds: { terms: 'Refunded in full.', contact: `mailto:${CONTACT}`, windowDays: 7 },
  ...over,
});
/** A seller that is there. */
function given(over: Record<string, unknown> = {}, text = `${JSON.stringify(sellerFile(over), null, 2)}\n`): string {
  mkdirSync(s.dir, { recursive: true });
  writeFileSync(s.path, text);
  return text;
}
const deploy = (...more: string[]) => ['sell', 'setup', '--deploy', DOMAIN, ...more];
const nothingAsked = () => assert.deepEqual([s.got, s.relay.asked, s.sends], [[], [], []], 'something was contacted');

test('a new seller, at a terminal: the questions, the seller\'s file, the folder, and an end; nothing is started or contacted', { timeout: LONG }, async () => {
  // The API is on the server, and not on this machine: nothing answers here, and nobody asks.
  const api = 'http://127.0.0.1:9';
  const ran = await s.run(deploy(), {
    typed: [api, `${api}/v1/ask`, '', '', '0.01', PAY_TO, '', '{"query": "weather"}', '', CONTACT, ''],
    io: { stopSeller: async () => assert.fail('the proxy was started') },
  });
  assert.equal(ran.code, 0, ran.all);
  nothingAsked();
  assert.match(ran.asked[0]!, /as the server will reach it/);
  assert.deepEqual(filesIn(folder()), ['.gitignore', 'Caddyfile', 'compose.yml', 'data/schemas/post-v1-ask.json', 'data/seller.json', 'image/Dockerfile']);
  assert.equal(read('data/seller.json'), readFileSync(s.path, 'utf8'));
  assert.equal(read('data/schemas/post-v1-ask.json'), read('schemas/post-v1-ask.json', s.dir));
  assert.deepEqual(filesIn(s.dir), ['schemas/post-v1-ask.json', 'seller.json'], 'a ledger or a secret was made here');
  const config = parseSellerConfig(read('data/seller.json'), {});
  assert.equal(config.mpp?.payTo, PAY_TO);
  // What it says at the end.
  for (const said of [
    'WRITTEN, for a server of yours. Nothing was started, here or anywhere, and nothing was sent.',
    `add a record for ${DOMAIN}: A,`,
    `scp -r anchor-seller-${DOMAIN} you@your-server:anchor-seller`,
    `sudo chown -R ${SERVER_USER}:${SERVER_USER} data`,
    'docker compose up -d --build',
    `sell check --url https://${DOMAIN}\n`,
    'docker compose exec proxy withanchor sell earnings --config /data/seller.json',
    'docker compose down',
    'To update:',
    'Never run a second seller on a copy of it.',
    `Your API is at ${api}: it has to run on that server too`,
    'Not done and not checked: the server, the DNS record, the certificate, and whether your API answers there.',
  ]) assert.ok(ran.out.includes(said), `not said: ${said}\n${ran.out}`);
  for (const name of filesIn(folder())) assert.match(ran.out, new RegExp(`^    ${name.replaceAll('.', '\\.')} +\\S`, 'm'), `${name} is not in the list`);
  assert.doesNotMatch(ran.out, /ON SALE|IT IS RUNNING|goes on in this terminal|\.env\.example/);
});

test('every answer as an option, with no terminal; x402 only; another place for the folder', { timeout: LONG }, async () => {
  const ran = await s.run([...everyOption(s, 4100, { '--network': 'base-sepolia', '--pay-to-is': undefined }), '--deploy', DOMAIN, '--deploy-to', join('to', 'the server')], { terminal: false });
  assert.equal(ran.code, 0, ran.all);
  nothingAsked();
  const there = join(s.cwd, 'to', 'the server');
  assert.deepEqual(filesIn(there), ['.gitignore', 'Caddyfile', 'compose.yml', 'data/seller.json', 'image/Dockerfile']);
  assert.equal('mpp' in JSON.parse(read('data/seller.json', there)), false);
  assert.match(read('Caddyfile', there), /reverse_proxy 127\.0\.0\.1:4100 \{/);
  assert.match(ran.out, /scp -r "to[\\/]the server" you@/);
  assert.doesNotMatch(ran.out, /MPP|not used/);
  // An answer missing is still named, and nothing is written.
  const missing = await s.run([...everyOption(s, 4100, { '--price': undefined }), '--deploy', DOMAIN, '--seller', 'second'], { terminal: false });
  assert.equal(missing.code, 2);
  assert.match(missing.err, /Missing: --price\./);
  assert.equal(existsSync(sellerDir('second', s.env)), false);
});

test('a seller that is there: nothing is asked, its file is not touched, and the one thing named is what is copied', { timeout: LONG }, async () => {
  const example = { type: 'object', properties: { q: { type: 'string' } }, examples: [{ q: 'addis' }] };
  // As an editor on Windows leaves it.
  const text = given({ mpp: { network: 'tempo-moderato', payTo: PAY_TO }, routes: [{ method: 'POST', path: '/v1/ask', price: '0.01', inputSchema: 'schemas/deep/in.json', outputSchema: './out.json' }] }).replace(/\n/g, '\r\n');
  writeFileSync(s.path, text);
  mkdirSync(join(s.dir, 'schemas', 'deep'), { recursive: true });
  for (const name of ['schemas/deep/in.json', 'out.json']) writeFileSync(join(s.dir, name), JSON.stringify(example, null, 2).replace(/\n/g, '\r\n'));
  // What a seller that has sold has beside its file, and what is not the seller's at all.
  for (const name of ['sales.ledger.jsonl', 'sales.ledger.jsonl.lock', 'sales-tempo-moderato.ledger.jsonl', 'mpp-challenge.secret', 'sales.answers/sale_1.answer', 'sales.refunds/sale_1.json', 'schemas/not-named.json', '.env', '../second/seller.json', '../../payments/policy.json']) {
    mkdirSync(dirname(join(s.dir, name)), { recursive: true });
    writeFileSync(join(s.dir, name), MARK);
  }
  s.env.CDP_API_KEY_SECRET = MARK;
  const ran = await s.run(deploy(), { terminal: false });
  assert.equal(ran.code, 0, ran.all);
  nothingAsked();
  assert.match(ran.out, /There is a seller here already/);
  assert.match(ran.out, /left as it is, and copied for a server now/);
  assert.doesNotMatch(ran.out, /not used/, '--deploy is no option that was not used');
  assert.match(ran.out, /The sales made on this machine were not copied/);
  assert.equal(readFileSync(s.path, 'utf8'), text);
  assert.deepEqual(filesIn(folder()), ['.gitignore', 'Caddyfile', 'compose.yml', 'data/out.json', 'data/schemas/deep/in.json', 'data/seller.json', 'image/Dockerfile']);
  assert.deepEqual(JSON.parse(read('data/seller.json')), JSON.parse(text));
  for (const name of filesIn(folder())) {
    const bytes = readFileSync(join(folder(), name));
    assert.equal(bytes.includes(MARK), false, `${name} holds what must never leave`);
    assert.equal(bytes.includes('\r'), false, `${name} has the line endings of Windows, and is read on Linux`);
  }
  // Any other option is still said not to be used.
  const other = await s.run(deploy('--price', '5', '--deploy-to', 'other'), { terminal: false });
  assert.equal(other.code, 0, other.all);
  assert.match(other.out, /The options you gave were not used/);
  assert.equal(read('data/seller.json', folder('other')), read('data/seller.json'));
  // A seller by another name, and a file named directly.
  const file = join(s.cwd, 'mine.json');
  writeFileSync(file, JSON.stringify(sellerFile()));
  const named = await s.run(deploy('--config', 'mine.json', '--deploy-to', 'named'), { terminal: false });
  assert.equal(named.code, 0, named.all);
  assert.match(named.out, /sell check --url https:\/\/api\.example\.com --config mine\.json/);
  assert.doesNotMatch(named.out, /were not copied/);
});

test('the domain: a public host name in one plain form, and nothing else', async () => {
  for (const [typed, name] of [
    ['api.example.com', 'api.example.com'], ['API.Example.COM', 'api.example.com'], ['api.example.com.', 'api.example.com'], ['a-b.c1.example.co', 'a-b.c1.example.co'],
    ['bücher.example.com', 'xn--bcher-kva.example.com'], ['xn--bcher-kva.example.com', 'xn--bcher-kva.example.com'], ['1.example.com', '1.example.com'],
  ] as const) assert.equal(hostNameFrom(typed), name, typed);
  const wrong = [
    'https://api.example.com', 'api.example.com/', 'api.example.com/v1', 'api.example.com:443', '127.0.0.1', '2130706433', '0x7f.1', '[::1]', '::1', '１２７.０.０.１', '*.example.com', 'localhost', 'api.localhost', 'api.local', 'server.internal',
    'example', 'api..example.com', '.example.com', 'api.example.com..', '-a.example.com', 'a-.example.com', 'a_b.example.com', 'me@example.com', `${'a'.repeat(64)}.example.com`, `${'a.'.repeat(125)}example.com`,
    // Whatever could mean something in a Caddyfile, in YAML or to a shell.
    'api.example.com {', 'api.example.com, evil.example.com', 'api.example.com evil.example.com', 'api.example.com\nevil.example.com', 'api.example.com}\nimport /etc/passwd', '{$HOME}.example.com', '{env.SECRET}.example.com', '${HOME}.example.com', '$(id).example.com', '`id`.example.com',
    'api.example.com#', '"api.example.com"', "'api.example.com'", 'a: b.example.com', 'api.example.com;id', 'api.example.com\\', 'api.example.com\u2028import x', 'bücher.example.com/x', 'bücher.example.com／x', '%61pi.example.com', 'api.example.com\0',
  ];
  for (const typed of wrong) assert.equal(hostNameFrom(typed), undefined, JSON.stringify(typed));
  given();
  for (const typed of wrong.slice(0, 40)) {
    const ran = await s.run(['sell', 'setup', '--deploy', typed], { terminal: false });
    assert.equal(ran.code, 2, `${JSON.stringify(typed)}: ${ran.all}`);
    assert.match(ran.err, /^sell setup: --deploy takes a public host name and nothing else/);
  }
  for (const [args, said] of [[['--deploy'], /--deploy needs a value/], [['--deploy', DOMAIN, '--deploy', DOMAIN], /--deploy is given once/], [['--deploy-to', 'x'], /--deploy-to goes with --deploy/], [['--deploy', DOMAIN, '--deploy-to', 'x', '--deploy-to', 'y'], /--deploy-to is given once/]] as const) {
    const ran = await s.run(['sell', 'setup', ...args], { terminal: false });
    assert.equal(ran.code, 2, ran.all);
    assert.match(ran.err, said);
  }
  assert.deepEqual(readdirSync(s.cwd), [], 'something was written');
});

test('what goes into the files is a host name, a port, a version and names of variables, and nothing of the seller\'s own words', async () => {
  given({
    upstream: { url: 'https://api.example.org/${HOME}/{env.X}', headersFromEnv: { Authorization: 'UPSTREAM_AUTHORIZATION' } },
    refunds: { terms: 'Full.\n}\nimport /etc/passwd ${HOME}', contact: `mailto:${CONTACT}`, windowDays: 7 },
  });
  assert.equal((await s.run(deploy(), { terminal: false })).code, 0);
  // Outside `data`, what a file has is the same for every seller but for these.
  const config = parseSellerConfig(JSON.stringify(sellerFile()), {});
  const plainOnes = serverFiles(DOMAIN, cliVersion(), config, '{}', new Map(), ['UPSTREAM_AUTHORIZATION']);
  for (const name of filesIn(folder()).filter((one) => !one.startsWith('data/'))) assert.equal(read(name), plainOnes.get(name), name);
  for (const version of ['unknown', 'latest', '0.2.0 && id', '0.2.0\nRUN id', '']) assert.throws(() => serverFiles(DOMAIN, version, config, '{}', new Map(), []), /version of this command/);
  // The parser holds the names of variables to capitals, digits and _.
  given({ upstream: { url: s.apiUrl, headersFromEnv: { Authorization: 'X}\nprivileged: true' } } });
  assert.equal((await s.run(deploy('--deploy-to', 'other'), { terminal: false })).code, 1);
  assert.equal(existsSync(folder('other')), false);
});

test('a folder that is there: refused with what to do unless it is empty or already what would be written, and nothing in it changes', { timeout: LONG }, async () => {
  given();
  const refused = async (what: RegExp, args = deploy()) => {
    const ran = await s.run(args, { terminal: false });
    assert.equal(ran.code, 1, ran.all);
    assert.match(ran.err, what);
    assert.match(ran.err, /--deploy-to <folder>/);
  };
  writeFileSync(folder(), 'a file');
  await refused(/is not a folder/);
  assert.equal(readFileSync(folder(), 'utf8'), 'a file');
  rmSync(folder());
  mkdirSync(folder());
  writeFileSync(join(folder(), 'README.md'), 'mine');
  await refused(/holds something else, README\.md/);
  assert.deepEqual(filesIn(folder()), ['README.md']);
  rmSync(join(folder(), 'README.md'));
  // Empty: written.
  assert.equal((await s.run(deploy(), { terminal: false })).code, 0);
  // Again, with a `.env` of the person's in it: said so, and nothing is written.
  writeFileSync(join(folder(), '.env'), MARK);
  const before = filesIn(folder()).map((name) => [name, statSync(join(folder(), name)).mtimeMs]);
  const again = await s.run(deploy(), { terminal: false, io: { wrote: () => assert.fail('something was written again') } });
  assert.equal(again.code, 0, again.all);
  assert.match(again.out, /THERE ALREADY, AS IT WOULD BE WRITTEN NOW/);
  assert.equal(again.all.includes(MARK), false);
  assert.deepEqual(filesIn(folder()).map((name) => [name, statSync(join(folder(), name)).mtimeMs]), before);
  // One that has run here, one that was edited, and one for a seller that has changed.
  writeFileSync(join(folder(), 'data', 'sales.ledger.jsonl'), MARK);
  await refused(/holds something else, data\/sales\.ledger\.jsonl/);
  rmSync(join(folder(), 'data', 'sales.ledger.jsonl'));
  writeFileSync(join(folder(), 'Caddyfile'), 'mine');
  await refused(/its Caddyfile says something else/);
  assert.equal(read('Caddyfile'), 'mine');
  given({ payTo: address() });
  await refused(/its (Caddyfile|data\/seller\.json) says something else/);
  // With no seller yet, it is said before the first question.
  const early = await s.run(deploy('--seller', 'new'));
  assert.equal(early.code, 1, early.all);
  assert.match(early.err, /is not empty.*--deploy-to <folder>/);
  assert.equal(existsSync(sellerDir('new', s.env)), false);
});

test('a link in the folder is not followed', { skip: process.platform === 'win32' && 'making a link needs a permission on Windows', timeout: LONG }, async () => {
  given();
  const elsewhere = mkdtempSync(join(tmpdir(), 'sell-deploy-elsewhere-'));
  mkdirSync(folder());
  symlinkSync(elsewhere, join(folder(), 'data'));
  const ran = await s.run(deploy(), { terminal: false });
  assert.equal(ran.code, 1, ran.all);
  assert.match(ran.err, /holds something else, data/);
  assert.deepEqual(readdirSync(elsewhere), []);
});

test('a stop at each write leaves whole files, no compose.yml until the last, and the next run goes on', { timeout: LONG }, async () => {
  given({ upstream: { url: s.apiUrl, headersFromEnv: { Authorization: 'UPSTREAM_AUTHORIZATION' } } });
  const all: string[] = [];
  assert.equal((await s.run(deploy('--deploy-to', 'whole'), { terminal: false, io: { wrote: (what) => void all.push(what) } })).code, 0);
  assert.deepEqual(all, ['.gitignore', 'data/seller.json', 'image/Dockerfile', 'Caddyfile', '.env.example', 'compose.yml']);
  for (const [i, at] of all.entries()) {
    const to = `stop-${i}`;
    await assert.rejects(s.run(deploy('--deploy-to', to), { terminal: false, io: { wrote: (what) => { if (what === at) throw new Error('the power went'); } } }), /the power went/);
    assert.deepEqual(filesIn(folder(to)), all.slice(0, i + 1).sort());
    // A power cut in the middle of the next file.
    const next = all[i + 1];
    if (next !== undefined) {
      mkdirSync(dirname(join(folder(to), next)), { recursive: true });
      writeFileSync(join(folder(to), `${next}.unfinished`), 'half');
    }
    const on = await s.run(deploy('--deploy-to', to), { terminal: false });
    assert.equal(on.code, 0, on.all);
    assert.deepEqual(filesIn(folder(to)), [...all].sort());
    for (const name of all) assert.equal(read(name, folder(to)), read(name, folder('whole')), name);
  }
  // A new seller stopped once its own file is written: the next run asks nothing.
  const args = [...everyOption(s, 4021), '--seller', 'new', '--deploy', DOMAIN, '--deploy-to', 'new'];
  await assert.rejects(s.run(args, { terminal: false, io: { wrote: (what) => { if (what === 'seller') throw new Error('the power went'); } } }), /the power went/);
  assert.equal(existsSync(folder('new')), false);
  assert.equal((await s.run(deploy('--seller', 'new', '--deploy-to', 'new'), { terminal: false })).code, 0);
  assert.ok(existsSync(join(folder('new'), 'compose.yml')));
});

test('a seller that a server would not run rightly is refused with what to change, and no folder is written', { timeout: LONG }, async () => {
  const terms = { refunds: { terms: 'Refunded in full.', contact: 'mailto:a@example.com', windowDays: 7 } };
  for (const [over, said] of [
    [{ network: 'base-mainnet', realFunds: true }, /REAL FUNDS, and this command is for test networks only/],
    [{ listen: { host: '0.0.0.0', port: 4021 } }, /has to listen on 127\.0\.0\.1, so that nobody reaches it but through the HTTPS front/],
    [{ listen: { host: '::', port: 4021 } }, /has to listen on 127\.0\.0\.1/],
    [{ listen: { port: 0 } }, /port is 0/],
    [{ listen: { port: 443 } }, /port is 443.*1024 to 65535/],
    [{ limits: { forwardedFrom: [] } }, /"limits\.forwardedFrom" does not hold "127\.0\.0\.1"/],
    [{ upstream: { url: 'http://localhost' } }, /API is on port 80 .*needs 80 and 443/],
    [{ upstream: { url: 'https://[::1]' } }, /API is on port 443/],
    [{ routes: [{ method: 'POST', path: '/v1/ask', price: '0.01', inputSchema: 'schemas\\in.json' }] }, /Write it with \//],
    [{ routes: [{ method: 'POST', path: '/v1/ask', price: '0.01', inputSchema: 'sales.ledger.jsonl' }] }, /never copied/],
    [{ routes: [{ method: 'POST', path: '/v1/ask', price: '0.01', inputSchema: 'x/../.env.local' }] }, /never copied/],
    [{ routes: [{ method: 'POST', path: '/v1/ask', price: '0.01', inputSchema: 'not-there.json' }] }, /could not be read/],
    [{ routes: [{ method: 'POST', path: '/v1/ask', price: '0.01', inputSchema: '../outside.json' }] }, /inside the seller's folder/],
    [{ upstream: { url: 'http://127.0.0.1:8080', headersFromEnv: { Authorization: 'EVM_PRIVATE_KEY' } } }, /EVM_PRIVATE_KEY, which is never sent/],
  ] as const) {
    given({ ...terms, ...over });
    // As a ledger that has sold nothing yet reads: one line, which is JSON.
    writeFileSync(join(s.dir, 'sales.ledger.jsonl'), '{"a": 1}\n');
    writeFileSync(join(s.dir, '..', 'outside.json'), '{"a": 1}');
    const ran = await s.run(deploy(), { terminal: false });
    assert.equal(ran.code, 1, `${JSON.stringify(over)}: ${ran.all}`);
    assert.match(ran.err, said);
    assert.deepEqual(readdirSync(s.cwd), [], JSON.stringify(over));
  }
  // For a new seller it is said before its file is written.
  for (const over of [{ '--port': '443' }, { '--api': 'http://127.0.0.1', '--charge': 'http://127.0.0.1/v1' }]) {
    const ran = await s.run([...everyOption(s, 4021, over), '--seller', 'new', '--deploy', DOMAIN], { terminal: false });
    assert.equal(ran.code, 1, ran.all);
    assert.match(ran.err, /Nothing was written/);
    assert.equal(existsSync(sellerDir('new', s.env)), false);
  }
  const real = await s.run([...everyOption(s, 4021, { '--network': 'base-mainnet' }), '--seller', 'new', '--deploy', DOMAIN], { terminal: false });
  assert.equal(real.code, 2);
  s.env.EVM_PRIVATE_KEY = KEY;
  given();
  const key = await s.run(deploy(), { terminal: false });
  assert.equal(key.code, 1);
  assert.equal(key.all.includes(KEY), false);
  assert.deepEqual(readdirSync(s.cwd), []);
});

test('credentials: by name only, needed on the server and not here, and never a wallet key\'s', { timeout: LONG }, async () => {
  // Nothing is set here: the names are enough.
  given({ upstream: { url: s.apiUrl, headersFromEnv: { Authorization: 'UPSTREAM_AUTHORIZATION', 'X-Other': 'UPSTREAM_AUTHORIZATION' } }, facilitator: { use: 'coinbase' } });
  const without = await s.run(deploy(), { terminal: false });
  assert.equal(without.code, 0, without.all);
  assert.match(without.out, /cp \.env\.example \.env && chmod 600 \.env/);
  assert.match(without.out, /put a value in \.env for UPSTREAM_AUTHORIZATION and CDP_API_KEY_ID and CDP_API_KEY_SECRET\./);
  assert.match(read('.env.example'), /\nUPSTREAM_AUTHORIZATION=''\nCDP_API_KEY_ID=''\nCDP_API_KEY_SECRET=''\n$/);
  for (const name of ['UPSTREAM_AUTHORIZATION', 'CDP_API_KEY_ID', 'CDP_API_KEY_SECRET']) {
    assert.equal(read('compose.yml').split(`      ${name}: \${${name}:?`).length, 2, name);
    s.env[name] = MARK;
  }
  assert.doesNotMatch(read('compose.yml'), /EVM_PRIVATE_KEY|env_file/);
  // Set here, they are in no file and not on the screen.
  const set = await s.run(deploy('--deploy-to', 'set'), { terminal: false });
  assert.equal(set.code, 0, set.all);
  assert.equal(set.all.includes(MARK), false);
  for (const name of filesIn(folder('set'))) assert.equal(read(name, folder('set')), read(name), name);
  // A new seller through Coinbase: its key is asked for by the server, not now.
  s.env.CDP_API_KEY_ID = s.env.CDP_API_KEY_SECRET = undefined;
  const fresh = await s.run([...everyOption(s, 4021, { '--facilitator': 'coinbase' }), '--seller', 'new', '--deploy', DOMAIN, '--deploy-to', 'new'], { terminal: false });
  assert.equal(fresh.code, 0, fresh.all);
  assert.ok(existsSync(join(folder('new'), '.env.example')));
});

test('where the API is: said when it has to be on the server, in a private network, or is asked without encryption', { timeout: LONG }, async () => {
  const cases: Array<[string, RegExp[], RegExp[]]> = [
    ['http://127.0.0.1:8080', [/has to run on that server too/], [/private network/, /not encrypted/]],
    ['http://localhost:8080', [/has to run on that server too/], [/private network/, /not encrypted/]],
    ['http://[::ffff:127.0.0.1]:8080', [/has to run on that server too/], [/private network/, /not encrypted/]],
    ['http://192.168.1.20:8080', [/an address in a private network/, /not encrypted/], [/has to run on that server too/]],
    ['https://10.0.0.4', [/an address in a private network/], [/has to run on that server too/, /not encrypted/]],
    ['https://api.internal', [/an address in a private network/], [/not encrypted/]],
    ['http://api.example.org', [/not encrypted: .*its credential too/], [/private network/, /has to run on/]],
    ['https://api.example.org', [], [/Your API is/]],
  ];
  for (const [i, [url, said, not]] of cases.entries()) {
    given({ upstream: { url, headersFromEnv: { Authorization: 'UPSTREAM_AUTHORIZATION' } } });
    const ran = await s.run(deploy('--deploy-to', `at-${i}`), { terminal: false });
    assert.equal(ran.code, 0, ran.all);
    for (const one of said) assert.match(ran.out, one, url);
    for (const one of not) assert.doesNotMatch(ran.out, one, url);
  }
});

test('the files say what they have to: the network, the lock\'s process ids, no privilege, the folder that is kept, and what the front passes on', async () => {
  given({ mpp: { network: 'tempo-moderato', payTo: PAY_TO } });
  assert.equal((await s.run(deploy(), { terminal: false })).code, 0);
  const lines = (name: string) => read(name).split('\n').map((line) => line.replace(/(^|\s)#.*$/, '').trim()).filter((line) => line !== '');
  const compose = lines('compose.yml');
  const count = (line: string) => compose.filter((one) => one === line).length;
  for (const line of ['restart: unless-stopped', 'network_mode: host', 'cap_drop: [ALL]', 'security_opt: ["no-new-privileges:true"]', 'options: { max-size: "10m", max-file: "3" }']) assert.equal(count(line), 2, `${line}: both have it`);
  // The proxy: the server's process ids, so that a lock left by a power cut can be told from a writer.
  assert.equal(count('pid: host'), 1);
  assert.equal(count('- { type: bind, source: ./data, target: /data }'), 1);
  // Only the front has a privilege, and only that one. Nothing is published by number, and Docker is out of reach.
  assert.equal(count('cap_add: [NET_BIND_SERVICE]'), 1);
  assert.ok(compose.indexOf('front:') < compose.indexOf('cap_add: [NET_BIND_SERVICE]'));
  assert.equal(count(`image: ${CADDY_IMAGE}`), 1);
  assert.doesNotMatch(compose.join('\n'), /ports:|expose:|privileged|docker\.sock|environment|env_file/);

  const image = lines('image/Dockerfile');
  assert.equal(image[0], `FROM ${NODE_IMAGE}`);
  assert.match(NODE_IMAGE, /^node:\d+-slim$/);
  assert.ok(image.includes(`RUN npm install --global --ignore-scripts @withanchor/cli@${cliVersion()} && npm cache clean --force`));
  assert.ok(image.indexOf(`USER ${SERVER_USER}:${SERVER_USER}`) < image.indexOf('CMD ["withanchor", "sell", "start", "--config", "/data/seller.json"]'));
  assert.doesNotMatch(image.join('\n'), /ARG|ENV|COPY|ADD|--mount/);

  // The front, as Caddy's documentation has it: one site, one address behind it, and what the proxy believes set by hand.
  assert.deepEqual(lines('Caddyfile'), [
    '{', 'admin off', 'persist_config off', 'servers {', 'protocols h1 h2', 'max_header_size 64KB', '}', '}',
    `${DOMAIN} {`, 'reverse_proxy 127.0.0.1:4021 {', `header_up Host ${DOMAIN}`, 'header_up X-Forwarded-For {remote_host}', 'header_up X-Forwarded-Proto https',
    'transport http {', 'versions 1.1', 'keepalive off', 'compression off', '}', '}', '}',
  ]);
  assert.deepEqual(lines('.gitignore'), ['/data/', '/.env']);
});

/** Docker's command, with no settings of whoever runs the tests. Its engine is not needed, and not asked. */
const docker = (args: string[], cwd: string, env: Record<string, string> = {}) => {
  const { PATH, Path, SystemRoot, ProgramFiles, ProgramData } = process.env;
  const own = mkdtempSync(join(tmpdir(), 'sell-deploy-docker-'));
  return spawnSync('docker', args, { cwd, encoding: 'utf8', timeout: 60_000, env: { ...Object.fromEntries(Object.entries({ PATH, Path, SystemRoot, ProgramFiles, ProgramData }).filter(([, value]) => value !== undefined)), DOCKER_CONFIG: own, ...env } as NodeJS.ProcessEnv });
};
const noCompose = docker(['compose', 'version'], tmpdir()).status !== 0;

test('docker compose reads the file, and does not without the credentials it names', { skip: noCompose && 'there is no docker compose here', timeout: LONG }, async () => {
  given({ upstream: { url: s.apiUrl, headersFromEnv: { Authorization: 'UPSTREAM_AUTHORIZATION' } } });
  assert.equal((await s.run(deploy(), { terminal: false })).code, 0);
  const without = docker(['compose', 'config', '--format', 'json'], folder());
  assert.notEqual(without.status, 0);
  assert.match(without.stderr, /UPSTREAM_AUTHORIZATION.*Put it in \.env/);
  // From `.env`, as on a server: between the quotes nothing means anything but itself.
  writeFileSync(join(folder(), '.env'), read('.env.example').replace("=''", "='Bearer $made #up'"));
  const ran = docker(['compose', 'config', '--format', 'json'], folder());
  assert.equal(ran.status, 0, ran.stderr);
  const { name, services, volumes } = JSON.parse(ran.stdout);
  assert.equal(name, 'anchor-seller-api_example_com');
  assert.deepEqual(Object.keys(services).sort(), ['front', 'proxy']);
  const { proxy, front } = services;
  // It writes a $ as $$, for a compose file to be read again.
  assert.deepEqual(proxy.environment, { UPSTREAM_AUTHORIZATION: 'Bearer $$made #up' });
  assert.deepEqual([proxy.network_mode, proxy.pid, proxy.restart, proxy.cap_drop, proxy.cap_add, proxy.ports], ['host', 'host', 'unless-stopped', ['ALL'], undefined, undefined]);
  assert.equal(realpathSync.native(proxy.volumes[0].source), realpathSync.native(join(folder(), 'data')));
  assert.deepEqual([proxy.volumes[0].type, proxy.volumes[0].target, proxy.volumes[0].read_only], ['bind', '/data', undefined]);
  assert.equal(realpathSync.native(proxy.build.context), realpathSync.native(join(folder(), 'image')), 'the build is given only the Dockerfile');
  assert.deepEqual([front.network_mode, front.pid, front.restart, front.cap_drop, front.cap_add, front.volumes[0].read_only], ['host', undefined, 'unless-stopped', ['ALL'], ['NET_BIND_SERVICE'], true]);
  assert.deepEqual(Object.keys(volumes), ['certificates']);
});

// ---- The folder, used

/** Copy the folder as a person does, and start the proxy from the copy as the image does. */
function onServer(from = folder()) {
  const at = join(mkdtempSync(join(tmpdir(), 'sell-deploy-server-')), 'anchor-seller');
  cpSync(from, at, { recursive: true });
  const own = mkdtempSync(join(tmpdir(), 'sell-deploy-server-own-'));
  const file = join(at, 'data', 'seller.json');
  return {
    data: join(at, 'data'),
    file,
    own,
    start: async (whileUp: (url: string) => Promise<void>) => {
      // What fails while it runs is thrown once it has stopped: a proxy left running would keep the test from ending.
      const failed: unknown[] = [];
      const stopSeller = ({ url }: { url: string }) => whileUp(url).catch((error: unknown) => void failed.push(error));
      const ran = await s.run(['sell', 'start', '--config', file], { terminal: false, io: { env: { LOCALAPPDATA: own, XDG_STATE_HOME: own }, stopSeller } });
      if (failed.length > 0) throw failed[0];
      return ran;
    },
  };
}

test('from a copy of the folder the real proxy sells over both protocols, and a restart after a power cut keeps both ledgers and the MPP secret', { timeout: LONG * 2 }, async () => {
  const port = await freePort();
  assert.equal((await s.run([...everyOption(s, port), '--deploy', DOMAIN], { terminal: false })).code, 0);
  const server = onServer();
  const [onBase, onTempo] = [await buyerOn(s, 'base-sepolia', PAY_TO), await buyerOn(s, 'tempo-moderato', PAY_TO)];
  const both = () => [s.sales(PAY_TO, server.file), s.mppSales(PAY_TO, server.file)];
  const buy = async (url: string) => {
    for (const buyer of [onBase, onTempo]) {
      const bought = await buyer.fetch(`${url}/v1/search`, '--max', '0.011');
      assert.equal(bought.code, 0, bought.err);
      assert.match(bought.out, /what was paid for/);
    }
    await until(() => both().every((sales) => sales.length > 0 && sales.every((one) => one.state === 'confirmed')), 'every sale to be confirmed');
  };
  try {
    const first = await server.start(async (url) => {
      assert.equal(url, `http://127.0.0.1:${port}`);
      // From this machine's other addresses the proxy is not reached.
      for (const one of Object.values(networkInterfaces()).flat().filter((one) => one !== undefined && !one.internal && one.family === 'IPv4')) {
        const reached = await new Promise((resolve) => {
          const socket = connect({ host: one!.address, port, timeout: 2000 });
          const say = (yes: boolean) => () => (socket.destroy(), resolve(yes));
          socket.once('connect', say(true)).once('error', say(false)).once('timeout', say(false));
        });
        assert.equal(reached, false, 'the proxy is reached from outside');
      }
      await buy(url);
    });
    assert.equal(first.code, 0, first.all);
    const secret = readFileSync(join(server.data, 'mpp-challenge.secret'), 'utf8');
    const sold = both().map((sales) => sales.map((one) => one.id));
    assert.deepEqual(sold.map((ids) => ids.length), [1, 1]);

    // The power goes: the locks stay, and name a process that is gone.
    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    for (const ledger of ['sales.ledger.jsonl', 'sales-tempo-moderato.ledger.jsonl']) {
      assert.equal(existsSync(join(server.data, `${ledger}.lock`)), false);
      writeFileSync(join(server.data, `${ledger}.lock`), `${JSON.stringify({ pid: gone, started: '2026-12-01T00:00:00.000Z', taken: '2026-12-01T00:00:01.000Z', host: hostname(), platform: process.platform })}\n`);
    }
    const second = await server.start(buy);
    assert.equal(second.code, 0, second.all);
    assert.equal(readFileSync(join(server.data, 'mpp-challenge.secret'), 'utf8'), secret);
    const after = both().map((sales) => sales.map((one) => one.id));
    assert.deepEqual(after.map((ids) => ids.length), [2, 2]);
    for (const [i, ids] of sold.entries()) assert.ok(after[i]!.includes(ids[0]!), 'a sale was lost');
    // Everything is in the one folder, and nothing on this machine, or in the server's state folder.
    assert.deepEqual(filesIn(server.own), []);
    assert.deepEqual(filesIn(s.dir), ['seller.json']);
  } finally {
    onBase.close();
    onTempo.close();
  }
});

test('why the server\'s process ids: a lock that names this same id is taken for a running writer, and the proxy does not start', { timeout: LONG }, async () => {
  given({ listen: { port: await freePort() } });
  assert.equal((await s.run(deploy(), { terminal: false })).code, 0);
  const server = onServer();
  writeFileSync(join(server.data, 'sales.ledger.jsonl.lock'), `${JSON.stringify({ pid: process.pid, host: hostname(), platform: process.platform })}\n`);
  const ran = await server.start(async () => assert.fail('it started'));
  assert.equal(ran.code, 1);
  assert.match(ran.err, /has another writer/);
});

test('a folder the proxy\'s user cannot write to: a plain sentence and an end', { skip: (process.platform === 'win32' || process.getuid?.() === 0) && 'needs file permissions, and a user that is not root', timeout: LONG }, async () => {
  given({ listen: { port: await freePort() } });
  assert.equal((await s.run(deploy(), { terminal: false })).code, 0);
  const server = onServer();
  const { chmodSync } = await import('node:fs');
  chmodSync(server.data, 0o555);
  try {
    const ran = await server.start(async () => assert.fail('it started'));
    assert.equal(ran.code, 1);
    assert.match(ran.err, /the sales ledger did not open.*EACCES/);
  } finally {
    chmodSync(server.data, 0o755);
  }
});

/** A front that does with each request what the written Caddyfile says. `from` is the address the buyer comes from. */
async function frontFrom(caddyfile: string, from: () => string): Promise<{ url: string; server: Server }> {
  const target = new URL(`http://${/reverse_proxy (\S+)/.exec(caddyfile)![1]}`);
  const sets = [...caddyfile.matchAll(/^\s*header_up (\S+) (\S+)$/gm)].map(([, name, value]) => [name!.toLowerCase(), value!] as const);
  const server = createServer((req, res) => {
    const headers: Record<string, string | string[] | undefined> = { ...req.headers, connection: 'close' };
    for (const [name, value] of sets) headers[name] = value === '{remote_host}' ? from() : value;
    const passed = httpRequest({ host: target.hostname, port: target.port, method: req.method, path: req.url, headers, agent: false }, (answer) => {
      res.writeHead(answer.statusCode!, answer.headers);
      answer.pipe(res);
    });
    passed.on('error', () => res.writeHead(502).end());
    req.pipe(passed);
  });
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

test('behind the front the price names the public https address, each buyer is counted by its own address, and neither can be forged', { timeout: LONG }, async () => {
  given({ mpp: { network: 'tempo-moderato', payTo: PAY_TO }, listen: { port: await freePort() }, limits: { perSource: { requests: 2, seconds: 3600 } } });
  assert.equal((await s.run(deploy(), { terminal: false })).code, 0);
  let from = '203.0.113.7';
  const front = await frontFrom(read('Caddyfile'), () => from);
  const forged = { 'x-forwarded-for': '198.51.100.1', 'x-forwarded-proto': 'http', 'x-forwarded-host': 'evil.example.org' };
  const ask = async (headers: Record<string, string> = {}) => {
    const offer = await fetchOnNewConnection(`${front.url}/v1/search?q=1`, { headers });
    await offer.arrayBuffer();
    return offer;
  };
  try {
    const ran = await onServer().start(async () => {
      for (const headers of [{}, forged]) {
        const offer = await ask(headers);
        assert.equal(offer.status, 402);
        const terms = JSON.parse(Buffer.from(offer.headers.get('payment-required')!, 'base64').toString());
        assert.equal(terms.resource.url, `https://${DOMAIN}/v1/search`);
        assert.match(offer.headers.get('www-authenticate')!, new RegExp(`realm="${DOMAIN.replaceAll('.', '\\.')}"`));
      }
      // Two were this buyer's allowance. Another made-up address does not give it more.
      assert.equal((await ask({ 'x-forwarded-for': '198.51.100.2' })).status, 429);
      assert.equal((await ask({ 'x-forwarded-for': '198.51.100.3, 198.51.100.4' })).status, 429);
      from = '2001:db8:1:2::9';
      assert.equal((await ask()).status, 402, 'another buyer is counted with the first');
      from = '203.0.113.8';
      assert.equal((await ask()).status, 402);
    });
    assert.equal(ran.code, 0, ran.all);
  } finally {
    front.server.closeAllConnections();
    front.server.close();
  }
});
