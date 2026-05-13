// src/generated/crds/index.ts
// AUTO-GENERATED — do not edit by hand.
// Regenerate with: npx tsx scripts/gen-crd-types.ts
// Source of truth: helm/distributed-core-crds/templates/

// Shared metadata fields for all CRs.
export interface CrObjectMeta {
  name: string;
  namespace?: string;
  uid?: string;
  resourceVersion?: string;
  generation?: number;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  finalizers?: string[];
  deletionTimestamp?: string | null;
  ownerReferences?: Array<{
    apiVersion: string;
    kind: string;
    name: string;
    uid: string;
    controller?: boolean;
    blockOwnerDeletion?: boolean;
  }>;
}

/** spec for Alert CR (distributed-core.dev/v1alpha1). */
export interface AlertSpec {
  /** AlertRule that generated this Alert. */
  alertRuleRef: {
    name: string;
    namespace?: string;
  };
  /** Severity copied from the AlertRule at fire time. */
  severity: "info" | "warning" | "critical";
  /** Human-readable summary copied from the AlertRule. */
  summary?: string;
  /** Metric value at the time the alert fired. */
  metricValue?: number;
  /** When true, notifications are suppressed but the alert is retained. */
  silenced?: boolean;
  /** ISO-8601 timestamp; silenced flag is auto-cleared after this time. */
  silencedUntil?: string;
  /** Identity of the user or service account that acknowledged this alert. */
  acknowledgedBy?: string;
  acknowledgedAt?: string;
}

/** status subresource for Alert CR. */
export interface AlertStatus {
  state?: "Firing" | "Resolved" | "Silenced" | "Acknowledged";
  firedAt?: string;
  resolvedAt?: string;
  conditions?: Array<{
    type: string;
    status: true | false | "Unknown";
    reason: string;
    message: string;
    lastTransitionTime: string;
  }>;
}

/** Full Alert CustomResource. */
export interface AlertCr {
  apiVersion: 'distributed-core.dev/v1alpha1';
  kind: 'Alert';
  metadata: CrObjectMeta;
  spec: AlertSpec;
  status?: AlertStatus;
}

/** spec for AlertRule CR (distributed-core.dev/v1alpha1). */
export interface AlertRuleSpec {
  /** Prometheus metric name or PromQL expression to evaluate. */
  metric: string;
  /** Comparison operator applied to the metric value vs threshold. */
  operator: ">" | ">=" | "<" | "<=" | "==" | "!=";
  /** Numeric threshold value for the comparison. */
  threshold: number;
  /** How long the condition must be true before firing, e.g. '5m'. Default: immediate. */
  duration?: string;
  /** Alert severity label propagated to fired Alert objects. */
  severity?: "info" | "warning" | "critical";
  /** Human-readable summary of what the alert means. */
  summary?: string;
  /** Optional Runbook to execute automatically when the alert fires. */
  runbookRef?: {
    name?: string;
    namespace?: string;
  };
}

/** status subresource for AlertRule CR. */
export interface AlertRuleStatus {
  state?: "Inactive" | "Pending" | "Firing" | "Unknown";
  lastEvaluatedAt?: string;
  lastFiredAt?: string;
  observedGeneration?: number;
  conditions?: Array<{
    type: string;
    status: true | false | "Unknown";
    reason: string;
    message: string;
    lastTransitionTime: string;
  }>;
}

/** Full AlertRule CustomResource. */
export interface AlertRuleCr {
  apiVersion: 'distributed-core.dev/v1alpha1';
  kind: 'AlertRule';
  metadata: CrObjectMeta;
  spec: AlertRuleSpec;
  status?: AlertRuleStatus;
}

/** spec for AnomalyRule CR (distributed-core.dev/v1alpha1). */
export interface AnomalyRuleSpec {
  /** Selects the metric(s) to monitor for anomalies. */
  metricSelector: {
    /** Prometheus metric name or PromQL expression. */
    metric: string;
    /** Label matchers to narrow the metric set. */
    labels?: Record<string, string>;
  };
  /** Statistical algorithm used to detect anomalies: - zscore: number of standard deviations from mean (triggers when abs(z) > minZScore) - ewma: exponentially weighted moving average; detects level shifts - iqr: interquartile range; triggers when value is outside [Q1 - k*IQR, Q3 + k*IQR] */
  algorithm: "zscore" | "ewma" | "iqr";
  /** Lookback window for computing the baseline statistic, e.g. '10m', '1h'. */
  window: string;
  /** Z-score threshold for zscore algorithm. Ignored by ewma/iqr. */
  minZScore?: number;
  /** IQR fence multiplier (k) for iqr algorithm. Classic Tukey fence = 1.5. */
  iqrMultiplier?: number;
  severity?: "info" | "warning" | "critical";
  /** Human-readable summary propagated to fired Event. */
  summary?: string;
}

