// src/controlplane/k8s/operator/OwnerRefs.ts
//
// Helper for building metadata.ownerReferences entries with controller:true
// and blockOwnerDeletion:true. These are the standard settings for K8s
// garbage-collection cascade delete: when the owner is deleted, the API server
// automatically deletes all objects referencing it as a controller owner.
//
// Unit-testable without a live cluster. Cascade-delete integration tests require
// an envtest apiserver (see test setup in hub#1340).

import type { K8sObject, OwnerReference } from '../workload/types';

/**
 * Builds an ownerReference that makes obj a controller-owned child.
 * Pass this into metadata.ownerReferences of the child object.
 *
 * The uid must be the owner's metadata.uid from the live cluster. In unit
 * tests use a placeholder string such as 'test-uid'.
 */
export function ownerRef(owner: K8sObject): OwnerReference {
  return {
    apiVersion: owner.apiVersion,
    kind: owner.kind,
    name: owner.metadata.name,
    uid: owner.metadata.uid ?? '',
    controller: true,
    blockOwnerDeletion: true,
  };
}

/**
 * Returns a copy of obj with ownerReferences set to [ownerRef(owner)].
 * Any pre-existing ownerReferences are replaced — a child should have at most
 * one controller owner.
 */
export function withOwner<T extends K8sObject>(obj: T, owner: K8sObject): T {
  return {
    ...obj,
    metadata: {
      ...obj.metadata,
      ownerReferences: [ownerRef(owner)],
    },
  };
}

/**
 * Returns true when obj's ownerReferences contain a controller-owner entry
 * pointing at the given owner (matched by apiVersion, kind, and name).
 */
export function isOwnedBy(obj: K8sObject, owner: K8sObject): boolean {
  return (obj.metadata.ownerReferences ?? []).some(
    (ref) =>
      ref.controller === true &&
      ref.apiVersion === owner.apiVersion &&
      ref.kind === owner.kind &&
      ref.name === owner.metadata.name,
  );
}
