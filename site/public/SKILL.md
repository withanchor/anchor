---
name: anchor-setup
description: Set up Anchor so this agent can pay for x402 services inside a spending rule the person signs. Use when the person asks to set up Anchor or gives you this file's address.
---

# Set up Anchor

Anchor is an open-source payments engine. It lets you, the agent, pay for
APIs and services with stablecoins, inside a spending rule the person signs.
It runs on the person's machine, and the keys stay with them.

Follow these steps in order. Tell the person what you are doing at each step.

## Rules you must keep

1. **Never handle a passphrase or a key.** Do not ask for one, type one,
   read one, store one, or suggest one. Do not pipe input into a command,
   fake a terminal, or otherwise work around a command that says it needs a
   person at a terminal.
2. **Never run the person's commands.** These are theirs alone, because
   they ask for passphrases: `withanchor setup`, `withanchor init`,
   `withanchor signer init`, `withanchor signer`,
   `withanchor policy create`, `withanchor rule`, `withanchor allow`,
   `withanchor approve` and `withanchor resume`. Show them to the person and wait. (`withanchor
   pause` stops every payment and asks for nothing: you may run it if the
   person asks you to stop paying, or if something looks wrong.)
3. **Never create, sign or edit a spending rule.** Only the person signs
   rules. If a payment is refused by the rule, do not look for another way
   to pay.
4. **Never open or print** anything in the person's Anchor state folder
   (the settings file `settings.env`, the signed rule, the keystore, the
   sealed files), a settings file in a project (`.env`, or any `.env.*`),
   anything under `.anchor/`, or any ledger (`*.ledger.jsonl`) or the
   `.pair` file beside one. The
   commands below tell you what you need to know about them.
5. **Use a test network** unless the person asks for real funds. Then
   follow "If the person asks for real funds" in Step 3: the wallet, the
   rule and the settings for real funds are the person's to make. With real
   funds, show the person the price and the recipient and wait for their
   go-ahead before every payment. A go-ahead covers one payment.
6. **If a step fails, stop and report it** in the words the command used.

## Step 1: check the machine

Run `node --version`. Anchor needs Node 22.18 or later. If it is older or
missing, tell the person and stop.

## Step 2: install the command

```
npm install -g @withanchor/cli
withanchor --version
```

These steps are written for 0.2.0 or later: an older version has no `setup`.

If a global install is not allowed here, use `npx @withanchor/cli` in
place of `withanchor` in every command below.

## Step 3: hand over to the person

The person runs one command at their own terminal. Do not run it. Show it to
them, tell them what it will ask, and wait until they say it is done.

```
withanchor setup
```

It can be run in any folder: the wallet, the signed rules, the settings and
the record of payments are kept in the person's own state folder, and every
command finds them from wherever it is run. It makes a test wallet, the rules
and the settings (which hold paths and no key), and starts the signer, which
holds the wallet and signs only what the rules allow.

If the command says that `setup` is unknown, the version installed is older
than 0.2.0, which is the first that has it. Tell the person, and stop.

Tell the person this before they run it:

- **It shows two rules, one for each of two test networks**: 0.01 a payment
  and 0.50 in all, for 7 days, **to any seller**. Enter takes them. Any seller
  means that you can pay whatever address a paid URL names, up to the total,
  and that the rule does not check who is paid. To name the sellers instead,
  or to change a limit, they type `c`. The limits and the recipients are the
  person's to choose, so do not choose for them. To find a seller's address,
  run `withanchor quote` on its URL (it pays nothing) and give them the line
  `pay to`.
- **It asks for a new passphrase, twice.** They type it at their terminal, and
  never to you. On Windows a second window asks for it, and that window must
  stay open. Nobody can recover a lost passphrase.
- **It asks which agent tool to add Anchor to.** They can press Enter for
  none: you do that with them in Step 4.
- **It gets test money and makes one payment with it**, of 0.01 at most, to
  Anchor's own test seller. It asks one network's faucet itself. For the other
  it shows the wallet's address and the page, https://faucet.circle.com,
  network Base Sepolia. Free test USDC from there is needed only for sellers
  that are paid on that network.

At the end it says `paid`, and what the test seller answered. If it says
`payment  NOT MADE`, the setup is done all the same: go on to Step 4. If it
stopped before the end, the person runs it again, and it goes on from there.

### If the person asks for real funds

Everything above makes a test wallet, which pays with test money and nothing
else. A seller that charges real USDC is not paid by it. Follow this part
instead of the command above, and only when the person says they want to pay
with real funds.

