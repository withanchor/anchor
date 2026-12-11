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
   they ask for passphrases: `withanchor init`, `withanchor signer init`,
   `withanchor signer`, `withanchor policy create`, `withanchor approve` and
   `withanchor resume`. Show them to the person and wait. (`withanchor
   pause` stops every payment and asks for nothing: you may run it if the
   person asks you to stop paying, or if something looks wrong.)
3. **Never create, sign or edit a spending rule.** Only the person signs
   rules. If a payment is refused by the rule, do not look for another way
   to pay.
4. **Never open or print** the settings file (`.env`, or any `.env.*`),
   anything under `.anchor/`, any keystore or sealed file, or any ledger
   (`*.ledger.jsonl`).
5. **Use a test network** unless the person has set up real funds
   themselves and tells you so. With real funds, show the person the price
   and the recipient and wait for their go-ahead before every payment.
6. **If a step fails, stop and report it** in the words the command used.

## Step 1: check the machine

Run `node --version`. Anchor needs Node 22.18 or later. If it is older or
missing, tell the person and stop.

## Step 2: install the command

```
npm install -g @withanchor/cli
withanchor --version
```

If a global install is not allowed here, use `npx @withanchor/cli` in place
of `withanchor` in every command below.

## Step 3: hand over to the person

The person runs these three commands at their own terminal, in **this
project folder** (the folder you are working in): the payment server looks
for its settings and the signed rule there. Do not run them. Show them to
the person, explain each in a line, and wait until they say all three are
done.

```
withanchor init
```

Makes a test wallet and a rule key, each sealed under a passphrase the
person types, and keeps them in the person's own state folder outside the
project. Writes the payment server's settings to `.env` in this folder (it
holds paths and no key) and adds ignore lines to `.gitignore`. It prints the
wallet's address and where to get free test USDC: https://faucet.circle.com,
network Base Sepolia. The person needs some there before the first payment.

```
withanchor policy create --asset USDC --max-per-payment 10000 --max-total 50000 --destination 0x209693Bc6afc0C5328bA36FaF03C514EF312287C --expires-in 1d
```

Signs a spending rule with the rule key, and asks for its passphrase.
Amounts are in USDC's smallest unit (six decimal places): 10000 is 0.01 USDC
a payment, 50000 is 0.05 USDC in all. The rule pays only the addresses given
with `--destination`, and lasts a day. The address above is the x402
project's own test seller, https://x402.org/protected, which charges 0.01
test USDC on Base Sepolia: it is there so that the first payment can be
tried at once. The person chooses the limits and the recipients. To find a
seller's address, run `withanchor quote` on its URL (it pays nothing) and
give the person the line `pay to`. Running `withanchor policy` lists every
option, including `--approve-above`, after a line that says the command is
missing; that line is expected.

```
withanchor signer
```

Starts the signer, which holds the wallet and signs only what the rule
allows. It asks for the wallet's passphrase, and must stay running in its
own terminal while you pay. It can be started in any folder.

## Step 4: add Anchor to yourself

Find your own tool's id in this list:

`claude-code`, `codex`, `cursor`, `vscode`, `gemini-cli`, `windsurf`,
`claude-desktop`, `cline`, `antigravity`, `opencode`

In this project folder, first show the person what would change, without
changing anything. For Claude Code that is:

```
withanchor mcp install claude-code --print
```

Put your own id in place of `claude-code`. When the person agrees, run the
same command without `--print`. It adds one entry, named `anchor`, that
starts the payment server with this folder's settings. It holds a command
and a path, and no key. Then tell the person to restart or reload you if
your tool needs that to see new tools.

## Step 5: check that it works

You should now have three tools: `quote`, `pay` and `read`.

1. Check that the signer is answering. This reads the wallet's address, its
   networks and the rule key it obeys, and nothing secret:

   ```
   node -e "fetch('http://127.0.0.1:4025/v1/info').then(r => r.text()).then(console.log, () => console.log('no signer is answering on port 4025'))"
   ```

2. Call `quote` with the URL `https://x402.org/protected`, or a paid URL the
   person names. It pays nothing.
3. Tell the person the price and the recipient, and whether the rule allows
   them.
4. Call `pay` only if the person asks you to. For the test seller that is
   `url` `https://x402.org/protected` and `max_amount` `"0.01"`.

## How to pay, once set up

- **Quote first.** Call `quote` before `pay`, and tell the person the price
  when it is the first payment to a service.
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
  again with the same `intent_id`.
- **Large responses.** If the answer has `"truncated": true`, the whole
  response was saved to a file on this machine. Read it in pieces with the
  `read` tool, giving it the `reference` from the `pay` answer. Do not pay
  again to get it: paying again pays again.

## If something goes wrong

| What you see | What to do |
|---|---|
| The payment server will not start, or your tool does not list `quote`, `pay` and `read` | Ask the person whether `withanchor init` and `withanchor policy create` were run in this project folder, then run `withanchor mcp install` again here |
| "there is no signer to sign it" | Ask the person to start it with `withanchor signer`, in a terminal of its own |
| "is not on the allowed list" | The rule does not include this recipient. Tell the person; only they can sign a new rule |
| "has expired" | The rule is out of date. Tell the person; only they can sign a new one |
| A lock file is reported | Tell the person exactly what the message says. Do not delete files yourself |

Documentation: https://withanchor.dev/docs/ (each page has a Markdown copy,
listed in https://withanchor.dev/llms.txt). Source:
https://github.com/withanchor/anchor
