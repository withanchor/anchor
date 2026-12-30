---
title: "Real funds have their own files"
description: "The wallet, ledger, lock and registry kept apart from the test network."
---

Anchor, the open-source payments engine, keeps test money and real money apart.
The test network's files must not be able to start a server where funds are
real, and a key that holds real funds must never sit in a test process. So
the networks with real funds have their own:

| | Test network | Networks with real funds |
|---|---|---|
| Wallet | A test keystore, in the signer. It never signs where funds are real | A keystore made with `setup --real-funds` or `signer init --real-funds`. It signs where funds are real and nowhere else |
| Ledger | `LEDGER_PATH`, default `mcp.ledger.jsonl` | always `<network name>.ledger.jsonl`, for example `arbitrum-one.ledger.jsonl`, in one fixed folder: the root of the repository when the server runs from a clone, and your own state folder when it was installed from npm (`%LOCALAPPDATA%\Anchor\funds` on Windows, `~/.local/state/anchor/funds` elsewhere) |
| Lock | none | `real-funds.lock` in the same place, there only while a server counts the total |
| Registry | none | `real-funds.registry/` in the same place: one record for each ledger, so that a missing ledger is not taken for an empty one |

- A server with `EVM_PRIVATE_KEY` or `EVM_PRIVATE_KEY_MAINNET` in its
  environment does not start, on any network. It holds no key; the signer
  does.
- Where funds are real `LEDGER_PATH` is refused. The ledger's name and place
  are fixed in code, so no setting of the server can point it at an empty
  ledger and start a rule's total again. One thing outside its settings
  can: installed from npm, the folder follows `LOCALAPPDATA` on Windows and
  `XDG_STATE_HOME` elsewhere, so a server started with another value of
  those keeps other ledgers. The signer's own count of a rule's total does
  not move with it. On the test network a ledger may not take one of those
  names.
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
