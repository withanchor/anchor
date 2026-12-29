/**
 * What a failed read of the chain says. An RPC library's error quotes the
 * endpoint's URL, and a paid endpoint's URL carries its access key. The
 * reader's errors go into logs, ledger notes and what a command prints, so
 * none of them names the endpoint.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { readFailure, rpcChainReader, type RpcChainReader } from '../src/index.ts';

const KEY = 'MADE-UP-ACCESS-KEY-0123456789';
const TOKEN = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const WALLET = `0x${'11'.repeat(20)}` as const;
const NONCE = `0x${'22'.repeat(32)}` as const;
const TX = `0x${'33'.repeat(32)}` as const;

let status = 429;
const server = createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    res.writeHead(status, { 'content-type': 'text/plain' });
    res.end('slow down');
  });
});
let reader: RpcChainReader;
let port: number;

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  reader = rpcChainReader(`http://127.0.0.1:${port}/v2/${KEY}`, { blockTag: 'finalized' });
});
after(() => server.close());

/** Everything an error carries that a log or a message could show. */
const shown = (error: unknown) => `${(error as Error).name} ${(error as Error).message} ${String(error)} ${JSON.stringify(error)} ${readFailure(error)}`;

test('no failed read names the endpoint, whatever the endpoint answered', { timeout: 120_000 }, async () => {
  for (const code of [429, 500, 401]) {
    status = code;
    const reads: Array<[string, () => Promise<unknown>]> = [
      ['authorizationUsed', () => reader.authorizationUsed(TOKEN, WALLET, NONCE)],
      ['latestBlockTime', () => reader.latestBlockTime()],
      ['findAuthorizationUse', () => reader.findAuthorizationUse!(TOKEN, WALLET, NONCE, 1_700_000_000, 1_700_000_060)],
      ['balanceOf', () => reader.balanceOf!(TOKEN, WALLET)],
      ['transferTo', () => reader.transferTo!(TOKEN, WALLET, '10000', TX)],
      ['authorizationUseIn', () => reader.authorizationUseIn!(TOKEN, WALLET, NONCE, TX)],
      ['check', () => reader.check()],
    ];
    for (const [name, read] of reads) {
      const error = await read().then(
        () => assert.fail(`${name} answered`),
        (thrown: unknown) => thrown,
      );
      assert.ok(error instanceof Error, name);
      const all = shown(error);
      assert.ok(!all.includes(KEY), `${name}, HTTP ${code}: the access key is in ${all}`);
      assert.ok(!all.includes(`127.0.0.1:${port}`) && !/https?:\/\//.test(all), `${name}, HTTP ${code}: the endpoint is in ${all}`);
      assert.ok(error.message.length > 0 && error.message.length <= 200, name);
    }
  }
});

test('a failure still says what kind it was, for the code that asks', async () => {
  status = 500;
  const error = await reader.latestBlockTime().then(() => undefined, (thrown: Error) => thrown);
  assert.match(error!.name, /Error$/);
  assert.match(readFailure(error), /^[A-Za-z]+$/);
  assert.equal(readFailure('text'), 'an error');
});
