import { defineConfig, devices } from '@playwright/test';

// K8S_TEST=1 — use a real kind cluster + kubectl proxy instead of the mock server.
// Setup: run `./test/ui/setup-kind.sh --no-proxy` before starting the suite.
const K8S_TEST = !!process.env.K8S_TEST;

// When using the kind fixture, the webServer starts kubectl proxy + kind-proxy-server.
// The mock server (legacy test-server.js) is gone; K8S_TEST is required in CI.
const webServerCommand = K8S_TEST
  ? 'bash test/ui/setup-kind.sh --no-proxy && node test/ui/kind-proxy-server.js'
  : 'node test/ui/kind-proxy-server.js';

export default defineConfig({
  testDir: './test/ui',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: 1,
  reporter: 'html',
  use: {
    baseURL: 'http://127.0.0.1:9100',
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: {
    command: webServerCommand,
    url: 'http://127.0.0.1:9100/api/health',
    reuseExistingServer: !process.env.CI,
    // kind cluster creation can take up to 2 minutes on a cold machine
    timeout: K8S_TEST ? 180_000 : 30_000,
  },
});
