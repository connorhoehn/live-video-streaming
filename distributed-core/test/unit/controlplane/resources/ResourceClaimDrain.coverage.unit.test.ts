/**
 * Coverage tests for handleDrain (src/controlplane/k8s/resources/ResourceClaimDrain.ts).
 *
 * Tests all branches of the drain logic:
 *   - Non-deleted claim without finalizer → adds finalizer
 *   - Non-deleted claim already has finalizer → skips apply
 *   - Deletion pending, consumers all detached → removes finalizer
 *   - Deletion pending, all consumers still attached → emits event, returns blocked
 *   - Deletion pending, mixed consumers (some attached, some not) → blocked=true
 *   - Consumer namespace falls back to claim namespace (line 66)
 */

import { handleDrain } from '../../../../src/controlplane/k8s/resources/ResourceClaimDrain';
import { FINALIZER } from '../../../../src/controlplane/k8s/operator/Finalizers';
import type { K8sObject, ObjectApplier } from '../../../../src/controlplane/k8s/workload/types';
import type { EventRecorder } from '../../../../src/controlplane/k8s/operator/EventRecorder';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeApplier(overrides: Partial<ObjectApplier> = {}): jest.Mocked<ObjectApplier> {
  return {
    apply: jest.fn().mockResolvedValue(undefined),
    delete: jest.fn().mockResolvedValue(undefined),
    get: jest.fn().mockResolvedValue(null),
    ...overrides,
  } as jest.Mocked<ObjectApplier>;
}

function makeRecorder(): jest.Mocked<Pick<EventRecorder, 'record'>> {
  return { record: jest.fn().mockResolvedValue(undefined) };
}

function makeClaim(overrides: {
  name?: string;
  namespace?: string;
  finalizers?: string[];
  deletionTimestamp?: string | null;
  consumers?: Array<{ name: string; namespace?: string }>;
} = {}): K8sObject & { spec?: { consumers?: Array<{ name: string; namespace?: string }> } } {
  return {
    apiVersion: 'distributed-core.dev/v1alpha1',
    kind: 'ResourceClaim',
    metadata: {
      name: overrides.name ?? 'my-claim',
      namespace: overrides.namespace ?? 'default',
      uid: 'uid-1',
      finalizers: overrides.finalizers,
      deletionTimestamp: overrides.deletionTimestamp ?? null,
    },
    spec: overrides.consumers ? { consumers: overrides.consumers } : undefined,
  };
}

// ---------------------------------------------------------------------------
// Non-deleted claims (no deletionTimestamp)
// ---------------------------------------------------------------------------

