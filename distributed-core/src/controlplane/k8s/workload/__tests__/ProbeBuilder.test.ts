// src/controlplane/k8s/workload/__tests__/ProbeBuilder.test.ts

import { describe, test, expect } from '@jest/globals';
import { buildProbes } from '../ProbeBuilder';

describe('buildProbes (hub#1529)', () => {
  describe('default probes (no spec provided)', () => {
    test('readiness defaults to HTTP GET /healthz:8080', () => {
      const { readinessProbe } = buildProbes(undefined);
      expect(readinessProbe.httpGet).toEqual({ path: '/healthz', port: 8080 });
    });

    test('liveness defaults to TCP socket :8080', () => {
      const { livenessProbe } = buildProbes(undefined);
      expect(livenessProbe.tcpSocket).toEqual({ port: 8080 });
      expect(livenessProbe.httpGet).toBeUndefined();
    });

    test('startup defaults to HTTP GET with high failureThreshold (slow-boot)', () => {
      const { startupProbe } = buildProbes(undefined);
      expect(startupProbe.httpGet?.path).toBe('/healthz');
      expect(startupProbe.failureThreshold).toBeGreaterThanOrEqual(10);
    });

    test('all probes have required timing fields', () => {
      const probes = buildProbes(undefined);
      for (const probe of [probes.livenessProbe, probes.readinessProbe, probes.startupProbe]) {
        expect(typeof probe.initialDelaySeconds).toBe('number');
        expect(typeof probe.periodSeconds).toBe('number');
        expect(typeof probe.failureThreshold).toBe('number');
        expect(typeof probe.timeoutSeconds).toBe('number');
      }
    });
  });

  describe('custom probes', () => {
    test('readiness respects custom httpGet path and port', () => {
      const { readinessProbe } = buildProbes({
        readiness: { httpGet: { path: '/ready', port: 9090 } },
      });
      expect(readinessProbe.httpGet).toEqual({ path: '/ready', port: 9090 });
    });

    test('liveness can be set to exec probe', () => {
      const { livenessProbe } = buildProbes({
        liveness: { exec: { command: ['cat', '/tmp/healthy'] } },
      });
      expect(livenessProbe.exec).toEqual({ command: ['cat', '/tmp/healthy'] });
      expect(livenessProbe.httpGet).toBeUndefined();
      expect(livenessProbe.tcpSocket).toBeUndefined();
    });

    test('timing overrides merge with defaults', () => {
      const { readinessProbe } = buildProbes({
        readiness: { initialDelaySeconds: 20, failureThreshold: 5 },
      });
      expect(readinessProbe.initialDelaySeconds).toBe(20);
      expect(readinessProbe.failureThreshold).toBe(5);
      // periodSeconds and timeoutSeconds fall back to defaults
      expect(typeof readinessProbe.periodSeconds).toBe('number');
      expect(typeof readinessProbe.timeoutSeconds).toBe('number');
    });

    test('startup can be overridden without affecting others', () => {
      const probes = buildProbes({
        startup: { httpGet: { path: '/started', port: 8080 }, failureThreshold: 60 },
      });
      expect(probes.startupProbe.httpGet?.path).toBe('/started');
      expect(probes.startupProbe.failureThreshold).toBe(60);
      // liveness and readiness are still defaults
      expect(probes.livenessProbe.tcpSocket).toBeDefined();
      expect(probes.readinessProbe.httpGet?.path).toBe('/healthz');
    });
  });
});
