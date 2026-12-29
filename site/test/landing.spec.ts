/**
 * The landing page in a browser: the tabs, the copy buttons, the accordion,
 * the page without JavaScript, the page at 390px, and an accessibility check.
 */
import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const SKILL_COMMAND = 'set up https://withanchor.dev/SKILL.md';

async function open(page: Page): Promise<void> {
  await page.goto('/');
  await page.evaluate(() => document.fonts.ready);
}

test.describe('the hero code tabs', () => {
  test('a click shows one panel and hides the other', async ({ page }) => {
    await open(page);
    const cli = page.getByRole('tab', { name: 'Terminal' });
    const ts = page.getByRole('tab', { name: 'TypeScript' });
    await expect(cli).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#panel-cli')).toBeVisible();
    await expect(page.locator('#panel-ts')).toBeHidden();

    await ts.click();
    await expect(ts).toHaveAttribute('aria-selected', 'true');
    await expect(cli).toHaveAttribute('aria-selected', 'false');
    await expect(page.locator('#panel-ts')).toBeVisible();
    await expect(page.locator('#panel-ts')).toContainText("import { openAnchor } from '@withanchor/fetch';");
    await expect(page.locator('#panel-cli')).toBeHidden();
  });

  test('the arrow keys move between the tabs, and only the chosen tab is in the tab order', async ({ page }) => {
    await open(page);
    const cli = page.getByRole('tab', { name: 'Terminal' });
    const ts = page.getByRole('tab', { name: 'TypeScript' });
    await cli.focus();
    await page.keyboard.press('ArrowRight');
    await expect(ts).toBeFocused();
    await expect(ts).toHaveAttribute('aria-selected', 'true');
    await expect(ts).toHaveAttribute('tabindex', '0');
    await expect(cli).toHaveAttribute('tabindex', '-1');
    await expect(page.locator('#panel-ts')).toBeVisible();

    await page.keyboard.press('ArrowRight');
    await expect(cli).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(ts).toBeFocused();
    await page.keyboard.press('Home');
    await expect(cli).toBeFocused();
    await page.keyboard.press('End');
    await expect(ts).toBeFocused();
  });
});

test.describe('the copy buttons', () => {
  test('copy the skill command, say "Copied", then go back to "Copy"', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await open(page);
    const button = page.getByRole('button', { name: 'Copy the command', exact: true });
    // The label's changes, timed in the page, so that a slow machine does not change the answer.
    await page.evaluate(() => {
      const label = document.querySelector('[data-copy-target="skill-command"] [data-copy-text]')!;
      const seen: [string, number][] = [];
      (window as unknown as { seen: typeof seen }).seen = seen;
      new MutationObserver(() => seen.push([label.textContent ?? '', performance.now()])).observe(label, { childList: true, characterData: true, subtree: true });
    });
    await button.click();
    await expect(button).toHaveText('Copied');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(SKILL_COMMAND);
    await expect(page.locator('#copy-status')).toHaveText('Copied');
    await expect(button).toHaveText('Copy', { timeout: 5000 });
    const seen = await page.evaluate(() => (window as unknown as { seen: [string, number][] }).seen);
    expect(seen.map(([label]) => label)).toEqual(['Copied', 'Copy']);
    // About 1.6 seconds: never sooner, and not much later unless the machine is busy.
    const shown = seen[1]![1] - seen[0]![1];
    expect(shown).toBeGreaterThanOrEqual(1590);
    expect(shown).toBeLessThan(2600);
  });

  test('the closing section copies the install command', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await open(page);
    await page.getByRole('button', { name: 'Copy the install command' }).click();
    // The line the page shows; landing.test.ts checks it against the version in the tree.
    const shown = await page.locator('#install-command').textContent();
    expect(shown).toMatch(/^npm i -g @withanchor\/cli(@beta)?$/);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(shown);
  });

  test('without a clipboard, the command is selected instead', async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }));
    await open(page);
    await page.getByRole('button', { name: 'Copy the command', exact: true }).click();
    expect(await page.evaluate(() => String(window.getSelection()))).toBe(SKILL_COMMAND);
  });
});

