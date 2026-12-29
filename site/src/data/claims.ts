/**
 * The facts the landing page states, in one place. The site's tests check
 * each one against the repository: the benchmark against bench/ for seed 1,
 * the networks against packages/x402, and so on. Change a fact here only when
 * the code or the record it comes from has changed.
 */
export const claims = {
  /** The offline benchmark, seed 1: purchases per payer, and how many were paid twice. */
  benchmark: {
    purchases: 200,
    anchorPaidTwice: 0,
    retryingPaidTwice: 86,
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
   * The paid URL the page's commands use, so that they run as written:
   * Anchor's own test seller (examples/test-seller), which sells one short
   * answer for test money, over x402 on Base Sepolia and over MPP on Tempo
   * Moderato. Read with `withanchor quote` on 2026-12-29. `setup` pays it
   * too. If it moves or changes its price, this must change with it.
   */
  testSeller: {
    url: 'https://test.withanchor.dev/hello',
    price: '0.005',
    networks: ['base-sepolia', 'tempo-moderato'],
  },
  /**
   * Selling, as the seller section states it. The commands are those of the
   * docs pages about selling. That Anchor's seller has sold on the test
   * network is docs/evidence/sales.json.
   */
  selling: {
    commands: ['sell setup', 'sell setup --real-funds', 'sell earnings'],
    /** bench/seller-results.json, seed 1: buyers who paid and never got the answer. */
    benchmark: { purchases: 200, officialNeverDelivered: 80, anchorNeverDelivered: 0 },
    facilitators: { x402org: 'x402.org', payai: 'PayAI', coinbase: 'Coinbase' },
    defaultFacilitator: 'x402org',
  },
  /**
   * The second protocol, MPP, as "Where it stands today" states it: to pay
   * and to sell, on the one Tempo network packages/mpp lists, which is a test network. Anchor's buyer has paid
   * Anchor's seller over it once, as docs/evidence/mpp-sale.json records,
   * in test OUSD. If a Tempo network with real funds is ever listed, the
   * sentence on the page must change with it.
   */
  mpp: {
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
