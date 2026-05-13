import { test, expect } from '@playwright/test';

// Token used to skip auth gate in tests.  The kind-proxy-server accepts any
// non-empty token; the K8s API ultimately authorises via the SA mounted in the
// pod (or by the kubeconfig used for kubectl proxy in tests).
const TOKEN = 'playwright-test-token-long-enough';

test.describe('Authentication Flow', () => {
  test('shows login gate when no token', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByTestId('auth-gate')).toBeVisible();
    await expect(page.getByTestId('token-input')).toBeVisible();
    await expect(page.getByTestId('auth-submit')).toBeDisabled();
  });

  test('authenticates via token input', async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('token-input').fill(TOKEN);
    await expect(page.getByTestId('auth-submit')).toBeEnabled();
    await page.getByTestId('auth-submit').click();
    await expect(page.getByTestId('overview-page')).toBeVisible();
  });

  test('authenticates via query param', async ({ page }) => {
    await page.goto(`/?token=${TOKEN}`);
    await expect(page.getByTestId('overview-page')).toBeVisible();
  });

  test('logout returns to login', async ({ page }) => {
    await page.goto(`/?token=${TOKEN}`);
    await expect(page.getByTestId('overview-page')).toBeVisible();
    await page.getByTestId('logout-btn').click();
    await expect(page.getByTestId('auth-gate')).toBeVisible();
  });
});

test.describe('Cluster Health Check', () => {
  test('overview page shows stats and navigation', async ({ page }) => {
    await page.goto(`/?token=${TOKEN}`);
    await expect(page.getByTestId('overview-page')).toBeVisible();
    await expect(page.getByTestId('stat-cards')).toBeVisible();
    await expect(page.getByTestId('quick-links')).toBeVisible();
  });

  test('displays nodes with status badges', async ({ page }) => {
    await page.goto(`/nodes?token=${TOKEN}`);
    await expect(page.getByTestId('nodes-page')).toBeVisible();
    await expect(page.getByTestId('nodes-table')).toBeVisible();
  });

  test('topology page loads', async ({ page }) => {
    await page.goto(`/topology?token=${TOKEN}`);
    await expect(page.getByTestId('topology-page')).toBeVisible();
  });
});

test.describe('Managed Services (K8s API)', () => {
  test('services page loads and shows grid', async ({ page }) => {
    await page.goto(`/services?token=${TOKEN}`);
    await expect(page.getByTestId('services-page')).toBeVisible();
    await expect(page.getByTestId('services-grid')).toBeVisible();
  });

  test('shows ResourceClaim endpoint from kind fixture (K8S_TEST only)', async ({ page }) => {
    test.skip(!process.env.K8S_TEST, 'K8S_TEST not set — skipping live K8s assertion');
    await page.goto(`/services?token=${TOKEN}`);
    const connStrings = page.getByTestId('conn-string');
    await expect(connStrings.first()).toBeVisible({ timeout: 10_000 });
  });
});

test.describe('Chaos Engineering (K8s-native)', () => {
  test('shows migration notice — chaos tooling moved to K8s', async ({ page }) => {
    await page.goto(`/chaos?token=${TOKEN}`);
    await expect(page.getByTestId('chaos-page')).toBeVisible();
    await expect(page.getByTestId('chaos-migration-notice')).toBeVisible();
  });
});

test.describe('Scaling Analysis', () => {
  test('displays scaling page', async ({ page }) => {
    await page.goto(`/scaling?token=${TOKEN}`);
    await expect(page.getByTestId('scaling-page')).toBeVisible();
  });
});

test.describe('Full Navigation', () => {
  test('sidebar navigates to all pages', async ({ page }) => {
    await page.goto(`/?token=${TOKEN}`);
    await expect(page.getByTestId('sidebar')).toBeVisible();
    await expect(page.getByTestId('nav')).toBeVisible();

    const routes = [
      { label: 'Topology',   testId: 'topology-page' },
      { label: 'Nodes',      testId: 'nodes-page' },
      { label: 'Metrics',    testId: 'metrics-page' },
      { label: 'Alerts',     testId: 'alerts-page' },
      { label: 'Consumers',  testId: 'consumers-page' },
      { label: 'Services',   testId: 'services-page' },
      { label: 'Chaos',      testId: 'chaos-page' },
      { label: 'Scaling',    testId: 'scaling-page' },
      { label: 'Policies',   testId: 'policies-page' },
      { label: 'Runbooks',   testId: 'runbooks-page' },
    ];

    for (const { label, testId } of routes) {
      await page.getByTestId('nav').getByText(label).click();
      await expect(page.getByTestId(testId)).toBeVisible();
    }
  });

  test('header renders without WebSocket status indicator', async ({ page }) => {
    await page.goto(`/?token=${TOKEN}`);
    await expect(page.getByTestId('header')).toBeVisible();
    await expect(page.getByTestId('logout-btn')).toBeVisible();
    // ws-status was removed; the dashboard now uses K8s watch streams
    await expect(page.getByTestId('ws-status')).not.toBeAttached();
  });
});

test.describe('K8s API Data Flows (K8S_TEST only)', () => {
  test('nodes page shows ClusterMember CRs from kind fixture', async ({ page }) => {
    test.skip(!process.env.K8S_TEST, 'K8S_TEST not set');
    await page.goto(`/nodes?token=${TOKEN}`);
    await expect(page.getByTestId('nodes-page')).toBeVisible();
    await expect(page.getByTestId('nodes-table')).toBeVisible();
    await expect(page.getByText('test-node-1')).toBeVisible({ timeout: 10_000 });
  });

  test('alerts page shows AlertRule CRs from kind fixture', async ({ page }) => {
    test.skip(!process.env.K8S_TEST, 'K8S_TEST not set');
    await page.goto(`/alerts?token=${TOKEN}`);
    await expect(page.getByTestId('alerts-page')).toBeVisible();
    await expect(page.getByText('high-cpu')).toBeVisible({ timeout: 10_000 });
  });

  test('resources page shows ResourceClaim CRs from kind fixture', async ({ page }) => {
    test.skip(!process.env.K8S_TEST, 'K8S_TEST not set');
    await page.goto(`/resources?token=${TOKEN}`);
    await expect(page.getByTestId('resources-page')).toBeVisible();
    await expect(page.getByText('test-redis')).toBeVisible({ timeout: 10_000 });
  });
});

test.describe('Common Page Load', () => {
  test('consumers page loads', async ({ page }) => {
    await page.goto(`/consumers?token=${TOKEN}`);
    await expect(page.getByTestId('consumers-page')).toBeVisible();
  });

  test('metrics page loads', async ({ page }) => {
    await page.goto(`/metrics?token=${TOKEN}`);
    await expect(page.getByTestId('metrics-page')).toBeVisible();
  });

  test('policies page shows empty state or list', async ({ page }) => {
    await page.goto(`/policies?token=${TOKEN}`);
    await expect(page.getByTestId('policies-page')).toBeVisible();
  });

  test('runbooks page shows empty state or list', async ({ page }) => {
    await page.goto(`/runbooks?token=${TOKEN}`);
    await expect(page.getByTestId('runbooks-page')).toBeVisible();
  });
});

test.describe('Error Resilience', () => {
  test('SPA fallback serves index.html for unknown routes', async ({ page }) => {
    await page.goto(`/nonexistent-route?token=${TOKEN}`);
    await expect(page.getByTestId('overview-page')).toBeVisible();
  });
});
