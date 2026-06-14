/**
 * test/browser/playwright.config.js
 * Playwright configuration for the WHIP browser smoke (Wave 9.10).
 *
 * Intentionally separate from the root playwright.config.js (which points at
 * test/e2e/) so `npm run test:e2e` does not accidentally pick up this suite
 * and vice-versa.
 *
 * Run via:
 *   npm run smoke:browser
 * or directly:
 *   npx playwright test --config test/browser/playwright.config.js
 */

const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
  testDir: '.',          // just the files in test/browser/
  testMatch: '**/*.test.js',
  timeout: 30_000,       // per-test wall clock
  retries: 0,            // smoke tests should not mask flakes via retry
  workers: 1,
  reporter: [['list']],

  use: {
    // Fake media flags are set per-test via chromium.launch() so that the
    // config is self-contained even when --project is not used.
    ignoreHTTPSErrors: true,
    trace: 'off',
    video: 'off',
    screenshot: 'off',
  },
});
