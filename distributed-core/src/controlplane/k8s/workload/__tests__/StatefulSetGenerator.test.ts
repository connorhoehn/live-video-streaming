// src/controlplane/k8s/workload/__tests__/StatefulSetGenerator.test.ts

import { describe, test, expect } from '@jest/globals';
import { buildStatefulSet } from '../StatefulSetGenerator';
import type { Workload } from '../types';

function makeWorkload(spec: Partial<Workload['spec']> = {}): Workload {
  return {
    apiVersion: 'distributed-core.dev/v1alpha1',
    kind: 'Workload',
    metadata: { name: 'my-db', namespace: 'data', uid: 'uid-xyz', generation: 1 },
    spec: { image: 'postgres:16', stateful: true, ...spec },
  };
}

describe('buildStatefulSet (hub#1532)', () => {
  test('apiVersion and kind', () => {
    const s = buildStatefulSet(makeWorkload());
    expect(s.apiVersion).toBe('apps/v1');
    expect(s.kind).toBe('StatefulSet');
  });

  test('name and namespace', () => {
    const s = buildStatefulSet(makeWorkload());
    expect(s.metadata.name).toBe('my-db');
    expect(s.metadata.namespace).toBe('data');
  });

  test('serviceName equals workload name', () => {
    const s = buildStatefulSet(makeWorkload());
    expect(s.spec?.serviceName).toBe('my-db');
  });

  test('ownerReference targets the Workload', () => {
    const s = buildStatefulSet(makeWorkload());
    const ref = s.metadata.ownerReferences![0];
    expect(ref.kind).toBe('Workload');
    expect(ref.uid).toBe('uid-xyz');
    expect(ref.controller).toBe(true);
  });

  test('replicas from spec', () => {
    const s = buildStatefulSet(makeWorkload({ replicas: 3 }));
    expect(s.spec?.replicas).toBe(3);
  });

  test('podManagementPolicy=OrderedReady', () => {
    const s = buildStatefulSet(makeWorkload());
    expect(s.spec?.podManagementPolicy).toBe('OrderedReady');
  });

  test('updateStrategy=RollingUpdate', () => {
    const s = buildStatefulSet(makeWorkload());
    expect(s.spec?.updateStrategy?.type).toBe('RollingUpdate');
  });

  test('volumeClaimTemplates from spec.storage', () => {
    const s = buildStatefulSet(makeWorkload({
      storage: {
        volumeClaimTemplates: [
          { name: 'data', size: '10Gi', storageClassName: 'fast', accessModes: ['ReadWriteOnce'] },
        ],
      },
    }));
    const vcts = s.spec?.volumeClaimTemplates;
    expect(vcts).toHaveLength(1);
    expect(vcts[0].metadata.name).toBe('data');
    expect(vcts[0].spec.resources.requests.storage).toBe('10Gi');
    expect(vcts[0].spec.storageClassName).toBe('fast');
  });

  test('empty volumeClaimTemplates when no storage spec', () => {
    const s = buildStatefulSet(makeWorkload({ storage: undefined }));
    expect(s.spec?.volumeClaimTemplates).toHaveLength(0);
  });

  test('accessModes defaults to ReadWriteOnce', () => {
    const s = buildStatefulSet(makeWorkload({
      storage: { volumeClaimTemplates: [{ name: 'logs', size: '5Gi' }] },
    }));
    expect(s.spec?.volumeClaimTemplates[0].spec.accessModes).toEqual(['ReadWriteOnce']);
  });

  test('pod template has security context', () => {
    const s = buildStatefulSet(makeWorkload());
    const podSpec = s.spec?.template?.spec;
    expect(podSpec?.securityContext?.runAsNonRoot).toBe(true);
  });
});
