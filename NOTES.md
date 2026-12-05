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


---

## 2026-12-05 — Five changes that came out of the first live runs

Each is one commit. Tests went from 33 to 55, all offline; typecheck clean.

**Tried, and what changed**

1. **Verified transaction hash** (`55f51a1`). After recovery marks a payment
   `completed`, the engine asks the adapter for the provider's own reference
   and stores it as a `verified` fact. For x402 that is the transaction in
   which the token contract logged `AuthorizationUsed` for the payment's
   nonce, read from the chain. The seller's word is not used. A failed lookup
   never holds up completion; it is tried again after a restart.
2. **Seller's refusal reason** (`3d00c3b`). When the seller answers without a
   settlement transaction, its stated reason goes into the note of the
   `unknown` event, as `reported`. It never decides the outcome. Seller text
   is cut to one short printable line before it reaches the ledger.
3. **Validity configurable, default 60 s** (`3a57926`). It was 300. An unpaid
   payment is now confirmed `failed` about 90 s after intent.
4. **Test-only crash switch** (`586159d`). `EngineOptions.testCrashAfterIntent`
   is called once the intent is on disk and before the provider is called.
   `npm run pay -- --crash-after-intent` exits there with code 86.
5. **Delivery tracked apart from payment** (`0f527c7`). A `delivery` fact,
   reported by the SDK when the goods arrive. `paidNotDelivered(payment)`
   names the case found live. No redelivery.

**Surprised us**

- A final payment could not learn anything new. `completed` is terminal (I2),
  so a transaction hash found afterwards had nowhere to go. The ledger now
  has *facts*: lines with a `kind` that name the payment's current state on
  both sides and never pass through the state machine. A fact cannot move a
  payment, a reference must be `verified`, and a delivery must be `reported`,
  so a delivery can never be read as proof of payment.
- Change 3 had a trap. Recovery declares `failed` once "validity + margin" of
  chain time has passed. If that setting were lowered while a payment signed
  for 300 s was open, recovery would call it failed while it could still
  settle. So the validity in force is written into the `submitting` line,
  before anything is signed, and recovery judges the payment by the recorded
  value. An entry with no record, from before this change, gets the old 300 s.
  This needed a small addition to the adapter interface (`recoveryContext`).
- The transaction-hash search is constrained by the public RPC: `eth_getLogs`
  spans at most 200 blocks, and Base Sepolia makes about five blocks a
  second, so one call covers 40 seconds. The search finds its starting block
  by timestamp and walks forward in 200-block steps.
- A delivery handler that threw used to turn a settled payment into
  `unknown` and lose the transaction hash from the same response. It now
  means "not delivered" and nothing else.
- Two tests compared chain time against the wall clock and could fail when a
  test straddled a second. They now pin the exact second from the ledger.

**Not changed**

No transition was added or removed, and I1 to I6 hold as before. The nonce
derivation is untouched.

**Found, not fixed**

The ledger does not record which wallet signed a payment. Recovery asks the
chain about the wallet the adapter holds *now*. Started with a different key
while a payment is open, it would look at the wrong wallet and, after the
expiry, could call a settled payment `failed`. The same remedy as change 3
would work: record the payer with the intent and refuse to judge a payment
signed by another wallet.

---

## 2026-12-05 — Live reruns on Base Sepolia, part 1: the three that need no funds

Fresh wallets, so everything here can be published:

- Buyer (test wallet): `0x9F94B7aED9c5AB560751083b1dD974a037d57d09`
- Recipient (throwaway, key discarded): `0x5085249D9cf732f9B54cCd7991A5799Ef86F509e`
- New ledger file: `public.ledger.jsonl`

The buyer was still empty, so these ran first. Times are UTC.

**Tried**

```
node examples/live/new-wallet.ts                     # after setting the old .env aside
node --env-file=.env examples/live/seller.ts         # left running
PAY_TO=0x000000000000000000000000000000000000dEaD node --env-file=.env examples/live/pay.ts
node --env-file=.env examples/live/pay.ts            # empty wallet
node --env-file=.env examples/live/pay.ts --crash-after-intent
node --env-file=.env examples/live/pay.ts --recover
```

**Happened**

Wrong recipient (the buyer's policy authorises a different address from the
one the seller asks for). Failed before anything was signed, 0.24 s after intent:

```
08:06:57.192  authorized -> submitting  reported
08:06:57.430  submitting -> failed      reported  seller asks to pay 0x5085…509e, but 0x0000…dEaD was authorised
```

Empty wallet. The seller's reason is now on record, and the payment was
confirmed failed 91 s after intent (5 min 35 s in the first run):

```
08:07:07.862  authorized -> submitting  reported
08:07:13.135  submitting -> unknown     reported  seller answered HTTP 402 without a settlement transaction; seller's reason: invalid_exact_evm_insufficient_balance
08:08:39.047  unknown    -> failed      verified  authorisation expired without being used
```

Crash switch. The process exited with code 86 and the ledger's last line was
the intent, carrying `"providerContext":{"maxValiditySeconds":60}`. Nothing
had been signed or sent. Recovery could not know that, so it waited:

