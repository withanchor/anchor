# Moving what you earned to a safer wallet

Anchor, the open-source payments engine, never holds a seller's money. The
proxy that `sell start` runs knows only the receiving address in your
configuration (`payTo`), and every buyer's payment goes straight to that
address on the chain. Moving your earnings means moving tokens out of that
address, and how you do it depends on whose wallet it is.

Every command here is run by you, at your own terminal. An agent never
moves earnings, never starts the signer and never signs a rule.

Selling is in beta, and so is `send`: neither is in 0.1.0, which plain
`npx @withanchor/cli` installs. Every command here is the beta's,
`npx @withanchor/cli@beta`. Selling has been run on Base Sepolia, a test
network, and for real USDC in one worked example
(https://withanchor.dev/docs/example-social/).

## 1. Know what is yours to move

```bash
npx @withanchor/cli@beta sell earnings
```

Only `total` is money the chain has confirmed, at its finalised block, and
`net` is that less what you have refunded. Before moving anything:

- A sale under "waiting for the chain" may still count, or not. Leave its
  amount where it is until it is decided.
- Keep what you owe. A sale under "nothing was delivered", and a payment
  under "paid after the sale was refused or cancelled", is owed to its buyer
  under your refund terms. `sell refund <sale>` pays one back, from a wallet
  a signer holds and under a rule you sign for that buyer
  (`docs/seller.md`, "A refund"), so keep enough to pay those back.
- `sell receipt <sale>` shows one sale's buyer, amount and transaction, if
  a buyer asks.

## 2. The simplest safe wallet: be paid there from the start

The proxy never needs a key, so `payTo` can be any address you hold: a
hardware wallet, or a wallet you keep offline. Then nothing ever needs
moving.

A sales ledger belongs to one receiving address for ever, so a seller that
has already sold keeps its address. To be paid somewhere else, make a new
seller with the new address, and keep the old one for its records:

```bash
npx @withanchor/cli@beta sell setup --seller safe
```

`sell earnings --seller default` still reads what the old one sold.

## 3. If the receiving wallet is the signer's

If you made the receiving wallet with `npx @withanchor/cli@beta signer init`, its
key is sealed in the signer's keystore, and Anchor never takes it out. The
way out is `send`, through the signer, under a rule you sign.

1. Sign a rule that lists the safer address. Amounts are in the token's
   smallest unit (USDC has six decimal places, so `5000000` is 5 USDC):

   ```bash
   npx @withanchor/cli@beta policy create --asset USDC --max-per-payment 5000000 --max-total 5000000 --destination 0xYourSaferAddress --expires-in 1h
   ```

2. Start the signer in a terminal of its own:

   ```bash
   npx @withanchor/cli@beta signer
   ```

3. Send, with a name for the transfer:

   ```bash
   npx @withanchor/cli@beta send 0xYourSaferAddress 5 --intent move-earnings-1
   ```

   If it ends with exit 3, the money moved or may have: run the same
   command again, with the same `--intent`. It asks the chain and sends
   nothing a second time.

Where funds are real, `send` pays what your rule allows and no more: its
most for one transfer, and its total, counted together with every payment
made under that rule on networks with real funds. The signer's wallet is one
that an agent can spend from, so it is no place to collect real earnings: be
paid at a wallet you hold elsewhere (section 2). Until 0.2.0 is out, the beta
also stops at 0.10 USDC a transfer and 2.00 USDC in all, whatever the rule
says.

## 4. If the receiving wallet is one you hold elsewhere

A hardware wallet or a browser wallet is yours alone, and Anchor takes no
part in moving what it holds. Use that wallet's own app, and check the
address you send to on the wallet's own screen.

## What Anchor never does

- It never asks for, keeps or prints the receiving wallet's key. `sell init`
  takes an address, and refuses a key typed where the address goes.
- It never moves earnings by itself, sweeps them on a schedule, or hands
  them to a second address you did not sign a rule for.