/** status subresource for AnomalyRule CR. */
export interface AnomalyRuleStatus {
  state?: "Inactive" | "Detecting" | "AnomalyDetected" | "Unknown";
  lastEvaluatedAt?: string;
  lastAnomalyAt?: string;
  observedGeneration?: number;
  conditions?: Array<{
    type: string;
    status: true | false | "Unknown";
    reason: string;
    message: string;
    lastTransitionTime: string;
  }>;
}

/** Full AnomalyRule CustomResource. */
export interface AnomalyRuleCr {
  apiVersion: 'distributed-core.dev/v1alpha1';
  kind: 'AnomalyRule';
  metadata: CrObjectMeta;
  spec: AnomalyRuleSpec;
  status?: AnomalyRuleStatus;
}

/** spec for Application CR (distributed-core.dev/v1alpha1). */
export interface ApplicationSpec {
  /** Human-readable description of this application. */
  description?: string;
  /** Deployment environment. */
  environment: "development" | "staging" | "production";
  /** Team or individual responsible for this application. */
  owner: string;
  /** Label selector for namespaces that belong to this application. */
  namespaceSelector?: {
    matchLabels?: Record<string, string>;
    matchExpressions?: Array<{
      key: string;
      operator: "In" | "NotIn" | "Exists" | "DoesNotExist";
      values?: Array<string>;
    }>;
  };
}

/** status subresource for Application CR. */
export interface ApplicationStatus {
  phase?: "Pending" | "Provisioning" | "Ready" | "Failed" | "Terminating";
  observedGeneration?: number;
  /** Number of Workload CRs referencing this Application. */
  workloadCount?: number;
  /** Number of ResourceClaim CRs in this Application's namespaces. */
  resourceClaimCount?: number;
  conditions?: Array<{
    type: string;
    status: true | false | "Unknown";
    reason: string;
    message: string;
    lastTransitionTime: string;
    observedGeneration?: number;
  }>;
}

/** Full Application CustomResource. */
export interface ApplicationCr {
  apiVersion: 'distributed-core.dev/v1alpha1';
  kind: 'Application';
  metadata: CrObjectMeta;
  spec: ApplicationSpec;
  status?: ApplicationStatus;
}

/** spec for Policy CR (distributed-core.dev/v1alpha1). */
export interface PolicySpec {
  /** Prometheus metric name or PromQL expression to evaluate. */
  metric: string;
  /** Comparison operator applied to the metric value vs threshold. */
  operator: ">" | ">=" | "<" | "<=" | "==" | "!=";
  /** Numeric threshold that triggers the policy action. */
  threshold: number;
  /** How long the condition must be true before the policy fires. Default: immediate. */
  duration?: string;
  /** Action to take when policy fires. Supported: scale-up, scale-down, restart, runbook/<name>. */
  action: string;
  /** Additional parameters for the action (e.g. replicas delta for scale). */
  actionParams?: Record<string, unknown>;
  /** Optional AlertRule that gates this policy (policy only fires when alert is Firing). */
  alertRuleRef?: {
    name?: string;
    namespace?: string;
  };
}

/** status subresource for Policy CR. */
export interface PolicyStatus {
  observedGeneration?: number;
  lastFiredAt?: string;
  conditions?: Array<{
    type: string;
    status: true | false | "Unknown";
    reason: string;
    message: string;
    lastTransitionTime: string;
  }>;
}

/** Full Policy CustomResource. */
export interface PolicyCr {
  apiVersion: 'distributed-core.dev/v1alpha1';
  kind: 'Policy';
  metadata: CrObjectMeta;
  spec: PolicySpec;
  status?: PolicyStatus;
}

/** spec for PolicyExecution CR (distributed-core.dev/v1alpha1). */
export interface PolicyExecutionSpec {
  /** Reference to the Policy that fired. */
  policyRef: {
    name: string;
    namespace?: string;
  };
  /** Event that triggered execution: metric name, alert reason, or manual. */
  trigger: string;
  /** Metric value at time of firing. */
  metricValue?: number;
  /** Threshold value from the Policy spec at time of firing. */
  threshold?: number;
  /** Action taken as recorded at execution time. */
  action?: string;
  /** Arbitrary key-value context captured when the policy fired. */
  context?: Record<string, unknown>;
}

