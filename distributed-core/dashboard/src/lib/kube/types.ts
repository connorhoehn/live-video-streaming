// Kubernetes object types for the distributed-core dashboard.
// These mirror src/controlplane/k8s/workload/types.ts and scaling/types.ts.
// Regenerate with: npm run gen:types (once CRD chart is deployed)

export interface ObjectMeta {
  name: string;
  namespace?: string;
  uid?: string;
  generation?: number;
  resourceVersion?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  ownerReferences?: OwnerReference[];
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
  reason?: string;
  message?: string;
  lastTransitionTime?: string;
}

// ── Workload CR ──────────────────────────────────────────────────────────────

export interface ResourceRequirements {
  requests?: { cpu?: string; memory?: string };
  limits?: { cpu?: string; memory?: string };
}

export interface EnvVar {
  name: string;
  value?: string;
  valueFrom?: {
    secretKeyRef?: { name: string; key: string };
    configMapKeyRef?: { name: string; key: string };
  };
}

export interface EnvFromSource {
  configMapRef?: { name: string };
  secretRef?: { name: string };
}

export interface ProbeSpec {
  httpGet?: { path: string; port: number };
  tcpSocket?: { port: number };
  exec?: { command: string[] };
  failureThreshold?: number;
  periodSeconds?: number;
  initialDelaySeconds?: number;
}

export interface ProbesSpec {
  readiness?: ProbeSpec;
  liveness?: ProbeSpec;
  startup?: ProbeSpec;
}

export interface VolumeClaimTemplate {
  name: string;
  size: string;
  storageClassName?: string;
}

export interface StorageSpec {
  volumeClaimTemplates?: VolumeClaimTemplate[];
}

export interface WorkloadSpec {
  image: string;
  replicas?: number;
  command?: string[];
  args?: string[];
  env?: EnvVar[];
  envFrom?: EnvFromSource[];
  resources?: ResourceRequirements;
  probes?: ProbesSpec;
  stateful?: boolean;
  storage?: StorageSpec;
}

export interface WorkloadStatus {
  observedGeneration?: number;
  childRef?: { kind: 'Deployment' | 'StatefulSet'; name: string };
  conditions?: Condition[];
}

export interface Workload {
  apiVersion: 'core.distributed.dev/v1alpha1';
  kind: 'Workload';
  metadata: ObjectMeta;
  spec: WorkloadSpec;
  status?: WorkloadStatus;
}

// ── ScalingPolicy CR ─────────────────────────────────────────────────────────

export interface MetricSpec {
  type: 'Resource' | 'Pods' | 'Object' | 'External';
  resource?: {
    name: 'cpu' | 'memory';
    target: {
      type: 'Utilization' | 'AverageValue' | 'Value';
      averageUtilization?: number;
      averageValue?: string;
    };
  };
}

export interface ScalingDirectionSpec {
  stabilizationWindowSeconds?: number;
  policies?: Array<{ type: 'Percent' | 'Pods'; value: number; periodSeconds: number }>;
  selectPolicy?: 'Max' | 'Min' | 'Disabled';
}

export interface ScalingPolicySpec {
  workload: string;
  minReplicas?: number;
  maxReplicas: number;
  metrics?: MetricSpec[];
  scaleUp?: ScalingDirectionSpec;
  scaleDown?: ScalingDirectionSpec;
}

export interface ScalingPolicyStatus {
  observedGeneration?: number;
  hpaName?: string;
  conditions?: Condition[];
}

export interface ScalingPolicy {
  apiVersion: 'core.distributed.dev/v1alpha1';
  kind: 'ScalingPolicy';
  metadata: ObjectMeta;
  spec: ScalingPolicySpec;
  status?: ScalingPolicyStatus;
}

// ── Application CR ───────────────────────────────────────────────────────────

export interface ApplicationSpec {
  workloads: string[];
  owner?: string;
  description?: string;
}

export interface Application {
  apiVersion: 'core.distributed.dev/v1alpha1';
  kind: 'Application';
  metadata: ObjectMeta;
  spec: ApplicationSpec;
}

// ── ResourceClaim CR ─────────────────────────────────────────────────────────

export interface ResourceClaimSpec {
  workload: string;
  type: 'redis' | 'sqs' | 'postgres' | 'kafka';
  tier?: string;
}

export interface ResourceClaimStatus {
  phase?: 'Pending' | 'Bound' | 'Lost' | 'Released';
  connectionString?: string;
  conditions?: Condition[];
}

export interface ResourceClaim {
  apiVersion: 'core.distributed.dev/v1alpha1';
  kind: 'ResourceClaim';
  metadata: ObjectMeta;
  spec: ResourceClaimSpec;
  status?: ResourceClaimStatus;
}

// ── AlertRule CR ─────────────────────────────────────────────────────────────

export interface AlertRuleSpec {
  workload?: string;
  expr: string;
  for?: string;
  severity?: 'info' | 'warning' | 'critical';
  message?: string;
}

export interface AlertRuleStatus {
  active?: boolean;
  lastFiredAt?: string;
  conditions?: Condition[];
}

export interface AlertRule {
  apiVersion: 'core.distributed.dev/v1alpha1';
  kind: 'AlertRule';
  metadata: ObjectMeta;
  spec: AlertRuleSpec;
  status?: AlertRuleStatus;
}

// ── List types ───────────────────────────────────────────────────────────────

export interface K8sList<T> {
  apiVersion: string;
  kind: string;
  metadata: { resourceVersion?: string; continue?: string };
  items: T[];
}

export type WorkloadList = K8sList<Workload>;
export type ScalingPolicyList = K8sList<ScalingPolicy>;
export type ApplicationList = K8sList<Application>;
export type ResourceClaimList = K8sList<ResourceClaim>;
export type AlertRuleList = K8sList<AlertRule>;
