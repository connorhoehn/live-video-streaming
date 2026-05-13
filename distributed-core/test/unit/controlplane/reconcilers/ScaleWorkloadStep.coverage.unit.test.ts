/**
 * Coverage tests for ScaleWorkloadStep
 * (src/controlplane/operator/reconcilers/ScaleWorkloadStep.ts).
 *
 * Mocks KubeConfig.makeApiClient so no real cluster is needed. Covers:
 *   - Invalid replicas (non-integer, negative) fast path (line 67-69)
 *   - getNamespacedCustomObject throws → returns failure (lines 78-81)
 *   - patchNamespacedCustomObject throws → returns failure (lines 91-93)
 *   - Success without waitForReady (lines 111-115)
 *   - waitForReady=true, ready quickly → success (lines 100-109)
 *   - waitForReady=true, times out → failure (line 103-108)
 *   - namespace defaults to constructor default
 */

import { ScaleWorkloadStep } from '../../../../src/controlplane/operator/reconcilers/ScaleWorkloadStep';
import { KubeConfig } from '@kubernetes/client-node';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface FakeApiClient {
  getNamespacedCustomObject: jest.Mock;
  patchNamespacedCustomObject: jest.Mock;
}

function makeApiClient(overrides: Partial<FakeApiClient> = {}): FakeApiClient {
  return {
    getNamespacedCustomObject: jest.fn().mockResolvedValue({
      body: { spec: { replicas: 2 } },
    }),
    patchNamespacedCustomObject: jest.fn().mockResolvedValue({}),
    ...overrides,
  };
}

function makeStep(apiClient: FakeApiClient, defaultNamespace = 'test-ns'): ScaleWorkloadStep {
  const kc = {
    makeApiClient: jest.fn().mockReturnValue(apiClient),
  } as unknown as KubeConfig;
  return new ScaleWorkloadStep(kc, defaultNamespace);
}

// ---------------------------------------------------------------------------
// Invalid replicas fast path
// ---------------------------------------------------------------------------

