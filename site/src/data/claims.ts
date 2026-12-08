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
} as const;