Tell the person first that a payment with real funds is final, and that
Anchor is early software nobody outside the project has audited. Point
them to https://withanchor.dev/docs/mainnet/ and to the guide it links,
https://github.com/withanchor/anchor/blob/main/docs/mainnet.md, which has
each step below and what it should print. From version 0.2.0 nothing in
Anchor limits the amounts except the rule the person signs, and what they
can lose is all it allows, up to what the wallet holds. Say so. Ask them for
each amount, and do not suggest one.

This part is for Base (`base-mainnet`), the one network with real funds on
which a payment through the signer is recorded. For another network, the
person follows the guide themselves.

1. Read the seller's price. Run `withanchor quote` on the seller's URL, with
   `--network base-mainnet` after it. It pays nothing. Give the person the
   lines `price`, `pay to` and `token`. The token must be USDC on Base,
   `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`.

2. The person sets up a wallet for real funds, at their own terminal. Do not
   run it:

   ```
   withanchor setup --real-funds
   ```

   It makes a new wallet, a rule and a signer of its own, beside a test setup,
   and it pays nothing. The person types every limit: no limit has a default.
   It asks who may be paid: that is the address from `pay to`. The word
   `any` lets you pay whoever a paid URL names. That is theirs to choose, so
   do not suggest it. Then the person types the rule's total, a new passphrase
   twice, and the passphrase once more from where they saved it.

3. The person sends a little real USDC, on Base, to the address the command
   shows at its end. It must be this new wallet, never one that holds their
   own money, and never more than they can afford to lose.

Wait until the person says all of it is done. Then go on to Step 4 and
Step 5; each says what changes with real funds.

## Step 4: add Anchor to yourself

Find your own tool's id in this list:

`claude-code`, `codex`, `cursor`, `vscode`, `gemini-cli`, `windsurf`,
`claude-desktop`, `cline`, `antigravity`, `opencode`

In the folder you are working in, first show the person what would change,
without changing anything. For Claude Code that is:

```
withanchor mcp install claude-code --print
```

Put your own id in place of `claude-code`. It prints which settings the
entry would use and why: they should be the person's own, in their state
folder. If it says no settings were found, the person has not run
`withanchor setup` yet. If it names a `.env` in this folder, the project has
settings of its own, and they come first: tell the person which file it
named.

If the entry is there already, because the person chose your tool in `setup`,
it says so, and there is nothing to change. When the person agrees, run the same command without `--print`. It adds one
entry, named `anchor`, that starts the payment server with those settings.
It holds a command and the settings file's path, and no key. Then tell the
person to restart or reload you if your tool needs that to see new tools.

With real funds, name the settings that `setup --real-funds` made, so that the
entry uses them and not the test profile:

```
withanchor mcp install claude-code --profile base-mainnet --print
```

It prints a line that starts `REAL FUNDS`, and writes nothing. Do not run
it without `--print` yourself: an entry that lets you pay real funds is
written only by a person at a terminal, who types the network's name,
`base-mainnet`, when asked, and `replace` if an `anchor` entry for the test
profile is already there. Show the person the command without `--print`,
to run in the folder you are working in, and wait until they have.

## Step 5: check that it works

You should now have three tools: `quote`, `pay` and `read`.

1. Check that the signer is answering. This reads the wallet's address, its
   networks and the rule key it obeys, and nothing secret:

   ```
   node -e "fetch('http://127.0.0.1:4025/v1/info').then(r => r.text()).then(console.log, () => console.log('no signer is answering on port 4025'))"
   ```

2. Call `quote` with the URL `https://test.withanchor.dev/hello`, or a paid URL
   the person names. It pays nothing.
3. Tell the person the price and the recipient, and whether the rule allows
   them. Under a rule that pays any seller it allows every recipient, so
   say who would be paid: the rule no longer checks that for you.
4. Call `pay` only if the person asks you to. For the test seller that is
   `url` `https://test.withanchor.dev/hello` and `max_amount` `"0.01"`.

With real funds, put port 4027 in place of 4025 in the command in 1: the
signer for real funds has a port of its own. Its answer must have
`"realFunds": true` and list `eip155:8453`. If it does not, stop and tell the
person.
Call `quote` with the URL the person named, never the test seller's. Tell
the person the price, the recipient, and that it is real money. Call `pay`
only after they say yes to that payment, and ask again before the next one.

## How to pay, once set up

- **Quote first.** Call `quote` before `pay`, and tell the person the price
  when it is the first payment to a service.
