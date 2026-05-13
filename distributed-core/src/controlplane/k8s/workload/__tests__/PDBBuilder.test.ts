import { describe, test, expect } from '@jest/globals';
import { buildPDB } from '../PDBBuilder';
import type { Workload } from '../types';

function makeWorkload(availability?: Workload['spec']['availability']): Workload {
  return {
    apiVersion: 'distributed-core.dev/v1alpha1',
    kind: 'Workload',
    metadata: { name: 'web-api', namespace: 'prod', uid: 'uid-pdb-1' },
    spec: {
      image: 'app:1.0',
      replicas: 3,
      availability,
    },
  };
}

describe('PDBBuilder', () => {
  test('returns null when availability is undefined', () => {
    expect(buildPDB(makeWorkload())).toBeNull();
  });

  test('returns null when both fields are undefined', () => {
    expect(buildPDB(makeWorkload({}))).toBeNull();
  });

  test('builds PDB with minAvailable', () => {
    const result = buildPDB(makeWorkload({ minAvailable: 2 }));
    expect(result).not.toBeNull();
    expect(result!.apiVersion).toBe('policy/v1');
    expect(result!.kind).toBe('PodDisruptionBudget');
    expect(result!.spec.minAvailable).toBe(2);
    expect(result!.spec.maxUnavailable).toBeUndefined();
  });

  test('builds PDB with maxUnavailable', () => {
    const result = buildPDB(makeWorkload({ maxUnavailable: '25%' }));
    expect(result).not.toBeNull();
    expect(result!.spec.maxUnavailable).toBe('25%');
    expect(result!.spec.minAvailable).toBeUndefined();
  });

  test('prefers minAvailable when both are set', () => {
    const result = buildPDB(makeWorkload({ minAvailable: 1, maxUnavailable: 2 }));
    expect(result!.spec.minAvailable).toBe(1);
    expect(result!.spec.maxUnavailable).toBeUndefined();
  });

  test('sets ownerReference to the Workload', () => {
    const result = buildPDB(makeWorkload({ minAvailable: 1 }));
    const refs = result!.metadata.ownerReferences!;
    expect(refs).toHaveLength(1);
    expect(refs[0].kind).toBe('Workload');
    expect(refs[0].name).toBe('web-api');
    expect(refs[0].uid).toBe('uid-pdb-1');
    expect(refs[0].controller).toBe(true);
  });

  test('selector targets workload label', () => {
    const result = buildPDB(makeWorkload({ minAvailable: 1 }));
    expect(result!.spec.selector.matchLabels['distributed-core.dev/workload']).toBe('web-api');
  });

  test('metadata includes managed-by label', () => {
    const result = buildPDB(makeWorkload({ minAvailable: 1 }));
    expect(result!.metadata.labels!['app.kubernetes.io/managed-by']).toBe('distributed-core-operator');
  });
});
