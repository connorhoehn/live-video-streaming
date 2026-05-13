import { describe, test, expect } from '@jest/globals';
import { buildJob } from '../JobGenerator';
import type { Workload } from '../types';

function makeWorkload(overrides: Partial<Workload['spec']> = {}): Workload {
  return {
    apiVersion: 'distributed-core.dev/v1alpha1',
    kind: 'Workload',
    metadata: { name: 'migrate-db', namespace: 'default', uid: 'uid-job-1', generation: 1 },
    spec: {
      image: 'migrator:2.0',
      kind: 'oneShot',
      command: ['/bin/migrate'],
      args: ['--target', 'v5'],
      ...overrides,
    },
  };
}

describe('JobGenerator', () => {
  test('builds a batch/v1 Job', () => {
    const result = buildJob(makeWorkload());
    expect(result.apiVersion).toBe('batch/v1');
    expect(result.kind).toBe('Job');
    expect(result.metadata.name).toBe('migrate-db');
    expect(result.metadata.namespace).toBe('default');
  });

  test('sets backoffLimit to 3', () => {
    const result = buildJob(makeWorkload());
    expect(result.spec.backoffLimit).toBe(3);
  });

  test('uses OnFailure restartPolicy', () => {
    const result = buildJob(makeWorkload());
    expect(result.spec.template.spec.restartPolicy).toBe('OnFailure');
  });

  test('passes command and args to container', () => {
    const result = buildJob(makeWorkload());
    const container = result.spec.template.spec.containers[0];
    expect(container.command).toEqual(['/bin/migrate']);
    expect(container.args).toEqual(['--target', 'v5']);
  });

  test('sets ownerReference pointing at the Workload', () => {
    const result = buildJob(makeWorkload());
    const refs = result.metadata.ownerReferences!;
    expect(refs).toHaveLength(1);
    expect(refs[0].kind).toBe('Workload');
    expect(refs[0].name).toBe('migrate-db');
    expect(refs[0].controller).toBe(true);
    expect(refs[0].blockOwnerDeletion).toBe(true);
  });

  test('includes generation label when present', () => {
    const result = buildJob(makeWorkload());
    expect(result.metadata.labels!['distributed-core.dev/generation']).toBe('1');
  });

  test('omits generation label when absent', () => {
    const wl = makeWorkload();
    wl.metadata.generation = undefined;
    const result = buildJob(wl);
    expect(result.metadata.labels!['distributed-core.dev/generation']).toBeUndefined();
  });

  test('defaults replicas-related field — container image from spec', () => {
    const result = buildJob(makeWorkload({ image: 'custom:3.1' }));
    expect(result.spec.template.spec.containers[0].image).toBe('custom:3.1');
  });
});
