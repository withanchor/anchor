---
title: "Contribute"
description: "Where help is wanted, how hard each area is, the proof to bring, and what is not open to change."
---

Anchor, the open-source payments engine, moves money, so a change is held
to a few strict rules. The whole of them is in
[CONTRIBUTING.md](https://github.com/withanchor/anchor/blob/main/CONTRIBUTING.md).
This page is the short form: where help is wanted, and what to bring.

Start with an issue, before any code:
[open one](https://github.com/withanchor/anchor/issues/new/choose) and
pick the form for adding something. It asks for the area, what it is, and
the proof you will bring.

## Where help is wanted

The difficulty is an honest guess at the work, not a ranking of its worth.

| Area | Where it lives | Difficulty | The proof to bring |
|---|---|---|---|
| Networks | `packages/x402/src/networks.ts` | Small to add, as `untested`. Proving one is the hard part | The network tests pass. To be called proven: an evidence file of a real payment through the separate signer, in [`docs/evidence`](https://github.com/withanchor/anchor/tree/main/docs/evidence) |
| Protocols | A new package that implements `ProviderAdapter` from `@withanchor/core` | Hard: recovery has to be answered by the provider or the chain, never by a retry | Tests modelled on [`x402.test.ts`](https://github.com/withanchor/anchor/blob/main/packages/x402/test/x402.test.ts) |
| Facilitators | `FACILITATOR_URLS` in `packages/x402/src/transfer.ts`, and how a seller chooses one in `packages/seller/src/config.ts` | Medium | Tests against the fake facilitator, and the seller kit still passing. To be called proven: an evidence file of a sale the chain confirmed, as `docs/evidence/sales.json` is |
| Wallets and signers | `packages/signer` | Hard, and a design is agreed first: the signer's checks are not open | Tests beside the signer's own, with its attack tests still passing |
| Agent tools | `AGENT_TOOLS` in `packages/cli/src/mcp.ts` | Small | The agent tests pass. To be called verified: an entry in `docs/evidence/agents.json` from a real session |
| Sellers | `packages/seller`, or a seller of your own | Medium to hard | The seller kit, below |
| Docs and translations | `site/src/content/docs`, the README, `docs/` | Small for a correction. No translation exists yet, and the site is not set up for one: open an issue first | `npm test` and, in `site/`, `npm run test:static`. Tests read the docs |

## The kits

A kit is a set of checks that any implementation of one area must pass.
One exists: the seller kit,
[`packages/seller/test/kit.ts`](https://github.com/withanchor/anchor/blob/main/packages/seller/test/kit.ts),
which holds a seller to the seller invariants, S1 to S5. From a clone of
the repository it runs against Anchor's own proxy:

```bash
node --test packages/seller/test/kit.test.ts
```

To run it against a seller of your own, write a `StartSeller` as the top of
`kit.ts` describes.

For every other area the kit is not written yet. Until it is, the proof is
tests modelled on `x402.test.ts`: success, timeout after execution, timeout
before execution, duplicate request, restart.

## Not open without a design agreed first

Five things are not changed by a pull request alone:

- the invariants, [I1 to I7](/docs/invariants/) for a payer and S1 to S5
  for a seller;
- the ledger format;
- the rule format;
- the signer's checks;
- the nonce prefix.

Money already paid, and rules already signed, depend on each staying as it
is. A change to one starts as a design proposal, which has an issue form of
its own, and code follows only once the design is agreed.

## How a change is reviewed

- Changes to `packages/core` and to the signer need the owner's review.
- A network or a protocol is called `proven` only with an evidence file.
- Every change brings its tests: one that fails without the change.
- Anything that touches keys, or decides whether money moves, stays in the
  packages of the repository, under the same licence.
- No test, script or example runs on a network with real funds.

A security problem is not an issue: report it privately, as
[Security and licence](/docs/security/) says.
