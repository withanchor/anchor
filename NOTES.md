# Lab notebook

One dated entry per task: what we tried, what happened, what surprised us,
what we changed and why. Commands and transaction links go here.
**Never a private key, a seed phrase or the contents of `.env`.**

This is the public notebook. Wallet addresses, transaction hashes, block
numbers and clock times of the live runs are left out, because any one of
them leads on a block explorer to the wallets involved. Times are given
relative to the moment the intent to pay was recorded. The full record is
kept locally, outside the repository.

---

## 2026-12-05 — First look: install, tests, mock demo

**Tried**

```
npm install
npm test
npm run typecheck
npm run demo
```

Node v24.11.1 on Windows 11 (Git Bash).

**Happened**

- `npm install`: 109 packages, 0 vulnerabilities.
- `npm test`: 33 tests, 33 pass, about 3.7 s, all offline.
- `npm run typecheck`: clean.
- `npm run demo`: the mock story runs end to end. The provider executes the
  1.50 USDC payment but never answers; the engine records `unknown` after the
  200 ms timeout; a second `pay()` with the same idempotency key is a replay
  (still one provider call); after a simulated restart the ledger reloads as
  `unknown`; `recover()` asks the mock, which says completed, and the payment
  becomes `completed` with source `verified`; zero duplicate payments. A
  payment to `0xAttacker` is `rejected` by the policy.

Ledger for the report payment, as printed:

```
#1  -          -> created    reported
#2  created    -> authorized reported
#3  authorized -> submitting reported
#4  submitting -> unknown    reported no answer after 200 ms
#5  unknown    -> completed  verified mock_<ref>
```

**Surprised us**

- The only `verified` line in the whole flow is the last one. Everything the
  engine did itself is `reported`; that is the point of keeping them apart.
- The mock provider is generous: idempotent submit and authoritative status.
  The README is explicit that real providers may be neither.

**Changed**

Nothing in the code. Created this notebook.

---

## 2026-12-05 — Test wallet for the live run

**Tried**

```
node examples/live/new-wallet.ts
```

New script `examples/live/new-wallet.ts`: generates a key with viem's
`generatePrivateKey`, writes it into `.env` (created from `.env.example`) as
`EVM_PRIVATE_KEY`, prints only the address. It refuses to overwrite an
existing real key, so a funded test wallet cannot be lost by re-running it.

**Happened**

- The script printed the new buyer (test wallet) address. Address withheld here.
- `.env` checked by pattern only (one 32-byte hex key present); the key was
  never displayed. `.env` is listed in `.gitignore`.
- `PAY_TO` still the placeholder; waiting on the address.

**Next**

Fund the buyer with test USDC on Base Sepolia (no ETH needed; the
facilitator pays gas), set `PAY_TO`, then `npm run seller` / `npm run pay`.

---

## 2026-12-05 — First live run on Base Sepolia (x402.org facilitator)

Buyer: the test wallet made above. Recipient (`PAY_TO`): an address we control.
Both withheld. Test USDC: `0x036CbD53842c5426634e7929541eC2318f3dCF7e`, RPC `https://sepolia.base.org`.

**Tried**

```
npm run seller          # one process, left running
npm run pay             # run 1: buyer wallet empty
npm run pay             # run 2: after 20 test USDC from faucet.circle.com
npm run pay -- --recover   # afterwards; nothing open, sends nothing
```

Before paying, read the token directly: `name()` = `USDC`, `version()` = `2`,
`decimals()` = 6, chain id 84532. That is the EIP-712 domain the seller SDK
sends, so the README's worry about a version mismatch did not materialise.

**Happened**

Run 1, empty wallet, times from intent:

```
+0.0 s        authorized -> submitting  reported
+10.0 s       submitting -> unknown     reported  seller answered HTTP 402 without a settlement transaction
+5 min 35 s   unknown    -> failed      verified  authorisation expired without being used
```

The seller refused the signed payment with a 402 and no transaction. The
engine held it as `unknown` and declared `failed` 5 min 35 s after intent,
on chain time, once the authorisation could no longer execute. No transfer.
The faucet's 20 USDC landed about two and a half minutes in, while that
authorisation was still valid; nobody re-sent it, so it simply expired. Correct, and slow by design.

