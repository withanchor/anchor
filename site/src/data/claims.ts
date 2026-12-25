/**
 * The facts the landing page states, in one place. The site's tests check
 * each one against the repository: the benchmark against bench/ for seed 1,
 * the caps against packages/core, and so on. Change a fact here only when
 * the code or the record it comes from has changed.
 */
export const claims = {
  /** The offline benchmark, seed 1: purchases per payer, and how many were paid twice. */
  benchmark: {
    purchases: 200,
    anchorPaidTwice: 0,
    retryingPaidTwice: 86,
  },
  /** The hard caps on real funds, in USDC, as packages/core sets them. */
  caps: {
    perPayment: '0.10',
    total: '2.00',
  },
  /** The first payment with real funds, as docs/evidence records it. */
  firstRealPayment: {
    amount: '0.005',
    asset: 'USDC',
    network: 'Base',
  },
  /** The tools the payment server gives an agent. */
  mcpTools: ['quote', 'pay', 'read'],
  /**
   * The paid URL the hero's commands use, so that they run as written: the
   * x402 project's own demo, on Base Sepolia, for test USDC. Read with
   * `withanchor quote` on 2026-12-08: 0.01 USDC to this address. If the
   * seller moves or changes its price, the hero's commands stop working and
   * this must change with it.
   */
  testSeller: {
    url: 'https://x402.org/protected',
    payTo: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
    price: '0.01',
    network: 'base-sepolia',
  },
  /**
   * Selling, as the seller section states it. The beta is the version in
   * packages/cli/package.json and docs/releases, under npm's `beta` tag.
   * Selling has been there since the day CHANGELOG.md dates its first beta
   * (`firstBeta`, `since`), and
   * the commands are those of the seller quickstart. The live sales are
   * those docs/evidence/sales.json records, on a test network only.
   */
  selling: {
    version: '0.2.0-beta.1',
    firstBeta: '0.2.0-beta.0',
    tag: 'beta',
    since: '18 December 2026',
    commands: ['sell init', 'sell start', 'sell earnings'],
    network: 'Base Sepolia',
    liveSales: 2,
    facilitators: { x402org: 'x402.org', payai: 'PayAI', coinbase: 'Coinbase' },
    defaultFacilitator: 'x402org',
  },
  /**
   * The second protocol, MPP, as "Where it stands today" states it: in the
   * beta since the version whose release notes name `@withanchor/mpp` as
   * new (`since`), to pay and to sell, on the one Tempo network
   * packages/mpp lists, which is a test network. Anchor's buyer has paid
   * Anchor's seller over it once, as docs/evidence/mpp-sale.json records,
   * in test OUSD. If a Tempo network with real funds is ever listed, the
   * sentence on the page must change with it.
   */
  mpp: {
    since: '0.2.0-beta.1',
    network: 'Tempo Moderato',
    networkName: 'tempo-moderato',
    token: 'OUSD',
    page: '/docs/mpp/',
    sellPage: '/docs/sell-mpp/',
  },
  /**
   * The worked example for sellers: a paid social-data API, as the docs page
   * /docs/example-social/ and the seller section state it. Its sales are
   * those docs/evidence/social-sales.json records. `network` is the one the
   * live site sells on, for real USDC since `liveSince`, as its 402 said
   * that day (the same file). `repo` is the address of
   * its code once that repository is public, and null until then: setting it
   * makes the tests ask the page to link it (one sentence on the page).
   */
  socialExample: {
    url: 'https://social.withanchor.dev',
    repo: 'https://github.com/withanchor/anchor-social' as string | null,
    page: '/docs/example-social/',
    price: '0.01',
    paidRoutes: 4,
    network: 'base-mainnet',
    liveSince: '21 December 2026',
    testSales: 2,
    realFundsSales: 1,
    realFundsNetwork: 'Base',
  },
} as const;
