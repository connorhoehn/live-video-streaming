// src/controlplane/k8s/workload/DeploymentGenerator.ts
//
// Generates apps/v1.Deployment for stateless Workloads (hub#1531).

import type { K8sObject, OwnerReference, Workload } from './types';
import { buildPodSpec } from './PodSpecBuilder';

const FIELD_MANAGER = 'distributed-core-operator';

/**
 * Builds an apps/v1.Deployment from a stateless Workload CR.
 * Uses RollingUpdate strategy with 25% maxUnavailable / maxSurge.
 */
export function buildDeployment(workload: Workload): K8sObject {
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

  return {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: {
      name,
      namespace,
      labels,
      ownerReferences: [ownerRef],
    },
    spec: {
      replicas: workload.spec.replicas ?? 1,
      selector: { matchLabels },
      template: {
        metadata: { labels: matchLabels },
        spec: buildPodSpec(name, workload.spec),
      },
      strategy: {
        type: 'RollingUpdate',
        rollingUpdate: { maxUnavailable: '25%', maxSurge: '25%' },
      },
    },
  };
}