/** status subresource for PolicyExecution CR. */
export interface PolicyExecutionStatus {
  phase?: "Pending" | "Running" | "Succeeded" | "Failed";
  startTime?: string;
  completionTime?: string;
  message?: string;
  conditions?: Array<{
    type: string;
    status: true | false | "Unknown";
    reason: string;
    message: string;
    lastTransitionTime: string;
  }>;
}

/** Full PolicyExecution CustomResource. */
export interface PolicyExecutionCr {
  apiVersion: 'distributed-core.dev/v1alpha1';
  kind: 'PolicyExecution';
  metadata: CrObjectMeta;
  spec: PolicyExecutionSpec;
  status?: PolicyExecutionStatus;
}

/** spec for ResourceClaim CR (distributed-core.dev/v1alpha1). */
export interface ResourceClaimSpec {
  /** Type of managed resource. Immutable after creation. */
  kind: "redis" | "postgres" | "sqs" | "kafka";
  /** Resource size tier: - small:  256 MiB RAM, 1 Gi storage (dev / test) - medium: 1 Gi RAM, 10 Gi storage (staging) - large:  4 Gi RAM, 50 Gi storage (production) */
  size?: "small" | "medium" | "large";
  /** ServiceAccounts that are allowed to use this resource. All consumers must reside in the same namespace as the ResourceClaim. */
  consumers?: Array<{
    /** Name of the ServiceAccount in the same namespace. */
    serviceAccountName: string;
    /** Must equal the ResourceClaim's own namespace (same-namespace rule). Defaults to the ResourceClaim namespace when omitted. */
    namespace?: string;
  }>;
  /** Name of the owning Workload CR (legacy field; prefer consumers[]). */
  workload?: string;
}

/** status subresource for ResourceClaim CR. */
export interface ResourceClaimStatus {
  phase?: "Pending" | "Bound" | "Lost" | "Released";
  /** Connection string written by the ResourceClaimController once provisioned. */
  connectionString?: string;
  observedGeneration?: number;
  conditions?: Array<{
    type: string;
    status: true | false | "Unknown";
    reason: string;
    message: string;
    lastTransitionTime: string;
  }>;
}

/** Full ResourceClaim CustomResource. */
export interface ResourceClaimCr {
  apiVersion: 'distributed-core.dev/v1alpha1';
  kind: 'ResourceClaim';
  metadata: CrObjectMeta;
  spec: ResourceClaimSpec;
  status?: ResourceClaimStatus;
}

/** spec for Runbook CR (distributed-core.dev/v1alpha1). */
export interface RunbookSpec {
  description?: string;
  /** Execution timeout in seconds. */
  timeoutSeconds?: number;
  parameters?: Array<{
    name: string;
    description?: string;
    type?: "string" | "integer" | "boolean";
    default?: Record<string, unknown>;
    required?: boolean;
  }>;
  steps: Array<{
    type: string;
    name: string;
  }>;
}

/** status subresource for Runbook CR. */
export interface RunbookStatus {
  observedGeneration?: number;
  conditions?: Array<Record<string, unknown>>;
}

/** Full Runbook CustomResource. */
export interface RunbookCr {
  apiVersion: 'distributed-core.dev/v1alpha1';
  kind: 'Runbook';
  metadata: CrObjectMeta;
  spec: RunbookSpec;
  status?: RunbookStatus;
}

/** spec for RunbookExecution CR (distributed-core.dev/v1alpha1). */
export interface RunbookExecutionSpec {
  runbookRef: {
    name: string;
    namespace?: string;
  };
  /** Input values mapped to Runbook parameters. */
  inputs?: Record<string, Record<string, unknown>>;
  triggerSource?: {
    type: "Manual" | "AlertRule" | "Schedule" | "Webhook";
    ref?: Record<string, unknown>;
    triggeredBy?: string;
  };
  /** Override Runbook.spec.timeoutSeconds for this execution. */
  timeoutSeconds?: number;
}

/** status subresource for RunbookExecution CR. */
export interface RunbookExecutionStatus {
  phase?: "Pending" | "Running" | "Succeeded" | "Failed" | "Aborted";
  observedGeneration?: number;
  /** Name of the currently-executing step. */
  currentStep?: string;
  currentStepIndex?: number;
  stepResults?: Array<{
    stepName: string;
    phase: "Pending" | "Running" | "Succeeded" | "Failed" | "Skipped";
    startedAt?: string;
    completedAt?: string;
    output?: string;
    error?: string;
  }>;
  startedAt?: string;
  completedAt?: string;
  message?: string;
  conditions?: Array<{
    type: string;
    status: true | false | "Unknown";
    reason: string;
    message: string;
    lastTransitionTime: string;
  }>;
}

