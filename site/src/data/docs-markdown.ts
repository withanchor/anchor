/**
 * A docs page as plain Markdown, for agents and for anyone who copies it:
 * what /docs/<page>.md, /llms-full.txt and the "Copy page" button give.
 *
 * The pages are written in Markdown with a few of Starlight's components
 * (steps, tabs, cards, asides). Those are turned back into plain Markdown
 * here: steps into a numbered list, tabs into a bold label over each tab,
 * cards into a list of links, asides into quotes. Links into the site are
 * made whole, so that the text works wherever it is pasted.
 */
import { SITE_URL } from './meta.ts';

export interface DocsPage {
  /** The collection id: "docs" for the overview, "docs/quickstart" for the others. */
  id: string;
  title: string;
  description?: string;
  /** The page's source, without its frontmatter. */
  body: string;
}

/** The address of a page on the site, with its trailing slash. */
export const pageUrl = (id: string) => `${SITE_URL}/${id}/`;
/** The address of a page's Markdown copy: /docs/index.md for the overview, /docs/<page>.md for the others. */
export const markdownPath = (id: string) => `/${id === 'docs' ? 'docs/index' : id}.md`;

const attribute = (tag: string, name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1] ?? '';

/** The body as plain Markdown, with no component and no address that only works on the site. */
export function plainBody(body: string): string {
  const out: string[] = [];
  let quote = false;
  // Inside a code block every line is the reader's to copy: none is a component, and an import there is part of the example.
  let code = false;
  for (const raw of body.replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.trimEnd();
    const bare = line.trim();
    if (/^(```|~~~)/.test(bare)) code = !code;
    else if (code) {
      out.push(quote ? (line ? `> ${line}` : '>') : line);
      continue;
    }
    if (!code && /^import .* from '[^']+';$/.test(bare)) continue;
    if (/^<\/?(Steps|Tabs|CardGrid)\b[^>]*>$/.test(bare) || bare === '</TabItem>') continue;
    const tag = /^<span class="new-tag">([^<]+)<\/span>$/.exec(bare);
    if (tag) {
      out.push(`**${tag[1]}**`);
      continue;
    }
    const tab = /^<TabItem\b[^>]*>$/.exec(bare);
    if (tab) {
      out.push(`**${attribute(bare, 'label')}**`);
      continue;
    }
    if (/^<LinkCard\b.*\/>$/.test(bare)) {
      const description = attribute(bare, 'description');
      out.push(`- [${attribute(bare, 'title')}](${attribute(bare, 'href')})${description ? `: ${description}` : ''}`);
      continue;
    }
    // An aside, written as a component or as a :::note block, becomes a quote with its title in bold.
    const aside = /^<Aside\b[^>]*>$/.exec(bare) ?? /^:::(note|tip|caution|danger)(?:\[(.*)\])?$/.exec(bare);
    if (aside) {
      const title = bare.startsWith('<') ? attribute(bare, 'title') || attribute(bare, 'type') : aside[2] || aside[1]!;
      out.push(`> **${title.charAt(0).toUpperCase()}${title.slice(1)}**`, '>');
      quote = true;
      continue;
    }
    if (quote && (bare === '</Aside>' || bare === ':::')) {
      quote = false;
      continue;
    }
    out.push(quote ? (line ? `> ${line}` : '>') : line);
  }
  return out
    .join('\n')
    .replace(/\]\(\//g, `](${SITE_URL}/`)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The whole page: its title, what it is about, the body, and where it lives. */
export function pageMarkdown(page: DocsPage): string {
  const lead = page.description ? `> ${page.description}\n\n` : '';
  return `# ${page.title}\n\n${lead}${plainBody(page.body)}\n\n---\n\nFrom ${pageUrl(page.id)}. Every page: ${SITE_URL}/llms.txt\n`;
}
