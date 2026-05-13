// WorkloadStatusProjector — reads a Deployment/StatefulSet and writes the
// observed conditions + replica counts back into Workload.status.
//
// Called from WorkloadController.reconcile() after the child object is applied.
// Separating the projection logic allows independent testing without a full
// reconcile cycle.

import type { ObjectApplier, K8sObject } from './types';

const WORKLOAD_API_VERSION = 'distributed-core.dev/v1alpha1';

export interface K8sDeploymentStatus {
  availableReplicas?: number;
  readyReplicas?: number;
  updatedReplicas?: number;
  unavailableReplicas?: number;
  conditions?: Array<{
    type: string;
    status: 'True' | 'False' | 'Unknown';
    reason?: string;
    message?: string;
    lastTransitionTime?: string;
  }>;
}

export interface K8sStatefulSetStatus {
  availableReplicas?: number;
  readyReplicas?: number;
  updatedReplicas?: number;
  currentReplicas?: number;
  conditions?: Array<{
    type: string;
    status: 'True' | 'False' | 'Unknown';
    reason?: string;
    message?: string;
  }>;
}

export interface ProjectedWorkloadStatus {
  observedGeneration?: number;
  availableReplicas?: number;
  readyReplicas?: number;
  conditions?: Array<{
    type: string;
    status: 'True' | 'False' | 'Unknown';
    reason?: string;
    message?: string;
    lastTransitionTime?: string;
  }>;
  childRef?: { kind: 'Deployment' | 'StatefulSet'; name: string };
}

export class WorkloadStatusProjector {
  constructor(private readonly applier: ObjectApplier) {}

  async project(
    workloadName: string,
    workloadNamespace: string,
    childKind: 'Deployment' | 'StatefulSet',
    childName: string,
    observedGeneration?: number,
  ): Promise<void> {
    // Fetch the child object to read its status.
    const child = await this.applier.get(
      'apps/v1',
      childKind,
      workloadNamespace,
      childName,
    ) as (K8sObject & { status?: K8sDeploymentStatus | K8sStatefulSetStatus }) | null;

    const projected: ProjectedWorkloadStatus = {
      observedGeneration,
      childRef: { kind: childKind, name: childName },
    };

    if (child?.status) {
      const s = child.status as K8sDeploymentStatus;
      projected.availableReplicas = s.availableReplicas ?? 0;
      projected.readyReplicas = s.readyReplicas ?? 0;
      projected.conditions = s.conditions?.map((c) => ({
        type: c.type,
        status: c.status,
        reason: c.reason,
        message: c.message,
        lastTransitionTime: c.lastTransitionTime,
      }));
    }

    // Derive a synthetic Ready condition if not present.
    if (projected.conditions && !projected.conditions.find((c) => c.type === 'Ready')) {
      const available = projected.availableReplicas ?? 0;
      projected.conditions.push({
        type: 'Ready',
        status: available > 0 ? 'True' : 'False',
        reason: available > 0 ? 'MinimumReplicasAvailable' : 'MinimumReplicasUnavailable',
        lastTransitionTime: new Date().toISOString(),
      });
    }

    try {
      await this.applier.apply({
        apiVersion: WORKLOAD_API_VERSION,
        kind: 'Workload',
        metadata: { name: workloadName, namespace: workloadNamespace },
        status: projected,
      } as K8sObject);
    } catch {
      // Best-effort — status patch failures should not block reconcile.
    }
  }
}
