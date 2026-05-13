// src/controlplane/k8s/operator/Finalizers.ts
//
// Standard finalizer name constants and add/remove helpers for distributed-core
// controllers. All finalizer names follow the dcore.io/<kind>-finalizer pattern.

import type { K8sObject } from '../workload/types';

// ── Finalizer name constants ──────────────────────────────────────────────────

export const FINALIZER = {
  WORKLOAD: 'dcore.io/workload-finalizer',
  APPLICATION: 'dcore.io/application-finalizer',
  RESOURCE_CLAIM: 'dcore.io/resourceclaim-finalizer',
  SCALING_POLICY: 'dcore.io/scalingpolicy-finalizer',
  ALERT_RULE: 'dcore.io/alertrule-finalizer',
  RUNBOOK: 'dcore.io/runbook-finalizer',
} as const;

export type FinalizerName = (typeof FINALIZER)[keyof typeof FINALIZER];

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Returns true if the object has the given finalizer in its metadata. */
export function hasFinalizer(obj: K8sObject, finalizer: string): boolean {
  const fins = obj.metadata.finalizers;
  return Array.isArray(fins) && fins.includes(finalizer);
}

/**
 * Returns a copy of obj's metadata.finalizers with the given entry added.
 * No-op if already present.
 */
export function addFinalizer(obj: K8sObject, finalizer: string): string[] {
  const fins: string[] = Array.from(obj.metadata.finalizers ?? []);
  if (!fins.includes(finalizer)) fins.push(finalizer);
  return fins;
}

/**
 * Returns a copy of obj's metadata.finalizers with the given entry removed.
 * No-op if not present.
 */
export function removeFinalizer(obj: K8sObject, finalizer: string): string[] {
  const fins: string[] = Array.from(obj.metadata.finalizers ?? []);
  return fins.filter((f) => f !== finalizer);
}

/**
 * Returns true if obj has a non-null deletionTimestamp, meaning it is pending
 * garbage collection and finalizers should now run their cleanup logic.
 */
export function isDeletionPending(obj: K8sObject): boolean {
  const ts = obj.metadata.deletionTimestamp;
  return ts != null && ts !== '';
}
