# Paying with real funds

This guide takes you from nothing to one payment with real USDC on Base.
Anchor, the open-source payments engine, is a prototype, nobody outside the
project has audited it, and a mistake here costs real money. Read
[risks.md](risks.md) first.

**What you can lose is everything the rules you sign allow, up to all the
wallet holds.** Nothing in Anchor limits an amount: from version 0.2.0 the
rule you sign is the only limit. Several rules add up, and nothing limits
their sum. Versions 0.1.0 and the 0.2.0 betas also stop at 0.10 USDC a payment
and 2.00 USDC in all, whatever a rule says. See
[What limits real funds](https://withanchor.dev/docs/caps/).

**Nobody has paid real money with a wallet this command made.** The payment on
record for Base,
[evidence/base-mainnet.json](evidence/base-mainnet.json), went through the
same signer and payment server, set up [by hand](mainnet-by-hand.md).

## 1. Set it up

At a terminal, once:

```bash
npx @withanchor/cli@beta setup --real-funds
```

It comes with version 0.2.0: until that is out, `@beta` does not have it. It
makes a new wallet for real USDC on Base, a rule, and a signer that goes on
running. **It pays nothing.** It is apart from a test setup, and neither
touches the other.

You type every limit. None has a default, and none is suggested. The answers
here are an example, and small:

```text
The most for one payment, in USDC: 0.02
The most in all, in USDC: 0.10
For how long: a number, then m, h or d for minutes, hours or days: 7d
Ask you before each payment above how much, in USDC, or the word never: never
Addresses with a space between, or the word any: 0xYourSeller
```

- **Ask you before each payment.** With an amount here, a payment above it
  waits until you approve it.
- **Addresses.** Name the sellers you mean to pay. `quote`, in step 3, shows
  a seller's address as `pay to`, and you can run it before this step. With
  `any`, an agent can pay whatever address a paid URL names, up to the total.

It shows you the whole rule. Enter takes it, `c` changes it. Then, in the
signer:

1. Type the rule's total, to sign it. Any other answer signs nothing.
2. Type a new passphrase, twice. **Save it in a password manager before you go
   on.** Nobody can recover it, and without it the money in the wallet is
   lost.
3. Type it once more, from where you saved it. Only then does it show the
   wallet's address.

Last, choose your agent tool and type the network's name, `base-mainnet`, to
let it pay real money. Or press Enter for none. It also offers to read a price
from a paid URL.

The last screen names every file, and every command you may want later. Keep a
copy of `wallet.keystore.json`. If the run stopped part-way, run the command
again: it goes on from there.

## 2. Put a little USDC in it (by hand)

Send USDC, on Base, to the address on the last screen.

- **Only on Base.** What is sent on another network cannot be used here.
- **Only this token.** USDC on Base is the contract
  `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`. A token with the same name on
  another contract is not USDC.
- **No more than you can lose**, and a small amount first. Never use a wallet
  that holds your own money.

`npx @withanchor/cli@beta wallet --profile base-mainnet` shows what it holds.

## 3. Read the price

```bash
npx @withanchor/cli@beta quote https://seller.example/report --network base-mainnet
```

Use the seller's URL. Nothing is paid, signed or written. You should see:

```text
price      0.01 USDC (10000 in the smallest unit)
pay to     0x...
network    base-mainnet (eip155:8453)  REAL FUNDS
token      0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913
Nothing was paid.
```

Check that `token` is the contract above, and that your rule allows `pay to`
and the price.

## 4. Pay (by hand)

With real funds only the payment server pays, for an agent tool. `fetch` and
code of your own pay on test networks only. Restart the tool you chose in
step 1, and ask it for the price, then for the payment. To add a tool later:
`npx @withanchor/cli@beta mcp install <tool> --profile base-mainnet`.

Without an agent, the example client in a copy of this repository does it.
Give it the whole path of `settings.env` from the last screen:

```bash
node examples/mcp-client.ts /whole/path/to/settings.env https://seller.example/report 0.01 report-1
```

`report-1` is your name for this purchase: run the line again with the same
name and nothing is paid twice. For a URL that is called with POST, add a
file that holds the body: `... 0.01 report-1 body.json`.

The answer of `pay` has a `state`:

- `submitted`: the seller says it was paid. The money has moved, or is
  moving. Do not pay again.
- `completed`: the chain shows the transfer at its finalised block. That
  block trails the newest by minutes. The server looks on its own, at start
  and every 15 seconds.

## 5. Read the ledger and check it

```bash
npx @withanchor/cli@beta ledger check --profile base-mainnet
```

You should see each payment and its state, `needs recovery  none`, and the
exit code 0. Exit code 3 means a payment is still open: see below.

## 6. Pause it, or stop it

The signer signs by itself whatever the rule allows, until you stop it or
restart the computer.

```bash
npx @withanchor/cli@beta pause --profile base-mainnet
npx @withanchor/cli@beta signer stop --port 4027
```

`pause` stops every payment at once. The last screen has the line that lifts
it, and the one that starts the signer after a restart.

## 7. If something goes wrong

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
  moved. Sign a new rule with `npx @withanchor/cli@beta setup --real-funds --new-rule`.
- **A response was cut off.** `pay` answered with `incomplete: true`. The
  payment is as its state says; only the delivery was cut. What arrived is
  kept on this machine, and `pay` says where. Do not pay again to see the
  rest: ask the seller.

## By hand, and on other networks

[Real funds, by hand](mainnet-by-hand.md) has each step as a command of its
own: a wallet, a signer, a rule, the settings. It is also how a network other
than Base is used, and how a rule is signed for one. No payment through the
signer is on record on those, so the server and the signer refuse them until
you allow it.

To use the key of a wallet you hold already, run these two, with one folder:

```bash
npx @withanchor/cli@beta signer init --real-funds --import --dir <folder>
npx @withanchor/cli@beta setup --real-funds --dir <folder>
```

## What a test checks

`packages/cli/test/setup-real.test.ts` runs steps 1, 3 and 6 as written above,
with the answers shown, on a computer made for the test and with a seller that
is faked. `packages/cli/test/mainnet-guide.test.ts` checks a ledger as in step
5, and that the messages quoted in step 7 are the server's own. Steps 2 and 4
move real money and are checked by hand.
