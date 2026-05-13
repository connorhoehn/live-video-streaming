// src/controlplane/k8s/workload/WorkloadReconciler.ts
//
// Skeleton reconciler for the Workload CRD (hub#1527).
// Watches Workload CR events, computes the desired child object (Deployment
// or StatefulSet), and applies it via the injected ObjectApplier.
//
// Design notes:
// - No direct dependency on @kubernetes/client-node; callers inject ObjectApplier.
// - The reconcile() method is idempotent: safe to call on any event type.
// - Child generators (PodSpecBuilder, probe builder, etc.) are added in follow-on
//   tasks (hub#1528–1532) and plugged in here.

import type {
  K8sObject,
  ObjectApplier,
  ReconcileResult,
  Workload,
  WorkloadStatus,
} from './types';
import { buildDeployment } from './DeploymentGenerator';
import { buildStatefulSet } from './StatefulSetGenerator';
import { buildJob } from './JobGenerator';
import { buildCronJob } from './CronJobGenerator';

const WORKLOAD_API_VERSION = 'distributed-core.dev/v1alpha1';
const FIELD_MANAGER = 'distributed-core-operator';

export interface WorkloadReconcilerOptions {
  applier: ObjectApplier;
}

export class WorkloadReconciler {
  private readonly applier: ObjectApplier;

  constructor(opts: WorkloadReconcilerOptions) {
    this.applier = opts.applier;
  }

  /**
   * Reconcile a single Workload CR. Called by the watch loop for every
   * add/update/delete event. Returns a ReconcileResult that may request
   * a requeue (e.g. after a transient failure).
   */
  async reconcile(workload: Workload): Promise<ReconcileResult> {
    const { name, namespace } = workload.metadata;
    const key = `${namespace}/${name}`;

    // Deleted workloads: the garbage collector will clean up owned children
    // via ownerReferences. Nothing to do here.
    if (workload.metadata.annotations?.['distributed-core.dev/delete-requested'] === 'true') {
      return { reason: `${key}: delete-requested, GC will handle children` };
    }

    try {
      const desired = this.buildDesiredChild(workload);
      await this.applier.apply(desired);

      await this.patchStatus(workload, {
        observedGeneration: workload.metadata.generation,
        childRef: {
          kind: desired.kind as 'Deployment' | 'StatefulSet',
          name: desired.metadata.name,
        },
        conditions: [
          {
            type: 'Ready',
            status: 'True',
            reason: 'Reconciled',
            message: `Child ${desired.kind} applied`,
            lastTransitionTime: new Date().toISOString(),
          },
        ],
      });

      return { reason: `${key}: reconciled → ${desired.kind}/${desired.metadata.name}` };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);

      await this.patchStatus(workload, {
        observedGeneration: workload.metadata.generation,
        conditions: [
          {
            type: 'Ready',
            status: 'False',
            reason: 'ReconcileFailed',
            message: msg,
            lastTransitionTime: new Date().toISOString(),
          },
        ],
      });

      // Requeue after 10 s for transient errors
      return { requeueAfterMs: 10_000, reason: `${key}: reconcile failed: ${msg}` };
    }
  }

  /**
   * Compute the desired child object from the Workload spec.
   * Delegates to the appropriate generator based on spec.kind (or legacy spec.stateful).
   *
   * Replica management (hub#1538):
   *   - Static path (no ScalingPolicy): spec.replicas is written directly to the child
   *     Deployment/StatefulSet's .spec.replicas. This is the default behaviour.
   *   - HPA path (ScalingPolicy with mode=hpa): when the ScalingPolicyController creates
   *     an HPA for this Workload, the reconciler should stop managing .spec.replicas so the
   *     HPA can control it. That gate is added in hub#1353/1354 once the HPA reconciler lands.
   */
  buildDesiredChild(workload: Workload): K8sObject {
    const kind = workload.spec.kind;
    if (kind === 'oneShot') return buildJob(workload);
    if (kind === 'cron') return buildCronJob(workload);
    if (kind === 'statefulService' || workload.spec.stateful === true) return buildStatefulSet(workload);
    return buildDeployment(workload);
  }

  /** Patches the Workload status sub-resource. Best-effort — never throws. */
  private async patchStatus(workload: Workload, status: WorkloadStatus): Promise<void> {
    try {
      await this.applier.apply({
        apiVersion: WORKLOAD_API_VERSION,
        kind: 'Workload',
        metadata: {
          name: workload.metadata.name,
          namespace: workload.metadata.namespace,
        },
        spec: { status } as K8sObject['spec'],
      });
    } catch {
      // Status update is best-effort; the reconcile loop will retry on the next event.
    }
  }
}
