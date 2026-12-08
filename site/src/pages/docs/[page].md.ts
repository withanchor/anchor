/**
 * Every docs page as plain Markdown: /docs/index.md for the overview,
 * /docs/<page>.md for the others. For agents, and for "Copy page".
 */
import type { APIRoute, GetStaticPaths } from 'astro';
import { pageMarkdown, markdownPath, type DocsPage } from '../../data/docs-markdown.ts';
import { docsInOrder } from '../../data/docs-pages.ts';

export const getStaticPaths = (async () => {
  const pages = (await docsInOrder()).flatMap((group) => group.pages);
  return pages.map((page) => ({ params: { page: markdownPath(page.id).slice('/docs/'.length, -'.md'.length) }, props: { page } }));
}) satisfies GetStaticPaths;

export const GET: APIRoute = ({ props }) =>
  new Response(pageMarkdown((props as { page: DocsPage }).page), { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
