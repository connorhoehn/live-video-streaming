// crd-smoke.test.ts — validates CRD schema enforcement against a live K8s cluster.
//
// Gated behind OPERATOR_E2E=1. Requires kubectl access to a cluster with
// distributed-core CRDs installed (Colima, kind, or envtest).
//
// Usage:
//   OPERATOR_E2E=1 npx jest test/e2e/operator/crd-smoke.test.ts

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';

const SKIP = process.env['OPERATOR_E2E'] !== '1';
const describeE2E = SKIP ? describe.skip : describe;

const TEST_NS = `dcore-e2e-${randomBytes(4).toString('hex')}`;

function kubectl(args: string): { stdout: string; stderr: string; status: number } {
  const result = spawnSync('kubectl', args.split(' '), {
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { stdout: result.stdout, stderr: result.stderr, status: result.status ?? 1 };
}

function kubectlApplyYaml(yaml: string): { stdout: string; stderr: string; status: number } {
  const tmp = `/tmp/e2e-apply-${randomBytes(4).toString('hex')}.yaml`;
  fs.writeFileSync(tmp, yaml);
  try {
    return kubectl(`apply -f ${tmp}`);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function kubectlDeleteYaml(yaml: string): void {
  const tmp = `/tmp/e2e-del-${randomBytes(4).toString('hex')}.yaml`;
  fs.writeFileSync(tmp, yaml);
  try {
    kubectl(`delete -f ${tmp} --ignore-not-found`);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// Use fully-qualified resource names to avoid collisions with built-in CRDs
const APP = 'applications.distributed-core.dev';
const WL = 'workloads.distributed-core.dev';
const RC = 'resourceclaims.distributed-core.dev';
const SP = 'scalingpolicies.distributed-core.dev';

describeE2E('CRD schema smoke tests', () => {
  beforeAll(() => {
    kubectl(`create namespace ${TEST_NS}`);
  }, 30_000);

  afterAll(() => {
    kubectl(`delete namespace ${TEST_NS} --ignore-not-found`);
  }, 60_000);

  describe('Application lifecycle', () => {
    const appYaml = `
apiVersion: distributed-core.dev/v1alpha1
kind: Application
metadata:
  name: e2e-test-app
spec:
  owner: test-team
  description: Integration test application
  environment: development
`;

    afterAll(() => { kubectlDeleteYaml(appYaml); });

    test('create Application CR succeeds', () => {
      const result = kubectlApplyYaml(appYaml);
      expect(result.status).toBe(0);
    });

    test('Application CR is retrievable with correct spec', () => {
      const result = kubectl(`get ${APP} e2e-test-app -o jsonpath={.spec.owner}`);
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('test-team');
    });

    test('Application status subresource is patchable', () => {
      const patch = '{"status":{"phase":"Active","workloadCount":0}}';
      const result = kubectl(
        `patch ${APP} e2e-test-app --type merge --subresource status -p ${patch}`,
      );
      expect(result.status).toBe(0);
    });

    test('Application status reflects patch', () => {
      const result = kubectl(`get ${APP} e2e-test-app -o jsonpath={.status.phase}`);
      expect(result.stdout).toBe('Active');
    });
  });

  describe('Workload reconciliation', () => {
    const workloadYaml = `
apiVersion: distributed-core.dev/v1alpha1
kind: Workload
metadata:
  name: e2e-test-workload
  namespace: ${TEST_NS}
spec:
  image: nginx:1.25-alpine
  replicas: 2
  kind: Deployment
`;

    afterAll(() => { kubectlDeleteYaml(workloadYaml); });

    test('create Workload CR succeeds', () => {
      const result = kubectlApplyYaml(workloadYaml);
      expect(result.status).toBe(0);
    });

    test('Workload spec.image is persisted correctly', () => {
      const result = kubectl(`get ${WL} e2e-test-workload -n ${TEST_NS} -o jsonpath={.spec.image}`);
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('nginx:1.25-alpine');
    });

    test('Workload spec.replicas is accessible', () => {
      const result = kubectl(`get ${WL} e2e-test-workload -n ${TEST_NS} -o jsonpath={.spec.replicas}`);
      expect(result.stdout).toBe('2');
    });

    test('Workload status subresource is patchable', () => {
      const patch = JSON.stringify({
        status: {
          observedGeneration: 1,
          phase: 'Ready',
          readyReplicas: 2,
          deploymentRef: { name: 'e2e-test-workload' },
        },
      });
      const result = kubectl(
        `patch ${WL} e2e-test-workload -n ${TEST_NS} --type merge --subresource status -p ${patch}`,
      );
      expect(result.status).toBe(0);
    });

    test('Workload status phase reflects patch', () => {
      const result = kubectl(`get ${WL} e2e-test-workload -n ${TEST_NS} -o jsonpath={.status.phase}`);
      expect(result.stdout).toBe('Ready');
    });

    test('delete Workload CR succeeds', () => {
      const result = kubectl(`delete ${WL} e2e-test-workload -n ${TEST_NS}`);
      expect(result.status).toBe(0);
    });
  });

  describe('ResourceClaim provisioning', () => {
    const claimYaml = `
apiVersion: distributed-core.dev/v1alpha1
kind: ResourceClaim
metadata:
  name: e2e-cache
  namespace: ${TEST_NS}
spec:
  kind: KVStore
  resourceClassName: redis-dev
  size: small
  workload: e2e-test-workload
`;

    afterAll(() => { kubectlDeleteYaml(claimYaml); });

    test('create ResourceClaim CR succeeds', () => {
      const result = kubectlApplyYaml(claimYaml);
      expect(result.status).toBe(0);
    });

    test('ResourceClaim spec is persisted', () => {
      const result = kubectl(`get ${RC} e2e-cache -n ${TEST_NS} -o jsonpath={.spec.kind}`);
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('KVStore');
    });

    test('ResourceClaim status can be set to Ready', () => {
      const patch = JSON.stringify({
        status: {
          phase: 'Ready',
          endpoints: [{ address: 'redis://e2e-cache.svc:6379', role: 'primary' }],
        },
      });
      const result = kubectl(
        `patch ${RC} e2e-cache -n ${TEST_NS} --type merge --subresource status -p ${patch}`,
      );
      expect(result.status).toBe(0);
    });

    test('ResourceClaim status phase reflects patch', () => {
      const result = kubectl(`get ${RC} e2e-cache -n ${TEST_NS} -o jsonpath={.status.phase}`);
      expect(result.stdout).toBe('Ready');
    });
  });

  describe('ScalingPolicy', () => {
    const policyYaml = `
apiVersion: distributed-core.dev/v1alpha1
kind: ScalingPolicy
metadata:
  name: e2e-scaling
  namespace: ${TEST_NS}
spec:
  targetRef:
    kind: Deployment
    name: e2e-test-workload
  minReplicas: 2
  maxReplicas: 10
  metrics:
    - type: Resource
      resource:
        name: cpu
        target:
          type: Utilization
          averageUtilization: 70
`;

    afterAll(() => { kubectlDeleteYaml(policyYaml); });

    test('create ScalingPolicy CR succeeds', () => {
      const result = kubectlApplyYaml(policyYaml);
      expect(result.status).toBe(0);
    });

    test('ScalingPolicy spec persists min/maxReplicas', () => {
      const min = kubectl(`get ${SP} e2e-scaling -n ${TEST_NS} -o jsonpath={.spec.minReplicas}`);
      const max = kubectl(`get ${SP} e2e-scaling -n ${TEST_NS} -o jsonpath={.spec.maxReplicas}`);
      expect(min.stdout).toBe('2');
      expect(max.stdout).toBe('10');
    });

    test('ScalingPolicy targetRef is stored correctly', () => {
      const result = kubectl(
        `get ${SP} e2e-scaling -n ${TEST_NS} -o jsonpath={.spec.targetRef.name}`,
      );
      expect(result.stdout).toBe('e2e-test-workload');
    });
  });

  describe('Negative validation', () => {
    test('Workload without required image field is rejected', () => {
      const badYaml = `
apiVersion: distributed-core.dev/v1alpha1
kind: Workload
metadata:
  name: e2e-bad-workload
  namespace: ${TEST_NS}
spec:
  replicas: 1
`;
      const result = kubectlApplyYaml(badYaml);
      expect(result.status).not.toBe(0);
      expect(result.stderr.toLowerCase()).toContain('image');
    });

    test('Application with unknown field is rejected (strict decoding)', () => {
      const badYaml = `
apiVersion: distributed-core.dev/v1alpha1
kind: Application
metadata:
  name: e2e-bad-app
spec:
  owner: test
  description: bad
  environment: development
  bogusField: should-not-be-allowed
`;
      const result = kubectlApplyYaml(badYaml);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('bogusField');
    });

    test('ScalingPolicy without required targetRef is rejected', () => {
      const badYaml = `
apiVersion: distributed-core.dev/v1alpha1
kind: ScalingPolicy
metadata:
  name: e2e-bad-sp
  namespace: ${TEST_NS}
spec:
  maxReplicas: 5
`;
      const result = kubectlApplyYaml(badYaml);
      expect(result.status).not.toBe(0);
    });

    test('Workload with invalid kind enum is rejected', () => {
      const badYaml = `
apiVersion: distributed-core.dev/v1alpha1
kind: Workload
metadata:
  name: e2e-bad-kind
  namespace: ${TEST_NS}
spec:
  image: nginx:latest
  kind: InvalidKind
`;
      const result = kubectlApplyYaml(badYaml);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('Unsupported value');
    });

    test('Application with invalid environment enum is rejected', () => {
      const badYaml = `
apiVersion: distributed-core.dev/v1alpha1
kind: Application
metadata:
  name: e2e-bad-env
spec:
  owner: test
  description: bad
  environment: invalid-env
`;
      const result = kubectlApplyYaml(badYaml);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('Unsupported value');
    });
  });
});
