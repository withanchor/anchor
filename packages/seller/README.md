# @withanchor/seller

The seller: a proxy in front of an API that asks each request to pay before it reaches the API. It answers an unpaid request with HTTP 402 and the price, checks a payment itself before any facilitator sees it, and settles it through a facilitator. It holds no key: the money goes to an address the seller gives, and it refuses to start beside a wallet key.

**In beta** (0.2.0-beta.1). It has been run on Base Sepolia, a test network, and with real funds once, in a worked example (https://withanchor.dev/docs/example-social/). Begin with one command, `npx @withanchor/cli@beta sell setup`: it asks a few questions, writes the seller's file, starts the proxy and checks it, on test networks (https://withanchor.dev/docs/sell/). It is new in 0.2.0: until that version is out, `@beta` does not have it. `sell setup --real-funds` then makes a second seller for real USDC on Base, and nobody has sold with it yet: https://withanchor.dev/docs/sell-real-funds/. Each step by hand: https://withanchor.dev/docs/sell-by-hand/. The design: `docs/seller.md` in the repository.

Every sale is written to a sales ledger, `sales.ledger.jsonl` beside the seller's file (in the per-user `funds` folder where funds are real), before each step it records: received before the facilitator is asked to verify, verified before the API is called, settling before settle. A sale counts as paid only once a read of the chain at its finalised block shows the transfer. A facilitator that says "settled" when the chain shows no transfer leaves the sale `unconfirmed` and stops the proxy taking payments until a person starts it again. `npx @withanchor/cli@beta ledger check <file>` checks a sales ledger.

The seller kit, `packages/seller/test/kit.ts` in the repository (not in this package), holds any seller to the seller invariants S1 to S5 and to the attack cases in the design: give it a function that starts your seller in front of its API, facilitator, chain and finalised reader, with the path of its sales ledger, and run its checks, as `test/kit.test.ts` does for this proxy.

Part of Anchor, the open-source payments engine: https://withanchor.dev

- Source: https://github.com/withanchor/anchor

Early software, not audited. Node 22.18 or newer. Apache-2.0.
