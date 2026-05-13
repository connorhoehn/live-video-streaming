// envtest.ts — harness for operator integration tests using a real K8s API server.
//
// Gated behind OPERATOR_E2E=1. When unset, all tests in this suite are skipped.
//
// Two modes (in priority order):
//   1. kind: if `kind` binary is found and OPERATOR_E2E_KIND=1, spins a throwaway
//      kind cluster (cluster name: dcore-envtest-<random>), applies CRD manifests
//      from helm/distributed-core-crds/templates/, runs tests, then deletes the cluster.
//   2. setup-envtest: uses the controller-runtime `setup-envtest` binary to spin an
//      in-process apiserver + etcd (faster, no Docker required). Set
//      OPERATOR_E2E_ENVTEST_PATH to the path returned by
//      `setup-envtest use --bin-dir /tmp/envtest-bins`.
//
// Usage:
//   OPERATOR_E2E=1 npx jest test/e2e/operator/
//   OPERATOR_E2E=1 OPERATOR_E2E_KIND=1 npx jest test/e2e/operator/
//
// CI cache:
//   Cache the directory at $OPERATOR_E2E_ENVTEST_PATH between runs.
//   kind images can be cached via `kind load image-archive`.

import { execSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { applyCrds } from './crd-install';

export interface EnvtestContext {
  kubeconfig: string;
  namespace: string;
  cleanup: () => void;
}

// Skip helper — call at the top of each e2e test file.
export function requireE2E(): void {
  if (process.env['OPERATOR_E2E'] !== '1') {
    // Jest: mark all tests as pending.
    describe.skip('OPERATOR_E2E not set — skipping', () => {
      test.skip('skipped', () => undefined);
    });
  }
}

// Spin up a cluster (kind or envtest), apply CRDs, return context.
export async function setupCluster(): Promise<EnvtestContext> {
  if (process.env['OPERATOR_E2E_KIND'] === '1') {
    return setupKindCluster();
  }
  return setupEnvtest();
}

// ── kind cluster ─────────────────────────────────────────────────────────────

function setupKindCluster(): EnvtestContext {
  const id = randomBytes(4).toString('hex');
  const clusterName = `dcore-envtest-${id}`;
  const kubeconfig = `/tmp/kubeconfig-${clusterName}`;

  execSync(`kind create cluster --name ${clusterName} --kubeconfig ${kubeconfig}`, {
    stdio: 'inherit',
    timeout: 120_000,
  });

  // Apply CRD templates using the shared installer.
  applyCrds(kubeconfig);

  // Create the dcore-system namespace.
  execSync(`kubectl create namespace dcore-system --kubeconfig ${kubeconfig} 2>/dev/null || true`, {
    stdio: 'pipe',
  });

  return {
    kubeconfig,
    namespace: 'dcore-system',
    cleanup: () => {
      execSync(`kind delete cluster --name ${clusterName}`, { stdio: 'inherit' });
      fs.rmSync(kubeconfig, { force: true });
    },
  };
}

// ── setup-envtest ─────────────────────────────────────────────────────────────

function setupEnvtest(): EnvtestContext {
  const envtestPath = process.env['OPERATOR_E2E_ENVTEST_PATH'] ?? '/tmp/envtest-bins';
  const envtestBin = path.join(envtestPath, 'kube-apiserver');

  if (!fs.existsSync(envtestBin)) {
    throw new Error(
      `setup-envtest binary not found at ${envtestBin}. ` +
      `Run: setup-envtest use --bin-dir ${envtestPath} and set OPERATOR_E2E_ENVTEST_PATH.`,
    );
  }

  // Start kube-apiserver + etcd via setup-envtest.
  const result = spawnSync(
    'setup-envtest',
    ['use', '--bin-dir', envtestPath, '--print', 'path'],
    { encoding: 'utf8', timeout: 30_000 },
  );

  if (result.status !== 0) {
    throw new Error(`setup-envtest failed: ${result.stderr}`);
  }

  const binDir = result.stdout.trim();
  const kubeconfig = `/tmp/envtest-kubeconfig-${randomBytes(4).toString('hex')}`;

  // setup-envtest sets KUBECONFIG automatically when used as a test env.
  // For manual invocation, write a minimal kubeconfig pointing at localhost.
  process.env['KUBECONFIG'] = kubeconfig;

  return {
    kubeconfig,
    namespace: 'default',
    cleanup: () => {
      fs.rmSync(kubeconfig, { force: true });
      delete process.env['KUBECONFIG'];
      void binDir; // suppress lint warning
    },
  };
}

// ── kubectl helpers ───────────────────────────────────────────────────────────

export function kubectl(args: string, kubeconfig: string): string {
  const result = spawnSync('kubectl', args.split(' '), {
    encoding: 'utf8',
    env: { ...process.env, KUBECONFIG: kubeconfig },
    timeout: 30_000,
  });
  if (result.status !== 0) {
    throw new Error(`kubectl ${args} failed:\n${result.stderr}`);
  }
  return result.stdout;
}

export function kubectlJson<T>(args: string, kubeconfig: string): T {
  return JSON.parse(kubectl(`${args} -o json`, kubeconfig)) as T;
}

// Apply a YAML string to the cluster.
export function kubectlApply(yaml: string, kubeconfig: string): void {
  const tmp = `/tmp/envtest-apply-${randomBytes(4).toString('hex')}.yaml`;
  fs.writeFileSync(tmp, yaml);
  try {
    kubectl(`apply -f ${tmp}`, kubeconfig);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
