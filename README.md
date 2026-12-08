<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/anchor-wordmark-dark.svg">
    <img src="docs/assets/anchor-wordmark-light.svg" alt="anchor." width="360">
  </picture>
</p>

<h3 align="center">The open-source payments engine.</h3>

<p align="center">
  Signed spending rules, a record that survives a crash, and recovery that never pays twice.
</p>

<p align="center">
  <a href="#quickstart">Quickstart</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#does-it-pay-twice-a-benchmark">Benchmark</a> ·
  <a href="#spending-rules-and-the-signer">Spending rules</a> ·
  <a href="#risks">Risks</a> ·
  <a href="#security-licence-and-contributing">Security</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@withanchor/cli"><img src="https://img.shields.io/npm/v/@withanchor/cli?label=npm&color=19C37D" alt="npm"></a>
  <a href="https://github.com/withanchor/anchor/actions/workflows/ci.yml"><img src="https://github.com/withanchor/anchor/actions/workflows/ci.yml/badge.svg" alt="ci"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="license Apache-2.0"></a>
</p>

# Anchor

Anchor, the open-source payments engine, is for code and agents that pay for
things: a spending rule the developer signs, a record of every payment that
survives a crash, one call to the provider, and recovery that asks what
happened and sends nothing.

**It never sends a payment twice, and it always finds out what happened.**

A payment goes wrong in one way that matters. The request leaves, and the
answer does not come: a timeout, a dropped connection, a process killed
part-way. The money may have moved, or not. A payer that tries again may pay
twice. A payer that gives up may have paid and not know it.

Anchor does neither.

1. **The intent is on disk before anything is sent.** One line in an
   append-only ledger, written through to the disk, with everything needed to
   recognise the payment later.
2. **A payment is sent at most once.** No payment is sent again, whatever
   came back, and there is no failover. A purchase is tried again, as a new
   payment, only once its last attempt is known not to have moved money (see
   "One purchase, many attempts").
3. **No answer means `unknown`, and never "failed".** A payment that may have
   moved money counts against the budget until it is known not to have.
4. **`unknown` is settled by evidence.** On start and on a timer, recovery
   asks the chain whether this payment's authorisation was used. Used:
   `completed`. Expired unused: `failed`, and it can never execute. Recovery
   reads; it sends nothing.

These are seven invariants in one file, `packages/core/src/state.ts`, each with
a test (see "The invariants"). The benchmark below is the same promise put to
200 payments and a schedule of faults, beside a payer that has none of this.

The promise is about one payment, and it rests on the ledger file and on
reading the chain. What it does not cover is under "Limits". Read that
before trusting any of this with money.

**x402 and repeated payments.** The first adapter is for x402, where a buyer
pays for a URL by signing a transfer authorisation and sending it to the
seller. x402 has an answer of its own to a payment made twice: the
payment-identifier extension, with which a buyer sends an identifier and a
seller that supports it can recognise the same payment coming again. It is
optional, and it is the seller's to offer: for four sellers outside this
project we noted whether they declared it, and none did (`NOTES.md`). And it
does not help a payer that has lost its state. A payer killed part-way does
not know which identifier it sent, or whether it sent anything, and it
starts again with a new one. Anchor asks nothing of the seller for this.
What it needs to recognise a payment is in its own ledger before the payment
leaves, and the question is put to the chain. Anchor reports whether a
seller declares the extension (`quote`) and does not use it yet.

**Status: prototype.** Every package is private and nothing is published.
The tests run offline: the x402 adapter is tested against the official x402
seller SDK with a fake facilitator and a fake chain. Every live experiment
under "First live run" has been run by hand through x402.org on Base Sepolia
with test USDC, once or twice each, including a buyer and a seller killed
mid-settlement. A chaos run then made 30 payments and killed the buyer or
the seller at a random moment in each: 22 completed, 8 failed, and the chain
showed exactly 22 transfers, with no duplicate and none lost. An agent
connected to the payment server has paid for a URL and received it, been
refused one priced over its rule, and had the server killed under it
mid-payment and the payment resolved from the chain on restart: one
transfer, none, one. It has also paid a seller we do not control, found
through Bazaar discovery and settled by a facilitator we had not used
before. One payment has been made with real funds: 0.005 USDC on Base
mainnet, under hard caps of 0.10 a payment and 2.00 in all. Since the wallet
key moved into a separate signer, no payment has gone through that signer
outside the tests, and nothing can be paid with real funds until a person
sets that up by hand. `NOTES.md` is the notebook of all of it.

