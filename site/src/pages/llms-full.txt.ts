/**
 * /llms-full.txt: every docs page, as plain Markdown, in sidebar order, in
 * one file.
 */
import type { APIRoute } from 'astro';
import { pageMarkdown } from '../data/docs-markdown.ts';
import { docsInOrder } from '../data/docs-pages.ts';

export const GET: APIRoute = async () => {
  const pages = (await docsInOrder()).flatMap((group) => group.pages);
  return new Response(pages.map(pageMarkdown).join('\n'), { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
};
