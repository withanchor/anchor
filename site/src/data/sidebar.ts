import { NEW_BADGE, NEW_GROUP, NEW_PAGES } from './whats-new.ts';

/** The pages, in groups. */
const pages = [
  {
    label: "Start here",
    items: [
      {
        label: "Overview",
        link: "/docs/"
      },
      {
        label: "Quickstart",
        link: "/docs/quickstart/"
      },
      {
        label: "Agents",
        link: "/docs/agents/"
      },
      {
        label: "What setup makes",
        link: "/docs/setup/"
      },
      {
        label: "Two test networks",
        link: "/docs/two-networks/"
      },
      {
        label: "Sell an API",
        link: "/docs/sell/"
      },
      {
        label: "Example: a paid social-data API",
        link: "/docs/example-social/"
      },
      {
        label: "Choosing a facilitator",
        link: "/docs/facilitators/"
      },
      {
        label: "Where it stands",
        link: "/docs/status/"
      }
    ]
  },
  {
    label: "How it works",
    items: [
      {
        label: "The flow",
        link: "/docs/how-it-works/"
      },
      {
        label: "One purchase, many attempts",
        link: "/docs/attempts/"
      },
      {
        label: "The x402 adapter",
        link: "/docs/x402/"
      },
      {
        // A test network only: no Tempo network with real funds is on the list.
        label: "The MPP adapter",
        link: "/docs/mpp/"
      },
      {
        label: "Invariants",
        link: "/docs/invariants/"
      },
      {
        label: "What the tests prove",
        link: "/docs/tests/"
      },
      {
        label: "Design choices",
        link: "/docs/design/"
      }
    ]
  },
  {
    label: "Rules and keys",
    items: [
      {
        label: "Spending rules",
        link: "/docs/rules/"
      },
      {
        label: "Changing a rule",
        link: "/docs/change-rule/"
      },
      {
        label: "Approval above an amount",
        link: "/docs/approval/"
      },
      {
        label: "The signer",
        link: "/docs/signer/"
      }
    ]
  },
  {
    label: "Paying",
    items: [
      {
        label: "The payment server",
        link: "/docs/payment-server/"
      },
      {
        label: "Paid responses",
        link: "/docs/responses/"
      },
      {
        label: "From plain code",
        link: "/docs/from-code/"
      }
    ]
  },
  {
    // What a seller reads after the quickstart, "Sell an API", in the first group.
    label: "Selling",
    items: [
      {
        label: "What sell setup asks and does",
        link: "/docs/sell-setup/"
      },
      {
        label: "On a server of your own",
        link: "/docs/sell-deploy/"
      },
      {
        label: "Selling for real money",
        link: "/docs/sell-real-funds/"
      },
      {
        label: "Prices and the order of work",
        link: "/docs/sell-pricing/"
      },
      {
        label: "A lost answer, sent again",
        link: "/docs/sell-redelivery/"
      },
      {
        label: "Refunds",
        link: "/docs/sell-refunds/"
      },
      {
        label: "Earnings and moving them",
        link: "/docs/sell-earnings/"
      },
      {
        label: "Selling over MPP",
        link: "/docs/sell-mpp/"
      },
      {
        label: "The seller's limits",
        link: "/docs/sell-limits/"
      }
    ]
  },
  {
    label: "Real funds",
    items: [
      {
        label: "Paying with real funds",
        link: "/docs/mainnet/"
      },
      {
        label: "What limits real funds",
        link: "/docs/caps/"
      },
      {
        label: "Finalised reads",
        link: "/docs/finality/"
      },
      {
        label: "The lock and the registry",
        link: "/docs/lock/"
      },
      {
        label: "Their own files",
        link: "/docs/real-funds-files/"
      }
    ]
  },
  {
    // What `setup` and `sell setup` do in one run, one command at a time. Nobody begins here.
    label: "Step by step, by hand",
    items: [
      {
        label: "What init makes",
        link: "/docs/init/"
      },
      {
        label: "With a seller of your own",
        link: "/docs/own-seller/"
      },
      {
        label: "Selling by hand",
        link: "/docs/sell-by-hand/"
      }
    ]
  },
  {
    label: "Trust",
    items: [
      {
        label: "Risks",
        link: "/docs/limits/"
      },
      {
        label: "Where the promise stops",
        link: "/docs/promise/"
      },
      {
        label: "What has been run",
        link: "/docs/what-has-run/"
      },
      {
        label: "Compatibility",
        link: "/docs/compatibility/"
      },
      {
        label: "Compatibility over MPP",
        link: "/docs/mpp-compatibility/"
      },
      {
        label: "Signer and machine limits",
        link: "/docs/signer-limits/"
      },
      {
        label: "Other limits",
        link: "/docs/known-limits/"
      },
      {
        label: "Benchmark",
        link: "/docs/benchmark/"
      },
      {
        label: "Live runs",
        link: "/docs/live-runs/"
      }
    ]
  },
  {
    label: "Reference",
    items: [
      {
        label: "Commands",
        link: "/docs/reference/"
      },
      {
        label: "Repository layout",
        link: "/docs/layout/"
      },
      {
        label: "Names and publishing",
        link: "/docs/naming/"
      },
      {
        label: "Security and licence",
        link: "/docs/security/"
      },
      {
        label: "Contribute",
        link: "/docs/contribute/"
      }
    ]
  }
] as const;

/**
 * The docs' sidebar: the pages in reading order, in groups: start,
 * understand, use (paying, then selling, then real funds), the parts by
 * hand, then trust and the reference.
 * astro.config.mjs gives it to Starlight, and /llms.txt and /llms-full.txt
 * list the pages in the same order. A test checks that every docs page is in
 * it once and that it names no other.
 */
export const sidebar = pages.map(({ label, items }) => ({
  label,
  // What is new in this release has a tag (whats-new.ts).
  ...(label === NEW_GROUP ? { badge: NEW_BADGE } : {}),
  items: items.map((item) => ({ ...item, ...(NEW_PAGES.includes(item.link) ? { badge: NEW_BADGE } : {}) })),
}));
