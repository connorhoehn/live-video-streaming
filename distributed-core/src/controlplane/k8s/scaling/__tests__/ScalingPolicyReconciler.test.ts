import { ScalingPolicyReconciler } from '../ScalingPolicyReconciler';
import type { ScalingPolicy } from '../types';

function makePolicy(overrides: Partial<ScalingPolicy['spec']> = {}): ScalingPolicy {
  return {
    apiVersion: 'distributed-core.dev/v1alpha1',
    kind: 'ScalingPolicy',
    metadata: { name: 'my-policy', namespace: 'distributed-core', generation: 1 },
    spec: {
      workload: 'my-service',
      minReplicas: 2,
      maxReplicas: 10,
      metrics: [
        {
          type: 'Resource',
          resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 70 } },
        },
      ],
      ...overrides,
    },
  };
}

function makeApplier() {
  const applied: unknown[] = [];
  return {
    apply: async (obj: unknown) => { applied.push(obj); },
    delete: async () => {},
    get: async () => null,
    applied,
  };
}

function makeResolver(kind: 'Deployment' | 'StatefulSet' = 'Deployment') {
  return { resolve: async () => kind };
}

describe('ScalingPolicyReconciler', () => {
  test('applies HPA and returns requeue=false on success', async () => {
    const applier = makeApplier();
    const reconciler = new ScalingPolicyReconciler(applier, makeResolver());
    const result = await reconciler.reconcile(makePolicy());

    expect(result.requeue).toBe(false);
    expect(applier.applied).toHaveLength(2); // [0]=HPA, [1]=status patch
    const hpa = applier.applied[0] as Record<string, unknown>;
    expect(hpa['apiVersion']).toBe('autoscaling/v2');
    expect(hpa['kind']).toBe('HorizontalPodAutoscaler');
  });

  test('HPA name is "<workload>-hpa"', async () => {
    const applier = makeApplier();
    const reconciler = new ScalingPolicyReconciler(applier, makeResolver());
    await reconciler.reconcile(makePolicy());

    const hpa = applier.applied[0] as { metadata: { name: string } };
    expect(hpa.metadata.name).toBe('my-service-hpa');
  });

  test('scaleTargetRef points to Deployment when resolver returns Deployment', async () => {
    const applier = makeApplier();
    const reconciler = new ScalingPolicyReconciler(applier, makeResolver('Deployment'));
    await reconciler.reconcile(makePolicy());

    const hpa = applier.applied[0] as { spec: { scaleTargetRef: { kind: string; name: string } } };
    expect(hpa.spec.scaleTargetRef.kind).toBe('Deployment');
    expect(hpa.spec.scaleTargetRef.name).toBe('my-service');
  });

  test('scaleTargetRef points to StatefulSet when resolver returns StatefulSet', async () => {
    const applier = makeApplier();
    const reconciler = new ScalingPolicyReconciler(applier, makeResolver('StatefulSet'));
    await reconciler.reconcile(makePolicy());

    const hpa = applier.applied[0] as { spec: { scaleTargetRef: { kind: string } } };
    expect(hpa.spec.scaleTargetRef.kind).toBe('StatefulSet');
  });

  test('patches status with Ready=True on success', async () => {
    const applier = makeApplier();
    const reconciler = new ScalingPolicyReconciler(applier, makeResolver());
    await reconciler.reconcile(makePolicy());

    // applied[0] = HPA, applied[1] = status patch
    expect(applier.applied).toHaveLength(2);
    const patch = applier.applied[1] as { status: { conditions: Array<{ type: string; status: string }> } };
    expect(patch.status.conditions[0].type).toBe('Ready');
    expect(patch.status.conditions[0].status).toBe('True');
  });

  test('requeues when workload resolver throws', async () => {
    const applier = makeApplier();
    const failingResolver = { resolve: async () => { throw new Error('not found'); } };
    const reconciler = new ScalingPolicyReconciler(applier, failingResolver);
    const result = await reconciler.reconcile(makePolicy());

    expect(result.requeue).toBe(true);
    // only the status patch apply was called (no HPA)
    expect(applier.applied).toHaveLength(1);
    const patch = applier.applied[0] as { status: { conditions: Array<{ reason: string }> } };
    expect(patch.status.conditions[0].reason).toBe('WorkloadNotFound');
  });

  test('requeues when applier.apply throws', async () => {
    let applyCallCount = 0;
    const failingApplier = {
      applied: [] as unknown[],
      apply: async () => { applyCallCount++; throw new Error('api server error'); },
      delete: async () => {},
      get: async () => null,
    };
    const reconciler = new ScalingPolicyReconciler(failingApplier, makeResolver());
    const result = await reconciler.reconcile(makePolicy());

    expect(result.requeue).toBe(true);
    expect(result.requeueAfter).toBe(10_000);
  });

  test('HPA carries ownerReference back to ScalingPolicy', async () => {
    const applier = makeApplier();
    const reconciler = new ScalingPolicyReconciler(applier, makeResolver());
    const policy = makePolicy();
    policy.metadata.uid = 'abc-123';
    await reconciler.reconcile(policy);

    const hpa = applier.applied[0] as { metadata: { ownerReferences: Array<{ kind: string; uid: string; controller: boolean }> } };
    expect(hpa.metadata.ownerReferences[0].kind).toBe('ScalingPolicy');
    expect(hpa.metadata.ownerReferences[0].uid).toBe('abc-123');
    expect(hpa.metadata.ownerReferences[0].controller).toBe(true);
  });

  test('behavior scaleDown is forwarded to HPA', async () => {
    const applier = makeApplier();
    const reconciler = new ScalingPolicyReconciler(applier, makeResolver());
    await reconciler.reconcile(makePolicy({
      scaleDown: { stabilizationWindowSeconds: 300, policies: [{ type: 'Percent', value: 50, periodSeconds: 60 }] },
    }));

    const hpa = applier.applied[0] as { spec: { behavior: { scaleDown: { stabilizationWindowSeconds: number } } } };
    expect(hpa.spec.behavior?.scaleDown?.stabilizationWindowSeconds).toBe(300);
  });
});
