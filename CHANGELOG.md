# Changelog

Every release of Anchor, the open-source payments engine. Versions follow
[Semantic Versioning](https://semver.org/); before 1.0.0, a minor version may
change behaviour.

## 0.2.1 (2026-12-30)

Fixes from an audit of 0.2.0, and nothing new. [The release
notes](docs/releases/0.2.1.md) say what to do when you upgrade.

- **`withanchor pause` reaches every signer.** Its help and the docs say it
  stops every payment. In 0.2.0 a plain `pause` asked only the signer of the
  default settings, which is the test wallet's: **a signer for real funds
  went on signing** unless `--profile base-mainnet` was given, and with that
  option and no signer running, the pause was written into the test
  wallet's folder. With no option it now asks every signer on the computer,
  writes the pause beside each keystore whose signer did not answer, and
  says which wallet each one is and the line that lifts that pause. Until
  you upgrade, pause a signer for real funds with `--profile base-mainnet`
  while it runs.
- **`pause` says what it did not stop, and `resume --dir` lifts that
  folder's pause.** A signer that runs from one of your folders and does
  not take the pause (an older signer, or one that does not answer in
  time) is named, with the line that stops it, and the command ends with 1.
  So is a profile's signer that does not answer and whose keystore is in a
  folder of its own. `resume --dir <folder>` asks only the signer that runs
  from that folder; with none running it lifts the pause on file there,
  whatever answers at the address your settings name.
- **`withanchor wallet` checks the address it shows where funds are real.**
  It printed whatever answered at the signer's port. An address that is not
  the one in your own keystore for real funds is no longer shown as a place
  to send money.
- **A seller can no longer be stopped by one unpaid request.** A signed
  authorisation with a number written an unusual way, or valid for longer
  than a number holds, passed the proxy's checks and then could not be
  written to the sales ledger, which closed every priced route until a
  restart. The proxy refuses both, and a validity of more than an hour
  (`authorization_valid_too_long`). A paid answer is marked `private`, so a
  shared cache in front of a seller does not hand it to someone else. A
  path segment `..;` and the headers that ask an API to treat a request as
  another method are not passed on.
- **A failed read of the chain no longer prints the endpoint's address.** A
  paid endpoint's address carries its access key, and the error was printed
  by `sell refund` and `receipt` and written to the payment server's log.
- **What a seller reports is not written down as it comes.** Only a
  transaction hash is kept as a payment's reference. A `PAYMENT-RESPONSE`
  header that cannot be read no longer loses an answer that arrived. A
  payment whose time cannot be read stays `unknown`: it is not called
  `failed`.
- **A rule is signed over the same bytes on every computer.** The order of
  a rule's fields followed the computer's language. For two languages,
  Oromo and Hawaiian, it differed from every other, so a rule signed on a
  computer set to one of them did not check elsewhere. A rule or an
  approval signed on such a computer is signed again after this.
- **`ledger check` reads both ledgers** of settings that name two networks,
  and its exit code is the worse of the two. `--network` picks one. In
  0.2.0 the Quickstart's `ledger check` read the Base Sepolia ledger and
  not the one its first payment is in.
- **`mcp install` keeps the file it finds:** a Codex file that names the
  server another way is not given a second entry, a JSON file keeps its
  first bytes and its line endings, a linked file is written through the
  link, and on Windows the home folder is the profile's.
- **`policy show` prints a rule file as plain text,** whatever characters
  it holds. `--expires-in` refuses more than a hundred years.
- **Every command answers `--help`,** and with nothing set up each one
  names `setup` as the first step.
- **`npm run seller` starts in a fresh clone,** with no `.env`.
- **The docs:** `openAnchor()` needs `node --env-file=<your settings
  file>`; the Quickstart funds Tempo only, and the selling pages say so;
  where `mcp install` writes for each tool; what a lost ledger costs; the
  real-funds payments made so far; where approvals are kept.

## 0.2.0 (2026-12-29)

What 0.2.0 has beside what its two betas had. The betas' own entries are
below; [the release notes](docs/releases/0.2.0.md) tell all of it to whoever
comes from 0.1.0.

- **The hard caps are gone: where funds are real, the rules you sign are the
  only limit.** 0.1.0 and the betas stopped at 0.10 USDC a payment and 2.00
  USDC in all, whatever a rule said. This version does not. **What you can
  lose is everything the rules you signed allow, up to all the wallet
  holds**, and nothing limits the sum of several rules. **A rule you signed
  for more than the old limits, and that has not ended, is now good for all
  it says.** Look at your rules before you upgrade: how to end one is in
  [What limits real funds](https://withanchor.dev/docs/caps/). What stays:
  the rule's own limits, held by the engine and again by the signer; one
  total for a rule over every network with real funds, counted under a lock;
  the record that notices a missing ledger; reads at the finalised block;
  `--intent` for `send`; and USDC as the only asset paid.
  **The signer asks once.** The first time it starts on a wallet for real
  funds from an earlier version, it says that the fixed limits are gone and
  has you type `my rules are the limit` before the passphrase. Anything else
  starts nothing. A script that answers its prompts has one more to answer.
  Test wallets are never asked, nor is a wallet made with this version and a
  rule key of its own. Every
  start prints a line `limits`.
  **A signer that was running before you upgraded keeps the old limits.** When
  it refuses a payment for them, `pay` and `send` say so, and that you have to
  stop it and start it again.
  A refund with `sell refund` is no longer held to 0.10 USDC: it needs a rule
  that lists the buyer and allows the amount.
  **In code:** `HARD_CAPS`, `HardCap`, `hardCapFor` and `checkHardCaps` are no
  longer exported by `@withanchor/core`. `checkRealFunds` and
  `REAL_FUNDS_ASSETS` say which assets are paid where funds are real. An
  `Engine` used by itself with real funds has the rule you give it and no
  other limit. When the total cannot be counted, the reason begins `the rule's
  total could not be counted` instead of `the hard cap total could not be
  counted`.

- **`withanchor sell setup --real-funds`: a seller for real USDC on Base, from
  one that works on the test networks.** It reads the test seller's file and
  never changes it, says what changes, and has a person at a terminal type the
  address that is paid, look over each price and the refund terms, and type
  `base-mainnet`. Then it writes a file of its own, `<name>-real-funds`,
  starts the proxy and runs `sell check`, at your public address too with
  `--url`. It pays nothing, and no option stands in for the person. Sales over
  MPP are left out: real funds on Tempo are not supported. With `--deploy
  <domain>` it writes the folder for a server, with the sales kept in `data`.
  After a power cut a person has to remove the ledger's lock there: with real
  funds no start takes one over.

- **A message for each confirmed sale.** `saleWebhookFromEnv` in a seller's
  file, or `sell setup --sale-webhook <VARIABLE>`, names the environment
  variable with a webhook's address. The proxy sends it one message once the
  chain has confirmed a sale at its finalised block and the ledger has it,
  over x402 and MPP. Each is tried once: after a crash or a failure one may
  not come, and none comes twice. A webhook that hangs or fails holds up no
  sale. None by default.

- **`withanchor setup --real-funds`: a wallet with real USDC on Base, set up
  in one run.** It makes a wallet and a rule, starts the signer, writes the
  settings, and adds Anchor to an agent tool if you type the network's name.
  It makes no payment, and no option makes it: it ends with a price, read from
  a URL you give. No limit has a default. The rule's total is typed before it
  is signed, and the passphrase once more, from where you saved it, before the
  address to fund is shown. Everything is apart from a test setup: the
  signer's folder (`signer-real-funds`), its port (4027) and the profile
  (`base-mainnet`). A wallet for real funds that you have already is left
  alone, and is set up when you name its folder with `--dir`. Base only; real
  funds on Tempo stay refused.

- **`withanchor setup`: from nothing to a first test payment, with one
  command.** It sets up both test networks, Base Sepolia and Tempo Moderato:
  one wallet address, one signer, one settings file and one entry in your
  agent tool, and for each network a rule, a ledger and money of its own. It
  shows you the rule for each (0.01 a payment, 0.50 in all, 7 days, any
  seller) and what the two allow together, and takes them on Enter, or asks
  five questions, once for both, if you type `c`. It
  starts the signer, into which you type one new passphrase, twice; writes
  the settings as `init` does; adds Anchor to an agent tool if you choose
  one; waits for test money; makes one test payment of 0.01 at most; and
  names every file it wrote and the command for each step by hand. Every
  question has an option too, but the passphrase, and the two answers that
  move or replace something of yours. Run it again and it goes on from where
  it stopped: a wallet, a rule in force and a settings file that are there
  are kept, an earlier version's keystore with two passphrases included, and
  the first payment is never made twice, whichever of the two ledgers has
  it. Money on either network is enough for it: the command asks Tempo's
  faucet itself, and names the page for Base Sepolia. The payment goes to
  Anchor's own test seller, https://test.withanchor.dev, or to what
  `--pay-url` names; when it cannot be made, setup is done all the same and
  says that nothing was paid. The screen ends with how things stand, below
  the files and the commands.
  `withanchor init` and the other commands are as they were.
  On Windows the signer's own window says the rules in a few lines, so that
  the question for the passphrase is in sight when the window opens. The
  terminal you typed the command in shows them whole.
  **A new passphrase that cannot be used is asked for again.** One that is too
  short, or not the same the second time, ended the command. Now it says so
  and asks again, until you press Ctrl-C: in `setup`, `init`, `signer init`,
  `policy create` and `policy seal-key`. Enter alone is no answer anywhere a
  passphrase is asked for, one that opens something included. **On Windows
  each such question says how to paste: right-click in the window.** Ctrl+V
  does not paste there. It was dropped without a word, so a passphrase out of
  a password manager was called too short; now that is said at the key. A
  paste of more than one line is refused whole, and keys pressed before a
  question was asked do not answer it.

- **`withanchor setup --network <name>`: one network, or the second one.** On
  a new machine it sets up that network only. On a setup for one network, the
  name of the other adds it: you sign one rule, and then three lines are
  added to the settings file, below what is there. Nothing else in that file
  changes, and until the lines are in it the setup for one works as before.
  Restart your agent tool afterwards. If an earlier version of Anchor wrote
  its entry, run `withanchor mcp install <tool>` first: that entry starts the
  earlier version, which must not run on these ledgers. In a git project the ignore line for
  the new files is added too. If you had made a profile for that network with
  `init --profile <its name>`, or with an earlier build of `setup`, its rule
  and its ledger become the second network's, so that nothing it has open or
  paid is forgotten. It must have the same wallet and the same rule key;
  otherwise nothing is changed and the command says why. Remove an agent
  tool entry that starts a server on that profile: the two cannot run at one
  moment.

- **`withanchor sell setup`: from an API of yours to one that is on sale, with
  one command.** It asks for the API's address and a URL of it to charge for,
  the price, the address payments go to and your refund terms; writes the
  seller's file; starts the proxy; runs `sell check` against it; and goes on
  selling until Ctrl-C. It ends with the address buyers call, the price, who
  is paid, a command for a test purchase, every file it wrote and the command
  for each step by hand. By default the API is sold by GET and by POST, over
  x402 on Base Sepolia and over MPP on Tempo Moderato, at one price. It asks
  whether the address is your own wallet's or an exchange's, because an
  exchange's may not be yours on Tempo. For POST you may give one example of a
  body for buyers to see. Your API is sent one GET and never a POST; a request
  it refuses with a status of 400 or more is not charged. Every question has an
  option, and with all of them given it needs no terminal. Run it again and it
  starts and checks the seller that is there, and changes nothing in its file.
  It never asks for a key. Test networks only. `sell init`, `sell start` and
  `sell check` are as they were.

- **`withanchor sell setup --deploy <domain>`: the files that run your seller
  on a server of your own, with HTTPS.** It writes a folder to copy to a Linux
  server with Docker: a compose file, a Caddy file, what builds the proxy's
  image from npm, and `data`, with the seller's file and its examples. One
  command there starts the proxy and the HTTPS front, and both start again by
  themselves. It works from a seller that is there, or asks the questions
  first; it starts nothing and contacts nobody. Your sales, the kept answers,
  the MPP secret and the value of a credential are never copied. A folder with
  other content is refused. Test networks only, and nobody has run it on a
  server yet. `--deploy-to <folder>` names another place.

- **`withanchor rule`: another rule, in one command.** It asks what `setup`
  asks about a rule, with the terms of the rule in force as the answers that
  Enter takes, and signs a rule under the next id. Every question has an
  option. The new rule's total is a new one, on top of what the old rule has
  left: before the passphrase it says how much that is, by the ledger's
  count and the signer's, until when the old rule is still obeyed, and how
  much can be spent in all. The old rule is kept under a dated name. Test
  networks only.

- **`withanchor allow <url>`: one seller more.** For a rule that names its
  sellers. It asks the URL for its price and its address, over x402 or MPP,
  and pays nothing; shows the old and the new rule side by side, with the
  address whole; and has the next version of the same rule signed, with that
  address added and nothing else changed. What is spent under the rule stays
  counted, by the ledger and by the signer, so it adds no money. Nothing the
  seller wrote is shown, and an address that is not one is not signed for.
  A seller on another network, one that asks for no payment and one that
  does not answer get a sentence each, and nothing is signed. Under a rule
  for any seller it says that nothing is needed. Test networks only.

- **A new rule needs no restart.** The payment server and
  `@withanchor/fetch` read the rule's file before each payment. A rule that
  changed is used if it passes every check of a start: the signature against
  the public key read at the start, the dates, no version older than one
  already used, the asset, and where funds are real the ledgers on record
  and the chain's endpoint. A file that is missing, half-written or fails a
  check stops payments until it is right, and the old rule is not paid under
  either. Payments already made are still answered and recovered, and a
  payment under way keeps the rule it was decided under. A change of public
  key still needs a restart.

- **One payment server for both test networks, by settings.**
  `ANCHOR_SECOND_NETWORK`, `ANCHOR_SECOND_POLICY_FILE` and
  `ANCHOR_SECOND_LEDGER_PATH` name a second network beside `ANCHOR_NETWORK`:
  Base Sepolia and Tempo Moderato, in either order, each with its own rule,
  total and ledger, and one signer. A seller that takes either way is paid
  from one wallet, never from both: which one is decided before anything is
  signed, a purchase that has a payment stays on its network, and what
  failed on one is not tried on the other. The payment server, the `fetch`
  wrapper and `withanchor fetch` pay on both; `send` pays on Base as before
  and refuses a name that is used in the other ledger. A second session on
  the same settings stands by over both ledgers and takes over both or
  neither. Nothing changes for settings that name one network. `setup`
  writes these settings. Test networks only.

- **The commands know both networks too.** With settings for two networks,
  `status` shows both rules, both totals and both ledgers beside the one
  signer, and `wallet` shows what is held on each under the one address;
  `wallet --wait` ends when either has money. `approve` and `receipt` find a
  payment in whichever ledger holds it: an approval goes beside the rule of
  that network, and a refund is recorded in that ledger while both are held.
  `rule` takes one set of terms for both networks, shows both rules whole
  with their sum, and signs both after one passphrase; `allow <url>` asks the
  seller once and adds it to the rule of each network it is paid on. A stop
  between the two files leaves two rules that both work, and the command says
  how to go on. `quote` reads both test networks' prices from one request
  when no `--network` is given, where it read Base Sepolia's before; a seller
  on one of the two is shown as it was. Two rules that differ are not made
  the same unless you say the terms. `policy create` and `policy show` are for the first network, or
  the one named. Each of these takes `--network <name>` for one of the two,
  and one that cannot tell which is meant asks for it. Where a person is told
  to sign a rule, the line names the network. For who builds on the packages:
  `PersonCommands` has a new optional `newRuleOn`, which writes that line for
  one of two networks; without it none is given. `@withanchor/cli` no longer
  exports `QUOTE_NETWORK`: `quote` has no one default network now.

- **The signer's first run can sign a rule for each of two networks.**
  `signer first-run` takes `--second-network` and `--second-rule` (and
  `--second-rule-number`): the same terms on both test networks, both rules
  shown whole with their sum, and one new passphrase, typed twice, that makes
  the wallet and signs both. Each rule has its own total. A run that stops
  between the two leaves nothing that is used, and the next one moves all of
  it aside or, if it would not look everywhere, nothing, and says why. An
  older copy of Anchor cannot read the note of such a run, and moves nothing.
  With one network nothing changes. `withanchor setup` uses this when it sets
  up both. For who builds on the packages: `@withanchor/signer` exports
  `togetherLine` and `inAll`, the words for what two rules allow together,
  and `halfMadeForTwo`. Test networks only.

- **With two networks, a sentence about a rule says whose it is.** A rule
  that ended, ends within a day, is used up, does not name the seller or
  cannot be used is named with its network, to an agent and to a person. A
  server that stands by says which network's ledger is held, and the tool
  `pay` says that `max_amount` is in dollars, USDC or OUSD, whichever wallet
  pays. With one network every word is as it was. For who builds on the
  packages: the sentences in `@withanchor/mcp` take the network's name as a
  last, optional argument, and `RULE_FILE_NOT_USABLE` is now the function
  `ruleFileNotUsable`.

- **A ledger that belongs with another one is not opened by itself.** Two
  ledgers that a server has held together get a small file beside each,
  `<ledger>.pair`, that names the other. A program with settings for one
  network does not open such a ledger for writing: it could pay a second
  time for what the other ledger holds. It says which settings are missing,
  and how a person goes back to one network and what that gives up. What
  only reads a ledger goes on working. **Do not start an older version of
  Anchor on such a ledger: it does not look for the file.** Move or copy
  both ledgers with their `.pair` files. `withanchor init` now has git
  ignore them (`*.ledger.jsonl.pair*`); in a project made earlier, add that
  line or run `init` again.

- **One URL, however it is written.** `https://a.example` and
  `https://a.example/` are one URL, and Anchor has always taken them for one
  purchase. Yet an agent that named no `intent_id` and asked again with the
  other spelling, while its payment was open, was told `not_paid`, with the
  advice to use another intent id. Following it could have paid twice. It is
  now told what it would be told with the first spelling: a payment is in
  progress, do not pay again. The same for a payment whose answer was lost,
  which is fetched and no longer bought again, and for one that failed three
  times. An intent id is for its URL in any spelling, and one that is used
  for a different URL is refused as before. For a GET and a POST, in the
  payment server and in `@withanchor/fetch`.

- **A person can approve a POST.** A POST above the amount a rule sets for a
  person's approval was refused with no way forward. Now an approval can say
  `method: "POST"` and `bodySha256`, the SHA-256 of the exact body, and it
  pays for that body once and for nothing else: no other body, and no GET.
  `withanchor approve <id> --data-file <file>` shows the person the body
  before the passphrase. A file that is not the body that was refused, to
  the byte, is not shown and nothing is signed. The body is written to no
  approval, ledger or log. The payment server's `pay`, `withanchor fetch`,
  `withanchor status` and the `fetch` wrapper give the command for a POST as
  they do for a GET. An approval for a GET is signed over the same bytes as
  before. Version 0.1.0 and the 0.2.0 betas refuse an approval for a POST
  and pay nothing on it.

- **The signer goes on when its terminal is closed.** `withanchor signer`
  now starts a signer that runs until you stop it or restart the computer.
  On macOS and Linux you type the passphrase where you are, and can then
  close the terminal. On Windows it runs in a window of its own, named
  "Anchor signer", and you type the passphrase there. **This changes what an
  existing command does:** `withanchor signer --here` is the signer as it
  was, which ends with its terminal or with Ctrl-C. The wallet key is now in
  memory for as long as the signer runs, which can be days. Nothing starts
  it at login.

  **`withanchor signer stop`** ends a signer, through a new request at its
  port, `POST /v1/stop`. It needs no passphrase and is refused from a web
  page. A pause is still in force after a stop and a start. What the signer
  does is written in `signer.log` in its folder, never with a key or a
  passphrase, and kept to about 10 MB. `status` says how to stop a signer
  that runs. See
  [the signer](https://withanchor.dev/docs/signer/) and
  [its limits](https://withanchor.dev/docs/signer-limits/).

- **One signer for each keystore.** Two signers started on one keystore, on
  two ports, could each sign up to a rule's whole total, and their count did
  not open afterwards. Now a second one does not start: it names the port of
  the one that runs and the command that ends it, before it asks for a
  passphrase. A signer that crashed or was killed leaves nothing in the way
  of the next. A signer from before this release is not seen, so stop it
  first.

- **The signer can make everything it needs in one run.** This is the part
  of `withanchor setup` that holds the keys. In one process at your terminal it makes the wallet's key and the key that signs
  your rules, seals both under one passphrase that you type twice, shows you
  the whole rule and signs exactly that, and goes on as the signer. With two
  passphrases if you ask for them. Test networks only. It keeps no copy of the
  rule's key or the passphrase that the program can reach; Node gives no way
  to wipe every trace of them from memory. A keystore that exists is left as
  it is. A run that stops part-way is never finished from halves: what it left
  is moved aside when you say so, and never deleted. `signer` and
  `signer init` refuse a folder that such a run left behind.

- **The signer checks that no debugger can be attached later.** It refuses
  to start when Node was started without `--disable-sigusr1`. The command
  and `npm run signer` pass it, as before; whoever runs the signer's file
  directly has to.

- **One plain sentence when something needs you.** When a payment cannot be
  made for a reason only a person can fix, the `note` of the payment
  server's `pay` ends with one sentence in Anchor's own words and the one
  command to run: the signer is not running, payments are paused, the rule
  has ended, the rule does not name this seller, its total is used up (by
  the ledger's count or the signer's), the wallet holds too little, or the
  seller is paid on another network, with its name. `withanchor status` and
  `withanchor fetch` say the same sentences, from the same code, and the
  `fetch` wrapper has them as `forPerson`. On a test network the command is
  `withanchor rule`, `withanchor allow <url>` or `withanchor setup --network
  <name>`, when the server was started with `withanchor mcp`; otherwise the
  sentence names `withanchor status`.
  A payment made under a rule that ends within a day carries a warning.
  No field was added to the tool's answer, and every state, reason and
  `ask_again` is as it was. No sentence repeats anything a seller wrote,
  except the address it asks to be paid at, which is checked to be one.

- **`withanchor wallet`: does the wallet need a refill, and where is one
  sent.** Its first lines say yes or no for each network the settings name,
  with what the wallet holds there. Below that are the wallet's address in
  full, the network, the token and its contract, and where test money comes
  from; where funds are real, it says that only this token on this network
  reaches the balance. `--wait` stays until money arrives, says how much and
  ends, and gives up after 15 minutes or the number given. `--json` is one
  line for a program. `--faucet`, on Tempo's test network only, asks Tempo's
  own faucet for test OUSD for the wallet and waits for it; it is never
  asked where funds are real. The command holds no key, asks for no
  passphrase, does not open the ledger, and pays, signs and sends nothing.
  The address is the signer's own answer and never a ledger's, so with no
  signer running it shows none. A balance that could not be read is said as
  not read, never as nothing. `--env` and `--profile` may be given more
  than once, one for each network.

  A refill is due when the wallet holds less than a level: the new setting
  **`ANCHOR_REFILL_BELOW`**, an amount in whole tokens (`0` for never), and
  without it five payments at the most the signed rule allows for one.

- **A low-balance alert.** With `ANCHOR_ALERT_WEBHOOK` set, the payment
  server and `@withanchor/fetch` send one alert, `wallet.low`, when a
  payment takes the wallet below that level. It is not sent again for the
  payments after it, and is sent again only once the wallet has been back
  at or above the level. No read of the chain was added for it: it uses the
  balance each payment already reads before it signs, and after a payment
  it says what is left as "about", the balance read less the amount paid.
  A balance that could not be read tells nobody. A program that runs once
  for each payment, as `withanchor fetch` does, tells of the crossing and
  not of a wallet that was already low when it started. See
  [What `init` makes](https://withanchor.dev/docs/init/#topping-up-the-wallet).

- **`status`, `send` and the payment server say when the signer has less
  room under a rule than the ledger shows.** Two things count what is spent
  under a rule. The ledger counts money that moved or may have, and stops
  counting a payment the chain shows to have failed. The signer counts
  every amount it signed for under the rule's id, for good. After payments
  that were signed for and then failed, the ledger showed room that the
  signer did not have: the next payment failed with "signer refused:
  amount would exceed the total budget" and was called safe to ask again.
  **`withanchor status`** now says that what it shows is the ledger's count
  and that the signer's decides. It names the payments that failed after
  the signer may have signed for them and what is left counting those, says
  when the signer has refused a payment for the rule's total, and then
  shows the command that signs a rule under a new id.
  **`withanchor send` and the payment server's `pay`** (and so
  `withanchor fetch` and the `fetch` wrapper) say that the signer refused
  by its own count, why the two counts differ, that asking again will be
  refused the same way, and that only a person can sign a rule. The state
  (`failed`) and `ask_again` (`safe`) are as they were; `reason`, `note`
  and `ask_again_note` are new words, and the ledger keeps the old ones.
  **Nothing about the signer changes**: what it counts, keeps and answers
  is as it was. It tells nobody its count, so `status` shows what the
  ledger can tell of it and not the signer's own number. A rule under a new
  id is a new total on top of what was signed for before; a new version of
  the same id makes no room unless its total is larger. See
  [Spending rules](https://withanchor.dev/docs/rules/#what-is-left).

- **Signing a rule for real funds, you type its total.** `withanchor policy
  create` shows both amounts in USDC and asks you to type the total before
  the passphrase. It suggests no answer, and a wrong one signs nothing. It
  knows a rule is for real funds by your settings, by `ANCHOR_NETWORK`, or
  by the wallet keystore beside the signing key; where none of them says, it
  says so and shows the amounts in USDC. A script that answers its prompts
  has one more to answer. Test networks are as before. See
  [A rule for real funds](https://withanchor.dev/docs/mainnet/#a-rule-for-real-funds).

- **One rule has one total over every network with real funds.** The engine
  counted a rule's total in one network's ledger only, and the signer always
  counted it over all. Now both count it over all, by the rule's `--id`. If
  you pay on two of these networks with one rule, its total is reached
  sooner than before: for a total on each, sign a rule for each with its own
  `--id`. An approval used on one of them is used on all. `status`,
  `approve`, the alerts for 50%, 80% and 100%, and the sentence that says
  what is left count the same way, and give no figure when another ledger
  cannot be read.

- **Real funds are refused on Tempo by a check of its own.** No Tempo
  network with real funds was ever on Anchor's list, and none is now. If one
  were, the MPP adapter and the signer would refuse it by name.

- **A rule may pay any seller.** `withanchor policy create --any-seller`
  signs a rule that names no seller: an agent can pay whatever address a
  paid URL names, over x402 or MPP. `--destination` is then not required.
  The rule's other limits are unchanged and the signer holds each of them
  as before: the most for one payment, the most in all, the end date
  and the amount above which a person approves. There is no default: a
  rule pays any seller only when it is asked for by name, and `create` says what that means in one sentence before it
  asks for the passphrase. A rule that lists its sellers means what it
  always did. In the rule file it is one new field, `anySeller`.
  **Under such a rule the total is the whole protection.** The signer signs
  an amount to an address and cannot tell a purchase from a plain transfer,
  so an agent that asks it directly can move what is left of the rule's
  total to any address. The signer says so when it starts, and marks every
  signature it gives under such a rule.
  **`withanchor send` still goes only to an address the rule lists**, and
  with none listed it goes nowhere. Under a rule that may pay any seller
  the command makes that check itself, before the signer is asked; the
  signer cannot. `sell refund` sends the same way, so a refund needs a
  rule that lists the buyer. `status`, `policy show` and the payment
  server's first lines say when a rule may pay any seller.
  **An older version refuses such a rule.** The signer of 0.1.0 and of
  0.2.0-beta.1 answers that `anySeller` is a field it does not know and
  signs nothing, and the payment server of either does not start with one.
  See [Spending rules](https://withanchor.dev/docs/rules/#any-seller).

- **On a Node that is too old, `withanchor` says so.** Started on a Node
  older than 22.18 it prints one sentence on standard error and exits with
  1, before anything else runs: `withanchor: this is Node 18.20.8, and
  Anchor needs Node 22.18 or newer; get it from https://nodejs.org and run
  this again`. Before, Node 18 and 16 stopped on a missing `parseEnv`, and
  Node 14 and 12 on a syntax error. **Node 20 and Node 22.0 to 22.17 are now
  refused too.** 0.2.0-beta.1 started on them, though it was never
  supported or tested there. On a Node older than 12.17 the error is still
  Node's own. The entry file `main.js` now only makes this check and then
  loads the command from `run.js` beside it.
- **The checks run on macOS too.** Every push and pull request now runs
  the tests, the build, the offline benchmark and the install check on
  macOS as well as on Linux and Windows, each on Node 22.18.0 and on the
  newest Node with long-term support. Until now Anchor was not tested on
  macOS.
- **Upgrading from 0.1.0 and from 0.2.0-beta.1 is checked.** Nothing is
  converted: the wallet with its two passphrases, the rule, the settings, the
  ledger, the signer's count and a seller's file and sales are used as they
  are. What was bought is not paid again, a payment left open is looked up
  and never sent again, and what was spent still counts. `npm run
  upgrade-check` installs both versions from npm, has them make all of that,
  and goes on with this one; every push runs it. **What you do:** stop the
  signer that is running, start it again with this version, and run
  `withanchor mcp install <tool>` once more, because an agent tool's entry
  names the version it starts. For a wallet with real funds, read the first
  entry above before you do. Settings for two networks and purchases over MPP
  are not part of that check.

## 0.2.0-beta.1 (2026-12-25), beta

A second beta, published under npm's `beta` tag: `npx @withanchor/cli@beta`
runs it, and `npx @withanchor/cli` still installs 0.1.0. It adds a lost
answer sent again, refunds, paying for a POST, and a second protocol, MPP,
in an eighth package, `@withanchor/mpp`, published after `x402` and before
`signer`. MPP is for Tempo's test network only: no Tempo network with real
funds is listed. The entries below are as they were written while the work
was done, so the first ones about MPP say it was tested offline only. Since
then two payments over MPP were made on Tempo's test network, on 25
December 2026, each of 0.01 test OUSD: one to Anchor's own seller
(`docs/evidence/mpp-sale.json`) and one to a seller made with the reference
SDK, `mppx` (`docs/evidence/mpp-mppx-seller.json`). Release notes:
`docs/releases/0.2.0-beta.1.md`.

- **Upgrade every program that opens a ledger before the first refund is
  recorded.** A refund adds lines an older Anchor does not know:
  `refund_sent` and `refunded` on a refused or cancelled sale that was paid
  anyway, in a sales ledger, and `refund` in a buyer's ledger. An older
  version stops with an error on a ledger that holds one; it does not
  misread it. The 0.2.0-beta.0 payment server will not start on a ledger in
  which a newer command has recorded a refund, until it is upgraded too.
- **A paid answer that was lost is sent again, free.** While there is room
  to keep one, Anchor's seller declares x402's `payment-identifier`
  extension in every 402. For a payment that carries an identifier it keeps
  the answer on its own disk, in `sales.answers` beside the sales ledger,
  before the facilitator is asked to settle. It keeps it for 24 hours, and
  sends it again at most five times to a buyer that asks with the same
  request and the same identifier. Asking again is never verified or
  settled, so it cannot charge. It is answered 409 for another request, 503
  while the sale is still being settled or confirmed, 410 when there is no
  answer to send any more, and 402 when no money moved. `redelivery` in the
  settings file sets the hours (`keepHours`, up to 168, or 0 to keep none)
  and the disk (`maxTotalBytes`). **Upgrading turns this on** for a file
  that does not mention it, and the kept answers are not encrypted. `sell
  earnings` and `sell receipt` show a sale delivered this way as delivered.
- **The buyer asks again by itself.** Each payment has an identifier made
  from a secret in the buyer's ledger, sent only to a seller that declares
  the extension. The payment server and `@withanchor/fetch` ask for an
  answer that did not arrive: at once, then after 1, 5, 15 and 60 minutes,
  and whenever the caller asks about that payment. Asking again signs
  nothing and pays nothing. A whole answer is kept beside a partial file,
  as `<reference>.complete.<ext>`. `pay` with no `intent_id`, within 24
  hours, asks for an earlier payment's lost answer before it buys again,
  and marks it `earlier_payment`. `withanchor fetch` prints an answer that
  comes this way before the command ends, and ends with exit 0, saying
  whether the chain has confirmed the payment; it ends with exit 3 only
  when the content is not here. In code, `anchor.kept(reference)` hands
  over the answer to a payment `fetch` threw about, once it has come. Run
  live once, on Base Sepolia through x402.org's facilitator: one purchase
  whose answer was cut off on its way (`docs/evidence/redelivery.json`).
  The payment server's own asking again, and the later tries of the
  schedule, have only run offline.
- **Thirty live purchases with process kills.** `npm run bench:kills`
  (`bench/live-kills.ts`) buys with `withanchor fetch` from Anchor's seller
  on Base Sepolia and kills the buyer's process or the seller's at a seeded
  moment, then counts from the chain. Run once: thirty transfers for thirty
  purchases, no duplicate, every purchase delivered
  (`docs/evidence/delivery-kills.json`). A seller killed after it asked
  for settlement sends the kept answer only once its confirmer has read
  the sale at a finalised block, 17 to 22 minutes later in that run.
- **Seventeen more live purchases with kills, after the two changes
  below.** The same harness on Base Sepolia, with a kill in every purchase:
  seventeen transfers for seventeen purchases, no duplicate, every purchase
  delivered (`docs/evidence/delivery-kills-rerun.json`). Two sellers killed
  after the facilitator had answered each sent the kept answer 17 seconds
  after the kill, on their own read. Four killed while the facilitator was
  being asked waited for the finalised read, and the buyer's command said
  the seller was still confirming. The seed was chosen to land kills
  there. `bench/live-kills.ts --check` is the harness's own check with
  no money in it, and the harness now reports what each seller kill left.
- **A buyer is told when a seller is still confirming, and when to ask
  again.** A seller may answer a request for a lost answer with 503 and a
  number of seconds. Until now the buyer's side kept nothing of that, and
  could only
  say "paid, and the content did not arrive". Now the `note` of `pay`, the
  error from `anchor.fetch` and the line `withanchor fetch` prints say that
  the seller is still confirming the payment, and when to ask again, as in
  "ask again in about a minute". The sentence is Anchor's own: only the
  seller's status and a whole number of seconds from 1 to 3600 are used,
  and none of its words. A 503 with no such number is told as "ask again
  later". Exit code 3 stays, no field is added to the `pay` answer, nothing
  about the payment changes, and the times at which the server asks again
  by itself are as they were. Tested offline; not yet run live.
- **A seller that was restarted answers a paid re-ask without the wait
  for a finalised block.** A proxy stopped after it wrote down the
  transaction the facilitator named, and before it read that transaction's
  receipt, answered every re-ask 503 until its confirmer had read the sale
  at a finalised block. Now it reads the receipt at the latest block when
  the buyer asks again, and sends the kept answer if the receipt shows the
  exact transfer. It is the read every sale gets before delivery, made
  later: nothing is sent before it, nothing is asked of the facilitator,
  and the confirmer still decides what the money did. A proxy stopped
  before the facilitator's answer was written knows no transaction, and
  still waits for the finalised read. Tested offline; not yet run live.
- **A POST paid for with real funds, once, and the by-hand client that
  made it.** `examples/mcp-client.ts`, the client `docs/mainnet.md` names
  for a payment by hand, takes an intent id and a file that holds a POST
  body: `node examples/mcp-client.ts <env file> <url> <max> [<intent id>
  [<body file>]]`. Run again under the same intent id, it pays nothing
  more. With it, on 24 December 2026, one search was bought from a seller
  that is not Anchor's: a POST, 0.007 USDC on Base, through the payment
  server and the signer, under a rule signed for that one payment
  (`docs/evidence/compatibility.json`). `fetch` still pays on a test
  network only.
- **A compatibility page, and the survey as a command.** The docs page
  "Compatibility" says what Anchor's buyer sends and signs, what its seller
  serves, and every seller and buyer it was run against, each with its
  date. `npm run survey` (`examples/survey`) reads Coinbase's public x402
  catalogue in full and counts the listings that fit what the buyer sends,
  with its method and its limits printed beside the tables. Read on 24
  December 2026: 52,656 distinct listings on 3,830 hosts, of which 51,689
  (98.2%) fit as listed, 24,302 with GET and 27,387 with POST
  (`docs/evidence/compatibility.json`). A listing that fits was not paid,
  and the page says which words about compatibility may be used.
- **Both directions against the official x402 packages, GET and POST.**
  A test file (`packages/seller/test/compatibility.test.ts`) has Anchor's
  buyer pay a seller built with `@x402/express`, and the official client
  pay Anchor's seller, for a GET and a POST each, and has a buyer that
  sends back none of the seller's extensions served. Live, on Base
  Sepolia through x402.org, each of the four was paid once, 0.01 test USDC
  each (`docs/evidence/compatibility.json`). The example scripts take a
  POST: `npm run pay -- --data '<JSON>'`, `npm run pay:official -- <url>
  --data '<JSON>'`, and the example seller has a POST route, `/ask`.
  Starting Anchor's seller no longer prints the official package's
  wildcard warning, once for each priced route, about a pattern no seller
  wrote.
- **Anchor's seller says how each route is called, and `sell check` tests
  it with the official client.** Every 402 answer of a priced route
  declares x402's `bazaar` extension: the route's method and, where the
  settings file names them, the schemas of its input and of its answer. A
  buyer reads it to send a POST where a POST is wanted. `inputSchema` and
  `outputSchema` are now paths of JSON Schema files in the settings file's
  folder, each at most 1,024 bytes without its spacing. **A seller whose
  file gives them as any other text does not start** until they name such
  files or are removed; before, they were read as text and not used. A
  schema is declared with the first of its own `examples`, and one that
  requires fields and gives no example with them is left out, which the
  start says. The body of a 402 answer now says the price, the network, the
  receiving address, the refund terms and how to pay, in plain words, for a
  caller with no x402 client; the terms a client signs stay in the header.
  `sell check` sends one unpaid request for each priced route to a running
  seller and hands each answer to the official x402 client (`@x402/core`
  and `@x402/evm`). A route passes when that client builds a payment for
  what the settings file says. It pays nothing, and `--url` checks the
  seller through whatever is in front of it. The 402 header of a route with
  no schema grows by about 600 bytes. **Upgrading turns the declaration
  on.** A facilitator that keeps a public catalogue, as Coinbase's does, may
  list a route that declares it once a payment for that route settles.
  Not built: a setting to leave it out, and the rest of a readiness check
  (response time, price against others, delivery rate).
- **`quote`, `pay`, `anchor.fetch` and the command line take a POST.** The
  payment server's `quote` and `pay` take `method`, `body` (text, sent as
  UTF-8) and `content_type`. `anchor.fetch` takes `method`, `body` (a
  string or bytes) and `contentType`. `withanchor quote` and `withanchor
  fetch` take `--method`, `--data`, `--data-file` and `--content-type`. A
  body is at most 65,536 bytes and is part of the purchase: one `intent_id`
  is for one URL, one method and one body. A paid POST whose answer was
  lost is asked for again, free, when the same body is given again; the
  payment server does not ask by itself, because it does not keep the body.
  `find` no longer marks a listing that is called with POST as
  `cannotBePaidYet`. `withanchor receipt --ask-seller` does not ask a
  seller about a POST payment. In `@withanchor/x402`, `redeliver` and
  `askSaleStatus` take a `call`. Nothing in `@withanchor/core` changed.
- **The engine and the x402 adapter pay for a POST.** `Engine.payIntent`
  takes `method: 'POST'`, a `body` of at most 65,536 bytes and a
  `contentType` (`application/json` unless given). It hashes the body and
  records the method and the SHA-256, never the body: the same URL with
  another body is another purchase, and a GET purchase keeps the intent id
  it had. The adapter asks the price and pays with the same method and
  body, and does not follow a redirect for a POST. A POST the rule wants a
  person's approval for is refused with the reason and nothing is signed,
  since an approval names a URL and not a body; `withanchor approve` and
  `status` leave such a payment alone. A payment for a POST in a ledger is
  never taken for a payment for the GET of the same URL. In
  `@withanchor/core`: `ResourceCall` is new, `SubmitRequest` gains `call`,
  `ProviderAdapter.quote` takes it as a second argument, and
  `PaymentRequest` gains `method` and `bodySha256`, written for a POST
  only. An adapter written before this sees a GET exactly as it did.
- **A seller that prices a GET and declares POST is not paid with a GET.**
  Some sellers ask for payment on a GET
  while their 402 answer declares, in the `bazaar` extension, that the URL
  is called with POST: a paid GET could buy nothing there. Of 120 hosts the
  public catalogue lists with POST, asked once each on 24 December, 52 asked
  for payment on a plain GET; 38 of those declared POST in that answer and
  5 a request body with no method. Both are now refused: `quote` answers
  `unsupported` with the reason and the declared `method`, and `pay`,
  `withanchor fetch` and `@withanchor/fetch` pay nothing, sign nothing and
  record nothing. A seller that declares GET or declares nothing is paid as
  before. `find` marks a listing with another method `cannotBePaidYet`.
  Asking again for an answer already paid for is not affected.
- **A buyer that has stopped waiting is not charged, and the buyer waits
  longer.** Before it asks for settlement, the seller's proxy cancels a
  sale whose buyer has closed the connection, and, on an `authorization`
  route, one with less than 35 seconds of validity left (402,
  `authorization_expires_too_soon`). An answer that cannot be sent because
  the buyer has gone is recorded `delivery_failed`, never `delivered`. The
  buyer now waits for a paid answer until its authorisation expires, not
  for 30 seconds; reading a price keeps 30 seconds. A `pay` to a seller
  that never answers now lasts about 60 seconds.
- **`sell refund <sale>` pays a buyer back, once.** It needs a person at a
  terminal, who types `refund`; no option, variable or input says yes for
  them. It refunds everything the sale received, to the address that paid,
  with `send` and every check `send` has, under the name `refund-<sale
  id>`. A refund file beside the sales ledger is on disk before anything is
  sent, and from then on the proxy answers a re-ask for that sale with 410
  `refunded`. When no signed rule allows the buyer's address, the command
  stops and prints the `policy create` line to run. `--sent <transaction>`
  records a refund made with another wallet and sends nothing; `--cancel`
  gives up a refund that was started and never sent. The proxy records a
  refund only after it has read the transfer on the chain at its finalised
  block: the exact amount, to that buyer, after the sale. `sell earnings`
  and `sell receipt` show a refund that is started and not confirmed.
- **The buyer's ledger records a refund once the chain shows it.** A seller's
  word is only a pointer. The buyer reads the chain itself, at its finalised
  block: exactly what was paid, to the address that paid, after the payment,
  in a transaction not recorded as another payment's refund. There are three
  ways to it. The payment server, already asking again for an answer that
  did not arrive, checks a refund the seller answers with. `receipt
  <payment> --ask-seller` asks an Anchor seller for the sale's status only:
  the seller sends no content and does not count it as sending the answer
  again, and a seller that is not Anchor's is not asked. `receipt <payment>
  --refund <transaction>` checks a transaction you name. The receipt says
  who sent the refund: the address that was paid, or another. A refund
  gives nothing back to the rule's budget or the hard caps. While a payment
  server holds the ledger, the receipt shows the refund and says it was not
  recorded.
  Partial refunds are a later decision. `docs/seller.md`, "A refund".
- **A new package, `@withanchor/mpp`.** It is the ground for paying an MPP
  seller on Tempo. It holds Tempo's test network,
  Moderato, paid in OUSD; the nonce and the two times of a payment, worked
  out from its reference and the time its intent was recorded; the
  attribution memo of a challenge; the one transaction a payment is made
  with, a single `transferWithMemo` built from checked values, in a form the
  seller pays the fee of and a form the wallet pays the fee of; and a reader
  that says who signed a transfer and refuses anything that is not one
  transfer. No network with real funds is listed.
- **The signer can sign one Tempo transaction, and only one kind.** A second
  request, `POST /v1/sign/tempo`, takes the values of one transfer (the
  recipient, the amount, a memo, a nonce and two times) and a signed rule.
  The signer makes the same checks as for an x402 authorisation, counts the
  signature in its journal first, and builds the transaction itself: one
  `transferWithMemo` of OUSD on Tempo's test network. When the seller pays
  the fee, that is a form which is no transaction until the seller adds its
  own signature. The request has no field for a call, call data, gas, a fee
  token or an access key, and the keystore signs no hash it is handed. `/v1/info` lists
  `tempo:42431` for a test keystore. A rule for USDC does not cover OUSD:
  paying on Tempo takes a rule whose asset is OUSD.
- **An MPP adapter, tested offline only.** `MppAdapter` in `@withanchor/mpp`
  pays a Tempo charge (`method="tempo"`, `intent="charge"`) whose fee the
  seller pays: it reads the challenge, has the signer sign one transfer,
  sends it as a credential, and afterwards finds the payment on the chain
  by the nonce its transaction carries. A receipt is recorded as what the
  seller said and decides nothing. After the credential is sent, any answer
  but a receipt leaves the payment `unknown`, and it is `failed` only once
  the chain's own time is past the transaction's deadline. A challenge it
  does not pay is refused before anything is signed: a split amount, a
  transaction the buyer broadcasts, an amount of zero.
  The tests run against a seller and a chain that are fakes, and a chaos
  run with kills (`npm run bench:mpp`) counts no duplicate transfer.
  Nothing has been paid through it on a real network.
- **The payment server, the fetch wrapper and the CLI can pay over MPP, on
  Tempo's test network only.** `ANCHOR_NETWORK=tempo-moderato` makes a
  server, `openAnchor` or `withanchor fetch` pay sellers over MPP, in OUSD,
  in place of x402. One server pays on one network, so over one of the two.
  The three tools are the same, and so are the rule, the ledger, the
  signer and recovery. A price over MPP carries `"protocol": "mpp"` and no
  `x402_version`. The rule's asset must be OUSD: a rule for USDC does not
  start a server on Tempo, and one rule cannot cover both, because a rule
  names one asset. `withanchor quote --network tempo-moderato` reads a
  price over MPP, and `status` and `receipt` read a Tempo ledger.
- **Over MPP, a seller that does not pay the network fee can be paid: the
  wallet pays it, and its ceiling is counted.** The signer's Tempo request
  gains one value, `form`: `sponsored` (the seller pays the fee, and what
  a request that names no form means) or `self-paid`. For `self-paid` the
  signer builds the same transfer with the fee token set to OUSD and the
  list's own gas limit and fee ceiling, and counts the value plus the most
  the fee can cost against the rule and the caps: 0.000576 OUSD on Tempo's
  test network. The price a quote returns for such a seller holds that
  ceiling and says so (`fee_ceiling`, and a line in `withanchor quote`),
  and that price is what the agent's maximum, the rule, a person's approval
  and the ledger all count. So for these payments the ledger's amount is
  the most that could leave the wallet, not the amount transferred; what
  the fee really cost is not recorded. A transaction of this form that is
  included and reverts costs the wallet its fee and pays nobody: recovery
  reads the receipt of the transaction it finds, and such a payment is
  `failed` at its deadline. Tested offline only; the chaos run meets every
  fault in both forms.
  `withanchor send`, `receipt --ask-seller` and `receipt --refund` are
  built for x402 and say so on a Tempo network. No Tempo network with real
  funds is listed, and the server would refuse one: its guards for real
  funds are written for the x402 networks. Tested against a seller and a
  chain that are fakes; nothing has been paid this way on a real network.
- **Over MPP, a payment is `failed` only after every block it could be in
  was read.** A log search that names no transaction is not proof: a node
  that is behind the payment's block, or that keeps no logs, answers one
  with an empty list and no error. So once the chain's time is past a
  payment's deadline, the adapter reads every block of the payment's
  window whole, by its number, and looks for the payment's transaction in
  them. The blocks must follow one another as one chain, and a block whose
  header says it holds transactions must come with them. If any of that
  cannot be read, the payment stays open. A payment the logs left out and
  the blocks hold is `completed`. A block time that is not in seconds is
  refused. On Tempo's test network a window is about 1,200 to 1,600 blocks,
  read 50 to a request in about 20 seconds; blocks that were read are kept
  in memory, so a read that was cut short is finished by the next one.
  Three smaller things: a seller's refusal is read for at most 4 KB and one
  second and its connection is then closed, so a body that never ends
  cannot fill the payment server's memory; a challenge with an empty
  `realm`, or any required value left empty, is not a challenge; and
  whatever goes wrong before a payment's credential is sent is a refusal,
  never `unknown`, since nothing can have moved.
  The packages `@withanchor/mcp`, `@withanchor/fetch` and `@withanchor/cli`
  now depend on `@withanchor/mpp`.
- **The seller's settings take `mpp`, and the seller can check an MPP
  credential. It sells nothing over MPP yet.** `"mpp": { "network":
  "tempo-moderato", "payTo": "0x..." }` in the seller's file names the
  Tempo network and the address to be paid at there; the address is never
  taken from `payTo`, and a test network and one with real funds are
  refused in one file. Every priced route then has its one price in both
  tokens. The seller package holds the challenge an MPP seller hands out,
  bound to its terms by one secret the proxy makes itself and never
  prints (`mpp-challenge.secret`), and the checks on a credential: its
  challenge is the proxy's own, unexpired and for the route's terms as they
  stand, and its transaction is exactly one transfer of the price to the
  seller, paying its own fee. The proxy does not hand out the challenge or
  take a credential yet. One thing changes for every seller now: an
  `Authorization` header of the `Payment` scheme, which holds a signed
  transaction, is never passed to the API. `docs/seller.md`, section 11.
- **The seller's proxy sells over MPP, in OUSD on Tempo's test network,
  beside x402 and from the same file. Shown offline only: no sale has been
  made on a network yet.** With `mpp` in the seller's file, a 402 carries
  x402's terms and an MPP challenge, or whichever of the two can be settled
  at that moment. The proxy sends the buyer's signed transaction to Tempo
  itself, once, exactly as it came; it builds nothing, signs nothing and
  holds no key. It delivers only after its own read of the receipt shows
  the transfer, and a timeout or an error after the send is `unknown`,
  with no fresh challenge to pay a second time under. MPP sales are kept in
  a sales ledger of their own (`sales-tempo-moderato.ledger.jsonl`), and
  the confirmer decides each from the chain at its finalised block. A
  restart at any point of a sale never sends the transaction again and
  never delivers twice. `sell earnings` reports the two ledgers apart and
  never adds USDC to OUSD, `sell receipt` finds a sale in either, and
  `sell refund` is for x402 sales only. Refunds and a lost answer sent
  again are not there for MPP sales, and nothing with real funds is
  listed.
- **`sell check` reads each route's MPP challenge too, and the seller is
  tested against the reference SDK in both directions.** For a seller with
  `mpp`, `sell check` holds each priced route's MPP challenge against the
  file (the price in OUSD, the token, the address, the chain, the buyer
  paying its own fee, not expired) and passes only when every priced route
  can be paid over both. It signs nothing for MPP. In the tests an `mppx`
  0.24.1 client pays Anchor's seller, and a transaction built with
  `@withanchor/mpp` pays an `mppx` server, both offline. `mppx` is a
  development dependency pinned to that one version; nothing published
  imports it.
- **The seller's MPP checks are stricter, after a review.** A transfer must
  carry MPP's attribution memo for the challenge it answers: a plain
  transfer, which could be offered to two proxies paid at one address, is
  refused. A challenge is good on the route and the method it was handed
  out for and on no other at the same price. Its `id` is compared as text,
  so another spelling of the same bytes is not a second challenge. A
  signature must end in 27 or 28. An x402 payment and an unpaid request no
  longer wait on a Tempo endpoint that hangs. An endpoint's error that is
  not a revert is answered 503, not "the transfer would fail".

## 0.2.0-beta.0 (2026-12-18), beta

A beta, published under npm's `beta` tag: `npx @withanchor/cli@beta` runs
it, and `npx @withanchor/cli` still installs 0.1.0. It adds selling, in a
seventh package, `@withanchor/seller`. Selling has been run on Base Sepolia,
and with real funds once, in a worked example
(`docs/evidence/social-sales.json`). Release notes:
`docs/releases/0.2.0-beta.0.md`.

- **Selling is released, as a beta.** `@withanchor/seller` is published
  with the others, after `fetch` and before `cli`, and the command line
  depends on it, so `npx @withanchor/cli@beta sell init` works from any
  folder. The seller quickstart ("Sell an API") no longer needs a clone of
  the repository: it shows a small API, `fact-api.mjs`, to save and run, and
  every command on it is `npx @withanchor/cli@beta`. It is marked Beta on
  the site. `sell <command> --help` explains the sell commands (it used to
  answer "unknown option"), and what `sell` prints for a person to run next
  names the beta while the command is one. The install check installs all
  seven packages from their tarballs and runs `sell init`, `sell init
  --help` and `sell start --help` from what it installed.
- **The facilitator's default is the network's, and Coinbase's is easy to
  set up.** With no facilitator named, a seller and `withanchor send` use
  x402.org's facilitator on Base Sepolia (no account; PayAI's Base Sepolia
  sender stopped settling on 11 December) and PayAI's where funds are real,
  as before. A failure never changes it, and nothing falls back to a second
  facilitator. A `seller.json` that says `"use": "payai"` keeps PayAI.
  `sell init` offers `x402org`, `coinbase` (with what it needs) and `payai`.
  With Coinbase's, `sell start` checks before it takes any request that
  `CDP_API_KEY_ID` and `CDP_API_KEY_SECRET` are set and that Coinbase's
  facilitator accepts them, with one read that pays nothing, and says what
  to fix if not; the key is never printed, logged or written. A new docs
  page, "Choosing a facilitator" (`/docs/facilitators/`), compares the
  three, says what each costs and needs, and sets up Coinbase's step by
  step. `docs/seller.md` no longer says `sell start` asks PayAI for its
  free credits: it never did. The x402 package exports
  `FACILITATOR_URLS` and `defaultFacilitatorFor`.
- **The seller, paid on Base Sepolia.** The seller proxy, in front of the
  sample API, was paid in test USDC by the official x402 client and by
  Anchor's own buyer through the signer. Each sale was confirmed at the
  finalised block and has a receipt (`docs/evidence/sales.json`). Both went
  through x402.org's facilitator: PayAI's Base Sepolia sender did not
  settle that day. The run found that the proxy's `anchor` extension in
  the 402 answer lacked the `info` object x402 version 2 extensions carry,
  and PayAI refused payments for it; it is fixed. `examples/official-client`
  (`npm run pay:official`) pays one request with the official client.
- **A quickstart for sellers, tested line by line.** The docs page "Sell
  an API" (`/docs/sell/`) takes an API with no price to a paid request on
  Base Sepolia through PayAI (x402.org's facilitator since the default
  changed, above): start the sample API, `sell init`, `sell
  start`, a buyer's wallet, rule, signer and one `fetch`, then `sell
  earnings` and `sell receipt`. It says where the earnings go (straight to
  the seller's own address; the proxy holds no key) and how to see them. A
  test reads the page's command lines and the answers it shows to `sell
  init`, runs every one in order in a clean folder, with stand-ins for the
  person, PayAI and the chain, and ends with one sale confirmed in the
  seller's ledger and a receipt for it. A command it does not know, or a
  question that no longer matches, fails it. The two words a reader puts in
  (their address, and the sale's id) are refused if left in, with nothing
  signed, written or paid.
- **The seller protects itself, by default.** The proxy behind `withanchor
  sell start` now has a rate limit per source (120 requests a minute, by
  the connection's address, or by `X-Forwarded-For` from a front server on
  the same machine; an IPv6 source is its /64), a rate limit per buyer
  address (60 new, well-signed payments a minute), a block list of buyer
  addresses, and a 30-second limit on a request arriving, beside the limits
  it already had on a request's size and on the API's time and answer. All
  are on by default and `sell init` writes them out; `sell start` says
  which are in force. A request they refuse is answered 429, 403, 413 or
  408 before the facilitator is asked anything and before a line is written
  to the sales ledger, and the payment it carried is not used. A payment
  the ledger already holds is refused before its signature is checked, so a
  replay is cheap: one payment sent a thousand times at once buys one
  delivery and one settlement. The API's time limit now covers the whole
  answer, and closes the connection at the limit. `docs/seller.md` section
  6, "Limits", says what each limit is, why it has its default, and what
  happens to a payment when the API is too slow.
- **Earnings and receipts, for sellers and buyers.** `withanchor sell
  earnings` totals what a seller earned by day (UTC) and by route, from the
  sales the chain confirmed at its finalised block and at the amount it
  showed, with refunds taken off. Sales still waiting for the chain, those a
  facilitator claimed and the chain does not show, and payments that arrived
  after a sale was cancelled are listed apart and never added in.
  `withanchor sell receipt <payment>` gives the receipt for one confirmed
  sale, by its id or its transaction: the seller, the buyer's address, what
  was bought, the amount, the time, the transaction, whether it was
  delivered and whether it was refunded, with the seller's refund terms.
  `withanchor receipt <payment>` gives the buyer the same from its own
  ledger. No receipt is made for a payment the ledger does not hold, or for
  one that was never paid; one not confirmed yet exits 3. These commands
  only read, and need none of the proxy's credentials.
  `docs/earnings.md` says how to move earnings to a safer wallet.
- **`send` where funds are real.** `withanchor send` now sends on a network
  with real funds, with the guards the payment server has there and taken
  from the same code: the ledger is the network's own, in the folder for
  real funds, and is not a setting; every registered ledger must be there
  and as long as recorded; the hard caps count one total across those
  networks, under one lock; the endpoint must be the right chain and
  readable at the finalised block before anything is signed; and what a run
  wrote is on record before it ends. A transfer there must have a name,
  `--intent`. The chain is read at the finalised block, minutes behind, so
  the first run usually ends with exit 3 and the second, with the same
  name, sends nothing and says what the chain shows. The first transfer
  of real funds, 0.01 USDC on Base through PayAI, is on record in
  `docs/evidence/transfers.json`.
- **`withanchor send <address> <amount>` sends tokens to an address, with
  nothing bought.** It runs under the signed rule and through the signer,
  like a purchase: the address must be on the rule's list, the amount within
  its limits, and above the rule's `approveAbove` a person approves first.
  `--label <text>` records what it is for (`transfer:<text>`; without it,
  `transfer`), and `--intent <name>` names it, so that one name is one
  transfer however often the command is run. It asks the chain before it
  ends: exit 0 is sent and confirmed, 1 is not sent, 3 is "the money moved
  or may have, do not send again". `--json` prints one line for a program.
  The payment server has no tool for it: an agent cannot send a transfer.
- **A transfer adapter, `TransferAdapter`, in `@withanchor/x402`.** It signs
  the same EIP-3009 authorisation a purchase does, with the same nonce,
  expiry and recovery (`Eip3009Adapter`, which both adapters now extend), and
  hands it once to a facilitator's `/settle`, with no seller. It follows no
  redirect, asks no second facilitator, and treats whatever the facilitator
  says as a report: only the chain makes a transfer `completed` or `failed`.
- **One setting for the facilitator, `ANCHOR_FACILITATOR_URL`.** Left out,
  it is PayAI (`https://facilitator.payai.network`). There is no automatic
  fallback. It must be `https`, with no user name, password or query; plain
  `http` is taken only for a facilitator on the same machine.
- **`approve` knows a transfer.** It says that nothing is bought, where it
  used to speak of a seller's price.

- **`init` writes your settings once, for every folder.** With no option,
  `withanchor init` writes the payment server's settings to the profile
  `test` in your own state folder (`payments/test/settings.env`), with the
  rule, its public key and the ledger named beside them. Nothing is written
  in the folder it is run in, except the ignore lines when that folder is a
  git project. `init --profile <name>` makes a profile of another name.
  `init --env <file>` writes the project files it always wrote, unchanged.
- **`policy create` writes the rule where the settings say.** It finds the
  settings as every command does, and takes `--env` and `--profile`. A
  folder that already has `.anchor/`, or no settings anywhere, keeps the
  rule in `.anchor/` as before. Beside a `./.env` that holds a wallet key
  it asks to be told where the rule goes.
- **`ledger check` with no file** checks the ledger the settings name.
- **`policy show` with no file** shows the rule the settings name, and checks
  its signature against the public key beside it.
- **SKILL.md works from any folder.** The person runs `init`, `policy create`
  and `signer` wherever they like; the agent adds the payment server from
  the folder it works in. The page, the README and the docs say where the
  settings, the rule and the ledger now are.
- **Settings are found the same way by every command, and from any
  folder.** `mcp`, `mcp install`, `status`, `alerts`, `pause`, `resume`,
  `approve` and `fetch` look for the payment server's settings in this
  order: the file named with `--env`; the profile named with the new
  `--profile <name>`; `./.env`, if it has `POLICY_FILE`; then the default
  profile, `payments/test/settings.env` in your own state folder. A `./.env`
  that is not the server's settings is passed over. One that holds a wallet
  key stops the search, as before. `mcp install --print` says which file it
  found and why, and `status` names the file it read.
- **Profiles.** A profile is a folder under `payments/` in your own state
  folder, with settings, a rule and a ledger of its own. `test` is the
  default and is refused if it names a network with real funds. No other
  profile is used unless it is named.
- **`mcp install` asks before real funds.** For settings that name a
  network with real funds, it writes the entry only after a person at the
  terminal types the network's name. With nobody at a terminal it writes
  nothing; `--print` still shows the entry.
- **One writer per ledger.** A ledger opened for writing holds a lock file
  beside it, `<ledger>.lock`, until it is closed, and a second writer is
  refused with `LedgerLocked`, which says which process has it. Reading
  takes no lock. A second payment server on the same ledger still starts:
  it answers `quote` and `read`, `pay` answers `not_paid` until the first
  has stopped, and then it takes the ledger over. `withanchor fetch` and
  `openAnchor` refuse with the message. A lock left behind by a writer that
  was killed is taken over on a test network when that process is certainly
  gone, and never where funds are real: there a person removes it. `init`
  adds `*.ledger.jsonl.lock*` to the ignore lines. `@withanchor/core`
  exports `LedgerLocked`, `LOCK_SUFFIX` and `LockHolder`.
- **A balance check before signing.** The x402 adapter reads the wallet's
  token balance before anything is signed. A wallet that holds less than the
  price is refused there, with what it holds and what was asked: the payment
  ends `failed`, nothing was signed and no money moved. A balance that
  cannot be read in time changes nothing. `ChainReader` has an optional
  `balanceOf`, and `X402Options` an optional `balanceTimeoutMs`.
- **`withanchor status`.** The rule in force, what is spent and left under
  it, payments that are open or waiting for approval, the signer and whether
  it is paused, what the wallet holds, and where alerts go. Reads only.
- **`withanchor pause` and `withanchor resume`.** A paused signer signs
  nothing, so no payment is made. Pausing needs no passphrase; resuming asks
  for the rule passphrase at a terminal. The signer has `POST /v1/pause` and
  `POST /v1/resume`, `/v1/info` says when it is paused, and a signer that is
  restarted starts paused. The pause file is not sealed: deleting it lets
  the next start be an unpaused one.
- **Alerts.** With `ANCHOR_ALERT_WEBHOOK` set, the payment server and
  `@withanchor/fetch` post a message to that webhook when a payment is
  refused, waits for approval, fails or is left unknown, and when spending
  passes 50%, 80% and 100% of the rule's total. Never in the path of a
  payment. `withanchor alerts test` sends one.
- The payment server's refusal to start beside a wallet key now names the
  signer command a person installed, `npx @withanchor/cli signer`, and not a
  script of this repository.
- The payment server tells an MCP client its own version. 0.1.0 said 0.0.1.
- Where funds are real, the refusal of `LEDGER_PATH` names the folder the
  ledger is kept in. It said "the root of the repository", which is wrong for
  a server installed from npm.

## 0.1.0 (2026-12-07)

The first release. Six packages, each version 0.1.0, all under the Apache
License 2.0: `@withanchor/core`, `@withanchor/x402`, `@withanchor/signer`,
`@withanchor/mcp`, `@withanchor/fetch` and `@withanchor/cli` (the
`withanchor` command).

### What it does

- **Pays at most once.** A payment is written to a ledger file before the
  provider is called, enters `submitting` at most once, and is never re-sent.
  A timeout or a crash after sending leaves it `unknown`, and only the
  provider or the chain settles it.
- **Finds out what happened.** Recovery asks the chain about every payment
  left open and sends nothing. On a network with real funds it reads at the
  finalised block.
- **Pays for an intent, retrying only after a proven failure.** A new payment
  for the same purchase is made only after the last one is `failed` on the
  chain's evidence, at most three in all, each its own ledger payment linked
  by an intent id, and every one counted against the rule and the caps.
- **Signed spending rules.** A developer signs a rule (recipient, amount per
  payment, total, dates, optional approval above an amount) with a key the
  payment process never holds.
- **A separate signer** holds the wallet key, sealed under a passphrase, and
  signs only what the developer's rule allows, counting what it signed in a
  journal of its own.
- **Hard caps** where funds are real: 0.10 USDC a payment and 2.00 USDC in
  total, across every network together. Constants, not settings.
- **x402** on Base Sepolia (test) and six networks with real funds (Base,
  Arbitrum One, Optimism, Avalanche, Polygon, Ethereum). A network with real
  funds is refused unless it is proven by a recorded payment through the
  signer, or `ALLOW_UNTESTED_NETWORKS=1` is set. Base is proven
  (`docs/evidence/base-mainnet.json`).
- **An MCP server** with three tools, `quote`, `pay` and `read` (a large
  paid response, back in pieces), for any agent that speaks MCP, and **a
  fetch wrapper** for plain code.
- **The `withanchor` command**: `init`, `policy create`, `signer`, `quote`
  (a price and its recipient, paying nothing), `fetch`, `approve`, `ledger
  check`, and `mcp`, which starts the MCP server for an
  agent tool, and `mcp install <tool>` adds it to an agent tool's
  configuration. Run as `npx @withanchor/cli <command>`.
- **A guide to paying with real funds**, `docs/mainnet.md`, whose steps
  that need no real money are run by a test.
- **Agent tool pages** in `docs/agents/`, each marked documented or
  verified. Claude Code is verified; the rest are documented.

### Known limits

See [the risks and limits](https://withanchor.dev/docs/limits/), which
`docs/risks.md` states in the same words. Not audited by anyone outside the
project.
