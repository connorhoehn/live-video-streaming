import { describe, test, expect } from '@jest/globals';
import { buildCronJob } from '../CronJobGenerator';
import type { Workload } from '../types';

function makeWorkload(overrides: Partial<Workload['spec']> = {}): Workload {
  return {
    apiVersion: 'distributed-core.dev/v1alpha1',
    kind: 'Workload',
    metadata: { name: 'batch-etl', namespace: 'jobs', uid: 'uid-cron-1', generation: 2 },
    spec: {
      image: 'my-app:1.0',
      kind: 'cron',
      schedule: '*/5 * * * *',
      ...overrides,
    },
  };
}

describe('CronJobGenerator', () => {
  test('builds a batch/v1 CronJob', () => {
    const result = buildCronJob(makeWorkload());
    expect(result.apiVersion).toBe('batch/v1');
    expect(result.kind).toBe('CronJob');
    expect(result.metadata.name).toBe('batch-etl');
    expect(result.metadata.namespace).toBe('jobs');
  });

  test('sets schedule from workload spec', () => {
    const result = buildCronJob(makeWorkload({ schedule: '0 3 * * *' }));
    expect(result.spec.schedule).toBe('0 3 * * *');
  });

  test('defaults concurrencyPolicy to Forbid', () => {
    const result = buildCronJob(makeWorkload());
    expect(result.spec.concurrencyPolicy).toBe('Forbid');
  });

  test('respects custom concurrencyPolicy', () => {
    const result = buildCronJob(makeWorkload({ concurrencyPolicy: 'Replace' }));
    expect(result.spec.concurrencyPolicy).toBe('Replace');
  });

  test('throws if schedule is not set', () => {
    expect(() => buildCronJob(makeWorkload({ schedule: undefined }))).toThrow(/schedule is required/);
  });

  test('sets ownerReference pointing at the Workload', () => {
    const result = buildCronJob(makeWorkload());
    const refs = result.metadata.ownerReferences!;
    expect(refs).toHaveLength(1);
    expect(refs[0].kind).toBe('Workload');
    expect(refs[0].name).toBe('batch-etl');
    expect(refs[0].uid).toBe('uid-cron-1');
    expect(refs[0].controller).toBe(true);
  });

  test('job template uses OnFailure restartPolicy', () => {
    const result = buildCronJob(makeWorkload());
    expect(result.spec.jobTemplate.spec.template.spec.restartPolicy).toBe('OnFailure');
  });

  test('includes generation label', () => {
    const result = buildCronJob(makeWorkload());
    expect(result.metadata.labels!['distributed-core.dev/generation']).toBe('2');
  });

  test('sets history limits', () => {
    const result = buildCronJob(makeWorkload());
    expect(result.spec.successfulJobsHistoryLimit).toBe(3);
    expect(result.spec.failedJobsHistoryLimit).toBe(1);
  });
});