/** Full RunbookExecution CustomResource. */
export interface RunbookExecutionCr {
  apiVersion: 'distributed-core.dev/v1alpha1';
  kind: 'RunbookExecution';
  metadata: CrObjectMeta;
  spec: RunbookExecutionSpec;
  status?: RunbookExecutionStatus;
}

/** spec for ScalingPolicy CR (distributed-core.dev/v1alpha1). */
export interface ScalingPolicySpec {
  targetRef: {
    apiVersion?: string;
    kind: string;
    name: string;
    namespace?: string;
  };
  /** Minimum number of replicas. Default 1. */
  minReplicas?: number;
  /** Maximum number of replicas. */
  maxReplicas: number;
  /** Metrics to drive scaling decisions. */
  metrics?: Array<{
    type: "Resource" | "External" | "Object";
    resource?: Record<string, unknown>;
    external?: Record<string, unknown>;
    object?: Record<string, unknown>;
  }>;
  /** Scaling behavior configuration (mirrors HPA behavior). */
  behavior?: {
    scaleUp?: Record<string, unknown>;
    scaleDown?: Record<string, unknown>;
  };
}

/** status subresource for ScalingPolicy CR. */
export interface ScalingPolicyStatus {
  phase?: "Pending" | "Provisioning" | "Ready" | "Failed" | "Terminating";
  observedGeneration?: number;
  currentReplicas?: number;
  desiredReplicas?: number;
  hpaRef?: {
    name?: string;
  };
  conditions?: Array<{
    type: string;
    status: true | false | "Unknown";
    reason: string;
    message: string;
    lastTransitionTime: string;
  }>;
}

/** Full ScalingPolicy CustomResource. */
export interface ScalingPolicyCr {
  apiVersion: 'distributed-core.dev/v1alpha1';
  kind: 'ScalingPolicy';
  metadata: CrObjectMeta;
  spec: ScalingPolicySpec;
  status?: ScalingPolicyStatus;
}

/** spec for Workload CR (core.distributed.dev/v1alpha1). */
export interface WorkloadSpec {
  /** Container image reference, e.g. "my-app:1.2.3". */
  image: string;
  command?: Array<string>;
  args?: Array<string>;
  replicas?: number;
  /** Workload execution kind: service (Deployment), statefulService (StatefulSet), oneShot (Job), cron (CronJob). */
  kind?: "service" | "statefulService" | "oneShot" | "cron";
  /** Cron schedule expression. Required when kind=cron. */
  schedule?: string;
  /** CronJob concurrency policy. Only applicable when kind=cron. */
  concurrencyPolicy?: "Allow" | "Forbid" | "Replace";
  /** [DEPRECATED] Use kind=statefulService instead. Kept for v1alpha1 back-compat. */
  stateful?: boolean;
  env?: Array<{
    name: string;
    value?: string;
    valueFrom?: Record<string, unknown>;
  }>;
  envFrom?: Array<Record<string, unknown>>;
  resources?: {
    requests?: {
      cpu?: string;
      memory?: string;
    };
    limits?: {
      cpu?: string;
      memory?: string;
    };
  };
  terminationGracePeriodSeconds?: number;
  probes?: Record<string, unknown>;
  storage?: Record<string, unknown>;
  /** PodDisruptionBudget configuration. */
  availability?: {
    minAvailable?: unknown;
    maxUnavailable?: unknown;
  };
  /** Pod scheduling preferences. */
  placement?: {
    /** Spread Pods across topology.kubernetes.io/zone. */
    zoneSpread?: boolean;
    /** Pod anti-affinity mode. hard=requiredDuringScheduling, soft=preferred. */
    antiAffinity?: "hard" | "soft";
  };
}

/** status subresource for Workload CR. */
export interface WorkloadStatus {
  observedGeneration?: number;
  childRef?: {
    kind?: string;
    name?: string;
  };
  conditions?: Array<{
    type: string;
    status: true | false | "Unknown";
    reason: string;
    message: string;
    lastTransitionTime: string;
  }>;
}

/** Full Workload CustomResource. */
export interface WorkloadCr {
  apiVersion: 'core.distributed.dev/v1alpha1';
  kind: 'Workload';
  metadata: CrObjectMeta;
  spec: WorkloadSpec;
  status?: WorkloadStatus;
}
