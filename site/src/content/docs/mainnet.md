---
title: "Real funds"
description: "withanchor setup --real-funds, what limits a payment with real USDC, and the networks."
---

Anchor, the open-source payments engine, pays with real USDC on Base. One
command sets it up:

<span class="new-tag">New in 0.2.0</span>

```bash
withanchor setup --real-funds
```

:::caution[Real money is final]
Read the [Risks](/docs/limits/) first. **All that the rules you sign allow can
be lost, up to all the wallet holds.** From 0.2.0 no limit in the code stands
behind them, and nothing limits what several rules allow together: see
[What limits real funds](/docs/caps/).
:::

It makes a new wallet and a rule for Base, starts the signer, writes the
settings, and adds Anchor to your agent tool if you want it to. **It makes no
payment**, and nobody has paid real money with a wallet it made yet. It comes
with 0.2.0.

You type every limit: none has a default. Then you type the rule's total, a new
passphrase twice, and the passphrase once more, from where you saved it. Only
then is the address to fund shown, because nobody can recover the money without
it.

The signer it starts signs by itself whatever the rule allows, until you stop
it. The wallet, its signer and its settings are apart from a test setup. Run
the command again to go on from where it stopped.

Next, [the guide](https://github.com/withanchor/anchor/blob/main/docs/mainnet.md)
goes from this command to one payment: the questions, the money, the price, the
payment and the record. With real funds only the payment server pays, for an
agent tool: `withanchor fetch` and `@withanchor/fetch` pay on test networks
only. A wallet made for real funds never signs on a test network.

## A rule for real funds

**You type its total.** Before the passphrase you are shown both amounts in
USDC and asked to type the total. No answer is suggested, and a wrong one
signs nothing. For another rule, add `--new-rule` to the command.
`withanchor policy create` signs one by hand, and asks the same.

**One rule has one total.** It is counted by the rule's id, over every
network with real funds together: a rule with a total of 1 USDC pays 1 USDC
in all, not 1 on each network. For a total on each, sign a rule for each
with its own `--id`. `withanchor status` counts the ledgers of all those
networks. If one cannot be read, it says that what is left is not known.

Both are from 0.2.0.

## Networks

Six networks with real funds are configured: Base, Arbitrum One, Optimism,
Avalanche, Polygon and Ethereum. `setup --real-funds` is for Base alone.
Another one is used [by hand](https://github.com/withanchor/anchor/blob/main/docs/mainnet-by-hand.md). The network is a setting. [`packages/x402/src/networks.ts`](https://github.com/withanchor/anchor/blob/main/packages/x402/src/networks.ts) lists the seven the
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

Each setting also names a public RPC endpoint, run by other people and
rate-limited. The one for `ethereum` is a third party's. Any endpoint of the
same network can be set with `RPC_URL`, and its chain ID is checked. Paying on `ethereum` also costs the seller's side far more in fees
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
