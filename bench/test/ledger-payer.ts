/**
 * TEST ONLY: the smallest payer the supervisor can run. It opens a ledger on
 * the test network as a writer and does nothing else.
 *
 *   node bench/test/ledger-payer.ts <ledger> wait   opens it, says `at opened` and waits to be killed
 *   node bench/test/ledger-payer.ts <ledger> close  opens it, closes it and says `result opened`
 *
 * A ledger that will not open is said as `result refused <error name>`.
 */
import { Ledger } from '@withanchor/core';
import { networkNamed } from '@withanchor/x402';

const [path, mode] = process.argv.slice(2);
if (path === undefined || (mode !== 'wait' && mode !== 'close')) throw new Error('usage: ledger-payer.ts <ledger> wait|close');

let ledger: Ledger;
try {
  ledger = new Ledger(path, networkNamed('base-sepolia'));
} catch (error) {
  console.log(`result refused ${(error as Error).name}`);
  process.exit(0);
}
if (mode === 'wait') {
  console.log('at opened');
  setInterval(() => {}, 60_000);
} else {
  ledger.close();
  console.log('result opened');
}
