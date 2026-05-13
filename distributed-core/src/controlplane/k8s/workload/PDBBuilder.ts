// src/controlplane/k8s/workload/PDBBuilder.ts
//
// Builds a policy/v1.PodDisruptionBudget owned by the Workload.
// Called by WorkloadReconciler when spec.availability is set.
//
// Exactly one of minAvailable / maxUnavailable must be supplied in the spec;
// if both are omitted no PDB should be created (caller's responsibility).

import type { AvailabilitySpec, K8sObject, OwnerReference, Workload } from './types';

const FIELD_MANAGER = 'distributed-core-operator';

/**
 * Returns a policy/v1.PodDisruptionBudget for the Workload, or null if
 * spec.availability is unset or has neither field populated.
 */
export function buildPDB(workload: Workload): K8sObject | null {
  const avail: AvailabilitySpec | undefined = workload.spec.availability;
  if (!avail || (avail.minAvailable == null && avail.maxUnavailable == null)) {
    return null;
  }

  const { name, namespace, uid = '' } = workload.metadata;

  const ownerRef: OwnerReference = {
    apiVersion: 'distributed-core.dev/v1alpha1',
    kind: 'Workload',
    name,
    uid,
    controller: true,
    blockOwnerDeletion: true,
  };

  const selector = { 'distributed-core.dev/workload': name };

  const pdbSpec: Record<string, unknown> = {
    selector: { matchLabels: selector },
  };

  // Prefer minAvailable; fall back to maxUnavailable.
  if (avail.minAvailable != null) {
    pdbSpec['minAvailable'] = avail.minAvailable;
  } else {
    pdbSpec['maxUnavailable'] = avail.maxUnavailable;
  }

  return {
    apiVersion: 'policy/v1',
    kind: 'PodDisruptionBudget',
    metadata: {
      name,
      namespace,
      labels: {
        'app.kubernetes.io/name': name,
        'app.kubernetes.io/managed-by': FIELD_MANAGER,
      },
      ownerReferences: [ownerRef],
    },
    spec: pdbSpec,
  };
}
