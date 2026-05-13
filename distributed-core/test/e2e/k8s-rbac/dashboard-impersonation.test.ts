// dashboard-impersonation.test.ts — verify impersonation enforces end-user RBAC.
//
// Gated behind OPERATOR_E2E=1. Run with kind:
//   OPERATOR_E2E=1 OPERATOR_E2E_KIND=1 npx jest test/e2e/k8s-rbac/
//
// Acceptance criteria (hub#1476):
//   ✓ dashboard SA holds impersonation + TokenReview + SAR rights
//   ✓ viewer user (bound to read-only ClusterRole) cannot create workloads
//   ✓ viewer user cannot create pods even when impersonated by dashboard SA
//   ✓ viewer user can list namespaces (matches read-only ClusterRole)
//
// Testing strategy: use `kubectl auth can-i --as=<user>` to assert RBAC without
// needing a running dashboard process.  The impersonation ClusterRole is what
// allows the dashboard to add `Impersonate-User: <user>` headers; we verify
// the SA has that right, then verify the impersonated user is properly gated.

import { requireE2E, setupCluster, kubectl, kubectlApply, EnvtestContext } from '../operator/envtest';
import * as path from 'node:path';
import * as fs from 'node:fs';

requireE2E();

const REPO_ROOT = path.resolve(__dirname, '../../..');
const RBAC_DIR = path.join(REPO_ROOT, 'deploy/rbac');

const DASHBOARD_SA = 'system:serviceaccount:dcore-system:dcore-dashboard';
const VIEWER_USER = 'dcore-viewer-test';

let ctx: EnvtestContext;

beforeAll(async () => {
  ctx = await setupCluster();

  // Apply dashboard RBAC manifests.
  const manifests = [
    'serviceaccounts.yaml',
    'dashboard-readonly-clusterrole.yaml',
    'dashboard-impersonation.yaml',
  ];
  for (const file of manifests) {
    const p = path.join(RBAC_DIR, file);
    if (fs.existsSync(p)) {
      kubectl(`apply -f ${p}`, ctx.kubeconfig);
    }
  }

  // Create a ClusterRoleBinding for the viewer test user — read-only rights.
  kubectlApply(
    `
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: dcore-viewer-test-binding
subjects:
  - kind: User
    name: ${VIEWER_USER}
    apiGroup: rbac.authorization.k8s.io
roleRef:
  kind: ClusterRole
  name: dcore-dashboard-readonly
  apiGroup: rbac.authorization.k8s.io
`,
    ctx.kubeconfig,
  );
}, 180_000);

afterAll(() => {
  ctx?.cleanup();
});

describe('dashboard RBAC — impersonation gate', () => {
  // ── dashboard SA rights ───────────────────────────────────────────────────

  test('dashboard SA can impersonate users', () => {
    const result = kubectl(
      `auth can-i impersonate users --as=${DASHBOARD_SA}`,
      ctx.kubeconfig,
    ).trim();
    expect(result).toBe('yes');
  });

  test('dashboard SA can impersonate serviceaccounts', () => {
    const result = kubectl(
      `auth can-i impersonate serviceaccounts --as=${DASHBOARD_SA}`,
      ctx.kubeconfig,
    ).trim();
    expect(result).toBe('yes');
  });

  test('dashboard SA can create tokenreviews', () => {
    const result = kubectl(
      `auth can-i create tokenreviews.authentication.k8s.io --as=${DASHBOARD_SA}`,
      ctx.kubeconfig,
    ).trim();
    expect(result).toBe('yes');
  });

  test('dashboard SA can create subjectaccessreviews', () => {
    const result = kubectl(
      `auth can-i create subjectaccessreviews.authorization.k8s.io --as=${DASHBOARD_SA}`,
      ctx.kubeconfig,
    ).trim();
    expect(result).toBe('yes');
  });

  // ── viewer user rights (the end-user being impersonated) ──────────────────

  test('viewer user can list namespaces', () => {
    const result = kubectl(
      `auth can-i list namespaces --as=${VIEWER_USER}`,
      ctx.kubeconfig,
    ).trim();
    // dcore-dashboard-readonly grants get/list/watch on namespaces.
    expect(result).toBe('yes');
  });

  test('viewer user cannot create workloads (read-only ClusterRole)', () => {
    const result = kubectl(
      `auth can-i create workloads.distributed-core.dev --as=${VIEWER_USER} --all-namespaces`,
      ctx.kubeconfig,
    ).trim();
    expect(result).toBe('no');
  });

  test('viewer user cannot create pods', () => {
    const result = kubectl(
      `auth can-i create pods --as=${VIEWER_USER}`,
      ctx.kubeconfig,
    ).trim();
    expect(result).toBe('no');
  });

  test('viewer user cannot delete namespaces', () => {
    const result = kubectl(
      `auth can-i delete namespaces --as=${VIEWER_USER}`,
      ctx.kubeconfig,
    ).trim();
    expect(result).toBe('no');
  });

  // ── dashboard SA cannot bypass user-RBAC for writes ───────────────────────

  test('dashboard SA itself cannot create workloads (impersonation does not elevate)', () => {
    // Dashboard SA has read-only rights on dcore CRDs, not create.
    const result = kubectl(
      `auth can-i create workloads.distributed-core.dev --as=${DASHBOARD_SA} --all-namespaces`,
      ctx.kubeconfig,
    ).trim();
    expect(result).toBe('no');
  });
});
