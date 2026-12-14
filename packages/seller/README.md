# @withanchor/seller

The seller: a proxy in front of an API that asks each request to pay before it reaches the API. It answers an unpaid request with HTTP 402 and the price, checks a payment itself before any facilitator sees it, and settles it through PayAI or Coinbase. It holds no key: the money goes to an address the seller gives, and it refuses to start beside a wallet key.

Not published yet. From a clone of the repository, run `npx @withanchor/cli sell init`, then `npx @withanchor/cli sell start`. The design is in `docs/seller.md`.

The seller kit, `test/kit.ts`, holds any seller to the seller invariants S1 and S2 and to the attack cases in the design: give it a function that starts your seller in front of its API, facilitator and chain, and run its checks, as `test/kit.test.ts` does for this proxy.

Part of Anchor, the open-source payments engine: https://withanchor.dev

- Source: https://github.com/withanchor/anchor

Early software, not audited. Node 22.18 or newer. Apache-2.0.
