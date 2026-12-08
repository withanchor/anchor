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
      social: [{ icon: 'github', label: 'GitHub', href: 'https://github.com/withanchor/anchor' }],
      customCss: ['./src/styles/fonts.css', './src/styles/tokens.css', './src/styles/starlight.css'],
      // No search index for now: Pagefind would add a script to every page.
      pagefind: false,
      lastUpdated: false,
    }),
  ],
});
