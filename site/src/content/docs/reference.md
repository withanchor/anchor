---
title: "Reference"
description: "Commands, settings and packages."
---

From a clone of the repository
(`git clone https://github.com/withanchor/anchor.git`). Needs Node 22.18 or
newer. The `npm run` scripts on this page are the repository's, and are
not there once the command is installed from npm.

```bash
npm install
npm test         # all offline
npm run demo     # the full flow against the mock provider, with a timeout and a restart
npm run typecheck
npm run bench    # the double-payment benchmark above: offline, several minutes
```

`npm run bench:live` is the same benchmark on Base Sepolia. It needs `.env`
with a funded test wallet, and network access, and takes about 25 minutes.

`npm run ledger -- check <file>` reads a ledger file and says whether it is
sound: every line reads, every event is one the ledger would have written,
the last line is finished, and which payments are waiting for recovery. It
changes nothing. It exits 0 only when the file is clean; 1 means something is
wrong with the file, and 3 means the file is sound and payments in it need
recovery.

`withanchor` is the command line: `init`, `policy`, `signer`, `fetch`,
`approve` and `ledger`. It is the one command of `@withanchor/cli`, so
`npx @withanchor/cli <command>` runs it. `npm run withanchor --` is the same
thing, and so are the older
`npm run policy --`, `npm run signer --` and `npm run ledger --`.

`@withanchor/core` has no runtime dependencies. `@withanchor/x402` depends on
`viem` for signing and chain reads, and on `undici` to reach a seller on a new
connection for every request: a pooled connection the seller is closing at
that moment would lose a paid request's answer, and leave its payment
`unknown` for minutes. The official x402 and Express packages are
dev dependencies, used by the tests and the local seller.

## From plain code

`@withanchor/fetch` is the same thing without the protocol, for a script or a
service that has no MCP client in it:

```ts
import { openAnchor, PaymentError } from '@withanchor/fetch';

const anchor = await openAnchor(); // the payment server's settings, from the environment
try {
  const response = await anchor.fetch('https://x402.org/protected', { maxAmount: '0.01' });
  console.log(await response.text());
  console.log(response.payment); // absent when the URL asked for nothing
} catch (error) {
  if (!(error instanceof PaymentError)) throw error;
  console.error(error.message, error.paid ? '(do not pay again for this)' : '(nothing was paid)');
} finally {
  await anchor.close();
}
```

It reads the settings the payment server reads, loads the same signed rule,
keeps the same kind of ledger and asks the same separate signer for each
signature. It holds no wallet key, and nothing given to `fetch` reaches the
rule.

| The URL | What comes back |
|---|---|
| asks for no payment | The seller's own response, as it came. Nothing is signed or recorded |
| asks for a payment the rule and `maxAmount` allow | It is paid once. The paid response comes back, with `response.payment` saying what was paid, to whom, and where the whole response is kept |
| asks for more than `maxAmount`, or for what the rule does not allow | `PaymentError` with `paid: false`. Nothing was signed |
| was paid, or may have been, and the content is not here | `PaymentError` with `paid: true`. Paying again would pay twice; `withanchor ledger check` and the next start find out what happened |

`maxAmount` is a decimal string, never a number. `intentId` is optional and
names the purchase ("One purchase, many attempts"). A second call with the
same `intentId` and URL makes no request and no payment while its payment is
open or once it completed, in this process or a later one; a completed one
hands back what the first call bought, read from the file it was kept in and
checked against the hash in the ledger. After a failed payment it is the
retry. An `intentId` given with another URL is an error, and nothing is paid.
Without one, the purchase is the URL at its price. `response.payment` and
`PaymentError` carry `intentId`, `attempt`, `askAgain` and `askAgainNote`.

`response.payment.state` is the state when the seller answered: usually
`submitted`, the seller's word. `close()` asks the chain about it once more,
and `anchor.state(reference)` gives the state the ledger has now, also after
`close()`: then usually `completed`, confirmed on the chain.
`withanchor fetch` prints that one.

What it does not do:

- **Only GET.** A method, a body or headers given to `fetch` are refused, not
  dropped.
- **Only test networks.** Where funds are real, `openAnchor` throws. Real
  funds are paid by the payment server and by nothing else.
- **The seller's status and headers are not kept for a paid response.** What
  comes back is read from the kept file: status 200 and the content type it
  was saved as.
- **A ledger has one writer.** A script that runs beside a payment server
  needs a ledger of its own (`LEDGER_PATH`). Two processes on one ledger file
  do not see each other's payments, and the totals each counts would be
  short. The signer's own count still holds across both.

## Layout

