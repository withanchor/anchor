---
title: "Commands"
description: "The repository scripts, the withanchor command, and the packages."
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
npm run bench    # the double-payment benchmark: offline, several minutes
```

`npm run bench:live` is the same benchmark on Base Sepolia. It needs `.env`
with a funded test wallet, and network access, and takes about 25 minutes.

`npm run ledger -- check <file>` reads a ledger file and says whether it is
sound: every line reads, every event is one the ledger would have written,
the last line is finished, and which payments are waiting for recovery. It
changes nothing. It exits 0 only when the file is clean; 1 means something is
wrong with the file, and 3 means the file is sound and payments in it need
recovery.

`withanchor` is the command line: `init`, `policy`, `signer`, `quote`,
`fetch`, `approve`, `ledger` and `mcp`; `withanchor --help` lists them. It is
the one command of `@withanchor/cli`, so
`npx @withanchor/cli <command>` runs it. `npm run withanchor --` is the same
thing, and so are the older
`npm run policy --`, `npm run signer --` and `npm run ledger --`.

`@withanchor/core` has no runtime dependencies. `@withanchor/x402` depends on
`viem` for signing and chain reads, and on `undici` to reach a seller on a new
connection for every request: a pooled connection the seller is closing at
that moment would lose a paid request's answer, and leave its payment
`unknown` for minutes. The official x402 and Express packages are
dev dependencies, used by the tests and the local seller.
