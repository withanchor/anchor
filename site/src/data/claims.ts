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
} as const;
