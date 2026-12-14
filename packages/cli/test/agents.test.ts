/**
 * The agent tool pages (docs/agents/), their support table, and the
 * evidence behind it. Same rule as the networks: nothing is called verified
 * on the strength of its documentation.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { AGENT_TOOLS, changeFor, cliVersion, serverCommand } from '@withanchor/cli';

const REPO = join(import.meta.dirname, '..', '..', '..');
const AGENTS = join(REPO, 'docs', 'agents');
const read = (path: string) => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
const EVIDENCE = join(REPO, 'docs', 'evidence', 'agents.json');

interface Row {
  tool: string;
  page: string;
  install: string;
  status: string;
}

/** The support table in a file, with page links made relative to docs/agents. */
function table(path: string): Row[] {
  const text = read(path);
  const start = text.indexOf('| Tool | Page | `mcp install` | Status |');
  assert.ok(start >= 0, `${path} has no support table`);
  const lines = text.slice(start, text.indexOf('\n\n', start)).split('\n').slice(2);
  return lines.map((line) => {
    const [tool, page, install, status] = line.split('|').slice(1, -1).map((cell) => cell.trim());
    const link = /^\[[^\]]+\]\((?:docs\/agents\/|https:\/\/github\.com\/withanchor\/anchor\/blob\/main\/docs\/agents\/)?([a-z-]+\.md)\)$/.exec(page!);
    assert.ok(link, `${path}: "${page}" is not a link to a page`);
    return { tool: tool!, page: link[1]!, install: install!.replace(/`/g, ''), status: status! };
  });
}

const rows = table(join(AGENTS, 'README.md'));

/**
 * The version the pages are written for: this one, or, while this one is a
 * beta, the latest release that is not (the newest in the changelog). Plain
 * `npx @withanchor/cli` installs that one, so an agent tool set up from the
 * pages runs it, not the beta.
 */
function pagesVersion(): string {
  if (!cliVersion().includes('-')) return cliVersion();
  const released = /^## (\d+\.\d+\.\d+) /m.exec(read(join(REPO, 'CHANGELOG.md')));
  assert.ok(released, 'the changelog names a release that is not a beta');
  return released[1]!;
}

test('the docs page on agents and docs/agents show the same support table', () => {
  assert.deepEqual(table(join(REPO, 'site', 'src', 'content', 'docs', 'agents.mdx')), rows);
});

test('every page is in the table, and every row has its page', () => {
  const pages = readdirSync(AGENTS).filter((file) => file.endsWith('.md') && file !== 'README.md').sort();
  assert.deepEqual([...new Set(rows.map((row) => row.page))].sort(), pages);
  for (const tool of AGENT_TOOLS) {
    assert.ok(rows.some((row) => row.install === tool.id), `mcp install ${tool.id} has no row`);
    assert.ok(existsSync(join(AGENTS, `${tool.id}.md`)), `mcp install ${tool.id} has no page`);
  }
  for (const row of rows) {
    if (row.install === 'in code') continue;
    assert.ok(AGENT_TOOLS.some((tool) => tool.id === row.install), `${row.tool}: mcp install ${row.install} does not exist`);
  }
});

test('the entry on each page is the one mcp install writes, at the version the pages are for', () => {
  const written = serverCommand('/path/to/project/.env', false);
  assert.equal(written.args[1], `@withanchor/cli@${cliVersion()}`);
  // Installed from the beta, mcp install writes the beta; the pages show the release plain npx installs.
  const command = { ...written, args: written.args.map((arg) => (arg === `@withanchor/cli@${cliVersion()}` ? `@withanchor/cli@${pagesVersion()}` : arg)) };
  for (const tool of AGENT_TOOLS) {
    const page = read(join(AGENTS, `${tool.id}.md`));
    const fence = tool.format === 'codex-toml' ? 'toml' : 'json';
    const expected = `\`\`\`${fence}\n${changeFor(tool, undefined, command).shown}\`\`\``;
    assert.ok(page.includes(expected), `${tool.id}.md does not show the entry mcp install writes:\n${expected}`);
    assert.ok(page.includes(`npx @withanchor/cli mcp install ${tool.id} --print`), `${tool.id}.md does not show the command`);
  }
  // Every command shown anywhere in the pages is that version's.
  for (const file of readdirSync(AGENTS)) {
    for (const match of read(join(AGENTS, file)).matchAll(/@withanchor\/cli@([0-9A-Za-z.-]+)/g)) assert.equal(match[1], pagesVersion(), file);
  }
});

test('no page puts a setting, a key or a passphrase into a tool\'s configuration', () => {
  for (const file of readdirSync(AGENTS)) {
    const page = read(join(AGENTS, file));
    assert.doesNotMatch(page, /"env"\s*:|^\s*env\s*:|\[mcp_servers\.anchor\.env\]|environment"\s*:/m, file);
    assert.doesNotMatch(page, /EVM_PRIVATE_KEY|PASSPHRASE|0x[0-9a-fA-F]{64}/, file);
  }
});

test('each page says its status, the same as the table, and when its source was read', () => {
  for (const row of rows) {
    const page = read(join(AGENTS, row.page));
    assert.ok(page.includes(`Status: **${row.status}**`), `${row.page} does not say it is ${row.status}`);
    assert.match(page, /as read on \d{4}-\d{2}-\d{2}/, `${row.page} does not say when its source was read`);
    assert.match(page, /\]\(https:\/\/[^)]+\)/, `${row.page} does not link its source`);
  }
});

test('a tool is verified only with evidence of a real session, and evidence is only for verified tools', () => {
  const evidence = JSON.parse(read(EVIDENCE)) as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(evidence));
  for (const row of rows) assert.ok(row.status === 'verified' || row.status === 'documented', `${row.tool}: status "${row.status}"`);
  for (const row of rows.filter((r) => r.status === 'verified')) {
    const entry = evidence.find((e) => e.tool === row.tool);
    assert.ok(entry, `${row.tool} is called verified, but docs/evidence/agents.json has no entry for it`);
    for (const field of ['version', 'os', 'reference']) assert.ok(typeof entry[field] === 'string' && entry[field] !== '', `${row.tool}: no ${field}`);
    assert.match(String(entry.date), /^\d{4}-\d{2}-\d{2}$/, `${row.tool}: no date`);
    assert.deepEqual(entry.tools, ['quote', 'pay', 'read'], `${row.tool}: the tools it listed`);
    assert.equal(entry.network, 'base-sepolia', `${row.tool}: the payment was not on the test network`);
  }
  for (const entry of evidence) {
    const row = rows.find((r) => r.tool === entry.tool);
    assert.ok(row, `docs/evidence/agents.json names ${String(entry.tool)}, which is not in the table`);
    assert.equal(row.status, 'verified', `docs/evidence/agents.json has an entry for ${row.tool}, which is not called verified`);
  }
});
