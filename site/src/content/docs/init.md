---
title: "What withanchor init makes"
description: "The test wallet, the rule key and the settings that init makes, and where each is kept."
---

Run it at a terminal, in any folder. It makes what a first payment on a test
network needs, keeps all of it in your own state folder
(`%LOCALAPPDATA%\Anchor` on Windows, `$XDG_STATE_HOME/anchor` or
`~/.local/state/anchor` elsewhere), and replaces nothing that is already
there:

| What | Where | What it is |
|---|---|---|
| A test wallet | `signer/wallet.keystore.json` | Made by the command and sealed under a passphrase you type. The key exists in no other form |
| A rule key | `rule-key.sealed.json`, beside it | The key that signs spending rules, sealed under a passphrase of its own. The wallet's keystore is pinned to it: the signer obeys rules signed by this key and no others |
| The signer's count | `signatures.journal.jsonl`, beside it | Empty. Every signature the signer gives is counted here |
| Settings | `payments/test/settings.env` | For the payment server, on Base Sepolia: the profile `test`. Whole paths to the rule, the public key and the ledger, all in the same folder, and the signer's address. No key |
| Ignore lines | `.gitignore`, in the folder it is run in, when that is a git project | For a ledger, a settings file and `.anchor/`, should one be made there later. Lines are only ever added. Outside a git project nothing is written in the folder |

Before the first prompt it says what is coming: a rule passphrase, which
protects the rule key, and a wallet passphrase, which protects the wallet
key. Make them different, at least 14 characters each; several random words
from a password manager do well. On Windows, paste with a right click.
Neither can be recovered by anyone.

It asks for the two passphrases, twice each, and prints the wallet's address and
where to get test USDC for it (`https://faucet.circle.com`, Base Sepolia; the
wallet needs no ETH). It prints no key and no passphrase. Run by a script,
through a pipe or by an agent's tool it makes no wallet: a passphrase is
typed at a terminal and comes from nowhere else.

A second run changes nothing and asks nothing. A keystore and a settings
file that are already there are kept. `--dir` puts the signer's files
somewhere else.

## Everything in one run

`withanchor setup` does what `init` does and the rest of the way to a first
test payment: the rules, the signer, your agent tool, test money, and one
payment of 0.01 at most. It is for test networks; with `--real-funds` it is
[another command](/docs/mainnet/#a-wallet-on-base-in-one-run), which pays
nothing. You type one new passphrase, twice, into the signer; `--two-passphrases` keeps one for each key.

```bash
withanchor setup
```

It sets up two test networks, Base Sepolia and Tempo Moderato. The wallet's
address, the signer, the settings file and the entry in your agent tool are
one. The rule, the ledger and the money are each network's own. One purchase
is paid from one of the two wallets, never from both.

It shows both rules first, and what they allow together. Enter takes them,
`c` changes the terms, once for both. Every other
question has an option as well: `withanchor setup` with a wrong one lists
them. Run it again whenever it stopped. What is there is kept, and the first
payment is made once. For another rule later, or one seller more, there are
[`withanchor rule` and `withanchor allow`](/docs/change-rule/).

Anchor has no test seller online yet. Give the payment something to buy with
`--pay-url <url>`, or leave it out: the rest is set up, and nothing is paid.
Money on either network is enough. The command asks Tempo's faucet itself;
for Base Sepolia it names the page.

For one network only, or to add the second one later, see
[two test networks](/docs/two-networks/).

## Topping up the wallet

`withanchor wallet` answers one question first: does the wallet need a
refill, yes or no, with what it holds. Below that are the wallet's address
in full, the network, the token and its contract, and where test money
comes from. It holds no key and asks for no passphrase. It sends nothing:
you send the money, and it reads the balance from the chain. The address is
the signer's own answer, so the signer must be running.

A refill is due when the wallet holds less than five payments at the most
your rule allows for one. To set the level yourself, add a line to the
settings file, an amount in whole tokens; `0` means never:

```bash
ANCHOR_REFILL_BELOW=0.25
```

The payment server and `@withanchor/fetch` send a low-balance
[alert](/docs/payment-server/#alerts) at the same level: once when a payment
takes the wallet below it, and again only after a refill.

`withanchor wallet --wait` stays until money arrives, says how much, and
ends. It gives up after 15 minutes, or after the number of minutes you give
it. On Tempo's test network, `withanchor wallet --faucet` asks Tempo's
faucet for test OUSD and waits for it. The faucet for Base Sepolia is a web
page, which the command names. `--json` prints one line for a program.

The address is the same on Base and on Tempo. The money is not: what is sent
on one network cannot pay a seller on another. Where funds are real, send
only the token the command names, on the network it names. With two test
networks set up, the command shows both wallets, and `--network <name>` one of
them. `--wait` ends when either has money.

## Where every command looks for the settings

`policy create`, `rule`, `allow`, `fetch`, `status`, `wallet`, `approve`, `alerts`,
`ledger check`, `mcp` and `mcp install` find the settings in the same order:

1. the file named with `--env <file>`;
2. the profile named with `--profile <name>`;
3. `.env` in the folder the command is run in, if it has `POLICY_FILE`;
4. the profile `test` in your state folder.

So after `init`, every command works from any folder, and a project that has
settings of its own uses those. A `.env` that holds a wallet key, as the one
for this repository's example scripts does, is never the payment server's:
the commands stop and ask you to name the settings. `withanchor status`
says in its first line which settings it used.

## More than one set of settings

`withanchor init --profile <name>` makes another profile, with a rule and a
ledger of its own, for a test network. It is used only when a command names
it with `--profile <name>`: nothing but `test` is ever chosen for you.

`withanchor init --env <file>` writes the settings to a file in the folder
it is run in, with the rule in `.anchor/` and the ledger beside it, as
version 0.1.0 did. A project set up that way goes on working unchanged.

The wallet is for a test network. `init` cannot make one for real funds:
`setup --real-funds` does, on Base.
