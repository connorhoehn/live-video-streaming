// test/e2e/operator/crd-install.ts
//
// Standalone CRD installer for operator integration tests.
// Reads all CRD manifests from helm/distributed-core-crds/templates/,
// applies them to a cluster, and exposes a teardown to delete them.
//
// Usage (in beforeAll / afterAll):
//
//   const ctx = await setupCluster();
//   const crds = await applyCrds(ctx.kubeconfig);
//   // ... run tests ...
//   await deleteCrds(ctx.kubeconfig, crds);

import { execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const CRD_TEMPLATES_DIR = path.join(REPO_ROOT, 'helm/distributed-core-crds/templates');

export interface CrdManifest {
  file: string;
  name: string;
  content: string;
}

/**
 * Reads all CRD YAML files from the helm chart templates directory.
 * Excludes hook files, files starting with '_', and Helm-templated files
 * (consumergroup.yaml, conversion-webhook.yaml) that require helm template rendering.
 */
export function loadCrdManifests(): CrdManifest[] {
  if (!fs.existsSync(CRD_TEMPLATES_DIR)) {
    throw new Error(`CRD templates directory not found: ${CRD_TEMPLATES_DIR}`);
  }

  // Skip files that contain Helm template directives and cannot be applied directly via kubectl.
  const HELM_TEMPLATED_FILES = ['consumergroup.yaml', 'conversion-webhook.yaml'];

  return fs.readdirSync(CRD_TEMPLATES_DIR)
    .filter((f) => f.endsWith('.yaml') && !f.startsWith('_') && !f.includes('hook') && !HELM_TEMPLATED_FILES.includes(f))
    .map((file) => {
      const content = fs.readFileSync(path.join(CRD_TEMPLATES_DIR, file), 'utf8');
      // Extract metadata.name from the CRD YAML (first occurrence).
      const nameMatch = /^  name:\s+(.+)$/m.exec(content);
      const name = nameMatch?.[1]?.trim() ?? file.replace('.yaml', '');
      return { file, name, content };
    });
}

/**
 * Apply all CRD manifests to the cluster at the given kubeconfig.
 * Returns the list of installed CRD names for later teardown.
 */
export function applyCrds(kubeconfig: string): string[] {
  const manifests = loadCrdManifests();
  const installed: string[] = [];

  for (const manifest of manifests) {
    const tmp = `/tmp/crd-install-${manifest.name}-${Date.now()}.yaml`;
    fs.writeFileSync(tmp, manifest.content);
    try {
      execSync(`kubectl apply -f ${tmp} --kubeconfig ${kubeconfig}`, {
        stdio: 'pipe',
        timeout: 30_000,
      });
      installed.push(manifest.name);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  // Wait for CRDs to become Established before returning.
  if (installed.length > 0) {
    try {
      execSync(
        `kubectl wait crd ${installed.join(' ')} --for=condition=Established --timeout=60s --kubeconfig ${kubeconfig}`,
        { stdio: 'pipe', timeout: 70_000 },
      );
    } catch {
      // Non-fatal: tests will fail with clearer messages if CRDs aren't ready.
    }
  }

  return installed;
}

/**
 * Delete the CRDs installed by applyCrds().
 * Best-effort: errors are logged but not thrown.
 */
export function deleteCrds(kubeconfig: string, crdNames: string[]): void {
  if (crdNames.length === 0) return;
  try {
    execSync(
      `kubectl delete crd ${crdNames.join(' ')} --kubeconfig ${kubeconfig} --ignore-not-found`,
      { stdio: 'pipe', timeout: 30_000 },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[crd-install] teardown error: ${msg}\n`);
  }
}

/**
 * Jest helper: registers beforeAll/afterAll hooks to install CRDs into
 * the cluster provided by the given getter and store cleanup on the context.
 *
 * Example:
 *
 *   describe('operator suite', () => {
 *     let ctx: EnvtestContext;
 *     beforeAll(async () => { ctx = await setupCluster(); });
 *     withCrds(() => ctx.kubeconfig);
 *     afterAll(() => ctx.cleanup());
 *     // ... tests ...
 *   });
 */
export function withCrds(getKubeconfig: () => string): void {
  let installed: string[] = [];

  beforeAll(() => {
    installed = applyCrds(getKubeconfig());
  });

  afterAll(() => {
    deleteCrds(getKubeconfig(), installed);
  });
}
