// src/controlplane/k8s/workload/types.ts
//
// TypeScript representations of the Workload CRD and its dependencies.
// These types mirror what the CRD OpenAPI schema will generate (via gen:types);
// until that pipeline is wired (hub#1565), they are the source of truth.

// ---------------------------------------------------------------------------
// Kubernetes object metadata (subset used by this reconciler)
// ---------------------------------------------------------------------------

export interface ObjectMeta {
  name: string;
  namespace: string;
  uid?: string;
  resourceVersion?: string;
  generation?: number;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  ownerReferences?: OwnerReference[];
  finalizers?: string[];
  deletionTimestamp?: string | null;
}

export interface OwnerReference {
  apiVersion: string;
  kind: string;
  name: string;
  uid: string;
  controller?: boolean;
  blockOwnerDeletion?: boolean;
}

export interface Condition {
  type: string;
  status: 'True' | 'False' | 'Unknown';
  reason: string;
  message: string;
  lastTransitionTime: string;
}

// ---------------------------------------------------------------------------
// Workload CR spec
// ---------------------------------------------------------------------------

export interface ResourceRequirements {
  requests?: { cpu?: string; memory?: string };
  limits?: { cpu?: string; memory?: string };
}

export interface EnvVarSource {
  /** Direct string value. */
  value?: string;
  /** Reference to a ConfigMap key. */
  configMapKeyRef?: { name: string; key: string };
  /** Reference to a Secret key. */
  secretKeyRef?: { name: string; key: string };
}

export interface EnvVar {
  name: string;
  value?: string;
  valueFrom?: EnvVarSource;
}

export interface EnvFrom {
  configMapRef?: { name: string };
  secretRef?: { name: string };
  prefix?: string;
}

export interface ProbeSpec {
  httpGet?: { path: string; port: number };
  tcpSocket?: { port: number };
  exec?: { command: string[] };
  initialDelaySeconds?: number;
  periodSeconds?: number;
  failureThreshold?: number;
  timeoutSeconds?: number;
}

export interface ProbesSpec {
  liveness?: ProbeSpec;
  readiness?: ProbeSpec;
  startup?: ProbeSpec;
}

export interface VolumeClaimTemplate {
  name: string;
  storageClassName?: string;
  accessModes?: string[];
  size: string;
}

export interface StorageSpec {
  volumeClaimTemplates?: VolumeClaimTemplate[];
}

export interface AvailabilitySpec {
  /**
   * Minimum number of Pods that must remain available during voluntary
   * disruptions. Mutually exclusive with maxUnavailable.
   * Supports integer or percent string, e.g. "50%".
   */
  minAvailable?: number | string;
  /**
   * Maximum number of Pods that may be unavailable during voluntary
   * disruptions. Mutually exclusive with minAvailable.
   * Supports integer or percent string, e.g. "25%".
   */
  maxUnavailable?: number | string;
}

export interface PlacementSpec {
  /**
   * When true, adds a topologySpreadConstraint to spread Pods across
   * topology.kubernetes.io/zone.
   */
  zoneSpread?: boolean;
  /**
   * Configures pod anti-affinity so no two Pods of this Workload land on
   * the same node. 'hard' = requiredDuringScheduling; 'soft' = preferred.
   */
  antiAffinity?: 'hard' | 'soft';
}

export interface WorkloadSpec {
  /** Container image, e.g. "my-app:1.2.3". */
  image: string;
  command?: string[];
  args?: string[];
  env?: EnvVar[];
  envFrom?: EnvFrom[];
  resources?: ResourceRequirements;
  terminationGracePeriodSeconds?: number;
  probes?: ProbesSpec;
  /** Storage config — triggers StatefulSet generator when present. */
  storage?: StorageSpec;
  /**
   * @deprecated Use `kind: 'statefulService'` instead. Kept for v1alpha1 back-compat.
   */
  // +deprecated
  stateful?: boolean;
  replicas?: number;
  /** PodDisruptionBudget configuration for voluntary disruptions. */
  availability?: AvailabilitySpec;
  /** Pod scheduling preferences (affinity, zone spreading). */
  placement?: PlacementSpec;
  /**
   * Workload execution kind:
   *   'service'        — long-running Deployment (default)
   *   'statefulService'— long-running StatefulSet
   *   'oneShot'        — batch/v1.Job (runs to completion)
   *   'cron'           — batch/v1.CronJob (scheduled job)
   */
  kind?: 'service' | 'statefulService' | 'oneShot' | 'cron';
  /** Cron schedule expression, required when kind=cron. */
  schedule?: string;
  /** CronJob concurrency policy. Default: 'Forbid'. */
  concurrencyPolicy?: 'Allow' | 'Forbid' | 'Replace';
}

// ---------------------------------------------------------------------------
// Workload CR status
// ---------------------------------------------------------------------------

export interface WorkloadStatus {
  observedGeneration?: number;
  conditions?: Condition[];
  /** Name of the child workload object. */
  childRef?: { kind: 'Deployment' | 'StatefulSet' | 'Job' | 'CronJob'; name: string };
}

// ---------------------------------------------------------------------------
// Workload CR (the full custom resource)
// ---------------------------------------------------------------------------

export interface Workload {
  apiVersion: 'distributed-core.dev/v1alpha1';
  kind: 'Workload';
  metadata: ObjectMeta;
  spec: WorkloadSpec;
  status?: WorkloadStatus;
}

// ---------------------------------------------------------------------------
// Reconciler interfaces (injected — no direct k8s SDK dependency)
// ---------------------------------------------------------------------------

/** Minimal subset of a k8s object needed by the applier. */
export interface K8sObject {
  apiVersion: string;
  kind: string;
  metadata: ObjectMeta;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  spec?: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  status?: any;
}

/**
 * Server-side apply abstraction. The production implementation wraps
 * @kubernetes/client-node; the test double is an in-memory map.
 */
export interface ObjectApplier {
  apply(obj: K8sObject): Promise<void>;
  delete(apiVersion: string, kind: string, namespace: string, name: string): Promise<void>;
  get(apiVersion: string, kind: string, namespace: string, name: string): Promise<K8sObject | null>;
}

export interface ReconcileResult {
  /** If set, requeue after this many milliseconds. */
  requeueAfterMs?: number;
  /** Human-readable reason for the outcome (for logging). */
  reason: string;
}
