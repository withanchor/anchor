---
title: "Where it stands"
description: "What has been run, on which networks, and with how much."
---

**Anchor, the open-source payments engine, is early software and has not been
audited.** The packages are on npm and the code is public:
[Names and publishing](/docs/naming/) has the versions.

**What has not been run.** Some of the newest commands have been tested only
on one machine, with stand-ins for the chain and the seller. Nobody has paid
real money with a wallet that `setup --real-funds` made, or sold for real
money with `sell setup --real-funds`. [Real funds](/docs/mainnet/) and
[Selling for real money](/docs/sell-real-funds/) say so too.

**[Selling an API](/docs/sell/)** is new in 0.2.0. Anchor's seller has sold on
Base Sepolia, and for real USDC in [a worked example](/docs/example-social/).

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
transfer, none, one. It has also paid a seller I do not control, found
through Bazaar discovery and settled by a facilitator I had not used
before.

With real funds, under the fixed limits those versions had, 0.10 USDC a
payment and 2.00 in all: one payment of 0.005 USDC on Base mainnet before the separate signer
existed, and, through the signer, four purchases (7, 16 and 24 December
2026) and one transfer with `send` (12 December), each 0.01 USDC or less
([the first one's record](https://github.com/withanchor/anchor/blob/main/docs/evidence/base-mainnet.json); [What has been run](/docs/what-has-run/) links the others). [`NOTES.md`](https://github.com/withanchor/anchor/blob/main/NOTES.md) is the notebook of all of it.

A second protocol, MPP, is new in 0.2.0 and is for a test network only: [the MPP adapter](/docs/mpp/) has paid five times on Tempo's
test network, on 25 December 2026, and nothing over MPP can be paid with
real funds.
