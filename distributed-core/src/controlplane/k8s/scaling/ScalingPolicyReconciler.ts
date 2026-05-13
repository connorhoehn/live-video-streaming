import type { ObjectApplier } from '../workload/types';
import type { ScalingPolicy, ScalingPolicyStatus } from './types';
import { buildHpa } from './HpaBuilder';

export interface ReconcileResult {
  requeue: boolean;
  requeueAfter?: number;
}

export interface WorkloadKindResolver {
  resolve(workloadName: string, namespace: string): Promise<'Deployment' | 'StatefulSet'>;
}

export class ScalingPolicyReconciler {
  private readonly applier: ObjectApplier;
  private readonly kindResolver: WorkloadKindResolver;

  constructor(applier: ObjectApplier, kindResolver: WorkloadKindResolver) {
    this.applier = applier;
    this.kindResolver = kindResolver;
  }

  async reconcile(policy: ScalingPolicy): Promise<ReconcileResult> {
    const namespace = policy.metadata.namespace ?? 'default';

    let workloadKind: 'Deployment' | 'StatefulSet';
    try {
      workloadKind = await this.kindResolver.resolve(policy.spec.workload, namespace);
    } catch (err) {
      await this.patchStatus(policy, {
        conditions: [
          {
            type: 'Ready',
            status: 'False',
            reason: 'WorkloadNotFound',
            message: `Workload "${policy.spec.workload}" not found: ${(err as Error).message}`,
            lastTransitionTime: new Date().toISOString(),
          },
        ],
      });
      return { requeue: true, requeueAfter: 15_000 };
    }

    const hpa = buildHpa(policy, workloadKind);

    try {
      await this.applier.apply(hpa);
    } catch (err) {
      await this.patchStatus(policy, {
        conditions: [
          {
            type: 'Ready',
            status: 'False',
            reason: 'ApplyFailed',
            message: (err as Error).message,
            lastTransitionTime: new Date().toISOString(),
          },
        ],
      });
      return { requeue: true, requeueAfter: 10_000 };
    }

    await this.patchStatus(policy, {
      observedGeneration: policy.metadata.generation,
      hpaName: hpa.metadata.name,
      conditions: [
        {
          type: 'Ready',
          status: 'True',
          reason: 'HpaApplied',
          message: `HPA "${hpa.metadata.name}" applied targeting ${workloadKind}/${policy.spec.workload}`,
          lastTransitionTime: new Date().toISOString(),
        },
      ],
    });

    return { requeue: false };
  }

  private async patchStatus(policy: ScalingPolicy, status: ScalingPolicyStatus): Promise<void> {
    try {
      await this.applier.apply({
        apiVersion: 'distributed-core.dev/v1alpha1',
        kind: 'ScalingPolicy',
        metadata: {
          name: policy.metadata.name,
          namespace: policy.metadata.namespace ?? 'default',
        },
        status,
      });
    } catch {
      // best-effort; never throws
    }
  }
}
