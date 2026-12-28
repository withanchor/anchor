---
title: "Where it stands"
description: "Version 0.1.0: what has been run, on which networks, and with how much."
---

**Status: version 0.1.0.** The six packages are on npm and the code is
public. It is early software and has not been audited. Selling an API is in
beta, as 0.2.0-beta.1 (`npx @withanchor/cli@beta`, see
[Sell an API](/docs/sell/)): run on Base Sepolia, and with real funds in
[a worked example](/docs/example-social/). It has been on npm since
18 December 2026, under the `beta` tag.
The tests run offline: the x402 adapter is tested against the official x402
seller SDK with a fake facilitator and a fake chain. Every live experiment
under [Live runs](/docs/live-runs/) has been run by hand through x402.org on Base Sepolia
with test USDC, once or twice each, including a buyer and a seller killed
mid-settlement. A chaos run then made 30 payments and killed the buyer or
the seller at a random moment in each: 22 completed, 8 failed, and the chain
showed exactly 22 transfers, with no duplicate and none lost. An agent
connected to the payment server has paid for a URL and received it, been
refused one priced over its rule, and had the server killed under it
mid-payment and the payment resolved from the chain on restart: one
transfer, none, one. It has also paid a seller we do not control, found
through Bazaar discovery and settled by a facilitator we had not used
before. With real funds, under the fixed limits those versions had, 0.10 USDC a
payment and 2.00 in all: one payment of 0.005 USDC on Base mainnet before the separate signer
existed, and one through the payment server and the signer on 7 December
2026 ([its record](https://github.com/withanchor/anchor/blob/main/docs/evidence/base-mainnet.json)). [`NOTES.md`](https://github.com/withanchor/anchor/blob/main/NOTES.md) is the notebook of all of it.

A second protocol, MPP, is in the beta since 0.2.0-beta.1 and is for a test
network only: [the MPP adapter](/docs/mpp/) has paid five times on Tempo's
test network, on 25 December 2026, and nothing over MPP can be paid with
real funds.
