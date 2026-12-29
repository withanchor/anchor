# The separate signer: design proposal

Status: **approved as written on 2026-12-06, and built since.** This is the
design as it was proposed, kept as a record: it describes the code as it
was before the signer existed, when the wallet key sat in an env file. That
is no longer so. How the signer works today is at
https://withanchor.dev/docs/signer/. The decisions in section 11 were all
taken as recommended. Where the code that followed differs from this
document, the notebook says so.

The hard caps that sections 1 to 11 speak of, and `checkHardCaps` with them,
were removed in version 0.2.0: the signed rules are the only limit since.

Section 12 was added on 2026-12-25. It is not part of the proposal: it
describes a second request the signer has answered since, for one Tempo
transaction, as the code has it.

Anchor, the open-source payments engine, checks a signed spending rule before
every payment. Today that check is a record of intent and not a control,
because everything needed to get round it sits where the agent works. This
document proposes a second process, the signer, that makes it a control, and
says plainly where the control stops.

## 1. Where things stand

What an agent with the project folder and a shell can do today, from the code
as it is:

| What | Where | Consequence |
|---|---|---|
| The wallet key is plain text | `.env` and `.env.mainnet`, read by `walletFromEnv` in `packages/mcp/src/config.ts` | The agent can read it and sign any transfer itself. No rule is involved |
| The rule's signing key is plain text | `.anchor/signing-key.pem`, written by `policy create` in `packages/cli/src/policy.ts` | The agent can sign a rule of its own with the developer's key |
| The public key is a file the server is pointed at | `POLICY_PUBLIC_KEY_FILE`, read by `readPublicKey` in `packages/core/src/policyfile.ts` | The agent can make a key pair, replace the file, and sign any rule |
| The totals are counted from ledger files | `evaluate` in `packages/core/src/policy.ts`, `checkHardCaps` in `packages/core/src/caps.ts` | Deleting a ledger, or naming a new one with `LEDGER_PATH` on a test network, starts the rule's total again. Deleting a real-funds ledger starts the hard cap total again |
| The payment server holds the key | `serve.ts` builds a `PrivateKeyAccount` and hands it to `X402Adapter` as its `signer` | Whoever runs the server process can sign |

The engine's own check is sound. What is missing is a place to stand that
the agent cannot reach.

## 2. The plan's starting point, evaluated

| Starting point | Verdict | What changes |
|---|---|---|
| A separate signer process holds the wallet key, stored encrypted, unlocked by a passphrase typed when it starts. It refuses to start without a terminal | Keep | The terminal check is a tripwire, not the control: a program with a shell can make a pseudo-terminal. **The passphrase is the control.** So the design never takes it from an argument, a variable or a file, and the cost of guessing it offline has to be stated (section 4) |
| The rule's public key is pinned when the signer starts | **Change** | Pinned when the keystore is made, and sealed inside it with the wallet key. A key read from a file at each start is only as good as that file at that moment, and the agent can end the signer to force a new start. Sealed, a swapped file has no effect on a running signer **or on the next one** |
| The rule's private key is passphrase-protected; signing a rule needs a person at a terminal | Keep | Same sealed format as the wallet key. Node's own encrypted PEM is not used: it derives the key with PBKDF2 at 2048 rounds (measured on this machine), which is too cheap for a file the agent can read |
| The signer does one thing: checks the rule's signature, expiry, recipient, limits, total and hard caps, then signs | Keep, and tighten | It does not sign what it is sent. It is sent six values and **builds** the one message it ever signs, with the token's signing domain taken from its own copy of the network list. It also checks the paying address, the network, how long the authorisation lives, and that the nonce is new |
| The signer keeps its own append-only count, so the total holds even if the agent deletes every ledger | Keep, with a limit stated | It counts signatures, before it makes them. Deleting ledgers changes nothing. Deleting the **count** changes nothing for a running signer, and is caught at the next start only if the person looks (section 6) |
| The payment server asks over localhost and holds no key | Keep | No shared secret between server and signer: the agent could read any secret the server holds. The signer trusts nothing it is sent, so a direct call gets exactly what the rule allows and no more |

Four things the starting point does not mention, each in its own section
below: the signer's own code sits in the folder the agent can write (7); a
wallet whose key is also in a plain file is not protected by any of this
(7); a direct call to the signer pays within the rule and leaves no ledger
entry (7); and moving the real-funds wallet behind the signer is a step for
the developer, outside this plan (9).

## 3. The parts

```
 person at a terminal                      where the agent works
 ────────────────────                      ─────────────────────
 signer init      makes ─┐
 policy create    signs ─┼─ passphrases    agent ── quote / pay ──▶ payment server
 signer           runs  ─┘                                           │  no key
                                                                      │  ledger, engine, x402 adapter
   wallet keystore (sealed)                                           │
   rule signing key (sealed)       ◀── POST /v1/sign, 127.0.0.1 ──────┘
   signature journal                    six values + the signed rule
        │                           ──▶ a signature, or a refusal with the reason
        └─ signer: check, count, then sign
```

A new package, `packages/signer` (`@withanchor/signer`), depending on
`@withanchor/core`, `@withanchor/x402` and `viem`. (Since the second
request of section 12, also `@withanchor/mpp`.)

