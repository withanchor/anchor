# Paying with real funds

This guide takes you from nothing to one payment with real USDC, through the
payment server and the separate signer. Read [risks.md](risks.md) first: the
software is a prototype, nobody outside the project has audited it, and a
mistake here costs real money.

**What you can lose is everything the rules you sign allow, up to all the
wallet holds.** Nothing in Anchor limits an amount: from version 0.2.0 the
rule you sign is the only limit, and its total is counted across every
network with real funds together. The amounts in this guide are small
because it chooses them so. Versions 0.1.0 and the 0.2.0 betas also stop at
0.10 USDC a payment and 2.00 USDC in all, whatever a rule says. See
[What limits real funds](https://withanchor.dev/docs/caps/).

Commands are shown as `npx @withanchor/cli ...`. In a copy of this repository,
`node packages/cli/src/main.ts ...` is the same command.

From version 0.2.0, which is not published yet,
`withanchor setup --real-funds` does steps 1, 3, 4 and 5 for Base in
one run, in folders of its own, and pays nothing: you type every limit, then
the rule's total, then your passphrase twice and once more from where you
saved it. It starts a signer that goes on by itself, at port 4027. The steps
below are the same by hand, and for the other networks.

Steps 2 and 6 move real money and are checked by hand only. A test runs every
other step, as written here, against a local seller (see the end).

## 1. Make a new wallet, for real funds only

Never use a wallet that holds your own money. Make a new one, in a folder of
its own, so that it cannot be mixed up with your test wallet:

```bash
npx @withanchor/cli signer init --real-funds --dir ~/anchor-real-funds
```

You type two new passphrases, each twice: one for the rule key, which signs
spending rules, and one for the wallet. Nothing you type is shown. You
should see:

```text
wallet     0x...
           REAL FUNDS: this keystore signs on networks with real funds, and only there
rule key   ...
keystore   .../anchor-real-funds/wallet.keystore.json
```

The keystore and its passphrase together are the wallet. Copy the keystore
somewhere safe; nobody can recover a lost passphrase. This wallet never
signs on a test network, and your test wallet never signs here.

## 2. Put a little USDC in it (by hand)

Send USDC to the address from step 1, on one network.

- **Choose the network carefully.** The networks are listed in the docs
  under [Networks](https://withanchor.dev/docs/mainnet/#networks). USDC sent on another network than the one the
  server pays on is not lost, but this server will not see it.
- **Compare the token contract.** The same table lists the USDC contract for
  each network. Send that token and no other: a token with the same name on
  another contract is not USDC.
- **Send no more than you can lose.** A rule signed too large, or a bug,
  can cost all that the wallet holds.

Base is proven: a payment through the signer is recorded in
[evidence/base-mainnet.json](evidence/base-mainnet.json), so the server and
the signer use it with no setting. The other five networks are not proven
yet, and both refuse them unless `ALLOW_UNTESTED_NETWORKS=1` is set where
each is started. The steps below set it, so that they work on any of the
six; on Base it changes nothing. On one of the other five, the first
payment you make is the one that would prove it.

## 3. Start the signer

In a terminal of its own, and leave it running:

```bash
ALLOW_UNTESTED_NETWORKS=1 npx @withanchor/cli signer start --here --dir ~/anchor-real-funds
```

On Windows PowerShell, set the variable first: `$env:ALLOW_UNTESTED_NETWORKS = "1"`.
`--here` keeps the signer in this terminal, so it ends when you close it.
Without it the signer goes on, with the key of a wallet that holds real funds
in its memory, until you stop it or restart the computer.
Type the wallet passphrase. You should see:

```text
wallet     0x...  REAL FUNDS
rule key   ...
untested   ALLOW_UNTESTED_NETWORKS=1: signs on arbitrum-one, ... too, where no real payment through a signer has been recorded
limits     your signed rules alone. This version has no limit of its own on a payment or a total
listening  http://127.0.0.1:4025  (this machine only). Stop with Ctrl-C.
```

The `rule key` is the one from step 1.

If this wallet was made with an earlier version of Anchor, the signer first
says that the fixed limits are gone and asks you to type `my rules are the
limit`. Go on only if no rule you signed allows more than you mean. It asks
once.

## 4. Ask the seller its price

```bash
npx @withanchor/cli quote https://seller.example/report --network base-mainnet
```

Use the seller's URL and the network you funded. Nothing is paid, signed or
written. You should see:

```text
price      0.01 USDC (10000 in the smallest unit)
pay to     0x...
network    base-mainnet (eip155:8453)  REAL FUNDS
token      0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913
Nothing was paid.
```

On a network that is not proven yet, a line starting `untested` says so.

Check that `token` is the USDC contract you funded in step 2, and write down
`pay to`: the rule in step 5 names it.

## 5. Sign a rule for that seller

One recipient, a limit per payment, a total, and an expiry. Amounts are in
the smallest unit: USDC has six decimal places, so 10000 is 0.01 USDC.

```bash
npx @withanchor/cli policy create --asset USDC --max-per-payment 10000 --max-total 50000 \
  --destination 0xSellerAddressFromStep4 --expires-in 1d \
  --signing-key ~/anchor-real-funds/rule-key.sealed.json \
  --public-key .anchor/public-key.pem --out .anchor/policy.json
```

Because the wallet is for real funds, you are asked for the total first, in
USDC and not in the smallest unit:

```text
This rule is for REAL FUNDS: up to 0.01 USDC a payment and 0.05 USDC in total, until .... Type the total, in USDC, to sign it:
```

Type `0.05`, or what you chose. Any other answer signs nothing. It is the most
this rule can ever spend, whichever network it is spent on: a rule's total is
counted by its `--id`, over every network with real funds together. To pay on
two networks with a total for each, sign a rule for each with its own `--id`.

Then type the rule passphrase. You should see the rule as it was signed (the
recipient, the two limits, the expiry), then:

```text
signed rule    .anchor/policy.json  (pol_agent, version 1)
public key     .anchor/public-key.pem
signing key    .../anchor-real-funds/rule-key.sealed.json  (already there, sealed, reused)
rule key       ...
```

The `rule key` must be the one from steps 1 and 3: the signer obeys rules
signed by that key and no other.

Then give the payment server a settings file of its own, `.env.base-mainnet` in
the project. It holds paths and no key:

```bash
ANCHOR_NETWORK=base-mainnet
ALLOW_UNTESTED_NETWORKS=1
POLICY_FILE=/whole/path/to/project/.anchor/policy.json
POLICY_PUBLIC_KEY_FILE=/whole/path/to/project/.anchor/public-key.pem
ANCHOR_SIGNER_URL=http://127.0.0.1:4025
```

`ALLOW_UNTESTED_NETWORKS=1` matters only on a network that is not proven; on
Base you can leave it out.

There is no `LEDGER_PATH`: where funds are real the ledger is not a
setting. It is always `<network name>.ledger.jsonl` (here
`base-mainnet.ledger.jsonl`), at the root of this repository when the server
runs from a copy of it, and in a folder of your own when it is installed
(`%LOCALAPPDATA%\Anchor\funds` on Windows, `~/.local/state/anchor/funds`
elsewhere).

## 6. Pay (by hand)

Start the payment server from an MCP client: an agent tool
([agents/](agents/README.md)) with the entry `npx @withanchor/cli mcp install
<tool> --env .env.base-mainnet` writes, or, in a copy of this repository, the
example client:

```bash
node examples/mcp-client.ts /whole/path/to/project/.env.base-mainnet https://seller.example/report 0.01 report-1
```

`report-1` is your name for this purchase: run the line again with the same
name and nothing is paid twice. For a URL that is called with POST, add a
file that holds the body: `... 0.01 report-1 body.json`. `fetch` is not a
way to do this: it pays on a test network only.

The answer of `pay` has a `state`:

- `submitted`: the seller says it was paid. The money has moved, or is
  moving. Do not pay again.
- Then wait. Where funds are real, the server reads the chain at the
  finalised block, which trails the newest block by minutes. When the
  transfer is there the payment becomes `completed`; the server checks on
  its own, at start and every 15 seconds.
- `completed`: the chain shows the transfer at a finalised block.

## 7. Read the ledger and check it

```bash
npx @withanchor/cli ledger check base-mainnet.ledger.jsonl
```

Run it where the ledger is (step 5). You should see each payment and its
state, `needs recovery  none`, and the exit code 0. Exit code 3 means a
payment in it is still open: see step 8.

## 8. If something goes wrong

- **A payment is `unknown`.** Money may have moved. **Send nothing.** Start
  the server again: before it serves, it asks the chain about every payment
  left open, and it asks again every 15 seconds while it runs. Only the
  chain settles an `unknown` payment, as `completed` or `failed`. Paying
  again by hand is how a payment is made twice.
- **The server says a lock file is there.** It reads "the lock file ... is
  there, so another payment server is counting the total, or one stopped
  while it was". Make sure no payment server is running on any network
  with real funds, then remove the file yourself and start the server
  again. Nothing removes it for you.
- **A rule is refused.** The server does not start, or `pay` is refused with
  the reason: for example "policy has expired", a recipient the rule does
  not name, or an amount above its limit. Nothing was signed and no money
  moved. Sign a new rule (step 5) and start the server again.
- **A response was cut off.** `pay` answered with `incomplete: true`. The
  payment is as its state says; only the delivery was cut. What arrived is
  kept under `.anchor/responses/`, named by the payment's reference. Do not
  pay again to see the rest: ask the seller.

## What a test checks

`packages/cli/test/mainnet-guide.test.ts` runs steps 1, 3, 4, 5, 7 and 8 as
written above, against a local seller with a fake facilitator and chain, in
folders made for the run: the keystore for real funds is made and opened,
the price is read, the rule is signed for that recipient, a ledger is
checked, and the messages quoted in step 8 are the server's own. Steps 2
and 6 move real money and are checked by hand.
