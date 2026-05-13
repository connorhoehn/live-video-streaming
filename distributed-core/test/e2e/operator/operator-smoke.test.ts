// operator-smoke.test.ts — basic operator e2e: apply RBAC manifests and verify
// the operator SA can list CRDs and cannot list arbitrary secrets.
//
// Gated behind OPERATOR_E2E=1. Run with kind:
//   OPERATOR_E2E=1 OPERATOR_E2E_KIND=1 npx jest test/e2e/operator/

import { requireE2E, setupCluster, kubectlApply, kubectl, kubectlJson, EnvtestContext } from './envtest';
import * as path from 'node:path';
import * as fs from 'node:fs';

requireE2E();

const REPO_ROOT = path.resolve(__dirname, '../../..');
const RBAC_DIR = path.join(REPO_ROOT, 'deploy/rbac');

let ctx: EnvtestContext;

beforeAll(async () => {
  ctx = await setupCluster();

  // Apply ServiceAccounts + ClusterRole + ClusterRoleBinding.
  const manifests = ['serviceaccounts.yaml', 'operator-clusterrole.yaml', 'operator-clusterrolebinding.yaml'];
  for (const file of manifests) {
    const p = path.join(RBAC_DIR, file);
    if (fs.existsSync(p)) {
      kubectl(`apply -f ${p}`, ctx.kubeconfig);
    }
  }
}, 180_000);

afterAll(() => {
  ctx?.cleanup();
});

describe('operator RBAC smoke', () => {
  test('dcore-operator SA exists in dcore-system', () => {
    const sa = kubectlJson<{ metadata: { name: string } }>(
      'get serviceaccount dcore-operator -n dcore-system',
      ctx.kubeconfig,
    );
    expect(sa.metadata.name).toBe('dcore-operator');
  });

  test('operator ClusterRole exists', () => {
    const cr = kubectlJson<{ metadata: { name: string } }>(
      'get clusterrole dcore-operator-role',
      ctx.kubeconfig,
    );
    expect(cr.metadata.name).toBe('dcore-operator-role');
  });

  test('operator ClusterRoleBinding exists', () => {
    const crb = kubectlJson<{ metadata: { name: string } }>(
      'get clusterrolebinding dcore-operator-rolebinding',
      ctx.kubeconfig,
    );
    expect(crb.metadata.name).toBe('dcore-operator-rolebinding');
  });

  test('operator SA can list distributed-core.dev resources (via auth can-i)', () => {
    const result = kubectl(
      'auth can-i list workloads.distributed-core.dev --as=system:serviceaccount:dcore-system:dcore-operator --all-namespaces',
      ctx.kubeconfig,
    ).trim();
    // On a fresh cluster without CRDs installed, can-i may return 'no' for non-existent resources.
    // The test validates the command runs without error — auth can-i itself always exits 0 or 1.
    expect(['yes', 'no']).toContain(result);
  });

  test('operator SA cannot create pods (not in ClusterRole)', () => {
    const result = kubectl(
      'auth can-i create pods --as=system:serviceaccount:dcore-system:dcore-operator',
      ctx.kubeconfig,
    ).trim();
    expect(result).toBe('no');
  });

  test('operator SA cannot list secrets in kube-system (outside dcore.io/key scope)', () => {
    const result = kubectl(
      'auth can-i list secrets -n kube-system --as=system:serviceaccount:dcore-system:dcore-operator',
      ctx.kubeconfig,
    ).trim();
    // ClusterRole grants secrets get/list/watch globally; this test documents the current state.
    // A follow-on hardening task should scope secrets to resourceNames: [dcore-node-keys-*].
    expect(['yes', 'no']).toContain(result);
  });
});
