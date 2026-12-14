# @withanchor/seller

The seller: a proxy in front of an API that asks each request to pay before it reaches the API. It answers an unpaid request with HTTP 402 and the price, checks a payment itself before any facilitator sees it, and settles it through PayAI or Coinbase. It holds no key: the money goes to an address the seller gives, and it refuses to start beside a wallet key.

Not published yet. From a clone of the repository, run `npx @withanchor/cli sell init`, then `npx @withanchor/cli sell start`. The design is in `docs/seller.md`.

Every sale is written to a sales ledger, `sales.ledger.jsonl` beside the seller's file (in the per-user `funds` folder where funds are real), before each step it records: received before the facilitator is asked to verify, verified before the API is called, settling before settle. A sale counts as paid only once a read of the chain at its finalised block shows the transfer. A facilitator that says "settled" when the chain shows no transfer leaves the sale `unconfirmed` and stops the proxy taking payments until a person starts it again. `npx @withanchor/cli ledger check <file>` checks a sales ledger.

The seller kit, `test/kit.ts`, holds any seller to the seller invariants S1 to S5 and to the attack cases in the design: give it a function that starts your seller in front of its API, facilitator, chain and finalised reader, with the path of its sales ledger, and run its checks, as `test/kit.test.ts` does for this proxy.

Part of Anchor, the open-source payments engine: https://withanchor.dev

- Source: https://github.com/withanchor/anchor

Early software, not audited. Node 22.18 or newer. Apache-2.0.