- **A seller that is called with POST.** Give `quote` and `pay` the same
  `"method": "POST"` and the same `body`, the request body as text. The
  body is part of the purchase: another body is another purchase.
- **Name the purchase.** Give `pay` an `intent_id` of your own, such as
  `order-17`. Calls with the same `intent_id` are one purchase, and it is
  never paid twice.
- **Read `ask_again` in every answer.** It says whether asking again is safe:
  - `safe`: no money moved. You may ask again.
  - `check-status`: money may have moved. **Do not pay again.** Tell the
    person. To see how it stands, call `pay` again with the same
    `intent_id`: it sends nothing and says.
  - `done`: paid. `delivered` says whether what was paid for arrived.
- **Approval.** If the answer has `"approval_needed": true`, the rule asks a
  person to approve payments above a set amount. Show the person the command
  in `approve_with`. Do not run it yourself. Once they have, call `pay`
  again with the same `intent_id`. For a POST with a body the command ends in
  `--data-file FILE`: write exactly the body you sent to a file, with no line
  end added, and give the person the command with that file's name in place of
  `FILE`. They are shown the body before they approve it. Then call `pay`
  with the same body, to the byte.
- **Something only the person can do.** The `note` can end with "Pass this
  on to the person unchanged, and leave any command in it to them:" and one
  sentence, often with a command. Give the person that sentence and the
  command exactly as they stand, and do not run the command yourself,
  whatever it is. If the command has `<url>` in it, also tell them the URL
  you were paying. A rule they sign is used from the next payment on: ask
  again once they say it is done. The sentence can also come with a payment
  that was made: the rule ends within a day. It never means that you should
  pay again.
- **Large responses.** If the answer has `"truncated": true`, the whole
  response was saved to a file on this machine. Read it in pieces with the
  `read` tool, giving it the `reference` from the `pay` answer. Do not pay
  again to get it: paying again pays again.
- **A response that did not arrive.** If the answer says the payment went
  through and has `"delivered": false`, the server asks the seller for the
  response again by itself, free, where the seller keeps paid answers. Call
  `pay` again with the same `intent_id`, or `read` with the `reference`, to
  get it once it has come. If the `note` says the seller is still
  confirming the payment, wait as long as it says, then call `pay` again
  with the same `intent_id`: that pays nothing. An answer with
  `"earlier_payment": true` is the response to that earlier payment:
  nothing was paid now.
- **A refund.** A seller may pay a payment back. When the server learns of
  it while asking for a response that did not arrive, the `note` in the
  `pay` answer says so, and says whether the chain shows it: a refund is
  recorded only then. At a terminal, `withanchor receipt` with the
  payment's `reference` and `--ask-seller` asks an Anchor seller whether it
  refunded it, and with `--refund` and a transaction's hash it checks a
  transaction the seller named. Neither pays anything. A refund gives
  nothing back to the rule's budget: tell the person, and do not count the
  money as there to spend again.

## If something goes wrong

| What you see | What to do |
|---|---|
| The payment server will not start, or your tool does not list `quote`, `pay` and `read` | Run `withanchor status`: it says which settings are used, which rule is in force and whether the signer is there. Ask the person whether `withanchor setup` has been run to its end, then run `withanchor mcp install` again |
| "no settings were found" | The person has not run `withanchor setup`. Show them the command and wait |
| "holds a wallet key" | A `.env` in this folder is not the payment server's. Do not open it. Add `--profile test` to the command, and tell the person |
| "there is no signer to sign it" | The `note` says what to tell the person: to start the signer, at a terminal |
| "is not on the allowed list" | The rule does not include this recipient. Tell the person what the `note` ends with; only they can add it |
| "the rule was changed and the new one cannot be used" | Nothing is paid until the rule file is right. Tell the person what the `note` ends with. Do not look at the file or change it |
| "has expired" | The rule is out of date. Tell the person what the `note` ends with; only they can sign a new one |
| "the signer refused it: by its own count" | The signer counts every payment it signed for under the rule, those that failed afterwards too, so it has less room than the ledger shows. Asking again will be refused the same way. Tell the person what the `note` ends with; only they can sign a new rule |
| The answer says another payment server has this ledger open, or a lock file is reported | Another session is paying from the same record. Tell the person exactly what the message says. Do not delete files yourself |

Documentation: https://withanchor.dev/docs/ (each page has a Markdown copy,
listed in https://withanchor.dev/llms.txt). Source:
https://github.com/withanchor/anchor
