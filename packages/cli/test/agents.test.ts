/**
 * The agent tool pages (docs/agents/), their support table, and the
 * evidence behind it. Same rule as the networks: nothing is called verified
 * on the strength of its documentation.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { AGENT_TOOLS, changeFor, cliVersion, npxCommand, serverCommand } from '@withanchor/cli';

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
 * The pages are written for this version, the one the quickstart installs.
 * While it is a beta, every command in them is `npx @withanchor/cli@beta`:
 * plain `npx @withanchor/cli` runs the latest release that is not a beta,
 * whose `mcp install` writes an entry for that release and does not look in
 * the state folder, which is where these pages say the settings are.
 */
const NPX = npxCommand();
/** The npm tag in `NPX`, if it has one. */
const TAG = NPX.split('@')[2];
/** The pages that show the command: the tool pages, and the two that lead to them. */
const SITE_PAGE = join(REPO, 'site', 'src', 'content', 'docs', 'agents.mdx');
const CLIENTS_PAGE = join(REPO, 'docs', 'mcp-clients.md');

test('the docs page on agents and docs/agents show the same support table', () => {
  assert.deepEqual(table(SITE_PAGE), rows);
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

test('the entry on each page is the one mcp install writes, at this version, and the command is the one that runs this version', () => {
  const command = serverCommand('/path/to/settings.env', false);
  assert.equal(command.args[1], `@withanchor/cli@${cliVersion()}`);
  for (const tool of AGENT_TOOLS) {
    const page = read(join(AGENTS, `${tool.id}.md`));
    const fence = tool.format === 'codex-toml' ? 'toml' : 'json';
    const expected = `\`\`\`${fence}\n${changeFor(tool, undefined, command).shown}\`\`\``;
    assert.ok(page.includes(expected), `${tool.id}.md does not show the entry mcp install writes:\n${expected}`);
    assert.ok(page.includes(`${NPX} mcp install ${tool.id} --print`), `${tool.id}.md does not show the command`);
  }
  // Every command shown anywhere in the pages, and in the two pages that lead to them, is this version's.
  const pages = [...readdirSync(AGENTS).map((file) => join(AGENTS, file)), SITE_PAGE, CLIENTS_PAGE];
  for (const path of pages) {
    const page = read(path);
    // A version or a tag after the package's name: this version, or the tag that installs it.
    for (const match of page.matchAll(/@withanchor\/cli@([0-9A-Za-z.-]+)/g)) assert.ok(match[1] === cliVersion() || match[1] === TAG, `${path}: @withanchor/cli@${match[1]}`);
    // And no command without one while this is a beta: that would run the older release.
    for (const match of page.matchAll(/npx (?:-y )?@withanchor\/cli (-{0,2}[a-z][a-z-]*)/g)) assert.equal(TAG, undefined, `${path}: ${match[0]} runs the release that is not a beta`);
  }
  // The site's page shows the same command for each tool it has a tab for, and says what the entry runs.
  const site = read(SITE_PAGE);
  const tabs = [...site.matchAll(/ mcp install ([a-z-]+) --print/g)].map((match) => match[1]!);
  assert.ok(tabs.length > 0);
  for (const id of tabs) {
    assert.ok(AGENT_TOOLS.some((tool) => tool.id === id), `the site shows mcp install ${id}, which does not exist`);
    assert.ok(site.includes(`${NPX} mcp install ${id} --print`), `the site's command for ${id}`);
  }
  assert.ok(site.includes(`\`npx -y @withanchor/cli@${cliVersion()} mcp --env\``), 'the site says what the entry runs');
  // While this is a beta, the pages say what plain npx would run instead.
  if (TAG !== undefined) for (const path of [join(AGENTS, 'README.md'), SITE_PAGE, CLIENTS_PAGE]) assert.match(read(path).replace(/\s+/g, ' '), /[Pp]lain `npx @withanchor\/cli` runs \d+\.\d+\.\d+/, path);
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
