/**
 * The 404 page in a browser: an address that is not on the site gets it,
 * with status 404, and it holds to the same accessibility bar as the landing
 * page at a wide and a narrow width.
 */
import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

for (const width of [1440, 390]) {
  test(`an unknown address gets the 404 page, with no serious accessibility issue, at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const response = await page.goto('/docs/no-such-page/');
    expect(response?.status()).toBe(404);
    await expect(page).toHaveTitle('Page not found · Anchor');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('This page has drifted off');
    // It does not scroll sideways.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice']).analyze();
    const serious = results.violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
    expect(serious).toEqual([]);
  });
}

test('the 404 page leads to the quickstart', async ({ page }) => {
  await page.goto('/no-such-page');
  await page.getByRole('link', { name: 'Try the quickstart' }).click();
  await expect(page).toHaveURL(/\/docs\/quickstart\/$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Quickstart');
});
