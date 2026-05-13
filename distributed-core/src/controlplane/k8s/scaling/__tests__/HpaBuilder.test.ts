import { describe, test, expect } from '@jest/globals';
import { buildHpa } from '../HpaBuilder';
import type { ScalingPolicy } from '../types';

function makePolicy(overrides: Partial<ScalingPolicy['spec']> = {}): ScalingPolicy {
  return {
    apiVersion: 'distributed-core.dev/v1alpha1',
    kind: 'ScalingPolicy',
    metadata: { name: 'web-scaling', namespace: 'prod', uid: 'uid-sp-1' },
    spec: {
      workload: 'web-api',
      minReplicas: 2,
      maxReplicas: 10,
      ...overrides,
    },
  };
}

describe('HpaBuilder', () => {
  test('builds autoscaling/v2 HPA', () => {
    const hpa = buildHpa(makePolicy(), 'Deployment');
    expect(hpa.apiVersion).toBe('autoscaling/v2');
    expect(hpa.kind).toBe('HorizontalPodAutoscaler');
  });

  test('names the HPA as workload-hpa', () => {
    const hpa = buildHpa(makePolicy(), 'Deployment');
    expect(hpa.metadata.name).toBe('web-api-hpa');
    expect(hpa.metadata.namespace).toBe('prod');
  });

  test('scaleTargetRef points to the correct workload kind', () => {
    const hpa = buildHpa(makePolicy(), 'StatefulSet');
    expect(hpa.spec.scaleTargetRef).toEqual({
      apiVersion: 'apps/v1',
      kind: 'StatefulSet',
      name: 'web-api',
    });
  });

  test('sets min and max replicas', () => {
    const hpa = buildHpa(makePolicy({ minReplicas: 3, maxReplicas: 20 }), 'Deployment');
    expect(hpa.spec.minReplicas).toBe(3);
    expect(hpa.spec.maxReplicas).toBe(20);
  });

  test('maps resource metrics', () => {
    const hpa = buildHpa(makePolicy({
      metrics: [{ type: 'Resource', resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 70 } } }],
    }), 'Deployment');
    expect(hpa.spec.metrics).toHaveLength(1);
    expect(hpa.spec.metrics![0].type).toBe('Resource');
    expect(hpa.spec.metrics![0].resource!.name).toBe('cpu');
    expect(hpa.spec.metrics![0].resource!.target.averageUtilization).toBe(70);
  });

  test('metrics is undefined when none specified', () => {
    const hpa = buildHpa(makePolicy(), 'Deployment');
    expect(hpa.spec.metrics).toBeUndefined();
  });

  test('behavior is undefined when no scale directions set', () => {
    const hpa = buildHpa(makePolicy(), 'Deployment');
    expect(hpa.spec.behavior).toBeUndefined();
  });

  test('builds scaleUp behavior', () => {
    const hpa = buildHpa(makePolicy({
      scaleUp: {
        stabilizationWindowSeconds: 60,
        policies: [{ type: 'Percent', value: 100, periodSeconds: 15 }],
        selectPolicy: 'Max',
      },
    }), 'Deployment');
    expect(hpa.spec.behavior!.scaleUp!.stabilizationWindowSeconds).toBe(60);
    expect(hpa.spec.behavior!.scaleUp!.policies).toHaveLength(1);
    expect(hpa.spec.behavior!.scaleUp!.selectPolicy).toBe('Max');
  });

  test('builds scaleDown behavior', () => {
    const hpa = buildHpa(makePolicy({
      scaleDown: {
        stabilizationWindowSeconds: 300,
        policies: [{ type: 'Pods', value: 1, periodSeconds: 60 }],
      },
    }), 'Deployment');
    expect(hpa.spec.behavior!.scaleDown!.stabilizationWindowSeconds).toBe(300);
    expect(hpa.spec.behavior!.scaleDown!.policies![0].type).toBe('Pods');
  });

  test('sets ownerReference to the ScalingPolicy', () => {
    const hpa = buildHpa(makePolicy(), 'Deployment');
    const refs = hpa.metadata.ownerReferences!;
    expect(refs).toHaveLength(1);
    expect(refs[0].kind).toBe('ScalingPolicy');
    expect(refs[0].name).toBe('web-scaling');
    expect(refs[0].uid).toBe('uid-sp-1');
    expect(refs[0].controller).toBe(true);
  });

  test('defaults namespace to "default" when not set', () => {
    const policy = makePolicy();
    policy.metadata.namespace = undefined as unknown as string;
    const hpa = buildHpa(policy, 'Deployment');
    expect(hpa.metadata.namespace).toBe('default');
  });
});