Run 2, funded:

```
+0.0 s   authorized -> submitting  reported
+3.5 s   submitting -> submitted   reported  <transaction hash>
+5.4 s   submitted  -> completed   verified  eip3009:<nonce>
```

- Transaction (hash withheld): status success, sent by the facilitator
  `0xd407e409e34e0b9afb99ecceb609bdbcd5e7f1bf`, selector `0xe3ee160e`
  (`transferWithAuthorization`). Its block was stamped about 2 s after intent.
  The buyer paid no gas and holds no ETH.
- 3.5 s from intent to `submitted`, 5.4 s to `completed`.
- Checked on chain afterwards: exactly one USDC `Transfer` out of the buyer
  (10000 units to PAY_TO). Buyer 19 990 000 units, PAY_TO 10 000 units.

Nothing in the engine or the adapter needed fixing. Tests 33/33 and typecheck
still clean after the small changes below.

**Real facilitator and chain versus the test fakes**

| | Test fakes | Real (one sample each) |
|---|---|---|
| Buyer has no funds | Not modelled. `FakeFacilitator.verify` checks only the signature, recipient and amount | Seller answered 402 with no settlement transaction; no broadcast. Adapter: `unknown`, then `failed` at expiry |
| Successful settle | Returns instantly | 3.5 s. The transaction was already in a block (stamped +2 s) when the seller answered (+3.5 s), so the facilitator appears to wait for inclusion |
| `settlement_pending` | One test mode returns it | Not seen |
| `authorizationState` | Fake set of used nonces | Works on real test USDC exactly as `chain.ts` codes it; first `recover()` poll already saw the nonce used |
| Rejection speed | Instant | About 10 s for the empty-wallet 402 (includes the unpaid probe) |

Still unknown, not tested live: restart mid-payment, seller killed
mid-settlement, wrong recipient, a duplicate send, what the facilitator does
when it really is slow, and reorgs (we read `latest`).

**Surprised us**

- It worked first time; the wire format, signature and chain reads written
  against fakes were all right.
- We do not know *why* the seller refused run 1. The adapter throws away the
  seller's stated reason and records only "HTTP 402 without a settlement
  transaction". Presumably insufficient balance; not confirmed.
- The summary line for a completed payment showed `eip3009:<nonce>` and not
  the transaction hash, because the verified completion's reference replaces
  the reported one. The hash was only in ledger event #9.
- The public RPC limits `eth_getLogs` to a 200-block range (hit by an ad-hoc
  check, not by the adapter).
- On Windows, stopping `npm run seller` left the `node` child listening on
  port 4021; it had to be killed by PID.

**Changed, and why**

- `examples/live/pay.ts`: the per-event listing now prints `providerRef`, so
  the transaction hash is visible. Display only.
- README and the header comments of `pay.ts`, `seller.ts` and
  `packages/x402/src/chain.ts`: replaced "not yet run" with what has actually
  been run, pointing here.
- No invariant, transition, capability or nonce derivation was touched.

---

## 2026-12-05 — Restart experiment, live on Base Sepolia

Question: if the buyer process dies in the middle of a payment, does recovery
reach the right final state with no second transfer?

**Tried**

```
node --env-file=.env examples/live/seller.ts        # seller, left running
# buyer started by a throwaway driver that watches live.ledger.jsonl for the
# `submitting` line, waits N ms, then kills the buyer with SIGKILL
node --env-file=.env examples/live/pay.ts            # attempt A: killed 1500 ms after `submitting`
node --env-file=.env examples/live/pay.ts --recover
node --env-file=.env examples/live/pay.ts            # attempt B: killed 250 ms after `submitting`
node --env-file=.env examples/live/pay.ts --recover
```

The driver was a scratch script outside the repo; it is not kept. Killing by
script, not Ctrl-C, was the only way to hit a window this short.

**Happened**

Attempt A: the kill came too late. The facilitator
settled in 1.2 s this time (3.5 s in the first live run), so the buyer had
already written `submitted` when it died.

```
+0.0 s    authorized -> submitting  reported
+1.2 s    submitting -> submitted   reported  <transaction hash>
+1.5 s    (buyer killed)
+14.2 s   submitted  -> completed   verified  eip3009:<nonce>   (by --recover, started 10 s after the kill)
```