describe('handleDrain — non-deleted claim', () => {
  it('adds RESOURCE_CLAIM finalizer when not present', async () => {
    const applier = makeApplier();
    const recorder = makeRecorder();
    const claim = makeClaim(); // no finalizers

    const result = await handleDrain(applier, recorder as any, claim);

    expect(result).toEqual({ blocked: false, consumers: [] });
    expect(applier.apply).toHaveBeenCalledTimes(1);
    const applied = (applier.apply as jest.Mock).mock.calls[0][0] as K8sObject;
    expect(applied.metadata.finalizers).toContain(FINALIZER.RESOURCE_CLAIM);
  });

  it('skips apply when RESOURCE_CLAIM finalizer is already present', async () => {
    const applier = makeApplier();
    const recorder = makeRecorder();
    const claim = makeClaim({ finalizers: [FINALIZER.RESOURCE_CLAIM] });

    const result = await handleDrain(applier, recorder as any, claim);

    expect(result).toEqual({ blocked: false, consumers: [] });
    expect(applier.apply).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Deleted claims (deletionTimestamp set) — all consumers detached
// ---------------------------------------------------------------------------

describe('handleDrain — deletion pending, no consumers', () => {
  it('removes the finalizer and returns blocked=false', async () => {
    const applier = makeApplier();
    const recorder = makeRecorder();
    const claim = makeClaim({
      deletionTimestamp: new Date().toISOString(),
      finalizers: [FINALIZER.RESOURCE_CLAIM],
      consumers: [],
    });

    const result = await handleDrain(applier, recorder as any, claim);

    expect(result).toEqual({ blocked: false, consumers: [] });
    const applied = (applier.apply as jest.Mock).mock.calls[0][0] as K8sObject;
    expect(applied.metadata.finalizers).not.toContain(FINALIZER.RESOURCE_CLAIM);
    expect(recorder.record).not.toHaveBeenCalled();
  });

  it('removes finalizer when spec is absent (no consumers)', async () => {
    const applier = makeApplier();
    const recorder = makeRecorder();
    // No spec at all → consumers default to []
    const claim: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'ResourceClaim',
      metadata: {
        name: 'bare-claim',
        namespace: 'ns',
        deletionTimestamp: '2026-01-01T00:00:00Z',
        finalizers: [FINALIZER.RESOURCE_CLAIM],
      },
    };

    const result = await handleDrain(applier, recorder as any, claim);
    expect(result.blocked).toBe(false);
    expect(applier.apply).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Deletion pending — consumers still attached
// ---------------------------------------------------------------------------

describe('handleDrain — deletion pending, consumers attached', () => {
  it('returns blocked=true with consumer names when all consumers are present', async () => {
    const applier = makeApplier({
      get: jest.fn().mockResolvedValue({ apiVersion: 'x', kind: 'Workload', metadata: { name: 'w', namespace: 'ns' } }),
    });
    const recorder = makeRecorder();
    const claim = makeClaim({
      deletionTimestamp: new Date().toISOString(),
      consumers: [{ name: 'worker-a' }, { name: 'worker-b' }],
    });

    const result = await handleDrain(applier, recorder as any, claim);

    expect(result.blocked).toBe(true);
    expect(result.consumers).toHaveLength(2);
    expect(result.consumers).toContain('default/worker-a');
    expect(result.consumers).toContain('default/worker-b');
    expect(recorder.record).toHaveBeenCalledTimes(1);
    expect(applier.apply).not.toHaveBeenCalled();
  });

  it('uses consumer.namespace when specified instead of claim namespace', async () => {
    const applier = makeApplier({
      get: jest.fn().mockResolvedValue({ apiVersion: 'x', kind: 'Workload', metadata: { name: 'w', namespace: 'other-ns' } }),
    });
    const recorder = makeRecorder();
    const claim = makeClaim({
      deletionTimestamp: new Date().toISOString(),
      namespace: 'claim-ns',
      consumers: [{ name: 'remote-worker', namespace: 'other-ns' }],
    });

    const result = await handleDrain(applier, recorder as any, claim);

    expect(result.blocked).toBe(true);
    expect(result.consumers).toContain('other-ns/remote-worker');
    // get() called with consumer's own namespace
    expect(applier.get).toHaveBeenCalledWith(
      expect.any(String), 'Workload', 'other-ns', 'remote-worker',
    );
  });
});

// ---------------------------------------------------------------------------
// Mixed: some consumers detached, some still attached
// ---------------------------------------------------------------------------

describe('handleDrain — mixed consumer attachment state', () => {
  it('blocks only when at least one consumer is still attached', async () => {
    const getMock = jest.fn()
      .mockResolvedValueOnce(null) // worker-a detached
      .mockResolvedValueOnce({ apiVersion: 'x', kind: 'Workload', metadata: { name: 'b', namespace: 'ns' } }); // worker-b attached

    const applier = makeApplier({ get: getMock });
    const recorder = makeRecorder();
    const claim = makeClaim({
      deletionTimestamp: new Date().toISOString(),
      consumers: [{ name: 'worker-a' }, { name: 'worker-b' }],
    });

    const result = await handleDrain(applier, recorder as any, claim);

    expect(result.blocked).toBe(true);
    expect(result.consumers).toHaveLength(1);
    expect(result.consumers).toContain('default/worker-b');
    expect(result.consumers).not.toContain('default/worker-a');
  });

  it('removes finalizer and returns blocked=false when all consumers detach', async () => {
    const applier = makeApplier({ get: jest.fn().mockResolvedValue(null) }); // all detached
    const recorder = makeRecorder();
    const claim = makeClaim({
      deletionTimestamp: new Date().toISOString(),
      finalizers: [FINALIZER.RESOURCE_CLAIM],
      consumers: [{ name: 'ex-worker' }],
    });

    const result = await handleDrain(applier, recorder as any, claim);

    expect(result.blocked).toBe(false);
    expect(applier.apply).toHaveBeenCalledTimes(1);
    expect(recorder.record).not.toHaveBeenCalled();
  });
});