```
08:08:47.823  authorized -> submitting  reported
              (process exits, code 86)
08:08:49.563  submitting -> unknown     reported  interrupted before the provider answered   (by --recover)
08:10:20.522  unknown    -> failed      verified  authorisation expired without being used
```

No USDC moved in any of the three. All three show `delivered: no`.

**Surprised us**

- The real facilitator's reason for an empty wallet is
  `invalid_exact_evm_insufficient_balance`. The first run could only guess.
- That refusal took 5.3 s to come back, slower than a successful settlement.
- A crash with nothing sent costs the same 90 s wait as a refused payment.
  From the ledger alone the two are indistinguishable until the expiry, which
  is the point of recording intent first.

**Next**

The funded experiments: a normal payment, a buyer killed after the request
has left, and a seller killed mid-settlement. They wait for test USDC in the
new buyer wallet.


---

## 2026-12-05 — Live reruns on Base Sepolia, part 2: the funded ones

Same fresh wallets and ledger as part 1 (`public.ledger.jsonl`). The buyer
was given 20 test USDC from the faucet. Times are UTC. Every payment is
0.01 test USDC.

**Tried**

A small driver script (kept outside the repository) started the seller and
the buyer and killed one of them at a chosen moment. The seller ran with a
preloaded hook that logged when each of its calls to the facilitator started
and ended, and the facilitator's answer. No request bodies or headers.

```
node --env-file=.env examples/live/seller.ts
node --env-file=.env examples/live/pay.ts             # normal
node --env-file=.env examples/live/pay.ts             # buyer killed once its ledger says `submitted`
node --env-file=.env examples/live/pay.ts             # buyer killed 150 ms into the seller's settle call (twice)
node --env-file=.env examples/live/pay.ts --recover   # after each kill, with the seller stopped
node --env-file=.env examples/live/pay.ts             # seller killed 150 ms into its settle call
```

**Happened**

