// src/controlplane/k8s/workload/CronJobGenerator.ts
//
// Generates batch/v1.CronJob for cron Workloads (hub#1533).
// Requires spec.schedule to be set on the Workload (standard cron expression).

import type { K8sObject, OwnerReference, Workload } from './types';
import { buildPodSpec } from './PodSpecBuilder';

const FIELD_MANAGER = 'distributed-core-operator';

/**
 * Builds a batch/v1.CronJob from a Workload with kind=cron.
 * Throws if spec.schedule is not set.
 */
export function buildCronJob(workload: Workload): K8sObject {
  const { name, namespace, uid = '', generation } = workload.metadata;
  const schedule = workload.spec.schedule;
  if (!schedule) {
    throw new Error(`Workload ${namespace}/${name}: spec.schedule is required for kind=cron`);
  }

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
    kind: 'CronJob',
    metadata: {
      name,
      namespace,
      labels,
      ownerReferences: [ownerRef],
    },
    spec: {
      schedule,
      concurrencyPolicy: workload.spec.concurrencyPolicy ?? 'Forbid',
      successfulJobsHistoryLimit: 3,
      failedJobsHistoryLimit: 1,
      jobTemplate: {
        metadata: { labels },
        spec: {
          backoffLimit: 3,
          template: {
            metadata: { labels: matchLabels },
            spec: { ...podSpec, restartPolicy: 'OnFailure' },
          },
        },
      },
    },
  };
}
