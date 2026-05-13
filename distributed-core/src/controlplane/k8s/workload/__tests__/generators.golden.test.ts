// generators.golden.test.ts — snapshot tests for K8s manifest generators.
//
// Hub#1556: feeds Workload CR fixtures through buildDeployment / buildStatefulSet
// and snapshots the output.  Jest's --updateSnapshot flag regenerates golden files
// when the generator output intentionally changes.
//
// Run:
//   npx jest generators.golden                         # verify against snapshot
//   npx jest generators.golden -- -u                  # regenerate snapshots

import { describe, test, expect } from '@jest/globals';
import { buildDeployment } from '../DeploymentGenerator';
import { buildStatefulSet } from '../StatefulSetGenerator';
import type { Workload } from '../types';

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function makeWorkload(overrides: Partial<Workload> = {}): Workload {
  return {
    apiVersion: 'distributed-core.dev/v1alpha1',
    kind: 'Workload',
    metadata: {
      name: 'test-app',
      namespace: 'default',
      uid: 'uid-golden-test',
      generation: 3,
      ...overrides.metadata,
    },
    spec: {
      image: 'test-app:1.0.0',
      replicas: 2,
      ...overrides.spec,
    },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Deployment snapshots
// ---------------------------------------------------------------------------

describe('buildDeployment golden snapshots', () => {
  test('minimal workload', () => {
    const d = buildDeployment(makeWorkload());
    expect(d).toMatchSnapshot();
  });

  test('workload with resources and probes', () => {
    const d = buildDeployment(makeWorkload({
      spec: {
        image: 'my-api:2.0.0',
        replicas: 3,
        resources: {
          requests: { cpu: '100m', memory: '128Mi' },
          limits: { cpu: '500m', memory: '512Mi' },
        },
        probes: {
          liveness: { httpGet: { path: '/healthz', port: 8080 }, initialDelaySeconds: 10 },
          readiness: { httpGet: { path: '/readyz', port: 8080 }, initialDelaySeconds: 5 },
        },
      },
    }));
    expect(d).toMatchSnapshot();
  });

  test('workload with env vars and envFrom', () => {
    const d = buildDeployment(makeWorkload({
      spec: {
        image: 'worker:latest',
        env: [
          { name: 'LOG_LEVEL', value: 'info' },
          { name: 'SECRET_KEY', valueFrom: { secretKeyRef: { name: 'app-secret', key: 'key' } } },
        ],
        envFrom: [{ configMapRef: { name: 'app-config' } }],
      },
    }));
    expect(d).toMatchSnapshot();
  });

  test('workload with single replica', () => {
    const d = buildDeployment(makeWorkload({ spec: { image: 'singleton:v1', replicas: 1 } }));
    expect(d).toMatchSnapshot();
  });

  test('workload with custom terminationGracePeriodSeconds', () => {
    const d = buildDeployment(makeWorkload({
      spec: { image: 'graceful:v1', terminationGracePeriodSeconds: 60 },
    }));
    expect(d).toMatchSnapshot();
  });
});

// ---------------------------------------------------------------------------
// StatefulSet snapshots
// ---------------------------------------------------------------------------

describe('buildStatefulSet golden snapshots', () => {
  test('minimal stateful workload', () => {
    const s = buildStatefulSet(makeWorkload({
      spec: {
        image: 'db:1.0.0',
        stateful: true,
        storage: { volumeClaimTemplates: [{ name: 'data', storageClassName: 'standard', accessModes: ['ReadWriteOnce'], size: '10Gi' }] },
      },
    }));
    expect(s).toMatchSnapshot();
  });

  test('stateful workload with replicas', () => {
    const s = buildStatefulSet(makeWorkload({
      spec: {
        image: 'redis:7',
        replicas: 3,
        stateful: true,
        storage: { volumeClaimTemplates: [{ name: 'data', storageClassName: 'fast-ssd', accessModes: ['ReadWriteOnce'], size: '5Gi' }] },
      },
    }));
    expect(s).toMatchSnapshot();
  });

  test('stateful workload with resources', () => {
    const s = buildStatefulSet(makeWorkload({
      spec: {
        image: 'postgres:15',
        stateful: true,
        storage: { volumeClaimTemplates: [{ name: 'pgdata', storageClassName: 'standard', accessModes: ['ReadWriteOnce'], size: '50Gi' }] },
        resources: {
          requests: { cpu: '500m', memory: '1Gi' },
          limits: { cpu: '2000m', memory: '4Gi' },
        },
        env: [{ name: 'POSTGRES_DB', value: 'mydb' }],
      },
    }));
    expect(s).toMatchSnapshot();
  });
});

// ---------------------------------------------------------------------------
// Structural invariants (not snapshots — explicit assertions)
// ---------------------------------------------------------------------------

describe('generator structural invariants', () => {
  test('Deployment selector matches pod template labels', () => {
    const d = buildDeployment(makeWorkload());
    const spec = d.spec as { selector: { matchLabels: Record<string, string> }; template: { metadata: { labels: Record<string, string> } } };
    const selectorKeys = Object.keys(spec.selector.matchLabels);
    for (const key of selectorKeys) {
      expect(spec.template.metadata.labels[key]).toBe(spec.selector.matchLabels[key]);
    }
  });

  test('ownerReference is set on Deployment', () => {
    const d = buildDeployment(makeWorkload());
    const ownerRefs = d.metadata.ownerReferences ?? [];
    expect(ownerRefs.length).toBeGreaterThan(0);
    expect(ownerRefs[0].kind).toBe('Workload');
    expect(ownerRefs[0].uid).toBe('uid-golden-test');
  });

  test('StatefulSet has volumeClaimTemplates', () => {
    const s = buildStatefulSet(makeWorkload({
      spec: { image: 'db:1', stateful: true, storage: { volumeClaimTemplates: [{ name: 'data', storageClassName: 'standard', accessModes: ['ReadWriteOnce'], size: '1Gi' }] } },
    }));
    const spec = s.spec as { volumeClaimTemplates?: unknown[] };
    expect(spec.volumeClaimTemplates).toBeDefined();
    expect((spec.volumeClaimTemplates ?? []).length).toBeGreaterThan(0);
  });

  test('Deployment uses RollingUpdate strategy', () => {
    const d = buildDeployment(makeWorkload());
    const spec = d.spec as { strategy?: { type?: string } };
    expect(spec.strategy?.type).toBe('RollingUpdate');
  });
});
