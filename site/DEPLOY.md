# Deploying withanchor.dev

The site is static: the landing page at `/`, the docs under `/docs/`, and
`SKILL.md`, `llms.txt`, `llms-full.txt`, `robots.txt` and `sitemap.xml` at
the root. It is deployed on Vercel. Nothing here deploys it: the owner
does, and connects the domain.

## Vercel settings

| Setting | Value |
|---|---|
| Root Directory | `site` |
| Framework Preset | Astro (Vercel detects it) |
| Install Command | the default, `npm install`. `site/package-lock.json` pins every version |
| Build Command | `npm run build` |
| Output Directory | `dist` |
| Node.js Version | 22.x (the site needs 22.18 or newer) |
| Include files outside the root directory in the Build Step | On, which is the default. The build reads `packages/cli/package.json` for the version it shows |
| Environment Variables | None. Do not set `ANCHOR_SITE_OFFLINE`: the tests set it so as not to fetch the version and the star count |

`site/vercel.json` adds three headers, and nothing else: `SKILL.md` and
each page's Markdown copy (`/docs/<page>.md`) are sent as plain text, so a
browser shows them, and the files under `/_astro/`, whose names carry a hash
of their content, are kept by browsers for a year.

Then, under the project's Domains, add `withanchor.dev`.

## Build report

Built on 8 December 2026 from commit `8a18b3f` (the site is as it was at
`3f0fc46`), with the badges fetched live as Vercel will.

- `npm run build` takes about 30 seconds and writes 137 files, 2.3 MB in
  all. Most of that is the fonts, in two formats and several character
  sets; a browser fetches only the WOFF2 files for the characters on the page.
- The same build from a clean copy of `site/` plus `packages/cli/package.json`
  alone, installed with `npm ci` from the lockfile, gives the same 137 files.
- The landing page: 37.7 KB of HTML, 8.5 KB compressed. Everything it
  loads comes to 182 KiB in 12 requests, all from the site itself.

Lighthouse 13.7.0 on the landing page, in headless Chrome, served from
`dist/` by `scripts/serve.ts`:

| | Performance | Accessibility | Best practices | SEO |
|---|---|---|---|---|
| Desktop | 100 | 100 | 100 | 100 |
| Mobile (Lighthouse's slow 4G and slow phone) | 98 | 100 | 100 | 100 |

| | First and largest paint | Total blocking time | Layout shift |
|---|---|---|---|
| Desktop | 0.3 s | 0 ms | 0.009 |
| Mobile | 1.2 s | 160 ms | 0.009 |

What Lighthouse still notes, none of it counted in the scores above:

- Caching and document latency: the local server sends no compression and
  no cache headers. Vercel compresses every response, and `vercel.json`
  caches the hashed files.
- About 27 KiB of the CSS is not used on the landing page: it is the code
  blocks' styling, shared with the docs.
- Back and forward cache: one reason given, which comes from the test
  server and should be looked at again on the deployed site.

## Check after the first deploy

- `https://withanchor.dev/SKILL.md` and `https://withanchor.dev/docs/quickstart.md` show as plain text.
- `https://withanchor.dev/llms.txt`, `/sitemap.xml` and `/robots.txt` open.
- A wrong address, such as `https://withanchor.dev/docs/nowhere/`, shows the 404 page with status 404.
- A link to `https://withanchor.dev/` pasted into a chat shows the preview image.
- From `site/`, the link check against the live web:

```bash
npm run check-links -- --online
```

## Still open on the page

No text on the landing page is a placeholder. These are the things the
owner may still want to change:

- **The hero shows no star count yet.** The count is read from GitHub at
  build time and left out while it is 0. The first build after the
  repository has a star shows "★ 1 on GitHub". Vercel does not rebuild when
  the count changes, so the number on the page is the one from the last
  deploy.
- **Codex's tile is a terminal prompt, not OpenAI's mark.** Simple Icons does
  not carry it. With the file, it goes in `src/assets/agents/` with a line in
  `SOURCES.md`.
- **The exchange in "Works with the agent you already use" is an
  illustration**, not a recorded session. Its price, 0.005 USDC, is the
  amount of the first real-funds payment, but it is written into
  `src/components/landing/Agents.astro` and not read from
  `src/data/claims.ts`, so nothing checks that the two stay the same.
- **Everything that names withanchor.dev waits for the domain:** the hero's
  "set up https://withanchor.dev/SKILL.md", the preview image, the canonical
  addresses, and the README's links into the docs.
