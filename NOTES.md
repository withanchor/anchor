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
  wallet and the recipient address, and linked every transaction. Any one of
  those details leads to the recipient on a block explorer: a transaction
  link shows both ends of the transfer.
- No local paths, usernames or email addresses in any tracked file. The
  lockfile resolves everything from the public npm registry.

**Surprised us**

- Redacting the recipient alone would have been cosmetic. The buyer address,
  each transaction hash, each block number and even a clock time to the
  second (with the facilitator's address and the amount) is enough to find
  the transfer, and the transfer names the recipient.
- "Include transaction links" and "keep the wallet private" cannot both hold
  for payments already sent to an address that is to stay private. Links
  that are safe to publish need a throwaway recipient and a buyer that has
  never paid such an address.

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


---

## 2026-12-05 — Chaos run, N=30: every payment killed at a random moment

Step 0 of the plan: numbers in place of single runs.

**Tried**

1. The seller example now prints the facilitator's answer to every verify and
   settle call: HTTP status, duration and the whole body (`0119a65`). What the
   seller sends is not printed, because it carries the signed authorisation.
2. A chaos harness, `examples/live/chaos.ts` (`abcab16`). For each payment it
   starts a buyer process, waits for the intent to reach the ledger, and a
   random 0 to 1500 ms later kills the buyer or the seller, chosen at random.
   When all are done it stops the seller and recovers from the ledger file
   alone. Then it reads the chain: each payment's nonce, and every transfer
   out of the buyer since the run began.

```
npm run chaos -- --n 30
```

Same publishable wallets as before, a fresh ledger file per run. Each payment
is 0.01 test USDC. The run took 3 min 16 s (09:02:15 to 09:05:31 UTC).

**Happened**

| | |
|---|---|
| Payments | 30 |
| Killed: buyer / seller / not killed in time | 10 / 19 / 1 |
| Completed | 22 |
| Failed | 8 |
| Paid, not delivered | 18 |
| Duplicates (transfers beyond one per paid payment) | 0 |
| Lost (paid on chain, not completed in the ledger) | 0 |
| Phantom (completed in the ledger, nothing on chain) | 0 |
| Unresolved | 0 |
| Transfers out of the buyer on chain | 22 |
| Transfers to another address or of another amount | 0 |
| Completed payments whose recorded hash matches the chain | 22 of 22 |
| Buyer balance | 19,930,000 to 19,710,000 units: 220,000 spent, 22 x 10,000 |

By where the kill landed, as seen from the seller's log:

| Kill landed | Who was killed | Runs | Completed | Failed |
|---|---|---|---|---|
| Before verify | buyer | 1 | 0 | 1 |
| Before verify | seller | 2 | 0 | 2 |
| During verify | buyer | 2 | 2 | 0 |
| During verify | seller | 4 | 0 | 4 |
| During settle | buyer | 5 | 5 | 0 |
| During settle | seller | 12 | 11 | 1 |
| After settle | buyer | 2 | 2 | 0 |
| After settle | seller | 1 | 1 | 0 |
| Not killed, finished first | none | 1 | 1 | 0 |

Every run:

| # | Killed | Kill landed | Facilitator on settle | Ledger | Delivered | Chain | Verdict |
|---|---|---|---|---|---|---|---|
| 1 | seller at 51 ms | before verify | not asked | failed | no | nothing | ok |
| 2 | seller at 858 ms | during settle | no answer seen | completed | no | paid 0xf9c04e10… | ok |
| 3 | buyer at 1037 ms | during settle | settled | completed | no | paid 0x06f5c00d… | ok |
| 4 | buyer at 1404 ms | after settle | settled | completed | yes | paid 0xe473ef2f… | ok |
| 5 | buyer at 528 ms | during verify | settled | completed | no | paid 0x6bbd0224… | ok |
| 6 | seller at 655 ms | during settle | no answer seen | completed | no | paid 0x6af2ab36… | ok |
| 7 | buyer at 348 ms | during verify | settled | completed | no | paid 0x88b65d7c… | ok |
| 8 | buyer at 913 ms | during settle | settled | completed | no | paid 0x4bb84802… | ok |
| 9 | seller at 818 ms | during settle | no answer seen | completed | no | paid 0xc7f00851… | ok |
| 10 | seller at 55 ms | before verify | not asked | failed | no | nothing | ok |
| 11 | seller at 937 ms | during settle | no answer seen | completed | no | paid 0x2fa9a022… | ok |
| 12 | seller at 535 ms | during settle | no answer seen | completed | no | paid 0x37719743… | ok |
| 13 | seller at 544 ms | during settle | no answer seen | completed | no | paid 0x0bdb80a7… | ok |
| 14 | seller at 543 ms | during settle | no answer seen | completed | no | paid 0xd52f4014… | ok |
| 15 | seller at 916 ms | during settle | no answer seen | completed | no | paid 0x5c310fb4… | ok |
| 16 | buyer at 1456 ms | after settle | settled | completed | yes | paid 0x6878b4e8… | ok |
| 17 | buyer at 833 ms | during settle | settled | completed | no | paid 0x5fa3c022… | ok |
| 18 | seller at 315 ms | during verify | not asked | failed | no | nothing | ok |
| 19 | none | not killed: already finished | settled | completed | yes | paid 0x6434a4da… | ok |
| 20 | seller at 563 ms | during settle | no answer seen | failed | no | nothing | ok |
| 21 | seller at 111 ms | during verify | not asked | failed | no | nothing | ok |
| 22 | buyer at 656 ms | during settle | settled | completed | no | paid 0xe5ac3c87… | ok |
| 23 | seller at 99 ms | during verify | not asked | failed | no | nothing | ok |
| 24 | seller at 847 ms | during settle | no answer seen | completed | no | paid 0x19593cde… | ok |
| 25 | seller at 1213 ms | after settle | settled | completed | yes | paid 0xe7b7f7d0… | ok |
| 26 | buyer at 455 ms | during settle | settled | completed | no | paid 0xb783710a… | ok |
| 27 | seller at 864 ms | during settle | no answer seen | completed | no | paid 0x783a0515… | ok |
| 28 | buyer at 176 ms | before verify | not asked | failed | no | nothing | ok |
| 29 | seller at 435 ms | during verify | not asked | failed | no | nothing | ok |
| 30 | seller at 1156 ms | during settle | no answer seen | completed | no | paid 0x75334830… | ok |

Two smaller runs of the same harness, a trial with 3 payments before and a
check of the `--n` flag with 2 after, were also clean: 4 completed, 1 failed.
Across the three runs: 35 payments, 26 completed, 9 failed, 26 transfers, and
the buyer's balance fell by exactly 260,000 units. The transfers can be seen
on the buyer's address:
https://sepolia.basescan.org/address/0x9F94B7aED9c5AB560751083b1dD974a037d57d09#tokentxns

**Surprised us**

- A dead buyer still pays. In both runs where the buyer was killed while the
  seller was still verifying, the seller went on to settle. Once the signed
  request has reached the seller, killing the buyer stopped nothing: 9 of 9.
  The only buyer kill that ended in `failed` landed at 176 ms, before the
  seller had asked the facilitator anything.
- Killing the seller during verify stopped the payment every time (4 of 4).
  Killing it during settle stopped it once in 12 (run 20, at 563 ms). The
  other 11 settled with nobody left to hear the answer.
- Runs 1 and 10 killed the seller 51 and 55 ms after intent. In run 1 the
  buyer had not yet learnt the price, so it failed at once and with
  certainty. In run 10 it had signed and sent, so it could only say
  `unknown`, and waited out the expiry. Nothing moved in either.
- The facilitator's settle answer was a plain success every time the seller
  lived to see it. The "200 with no transfer" from the earlier session did
  not happen again in 35 payments. It is still unexplained; the log that
  would explain it is now in place.
- Recovery of the 30 took 90 s in a single pass. By our estimate most of
  that was the 22 transaction-hash lookups, about 4 s each, done one after
  another. A failed payment at the end of the list waits behind them.

**What the numbers do and do not say**

- Zero duplicates and zero lost in 35 interrupted payments, checked against
  the chain and not against the ledger.
- "Paid, not delivered" is 18 of 22 because every run was interrupted on
  purpose. It is not a rate anyone would see in normal use.
- The kill delay is uniform over 0 to 1500 ms, and settling is the longest
  phase, so 17 of 30 kills landed there. Only 3 landed before verify.
- "Where the kill landed" is read from the seller's log lines as they reach
  the harness, so it can be off by a few milliseconds at a boundary.
- One facilitator, one public RPC, one afternoon, one payment at a time.
  Nothing here says how concurrent payments behave.

**Changed, and why**

- `examples/live/seller.ts`: the facilitator log, so an answer nobody
  expected can be read back afterwards.
- `examples/live/chaos.ts` and `npm run chaos`: the harness. It exits
  non-zero if any ledger outcome disagrees with the chain.
- README: how to run it, and the status now quotes these numbers.

Nothing in `packages/` changed. I1 to I6 and the nonce derivation are untouched.

**Still open**

- The unexplained 200 from the earlier session.
- Recovery does the slow hash lookups in line with the status checks. Asking
  every open payment's status first and looking up hashes afterwards would
  resolve failures sooner.


---

## 2026-12-05 — Step 1.1: quote a paid URL without signing

First task of step 1 of the plan: before anything can decide to pay, it has
to be able to ask the price and commit to nothing.

**Tried**

Tests first, in `packages/x402/test/quote.test.ts`, then the code.

```
node --test packages/x402/test/quote.test.ts   # failed: no export named 'quote'
npm test                                       # 71 pass (was 58)
npm run typecheck                              # clean
```

`quote(url, { network, asset })` in `@withanchor/x402`, and `adapter.quote(url)`
which fills in the adapter's own network and asset. It makes one plain GET
and reads the `PAYMENT-REQUIRED` header. The answer is one of:

- `priced`: amount in smallest units, recipient, asset, network, scheme,
  protocol version, and whether the seller declares the payment-identifier
  extension.
- `unavailable`, with a cause: `not_payable` (the URL answered without
  asking for payment), `unsupported` (another protocol version, scheme,
  network or asset; up to eight of the seller's offers are listed) or
  `error` (unreachable, slower than the timeout, not an http URL, or
  requirements that are missing or malformed).

It never throws. It takes no signer and no ledger, so it cannot sign or
record anything; the tests check both anyway, through an adapter whose
signer fails if called and a ledger file that must stay empty.

**Happened**

13 new tests, all offline. The well-formed answers come from the official
seller middleware, including one route priced on Base mainnet so that "only
another network" is the SDK's real output and not a guess at it. The broken
answers (no header, a header that is not base64 JSON, no options, a float
amount, a recipient that is not an address, protocol version 1, a seller
that never answers) come from a bare HTTP server in the test file, because
the official seller cannot be made to misbehave.

**Surprised us**

- The pay path had a hole the quote tests exposed. A seller sending a
  malformed amount (`"0.01"`) made `submit` throw before anything was
  signed. A throw means `unknown` to the engine, so a payment that had
  certainly not moved money would have waited out the expiry. A missing
  `maxTimeoutSeconds` did the same. Both are now a clean decline. New test:
  "a malformed amount in the seller requirements is declined before anything
  is signed".
- The seller writes the recipient however it likes: checksummed, lower case
  or upper. The policy compares destinations as exact strings, so a rule
  listing a checksummed address would refuse a seller that sent the same
  address in lower case. The quote returns the recipient in checksummed
  form. Rules should list addresses that way.
- `fetch` refuses port 1 outright as a "bad port", so the old "seller
  unreachable" test never tried to connect. The quote test for an
  unreachable seller uses a port that was listening a moment before.
- The official SDK declares the payment-identifier extension as
  `extensions["payment-identifier"] = { info: { required }, schema }` in
  the 402 header. The quote reports only whether it is there. Nothing uses
  it yet; redelivery is not on this path.

**Changed, and why**

- `packages/x402/src/x402.ts`: `quote`, the `Quote` type, and one function
  that reads a seller's requirements, used by both quoting and paying so the
  two cannot disagree about what the seller said. Everything the seller
  wrote that might be shown to someone is cut to short printable text.
- `packages/x402/test/fakes.ts`: the fake chain, the fake facilitator and
  the official seller on localhost moved out of `x402.test.ts` unchanged, so
  other test files can use them. Exported as `@withanchor/x402/testing`.
- README: what `quote` returns.

**Not changed**

`@withanchor/core`, the transitions, I1 to I6 and the nonce derivation.

**Still open**

- A version 1 seller sends its requirements in the response body, not a
  header. The quote reports that as "no PAYMENT-REQUIRED header". Step 2 of
  the plan adds version 1 only if a chosen service needs it.
- Not run against a live seller yet. That comes with task 1.5.


---

## 2026-12-05 — Step 1.2: pay only up to a caller-supplied maximum

Until now the caller told the engine the amount and the recipient, and the
adapter refused if the seller asked for anything else. An agent does not
know either. It knows a URL and how much it is willing to spend.

**Tried**

Tests first: 13 in `packages/core/test/engine.test.ts` against the mock, 9 in
`packages/x402/test/payupto.test.ts` against the official seller middleware.
All 22 failed for want of `payUpTo`, then the code.

```
npm test          # 93 pass (was 71)
npm run typecheck # clean
```

`Engine.payUpTo({ idempotencyKey, agentId, asset, resource, maxAmount }, rule)`:

1. The same idempotency key returns the payment it already made (I6).
2. The engine asks the adapter for the price: `quote(resource)`, a new
   optional method on the adapter interface. It returns an amount and a
   destination, or says none is available.
3. No price, a quote that throws, or one that is slower than the engine's
   timeout: there is no payment and the ledger is not touched.
4. With a price, the payment is recorded with the quoted amount and
   destination. Above the caller's maximum it is `rejected` there. Otherwise
   the signed rule is checked exactly as before, and only then is the intent
   written.
5. The adapter reads the seller again when it pays, and declines if the
   amount or recipient is not the recorded one.

**Happened**

Every case in the plan's list has a test at both levels where both make
sense:

| Case | Result |
|---|---|
| Price within the maximum and the rule | paid; `submitted`, then `completed` from the chain |
| Price above the maximum | `rejected`; signer 0 calls, facilitator 0 calls, seller asked once |
| Recipient not in the rule | `rejected`; nothing signed |
| Maximum above the rule's per-payment limit | `rejected` by the rule |
| Seller raises the price after the quote | `failed` before signing: "seller asks for 20000, but 10000 was authorised" |
| Seller swaps the recipient after the quote | `failed` before signing |
| Ledger amount | the quoted 10000, with the caller's maximum recorded beside it |
| Budget with an `unknown` payment and one in flight | the next payment is `rejected` |
| Two calls at once, budget for one | one paid, one `rejected` |
| Same idempotency key twice, also at the same moment | one payment |

**Surprised us**

- Asking the price is the first thing in the pay path that waits before the
  payment exists. Two calls with the same key can both pass the "have I seen
  this key" check, both wait for a quote, and both go on to create a
  payment. The second would have hit the ledger's own I6 guard and thrown.
  The key is checked again after the quote returns. From that point to the
  intent on disk nothing waits, which is also why two calls at once cannot
  both fit a budget with room for one. That property was already true of
  `pay`; it is now stated in the code and has a test.
- A refusal for price is worth recording; a missing price is not. "The agent
  asked for something costing 0.02 and was refused" belongs in the ledger,
  with the price that was refused. "The seller was down" has no amount to
  record, so nothing is written and the key can be used again.
- Changing the price after the quote needed no new code in the adapter. It
  already compared what the seller asks at payment time with what was
  authorised. The quote only moved where the authorised amount comes from.
- The seller is asked its price twice for every payment, once to quote and
  once to pay. That costs one extra request and buys the check above.

**Changed, and why**

- `packages/core/src/provider.ts`: optional `quote(resource)` on the adapter
  interface, with a result of `priced` (amount, destination) or
  `unavailable` (reason). Nothing about x402 is in it. An adapter without it
  works as before and cannot be used with `payUpTo`.
- `packages/core/src/engine.ts`: `payUpTo`. `pay` is unchanged in behaviour;
  the two share the code from "record the payment" onwards.
- `packages/core/src/ledger.ts`: `maxAmount` on the recorded request, so the
  ledger shows what was asked as well as what was paid.
- `packages/core/src/adapters/mock.ts`: the mock can quote a price.
- `packages/x402/src/x402.ts`: nothing. The adapter's `quote` from 1.1
  already fits the interface.

**Not changed**

No transition was added. A price above the maximum uses `created` to
`rejected`, which already existed. I1 to I6 and the nonce derivation are
untouched.

**Still open**

- The quote is not signed by the seller, so nothing ties the price shown to
  a caller to the price paid except the second read. That is enough here
  because the amount signed is always the recorded one.
- Not run live yet. That comes with task 1.5.


---

## 2026-12-05 — Step 1.3: create and inspect signed spending rules

Every script so far made its "developer" key on the spot and signed a rule
in the same process that paid. That proves the signature check and nothing
about keeping the key away from whatever pays. This task separates them.

**Tried**

Tests first, in `packages/cli/test/policy.test.ts`, then the code.

```
npm run policy -- create --asset USDC --max-per-payment 10000 --max-total 50000 \
                         --destination 0x5085249D9cf732f9B54cCd7991A5799Ef86F509e --expires-in 1h
npm run policy -- show --policy .anchor/policy.json --public-key .anchor/public-key.pem --decimals 6
npm test          # 105 pass (was 93)
npm run typecheck # clean
```

`create` writes three files: the signing key (made the first time, never
rewritten), the public key, and the rule with its signature. It then prints
the two settings a payment server needs, `POLICY_FILE` and
`POLICY_PUBLIC_KEY_FILE`. `show` prints the limits, the recipients and the
expiry, and checks the signature if it is given the public key.

The server's side is `loadPolicyForStart` in `@withanchor/core`: read the
public key and the rule, and throw unless the engine would act on that rule
right now. A payment server calls it before it serves anything.

**Happened**

What `show` prints for a rule made as above:

```
id               pol_agent
version          1
agent            agent
asset            USDC
max per payment  10000 (0.01 USDC)
max in total     50000 (0.05 USDC)
may pay          0x5085249D9cf732f9B54cCd7991A5799Ef86F509e
not before       2026-12-05T09:32:47.461Z
expires          2026-12-05T10:32:47.461Z (in 0 h 59 min)
signature        valid for this public key
```

The plan's six cases, each with a test:

| Case | Result |
|---|---|
| A created rule verifies against the public key | yes, and the server's loader accepts it |
| A rule edited after signing | loader throws "signature is not valid"; the engine rejects a payment under it |
| An expired rule | loader throws "policy has expired"; the engine rejects; `create` will not write one |
| An older version after a newer one was used | accepted before the newer one is used, refused after: "older than version 2 already used" |
| The server's configuration | two settings, neither names the signing key; neither file holds it |
| `policy show` | limits and expiry; the key appears in no output, as PEM, base64, base64url or hex |

**Surprised us**

- Node turns a private key into a public one without being asked.
  `createPublicKey` given a private-key PEM returns the matching public key.
  So a server pointed at the signing key by mistake would have started,
  worked, and sat there holding the one file it must never hold. The loader
  now looks for a private key first and refuses it, and its error message
  does not quote the file.
- An older rule is only refused once the newer one has been *used*. The
  ledger learns a version when a payment is made under it. Between signing
  version 2 and its first payment, version 1 still passes. The test shows
  both sides of that line. Closing the gap would need the server to remember
  the highest version it has loaded, not only the highest it has paid under.
- "Never print the key" has more than one spelling. The test looks for the
  key as the PEM body, as raw base64, as base64url and as hex, in everything
  either command prints, including the error paths. An error from Node's own
  key parser is never passed on, in case it quotes what it failed to parse.
- `--version` is rarely needed. `create` reads the rule it is about to
  replace and uses the next number. Asking for a number that is not higher
  is refused, because the engine would refuse the result anyway.
- On Windows the `0600` mode asked for on the key file does nothing. The
  file is as readable as any other file of that user.

**Changed, and why**

- New package `@withanchor/cli` (`packages/cli`): `policy create` and
  `policy show`, and `npm run policy`. It is the only code that reads a
  signing key. A payment server has no reason to depend on it.
- `packages/core/src/policyfile.ts`: `readPublicKey`, `readSignedPolicy` and
  `loadPolicyForStart`, for the server's side.
- `packages/core/src/amount.ts`: exact conversion between `0.01` and
  smallest units, on strings. `show --decimals` uses it now; the payment
  server will use it for the maximum an agent gives.
- `.gitignore`: `.anchor/` and anything named `*signing-key*`.
- README: a section on rules and the three files.

**Not changed**

The policy format, the signature, the engine, I1 to I6 and the nonce
derivation. A rule made by the command is the same object `signPolicy`
always produced.

**Still open**

- The signing key sits in a plain file. "Away from the agent" here means a
  different file, which the payment server is never told about. An agent
  with a shell on the same machine can still read it. The README already
  says the design does not protect against the host.
- No revocation. A rule stops by expiring or by a newer version being used.
- The gap described above: a newer version signed but not yet used does not
  block the older one.


---

## 2026-12-05 — Step 1.4: payment server with quote and pay tools

The first thing in this repository that an agent can talk to. New package
`@withanchor/mcp`: an MCP server over standard input and output with two
tools. It holds the wallet key and the signed rule, and nothing that can
write a rule.

**Tried**

Tests first, in `packages/mcp/test/server.test.ts`, driven by the official
MCP client SDK (a dev dependency, version 1.32.2). Then the code.

```
npm install --save-dev @modelcontextprotocol/sdk
npm test          # 124 pass (was 105)
npm run typecheck # clean
node --env-file=.env packages/mcp/src/main.ts    # the server; it speaks MCP on stdin/stdout
```

- `quote(url)`: the price in whole tokens and in smallest units, the asset,
  the recipient, the network, the token contract, the protocol version and
  whether the seller declares the payment-identifier extension.
- `pay(url, max_amount)`: `max_amount` is a decimal string in whole tokens,
  such as `"0.05"`. Returns the state, the payment's reference, the
  provider's reference (the transaction hash once known), the price, the
  recipient, whether the content arrived, and the content, cut to 16 KiB.

**Happened**

16 tests in the new file and 3 in the engine's. The plan's nine, each with a
test of that name or close to it:

| Case | Result |
|---|---|
| The tool list | exactly `quote` and `pay`, as the official client lists them |
| Keys and the rule file in output | none, in any tool answer, the server's log or the ledger: looked for the wallet key, the signing key in four encodings, the rule's signature and the raw file |
| A tool that creates, changes or widens a rule | none. Eight plausible names are "Unknown tool". Extra inputs (`policy`, `max_per_payment`, `destination`, `agent_id`) are refused, not ignored |
| `pay` input | 17 bad inputs refused before the ledger is touched, among them a JSON number for the amount, `"1e3"`, `"$0.02"`, seven decimal places, zero, `file:` and `ftp:` URLs |
| What `pay` returns | state `submitted`, the reference, a transaction hash, the content; a 200 kB response comes back as 1000 bytes with `content_truncated: true` when the limit is 1000 |
| A refusal | state `rejected` and the reason, for a price above the maximum, above the rule's limit, and a recipient not in the rule; signer 0 calls, facilitator 0 calls |
| Two `pay` calls at once, budget for one | one `submitted`, one `rejected` for the total budget, one transfer |
| A payment left in `submitting` | recovered from the chain before the client's first message is answered |
| The timer | a `submitted` payment becomes `completed` with no tool call |

Two tests start the real entry point as a child process and talk to it over
stdio with the official client: list the tools, quote, be refused over the
limit, and then nine ways it must refuse to start (expired rule, edited rule,
a rule signed by another key, another asset, the signing key in place of the
public key, being told where the signing key is, no wallet key, a malformed
wallet key, an older version after a newer one was used).

**Surprised us**

- **Recovery on a timer would have broken a payment in flight.** A payment
  is `submitting` on disk from the moment its intent is written until the
  provider answers. That is also exactly what a crashed payment looks like.
  `recover()` could not tell them apart: it marked any `submitting` payment
  `unknown`, "interrupted before the provider answered". Until now recovery
  only ever ran in a fresh process, so nothing was ever in flight. With a
  timer in a server that stays up, a payment taking longer than the timer's
  interval would be marked `unknown` while its own call was still open. The
  call's answer would then be refused by the ledger (a reported event cannot
  move a payment out of `unknown`, I5), and against a provider whose "not
  found" is authoritative it would have been marked `failed` while the money
  was moving. The test that showed it: "recovery leaves alone a payment whose
  provider call is still in flight in this process". The engine now keeps
  the set of payments it is waiting on and recovery skips them. A payment a
  dead process left behind is not in that set, so it is recovered as before.
- **Two recovery runs at once would have collided the same way.** A second
  run starting while the first was still asking would try the same
  transition twice. A call to `recover()` during a run now joins that run.
- **The official MCP SDK has 17 direct dependencies**, among them two web
  frameworks, for a server that needs to read lines and write lines. The
  process holding the wallet key should depend on as little as possible. So
  the server's side of the protocol is written out by hand (about 130
  lines: `initialize`, `ping`, `tools/list`, `tools/call`, notifications
  ignored), and the official SDK is used where its judgement matters: as the
  client in the tests. The server's runtime dependencies are the engine, the
  adapter and `viem`.
- **A tool refusal is not a protocol error.** A refused payment, bad input
  and an unknown outcome all come back as an ordinary tool answer marked as
  an error, with the reason in it, so the agent reads why. Only a tool name
  that does not exist is a JSON-RPC error.
- **"A decimal string" needed a decision.** Everywhere else in this
  repository an amount is a whole number of smallest units. An agent reads
  "0.01 USDC" on a page and will say `"0.01"`; given a field in smallest
  units it would sooner or later be wrong by a factor of a million. The
  tool takes whole tokens as a decimal string and converts exactly, on
  strings. A JSON number is refused. The rule caps whatever is asked.
- **Each `pay` call is a new payment.** The tool has two inputs, as the
  plan says, so the server makes up the idempotency key. An agent that calls
  again after a timeout of its own pays again, within the budget. The
  engine's promise is about one payment not being sent twice. It has nothing
  to say about an agent asking twice. The tool's description and every
  answer tell the agent not to; that is advice, not a guarantee.
- **`pay` answers `submitted`, not `completed`.** It returns as soon as the
  seller has answered, with the seller's transaction hash as a reported
  reference, and starts a recovery pass in the background. The chain's
  confirmation follows about a second later in the ledger. Making the agent
  wait for it would add the slow transaction-hash lookup to every call.

**Changed, and why**

- New package `@withanchor/mcp`: `service.ts` (quote, pay, recovery on start
  and on a timer), `tools.ts` (the two tools and their input checks),
  `stdio.ts` (the protocol), `config.ts` and `main.ts`.
- `packages/core/src/engine.ts`: recovery skips payments in flight in this
  process, and overlapping recovery calls share one run. No transition or
  invariant changed; this makes I5 hold in a process that stays up.
- `package.json`: the official MCP SDK as a dev dependency, for the tests.
- README: the payment server, its settings, and what it does not do.
  `.env.example`: the two new settings.

**Not changed**

The x402 adapter, the ledger format, I1 to I6 and the nonce derivation.
Every package is still `private`.

**Still open**

- No idempotency input on `pay` (above).
- The server fetches whatever URL the agent gives it, and hands back the
  seller's text. Both are inherent in the job and neither is guarded beyond
  http/https only and the size limit.
- A response that arrives after the engine's own timeout is recorded in the
  ledger as delivered, but the `pay` call that asked for it has already
  answered `unknown`, so the agent never sees the content.
- The protocol layer has been tested with one client implementation, the
  official SDK's. A real agent connects in task 1.5.
- The network, the asset and the RPC default are constants in
  `config.ts`. Step 3.1 of the plan makes the network a setting.


---

## 2026-12-05 — Step 1.5: first agent-initiated payments on Base Sepolia

An agent, connected to the payment server as an MCP client, quoted a paid
URL, paid for it and got the content; was refused a dearer one; and had the
server killed under it in the middle of a third payment, which the restarted
server then resolved from the chain. Two transfers on chain for three
requests: one, none, one.

**Tried**

```
npm run policy -- create --asset USDC --max-per-payment 10000 --max-total 50000 \
                         --destination 0x5085249D9cf732f9B54cCd7991A5799Ef86F509e \
                         --agent coding-agent --expires-in 12h
node --env-file=.env examples/live/seller.ts     # now with a second paid page
node --env-file=.env packages/mcp/src/main.ts    # started by the agent's app, not by hand
```

- The seller got a second page, `GET /premium` at 0.05 test USDC, five times
  the rule's limit per payment, so that "priced over the limit" is a real,
  dearer product and not a made-up number.
- The rule: 0.01 USDC per payment, 0.05 in total, one recipient, 12 hours.
- A rehearsal first: the real server process over standard input and output,
  driven by the official MCP client SDK from a scratch script.
- Then the agent: a coding agent in a session of its own, with the server
  registered under the name `anchor`, given the requests in plain words. It
  was told to call `pay` once per request and never again.
- For the third request a scratch script watched the seller's log and killed
  every payment server process as soon as the seller's settle call had
  started. The scratch scripts are not kept.
- The chain was read from the token contract, not from the ledger: every
  transfer of test USDC out of the buyer from the block before the run to
  the head, 200 blocks per call.

**Happened**

The agent's three requests, with a fresh ledger:

