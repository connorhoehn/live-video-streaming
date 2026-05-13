// src/controlplane/k8s/workload/StatefulSetGenerator.ts
//
// Generates apps/v1.StatefulSet for stateful Workloads (hub#1532).

import type { K8sObject, OwnerReference, Workload } from './types';
import { buildPodSpec } from './PodSpecBuilder';

const FIELD_MANAGER = 'distributed-core-operator';

/**
 * Builds an apps/v1.StatefulSet from a stateful Workload CR.
 * volumeClaimTemplates are derived from spec.storage.volumeClaimTemplates.
 */
export function buildStatefulSet(workload: Workload): K8sObject {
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

  const volumeClaimTemplates = (workload.spec.storage?.volumeClaimTemplates ?? []).map((vct) => ({
    metadata: { name: vct.name },
    spec: {
      accessModes: vct.accessModes ?? ['ReadWriteOnce'],
      storageClassName: vct.storageClassName,
      resources: { requests: { storage: vct.size } },
    },
  }));

  return {
    apiVersion: 'apps/v1',
    kind: 'StatefulSet',
    metadata: {
      name,
      namespace,
      labels,
      ownerReferences: [ownerRef],
    },
    spec: {
      serviceName: name,
      replicas: workload.spec.replicas ?? 1,
      selector: { matchLabels },
      podManagementPolicy: 'OrderedReady',
      updateStrategy: { type: 'RollingUpdate' },
      template: {
        metadata: { labels: matchLabels },
        spec: buildPodSpec(name, workload.spec),
      },
      volumeClaimTemplates,
    },
  };
}
