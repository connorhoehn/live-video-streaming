// src/controlplane/k8s/workload/JobGenerator.ts
//
// Generates batch/v1.Job for oneShot Workloads (hub#1533).
// A Job runs the pod template to completion exactly once (backoffLimit=3).

import type { K8sObject, OwnerReference, Workload } from './types';
import { buildPodSpec } from './PodSpecBuilder';

const FIELD_MANAGER = 'distributed-core-operator';

/**
 * Builds a batch/v1.Job from a Workload with kind=oneShot.
 * The pod template's restartPolicy is set to OnFailure so Kubernetes handles
 * transient container crashes without creating a new Pod immediately.
 */
export function buildJob(workload: Workload): K8sObject {
  const { name, namespace, uid = '', generation } = workload.metadata;

  const ownerRef: OwnerReference = {
    apiVersion: 'distributed-core.dev/v1alpha1',
    kind: 'Workload',
    name,
    uid,
    controller: true,
    blockOwnerDeletion: true,
  };

  const matchLabels = { 'distributed-core.dev/workload': name };

  const labels = {
    ...matchLabels,
    'app.kubernetes.io/name': name,
    'app.kubernetes.io/managed-by': FIELD_MANAGER,
    ...(generation !== undefined ? { 'distributed-core.dev/generation': String(generation) } : {}),
  };

  const podSpec = buildPodSpec(name, workload.spec);

  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {
      name,
      namespace,
      labels,
      ownerReferences: [ownerRef],
    },
    spec: {
      backoffLimit: 3,
      selector: { matchLabels },
      template: {
        metadata: { labels: matchLabels },
        spec: { ...podSpec, restartPolicy: 'OnFailure' },
      },
    },
  };
}
