/**
 * What the link preview image says (public/og.png). scripts/preview-image.ts
 * draws it from this, and the tests check it against the landing page's
 * headline and the benchmark's numbers. Change it here, then run
 * `npm run preview-image` to draw it again.
 */
import { claims } from './claims.ts';

const { anchorPaidTwice, retryingPaidTwice } = claims.benchmark;

export const preview = {
  /** The landing page's headline, as its h1 says it. */
  headline: 'Payments for AI agents and apps',
  /** The benchmark, in one line. */
  stat: `${anchorPaidTwice} paid twice, against ${retryingPaidTwice}, under injected faults`,
  /** What a screen reader is told the image shows. */
  alt: `Anchor. Payments for AI agents and apps. ${anchorPaidTwice} paid twice, against ${retryingPaidTwice}, under injected faults.`,
  width: 1200,
  height: 630,
} as const;
