// src/controlplane/k8s/workload/__tests__/PodSpecBuilder.test.ts

import { describe, test, expect } from '@jest/globals';
import { buildPodSpec } from '../PodSpecBuilder';
import type { WorkloadSpec } from '../types';

function baseSpec(overrides: Partial<WorkloadSpec> = {}): WorkloadSpec {
  return { image: 'my-app:1.0.0', ...overrides };
}

describe('buildPodSpec (hub#1528)', () => {
  test('container name matches workload name', () => {
    const pod = buildPodSpec('my-service', baseSpec());
    expect(pod.containers[0].name).toBe('my-service');
  });

  test('container image is copied from spec.image', () => {
    const pod = buildPodSpec('app', baseSpec({ image: 'repo/image:2.3.0' }));
    expect(pod.containers[0].image).toBe('repo/image:2.3.0');
  });

  test('command and args are forwarded', () => {
    const pod = buildPodSpec('app', baseSpec({ command: ['/bin/sh'], args: ['-c', 'echo hi'] }));
    expect(pod.containers[0].command).toEqual(['/bin/sh']);
    expect(pod.containers[0].args).toEqual(['-c', 'echo hi']);
  });

  test('command absent when not specified', () => {
    const pod = buildPodSpec('app', baseSpec());
    expect(pod.containers[0].command).toBeUndefined();
  });

  test('env vars are copied', () => {
    const pod = buildPodSpec('app', baseSpec({
      env: [
        { name: 'PORT', value: '8080' },
        { name: 'SECRET', valueFrom: { secretKeyRef: { name: 'my-secret', key: 'token' } } },
      ],
    }));
    const env = pod.containers[0].env ?? [];
    expect(env).toHaveLength(2);
    expect(env[0]).toEqual({ name: 'PORT', value: '8080' });
    expect(env[1].valueFrom?.secretKeyRef).toEqual({ name: 'my-secret', key: 'token' });
  });

  test('envFrom sources are copied', () => {
    const pod = buildPodSpec('app', baseSpec({
      envFrom: [{ configMapRef: { name: 'app-config' }, prefix: 'APP_' }],
    }));
    const envFrom = pod.containers[0].envFrom ?? [];
    expect(envFrom[0].configMapRef?.name).toBe('app-config');
    expect(envFrom[0].prefix).toBe('APP_');
  });

  test('resource requests/limits are set', () => {
    const pod = buildPodSpec('app', baseSpec({
      resources: { requests: { cpu: '100m', memory: '128Mi' }, limits: { cpu: '500m' } },
    }));
    expect(pod.containers[0].resources.requests?.cpu).toBe('100m');
    expect(pod.containers[0].resources.limits?.cpu).toBe('500m');
  });

  test('terminationGracePeriodSeconds defaults to 30', () => {
    const pod = buildPodSpec('app', baseSpec());
    expect(pod.terminationGracePeriodSeconds).toBe(30);
  });

  test('terminationGracePeriodSeconds respects spec value', () => {
    const pod = buildPodSpec('app', baseSpec({ terminationGracePeriodSeconds: 60 }));
    expect(pod.terminationGracePeriodSeconds).toBe(60);
  });

  test('restartPolicy is Always', () => {
    const pod = buildPodSpec('app', baseSpec());
    expect(pod.restartPolicy).toBe('Always');
  });

  test('terminationMessagePolicy is FallbackToLogsOnError', () => {
    const pod = buildPodSpec('app', baseSpec());
    expect(pod.containers[0].terminationMessagePolicy).toBe('FallbackToLogsOnError');
  });

  describe('security context defaults (hub#1530)', () => {
    test('pod securityContext runAsNonRoot=true', () => {
      const pod = buildPodSpec('app', baseSpec());
      expect(pod.securityContext.runAsNonRoot).toBe(true);
    });

    test('pod securityContext seccompProfile=RuntimeDefault', () => {
      const pod = buildPodSpec('app', baseSpec());
      expect(pod.securityContext.seccompProfile.type).toBe('RuntimeDefault');
    });

    test('container securityContext runAsNonRoot=true', () => {
      const pod = buildPodSpec('app', baseSpec());
      expect(pod.containers[0].securityContext.runAsNonRoot).toBe(true);
    });

    test('container securityContext readOnlyRootFilesystem=true', () => {
      const pod = buildPodSpec('app', baseSpec());
      expect(pod.containers[0].securityContext.readOnlyRootFilesystem).toBe(true);
    });

    test('container securityContext allowPrivilegeEscalation=false', () => {
      const pod = buildPodSpec('app', baseSpec());
      expect(pod.containers[0].securityContext.allowPrivilegeEscalation).toBe(false);
    });

    test('container securityContext capabilities.drop=ALL', () => {
      const pod = buildPodSpec('app', baseSpec());
      expect(pod.containers[0].securityContext.capabilities.drop).toContain('ALL');
    });

    test('container securityContext seccompProfile=RuntimeDefault', () => {
      const pod = buildPodSpec('app', baseSpec());
      expect(pod.containers[0].securityContext.seccompProfile.type).toBe('RuntimeDefault');
    });
  });
});
