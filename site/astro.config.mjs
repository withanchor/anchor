// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

export default defineConfig({
  site: 'https://withanchor.dev',
  trailingSlash: 'ignore',
  integrations: [
    starlight({
      title: 'Anchor',
      description: 'Anchor, the open-source payments engine: documentation.',
      logo: {
        light: './src/assets/anchor-wordmark-on-light.svg',
        dark: './src/assets/anchor-wordmark-on-dark.svg',
        replacesTitle: true,
      },
      favicon: '/favicon-32.png',
      social: [{ icon: 'github', label: 'GitHub', href: 'https://github.com/withanchor/anchor' }],
      customCss: ['./src/styles/fonts.css', './src/styles/tokens.css', './src/styles/starlight.css'],
      // The pages in reading order: what it is, how to start, how it works, then the reference.
      sidebar: [
        { label: 'Overview', link: '/docs/' },
        { label: 'Quickstart', link: '/docs/quickstart/' },
        { label: 'How it works', link: '/docs/how-it-works/' },
        { label: 'Spending rules', link: '/docs/rules/' },
        { label: 'The signer', link: '/docs/signer/' },
        { label: 'Agents', link: '/docs/agents/' },
        { label: 'Real funds', link: '/docs/mainnet/' },
        { label: 'Benchmark', link: '/docs/benchmark/' },
        { label: 'Risks and limits', link: '/docs/limits/' },
        { label: 'Reference', link: '/docs/reference/' },
        { label: 'Invariants', link: '/docs/invariants/' },
        { label: 'Design choices', link: '/docs/design/' },
      ],
      // No search index for now: Pagefind would add a script to every page.
      pagefind: false,
      lastUpdated: false,
    }),
  ],
});
