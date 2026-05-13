// src/controlplane/k8s/operator/ScalingPolicyController.ts
//
// Controller for ScalingPolicy CRs — integrates the ScalingPolicyReconciler
// (HPA path, hub#1354) and a new manual-replica path (hub#1353) into the
// standard Controller base class workqueue model.
//
// Mode dispatch:
//   spec.mode = 'manual' → patch Workload.spec.replicas to spec.replicas (or minReplicas ?? 1)
//   spec.mode = 'hpa'    → create/update autoscaling/v2.HorizontalPodAutoscaler

import { Controller, type ReconcileOutcome, type ReconcileRequest } from '../operator/Controller';
import type { ControllerOptions } from '../operator/Controller';
import type { ObjectApplier } from '../workload/types';
import type { ScalingPolicy } from './types';
import { buildHpa } from './HpaBuilder';

const SCALING_POLICY_API_VERSION = 'distributed-core.dev/v1alpha1';
const WORKLOAD_API_VERSION = 'distributed-core.dev/v1alpha1';

export class ScalingPolicyController extends Controller {
  constructor(opts: Omit<ControllerOptions, 'apiVersion' | 'kind'>) {
    super({ ...opts, apiVersion: SCALING_POLICY_API_VERSION, kind: 'ScalingPolicy' });
  }

  async reconcile(req: ReconcileRequest): Promise<ReconcileOutcome> {
    const { namespace, name } = req;
    const applier = this['applier'] as ObjectApplier;

    const raw = await applier.get(SCALING_POLICY_API_VERSION, 'ScalingPolicy', namespace, name);
    if (!raw) return { reason: `${namespace}/${name}: not found — deleted` };

    const policy = raw as unknown as ScalingPolicy;
    const mode = policy.spec.mode ?? 'hpa';

    try {
      if (mode === 'manual') {
        await this.reconcileManual(policy, applier);
      } else {
        await this.reconcileHpa(policy, applier);
      }

      await this.patchReady(applier, policy, 'True', 'Reconciled', `mode=${mode} applied`);
      return { reason: `${namespace}/${name}: reconciled mode=${mode}` };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.patchReady(applier, policy, 'False', 'ReconcileFailed', msg);
      return { requeueAfterMs: 15_000, reason: `${namespace}/${name}: failed: ${msg}` };
    }
  }

  private async reconcileManual(policy: ScalingPolicy, applier: ObjectApplier): Promise<void> {
    const { namespace } = policy.metadata;
    const workloadName = policy.spec.workload;
    const targetReplicas = policy.spec.replicas ?? policy.spec.minReplicas ?? 1;

    // Fetch the current Workload so we can preserve all other fields.
    const existing = await applier.get(WORKLOAD_API_VERSION, 'Workload', namespace, workloadName);
    if (!existing) {
      throw new Error(`Workload "${workloadName}" not found in namespace "${namespace}"`);
    }

    // Patch only spec.replicas — server-side apply merges the rest.
    await applier.apply({
      apiVersion: WORKLOAD_API_VERSION,
      kind: 'Workload',
      metadata: { name: workloadName, namespace },
      spec: { replicas: targetReplicas },
    });
  }

  private async reconcileHpa(policy: ScalingPolicy, applier: ObjectApplier): Promise<void> {
    const namespace = policy.metadata.namespace;
    const workloadName = policy.spec.workload;

    // Determine target kind from the live Workload object.
    const workload = await applier.get(WORKLOAD_API_VERSION, 'Workload', namespace, workloadName);
    const workloadKind = workload?.spec?.stateful === true ? 'StatefulSet' : 'Deployment';

    const hpa = buildHpa(policy, workloadKind as 'Deployment' | 'StatefulSet');
    await applier.apply(hpa);
  }

  private async patchReady(
    applier: ObjectApplier,
    policy: ScalingPolicy,
    status: 'True' | 'False',
    reason: string,
    message: string,
  ): Promise<void> {
    try {
      await applier.apply({
        apiVersion: SCALING_POLICY_API_VERSION,
        kind: 'ScalingPolicy',
        metadata: { name: policy.metadata.name, namespace: policy.metadata.namespace },
        spec: {
          status: {
            observedGeneration: policy.metadata.generation,
            conditions: [
              {
                type: 'Ready',
                status,
                reason,
                message,
                lastTransitionTime: new Date().toISOString(),
              },
            ],
          },
        },
      });
    } catch { /* best-effort */ }
  }
}
