// WorkloadController — reconciles Workload CRs into Deployment/StatefulSet + Service.
//
// Extends Controller base class; uses WorkloadReconciler internally for the
// actual object generation so generation logic stays testable in isolation.
// The controller layer handles:
//   - Owner references for cascade delete
//   - Service provisioning alongside the compute object
//   - Requeue-after on partial failure

import { Controller, ControllerOptions, ReconcileRequest, ReconcileOutcome } from '../operator/Controller';
import { buildDeployment } from './DeploymentGenerator';
import { buildStatefulSet } from './StatefulSetGenerator';
import type { K8sObject, OwnerReference, Workload } from './types';

const WORKLOAD_API_VERSION = 'distributed-core.dev/v1alpha1';
const FIELD_MANAGER = 'distributed-core-operator';

export type WorkloadControllerOptions = ControllerOptions;

export class WorkloadController extends Controller {
  constructor(opts: WorkloadControllerOptions) {
    super({ ...opts, apiVersion: WORKLOAD_API_VERSION, kind: 'Workload' });
  }

  async reconcile(req: ReconcileRequest): Promise<ReconcileOutcome> {
    const key = `${req.namespace}/${req.name}`;
    const workload = await this.applier.get(WORKLOAD_API_VERSION, 'Workload', req.namespace, req.name) as Workload | null;

    if (!workload) {
      return { reason: `${key}: not found (likely deleted)` };
    }

    const { name, namespace, uid, generation } = workload.metadata;
    const ownerRefs = uid
      ? [{ apiVersion: WORKLOAD_API_VERSION, kind: 'Workload', name, uid, controller: true, blockOwnerDeletion: true }]
      : [];

    // Build child compute object (Deployment or StatefulSet).
    const isStateful = !!workload.spec.stateful;
    const childObj: K8sObject = isStateful
      ? buildStatefulSet(workload)
      : buildDeployment(workload);

    // Attach owner reference so deletion cascades.
    childObj.metadata = {
      ...childObj.metadata,
      ownerReferences: ownerRefs,
    };

    await this.applier.apply(childObj);

    // Provision a ClusterIP Service for the Workload.
    await this.applier.apply(this.buildService(workload, namespace, ownerRefs));

    // Patch status with the child reference.
    await this.patchStatus(workload, childObj, generation);

    return {
      reason: `${key}: applied ${childObj.kind} + Service`,
      requeueAfterMs: 30_000,   // periodic sync to pick up Deployment condition changes
    };
  }

  private buildService(workload: Workload, namespace: string, ownerRefs: OwnerReference[]): K8sObject {
    const name = `${workload.metadata.name}-svc`;
    return {
      apiVersion: 'v1',
      kind: 'Service',
      metadata: {
        name,
        namespace,
        labels: {
          'app.kubernetes.io/name': workload.metadata.name,
          'app.kubernetes.io/managed-by': FIELD_MANAGER,
        },
        ownerReferences: ownerRefs,
      },
      spec: {
        selector: { 'app.kubernetes.io/name': workload.metadata.name },
        ports: [{ name: 'http', port: 8080, targetPort: 8080, protocol: 'TCP' }],
        type: 'ClusterIP',
      },
    };
  }

  private async patchStatus(workload: Workload, child: K8sObject, generation?: number): Promise<void> {
    try {
      await this.applier.apply({
        apiVersion: WORKLOAD_API_VERSION,
        kind: 'Workload',
        metadata: { name: workload.metadata.name, namespace: workload.metadata.namespace },
        status: {
          observedGeneration: generation,
          childRef: { kind: child.kind as 'Deployment' | 'StatefulSet', name: child.metadata.name },
        },
      } as K8sObject);
    } catch {
      // Best-effort.
    }
  }
}
