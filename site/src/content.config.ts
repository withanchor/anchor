import { defineCollection } from 'astro:content';
import { docsLoader } from '@astrojs/starlight/loaders';
import { docsSchema } from '@astrojs/starlight/schema';

/**
 * The docs live in src/content/docs/ and are served under /docs/: a file
 * named quickstart.md becomes /docs/quickstart/, and index.md becomes /docs/.
 * The landing page at / is not part of this collection.
 */
function generateId({ entry, data }: { entry: string; data: Record<string, unknown> }): string {
  if (typeof data.slug === 'string') return data.slug;
  const path = entry
    .replace(/\.(md|mdx)$/, '')
    .replace(/(^|\/)index$/, '')
    .toLowerCase()
    .replace(/\s+/g, '-');
  return path ? `docs/${path}` : 'docs';
}

export const collections = {
  docs: defineCollection({ loader: docsLoader({ generateId }), schema: docsSchema() }),
};
