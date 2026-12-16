import { defineConfig } from '@playwright/test';

/**
 * UNQU-904 — Playwright E2E. global-setup boots an isolated stack:
 * MongoMemoryReplSet → backend (tsx, test JWT secret, dedicated DB) → Vite.
 * Fixtures are seeded through the real REST API; tests drive the browser.
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  workers: 1,
  retries: 0,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: 'http://localhost:5174',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  globalSetup: './e2e/global-setup.ts',
  globalTeardown: './e2e/global-teardown.ts',
});
