/**
 * A small static server for the built site, for the browser tests:
 * node scripts/serve.ts <port>. It serves dist/ as a static host would:
 * /docs/ is /docs/index.html, /docs/quickstart is /docs/quickstart/index.html,
 * and anything not found gets 404.html with status 404.
 */
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';

const DIST = join(import.meta.dirname, '..', 'dist');
const PORT = Number(process.argv[2] ?? 4329);

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon',
};

async function find(pathname: string): Promise<string | null> {
  const path = normalize(join(DIST, decodeURIComponent(pathname)));
  if (path !== DIST && !path.startsWith(DIST + sep)) return null;
  for (const candidate of [path, join(path, 'index.html'), `${path}.html`]) {
    const info = await stat(candidate).catch(() => null);
    if (info?.isFile()) return candidate;
  }
  return null;
}

createServer(async (request, response) => {
  const { pathname } = new URL(request.url ?? '/', 'http://localhost');
  const file = await find(pathname);
  const status = file ? 200 : 404;
  const served = file ?? join(DIST, '404.html');
  const body = await readFile(served).catch(() => Buffer.from('Not found'));
  response.writeHead(status, { 'content-type': TYPES[extname(served)] ?? 'application/octet-stream' });
  response.end(body);
}).listen(PORT, () => console.log(`serving ${DIST} on http://localhost:${PORT}`));
