/**
 * The link check: npm run check-links in site/, after npm run build.
 *
 * Offline it checks every link on the site and in the README whose target
 * it can know without the network (scripts/links.ts); the test suite runs
 * the same check. With --online it also asks every outside address, and
 * quotes the test seller the hero, the quickstart and SKILL.md pay, with
 * this repository's own command, to see that it still charges what
 * src/data/claims.ts says, on both test networks. That quote pays nothing.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { checkAll, REPO } from './links.ts';
import { claims } from '../src/data/claims.ts';

const online = process.argv.includes('--online');
const results = checkAll();
let failed = 0;

for (const { link, verdict } of results) {
  if (!verdict.ok) {
    failed++;
    console.log(`DEAD  ${link.from}: ${link.href}  (${verdict.why})`);
  }
}
const outside = [...new Set(results.filter((r) => r.verdict.ok && r.verdict.kind === 'outside').map((r) => r.link.href))];
console.log(`${results.length} links, ${failed} dead, ${outside.length} outside addresses${online ? '' : ' (not asked: run with --online)'}`);

if (online) {
  for (const url of outside) {
    // The test seller is asked below, as a payer asks it: a plain request is not what it answers.
    if (url === claims.testSeller.url) continue;
    // npm's web pages refuse scripts; its registry says whether the package is there.
    const npm = /^https:\/\/www\.npmjs\.com\/package\/(.+)$/.exec(url);
    const asked = npm ? `https://registry.npmjs.org/${npm[1]!.replace('/', '%2F')}` : url;
    try {
      const response = await fetch(asked, { redirect: 'follow', signal: AbortSignal.timeout(15000) });
      const fine = response.ok;
      if (!fine) failed++;
      console.log(`${fine ? 'ok  ' : 'DEAD'}  ${response.status}  ${url}${npm ? ' (asked the registry)' : ''}`);
    } catch (error) {
      failed++;
      console.log(`DEAD  ${url}  (${(error as Error).message})`);
    }
  }

  const { url, price, networks } = claims.testSeller;
  const quote = spawnSync(process.execPath, [join(REPO, 'packages', 'cli', 'src', 'main.ts'), 'quote', url], { encoding: 'utf8', timeout: 60000 });
  const said = `${quote.stdout}${quote.stderr}`;
  // Over MPP the wallet pays the network fee too, so the price for the seller is on a line of its own.
  const same = quote.status === 0 && networks.every((name) => said.includes(name)) && said.includes(`${price} USDC (`) && said.includes(`${price} OUSD to the seller`);
  if (!same) failed++;
  console.log(same ? `ok    the test seller still charges ${price}, on ${networks.join(' and ')}` : `CHANGED  the test seller: ${said.trim()}\n      claims.ts says ${price}, on ${networks.join(' and ')}: change it, the hero, the quickstart, the README and SKILL.md together`);
}

process.exit(failed === 0 ? 0 : 1);
