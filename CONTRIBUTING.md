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

## The invariants

They live in `packages/core/src/state.ts`, and each has a test. A change
that weakens one will not be merged.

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

And for any code that pays:

- A timeout or an error after a request was sent means `unknown`. It is
  never treated as a failure and never triggers a retry.
- Recovery asks the provider or the chain what happened. It sends nothing.
- Amounts are integer strings in the asset's smallest unit. No floats.
- The nonce prefix in `nonceFor` (`packages/x402/src/x402.ts`) never
  changes: past payments would become unrecoverable.

## What stays in the open

Anything that touches keys, or decides whether money moves, stays in the
packages in this repository, under the same licence, where anyone can read
and test it. That covers the engine, the ledger, the rules and caps, the
signer and every adapter. A pull request that moves such a decision into a
hosted service, a closed dependency or a remote call will not be merged.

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
