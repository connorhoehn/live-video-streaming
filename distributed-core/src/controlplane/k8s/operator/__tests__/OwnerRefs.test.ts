import { describe, test, expect } from '@jest/globals';
import { ownerRef, withOwner, isOwnedBy } from '../OwnerRefs';
import type { K8sObject } from '../../workload/types';

function makeOwner(): K8sObject {
  return {
    apiVersion: 'distributed-core.dev/v1alpha1',
    kind: 'Workload',
    metadata: { name: 'my-workload', namespace: 'default', uid: 'uid-123' },
  };
}

function makeChild(ownerRefs?: K8sObject['metadata']['ownerReferences']): K8sObject {
  return {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: { name: 'my-deploy', namespace: 'default', ownerReferences: ownerRefs },
  };
}

describe('OwnerRefs', () => {
  describe('ownerRef', () => {
    test('builds a controller ownerReference from an object', () => {
      const ref = ownerRef(makeOwner());
      expect(ref.apiVersion).toBe('distributed-core.dev/v1alpha1');
      expect(ref.kind).toBe('Workload');
      expect(ref.name).toBe('my-workload');
      expect(ref.uid).toBe('uid-123');
      expect(ref.controller).toBe(true);
      expect(ref.blockOwnerDeletion).toBe(true);
    });

    test('uses empty string when uid is undefined', () => {
      const owner = makeOwner();
      owner.metadata.uid = undefined;
      const ref = ownerRef(owner);
      expect(ref.uid).toBe('');
    });
  });

  describe('withOwner', () => {
    test('attaches ownerReferences to the child', () => {
      const owner = makeOwner();
      const child = makeChild();
      const result = withOwner(child, owner);
      expect(result.metadata.ownerReferences).toHaveLength(1);
      expect(result.metadata.ownerReferences![0].name).toBe('my-workload');
    });

    test('replaces existing ownerReferences', () => {
      const owner = makeOwner();
      const child = makeChild([{
        apiVersion: 'v1', kind: 'Other', name: 'old', uid: 'old-uid', controller: true, blockOwnerDeletion: true,
      }]);
      const result = withOwner(child, owner);
      expect(result.metadata.ownerReferences).toHaveLength(1);
      expect(result.metadata.ownerReferences![0].name).toBe('my-workload');
    });

    test('does not mutate the original object', () => {
      const owner = makeOwner();
      const child = makeChild();
      withOwner(child, owner);
      expect(child.metadata.ownerReferences).toBeUndefined();
    });
  });

  describe('isOwnedBy', () => {
    test('returns true when child has matching controller owner', () => {
      const owner = makeOwner();
      const child = withOwner(makeChild(), owner);
      expect(isOwnedBy(child, owner)).toBe(true);
    });

    test('returns false when no ownerReferences', () => {
      const owner = makeOwner();
      const child = makeChild();
      expect(isOwnedBy(child, owner)).toBe(false);
    });

    test('returns false when owner does not match', () => {
      const owner = makeOwner();
      const other: K8sObject = {
        apiVersion: 'v1', kind: 'Service',
        metadata: { name: 'other', namespace: 'default', uid: 'other-uid' },
      };
      const child = withOwner(makeChild(), other);
      expect(isOwnedBy(child, owner)).toBe(false);
    });

    test('returns false when ref exists but controller=false', () => {
      const owner = makeOwner();
      const child = makeChild([{
        apiVersion: owner.apiVersion, kind: owner.kind,
        name: owner.metadata.name, uid: 'uid-123',
        controller: false, blockOwnerDeletion: true,
      }]);
      expect(isOwnedBy(child, owner)).toBe(false);
    });
  });
});
