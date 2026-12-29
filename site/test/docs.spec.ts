/**
 * The docs in a browser: "Copy page" copies the page's Markdown, the agent
 * tabs switch, the version shows, and the pages with steps, tabs, cards and
 * asides hold to the same accessibility bar as the landing page.
 */
import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

test('Copy page puts the page\'s Markdown on the clipboard, and says so', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/docs/quickstart/');
  // Found by what it does, not by its name: the name changes to "Copied".
  const button = page.locator('[data-copy-page]');
  await expect(button).toHaveAccessibleName('Copy page');
  await button.click();
  await expect(button).toHaveText('Copied');
  // The Windows clipboard turns each line ending into CR LF.
  const copied = (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n');
  const served = await (await page.request.get('/docs/quickstart.md')).text();
  expect(copied).toBe(served);
  expect(copied.startsWith('# Quickstart\n')).toBe(true);
  expect(copied).toContain('withanchor fetch https://test.withanchor.dev/hello --max 0.01');
  await expect(button).toHaveText('Copy page', { timeout: 4000 });
});

test('View as Markdown opens the page as plain text', async ({ page }) => {
  await page.goto('/docs/agents/');
  const response = page.waitForResponse('**/docs/agents.md');
  await page.getByRole('link', { name: 'View as Markdown' }).click();
  expect((await response).headers()['content-type']).toContain('text/plain');
  await expect(page.locator('body')).toContainText('# Agents');
});

test('the agent tabs show one tool\'s command at a time', async ({ page }) => {
  await page.goto('/docs/agents/');
  const cursor = page.getByRole('tab', { name: 'Cursor' });
  await cursor.click();
  await expect(cursor).toHaveAttribute('aria-selected', 'true');
  const panel = page.getByRole('tabpanel').filter({ hasText: 'mcp install cursor' });
  await expect(panel).toBeVisible();
  await expect(page.getByRole('tabpanel').filter({ hasText: 'mcp install claude-code --print' })).toBeHidden();
});

test('the version shows beside the wordmark', async ({ page }) => {
  await page.goto('/docs/');
  await expect(page.locator('.version').first()).toBeVisible();
  await expect(page.locator('.version').first()).toHaveText(/^v\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/);
});

for (const path of ['/docs/', '/docs/quickstart/', '/docs/agents/', '/docs/mainnet/']) {
  for (const width of [1440, 390]) {
    test(`no serious accessibility issue on ${path} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(path);
      const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
      const serious = results.violations
        .filter((v) => v.impact === 'serious' || v.impact === 'critical')
        .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
      expect(serious).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    });
  }
}
