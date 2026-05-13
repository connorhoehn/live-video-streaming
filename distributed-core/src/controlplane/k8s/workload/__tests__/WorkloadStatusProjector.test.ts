import { describe, test, expect, beforeEach } from '@jest/globals';
import { WorkloadStatusProjector } from '../WorkloadStatusProjector';
import { InMemoryObjectApplier } from '../../operator/__tests__/testHelpers';

describe('WorkloadStatusProjector', () => {
  let applier: InMemoryObjectApplier;
  let projector: WorkloadStatusProjector;

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    projector = new WorkloadStatusProjector(applier);
  });

  test('projects child status onto Workload', async () => {
    applier.seed({
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: { name: 'web', namespace: 'default' },
      status: { availableReplicas: 3, readyReplicas: 3, conditions: [{ type: 'Available', status: 'True' }] },
    });

    await projector.project('web', 'default', 'Deployment', 'web', 5);

    const wl = await applier.get('distributed-core.dev/v1alpha1', 'Workload', 'default', 'web');
    expect(wl).not.toBeNull();
    expect(wl!.status.observedGeneration).toBe(5);
    expect(wl!.status.childRef).toEqual({ kind: 'Deployment', name: 'web' });
    expect(wl!.status.availableReplicas).toBe(3);
    expect(wl!.status.readyReplicas).toBe(3);
  });

  test('adds synthetic Ready condition when not present', async () => {
    applier.seed({
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: { name: 'api', namespace: 'prod' },
      status: { availableReplicas: 2, readyReplicas: 2, conditions: [{ type: 'Progressing', status: 'True' }] },
    });

    await projector.project('api', 'prod', 'Deployment', 'api', 1);

    const wl = await applier.get('distributed-core.dev/v1alpha1', 'Workload', 'prod', 'api');
    const ready = wl!.status.conditions.find((c: { type: string }) => c.type === 'Ready');
    expect(ready).toBeDefined();
    expect(ready!.status).toBe('True');
    expect(ready!.reason).toBe('MinimumReplicasAvailable');
  });

  test('synthetic Ready is False when no available replicas', async () => {
    applier.seed({
      apiVersion: 'apps/v1',
      kind: 'StatefulSet',
      metadata: { name: 'db', namespace: 'ns' },
      status: { availableReplicas: 0, readyReplicas: 0, conditions: [{ type: 'Progressing', status: 'True' }] },
    });

    await projector.project('db', 'ns', 'StatefulSet', 'db', 2);

    const wl = await applier.get('distributed-core.dev/v1alpha1', 'Workload', 'ns', 'db');
    const ready = wl!.status.conditions.find((c: { type: string }) => c.type === 'Ready');
    expect(ready!.status).toBe('False');
    expect(ready!.reason).toBe('MinimumReplicasUnavailable');
  });

  test('handles missing child gracefully', async () => {
    await projector.project('ghost', 'default', 'Deployment', 'ghost', 1);

    const wl = await applier.get('distributed-core.dev/v1alpha1', 'Workload', 'default', 'ghost');
    expect(wl!.status.childRef).toEqual({ kind: 'Deployment', name: 'ghost' });
    expect(wl!.status.availableReplicas).toBeUndefined();
  });

  test('does not add Ready condition when conditions are absent', async () => {
    applier.seed({
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: { name: 'new', namespace: 'ns' },
      status: { availableReplicas: 1 },
    });

    await projector.project('new', 'ns', 'Deployment', 'new', 1);

    const wl = await applier.get('distributed-core.dev/v1alpha1', 'Workload', 'ns', 'new');
    expect(wl!.status.conditions).toBeUndefined();
  });
});
