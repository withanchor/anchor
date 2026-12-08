---
title: "What withanchor init makes"
description: "The test wallet, the rule key and the settings that init makes, and where each is kept."
---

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
