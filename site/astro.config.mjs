// @ts-check
import { readdir, rm } from 'node:fs/promises';
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import { iconTags, previewTags, sitemapTag } from './src/data/meta.ts';
import { sidebar } from './src/data/sidebar.ts';

/**
 * The site has one sitemap, /sitemap.xml (src/pages/sitemap.xml.ts), which
 * robots.txt names. Starlight adds the sitemap integration as well, which
 * writes sitemap-index.xml and sitemap-0.xml with the same pages; this removes
 * those two once the build is done, so that there is one list and not two.
 * @type {import('astro').AstroIntegration}
 */
const oneSitemap = {
  name: 'anchor-one-sitemap',
  hooks: {
    'astro:build:done': async ({ dir }) => {
      for (const name of await readdir(dir)) {
        if (/^sitemap-(index|\d+)\.xml$/.test(name)) await rm(new URL(name, dir));
      }
    },
  },
};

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
      favicon: '/favicon.svg',
      // The same preview image, icons and sitemap as the landing page (src/data/meta.ts).
      head: [...iconTags.filter(({ attrs }) => attrs.href !== '/favicon.svg'), sitemapTag, ...previewTags].map(({ tag, attrs }) => ({ tag, attrs: { ...attrs } })),
      // The version beside the wordmark, and Copy page and View as Markdown under each page's title.
      components: {
        SiteTitle: './src/components/docs/SiteTitle.astro',
        PageTitle: './src/components/docs/PageTitle.astro',
      },
      social: [{ icon: 'github', label: 'GitHub', href: 'https://github.com/withanchor/anchor' }],
      customCss: ['./src/styles/fonts.css', './src/styles/tokens.css', './src/styles/starlight.css'],
      // The pages in reading order, in groups (src/data/sidebar.ts).
      sidebar: sidebar.map(({ label, items }) => ({ label, items: items.map((item) => ({ ...item })) })),

      // No search index for now: Pagefind would add a script to every page.
      pagefind: false,
      lastUpdated: false,
      // The 404 page is the site's own (src/pages/404.astro), in the landing page's style.
      disable404Route: true,
    }),
    oneSitemap,
  ],
});