| File | What it is |
|---|---|
| `seal.ts` | A sealed file: scrypt and AES-256-GCM from `node:crypto`. Used for the wallet keystore and for the rule's signing key |
| `prompt.ts` | Reads a passphrase from a terminal with nothing echoed. Refuses when there is no terminal |
| `keystore.ts` | Makes and opens the wallet keystore |
| `journal.ts` | The append-only count of signatures |
| `decide.ts` | The decision, as a function with no side effects: request, rule, pinned key, time and count in; allowed or a reason out |
| `signer.ts` | Decide, write the count, sign. In that order |
| `http.ts` | The listener on 127.0.0.1 |
| `client.ts`, `fingerprint.ts` | What the payment server uses: an object that satisfies the adapter's existing `TypedDataSigner` and asks the signer. Exported on its own as `@withanchor/signer/client` |
| `first-run.ts` | What a first run makes, the order it writes it in, and what happens to one that stopped |
| `commands.ts`, `main.ts` | The commands `init`, `first-run` and `start`, and the few lines that hand them the real terminal |

The signer is specific to EIP-3009, because what it signs is. `decide.ts` and
`journal.ts` are not, and are kept apart so that a signer for another kind of
credential could use them. (Built since: a second request, for one Tempo
transaction, with a decision of its own in `decide.ts` and the same journal.
Section 12.)

### What is sealed, and where it lives

| File | Holds | Opened by |
|---|---|---|
| `wallet.keystore.json` | The wallet key, **the rule's public key**, a random key for the journal, an id, and whether the wallet is for real funds | `signer` at start, with the wallet passphrase |
| `rule-key.sealed.json` | The rule's Ed25519 signing key | `policy create`, with the rule passphrase |
| `signatures.journal.jsonl` | One line for each signature given | The signer. Each line is authenticated with the journal key |

By default these live **outside the project folder**, in a per-user state
folder (`%LOCALAPPDATA%\Anchor\signer` on Windows, `$XDG_STATE_HOME/anchor/signer`
or `~/.local/state/anchor/signer` elsewhere), and `--dir` moves them. Outside
the project they cannot be committed, are not carried along when the project
is copied or synced, and are out of reach of anything confined to the project
folder. They are not out of reach of a shell that runs as the same user;
section 7 says what that means.

The signed rule is kept with the payment server's settings: in the same
per-user state folder for a profile (`payments/<profile>/policy.json`), or in
the project (`.anchor/policy.json`) when the project has a settings file of
its own. It is public, and the server needs it. The public key file stays too, for `policy show` and
for the engine's own early check. Neither is read by the signer.

`signer init` seals the two under two passphrases, on purpose: whoever can
sign a rule cannot thereby sign a payment. A first run seals both under one,
unless asked for two, so there one passphrase opens both. Either way a running
signer cannot sign a rule: it has no request that does, and no copy of the
rule's key that the program can reach. For one that made the key itself, a
first run, that is not the same as no trace: Node gives no way to wipe a key
from memory, and a program that reads the signer's memory might still find it.

### Making the keystore

`signer init`, at a terminal:

- makes the wallet key inside the process and seals it. The key is never
  written in plain text and never shown; the address is printed. `--import`
  takes an existing key from a prompt with nothing echoed, never from an
  argument or a variable;
- takes the public key to pin **from the sealed rule key**, opened with the
  rule passphrase, or makes the rule key pair there and then. It never takes
  it from a public key file: a file could have been swapped a moment before,
  and the pin would then be the agent's key for good;
- is for a test network unless asked otherwise, and never writes over a
  keystore that exists.

The pin is changed only by making a new keystore.

### A first run

`first-run` does in one process what `init`, `policy create` and `start` do in
three. It is the part of `withanchor setup` that holds the keys. That command
starts it, with the rule's terms, the folder and the port as its options and
nothing secret among them, and learns of it only whether it ended, what
`/v1/info` answers, and what the files say in the clear. It is for test
networks, or with `--real-funds` for Base (below). At a terminal, behind the same checks as
`start`, it:

1. takes the port, and refuses if another signer runs on the folder, or if a
   keystore, a count, a rule or a public key is there already. None is ever
   written over. The lock is taken, and all of this looked at again, before
   the first write;
2. shows the whole rule, then asks for one new passphrase, twice. Those are
   the only two typings. With `--two-passphrases` it asks for one for each key;
3. makes both keys, seals them, and opens each sealed copy again to prove it;
4. signs the rule that was shown, once, and lets go of the rule's key and of
   the passphrase. The rule's id counts up: `pol_base-sepolia-1`, then `-2`;
5. writes a note, `setup-under-way.json`, then the sealed rule key, the
   keystore, the empty count, the rule and its public key, and removes the
   note. Each file is written whole under another name and then given its own;
6. goes on as the signer. Only now is the wallet's address shown, so no money
   can be in a half-made wallet.

It makes no network request, and reads nothing but its own folder and the two
rule files. In a window of its own, on Windows, it says the rules in a few
lines and not whole, so that the question for the passphrase is in sight when
the window opens: the command that opened it has just shown them whole. The
amounts, the end, the approval and who may be paid are all there. A list of
more than four addresses is read first, a page at a time. If a sealed rule key
is there with no keystore, it asks for that key's passphrase once and seals the
new wallet under the same.

