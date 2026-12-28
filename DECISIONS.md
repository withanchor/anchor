# Decisions for the 0.1.0 release

A record of what was decided on 7 December 2026, before the release, in the
words of that day. The step and task numbers are those of the release plan.
Since then the packages have been published, the repository made public and
withanchor.dev put up.

1. Name:            Anchor (decided 7 Dec)

   Affects the package names, the command name, the MCP server's name, the
   README and every doc, and lines 2 to 4. Another payments API for
   developers named Anchor already exists (getanchor.co). The name is not
   trademark-cleared. Two more clashes are already known: the Anchor
   framework for Solana (`anchor-lang`), and the npm package `anchor`, an
   unrelated validation library, which is what a bare `npx anchor` fetches
   today. A name is hard to change after publishing: npm package names stay
   taken, links and posts keep the old name, and a rename means new packages
   and deprecating the old ones. A different name here means task 0.3 runs.
   The nonce prefix `anchor/x402/v1/` stays as it is whatever is chosen.

2. npm scope:       @withanchor (decided 7 Dec)

   Affects every package name, every import between packages, the install
   command and the `npx` command (task 0A.3). On 7 Dec `@withanchor` had no
   packages on npm; that is not proof the scope is free, registering it
   (task 0.2) is. Hard to change after 0.1.0: a new scope means new
   packages, and the old ones can only be deprecated.

3. GitHub org:      withanchor (decided 7 Dec)

   Affects the repository URL in every package's metadata, the README's
   links, issue templates and private security reporting. GitHub redirects
   after a rename, but a published package keeps the URL it shipped with.
   On 7 Dec no GitHub user or organisation named `withanchor` existed.

4. Domain:          withanchor.dev (decided 7 Dec)

   Nothing in the release needs a website. It matters if the security
   contact (line 8) is an address on this domain, which then has to receive
   mail before step 4, and for links in docs and posts. A domain that lapses
   can be bought by someone else, along with its mail. Registered by the
   owner on 7 Dec.

5. Licence:         Apache-2.0 (decided 7 Dec)

   Already the licence field in every package. Task 2.4 adds `LICENSE` and
   `NOTICE`. A version that has shipped keeps the licence it shipped with,
   whatever later versions use.

6. Hard caps:       keep 0.10 per payment and 2.00 total (decided 7 Dec)

   Constants in `packages/core/src/caps.ts`, for USDC on every network with
   real funds, counted as one total across all of them. They set the most a
   bug can cost a user, the highest price a seller can be paid at, how much
   to fund the wallet with in step 1, and whether a ramp's minimum purchase
   fits (task 2.5). Every real payment in step 1, on every network in
   line 7, counts against the total. Lowering them later is easy. Raising
   them after release changes the risk users signed up for and has to be
   said plainly; raising them beyond this line is outside PLAN-3.

   27 December 2026: removed by the owner, from 0.2.0 on. The signed rule is
   the only limit.

7. Proven networks: Base (decided 7 Dec)

   Each network named here needs one recorded real payment through the
   signer in step 1, with its own stop for a go-ahead, a seller that accepts
   that network, the wallet funded on it, and the wait for finality. A
   network with no seller cannot be proven (task 1.3). Configured today with
   real funds: Base, Arbitrum One, Optimism, Avalanche, Polygon, Ethereum.
   Any not named here is refused by default after task 1.4. A network is
   easy to add in a later release once proven; hard to take away once users
   pay on it.

8. Security contact email: security@withanchor.dev (decided 7 Dec)

   Goes into `SECURITY.md`, which is public and stays in the history for
   good. Best an address that is not personal and that you can keep for
   years, for example one on the domain from line 4. GitHub's private
   vulnerability reporting, turned on in step 4, can be a second channel but
   should not be the only one.

9. Top-up command (task 2.5): skip it (decided 7 Dec)

   `withanchor fund` would open a ramp provider's page with the wallet address,
   network and USDC filled in, then wait for the balance. It handles no
   money. The release does not depend on it. Building it adds a stop to
   choose the first provider, and if a partner ID is ever set, the README
   must say top-ups pay the project a share. Skipping it now is easy to
   undo in a later release.
