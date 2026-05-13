import { describe, test, expect, beforeEach } from '@jest/globals';
import { ApplicationController, Application } from '../ApplicationController';
import { InMemoryObjectApplier } from '../../operator/__tests__/testHelpers';
import type { K8sObject } from '../../workload/types';

describe('ApplicationController', () => {
  let applier: InMemoryObjectApplier;
  let controller: ApplicationController;

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    controller = new ApplicationController({
      name: 'application',
      applier,
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
    });
  });

  test('reconcile adds finalizer when missing', async () => {
    const app: Application = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      metadata: {
        name: 'my-app',
        namespace: 'default',
        uid: 'app-123',
      },
      spec: {},
    };
    applier.seed(app);

    await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      namespace: 'default',
      name: 'my-app',
    });

    const updated = applier.applied.filter(
      (o: K8sObject) => o.kind === 'Application' && o.metadata.name === 'my-app'
    );
    expect(updated.length).toBeGreaterThan(0);
    expect((updated[0] as Application).metadata.finalizers).toContain(
      'distributed-core.dev/application-protection'
    );
  });

  test('reconcile creates namespace for Application', async () => {
    const app: Application = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      metadata: {
        name: 'test-app',
        namespace: 'default',
        uid: 'app-456',
        finalizers: ['distributed-core.dev/application-protection'],
      },
      spec: {},
    };
    applier.seed(app);

    await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      namespace: 'default',
      name: 'test-app',
    });

    const namespaces = applier.applied.filter((o: K8sObject) => o.kind === 'Namespace');
    expect(namespaces).toHaveLength(1);
    expect(namespaces[0].metadata.name).toBe('dcore-app-test-app');
  });

  test('reconcile creates ServiceAccount in app namespace', async () => {
    const app: Application = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      metadata: {
        name: 'with-sa',
        namespace: 'default',
        finalizers: ['distributed-core.dev/application-protection'],
      },
      spec: {},
    };
    applier.seed(app);

    await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      namespace: 'default',
      name: 'with-sa',
    });

    const serviceAccounts = applier.applied.filter(
      (o: K8sObject) => o.kind === 'ServiceAccount'
    );
    expect(serviceAccounts.length).toBeGreaterThan(0);
    expect(serviceAccounts[0].metadata.namespace).toBe('dcore-app-with-sa');
  });

  test('reconcile returns not-found outcome when Application deleted', async () => {
    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      namespace: 'default',
      name: 'missing',
    });
    expect(outcome.reason).toContain('not found');
  });

  test('handleDeletion removes finalizer after draining workloads', async () => {
    const app: Application = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      metadata: {
        name: 'to-delete',
        namespace: 'default',
        deletionTimestamp: new Date().toISOString(),
        finalizers: ['distributed-core.dev/application-protection'],
      },
      spec: {
        workloads: ['wl-1', 'wl-2'],
      },
    };
    applier.seed(app);

    await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      namespace: 'default',
      name: 'to-delete',
    });

    // Should have attempted to delete workloads
    expect(applier.deleted.filter((d) => d.kind === 'Workload').length).toBeGreaterThan(0);

    // Should have removed finalizer
    const updated = applier.applied.filter(
      (o: K8sObject) => o.kind === 'Application' && o.metadata.name === 'to-delete'
    );
    const finalizers = (updated[updated.length - 1] as Application).metadata.finalizers ?? [];
    expect(finalizers).not.toContain('distributed-core.dev/application-protection');
  });

  test('reconcile patches status with observedGeneration', async () => {
    const app: Application = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      metadata: {
        name: 'status-app',
        namespace: 'default',
        generation: 5,
        finalizers: ['distributed-core.dev/application-protection'],
      },
      spec: {},
    };
    applier.seed(app);

    await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      namespace: 'default',
      name: 'status-app',
    });

    const statusPatches = applier.applied.filter(
      (o: K8sObject) =>
        o.kind === 'Application' && o.metadata.name === 'status-app' && (o as Application).status
    );
    expect(statusPatches.length).toBeGreaterThan(0);
    expect((statusPatches[statusPatches.length - 1] as Application).status?.observedGeneration).toBe(5);
  });
});
