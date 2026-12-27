/**
 * The process that both.test.ts kills. Not a test by itself.
 *
 * One payment server's worth of `BothService` on two ledger files, with
 * nothing in it but links: to the signer, to both chains and to the seller,
 * all of which the test serves. It opens both ledgers, asks both chains
 * about what is open, makes one call to `pay`, prints the answer as one line
 * of JSON and ends.
 *
 *   node both-child.ts <the settings, as JSON>
 */
import { createPublicKey } from 'node:crypto';
import type { SignedPolicy } from '@withanchor/core';
import { mppNetworkNamed, tempoChainReaderFor } from '@withanchor/mpp';
import { networkNamed } from '@withanchor/x402';
import { BothLedgers, BothService } from '../src/both.ts';
import { signerLink, tempoSignerLink } from '../src/index.ts';
import { chainAt } from './both-kit.ts';

export interface ChildSettings {
  ledgers: { x402: string; mpp: string };
  signer: string;
  chains: { x402: string; mpp: string };
  rules: { x402: SignedPolicy; mpp: SignedPolicy };
  publicKey: string;
  responsesDir: string;
  ask: { url: string; max: string; intentId?: string };
}

const settings = JSON.parse(process.argv[2]!) as ChildSettings;
const publicKey = createPublicKey(settings.publicKey);
const [base, tempo] = [networkNamed('base-sepolia'), mppNetworkNamed('tempo-moderato')];
const ledgers = BothLedgers.open({ x402: { path: settings.ledgers.x402, network: base }, mpp: { path: settings.ledgers.mpp, network: tempo } });
const [onBase, onTempo] = [
  signerLink({ url: settings.signer, network: base, signedPolicy: settings.rules.x402, publicKey }),
  tempoSignerLink({ url: settings.signer, network: tempo, signedPolicy: settings.rules.mpp, publicKey }),
];
const service = new BothService({
  ledgers,
  developerPublicKey: publicKey,
  responsesDir: settings.responsesDir,
  httpTimeoutMs: 5000,
  submitTimeoutMs: 20_000,
  recoverEveryMs: 0,
  log: (line) => console.error(line),
  x402: { signer: onBase.signer, signerReady: onBase.ready, chain: chainAt(settings.chains.x402), signedPolicy: settings.rules.x402 },
  mpp: { signer: onTempo.signer, signerReady: onTempo.ready, chain: tempoChainReaderFor(tempo, settings.chains.mpp), signedPolicy: settings.rules.mpp },
});
await service.start();
const { url, max, intentId } = settings.ask;
const answer = await service.pay(url, max, intentId === undefined ? {} : { intentId });
await service.recover();
service.stop();
ledgers.close();
console.log(JSON.stringify(answer));
