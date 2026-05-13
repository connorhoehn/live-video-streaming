import { describe, test, expect } from '@jest/globals';
import { ResourceClaimController, type ResourceClaim } from '../ResourceClaimController';
import { InMemoryObjectApplier } from '../../operator/__tests__/testHelpers';

function makeClaim(type: ResourceClaim['spec']['type'], overrides?: Partial<ResourceClaim['metadata']>): ResourceClaim {
  return {
    apiVersion: 'distributed-core.dev/v1alpha1',
    kind: 'ResourceClaim',
    metadata: { name: 'my-cache', namespace: 'app-ns', uid: 'claim-uid-1', generation: 1, ...overrides },
    spec: { workload: 'web-api', type },
  };
}

describe('ResourceClaimController', () => {
  let applier: InMemoryObjectApplier;
  let ctrl: ResourceClaimController;

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    ctrl = new ResourceClaimController({ applier });
  });

  describe('redis provisioning', () => {
    test('creates a StatefulSet and Service', async () => {
      const result = await ctrl.reconcile(makeClaim('redis'));
      expect(result.reason).toContain('provisioned redis');
      const sts = await applier.get('apps/v1', 'StatefulSet', 'app-ns', 'my-cache-redis');
      expect(sts).not.toBeNull();
      expect(sts!.spec.template.spec.containers[0].image).toBe('redis:7-alpine');
      const svc = await applier.get('v1', 'Service', 'app-ns', 'my-cache-redis');
      expect(svc).not.toBeNull();
      expect(svc!.spec.clusterIP).toBe('None');
    });

    test('writes connection string to status', async () => {
      await ctrl.reconcile(makeClaim('redis'));
      const status = await applier.get('distributed-core.dev/v1alpha1', 'ResourceClaim', 'app-ns', 'my-cache');
      expect(status!.status.connectionString).toBe('redis://my-cache-redis.app-ns.svc.cluster.local:6379');
      expect(status!.status.phase).toBe('Bound');
    });
  });

  describe('postgres provisioning', () => {
    test('creates a StatefulSet and Service', async () => {
      await ctrl.reconcile(makeClaim('postgres'));
      const sts = await applier.get('apps/v1', 'StatefulSet', 'app-ns', 'my-cache-postgres');
      expect(sts).not.toBeNull();
      expect(sts!.spec.template.spec.containers[0].image).toBe('postgres:16-alpine');
    });

    test('connection string includes database name', async () => {
      await ctrl.reconcile(makeClaim('postgres'));
      const status = await applier.get('distributed-core.dev/v1alpha1', 'ResourceClaim', 'app-ns', 'my-cache');
      expect(status!.status.connectionString).toContain('my-cache');
      expect(status!.status.connectionString).toContain('5432');
    });
  });

  describe('sqs provisioning', () => {
    test('creates a StatefulSet and Service', async () => {
      await ctrl.reconcile(makeClaim('sqs'));
      const sts = await applier.get('apps/v1', 'StatefulSet', 'app-ns', 'my-cache-sqs');
      expect(sts).not.toBeNull();
      expect(sts!.spec.template.spec.containers[0].image).toBe('softwaremill/elasticmq-native:latest');
    });

    test('connection string uses port 9324', async () => {
      await ctrl.reconcile(makeClaim('sqs'));
      const status = await applier.get('distributed-core.dev/v1alpha1', 'ResourceClaim', 'app-ns', 'my-cache');
      expect(status!.status.connectionString).toContain(':9324');
    });
  });

  describe('kafka provisioning', () => {
    test('creates a ConfigMap, StatefulSet, and Service', async () => {
      await ctrl.reconcile(makeClaim('kafka'));
      const cm = await applier.get('v1', 'ConfigMap', 'app-ns', 'my-cache-kafka-config');
      expect(cm).not.toBeNull();
      const sts = await applier.get('apps/v1', 'StatefulSet', 'app-ns', 'my-cache-kafka');
      expect(sts).not.toBeNull();
      const svc = await applier.get('v1', 'Service', 'app-ns', 'my-cache-kafka');
      expect(svc).not.toBeNull();
    });

    test('connection string uses port 9092', async () => {
      await ctrl.reconcile(makeClaim('kafka'));
      const status = await applier.get('distributed-core.dev/v1alpha1', 'ResourceClaim', 'app-ns', 'my-cache');
      expect(status!.status.connectionString).toContain(':9092');
    });
  });

  describe('edge cases', () => {
    test('delete-requested annotation short-circuits provisioning', async () => {
      const claim = makeClaim('redis', { annotations: { 'distributed-core.dev/delete-requested': 'true' } });
      const result = await ctrl.reconcile(claim);
      expect(result.reason).toContain('delete-requested');
      const sts = await applier.get('apps/v1', 'StatefulSet', 'app-ns', 'my-cache-redis');
      expect(sts).toBeNull();
    });

    test('sets ownerReferences when uid is present', async () => {
      await ctrl.reconcile(makeClaim('redis'));
      const sts = await applier.get('apps/v1', 'StatefulSet', 'app-ns', 'my-cache-redis');
      expect(sts!.metadata.ownerReferences).toHaveLength(1);
      expect(sts!.metadata.ownerReferences![0].uid).toBe('claim-uid-1');
    });

    test('omits ownerReferences when uid is missing', async () => {
      await ctrl.reconcile(makeClaim('redis', { uid: undefined }));
      const sts = await applier.get('apps/v1', 'StatefulSet', 'app-ns', 'my-cache-redis');
      expect(sts!.metadata.ownerReferences).toEqual([]);
    });
  });
});
