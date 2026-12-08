---
title: "What the tests prove"
description: "What the offline tests check against the official x402 SDK, and what they cannot say."
---

[`packages/x402/test/x402.test.ts`](https://github.com/withanchor/anchor/blob/main/packages/x402/test/x402.test.ts) runs the adapter against the official `@x402/express`
seller middleware on localhost. That checks the wire format, the headers and
the EIP-712 signature against the official SDK (version 2.33.0).

The facilitator and the chain in those tests are fakes written for this
project. The tests therefore say **nothing** about how x402.org or Base Sepolia
really behave: whether the public facilitator returns `settlement_pending`,
how long it takes, what it does on a duplicate, or whether the token's
`authorizationState` call works as coded in [`packages/x402/src/chain.ts`](https://github.com/withanchor/anchor/blob/main/packages/x402/src/chain.ts).
