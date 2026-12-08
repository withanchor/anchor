/**
 * What every page tells browsers, search engines and link previews beyond
 * its title and description: the preview image, the icons and the sitemap.
 * The landing layout (src/layouts/Base.astro) and the docs (astro.config.mjs,
 * through Starlight's head option) both read it from here.
 */
import { preview } from './preview.ts';

export const SITE_URL = 'https://withanchor.dev';

/** The tags for the link preview image, as Starlight's head option takes them. */
export const previewTags = [
  { tag: 'meta', attrs: { property: 'og:image', content: `${SITE_URL}/og.png` } },
  { tag: 'meta', attrs: { property: 'og:image:width', content: String(preview.width) } },
  { tag: 'meta', attrs: { property: 'og:image:height', content: String(preview.height) } },
  { tag: 'meta', attrs: { property: 'og:image:alt', content: preview.alt } },
  { tag: 'meta', attrs: { name: 'twitter:image', content: `${SITE_URL}/og.png` } },
  { tag: 'meta', attrs: { name: 'twitter:image:alt', content: preview.alt } },
] as const;

/** The icons: the mark as SVG, a 32px PNG for browsers without SVG icons, and the home-screen icon. */
export const iconTags = [
  { tag: 'link', attrs: { rel: 'icon', href: '/favicon.svg', type: 'image/svg+xml' } },
  { tag: 'link', attrs: { rel: 'icon', href: '/favicon-32.png', type: 'image/png', sizes: '32x32' } },
  { tag: 'link', attrs: { rel: 'apple-touch-icon', href: '/apple-touch-icon.png' } },
] as const;

/** The one sitemap, written by src/pages/sitemap.xml.ts. */
export const sitemapTag = { tag: 'link', attrs: { rel: 'sitemap', href: '/sitemap.xml' } } as const;