With `--real-funds`, which `withanchor setup --real-funds` gives, the network
is `base-mainnet` and no other, there is no second one, and a rule key that is
there without its keystore is refused. It says what can be lost and has the
rule's total typed before the passphrase, with the function that `policy
create` uses. After the files are written, and before the wallet's address is
shown, the passphrase is typed once more, from where it was saved, and is
checked against the sealed keystore. Three wrong ones end it. That it was right
is noted in `passphrase-saved.json`: the address, the rule key's fingerprint
and a hash of the keystore file. Without that note `setup --real-funds` starts
the signer with `--saved-passphrase`, which asks in the same way. The note is
not sealed. It guards against a mistake and holds no money back.

With `--second-network <name>` and `--second-rule <file>` it makes a rule for
each of two test networks, with the same terms: the amounts are given once, so
two tokens with other smallest units are refused. `withanchor setup` gives
these options when it sets up both. Both rules are shown whole, then what they allow together, and
the same two typings sign both. The second is written after the first, before
the public key. Each has an id of its own, `pol_tempo-moderato-1` beside
`pol_base-sepolia-1`, and so a count of its own.

A run that finds the note finishes nothing. It says what the stopped run left
and, on the words `start again`, moves those files into a dated folder beside
them. Nothing is deleted. `start` and `init` refuse such a folder. Anyone can
write a note, so it is believed only so far: it holds a hash for each file and
no path, a file with another hash stops the move, and a keystore whose signer
has kept a log or counted a signature is never offered to be moved.

The note of two rules is another kind, `setup-under-way/v2`: it has a hash for
the second rule, and a hash of the place each rule and the public key go to. A
run that would not look at all three places, one for a single network for
example, moves nothing and says how to go on: something would be left behind
with no note beside it. The order of the two networks does not matter. A
version from before this one cannot read that note, says so and moves nothing.
`withanchor setup --network <one>` looks for that note first. It then opens no
window and says what to do: run `setup` with no `--network`, type `start
again`, and go on with that setup, or leave it at the passphrase and run the
other.

## 4. Sealing

- scrypt with N = 2^17, r = 8, p = 1 (about 130 MB and 0.3 s a guess on this
  machine), a random 16-byte salt, then AES-256-GCM with a random nonce. The
  file's public part (kind, wallet address, creation time) is authenticated
  with it, so it cannot be edited without the passphrase.
- The parameters are written in the file and bounded when read: a file asking
  for less work than the constant, or absurdly more, is refused.
- A passphrase is at least 14 characters. The agent can copy a sealed file
  and guess for as long as it likes; length is what that costs. This is a
  floor, not a promise. `init` says so.
- A passphrase comes from the terminal and from nowhere else. There is no
  option, variable or file that supplies one, and none will be added for
  convenience.
- A new one that is too short, or not the same the second time, is asked for
  again, until Ctrl-C. What is said never tells what was typed or how long it
  was. One that opens something is asked for once, as before; Enter alone is
  no answer to either.
- It may be pasted. The keys are read one by one so that nothing is shown,
  and in that mode a console window on Windows passes Ctrl+V and Shift+Insert
  on in place of pasting. Node cannot set the mode in which it would paste,
  and the clipboard is never read, so the line above each question there says
  that a right click pastes, and the key itself is answered at once. A paste
  with a line break in its middle is refused whole. What was typed before a
  question is thrown away, once no key has come for a tenth of a second: the
  signer's window takes the focus, and an Enter held down goes to it.
- A wrong passphrase and a damaged file give the same message, which names
  the file and nothing from it.
- The sealed keystore can be copied as a backup. That is an improvement on
  today, when the only copy of a wallet key is a line in an env file.

`policy create` changes with it (in `packages/cli`, which gains a dependency
on `@withanchor/signer`): it refuses to run without a terminal, asks for the
rule passphrase, and refuses a signing key in plain text, naming the command
that seals an existing one (`policy seal-key`). The existing plain keys under
`.anchor/` are not touched by any code in this step; sealing them is the
developer's to do.

## 5. What the signer signs

### The request

```
POST /v1/sign
{
  "network": "eip155:84532",
  "authorization": { "from", "to", "value", "validAfter", "validBefore", "nonce" },
  "rule": { "policy": { ... }, "signature": "..." }
}
```

The answer is a signature and the wallet's address, or a refusal with a
reason. `GET /v1/info` gives the wallet's address, the network ids it serves,
the pinned key's fingerprint and whether the wallet is for real funds. No
answer of any kind contains key material.

The request carries no signing domain, no type list and no primary type. For
this request the signer signs one thing: `TransferWithAuthorization` on the
token contract of a network in `packages/x402/src/networks.ts`, with that
list's own name, version, chain id and contract. Through it the signer
cannot be asked to sign a permit, a message, a transaction or anything for
another contract.

There is a second request since, `POST /v1/sign/tempo`. It signs one
transaction, which the signer builds itself and which can only be one
transfer of a listed token. Section 12 describes it.

### The checks, in order

Every one must pass. The first that fails is the reason given.

1. The request is well formed and small.
2. The network is on the fixed list, and is of the keystore's kind: a test
   keystore never signs on a network with real funds, nor the other way
   round. (This carries over what `refuseOtherWallet` does today.)
3. `from` is this wallet.
4. The rule is signed by the **sealed** public key, is not older than a
   version this signer has already signed under for that rule id, and is in
   its validity window by the signer's clock. This is `verifyPolicy` from
   `@withanchor/core`, unchanged.
5. The rule's asset is the network's token.
6. `validBefore` is in the future and at most 600 seconds away. A signature
   is a cheque; this bounds how long one can be held. The constant is in the
   signer and is not a setting. An authorisation can outlive its rule by at
   most this long.
7. The nonce is 32 bytes and this signer has not signed it before. A nonce is
   signed once, as a payment is sent once (I3).
8. The hard caps, where funds are real: `checkHardCaps` from
   `@withanchor/core`, unchanged, counted from the journal.
9. The rule's limits: `evaluate` from `@withanchor/core`, unchanged, counted
   from the journal. The recipient is the checksummed form of `to`, compared
   as exact text, as the engine compares it.
10. A line for this signature is appended to the journal and flushed to disk.
    If that fails, nothing is signed.
11. The signature is made and returned.

Steps 4, 8 and 9 call the same three functions the engine calls. The rule
and the caps keep one meaning, written once.

Requests are handled one at a time from step 7 to step 10, so two requests
cannot both pass a total.

### The count

- It counts **signatures given**, not payments completed. A signature that
  may exist is money that may move.
- The rule's total is counted by rule id across versions, as the engine
  counts it. The hard cap total is counted by asset across every network
  with real funds that the keystore has signed on: one wallet, one total.
- **A signature is never taken off the count** in this design. A payment
  that fails after it was signed (the seller did not settle, the
  authorisation expired unused) stays counted. The signer is therefore
  stricter than the ledger, never looser. A rule whose total is used up by
  failures is replaced by signing a rule with a new id. Open decision 2 is
  whether that is acceptable.
- Each journal line carries a MAC chained to the line before it, under the
  key sealed in the keystore. A line that was edited, added or reordered
  fails the check and the signer does not start. An unfinished last line is
  a signature that was never given, and is set aside as the ledger sets one
  aside.
- One signer process for each keystore, serving every network of its kind.
  One writer, one count in memory. (Built since: a lock in the signer's
  folder holds it to one. Section 13.)

### Start

`signer` asks for the passphrase, opens the keystore, checks the journal, and
shows what it will hold to: the wallet address, the pinned key's fingerprint,
the hard caps, and what the journal counts (how many signatures, how much
under each rule id, when the last was). A journal that is missing where the
keystore has signed before is said in so many words, and the person must
confirm before it starts from zero. It then listens and stays in that
terminal, logging each decision. It is not a service and nothing restarts it:
a restart needs the person.

(Since 27 December 2026 it goes on when that terminal is closed, unless it is
started with `--here`. Section 13.)

It refuses to start under a debugger flag, and its start command passes
`--disable-sigusr1` so that the inspector cannot be switched on from outside
by a signal. That closes one easy way into its memory and no others.

### The listener

- Bound to the literal `127.0.0.1`. Not a name, not every interface, not a
  setting. The port is a setting; the default is 4025.
- No authentication, by design (section 2).
- A request with an `Origin` header, a `Host` other than the literal address
  and port, or a content type other than `application/json` is refused. A
  web page in the developer's browser can therefore not reach it, by a
  cross-site request or by DNS rebinding.
- Another program that takes the port first can only refuse to sign. It has
  no key.

## 6. How the payment server uses it

All of this is in `packages/mcp`. The engine and the adapter are not changed.

- The adapter already takes its key as an object with an address and one
  method (`TypedDataSigner`). `remoteSigner({ url, network, rule })`, from
  `@withanchor/signer/client`, returns such an object. Its method sends the
  six values and the rule to the signer, and checks that the address that
  signed is the one it expects. `packages/mcp/src/signer.ts` wraps it with
  the check made before each payment. The server loads that one entry of
  the signer package and none of the code that opens a sealed file.
- A refusal, an unreachable signer or no answer in time makes that method
  throw. The adapter already turns that into `declined` ("could not sign the
  authorisation"), which is correct: the signature never reached this
  process, so nothing was sent and no money moved. The payment ends
  `failed`, with the signer's reason. The client gives up on the signer
  after 5 seconds, well inside the engine's own timeout, so a slow signer is
  a certain "not sent" and never an `unknown`.
- Before each payment the server asks the signer for `/v1/info`. If there is
  no answer, `pay` says `not_paid` with the reason and records nothing. If
  the fingerprint is not that of `POLICY_PUBLIC_KEY_FILE`, it says so and
  records nothing. This is what keeps a payment from being authorised and
  then left without a signer.
- The server starts without the signer. `quote` needs none. Recovery needs
  none: it reads the chain, and the paying address is in the ledger.
- `EVM_PRIVATE_KEY` or `EVM_PRIVATE_KEY_MAINNET` in the server's environment
  stops it from starting, as being told where the signing key is does today.
  `walletFromEnv` and `forgetWalletKeys` go. A new setting,
  `ANCHOR_SIGNER_URL`, must name `127.0.0.1`.
- The engine still checks the rule against `POLICY_PUBLIC_KEY_FILE`. That
  check is now an early, readable refusal and nothing more. If the agent
  swaps the file and signs its own rule, the engine is fooled and the signer
  is not.

The scripts under `examples/` and `bench/` keep building the adapter with a
key from `.env`. They show the engine and recovery on a test wallet that no
rule protects, and say so.

### Invariants

None is touched. I1, I2: a signer refusal is `submitting → failed`, an edge
that exists. I3: the engine still sends once, and the signer signs a nonce
once. I4: the intent is on disk before the adapter asks for a signature, as
it is before the key is used today. I5: recovery is unchanged and does not
use the signer. I6: unchanged. The nonce prefix is not touched; the signer
never computes a nonce, it is given one.

## 7. What an agent with the project folder and a shell can still do

Assume the agent runs as the same operating-system user as the developer,
can read and write the project folder, and can run any command.

**It cannot**, once this is built and the wallet's key exists only in the
keystore:

- sign a rule, or widen, extend or edit one;
- have a replaced public key accepted, now or after a restart;
- get a signature for a recipient, an amount or a total outside a rule
  signed by the pinned key, or beyond the hard caps;
- make room in a total by deleting or replacing ledgers;
- find the wallet key in a file or a variable.

**It still can:**

1. **Spend what the rule allows.** That is what a rule is. It can do so
   through the `pay` tool or by calling the signer itself and taking the
   signature to a seller. A direct call is within the rule and is counted,
   but **leaves no entry in the ledger**: no record of what was bought, no
   recovery, no delivery. The signer's journal is then the only record.
2. **Use any rule that is signed and not expired**, not only the one the
   server was started with. Every such file under `.anchor/` is a live
   grant. There is no revocation; a rule ends by expiring. On a test network
   the exposure is the sum of those rules' totals; where funds are real the
   hard caps bound it.
3. **Use up the budget or stop payments.** Ask for signatures and throw them
   away, end the signer, take its port, delete its files. None of this moves
   money beyond the rule.
4. **Guess the passphrase offline.** It can read the sealed files. scrypt
   and the passphrase's length are all that stand in the way.
5. **Change the code.** The signer's source, `caps.ts`, the network list and
   `node_modules` are in the project folder. A running signer is not
   affected. **The next one a person starts from that folder runs whatever
   is there**, and is handed the passphrase. The same holds for `policy
   create`. Nothing inside the program can prove the program is unaltered.
6. **Watch the passphrase being typed**, or arrange to: a keystroke logger,
   a changed shell profile, a look-alike prompt.
7. **Read the signer's memory**, where the operating system lets one process
   of a user read another's.
8. **Set the count back at the next start.** It can delete the journal, or
   put back an older copy, which still passes the check. A running signer
   does not notice or care. The next start shows the count and asks; a
   person who confirms without reading has reset it.
9. **Use any other copy of a key.** A wallet whose key is also in `.env` or
   `.env.mainnet` is not protected by a signer at all.
10. **Mislead the payment server**: edit its ledger, its settings, the
    endpoint it reads the chain from. That corrupts the record. It does not
    produce a signature.

Items 5 to 8 have one answer, and it is not in this package: **run the
signer as another user, or on another machine, or confine the agent** to a
container or an account that can reach the signer's port and not its files
or its process. Then the code the signer starts from, its memory, its
journal and the terminal it is typed into are out of the agent's reach, and
what is left is items 1 to 3. On one account, the honest statement is this:

> The rule holds from the moment a person starts the signer until it stops,
> provided the code it started from was the code they meant and the
> passphrase was not observed.

That is a real improvement on today, where the rule does not hold at all. It
is not the same as a control against a hostile program with the developer's
own account, and the README and the docs must not
say it is.

## 8. Interface changes

### `packages/core`: none

No exported type, option or function changes. The signer calls
`verifyPolicy`, `evaluate`, `checkHardCaps` and `canonical` as they are. The
engine is not changed.

Considered and not proposed:

- *Narrowing the `existing` parameter of `evaluate` and `checkHardCaps`* to
  the three fields they read. It would spare the signer from filling in
  four fields of `Payment` that mean nothing in a journal. Type only, but a
  change to an exported signature, and the shim is ten lines.
- *A hook for the engine to ask the signer before it authorises*, so that an
  unreachable signer gives the state `rejected`. The engine's authorisation
  step is deliberately one step with nothing waited for inside it. The
  server's own check before the payment gives `not_paid` without touching
  that. Open decision 5.
- *A `network` field on `Policy`.* A rule does not say which network or
  wallet it is for. Sealing the rule's public key with the wallet key
  answers this without a change: a rule signed by that key is for that
  wallet. One rule key for each keystore is what `init` sets up.

### `packages/x402`: none

`TypedDataSigner` was written so that the key need not be in the process,
and it is enough. `networkWithId` and `AUTHORIZATION_TYPES` are already
exported and are what the signer needs.

### Elsewhere, for completeness

| Package | Change |
|---|---|
| `packages/signer` | New |
| `packages/mcp` | `config.ts`: the two wallet variables stop the server; `walletFromEnv` and `forgetWalletKeys` removed; `ANCHOR_SIGNER_URL` added. `signer.ts` (new), `serve.ts`, `service.ts`: built with the client; the check before each payment |
| `packages/cli` | `policy create` needs a terminal and a sealed key, and becomes asynchronous; `policy seal-key` added; depends on `@withanchor/signer` |
| `package.json` | `npm run signer`, with `--disable-sigusr1` |

## 9. Out of scope

- **An agent that can read the signer's memory**, or that has administrator
  or root rights, or that has altered the developer's shell or keyboard.
- **Proving the signer's code is unaltered.** No signed releases, no
  self-check. The answer is where it runs (section 7).
- **Setting up another user, a container or a second machine.** Described,
  not automated.
- **Hardware wallets, an operating-system keychain, a TPM, a remote key
  service.** The keystore is a file and a passphrase.
- **Moving the real-funds wallet behind the signer.** This plan uses no real
  funds and does not open `.env.mainnet`. After 6.3 the server holds no key
  on any network, so a real-funds payment needs that key sealed in a
  keystore first. That is the developer's to do by hand, with a backup
  made first, and the project's standing rule that names the one place the
  real-funds key is loaded would need rewording. Open decision 3.
- **Taking a failed payment off the count.** It needs the signer to read the
  chain, which means a network connection and an endpoint to trust in the
  process that holds the key.
- **Rebuilding the count from the chain** after a journal is lost. The chain
  is the one record nobody can delete, and this is the right long-term
  answer to item 8. Not in this step.
- **Comparing the journal with a ledger**, to list signatures that no
  payment accounts for.
- **Revoking a rule**, and rule fields for a network, a wallet or a
  resource.
- **Authentication or encryption between server and signer**, and a signer
  on another host.
- **Approving single payments at the terminal.** Task 8.4 (`approveAbove`)
  needs a person at a terminal, and the signer's terminal is the natural
  place. Not here. (Built since, as `withanchor approve` at the developer's own
  terminal with the rule passphrase. The signer checks each approval against
  the pinned key and counts it in its journal: see
  https://withanchor.dev/docs/approval/.)
- **More than one wallet for each signer, and anything but EIP-3009.**
  (Built since: one Tempo transaction, for an MPP charge. Section 12.)

## 10. Tests

The plan's list for 6.2, and what each rests on:

| Test | Rests on |
|---|---|
| Wrong recipient refused | Check 9 |
| Amount above the rule refused | Check 9 |
| Expired rule refused | Check 4 |
| Rule signed by another key refused | Check 4, against the sealed key |
| Swapped public key file has no effect on a running signer | The signer reads no public key file. Tested running **and after a restart** |
| Total holds after the ledger is deleted | The journal; the signer never reads a ledger |
| Hard caps hold whatever the rule says | Check 8. Refusals only: no test signs anything on a network with real funds. That the caps allow a small payment there is tested on `decide`, which signs nothing |
| No terminal means no start | `main.ts` run as a real process with its input piped |
| The key never appears in logs or errors | Every output, answer and journal line of a run through each refusal and a forced internal error is searched for the key and the passphrase |

Added: an authorisation valid for too long; a network not on the list; a
test keystore asked for a real-funds network; `from` that is not the wallet;
a nonce asked for twice; a request with an `Origin` or a foreign `Host`; the
count is on disk before the signature exists (the process is ended between
the two); an edited journal line stops the start; a wrong passphrase; a
sealed file asking for too little work.

What tests cannot cover: typing a passphrase at a real terminal with nothing
echoed. Tests inject the prompt. The real one is exercised by hand in 6.5.

**6.5 needs the developer at the keyboard.** The signer's wallet must be
made, its passphrases chosen and the signer started by a person. A run in
which anything else chose the passphrase would show nothing. The
new wallet also needs test USDC on Base Sepolia before it can pay.

## 11. Decisions

These were the open questions. Each was approved as recommended.

1. **Interface changes: none in `packages/core`, none in `packages/x402`.**
   None of the three considered in section 8 is taken up.
2. **A signature is counted for ever**, including one whose payment failed.
   Recommended: yes for this step. The other way is a signer that reads the
   chain.
3. **After 6.3 the payment server holds no key on any network.** Until the
   developer seals the real-funds key in a keystore by hand, no real-funds
   payment can be made. Recommended: yes. The other way keeps the key in
   the server's environment for those networks, which leaves the larger
   risk on the unprotected path.
4. **A wallet key in the payment server's environment stops it from
   starting.** The server then needs an env file without the key, and the
   repository's own live scripts keep theirs in `.env`. Recommended: yes.
   The other way is to ignore the variable.
5. **An unreachable signer gives `not_paid`** (nothing recorded) or, if it
   goes away between the check and the signature, `failed`. The plan's test
   says "rejected". Recommended: read that as "refused before anything is
   sent" and keep the engine unchanged.
6. **The signer's files live outside the project folder by default.**
   Recommended: yes.
7. **Passphrase floor of 14 characters, authorisations at most 600 seconds,
   port 4025, HTTP on 127.0.0.1** and not a named pipe or socket. These are
   choices made here and easy to change now.

## 12. A second request: one Tempo transaction

Added on 2026-12-25. Sections 1 to 11 are the proposal of 2026-12-06, and
they say the signer signs one thing. It now signs two. This section
describes the second as the code has it: `parseTempoRequest` and
`decideTempo` in `decide.ts`, `signTempo` in `signer.ts`,
`signTempoTransfer` in `keystore.ts` and `remoteTempoSigner` in `client.ts`.

It is there to pay a seller over MPP on Tempo. A payment there is not a
transfer authorisation that somebody else puts on the chain. It is a
transaction of the chain's own kind (type `0x76`), signed by the wallet. A
Tempo transaction can hold many calls to any contract, hand out access keys
and pay its fee in any token. So what section 5 says of the first request
matters more for this one: the signer does not sign what it is sent.

**What has been shown, and what has not.** Offline tests only so far. In
`packages/signer/test/tempo.test.ts` the listener, the checks and the
journal on disk are real, and the signature is made with a throwaway key.
The MPP adapter has paid through this request only against a seller and a
chain that are fakes. That was the state when this was written. Since then,
on 25 December 2026, the payment server has paid through this request on
Tempo's test network ([the record](evidence/mpp-payment-server.json)). No
signature of this kind has been used where funds are real: no such network
is listed. One payment made by hand on Tempo's test
network, with throwaway accounts and no signer, checked the transaction's
layout.

### The request

```
POST /v1/sign/tempo
{
  "network": "tempo:42431",
  "transfer": { "from", "to", "value", "memo", "nonce", "validAfter", "validBefore", "form" },
  "rule": { "policy": { ... }, "signature": "..." }
}
```

The answer is as for `/v1/sign`: a signature and the wallet's address, or a
refusal with a reason. The signature is the wallet's, 65 bytes. The signer
returns no transaction; the caller puts the signature into the transaction
it builds from the same values. An approval travels in the request as it
does for the first one.

Eight values are read from `transfer`:

| Value | What it is |
|---|---|
| `from` | The paying wallet. It must be this signer's |
| `to` | The recipient |
| `value` | The amount, in the token's smallest units: a whole number written as text |
| `memo` | 32 bytes |
| `nonce` | A whole number from 0 to 2^53 - 1, written as text |
| `validAfter`, `validBefore` | Times in whole seconds, written as text |
| `form` | Who pays the network fee: `sponsored` (the seller) or `self-paid` (this wallet). Left out, it is `sponsored`. Any other word is not a request |

Anything else in the request is ignored and reaches nothing. There is no
field for a call, call data, a gas value, a fee token, an access list or an
access key, and one that a caller adds changes neither what is signed nor
what is counted.

Each request is answered only at its own address. A Tempo network named at
`/v1/sign` is refused, and so is an x402 network named at `/v1/sign/tempo`.

### What is signed

The signer builds the one transaction itself, from the values it has
checked and its own copy of the network list
(`packages/mpp/src/networks.ts`, frozen, as the x402 list is), and signs
the hash of what it built. It is never handed bytes or a hash, and an
opened keystore has no way to sign one: what it offers is to sign a
transfer. The transaction is always this:

- one call, `transferWithMemo(to, value, memo)` on the network's listed
  token, with nothing sent along with the call;
- the gas limit and the fee ceilings of the network list, never a caller's;
- no access list, no authorisation list and no access key;
- the nonce key of an expiring transaction, with the nonce and the two
  times given;
- in the sponsored form, no fee token and the mark that a fee payer will
  sign. Those bytes are not a transaction until a fee payer adds a
  signature of its own, so the wallet cannot be charged a fee for them;
- in the self-paid form, the listed token as the fee token. The wallet
  pays the fee from it, up to a ceiling the list fixes.

### The checks, in order

The checks of section 5, in the same order. Every one must pass. The first
that fails is the reason given.

1. The request is well formed and small. A memo that is not 32 bytes, a
   nonce above 2^53 - 1 or a `form` that is neither word is not a request.
2. The network is on the Tempo list, and is of the keystore's kind.
3. `from` is this wallet.
4. The rule is signed by the sealed public key, is not older than a version
   already signed under, and is in its time: `verifyPolicy`, unchanged.
5. The rule's asset is the network's token.
6. `validBefore` is in the future and at most 300 seconds away, and
   `validAfter` is before it. Tempo includes an expiring transaction only
   while its deadline is at most that far ahead, so a longer one would be a
   signature that cannot be used yet and can be held. The constant
   (`MAX_TEMPO_SECONDS`) is in the signer and is not a setting.
7. This signer has not signed the nonce before. The journal holds it as 32
   bytes, so one journal answers that for both requests.
8. The value is not zero, and the asset is one that is paid where funds are
   real, if they are: `checkRealFunds`.
9. The rule's limits hold: `evaluate`, unchanged, asked about the counted
   amount, with the recipient compared as in section 5. Where the rule asks
   for a person's approval, it is checked here, as for the first request.
10. A line for this signature is appended to the journal and flushed to
    disk. If that fails, nothing is signed.
11. The transaction is built, and the signature is made and returned.

The journal line is on disk before the key is used, and a signature that
then could not be made stays counted. As for the first request, the
decision and the count are one step with nothing waited for inside it.

A signer that is paused signs none of these. The pause is looked at once
the request has been read and before anything is decided or counted, so a
paused signer counts nothing either.

### What is counted

What is counted is the most that could leave the wallet.

| Form | Who pays the network fee | What the rule and an approval are asked about, and what the journal holds |
|---|---|---|
| `sponsored` | The seller | The value |
| `self-paid` | The wallet, in the listed token | The value and the fee's ceiling: the list's gas limit times its ceiling per gas for this form. On the test network that is 400,000 gas at 1.44 x 10^9 a gas, or 0.000576 OUSD |

The fee a chain charges is for the gas used at the price of the block, so
it is less than the ceiling. The count keeps the ceiling: the signer stays
stricter than what happened, never looser. A person's approval for a
self-paid payment has to be for the counted amount, ceiling included, and
the signer's log line for such a signature says what the amount is made of.

A rule names one asset. A rule for USDC signs nothing through this request,
and a rule for the Tempo token signs nothing through the first.

The memo is the caller's, and behind the caller the seller's. The signer
checks that it is 32 bytes and nothing more, and the journal does not hold
it. What that means for a rule is written in `packages/mpp/README.md`,
under "A known limit: the memo is the seller's".

### `/v1/info`, real funds, and a keystore that exists

- `GET /v1/info` lists the Tempo networks of the keystore's kind beside the
  x402 ones, in the same `networks`. A test keystore's answer now includes
  `tempo:42431`.
- **Only a test network is on the Tempo list today**: Moderato,
  `tempo:42431`, paid in OUSD. So a keystore for real funds refuses every
  Tempo request and lists no Tempo network. Were a network with real funds on
  the list, the signer would still refuse it, by a check of its own, and
  `checkRealFunds` refuses every asset but USDC where funds are real.
- **A keystore that exists needs nothing new.** The same wallet key signs,
  the same rule key is pinned, and the journal is the same file with the
  same lines. What is new for a person is a rule for the network's token,
  signed as any rule is.

### How the payment server uses it, and what an agent can still do

`remoteTempoSigner({ url, rule })`, from `@withanchor/signer/client`, is
what the MPP adapter holds in place of a key. It sends the values of the
transfer and never a transaction, gives up on the signer after 5 seconds,
and checks that the address that signed is the one it expects. A refusal,
an unreachable signer or no answer in time means nothing was signed to
send.

Section 7 holds for this request as it is written. A direct call gets what
a rule signed by the pinned key allows, is counted, and leaves no entry in
the ledger.

## 13. A signer that goes on after its terminal

Added on 27 December 2026. It changes "stays in that terminal" in section 5.
The rest of this document holds.

`withanchor signer` starts a signer that runs until it is stopped or the
computer restarts. `--here` gives the signer of section 5. It is still not a
service: nothing starts it at login and nothing restarts it.

### How it goes on

The passphrase is typed into the process that holds the key, in every form.
No option, variable, file, pipe or request carries it. So the process cannot
be started again in the background after the typing: that one would have to be
handed the passphrase or the key. The same process has to go on.

- **macOS and Linux.** The command starts the signer in a session of its own
  and hands it the terminal. Closing the terminal, or Ctrl-C in it, then does
  not reach the signer. Once it listens it lets go of the terminal: it reads
  nothing from it and writes nothing to it, and does not put its settings
  back when it ends, which may be days later.
- **Windows.** A program ends with the window it reads from. So the signer is
  started in a console window of its own, named "Anchor signer", and the
  passphrase is typed there. Its first lines say to close it if you did not
  start it. It is opened in the console host by name, whatever terminal is
  the default. It can be minimised. Closing it stops the signer.

When the signer answers `/v1/info` with the keystore's address, the command
says so and ends. It knows nothing about the signer that another program
could not ask.

### What is checked before the passphrase

The terminal and the debugger, as before. Now also that Node was started with
`--disable-sigusr1`. The command always passed it; the signer did not check.
A signer started without it refuses, in every form. `npm run signer` and
`withanchor signer` pass it.

### `POST /v1/stop`

It ends the signer: nothing more is signed, requests in hand are finished (for
two seconds at most), the journal is closed and the port is free. It is
refused from a web page, by the checks every request passes. It asks for no
passphrase, for the reason `pause` asks for none: it only ever stops money,
and an agent could already end the process. The agent cannot start it again.
A pause is a file, so it is in force again at the next start.

`withanchor signer stop` sends it, then waits until the port is free. There
is no file with the process's number in it: such a file can end the wrong
program.

### `signer.log`

What the terminal showed is written to `signer.log` in the signer's folder:
the wallet's address, the rule key's fingerprint, each decision, a pause, a
stop. Never a key or a passphrase. It is evidence of nothing; the journal is
the record. Three choices:

- **Size.** Anybody who can call the signer can make it write lines. At 5 MB
  the file is moved to `signer.log.1`, over the one before it. The two are the
  most there is.
- **Permissions.** Only its owner can read it on macOS and Linux (`0600`). On
  Windows it has those of its folder, as the keystore has.
- **A caller's words.** A rule nobody signed can carry any text in its id.
  Each line is cut at 1,000 characters, and what is not plain printable ASCII
  is written as `?`. So a caller cannot make a line of its own. The terminal
  gets the same.

If the log cannot be written, the signer says so when it starts, and goes on.
With `--here` there is no log.

### What this costs

- **The key is in memory for days, not minutes.** Item 7 of section 7, a
  program that reads the signer's memory, has that much longer. So do items 1
  and 2: a signer that is there can be asked.
- **A second signer on one keystore would be easier to have,** so it is not
  let start. Two of them, on two ports, would each count from what they read at
  the start: a total could be passed by as much again, and the journal they both
  wrote would not open afterwards. A signer makes a lock in its folder before it
  opens the count (`signer-<16 hex digits>.lock`, with its process id and its
  port), and one that finds another's does not start, and says so before it asks
  for a passphrase. A lock is passed over only when it is certain that its signer
  is gone: no process has the id, or nothing holds the port, which the system
  frees however a process ends. So a crash leaves nothing in the way. A lock from
  another machine, or one that cannot be read, is left for a person to remove. A
  signer older than this lock makes none, and is not seen.
