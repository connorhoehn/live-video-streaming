// src/controlplane/k8s/workload/HeadlessServiceBuilder.ts
//
// Builds the headless v1.Service (clusterIP: None) that a StatefulSet requires
// for stable Pod DNS names (pod-0.svc.namespace.svc.cluster.local).
// The service name matches the StatefulSet.spec.serviceName convention — same
// as the Workload name — so Pods are reachable at <pod>.<workload>.<ns>.svc.

import type { K8sObject, OwnerReference, Workload } from './types';

const FIELD_MANAGER = 'distributed-core-operator';

/**
 * Returns a headless v1.Service owned by the Workload.
 * The caller is responsible for applying (and garbage-collecting) it alongside
 * the StatefulSet.
 */
export function buildHeadlessService(workload: Workload): K8sObject {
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

  return {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: {
      name,
      namespace,
      labels: {
        'app.kubernetes.io/name': name,
        'app.kubernetes.io/managed-by': FIELD_MANAGER,
        'distributed-core.dev/headless': 'true',
      },
      ownerReferences: [ownerRef],
    },
    spec: {
      clusterIP: 'None',
      selector,
      // publishNotReadyAddresses=true lets pods discover peers before readiness,
      // which is required for consensus bootstrapping (Raft, etc.).
      publishNotReadyAddresses: true,
      ports: [],
    },
  };
}
