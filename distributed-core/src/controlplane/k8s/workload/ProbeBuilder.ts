// src/controlplane/k8s/workload/ProbeBuilder.ts
//
// Converts WorkloadSpec.probes → corev1 probe objects (hub#1529).
// Defaults: readiness HTTP /healthz:8080, liveness TCP :8080,
//           startup HTTP /healthz:8080 with generous initialDelay for slow-boot services.

import type { ProbeSpec, ProbesSpec } from './types';

// ---------------------------------------------------------------------------
// Output type (mirrors corev1.Probe)
// ---------------------------------------------------------------------------

export interface K8sHTTPGetAction {
  path: string;
  port: number;
  scheme?: 'HTTP' | 'HTTPS';
}

export interface K8sTCPSocketAction {
  port: number;
}

export interface K8sExecAction {
  command: string[];
}

export interface K8sProbe {
  httpGet?: K8sHTTPGetAction;
  tcpSocket?: K8sTCPSocketAction;
  exec?: K8sExecAction;
  initialDelaySeconds: number;
  periodSeconds: number;
  failureThreshold: number;
  timeoutSeconds: number;
}

export interface K8sProbes {
  livenessProbe: K8sProbe;
  readinessProbe: K8sProbe;
  startupProbe: K8sProbe;
}

// ---------------------------------------------------------------------------
// Default probe definitions
// ---------------------------------------------------------------------------

const DEFAULT_READINESS: K8sProbe = {
  httpGet: { path: '/healthz', port: 8080 },
  initialDelaySeconds: 5,
  periodSeconds: 10,
  failureThreshold: 3,
  timeoutSeconds: 3,
};

const DEFAULT_LIVENESS: K8sProbe = {
  tcpSocket: { port: 8080 },
  initialDelaySeconds: 15,
  periodSeconds: 20,
  failureThreshold: 3,
  timeoutSeconds: 3,
};

// Startup probe gates slow-boot: allows up to 5 min (30 × 10s) before liveness kicks in.
const DEFAULT_STARTUP: K8sProbe = {
  httpGet: { path: '/healthz', port: 8080 },
  initialDelaySeconds: 0,
  periodSeconds: 10,
  failureThreshold: 30,
  timeoutSeconds: 3,
};

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

/**
 * Builds the three k8s probe objects from WorkloadSpec.probes.
 * Unspecified probes fall back to sensible defaults.
 */
export function buildProbes(probesSpec?: ProbesSpec): K8sProbes {
  return {
    readinessProbe: buildProbe(probesSpec?.readiness, DEFAULT_READINESS),
    livenessProbe: buildProbe(probesSpec?.liveness, DEFAULT_LIVENESS),
    startupProbe: buildProbe(probesSpec?.startup, DEFAULT_STARTUP),
  };
}

function buildProbe(spec: ProbeSpec | undefined, defaults: K8sProbe): K8sProbe {
  if (!spec) return defaults;

  const action = resolveAction(spec) ?? resolveAction(defaults) ?? {};

  return {
    ...action,
    initialDelaySeconds: spec.initialDelaySeconds ?? defaults.initialDelaySeconds,
    periodSeconds: spec.periodSeconds ?? defaults.periodSeconds,
    failureThreshold: spec.failureThreshold ?? defaults.failureThreshold,
    timeoutSeconds: spec.timeoutSeconds ?? defaults.timeoutSeconds,
  };
}

function resolveAction(
  spec: ProbeSpec | K8sProbe | undefined,
): Partial<K8sProbe> | undefined {
  if (!spec) return undefined;
  if ('httpGet' in spec && spec.httpGet) return { httpGet: spec.httpGet as K8sHTTPGetAction };
  if ('tcpSocket' in spec && spec.tcpSocket) return { tcpSocket: spec.tcpSocket as K8sTCPSocketAction };
  if ('exec' in spec && spec.exec) return { exec: spec.exec as K8sExecAction };
  return undefined;
}
