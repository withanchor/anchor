# Contributing

Thank you for looking. Anchor, the open-source payments engine, moves money,
so changes are held to a few strict rules. They are short; please read them
before opening a pull request.

To learn how it works first, read the docs at
[withanchor.dev/docs](https://withanchor.dev/docs/), and in particular
[how it works](https://withanchor.dev/docs/how-it-works/), the
[invariants](https://withanchor.dev/docs/invariants/) and the
[repository layout](https://withanchor.dev/docs/layout/).

## Run it

Node 22.18 or newer. TypeScript runs directly through Node's type stripping;
there is no build step for development.

```
npm install
npm test            # every test, offline: no network, no wallet, no funds
npm run typecheck   # must be clean
npm run demo        # the mock end-to-end flow
```

`npm test` and `npm run typecheck` must both pass before a change is
reviewed. Use erasable TypeScript only (no enums, no parameter properties,
no namespaces) and write imports with the `.ts` extension. Import across
packages by package name (`@withanchor/core`), never by relative path.

Never run a test, a script or an example on a network with real funds. A
test that needs a chain uses the fakes in `packages/x402/test/fakes.ts`.

## Where help is wanted

Start with an issue: the form "I want to add something" asks for the area,
what it is, and the proof you will bring. The difficulty below is an honest
guess at the work, not a ranking of its worth.

| Area | Where it lives | Difficulty | The proof to bring |
|---|---|---|---|
| Networks | `packages/x402/src/networks.ts` | Small to add, as `untested`. Proving one is the hard part | The tests in `packages/x402/test/networks.test.ts` and `support.test.ts` pass. To be called proven: an evidence file, `docs/evidence/<name>.json`, of a real payment through the separate signer |
| Protocols | A new package under `packages/`, implementing `ProviderAdapter` from `@withanchor/core` | Hard: recovery has to be answered by the provider or the chain, never by a retry | Tests modelled on `packages/x402/test/x402.test.ts`: success, timeout after execution, timeout before execution, duplicate request, restart |
| Facilitators | `FACILITATOR_URLS` in `packages/x402/src/transfer.ts`, and how a seller chooses one in `packages/seller/src/config.ts` | Medium | Tests against the fake facilitator in `packages/seller/test/world.ts`, and the seller kit still passing. To be called proven: an evidence file of a sale the chain confirmed, as `docs/evidence/sales.json` is |
| Wallets and signers | `packages/signer` | Hard, and a design is agreed first: the signer's checks are not open | Tests beside those in `packages/signer/test`, with the attack tests still passing |
| Agent tools | `AGENT_TOOLS` in `packages/cli/src/mcp.ts` | Small | `packages/cli/test/agents.test.ts` passes. To be called verified: an entry in `docs/evidence/agents.json` from a real session |
| Sellers | `packages/seller`, or a seller of your own | Medium to hard | The seller kit, below |
| Docs and translations | `site/src/content/docs`, `README.md`, `docs/` | Small for a correction. No translation exists yet, and the site is not set up for one: open an issue first | `npm test` and, in `site/`, `npm run test:static`: tests read the docs, and a claim in them has to be true of the code |

**The kits.** A kit is a set of checks that any implementation of one area
must pass. One exists: the seller kit, `packages/seller/test/kit.ts`, the
checks any seller must pass, from the seller invariants below. Run it
against Anchor's own proxy with:

```
node --test packages/seller/test/kit.test.ts
```

To run it against a seller of your own, write a `StartSeller` as the top of
`kit.ts` describes, and run each check in `SELLER_KIT` against it, as
`kit.test.ts` does. For every other area the kit is not written yet. Until
it is, the proof is tests modelled on `packages/x402/test/x402.test.ts`:
success, timeout after execution, timeout before execution, duplicate
request, restart.

## The invariants

The payer's live in `packages/core/src/state.ts`, and each has a test. A
change that weakens one will not be merged.

- **I1** A payment moves only along a transition listed in `TRANSITIONS`.
- **I2** `completed`, `failed` and `rejected` are final.
- **I3** A payment enters `submitting` at most once. The engine never
  re-sends.
- **I4** The `submitting` event is on disk before the provider is called.
- **I5** `unknown` is resolved only by a `verified` event from the provider
  or the chain.
- **I6** One idempotency key maps to one payment.
- **I7** One intent has at most one payment in `submitting`, `submitted` or
  `unknown`. A new attempt is made only after the last one is `failed`.

The seller's stand beside them, in `packages/core/src/sale.ts`, and the
seller kit holds a seller to each. They are held to the same rule.

- **S1** Nothing is delivered for a sale that has not settled by its route's
  delivery rule. A facilitator's `/verify` is never enough. Under the
  default, `included`, the proxy's own read of the transaction must show
  the exact transfer to the seller before the first byte is sent.
- **S2** One authorisation is one sale, and one sale buys one delivery. The
  sale is named by the network, token, payer and nonce, so the same
  authorisation is never a second sale. Any later sending is a recorded
  `redelivered` fact of the same content.
- **S3** A sale is on disk before the facilitator is asked to verify it, its
  `verified` line before the API is called, and its `settling` line before
  the facilitator is asked to settle. A sale is settled at most once, by
  one facilitator, and never handed to another.
- **S4** A facilitator's "settled" is a claim. A sale is `confirmed`, and
  counted in earnings, only from a read at a finalised block showing, in
  one successful transaction not counted for another sale, the use of its
  authorisation and a transfer of exactly its amount, of the configured
  token, from the payer to the configured address. A sale whose settle
  outcome is unknown is resolved only by such a read.
- **S5** The sales ledger is append-only and moves a sale only along a
  listed transition. A line that cannot be read stops the proxy from
  opening it. It has one writer, and it belongs to one network and one
  receiving address for ever.

And for any code that pays:

- A timeout or an error after a request was sent means `unknown`. It is
  never treated as a failure and never triggers a retry.
- Recovery asks the provider or the chain what happened. It sends nothing.
- Amounts are integer strings in the asset's smallest unit. No floats.
- The nonce prefix in `nonceFor` (`packages/x402/src/x402.ts`) never
  changes: past payments would become unrecoverable.

## What is not open without a design agreed first

Five things are not changed by a pull request alone: the invariants, the
ledger format, the rule format, the signer's checks and the nonce prefix.
Money already paid, and rules already signed, depend on each of them
staying as it is. A change to one starts as a design proposal, with the
issue form of that name, and code follows only once the design is agreed.

## What stays in the open

Anything that touches keys, or decides whether money moves, stays in the
packages in this repository, under the same licence, where anyone can read
and test it. That covers the engine, the ledger, the rules and caps, the
signer and every adapter. A pull request that moves such a decision into a
hosted service, a closed dependency or a remote call will not be merged.

## How a change is reviewed

- Changes to `packages/core` and to the signer need the owner's review.
- A network or a protocol is called "proven" only with an evidence file. A
  test fails if a network is marked proven without one.
- Every change brings its tests.

## A change that is easy to review

- **A test first.** Write a test that fails without the change. Where that is
  not possible, break the code on purpose, show the test catches it, and say
  so in the pull request.
- **One thing per pull request**, with a message that says what changed in
  behaviour, why, and how it was checked.
- **A new provider or protocol** is a new package under `packages/` that
  implements `ProviderAdapter` from `@withanchor/core`, with tests modelled
  on `packages/x402/test/x402.test.ts`: success, timeout after execution,
  timeout before execution, duplicate request, restart. Nothing provider-
  specific goes into `packages/core`.
- **No secrets**: never put a key, a passphrase, an env file or a ledger from
  a real wallet in a test, a fixture, an issue or a pull request.

## Security problems

Do not open an issue. See `SECURITY.md`.

## Licence

By contributing you agree that your contribution is licensed under the
Apache License 2.0, the licence of this project (`LICENSE`).