Attempt B: killed 273 ms after `submitting` was on
disk, before any answer. The ledger held a bare `submitting` line.

```
+0.000 s   authorized -> submitting  reported
+0.273 s   (buyer killed)
+12.0 s    submitting -> unknown     reported  interrupted before the provider answered   (by --recover)
+12.7 s    unknown    -> completed   verified  eip3009:<nonce>
```

The signed request had already left the buyer. The seller and facilitator
settled it without the buyer: the transfer is in a block stamped within a
second of the kill. Recovery read the nonce from the chain and
closed the payment. It sent nothing.

On chain afterwards, all USDC transfers out of the buyer, ever (hashes withheld):

| Payment | Units |
|---|---|
| First live run | 10000 |
| Restart, attempt A | 10000 |
| Restart, attempt B | 10000 |

Three completed payments in the ledger, three transfers, no duplicates.
Buyer 19 970 000 units, PAY_TO 30 000 units. I3, I4 and I5 held on a real
network: `submitting` was on disk before anything was sent, nothing was
re-sent, and `unknown` was left only on the chain's word.

**Surprised us**

- The dangerous window is tiny. From `submitting` on disk to the signed
  request being out of the buyer's hands took under 273 ms. A human pressing
  Ctrl-C will almost never land in it; the README's instruction is hard to
  follow by hand.
- The seller settles even if the buyer disconnects. A payment the buyer never
  saw answered still moved money. Treating that state as `unknown`, never as
  failure, is exactly what kept the books right.
- Paid but not delivered. In attempt B the buyer paid 0.01 and never received
  the report: the response went to a dead process, and recovery (correctly)
  sends nothing, so it does not fetch the content either. The engine has no
  answer yet for "money moved, goods not received".
- No transaction hash for attempt B in the ledger. The buyer died before the
  seller's answer, so the ledger has only `eip3009:<nonce>`. The hash above
  was found by scanning the chain for transfers out of the buyer, and is
  withheld here like the others.
- Base Sepolia block numbers advanced about 5 per second (5333 blocks in
  1067 s between the first and second transfers) while block timestamps are
  whole seconds. Settlement time varied from 1.2 s to 3.5 s across runs.

**Changed, and why**

Nothing in the code. Notes only.

**Watch out next time**

`live.ledger.jsonl` now holds 0.03 USDC of completed payments against the
live script's 0.05 `maxTotal`. Two more payments fit; the third will be
`rejected` by the policy unless the ledger file is set aside.

---

## 2026-12-05 — Seller dies mid-settlement, live on Base Sepolia

Question: if the seller process dies after handing the payment to the
facilitator, does the payment settle anyway, and does the buyer's engine end
in the right state without sending again?

**Tried**

A throwaway driver (scratch, not in the repo) that:

1. starts `examples/live/seller.ts` with a preloaded hook that logs when each
   outgoing HTTP call starts and ends (method, URL, status, duration; no
   headers or bodies);
2. starts `examples/live/pay.ts`;
3. kills the seller with SIGKILL 150 ms after its `POST /settle` call to the
   facilitator has started.

The hook made the kill deterministic; guessing by time would not have, since
settlement has taken anywhere from 0.7 s to 3.5 s today.

**Happened**

Times from intent:

```
+0.000 s  authorized -> submitting   reported
+0.137 s  seller: POST x402.org/facilitator/verify   (200 in 353 ms)
+0.495 s  seller: POST x402.org/facilitator/settle   started
+0.651 s  SELLER KILLED
+0.658 s  submitting -> unknown      reported  fetch failed
+1.191 s  unknown    -> completed    verified  eip3009:<nonce>
```

- The facilitator settled the payment although its caller was dead. The
  transfer is on chain (hash withheld), in a block stamped about a second
  after intent.
- The buyer's connection dropped (`fetch failed`). The engine recorded
  `unknown`, not `failed`, sent nothing more, and the first chain poll 0.5 s
  later found the nonce used.
- On chain, all USDC transfers out of the buyer so far: four, one per
  completed payment in the ledger. Buyer 19 960 000 units, PAY_TO 40 000 units.
- Facilitator timings seen from the seller: `GET /supported` 932 ms at
  start-up, `POST /verify` 353 ms, and the settle call began 5 ms after
  verify returned.

