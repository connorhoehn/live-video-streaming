import { describe, test, expect } from '@jest/globals';
import { buildHeadlessService } from '../HeadlessServiceBuilder';
import type { Workload } from '../types';

function makeWorkload(): Workload {
  return {
    apiVersion: 'distributed-core.dev/v1alpha1',
    kind: 'Workload',
    metadata: { name: 'cache-cluster', namespace: 'infra', uid: 'uid-hl-1' },
    spec: { image: 'cache:1.0', kind: 'statefulService' },
  };
}

describe('HeadlessServiceBuilder', () => {
  test('builds a v1 Service with clusterIP None', () => {
    const result = buildHeadlessService(makeWorkload());
    expect(result.apiVersion).toBe('v1');
    expect(result.kind).toBe('Service');
    expect(result.spec.clusterIP).toBe('None');
  });

  test('uses workload name for service name', () => {
    const result = buildHeadlessService(makeWorkload());
    expect(result.metadata.name).toBe('cache-cluster');
    expect(result.metadata.namespace).toBe('infra');
  });

  test('selector targets workload label', () => {
    const result = buildHeadlessService(makeWorkload());
    expect(result.spec.selector['distributed-core.dev/workload']).toBe('cache-cluster');
  });

  test('sets publishNotReadyAddresses for consensus bootstrapping', () => {
    const result = buildHeadlessService(makeWorkload());
    expect(result.spec.publishNotReadyAddresses).toBe(true);
  });

  test('ports is empty (pods define their own ports)', () => {
    const result = buildHeadlessService(makeWorkload());
    expect(result.spec.ports).toEqual([]);
  });

  test('sets ownerReference to the Workload', () => {
    const result = buildHeadlessService(makeWorkload());
    const refs = result.metadata.ownerReferences!;
    expect(refs).toHaveLength(1);
    expect(refs[0].kind).toBe('Workload');
    expect(refs[0].name).toBe('cache-cluster');
    expect(refs[0].uid).toBe('uid-hl-1');
    expect(refs[0].controller).toBe(true);
  });

  test('includes headless marker label', () => {
    const result = buildHeadlessService(makeWorkload());
    expect(result.metadata.labels!['distributed-core.dev/headless']).toBe('true');
  });

  test('uid defaults to empty string when not provided', () => {
    const wl = makeWorkload();
    wl.metadata.uid = undefined;
    const result = buildHeadlessService(wl);
    expect(result.metadata.ownerReferences![0].uid).toBe('');
  });
});