Contents: [the benchmark](#does-it-pay-twice-a-benchmark) ·
[quickstart](#quickstart) · [how it works](#how-it-works) ·
[spending rules and the signer](#spending-rules-and-the-signer) ·
[networks](#networks) · [real funds](#real-funds) ·
[use with any agent](#use-with-any-agent) · [risks](#risks) ·
[limits](#limits) ·
[security, licence and contributing](#security-licence-and-contributing) ·
then the reference: [run it](#run-it),
[what `withanchor init` makes](#what-withanchor-init-makes),
[the invariants](#the-invariants),
[one purchase, many attempts](#one-purchase-many-attempts),
[design choices](#design-choices-worth-knowing),
[signed spending rules](#signed-spending-rules),
[the payment server](#the-payment-server),
[from plain code](#from-plain-code),
[the x402 adapter](#the-x402-adapter), [first live run](#first-live-run),
[layout](#layout), [names and publishing](#names-and-publishing).

## Does it pay twice? A benchmark

`npm run bench` gives two payers the same 200 payments to make: Anchor's,
and a naive one, which is the official x402 client in a retry loop with no
record of what it has done. Each payment meets one fault from a seeded
schedule, the same fault for both: the payer killed before or after it sends,
the seller dying after it has settled, the facilitator answering 200 with no
transfer behind it, the answer lost, a second kill during recovery. Every
payer is a separate process and every kill is a real kill. The transfers are
then counted from the chain's record, not from either payer's.

| Payer | Payments intended | Transfers on chain | Duplicates | Paid but not recorded | Unknowns resolved | Unknowns left | Intents completed | Delivered |
|---|---|---|---|---|---|---|---|---|
| Anchor | 200 | 200 | 0 | 0 | 144 | 0 | 200 | 85 |
| Naive payer | 200 | 258 | 86 | 29 | 0 | 144 | 86 | 171 |

That is seed 1, as `bench/results.md` has it, with the table by fault, what
each column means and what the run does not show. The same seed gives the
same file. Three limits belong beside the table and not only in that file:
the facilitator and the chain are fakes; every fault is placed where it does
its damage, so this is what a fault costs and not how often it happens; and
the naive payer is one simple loop, not the best a careful client could do.

The naive payer is not x402 at its best either. It does not use the
payment-identifier extension, and the benchmark's seller does not offer it.
Where a seller does, a payer that sends the same identifier again can be
recognised. That would not have changed the rows where the payer was
killed: a payer that keeps no record comes back not knowing what it sent,
and pays as if for the first time.

**Intents completed** is paid exactly once. Anchor paid all 200, and 57 of
them at a second try: the ones killed before they were sent and the ones the
facilitator did not broadcast. Its ledger had each of those as `failed`, on
the chain's evidence that the authorisation had expired unused, and only then
did the engine make a new payment for the same purchase, with a reference of
its own. A payment whose outcome is not known is never made again. The second
try waits for the first to expire: a minute and a half on a real chain, a
moved clock here. The retry is the engine's `payIntent`, which the
benchmark's payer calls as any caller would; it is described under "One
purchase, many attempts".

**Delivered** is the other side, and there Anchor's figure is the lower one.
For 115 payments the answer was lost after the money had moved. Anchor paid
once, did not receive what it paid for, and says so in its ledger. It does
not pay a second time to get it. The naive payer did get it for 86 of them,
by paying twice. One more limit belongs here: Anchor's result rests on its
ledger file surviving the kill.

The same comparison has been run once on Base Sepolia, with the real x402.org
test facilitator, a seller that is a process of its own and 30 payments for
each payer (`npm run bench:live`, test wallets and test USDC only). The
transfers were counted from the token contract's logs:

| Payer | Payments intended | Transfers on chain | Duplicates | Paid but not recorded | Unknowns resolved | Unknowns left |
|---|---|---|---|---|---|---|
| Anchor | 30 | 23 | 0 | 0 | 24 | 0 |
| Naive payer | 30 | 41 | 11 | 6 | 0 | 24 |

`bench/live-results.md` has the table by fault and the limits. It is a small
run, made once, and it does not come out the same twice: the facilitator and
the network failed a few times by themselves, which spared the naive payer
one duplicate and cost Anchor one payment that was never made. Only five of
the seven faults can be made against a real facilitator. That run was made
before the payer made a failed payment again, so its seven payments with no
transfer stayed unpaid, and it was not counted for the last two columns.
`bench/live.ts` now asks Anchor's payer again, as the local benchmark does,
and counts both columns; it has not been run since.

## Quickstart

One payment on a test network, with no real funds. It takes three terminals,
all in one folder: a fresh clone of this repository, where `npm install`
comes first, or an empty folder of your own, where `npx @withanchor/cli`
fetches the published packages and `npm install` is not needed. The command
is `withanchor`, not `anchor`: that name on npm belongs to an unrelated
package.

```bash
npm install
npx @withanchor/cli init
```

`withanchor init` makes a test wallet and a key for signing rules, each sealed
under a passphrase you type, and writes the settings to `.env`. It prints the
wallet's address. Put test USDC on Base Sepolia in that address at
`https://faucet.circle.com` (choose Base Sepolia; the wallet needs no ETH).

Then sign a rule: what may be paid, to whom, and until when. Amounts are in
the token's smallest unit, so this one allows 0.01 USDC a payment and 0.05 in
all, for one day, to the address the local seller below is paid at. It asks
for the rule passphrase.

```bash
npx @withanchor/cli policy create --asset USDC --max-per-payment 10000 --max-total 50000 --destination 0x000000000000000000000000000000000000dEaD --expires-in 1d
```

In a second terminal, start the signer and leave it running. It asks for the
wallet passphrase. It holds the wallet key; nothing else does.

```bash
npx @withanchor/cli signer
```

In a third, start a seller: a paid URL on localhost, built with the official
x402 seller SDK. It settles through the public test facilitator at x402.org,
so it needs network access.

```bash
npm run seller
```

Back in the first terminal, pay for the URL:

```bash
npx @withanchor/cli fetch http://localhost:4021/report --max 0.01
```

The report is printed. Standard error says what was paid, to whom, and where
the whole response is kept. The 0.01 test USDC goes to an address nobody
holds the key to, which is where this seller is paid unless `PAY_TO` says
otherwise.

What happened, in order: the price was read from the seller; the rule was
checked; the payment was written to the ledger before anything was signed;
the signer checked the rule again for itself, counted the signature and gave
it; the seller settled; the response was written to `.anchor/responses/`;
and before the command ended, the chain was asked whether the transfer is
there. The ledger says so:

```bash
npx @withanchor/cli ledger check anchor.ledger.jsonl
```

To have an agent make the payment, connect an MCP client to the payment
server with the same `.env`: `docs/mcp-clients.md` has the configuration. To
pay from your own code, see "From plain code" below.

`packages/cli/test/quickstart.test.ts` reads the command lines above out of
this file and runs them, in order, in a clean temporary folder, through to
one payment. In that test the passphrases are typed by the test, the seller
is a local one with a fake facilitator and a fake chain behind it, and
`npm install` and `npm run seller` are not run. A person has run `init`,
`policy create` and `signer` at a terminal once, and one `withanchor fetch`
then paid through the real test facilitator (see `NOTES.md`, step 6.5).
That run used a settings file of its own and a seller started directly, so
the lines exactly as written, from `npm install` on, have still not been
run from start to end.

If `.env` is already there and holds a test wallet's key for the older
example scripts (see "First live run"), give the quickstart a settings file
of its own: `npx @withanchor/cli init --env .env.server`, and add
`--env .env.server` to `withanchor fetch`.

## How it works

```text
 agent ──quote / pay──▶ payment server ──"sign this?"──▶ signer
                         │    ▲                           (wallet key, checks the rule)
            intent first │    │ recovery: asks the chain,
                         ▼    │ sends nothing
                       ledger─┘
                         │
                         └──signed payment, once──▶ seller ──▶ facilitator ──▶ chain
```

An agent asks the payment server to pay for a URL, with the most it will pay.
The server reads the price, checks it against the rule the developer signed,
and writes the payment's intent to its ledger before anything leaves. It then
asks the separate signer, which holds the wallet key and checks the same rule
again, for one signature, and sends the signed payment to the seller once;
the seller's facilitator puts the transfer on the chain. If no answer comes,
the payment is `unknown`, and only the chain settles it: on start and on a
timer the server asks whether that authorisation was used, and sends
nothing. Code that does not use MCP gets the same through the fetch wrapper.

## Spending rules and the signer

A spending rule says who may be paid, how much a payment, how much in all,
and until when; it may also hold back payments above an amount until a
person approves each one. The developer signs it at a terminal, with a key
sealed under a passphrase that no part of the payment path holds. The agent
cannot read, make, change or widen a rule: no tool takes one, and the
signer checks every payment against the rule's signature again. The
details are under "Signed spending rules".

A rule is worth something only if whatever pays cannot sign without it.
So the wallet key is not in the payment server, and not in any file or
variable an agent can read.

`@withanchor/signer` is a separate process that holds the wallet key. The
payment server holds none. For each payment it sends the signer six values
(from, to, amount, the two times and the nonce) and the signed rule, and is
given a signature or a refusal with the reason.

```bash
npm run signer -- init     # once: makes a wallet, seals it, and seals the rule's public key with it
npm run signer             # asks for the wallet passphrase, then signs until you stop it with Ctrl-C
```

Both need you at a terminal, and neither takes a passphrase or a key from an
option, a variable or a file. Start the signer yourself, in a terminal of
your own, and not from the program the agent runs in. Nothing restarts it: a
restart needs you. The design, and what was considered and left out, is in
`docs/signer.md`.

What it checks on every request, whoever sends it:

- **The rule is signed by the key sealed in its keystore.** That key was put
  there when the keystore was made, from the sealed rule key and never from
  a public key file. No file, setting or request changes it; replacing
  `public-key.pem` changes nothing, now or after a restart.
- **The rule allows it:** the recipient, the amount, the dates, and no older
  version of a rule than one already used.
- **The totals, from its own count.** It keeps a journal of every signature
  it has given, written to disk before the signature is made, and counts
  from that and not from a ledger. Deleting or replacing a ledger makes no
  room. A signature once given is counted for good, whatever became of the
  payment.
- **The hard caps**, where funds are real.
- **The authorisation itself:** from its own wallet, on a network from the
  fixed list, valid for ten minutes at most, with a nonce it has not signed
  before. It builds what it signs from the six values and its own network
  list. It never signs a message it was handed.

What the payment server does with the answer:

| The signer | `pay` |
|---|---|
| Is running and the rule allows the payment | Pays |
| Is not running, obeys another key than the server's public key file, or holds a wallet for the other kind of network | `not_paid`, with the reason. The seller is not asked for anything, and nothing is recorded or signed |
| Refuses, goes away after that check, or does not answer within 5 seconds | The payment ends `failed`, with the reason. The signature never reached the server, so nothing was sent and no money moved |

`quote` needs no signer, and nor does recovery, which reads the chain.

Its files are kept outside the project by default, in your own state folder
(the same one as the sealed rule key): `wallet.keystore.json`,
`rule-key.sealed.json` and `signatures.journal.jsonl`. `--dir` moves them.
The keystore is sealed, so a copy of it is a backup that gives nothing away
without the passphrase. Nobody can recover a lost passphrase.

**What this protects, and what it does not.** The rule holds from the moment
a person starts the signer until it stops, provided the code it started from
was the code they meant and the passphrase was not observed. An agent that
can read and write every file in the project and call the signer cannot sign
a rule or widen one, cannot have another public key accepted, cannot get a
signature outside a rule signed by the sealed key or beyond the hard caps,
cannot make room in a total by deleting ledgers, and finds the wallet key in
no file and no variable. `packages/signer/test/attack.test.ts` plays that
agent against the real signer, commands and payment server, and tries each
of these.

It still can: spend what the rule allows, through `pay` or by asking the
signer itself (that is counted, and leaves no ledger entry); use any signed
rule that has not expired, not only the one the server was started with; use
up the budget or stop the signer; guess at a passphrase for as long as it
likes, from a copy of a sealed file; change the code the next signer a
person starts will run; and watch a passphrase being typed. The last three
are closed by running the signer as another user or on another machine, or
by confining the agent, and by nothing in this repository.

The example scripts (`npm run pay`, `npm run chaos`, the benchmark) do not
use the signer. They build the adapter with the test wallet's key from
`.env`, to show the engine and recovery, and no rule protects that key.

## Networks

The network is a setting. `packages/x402/src/networks.ts` lists the seven the
adapter pays on, and nothing in the environment can add one or change one:

| Name | Chain ID | USDC contract | Signing domain | Funds | Use |
|---|---|---|---|---|---|
| `base-sepolia` | 84532 | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` | `USDC`, version `2` | test | test network |
| `base-mainnet` | 8453 | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` | `USD Coin`, version `2` | real | proven |
| `arbitrum-one` | 42161 | `0xaf88d065e77c8cC2239327C5EDb3A432268e5831` | `USD Coin`, version `2` | real | configured, untested |
| `optimism` | 10 | `0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85` | `USD Coin`, version `2` | real | configured, untested |
| `avalanche` | 43114 | `0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E` | `USD Coin`, version `2` | real | configured, untested |
| `polygon` | 137 | `0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359` | `USD Coin`, version `2` | real | configured, untested |
| `ethereum` | 1 | `0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48` | `USD Coin`, version `2` | real | configured, untested |

The last column says whether a network may be used, and it rests on evidence:

| Use | Meaning | What happens |
|---|---|---|
| test network | No real funds | Used |
| proven | A real payment through the separate signer is recorded in `docs/evidence/<name>.json` | Used |
| configured, untested | Addresses are set and checked against the token contract, and no real payment through the signer has been made | Refused, by the payment server and by the signer, unless `ALLOW_UNTESTED_NETWORKS=1` is set where that process starts |

On an untested network a mistake in the settings would first show up as real
money paid, which is why it is refused unless asked for. Base is proven: on
7 December 2026 one payment of 0.005 USDC went through the payment server
and the separate signer, and its record is
[docs/evidence/base-mainnet.json](docs/evidence/base-mainnet.json). One
payment shows that the settings for Base are right, not that every case
there has been seen. The other five networks with real funds are untested.
A test fails if a network is marked proven without its evidence file, and
another fails if this table and the code disagree.

Where each value was looked up, and how to check it again by hand, is in
`NOTES.md`: under step 3.1 for the two Base networks, and under "More
networks with real funds" for the other five. The payment server takes the
name from `ANCHOR_NETWORK` and pays on `base-sepolia` when none is given, so
real funds have to be asked for by name. An unknown name stops the server at
start.

Three things about the list are worth knowing before sending money anywhere:

- **The token is USDC as Circle issues it on that network**, at the address
  in the table, and no other token called USDC. A bridged or wrapped USDC at
  another address is not paid with and is not seen. Compare the address with
  Circle's own page before funding a wallet.
- **A network is listed only if its USDC takes a signed authorisation**
  (EIP-3009), because that is how this adapter pays. BNB Smart Chain is not
  listed: the USDC there does not have it. USDC sent to the wallet on a
  network that is not in the table stays where it was sent; nothing here can
  spend it or move it.
- **The same wallet address exists on every one of these networks**, with a
  separate balance on each. Funds sent on one network pay only on that one.

Each setting also names a public RPC endpoint. They are run by other people
and rate-limited. Ethereum's documentation names no endpoint of its own, so
the one listed for `ethereum` is a third party's; any endpoint of the same
network can be set with `RPC_URL`, and whichever is used has its chain ID
checked. Paying on `ethereum` also costs the seller's side far more in fees
than on the others, so few sellers settle there for small amounts.

Three checks follow from the setting:

- **A ledger belongs to one network.** A ledger opened with a network has
  that network written into it, and from then on opens only on that network,
  and never without naming one. A ledger made on the test network cannot be
  continued, recovered or budgeted on mainnet, or the other way round, and a
  ledger made on one network with real funds does not open on another. The
  engine also refuses an adapter whose network is not its ledger's.
- **A ledger from before this existed**, which holds payments and names no
  network, is taken to be a test ledger, because until now every payment was
  one. It opens on a network without real funds and is bound to it then. It
  never opens on a network with real funds.
- **The RPC endpoint must be the network.** The chain reader asks the
  endpoint for its chain ID before its first read and reads nothing from one
  that answers for another chain. Otherwise an endpoint for the wrong network
  would show every nonce unused, and a settled payment would be called failed
  once its expiry had passed.

The adapter also signs over the token's own signing domain from the list, and
declines, before signing, a seller that states a different one.

### Finalised reads where funds are real

Recovery decides a payment's outcome by reading the chain: is the nonce
used, and has the expiry passed. On `base-sepolia` it reads the latest
block. On every network with real funds it reads the **finalised** block and
nothing newer, because a recent block can still be reorganised:

- A transfer that only a newer block has seen is not `completed` yet. The
  payment stays `unknown` until the transfer's block is final.
- An expiry counts only once a finalised block is stamped past it. Until
  then an unused nonce means "not yet known", not `failed`.
- The transaction hash is taken only from a block at or below the finalised
  one, whether it is found by a log search or by reading a receipt.

Which block is read is part of the network's setting, not an option. The
reader takes the finalised block by its tag and then reads everything at
that block's number, so the nonce and the time always come from one block,
and it never reads further back than a block it has already seen. An
endpoint that cannot give a finalised block decides nothing: the read fails
and the payment stays `unknown`. On a network with real funds the payment
server makes this check before it serves and does not start if it fails.

The price is time, and how much depends on the network. Measured through
each public endpoint (see `NOTES.md`), the finalised block trailed the clock
by:

| Network | Finalised block behind |
|---|---|
| `base-mainnet`, `arbitrum-one`, `optimism`, `ethereum` | 16 to 21 minutes |
| `avalanche`, `polygon` | about 5 seconds |

A payment the seller answered normally is `submitted` at once and its
content is delivered; the move to `completed`, which is the chain's
confirmation, comes that much later. A payment whose answer was lost stays
`unknown` for as long, and counts against the budget and the hard caps
meanwhile.

The transaction hash is found in one of two ways. If the seller reported a
hash, the receipt of that transaction is read, and the hash is recorded only
if the receipt holds the token's own event for this payment's nonce. That is
one receipt and no log search. Otherwise the token's logs are searched, in
spans the endpoint allows (100 blocks on the public Avalanche and Polygon
endpoints, 200 elsewhere). The public Base mainnet endpoint refuses log
searches altogether, so there the second way needs `RPC_URL` to name an
endpoint that serves logs. A payment is confirmed from the nonce either way.

### Hard caps where funds are real

On a network with real funds the engine applies two limits that are not
settings. They are constants in `packages/core/src/caps.ts`:

| | USDC |
|---|---|
| One payment | at most 0.10 |
| All payments, on every network with real funds together | at most 2.00 |

They are checked before the signed rule, so a rule can allow less and never
more. No environment variable, option, rule or tool input raises them or
turns them off; changing one means editing that file. The total counts every
payment in the ledger that may have moved money, whichever rule or agent made
it, and a payment whose outcome is unknown counts until the chain says it
failed. An asset with no cap listed cannot be paid on such a network at all.
On a test network none of this applies and the rule alone decides.

**The total is one total.** Each network with real funds has a ledger of
its own, because a ledger belongs to one network. The 2.00 is still counted
across all of them: before every payment the payment server reads the
ledgers of the other networks with real funds, from disk, and adds what they
hold. So `ANCHOR_NETWORK` chooses where a payment is made and never how much
may be spent, and the most that can be paid across all six networks is 2.00,
not 2.00 on each. The other ledgers are only read; each still has one
writer. If one of them cannot be read, or holds another network's payments,
nothing is paid until that is put right: a total that cannot be counted is
not taken to be zero. Only a file that is not there counts as empty. A file
that cannot be opened, or one with a line in it that cannot be read, stops
every payment; the one exception is a last line with no line ending, which
is a line still being written and is read as not yet there. A server's own
ledger is held to the same: it does not start on a ledger with a line it
cannot read. If its last run died part-way through a line, that unfinished
line is moved to a file beside the ledger, `<ledger>.torn`, when it starts
again, before anything is written after it. No payment that was sent can be
in such a line: the provider is called only after the line that records the
intent is whole on disk.

Two servers on two networks cannot pass the total by paying in the same
instant. Counting the other ledgers, checking the caps and the rule, and
recording the payment as authorised are one step, and a server takes that
step alone, holding the file `real-funds.lock` beside the ledgers for the
milliseconds it takes. A server that cannot get the lock within two seconds
pays nothing and says so. No server ever takes the lock from another: one
that is killed inside the step leaves the file behind, and then nothing is
paid on any of these networks until someone removes it by hand.

The lock holds one line: the id of the process that took it, when that
process started, and when it took the lock. A payment refused because of it
is told the whole path of the file, those three things, and whether a
process with that id is running now. Not running means the lock was left
behind. Running is not proof that it was not: an id is given out again once
a process has ended, and the message says so. Either way what to do is the
same and is a person's to do: make sure no payment server is running on a
network with real funds, remove the file, and start the server again. On
start it asks the chain about every payment left open. The server never
removes the lock by itself, whatever it finds in it.

The total is counted from the ledger files, so it is only as lasting as the
files. That is why the payment server has exactly one ledger for each such
network and takes no setting for it (see "Real funds have their own
files"). The lock is a file in
the same folder too: it holds between servers that keep their ledgers in
that folder, on one machine.

A ledger that has gone missing is not an empty ledger. Each ledger with real
funds is registered when it is first made, or first seen: one small file in
`real-funds.registry/` beside the ledgers, saying the ledger exists and how
long it was when last recorded. A registered ledger that is not there, or is
shorter than recorded, means no payment on any of these networks, and a
server that finds one at start does not start and makes no empty ledger in
its place. The refusal names the ledger, its record, both lengths, and what
to do, which is to put the file back. The server never repairs this by
itself: it makes no ledger where one is missing, removes no record and never
lowers the length in one.

This is a guard against a mistake, such as a ledger deleted by a clean-up.
It is not more than that. Whoever deletes a ledger and its record together
is not stopped; what holds then is the signer's own count, which a payment
server cannot reach. The record knows a ledger's length and not its
content, so a ledger swapped for another at least as long is not noticed.
And the record is brought up to date when the server starts, in each
payment's step and when the server ends, not after every line: a cut that
leaves the file at least as long as it was at the last of those is not
noticed either.

### Real funds have their own files

The test network's files must not be able to start a server where funds are
real, and a key that holds real funds must never sit in a test process. So
the networks with real funds have their own:

| | Test network | Networks with real funds |
|---|---|---|
| Wallet | A test keystore, in the signer. It never signs where funds are real | A keystore made with `signer init --real-funds`. It signs where funds are real and nowhere else |
| Ledger | `LEDGER_PATH`, default `mcp.ledger.jsonl` | always `<network name>.ledger.jsonl` at the root of this repository, for example `arbitrum-one.ledger.jsonl` |
| Lock | none | `real-funds.lock` in the same place, there only while a server counts the total |
| Registry | none | `real-funds.registry/` in the same place: one record for each ledger, so that a missing ledger is not taken for an empty one |

- A server with `EVM_PRIVATE_KEY` or `EVM_PRIVATE_KEY_MAINNET` in its
  environment does not start, on any network. It holds no key; the signer
  does.
- Where funds are real `LEDGER_PATH` is refused. The ledger's name and place
  are fixed in code, so no setting can point the server at an empty ledger
  and start the 2.00 total again. On the test network a ledger may not take
  one of those names.
- One keystore for real funds serves all six networks, because an address
  is the same on each. `ANCHOR_NETWORK` in the server's env file says which
  one it pays on.
- `.env.mainnet` and each of those ledgers are git-ignored, by name as well
  as by pattern, and a test checks it.
- Base is proven (see [Networks](#networks)) and used with no setting. The
  other five networks with real funds are "configured, untested": the
  server does not start on one, and the signer
  signs nothing on one, unless `ALLOW_UNTESTED_NETWORKS=1` is set where each
  is started: in the server's env file, and in the terminal the person starts
  the signer from. The first recorded payment through the signer on a
  network needs it too; its evidence file is what makes the network proven.

**A wallet from before the signer.** The first real payment (6 December
2026) was made by a server that read its wallet key from `.env.mainnet`,
which `npm run wallet:mainnet` writes. A server no longer starts from a
file with a key in it. To pay with such a wallet again, a person seals its
key into a keystore for real funds (`npm run signer -- init --import
--real-funds`, with the key typed at the prompt) and puts the old file out
of use; nothing in this repository does either for them. That is how the
Base payment of 7 December was made. `npm run wallet:mainnet` still makes a wallet
and prints only its address; it will not replace one that is already there,
write into a test env file, or write into a file git is not ignoring.

## Real funds

Six networks with real funds are configured: Base, Arbitrum One, Optimism,
Avalanche, Polygon and Ethereum. Where funds are real:

- only the payment server pays, with a keystore made for real funds
  (`signer init --real-funds`), which never signs on a test network;
- the server never pays more than **0.10 USDC a payment** or **2.00 USDC in
  total**, across every network together: constants, not settings (see
  "Hard caps where funds are real");
- a network is used only once a real payment through the signer is recorded
  on it, or with `ALLOW_UNTESTED_NETWORKS=1`. Base is the one recorded so far.

[docs/mainnet.md](docs/mainnet.md) takes you from a new wallet to one
payment, step by step; a test runs every step that needs no real money. Read
[Risks](#risks) first.

## Use with any agent

Every agent tool that starts a local MCP server is given the same entry: a
command that starts the server with the project's settings file, and no
setting, key or passphrase. One command writes it into a tool's own
configuration, never replacing an `anchor` entry that differs unless you
type `replace`:

```bash
npx @withanchor/cli mcp install <tool> --print   # shows the change, makes none
npx @withanchor/cli mcp install <tool>           # makes it
```

The entry runs `npx -y @withanchor/cli@0.1.0 mcp --env <settings file>`,
which works in the folder of the settings file whatever folder the tool
starts it in. Each tool has a page in `docs/agents/`: the entry, where the
file is on Windows, macOS and Linux, how to see the tools, and a test
payment to ask for.

| Tool | Page | `mcp install` | Status |
|---|---|---|---|
| OpenAI Codex CLI | [codex.md](docs/agents/codex.md) | `codex` | documented |
| ChatGPT desktop app | [chatgpt-desktop.md](docs/agents/chatgpt-desktop.md) | `codex` | documented |
| Claude Code | [claude-code.md](docs/agents/claude-code.md) | `claude-code` | verified |
| Claude Desktop | [claude-desktop.md](docs/agents/claude-desktop.md) | `claude-desktop` | documented |
| Cursor | [cursor.md](docs/agents/cursor.md) | `cursor` | documented |
| VS Code with GitHub Copilot agent mode | [vscode.md](docs/agents/vscode.md) | `vscode` | documented |
| Windsurf | [windsurf.md](docs/agents/windsurf.md) | `windsurf` | documented |
| Cline | [cline.md](docs/agents/cline.md) | `cline` | documented |
| Gemini CLI | [gemini-cli.md](docs/agents/gemini-cli.md) | `gemini-cli` | documented |
| Antigravity | [antigravity.md](docs/agents/antigravity.md) | `antigravity` | documented |
| OpenCode | [opencode.md](docs/agents/opencode.md) | `opencode` | documented |
| OpenAI Agents SDK | [openai-agents.md](docs/agents/openai-agents.md) | in code | documented |
| Vercel AI SDK | [vercel-ai-sdk.md](docs/agents/vercel-ai-sdk.md) | in code | documented |
| LangChain and LangGraph | [langchain.md](docs/agents/langchain.md) | in code | documented |

"Verified" means a real session in that tool listed the tools and made a
test-network payment, recorded in `docs/evidence/agents.json`; a test fails
if a tool is called verified without it. "Documented" means written from the
tool's documentation and not yet run. Claude Code is the one tool verified so
far.

Code that does not use MCP pays through the fetch wrapper instead, on the
test network: see "From plain code". The tools themselves are under "The
payment server".

## Risks

Anchor, the open-source payments engine, moves money. Read this before you put
money behind it. Each point is stated plainly because it is true today; the
README's "Limits" section has the details.

- **Early software.** This is version 0.1.0. Nobody outside the project has
  audited or reviewed it.
- **You hold your own keys and funds.** The authors never hold your funds
  and cannot reverse, refund or recover a payment, or a key you lose.
- **Payments on a blockchain are final.** Once a transfer is on the chain,
  nothing in Anchor or anywhere else takes it back.
- **The hard caps are the most a bug can cost you.** Where funds are real,
  Anchor pays at most 0.10 USDC a payment and 2.00 USDC in total, across
  every network together. They are constants in the code, not settings, and
  the signer enforces them as well as the engine. They exist because this is
  early software: whatever goes wrong, a wallet behind Anchor should not lose
  more than the total cap. Fund the wallet with no more than that.
- **What the signer protects against, and what it does not.** It stops an
  agent from paying outside the rule you signed: another recipient, a larger
  amount, a larger total, after the rule expires. An agent cannot write or
  widen a rule. It does not protect against someone who knows the
  passphrase, who can read the signer's memory, or who can change the code
  the signer starts from. If the agent runs as the same operating-system user
  as the signer, assume it could do the last two.
- **The ledger file is the record.** If it is lost:
  - *Still recoverable:* every transfer is on the chain; the signer's journal
    lists every signature it gave, with its amount, recipient and nonce; the
    hard cap total still holds, because the signer counts it; on a network
    with real funds the server notices the ledger is missing and stops paying
    until a person puts it right.
  - *Not recoverable:* which purchase each payment was for, the content a
    seller sent back and its hash, and the outcome of a payment that was
    still open. Anchor cannot recover those payments without the ledger; it
    would take a person reading the chain. On a test network a lost ledger
    also starts the rule's total again.
- **Networks.** Only a network with a recorded real payment through the
  signer is "proven". Base is, by one payment of 0.005 USDC: that shows its
  settings are right, not that every case there has been seen. Base Sepolia
  (test funds) and Base are the networks used by default; the other five
  with real funds are "configured, untested" and refused unless you set
  `ALLOW_UNTESTED_NETWORKS=1`. On an untested network a wrong setting
  would first show up as money paid.
- **Hash lookup on public endpoints.** Whether a payment completed is decided
  from the chain's own record of the authorisation, never from a transaction
  hash. Some public endpoints refuse the log search that finds a hash, so the
  recorded hash may stay "not yet verified" while the payment is correctly
  `completed`.
- **A seller can take the payment and deliver nothing.** Anchor records "paid,
  not delivered" and does not pay again. It cannot get the money back.
- **The benchmark's limits.** It shows behaviour under faults placed where
  they do the most damage, against a facilitator and a chain written for
  this project; the live run was 30 payments for each payer, once, on one
  day, one at a time. It does not show how often faults happen, how
  concurrent payments behave, or anything about real funds. See
  `bench/results.md` and `bench/live-results.md`.
- **The law where you are.** Laws on stablecoins and payments differ by
  country. Whether you may use this where you are is yours to find out.

## Limits

This is a prototype. What follows is everything we know it does not do, or
has not been shown to do, starting with the promise at the top of this page.

### Where the promise stops

- **A purchase is what the caller says it is.** One payment is never sent
  twice, across timeouts, crashes and restarts, and one purchase (an intent)
  has at most one payment whose money may still move. Which calls are the
  same purchase is the caller's to say, with an intent id. Without one, the
  purchase is the URL, the recipient and the price: a seller that changes
  its price while a payment is open makes a new purchase, which the open
  payment does not hold back, and a purchase that completed is bought again
  when asked for again. A retry needs the last attempt proven failed, which
  on x402 means waiting for its authorisation to expire: minutes, not
  seconds. Calls at the same moment are held together within one process;
  a ledger has one writer.
- **It rests on the ledger file.** The record of what was sent is one file
  on one disk. A payer whose ledger is lost or put back to an older copy
  knows no more than a payer that never had one. The signer's own count
  still bounds the total either way. Where funds are real a missing or
  shortened ledger also stops payments (see "Hard caps where funds are
  real"); on a test network nothing notices.
- **It believes the chain it is shown.** Outcomes are read from one RPC
  endpoint. Its chain ID is checked, and where funds are real only finalised
  blocks are read, but an endpoint that answers falsely for the right chain
  is not detected. Nothing compares two endpoints.
- **Finding out takes time.** A payment with no answer stays `unknown` until
  its authorisation is used or has expired: about a minute and a half on the
  test network. Where funds are real the finalised block is read, and on
  four of the six networks that trails by 16 to 21 minutes. Until then the
  payment counts as spent.
- **It is about the money, not the goods.** Anchor finds out whether it
  paid. It does not get you what you paid for. In the benchmark the answer
  was lost after the money moved for 115 of 200 payments: Anchor paid once,
  says "paid, not delivered" in its ledger, and stops there. Nothing goes
  back to the seller for the goods, because doing that safely needs the
  seller to recognise a payment it has already been paid for, and that is
  not designed yet.
- **It holds for one adapter.** GET requests only, and only the x402 `exact`
  scheme with EIP-3009. No Permit2, no Solana. For any other provider the
  promise is as good as that provider's way of saying what happened, which
  an adapter has to declare (`capabilities`) and nobody has written yet.
- **`submitted` payments** are resolved only when `recover()` runs. The
  payment server runs it on start and on a timer; the example scripts run it
  in a loop until every payment is final.

### What has been run, and how little

- **A few dozen live payments so far.** The experiments under "First live
  run" have been run once or twice by hand, and the chaos harness has
  interrupted 35 payments at random with no duplicate and none lost (see
  `NOTES.md`). All of it was one payment at a time, through one facilitator
  and one public RPC, on one day. Nothing here shows how concurrent payments
  or a loaded facilitator behave.
- **The benchmark's 200 payments are against fakes.** The facilitator and
  the chain are written for this project, and every fault is placed where
  it does its damage. The live run of it was 30 payments for each payer,
  made once.
- **An HTTP 200 from the facilitator is not a settlement.** In one live run
  it answered the seller's settle call with 200 and no transfer followed. The
  engine waited for the authorisation to expire and marked the payment
  `failed`, which the chain confirmed. Why the facilitator did that is not
  known.
- **Finalised reads have decided one real payment.** One payment of 0.005
  USDC on Base mainnet, on the success path. Everything else about them is
  tested against a local fake endpoint.
- **Five of the six networks with real funds were added in one sitting.**
  Their constants were looked up and checked against each chain, their
  endpoints were read and sellers on each were asked for a price, but
  nothing has been signed or paid on any of them. The public endpoints
  belong to other people and can change their limits or go away.
- **One live payment has gone through the signer.** On the test network,
  with the passphrases typed by a person at a terminal: one payment
  completed, and one to a recipient outside the rule was refused by the
  engine and then, asked directly, by the signer. Everything else about the
  signer is tested offline, with the person stood in for. Nothing was
  interrupted in that run, `withanchor approve` has not been run by a person,
  and the quickstart exactly as written is still run only by a test.
- **Nothing can be paid where funds are real** until a person seals that
  wallet's key into a keystore by hand. See "Real funds have their own
  files".

### The signer, the rule and the machine

- **The signer and the agent share an account.** The payment server holds no
  wallet key; the signer does, sealed, and checks every request itself. That
  holds from the moment a person starts the signer until it stops, provided
  the code it started from was the code they meant and the passphrase was
  not observed. An agent with a shell under the same operating-system user
  can change the code the next start runs, arrange to watch a passphrase
  being typed, or read the signer's memory where the system allows it.
  Running the signer as another user or on another machine closes that, and
  nothing here does it for you.
- **A signature asked of the signer directly leaves no ledger entry.** It is
  within the rule and the signer counts it, but there is no record of what
  was bought, no recovery and no delivery. The signer's journal is then the
  only record.
- **The signer's count can be set back at its next start.** A journal put
  back to an earlier copy still opens, and a missing one can be started from
  zero by a person who types that they mean it. The start shows the count so
  that a person can notice. A running signer is not affected.
- **The example scripts hold a wallet key.** `npm run pay`, `npm run chaos`
  and the benchmark read the test wallet's key from `.env` and sign with it
  themselves. No rule a signer enforces protects that key.
- **No policy revocation.** A policy stops by expiring or by a newer version
  being used. A leaked policy stays valid until its expiry. To the signer,
  every signed rule that has not expired is a grant, not only the one the
  server was started with.
- **An approval is as good as the passphrase and the screen.** Asking a
  person above a set amount is built (see "Approval above a set amount"),
  and it rests on two things. The rule passphrase: whoever has it can
  approve anything the rule's other limits allow, and can sign a new rule
  without the line. And what `withanchor approve` shows, which it reads from
  the ledger: a ledger that was edited shows what the editor wrote, and
  that is what gets signed. Read the URL, the amount and the recipient
  before typing.
- **The signer takes an approval's word for what is bought.** It is asked
  for a transfer and sees no URL, so it holds an approval to its rule,
  network, recipient, amount, time and single use, and the engine alone
  holds it to the URL. Anything on this machine that reads an unused
  approval can ask the signer directly for the transfer it approves, once:
  the money goes to the approved recipient in the approved amount, and no
  ledger records what for.
- **An approval can be spent on a payment that then fails.** It is used
  from the moment the engine authorises a payment with it. If the signer is
  down, the approval runs out between the two checks, or the seller
  declines, the approval is gone and a person is asked again. That is the
  safe direction, and it costs a second trip to the terminal.
- **Approvals are never tidied away.** Used and expired files stay in
  `.anchor/approvals/` until someone deletes them. More than two hundred
  newer files in the folder hide an older approval from the server.
- **Only what the server refused can be approved.** `withanchor approve` takes
  the id of a refused payment. There is no approving in advance, no
  approving from another machine and no notification: a person learns that
  one is wanted from whatever the caller shows them.
- **No protection from the host.** Anyone who can edit this code or the ledger
  file in the developer's environment can bypass the rules. The design guards
  against the agent, not against the machine it runs on.

### The payment server

- **An agent whose `pay` call dies learns nothing.** If the server is killed
  while a payment is open, the agent sees a closed connection: no state, no
  reference, no warning. The restarted server resolves the payment from the
  chain, but there is no tool for asking what became of it, so the agent
  cannot tell a payment that went through from one that did not.
- **The payment server is a prototype.** Standard input and output only,
  networks from a fixed list (Base Sepolia by default; one payment has been
  made where funds are real), one asset (USDC), and no authentication of
  whoever is on the other end of the pipe. It fetches whatever URL it is
  given, and what it hands back is the seller's text, untrusted.
- **One process per ledger file.** There is no file locking on a ledger, so
  two processes must not share one.
- **Where funds are real, a file left behind stops everything.** A lock left
  by a server killed at the wrong moment, or a ledger that has gone missing,
  means no payment on any of those networks until a person puts it right.
  That is the intent, and it is also a way to be stuck.
- **Older ledger entries name no paying wallet.** A payment recorded before
  the payer was stored is checked against the wallet the adapter holds now.
  In the payment server that is the wallet the signer signs as, once the
  signer has answered, so recover those with a signer that holds the wallet
  that made them. Tested offline only, and not through the signer.
- **Without a hash from the seller, the transaction hash may never be
  recorded on Base mainnet through the public endpoint.**
  `https://mainnet.base.org` refused every `eth_getLogs` call we made,
  whatever its size, while answering the other reads. When the seller
  reported a hash, it is confirmed from its receipt and no logs are needed.
  When it reported none, as after a timeout, only a log search can find the
  transaction, and that needs `RPC_URL` to name an endpoint that serves
  logs. A payment is confirmed `completed` from the nonce's state either way.

### What was paid for

- **A large response is a file, read back in pieces.** An agent that can
  read files on the machine the server runs on has all of it. One that
  cannot calls `read` with the payment's reference, one piece at a time,
  each no larger than the inline limit. Nothing reads a response kept by
  another server or another ledger.
- **A response that could not be saved and is too large to return is gone,**
  apart from its preview, its size and its hash. The answer says so. A
  failed write can leave part of a file behind.
- **"What arrived" is what was read before the connection failed.** Bytes
  the seller sent that were still on their way when the connection was reset
  are not in the file, and nothing asks the seller for them again.
- **A saved response is the seller's bytes.** It is as untrusted on disk as
  it was on the wire: open it as data, and never run it. Nothing removes old
  files from the folder, and it is not counted against any limit but the
  ceiling on each response.

### Not built

- **No HTTP API, hosted service or dashboard.**
- **One real adapter.** x402, and a mock provider for the tests and the demo.
- **Nothing is published.** See "Names and publishing".

## Security, licence and contributing

- **A security problem**: privately, to security@withanchor.dev, as
  [SECURITY.md](SECURITY.md) says. Never in a public issue. An issue about
  anything else asks for the output of `ledger check`, never the ledger, a
  key or a passphrase.
- **Licence**: Apache License 2.0 ([LICENSE](LICENSE), [NOTICE](NOTICE)).
- **Contributing**: [CONTRIBUTING.md](CONTRIBUTING.md). The invariants are
  not relaxed, and every change keeps the tests and the typecheck clean.
- **Changes**: [CHANGELOG.md](CHANGELOG.md), and the release notes in
  `docs/releases/`.

## Run it

Needs Node 22.18 or newer.

```bash
npm install
npm test         # all offline
npm run demo     # the full flow against the mock provider, with a timeout and a restart
npm run typecheck
npm run bench    # the double-payment benchmark above: offline, several minutes
```

`npm run bench:live` is the same benchmark on Base Sepolia. It needs `.env`
with a funded test wallet, and network access, and takes about 25 minutes.

`npm run ledger -- check <file>` reads a ledger file and says whether it is
sound: every line reads, every event is one the ledger would have written,
the last line is finished, and which payments are waiting for recovery. It
changes nothing. It exits 0 only when the file is clean; 1 means something is
wrong with the file, and 3 means the file is sound and payments in it need
recovery.

`withanchor` is the command line: `init`, `policy`, `signer`, `fetch`,
`approve` and `ledger`. It is the one command of `@withanchor/cli`, so
`npx @withanchor/cli <command>` runs it. `npm run withanchor --` is the same
thing, and so are the older
`npm run policy --`, `npm run signer --` and `npm run ledger --`.

`@withanchor/core` has no runtime dependencies. `@withanchor/x402` depends on
`viem` for signing and chain reads, and on `undici` to reach a seller on a new
connection for every request: a pooled connection the seller is closing at
that moment would lose a paid request's answer, and leave its payment
`unknown` for minutes. The official x402 and Express packages are
dev dependencies, used by the tests and the local seller.

## What `withanchor init` makes

Run it at a terminal, in the cloned folder. It makes what a first payment on
a test network needs, and replaces nothing that is already there:

| What | Where | What it is |
|---|---|---|
| A test wallet | `wallet.keystore.json`, in your own state folder outside the project | Made by the command and sealed under a passphrase you type. The key exists in no other form |
| A rule key | `rule-key.sealed.json`, beside it | The key that signs spending rules, sealed under a passphrase of its own. The wallet's keystore is pinned to it: the signer obeys rules signed by this key and no others |
| The signer's count | `signatures.journal.jsonl`, beside it | Empty. Every signature the signer gives is counted here |
| Settings | `.env`, in the project | For the payment server, on Base Sepolia. Whole paths to the rule, the public key and the ledger, and the signer's address. No key |
| Ignore lines | `.gitignore`, in the project | For every file above, the ledger and `.anchor/`. Lines are only ever added |

Before the first prompt it says what is coming: a rule passphrase, which
protects the rule key, and a wallet passphrase, which protects the wallet
key. Make them different, at least 14 characters each; several random words
from a password manager do well. Neither can be recovered by anyone.

It asks for the two passphrases, twice each, and prints the wallet's address and
where to get test USDC for it (`https://faucet.circle.com`, Base Sepolia; the
wallet needs no ETH). It prints no key and no passphrase. Run by a script,
through a pipe or by an agent's tool it makes no wallet: a passphrase is
typed at a terminal and comes from nowhere else.

A second run changes nothing and asks nothing. A keystore that is already
there is kept, so a second project gets the same wallet. An env file that is
already there is never replaced: if yours holds a wallet key for the example
scripts, as `.env` in this repository does, run `npx @withanchor/cli init --env
.env.server` and the settings go there. `--dir` puts the signer's files
somewhere else.

The wallet is for a test network. This command cannot make one for real
funds.

## The invariants

The state machine in `packages/core/src/state.ts` is the product. Everything else serves it.

| # | Invariant | Enforced in | Test |
|---|---|---|---|
| I1 | A payment only moves along a listed transition | `assertTransition` | "only listed transitions are allowed" |
| I2 | `completed`, `failed` and `rejected` are terminal | `TRANSITIONS` | "terminal states have no exits" |
| I3 | A payment enters `submitting` at most once; the engine never re-sends | `Ledger.append`, `Ledger.apply` | "nothing leads back into submitting" |
| I4 | `submitting` is on disk before the provider is called | `Ledger.append` (fsync), `Engine.pay` | "a crash mid-submit is recovered from disk" |
| I5 | `unknown` is resolved only by evidence from the provider | `assertTransition` | "unknown is resolved only by a verified event" |
| I6 | One idempotency key maps to one payment | `Engine.pay`, `Ledger.create` | "the same idempotency key never acts twice" |
| I7 | One intent has at most one payment in `submitting`, `submitted` or `unknown` | `Engine.payIntent`, `Ledger.append`, `Ledger.apply`, `checkLedger` | "the ledger refuses a second open attempt for one intent" |

```
created ──> authorized ──> submitting ──> submitted ──> completed
   │                           │  │           │  │
   └──> rejected               │  └──> failed <──┘
                               └──> unknown ──> submitted | completed | failed
                                               (verified events only)
```

## One purchase, many attempts

A payment is one attempt to pay. An intent is the purchase the attempts are
for: an id the caller gives (`intent_id` on the `pay` tool, `intentId` in
`anchor.fetch`, `--intent` on the command line), or, without one, an id
derived from the recipient, the URL, the method, the body and the amount.
`Engine.payIntent` decides from the intent's last attempt
(`packages/core/src/intent.ts`):

| The last attempt | A call for the intent |
|---|---|
| none | pays: attempt 1 |
| `submitting`, `submitted` or `unknown` | sends nothing, and returns that attempt: "a payment for this is still in progress" |
| `completed` | an intent id of the caller's: sends nothing and returns it. A derived one: pays again, since buying the same thing twice on purpose is allowed |
| `failed` | pays again: the retry, a new payment with its own reference, up to 3 attempts |
| `failed` 3 times in a row | sends nothing |
| `rejected` | pays: a payment the rule refused tried nothing, and is not an attempt |

A payment that failed moved no money: the chain showed its authorisation
expired unused, or the adapter was certain it was never sent. The rule's
total counts every attempt whose money may have moved. Two calls for the
same purchase at the same moment make one payment: the second waits for the
first to record its payment and sends nothing.

Every answer says whether asking again is safe: `ask_again` is `safe` (no
money moved), `check-status` (money may have moved: do not pay again; asking
again for the same purchase sends nothing and says how it stands) or `done`,
with the same in plain words in `ask_again_note`.

## Design choices worth knowing

- **Recovery asks, it never resends.** A timed-out payment becomes `unknown` and
  is resolved by `getStatus`. No payment is ever sent again, and there is no
  failover between providers. A new attempt at the same purchase is a new
  payment, made only once the last one is known to have failed.
- **`not_found` is only trusted if the provider earns it.** An adapter sets
  `capabilities.authoritativeStatus` to say that "no record" means "never
  received". If it cannot promise that, the payment stays `unknown`.
- **Budgets are counted conservatively.** A payment that might have moved money
  counts as spent until a provider confirms it failed.
- **The caller can cap the price, and cannot raise the rule.** `payUpTo`
  takes a resource and a maximum, not an amount. The engine asks the adapter
  for the price first (`quote`, an optional part of the adapter interface),
  records the payment with the quoted amount and recipient, and writes the
  intent only if the price is within the caller's maximum and the signed
  policy allows that recipient and amount. If no price can be had, nothing is
  recorded. A price above the maximum is recorded as `rejected`. When the
  adapter is then asked to pay it reads the seller again, and declines if the
  amount or recipient is no longer the recorded one.
- **Reported and verified are different.** Each ledger event says whether the
  SDK observed it or the provider confirmed it.
- **Delivery is tracked apart from payment.** A payment's state is only about
  the money. Whether what was paid for arrived is a separate fact, reported
  by the SDK when it sees the goods arrive. So the ledger can say "paid, not
  delivered": the money moved and the answer never came back, which is what
  happens when the buyer or the seller dies mid-payment. A delivery is never
  read as proof of payment. A delivery line can carry what arrived as three
  facts: how many bytes, their SHA-256, and whether that was all of it. It
  never carries the content.
- **The engine holds only the developer's public key.** It can check a policy
  but cannot create or widen one. Sign policies somewhere the agent cannot reach.
- **Amounts are integer strings in the asset's smallest unit.** No floats.

## Signed spending rules

A rule (a policy) says who may be paid, how much per payment, how much in
total and until when. The developer signs it. Whatever makes the payments
holds only the public key, so it can check a rule and cannot write one.

```bash
npm run policy -- create --asset USDC --max-per-payment 10000 --max-total 50000 \
                         --destination 0xRecipient --expires-in 1h
npm run policy -- show --policy .anchor/policy.json --public-key .anchor/public-key.pem --decimals 6
```

Amounts are whole numbers of the asset's smallest unit: USDC has six decimal
places, so `10000` is 0.01 USDC.

**Signing a rule takes a person.** `create` asks for the rule passphrase at
a terminal, with nothing shown, and takes it from nowhere else: no option,
variable or file supplies one. Run from a script, through a pipe or by an
agent's tool, it stops before it has asked, signed or written anything.

`create` writes three files:

| File | What it is | Who needs it |
|---|---|---|
| `rule-key.sealed.json` | The developer's Ed25519 signing key, sealed under the passphrase (scrypt, AES-256-GCM). Made the first time, reused after that, never rewritten | Only `policy create`, and only with the passphrase. By default it is kept outside the project, in your own state folder beside the signer's files (`%LOCALAPPDATA%\Anchor\signer` on Windows, `$XDG_STATE_HOME/anchor/signer` or `~/.local/state/anchor/signer` elsewhere). `--signing-key` puts it wherever you like |
| `public-key.pem` | The matching public key. By default under `.anchor/`, which is git-ignored | The payment server |
| `policy.json` | The rule and its signature. By default under `.anchor/` | The payment server, which sends it to the signer with every request |

`create` prints the fingerprint of the key it signed with. The signer prints
the fingerprint of the key it obeys when it starts. A rule is of use only if
the two are the same, so compare them.

A signing key in plain text is refused. An earlier version of this command
wrote one, as `.anchor/signing-key.pem`, and whoever can read that file can
sign a rule. Seal it under a passphrase with
`npm run policy -- seal-key --from .anchor/signing-key.pem`. That leaves the
plain file where it is; delete it yourself once the sealed key has signed a
rule.

`create` does not write over a rule that is there. Over a rule still in
force it needs `--replace`; over one that has expired it asks, and goes on
only if you type `replace`. The rule it replaces is kept beside the new one
as `policy.json.replaced-<time>`, and never deleted. If the new rule is
signed with another key, the old public key is kept the same way, and
`create` says so plainly: a running signer still has the old key pinned in
its keystore and refuses rules signed with the new one, until it is
restarted from a keystore made with the new key.

Each new rule for the same id gets the next version number, and once a
version has been used for a payment every older one is refused. `show` prints
the limits, the recipients and the expiry, and checks the signature when it
is given the public key. It has no option that takes the signing key and
needs nobody at a terminal. No command prints the key or the passphrase, and
the loader a server uses
(`loadPolicyForStart`) refuses a private key handed to it in place of the
public one.

Write recipients the way the seller will state them. For x402 that is the
checksummed form of the address: the rule compares recipients as exact text.

### Approval above a set amount

A rule may name an amount above which it pays nothing on its own:

```bash
npm run policy -- create --asset USDC --max-per-payment 50000 --max-total 500000 \
                         --approve-above 10000 --destination 0xRecipient --expires-in 1h
```

A payment at or below `approveAbove` is paid as before. One above it is
refused and recorded: nothing is signed, and the refusal names the payment
and the command a person runs.

```bash
npx @withanchor/cli approve <payment id>
```

`approve` reads that payment from the ledger, shows what would be paid, to
whom, for which URL and on which network, and asks for the rule passphrase.
With it, it signs an approval for exactly that payment, with the key the
rule is signed with, and writes it to `.anchor/approvals/`. It pays
nothing. Like signing a rule, it takes a person at a terminal: no option,
variable or file supplies the passphrase, and run from a script, through a
pipe or by an agent's tool it stops before it has read or written anything.

The next time the same URL is asked for at the same price, it is paid. That
is a new payment with a new id; the refused one stays refused, because
`rejected` is final. There is no state in which a payment waits: a payment
is refused, or it goes ahead. After approving, ask again with the same intent
id or none: a refused payment is not an attempt, and does not hold the
purchase back.

What an approval is, and is not:

- **For one payment.** It names the rule and its version, the network, the
  URL, the recipient, the amount and the asset. Any of them different, and
  it is of no use. If the seller's price has moved since the refusal, the
  approval pays nothing and a person is asked again.
- **Good once.** The payment it authorises records the approval's id in the
  ledger, on the event that authorises it, and the approval is then used,
  whatever becomes of that payment: declined, failed and unknown included.
  The ledger refuses a log in which one approval authorised two payments,
  and `ledger check` reports one.
- **Good for fifteen minutes**, or for what the rule says with
  `--approval-lasts` (`approvalLastsSeconds`). An approval that claims
  longer than its rule allows is refused whole.
- **Not a way round any other limit.** The recipient list, the per-payment
  limit, the total, the rule's expiry and the hard caps are checked first
  and hold with an approval in hand. A payment refused by one of those is
  never sent to a person: `approve` says an approval would not get it paid.
- **Checked twice.** The engine checks it, and the signer checks it again
  for itself, with the pinned key and its own count of approvals it has
  signed under. A deleted ledger does not make a used approval new.

The folder is not a control. Anyone who can write to the project can put a
file in `.anchor/approvals/`; what they cannot do is sign one. The payment
server reads the folder before each payment, looks at the newest two hundred
files, and never writes to it or removes anything. The `pay` tool answers a
refusal of this kind with `"approval_needed": true` and the command in
`"approve_with"`; `@withanchor/fetch` throws a `PaymentError` with
`approveWith`. What this does not cover is under "The signer, the rule and
the machine".

## The payment server

`@withanchor/mcp` is a prototype server for MCP clients. An agent connected to
it gets three tools and nothing else:

| Tool | Input | What it does |
|---|---|---|
| `quote` | `url` | Reads the price of a paid URL. Pays nothing, signs nothing, records nothing |
| `read` | `reference`, and `offset` and `length` if wanted | Returns one piece of the response kept for a payment of this ledger, by the reference its `pay` answer gave: text as UTF-8, anything else as base64, with the size and sha256 of the whole and where the next piece starts. Pays nothing, signs nothing, asks no seller anything |
| `pay` | `url`, `max_amount`, and `intent_id` if wanted | Reads the price, and pays only if it is at most `max_amount` and the signed rule allows the recipient and the amount. Returns the payment's state, its reference, the content that was paid for, the intent and attempt, and whether asking again is safe |

`max_amount` is in whole tokens, as a decimal string such as `"0.05"`. A JSON
number is refused: an amount never passes through a float. The tools answer
in JSON text. `intent_id` names the purchase, as described in "One purchase,
many attempts": 1 to 100 printable characters, no spaces, no `#`. One
`intent_id` is for one URL; given with another, nothing is paid.

**What was paid for is kept.** The whole paid response is written to disk as
it arrives, before `pay` answers, at `.anchor/responses/<payment
reference>.<ext>`: under the folder the server was started in on the test
network, beside the ledgers where funds are real. The name is the payment's
reference and an extension from a fixed list by content type (`.bin` for
anything not on it). No header the seller sends reaches the name, and a file
is never written over. The folder is git-ignored.

What `pay` says about the content:

| The body | The answer |
|---|---|
| Fits the inline limit (16 KiB by default) | `content` holds all of it, `truncated: false`, with `bytes`, `content_type`, `sha256` and `file` |
| Larger | No `content`. `truncated: true`, `bytes`, `content_type`, `sha256` of the whole body, `file`, and a `preview` of at most 512 bytes with a `preview_note` saying it is not the response |
| Larger than the ceiling (10 MiB by default) | Reading stops there. What arrived is kept. `incomplete: true` and `bytes_received`, no `bytes`; the hash is of what was kept |
| Stopped arriving part-way: the connection dropped, or the seller went quiet until the timeout | What arrived is kept, and described as above: `incomplete: true` and `bytes_received`. It is never returned as `content`, however small. If nothing arrived at all, the payment is reported as not delivered and no file is left |
| Could not be written to disk | `content_saved: false` and `save_error`. A small body is still returned whole; of a large one only the preview is left |

A cut piece of a body is never returned as if it were the response. The
ledger's delivery line records the size, the hash and whether it was all of
it, and none of the content. None of this touches the payment: its state is
what it would have been.

The server holds the signed rule and no key. The wallet key is held by a
separate signer (see "Spending rules and the signer"), and the server asks it for each
signature. The server does not hold the signing key either, has no tool that
shows, creates, changes or widens a rule, and refuses any input beyond what
the table above lists. It refuses to start if the rule is expired, edited, signed by
another key, older than a version already used, if it is told where the
signing key is, or if there is a wallet key in its environment. On start it
asks the chain about every payment an earlier run left open, and only then
serves. It asks again on a timer.

```bash
# You, at a terminal: sign a rule, then start the signer and leave it running.
npm run policy -- create --asset USDC --max-per-payment 10000 --max-total 50000 \
                         --destination 0xRecipient --expires-in 1h
npm run signer

# The server. Its env file is its own, and has no key in it.
node --env-file=.env.server packages/mcp/src/main.ts
```

`.env.server` holds the settings in the table below and nothing else. It is
not `.env`: that file holds the test wallet's key for the example scripts,
and a server started from it does not start.

To try it against something, the local seller (`npm run seller`) has two
paid pages: `http://localhost:4021/report` at 0.01 test USDC and
`http://localhost:4021/premium` at 0.05. With the rule above the agent can
buy the first and is refused the second. Register the server with your MCP
client the way that client documents; it starts the command above itself.

Settings, from the environment (`.env.example` lists them):

| Variable | Meaning |
|---|---|
| `ANCHOR_NETWORK` | The network, by name: `base-sepolia` (the default), or one with real funds from the list under "Networks". Anything else is refused at start |
| `ANCHOR_SIGNER_URL` | Where the signer listens. Default `http://127.0.0.1:4025`. Only `http://127.0.0.1:<port>` is accepted: the signer is on this machine |
| `POLICY_FILE` | The signed rule |
| `POLICY_PUBLIC_KEY_FILE` | The developer's public key |
| `LEDGER_PATH` | The ledger file on the test network. Default `mcp.ledger.jsonl`. Refused where funds are real: there the ledger is not a setting |
| `RPC_URL` | Chain RPC. Default the network's public endpoint. Its chain ID is checked before anything is read from it |
| `RECOVER_EVERY_SECONDS` | How often open payments are checked. Default 15 |
| `MAX_CONTENT_BYTES` | The largest paid response handed back inline. Default 16384. A larger one is kept in a file and described |
| `MAX_RESPONSE_BYTES` | The most of a paid response read and kept at all. Default 10485760. Reading stops there |

`EVM_PRIVATE_KEY` and `EVM_PRIVATE_KEY_MAINNET` are not settings of the
server. With either set it does not start, on any network.

To connect an MCP client, register a server that runs over standard input and
output with the command `node` and the arguments `--env-file=<path to the
settings file>` and `<path to packages/mcp/src/main.ts>`, both as whole
paths. `docs/mcp-clients.md` has the configuration for a client that reads a
JSON file (Cursor's `.cursor/mcp.json`, or `.mcp.json`), for one that is
configured from its command line, and a whole generic client in code
(`examples/mcp-client.ts`). Nothing in the server is written for one client
or one model, and a test starts it from each of those and pays. Standard
output carries the protocol only; the server's log goes to standard error and
never contains a key.

The protocol layer is written out in `packages/mcp/src/stdio.ts` and is not
taken from an SDK, so the server depends only on the engine, the adapter, the
signer's client and `viem`. The tests drive it with the official MCP client
SDK, which is a dev dependency.

## From plain code

`@withanchor/fetch` is the same thing without the protocol, for a script or a
service that has no MCP client in it:

```ts
import { openAnchor, PaymentError } from '@withanchor/fetch';

const anchor = await openAnchor(); // the payment server's settings, from the environment
try {
  const response = await anchor.fetch('https://example.com/report', { maxAmount: '0.05' });
  console.log(await response.text());
  console.log(response.payment); // absent when the URL asked for nothing
} catch (error) {
  if (!(error instanceof PaymentError)) throw error;
  console.error(error.message, error.paid ? '(do not pay again for this)' : '(nothing was paid)');
} finally {
  await anchor.close();
}
```

It reads the settings the payment server reads, loads the same signed rule,
keeps the same kind of ledger and asks the same separate signer for each
signature. It holds no wallet key, and nothing given to `fetch` reaches the
rule.

| The URL | What comes back |
|---|---|
| asks for no payment | The seller's own response, as it came. Nothing is signed or recorded |
| asks for a payment the rule and `maxAmount` allow | It is paid once. The paid response comes back, with `response.payment` saying what was paid, to whom, and where the whole response is kept |
| asks for more than `maxAmount`, or for what the rule does not allow | `PaymentError` with `paid: false`. Nothing was signed |
| was paid, or may have been, and the content is not here | `PaymentError` with `paid: true`. Paying again would pay twice; `withanchor ledger check` and the next start find out what happened |

`maxAmount` is a decimal string, never a number. `intentId` is optional and
names the purchase ("One purchase, many attempts"). A second call with the
same `intentId` and URL makes no request and no payment while its payment is
open or once it completed, in this process or a later one; a completed one
hands back what the first call bought, read from the file it was kept in and
checked against the hash in the ledger. After a failed payment it is the
retry. An `intentId` given with another URL is an error, and nothing is paid.
Without one, the purchase is the URL at its price. `response.payment` and
`PaymentError` carry `intentId`, `attempt`, `askAgain` and `askAgainNote`.

`response.payment.state` is the state when the seller answered: usually
`submitted`, the seller's word. `close()` asks the chain about it once more,
and `anchor.state(reference)` gives the state the ledger has now, also after
`close()`: then usually `completed`, confirmed on the chain.
`withanchor fetch` prints that one.

What it does not do:

- **Only GET.** A method, a body or headers given to `fetch` are refused, not
  dropped.
- **Only test networks.** Where funds are real, `openAnchor` throws. Real
  funds are paid by the payment server and by nothing else.
- **The seller's status and headers are not kept for a paid response.** What
  comes back is read from the kept file: status 200 and the content type it
  was saved as.
- **A ledger has one writer.** A script that runs beside a payment server
  needs a ledger of its own (`LEDGER_PATH`). Two processes on one ledger file
  do not see each other's payments, and the totals each counts would be
  short. The signer's own count still holds across both.

## The x402 adapter

In x402 the buyer never talks to the facilitator. The buyer signs an EIP-3009
transfer authorisation and sends it to the seller in a `PAYMENT-SIGNATURE`
header; the seller's facilitator broadcasts it. So the engine's "provider" is
the paid URL, and the adapter asks the **chain** what happened, not the seller.

| Chain says | Engine state |
|---|---|
| The authorisation's nonce is used | `completed` (verified) |
| Nonce unused, and chain time is past the expiry plus a margin | `failed` (verified): it can never execute |
| Nonce unused, expiry not reached | stays `unknown`; ask again later |

Four choices make that work after a crash:

- **The nonce is derived from the payment reference** (`nonceFor`). Recovery
  recomputes it; nothing has to be saved between signing and sending.
- **Timestamps are derived from the ledger's intent time**, not the clock.
- **The validity is recorded with the intent.** An authorisation is valid for
  `maxValiditySeconds` (default 60). The value in force is written to the
  ledger's `submitting` line, before anything is signed, and recovery judges
  the payment by that recorded value. Changing the setting never changes how
  an open payment is judged. A payment recorded before this was stored is
  given the old 300 seconds.
- **The paying wallet is recorded with the intent too.** Recovery asks the
  chain about that wallet's nonce, which needs no key, so it reaches the
  right answer even if the process was restarted holding a different key.
  The adapter refuses to sign as any wallet other than the recorded one.
- **Failure is declared on chain time**, read before the final nonce check, so
  a settlement landing just before expiry is not missed.

Other behaviour to know:

- `quote(url)` asks a paid URL, unpaid, what it wants. It returns the price
  in smallest units, the recipient, the asset, the network, the protocol
  version and whether the seller declares the payment-identifier extension.
  It uses no key, signs nothing and writes nothing. A URL that cannot be paid
  comes back as `unavailable` with a cause: `not_payable` (it answered
  without asking for payment), `unsupported` (another version, scheme,
  network or asset; what the seller does offer is listed) or `error`
  (unreachable, too slow, or requirements that are missing or malformed).
  Paying reads the seller through the same code, so a quote and a payment
  cannot disagree about what the seller said.
- `find({ network, asset, maxAmount })` asks a Bazaar discovery endpoint
  which paid HTTP services exist and keeps those this adapter could pay: the
  `exact` scheme, on that network, in that asset, listed at or below the
  maximum. `npm run find` prints them for Base Sepolia; add `--quote` to ask
  each seller its price now, and `--network <name>` to look on any other
  listed network. The script holds no key and will not run with a wallet variable
  set; it quotes through an adapter whose signer only counts its calls and
  throws, and prints the count, which is zero. A listing is a lead, not a
  price: it is what a
  directory says a seller said earlier, so the filters are applied here
  whatever the directory does with the query, entries that cannot be read
  are skipped, and seller text is cut to one short printable line. Each
  service comes with the HTTP method its listing declares; the adapter pays
  with GET only, and a seller that wants POST answers a quote as
  `not_payable`. `find`
  makes one GET that says nothing about who is asking. It uses no key and
  writes nothing, and a directory that is down comes back as `unavailable`
  with the reason. Paying never depends on it, and the payment server does
  not offer it as a tool.
- The seller's requested recipient and amount must equal what the policy
  authorised, or nothing is signed.
- Any failure before signing is a certain `failed`. Anything after sending that
  lacks a transaction hash is `unknown`, including a plain rejection by the
  seller. That payment resolves to `failed` only once the authorisation
  expires: with the default 60-second validity and the 30-second margin,
  about a minute and a half later. This is deliberately conservative.
- When the seller says why it refused, that reason is kept as a `reported`
  note on the `unknown` event, cut to one short printable line. It is a record
  of what we were told. It is never used to decide that a payment failed.
- A transaction hash from the seller makes the payment `submitted`, as a
  `reported` event. Only the chain makes it `completed`.
- Once recovery has marked a payment `completed`, the adapter finds the token
  contract's `AuthorizationUsed` event for the payment's nonce and the engine
  stores that transaction hash as a `verified` reference. The lookup reads the
  chain and sends nothing. If it fails, the payment is still `completed` and
  the lookup is tried again after a restart.
- The hash the seller reported is used in that lookup as a place to look and
  nothing more. The engine hands it to the adapter, the adapter reads that
  transaction's receipt, and the hash becomes `verified` only if the receipt
  succeeded, is in a block the reader reads, and holds that event from the
  token contract for this payer and nonce. A reported hash that fails any of
  these is never recorded as verified; the logs are searched instead.
- `settlement_pending` with a transaction hash is treated as `submitted`, never
  as failure.

### What the tests prove, and what they do not

`packages/x402/test/x402.test.ts` runs the adapter against the official `@x402/express`
seller middleware on localhost. That checks the wire format, the headers and
the EIP-712 signature against the official SDK (version 2.33.0).

The facilitator and the chain in those tests are fakes written for this
project. The tests therefore say **nothing** about how x402.org or Base Sepolia
really behave: whether the public facilitator returns `settlement_pending`,
how long it takes, what it does on a duplicate, or whether the token's
`authorizationState` call works as coded in `packages/x402/src/chain.ts`.

## First live run

First done on 2026-12-05 (see `NOTES.md`). It needs network access and a funded test wallet, so it
has to happen on your machine.

1. Create a **new test wallet**. Never use a wallet that holds real funds.
2. Fund it with test USDC on Base Sepolia from a faucet. It needs no ETH: the
   facilitator pays gas.
3. `cp .env.example .env` and fill in `EVM_PRIVATE_KEY` and `PAY_TO`. Keep
   `.env` on your machine; it is git-ignored. These scripts hold the test
   wallet's key themselves and do not use the signer.
4. Terminal one: `npm run seller`
5. Terminal two: `npm run pay`

Then run these and write down what actually happens. All of them have been
run; `NOTES.md` has the ledger lines, timings and transaction links.

| Experiment | How | What to record |
|---|---|---|
| Normal payment | `npm run pay` | Time to `submitted`, time to `completed`, the transaction hash |
| Restart | `npm run pay -- --crash-after-intent` (test only: exits once the intent is on disk, before anything is sent), then `npm run pay -- --recover`. The window is far too short to hit with Ctrl-C | Does it reach `failed` with no transfer? Killing the buyer a moment later, after the request has left, should reach `completed` with one |
| Seller dies mid-settlement | Kill the seller right after starting `npm run pay` | Does the payment settle anyway? How does recovery resolve it? |
| Empty wallet | Pay from a wallet with no test USDC | How long until `failed`? (Expect the expiry wait.) |
| Wrong recipient | Change `PAY_TO` for the buyer only | Should fail before signing |
| Check on a block explorer | Look up the buyer address | Exactly one transfer per completed payment |

### Many payments, killed at random

```bash
npm run chaos -- --n 30  # 30 payments, which is also the default
```

Each payment is 0.01 test USDC. For each one the harness starts a buyer
process, waits for its intent to reach the ledger, and a random time later (up
to 1.5 s) kills either the buyer or the seller outright. When all are done it
stops the seller and recovers from the ledger file alone. Then it reads the
chain: every payment's nonce, and every transfer out of the buyer since the
run began. It reports completed, failed, paid-not-delivered, duplicates and
lost, and exits non-zero if any ledger outcome disagrees with the chain. Each
run writes a new ledger file, `chaos-<time>.ledger.jsonl`. The seller prints
the facilitator's full answer to each verify and settle call, and the harness
repeats any answer that was not a plain success.

The token's signing domain on Base Sepolia is `USDC`, version `2`, which is
what the seller SDK sends. A seller that states another is declined before
anything is signed.

## Layout

| File | What it does |
|---|---|
| `packages/core/src/state.ts` | States, transitions, invariants. No knowledge of any provider |
| `packages/core/src/ledger.ts` | Append-only operational ledger (JSON lines, fsync on every write, replay on start). Holds state transitions and facts that do not move a payment. Bound to one network. An append returns only when its whole line is on disk. A last line a crash left unfinished is moved to `<ledger>.torn` on the next start; any other line that cannot be read stops the ledger from opening |
| `packages/core/src/check.ts` | `checkLedger`: reads a ledger file without being its writer and reports everything wrong with it, by line, and which payments need recovery. It writes nothing |
| `packages/core/src/network.ts` | What the core knows of a network: an identifier, and whether its money is real |
| `packages/core/src/caps.ts` | Hard spending caps on a network with real funds. Constants, not settings |
| `packages/core/src/policy.ts` | Ed25519-signed policies: signature, version, expiry, limits, allowed destinations. Signed approvals of single payments, for a rule that asks for one above a set amount |
| `packages/core/src/policyfile.ts` | Loads the two files a payment server is configured with, the public key and a signed policy, and refuses to go on if the policy is not usable |
| `packages/core/src/amount.ts` | Exact conversion between `0.01` and smallest units. Strings only, no floats |
| `packages/core/src/provider.ts` | The adapter interface, including the two capabilities a real provider must prove |
| `packages/core/src/engine.ts` | `pay()`, `payUpTo()` (quote first, pay only up to a maximum) and `recover()` |
| `packages/core/src/adapters/mock.ts` | A fake provider with switchable faults |
| `packages/x402/src/x402.ts` | x402 v2 adapter: `exact` scheme, EVM, EIP-3009. Also `quote(url)`, which reads a price and signs nothing |
| `packages/x402/src/find.ts` | `find()`: lists payable services from a Bazaar discovery endpoint, filtered by network and maximum price. Signs nothing |
| `packages/x402/src/networks.ts` | The networks the adapter pays on: chain ID, token contract and its signing domain, public endpoint. A fixed list |
| `packages/x402/src/connection.ts` | `fetchOnNewConnection`: how a seller is reached by default, on a connection that carries one request and is then closed. Nothing is retried |
| `packages/x402/src/chain.ts` | Reads nonce state and block time over JSON-RPC, after checking the endpoint is the right chain. At the finalised block where funds are real |
| `packages/cli/src/policy.ts` | `policy create`, `policy seal-key` and `policy show`. With `approve.ts`, the only code that opens the sealed signing key, and only with a passphrase typed at a terminal |
| `packages/cli/src/ledger.ts` | `ledger check <file>`: the command around `checkLedger` |
| `packages/cli/src/init.ts` | `withanchor init`: a test wallet and a rule key through the signer's own command, an env file for the payment server with no key in it, and the ignore lines. Replaces nothing |
| `packages/cli/src/fetch.ts` | `withanchor fetch <url> --max <amount>`: `@withanchor/fetch` at a command line. The content to standard output, what was paid to standard error, and an exit code that says whether money moved |
| `packages/cli/src/approve.ts` | `withanchor approve <payment id>`: a person's yes to one payment the rule holds back. Shows the payment, asks for the rule passphrase at a terminal, writes one signed approval. Pays nothing |
| `packages/mcp/src/approvals.ts` | Where approvals are found: the folder beside the rule, read before each payment. Reading allows nothing; the engine and the signer check what is read |
| `packages/cli/src/cli.ts`, `signer-process.ts`, `main.ts` | The `withanchor` command: `init`, `policy`, `signer`, `fetch`, `approve`, `ledger`. `withanchor signer` starts the signer as a process of its own |
| `packages/signer/src/seal.ts`, `keystore.ts` | A secret sealed under a passphrase (scrypt, AES-256-GCM). The wallet keystore, which holds the wallet key and, under the same seal, the public key rules must be signed by. The sealed rule key |
| `packages/signer/src/journal.ts` | The signer's own count: one authenticated line for each signature given, on disk before the signature is made |
| `packages/signer/src/decide.ts` | Whether an authorisation may be signed: the pinned key, the rule, the hard caps and the totals, through the engine's own three checks. Signs nothing |
| `packages/signer/src/signer.ts`, `http.ts` | Decide, count, then sign, and the listener on 127.0.0.1 that a payment server asks |
| `packages/signer/src/client.ts`, `fingerprint.ts` | What a payment server holds in place of a key: a signer for the x402 adapter that asks the separate signer. All of this package that a payment server loads |
| `packages/signer/src/commands.ts`, `prompt.ts`, `main.ts` | `signer init` and `signer start`. Both need a person at a terminal; neither takes a passphrase from anywhere else. The design is in `docs/signer.md` |
| `packages/mcp/src/service.ts` | The payment server's work: quote, pay under the signed rule, recover on start and on a timer |
| `packages/mcp/src/tools.ts` | The three tools, `quote`, `pay` and `read`, and the checks on their input |
| `packages/mcp/src/stdio.ts` | MCP over standard input and output, written out by hand for three tools |
| `packages/mcp/src/signer.ts` | The server's link to the separate signer: what the adapter signs through, and the check made before every payment |
| `packages/mcp/src/config.ts` | Settings from the environment. No key is among them, and a wallet key in the environment stops the server. Networks with real funds have a fixed ledger each |
| `packages/mcp/src/responses.ts` | Keeps every paid response on disk, whole, under a name the seller has no say in |
| `packages/mcp/src/ledgers.ts` | The ledger of each network with real funds, the reading of the others' so that the hard cap total is one total, and the lock that lets one server count it at a time |
| `packages/mcp/src/registry.ts` | A record of each ledger with real funds and how long it was. A registered ledger that is missing or shorter than recorded means no payment |
| `packages/mcp/src/serve.ts`, `main.ts` | The server from start to end, and the entry point that says where those ledgers are kept |
| `packages/fetch/src/index.ts` | `openAnchor()` and `anchor.fetch(url, { maxAmount })`: the payment server's work for plain code, with no MCP in it. Test networks only |
| `examples/demo.ts` | The end-to-end story against the mock |
| `examples/mcp-client.ts` | A whole generic MCP client for the payment server, in the official client library: list the tools, ask a price, pay. `docs/mcp-clients.md` shows it and how to configure other clients |
| `examples/live/seller.ts`, `examples/live/pay.ts` | The live run on Base Sepolia (see `NOTES.md`). The seller is also the one the quickstart starts |
| `examples/live/chaos.ts` | Many live payments, each with the buyer or the seller killed at a random moment, then checked against the chain |
| `bench/run.ts`, `bench/benchmark.ts`, `bench/schedule.ts` | `npm run bench`: both payers through one seeded fault schedule, and the two results files |
| `bench/anchor.ts`, `bench/naive.ts` | The two payers, each a process that makes one payment. The naive one is a baseline for comparison only and no package exports it |
| `bench/world.ts`, `bench/supervisor.ts` | The local seller with its fake facilitator and fake chain, the faults, and the supervisor that kills a payer and starts it again |
| `bench/live.ts`, `bench/live-count.ts` | `npm run bench:live`: the same two payers on Base Sepolia against the real test facilitator, and the counting of their transfers from the chain's logs. Test network only |
| `examples/live/new-mainnet-wallet.ts` | Makes a new wallet for the networks with real funds in `.env.mainnet` and prints only its address |

## Names and publishing

Anchor is the product name. The npm scope `@withanchor` and the GitHub
organisation `withanchor` are registered (`DECISIONS.md`), and the name has
not been cleared by a trademark search. The command is `withanchor`, shipped
in `@withanchor/cli`: run it with `npx @withanchor/cli <command>`, or
installed, as `withanchor <command>`. It is not `anchor`, which is an
unrelated package on npm and another project's command.

Every package is marked `private`, so nothing can be published by accident.
The flag comes off only for a release.

Nothing is published, and the name is not all that stands in the way:

- **The licence is not decided.** Apache 2.0 is proposed, and the `license`
  field in each `package.json` already says so. There is no `LICENSE` file
  until it is settled.
- **The packages cannot run once installed.** They are TypeScript source,
  and Node does not run TypeScript from inside `node_modules`. In this
  repository they are linked from `packages/`, which is why everything here
  works. A release needs a build to JavaScript, and there is none yet.
- **Six packages must be published together.** The command needs
  `@withanchor/cli` and everything it imports: core, x402, signer, mcp and
  fetch.
- **`SECURITY.md` names no contact yet.** It says what to report and what
  never to send.

Each `package.json` lists what its package would ship (`files`): the `src`
folder, and for `@withanchor/x402` the test fakes it exports. A test asks
npm what it would pack from each package and from the root, and fails if
anything else is in it (`packages/cli/test/release.test.ts`).