| File | What it does |
|---|---|
| [`packages/core/src/state.ts`](https://github.com/withanchor/anchor/blob/main/packages/core/src/state.ts) | States, transitions, invariants. No knowledge of any provider |
| [`packages/core/src/ledger.ts`](https://github.com/withanchor/anchor/blob/main/packages/core/src/ledger.ts) | Append-only operational ledger (JSON lines, fsync on every write, replay on start). Holds state transitions and facts that do not move a payment. Bound to one network. An append returns only when its whole line is on disk. A last line a crash left unfinished is moved to `<ledger>.torn` on the next start; any other line that cannot be read stops the ledger from opening |
| [`packages/core/src/check.ts`](https://github.com/withanchor/anchor/blob/main/packages/core/src/check.ts) | `checkLedger`: reads a ledger file without being its writer and reports everything wrong with it, by line, and which payments need recovery. It writes nothing |
| [`packages/core/src/network.ts`](https://github.com/withanchor/anchor/blob/main/packages/core/src/network.ts) | What the core knows of a network: an identifier, and whether its money is real |
| [`packages/core/src/caps.ts`](https://github.com/withanchor/anchor/blob/main/packages/core/src/caps.ts) | Hard spending caps on a network with real funds. Constants, not settings |
| [`packages/core/src/policy.ts`](https://github.com/withanchor/anchor/blob/main/packages/core/src/policy.ts) | Ed25519-signed policies: signature, version, expiry, limits, allowed destinations. Signed approvals of single payments, for a rule that asks for one above a set amount |
| [`packages/core/src/policyfile.ts`](https://github.com/withanchor/anchor/blob/main/packages/core/src/policyfile.ts) | Loads the two files a payment server is configured with, the public key and a signed policy, and refuses to go on if the policy is not usable |
| [`packages/core/src/amount.ts`](https://github.com/withanchor/anchor/blob/main/packages/core/src/amount.ts) | Exact conversion between `0.01` and smallest units. Strings only, no floats |
| [`packages/core/src/provider.ts`](https://github.com/withanchor/anchor/blob/main/packages/core/src/provider.ts) | The adapter interface, including the two capabilities a real provider must prove |
| [`packages/core/src/engine.ts`](https://github.com/withanchor/anchor/blob/main/packages/core/src/engine.ts) | `pay()`, `payUpTo()` (quote first, pay only up to a maximum) and `recover()` |
| [`packages/core/src/adapters/mock.ts`](https://github.com/withanchor/anchor/blob/main/packages/core/src/adapters/mock.ts) | A fake provider with switchable faults |
| [`packages/x402/src/x402.ts`](https://github.com/withanchor/anchor/blob/main/packages/x402/src/x402.ts) | x402 v2 adapter: `exact` scheme, EVM, EIP-3009. Also `quote(url)`, which reads a price and signs nothing |
| [`packages/x402/src/find.ts`](https://github.com/withanchor/anchor/blob/main/packages/x402/src/find.ts) | `find()`: lists payable services from a Bazaar discovery endpoint, filtered by network and maximum price. Signs nothing |
| [`packages/x402/src/networks.ts`](https://github.com/withanchor/anchor/blob/main/packages/x402/src/networks.ts) | The networks the adapter pays on: chain ID, token contract and its signing domain, public endpoint. A fixed list |
| [`packages/x402/src/connection.ts`](https://github.com/withanchor/anchor/blob/main/packages/x402/src/connection.ts) | `fetchOnNewConnection`: how a seller is reached by default, on a connection that carries one request and is then closed. Nothing is retried |
| [`packages/x402/src/chain.ts`](https://github.com/withanchor/anchor/blob/main/packages/x402/src/chain.ts) | Reads nonce state and block time over JSON-RPC, after checking the endpoint is the right chain. At the finalised block where funds are real |
| [`packages/cli/src/policy.ts`](https://github.com/withanchor/anchor/blob/main/packages/cli/src/policy.ts) | `policy create`, `policy seal-key` and `policy show`. With `approve.ts`, the only code that opens the sealed signing key, and only with a passphrase typed at a terminal |
| [`packages/cli/src/ledger.ts`](https://github.com/withanchor/anchor/blob/main/packages/cli/src/ledger.ts) | `ledger check <file>`: the command around `checkLedger` |
| [`packages/cli/src/init.ts`](https://github.com/withanchor/anchor/blob/main/packages/cli/src/init.ts) | `withanchor init`: a test wallet and a rule key through the signer's own command, an env file for the payment server with no key in it, and the ignore lines. Replaces nothing |
| [`packages/cli/src/fetch.ts`](https://github.com/withanchor/anchor/blob/main/packages/cli/src/fetch.ts) | `withanchor fetch <url> --max <amount>`: `@withanchor/fetch` at a command line. The content to standard output, what was paid to standard error, and an exit code that says whether money moved |
| [`packages/cli/src/approve.ts`](https://github.com/withanchor/anchor/blob/main/packages/cli/src/approve.ts) | `withanchor approve <payment id>`: a person's yes to one payment the rule holds back. Shows the payment, asks for the rule passphrase at a terminal, writes one signed approval. Pays nothing |
| [`packages/mcp/src/approvals.ts`](https://github.com/withanchor/anchor/blob/main/packages/mcp/src/approvals.ts) | Where approvals are found: the folder beside the rule, read before each payment. Reading allows nothing; the engine and the signer check what is read |
| [`packages/cli/src/cli.ts`](https://github.com/withanchor/anchor/blob/main/packages/cli/src/cli.ts), `signer-process.ts`, `main.ts` | The `withanchor` command: `init`, `policy`, `signer`, `fetch`, `approve`, `ledger`. `withanchor signer` starts the signer as a process of its own |
| [`packages/signer/src/seal.ts`](https://github.com/withanchor/anchor/blob/main/packages/signer/src/seal.ts), `keystore.ts` | A secret sealed under a passphrase (scrypt, AES-256-GCM). The wallet keystore, which holds the wallet key and, under the same seal, the public key rules must be signed by. The sealed rule key |
| [`packages/signer/src/journal.ts`](https://github.com/withanchor/anchor/blob/main/packages/signer/src/journal.ts) | The signer's own count: one authenticated line for each signature given, on disk before the signature is made |
| [`packages/signer/src/decide.ts`](https://github.com/withanchor/anchor/blob/main/packages/signer/src/decide.ts) | Whether an authorisation may be signed: the pinned key, the rule, the hard caps and the totals, through the engine's own three checks. Signs nothing |
| [`packages/signer/src/signer.ts`](https://github.com/withanchor/anchor/blob/main/packages/signer/src/signer.ts), `http.ts` | Decide, count, then sign, and the listener on 127.0.0.1 that a payment server asks |
| [`packages/signer/src/client.ts`](https://github.com/withanchor/anchor/blob/main/packages/signer/src/client.ts), `fingerprint.ts` | What a payment server holds in place of a key: a signer for the x402 adapter that asks the separate signer. All of this package that a payment server loads |
| [`packages/signer/src/commands.ts`](https://github.com/withanchor/anchor/blob/main/packages/signer/src/commands.ts), `prompt.ts`, `main.ts` | `signer init` and `signer start`. Both need a person at a terminal; neither takes a passphrase from anywhere else. The design is in [`docs/signer.md`](https://github.com/withanchor/anchor/blob/main/docs/signer.md) |
| [`packages/mcp/src/service.ts`](https://github.com/withanchor/anchor/blob/main/packages/mcp/src/service.ts) | The payment server's work: quote, pay under the signed rule, recover on start and on a timer |
| [`packages/mcp/src/tools.ts`](https://github.com/withanchor/anchor/blob/main/packages/mcp/src/tools.ts) | The three tools, `quote`, `pay` and `read`, and the checks on their input |
| [`packages/mcp/src/stdio.ts`](https://github.com/withanchor/anchor/blob/main/packages/mcp/src/stdio.ts) | MCP over standard input and output, written out by hand for three tools |
| [`packages/mcp/src/signer.ts`](https://github.com/withanchor/anchor/blob/main/packages/mcp/src/signer.ts) | The server's link to the separate signer: what the adapter signs through, and the check made before every payment |
| [`packages/mcp/src/config.ts`](https://github.com/withanchor/anchor/blob/main/packages/mcp/src/config.ts) | Settings from the environment. No key is among them, and a wallet key in the environment stops the server. Networks with real funds have a fixed ledger each |
| [`packages/mcp/src/responses.ts`](https://github.com/withanchor/anchor/blob/main/packages/mcp/src/responses.ts) | Keeps every paid response on disk, whole, under a name the seller has no say in |
| [`packages/mcp/src/ledgers.ts`](https://github.com/withanchor/anchor/blob/main/packages/mcp/src/ledgers.ts) | The ledger of each network with real funds, the reading of the others' so that the hard cap total is one total, and the lock that lets one server count it at a time |
| [`packages/mcp/src/registry.ts`](https://github.com/withanchor/anchor/blob/main/packages/mcp/src/registry.ts) | A record of each ledger with real funds and how long it was. A registered ledger that is missing or shorter than recorded means no payment |
| [`packages/mcp/src/serve.ts`](https://github.com/withanchor/anchor/blob/main/packages/mcp/src/serve.ts), `main.ts` | The server from start to end, and the entry point that says where those ledgers are kept |
| [`packages/fetch/src/index.ts`](https://github.com/withanchor/anchor/blob/main/packages/fetch/src/index.ts) | `openAnchor()` and `anchor.fetch(url, { maxAmount })`: the payment server's work for plain code, with no MCP in it. Test networks only |
| [`examples/demo.ts`](https://github.com/withanchor/anchor/blob/main/examples/demo.ts) | The end-to-end story against the mock |
| [`examples/mcp-client.ts`](https://github.com/withanchor/anchor/blob/main/examples/mcp-client.ts) | A whole generic MCP client for the payment server, in the official client library: list the tools, ask a price, pay. [`docs/mcp-clients.md`](https://github.com/withanchor/anchor/blob/main/docs/mcp-clients.md) shows it and how to configure other clients |
| [`examples/live/seller.ts`](https://github.com/withanchor/anchor/blob/main/examples/live/seller.ts), [`examples/live/pay.ts`](https://github.com/withanchor/anchor/blob/main/examples/live/pay.ts) | The live run on Base Sepolia (see [`NOTES.md`](https://github.com/withanchor/anchor/blob/main/NOTES.md)). The seller is also the one the quickstart starts |
| [`examples/live/chaos.ts`](https://github.com/withanchor/anchor/blob/main/examples/live/chaos.ts) | Many live payments, each with the buyer or the seller killed at a random moment, then checked against the chain |
| [`bench/run.ts`](https://github.com/withanchor/anchor/blob/main/bench/run.ts), [`bench/benchmark.ts`](https://github.com/withanchor/anchor/blob/main/bench/benchmark.ts), [`bench/schedule.ts`](https://github.com/withanchor/anchor/blob/main/bench/schedule.ts) | `npm run bench`: both payers through one seeded fault schedule, and the two results files |
| [`bench/anchor.ts`](https://github.com/withanchor/anchor/blob/main/bench/anchor.ts), [`bench/naive.ts`](https://github.com/withanchor/anchor/blob/main/bench/naive.ts) | The two payers, each a process that makes one payment. The naive one is a baseline for comparison only and no package exports it |
| [`bench/world.ts`](https://github.com/withanchor/anchor/blob/main/bench/world.ts), [`bench/supervisor.ts`](https://github.com/withanchor/anchor/blob/main/bench/supervisor.ts) | The local seller with its fake facilitator and fake chain, the faults, and the supervisor that kills a payer and starts it again |
| [`bench/live.ts`](https://github.com/withanchor/anchor/blob/main/bench/live.ts), [`bench/live-count.ts`](https://github.com/withanchor/anchor/blob/main/bench/live-count.ts) | `npm run bench:live`: the same two payers on Base Sepolia against the real test facilitator, and the counting of their transfers from the chain's logs. Test network only |
| [`examples/live/new-mainnet-wallet.ts`](https://github.com/withanchor/anchor/blob/main/examples/live/new-mainnet-wallet.ts) | Makes a new wallet for the networks with real funds in `.env.mainnet` and prints only its address |

## Names and publishing

Anchor is the product name. The npm scope `@withanchor` and the GitHub
organisation `withanchor` are registered ([`DECISIONS.md`](https://github.com/withanchor/anchor/blob/main/DECISIONS.md)), and the name has
not been cleared by a trademark search. The command is `withanchor`, shipped
in `@withanchor/cli`: run it with `npx @withanchor/cli <command>`, or
installed, as `withanchor <command>`. It is not `anchor`, which is an
unrelated package on npm and another project's command.

The six packages are published on npm at 0.1.0, together, in this order:
`@withanchor/core`, `x402`, `signer`, `mcp`, `fetch` and `cli`. The command
needs `@withanchor/cli` and everything it imports.

In this repository every package stays marked `private`, so nothing can be
published from `packages/` by accident, and the packages there are
TypeScript source, which Node does not run from inside `node_modules`. A
release is built instead: `npm run build`
([`scripts/build.ts`](https://github.com/withanchor/anchor/blob/main/scripts/build.ts))
compiles each package to JavaScript and lays it out under
`release/<name>/`, without the `private` flag, and a person publishes from
there. The licence is Apache 2.0
([`LICENSE`](https://github.com/withanchor/anchor/blob/main/LICENSE)), and
security reports go to security@withanchor.dev
([`SECURITY.md`](https://github.com/withanchor/anchor/blob/main/SECURITY.md)).

Each [`package.json`](https://github.com/withanchor/anchor/blob/main/package.json) lists what its package ships from source (`files`): the `src`
folder, and for `@withanchor/x402` the test fakes it exports. A test asks
npm what it would pack from each package and from the root, and fails if
anything else is in it ([`packages/cli/test/release.test.ts`](https://github.com/withanchor/anchor/blob/main/packages/cli/test/release.test.ts)).
