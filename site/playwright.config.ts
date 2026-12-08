import { defineConfig } from '@playwright/test';

/**
 * Browser tests against the built site, served by scripts/serve.ts as a
 * static host would serve it (astro preview runs only one at a time).
 * They use the Chrome installed on the machine (PLAYWRIGHT_CHANNEL to pick
 * another, such as msedge), so nothing is downloaded to run them.
 */
const PORT = 4329;

export default defineConfig({
  testDir: 'test',
  testMatch: /.*\.spec\.ts$/,
  fullyParallel: true,
  reporter: 'list',
  use: {
    baseURL: `http://localhost:${PORT}`,
    channel: process.env.PLAYWRIGHT_CHANNEL ?? 'chrome',
  },
  webServer: {
    command: `node scripts/serve.ts ${PORT}`,
    url: `http://localhost:${PORT}/`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
