// src/controlplane/k8s/workload/PodSpecBuilder.ts
//
// Pure function: converts WorkloadSpec → corev1.PodSpec shape (hub#1528, #1530, #1534).
// No side effects, fully testable without a k8s cluster.

import type { PlacementSpec, WorkloadSpec } from './types';
import { buildProbes } from './ProbeBuilder';

// ---------------------------------------------------------------------------
// Output types (mirrors corev1.PodSpec subset)
// ---------------------------------------------------------------------------

export interface K8sResourceRequirements {
  requests?: { cpu?: string; memory?: string };
  limits?: { cpu?: string; memory?: string };
}

export interface K8sEnvVar {
  name: string;
  value?: string;
  valueFrom?: {
    configMapKeyRef?: { name: string; key: string };
    secretKeyRef?: { name: string; key: string };
  };
}

export interface K8sEnvFromSource {
  configMapRef?: { name: string };
  secretRef?: { name: string };
  prefix?: string;
}

// ---------------------------------------------------------------------------
// Security context types (hub#1530)
// ---------------------------------------------------------------------------

export interface K8sSeccompProfile {
  type: 'RuntimeDefault' | 'Localhost' | 'Unconfined';
  localhostProfile?: string;
}

export interface K8sCapabilities {
  drop?: string[];
  add?: string[];
}

export interface K8sContainerSecurityContext {
  runAsNonRoot: true;
  readOnlyRootFilesystem: true;
  allowPrivilegeEscalation: false;
  capabilities: K8sCapabilities;
  seccompProfile: K8sSeccompProfile;
}

export interface K8sPodSecurityContext {
  runAsNonRoot: true;
  seccompProfile: K8sSeccompProfile;
}

// ---------------------------------------------------------------------------
// Container / PodSpec types
// ---------------------------------------------------------------------------

export interface K8sContainer {
  name: string;
  image: string;
  command?: string[];
  args?: string[];
  env?: K8sEnvVar[];
  envFrom?: K8sEnvFromSource[];
  resources: K8sResourceRequirements;
  terminationMessagePolicy: 'File' | 'FallbackToLogsOnError';
  livenessProbe?: unknown;
  readinessProbe?: unknown;
  startupProbe?: unknown;
  securityContext: K8sContainerSecurityContext;
}

export interface K8sTopologySpreadConstraint {
  maxSkew: number;
  topologyKey: string;
  whenUnsatisfiable: 'DoNotSchedule' | 'ScheduleAnyway';
  labelSelector: { matchLabels: Record<string, string> };
}

export interface K8sPodAffinityTerm {
  labelSelector: { matchExpressions: Array<{ key: string; operator: string; values: string[] }> };
  topologyKey: string;
}

export interface K8sPodAntiAffinity {
  requiredDuringSchedulingIgnoredDuringExecution?: K8sPodAffinityTerm[];
  preferredDuringSchedulingIgnoredDuringExecution?: Array<{ weight: number; podAffinityTerm: K8sPodAffinityTerm }>;
}

export interface K8sAffinity {
  podAntiAffinity?: K8sPodAntiAffinity;
}

export interface K8sPodSpec {
  terminationGracePeriodSeconds: number;
  containers: K8sContainer[];
  securityContext: K8sPodSecurityContext;
  restartPolicy: 'Always' | 'OnFailure' | 'Never';
  topologySpreadConstraints?: K8sTopologySpreadConstraint[];
  affinity?: K8sAffinity;
}

// ---------------------------------------------------------------------------
// Default security contexts (hub#1530)
// ---------------------------------------------------------------------------

const CONTAINER_SECURITY_CONTEXT: K8sContainerSecurityContext = {
  runAsNonRoot: true,
  readOnlyRootFilesystem: true,
  allowPrivilegeEscalation: false,
  capabilities: { drop: ['ALL'] },
  seccompProfile: { type: 'RuntimeDefault' },
};

const POD_SECURITY_CONTEXT: K8sPodSecurityContext = {
  runAsNonRoot: true,
  seccompProfile: { type: 'RuntimeDefault' },
};

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

/**
 * Converts a WorkloadSpec into a corev1.PodSpec-shaped object.
 * Called from WorkloadReconciler.buildPodTemplate; also directly by tests.
 */
export function buildPodSpec(workloadName: string, spec: WorkloadSpec): K8sPodSpec {
  const placement = buildPlacement(workloadName, spec.placement);
  return {
    terminationGracePeriodSeconds: spec.terminationGracePeriodSeconds ?? 30,
    restartPolicy: 'Always',
    securityContext: POD_SECURITY_CONTEXT,
    containers: [buildContainer(workloadName, spec)],
    ...placement,
  };
}

/**
 * Derives topologySpreadConstraints and affinity from a PlacementSpec.
 * Returns an empty object when placement is unset.
 */
export function buildPlacement(
  workloadName: string,
  placement?: PlacementSpec,
): Pick<K8sPodSpec, 'topologySpreadConstraints' | 'affinity'> {
  if (!placement) return {};

  const matchLabels = { 'distributed-core.dev/workload': workloadName };
  const result: Pick<K8sPodSpec, 'topologySpreadConstraints' | 'affinity'> = {};

  if (placement.zoneSpread) {
    result.topologySpreadConstraints = [
      {
        maxSkew: 1,
        topologyKey: 'topology.kubernetes.io/zone',
        whenUnsatisfiable: 'DoNotSchedule',
        labelSelector: { matchLabels },
      },
    ];
  }

  if (placement.antiAffinity) {
    const affinityTerm: K8sPodAffinityTerm = {
      labelSelector: {
        matchExpressions: [
          {
            key: 'distributed-core.dev/workload',
            operator: 'In',
            values: [workloadName],
          },
        ],
      },
      topologyKey: 'kubernetes.io/hostname',
    };

    if (placement.antiAffinity === 'hard') {
      result.affinity = {
        podAntiAffinity: {
          requiredDuringSchedulingIgnoredDuringExecution: [affinityTerm],
        },
      };
    } else {
      result.affinity = {
        podAntiAffinity: {
          preferredDuringSchedulingIgnoredDuringExecution: [
            { weight: 100, podAffinityTerm: affinityTerm },
          ],
        },
      };
    }
  }

  return result;
}

function buildContainer(name: string, spec: WorkloadSpec): K8sContainer {
  return {
    name,
    image: spec.image,
    ...(spec.command ? { command: spec.command } : {}),
    ...(spec.args ? { args: spec.args } : {}),
    env: (spec.env ?? []).map((e) => ({
      name: e.name,
      ...(e.value !== undefined ? { value: e.value } : {}),
      ...(e.valueFrom ? { valueFrom: e.valueFrom } : {}),
    })),
    envFrom: (spec.envFrom ?? []).map((ef) => ({
      ...(ef.configMapRef ? { configMapRef: ef.configMapRef } : {}),
      ...(ef.secretRef ? { secretRef: ef.secretRef } : {}),
      ...(ef.prefix ? { prefix: ef.prefix } : {}),
    })),
    resources: {
      requests: spec.resources?.requests,
      limits: spec.resources?.limits,
    },
    terminationMessagePolicy: 'FallbackToLogsOnError',
    securityContext: CONTAINER_SECURITY_CONTEXT,
    ...buildProbes(spec.probes),
  };
}
