import { describe, test, expect } from '@jest/globals';
import { hasFinalizer, addFinalizer, removeFinalizer, isDeletionPending, FINALIZER } from '../Finalizers';
import type { K8sObject } from '../../workload/types';

function makeObj(finalizers?: string[], deletionTimestamp?: string | null): K8sObject {
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      name: 'test',
      namespace: 'default',
      finalizers,
      deletionTimestamp,
    },
  };
}

describe('Finalizers', () => {
  test('hasFinalizer returns true when present', () => {
    const obj = makeObj([FINALIZER.WORKLOAD]);
    expect(hasFinalizer(obj, FINALIZER.WORKLOAD)).toBe(true);
  });

  test('hasFinalizer returns false when absent', () => {
    const obj = makeObj([]);
    expect(hasFinalizer(obj, FINALIZER.WORKLOAD)).toBe(false);
  });

  test('hasFinalizer returns false when finalizers is undefined', () => {
    const obj = makeObj(undefined);
    expect(hasFinalizer(obj, FINALIZER.WORKLOAD)).toBe(false);
  });

  test('addFinalizer appends when not present', () => {
    const obj = makeObj(['other']);
    const result = addFinalizer(obj, FINALIZER.APPLICATION);
    expect(result).toContain(FINALIZER.APPLICATION);
    expect(result).toContain('other');
  });

  test('addFinalizer is no-op when already present', () => {
    const obj = makeObj([FINALIZER.APPLICATION]);
    const result = addFinalizer(obj, FINALIZER.APPLICATION);
    expect(result.filter((f) => f === FINALIZER.APPLICATION)).toHaveLength(1);
  });

  test('addFinalizer handles undefined finalizers', () => {
    const obj = makeObj(undefined);
    const result = addFinalizer(obj, FINALIZER.WORKLOAD);
    expect(result).toEqual([FINALIZER.WORKLOAD]);
  });

  test('removeFinalizer removes the entry', () => {
    const obj = makeObj([FINALIZER.WORKLOAD, FINALIZER.APPLICATION]);
    const result = removeFinalizer(obj, FINALIZER.WORKLOAD);
    expect(result).not.toContain(FINALIZER.WORKLOAD);
    expect(result).toContain(FINALIZER.APPLICATION);
  });

  test('removeFinalizer is no-op when not present', () => {
    const obj = makeObj(['other']);
    const result = removeFinalizer(obj, FINALIZER.WORKLOAD);
    expect(result).toEqual(['other']);
  });

  test('isDeletionPending returns true with non-null timestamp', () => {
    const obj = makeObj([], '2026-01-01T00:00:00Z');
    expect(isDeletionPending(obj)).toBe(true);
  });

  test('isDeletionPending returns false with null timestamp', () => {
    const obj = makeObj([], null);
    expect(isDeletionPending(obj)).toBe(false);
  });

  test('isDeletionPending returns false with undefined timestamp', () => {
    const obj = makeObj([]);
    expect(isDeletionPending(obj)).toBe(false);
  });

  test('FINALIZER constants follow naming pattern', () => {
    for (const val of Object.values(FINALIZER)) {
      expect(val).toMatch(/^dcore\.io\/\w+-finalizer$/);
    }
  });
});
