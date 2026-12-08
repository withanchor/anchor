/**
 * The sitemap at /sitemap.xml: the landing page and every docs page, one
 * file. Starlight would write its own (sitemap-index.xml and sitemap-0.xml);
 * astro.config.mjs turns that off, so that there is only this one.
 */
import type { APIRoute } from 'astro';
import { getCollection } from 'astro:content';
import { SITE_URL } from '../data/meta.ts';

export const GET: APIRoute = async () => {
  const docs = await getCollection('docs');
  const paths = ['/', ...docs.map(({ id }) => `/${id}/`).sort()];
  const urls = paths.map((path) => `  <url><loc>${new URL(path, SITE_URL).href}</loc></url>`).join('\n');
  const body = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
  return new Response(body, { headers: { 'Content-Type': 'application/xml; charset=utf-8' } });
};