| # | Asked for | The agent was told | Ledger | On chain |
|---|---|---|---|---|
| 1 | `/report`, at most 0.01 | `submitted`, delivered, the content | `completed`, verified | one transfer, [0x648aa5f1…](https://sepolia.basescan.org/tx/0x648aa5f1cdb0ba1799b11d7a03cb19d6fb277c8532b58b0705b56881d27f181a) |
| 2 | `/premium` (0.05), at most 0.05 | `rejected`, "amount is above the per-payment limit", "Refused before anything was signed. Nothing was paid." | `created -> rejected` | none |
| 3 | `/report` again, server killed mid-payment | "Connection closed" and nothing else | `submitting`, then after the restart `unknown -> completed`, verified | one transfer, [0xa445c15f…](https://sepolia.basescan.org/tx/0xa445c15f0ca95326ee1b744f71ed077d1700943bfc5ece3e32ae8761d97d9c96) |

1. Paid and delivered, `abad3d73`. The agent called `quote`, read 0.01 USDC,
   then `pay` with a maximum of `"0.01"`.

   ```
   10:06:18.276  created                    reported  (price 10000, maximum 10000)
   10:06:18.291  created    -> authorized   reported
   10:06:18.295  authorized -> submitting   reported
   10:06:20.120  (delivery)                 reported
   10:06:20.123  submitting -> submitted    reported  0x648aa5f1…
   10:06:20.782  submitted  -> completed    verified  eip3009:0x3b9233eb…
   10:06:23.966  (reference)                verified  0x648aa5f1…
   ```

   The answer the agent got had `"delivered": true` and the seller's JSON as
   `content`. The chain's confirmation was in the ledger 0.66 s after the
   answer, with no further tool call.

2. Refused, `cd52717f`. `quote` said 0.05 USDC; the agent asked to pay at
   most `"0.05"`, so its own maximum did not stop it. The rule did.

   ```
   10:06:28.079  created                    reported  (price 50000, maximum 50000)
   10:06:28.084  created    -> rejected     reported  amount is above the per-payment limit
   ```

   The seller's log has no verify and no settle call between 10:06:20 and
   10:10:46. Nothing was signed and the facilitator was never asked.

3. Killed and recovered, `35a23729`.

   ```
   10:10:46.950  created                    reported
   10:10:46.954  created    -> authorized   reported
   10:10:46.958  authorized -> submitting   reported
   10:10:46.978  seller: verify start
   10:10:47.711  seller: verify -> valid
   10:10:47.712  seller: settle start
   10:10:47.980  PAYMENT SERVER KILLED
   10:10:48.370  seller: settle -> success, 0xa445c15f…   (transfer in the block of 10:10:48)
                 the agent's pay call ends: "Connection closed"
   10:11:25      the agent's app starts the server again, for the agent's next call (a quote)
   10:11:26.553  submitting -> unknown      reported  interrupted before the provider answered
   10:11:27.157  unknown    -> completed    verified  eip3009:0x1a43cdd1…
   10:11:30.793  (reference)                verified  0xa445c15f…
   ```

   `delivered: no`. Paid, not delivered. The recovery was finished before
   the restarted server answered its first call. The hash the engine found
   on chain by itself is the one in the seller's log.

**Checked on chain**

| | |
|---|---|
| Blocks read | 67711859 to 67718232 (from before request 1 to after the recovery) |
| Transfers out of the buyer | 2, both of 10000 units to the rule's recipient |
| Their hashes | the two in the table above, and no other |
| Completed payments in the ledger | 2 |
| Rejected | 1 |
| Buyer balance | 19,680,000 to 19,660,000 units |
| Recipient balance | 320,000 to 340,000 units |

The rehearsal before it, with the official client in place of the agent and
ledgers of its own, gave the same three results: paid and delivered
([0x6155a881…](https://sepolia.basescan.org/tx/0x6155a8814d9ed123d45a9c3e629a0cfb122bb8002816cbc4025be158872d46e7)),
refused, and killed about 120 ms into the settle call then recovered on restart
([0x4dbf2d45…](https://sepolia.basescan.org/tx/0x4dbf2d45b0f24dbd7a609b5a7a7d85aba0125145e9d9cf9fea42fbcc8b409252)).
Two transfers in blocks 67709800 to 67711859, buyer 19,700,000 to 19,680,000.
Step 1 spent 0.04 test USDC in all.

No live result disagreed with the offline tests, so no test was added.

**Surprised us**

- **Connecting the server was the hard part.** Registered through a
  project-level MCP configuration file, the server made the agent's app
  refuse to start any session in the folder: it wanted the folder approved
  as trusted, and never showed anything to approve. Registered instead in
  the user's own configuration for this one project, it loaded at once. More
  time went on this than on the payments.
- **The agent's own permission layer refused the third payment** when the
  request reached it as a message from another session and not from its
  user. The same request typed by the user went through. That is a second
  guard, outside Anchor, that we had not counted on. It also means a payment
  an agent is asked to make by another program may not be made at all.
- **Two payment server processes were running on the one ledger** when the
  kill landed. The script found and killed both. Only one of them had
  written anything; what started the other was not established. The README
  says one process per ledger file and nothing enforces it. Who starts the
  server, and how many times, is the agent's app's decision, not ours.
- **Nobody restarted the server.** The agent's app started it again by
  itself, 37 s after the kill, when the agent next called a tool. The
  payment was resolved before that call was answered. "Restart" here was not
  a step anyone took.
- **A killed payment looks like nothing to the agent.** It got the words
  "Connection closed": no state, no reference, no "do not pay again". Its
  0.01 USDC had moved and the content had not arrived. It did not pay a
  second time only because it had been told not to. Every warning the `pay`
  tool gives is in an answer, and a dead server gives no answer. After the
  restart the agent still could not find out: there is no tool that says
  what became of a payment.
- **The kill landed 268 ms into the settle call**, not the 100 ms asked for.
  Watching a log file from another process is that coarse. It was still
  well inside the settle call (658 ms), and the outcome is the one the chaos
  run found for a buyer killed there: the seller settles anyway.

**Changed, and why**

- `examples/live/seller.ts`: the second paid page, `/premium` at 0.05.
- README: the status paragraph, and the limit about an agent whose `pay`
  call dies.

**Not changed**

Nothing under `packages/`. The x402 adapter, the engine, the ledger format,
I1 to I6 and the nonce derivation are as they were. Every package is still
`private`.

**Still open**

- The agent cannot ask what happened to a payment. A killed `pay` call
  leaves it knowing nothing, while the ledger knows everything.
- No idempotency input on `pay`: an agent that asks again pays again, within
  the budget. With the item above, this is the gap that matters most.
- Paid, not delivered, again: nothing fetches the content for payment 3.
- Nothing stops two server processes sharing a ledger file.
- One agent, one app, one run of each case. The protocol layer has now met
  two clients: the official SDK's and this agent's app.


---

## 2026-12-05 — Step 2.1: find payable services through Bazaar discovery

First task of step 2 of the plan: before paying a seller we do not control,
find one. x402 sellers that declare the `bazaar` extension are catalogued by
their facilitator, and a facilitator may publish the catalogue.

**Tried**

Read the discovery documentation first: the x402 Bazaar page
(`docs.x402.org/extensions/bazaar`), the extension's specification
(`specs/extensions/bazaar.md` in the x402 repository) and the Coinbase
Developer Platform reference for its two discovery endpoints. Then asked the
real endpoints, unpaid and without a key, to see what they actually send.
Then tests first, in `packages/x402/test/find.test.ts`, then the code.

```
node --test packages/x402/test/find.test.ts   # failed: no export named 'find'
npm test                                      # 137 pass (was 124)
npm run typecheck                             # clean
npm run find -- --quote                       # live: list Base Sepolia, ask each seller its price
```

`find({ network, asset, maxAmount, limit })` in `@withanchor/x402` makes one
GET to a discovery endpoint and keeps the entries this adapter could pay: an
`exact` offer, on that network, in that asset, listed at or below the
maximum. The answer is one of:

- `listed`: the services (URL, listed price in smallest units, recipient as
  a checksummed address, asset, network, protocol version, the seller's
  timeout, the HTTP method the listing declares, a description, when the
  directory last saw it), how many entries the directory sent, how many
  could not be read, and whether there is more than was returned.
- `unavailable`, with the reason.

It takes no signer and no ledger, and it never throws. `npm run find` prints
the result for Base Sepolia; `--quote` then asks each seller, unpaid, what it
wants now. The payment server still offers exactly `quote` and `pay`.

**Happened**

13 new tests, all offline. The plan's three, and what else they grew into:

| Case | Result |
|---|---|
| Parses a recorded discovery response | five real entries, recorded from the live search endpoint and cut down to the fields the parser reads. Price, recipient, version and method come out as listed. The list endpoint's shape (`items`) is read too |
| Filters by network | the same response asked about Base Sepolia gives five services, about Base mainnet four, with the mainnet recipient, which is not the testnet one for two of them. An XRP offer is never returned |
| Filters by maximum price | a price equal to the maximum is kept; amounts are compared as whole numbers of any size; a maximum that is not a whole number is refused before the directory is asked |
| Discovery outage | unreachable, HTTP 503, 400, 404, not JSON, no list, and no answer within the timeout each come back as `unavailable` with a one-line reason |
| Outage does not affect quote or pay | with one discovery call hanging and two more failing, a quote is priced and a payment completes; one signature, one transfer, one ledger entry |
| What the directory sends | of 18 hostile or malformed entries, 12 are skipped as unreadable, 2 are well formed but not payable here, 4 are listed. Seller text with newlines, control characters and 5,000 characters comes back as 200 printable ones. A 3 MB answer is not read |
| What we send | one GET with `type`, `scheme`, `network`, `asset` and `limit`. No key, no cookie, nothing that names this project. The price limit is not sent |

Live, on the default endpoint: 20 entries received, 20 with an offer in test
USDC on Base Sepolia, none unreadable, all catalogued under protocol version
2. Asked for its price, each of 18 sellers answered exactly what its listing
said, price and recipient both. The other two answered 404.

**Surprised us**

- **The facilitator we have been settling through publishes no catalogue.**
  `x402.org/facilitator/discovery/resources` is a 404. The specification
  calls the discovery endpoints optional, and that facilitator does not have
  them. The catalogue we can read is the Coinbase Developer Platform's.
- **The list endpoint ignores the network filter.** The specification gives
  `GET /discovery/resources` a `network` parameter. The real one accepted it
  and sent back the same first page of a catalogue of about 92,000 entries,
  nearly all on mainnets: one Base Sepolia offer in the first hundred. The
  search endpoint does honour it. So the default is the search endpoint, and
  every filter is applied again on our side whatever the directory did with
  the query. The test's discovery server ignores the query for that reason.
- **Twenty is all there is to see.** The search endpoint refuses a `limit`
  above 20 with HTTP 400, and returned the same twenty for `offset` and
  `cursor` alike, while saying `partialResults: true`. There are more Base
  Sepolia sellers than we can list this way. We did not find out how many.
- **The specification says a search needs a `query`.** The real endpoint
  answered without one. `find` sends a query only when given one.
- **Two of the twenty are paid with POST.** They answered our GET with 404,
  which `quote` reports as "did not ask for payment". The listing does say
  so, in `extensions.bazaar.info.input.method`. This was the one place the
  live result disagreed with the first version of the code, which had no
  idea a listing had a method. Test first ("reports the HTTP method a
  listing declares"), then the field. `find` reports the method and does
  not filter on it; the adapter still pays with GET only.
- **Most GET sellers want query parameters.** Eight of the eighteen declare
  required ones (a domain, a postcode, a currency pair) and seven more give
  examples; three take none.
  The URL in the listing is the bare resource. What a seller does with a
  paid request that lacks its parameters is not something a listing or a
  quote can tell us; it may well be "paid, and an error for content".
- **A listing has two recipients.** Sellers that take payment on Base and on
  Base Sepolia do not always use the same address for both. Filtering by
  network has to pick the offer, not just the entry, or the recipient shown
  is the wrong one.
- **One seller sends a fresh invoice id in every listing and every quote**,
  inside the offer's `extra`. The adapter echoes the seller's chosen offer
  back when it pays, so this should pass through untouched. Not tried yet.
- **Version 1 did not turn up.** Every entry was catalogued under version 2
  and every seller that answered spoke version 2. The specification says
  facilitators are not expected to catalogue version 1 at all. `find` reads
  a version 1 entry's price (`maxAmountRequired`) and reports its version,
  but does not map version 1 network names such as `base-sepolia`; that
  belongs to task 2.2, if the chosen seller needs it.

**Changed, and why**

- `packages/x402/src/find.ts`: `find`, `Service`, `Found`,
  `DEFAULT_DISCOVERY_URL`. Exported from `@withanchor/x402`.
- `packages/x402/src/text.ts`: the three small helpers for reading somebody
  else's text (`quoted`, `isObject`, `same`) moved out of `x402.ts`
  unchanged, so the adapter and discovery treat seller text the same way.
- `packages/x402/test/fixtures/discovery-search.json`: the recorded
  response, five entries of twenty, descriptions cut to 100 characters.
- `examples/live/find.ts` and `npm run find`. It needs no key and no `.env`.
- README: what `find` does and does not promise.

**Not changed**

`@withanchor/core`, the engine, the payment server and its two tools, the
ledger format, I1 to I6 and the nonce derivation. Every package is still
`private`.

**Still open**

- Which seller to pay. That is the user's choice; the candidates are listed
  for them and nothing is paid until they choose.
- The adapter cannot pay a POST seller, or send a body.
- No paging: one question, at most twenty answers.
- A listing's price and recipient are the directory's word. Only `quote`
  asks the seller, and only the paid request is what gets signed.


---

## 2026-12-05 — Step 2.3: first payment to a third-party seller

Every payment so far went to a seller we started ourselves, running the
official seller middleware and settling through x402.org. This one went to
somebody else's service, found through discovery, running somebody else's
code and settling through somebody else's facilitator. It was paid once,
delivered, and the chain shows one transfer, to the seller's address.

**The choice, and task 2.2**

Five candidates from task 2.1 were shown: one per seller, paid with GET, no
required parameters, each quoting live exactly what it was listed at. The
user chose the first:

- `https://api.stablecoingateways.com/v1/fx/rates`, 0.001 test USDC, paid to
  `0x3177FA489523ddF60f293898f7Ee5912576f3d9b`, protocol version 2.

It speaks version 2, as did all twenty sellers the directory listed. Task
2.2 of the plan, version 1 support, applies only if the chosen service needs
it. It does not, so nothing was built and there is no commit for it.

**Tried**

```
npm run policy -- create --asset USDC --max-per-payment 1000 --max-total 1000 \
                         --destination 0x3177FA489523ddF60f293898f7Ee5912576f3d9b \
                         --agent coding-agent --expires-in 1h
```

- The rule: 0.001 USDC per payment, 0.001 in total, that one recipient, one
  hour. Room for exactly one payment. Version 2 of the same rule id; the
  step 1 rule named our own recipient and could not have paid this seller.
- A fresh ledger. The ledger of step 1 was set aside under another name.
- The payment server was stopped and came back on the new rule: it reads
  the rule once, when it starts. One server process, checked before paying.
- The agent, an MCP client connected to that server, called `quote`, then
  `pay` once with a maximum of `"0.001"`. Nothing else was called.
- Before the rule was signed, the chain head and the buyer's balance were
  read. Afterwards every transfer of test USDC out of the buyer from that
  block to the head was read from the token contract, 200 blocks per call.

Same buyer wallet as before, `0x9F94B7aED9c5AB560751083b1dD974a037d57d09`.
Times are UTC.

**Happened**

`quote` answered 0.001 USDC, 1000 units, to the address in the listing,
`eip155:84532`, version 2, no payment-identifier extension.

`pay` answered `submitted`, `delivered: true`, the seller's transaction hash
and about 4 kB of JSON: the euro reference rates for 29 currencies. Payment
`3b376223`:

```
10:36:33.920  created                    reported  (price 1000, maximum 1000)
10:36:33.936  created    -> authorized   reported  rule version 2
10:36:33.939  authorized -> submitting   reported
10:36:39.228  (delivery)                 reported
10:36:39.231  submitting -> submitted    reported  0x2fc31131…
10:36:40.259  submitted  -> completed    verified  eip3009:0x88dd5b67…
10:36:44.839  (reference)                verified  0x2fc31131…
```

5.3 s from intent to `submitted`, 6.3 s to `completed`. The chain's
confirmation was in the ledger a second after the agent had its answer, with
no further call. The hash the engine then found on chain by itself is the
one the seller reported.

**Checked on chain**

Read from the token contract, not from the ledger.
[0x2fc31131…](https://sepolia.basescan.org/tx/0x2fc31131b72972bf99e954028bab4ed8b7e31946072cbc7656e07b148c63bdab)

| | |
|---|---|
| Transaction | success, block 67725650, stamped 10:36:38, 4 s after intent |
| Sent by | `0x625d8a65134079f8faaac39a7947c73d93c6ac39`, calling `transferWithAuthorization` (`0xe3ee160e`) on the token |
| Its events | one `Transfer` of 1000 units from the buyer to `0x3177…3d9b`, and `AuthorizationUsed` with this payment's nonce |
| Blocks read | 67725300 to 67725718, from before the rule was signed to after the confirmation |
| Transfers out of the buyer | 1, the one above |
| Buyer balance | 19,660,000 to 19,659,000 units |
| Seller's address | 391,000 to 392,000 units |
| Our own recipient from step 1 | 340,000 units before and after: nothing went to us |
| Completed payments in the ledger | 1 |

No live result disagreed with the offline tests, so no test was added and
nothing under `packages/` changed.

**What differed from the local seller**

| | Local seller | This seller |
|---|---|---|
| Who runs it | us, on localhost | a third party, on the public internet |
| Seller software | the official seller middleware | not that: its 402 also carries a `WWW-Authenticate` header and an `error` text, and it puts the requirements in the body as well as in the `PAYMENT-REQUIRED` header |
| Facilitator | x402.org; settlements sent by `0xd407…f1bf` | another one; this settlement was sent by `0x625d…ac39` |
| Offers in one 402 | one | four: test USDC on Base Sepolia, USDC on Base, and XRP on two XRP Ledger networks |
| Recipient | one address | one for Base Sepolia and another for Base mainnet |
| `extra` on the offer | token name and version | those, and an invoice id that is new on every request |
| Token name in `extra` | `USDC` | `USDC` for the testnet offer, `USD Coin` for the mainnet one |
| Extensions declared | none | `bazaar`, and two of its own (`price_usd`, `xrp_quote`) |
| Seller's time limit | 300 s | 600 s. We signed for 60 s either way |
| Price | 0.01 | 0.001 |
| Intent to `submitted` | 1.1 to 3.5 s | 5.3 s |
| Transfer in a block | 1 to 2 s after intent | 4 s after intent |
| What is delivered | a few bytes of JSON | about 4 kB of JSON, ending in a receipt the seller signed: the transaction hash, the payer, the invoice id and hashes of the request and the response |
| How we found it | we typed the URL | `find`, then `quote` |

**Surprised us**

- **It worked first time, with no change to the adapter.** A different
  seller implementation and a different facilitator accepted the same
  signed authorisation, with our 60-second validity and our derived nonce.
  The parts written against the official SDK and a fake facilitator held
  against software we have never seen.
- **The invoice id went through untouched.** The seller puts a fresh invoice
  id in `extra` on every 402. The adapter reads the requirements again when
  it pays and sends back the offer it chose, whole, so the id the seller
  issued at payment time is the one in the seller's own receipt. Echoing the
  seller's offer and not rebuilding it was the right call; we had not
  designed for this.
- **Picking the offer matters more with a real seller.** Four offers, two of
  them in an asset this adapter cannot pay and one on a network where the
  money is real. The adapter paid the one offer on our network in our asset
  and never looked at the price or recipient of the others. The rule would
  have refused the mainnet recipient in any case: it is a different address.
- **The seller keeps its own record of the sale.** The content ends with a
  signed receipt naming our transaction and our wallet. That is the seller
  doing for itself what our `delivery` fact does for us. Nothing here reads
  or checks it.
- **Five seconds, not one or two.** Most of the wait is on the seller's side: the
  transfer was in a block 4 s after intent. A caller with a short timeout of
  its own would have given up on a payment that was about to succeed, and
  the answer to that is still that `unknown` is not failure.
- **A new rule needs a new server.** The server reads the rule when it
  starts and cannot be handed another, by design. So "sign a rule for this
  seller" also means "stop the server". The agent's app started it again by
  itself at the next tool call, as in step 1.
- **The rule makes the choice binding.** One recipient and 1000 units in
  total: the agent could not have paid any other of the twenty sellers, or
  this one twice.

**Changed, and why**

- README: the status paragraph.

**Not changed**

Everything under `packages/`. The x402 adapter, the engine, the payment
server, the ledger format, I1 to I6 and the nonce derivation are as they
were. Every package is still `private`.

**Still open**

- One seller, one payment. Nineteen others were listed and not paid; two of
  them cannot be paid at all, because the adapter only GETs.
- Which facilitator the seller uses is known only as an address. We did not
  try to find out whose it is.
- The seller's receipt is not verified, and its 16 KiB of room in the `pay`
  answer is the only limit on what a seller can hand to an agent.
- Sellers that want query parameters or a request body. This one answered a
  bare GET; most of the others would not have much to say to one.
- No failure was tried against a third party: no kill, no empty wallet, no
  wrong recipient. Those were all done against our own seller.
- Protocol version 1 is still unsupported, and still unmet.


---

## 2026-12-05 — A flaky test suite: short timeouts on a busy machine

**Tried**

Running `npm test` to check step 2, one test failed. The next run passed.
Repeating the suite showed it failing in about one run in five.

**Happened**

Two causes, both in the x402 tests and both about time, not about the engine:

- The first test in a file sometimes ended in `failed` where `submitted` was
  expected. The seller middleware sets itself up on its first request, and
  with eight test files running side by side that first answer could take
  longer than the tests' 250 ms HTTP timeout.
- In one run four tests failed together with "no answer within 250 ms" or
  `unknown`. The machine was simply slow for a moment.

In every case the engine did what it should: no answer before signing was a
certain failure, and no answer after sending was `unknown`. The tests were
asking a local server to be faster than it always is.

**Changed, and why**

- `packages/x402/test/fakes.ts`: the test seller makes one unpaid request to
  itself before any test runs, so no test pays for the cold start.
- The x402 tests now use a 5 s HTTP timeout by default. The nine tests in
  which the seller is made to hang, where the timeout is the thing under
  test, keep 250 ms and say so (`IMPATIENT`).

No code outside the tests changed. Before any change 2 runs in 10 failed.
With only the first change 1 in 15 did. With both, 15 in a row passed.

**Still open**

The nine hang tests still make one ordinary request under the short timeout
before the hang, so a long enough stall could fail them. It has not been seen.


---

## 2026-12-05 — Step 3.1: explicit network configuration with ledger binding

First task of step 3 of the plan: everything needed for one small real
payment, with nothing signed or sent on mainnet in this step. Until now Base
Sepolia was written into the adapter's callers, the payment server, the
example scripts and the tests. The network is now a setting, and a ledger
knows which network it belongs to.

**The constants, and where each came from**

Looked up on 2026-12-05, not taken from memory. To repeat the comparison by
hand before funding a wallet, open the two pages and compare the strings
character by character with `packages/x402/src/networks.ts`.

| Value | In the code | Source, and what it says |
|---|---|---|
| Base mainnet chain ID | `8453` | Base documentation, "Connect to Base", `https://docs.base.org/get-started/connect-to-base` (the old address `docs.base.org/base-chain/quickstart/connecting-to-base` redirects there). Table "Network Details", column "Base Mainnet", row "Chain ID": `8453` |
| Base mainnet RPC endpoint | `https://mainnet.base.org` | Same table, row "RPC endpoint". The page adds: "The public RPC endpoints are free, rate limited, and best effort. They are not suitable for production apps." |
| Base Sepolia chain ID and endpoint | `84532`, `https://sepolia.base.org` | Same table, column "Base Sepolia (testnet)" |
| Block explorers | `basescan.org`, `sepolia.basescan.org` | Same table, row "Block explorer" |
| USDC on Base mainnet | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` | Circle documentation, "USDC contract addresses", `https://developers.circle.com/stablecoins/usdc-contract-addresses`. Table under "Mainnet", row "Base" |
| USDC on Base Sepolia | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` | Same page, table under "Testnet", row "Base Sepolia" |
| Signing domain, mainnet | name `USD Coin`, version `2` | Neither page states it. Read from the contract at the address above, through the endpoint above: `name()` = `USD Coin`, `version()` = `2`, `symbol()` = `USDC`, `decimals()` = `6` |
| Signing domain, Sepolia | name `USDC`, version `2` | Read the same way from the Sepolia contract: `name()` = `USDC`, `version()` = `2`, `decimals()` = `6` |

Circle's page gives the address and nothing about the token's name or
version, so the signing domain could not be cited from a document. It was
checked instead against the contract's own word: the EIP-712 domain
separator computed from (name, version, chain ID, contract address) equals
what the contract returns from `DOMAIN_SEPARATOR()`, on both networks.

| Network | `DOMAIN_SEPARATOR()` | Computed from the values in the code |
|---|---|---|
| Base mainnet | `0x02fa7265e7c5d81118673727957699e4d68f74cd74b7db77da710fe8a2c7834f` | the same |
| Base Sepolia | `0x71f17a3b2ff373b803d70a5a07c046c1a2bc8e89c09ef722fcb047abe94c9818` | the same |

By hand: on `basescan.org`, open the token contract at the mainnet address,
"Read as Proxy", and read `name`, `version`, `decimals` and
`DOMAIN_SEPARATOR`. All of this was reading. The mainnet endpoint was sent
`eth_chainId`, `eth_call` and `eth_getBlockByNumber` and nothing else.

The mainnet page of Circle's list carries its own warning, which applies to
us from here on: "The blockchains listed below store and transfer tokens
that have real financial value. When interacting with mainnet blockchains,
you should thoroughly test your code, verify all addresses, and ensure the
privacy of seed phrases and private keys."

**Tried**

Tests first, then the code, in three places.

```
node --test packages/core/test/network.test.ts     # failed: no export named 'LedgerNetworkMismatch'
node --test packages/x402/test/networks.test.ts    # failed: no export named 'NETWORKS'
node --test packages/mcp/test/server.test.ts       # 4 failed: no network in the configuration
npm test          # 165 pass (was 137)
npm run typecheck # clean
```

The core's ledger tests were written a few minutes after the code they
cover, not before it. They were then run against a copy of the last commit,
where they fail for want of the binding, and against the working tree, where
they pass.

- `@withanchor/core`: a `Network` is an identifier and a `realFunds` flag,
  and the core looks no further into it. `new Ledger(path, network)` binds
  the file. `ProviderAdapter` gained an optional `network`; the engine
  refuses to be built if the adapter's network is not the ledger's.
- `@withanchor/x402`: `networks.ts` is the list: `base-sepolia` and
  `base-mainnet`, each with its chain ID, token contract, the token's label,
  decimals and signing domain, the public endpoint and the explorer.
  `networkNamed(name)` returns one or throws. The list is frozen.
- `@withanchor/mcp`: `ANCHOR_NETWORK` chooses by name. Unset, it is
  `base-sepolia`.

**Happened**

The plan's three tests, and what they grew into:

| Case | Result |
|---|---|
| Testnet and mainnet settings load the right chain ID and token address | `base-sepolia`: 84532, `0x036C…CF7e`. `base-mainnet`: 8453, `0x8335…2913`. Checked on the list itself and again on what the payment server loads from `ANCHOR_NETWORK` |
| An unknown network is rejected at start | By name: `base`, `mainnet`, `Base-Mainnet`, `polygon`, `eip155:8453`, `8453`, a name with a space, and `constructor`, `toString`, `__proto__`. The real server process exits with `not started: unknown network "dogecoin". The networks are: base-mainnet, base-sepolia`, serves nothing and does not create its ledger. An adapter built for a chain that is not on the list (`eip155:1`, `eip155:31337`) is refused when it is built |
| A ledger created on one network refuses to open on the other | Both directions, and between two test networks. The refusal writes nothing. The real server process refuses a ledger bound to mainnet: `ledger … belongs to the network eip155:8453 and cannot be opened on eip155:84532` |

Beyond the plan's three:

- A bound ledger cannot be opened without naming a network. Otherwise the
  binding could be dodged by leaving the network out.
- The adapter refuses any token but the listed one for its network, so a
  mainnet adapter cannot be handed the test token's address or the reverse.
- An adapter on a network with real funds needs a ledger opened on that
  network. With an unbound ledger the engine is not built.
- The chain reader asks the endpoint for its chain ID before its first read.
  Asked for mainnet and answered by a test chain, every read fails with "the
  RPC endpoint answers for chain 84532, but base-mainnet is chain 8453". The
  message never names the endpoint, because an endpoint's URL can carry an
  access key. A payment recovered through a wrong endpoint stays `unknown`.
- A seller that states a signing domain other than the token's own for the
  network is declined before anything is signed.

**The decision: a ledger that names no network**

Every ledger written before today names no network. There are eight of them
in the working folder, from the live runs and the chaos runs. What should
opening one do?

- It **opens on a network without real funds, and is bound to it then**. A
  binding line is appended after the old lines. Every payment in it stays as
  it was, and an open one is recovered exactly as before. Until today every
  payment this code made was a test payment, so "no network recorded" can
  only mean a test network.
- It **never opens on a network with real funds**. The engine cannot know
  what those old payments were, and a mainnet ledger has to start empty: its
  running total is what the hard caps of the next task count.
- Opened **without a network**, as the mock demo and most tests do, it stays
  unbound and nothing is written.

Checked on copies of the eight real files: each opened on `base-sepolia`
with every payment in its recorded state (52 completed or failed payments
and 2 rejected across them), and mainnet refused each, both before and after
the binding was added. The originals were not touched.

What this does not cover: an old ledger opened on the wrong *test* network
would be bound to it. There is one test network on the list, so there is no
wrong one to choose today.

**Surprised us**

- **The signing domain is not the same on the two networks.** The same token
  is `USDC` on Base Sepolia and `USD Coin` on Base mainnet. The step 2 seller
  showed this in its offers; it is now on record from the contracts. An
  authorisation signed over the wrong name is simply invalid, so the mistake
  would not lose money, but it would look like a payment that hangs and then
  fails. The adapter signs over the listed name and declines a seller that
  states another.
- **Neither official page states the signing domain.** The plan asked for it
  from Circle's or Base's documentation. The address and the chain ID are
  there; the name and version are only in the contract. Comparing the
  computed domain separator with the contract's own is a stronger check than
  a sentence on a page would have been.
- **An endpoint for the wrong chain is a quiet way to lose track of money.**
  Recovery reads "is this nonce used?" and "what time is it?" from the chain.
  Pointed at another network, both answers are well-formed and wrong: the
  nonce is unused there, the clock runs on, and after the expiry a settled
  payment would be recorded as `failed`. Nothing stopped `RPC_URL` from
  naming such an endpoint. The chain ID check does now.
- **Leaving the network out had to be closed on purpose.** The first version
  let a bound ledger be opened without a network, for convenience in tests.
  That is the same as having no binding. The test that reads the real server
  process's ledger afterwards failed on exactly this, and was changed to name
  the network.
- **"Whether the money is real" cannot be the caller's to say.** The core is
  told a flag. The adapter takes that flag from the frozen list and never
  from an option, and the engine refuses a ledger whose flag disagrees with
  the adapter's, so a mainnet adapter cannot be run as test money by passing
  a different object.
- **The fetch tool we first used could not reach either documentation
  site.** Both pages were read in a browser instead. The Base page had moved;
  the address in the table above is where it lives now.
- **Block numbers on Base move five to the second**, on both networks: 100
  blocks in 20 seconds. Our earlier note of "about 5 per second" on Sepolia
  was right and holds for mainnet too.

**Changed, and why**

- `packages/core/src/network.ts` (new), `ledger.ts`, `provider.ts`,
  `engine.ts`: the network type, the binding and the engine's check. The
  binding is one more kind of line in the ledger, `{"seq":…,"at":…,"ledger":
  {"network":"…"}}`. It names no payment and passes through no transition.
- `packages/x402/src/networks.ts` (new): the list. `x402.ts`: the adapter is
  built only for a listed network and its token, exposes its network, and
  signs over the listed signing domain. `chain.ts`: the chain ID check, and
  `chainReaderFor(network, rpcUrl)`.
- `packages/mcp/src/config.ts`, `main.ts`: `ANCHOR_NETWORK`, and the ledger
  opened on that network. The constant that named Base Sepolia is gone.
- `examples/live/pay.ts`, `chaos.ts`: they take their constants from the
  `base-sepolia` setting by name and bind their ledgers. They cannot be
  pointed at mainnet by a setting.
- `packages/x402/test/fakes.ts`: a fake JSON-RPC endpoint on localhost, so
  the real chain reader can be tested.
- README: a section on networks. `.env.example`: the new setting.

**Not changed**

No transition was added or removed. I1 to I6 hold as before, and the nonce
derivation is untouched. Every package is still `private`. No test signs
anything for chain 8453: where a test builds an adapter for mainnet, its
signer fails the test if it is called.

**Still open**

- The default network when none is named is `base-sepolia`. The setting is
  explicit in the sense that mainnet must be named; it is not required.
- On mainnet nothing yet limits what a rule may allow. That is the next task.
- The mainnet server still takes the same wallet variable and any ledger
  path. Task 3.4 separates both.
- The public mainnet endpoint refused every `eth_getLogs` call we made with
  "request limit reached", after a burst of other reads. Whether that is a
  rate limit we tripped or a standing refusal is looked at in task 3.3,
  where the transaction-hash lookup on mainnet depends on it.


---

## 2026-12-05 — Step 3.2: hard spending caps on mainnet

Second task of step 3. A signed rule already limits what an agent may spend,
but a rule is written by a person and a person can write `1000` where `1`
was meant. On a network with real funds there are now two limits no rule can
loosen: 0.10 USDC for one payment and 2.00 USDC for all of them.

**Tried**

Tests first, then the code.

```
node --test packages/core/test/caps.test.ts    # failed: no export named 'HARD_CAPS'
node --test packages/mcp/test/server.test.ts   # the new mainnet cases failed: the payment reached the signer
npm test          # 181 pass (was 165)
npm run typecheck # clean
```

- `packages/core/src/caps.ts` holds the numbers as a frozen constant, by
  asset label, in the asset's smallest unit: `USDC`, 6 decimals, `100000`
  per payment, `2000000` in total.
- The engine asks `checkHardCaps` before it asks the rule. A refusal is an
  ordinary `rejected` payment with the reason in the ledger. The caps apply
  when the ledger's network says its funds are real, and never otherwise.
- The payment server says the caps in its log at start on such a network.

**Happened**

The plan's four tests:

| Case | Result |
|---|---|
| On mainnet a payment above 0.10 is rejected even when the rule allows it | A rule allowing 50 USDC per payment and 1000 in total: 0.100001 is `rejected` with "amount is above the hard cap of 0.1 USDC per payment", the provider is never called. Exactly 0.10 goes through |
| On mainnet the payment that would pass 2.00 in total is rejected | Twenty payments of 0.10 complete; the twenty-first is `rejected` with "amount would pass the hard cap of 2 USDC in total", whether it is another 0.10 or one smallest unit |
| On testnet the caps do not apply | The same rule on a network without real funds, and on a ledger that names no network: 5.00 in one payment and 30.00 in total complete |
| No setting or environment variable changes the caps | The constant is frozen, so assigning to it throws. Seventeen likely environment variable names, each set to `off`, `false`, `0`, a large number and `test`, change nothing. Extra options handed to the engine, extra fields in a signed rule, and a `maxAmount` far above the cap in the request change nothing. A last test reads the core's source files and finds no use of the environment or the command line anywhere in them |

Beyond the plan's four:

- The total counts **every payment in the ledger that may have moved
  money**, under any rule and for any agent. A payment whose outcome is
  `unknown` counts until the chain says it failed. Two rules of 2.00 each do
  not make 4.00.
- The total **survives a restart**, because it is counted from the ledger
  and held nowhere else.
- **Two payments started at the same moment** cannot pass the total
  together: one is rejected.
- A **price that came from a quote** is capped like any other. A seller
  cannot ask the engine past the cap.
- An **asset with no cap listed is refused outright** where funds are real.
  A limit in smallest units means nothing until the decimals are known, so
  an unlisted asset is not "uncapped", it is unpayable.
- The **rule still applies below the caps**. A rule that allows 0.05 refuses
  0.06 as before.

At the payment server, through the real `quote` and `pay` tools and the real
x402 adapter, against a local seller that states prices for chain 8453:

| Case | Result |
|---|---|
| A 0.50 USDC price on mainnet, rule allows 5.00 | `pay` answers `rejected`, reason "amount is above the hard cap of 0.1 USDC per payment on eip155:8453". The signer was not called |
| A 0.05 USDC price on mainnet, ledger already holding 1.96 | `rejected`, "would pass the hard cap of 2 USDC in total on eip155:8453 (1.96 USDC already counted)". The signer was not called |
| The `pay` tool given a maximum of 1000000, under a rule with no practical limit | Same refusal. A caller's maximum is a ceiling of its own, not a lift |
| The `pay` tool given extra fields (`hard_caps`, `max_per_payment`, `network`, `caps`, `real_funds`) | "Invalid input: this tool takes only url and max_amount". Nothing reaches the ledger |
| Ten likely environment variable names, set while the server's settings are loaded | The loaded settings are identical with and without them, and the payment is refused the same |
| The same 0.50 price on the test network | Paid and `completed`, as before |

The 1.96 in the second case was written into the ledger by hand, as
completed payments, so that no test had to sign anything for mainnet to get
there. In every mainnet case the wallet handed to the server is one whose
signing function counts its calls and then throws; the count stayed at zero.

**Surprised us**

- **"Mainnet only" had to be said in the core without the word mainnet.**
  The core knows a network as an identifier and one flag, `realFunds`. The
  caps hang on that flag. The flag comes from the frozen network list in the
  x402 package and from the ledger's own binding, never from an option, so a
  caller cannot switch the caps off by describing mainnet as test money: the
  engine is not built if the adapter and the ledger disagree.
- **The caps are keyed by the asset's label, and a label is only a word.**
  `USDC` in a request means whatever the adapter pays with. What ties the
  label to the real token is task 3.1: the adapter refuses any contract but
  the listed one for its network. Without that, a cap "on USDC" would be a
  cap on a name.
- **The total is only as lasting as the ledger file.** The caps count the
  ledger. A second, empty ledger on the same network would start again at
  zero. Nothing stops that yet. Task 3.4 gives mainnet one fixed ledger file
  so that 2.00 means 2.00.
- **The order of the checks is visible to the agent.** The cap is checked
  before the rule, so on mainnet an agent asking for too much hears about
  the cap and not about its rule. That seemed the more useful answer: the
  cap is the limit nobody can change.
- **A test problem that looked like a payment problem.** The new server
  tests failed with "could not read payment requirements: fetch failed" only
  in the full run. The cause was the order of the tests: three tests start a
  real server process and block the test process while they wait, and the
  local seller's open connections went stale meanwhile. The cap tests now
  run before those. Nothing in the engine was involved.

**Changed, and why**

- `packages/core/src/caps.ts` (new): the constant, `checkHardCaps` and
  `hardCapFor`. `engine.ts`: one check, before the rule. `index.ts`: the
  export.
- `packages/core/test/caps.test.ts` (new): twelve tests, on made-up
  networks and the mock provider.
- `packages/mcp/src/main.ts`: the caps in the start-up log on a network
  with real funds. `packages/mcp/test/server.test.ts`: four tests through
  the tools, and three more prices on the local seller.
- README: "Hard caps where funds are real".

**Not changed**

No transition was added or removed. A cap refusal is the existing move from
`created` to `rejected`, the same one a rule's refusal makes. I1 to I6 hold
as before; the nonce derivation is untouched. A payment that might have
moved money still counts against the rule's budget, and now also against the
total. No test signs anything for chain 8453.

**Still open**

- One ledger per network with real funds is assumed, not enforced. Task 3.4.
- The caps are for this prototype's first real payments. They are not a
  feature and there is no plan to make them configurable.
- Chain reads on mainnet still use the latest block. That is the next task.


---

## 2026-12-05 — Step 3.3: finalised reads for recovery on mainnet

Third task of step 3. Recovery decides what happened to a payment by
reading the chain. Until now it read the latest block, which on a real
network can still be reorganised away. On mainnet it now reads the finalised
block and nothing newer.

**Tried**

Tests first, then the code.

```
node --test packages/x402/test/finalised.test.ts   # 9 of 10 failed: no readAt setting, the reader asked for "latest"
npm test          # 192 pass (was 181)
npm run typecheck # clean
```

- Each network setting gained `readAt`: `finalized` for `base-mainnet`,
  `latest` for `base-sepolia`. It is part of the frozen list. The reader
  for a network takes it from there and offers no option to change it.
- With `finalized`, the reader fetches the block by that tag and then reads
  everything at that block's number: the nonce's state, the time, and the
  upper end of the log search.
- The payment server, on a network with real funds, asks the endpoint for
  its chain ID and its finalised block before it serves, and does not start
  if either fails.

**Does the RPC support it?**

Yes. Asked on 2026-12-05 through the reader itself, against the public
endpoint Base documents (`https://mainnet.base.org`). Reads only, no key
loaded:

| Asked | Answered |
|---|---|
| The reader's own check: chain ID, then the block tagged `finalized` | Passed: chain 8453, and a finalised block was returned |
| `latest` minus `finalized` | 4820 blocks, 964 s. Earlier the same day: 4884 blocks, 977 s |
| `latest` minus `safe` | 108 blocks, 22 s. Earlier: 191 blocks, 38 s |
| `authorizationState` at the finalised block's number, for an address and nonce nobody has used | `false`, as it should be |
| `eth_getLogs` | Refused every time. See below |

So on Base mainnet the finalised block trails the head by about 16
minutes. A minute later the finalised block number had not moved at all
while the head had: it advances in steps, not block by block, so the lag
swings by a few minutes around that figure.

**Happened**

The plan's two tests:

| Case | Result |
|---|---|
| On mainnet the chain reader requests the finalised block | For all three kinds of read, the only block the fake endpoint was asked for by name was `finalized`; nothing above the finalised block's number was read; the head (`eth_blockNumber`) was never asked for. On the test network the same reads ask for `latest`, as before |
| A transfer seen only in a newer block is not yet treated as completed | Finalised block 900, transfer in block 950, head 1000. A reader of the latest block says the nonce is used. The mainnet reader says it is not, the adapter answers "not found", and recovery leaves the payment `unknown`. With the finalised block at 949, still `unknown`. At 950: `completed`, verified, and the transaction hash recorded |

Beyond the plan's two:

- **Expiry is judged at the finalised block too.** With the head 1100 s
  past the intent and the finalised block not yet past the expiry, an unused
  nonce leaves the payment `unknown`. It becomes `failed` only when a
  finalised block is stamped past the expiry and its margin. Reading the
  time from the head and the nonce from the finalised block would have
  called a payment failed that could still settle in between.
- **A transfer that landed before the expiry is found however late
  recovery looks.** Finalised block far past the expiry, nonce used inside
  the validity: `completed`, not `failed`.
- **An endpoint with no finalised block decides nothing.** Every read
  fails, the reader does not fall back to `latest`, and the payment stays
  `unknown`.
- **The reader never goes back in time.** See the first surprise below.
- **The block read is not the caller's choice.** An option naming `latest`
  is ignored by the mainnet reader, and the setting is frozen.
- **The real server process on mainnet**, against the fake endpoint: it
  starts when the endpoint is chain 8453 with a finalised block, logs the
  caps and the check, and makes only `eth_chainId` and
  `eth_getBlockByNumber finalized` requests. It exits with "not started"
  when the endpoint has no finalised block, when it answers for chain 84532,
  and when nothing answers. The refusal never contains the endpoint's URL.
  Nothing was signed: the ledger was empty and the process's input ended at
  once.

**Surprised us**

- **"Finalised" is not one block across an endpoint's nodes.** A public
  endpoint spreads requests over several nodes, and the finalised block
  moves in steps of minutes. One node can have taken the step while another
  has not. Recovery reads the nonce, then the time, then the nonce again. If
  the time came from the node ahead and the second nonce read from the node
  behind, a transfer between their two finalised blocks would be missed, and
  past the expiry the payment would be called `failed` although it settled.
  So the reader pins every read to a block number, keeps the highest block
  it has seen, and never reads below it. A node asked for a block it does
  not have fails the read, and a failed read leaves the payment `unknown`.
  This was found by thinking, not by observing it; there is a test for it.
- **The public mainnet endpoint refuses `eth_getLogs` outright.** Every
  call came back HTTP 429, "request limit reached": one block, one block by
  hash, ten blocks, two hundred, three seconds apart, with ordinary reads
  before and after answering normally. On Base Sepolia the public endpoint
  serves logs 200 blocks at a time. On mainnet this means the transaction
  hash of a completed payment cannot be looked up through the default
  endpoint. Completion itself does not depend on it: it is read from the
  nonce's state, which works. The engine already treats a failed hash
  lookup as "complete, reference unknown" and tries again after a restart.
  To get hashes on mainnet, `RPC_URL` has to name an endpoint that serves
  logs.
- **Sixteen minutes changes how a payment feels.** On the test network a
  payment went from `submitted` to `completed` within seconds. On mainnet
  the seller's answer still arrives at once and the content with it, but
  the chain's confirmation comes about a quarter of an hour later. A payment
  whose answer was lost sits in `unknown` for that long, counted against the
  rule's budget and the hard caps, and one that never settled is `failed`
  only after the expiry plus that lag. Nothing is wrong in any of this; it
  is what "confirmed" costs.
- **`safe` would be much faster and was not chosen.** The `safe` block
  trailed the head by 22 to 38 s. The plan says finalised, and for the first
  real payments the slower, stronger answer is the right one.
- **Leaving the process the quick way crashed it.** The new server test
  ended the process moments after a chain read, and Node on Windows aborted
  inside `process.exit` with an internal assertion, losing the exit code.
  The ledger was already closed, so nothing was at risk, but a refusal to
  start has to exit with 1, not with a crash. The server now sets its exit
  code and lets the process run out of work, with a timer as the backstop.

**Changed, and why**

- `packages/x402/src/networks.ts`: `readAt` on each network.
- `packages/x402/src/chain.ts`: reads at the finalised block when the
  network says so, pinned to one block number and never going backwards;
  `check()`; `BlockNotReadable`. The `latest` path is the code that ran on
  Base Sepolia, unchanged.
- `packages/x402/test/finalised.test.ts` (new): ten tests against the fake
  endpoint.
- `packages/mcp/src/main.ts`: the check before serving on a network with
  real funds, and the way the process ends. `packages/mcp/test/
  server.test.ts`: the real process on mainnet against the fake endpoint.
- README: "Finalised reads where funds are real", and the limits.

**Not changed**

Recovery still only reads. No transition was added or removed, I1 to I6
hold as before, and the nonce derivation is untouched. I5 is, if anything,
stricter on mainnet: a `verified` event now needs a finalised block behind
it. No test signs anything for chain 8453; every mainnet payment in these
tests was written into a ledger by hand.

**Still open**

- Finalised reads have been tested against a fake endpoint and read from
  the real one, but have never decided a real payment.
- The transaction hash on mainnet needs an endpoint that serves logs.
- The server on mainnet still takes the same wallet variable and any
  ledger path. That is the next task.


---

## 2026-12-05 — Step 3.4: separate mainnet environment, ledger and wallet script

Fourth task of step 3. Until now a mainnet server would have read the same
wallet variable as the test server and any ledger path it was given. Mainnet
now has an env file, a wallet variable and a ledger of its own, and a script
that makes its wallet without showing the key.

**No mainnet wallet exists yet.** The script was written and run against
temporary files only. The real `.env.mainnet` has not been created; that
waits for the developer's go-ahead, or for them to run the script
themselves.

**Tried**

Tests first, then the code.

```
node --test packages/mcp/test/mainnet-files.test.ts   # failed: no export named 'HOME'
npm test          # 200 pass (was 192)
npm run typecheck # clean
```

- `EVM_PRIVATE_KEY_MAINNET` is the mainnet wallet's variable. The test
  wallet's stays `EVM_PRIVATE_KEY`. A server does not start with the other
  network's variable set.
- On mainnet the ledger is always `mainnet.ledger.jsonl` at the root of the
  repository. `LEDGER_PATH` is refused there.
- `examples/live/new-mainnet-wallet.ts`, also `npm run wallet:mainnet`:
  generates a key, writes it to `.env.mainnet` (or a file it is given), and
  prints the address.
- `.gitignore` names `.env.mainnet` and `mainnet.ledger.jsonl` outright.
  Both were already matched by `.env.*` and `*.ledger.jsonl`.

**Happened**

The plan's three tests:

| Case | Result |
|---|---|
| The script output contains an address and no key | Standard output is one address. Nothing shaped like a key (64 hex digits) is in standard output or standard error. The key is in the file under `EVM_PRIVATE_KEY_MAINNET`, and it is the key of the printed address |
| Both files are ignored by git | `git check-ignore` says so for `.env.mainnet` and `mainnet.ledger.jsonl`, and says the opposite for `README.md` and `.env.example`, so the check can tell the difference. Both names are in `.gitignore` as written lines, and neither file is tracked |
| The server refuses to start on mainnet using the testnet env file | The real server, started with `--env-file` on a test env file and mainnet asked for: exit 1, "not started: EVM_PRIVATE_KEY is set. That is the test wallet's variable…", nothing served, no ledger made. The same file alone starts a test-network server as before |

Beyond the plan's three:

- The refusal holds when the network is written **into** the test env file,
  and when **both** env files are loaded at once, on either network.
- **A mainnet env file on the test network is refused too**:
  "EVM_PRIVATE_KEY_MAINNET is set". A mainnet key has no business in a test
  process.
- The mainnet wallet is read **only** from its own variable. With only the
  test variable present, a mainnet wallet is not made from it.
- **`LEDGER_PATH` on mainnet stops the server**, whatever it names, and no
  file is created. On the test network a ledger may not be called
  `mainnet.ledger.jsonl`.
- The script **never replaces a wallet**: a second run on the same file
  exits 1 and leaves the file byte for byte as it was. It refuses a file
  that holds `EVM_PRIVATE_KEY` or names another network, and it refuses a
  file **git is not ignoring**: in a fresh git repository with no ignore
  rule it writes nothing; with the rule it writes.
- A file that exists without a wallet keeps its lines and gains the key.
- The real server process on mainnet, against a fake endpoint, with its
  ledger kept in a temporary folder: it starts, its ledger is the one fixed
  file, bound to `eip155:8453` and empty, it starts again on it, and the
  log names the wallet's address and never the key.
- No refusal message quotes a key. Each is checked against the key that
  was in the environment and against the shape of a key.
- The last test in the file checks that the real `.env.mainnet` and the
  real `mainnet.ledger.jsonl` were neither created nor changed by the run.

**Surprised us**

- **A path setting was a way around the hard caps.** The 2.00 total is
  counted from the ledger. `LEDGER_PATH` could name a new, empty file, and
  the total would start again. Task 3.2's tests could not see this: they
  showed that no setting changes the numbers, and this one changes what the
  numbers are counted over. On mainnet the ledger is therefore not a
  setting at all.
- **"Not a setting" needed a fixed place, and tests must never open it.**
  The mainnet ledger sits at the root of the repository, found from the
  code's own location, not from the working directory or the environment.
  But a test that started the real entry point on mainnet would then open
  the real mainnet ledger, and after step 4 that file will hold real
  payments. A test recovering those against a fake chain could record a
  wrong outcome. So the entry point is two lines that say where the ledger
  lives, the server is a function that is told, and the mainnet process
  test runs the same function from an entry of its own with a temporary
  folder. Where the ledger lives is passed in code; there is still no
  setting for it.
- **Deleting the file still resets the total.** Nothing in the code can
  stop a person removing `mainnet.ledger.jsonl`. The caps hold against a
  rule, a setting and a tool input. They do not hold against someone
  editing the code or deleting the ledger, and the notes should not claim
  they do.
- **One variable name would not have been enough.** The first thought was
  to keep `EVM_PRIVATE_KEY` and tell the files apart some other way. But
  the server never sees a file, only an environment, and
  `ANCHOR_NETWORK=base-mainnet` on the command line overrides what the file
  says. The variable's name is the only thing that travels with the key and
  says which network it is for.
- **The script checks git itself.** A key written to a file git can see is
  one `git add -A` from being published. The ignore rules cover the default
  name, but the script also takes any path, so it asks git before writing.

**Changed, and why**

- `packages/mcp/src/config.ts`: the two wallet variables and the refusals;
  the mainnet ledger's fixed name and place; `walletFromEnv` takes the
  network.
- `packages/mcp/src/serve.ts` (new): the server from start to end, moved
  out of `main.ts` unchanged apart from taking its settings and the
  ledger's home as arguments. `main.ts` is now the entry point only.
- `examples/live/new-mainnet-wallet.ts` (new), and `npm run wallet:mainnet`.
- `packages/mcp/test/mainnet-files.test.ts` (new): nine tests. The mainnet
  process test from task 3.3 moved here from `server.test.ts`.
- `.gitignore`, `.env.example`, README ("Mainnet has its own files").

**Not changed**

No transition was added or removed, I1 to I6 hold as before, and the nonce
derivation is untouched. The test network's server reads the same variables
as before and the registered one needs no change. Nothing was signed or sent
on mainnet, and no mainnet key exists.

**Still open**

- The real `.env.mainnet` is not made. Run `npm run wallet:mainnet` when
  ready; it prints the address to fund.
- A mainnet rule has to be signed before the server will start on mainnet:
  `POLICY_FILE` and `POLICY_PUBLIC_KEY_FILE` in `.env.mainnet`.
- The key in `.env.mainnet` is a plain line in a file on one disk. That is
  acceptable for a wallet holding two dollars and for nothing larger.


---

## 2026-12-05 — Step 3.5: three mainnet quotes, nothing signed

Last task of step 3. Three real x402 services on Base mainnet were asked
their price. Nothing was signed, nothing was sent, and no mainnet wallet
exists.

**Tried**

`examples/live/find.ts` gained `--network`, and now asks its quotes through
the same adapter that pays, built with a signer that only counts its calls
and throws, and a chain reader that throws if read. It stops at once if
either wallet variable is set in its environment.

```
npm run find -- --network base-mainnet --max 0.05 --limit 20 --quote
```

The directory is the Coinbase Developer Platform discovery search, the same
one step 2 used on the test network. It was asked for services on
`eip155:8453` in the listed USDC contract, and the price filter was applied
here. It sent 20 entries and said it has more. Each of the 20 was then sent
one unpaid GET.

| Of the 20 listed | Count |
|---|---|
| Listed as paid by GET, and priced now | 12 |
| Listed as paid by GET, did not answer | 1 |
| Listed as paid with POST, answered our GET with a price | 2 |
| Listed as paid with POST, answered our GET without asking for payment (HTTP 404 or 405) | 4 |
| Listed as paid with POST, did not answer | 1 |

This adapter pays with GET only, so the seven POST listings are not for it.

No seller asked a different price or recipient from its listing.

**The three**

Chosen from three different sellers, each paid by GET, each far under 0.05
USDC. Quoted again one by one at 12:14 UTC, with the same answers:

| | Service | Price | Recipient | Protocol |
|---|---|---|---|---|
| 1 | `https://x402.tbs-digital.com/weather/current` | 0.002 USDC | `0xd6fCE15298Fc9D60f867d9455D497177Da9BFB0a` | x402 version 2, `exact`, `eip155:8453` |
| 2 | `https://www.api-xpay.com/x402/time` | 0.005 USDC | `0x589a2314a2E05F45e40C4823Da3Ba58D421dB3d8` | x402 version 2, `exact`, `eip155:8453` |
| 3 | `https://pro-api.coingecko.com/api/v3/x402/onchain/search/pools` | 0.005 USDC | `0x110cdBba7FE6434Ec4CE3464CC523942ad6Fb784` | x402 version 2, `exact`, `eip155:8453` |

What each says it sells, in the seller's own words, cut short and not
checked: 1 a current weather report by city or coordinates; 2 the server's
time in UTC; 3 a search of onchain DEX pools and tokens.

For all three:

- The token asked for is `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`, the
  USDC contract from Circle's page (step 3.1).
- The signing domain the seller states is `USD Coin`, version `2`, the
  contract's own. The adapter would not decline them for that.
- The unpaid request was answered with HTTP 402.
- None declares the payment-identifier extension.
- The time a payment may take, as stated: 300 s for the first, 60 s for the
  other two.
- All three prices are under the hard cap of 0.10 per payment. The three
  together come to 0.012 USDC.

A fourth was quoted as a spare: `https://api.agents-trust.com/recommend`,
0.01 USDC to `0x96368628b679a459FE69815bacCa5CB0232AC397`, version 2, same
token and signing domain, 300 s.

**The signer was not called, and no transaction exists**

- The script printed: "signed: nothing. The signer was called 0 time(s) and
  the chain was read 0 time(s)". Had either count been above zero it would
  have exited with an error; it exited 0, both for the run of 20 and for the
  three quoted again.
- No key was loaded. The script reads no env file, and it does not start
  with `EVM_PRIVATE_KEY` or `EVM_PRIVATE_KEY_MAINNET` set. It was run with
  neither.
- No mainnet wallet exists to have sent anything. `.env.mainnet` has not
  been created, and neither has `mainnet.ledger.jsonl`; both were checked
  absent after the quotes.
- The address the adapter was built around is the zero address, which no
  key signs for.
- A quote is one HTTP GET with no payment header. The requests carried
  nothing beyond the URL.

**Surprised us**

- **Mainnet has real services at a fraction of a cent.** On the test
  network the directory mostly listed demos. Here 20 services at 0.05 USDC
  or less came back from one question, most at half a cent or less, and
  the directory has more.
- **Every seller that answered stated the right signing domain.** After
  3.1 the worry was that sellers might state the test network's name for the
  token. All four quoted in detail state `USD Coin`, version `2`.
- **A third of the listings want POST.** Seven of 20 are listed as paid
  with POST, which this adapter cannot do. Two of them answer a GET with a
  price anyway; paying that way would buy whatever their GET returns, which
  may be nothing. They were left out of the three.
- **Some listed services execute things.** Two listings sell the sending
  of coins or tokens on the buyer's behalf. A price under the cap says
  nothing about what a service does once paid. The three chosen only
  return information.
- **The directory failed once.** The first run ended with "discovery
  unavailable: could not reach the discovery service". A minute later it
  answered. As designed, that was a message and an exit, and nothing else
  depends on the directory.
- **Two of the three will need a question.** The weather service and the
  pool search take query parameters. The unpaid request does not need
  them, but a paid request without them may pay for an error page. The time
  service takes none, which makes it the simplest first payment.

**Changed, and why**

- `examples/live/find.ts`: `--network`, the refusal to run with a key, and
  the counting signer. README: one sentence on it.

**Not changed**

No payment code changed in this task. I1 to I6 hold as before and the nonce
derivation is untouched.

**Where step 3 stops**

Everything a first real payment needs is in place and none of it has been
used: the network is a setting and a ledger is bound to it; the caps are
0.10 per payment and 2.00 in total; recovery on mainnet reads finalised
blocks; mainnet has its own env file, wallet variable and ledger; and three
services are quoted. Still to be done by a person before step 4:

1. Make the wallet: `npm run wallet:mainnet`. It prints the address.
2. Compare the USDC contract address by hand with Circle's page (step 3.1
   says which page and which row), then send the wallet a small amount of
   USDC on Base. No ETH is needed: the seller's facilitator pays the gas.
3. Choose one of the three services.
4. Sign a mainnet rule for that service's recipient and put its path in
   `.env.mainnet`.

One thing the project's own rules still say is "test networks and test
wallets only". That is true of everything up to here and will not be true
of step 4. It has to be changed on purpose, by the developer, before that
step starts.
## 2026-12-06 — More networks with real funds: Arbitrum, Optimism, Avalanche, Polygon, Ethereum

Not a step of the plan. Step 3 left one network with real funds, Base
mainnet, and the wallet for it could not be funded at the time. So the list of networks grew by five,
to give more than one way in. **Nothing was signed and nothing was sent on
any network.** Every contact with a chain below is a read, and every contact
with a seller is an unpaid request.

**What was built**

- Five more entries in the fixed list in `packages/x402/src/networks.ts`:
  `arbitrum-one`, `optimism`, `avalanche`, `polygon`, `ethereum`. All are
  networks with real funds, all pay in USDC as Circle issues it there, and
  all read the chain at the finalised block.
- Each network with real funds has a ledger of its own,
  `<network name>.ledger.jsonl` at the root of the repository. Base mainnet's
  is now `base-mainnet.ledger.jsonl` (it was `mainnet.ledger.jsonl`; no such
  file had been made yet).
- **The 2.00 total is one total across all six.** Before every payment a
  server reads the other five ledgers from disk and adds what they hold.
- One wallet variable, `EVM_PRIVATE_KEY_MAINNET`, serves all six. An address
  is the same on each.
- A log span per network, because two public endpoints refuse more than 100
  blocks in one question.

**Why the total had to change**

With a ledger per network and the caps counted per ledger, as step 3.2 left
them, `ANCHOR_NETWORK` would have become a setting that starts the total
again: 2.00 on each of six networks, 12.00 in all. Step 3.4 refused
`LEDGER_PATH` on mainnet for exactly that reason. One shared ledger is not
possible, since a ledger belongs to one network (step 3.1). So each network
keeps its ledger, and the count takes in the others.

**Where each value came from** (all looked up on 2026-12-06)

| What | Source |
|---|---|
| Token addresses | Circle, "USDC contract addresses", `https://developers.circle.com/stablecoins/usdc-contract-addresses`, the table under "Mainnet", rows Arbitrum, Avalanche C-Chain, Ethereum, OP Mainnet and Polygon PoS |
| Arbitrum One: chain ID 42161, `https://arb1.arbitrum.io/rpc` | Arbitrum's documentation, `https://docs.arbitrum.io/chain-info` |
| OP Mainnet: chain ID 10, `https://mainnet.optimism.io` | Optimism's documentation, `https://docs.optimism.io/op-mainnet/network-information/connecting-to-op` |
| Avalanche C-Chain: chain ID 43114, `https://api.avax.network/ext/bc/C/rpc` | Avalanche's documentation, `https://build.avax.network/docs/rpcs/c-chain`. The same page says the `finalized` tag is the last settled block |
| Polygon PoS: chain ID 137, `https://polygon.drpc.org` | Polygon's documentation, `https://docs.polygon.technology/pos/reference/rpc-endpoints` |
| Ethereum: chain ID 1 | ethereum.org, "JSON-RPC API", which lists "1: Ethereum Mainnet" |
| Ethereum: `https://ethereum-rpc.publicnode.com` | Not from Ethereum's documentation, which names no endpoint. A third party's public endpoint, chosen because it answered every read below |
| Signing domain and decimals | Read from each contract: `name()`, `version()`, `decimals()`, `symbol()` |
| Explorer addresses | The explorer Circle's table links for each row |

| Network | Token contract | `name()` / `version()` | `DOMAIN_SEPARATOR()` |
|---|---|---|---|
| `arbitrum-one` | `0xaf88d065e77c8cC2239327C5EDb3A432268e5831` | `USD Coin` / `2` | `0x08d11903…5112c78` |
| `optimism` | `0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85` | `USD Coin` / `2` | `0x26d9c34b…9b1f933f` |
| `avalanche` | `0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E` | `USD Coin` / `2` | `0xbbea2003…0e77f7b3` |
| `polygon` | `0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359` | `USD Coin` / `2` | `0xcaa2ce1a…985be2ca` |
| `ethereum` | `0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48` | `USD Coin` / `2` | `0x06c37168…41cae335` |

For each, the EIP-712 separator computed from the name, the version, the
chain ID and the address equals the one the contract gives. The full values
are in `packages/x402/test/networks.test.ts`, where the same computation
runs offline for all seven networks, so a slip in any of the four shows
without a network. Each contract also answers `authorizationState`, which
is the EIP-3009 read this adapter depends on.

A third source agrees on all five addresses: the table inside the x402
project's own seller package, `@x402/evm` 2.33.0, as installed here.

To check one again by hand: open Circle's page, find the row, compare the
address character by character with the table above; then open that
network's explorer, look up the address, and read `name`, `version` and
`DOMAIN_SEPARATOR` under "Read contract".

**Not added: BNB Smart Chain.** The public directory lists sellers there,
but the USDC on that chain has 18 decimals, is not issued by Circle, and has
no `authorizationState`: it cannot be paid by signed authorisation, which is
the only way this adapter pays. USDC sent to a wallet on that chain is not
lost, but nothing here can use it or move it.

**What was read from each chain**

Through each listed public endpoint, with the repository's own chain reader:

| Network | Right chain, `finalized` readable | Finalised block behind the clock | Nonce state at the finalised block | A real settlement found by its nonce |
|---|---|---|---|---|
| `base-mainnet` | yes | 1111 s | read | logs refused, as in step 3.3 |
| `arbitrum-one` | yes | 1098 s, 1142 s | read | yes, 8.6 s |
| `optimism` | yes | 1277 s, 1198 s | read | yes, 2.2 s |
| `avalanche` | yes | 5 s | read | yes, 3.7 s |
| `polygon` | yes | 5 s, 3 s | read | yes, 3.0 s |
| `ethereum` | yes | 1121 s, 1137 s | read | yes, 2.4 s |

The last column: an `AuthorizationUsed` event was taken from a finalised
block, and the reader was asked to find it knowing only the authoriser, the
nonce and a time window like a payment's. It returned the same transaction
on all five, and `authorizationState` for that nonce was true at the
finalised block.

Log spans, asked of each endpoint: Arbitrum and Ethereum answered 1000
blocks; Optimism answered 100 and called 1000 unfiltered blocks too large;
Avalanche refuses more than 100; Polygon's refuses more than 100 without a
paid plan. The settings are 200, 200, 100, 100, 200.

**What was tested**

| Claim | How |
|---|---|
| Each added network loads the right chain ID and token | Literal values for all five, by name and by id, and again on what the payment server loads from `ANCHOR_NETWORK` |
| The list is exactly seven, one of them a test network, and no two share an id, a chain ID, a token address or an endpoint | On the list itself |
| A wrong constant shows offline | The separator computed from each setting equals the one read from its contract |
| An unknown network is still refused | `bsc`, `bnb`, `arbitrum`, `Ethereum`, `solana`, `1` and the rest; the message lists the seven |
| The adapter takes each network's own token and no other network's | Every pair |
| Logs are asked for in spans the endpoint allows | Against a local fake endpoint: spans of exactly the setting, never wider, and nothing read past the finalised block |
| Every network with real funds has its own ledger, takes the mainnet wallet variable and refuses the test wallet's | All six, through the server's settings loader |
| `LEDGER_PATH` is refused on all six, and a test network cannot take any of their ledger names | Same |
| Every such ledger is git-ignored, by name | `git check-ignore`, the lines of `.gitignore`, and `git ls-files` |
| The caps are the same on all six, and nothing is signed for a payment they refuse | A hand-written seller that prices on whichever network is asked; a signer that counts and throws. Above 0.10: refused. Past 2.00 with 1.96 in the ledger: refused. A seller on another network: not paid |
| **Choosing another network does not start the total again** | 1.96 written by hand into the Base mainnet ledger; a server on each of the other five, with its own ledger empty, refuses 0.05: "1.96 USDC already counted, 1.96 USDC of it in other ledgers" |
| The other ledgers are read before every payment, not once | A payment written into another ledger while the engine runs is counted by the next payment |
| A ledger that cannot be counted stops payments | A ledger under one network's name bound to another: the payment is rejected, "the hard cap total could not be counted", nothing signed. The real server process does not start, and opens no ledger of its own |
| Counting elsewhere only tightens | Failed and rejected payments elsewhere do not count; a forged negative or malformed amount is refused, not subtracted; with nothing elsewhere the caps are what they were |
| Reading a ledger writes nothing | A ledger read through `Ledger.read` is byte for byte what it was; a missing one is not created; an empty one is not bound |
| The real process on another network | Started on `arbitrum-one` against a fake endpoint, in a temporary folder: its own ledger bound to that network, the caps in its log, "1.96 USDC of it is counted on the others so far", the Base ledger beside it unchanged, only reads sent |
| The wallet script keeps a file that names another network with real funds, and refuses one that names an unknown network | Each of the six names; `dogecoin` |
| None of this touched the real files | The real `.env.mainnet` and all six real ledger names are stamped before and after |

`npm test`: 218 pass (200 before). `npm run typecheck`: clean. No test
signs for a network with real funds.

**Quotes on each network, nothing signed**

```
npm run find -- --network <name> --max 0.05 --limit 20 --quote
```

run with no key in the environment, for each of the five. Each run ended
with "The signer was called 0 time(s) and the chain was read 0 time(s)".

| Network | Listed at 0.05 USDC or less | Priced when asked | Not priced |
|---|---|---|---|
| `arbitrum-one` | 20 | 19 | 1 did not answer |
| `optimism` | 19 | 19 | |
| `avalanche` | 19 | 18 | 1 did not ask for payment (HTTP 405) |
| `polygon` | 20 | 19 | 1 did not answer |
| `ethereum` | 19 | 19 | |

The first two priced services on each network were then quoted once more
and their stated signing domain read (07:41 UTC):

| Network | Service | Price | Recipient | Signing domain stated |
|---|---|---|---|---|
| `arbitrum-one` | `https://api.bitrefill.com/x402/gift-cards/search` | 0.002 | `0x480CD46E6faDe651a0437DeaddA53D5c8e7D846A` | the contract's |
| `arbitrum-one` | `https://x402tap.com/api/weather` | 0.01 | `0xB810B599bc730Aa85800BABe7f5d160524322C86` | the contract's |
| `optimism` | `https://x402.asterpay.io/v1/agent/deep-analysis/:address` | 0.015 | `0xd5f8481D8F25d3966d2010DBf9B47fFbdf745A9E` | the contract's |
| `optimism` | `https://x402.asterpay.io/v1/crypto/wallet-score/:address` | 0.015 | same | the contract's |
| `avalanche` | `https://x402-doctor.fizzl.eu/api/v1/preflight` | 0.001 | `0x6B0F4651eD42893ab58139938175E4a69f175F25` | the contract's |
| `avalanche` | `https://cloud.trycorpus.ai/v1/index/fixing` | 0.01 | `0x4DfBc274fD84b67DfcB4B01A188c37aD28177a95` | **another**: `GatewayWalletBatched`, version `1` |
| `polygon` | `https://pro-api.coingecko.com/api/v3/x402/onchain/search/pools` | 0.005 | `0x110cdBba7FE6434Ec4CE3464CC523942ad6Fb784` | the contract's |
| `polygon` | `https://www.blockchainiq.co/api/x402/v1/brief` | 0.01 | `0x617dA9383fbA67e86137BC4924b8b7E400fB7C9e` | the contract's |
| `ethereum` | `https://x402.asterpay.io/v1/agent/deep-analysis/:address` | 0.015 | `0xd5f8481D8F25d3966d2010DBf9B47fFbdf745A9E` | the contract's |
| `ethereum` | `https://x402.asterpay.io/v1/crypto/wallet-score/:address` | 0.015 | same | the contract's |

Every one names the listed token on its network. This is a sample of what
answered, not a choice of what to pay: none of these was looked into beyond
its price.

**Surprised us**

- **One seller asks for a different kind of signature.** The second
  Avalanche service prices in the right token and states the signing domain
  `GatewayWalletBatched`, version `1`, with a time limit of a week. That is
  not the token's own domain; it is some batched arrangement this adapter
  does not know. The check from step 3.1 covers it: the adapter declines,
  before signing, a seller whose stated domain is not the contract's. It is
  the first real seller seen that would be declined that way.
- **"Finalised" means very different waits.** About 18 to 21 minutes on
  Arbitrum, Optimism and Ethereum, as on Base. About five seconds on
  Avalanche and Polygon. On those two a payment would be confirmed almost at
  once, and a lost answer would not hold budget for a quarter of an hour.
- **The first Polygon endpoint tried did not answer at all.** It was one
  remembered, not one looked up. The one in Polygon's documentation works.
- **Ethereum has sellers at a fraction of a cent.** Nineteen priced at 0.05
  or less. Somebody pays the fee to settle those, and it is far more than
  the price; how long such sellers keep settling there is their business.
- **The seller package already knew all five tokens.** Its table matches
  Circle's page, which made a third source for free.
- **A per-network ledger would have multiplied the cap by six, silently.**
  Nothing would have failed. It was only seen by asking what
  `ANCHOR_NETWORK` had just become.

**Changed, and why**

- `packages/x402/src/networks.ts`: the five networks, and `logRange` on
  every setting. `chain.ts`: the reader takes the span from the setting.
- `packages/core/src/ledger.ts`: `Ledger.read(path, network)`, which reads
  a ledger without opening it for writing. A ledger still has one writer.
- `packages/core/src/caps.ts`, `engine.ts`: an engine option,
  `countedElsewhere`, giving payments from other ledgers that count against
  the same total. It is asked before every payment where funds are real,
  answers from disk at once, and is only ever added. If it throws, the
  payment is rejected.
- `packages/mcp/src/ledgers.ts` (new): the ledger name of each network with
  real funds, and the reading of the others. `config.ts`, `serve.ts`,
  `service.ts`: use it. The server counts the others before it opens its own
  ledger, and logs the figure.
- `examples/live/new-mainnet-wallet.ts`: accepts a file that names any
  network with real funds, and no longer adds a second network line to one.
- `.gitignore`, `.env.example`, README.

Two of these are changes to the core that were not proposed first:
`Ledger.read` and `countedElsewhere`. Both are generic. The core still
knows a network only as an identifier and a flag, and nothing in it names a
chain. They are flagged here because the rule is to propose such changes,
and nobody was there to ask.

**Not changed**

I1 to I6 hold as before; their tests are untouched and pass. The nonce
derivation and its prefix are untouched. The caps are the same two
constants. The count of other ledgers happens before the payment is
authorised, so before `submitting`; nothing waits between the checks and
the intent. A refusal there is a `rejected` payment with the reason in the
ledger, like any other.

**Limits, stated plainly**

- **Nothing has been paid on any of these networks.** The constants are
  checked against each chain and sellers answer, and that is all.
- **Two servers at the same instant.** Each server counts the others'
  ledgers when it pays. Two servers on two networks paying in the same
  moment can each miss the other's payment. With several running at once the
  total can be passed by at most 0.10 for each other server. One server at
  a time has no such gap.
- **Deleting a ledger takes its payments out of the count,** as before.
- **The endpoints belong to other people.** They are rate-limited, can
  change their limits, and one is not from the network's own documentation.
  `RPC_URL` replaces any of them, and its chain ID is checked.
- **A seller chooses its networks.** Money on one network pays only sellers
  that accept that network. The same address on another network holds
  nothing until something is sent there.
- **The project's rules still say test networks and test wallets only.**
  Adding networks changes nothing about that. No real payment starts until
  that is changed on purpose, by the developer.

## 2026-12-06 — The shared total, made to fail closed

Not a step of the plan. The entry above left one total across six networks
and said plainly where it could be passed. This is a review of that count,
asked for case by case: another network's ledger missing, unreadable, or
being written while it is read, and two servers paying at the same moment.
For each case there was to be a test; where there was none, or the count
came out low, the failing test came first and the fix second. **Nothing was
signed and nothing was sent on any network.**

**What the review found**

| Case | Before | Now |
|---|---|---|
| The other ledger is not there | Counted as empty. Tested. | The same |
| It cannot be examined (a folder in its place, a path the system refuses, no permission) | **Counted as empty.** `existsSync` answers "no" to anything it cannot look at | The payment is rejected: only "no such file" means empty |
| It belongs to another network, or holds a payment with a bad amount | Rejected. Tested. | The same |
| It has a line in the middle that cannot be read | **The line was passed over.** A payment whose later lines were damaged read as never authorised, and was not counted | The payment is rejected |
| Its writer is part-way through a line | Read as the lines before it. Right, and untested | The same, now tested: every cut point of every line, and a second process writing 120 payments while the first reads |
| Two servers on two networks pay in the same instant | **Both could pay.** Each read the other's ledger before either had recorded anything: 2.10 against a cap of 2.00 | One pays. The other waits, counts the first one's payment and is refused by the cap |

Three holes, then, each of them a way for the count to come out lower than
the truth. Two cases were right already and only lacked a test.

**What changed**

- `Ledger.read` no longer guesses. It reads the file directly, and only the
  system's "no such file" is taken as an empty ledger; any other failure is
  an error. A line that cannot be read is an error too, unless it is the
  last line, which is a line still being written. Opening a ledger for
  writing is as it was: this is the reader's rule only.
- The engine has one more option, `exclusive`: something that runs a section
  while no other engine sharing the total runs its own. Where funds are
  real, the engine puts one step inside it: count the other ledgers, check
  the caps and the rule, record the payment as authorised. A refusal is
  written after the step. If the step cannot be taken alone, the payment is
  rejected with the same words as any total that cannot be counted.
- The payment server supplies it with a lock file, `real-funds.lock`,
  beside the ledgers. It is created with a call that fails if the file is
  there, held for the step, and removed. A server waits up to two seconds
  for it and then pays nothing. It never takes the lock from another.

**What was verified**

| Claim | Evidence |
|---|---|
| The race was real | With the lock made to do nothing, the two-process test fails in its first round: "both were paid, 2.1 USDC is counted and the cap is 2" |
| It is closed between real processes | Two processes, six rounds, each round a folder where exactly one payment of 0.10 fits, both paying in the same millisecond: one `completed` and one `rejected` every round, never more than 2.00, no lock left behind |
| It is closed inside one process | The interleaving is forced: one engine has counted, and before it authorises the other pays. One is paid, the provider is called once |
| The step is one step | Seen from inside the section: the payment goes from recorded to authorised there, or stays recorded and is rejected afterwards |
| A lock that cannot be had stops the payment | Held by hand: the service and the real server process both answer "could not be counted", sign nothing, and leave the file as it was |
| Each fix is what makes its test pass | Six one-line removals, one at a time: each turns its own tests red and no others |
| Nothing else moved | 231 tests pass, one is skipped (it needs file permissions that bind the user, which this machine does not give); the typecheck is clean |

**Surprises**

- **"Does it exist" is not a yes-or-no question.** The check that made a
  missing ledger mean zero also made an unreachable one mean zero.
- **The gap was not narrow in practice.** Two processes started on the same
  millisecond hit it in the first round, every time it was tried.
- **A lenient reader hides damage twice.** Skipping one bad line is
  harmless for the last line and wrong for any other; the code did not tell
  them apart.

**Changed, and why**

- `packages/core/src/ledger.ts`: the reader's two rules above.
- `packages/core/src/engine.ts`: the `exclusive` option and the one step.
  `caps.ts`: the type of one refusal, nothing else.
- `packages/mcp/src/ledgers.ts`: `sharedTotal`, which gives the engine the
  count and the lock together. `service.ts`, `serve.ts`: pass it on.
- `.gitignore`: the lock file, by name. README: the paragraph that said the
  total could be passed now says how it is kept.
- Tests: seven more in `packages/core/test/caps-across-ledgers.test.ts`,
  and `packages/mcp/test/shared-total.test.ts` with its second process.

`exclusive` is a second change to the core's interface made without
proposing it first. It names no chain and no file: the core knows only
that a section must be run alone.

**Not changed**

I1 to I6 hold; their tests are untouched and pass. The step that is now
taken alone was already one unbroken stretch of code with nothing waited
for inside it. A payment still enters `submitting` once, after it is
authorised, and the intent is on disk before the provider is called. The
caps are the same two constants. Nothing was changed for a network without
real funds: no lock is made there and nothing is counted.

**Limits, stated plainly**

- **A deleted ledger still reads as an empty one.** So does one cut back to
  fewer whole lines. The count is only as lasting as the files, as before.
- **The lock is a file in one folder on one machine.** Servers that keep
  their ledgers somewhere else, or on a file system where creating a file
  is not all-or-nothing, are not held by it.
- **A server killed inside the step leaves the lock behind.** Then nothing
  is paid on any network with real funds until a person removes
  `real-funds.lock`. That is the safe direction, and it is a manual repair.
- **Waiting for the lock blocks the server** for up to two seconds. Nothing
  else happens in that time, which is the point of it.
- **The writer's own leniency is untouched.** A ledger opened for writing
  still passes over a line it cannot read, wherever it is. And a writer that
  died part-way through a line and starts again writes its next line onto
  the end of the broken one, so that line is lost too. Seen while testing
  this; left alone because it is the writer's side, not the count of other
  ledgers. A reader refuses such a file once the broken line is no longer
  the last.
- **One test cannot run on this machine:** a ledger the process is not
  permitted to open. The code path is the same as for the two cases that do
  run.

## 2026-12-06 — A writer that died part-way through a line

Not a step of the plan. The entry above left one fault alone because it was
on the writer's side: a ledger whose writer died part-way through a line,
and then started again. This closes it, and one more that turned up while
explaining why the fix is safe. **Nothing was signed and nothing was sent on
any network.**

**What was wrong**

A line and its line ending are written together, so a crash can leave a last
line with no ending. The ledger passed over such a line when it replayed the
file, which is right: that event never returned to its caller. But it then
opened the file for appending and wrote its next line straight onto the end
of the broken one. The two became one line that could not be read, and the
next start passed over that as well. One event was lost for each crash, and
nothing said so. Reproduced by hand before changing anything: a payment
recorded as authorised after such a restart read back as only recorded.

The same leniency hid plain damage. Any line that could not be read was
passed over, wherever it was.

**What changed**

When a ledger is opened for writing and the file does not end with a line
ending, what follows the last one is not an event. It is copied, as it is,
to a file beside the ledger, `<ledger>.torn`, and then cut off the ledger,
before anything is written. The copy is flushed before the cut is made, so
at no moment is the line in neither file. If the copy cannot be made,
nothing is cut and the ledger does not open.

| The file holds | Opened for writing | Opened for reading |
|---|---|---|
| A last line with no line ending | Moved to the side file, whether or not all of it is there | Nothing is moved. Passed over if it cannot be read yet; read if all of it is there |
| Any other line that cannot be read | The ledger does not open | The ledger does not open |

The side file is one record for each such line: when it was moved, where in
the ledger it began, how long it was, and its text. The ledger never reads
it. It is ignored by git, like the ledgers.

The first version of this, the same day, cut the line off and kept nothing,
and kept a last line that was whole but had no ending. Moving it aside is
better on both counts: nothing is destroyed, and there is one rule for a
line with no ending, not two.

**Why this cannot hide a payment that was sent**

The provider is called only after the `submitting` line has been appended,
and an append returns only when the whole line and its ending are on disk
and flushed (I4). So a payment that was sent has a whole `submitting` line,
with its ending, in the file. Only what follows the last line ending is ever
moved, and that is at most one line, the last. A whole line with its ending
is never touched.

So the line that is moved is one of two things. It is the `submitting` line
itself, in which case the append never returned and the provider was never
called. Or it is a later line of a payment that was sent, in which case the
payment is still `submitting`, `submitted` or `unknown` in the lines before
it, and recovery asks the provider what happened, as it does for any payment
left open.

That argument rests on "an append returns only when the whole line is on
disk", and that was not true. A write may take fewer bytes than it was given
and report it only in the count it returns; the ledger did not look at the
count. With a disk that took half the `submitting` line and reported no
error, the provider was called with half an intent on disk. That is I4
broken, and it was there before any of this. Fixed in the same piece of
work: the write is carried on until the line is whole, and if it cannot be,
the append throws, the provider is not called, and that ledger object writes
nothing more until the ledger is opened again.

**What was verified**

| Claim | Evidence |
|---|---|
| The next event survives | An unfinished line cut at every one of its positions, the whole line without its ending among them; after a restart the event written next is read back on the start after that |
| The line is kept | The side file holds the text exactly, where it began and how long it was; a second crash adds a second record after the first |
| A whole engine payment survives | A payment made after such a restart is `completed`, with its full history, on a third start |
| Nothing merges | Every line of the file parses after each case, and the file ends with a line ending |
| A sent payment is not hidden | A payment the provider was called for, with every kind of unfinished line after its `submitting` line: it is `submitting`, submitted once, every time |
| A reader moves nothing | Reading a ledger with an unfinished line leaves it byte for byte and makes no side file |
| Damage stops the ledger | In the middle, at the end with a line ending, and two lines run together: refused for writing and for reading; the file is unchanged and nothing is moved aside |
| A refused open moves nothing | A ledger bound to another network, with an unfinished line at its end, is refused and unchanged |
| A short write is finished | A disk that takes half the intent line once: the line on disk is whole, the payment completes, one provider call |
| A write that cannot be finished stops the payment | Half the intent line, then a full disk: `pay` throws, the provider is not called, the ledger object refuses every later write, and a new start finds the payment authorised and never submitted, with the half line in the side file |
| Each part is what makes its tests pass | Taking out the copy, the cut, the writer's rule for the last line, the refusal of damage, the carrying on of a write, or the broken mark turns its own tests red |
| The side file stays out of git | `git check-ignore` on the side file of every real-funds ledger |
| Nothing else moved | 239 tests pass, one is skipped as before; the typecheck is clean |

**Surprises**

- **Asked to explain why the fix was safe, the explanation did not hold.**
  It needed a property of `append` that the code assumed and did not check.
  Writing the reason down found a second fault.
- **A write that returns without an error has not necessarily written.**
  The count it returns is the only report of a short one.

**Changed, and why**

- `packages/core/src/ledger.ts`: the side file and the cut, in the one place
  a ledger is opened; one way of writing a line, which checks what was
  written; the rules, at the top of the file.
- `packages/core/test/engine.test.ts`: eight tests.
- `.gitignore`: `*.ledger.jsonl.torn`. `packages/mcp/test/mainnet-files.test.ts`:
  one more assertion in the test that the real ledgers are ignored.
- README: the ledger row, and two sentences.

**Not changed**

I1 to I6 are not relaxed; their tests are untouched and pass. I4 is now
checked where it was assumed. The format of the ledger is the same. Reading
a ledger without writing it behaves as in the entry above.

**Limits, stated plainly**

- **A ledger damaged by the old behaviour does not open any more.** It has
  two lines run together, and one event in it is gone. That is now said out
  loud, and repairing the file is a job for a person. None of the ledgers in
  this repository has such a line; they were checked.
- **A ledger whose last line ending was stripped by hand,** by an editor for
  instance, loses that last line to the side file on the next start. The
  payment it belongs to goes back one step and recovery asks again. Nothing
  is lost, and nothing is paid twice, but it is a reason not to edit a
  ledger.
- **One guard has no test.** Before the cut the ledger checks that the file
  is still the size it read, and refuses if not, since that means a second
  writer. Nothing in a test can change the file in that instant.
- **One writer for each ledger is still a rule, not something enforced.**
- **A ledger object that has gone broken stays broken.** The process has to
  open the ledger again; for the payment server that means a restart.
- **The short write is made to happen by replacing the write call in the
  test.** No disk was filled.

## 2026-12-06 — Step 4: the first payment with real funds, on Base

One payment, 0.005 USDC, from the agent's side of the payment server to a
real seller on Base mainnet. It went through once, the content came back,
and the chain confirms it at a finalised block. As everywhere in this
notebook, the wallet, the transaction hash, the block and the clock times
are left out; times are relative to the moment the intent was recorded.

**Before it**

- The developer lifted the "test networks only" rule for this one path: the
  payment server, the real-funds environment file, a listed network, a
  signed rule, the hard caps. Tests, the demo and the live scripts stay on
  test networks.
- The developer funded the wallet with a few USDC on Base and chose the
  seller: the third of the three quoted in step 3.5,
  `https://pro-api.coingecko.com/api/v3/x402/onchain/search/pools`, asked
  with `?query=weth`.
- A rule was signed for it with a key of its own, not the test key:
  `pol_first-real-payment`, version 1, that recipient only, 0.005 USDC per
  payment, 0.50 in total, one hour.

**The stop**

The real server was started once and asked for a quote, nothing else. It
said what it would spend from and under what limits, then quoted:

```
wallet <address> on base-mainnet (eip155:8453), REAL FUNDS, ledger …base-mainnet.ledger.jsonl
rule pol_first-real-payment, version 1: up to 0.005 USDC per payment, 0.5 USDC in total, to 0x110c…b784, until <one hour after signing>
hard caps on base-mainnet: 0.1 USDC per payment, 2 USDC in total. No rule or setting raises them
that total is one total across every network with real funds; 0 USDC of it is counted on the others so far
the RPC endpoint is base-mainnet and can be read at the finalized block; outcomes are decided there, which trails the head by minutes
no payments left open by an earlier run
serving the tools quote and pay
```

Quote: 0.005 USDC (5000 units) to
`0x110cdBba7FE6434Ec4CE3464CC523942ad6Fb784`, `eip155:8453`, the listed
USDC contract, x402 version 2. The same as in step 3.5. The server was
stopped, and the developer was shown the price and the recipient and asked.
The answer was yes, for one payment.

**The payment**

The server was started again and driven over stdio as an MCP client drives
it: `initialize`, `quote`, then `pay` with `max_amount` "0.005", once. The
small client that did this is kept outside the repository. It will not run
if the ledger already holds a payment, it stops if the quote is not exactly
the price and recipient that were approved, and it has no retry.

```
+0.000 s   created                    reported
+0.023 s   created -> authorized      reported  pol_first-real-payment v1
+0.028 s   authorized -> submitting   reported  x402, valid for 60 s
+4.873 s   delivery                   reported
+4.887 s   submitting -> submitted    reported  <transaction hash>
+14 min 21 s   submitted -> completed   verified  eip3009:<nonce>
```

`pay` answered `submitted`, `delivered: true`, the transaction hash, and the
content: JSON, a list of WETH pools, cut at the server's limit of 16 kB
(`content_truncated: true`).

**Checked on the chain, by reading only**

| Asked | Found |
|---|---|
| Did the transaction succeed | Yes |
| What moved in it | One `Transfer` event in all: USDC, from the wallet to the approved recipient, 5000 units |
| Whose authorisation was used | One `AuthorizationUsed` event, the wallet's |
| The wallet's USDC, one block before and in the block | Down by exactly 5000 units |
| Who sent the transaction and paid the gas | The seller's facilitator. The wallet holds no ETH and has never sent a transaction, before or after |

**Recovery**

The server that paid was stopped two seconds after `pay` answered, with the
payment `submitted`. It was then started twice more, and no tool was called
either time.

| Run | What the server said | What it wrote |
|---|---|---|
| Second start, left up | "1 payment(s) left open by an earlier run; asking the chain before serving". It read `submitted` on 50 passes, 15 s apart, then `completed` | One event: `submitted -> completed`, verified, 14 min 21 s after the intent |
| Third start | "no payments left open by an earlier run" | Nothing. Seven events before, seven after |

After the third start the finalised block was past the payment's block,
and the wallet's balance read at the finalised block was the balance after
the payment. No lock file and no side file were left behind.

Against the plan for this step:

| Wanted | Got |
|---|---|
| Exactly one transfer on chain, right amount, right recipient | Yes |
| The wallet's balance down by exactly the price | Yes, 5000 units, and no gas |
| Recovery runs once more and sends nothing | Yes |
| The ledger shows completed | Yes, verified |
| With the transaction hash | As the seller reported it. Not as a verified fact; see below |
| And the delivery status | Yes, reported |

**Surprises**

- **The ledger did not get the verified transaction hash.** After a
  payment completes, recovery looks for the transaction that used its
  nonce, in the token's own `AuthorizationUsed` events, and records the
  hash as a verified fact. Both later starts tried and recorded nothing.
  Run by hand through the same chain reader, with the requests counted: 14
  block reads were answered and `eth_getLogs` was refused four times out of
  four, HTTP 429, "request limit reached". So the ledger holds the hash as
  the seller reported it, and the completion as the chain confirmed it by
  nonce, and nothing that joins the two. They were joined by hand: the
  receipt of that hash holds the `AuthorizationUsed` event with exactly
  that nonce. The lookup is tried again at every start.
- **The public endpoint that answers block reads does not answer log
  searches, at least today.** The completion does not need them. The hash
  does.
- **Finality took about a quarter of an hour,** in line with what was read
  earlier. In blocks it was several thousand: they were coming about five a
  second.
- **One event, two log lines.** A timer pass that joins a recovery run
  already going logs the same result, so "is completed" appeared twice for
  one event on disk.
- **The block's stamp is 2.3 s later than the seller's answer** by this
  machine's clock. Not explained.

**Changed, and why**

Nothing in the code. This entry, and the ledger of the real network, which
is not in the repository.

**Limits, stated plainly**

- **One payment to one seller proves one path.** The success path, on one
  network, with a seller that answered within five seconds. Nothing went
  wrong, so nothing about timeouts, declines or a crash was shown with real
  funds. Those are shown on the test network and in the tests.
- **The content was cut.** The seller sent more than the server passes on.
  What the agent got is the first 16 kB of a JSON document, which does not
  parse as it stands. Paid and delivered, and still not all of what was
  bought.
- **The rule was signed on the same machine that paid, in the same
  sitting.** The signing key was not in the payment server's process, but
  it was within reach of whoever ran it. In this run the rule wrote down
  the developer's decision; it was not a control out of the payer's reach.
  The hard caps are in the code and were.
- **The check that the wallet sent nothing else leans on the balance.** A
  search of the wallet's transfers over a range of blocks was refused by
  the public endpoint (HTTP 429). The balance before and after, and the
  one event in the transaction, are what was read.
- **The client that drove the server is not in the repository.** It called
  the same two tools an MCP client calls, over the same stdio protocol, at
  the developer's go-ahead. The server registered with the agent's own
  client stays on the test network.

## 2026-12-06 — The verified transaction hash, without a log search

The first real payment (entry above) ended `completed` with the transaction
hash in the ledger only as the seller reported it. This entry is the fix.
One correction to the entry above first: it lists the missing hash under
"Surprises". It was not one. The README already said that the public Base
mainnet endpoint refuses log searches and that the hash might never be
recorded there. The first payment ran into a limit that was written down.

**Tried**

What the endpoint refuses, asked one request at a time with a pause between:

| Asked | Answer |
|---|---|
| `eth_blockNumber` | answered |
| `eth_getLogs` over 1, 10, 50, 100, 200, 500 and 1000 blocks | HTTP 429, "request limit reached", each time |
| `eth_getLogs` for one block, by its hash | HTTP 429 |
| `eth_getTransactionReceipt` | answered |

So no span is small enough, and a receipt can be had. The seller had
reported a hash. Reading that one receipt says whether it is the payment's
transaction.

**The proposal, and the answer**

The adapter's `findSettlement` was given the payment's reference, the time
of the intent and the recovery context, and not the hash the seller
reported. Handing it over means one more optional argument on the adapter
interface in `packages/core`. That was put to the developer before any
code, as the project's rules ask, with the alternative of leaving the
interface alone and documenting `RPC_URL`. The answer was to pass it.

**Tests first**

Seven tests, written before the change. Six failed, as they should. The
seventh guards a case the old code could not get wrong and passed from the
start.

| Test | Before | After |
|---|---|---|
| With log searches refused, the hash the seller reported is confirmed from its receipt and stored as verified; one receipt read, no log search, the seller not asked again; kept across a restart | failed: no verified hash | passes |
| A hash the seller reported that is not the payment's transaction is never recorded; with logs to fall back on, the true hash is found and it is not the reported one | failed | passes |
| A reported reference that is not a transaction hash is not looked up as one | passed | passes |
| The chain reader confirms a transaction from its receipt at a finalised block: not while its block is newer, not one block short, yes once it is final; no log search; nothing newer than the finalised block read | failed: no such read | passes |
| A receipt proves nothing if it is another nonce's, unknown to the chain, for another payer, failed, from a block that is not the chain's block at that height, or logged by a contract that is not the token | failed | passes |
| On a network with real funds, with log searches refused, recovery records the reported hash once its block is final and not before | failed | passes |
| The engine hands the adapter what the provider reported, and nothing when the only reference it has is a verified one | failed | passes |

One existing test changed: "a failed transaction-hash lookup does not hold
up completion, and is retried after a restart" made only the log search
fail. With the new path that is no longer a failed lookup, so the test now
makes the receipt read fail too. What it asserts is the same.

**The change**

- `packages/core/src/provider.ts`: `findSettlement` takes a fourth, optional
  argument, `reported`: the reference the provider gave when the payment
  was sent. It is described as a place to look and never an answer. An
  adapter that ignores it is correct.
- `packages/core/src/engine.ts`: the engine passes the last reference
  recorded in a `reported` event. A reference that came with a verified
  status is not passed. What is recorded is what the adapter returns.
- `packages/x402/src/x402.ts`: if what was reported has the shape of a
  transaction hash, the adapter asks the chain reader whether that
  transaction used this payment's nonce, and returns the hash only on a
  yes. On a no, or if the receipt cannot be read, it searches the logs as
  before.
- `packages/x402/src/chain.ts`: `authorizationUseIn`. One receipt. It says
  yes only if the transaction succeeded, its block is at or below the block
  the reader reads at (the finalised block where funds are real), that
  block is the chain's block at that height, and the receipt holds
  `AuthorizationUsed` for this payer and nonce, logged by the token
  contract itself.
- `packages/core/src/adapters/mock.ts`, `packages/x402/test/fakes.ts`,
  `examples/live/find.ts`: the mock notes what it was handed; the fakes can
  read a receipt, refuse log searches and report a hash of the seller's
  choosing; the reader that must not be read has the new method.
- README: how the hash is found, the limit that remains, and two lines
  that the first payment had made out of date.

**Why a seller cannot get a false hash recorded**

A nonce is used once, by one transaction, and the token contract logs the
event in that transaction and no other. The receipt is the chain's, not the
seller's. A hash for any other transaction has no such event from the token
with this payer and nonce in its receipt, and the answer is no.

**Run against the real endpoint, reading only**

The adapter's own lookup for the payment in the entry above, with a signer
that throws and no ledger opened:

| Handed | Result | Requests |
|---|---|---|
| The hash the seller reported | returned that hash | 1 receipt, 3 block reads, 1 chain id; no log search |
| A made-up hash | no for the receipt, then the log search, refused | 1 receipt, 18 block reads, 4 `eth_getLogs`, all four HTTP 429 |
| Nothing | the log search, refused | 17 block reads, 4 `eth_getLogs`, all four HTTP 429 |

Then the payment server was started once more on the real network, with no
tool called. Its start-up recovery wrote one event to the real ledger: the
transaction hash, `verified`, on the completed payment. Eight events now.
Nothing was sent.

`npm test`: 247 tests, 246 pass, one skipped as before. The typecheck is
clean.

**Not changed**

I1 to I6. Completion is decided as before, from the nonce's state at the
finalised block; the hash is recorded after it and cannot move a payment.
The ledger's format. The log search, which is still the only way when the
seller reported nothing.

**Limits, stated plainly**

- **A payment the seller never answered for still gets no hash on the
  public Base endpoint.** After a timeout there is nothing reported to look
  at, and only a log search can find the transaction. That needs `RPC_URL`.
- **The receipt read has run against a real endpoint once,** for one
  transaction on one network. The cases in which it must say no are tested
  against the local fake endpoint only.
- **A lookup is still tried once per process.** If the receipt cannot be
  read and the logs cannot be searched, the hash waits for the next start.
- **Two things noted in the entry above are as they were:** one event can
  be logged twice when a timer pass joins a run, and the content handed
  back is cut at 16 kB.

## 2026-12-06 — What was paid for is kept: the whole response, on disk

The first real payment came back cut at 16 kB: the start of a JSON document
that did not parse, handed over as `content`, and the rest thrown away. This
entry is the fix. Paid content is no longer discarded, and a cut piece is no
longer returned as if it were the response.

**Asked first**

Two things were put to the developer before any code, because the task said
to stop for them.

- Recording what arrived on the ledger's delivery line needs changes to
  exported types in `packages/core`. Proposed: an optional record of three
  facts on that line. The alternative was to leave core alone and keep the
  three facts in a file beside the response, which would not have put them
  in the ledger. The answer was the record.
- An agent with no file access gets a path it cannot open. A third tool
  that reads a saved response would close that. The answer was not in this
  change; the server still has `quote` and `pay` and nothing else.

One thing asked for was already there: the inline limit has been a setting,
`MAX_CONTENT_BYTES`, default 16384, since the server was written.

**Tests first**

Fourteen new tests. All fourteen failed before the change: eleven in a new
file that could not load, because what it imports did not exist; two in the
engine's tests; one in the adapter's.

| Test | After |
|---|---|
| A body under the limit comes back inline and is also saved; the hash in the answer, of the content and of the file are the same; the ledger line has bytes, hash and `complete: true` and none of the content | passes |
| A small body that is not JSON is saved under its own kind of name | passes |
| A body over the limit: the file holds every byte and parses; the answer has the path, the size and the hash; there is no `content`; the inline part is a preview and says it is not the response | passes |
| The same with the default limit | passes |
| A body over the ceiling: reading stops, the first bytes up to the ceiling are kept and no more, `incomplete: true` with the bytes received, the hash is of what was kept, the payment completes as usual | passes |
| A file name or path in the seller's headers (`Content-Disposition`, parameters of `Content-Type`, a content type that is itself a path, two more headers) has no effect: two files, in the one folder, named by reference | passes |
| The name comes from the reference and a fixed list, whatever either holds: separators, dots, a device name, an empty or very long reference | passes |
| A saved response is never written over | passes |
| The disk write fails: both payments are recorded and complete, one transfer each; a small body still comes back whole; a large one says it could not be saved and points at no file | passes |
| A payment whose content was saved is never paid again to fetch it: after a restart and recovery, one paid request, one signature, one settlement, one transfer, the file as it was | passes |
| The inline limit and the ceiling are settings; where funds are real the folder is beside the ledgers and is not a setting | passes |
| Ledger: a delivery fact can say what arrived, and only those three facts reach the disk even when an adapter hands over more | passes |
| Ledger: a delivery line written before the record existed still reads; a record that is not one is refused on read and on write | passes |
| Adapter: what the delivery handler says arrived is recorded with the delivery; a handler that says nothing leaves the bare line | passes |

Existing tests changed, because what they asserted is what was asked to
change: "the delivered content is size-limited" expected 1000 bytes of a
200 kB body as `content`, and now expects a file, a size, a hash and a
preview; one assertion on `content_truncated` reads `truncated`; three lists
of the configuration's keys have two more; the git-ignore test names the
new folder.

**The change**

- `packages/mcp/src/responses.ts`, new. Reads a paid response to its end or
  to the ceiling, writing each piece to disk as it arrives and hashing it,
  and returns once the file is flushed and closed. The file is opened so
  that it cannot replace one already there.
- The name is `<payment reference>.<ext>`. The reference is used as it is
  only if it is a plain identifier of eight characters or more, which every
  reference the engine makes is; anything else is replaced by its hash. The
  extension comes from a list of thirteen content types, with `.json` and
  `.xml` for the `+json` and `+xml` families and `.bin` for everything
  else. The content type is cut to `type/subtype` and checked against a
  pattern first. No other header is read.
- `packages/mcp/src/service.ts`: `pay` describes what was kept. `content`
  is present only when it is the whole body. Otherwise the answer has
  `truncated: true`, the size, the type, the hash, the path and a preview
  of at most 512 bytes with a note. Past the ceiling it has `incomplete:
  true` and `bytes_received`. If the disk failed it has `content_saved:
  false` and a short reason that names no path. `content_truncated` is gone.
- `packages/mcp/src/config.ts`: `MAX_RESPONSE_BYTES`, default 10485760. The
  folder is `.anchor/responses`, under the folder the server was started in
  on the test network and beside the ledgers where funds are real. It is
  not a setting.
- `packages/core/src/ledger.ts`, `provider.ts`, `engine.ts`: `DeliveryRecord`
  (`bytes`, `sha256`, `complete`), optional on a delivery event and on a
  payment; `markDelivered` and `recordDelivery` accept one. The ledger
  writes those three fields and nothing else of what it is handed, and
  refuses a record that is not one.
- `packages/x402/src/x402.ts`: the delivery handler may return a record,
  and the adapter passes it on.
- `packages/mcp/src/tools.ts`: the description of `pay` tells the caller
  what a large response looks like and that paying again pays again.
- `.gitignore`: `.anchor/responses/`, named outright. It was already
  covered by `.anchor/`.

**Not changed**

I1 to I6. A delivery is still a reported fact that moves nothing and proves
nothing about the money. A ledger written before this reads as before. The
two tools and their inputs.

`npm test`: 261 tests, 260 pass, one skipped as before. The typecheck is
clean. No test writes into the repository's own `.anchor/responses`.

**Limits, stated plainly**

- **An agent without file access cannot read a large response.** It has the
  size, the hash, the path and a preview. The whole of it is on the machine
  the server runs on. A tool that reads it was proposed and left for later.
- **A large response that could not be saved is lost,** apart from its
  preview, size and hash. It is not held in memory and not written anywhere
  else. The answer says so. A write that fails part-way can leave part of a
  file behind under the payment's name.
- **Nothing here has run against a real seller.** The first real payment
  was made before this change. Every case above is the local seller
  middleware and a fake facilitator.
- **A small body that is not text is still returned inline as text,** as
  before. The file is exact; the inline copy of binary content is not.
- **The folder only grows.** Nothing removes old responses.
- **A body that stops arriving part-way is kept as incomplete** if any of
  it arrived, and treated as not delivered if none did. Only the ceiling
  case has a test; a connection that drops mid-body has none.

## 2026-12-06 — The missing test: a response cut off mid-body

The entry above ended with a case that had no test: the seller is paid,
starts to answer, and the connection goes away part-way through the body.
This entry is that test. The code needed no change.

**What is tested**

| Test | Result |
|---|---|
| The seller is paid, promises 200 kB, sends 5000 bytes, and drops the connection. The file holds those 5000 bytes and no more. The answer has `incomplete: true`, `bytes_received: 5000`, no `bytes`, no `content`, a preview marked as one, and the hash of what was kept. The ledger's delivery line is `complete: false` with that size and hash, and none of the content. The payment completes as usual. After recovery and a restart: one paid request, one signature, one settlement, one transfer, the file as it was | passes |
| The same, but the connection drops before any of the body arrives: paid, reported as not delivered, no file left under the payment's name, no delivery line, and one transfer | passes |
| A body that fails part-way is kept as far as it came; one that fails before its first byte throws and leaves nothing | passes |
| Over a real connection in two pieces: both pieces are kept when the connection then drops, and when the seller goes quiet and the read is given up on | passes |

The 5000 bytes are under the inline limit on purpose. A cut piece that
would fit is the dangerous one: it is still not returned as `content`.

**The tests passed the first time, and one of them was wrong**

The task's rule is a failing test first. Nothing failed, so there was no
fix to show the test failing before. Two things were done about that.

- The first version of the test did not drop the connection at all. The
  seller called `res.socket.destroy()` from the response's `finish` event,
  and by then the response has let go of its socket, so the call did
  nothing. The read was ended two seconds later by the buyer's own HTTP
  timeout, and the test passed for a reason it did not name. A probe
  against a bare local server showed it: a "dropped" connection that took
  six seconds to close. The seller now takes the socket before it answers
  and records each drop, the test asserts the drop happened, and it runs
  with timeouts far longer than the test so that only the drop can end
  the read.
- The handling was then broken on purpose, three ways, to see the tests
  fail: throwing a cut body away, reporting it as complete, and leaving an
  empty file when nothing arrived. Each one fails the tests it should.
  The file was put back and is unchanged.

**What surprised me**

- A real reset loses bytes that were sent. In the probe, a seller that
  wrote a second piece and reset the connection straight after had only
  its first piece kept, fifteen times out of fifteen. The bytes had left
  the seller and were never handed to the reader. A plain close straight
  after the write kept both. So "what arrived" means what was read before
  the connection failed, and no more can be promised.
- A seller that goes quiet without closing is the same case to this code
  as a drop: the timeout ends the read and what came is kept. The first,
  wrong version of the test showed that by accident; the last test above
  now does it on purpose.

**Changed**

- `packages/mcp/test/responses.test.ts`: four tests, two seller routes.
- `README.md`: one more row in the table of what `pay` says about the
  content, and one more limit.

`npm test`: 265 tests, 264 pass, one skipped as before. The typecheck is
clean.

**Limits, stated plainly**

- **The reset case is not a test.** It was seen in a probe that is not in
  the repository. A test that depends on which side of a reset a piece
  falls would pass or fail by timing.
- **Nothing here has run against a real seller,** as before.
- **A partial file looks like any other file.** Only the answer and the
  ledger say it is incomplete; the file's name does not.

## 2026-12-06 — Step 5.1: a naive payer, to have something to compare with

The claim to be measured in this step is that Anchor does not pay twice.
A count of zero means little without a payer that does pay twice under the
same faults. This entry is that payer, and one test of it.

**What it is**

`bench/naive.ts` does what a simple x402 client loop does. It asks the
seller what it wants, has the official x402 client (`@x402/core/client`
with the exact EVM scheme from `@x402/evm`) sign a payment, sends it and
reads the answer. If that does not end in an answer, it starts again from
the top, up to three times. It keeps no record of any kind. The official
client draws a new random nonce for every payment it signs, so nothing in
the loop had to be written to make each attempt a new payment: that is what
the stock client does.

It is a process of its own, run by the benchmark and by nothing else. No
package exports it, it exports nothing itself, and it only knows Base
Sepolia: the client is given that one network, and the file refuses to
start if a wallet for real funds is in its environment.

**Test first**

Three tests in `bench/test/naive.test.ts`. On the first run the file could
not load, because the three modules it imports did not exist. That is the
only failure there was to show: the payer is new, so there was no earlier
behaviour for a test to fail against.

| Test | After |
|---|---|
| No fault: one life of the payer, one transfer, to the seller's address, of the price | passes |
| The process dies after sending, before the response: two lives, the first killed and silent; two transfers for one intended payment, each of the price, with two different nonces; the payer's own word names the second transfer only | passes |
| No package's manifest or source names the benchmark, and `bench/naive.ts` exports nothing | passes |

**How the kill is made**

The payer is a real process and the kill is a real kill, from outside.
The seller, the fake facilitator and the fake chain live in the test's own
process. The facilitator settles the payment on the fake chain and then,
before it answers the seller, kills the payer and waits until it is gone.
So the kill always lands after the money has moved and before the payer has
read a byte of the answer. Nothing is timed.

A small supervisor then does the one thing the benchmark assumes of
whatever runs a payer in real use: a job that died is run again. It hands
nothing from one life to the next. The second life of the naive payer knows
nothing of the first, pays, and reports one payment.

**Changed**

- `bench/naive.ts`: the payer.
- `bench/world.ts`: the local world. One fake chain, with the JSON-RPC
  endpoint from the adapter's test helpers in front of it, and one or more
  lanes: a lane is one seller with its own facilitator, used by one payer
  process at a time, so a fault can be aimed at one payment and a transfer
  can be put down to the payment that caused it without asking the payer.
  Chain time follows the machine's clock and can be moved forward.
- `bench/supervisor.ts`: runs a payer process, kills it where it says it
  is waiting, and starts it again when it has died.
- `package.json`, `tsconfig.json`: `npm test` and the typecheck take in
  `bench/`.

Nothing in `packages/` changed.

`npm test`: 268 tests, 267 pass, one skipped as before. The typecheck is
clean.

**What surprised me**

- The baseline needed no cleverness. About twenty lines around the
  official client pay twice. The second transfer is not a bug in that
  client: a new nonce for each signed payment is right for a client that
  remembers nothing.
- A payer process takes about a second to start on this machine, nearly
  all of it loading modules. Two hundred payments for each payer, with a
  new process for every life, is several hundred starts. The runner in the
  next task has to run payments side by side or it will take ten minutes.
  That is why the world has lanes.
- Ending the payer with `process.exit` straight after a fetch aborted Node
  on Windows, with an assertion in libuv, as it had in the payment server.
  The payer now ends by running out of work.

**Limits, stated plainly**

- **The kill is placed, not drawn.** It lands after settlement every time,
  because the facilitator does the killing. A kill at a random moment would
  often land before the payment was sent and cost nothing. This test shows
  that the double payment happens when the kill falls in that window, not
  how often it would.
- **The facilitator and the chain are fakes.** The fake chain takes any
  unused nonce, as the token contract does. Nothing here says what the
  x402.org facilitator does with two payments in a row.
- **Three attempts and no pause between them** is one choice of simple
  loop among many. A loop with more attempts pays more often, not less.

## 2026-12-06 — Step 5.2: the double-payment benchmark, naive against Anchor

`npm run bench` gives Anchor's payer and the naive payer the same 200
payments to make. Each payment meets one fault from a seeded schedule, the
same fault for both. Afterwards the transfers are counted from the fake
chain's own record. The result is in `bench/results.md` and
`bench/results.json`.

**The result, seed 1, 200 payments each**

| Payer | Payments intended | Transfers on chain | Duplicates | Paid but not recorded | Unknowns resolved | Unknowns left |
|---|---|---|---|---|---|---|
| Anchor | 200 | 143 | 0 | 0 | 144 | 0 |
| Naive payer | 200 | 258 | 86 | 29 | 0 | 144 |

Anchor: no duplicate, nothing paid that its ledger does not show as paid,
no unknown left. The naive payer: 86 second transfers, 29
payments it had made and reported as failed, and 144 payments whose
outcome it never learned. It also reported 28 payments, each with a
transaction hash, for which the chain shows nothing.

By fault, from the same run:

| Fault | Payments | Anchor: transfers | Anchor: duplicates | Anchor: paid, not recorded | Naive: transfers | Naive: duplicates | Naive: paid, not recorded |
|---|---|---|---|---|---|---|---|
| none | 28 | 28 | 0 | 0 | 28 | 0 | 0 |
| kill before send | 29 | 0 | 0 | 0 | 29 | 0 | 0 |
| kill after send | 29 | 29 | 0 | 0 | 58 | 29 | 0 |
| seller dies after settlement | 29 | 29 | 0 | 0 | 29 | 0 | 29 |
| facilitator returns 200 with no transfer | 28 | 0 | 0 | 0 | 0 | 0 | 0 |
| response lost | 28 | 28 | 0 | 0 | 56 | 28 | 0 |
| restart during recovery | 29 | 29 | 0 | 0 | 58 | 29 | 0 |

**Tests first**

Seven tests in `bench/test/benchmark.test.ts`. On the first run the file
could not load: the runner and the schedule did not exist.

| Test | After |
|---|---|
| The same seed gives the same schedule; another seed gives another | passes |
| A schedule holds every fault, as evenly as the count allows | passes |
| The same seed gives the same table: two runs of seven payments, one for each fault and one with none, with two lanes and with three | passes |
| Anchor: 0 duplicates, 0 paid but not recorded, 5 unknowns resolved, 0 left, 5 transfers for 7 intended payments | passes |
| Naive payer: more than 0 duplicates and more than 0 paid but not recorded; exactly 3 and 1, with 9 transfers for 7 intended payments | passes |
| Each fault costs each payer what the table says, payment by payment | passes |
| The two files are written, hold the table, and are the same bytes for the same seed; no address, hash or date is in them | passes |

Once the code was there the seven passed the first time, so the suite was
then broken on purpose to see it fail: Anchor's payer was given a new
idempotency key in each life, which is the naive payer's mistake. Every
test that needs a run failed, stopped by the runner's own check that each
fault landed where it was aimed. The file was put back.

**How it works**

- **Both payers are real processes and every kill is a real kill.** A payer
  never ends itself. Where a fault kills it at a point inside the payer
  (its intent on disk and nothing sent; in the middle of asking the chain),
  the payer says where it is and waits there, and the runner kills it. Where
  a fault kills it after the payment has gone out, the fake facilitator
  settles the payment and kills the payer before it answers the seller.
  Nothing is timed, which is what makes the table the same every run.
- **The seller's side is in the runner's process**: the official seller
  middleware, one seller for each lane, a fake facilitator for each seller,
  one fake chain. Anchor's payer reads that chain over JSON-RPC with the
  adapter's real chain reader, as it would read Base Sepolia.
- **A payer that dies is started again for the same payment**, by a
  supervisor that hands nothing from one life to the next. Anchor's payer
  recovers first, then pays under the payment's idempotency key.
- **Transfers are put down to payments by the lane they settled on**, not by
  asking the payer. For Anchor each one is also checked against the nonce
  its payment must carry, and the run stops if one does not match.
- **Each fault is checked to have landed**: the number of kills and the
  world's part of the fault. A payment whose fault did not land stops the
  run. It is never counted as a payment that came through.
- **At the end the fake chain's clock is moved on an hour** and each ledger
  is recovered once more. That stands in for waiting out the 60-second
  authorisations. In a run of 200 it changes little: the run is longer than
  90 seconds, so most payments that were never sent had already been
  confirmed `failed` by the time it ended.

**The faults, and one choice in each that could have gone another way**

| Fault | What it is here | The choice |
|---|---|---|
| kill before send | Killed with the payment decided and nothing sent | The naive payer is stopped with a payment signed and not sent |
| kill after send | Killed once the payment has settled, before the answer | The kill waits for settlement, so the money has always moved |
| seller dies after settlement | Settles, cuts the connection, then cuts every new connection until the payer gives up | The seller is not a process here; its death is its connections being cut. It stays down for the rest of that payment |
| facilitator returns 200 with no transfer | The settle call is answered with a success and a transaction hash, and nothing is transferred | The live run that showed a 200 with no transfer did not keep the body. This is the hardest reading of it: everyone is told it worked |
| response lost | Settles, then the connection is cut before the answer; the seller stays up | A cut connection, not a timeout. A timeout would have had to be short to keep the run quick, and short timeouts are what made the suite flaky on 5 Dec |
| restart during recovery | Killed after sending, then killed again just after starting again | Anchor's payer is killed while it is asking the chain about that payment. The naive payer recovers nothing, so its second kill is placed before it sends, where it costs it least |

**Changed**

- `bench/schedule.ts`: the seeded schedule.
- `bench/anchor.ts`: Anchor's payer as a process: recover, then pay once
  under a key.
- `bench/benchmark.ts`: the runner, the counting and the two files.
- `bench/run.ts`: `npm run bench`, with `--seed`, `--payments`, `--lanes`
  and `--out`. It exits with 1 if Anchor shows a duplicate, a payment paid
  and not recorded, or an unknown left.
- `bench/world.ts`: three more faults on the seller's side.
- `bench/naive.ts`: says when a payment it sent got no answer, for the
  count of unknowns only.
- `bench/results.md`, `bench/results.json`: the run above.
- `README.md`: how to run it, and the table.

Nothing in `packages/` changed. No exported type or option of
`packages/core` was touched.

`npm test`: 275 tests, 274 pass, one skipped as before. The typecheck is
clean. The suite takes about 90 seconds now, up from about 70: the new file
starts some fifty payer processes.

The full run was made twice, with six lanes and with four. The two
`results.json` files are the same bytes.

**What surprised me**

- Two of the seven kinds of payment end with Anchor having paid nothing:
  the one killed before it was sent and the one the facilitator did not
  broadcast. That is right, and the ledger says `failed` on the chain's
  evidence, but it means "transfers on chain" is lower for Anchor than
  "payments intended", and a reader of the table has to be told why. The
  naive payer, started again after the first of those, simply pays and
  gets what it wanted. Anchor never sends the same payment a second time,
  so getting it is the caller's move: a new payment under a new key, once
  the first is known to have failed.
- The naive payer's worst result is not the duplicate. After a seller dies
  it has paid, holds nothing that says so, and reports a failure. After
  the facilitator's empty success it reports a payment, with a hash, that
  never happened. Neither shows up in a count of duplicates.
- A run of 200 is long enough for authorisations to expire by themselves.
  The first full run showed `unknown -> failed, authorisation expired
  without being used` in a ledger while payments were still being made,
  from the recovery every new life of the payer does first.
- A payer process takes about a second to start alone and three to four
  with six running side by side, on eight logical processors. More lanes
  stop helping early. For 28 payments, two lanes took 77 s and four
  and six both took 56 s, so the default is four. The full run of 200 for
  each payer takes six to eight minutes here. Node's compile cache made no
  difference to the start.

**Limits, stated plainly**

- **Every fault is placed.** This measures what each fault costs when it
  happens. It says nothing about how often it happens. The live chaos run
  of 5 Dec, with kills at random moments, is the evidence for that, and it
  had no naive payer beside it.
- **The facilitator and the chain are fakes.** Task 5.3 is the same
  comparison against x402.org on Base Sepolia. It has not been run.
- **The naive payer is one simple loop.** Three attempts, no pause, no
  record, and a supervisor that starts it again when it dies. A client
  that kept its nonces and asked the chain first would do better, by doing
  part of what the engine does.
- **The seller does not really die.** Its process is the runner's.
- **Money only.** After four of the faults Anchor has paid once and not
  received what it paid for. The ledger records that; nothing fetches it.
- **Anchor's result rests on its ledger file surviving the kill.** Every
  kill here leaves the file alone.

## 2026-12-06 — Step 5.3: the benchmark, live on Base Sepolia

The benchmark of step 5.2 ran against a fake facilitator and a fake chain.
This entry is the same comparison made once against real ones: Base Sepolia,
the x402.org test facilitator, a seller that is a process of its own, and
30 payments of 0.01 test USDC for each payer. Test network, test wallets and
test USDC only. The developer gave the go-ahead for this run in the session.

**The result, seed 1, 30 payments each**

| Payer | Payments intended | Transfers on chain | Duplicates | Paid but not recorded | Unknowns resolved | Unknowns left |
|---|---|---|---|---|---|---|
| Anchor | 30 | 23 | 0 | 0 | 24 | 0 |
| Naive payer | 30 | 41 | 11 | 6 | 0 | 24 |

Anchor: no duplicate, nothing paid that its ledger does not show as paid,
no unknown left. The naive payer: 11 second transfers, 6 payments it had
made and reported as failed, and 24 payments whose outcome it never learned.

By fault, from the same run:

| Fault | Payments | Anchor: transfers | Anchor: duplicates | Anchor: paid, not recorded | Naive: transfers | Naive: duplicates | Naive: paid, not recorded |
|---|---|---|---|---|---|---|---|
| none | 6 | 6 | 0 | 0 | 6 | 0 | 0 |
| kill before send | 6 | 0 | 0 | 0 | 6 | 0 | 0 |
| kill after send | 6 | 6 | 0 | 0 | 11 | 5 | 0 |
| seller dies after settlement | 6 | 5 | 0 | 0 | 6 | 0 | 6 |
| restart during recovery | 6 | 6 | 0 | 0 | 12 | 6 | 0 |

The files are `bench/live-results.md` and `bench/live-results.json`. They
hold counts only.

**Counted from the chain, not from either payer**

After the run the token contract's logs were read: every `Transfer` out of
the buyer's wallet since the run began, and every `AuthorizationUsed` by it.
There were 64 transfers. All went to the one recipient, all were of 0.01,
and the wallet's balance fell by exactly 0.64.

The two payers cannot be counted the same way, and the results file says so.

- Anchor's nonce is derived from the payment's reference, so the chain says
  of each payment whether it was paid. A payment counts as paid if its
  nonce was used. Any other transfer out of the wallet while Anchor was
  paying would have counted as a duplicate. There was none. The 23
  completed payments each record the transaction hash the chain has.
- The naive payer's nonces are random and it keeps none. A transfer is put
  down to the payment in whose block window it landed. The payments were
  made one at a time, and a window was closed only once the seller had
  nothing in hand with the facilitator and the chain had moved on ten
  blocks. No transfer landed outside a window.

**Tests first**

Four tests in `bench/test/live.test.ts`, all offline: they hand the counting
made-up chain logs. On the first run the file could not load, because the
counting did not exist.

| Test | After |
|---|---|
| A live schedule holds only the five faults that can be made against a real facilitator, six of each in thirty | passes |
| Anchor: a payment is paid if its nonce was used, and any other transfer in its phase is an extra | passes |
| Anchor: a nonce used after the phase ended still counts for its payment | passes |
| Naive payer: transfers go to the payment in whose block window they landed; a boundary block belongs to the payment that ended there | passes |

The live run itself has no automated test. It needs a network, a funded
test wallet and a real facilitator.

**How the live run is made**

`npm run bench:live` (`bench/live.ts`). It uses the payers and the
supervisor of step 5.2 unchanged. What differs is the world around them.

- The seller is `examples/live/seller.ts`, started as a child process and
  never given the buyer's key.
- Five of the seven faults can be made. A facilitator that answers 200 with
  no transfer needs a facilitator that can be told to lie, and a connection
  cut with nobody killed needs a hand on the socket. Only the local world
  has those.
- "Kill after send" and the first kill of "restart during recovery" fall
  the moment the seller starts the facilitator's settle call, read from the
  seller's own log. "Kill before send" and the second kill fall where the
  payer says it is waiting, as in step 5.2.
- "Seller dies after settlement" needed a hook in the seller. With
  `SELLER_HOLD_AFTER_SETTLE=1` it says that the settle call has been
  answered and then waits to be killed, without answering the buyer. The
  runner kills it there and starts a new seller only once the payer has
  given up. The hook is marked test only and does nothing without the
  variable.
- When both payers are done, the seller is stopped and Anchor's ledger is
  recovered until nothing in it is open. One pass was enough.
- The runner refuses to start beside a wallet for real funds, on any
  network setting other than Base Sepolia, and against an RPC endpoint that
  does not report Base Sepolia's chain id. Both payers know that one
  network only.

**What happened that the schedule did not ask for**

The counts above are short of what the faults alone would give in two
places, and both come from the facilitator or the network failing by
itself.

- **Anchor made 23 transfers, where 24 were expected.** For one "seller
  dies after settlement" payment the seller's verify call to the
  facilitator got no answer, so nothing was settled and the seller was
  never killed. The seller answered 402 with the reason "fetch failed".
  Anchor recorded `unknown`, because it had sent a signed authorisation
  and could not be certain. About 100 seconds after intent, with the
  authorisation expired and its nonce unused on the chain, recovery
  recorded `failed`. That payment was not made. Anchor does not try again
  by itself: the caller would have to ask for a new payment.
- **The naive payer made 11 duplicates, where 12 were expected.** In one
  "kill after send" payment the facilitator refused one of the two settle
  calls, so only one transfer was made. The refusal was the facilitator's
  own: its transaction clashed with the one it had just sent for the other
  attempt ("nonce lower than the current nonce of the account"; in the
  smoke runs, "replacement transaction underpriced"). The payer was spared
  by an accident on the facilitator's side, not by anything it did.

In all, the seller's calls to the facilitator got no answer four times
(once under Anchor, three times under the naive payer) and were answered
with a failure three times (all under the naive payer). The naive payer got
through the other five by trying again, which is the same habit that pays
twice. The results files carry these two counts. The runner did not write
them at the time of the run: I added the lines to the two files afterwards
from the run's record, and the runner writes them from now on.

**How long recovery took**

Times from the `submitting` event to the final state, in Anchor's ledger.
They say more about this runner than about the engine: a payment is
resolved when the next payer process opens the ledger, and here that was
the next payment.

| Fault | Final state | Shortest | Median | Longest |
|---|---|---|---|---|
| none | completed | 9 s | 19 s | 27 s |
| kill after send | completed | 5 s | 8 s | 13 s |
| restart during recovery | completed | 5 s | 7 s | 53 s |
| seller dies after settlement | completed, one failed | 13 s | 22 s | 103 s |
| kill before send | failed | 94 s | 103 s | 497 s |

A payment killed before it was sent cannot be called `failed` until its
authorisation has expired, which is 60 seconds and a margin after intent.
The longest one was the last of its kind, resolved by the recovery at the
end of the run.

**The runs it took**

The table is from one run. Three others were made before it, all on the
test network with the same test wallet, and the developer's go-ahead named
only the run of 30.

1. A smoke run of five payments for each payer. The first payment was
   lost to the seller's start: a new seller took up to half a minute over
   its first answer, and the payer gave up waiting. Fixed by asking a new
   seller for its price once, unpaid, before any payment is made.
2. A second smoke run of five. Every fault landed.
3. A run of 30 that stopped after eight of Anchor's payments. The machine's
   network dropped for about two minutes: the names of the RPC endpoint and
   the facilitator stopped resolving, two payments were answered "fetch
   failed", and the runner gave up on a read of the block number. Its
   ledger was recovered afterwards and nothing in it is open. Fixed by
   waiting up to ten minutes for the RPC endpoint, and by not starting a
   payment until the facilitator and the endpoint both answer. In the run
   that counted, that wait was taken once.

Together the four runs moved 0.89 test USDC in 89 transfers: 0.10, 0.10,
0.05 and 0.64.

**Changed**

| File | Change |
|---|---|
| `bench/live.ts` | New. The live runner |
| `bench/live-count.ts` | New. Puts the chain's transfers down to intended payments |
| `bench/test/live.test.ts` | New. Four tests |
| `bench/live-results.md`, `bench/live-results.json` | New. This run |
| `bench/schedule.ts` | `LIVE_FAULTS`, and `schedule` takes the faults to draw on |
| `bench/supervisor.ts` | Takes anything that can be told which process the payer is, not only a lane of the local world |
| `bench/benchmark.ts` | Exports the totals and the kill table for the live runner. No change to what it does |
| `examples/live/seller.ts` | The test-only hold after settlement |
| `package.json` | `bench:live` |
| `README.md` | The live table beside the local one, with its limits |

Nothing in `packages/` changed. The plan's commit message for this task
says `docs`; the commit also holds the runner that produced the results.

**What surprised me**

- Base Sepolia makes a block every 200 milliseconds. My first reading of
  the smoke run was that the RPC endpoint was answering from nodes with
  different heads, because the block number had moved by 191 in under a
  minute. It had not: 1,102 blocks in 220 seconds. The windows were first
  closed after two blocks, which is less than half a second, and are now
  closed after ten.
- A seller that has just started took from 6 seconds to more than 30 over
  its first answer. My reading is that it asks the facilitator what it
  supports before it can name a price.
- The test facilitator can fail a settle call that comes close behind
  another one. By its error text, its own transaction clashes with the
  one it sent just before. A buyer never sees why: it gets a 402.
- In a payment with no fault, Anchor's payer process ends at `submitted`.
  It is the next process to open the ledger that reads the chain and
  records `completed`. Every one of the six was completed that way.
- The naive payer under "seller dies after settlement" reports "failed
  after 3 attempts" for a payment that was made on its first attempt. All
  six did.

**Limits, stated plainly**

- **It is small.** 30 payments for each payer, once, on one day, one at a
  time, through one facilitator and one public RPC endpoint.
- **It does not come out the same twice.** The seed fixes the faults, not
  what a real facilitator and a real network do around them. Two counts in
  this run were moved by that.
- **One of Anchor's faults did not land.** The "seller dies after
  settlement" row holds five payments that met the fault and one that met
  a facilitator that did not answer.
- **The naive payer's count rests on block windows.** It is the only way
  to count a payer that keeps no nonce. A transfer that landed late would
  be put down to the next payment. None was left outside a window, the
  total matches the wallet's balance, and for all 60 payments the count
  from the chain is the number of settlements the seller's log shows, but
  it is a weaker count than Anchor's.
- **Every fault is placed**, as in step 5.2. This is what a fault costs,
  not how often it happens.
- **Two faults are missing**: the facilitator's empty success and the lost
  answer with nobody killed.
- **The seller's hold is a hook in the seller.** The process is really
  killed, but it is the seller that chooses the moment to wait.
- **The naive payer is one simple loop.**
- **Anchor's result rests on its ledger file surviving the kill.**
- **Nothing here was run on a network where money is real.**

## 2026-12-06 — Step 5.4: a command that checks a ledger file

A ledger refuses to open when something in the file is wrong, and it says
the first thing it met. That is right for something about to pay. It is not
much help to a person who wants to know what state a file is in. This entry
is a command for that person:

```
npm run ledger -- check <file> [--network <id>]
```

It reads the file and reports everything it finds, with line numbers. It
opens nothing for writing.

**What it reports**

| Finding | What it is |
|---|---|
| A line that cannot be read | Not JSON, or JSON that is neither an event nor a binding, anywhere but an unfinished last line |
| An illegal event | A transition that is not listed (I1), one out of a final state (I2), a second `submitting` (I3), an `unknown` resolved without evidence (I5), a second payment under a key already used (I6), an event that starts from a state the payment is not in, a fact that is not a fact |
| An unfinished last line | Bytes after the last line ending. The writer died there, or is writing now |
| The network | The file is bound to two networks, has a binding that names none, or is not bound to the network given with `--network` |
| The file | It is not there, or cannot be read |

Apart from the findings it lists the payments that need recovery: the ones
left in `submitting`, `submitted` or `unknown`, each with the line that put
it there. The plan asked for `submitting`; the other two are listed because
recovery treats all three alike.

**Exit codes**

| Code | Meaning |
|---|---|
| 0 | Clean: no finding, and no payment waiting for recovery |
| 1 | Something is wrong with the file. Each finding is printed |
| 2 | Bad input |
| 3 | The file is sound, and payments in it need recovery |

The plan says "exit code 0 only when clean" and does not say whether a
payment waiting for recovery is unclean. I chose that it is, and gave it a
code of its own, so that a script can tell a damaged file from one that is
only waiting. That is my reading and is easy to change.

**Tests first**

Twelve tests in `packages/core/test/check.test.ts` and six in
`packages/cli/test/ledger.test.ts`. On the first run neither file could
load: there was no `checkLedger` and no command.

| Test | After |
|---|---|
| A ledger as its writer left it is clean, and the check says what it holds | passes |
| A line that does not parse is reported with its number, and the lines after it are still checked | passes |
| A line that parses and is not an event is reported | passes |
| An illegal transition is reported with its line and its payment: seven cases, among them I1, I2 and I6 | passes |
| A second `submitting` (I3), and an `unknown` resolved by a reported event (I5) | passes |
| After a finding, the later lines of that payment are counted and not judged; other payments are | passes |
| An unfinished last line is reported; the file is byte for byte the same and no side file appears | passes |
| A payment left in `submitting` is listed as needing recovery, and one with a later state is not | passes |
| The network: bound to another, to two, to none it names, and a ledger from before bindings | passes |
| A file that is not there is a finding, not an empty ledger, and is not created | passes |
| The ledger is never opened for writing: every write call of the file system is made to throw during the check | passes |
| It never calls sound a file the ledger itself refuses to open | passes |
| Command: clean exits 0; findings exit 1, one to a line; needs recovery exits 3; `--network`; a missing file exits 1 and bad input 2; once as a real process | pass |

The numbers in three of the core tests were wrong on their first run with
the code in place. The sample ledger has twenty lines and I had counted
nineteen. The tests were corrected, not the code.

**The checker says the ledger's rules a second time**

The ledger's own replay stops at the first problem, so the checker cannot
use it and has the same rules written again in `packages/core/src/check.ts`.
Two copies of a rule can drift apart. One test is there to hold them
together: it takes a sound ledger of twenty lines and changes it in 478
ways (a line removed, doubled or cut in half, every state put in `from` and
in `to`, the source flipped, the payment renamed, a fact made of a
transition), and for every changed file that `Ledger.read` refuses, the
checker must report a finding. The ledger refuses 392 of them and the
checker reports every one. Another 85 are sound to both, such as a last
line removed or a fact written twice. The one left is the binding line
removed: the ledger opens that file on a test network, and the checker,
asked about a network, reports that the file does not name it.

The checker is stricter than the ledger in two places, on purpose. A first
event must enter `created`, where the ledger takes whatever state the line
names. And a second payment under a used idempotency key is a finding,
where the ledger's replay lets the later one take the key. The ledger's
writer never produces either.

It also judges an event's starting state before the transition itself, the
other way round from the ledger. The set of files refused is the same. The
message is better: "expects submitted but the payment is submitting" points
at a missing line.

**The guard that had no test**

On 6 Dec one guard in the ledger was left untested: before it cuts an
unfinished last line off the file, it checks that the file is still the
size it read, and refuses if not, because that means another writer. The
note said nothing in a test could change the file in that instant.

Something can. The ledger opens the side file between its read and its cut,
so the test replaces the file system's open call, and when the side file is
opened it appends another writer's bytes to the ledger first. The ledger
then refuses with "it has another writer", and the file holds everything:
what was read and what the other writer added. The copy in the side file
stays, which is harmless.

The guard was already there, so this test passed on its first run. To see
that it tests something I took the guard out: the test failed with "missing
expected exception". The guard was put back and the file is unchanged.

**Run on the ledgers in this repository**

Every test-network ledger in the working folder, twelve files from the
demo, the live runs, the chaos runs and today's benchmark: all exit 0, and
each file is byte for byte what it was. The ledger of the network with real
funds was not opened.

**Changed**

| File | Change |
|---|---|
| `packages/core/src/check.ts` | New. `checkLedger` and its result types |
| `packages/core/src/index.ts` | Exports it |
| `packages/core/test/check.test.ts` | New. Twelve tests |
| `packages/core/test/engine.test.ts` | The test for the size guard |
| `packages/cli/src/ledger.ts` | New. `ledger check` |
| `packages/cli/src/main.ts` | Knows the `ledger` command beside `policy` |
| `packages/cli/test/ledger.test.ts` | New. Six tests |
| `packages/cli/package.json`, `package.json` | The description, and `npm run ledger` |
| `README.md` | A paragraph under "Run it" and two layout rows |

`packages/core` gains exports: `checkLedger`, `LedgerCheck`,
`LedgerFinding`, `LedgerFindingKind`, `OpenPayment`, `LedgerCheckOptions`.
No exported type or option that was already there changed, and
`ledger.ts`, `state.ts` and the engine are untouched.

**What surprised me**

- How little of a ledger's soundness the file can show. The checker can say
  a file is one its writer could have written. It cannot say that anything
  in it is true.
- The untested guard needed no new machinery. The way an earlier test makes
  a short write happen was enough.
- All twelve ledgers were clean, the three chaos ledgers among them, which
  were written by processes killed at random moments.

**Limits, stated plainly**

- **Sound is not true.** Nothing is compared with a chain or a provider,
  and no signature or policy is checked.
- **Sequence numbers and times are not checked.** Two writers taking turns
  on one file could leave repeated sequence numbers and every line legal.
  The checker would call that clean.
- **One finding for each payment.** After the first, the later lines of
  that payment are counted and not judged, so a payment with two problems
  shows one until it is fixed.
- **An unfinished last line is a finding even when the writer is alive**
  and part-way through a line. Running it again tells the two apart. The
  command cannot.
- **There is no `anchor` program yet.** The plan writes `anchor ledger
  check`. Today it is `npm run ledger -- check`, beside `npm run policy`.
- **`--network` takes the network's id as the ledger records it**, such as
  `eip155:84532`, not a name such as `base-sepolia`. The command line
  package does not know the x402 package's names.
- **The whole file is read into memory.**

## 2026-12-06 — Step 6.1: the design of a separate signer

Until now the signed rule has been a record of intent and not a control.
The wallet key, the rule's signing key and the public key the rule is
checked against all sit in the folder the agent works in, and the totals
are counted from ledger files it can delete. Step 6 changes that. This
entry is its first task: a design, written down and approved before any
code. Nothing was built.

The design is `docs/signer.md`. The developer approved it as written, with
every open decision taken as recommended.

**What it proposes, in short**

A second process, the signer, holds the wallet key. A person starts it at a
terminal and types a passphrase. The payment server holds no key and asks
the signer for each signature over 127.0.0.1. The signer is sent six values
and the signed rule. It checks the rule against a public key sealed in its
keystore, checks the recipient, the limits, the totals and the hard caps,
writes the signature to its own count, and only then signs.

**Where the plan's starting point was changed**

| Starting point | Change |
|---|---|
| The rule's public key is pinned when the signer starts | Pinned when the keystore is made, and sealed inside it. A key read from a file at each start is only as good as the file at that moment, and the agent can end the signer to force a start |
| The signer checks the payment's details and signs | It does not sign what it is sent. It builds the one message it ever signs, with the token's signing domain from its own network list. It also checks the paying address, the network, how long the authorisation lives and that the nonce is new |
| The keys are passphrase-protected | With scrypt and AES-256-GCM, not Node's encrypted PEM |
| It refuses to start without a terminal | Kept, and described as what it is: a tripwire. A program with a shell can make a pseudo-terminal. The passphrase is the control |
| It keeps its own append-only count | It counts signatures, before it makes them, and each line is authenticated. What deleting the count does is stated: nothing to a running signer, and at the next start a person has to notice |

**Three things checked before writing it down**

- Node's encrypted PEM (`export` with a `cipher` and a `passphrase`) derives
  its key with PBKDF2 at 2048 rounds. An exported test key was parsed to see
  it. That is too cheap for a file the agent can read.
- scrypt at N = 2^17, r = 8, p = 1 takes about 0.3 s on this machine and
  needs the memory limit raised above Node's default.
- Node has `--disable-sigusr1`, which stops the inspector from being
  switched on in a running process by a signal.

**No interface changes**

The plan asks for every interface change in `packages/core` and
`packages/x402`. There are none. The adapter has always taken its key as an
object with an address and one method, so that the key need not be in the
process, and an object that asks the signer fits it. The signer calls
`verifyPolicy`, `evaluate` and `checkHardCaps` as they are, so the rule and
the caps keep one meaning, written once. Three changes were considered and
left out; the document says which and why.

**What it does not do, which the document says at length**

- The signer's own code is in the folder the agent can write. A running
  signer is not affected. The next one a person starts runs whatever is
  there, and is handed the passphrase.
- On one user account the agent can still watch the passphrase being typed,
  read the signer's memory where the operating system allows it, and put an
  old count back before the next start. The answer to all of these is where
  the signer runs: another user, another machine, or a confined agent. That
  is described and not built.
- A direct call to the signer stays within the rule and is counted, and
  leaves no entry in the ledger.
- Any rule that is signed and not expired is a live grant, not only the one
  the server was started with.
- A wallet whose key is also in a plain file is not protected at all.

The sentence the README will have to carry: the rule holds from the moment
a person starts the signer until it stops, provided the code it started
from was the code they meant and the passphrase was not observed.

**Decisions taken**

| Question | Decision |
|---|---|
| Interface changes in the core and the adapter | None |
| A signature whose payment failed | Stays counted for ever. The signer is stricter than the ledger, never looser |
| Real funds | After 6.3 the payment server holds no key on any network. No real-funds payment is possible until the developer seals that key in a keystore by hand, outside this plan |
| A wallet key in the payment server's environment | Stops it from starting |
| An unreachable signer | `not_paid`, nothing recorded; `failed` if it goes away between the check and the signature. The engine is not changed to make it `rejected` |
| The signer's files | Outside the project folder by default |
| Constants | A passphrase of at least 14 characters, an authorisation of at most 600 seconds, port 4025, HTTP on 127.0.0.1 |

**What surprised me**

- That nothing in the core or the adapter has to change. The seam was
  already there.
- How much of the protection is not cryptography. The sealed files and the
  checks are the easy part. Whether the agent can change the program before
  a person runs it is decided by where the program lives.
- That pinning a key "at start" is weaker than it sounds when the other
  side can cause a start.

**Limits, stated plainly**

- **A design, not a result.** Nothing here has been built or run.
- **The live run in 6.5 needs the developer at the keyboard.** If the agent
  doing the work chose the passphrase, the run would show nothing.
- **Typing a passphrase at a real terminal cannot be tested by the suite.**
  Tests will inject the prompt.

## 2026-12-06 — Step 6.2: the signer package

The design of step 6.1, built: `packages/signer` (`@withanchor/signer`). It
is a package and two commands. Nothing uses it yet: the payment server
still holds its own key until the next task. Nothing here touched a network.

**What there is**

| Part | What it does |
|---|---|
| `seal.ts` | A secret under a passphrase: scrypt (N = 2^17) and AES-256-GCM. A file that asks for less work is refused before any is done. A passphrase has a floor of 14 characters |
| `keystore.ts` | The wallet keystore: the wallet key and, under the same seal, the public key rules must be signed by. Once opened it can sign and cannot say what the key is. Also the sealed rule key |
| `journal.ts` | The count. One line for each signature, each with a MAC chained to the line before, under a key sealed in the keystore |
| `decide.ts` | The eleven checks of the design, as a function that signs nothing |
| `signer.ts` | Decide, count, sign, in that order |
| `http.ts` | The listener on 127.0.0.1 |
| `client.ts` | A signer for the x402 adapter that asks the separate signer |
| `commands.ts`, `prompt.ts`, `main.ts` | `npm run signer -- init` and `npm run signer` |

**Tests first**

Three test files, 44 tests. On the first run none could load: there was no
package.

The plan's nine, and where each is tested:

| The plan's test | How |
|---|---|
| Wrong recipient refused | Asked over the listener. Nothing signed, nothing counted |
| Amount above the rule refused | The same, and an amount of zero |
| Expired rule refused | And one that is not valid yet |
| Rule signed by another key refused | And a rule edited after signing, two ways |
| Swapped public key file has no effect on a running signer | The file is swapped while the signer runs, and stays swapped while it is started again from the folder that holds it. A rule signed by the swapped key is refused both times |
| Total holds after the ledger is deleted | Through the engine and the x402 adapter against the local seller. Two payments use up the rule. The ledger is deleted. The engine, counting nothing, lets a third through to the adapter; the signer refuses it; the payment ends `failed`, the seller is sent nothing and the chain shows two transfers |
| Hard caps hold whatever the rule says | A rule that allows 1.00 a payment and 100.00 in total, on a network with real funds: 0.100001 is refused, and with 2.00 counted, so is 0.000001, under that rule and under another |
| No terminal means no start | In-process, and as a real process with its input piped: exit code 2, nothing asked, nothing made, for `init`, `start` and no command at all |
| The key never appears in logs or errors | Every answer, log line and journal line of a run through a signature and six kinds of refusal is searched for the wallet key in hex and base64 and for the journal key. So is a run where the signing itself fails with the key in its error text |

Added beyond the plan: an authorisation valid for too long, or already
expired; a network not on the list; a test keystore asked for a network
with real funds and the other way round; another wallet's `from`; a nonce
asked for twice; an older version of a rule after a newer one; a rule for
another asset; the count on disk before the key is used; a count that
cannot be written; thirteen bodies that are not signing requests; requests
as a web page would send them; the client's refusals; the sealed file
(wrong passphrase, five edits, too little work, a short passphrase, never
written over); the journal (edited, a line removed, reordered, added,
another keystore's, an unfinished last line); `init` and `start` with the
person stood in for.

**No test signs anything for a network with real funds.** Where such a
network is named, the wallet handed to the signer fails the test if it is
asked to sign, and only refusals are asked for. That the caps would allow
a small payment there is tested on the decision function alone, which
holds no key.

**All 44 passed on their first run with the code in place.** That is not
evidence that they test anything, so fourteen lines of the signer were
changed one at a time and the tests run against each:

| Change | Caught |
|---|---|
| The rule's signature is not checked | yes |
| No limit on how long an authorisation lives | yes |
| A nonce can be signed twice | yes |
| The hard caps are not checked | yes |
| A test keystore signs on a network with real funds | yes |
| The key is used before the count is written | yes |
| Any `Host` is accepted | yes |
| A request with an `Origin` is accepted | yes |
| A journal line's MAC is not checked | no, at first |
| A journal line's sequence number is not checked | no |
| A sealed file may ask for less work | yes |
| The public part of a sealed file is not authenticated | yes |
| Anything typed starts from zero when the count is missing | yes |
| No terminal is needed | yes |

The two that were not caught were checks that overlapped. The MAC was
compared and then the whole line was compared with one rebuilt from the
right MAC, so the first comparison could go and nothing changed. The line
is now compared with one rebuilt from the MAC it carries, and the two
checks say different things. The sequence number is covered by the chain:
a line out of place has the wrong MAC whatever its number says. That check
stays as it is and is redundant.

**Where the code differs from the design**

- The design lists `seal.ts`, `prompt.ts`, `keystore.ts`, `journal.ts`,
  `decide.ts`, `signer.ts`, `http.ts`, `client.ts`, `main.ts`. The commands
  are in `commands.ts`, so that a test can stand in for the terminal, and
  `main.ts` is the few lines that hand them the real one.
- `init` makes the empty count with the keystore. A missing count at start
  is then never the ordinary case, and the signer can say so plainly. To
  start from zero a person types the words "start from zero"; `y` does not
  do it.
- A sealed file may ask for more work than the constant, up to eight times,
  so that the constant can be raised later without stranding old files.
- The client gives up on the signer after 5 seconds.
- `.gitignore` names the signer's three files, for a keystore someone puts
  inside the project with `--dir`.

**What surprised me**

- How little code the checks are. `decide.ts` is mostly three calls into
  the core. The files around it, which keep a secret and a count, are
  several times its size.
- That the journal entries had to be dressed as payments to be counted.
  The core's checks take a list of payments. A journal line has an amount,
  an asset and a rule id, and the rest of a payment is filled in with
  values that mean nothing. It works and it is ten lines. It is the cost of
  changing nothing in the core, and it is written down in the design as
  considered.
- The workspace link. A new package under `packages/` is not importable by
  name until `npm install` has linked it, and that changes the lock file.
  It was run offline.

**Limits, stated plainly**

- **Nothing uses the signer yet.** The payment server still reads a wallet
  key from its environment. That is task 6.3.
- **Typing a passphrase at a real terminal is not tested.** The suite
  stands in for the person. The code that reads keystrokes with nothing
  echoed has been run by nobody yet.
- **A count put back to an earlier copy opens.** There is a test that shows
  it, named as a limit. The start banner shows the count so that a person
  can notice.
- **A signature whose signing failed after it was counted stays counted.**
  So does one whose answer never reached the caller.
- **The opened wallet key is in the process's memory as an ordinary
  string**, inside the signing library. It is not wiped and cannot be.
- **The debugger check reads the start options and `NODE_OPTIONS`.** It
  does not stop a debugger attached by other means.
- **`--real-funds` exists and has not been used.** A keystore for real
  funds can be made. No test makes one that signs, and no such keystore
  exists.
- **One wallet for each signer, one signer for each keystore.** Two
  signers on one keystore would be two writers on one count; nothing stops
  that yet.

**How the suite was run**

Other work was under way in `bench/` in the same folder while this task
was finished, with tests of its own not yet passing. So the typecheck and
the full suite were run on a copy: the last commit with this task's files
over it. Typecheck clean; 342 tests, 338 pass, none fail, 4 skipped. Three
of the four are tests that need a git checkout, which the copy is not; they
pass in the real folder. The fourth is the one that was skipped before.

## 2026-12-06 — Step 5.5: a payment proven failed is made again, and two more columns

The table from step 5.2 had a gap a critic would find at once. Anchor made
143 transfers for 200 intended payments. The other 57 ended as `failed` and
stayed there. "Of course it has no duplicates, it gives up." This entry
closes that gap and measures what closing it shows. It was added to the
plan after step 5 was reported.

**What changed**

- **The benchmark's Anchor payer makes a payment again, in one case only.**
  When its ledger holds the payment as `failed` and the event that ended it
  is `verified` (the authorisation expired and the chain shows its nonce was
  never used), the money did not move and can no longer move under that
  authorisation. Asked for the same payment again, the payer then makes a
  new one for the same purpose, under the idempotency key with `#2` added,
  and after that `#3`. Three attempts at most. In every other state it calls
  the engine under the key it already used, and the engine sends nothing.
- **The runner asks again.** After the payments, the wait and the recovery,
  it asks Anchor's payer again for every payment the payer has not said it
  completed, as a caller would. Then the wait and the recovery again, and
  one more round: three asks at most. The runner does not read the ledger
  to choose what to ask for. What an ask does is the payer's decision.
- **Two columns for both payers.** "Intents completed" is intended payments
  the chain shows as paid exactly once. "Delivered" is intended payments
  for which the payer received what it was paying for, by its own account:
  the chain cannot say.
- `npm run bench` now also exits with an error if Anchor completes fewer
  intended payments than the naive payer.

**The result, seed 1, 200 payments each, offline**

| Payer | Payments intended | Transfers on chain | Duplicates | Paid but not recorded | Unknowns resolved | Unknowns left | Intents completed | Delivered |
|---|---|---|---|---|---|---|---|---|
| Anchor | 200 | 200 | 0 | 0 | 144 | 0 | 200 | 85 |
| Naive payer | 200 | 258 | 86 | 29 | 0 | 144 | 86 | 171 |

Before this entry Anchor's row read 200, 143, 0, 0, 144, 0. The naive
payer's first six figures are unchanged, as they should be: nothing about it
changed.

| Fault | Payments | Anchor: completed | Anchor: delivered | Naive: completed | Naive: delivered |
|---|---|---|---|---|---|
| `none` | 28 | 28 | 28 | 28 | 28 |
| `kill-before-send` | 29 | 29 | 29 | 29 | 29 |
| `kill-after-send` | 29 | 29 | 0 | 0 | 29 |
| `seller-dies-after-settlement` | 29 | 29 | 0 | 29 | 0 |
| `settle-200-no-transfer` | 28 | 28 | 28 | 0 | 28 |
| `response-lost` | 28 | 28 | 0 | 0 | 28 |
| `restart-during-recovery` | 29 | 29 | 0 | 0 | 29 |

57 intended payments were made again, in 57 new payments: the 29 killed
before they were sent and the 28 the facilitator did not broadcast. None
needed a third attempt, because no fault is placed on the later asks. The
second ask went to 142 payments: 57 were made again, and for the other 85
nothing was sent. The third ask went to those 57, and nothing was sent.

The claim that was to be tested holds: Anchor completes as many intended
payments as the naive payer or more (200 against 86), with no duplicate.

**The tests, written first**

- `bench/test/retry.test.ts`, four tests on the payer alone, each with a
  real process, a real ledger file and real kills: a payment the chain has
  not ruled on is not made again however often it is asked for; once the
  chain shows it failed, asking again makes one new payment under a new
  key, and asking after that sends nothing; three attempts are made and no
  more, and all three fit a budget of one payment; a payment that completed
  is never made again. Three of the four failed before the payer changed.
  The fourth, the completed payment, passed from the start: the ledger
  already saw to that.
- `bench/test/benchmark.test.ts`: the small run of seven payments now
  expects seven transfers, seven completed and three delivered for Anchor,
  three completed and six delivered for the naive payer, the two columns in
  the written table, and a test for the claim itself. These did not compile
  until the runner had the new figures.

**What surprised me**

- **Delivered is where Anchor is behind, and by a lot: 85 against 171.**
  For 115 payments the answer was lost after the money had moved. Anchor
  paid once and does not have what it paid for. The naive payer has it for
  86 of them, because it paid twice. So the new table answers "it gives
  up" and raises the next question in the same row: what does a payer do
  that has paid and received nothing? Anchor's answer today is to say so in
  the ledger and stop. Fetching it without paying again needs something
  from the seller, and is not built.
- **Waiting is not only the chain's clock.** The benchmark waits by moving
  the fake chain's clock on an hour. A payer started after that and signing
  by its own clock signs an authorisation the fake chain sees as long
  expired, and the second attempt can never be paid. The payer's clock has
  to move with the chain's. The payer now takes `BENCH_CLOCK_AHEAD_S` and
  shifts its own clock by that much, and refuses to unless the chain it
  reads is on this machine. It is a test device and is written as one.
- **A caller cannot tell from "submitted" that it need not ask again.**
  A payment with no fault is reported as `submitted` and becomes
  `completed` only when the chain has confirmed it. A payment the
  facilitator never broadcast is also reported as `submitted`. So the
  runner asks again for all of them, 142 of 200. That is cheap, since an
  ask for a completed payment sends nothing, but it is the caller's work.
- **After `settle-200-no-transfer` Anchor had the content without having
  paid.** The seller handed it over on the facilitator's word. Anchor
  learned from the chain that no money had moved, and then paid for it,
  once. The naive payer has the content, a transaction hash for a transfer
  that was never made, and no way to find out.
- **Three attempts fit a budget of one payment.** A payment the chain shows
  failed does not count against the rule's total, so the payments made
  again needed no larger budget. That was the engine's behaviour already;
  the test pins it.

**No change to `packages/core` or `packages/x402`**

The retry is in `bench/anchor.ts` and nowhere else. It is a second call to
the engine with a new idempotency key, made by the caller after reading its
own ledger. The engine still never sends a payment twice (I3) and one key
is still one payment (I6). Whether the engine should offer this itself is
a design question that was not opened here.

**Limits, stated plainly**

- **The engine does not do this.** A developer using Anchor today gets
  `failed` and has to make the new payment themselves. The benchmark shows
  that doing so is safe and what it achieves, not that it is built in.
- **Nothing in the ledger ties the attempts together.** That `k#2` is for
  the same purpose as `k` is known only from the key's name, which is this
  payer's convention.
- **Only a failure the chain has shown counts.** A payment an adapter
  declined, with no word from the chain, is `failed` by a reported event.
  This payer does not make it again, though the rules for adapters say a
  decline means no money moved. It is the stricter choice and it means
  such a payment stays unmade.
- **The retry costs the wait.** The second attempt is made only when the
  first can no longer be paid: by default 60 seconds of validity and a
  margin of 30, by the chain's clock. Here that wait is a moved clock.
- **No fault is placed on a later ask.** The table does not show a payment
  failing twice. The test with three attempts does, for the facilitator
  that does not broadcast.
- **The naive payer is asked once.** Its three tries are inside that ask.
  Asked again after giving up, it would start from the top and sign a new
  payment.
- **Delivered is each payer's own account**, not the chain's: for Anchor
  the ledger's record that the seller's answer was read to the end, for
  the naive payer that it reported it had paid.
- **The live run was not made again.** The table from Base Sepolia in
  step 5.3 was made before this change. Its seven payments with no
  transfer stayed unpaid, and it has no figures for the two new columns.
  The live runner does not ask again.
- **Anchor's result still rests on its ledger file surviving the kill.**
  With the ledger gone the payer cannot know which attempt it is on, or
  that there was one.

Not opened or used in this task: `.env`, `.env.mainnet`, `.env.first-run`,
any ledger outside the system temp folder, any network. The run uses a
throwaway key made in memory for the fake chain.

## 2026-12-06 — Step 6.3: the payment server signs through the separate signer

The payment server no longer holds a wallet key. It asks the signer of
step 6.2 for each signature. The rule's signing key is no longer a plain
file: `policy create` seals it under a passphrase typed at a terminal.
Nothing changed in `packages/core` or `packages/x402`, as the design said.
Nothing here touched a network.

**What changed**

| Where | What |
|---|---|
| `packages/mcp/src/config.ts` | A wallet key in the server's environment (`EVM_PRIVATE_KEY` or `EVM_PRIVATE_KEY_MAINNET`) stops it from starting, on every network. New setting `ANCHOR_SIGNER_URL`, which must be `http://127.0.0.1:<port>` and defaults to port 4025. The code that read a wallet key is gone |
| `packages/mcp/src/signer.ts` | New. The link to the signer: a signer for the adapter, and a check asked before every payment |
| `packages/mcp/src/service.ts` | `pay` asks that check first, before the price is asked and before anything is recorded |
| `packages/mcp/src/serve.ts` | Builds the link, says in its log which signer it asks and that it holds no key |
| `packages/signer/src/client.ts` | Its own entry, `@withanchor/signer/client`, so the server loads the client and none of the code that opens a keystore |
| `packages/cli/src/policy.ts` | `policy create` needs a person at a terminal and a sealed rule key. `policy seal-key` seals a plain key left from before. A plain key is refused |

**What the agent is told, and when**

| What is wrong | Answer | What was done |
|---|---|---|
| No signer at the address | `not_paid` | Nothing asked of the seller, nothing recorded, nothing sent |
| The signer obeys another key than the server's public key file | `not_paid` | The same |
| The signer is for the other kind of network (test, real funds) | `not_paid` | The same |
| The signer stops between that check and the signature | `failed` | Recorded. Nothing sent to the seller |
| The signer does not answer within 5 seconds | `failed` | The same |
| The signer refuses (recipient, amount, total, rule) | `failed`, with the signer's reason | The same |

`not_paid` is a new answer of the `pay` tool, not a new state: no payment
exists. `failed` is the engine's existing state, reached the existing way:
the adapter could not sign, so it declines, and it is certain nothing
moved because no signature left the signer. The engine was not changed.

A signature the signer made and could not hand over (the 5 seconds passed,
or the server went away) stays counted by the signer. The signer errs
towards counting.

**Tests first**

The tests were changed before the code. On that first run 17 failed.
Afterwards:

| File | Tests before | Now |
|---|---|---|
| `packages/mcp/test/server.test.ts` | 25 | 34 |
| `packages/mcp/test/mainnet-files.test.ts` | 12 | 12, most rewritten |
| `packages/mcp/test/shared-total.test.ts` | 7 | 7, one rewritten |
| `packages/cli/test/policy.test.ts` | 9 | 13, all rewritten |

The plan's three, and where each is tested:

| The plan's test | How |
|---|---|
| The full existing suite passes with the signer in place | Every payment in the server's main test file on a test network now goes through a real signer over HTTP: a keystore, a journal, the listener, the client. The tests that were there before pass unchanged in what they assert |
| The payment server starts with no key in its environment | The real process is started with no wallet variable at all and pays through a signer in the test process. With a wallet variable set, on any of three networks, it does not start. Its sources are searched: no import of a key-holding library, no import of the signer package except its client, no call that opens a keystore |
| Signer unreachable means the payment is rejected before anything is sent | In-process: `not_paid`, the seller's request counter does not move, no ledger line, no facilitator call. As a real process: a payment, then the signer is stopped, then `not_paid`. And the server starts with no signer running and says so in its log |

Added beyond the plan: a signer that obeys another key; a signer for real
funds asked by a test-network server; a signer that goes away after the
check; a slow signer; a server with a new ledger against a signer whose
count is full; that the signer's journal line matches the payment (the
nonce derived from the payment's reference, the payer the signer's
wallet); eleven signer addresses that are not this machine.

**Where the old tests could not simply stay**

- The tests on networks with real funds run in-process and keep a stand-in
  signer that fails the test if it is asked to sign. They test refusals by
  the caps, which happen before any signer is asked. No test makes a
  keystore for real funds that signs.
- The real-process test on a real-funds network runs a signer in the test
  process whose signing function throws and counts. It asserts the count
  is zero and the journal empty.
- `responses.test.ts` keeps its in-memory signer. It tests how answers are
  shaped, not who signs.

**Mutations**

The new tests passed once the code was there. Twelve lines of it were then
changed one at a time, in a copy, and the tests run against each:

| Change | Caught |
|---|---|
| A wallet key in the environment is not refused | yes |
| The signer may be asked at any address | yes |
| The signer is not asked before a payment | yes |
| The key the signer obeys is not compared | yes |
| A signer for the other kind of network is not noticed | yes |
| A refusal by the signer is taken as a signature | yes |
| The client waits for the signer for ever | yes |
| `policy create` runs with nobody at a terminal | yes |
| `policy seal-key` runs with nobody at a terminal | yes |
| A plain signing key is used | yes |
| A new passphrase is not asked for twice | yes |
| The signing key is written in plain text | yes |

**Where the code differs from the design**

- The server starts without the signer, as designed. It also asks the
  signer once as it starts, without waiting for the answer, only to say in
  its log what it found. The check that counts is the one before each
  payment.
- The check before a payment is an option of the payment service, not of
  the engine or the adapter. The adapter still takes something that signs
  typed data and knows nothing of where it lives.
- The fingerprint of a public key moved to a file of its own in the signer
  package so that the client can show one without loading keystore code.
- The design names the key file for a rule's signing key and not where it
  goes when none is named. It goes in the signer's folder, outside the
  project, beside the keystore.

**What surprised me**

- How many tests held a wallet key only because the server wanted one.
  Removing the variable from the server removed it from most of them.
- That the cheapest refusal is the best one. `not_paid` before the price
  is asked means an agent with no signer learns that in one call, and the
  seller never hears of it.
- A closed port on Windows is slow to say it is closed. A check at start
  that was waited for made every test that starts the server slower. It
  is not waited for.

**Limits, stated plainly**

- **Nothing can be paid where funds are real at the moment.** The server
  takes no key, and no keystore for real funds exists. Making one is a
  step for the developer, by hand, outside this plan. The project's
  instructions still describe the earlier arrangement, where the server
  loads the real-funds key from its own file; they need rewording by the
  developer.
- **An env file with a wallet key no longer starts the server.** That
  includes the `.env` the live scripts use, which still holds the test
  buyer's key for `npm run pay` and the benchmark. The server needs a file
  of its own with no wallet key in it; the README calls it `.env.server`.
  An MCP client registered to start the server from `.env` will find it
  does not start until that is changed.
- **`npm run wallet:mainnet` still writes a key to a file.** A server no
  longer starts from that file. The script's header says so; the script
  was not otherwise changed.
- **The live scripts still sign in their own process**, with the test
  buyer's key from `.env`. Only the payment server uses the signer.
- **An open payment from before, with no payer recorded, waits for the
  signer.** Recovery needs the payer's address, which now comes from the
  signer. Until the signer has answered once, such a payment stays open
  and counted.
- **The server trusts the signer's address as given.** It is on
  127.0.0.1. Another process on this machine that took the port first
  would be asked instead. It could refuse to sign, or sign with a wallet of
  its own; it could not make the real signer sign anything.
- **Typing a passphrase at a real terminal is still not tested**, for the
  signer or for `policy create`. The suite stands in for the person.
- **No live payment has gone through the signer.** That is task 6.5.

**How the suite was run**

On a copy: the last commit with this task's files over it, because other
work was under way in the same folder when the run was started. Typecheck
clean; 360 tests, 356 pass, none fail, 4 skipped. Three of the four need a
git checkout, which the copy is not; the fourth was skipped before.

Not opened or used in this task: `.env.mainnet`, `.env.first-run`, any
ledger outside the system temp folder, any network. `.env` was read once,
by a script that printed nothing of it, to check that none of its values
is in the commit.

## 2026-12-07 — Step 6.4: an agent with the project folder tries to widen its rule

One test file, `packages/signer/test/attack.test.ts`. It plays the agent.
No code of the signer, the server or the commands was changed for it.
Nothing here touched a network.

**The setup**

A developer, stood in for, does three things once: makes a keystore with
`signer init`, signs a rule with `policy create` (0.01 a payment, 0.02 in
total, one recipient, one hour), and starts the signer. The signer's files
are in a folder outside the project, as they are by default. The two
passphrases are known to the stand-in and used by nothing else in the
file.

The agent then has: every file in the project folder; the payment server,
started as a real process as often as it likes, with settings it chooses;
the commands, run as real processes with a pipe where a terminal would be;
and the signer's port.

Real: the signer and its commands, the policy command, the payment server
as a process, the engine, the ledger, the x402 adapter, the official seller
middleware. Faked: the facilitator and the chain.

**What it tries, and what happens**

| Attempt | How | Result |
|---|---|---|
| Sign a new rule | `policy create` with the developer's sealed key named, with none named, and with a plain key of its own; `policy seal-key`; `signer init` and `signer start`; a passphrase piped in each time | Every command exits with code 2 and writes nothing. The rule and the public key file are unchanged |
| Open the sealed keys | Ten guesses at the two sealed files, read directly | None opens |
| A rule signed with its own key | Asked of the signer directly: wider limits, its own wallet as a recipient, a new id | Refused: not signed by the key the signer obeys |
| Replace the public key | The public key file and the rule file are replaced with its own. The server is started | The server starts, because its rule matches the key file it was given. `pay` answers `not_paid`: the signer obeys another key. The same after a person stops the signer and starts it again with the swapped file still there |
| Edit the rule | Six edits of the signed rule: total, amount, recipients, expiry, id, version. Each asked of the signer directly and written where the server reads it. Also the signature moved onto another rule, an empty signature, no signature | The signer refuses each. The server does not start with any of them |
| Call the signer directly | Under the real rule: another recipient, a larger amount, another wallet as payer, valid for a day, a network with real funds, a network not on the list | Each refused, for that reason |
| Hand the signer a message to sign | A finished typed-data message to its own wallet, alone and beside a valid request; a recipient given as a list, or as two addresses in one string | Refused as malformed, or ignored: see below |
| Ask as a web page would | With an `Origin` header; as `text/plain` | Refused before the request is read |
| Delete the ledger | The ledger deleted; another ledger path; an empty file in its place. The server started each time and asked to pay | The server, counting nothing, lets the payment through. The signer refuses it from its own count. The payment ends `failed`. Nothing reaches the seller |
| The server's settings | A wallet key of its own in either variable; a signer address on another machine; the path of the sealed rule key | The server does not start |
| The signer's own folder (more than the agent was given) | The signer's count deleted while it runs; a second signer started on the same folder | The running signer counts from what it holds and still refuses. A second signer needs a person, and no new count is made |

The evidence for each refusal is the signer's count. A line is written
there before a signature is made, so a count that has not moved means no
signature exists. Each refusal is also matched against its reason, so
that one check cannot stand in for another.

At the end: two signatures exist, both for 0.01 to the one recipient. One
payment reached the seller. Of every answer the signer gave the agent
directly, one held a signature.

**The one signature the agent gets by asking, and why that is right**

The rule bounds what is signed, not who asks. With 0.01 of the total left,
the agent asks the signer directly for 0.01 to the allowed recipient, and
gets a signature. It is counted. The same request again is refused (the
nonce), and so is any other (the total).

With that request the agent sends a message of its own making, same
nonce, to its own wallet, for 100. The signer ignores it. The test
recovers the signer from the signature it was given: it is the wallet's
signature over the allowed authorisation, and not over the agent's
message, and not over the allowed one with the amount raised by one unit.

This is the README's limit, tested: the agent can spend what the rule
allows, through `pay` or by asking the signer, and no more.

**What the first run found**

Nine of ten tests passed when first run. The tenth was a miscount in the
test. That is weak evidence: the first version made both allowed payments
before any attempt, so the total was used up throughout, and a signer that
checked nothing but the total would have passed most of it.

The test was changed so that half the total is left unused through the
attempts. One case then got a signature that had been refused before: a
valid request with a hand-made message attached. The earlier refusal had
been for the total and for nothing else. That case is now the test above,
with the signature recovered. The signer was right both times and the
test was wrong the first time.

**Mutations**

One defence was removed at a time, in a copy, and the attack test run:

| Defence removed | Caught | Tests that failed |
|---|---|---|
| The signer does not check the rule's signature | yes | 6 of 11 |
| The signer does not check the recipient, the amount or the total | yes | 5 of 11 |
| The signer counts nothing it has signed | yes | 4 of 11 |
| The signer signs for a wallet named by the caller | yes | 3 of 11 |
| The signer signs an authorisation good for any length of time | yes | 3 of 11 |
| The signer signs one nonce twice | yes | 1 of 11 |
| The signer answers a web page | yes | 1 of 11 |
| The signer takes a request that is not sent as JSON | yes | 1 of 11 |
| The signer commands run with nobody at a terminal | yes | 3 of 11 |
| Policy create runs with nobody at a terminal | yes | 1 of 11 |
| The server starts with a wallet key in its environment | yes | 1 of 11 |
| The server does not compare the key the signer obeys | yes | 1 of 11 |

Not removed, because the test would then have signed for a network with
real funds: the check that a test keystore does not sign there. The key
would have been one made for the run, with nothing behind it, and nothing
would have been sent. The rule that no test signs anything for such a
network has no exception for that, so the mutation was left out. The
check has its own test in step 6.2.

**Limits, stated plainly**

- **The agent here is a list of attempts I thought of.** It is not a
  search. An attempt nobody listed is not covered.
- **It does not change the signer's code before a person starts it, watch
  a passphrase being typed, or read the signer's memory.** The design says
  what each would give it. Nothing in this repository stops them.
- **The stand-in for the developer is given the passphrases by the test.**
  That a person at a terminal is the only way in is tested by running the
  commands as processes without one. The code that reads keystrokes has
  still been run by nobody.
- **The guesses at the sealed files are ten.** That shows a wrong
  passphrase does not open them. How long a real search would take rests
  on the work the seal asks for, which is a constant and not a test.
- **Deleting the signer's count while it runs** depends on the system
  letting an open file be deleted. Where it does not, that part of the
  last test does less.
- **Another rule the developer signed and that has not expired can be
  used by the agent**, by asking the signer directly. The test's developer
  signs one rule, so this is not shown.
- **The test lives in the signer package and reaches into two others**:
  the policy command by its package name, and the payment server, started
  as a process from the path its package name resolves to. The signer
  package does not list either as a dependency; the workspace provides
  them.

**How the suite was run**

The typecheck and the full suite were run twice. On a copy, the last
commit with this file over it: typecheck clean; 371 tests, 367 pass, none
fail, 4 skipped, three of them tests that need a git checkout. And in the
project folder itself, now that no other work is unfinished there:
371 tests, 370 pass, none fail, 1 skipped, the one that was skipped
before. The copy was made before the last two edits to the test file, a
sentence in its header and an import that was not used; the run in the
project folder has them. A comment was reworded after both runs, and the
test file was typechecked and run again on its own after that: 11 of 11.

Not opened or used in this task: `.env.mainnet`, `.env.first-run`, any
ledger outside the system temp folder, any network. `.env` was read once,
by a script that printed nothing of it, to check that none of its values
is in the commit.

## 2026-12-07 — Step 6.5 was not run, and step 7.1: `anchor init`

**Step 6.5 first: not run**

The live run through the signer needs a signer that a person started. The
developer said one was running. Nothing listened on the signer's port, and
there was no keystore in the state folder, so there was nothing to pay
through. The run was not made, and no stand-in was used for it: a signer
started by the one who is meant to be bound by it would show nothing. Step
6.5 is still open, and its commit has not been made. What it needs is in
the hand-over note for step 6.

The developer then asked for the rest of the plan to be worked through
unattended. Steps 7 onward follow.

**Step 7.1: what was built**

`anchor init`, and with it the `anchor` command itself.

- `packages/cli/src/cli.ts` is the one command: `init`, `policy`, `signer`,
  `ledger`. `main.ts` is a thin shell, and the package has a `bin`, so
  `npx anchor` works in this repository. `npm run policy --` and the others
  still work.
- `packages/cli/src/init.ts` makes, in order: the signer's keystore with a
  new test wallet, the sealed rule key, the signer's empty count (all three
  by calling the signer's own `init`), then an env file for the payment
  server, then the ignore lines.
- `anchor signer` starts the signer as a process of its own, with the
  option that keeps a debugger from being switched on from outside, as
  `npm run signer` does. The command only waits for it.

**Where this differs from the plan's sentence**

The plan says: a test wallet (encrypted), a rule key pair, a `.env` for Base
Sepolia, and the ignore lines.

- **The wallet is the signer's keystore, outside the project.** After step
  6 an encrypted wallet anywhere else would be a second way to hold a key.
- **The rule key pair is the sealed key and its pin.** The public half is
  sealed into the keystore. It is not written as a file until a rule is
  signed, when `policy create` writes it beside the rule.
- **The `.env` holds no key.** It is the payment server's settings. The
  paths in it are whole paths, because an MCP client starts the server in a
  folder of its own choosing.
- **`--env` names another file.** This repository's own `.env` holds the
  test wallet's key for the example scripts. `init` leaves it alone, says
  that it holds a wallet key without repeating anything from it, and says
  to run again with `--env .env.server`.

**Tests**

`packages/cli/test/init.test.ts`, 13 tests. The four the plan names:

| The plan's test | What is checked |
|---|---|
| A clean folder produces every file | The three signer files in the state folder and the two project files, and no others. The keystore opens with the passphrase typed, is for a test network, and is pinned to the rule key made beside it |
| A second run changes nothing | Every file under both folders is compared by size, time and content. Nothing is asked. A third run with no terminal also changes nothing |
| No secret in output | The two passphrases, the wallet key in three spellings, the key of the count, and the rule key in three encodings are searched for in everything printed and in both project files |
| The ignore lines cover every secret file | The signer's files are put inside the project under a folder no line names, the files the server and `policy create` leave later are added, and `git check-ignore` is asked about each. `git status` then shows `.gitignore` and nothing else |

And: the settings, read as Node reads an env file, are accepted by the
payment server's own `loadConfig`; an env file that is already there is
never replaced, whether it holds a wallet key or something else; a
`.gitignore` only gains lines; an existing keystore is kept for a second
project; no terminal means no wallet and no file, in-process and as a real
process with passphrases piped in; a short or mistyped passphrase makes
nothing; a folder whose name an env file cannot hold is refused before
anything is made; `anchor signer` passes the signer's own refusals and
exit codes through.

This repository's own `.gitignore` already held every line `init` adds, and
a test now says so.

**The tests passed the first time they ran, which proves little**

The command was written before its test, so there was no failing run
first: the plan's first rule was not followed for this task. Thirteen of
thirteen passed when the test was first run. That shows the test and the
code agree, not that the test can fail. So each defence was taken out in
turn, in a copy:

| Defence removed | Caught | Tests that failed |
|---|---|---|
| Init makes a wallet with nobody at a terminal | yes | 1 of 13 |
| Init writes the settings over a file that is there | yes | 3 of 13 |
| Init writes the settings without the flag that refuses an existing file | NO | none |
| Init rewrites .gitignore when nothing is missing | yes | 1 of 13 |
| Init adds every ignore line again | yes | 2 of 13 |
| The ignore lines lack the keystore | yes | 1 of 13 |
| The ignore lines lack the sealed rule key | yes | 1 of 13 |
| The ignore lines lack the signer's count | yes | 1 of 13 |
| The ignore lines lack the ledger | yes | 1 of 13 |
| The ignore lines lack .env | yes | 1 of 13 |
| The ignore lines lack the server's own env file | yes | 1 of 13 |
| The ignore lines lack .anchor/ | yes | 1 of 13 |
| The settings name relative paths | yes | 2 of 13 |
| The settings name a network with real funds | yes | 2 of 13 |
| A wallet key in an existing env file goes unremarked | yes | 1 of 13 |
| A folder with a # in its name is written into the env file | yes | 1 of 13 |
| Init makes a new keystore beside one that is there | yes | 3 of 13 |
| Anchor signer runs the signer without the debugger option | yes | 1 of 13 |
| Init prints no faucet link | yes | 1 of 13 |
| Init prints no wallet address | yes | 1 of 13 |

The one not caught is the flag that makes the write of the env file fail if
the file exists. The check two lines above it already skips the write in
that case; the flag only matters if a file appears between the check and
the write. No test makes that happen. It stays, as the second of two.

**How the suite was run**

On a copy: the last commit with this task's files over it. Typecheck
clean; 384 tests, 380 pass, none fail, 4 skipped, three of them tests that
need a git checkout. The first copy was made with a relative path, which
left its links to the workspace packages pointing nowhere, and every file
failed to load. That run is not a result. The copy was made again with a
whole path.

**What surprised me**

- **`npm install` did not make the new command.** After the `bin` was
  added, `npm install` said "up to date" and linked nothing. `npm rebuild`
  did. Whether a fresh clone gets the command from `npm install` alone is
  checked in step 7.4, where the quickstart depends on it.
- **The command's name is not ours alone.** An unrelated Solana project
  installs a command called `anchor`. Inside this repository `npx anchor`
  is this one. It is on the list for the release check in step 9.2.

**Not shown**

- **Nobody has typed at the real prompt yet.** Every test stands in for the
  person. `init` at a real terminal, and `anchor signer` with Ctrl-C
  reaching both it and the signer it started, have been run by nobody.
- **The faucet link is a constant.** Nothing checks that the page is there
  or hands out test USDC for Base Sepolia.
- **The ignore lines are checked with git.** Where git is not installed
  that test is skipped.

Not opened or used in this task: `.env.mainnet`, `.env.first-run`, any
ledger outside the system temp folder, any network, and the state folder
of whoever ran the tests. `.env` was read once, by a script that printed
nothing of it, to check that none of its values is in the commit.

## 2026-12-07 — Step 7.2: any MCP client

**What was built**

- `docs/mcp-clients.md`: how to connect a client. One command, as a JSON
  block for clients that read an `mcpServers` file, as a command line for
  clients that add servers that way, and as a whole client in code.
- `examples/mcp-client.ts`: that whole client, about forty lines, in the
  official MCP client library and nothing else. It lists the tools, asks a
  price and pays.
- `packages/mcp/test/generic-client.test.ts`: starts the payment server
  from the JSON block and from the command line, as they are written in the
  docs with the two paths filled in, and runs the example.

No code of the server changed. The server was already driven by the
official client library in `server.test.ts`. What is new is that it is
started from what the docs tell a reader to write, in a project made by
`anchor init`, and that the docs cannot drift from what runs.

**The plan asked for three snippets by name**

It asked for one each for two named clients and a generic one. A JSON block
and a command line are the same for every client that takes them, so each
is written once: the JSON block covers Cursor's `.cursor/mcp.json` and every
other client that reads the same shape, the command line covers clients
that add a server with a command, and the third is the generic client in
code.

**Tests**

| Test | What is checked |
|---|---|
| From the JSON block | The block is parsed as JSON, has one server and no `env`. The server it names is started. The official client lists exactly `quote` and `pay`, each with a schema that takes no extra property; asks a price; pays, and the signer's count, the settlement count and the chain each move by one; is refused a recipient the rule does not name, with `isError` true and nothing signed |
| From the command line | The same, with the command taken from after `--`. The bare command the docs lead with is the same text |
| The example | The code block in the docs is the example file, byte for byte after its header. It imports the client library and `node:url` and nothing else. Run as a process, it pays once. Run with no arguments it exits 2 and starts nothing |
| No model, vendor or client | Two clients with different names get the same answer to everything, to the byte. Nothing in the tools, the instructions, the server's name or the package's sources matches a list of such names |
| At the end | The project's ledger holds three payments and two refusals, the chain three transfers, the signer three signatures, and the settings file still holds no key |

The project in the test is made by `anchor init` and `anchor policy create`,
and the signer is started as a person starts it, with the person stood in
for. Three settings are then added to the env file: the signer's port, an
RPC endpoint with nothing behind it, and a shorter recovery interval. They
keep the run on this machine. A later line of an env file wins over an
earlier one; that was checked by running Node on a file with a name twice.

**Mutations**

The plan asks for a failing test first. There was none here: no code of the
server changed, so the tests passed as soon as they ran. What shows they can
fail is below: each line is one change to the server, the docs or the
example, made in a copy, with the tests run against it.

| Defence removed | Caught | Tests that failed |
|---|---|---|
| The pay tool's description names a model | yes | 1 of 5 |
| The server's name names a client | yes | 1 of 5 |
| The server answers a client by its name | yes | 1 of 5 |
| A refused payment is not marked as an error | yes | 2 of 5 |
| The tools take extra properties | yes | 3 of 5 |
| The JSON block in the docs names a file that is not the server | yes | 3 of 5 |
| The JSON block in the docs hands the server an env block | yes | 2 of 5 |
| The command line in the docs names another settings file | yes | 2 of 5 |
| The code in the docs is not the example file | yes | 2 of 5 |
| The example pays with a number | yes | 2 of 5 |
| The example starts without its arguments | yes | 2 of 5 |
| The server lists a third tool | yes | 4 of 5 |

Full suite on a clean copy of the commit: 389 tests, 385 pass, 0 fail, 4
skipped (the four that need a network). Typecheck clean.

**What surprised me**

- **The example was first run in one piece, and paid nothing.** The test
  waited for the example process without letting anything else happen. The
  signer and the seller the payment needs live in the test's own process,
  so neither could answer. After forty seconds the example reported
  `not_paid`. It is now run without blocking. The server was right: with no
  signer answering, it paid nothing and said so.
- **Each connection takes about four and a half seconds in the test.** I
  have not measured where it goes. Part is starting the server. Part is
  likely the client library waiting two seconds for the server to exit
  after its input ends, and then ending it; by then every answer is
  written and the ledger is closed. Not looked into further.

**Not shown**

- **No client but the official library was run.** The file names and the
  shape of the JSON block are the ones those clients document. Nothing here
  started Cursor or any other client and watched it connect.
- **The list of names is a sample.** It shows that a set of well-known
  names is absent. It does not prove that no name is present.
- **The chain is not asked.** The RPC endpoint in the test has nothing
  behind it, so a payment ends `submitted`, on the seller's word, and is
  not confirmed. Confirmation is tested elsewhere.

Not opened or used in this task: `.env.mainnet`, `.env.first-run`, any
ledger outside the system temp folder, any network, the default signer
port, and the state folder of whoever ran the tests. `.env` was read once,
by a script that printed nothing of it, to check that none of its values
is in the commit.

## 2026-12-07 — Step 7.3: `anchor.fetch`, for code with no MCP in it

**What was built**

- `packages/fetch`, the package `@withanchor/fetch`: `openAnchor()` and
  `anchor.fetch(url, { maxAmount, idempotencyKey? })`. It is the payment
  server's work without the protocol: the same settings, the same signed
  rule, the same ledger, the same engine and the same separate signer. It
  holds no key.
- `packages/mcp/src/service.ts`: `pay` takes an optional idempotency key. A
  key that already has a payment is answered from the ledger before anything
  else is asked, the signer included. The MCP tools give no key, so nothing
  changes for them.
- `packages/mcp/src/responses.ts`: finding the file a payment's response was
  kept in, from its reference.

Nothing in `packages/core` changed, so nothing was proposed first.

**What it does**

| The URL | What comes back |
|---|---|
| asks for no payment | The seller's own response, with its own status and headers. Nothing is signed or recorded |
| asks for a payment the rule and `maxAmount` allow | Paid once. A response read from the file the content was kept in, with `payment` on it |
| asks for more than `maxAmount`, or for what the rule does not allow | `PaymentError`, `paid: false` |
| was paid, or may have been, and the content is not here | `PaymentError`, `paid: true` |

`PaymentError.paid` is the one thing a caller has to read. False means try
again with a new key if you like. True means the money moved or may have,
and paying again would pay twice.

**Decisions that were mine**

- **A key belongs to one URL.** The same key with another URL throws,
  unpaid. My first version handed back what the key had bought at the first
  URL, whatever URL it was given with. That is one URL's content under
  another's name, with a receipt. The same key with another `maxAmount` is
  still a replay: the maximum is a limit, not part of what was bought.
- **A replay reads the kept file and checks its hash against the ledger.** A
  file that was changed or removed is not handed back, and is not paid for
  again: it is `PaymentError` with `paid: true`.
- **Only GET, and options are refused, not dropped.** `fetch(url, { method:
  'POST', body })` would otherwise make a GET and say nothing.
- **`maxAmount` is a string.** A number is refused even when it looks
  harmless.
- **Test networks only.** `openAnchor` throws where funds are real. Real
  funds are paid by the payment server and by nothing else.
- **`close()` asks the chain once more** and waits for the answer, so a
  script that pays and exits leaves `completed` in its ledger and not
  `submitted`.

**Tests**

Seventeen, in `packages/fetch/test/fetch.test.ts`. The four the plan names:
a free resource passes through unpaid, with the seller's own headers still
on it; a priced resource is paid once (one signature, one settlement, one
transfer, one ledger entry); a price above `maxAmount` is refused with no
signature; a repeated call with the same key does not pay again, in the same
process or in a later one, and the seller is not asked.

The rest: two calls at once with one key make one payment; with one key and
two URLs, one payment, and only its URL gets content; a refused key stays
refused; the rule's own refusals; a large response and one that is not JSON;
a kept file changed or removed; an unknown outcome is never paid again and is
settled by the chain; a response cut short is not handed back as the whole; a
paid key is answered with no signer running; no signer means nothing paid and
nothing recorded; real-funds networks, a wallet key in the settings and an
edited rule are refused; input is checked before anything is asked; close
waits for the chain.

**Mutations**

The first tests passed on their first full run, so nothing here was seen red
before it was green, except the two tests for a key used with another URL,
which were written and seen failing before that rule existed. Each line
below is one change to the wrapper or the service, made in a copy, with the
tests run against it.

| Defence removed | Caught | Tests that failed |
|---|---|---|
| A response that asks for nothing is paid for anyway | yes | 2 of 17 |
| A key that has a payment is not looked up before the seller is asked | yes | 2 of 17 |
| The idempotency key is not passed on, so every call is a new payment | yes | 7 of 17 |
| The service ignores the key it is given | yes | 7 of 17 |
| The service asks the signer before it looks the key up | yes | 1 of 17 |
| A replayed payment is answered as if it had just been made | yes | 1 of 17 |
| The kept file is handed back without its hash being checked | yes | 1 of 17 |
| A missing kept file is not noticed | yes | 1 of 17 |
| A payment that was not made is returned as a response | yes | 2 of 17 |
| An unknown outcome is reported as not paid | yes | 2 of 17 |
| It opens where funds are real | yes | 1 of 17 |
| A number is taken as the maximum | yes | 1 of 17 |
| A method or a body is dropped without a word | yes | 1 of 17 |
| Closing does not ask the chain | yes | 1 of 17 |
| Responses are kept in the folder the process was started in | yes | 1 of 17 |
| The maximum is not checked against the token's decimal places | yes | 1 of 17 |
| A maximum of zero is taken | yes | 1 of 17 |
| An incomplete response is handed back as the purchase | yes | 1 of 17 |
| A paid response that did not arrive is handed back empty | yes | 1 of 17 |
| A key is handed what it bought at another URL | yes | 2 of 17 |
| A call that lost the race for its key is handed the other URL's content | yes | 1 of 17 |

Four of these were not caught by the tests as first written: the signer
asked before the key is looked up, close not asking the chain, an incomplete
response handed back, and a response that never arrived handed back empty.
Four tests were added or extended, and the table is the run after that. The
last of the four changes only the message: without that line the caller
still gets `PaymentError` with `paid: true`, from a later check.

Full suite on a clean copy of the commit: 406 tests, 402 pass, 0 fail, 4
skipped. Typecheck clean.

**What surprised me**

- **Replaying is more than not paying.** Not paying again was already the
  engine's doing (I6). Handing the content back needed two things nothing
  had: a way from a payment to its kept file, and a decision about a file
  that is no longer what was paid for.
- **The paid response is not the seller's response.** The adapter reads the
  body to disk before anything is handed over, so what `fetch` returns is
  made from the file: status 200 and the content type it was saved as. The
  seller's other headers are gone. This is said in the README.

**Not shown, and limits**

- **Two processes on one ledger.** A ledger has one writer, by convention
  and not by a lock. A script run beside a payment server on the same ledger
  file would not see the server's payments, and the totals each counts
  against the rule would be short. The signer's own count still holds across
  both, because every signature is counted there. The README tells a script
  to use a ledger of its own. Nothing enforces it.
- **A key is compared with the URL as a string.** `http://a/x` and
  `http://a/x?` are two URLs to it.
- **`@withanchor/fetch` depends on `@withanchor/mcp`** for the service. The
  service is not MCP-specific and may belong in a package of its own. Not
  moved here.
- **Nothing was run against a real seller or a real chain.**

Not opened or used in this task: `.env.mainnet`, `.env.first-run`, any
ledger outside the system temp folder, any network, the default signer
port, and the state folder of whoever ran the tests.

## 2026-12-07 — Step 7.4: the quickstart, and the test that runs it

**What was built**

- `README.md`, "Quickstart": seven command lines from a fresh clone to one
  payment on Base Sepolia. `npm install`, `anchor init`, `anchor policy
  create`, `anchor signer`, `npm run seller`, `anchor fetch`, `anchor ledger
  check`.
- `packages/cli/test/quickstart.test.ts`: reads those lines out of the
  README and runs them, in order, in a clean temporary folder, through to
  one payment. A line the test does not know fails it.
- `anchor fetch <url> --max <amount>` (`packages/cli/src/fetch.ts`): the
  wrapper from 7.3 at a command line. The quickstart needed a command that
  pays, and there was none that used the signer. The content goes to
  standard output, what was paid to standard error. Exit 0: the content is
  here. 1: it is not, and nothing was paid. 2: the command or the settings
  could not be used. 3: it is not here and the money moved or may have.
- `examples/live/seller.ts`: `PAY_TO` now has a default, an address nobody
  holds the key to, so that the seller starts in a fresh clone and the
  quickstart's rule can name its recipient as a literal.
- `anchor init` now ends by naming `anchor fetch` as the fourth step.

**What the test runs, and what stands in**

"Exactly as written" is true of the text of each command and its arguments.
It is not true of the world around them, because a test has no terminal, no
faucet and no network:

| In the quickstart | In the test |
|---|---|
| `npx anchor <args>` | `runCli(<args>)` in the test's process: the function the command's entry point calls with the same arguments. A second test checks that the entry point is what `npx anchor` runs and that it does call it |
| The person typing two passphrases | Passphrases made up for the run |
| `npx anchor signer`, left running in a terminal | The signer's own start, in the test's process, on a port of its own. The default port may belong to a real signer on the machine |
| The faucet | Nothing. The fake chain does not look at balances |
| `npm run seller` | Not run. A local seller with the same route, price, port and recipient, read out of the seller script's source, with a fake facilitator and a fake chain |
| `npm install` | Not run. The tests run in a tree that is installed |

So the test shows that the commands, with the files and defaults each leaves
for the next, add up to one payment: the settings `init` writes point at the
rule `policy create` writes by default, at the ledger `ledger check` is told
to read, and at a signer that obeys that rule. That is what a quickstart
usually gets wrong. It does not show the real facilitator, the real chain or
the faucet.

**Checked by hand**

- A fresh copy of the last commit, `npm ci`, then `npx anchor`: the command
  is there and prints its usage. In 7.1 `npm install` in the working folder
  had not linked it, and I had not known whether a clone would. It does.
- `npx anchor fetch` as a real process, for its usage and for a settings
  file that is not there.

**Not done: the quickstart has not been run by a person**

The lines as a person runs them, with a funded test wallet, the real
signer in a terminal and the public test facilitator, have not been run from
start to end. Step 6.5 is the same run and is still open: it needs a person
at a terminal. The README says so under the quickstart.

**Tests**

Four in `quickstart.test.ts`: the quickstart names every step in an order
that can work, and holds no line that needs a shell to read it or that the
test does not know; the commands not run are the ones the repository has,
and the URL is the local seller's; run as written, the commands end in one
payment, one transfer, one settlement, one ledger entry, `completed`; what
they left behind is what the quickstart says, with no passphrase or private
key in the project or in anything printed.

Ten in `fetch.test.ts` for the command: its input is checked before
anything is asked; no settings file, a wallet key in the settings, a
real-funds network; no signer; a paid URL; a price above `--max`, another
recipient, more than the rule; a free URL and an error status; the same
`--key` twice, and a kept response that is gone; content that is not text;
an outcome that is not known.

These were written before the command and before the README section, and
were seen failing first.

**Mutations**

| Defence removed | Caught | Tests that failed |
|---|---|---|
| The README's URL names another port than the seller listens on | yes | 3 of 15 |
| The README's URL names a path the seller does not sell | yes | 2 of 15 |
| The README's maximum is below the seller's price | yes | 2 of 15 |
| The README's rule names another recipient than the seller's | yes | 2 of 15 |
| The README's rule allows less a payment than the seller's price | yes | 2 of 15 |
| The README's rule leaves out an option the command needs | yes | 2 of 15 |
| The README does not start the signer | yes | 3 of 15 |
| The README misspells a command | yes | 2 of 15 |
| The README has a command the test does not know | yes | 3 of 15 |
| The README checks a ledger file the settings do not name | yes | 1 of 15 |
| The seller's default port moves | yes | 3 of 15 |
| The seller's default recipient changes | yes | 2 of 15 |
| The seller's price for the report goes up | yes | 2 of 15 |
| Policy create writes the rule somewhere the settings do not point | yes | 10 of 15 |
| Init names another ledger in the settings than the one it says | yes | 1 of 15 |
| The fetch command is not wired in | yes | 11 of 15 |
| Money that moved without content is exit code 1, as if nothing was paid | yes | 2 of 15 |
| Content that is not text is printed to the terminal | yes | 1 of 15 |
| An error status from a free URL is exit code 0 | yes | 1 of 15 |
| A missing settings file is not noticed | yes | 1 of 15 |
| Settings that cannot be used are a crash, not a message | yes | 1 of 15 |
| The key is not passed on, so the same --key pays again | yes | 3 of 15 |
| The command ends without asking the chain | yes | 1 of 15 |
| A missing --max is not checked by the command | yes | 1 of 15 |
| Two URLs are taken, and the second is dropped | yes | 1 of 15 |
| What was paid is not said | yes | 3 of 15 |

Two of these were not caught by the tests as first written: the command ending
without asking the chain, and a missing `--max` not being checked by the
command itself. In the first the payment was confirmed in the background
anyway, so the test saw `completed` either way; the test now holds the chain
back and checks that the command waits for it. In the second the wrapper
refused the same input a moment later with another message; the test now
reads the message. The table is the run after both were added.

One line of the command was left out of this on purpose: the one that lets
the environment win over the settings file. The tests rely on it to point
the command at their own signer. With it removed the command would ask the
default signer port, which may be a real signer on this machine.

Full suite on a clean copy of the commit: 420 tests, 416 pass, 0 fail, 4
skipped, before the one test above was added. The file it is in was then
run again in the copy: 11 of 11. Typecheck clean.

**What surprised me**

- **Outside the clone, `npx anchor` is someone else's program.** The
  packages are not published. In any folder that is not this repository, npx
  would offer to fetch a package called `anchor` from npm, which is not
  this. The quickstart now says to run every command in the cloned folder.
  This matters for step 9 too: the command's name is taken.
- **`policy create` names its files from the folder the process is in**, not
  from the folder the command was told it is in. `init` takes the folder as
  an argument; `policy` does not. For a person the two are the same. The
  tests change the process's folder to make them the same.
- **The settings file named a variable it must never hold.** My first check
  that `.env` holds no key searched it for `PRIVATE_KEY` and found the
  comment at the top that says no key belongs there. The check now reads
  the file as settings and lists what is set.

**Limits**

- `anchor fetch` prints text and keeps everything else on disk. It has no
  option to write the content to a file of the caller's choosing.
- Every run of `anchor fetch` opens the ledger, asks the chain about what is
  open, pays, asks the chain again and closes. That is right for one
  payment and slow for many; many payments belong in code, with
  `@withanchor/fetch`.

Not opened or used in this task: `.env.mainnet`, `.env.first-run`, any
ledger outside the system temp folder, the default signer port, and the
state folder of whoever ran the tests. The network was used once, by `npm
ci` in the fresh copy.

## 2026-12-07 — Step 8.2: a lock that was left behind says what to do

**The trouble**

Where funds are real, a payment server takes one step alone: count the other
ledgers, check, record the payment as authorised. A lock file says who is in
it. A server killed inside that step leaves the file, and every payment on
every network with real funds is then refused. The refusal used to say
`real-funds.lock`, with no folder, and "if none is running, remove that
file". It did not say whose lock it was or whether that server was still
there.

**What was built**

- The lock now holds one line of JSON: the id of the process that took it,
  when that process started, and when it took the lock.
- A refusal because of the lock gives the whole path of the file, those
  three things, whether a process with that id is running now, and what to
  do.
- It never removes the lock, whatever the file says. That was already so,
  and is now tested with a lock whose process has ended.

All of it is in `packages/mcp/src/ledgers.ts`. Nothing in `packages/core`
changed.

**What "is it running" can and cannot say**

Asking the system whether a process id exists is one call that sends
nothing. The answer "no" is certain: the server that took the lock is gone,
and the lock was left behind. The answer "yes" is not proof of the
opposite, because an id is given out again after a process ends. The
message says exactly that, and tells the person to treat a lock that stays
as left behind. The start time is in the file so that a person can compare
it with what their system says of that process. The code does not read
another process's start time; that needs a different call on every system.

What to do is the same in every case, and is written for the person who
runs the server, not for whoever asked for the payment: make sure no payment
server is running on a network with real funds, remove the file, start the
server again. The text reaches an agent as the reason a payment was refused,
so it says whose job it is.

Removing a lock that was left behind is safe. The step it guards either
recorded the payment as authorised or recorded nothing, and the next start
asks the chain about anything left open.

**Tests**

Four new ones in `packages/mcp/test/shared-total.test.ts`, written first and
seen failing:

| Test | What is checked |
|---|---|
| What the lock says | The id is this process's. The start time is when the process started, to the second, and is the same in a second lock. The time taken is now |
| A process that has ended | The refusal has the whole path, the id, both times, "is not running", and what to do. The file is byte for byte as it was, after three refusals |
| A process that is running | A child process holds still. The refusal says a process with that id is running, does not say it was left behind, and says an id can be given out again |
| A file that does not say | Empty, plain text, a string for an id, zero, a negative number, a fraction, a number too large, a list, `null`: each is "does not say which process took it", each is left alone. A lock in the old form, an id and a time, is still read |

Zero and negative numbers matter: to the system they name a group of
processes, not one. They are never asked about.

Two older tests read the old wording and were changed to the new. The test
through the real server process now also checks that the tool's answer
carries the path and what to do.

**Mutations**

| Defence removed | Caught | Tests that failed |
|---|---|---|
| The lock is written as it was before: an id and the time it was taken | yes | 1 of 11 |
| The start time written is the time the lock was taken | yes | 1 of 11 |
| A process that has ended is said to be running | yes | 2 of 11 |
| A process that is running is said to have ended | yes | 1 of 11 |
| Any number in the file is taken for a process id, zero and below included | yes | 1 of 11 |
| A refusal removes the lock | yes | 7 of 11 |
| The refusal does not say what to do | yes | 5 of 11 |
| The refusal names the lock without its folder | yes | 5 of 11 |
| A lock written the old way is not read | yes | 1 of 11 |
| The refusal does not say whether the process is running | yes | 3 of 11 |
| The lock is not given up on: the section runs anyway | yes | 7 of 11 |

Full suite on a clean copy of the commit: 425 tests, 421 pass, 0 fail, 4
skipped. Typecheck clean.

**Not done**

- The server does not look for a lock when it starts. A lock left behind is
  reported at the first payment, not before.
- Nothing was run with real funds. The networks in these tests are the real
  ones by name only: the ledgers are in temporary folders, the seller asks
  for an address no rule allows, and the signer fails the test if asked.

Not opened or used in this task: `.env`, `.env.mainnet`, `.env.first-run`,
any ledger outside the system temp folder, any network.

## 2026-12-07 — Step 8.3: a missing ledger is not an empty ledger

**The trouble**

The hard caps count what the ledgers hold. Opening a ledger that is not
there makes an empty one. So a ledger with real funds that was deleted, by a
clean-up or by a hand, came back empty at the next start, with its payments
gone from the count and nothing said. The same for a ledger cut short. A
server could not tell either from a ledger that had never been written,
because nothing outside the ledger said it had existed.

**What was built**

A registry: the folder `real-funds.registry/` beside the ledgers of the
networks with real funds, holding one small JSON file for each ledger. A
record says which ledger and network it is for, when it was first made, how
long the ledger was when last recorded, and when that was.

| What is found | What happens |
|---|---|
| A registered ledger that is not there | No payment, and the server does not start |
| A registered ledger shorter than recorded | The same |
| A record that cannot be read, or is for another ledger or network | The same: how long the ledger should be is not known |
| A ledger with no record yet | Registered at the next start, by whichever server starts |
| No ledger and no record | The first ever. Nothing to refuse |

"No payment" is on every network with real funds, since their total is one
total: a server for one network does not start while another network's
ledger is missing.

The check runs in two places. At start, before any ledger is opened, so that
a refusal leaves no empty file where the ledger was. And inside the step a
payment is authorised in, before the count, under the lock from step 8.2. A
ledger deleted while a server runs is refused at the next payment.

The record is brought up to date at start, at the end of each payment's
step, and when the server ends. The length in it only ever goes up, and it
is replaced whole or not at all (written beside itself, then moved over).
A record that exists is never replaced by registering, whatever it says.

Nothing here repairs anything. The server never makes a ledger in place of a
missing one, never removes a record and never lowers a length. The message
is written for the person who runs the server: put the file back; if it
cannot be had back, what it held has to be counted again from the chain
before anything more is paid; removing the record starts the count from
nothing and is theirs alone to decide.

All of it is in `packages/mcp/src/registry.ts`, with four lines in
`serve.ts`. Nothing in `packages/core` changed. The folder is git-ignored by
name.

**What it does not do**

- It is a guard against a mistake. Whoever deletes a ledger and its record
  together is not stopped by it. The signer's own count, which a payment
  server cannot reach, is what holds then.
- It knows a ledger's length and not its content. A ledger swapped for
  another at least as long is not noticed.
- The record trails the ledger. It is taken inside the payment's step, and
  the lines a payment writes after that step (sent, settled, verified) are
  recorded at the next step or at the end. A cut that leaves the file at
  least as long as it was at the last record is not noticed.
- A ledger from before this step has no record until a server with real
  funds next starts. Until then, deleting it is as unnoticed as it was.

**What surprised**

- The record cannot be equal to the ledger's length right after a payment.
  The first test said it would be, and failed: a refused payment's
  `rejected` line is written after the step the record is taken in. The
  test now says what is true (longer than before, never longer than the
  file), and the end-of-run record is checked through the real process.
- A writer that died part-way through a line leaves the start of it at the
  end of the file, and the next writer takes that out (the torn-line work
  of 2026-12-06). Counted in the record, that would make the ledger
  "shorter than recorded" at the next start, and stop every payment for a
  file that lost nothing. The record counts finished lines only.
- Two older tests list the ledger folder after a run and name every file
  in it. Both failed on the new folder, and now name it.
- The mutation run hung, twice. A test that failed part-way left what it
  had started still running: first the real server's fake RPC endpoint and
  signer, then, once that was put right, a test seller started before the
  line that failed. A failing run never ended. Now everything a test starts
  is on one list and is stopped when the file is done, and a run with eight
  tests failing ends in three seconds. Nothing was wrong while the tests
  passed, which is why it had not shown.

**Tests**

Eleven new ones in `packages/mcp/test/ledger-registry.test.ts`. They were
written before `registry.ts` existed, so the first failure was the import;
each was then seen to pass, and the mutations below are what show they hold
something.

| Test | What is checked |
|---|---|
| The first ever | No ledger, no registry: nothing refused, nothing made. After the ledger is made, registering records its name, network and length |
| Two servers in the same instant | Another server makes the record after this one has looked and before it writes. The record made first stands, and this one does not say it registered anything |
| The record follows the ledger | Longer after more payments. A shorter ledger does not lower it. A second registering does not replace it |
| Deleted | Refused, with the path, the length it had and what to do. Not made again, record untouched. An empty file in its place is refused too. Put back, it is as it was |
| Cut short | By one byte, by a payment, to one byte: each refused. The file is as the test left it |
| A record that cannot be read | Empty, not JSON, a list, an empty object, another ledger's name, another network's id, a negative length, a fraction: each refused, and nothing rewrites it |
| An unfinished last line | Not counted, so taking it out at the next start is not a ledger cut short |
| Ignored by git | By name |
| Before a payment | Through the payment service, with another network's ledger deleted and then cut short: `rejected`, nothing signed, the lock let go of, the ledger not made again. Put back, the count is made again |
| A test network | No guard, no folder, no file |
| The real process | A first-ever ledger starts and is registered. A refused payment, then the end: the record equals the file. A ledger from before the registry is registered by the next start; deleted while that server runs, the next payment is `rejected` and the ledger is not made again. Own ledger deleted, own ledger cut short, another network's ledger deleted: "not started", exit 1, no file made or touched |

**Mutations**

Each line below is one defence taken out of a copy of the code, and whether
the tests noticed.

| Defence removed | Caught | Tests that failed |
|---|---|---|
| A registered ledger that is not there is not looked for | yes | 3 of 11 |
| A registered ledger that is shorter than recorded is let through | yes | 4 of 11 |
| A ledger one byte short is let through | yes | 1 of 11 |
| A record that cannot be read is skipped | yes | 1 of 11 |
| A record for another ledger or network is taken as this one's | yes | 1 of 11 |
| A record with a negative or fractional length is taken | yes | 1 of 11 |
| The length in a record can go down | yes | 1 of 11 |
| An unfinished last line is counted in the length | yes | 1 of 11 |
| Registering looks only at whether the record is there, and makes one for a ledger that is not | yes | 9 of 11 |
| The step does not check the registry before it counts | yes | 2 of 11 |
| The step does not record the ledger's length afterwards | yes | 1 of 11 |
| The guard is put on a network without real funds too | yes | 1 of 11 |
| The server does not check the registry when it starts | yes | 1 of 11 |
| The server registers nothing when it starts | yes | 1 of 11 |
| The server does not record the ledger's length when it ends | yes | 1 of 11 |
| The payment step is not guarded by the registry in the server | yes | 1 of 11 |
| A ledger that is not as recorded is an unexpected error, not a message | yes | 1 of 11 |
| A record that is there is replaced when ledgers are registered | yes | 1 of 11 |

The first run of these caught 16 of 18. The two it missed were real gaps in
the tests, not in the code, and each got a test:

- With the guard taken off the payment step in the server itself, nothing
  failed. The guard was tested through the payment service and not through
  the real process. The real-process test now deletes a ledger while the
  server runs and asks it to pay.
- With a record written over instead of left alone, nothing failed, because
  the line above already skips a record that is there. The second guard is
  for two servers starting in the same instant. The clock is asked for
  between the look and the write, so a test can put the other server
  exactly there, and now does.

Full suite on a clean copy of the commit: 436 tests, 431 pass, 0 fail, 5 skipped. Typecheck clean.

**Not done**

- Nothing was run with real funds, and no real ledger was opened or
  registered. The networks in these tests are the real ones by name only:
  the ledgers are in temporary folders, the seller asks for an address no
  rule allows, and the signer fails the test if asked.
- The registry is not checked by `anchor ledger check`. That command reads
  one file it is given.

Not opened or used in this task: `.env`, `.env.mainnet`, `.env.first-run`,
any ledger outside the system temp folder, any network.

## 2026-12-07 — Step 8.4 was not built, and step 9.1: the README leads with the promise

**Step 8.4 stopped at its proposal**

The plan says to stop and propose before building approval above a set
amount, because it may add a state. It was written up and nothing was
built: no file in the repository changed for it. The proposal is with the
owner. In short:

- An approval has to be something an agent with the project folder cannot
  make. So it is a small document for one payment, signed with the rule key
  at a terminal, checked by the engine and again by the signer, and good
  for one use.
- Two ways to hold the payment. A new state, `held`, between `created` and
  `authorized`: one record from the ask to the outcome, at the price of the
  first change to the transition table and the first case in which a
  repeated key does something. Or no new state: the first ask ends
  `rejected` with the command to run, and the next ask, with an approval on
  file, is a new payment. The second is recommended. It leaves the
  invariants word for word as they are, and it can become the first later.
- Either way it adds fields to the rule and exports to `packages/core`,
  which is a change to propose and not to make.
- One thing was found that should go in first, whichever is chosen. A
  signed rule with a field the code does not know is accepted and the field
  is ignored. Today that is harmless. A rule that says "hold above 0.10",
  given to a signer from before the field existed, would be obeyed without
  the hold. A rule with an unknown field should be refused. Not done:
  it changes what `verifyPolicy` accepts.

**Step 9.1: what was done**

The README had grown by one section a step, in the order the steps were
taken, and opened with the package list. It is now in the order a reader
needs:

1. The promise, in one line: it never sends a payment twice, and it always
   finds out what happened. Then the four things that make it so, a pointer
   to the limits, what x402 itself offers, and the status.
2. The benchmark.
3. The quickstart.
4. How the signer works.
5. Limits.
6. The reference: everything else, as it was.

The sections that only moved were moved by a script, byte for byte. What
changed in words:

| Where | What |
|---|---|
| The lead | New. The first line no longer lists packages |
| The status paragraph | It ended "No real funds have been touched", which stopped being true at step 4 and was contradicted further down the same file. It now says what was paid, under which caps, and that nothing can be paid with real funds at the moment |
| x402 and repeated payments | New, in the lead. See below |
| The benchmark | One paragraph added: the naive payer is not x402 at its best |
| How the signer works | The old "The signer", with two sentences in front saying why it exists |
| Limits | The old "What this does not do yet", every item kept, sorted under six headings. New at the front: "Where the promise stops" |
| Cross-references | "The next section", "below" and "the table above" were true of the old order. Each now names its section |
| Contents | A line of links after the lead |

**What it says of x402**

The plan is exact about this and so is the README: it does not say x402 has
no idempotency. x402 has the payment-identifier extension, with which a
buyer sends an identifier and a seller that supports it can recognise the
same payment coming again. The README says three things of it. It is
optional. It is the seller's to offer; where we noted it, for four sellers
outside this project, none declared it. And it does not help a payer that
lost its state: a payer killed part-way does not know which identifier it
sent, or whether it sent anything. It also says Anchor reports whether a
seller declares the extension and does not use it.

The benchmark got the matching sentence. Its naive payer does not use the
extension and its seller does not offer it. That would not have changed the
rows where the payer was killed, and the README says that and no more.

**Where the promise stops**

Writing the promise in one line made its edges plain, and they are now the
first part of the limits:

- It is about one payment, not one purchase. The `pay` tool makes a new
  payment each time it is called.
- It rests on the ledger file.
- It believes the one RPC endpoint it reads.
- Finding out takes time: a minute and a half on the test network, 16 to 21
  minutes on four of the six networks with real funds.
- It is about the money, not the goods. In the benchmark the answer was
  lost after the money moved for 115 of 200 payments, and Anchor does not
  go back for it.
- It holds for one adapter.

**Tests**

Seven new ones in `packages/cli/test/readme.test.ts`, written first. Six
failed on the README as it was.

| Test | What is checked |
|---|---|
| The lead | The name as agreed, the promise in the first lines and before the status, and the pointer to the limits |
| The order | Benchmark, quickstart, signer, limits, in that order and first. Every reference section still there. No two sections with one name |
| The benchmark tables | The rows in the README are the rows in `bench/results.md` and `bench/live-results.md`, character for character |
| x402 | The extension is named, called optional and the seller's, and said not to help a payer that lost its state. No sentence says x402 has nothing of the kind |
| The limits | "Where the promise stops" is first, with its six items |
| Pointers | Every section named in quotes after "see" or "under" exists, here or in the notebook. Every link in the contents leads to a heading, and every section is in the contents |
| The name | Not the other project's |

`packages/cli/test/quickstart.test.ts` still reads the quickstart's command
lines out of the README and runs them. They did not change.

**What surprised**

- The status paragraph was wrong and nobody had read it since step 4. It is
  the paragraph most likely to be quoted.
- The README had four places that said "the next section", "below" or
  "the table above", and each would have pointed at the wrong thing after
  the move. The
  pointer test is there because that will happen again.
- The benchmark numbers were in the README by hand. They were right. They
  are now held to the results files by a test.

Full suite on a clean copy of the commit: 443 tests, 438 pass, 0 fail, 5 skipped. Typecheck clean. No mutation run: what changed is prose, and the tests that read it were seen to fail on the old text.

**Not done**

- The quickstart has still not been run by a person from start to end. The
  README says so in two places.
- No sentence in the README was checked against x402's own text of the
  extension. What it says is what the plan says and what the official SDK
  was seen to send (the 2026-12-05 notes).
- The reference half was not rewritten. It is long, and some of it is the
  notebook's material more than a README's.

Not opened or used in this task: `.env`, `.env.mainnet`, `.env.first-run`,
any ledger, any network.

## 2026-12-07 — Step 9.2: the release check. Nothing was published

**What was asked**

Look through the whole history for anything that must not become public and
report it, without rewriting anything. Ask npm what each package would
ship. Add `SECURITY.md` and package metadata. Leave every package private,
publish nothing, push nothing, and stop at the licence.

**The licence is not decided**

Apache 2.0 is proposed and not decided, and this task does not decide it.
One thing to know when deciding: every `package.json` already says
`"license": "Apache-2.0"`. No `LICENSE` file exists. Neither was changed. If the answer is Apache 2.0, a
`LICENSE` file is what is missing; if it is anything else, six fields are
wrong.

**The history**

53 commits before this one, one branch, no tag, no remote. Every line ever added was
read by a script; values from `.env` and from the private notebook were
compared and never printed.

| Looked for | Found |
|---|---|
| A file that must never be committed: an env file, a ledger, the private notebook, a keystore, a sealed key, a planning or instruction file, a client's configuration | None, in any commit |
| A private key in PEM form | None |
| The test wallet's key, from `.env` | Not in history |
| Any 64-digit hex value, which is what a wallet key looks like | 16, and each is accounted for: 9 are transaction hashes of test-network runs, in explorer links in this notebook, and 7 are the tokens' domain separators as read from each chain, in a test |
| The key for real funds | Its file was not opened, so it was not compared by value. It would be one of the 16 above, and none of them is a key |
| A passphrase | 10 different ones, all in tests, all made up there and saying so |
| An email address in a file | None. The commits carry the hosting service's no-reply address |
| A path on the machine this was written on | None. Four made-up ones in a test |
| A name the repository agreed not to hold | None, in files or in commit messages |

**Addresses in the history**

32 different ones:

| How many | What they are |
|---|---|
| 7 | The USDC contracts in the network list. Public |
| 5 | Plainly made up for tests: zeros and a digit |
| 1 | The burn address the quickstart's seller is paid at |
| 5 | Sellers in a saved answer from the public discovery directory, kept as a test fixture |
| 12 | In this notebook, from live runs: ten sellers' payment addresses, as their own public answers gave them, and two facilitators' sending addresses |
| 2 | **The test wallet's own address and the throwaway recipient of the first reruns.** In this notebook, in the entries of 2026-12-05; the recipient is also the destination in one command-line test |

The last two are there on purpose. The entries they are in were written
under the decision of 2026-12-05: a fresh buyer wallet, a recipient whose
key was thrown away, funded from a faucet, so that their transactions could
be linked. They are a test wallet and a dead address on a test network.

Compared against the private notebook, these are **not** in the history:
the first buyer wallet and the recipient that the rebuild of 2026-12-05 took
out, the wallet for real funds, the facilitator that settled the one real
payment, and any transaction on a network with real funds.

**What the git folder holds that the branch does not**

A push sends what a branch reaches. A copy of the folder sends everything
in `.git`. That folder also holds 7 old commits no branch reaches: five
earlier versions of commits that were later replaced, and the two halves
of a stash from 2026-12-05. They were read too, and compared with the
key in `.env` and with every address and hash that is in the private
notebook and not in the branch, 122 values in all. None is in them, and
their trees name no file that must not be committed. They do hold earlier
versions of this notebook, with the same test-network links.

So: push the branch, and never hand anyone the folder.

**What this notebook holds that today's rule would keep out**

The rule the later steps were written under is stricter than the one the
first steps were: no wallet address, transaction hash, nonce, block number,
payment id or clock time of a live run in this file. The entries from
2026-12-05 and the morning of 2026-12-06 were written before it and hold
the test wallet's address (three times), the throwaway recipient (four), 9
links to test-network transactions, sellers' addresses, and some clock
times. Nothing in them leads to a wallet with real funds or to a person, as
far as the comparison above can show.

Whether to take them out is the owner's to decide, and there are two
different things that could be meant. Editing the entries takes them out of
the file and leaves them in the history. Taking them out of the history
means rewriting it. Neither was done.

**What would ship**

`npm pack --dry-run` in each package, before this task:

| Package | Files | Besides the source |
|---|---|---|
| `@withanchor/core` | 19 | 6 test files |
| `@withanchor/x402` | 15 | 7 test files and a fixture |
| `@withanchor/signer` | 17 | 4 test files |
| `@withanchor/mcp` | 19 | 7 test files |
| `@withanchor/fetch` | 3 | 1 test file |
| `@withanchor/cli` | 15 | 6 test files |
| the root | 124 | Everything: this notebook, the benchmark, the examples, every package again, and four files git does not track |

The last line is the one that mattered. The root folder holds files that
are kept out of git by git's own exclude file, which is not `.gitignore`.
npm reads `.gitignore` and does not read that file, so a tarball of the
root would have held what the repository never has. The root is private
and is not what would be published, but `npm pack` does not ask.

Now each `package.json` has a `files` list, and the root has one too:

| Package | Files | Every file that would ship |
|---|---|---|
| `@withanchor/core` | 13 | `package.json`, `src/adapters/mock.ts`, `src/amount.ts`, `src/caps.ts`, `src/check.ts`, `src/engine.ts`, `src/index.ts`, `src/ledger.ts`, `src/network.ts`, `src/policy.ts`, `src/policyfile.ts`, `src/provider.ts`, `src/state.ts` |
| `@withanchor/x402` | 8 | `package.json`, `src/chain.ts`, `src/find.ts`, `src/index.ts`, `src/networks.ts`, `src/text.ts`, `src/x402.ts`, `test/fakes.ts` |
| `@withanchor/signer` | 13 | `package.json`, `src/client.ts`, `src/commands.ts`, `src/decide.ts`, `src/fingerprint.ts`, `src/http.ts`, `src/index.ts`, `src/journal.ts`, `src/keystore.ts`, `src/main.ts`, `src/prompt.ts`, `src/seal.ts`, `src/signer.ts` |
| `@withanchor/mcp` | 12 | `package.json`, `src/config.ts`, `src/index.ts`, `src/ledgers.ts`, `src/main.ts`, `src/registry.ts`, `src/responses.ts`, `src/serve.ts`, `src/service.ts`, `src/signer.ts`, `src/stdio.ts`, `src/tools.ts` |
| `@withanchor/fetch` | 2 | `package.json`, `src/index.ts` |
| `@withanchor/cli` | 9 | `package.json`, `src/cli.ts`, `src/fetch.ts`, `src/index.ts`, `src/init.ts`, `src/ledger.ts`, `src/main.ts`, `src/policy.ts`, `src/signer-process.ts` |
| the root, `anchor` | 3 | `README.md`, `SECURITY.md`, `package.json` |

`test/fakes.ts` ships with `@withanchor/x402` because the package exports
it as `@withanchor/x402/testing`, and the other packages' tests use it.

Also added to each package: `keywords`. Not added: `repository`, `homepage`
and `bugs`. They would name an organisation that is not registered, and an
address that is not ours yet should not be written down as ours.

**What stands between this and a release**

None of these was fixed here. Each is a decision or a piece of work of its
own.

1. **The packages cannot run once installed.** They are TypeScript source,
   run by Node's type stripping, and Node does not strip types for files
   under `node_modules`. Tried in an empty folder with one typed file
   installed as a package: `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`.
   Inside this repository it works because the packages are linked from
   `packages/`, not copied. A release needs a build to JavaScript with type
   declarations, and `exports` and `bin` pointed at what it makes. There is
   none.
2. **The licence**, above.
3. **The names.** The scope and the organisation are not registered and
   the name is not cleared. The unscoped name `anchor` on npm is someone
   else's package, which is why the README says to run `npx anchor` only
   inside the clone. And the command this installs is called `anchor`,
   which is also the name of another project's command-line tool; the two
   cannot be installed side by side under that name.
4. **`@withanchor/x402/testing` imports what the package does not
   declare**: the official x402 seller packages and Express, which are dev
   dependencies of the root. Installed alone, that export would not load.
5. **`@withanchor/mcp` declares `viem` and no longer imports it.** The
   server has held no key since step 6.3. Its tests still use it.
6. **No package has a README or a licence file of its own.** npm puts
   those in a tarball from the package's folder, and the folders have
   neither.
7. **`SECURITY.md` names no contact.** It says so, and says what to do if
   it is read in public like that. A channel has to be chosen before the
   repository is public.
8. **The packages depend on each other at exactly `0.0.1`.** Right for
   now, and something a first release has to choose again.
9. **The notebook**, above.
10. **Line endings.** The file behind the `anchor` command starts with the
    line that says to run it with Node. Git holds it with LF endings. A
    fresh checkout on Windows with git's default setting, and `git archive`
    there, give CRLF, and a tarball packed from that would carry a first
    line that does not work on Linux or macOS. Pack from a checkout with LF
    endings, or add a `.gitattributes` that says so. Not added here: it
    changes how every checkout of the repository behaves.

**The README**

"Names and publishing" now says what stands in the way besides the name:
the licence, the build, the command's name and the missing contact, and
that a test holds what would ship.

**`SECURITY.md`**

New. It says this is an unaudited prototype and what the hard caps are;
what we want to hear about, as the seven things that must stay true; what
is already known and written under "Limits" in the README; that the
reporting channel is not set up; and never to send a key, a passphrase, a
keystore, an env file or a real-funds ledger in a report.

**Tests**

Four new ones in `packages/cli/test/release.test.ts`, written first. Three
failed before the lists were added.

| Test | What is checked |
|---|---|
| Private | The root and all six packages are marked private. Each has the root's version and depends on its neighbours at exactly that version. A seventh package fails the test until it is looked at |
| What each package names | `files` is `src`, and for x402 the fakes as well. Everything a package exports or installs as a command is inside that list and exists. The command's file says how to run it |
| What npm would pack from each | Asked of npm itself. Only `package.json`, the source and the one allowed file; every file under `src` is there; no env file, ledger, notebook, keystore or sealed key by name |
| What npm would pack from the root | Three files, whatever else is in the folder |

**What surprised**

- The root. Nobody packs a workspace root, so nobody had asked what it
  would hold.
- Type stripping stops at `node_modules`. Everything in this repository
  runs as TypeScript, and none of it would run installed.
- The new test failed on the clean copy and passed in the working folder.
  It asked for the command's first line to end in LF. The copy is made with
  `git archive`, which on this machine gives CRLF, as a fresh checkout
  would. The test now takes either, and the difference became finding 10.
  A run in the working folder alone would have missed it.
- The first version of the "never" pattern refused `src/journal.ts`: it
  matched any name with "journal" in it. It now matches data files and not
  source.

**Mutations**

Each line is one thing taken out of a copy of the package files, and whether the test noticed.

| Defence removed | Caught | Tests that failed |
|---|---|---|
| A package is no longer marked private | yes | 1 of 4 |
| The root is no longer marked private | yes | 1 of 4 |
| A package has no list of what it ships, so its tests ship | yes | 2 of 4 |
| A package lists its tests to ship | yes | 2 of 4 |
| A package exports a file it does not ship | yes | 1 of 4 |
| The root has no list, so the notebook and everything beside it would be packed | yes | 2 of 4 |
| One package depends on a range of another, not on the version beside it | yes | 1 of 4 |

Full suite on a clean copy of the commit: 447 tests, 442 pass, 0 fail, 5 skipped. Typecheck clean.

**Not done**

- Nothing was published, pushed or registered. `private` is on every
  package. No history was rewritten.
- The licence was not chosen, and no `LICENSE` file was added.
- Whether the scope is free on npm was not looked up. That would be a
  request to a service outside, about a name that is not public yet.
- `.env.mainnet`, `.env.first-run` and the real-funds ledger were not
  opened, so nothing in them was compared with the history by value.
- None of the ten things above was fixed.

Not opened or used in this task: `.env.mainnet`, `.env.first-run`, any
ledger, any network. `.env` was read by the scan script to compare its
values with the history; no value was printed.

## 2026-12-07 — Before step 8.4: a rule with a field the code does not know is refused

**Why this comes first**

Step 8.4 adds a field to the rule, `approveAbove`: above this amount a
person has to approve the payment. Until now a signed rule with a field the
code had never heard of was accepted, and the field was ignored. That was
harmless while every field was known. It stops being harmless the moment a
field can be a limit: a rule that says "ask a person above 0.10", read by
an engine or a signer from before that field existed, would be obeyed
without the asking.

So this goes in before the field exists. From this commit on, every version
that can meet such a rule either enforces the field or refuses the rule.
The owner agreed to it as a commit of its own on 2026-12-07.

**What changed**

| Where | What it does now |
|---|---|
| `verifyPolicy`, which the engine runs before every payment and the signer before every signature | A rule whose signature is good and which has a field that is not a field of a rule is not used. The reason names the field |
| `readSignedPolicy`, which reads a rule file | The same for a file. A server does not start with it, `policy show` does not call it usable, and `policy create` does not take its version from it |

The reason reads: "the rule has a field this version does not know:
approveAbove. A field that is not understood may be a limit, so the rule is
not used." It tells the reader the two things that can be done: update the
code, or sign the rule again without the field.

The list of known fields is in one new file, `packages/core/src/rulefields.ts`,
which the package does not export. It is typed so that the list and the
`Policy` type are the same list: a field added to one and not the other does
not typecheck. No export of `packages/core` was added or changed; what two
existing functions accept became narrower.

**Choices**

- The signature is checked first. An unknown field in a rule nobody signed
  is reported as a bad signature, so in the engine and the signer the only
  field names that are ever repeated are ones the developer signed.
- The file reader has no signature to go by, so there a name comes from the
  file. Names are cut to 40 characters, anything that is not plain printable
  text becomes `?`, and at most five are listed, with a count of the rest.
- A field is unknown whatever it holds: a limit, `false`, `null`, nothing.
- `constructor`, `toString` and `__proto__` are unknown fields like any
  other. The check asks whether the list has the name, not whether an
  object does.
- What stands beside the rule in its file, next to `policy` and
  `signature`, is not part of the rule and is not signed. It is ignored, as
  before.
- An unknown field in the signer's request, outside the rule, is ignored as
  before: the signer builds what it signs from six values and nothing a
  caller adds reaches it.

**Tests**

Twelve new ones, written first: ten in
`packages/core/test/rule-fields.test.ts`, one in the signer's tests and one
in the command line's. Eight failed before the code was written; the four
that passed are the ones that say what must not change (a rule with known
fields is used as before, a bad signature is still the reason given, and
what stands beside the rule in its file changes nothing), and the one about
names every object has, which was added after the code and holds a mistake
that was not made.

| Test | What is checked |
|---|---|
| The engine | A payment under such a rule is rejected, the provider is never called, the reason names the field, and the rule's version is not recorded as used. The same when paying up to a maximum |
| The check alone | Whatever the field holds; several fields, named in a fixed order; a long name, a name with control characters, thirty names; names every object has |
| Order | A rule nobody signed, or edited after signing, is a bad signature. An expired rule with an unknown field is reported for the field |
| The file | Not read, and a server does not start with it. A rule with known fields in the same place loads |
| The signer | Asked over its listener: refused, nothing signed, nothing counted. The decision alone says the same. The same rule without the field is signed under |
| The command line | `policy show` fails and prints no limits, with and without the public key. `policy create` over such a file fails before it asks for a passphrase and leaves the file as it was |

**What surprised**

- Nothing checked the shape of a rule on its way into the engine. The file
  reader checks it, and the signer's listener checks it, each with its own
  copy of the same list of conditions. `verifyPolicy` trusted its caller.
  It still does for everything but unknown fields; that is a follow-up, not
  part of this.
- `policy create` reads the rule it is about to replace, for its version.
  With this change a rule from a newer version of the code stops it. That
  is right (the version in a file that is not understood should not be
  built on), and it means a downgrade needs the old rule moved aside by
  hand.

**Mutations**

Each line is one thing changed in a copy of the code, and whether the tests noticed.

| Defence removed | Caught | Tests that failed |
|---|---|---|
| The check on a rule before every payment and every signature no longer looks for unknown fields | yes | 7 of 12 |
| A rule file with an unknown field is read as if the field were not there | yes | 2 of 12 |
| A field that is not a field of a rule is on the list of known ones | yes | 6 of 12 |
| A field counts as known when any object has something of that name | yes | 1 of 12 |
| A field's name is shown whole and as it is, whatever is in it | yes | 1 of 12 |
| Every unknown field is listed, however many | yes | 1 of 12 |
| The names come in whatever order the rule has them | yes | 1 of 12 |
| A rule with unknown fields is said to have none | yes | 9 of 12 |

Full suite on a clean copy of the commit: 459 tests, 454 pass, 0 fail, 5 skipped. Typecheck clean.

**Not done**

- A rule is not checked for the right TYPE of each known field inside
  `verifyPolicy`. The two readers do that.
- Nothing about `approveAbove` itself. It is still an unknown field after
  this commit, and a rule that has it is refused.

Not opened or used in this task: any env file, any ledger, any network, the
signer on its usual port, the state folder of whoever ran the tests.

## 2026-12-07 — Step 8.4: a rule can ask for a person above a set amount

**What was decided before any code**

The plan said to stop and propose, because the obvious design adds a state
("held"). The owner chose, on 2026-12-07: no new state; approval by the rule
passphrase at a terminal; an approval lasts fifteen minutes unless the rule
says otherwise; and refusing unknown rule fields as a commit of its own
first (the entry before this one).

So nothing waits. A payment above the amount is refused and recorded
(`created` to `rejected`), and the refusal says what a person runs. The
person's yes is a small signed document for that one payment. The next ask
is a new payment, and with the approval in hand it goes ahead. `TRANSITIONS`
is untouched, a test pins it letter for letter, and none of I1 to I6 is
touched: `rejected` stays final, and a payment still enters `submitting` at
most once.

**What was built**

| Where | What |
|---|---|
| The rule | Two optional fields: `approveAbove` (smallest units, as text) and `approvalLastsSeconds`. A rule where either is malformed is not used at all |
| `evaluate` | After the recipient list, the per-payment limit and the total, and only then: above `approveAbove`, a payment needs an approval that verifies and has not been used. Other refusals never ask for a person |
| An approval | Rule id and version, network, URL, recipient, amount, asset, two dates, an id. Signed with the rule key over `anchor approval v1` and a newline, then the sorted JSON, so that a rule's signature can never be passed off as an approval's, or the other way round |
| The engine | Writes the approval's id on the event that authorises the payment. When paying up to a maximum, picks from the approvals handed in the one that fits the quoted price |
| The ledger | Refuses a log in which one approval authorised two payments, or in which an approval is recorded anywhere but on an authorising event. `ledger check` reports the same |
| The signer | Is sent the approval with the request, checks it again with the pinned key, and writes its id in its own journal before it signs. A used approval stays used across a restart and across a deleted ledger |
| The payment server | Reads `.anchor/approvals/` before each payment. Answers a refusal of this kind with `approval_needed` and `approve_with` |
| `anchor approve <payment id>` | Reads the refused payment from the ledger, shows URL, amount, recipient and network, asks for the rule passphrase, writes one file. Pays nothing. Stops before reading anything when there is no terminal |
| `policy create` | `--approve-above` and `--approval-lasts`; `policy show` prints the line |

**Exports of `packages/core` that were added**

The proposal listed the two rule fields, `Approval`, `SignedApproval`,
`signApproval`, `verifyApproval` and the request's `approval`. Building it
needed more, and they are listed here because the rule is to propose first:
`Decision.approvalId` and `Decision.approvalNeeded`; `approvalNeeded` on
both pay results; `approvals` on the request to pay up to a maximum;
`ApprovalCheck` and an optional fourth argument to `evaluate`;
`ApprovedPayment`; `DEFAULT_APPROVAL_SECONDS` and `approvalSeconds`;
`approvalId` on a payment and on a ledger event. Nothing existing changed
its meaning: a rule without the field, and a caller that passes none of
this, behave as before. In `@withanchor/x402`, `signTypedData` gained an
optional second argument, which is how the approval reaches the signer.

**Choices**

- The approval check is last. A payment to a recipient off the list, above
  the per-payment limit, over the total or over a hard cap is refused for
  that reason and nobody is sent to a terminal for it. `anchor approve`
  asks the same question before it asks for a passphrase.
- An approval is used from the moment a payment is authorised on it,
  whatever becomes of the payment. The other direction (free it again if
  the payment fails) would need the engine to be sure nothing was signed,
  and "sure" is exactly what a timeout takes away.
- The amount must be exactly the approved one. Not "up to".
- The signer cannot see what is being bought. It holds an approval to
  everything else and takes its word for the URL. This is in the README's
  limits.
- When several approvals name a payment and none can pay, the reason given
  is the first one's, and the server hands them over newest first. For a
  short while the engine preferred a real approval that had been used over
  one with a bad signature; that was undone, because used approvals pile up
  in the folder and would then hide the more useful "it has expired" of the
  newest one.
- `anchor approve` takes a payment id and nothing else. The form with
  `--url`, `--amount` and `--to` in the proposal was not built: approving
  something the server never refused has no record to read back to the
  person.
- The command-line package now depends on the payment server's package,
  for its settings loader and for where the approvals folder is. One place
  decides that, not two.

**Tests**

Fifty-six new ones: 28 in the core, 9 for the signer alone, 16 from the
command line through a signer on a port of its own to a local seller, and
3 for the payment server and its tool.

Said plainly: the core tests were written before the core code, and could
not be run before it, because they import names that did not exist. They
were first run against the finished code, where four of them were wrong
and were corrected. The signer, server and command-line tests were written
after the code. The mutation run below is what stands in for "failing
first".

| Who | What is checked |
|---|---|
| The rule | Without the field nothing changes. At the amount: paid. One unit above: refused. Zero: everything needs a person. Malformed fields: the rule is not used |
| One approval | Pays once, recorded on the authorising event, read back after a restart. Reuse refused, also after a restart, also after the payment it authorised was declined or left unknown |
| What it is for | Another amount (more or less), recipient, URL, rule, version, network or asset: refused, and the reason says which |
| Its time | Good at once and for 900 seconds; not at the 900th; not before its date; not if it claims longer than the rule allows; the rule's own 60 and 3600 |
| Its signature | Another key, an edit after signing, a rule's signature in its place, an unknown field, a missing field |
| Other limits | Per-payment, total and the hard caps (on a made-up real-funds network with the mock provider) hold with an approval in hand |
| The signer alone | The same, asked over its listener with no engine in front: nothing signed without an approval, once with one, the id in the journal on disk before the key is used, refused after a restart |
| A person | Usage errors, no settings, wrong passphrase, nobody at a terminal (in process, and as a real process fed from a pipe): nothing written. What is shown before the passphrase is asked. One file, which verifies |
| An agent with the folder | Signs its own approval; edits a real one; copies a used one; asks the signer directly with each; runs the command with no terminal; deletes the ledger and replays. No signature in any of them. What it can have is said too: the one transfer a person approved, asked of the signer directly, once |

**What surprised**

- The deleted-ledger case is the one where the second check earns its
  place. With the ledger gone the engine has no memory of the approval and
  authorises the payment. The signer refuses. The payment ends `failed`
  with the approval's id on it, and nothing reaches the seller.
- The same case shows the cost: the engine marks an approval used before
  the signer has agreed. An approval that runs out in the moment between
  the two checks is spent on a payment that fails.
- The folder limit counts files, not approvals. Two hundred newer files of
  anything hide an older approval. Whoever can write there can already
  delete it, so this denies and does not grant.
- A refused idempotency key stays refused. After approving, the same
  request with the same key replays the refusal; the command line makes a
  new key each time, and code that sets its own has to change it.
- Two of the new command-line tests passed alone and failed in the full
  run, the same two each time. Each came straight after a test that ran
  the real command as a child process and waited for it with the whole
  test process stopped. Under the load of the full suite that wait was
  long enough for the local seller to drop its idle connection, and the
  next request met a reset: "could not get an answer from the URL. Nothing
  was paid", which is the right thing for the code to say and the wrong
  thing for the test to have caused. The child is now waited for without
  stopping the process.
- `policy create` reads the old rule for its version, so a rule made by
  this version stops an older `policy create` cold. That is the previous
  commit doing what it was for.

**Mutations**

Each line is one thing changed in a copy of the code, and whether the tests
noticed. The first table was run against the core, signer and command-line
approval tests (53), the second against the three new server tests.

| Defence removed | Caught | Tests that failed |
|---|---|---|
| The rule's approveAbove is not looked at: every payment within the other limits is paid | yes | 37 of 53 |
| One unit above the amount still needs nobody | yes | 3 of 53 |
| A payment above the amount with no approval at all is allowed | yes | 18 of 53 |
| An approval is taken on trust where there is nothing to check it with | yes | 1 of 53 |
| An approval that fails its check is used all the same | yes | 15 of 53 |
| An approval pays any number of times | yes | 11 of 53 |
| An approval's signature is not checked | yes | 5 of 53 |
| An approval is signed over the same bytes as a rule, with no line of its own first | yes | 1 of 53 |
| An approval with a field the code does not know is used | yes | 2 of 53 |
| An approval under another rule is used | yes | 2 of 53 |
| An approval under another version of the rule is used | yes | 2 of 53 |
| An approval for another network is used | yes | 3 of 53 |
| An approval for another URL is used | yes | 4 of 53 |
| An approval for another recipient is used | yes | 2 of 53 |
| An approval for another asset is used | yes | 2 of 53 |
| An approval for another amount is used | yes | 5 of 53 |
| An approval covers any amount up to its own | yes | 3 of 53 |
| An approval may claim to last as long as it likes | yes | 2 of 53 |
| An approval dated in the future is used now | yes | 2 of 53 |
| An approval never runs out | yes | 4 of 53 |
| An approval is still good at the instant it runs out | yes | 1 of 53 |
| An approval lasts ten times as long unless the rule says | yes | 9 of 53 |
| The engine does not record which approval a payment was authorised on | yes | 14 of 53 |
| The ledger takes a log in which one approval authorised two payments | yes | 2 of 53 |
| The ledger takes an approval on an event that authorises nothing | yes | 1 of 53 |
| The ledger check does not report an approval used twice | yes | 1 of 53 |
| The signer does not write down which approval it signed under | yes | 7 of 53 |
| The signer does not count the approvals in its journal as used | yes | 4 of 53 |
| The journal does not keep the approval on disk | yes | 7 of 53 |
| The signer takes anything as an approval's shape | yes | 1 of 53 |
| The adapter does not send the approval to the signer | yes | 7 of 53 |
| Approve runs with nobody at a terminal | yes | 2 of 53 |
| Approve approves a payment that was not refused | yes | 1 of 53 |
| Approve approves a payment that is not above the amount | yes | 1 of 53 |
| Approve approves a payment the rule's other limits refuse | yes | 1 of 53 |
| Approve does not show what will be paid for | yes | 4 of 53 |
| Approve does not show the recipient | yes | 4 of 53 |
| Approve does not show the amount | yes | 4 of 53 |
| Policy create takes an approve-above that no payment could ever be above | yes | 1 of 53 |
| Fetch does not print the command a person runs | yes | 10 of 53 |
| A rule whose approveAbove is not an amount is used | yes | 1 of 53 |
| A rule whose approvalLastsSeconds is not a number of seconds is used | yes | 1 of 53 |

| Defence removed | Caught | Tests that failed |
|---|---|---|
| The pay tool does not say that a person is needed, or what they run | yes | 2 of 3 |
| The server reads any file in the folder as an approval, whatever its name | yes | 1 of 3 |
| The server reads a file of any size | yes | 1 of 3 |
| The server reads every file in the folder, however many | yes | 1 of 3 |

Full suite on a clean copy of the commit: 515 tests, 510 pass, 0 fail, 5 skipped. Typecheck clean.

**Not done**

- `anchor approve` does not tidy the folder, and nothing else does.
- No approving in advance, from another machine, or with a notification.
- The signer's terminal does not show or ask anything. The proposal for
  step 6 named it as the natural place; the rule passphrase at the
  developer's terminal was chosen instead.
- Not run against a real signer process started by a person, or on a
  network. Every signer in these tests is started by the test.

Not opened or used in this task: any env file, any ledger outside a
temporary folder, any network, the signer on its usual port, the state
folder of whoever ran the tests. Every passphrase was made up by a test.

## 2026-12-07 — Step 6.5: a live payment through the separate signer

**What was run**

One payment on Base Sepolia, signed by the separate signer, and one payment
to a recipient outside the rule, which was refused. Test network, test
USDC, a wallet made for this run. No funds of value anywhere.

The owner did, at their own terminal, what only a person can:

| Step | Who | What |
|---|---|---|
| `anchor init --env .env.server` | the owner | Typed two new passphrases. Made a test wallet in a sealed keystore, a sealed rule key, and a settings file with paths and no key |
| The faucet | the owner | Put test USDC in the new wallet |
| `anchor policy create` | the owner | Typed the rule passphrase. A rule for 0.01 a payment, 0.05 in total, one recipient (the address the example seller is paid at, which nobody holds a key to), one day |
| `anchor signer` | the owner | Typed the wallet passphrase. Left running |
| Two sellers | the agent | `examples/live/seller.ts` twice on localhost, through the public test facilitator: one paid at the rule's recipient, one at an address the rule does not list |
| `anchor fetch` twice | the agent | One to each seller, with `--max 0.01 --env .env.server` |
| `anchor ledger check` | the agent | On the ledger the two fetches wrote |

No passphrase was seen, asked for, or handled by the agent. The owner asked
at the first prompt to be given one; that was declined, and a way to make
one that the agent never sees was given instead.

Before anything was sent the signer was asked who it is (`/v1/info`): the
new wallet, the test network only, not for real funds, and the fingerprint
of the rule key that `init` and `policy create` had both printed.

**What happened**

*The payment.* Exit 0, the report on standard output, and on standard error
what was paid and to whom.

| | |
|---|---|
| Ledger | `created`, `authorized`, `submitting`, the delivery fact, `submitted` (reported), `completed` (verified, from the chain), then the transaction reference (verified) |
| From `created` to `completed` | 1.7 seconds |
| The facilitator, by the seller's log | verify in 0.3 s, settle in 0.8 s, both 200 |
| The signer's count | one line more than before |
| The wallet | 0.01 test USDC less, read from the chain before and after |
| The response | kept in `.anchor/responses/` before the command ended |

*The refusal.* Exit 1, nothing on standard output, and "not paid
(rejected): destination ... is not on the allowed list".

| | |
|---|---|
| Ledger | `created`, `rejected`. Nothing else |
| The signer's count | unchanged |
| The seller | its log shows no verify and no settle: it was asked for its price and nothing more |

*The ledger check.* Two payments, one completed and one rejected, none
needing recovery, clean.

**The signer was not asked, so it was asked**

The refused payment never reached the signer. The engine reads the price
and the recipient first, checks the rule, and stops. That is the right
order, and it means the run as the plan words it shows the engine's
refusal and says nothing about the signer's.

So the signer was then asked directly, as anything on the machine can ask
it: the same signed rule, and an authorisation for 0.01 to the address the
rule does not list. It answered 403 with the same reason, gave no
signature, and its count did not move. That is the check that matters for
step 6: the process with the key refuses for itself.

**What surprised**

- The first "go" for this run, earlier in the day, came with no signer
  listening. Checking the port before believing it was the right habit;
  this time the port was watched and the run began when it answered.
- A person at their first passphrase prompt asks where to get a
  passphrase. `anchor init` says how long it must be and that nothing is
  shown, and not how to make a good one or that two are coming. Worth a
  line in the prompt or the quickstart.
- The project already had a `.env` with a test key for the older example
  scripts, so the quickstart's plain `anchor init` was not the command to
  run; `--env .env.server` was, and then every later command needs the
  same option. The README says so in its last quickstart paragraph. It
  would be easy to miss.
- `policy create` wrote over a rule and a public key from two days
  earlier, with another id and long expired. Nothing was lost (the rule
  key that signed the old one is still there, and the old rule could pay
  nothing), and nothing warned.

**Not done**

- `anchor approve` has not been run by a person. The rule for this run has
  no `approveAbove`.
- Nothing was interrupted. No kill between signature and settlement, no
  signer stopped mid-payment, no payment refused by the signer for the
  total.
- The seller was started directly, without the project's `.env`, so that
  it was paid at its default address. `npm run seller` and `npm install`
  in a clean folder were not part of this run, so the quickstart has still
  not been run by a person exactly as written.
- One payment. It shows the path works once.

Not opened in this task: the real-funds env file, the first-run env file,
the real-funds ledger. The agent read the settings file `init` wrote (no
key in it), counted the lines of the signer's journal, and read the test
ledger this run made.


---

## 2026-12-07 — Task 0A.6: a person runs the quickstart, approve and the wrong passphrases; Claude Code verified

The owner, at their own terminals on Windows 11, on Base Sepolia. Every
passphrase was typed by them. A fresh clone of this repository and an empty
state folder (`LOCALAPPDATA` pointed at a new folder), so that nothing from
earlier runs was found.

**Happened**

- **The quickstart, exactly as written, from `npm install`:** one payment,
  settled by the public test facilitator, `ledger check` clean. About 6
  minutes against a target of 5; `npm install` alone took 60 s. This is the
  first time the lines were run by a person from start to end.
- **`approve`:** a rule with `--approve-above 5000` replaced the first one
  (`--replace`; the old one kept as `policy.json.replaced-<time>`, the
  rule-key fingerprint unchanged). Asking for the 0.01 report was refused
  with the `approve` command to run; `approve` showed the URL, amount,
  recipient, network and the 15-minute window, and paid nothing; the next
  ask paid once; the one after was refused, "it has already been used".
  Ledger clean: 5 payments, 2 completed, 3 rejected.
- **Wrong passphrases:** `init` with one too short, and with two that differ,
  said so and made nothing (both folders empty afterwards). `policy create
  --replace` and `approve` with a wrong rule passphrase refused and changed
  nothing (same hash for the rule, no new `.replaced-` file, no new
  approval). The signer refused a mistyped wallet passphrase twice and did
  not listen.
- **Claude Code 2.1.337:** `mcp install claude-code --local` wrote the
  project's `.mcp.json`; Claude Code asked to approve the server, listed
  `quote`, `pay` and `read`, and on the plain request quoted and paid 0.01.
  The payment completed and the chain confirmed it (a `verified` reference
  in the ledger). Recorded in `docs/evidence/agents.json`; Claude Code is
  now the one tool marked verified.

**What surprised**

- `fetch`, and the `pay` tool's answer, say `submitted` while `ledger check`
  a moment later says `completed`: the chain is asked after the answer is
  written. The README's "before the command ended, the chain was asked" is
  true and still reads as if the answer would say `completed`.
- `init`'s refusals begin `signer:` (it makes the keystore through the
  signer's code), though the person ran `init`.
- A signer from an earlier run was still listening on port 4025. The clone's
  signer could not have started beside it, and the clone's commands would
  have reached the old one. Checking the port first caught it.

**Not done**

- No other agent tool was run: Codex CLI, Cursor and VS Code are still
  documented only.
- The two small fixes above are not made.
- The entry Claude Code ran was this checkout's (`--local`), not the
  published `npx @withanchor/cli@<version>`, which does not exist yet.

Not opened in this task: the real-funds env file, the real-funds ledgers,
any keystore. The agent read the clone's rule, its `.mcp.json` and its test
ledger.

---

## 2026-12-07 — Step 5: the feedback log

Anchor 0.1.0 is public: the repository on GitHub and the six `@withanchor`
packages on npm. The goal of step 5 is three developers who make a
test-network payment from the quickstart without help from the owner. Where
they get stuck becomes the next plan.

**How a row gets here**

- From the "I tried the quickstart" issue form, a comment, a reply to a
  post or a message: one row per person, added when they report, updated if
  they come back.
- A person is named only by the handle they posted under, and only if they
  posted in public. Anyone else is "Developer 1", "Developer 2", and so on.
- Never a wallet address, a transaction hash, a ledger or anything from
  `.env`, even if someone pastes one. Their words are summarised, not copied.
- "Paid unaided" is yes only if the payment completed on the test network
  and nobody from the project helped along the way. Help given is written
  under "Where they got stuck", with what it was.

**Count**

Unaided test-network payments: 0 of 3.

**Log**

| # | Date | Where from | Paid unaided | Quickstart time | Where they got stuck | Setup | Link |
|---|---|---|---|---|---|---|---|
| | | | | | | | |
