// src/controlplane/k8s/resources/ResourceClaimDrain.ts
//
// Finalizer logic for graceful ResourceClaim drain (hub#1345).
//
// Pattern:
//   1. When a ResourceClaim is created, the reconciler adds DRAIN_FINALIZER.
//   2. When deletionTimestamp is set, the reconciler calls handleDeletion().
//   3. handleDeletion() checks spec.consumers. If any are still attached it:
//      - Emits a DrainPending Event listing the consumer names.
//      - Returns { requeue: true } so the loop retries.
//   4. Once all consumers detach (spec.consumers empty / absent), the finalizer
//      is removed, allowing the GC to proceed.
//
// "Consumer attached" means the consumer Workload still exists in the cluster.
// The consumer is responsible for removing itself from spec.consumers before or
// upon deletion.

import type { ObjectApplier, K8sObject } from '../workload/types';
import { hasFinalizer, addFinalizer, removeFinalizer, isDeletionPending, FINALIZER } from '../operator/Finalizers';
import { EventRecorder } from '../operator/EventRecorder';

const CLAIM_API_VERSION = 'distributed-core.dev/v1alpha1';
const WORKLOAD_API_VERSION = 'distributed-core.dev/v1alpha1';

export interface DrainResult {
  blocked: boolean;
  consumers: string[];
}

/**
 * Called during every reconcile of a ResourceClaim.
 *
 * - Ensures the drain finalizer is present on new claims.
 * - When deletionTimestamp is set, checks live consumers and either blocks or
 *   removes the finalizer.
 *
 * Returns { blocked: true, consumers: [...] } when deletion must wait.
 * Returns { blocked: false, consumers: [] } when safe to proceed with deletion.
 */
export async function handleDrain(
  applier: ObjectApplier,
  recorder: EventRecorder,
  claim: K8sObject & { spec?: { consumers?: Array<{ name: string; namespace?: string }> } },
): Promise<DrainResult> {
  const { name, namespace } = claim.metadata;

  // ── Ensure finalizer is registered on non-deleted claims ──────────────────
  if (!isDeletionPending(claim)) {
    if (!hasFinalizer(claim, FINALIZER.RESOURCE_CLAIM)) {
      await applier.apply({
        ...claim,
        metadata: {
          ...claim.metadata,
          finalizers: addFinalizer(claim, FINALIZER.RESOURCE_CLAIM),
        },
      });
    }
    return { blocked: false, consumers: [] };
  }

  // ── Deletion pending — check live consumers ───────────────────────────────
  const consumers = claim.spec?.consumers ?? [];
  const stillAttached: string[] = [];

  for (const consumer of consumers) {
    const consumerNs = consumer.namespace ?? namespace;
    const existing = await applier.get(WORKLOAD_API_VERSION, 'Workload', consumerNs, consumer.name);
    if (existing) {
      stillAttached.push(`${consumerNs}/${consumer.name}`);
    }
  }

  if (stillAttached.length > 0) {
    await recorder.record(
      { namespace, name, uid: claim.metadata.uid },
      'ResourceClaim',
      CLAIM_API_VERSION,
      'Warning',
      'DrainPending',
      `Waiting for consumers to detach: ${stillAttached.join(', ')}`,
    );
    return { blocked: true, consumers: stillAttached };
  }

  // ── All consumers detached — remove finalizer to allow GC ────────────────
  await applier.apply({
    ...claim,
    metadata: {
      ...claim.metadata,
      finalizers: removeFinalizer(claim, FINALIZER.RESOURCE_CLAIM),
    },
  });
  return { blocked: false, consumers: [] };
}