1. Normal payment, `0617c0be`. Completed and delivered.
   [0xb04fc333…](https://sepolia.basescan.org/tx/0xb04fc333bf942de86c0ee1a5dc77d3c50d721d7cf9b3bbab79cd17c8195a7d73)

   ```
   08:17:35.319  authorized -> submitting  reported
                 (seller: verify 341 ms, settle 613 ms)
   08:17:36.427  (delivery)                reported
   08:17:36.431  submitting -> submitted   reported  0xb04fc333…
   08:17:36.915  submitted  -> completed   verified  eip3009:0x89afd6bd…
   08:17:40.332  (reference)               verified  0xb04fc333…
   ```

   1.1 s from intent to `submitted`, 1.6 s to `completed`. The hash the
   engine then found on chain by itself is the one the seller had reported.

2. Buyer killed after `submitted`, `1a596902`. Killed at 08:17:52.797, 20 ms
   after the `submitted` line. Recovery ran with the seller stopped.
   [0x867ee3fe…](https://sepolia.basescan.org/tx/0x867ee3fe9b8a247c4716f2206347fad80e1d958ac105c2237be29903ba275eea)

   ```
   08:17:51.699  authorized -> submitting  reported
   08:17:52.774  (delivery)                reported
   08:17:52.777  submitting -> submitted   reported  0x867ee3fe…
                 (buyer killed)
   08:18:07.780  submitted  -> completed   verified  eip3009:0xc4b7d880…   (by --recover)
   08:18:12.800  (reference)               verified  0x867ee3fe…
   ```

3. Buyer killed mid-settlement, first try, `590a8cc5`. Killed 150 ms after
   the seller's settle call started, with the ledger at `submitting`. The
   facilitator answered that call with HTTP 200 after 429 ms, and **no
   transfer happened**.

   ```
   08:18:17.728  authorized -> submitting  reported
                 (buyer killed at 08:18:18.331)
   08:18:24.890  submitting -> unknown     reported  interrupted before the provider answered   (by --recover)
   08:19:52.678  unknown    -> failed      verified  authorisation expired without being used
   ```

   Checked by hand before believing it: the nonce is unused on chain, no
   transaction carried it in the blocks around that time, and the buyer's
   balance did not change. `failed` is right.

4. The same again, `52e2dd92`, this time logging the facilitator's answers.
   Killed at 08:22:01.907, again 150 ms into the settle call. This time it
   settled: `{"success":true,"transaction":"0x367b0fde…"}` after 695 ms.
   [0x367b0fde…](https://sepolia.basescan.org/tx/0x367b0fded2d9be7c5ad3811c796a28782fe09a4efcbf87ce41821315db6d528b)

   ```
   08:22:01.302  authorized -> submitting  reported
                 (buyer killed at 08:22:01.907; transfer in the block of 08:22:02)
   08:22:15.769  submitting -> unknown     reported  interrupted before the provider answered   (by --recover)
   08:22:16.740  unknown    -> completed   verified  eip3009:0xb129e9f0…
   08:22:21.099  (reference)               verified  0x367b0fde…
   ```

   `delivered: no`. Paid, not delivered.

5. Seller killed mid-settlement, `e49e02cb`. Killed at 08:24:14.707, 150 ms
   into its settle call. The buyer was left alone and resolved it without a
   restart.
   [0x716daa1d…](https://sepolia.basescan.org/tx/0x716daa1d73479c099fcad4d1896ba9b92026fd47c57441e661a1cd41f7dc5530)

   ```
   08:24:13.847  authorized -> submitting  reported
   08:24:14.713  submitting -> unknown     reported  fetch failed
   08:24:16.335  unknown    -> completed   verified  eip3009:0xde20f029…
   08:24:21.065  (reference)               verified  0x716daa1d…
   ```

   `delivered: no`. Paid, not delivered.

**Checked on chain**

Read from the token contract, not from the ledger: each of the four
transactions succeeded, was sent by the facilitator
(`0xd407e409e34e0b9afb99ecceb609bdbcd5e7f1bf`), carries one transfer of
10000 units from the buyer to the recipient, and logs `AuthorizationUsed`
with that payment's nonce.

| | |
|---|---|
| Completed payments in the ledger | 4 |
| Transfers out of the buyer, from before the first payment to the chain head | 4, all four in the ledger |
| Buyer balance | 19,960,000 units (20 USDC less 0.04) |
| Recipient balance | 40,000 units |

Across both parts: eight payments, four completed, four failed, four
transfers. No payment was sent twice and none was lost.

**Surprised us**

- The same kill at the same moment gave two different outcomes. Runs 3 and 4
  are identical from the buyer's side: a process that died with `submitting`
  on disk. One had moved money and one had not. Nothing the buyer could have
  seen tells them apart. Only the chain does.
- An HTTP 200 from the facilitator's `/settle` is not a settlement. In run 3
  it answered 200 and nothing was broadcast. We did not capture the body
  that time, so the reason is not known. Our guess, and only a guess, is a
  200 carrying `"success": false`.
- Killing the caller does not cancel a settlement. In runs 4 and 5 the
  transfer was in a block within a second or two of the kill.
- "Paid, not delivered" turned up twice in five funded runs. It is the
  normal result of anything dying mid-settlement, not a corner case.
- In run 2 the delivery line was written 3 ms before `submitted`, so a
  payment can be delivered before the ledger says it was submitted. That is
  the order things really happen in: the goods arrive in the same response
  as the receipt.

**Real against the test fakes**

- The fake chain answers the transaction-hash lookup at once. The public RPC
  took 3.4 to 5.0 s each time, because the search first finds a block by its
  timestamp and then reads logs 200 blocks at a time.
- The fake facilitator either settles or refuses with a reason. The real one
  also has the run 3 case: a 200 with no transfer behind it.
- The real refusal reason for an empty wallet (part 1) is a machine code,
  `invalid_exact_evm_insufficient_balance`, not a sentence.
- The fakes agreed with the real thing on everything the invariants rest on:
  one nonce per payment, `authorizationState` reading true once the
  transfer has landed, and the `AuthorizationUsed` log carrying the nonce.

**Changed**

Nothing in the code. The README's status and its list of live experiments
now say what has been run.

**Still open**

- Why the facilitator answered 200 without settling in run 3.
- The payer is not recorded with the intent (see "Found, not fixed" above).
  Fixed in the next entry.
- Each experiment has run once or twice. That shows the paths work, not how
  often each outcome happens.


---

## 2026-12-05 — Record the paying wallet with the intent

The hazard listed under "Found, not fixed" above, now fixed.

**Tried**

The x402 adapter's `recoveryContext()` now returns the payer's address next
to the validity, so both are on the ledger's `submitting` line before
anything is signed:

```
"providerContext": { "maxValiditySeconds": 60, "payer": "0x…" }
```

`getStatus` and `findSettlement` ask the chain about that recorded wallet
instead of the wallet the adapter holds at the time.

```
npm test          # 58 pass (was 55)
npm run typecheck # clean
```

**Happened**

Three new tests, all offline:

- A payment settles and the buyer never hears. The process restarts holding
  another wallet's key, after the expiry. Recovery marks it `completed` and
  stores the transaction hash. Against the old adapter this test ends in
  `failed`, which is the bug.
- The same restart for a payment that never settled ends in `failed`, on the
  recorded payer's nonce.
- Handed a context that names another wallet, the adapter declines before
  asking the seller anything.

**Surprised us**

- The first plan was to refuse to judge a payment signed by another wallet.
  That is weaker than it needs to be. Reading the chain needs no key, so
  recovery can ask about the recorded wallet and get the real answer, whoever
  holds the key now.
- No change to `@withanchor/core` was needed. The recovery context added for
  the validity already carries any value an adapter wants kept.

**Changed, and why**

- `packages/x402/src/x402.ts`: payer in the recovery context; recovery reads
  it back; `submit` declines if asked to sign as a wallet other than the
  recorded one, because recovery would then watch a wallet that did not pay.
- README: the limit is narrowed to what is left of it.

**Not changed**

The nonce derivation, the transitions and I1 to I6.

**Still open**

- An entry written before this change names no payer and is checked against
  the wallet held now. That covers every payment in the ledgers so far.
- Not run live. The change swaps one address in two chain reads, and the
  live recoveries so far all used the paying key.