**Real versus the test fakes**

The test "facilitator times out AFTER broadcasting" models this with a fake
that executes on the fake chain and then never answers. The real thing agrees
with it: once the facilitator has the settle request, the money moves whether
or not anyone is still listening. A dropped connection is as ambiguous as a
timeout, and here it meant "paid".

**Surprised us**

- A dropped connection is the *paid* case here. Had the adapter treated
  `fetch failed` as failure, or retried against another seller, this would
  have been a wrongly-failed payment or a double payment.
- From settle call to a readable, used nonce took about 0.7 s.
- Paid, not delivered, again: the buyer paid 0.01 and got no report, and the
  seller process never learned it was paid. Neither side's software knows
  the whole story; only the chain does.
- No transaction hash in the ledger for this payment either (only the nonce
  reference). The hash came from scanning the chain.

**Changed, and why**

Nothing in the code. Notes and README status only.

**Watch out next time**

`live.ledger.jsonl` now holds 0.04 USDC of completed payments against the
live script's 0.05 `maxTotal`. One more payment fits.

---

## 2026-12-05 — Local git repository

**Tried**

```
git init -b main
git add -A
git commit
```

**Happened**

- First commit on `main`, 26 files. Local only: no remote, nothing pushed.
- Before committing, checked that `.env`, `*.ledger.jsonl` and `node_modules`
  are ignored and that no staged file contains the wallet key (searched for
  the key's value without displaying it: zero matches).

**Surprised us**

Nothing. Because the repository starts here, the first commit holds the
original prototype and this session's changes together; the earlier entries
in this notebook are the record of what changed.

**Changed, and why**

No code.

---

## 2026-12-05 — Getting the repository ready to be public

The repository is going to be published, so anything private has to be out
of every commit, not just the latest one.

**Tried**

Searched the tracked files and the commit metadata for keys, wallet
addresses, transaction hashes, local paths, usernames and email addresses.

**Happened**

- No private key anywhere in the repository. `.env`, `*.ledger.jsonl` and
  `node_modules` were already ignored.
- This notebook was the only file with a problem. It named the buyer test
  wallet and the recipient address, and linked every transaction. The
  recipient is a personal wallet. Any one of those details leads to it on a
  block explorer: a transaction link shows both ends of the transfer.
- No local paths, usernames or email addresses in any tracked file. The
  lockfile resolves everything from the public npm registry.

**Surprised us**

- Redacting the recipient alone would have been cosmetic. The buyer address,
  each transaction hash, each block number and even a clock time to the
  second (with the facilitator's address and the amount) is enough to find
  the transfer, and the transfer names the recipient.
- "Include transaction links" and "keep the wallet private" cannot both hold
  for payments already sent to a personal address. Links that are safe to
  publish need a throwaway recipient and a buyer that has never paid a
  personal address.

**Changed, and why**

- This notebook: addresses, transaction hashes, nonces, block numbers and
  payment ids removed; clock times replaced by times relative to intent,
  which keeps every duration we measured.
- The full, unredacted notebook is kept locally as `NOTES.private.md`, now in
  `.gitignore`.
- The two earlier local commits contained the unredacted notebook, so the
  history was rebuilt as a single clean commit and the old objects pruned.
  Nothing had been pushed.

**Next**

For live runs whose links can be published: a fresh buyer wallet and a
throwaway recipient, funded from the faucet, never from the current buyer.


---

## 2026-12-05 — Commit email hidden

**Tried**

```
gh api user                      # GitHub login and numeric id, for the no-reply address
git config --local user.email <id>+<login>@users.noreply.github.com
git commit --amend --reset-author --no-edit
git reflog expire --expire=now --all
git gc --prune=now
```

**Happened**

- The one commit carried a personal email address in its author and
  committer fields, taken from the global git settings. It would have been
  public with the repository.
- The address is now the GitHub no-reply one, set for this repository only.
  The global git settings are unchanged.
- Checked afterwards: no commit object in the repository contains the old address.

**Surprised us**

A clean working tree is not a clean repository. Commit metadata is published
too, and no file search finds it.

**Changed, and why**

No code. Repository-local git identity, and the commit rewritten once more.
