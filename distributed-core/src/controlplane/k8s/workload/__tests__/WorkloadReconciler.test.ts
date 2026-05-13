// src/controlplane/k8s/workload/__tests__/WorkloadReconciler.test.ts

import { describe, test, expect, beforeEach } from '@jest/globals';
import { WorkloadReconciler } from '../WorkloadReconciler';
import type { K8sObject, ObjectApplier, Workload } from '../types';

// ---------------------------------------------------------------------------
// In-memory ObjectApplier stub
// ---------------------------------------------------------------------------

function makeApplier(): ObjectApplier & { applied: K8sObject[]; deleted: string[] } {
  const applied: K8sObject[] = [];
  const deleted: string[] = [];
  return {
    applied,
    deleted,
    async apply(obj: K8sObject) { applied.push(obj); },
    async delete(apiVersion: string, kind: string, namespace: string, name: string) {
      deleted.push(`${apiVersion}/${kind}/${namespace}/${name}`);
    },
    async get(_apiVersion: string, _kind: string, _namespace: string, _name: string) {
      return null;
    },
  };
}

// ---------------------------------------------------------------------------
// Test workload builder
// ---------------------------------------------------------------------------

function makeWorkload(overrides: Partial<Workload['spec']> = {}): Workload {
  return {
    apiVersion: 'distributed-core.dev/v1alpha1',
    kind: 'Workload',
    metadata: {
      name: 'my-app',
      namespace: 'test-ns',
      uid: 'uid-1234',
      generation: 1,
    },
    spec: {
      image: 'my-app:latest',
      replicas: 2,
      ...overrides,
    },
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('WorkloadReconciler', () => {
  let applier: ReturnType<typeof makeApplier>;
  let reconciler: WorkloadReconciler;

  beforeEach(() => {
    applier = makeApplier();
    reconciler = new WorkloadReconciler({ applier });
  });

  describe('buildDesiredChild', () => {
    test('generates a Deployment for a stateless workload', () => {
      const workload = makeWorkload({ stateful: false });
      const child = reconciler.buildDesiredChild(workload);

      expect(child.kind).toBe('Deployment');
      expect(child.apiVersion).toBe('apps/v1');
      expect(child.metadata.name).toBe('my-app');
      expect(child.metadata.namespace).toBe('test-ns');
    });

    test('generates a StatefulSet when spec.stateful=true', () => {
      const workload = makeWorkload({ stateful: true });
      const child = reconciler.buildDesiredChild(workload);

      expect(child.kind).toBe('StatefulSet');
      expect(child.spec?.serviceName).toBe('my-app');
    });

    test('sets ownerReference pointing to the Workload', () => {
      const workload = makeWorkload();
      const child = reconciler.buildDesiredChild(workload);

      expect(child.metadata.ownerReferences).toHaveLength(1);
      const ref = child.metadata.ownerReferences![0];
      expect(ref.kind).toBe('Workload');
      expect(ref.name).toBe('my-app');
      expect(ref.uid).toBe('uid-1234');
      expect(ref.controller).toBe(true);
    });

    test('uses spec.replicas in the child', () => {
      const workload = makeWorkload({ replicas: 3 });
      const child = reconciler.buildDesiredChild(workload);

      expect(child.spec?.replicas).toBe(3);
    });

    test('defaults replicas to 1 when not specified', () => {
      const workload = makeWorkload({ replicas: undefined });
      const child = reconciler.buildDesiredChild(workload);

      expect(child.spec?.replicas).toBe(1);
    });

    test('container image is set from spec.image', () => {
      const workload = makeWorkload({ image: 'my-service:2.0.0' });
      const child = reconciler.buildDesiredChild(workload);
      const container = child.spec?.template?.spec?.containers[0];

      expect(container?.image).toBe('my-service:2.0.0');
    });

    test('workload label applied to pod template and child', () => {
      const workload = makeWorkload();
      const child = reconciler.buildDesiredChild(workload);

      expect(child.metadata.labels?.['distributed-core.dev/workload']).toBe('my-app');
      expect(child.spec?.selector?.matchLabels?.['distributed-core.dev/workload']).toBe('my-app');
    });
  });

  describe('reconcile', () => {
    test('applies the desired child and returns a success result', async () => {
      const workload = makeWorkload();
      const result = await reconciler.reconcile(workload);

      expect(applier.applied.length).toBeGreaterThanOrEqual(1);
      const childApply = applier.applied.find((o) => o.kind === 'Deployment');
      expect(childApply).toBeDefined();
      expect(result.reason).toContain('reconciled');
      expect(result.requeueAfterMs).toBeUndefined();
    });

    test('patches status after successful apply', async () => {
      const workload = makeWorkload();
      await reconciler.reconcile(workload);

      const statusPatch = applier.applied.find(
        (o) => o.kind === 'Workload' && o.spec?.status,
      );
      expect(statusPatch).toBeDefined();
      expect(statusPatch?.spec?.status?.childRef?.kind).toBe('Deployment');
    });

    test('requeues after 10s when applier throws', async () => {
      const failingApplier: ObjectApplier = {
        async apply() { throw new Error('API unavailable'); },
        async delete() { /* no-op */ },
        async get() { return null; },
      };
      const rec = new WorkloadReconciler({ applier: failingApplier });
      const result = await rec.reconcile(makeWorkload());

      expect(result.requeueAfterMs).toBe(10_000);
      expect(result.reason).toContain('API unavailable');
    });

    test('no-ops for delete-requested workloads', async () => {
      const workload = makeWorkload();
      workload.metadata.annotations = { 'distributed-core.dev/delete-requested': 'true' };

      const result = await reconciler.reconcile(workload);
      expect(applier.applied).toHaveLength(0);
      expect(result.reason).toContain('GC will handle');
    });
  });
});
