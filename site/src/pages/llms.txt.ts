/**
 * /llms.txt: what Anchor is, and every docs page in sidebar order, with a
 * line about each and the address of its Markdown copy. The format is the
 * one proposed at llmstxt.org.
 */
import type { APIRoute } from 'astro';
import { SITE_URL } from '../data/meta.ts';
import { markdownPath } from '../data/docs-markdown.ts';
import { docsInOrder } from '../data/docs-pages.ts';

export const GET: APIRoute = async () => {
  const groups = await docsInOrder();
  const sections = groups.map(
    ({ label, pages }) => `## ${label}\n\n${pages.map((page) => `- [${page.title}](${SITE_URL}${markdownPath(page.id)})${page.description ? `: ${page.description}` : ''}`).join('\n')}`,
  );
  const text = [
    '# Anchor',
    '> Anchor, the open-source payments engine: signed spending rules, a record of every payment that survives a crash, and recovery that never pays twice. It lets code and AI agents pay for APIs and services in stablecoins, inside limits a person signs.',
    `To set up an agent with Anchor, follow ${SITE_URL}/SKILL.md. All of these pages in one file: ${SITE_URL}/llms-full.txt`,
    ...sections,
  ].join('\n\n');
  return new Response(`${text}\n`, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
};
