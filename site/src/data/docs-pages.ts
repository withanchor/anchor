/**
 * The docs pages in sidebar order, read from the content collection, for
 * the Markdown copies and the llms files.
 */
import { getCollection } from 'astro:content';
import type { DocsPage } from './docs-markdown.ts';
import { sidebar } from './sidebar.ts';

/** The collection id a sidebar link is for: "/docs/" is "docs", "/docs/rules/" is "docs/rules". */
export const idOf = (link: string) => link.replace(/^\/|\/$/g, '');

export interface Group {
  label: string;
  pages: DocsPage[];
}

export async function docsInOrder(): Promise<Group[]> {
  const entries = new Map((await getCollection('docs')).map((entry) => [entry.id, entry]));
  return sidebar.map(({ label, items }) => ({
    label,
    pages: items.map(({ link }) => {
      const entry = entries.get(idOf(link));
      if (!entry) throw new Error(`the sidebar links to ${link}, and there is no such docs page`);
      return { id: entry.id, title: entry.data.title, description: entry.data.description, body: entry.body ?? '' };
    }),
  }));
}
