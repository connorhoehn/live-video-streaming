// src/controlplane/k8s/workload/__tests__/DeploymentGenerator.test.ts

import { describe, test, expect } from '@jest/globals';
import { buildDeployment } from '../DeploymentGenerator';
import type { Workload } from '../types';

function makeWorkload(spec: Partial<Workload['spec']> = {}): Workload {
  return {
    apiVersion: 'distributed-core.dev/v1alpha1',
    kind: 'Workload',
    metadata: { name: 'my-app', namespace: 'default', uid: 'uid-abc', generation: 2 },
    spec: { image: 'my-app:1.0', ...spec },
  };
}

describe('buildDeployment (hub#1531)', () => {
  test('apiVersion and kind', () => {
    const d = buildDeployment(makeWorkload());
    expect(d.apiVersion).toBe('apps/v1');
    expect(d.kind).toBe('Deployment');
  });

  test('name and namespace', () => {
    const d = buildDeployment(makeWorkload());
    expect(d.metadata.name).toBe('my-app');
    expect(d.metadata.namespace).toBe('default');
  });

  test('ownerReference targets the Workload', () => {
    const d = buildDeployment(makeWorkload());
    const ref = d.metadata.ownerReferences![0];
    expect(ref.kind).toBe('Workload');
    expect(ref.uid).toBe('uid-abc');
    expect(ref.controller).toBe(true);
  });

  test('replicas from spec', () => {
    const d = buildDeployment(makeWorkload({ replicas: 5 }));
    expect(d.spec?.replicas).toBe(5);
  });

  test('replicas defaults to 1', () => {
    const d = buildDeployment(makeWorkload({ replicas: undefined }));
    expect(d.spec?.replicas).toBe(1);
  });

  test('selector matchLabels contains workload label', () => {
    const d = buildDeployment(makeWorkload());
    expect(d.spec?.selector?.matchLabels?.['distributed-core.dev/workload']).toBe('my-app');
  });

  test('strategy is RollingUpdate', () => {
    const d = buildDeployment(makeWorkload());
    expect(d.spec?.strategy?.type).toBe('RollingUpdate');
    expect(d.spec?.strategy?.rollingUpdate?.maxUnavailable).toBe('25%');
  });

  test('pod template has security context', () => {
    const d = buildDeployment(makeWorkload());
    const podSpec = d.spec?.template?.spec;
    expect(podSpec?.securityContext?.runAsNonRoot).toBe(true);
    expect(podSpec?.containers[0]?.securityContext?.allowPrivilegeEscalation).toBe(false);
  });

  test('generation label added to Deployment metadata', () => {
    const d = buildDeployment(makeWorkload());
    expect(d.metadata.labels?.['distributed-core.dev/generation']).toBe('2');
  });
});