test.describe('the FAQ', () => {
  test('the first answer is open on load and the others are closed', async ({ page }) => {
    await open(page);
    const buttons = page.locator('#faq button[aria-controls]');
    await expect(buttons).toHaveCount(8);
    for (let i = 0; i < 8; i++) {
      const open = i === 0;
      await expect(buttons.nth(i)).toHaveAttribute('aria-expanded', String(open));
      await expect(buttons.nth(i)).toHaveAttribute('aria-controls', `faq-a${i}`);
      if (open) await expect(page.locator(`#faq-a${i}`)).toBeVisible();
      else await expect(page.locator(`#faq-a${i}`)).toBeHidden();
    }
  });

  test('one answer is open at a time, and a second click closes it', async ({ page }) => {
    await open(page);
    const second = page.getByRole('button', { name: 'Who holds my money?' });
    await second.click();
    await expect(second).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#faq-a1')).toBeVisible();
    await expect(page.locator('#faq-a0')).toBeHidden();
    await expect(page.getByRole('button', { name: 'Do I need crypto to try it?' })).toHaveAttribute('aria-expanded', 'false');

    await second.click();
    await expect(second).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('#faq [role="region"]:visible')).toHaveCount(0);
  });

  test('works from the keyboard', async ({ page }) => {
    await open(page);
    await page.getByRole('button', { name: 'Is it free?' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#faq-a3')).toBeVisible();
    await page.keyboard.press('Space');
    await expect(page.locator('#faq-a3')).toBeHidden();
  });
});

test.describe('without JavaScript', () => {
  test.use({ javaScriptEnabled: false });

  test('both code panels and every answer are shown', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('#panel-cli')).toBeVisible();
    await expect(page.locator('#panel-ts')).toBeVisible();
    for (let i = 0; i < 8; i++) await expect(page.locator(`#faq-a${i}`)).toBeVisible();
    // Controls that could not work are not shown.
    await expect(page.getByRole('tablist')).toBeHidden();
    await expect(page.locator('[data-copy]').first()).toBeHidden();
  });
});

test.describe('at 390px wide', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('the page does not scroll sideways', async ({ page }) => {
    await open(page);
    const widths = await page.evaluate(() => ({ page: document.documentElement.scrollWidth, view: window.innerWidth }));
    expect(widths.page).toBeLessThanOrEqual(widths.view);
    // Nor with the other tab or every answer open.
    await page.getByRole('tab', { name: 'TypeScript' }).click();
    for (const name of ['Who holds my money?', 'What can my agent buy?', 'Is it safe for large amounts?']) {
      await page.getByRole('button', { name }).click();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(widths.view);
    }
  });

  test('the header is the name and a menu button, which opens the links and closes on a link or Escape', async ({ page }) => {
    await open(page);
    const menu = page.getByRole('button', { name: 'Menu' });
    const links = page.locator('#nav-links');
    await expect(menu).toBeVisible();
    await expect(menu).toHaveAttribute('aria-expanded', 'false');
    await expect(links).toBeHidden();
    // One row: the button sits beside the name, not under it.
    const [name, button] = await Promise.all([page.locator('.nav__home').boundingBox(), menu.boundingBox()]);
    expect(Math.abs(name!.y + name!.height / 2 - (button!.y + button!.height / 2))).toBeLessThan(8);

    await menu.click();
    await expect(menu).toHaveAttribute('aria-expanded', 'true');
    for (const name of ['How it works', 'Benchmark', 'Sell', 'FAQ', 'GitHub', 'Read the docs']) await expect(links.getByRole('link', { name })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(links).toBeHidden();
    await expect(menu).toBeFocused();

    await menu.click();
    await links.getByRole('link', { name: 'FAQ' }).click();
    await expect(links).toBeHidden();
    await expect(page).toHaveURL(/#faq$/);
  });

  test('the comparison fits its box, and the name does not run into the next column', async ({ page }) => {
    await open(page);
    const fit = await page.evaluate(() => {
      const box = document.querySelector<HTMLElement>('.compare__box')!;
      const name = box.querySelector('.compare__anchor .wordmark')!.getBoundingClientRect();
      const next = box.querySelector('.compare__hosted')!.getBoundingClientRect();
      return { scrolls: box.scrollWidth > box.clientWidth, gap: next.left - name.right };
    });
    expect(fit.scrolls).toBe(false);
    expect(fit.gap).toBeGreaterThanOrEqual(0);
  });

  test('the code blocks scroll inside their own box', async ({ page }) => {
    await open(page);
    const boxes = page.locator('.code-card__body');
    for (let i = 0; i < (await boxes.count()); i++) {
      const overflow = await boxes.nth(i).evaluate((el) => getComputedStyle(el).overflowX);
      expect(['auto', 'scroll']).toContain(overflow);
    }
  });

  test('every link and button is at least 44 by 44 pixels', async ({ page }) => {
    await open(page);
    const small = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>('a, button')]
        .filter((el) => el.offsetParent !== null)
        .map((el) => ({ name: (el.getAttribute('aria-label') ?? el.textContent ?? '').trim(), box: el.getBoundingClientRect() }))
        .filter(({ box }) => box.width < 44 || box.height < 44)
        .map(({ name, box }) => `${name}: ${Math.round(box.width)}x${Math.round(box.height)}`),
    );
    expect(small).toEqual([]);
  });
});

