/**
 * The payment server's entry point: an MCP server on stdio with two tools,
 * `quote` and `pay`. Base Sepolia and test USDC only.
 *
 *   node --env-file=.env packages/mcp/src/main.ts
 *
 * See config.ts for the settings. Standard output carries the protocol and
 * nothing else; everything a person might read goes to standard error.
 *
 * On start it loads the signed rule and refuses to go on if the rule is not
 * usable, then asks the chain about every payment an earlier run left open,
 * and only then begins to serve. It keeps asking on a timer. It ends when its
 * input ends.
 */
import { decimalFromUnits, Ledger, loadPolicyForStart, PolicyNotUsable } from '@withanchor/core';
import { rpcChainReader } from '@withanchor/x402';
import { BASE_SEPOLIA, ConfigError, loadConfig, walletFromEnv } from './config.ts';
import { PaymentService } from './service.ts';
import { runServer } from './stdio.ts';

const log = (line: string) => console.error(`anchor payment server: ${line}`);

try {
  const config = loadConfig(process.env);
  const wallet = walletFromEnv(process.env);
  delete process.env.EVM_PRIVATE_KEY; // the signer has it now; nothing else in this process should find it

  const ledger = new Ledger(config.ledgerPath);
  const { signedPolicy, publicKey } = loadPolicyForStart({ policyPath: config.policyFile, publicKeyPath: config.publicKeyFile, ledger });
  const { policy } = signedPolicy;
  if (policy.asset !== BASE_SEPOLIA.assetLabel) {
    throw new ConfigError(`the rule is for the asset ${policy.asset}, but this server pays in ${BASE_SEPOLIA.assetLabel}`);
  }

  const service = new PaymentService({
    signer: wallet,
    chain: rpcChainReader(config.rpcUrl),
    ledger,
    developerPublicKey: publicKey,
    signedPolicy,
    network: BASE_SEPOLIA.network,
    asset: BASE_SEPOLIA.asset,
    assetLabel: BASE_SEPOLIA.assetLabel,
    decimals: BASE_SEPOLIA.decimals,
    recoverEveryMs: config.recoverEveryMs,
    maxContentBytes: config.maxContentBytes,
    log,
  });

  const amount = (units: string) => `${decimalFromUnits(units, BASE_SEPOLIA.decimals)} ${BASE_SEPOLIA.assetLabel}`;
  log(`wallet ${wallet.address} on ${BASE_SEPOLIA.network}, ledger ${config.ledgerPath}`);
  log(
    `rule ${policy.id}, version ${policy.version}: up to ${amount(policy.maxPerPayment)} per payment, ${amount(policy.maxTotal)} in total, ` +
      `to ${policy.allowedDestinations.join(', ')}, until ${policy.expiresAt}`,
  );
  const open = ledger.all().filter((p) => p.state === 'submitting' || p.state === 'submitted' || p.state === 'unknown').length;
  log(open > 0 ? `${open} payment(s) left open by an earlier run; asking the chain before serving` : 'no payments left open by an earlier run');

  const { closed } = await runServer(service, process.stdin, process.stdout, log);
  log('serving the tools quote and pay');
  await closed;
  service.stop();
  ledger.close();
  process.exit(0);
} catch (error) {
  // Only the message: a stack trace has no place in a log someone may paste elsewhere.
  const known = error instanceof ConfigError || error instanceof PolicyNotUsable;
  log(`not started: ${known ? error.message : `unexpected error: ${(error as Error).message}`}`);
  process.exit(1);
}
