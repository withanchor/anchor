---
title: "Quickstart"
description: "One payment on a test network, with test money."
---

One payment on a test network, with test money and no real funds. It takes
a few minutes and two terminals. You need Node 22.18 or later.

The command is `withanchor`, not `anchor`: that name on npm belongs to an
unrelated package. If you would rather not install it, `npx @withanchor/cli`
in place of `withanchor` runs the same command.

## Pay the x402 test seller

The seller is https://x402.org/protected, the x402 project's own test page
on Base Sepolia. It charges 0.01 test USDC. Run everything in one folder: an
empty one of your own is fine.

```bash
npm install -g @withanchor/cli
withanchor init
```

`init` makes a test wallet and a key for signing rules, each sealed under a
passphrase you type, and keeps them in your own state folder, outside this
one. It writes the payment server's settings to `.env` here (paths, no key)
and adds ignore lines to `.gitignore`. It prints the wallet's address: put
test USDC on it at https://faucet.circle.com, network Base Sepolia. The
wallet needs no ETH.

Sign a rule. Amounts are in USDC's smallest unit, six decimal places: this
one allows 0.01 USDC a payment and 0.05 in all, for one day, to the address
the test seller is paid at and no other. It asks for the rule passphrase.

```bash
withanchor policy create --asset USDC --max-per-payment 10000 --max-total 50000 --destination 0x209693Bc6afc0C5328bA36FaF03C514EF312287C --expires-in 1d
```

In a second terminal, start the signer and leave it running. It asks for the
wallet passphrase. It holds the wallet key; nothing else does.

```bash
withanchor signer
```

Back in the first terminal, see the price, then pay:

```bash
withanchor quote https://x402.org/protected
withanchor fetch https://x402.org/protected --max 0.01
```

`quote` prints the price, who would be paid and the network, and pays
nothing. If the address it shows is not the one in your rule, the seller has
changed: sign a rule for the address it shows. `fetch` prints the page it
paid for. Standard error says what was paid, to whom, and where the whole
response is kept, under `.anchor/responses/`. Then check the record:

```bash
withanchor ledger check anchor.ledger.jsonl
```

To have an agent pay instead, add the payment server to your agent tool,
from this folder: `withanchor mcp install claude-code --print` shows what it
would change, and without `--print` it makes the change. Put your tool's id
in place of `claude-code`: [Agents](/docs/agents/) lists them. An agent can
also set itself up from https://withanchor.dev/SKILL.md.

## With a seller of your own

This runs the seller on your machine too, so it takes three terminals, all
in one folder: a fresh clone of the repository, where `npm install` comes
first. Outside a clone, `npm run seller` is not there.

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
server with the same `.env`: [`docs/mcp-clients.md`](https://github.com/withanchor/anchor/blob/main/docs/mcp-clients.md) has the configuration. To
pay from your own code, see [From plain code](/docs/reference/#from-plain-code).

[`packages/cli/test/quickstart.test.ts`](https://github.com/withanchor/anchor/blob/main/packages/cli/test/quickstart.test.ts) reads the command lines of this
section out of this page, and those of the README's quickstart, which are the
ones in [Pay the x402 test seller](#pay-the-x402-test-seller), and runs each
set, in order, in a clean temporary folder, through to one payment. In that
test the passphrases are typed by the test, the seller is a local one with a
fake facilitator and a fake chain behind it, standing in for x402.org with
its address and price, and `npm install` and `npm run seller` are not run. A person has run `init`,
`policy create` and `signer` at a terminal once, and one `withanchor fetch`
then paid through the real test facilitator (see [`NOTES.md`](https://github.com/withanchor/anchor/blob/main/NOTES.md), step 6.5).
That run used a settings file of its own and a seller started directly, so
the lines exactly as written, from `npm install` on, have still not been
run from start to end.

If `.env` is already there and holds a test wallet's key for the older
example scripts (see [First live run](/docs/benchmark/#first-live-run)), give the quickstart a settings file
of its own: `npx @withanchor/cli init --env .env.server`, and add
`--env .env.server` to `withanchor fetch`.

## What `withanchor init` makes

Run it at a terminal, in your project's folder. It makes what a first payment on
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