test('every link and button shows where the focus is', async ({ page }) => {
  await open(page);
  const unmarked: string[] = [];
  for (let i = 0; i < 80; i++) {
    await page.keyboard.press('Tab');
    const focus = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body) return null;
      const style = getComputedStyle(el);
      return { name: (el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 40), outline: style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) >= 2 };
    });
    if (!focus) break;
    if (!focus.outline) unmarked.push(focus.name);
  }
  expect(unmarked).toEqual([]);
});

for (const width of [1440, 390]) {
  test(`no serious accessibility issue at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await open(page);
    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice']).analyze();
    const serious = results.violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
    expect(serious).toEqual([]);
  });
}

test('with reduced motion, nothing moves', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open(page);
  const moving = await page.evaluate(() =>
    [...document.querySelectorAll('*')].filter((el) => {
      const style = getComputedStyle(el);
      return parseFloat(style.animationDuration) > 0.01 || parseFloat(style.transitionDuration) > 0.01;
    }).length,
  );
  expect(moving).toBe(0);
});

test('the payment played at the top: killed after the money was sent, it is found again and paid once', async ({ page }) => {
  // With reduced motion it waits for the reader, so nothing happens before the button is pressed.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open(page);
  const run = page.locator('[data-run]');
  await run.scrollIntoViewIfNeeded();
  await run.getByRole('button', { name: 'Kill it' }).click();
  await expect(run.locator('[data-run-said]')).toHaveText('The chain has the payment. Bought once, paid once.', { timeout: 20_000 });
  await expect(run.locator('[data-run-ledger] li').last()).toContainText('completed');
  const states = await run.locator('[data-run-ledger] li span:last-child').allTextContents();
  expect(states.slice(-6)).toEqual(['created', 'authorized', 'submitting', 'process killed', 'unknown', 'completed']);
  await expect(run.locator('[data-run-paid]')).toHaveText('1');
  await expect(run.locator('[data-run-kills]')).toHaveText('1');
  await expect(run.locator('.run__twice dd')).toHaveText('0');
});

test("the price slid along the rule's scale moves the answer", async ({ page }) => {
  await open(page);
  const scale = page.locator('[data-scale]');
  const price = scale.getByRole('slider');
  for (const [value, at, amount] of [['5', 'pays', '0.005'], ['6', 'asks', '0.006'], ['10', 'asks', '0.010'], ['11', 'refuses', '0.011']] as const) {
    await price.fill(value);
    await expect(scale).toHaveAttribute('data-at', at);
    await expect(scale.locator('[data-scale-amount]')).toHaveText(amount);
  }
});
