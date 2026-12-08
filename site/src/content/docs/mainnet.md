---
title: "Real funds"
description: "The networks, the hard caps, and the files kept where funds are real."
---

Six networks with real funds are configured: Base, Arbitrum One, Optimism,
Avalanche, Polygon and Ethereum. Where funds are real:

- only the payment server pays, with a keystore made for real funds
  (`signer init --real-funds`), which never signs on a test network;
- the server never pays more than **0.10 USDC a payment** or **2.00 USDC in
  total**, across every network together: constants, not settings (see
  [Hard caps where funds are real](#hard-caps-where-funds-are-real));
- a network is used only once a real payment through the signer is recorded
  on it, or with `ALLOW_UNTESTED_NETWORKS=1`. Base is the one recorded so far.

[docs/mainnet.md](https://github.com/withanchor/anchor/blob/main/docs/mainnet.md) takes you from a new wallet to one
payment, step by step; a test runs every step that needs no real money. Read
[Risks](/docs/limits/) first.

## Networks

The network is a setting. [`packages/x402/src/networks.ts`](https://github.com/withanchor/anchor/blob/main/packages/x402/src/networks.ts) lists the seven the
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
[docs/evidence/base-mainnet.json](https://github.com/withanchor/anchor/blob/main/docs/evidence/base-mainnet.json). One
payment shows that the settings for Base are right, not that every case
there has been seen. The other five networks with real funds are untested.
A test fails if a network is marked proven without its evidence file, and
another fails if this table and the code disagree.

Where each value was looked up, and how to check it again by hand, is in
[`NOTES.md`](https://github.com/withanchor/anchor/blob/main/NOTES.md): under step 3.1 for the two Base networks, and under "More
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
each public endpoint (see [`NOTES.md`](https://github.com/withanchor/anchor/blob/main/NOTES.md)), the finalised block trailed the clock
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
settings. They are constants in [`packages/core/src/caps.ts`](https://github.com/withanchor/anchor/blob/main/packages/core/src/caps.ts):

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
network and takes no setting for it (see [Real funds have their own
files](#real-funds-have-their-own-files)). The lock is a file in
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
- Base is proven (see [Networks](/docs/mainnet/#networks)) and used with no setting. The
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