describe('ScaleWorkloadStep — invalid replicas', () => {
  it('returns failure for a non-integer replicas value', async () => {
    const api = makeApiClient();
    const step = makeStep(api);
    const result = await step.execute({ workloadName: 'my-app', replicas: 1.5 });
    expect(result.success).toBe(false);
    expect(result.message).toContain('Invalid replicas value');
    expect(api.getNamespacedCustomObject).not.toHaveBeenCalled();
  });

  it('returns failure for negative replicas', async () => {
    const api = makeApiClient();
    const step = makeStep(api);
    const result = await step.execute({ workloadName: 'my-app', replicas: -1 });
    expect(result.success).toBe(false);
    expect(result.message).toContain('Invalid replicas value');
  });

  it('accepts replicas=0 as valid', async () => {
    const api = makeApiClient();
    const step = makeStep(api);
    const result = await step.execute({ workloadName: 'w', replicas: 0 });
    expect(result.success).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// GET failure
// ---------------------------------------------------------------------------

describe('ScaleWorkloadStep — getNamespacedCustomObject failure', () => {
  it('returns failure when GET throws', async () => {
    const api = makeApiClient({
      getNamespacedCustomObject: jest.fn().mockRejectedValue(new Error('not found')),
    });
    const step = makeStep(api);
    const result = await step.execute({ workloadName: 'missing', replicas: 3 });
    expect(result.success).toBe(false);
    expect(result.message).toContain('Failed to fetch Workload');
    expect(result.message).toContain('not found');
  });

  it('includes the workload path in the error message', async () => {
    const api = makeApiClient({
      getNamespacedCustomObject: jest.fn().mockRejectedValue(new Error('oops')),
    });
    const step = makeStep(api, 'prod-ns');
    const result = await step.execute({ workloadName: 'api-worker', replicas: 2, namespace: 'custom-ns' });
    expect(result.message).toContain('custom-ns/api-worker');
  });
});

// ---------------------------------------------------------------------------
// PATCH failure
// ---------------------------------------------------------------------------

describe('ScaleWorkloadStep — patchNamespacedCustomObject failure', () => {
  it('returns failure when PATCH throws', async () => {
    const api = makeApiClient({
      patchNamespacedCustomObject: jest.fn().mockRejectedValue(new Error('forbidden')),
    });
    const step = makeStep(api);
    const result = await step.execute({ workloadName: 'w', replicas: 3 });
    expect(result.success).toBe(false);
    expect(result.message).toContain('Failed to patch Workload');
    expect(result.message).toContain('forbidden');
    // previousReplicas captured before patch failure
    expect(result.previousReplicas).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Success without waitForReady
// ---------------------------------------------------------------------------

describe('ScaleWorkloadStep — success path', () => {
  it('returns success with previousReplicas and correct message', async () => {
    const api = makeApiClient();
    const step = makeStep(api);
    const result = await step.execute({ workloadName: 'app', replicas: 5 });
    expect(result.success).toBe(true);
    expect(result.previousReplicas).toBe(2);
    expect(result.message).toContain('from 2 to 5 replicas');
  });

  it('uses the custom namespace param when provided', async () => {
    const api = makeApiClient();
    const step = makeStep(api, 'default-ns');
    await step.execute({ workloadName: 'w', replicas: 1, namespace: 'override-ns' });
    expect(api.getNamespacedCustomObject).toHaveBeenCalledWith(
      expect.any(String), expect.any(String), 'override-ns', expect.any(String), 'w',
    );
  });

  it('falls back to the constructor namespace when no namespace param', async () => {
    const api = makeApiClient();
    const step = makeStep(api, 'my-default');
    await step.execute({ workloadName: 'w', replicas: 1 });
    expect(api.getNamespacedCustomObject).toHaveBeenCalledWith(
      expect.any(String), expect.any(String), 'my-default', expect.any(String), 'w',
    );
  });

  it('returns ? for previousReplicas when spec.replicas is absent', async () => {
    const api = makeApiClient({
      getNamespacedCustomObject: jest.fn().mockResolvedValue({ body: {} }),
    });
    const step = makeStep(api);
    const result = await step.execute({ workloadName: 'w', replicas: 3 });
    expect(result.success).toBe(true);
    expect(result.message).toContain('from ? to 3');
  });
});

// ---------------------------------------------------------------------------
// waitForReady paths
// ---------------------------------------------------------------------------

describe('ScaleWorkloadStep — waitForReady', () => {
  it('returns success when readyReplicas reaches target quickly', async () => {
    const api = makeApiClient({
      // First GET (fetch current), then GET inside _waitForReady (ready immediately)
      getNamespacedCustomObject: jest.fn()
        .mockResolvedValueOnce({ body: { spec: { replicas: 2 } } }) // fetch
        .mockResolvedValueOnce({ body: { spec: { replicas: 4 }, status: { readyReplicas: 4 } } }), // poll
    });
    const step = makeStep(api);
    const result = await step.execute({ workloadName: 'w', replicas: 4, waitForReady: true, waitTimeoutSeconds: 60 });
    expect(result.success).toBe(true);
    expect(result.message).toContain('from 2 to 4 replicas');
  });

  it('returns failure when waitForReady times out (waitTimeoutSeconds=0)', async () => {
    const api = makeApiClient({
      getNamespacedCustomObject: jest.fn()
        .mockResolvedValueOnce({ body: { spec: { replicas: 2 } } }) // fetch
        .mockResolvedValue({ body: { status: { readyReplicas: 0 } } }), // poll: never ready
    });
    const step = makeStep(api);
    // waitTimeoutSeconds=0 → deadline is already past, loop never runs → returns false
    const result = await step.execute({ workloadName: 'w', replicas: 4, waitForReady: true, waitTimeoutSeconds: 0 });
    expect(result.success).toBe(false);
    expect(result.message).toContain('timed out waiting for readiness');
    expect(result.previousReplicas).toBe(2);
  });

  it('handles transient GET error during wait poll without crashing', async () => {
    const api = makeApiClient({
      getNamespacedCustomObject: jest.fn()
        .mockResolvedValueOnce({ body: { spec: { replicas: 1 } } }) // initial fetch
        .mockRejectedValueOnce(new Error('transient'))              // first poll fails
        .mockResolvedValueOnce({ body: { status: { readyReplicas: 3 } } }), // second poll succeeds
    });
    const step = makeStep(api);
    const result = await step.execute({
      workloadName: 'w',
      replicas: 3,
      waitForReady: true,
      waitTimeoutSeconds: 3600, // long enough
    });
    expect(result.success).toBe(true);
  });
});
