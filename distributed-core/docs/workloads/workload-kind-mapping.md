# WorkloadController → K8s object mapping table

**Produced by:** hub#1526  
**Depends on:** R1 Workload CRD (`workloads.distributed-core.dev/v1alpha1`, hub#1690)  
**Gates:** hub#1527 (WorkloadReconciler scaffold), hub#1528 (PodSpecBuilder)

---

## Purpose

The WorkloadController (dcore-control-plane operator) watches `Workload` CRs and
emits K8s objects that run the declared workload. This document is the
**authoritative mapping** between `Workload.spec` fields and the K8s objects
the controller creates. The reconciler scaffold (hub#1527) and all generator
tasks (hub#1528–1537) must match this table.

---

## 1. Workload kind → primary K8s object

The `spec.workloadKind` field (to be added in a v1alpha1 schema update)
selects which K8s object the controller creates:

| `spec.workloadKind` | Primary K8s object | When to use |
|---------------------|-------------------|-------------|
| `service` (default) | `apps/v1.Deployment` | Long-running, stateless process (web servers, pipelines, agents) |
| `statefulService` | `apps/v1.StatefulSet` | Long-running, stateful process (databases, leader-elected workers) |
| `cron` | `batch/v1.CronJob` | Scheduled periodic task |
| `oneShot` | `batch/v1.Job` | Single-run task (migration, data export) |

> **Note:** `spec.workloadKind` is absent from the current v1alpha1 schema.
> Adding it as an optional enum field with default `service` is a non-breaking
> alpha change — covered in the reconciler scaffold task (hub#1527).

---

## 2. Supporting K8s objects (all kinds)

These objects are created regardless of `workloadKind`:

| K8s object | Purpose | Created when |
|-----------|---------|-------------|
| `v1.ServiceAccount` | Pod identity for K8s RBAC | Always |
| `v1.Service` (ClusterIP) | Stable DNS name inside the cluster | Always |
| `rbac.authorization.k8s.io/v1.RoleBinding` | Bind SA to reader role | Always |

---

## 3. Kind-specific child objects

### 3a. `service` → Deployment

| Deployment field | Source |
|-----------------|--------|
| `spec.replicas` | `Workload.spec.replicas` (default: 1) |
| `spec.template.spec.containers[0].image` | `Workload.spec.image` |
| `spec.template.spec.containers[0].resources` | `Workload.spec.resources` (requests/limits) |
| `spec.template.spec.containers[0].livenessProbe` | `Workload.spec.probes.liveness` |
| `spec.template.spec.containers[0].readinessProbe` | `Workload.spec.probes.readiness` |
| `spec.template.spec.containers[0].startupProbe` | `Workload.spec.probes.startup` |
| `spec.strategy` | `RollingUpdate` (maxSurge=1, maxUnavailable=0) |
| `spec.template.metadata.labels` | `app.kubernetes.io/name`, `app.kubernetes.io/instance`, `distributed-core.dev/workload` |
| `spec.template.spec.securityContext` | Hard defaults (see §5) |

Owner reference: `Workload` → `Deployment` (cascade delete).

### 3b. `statefulService` → StatefulSet

Same as Deployment mapping above, plus:

| StatefulSet field | Source |
|-------------------|--------|
| `spec.serviceName` | Derived headless Service name |
| `spec.volumeClaimTemplates` | `Workload.spec.storage` (size, storageClass) |
| `spec.podManagementPolicy` | `OrderedReady` default; `Parallel` if `spec.parallelPodManagement=true` |
| `spec.updateStrategy` | `RollingUpdate` |

### 3c. `cron` → CronJob

| CronJob field | Source |
|---------------|--------|
| `spec.schedule` | `Workload.spec.schedule` (cron expression) |
| `spec.concurrencyPolicy` | `Forbid` default |
| `spec.jobTemplate.spec.template` | Same PodSpec as `service` (single container) |
| `spec.successfulJobsHistoryLimit` | 3 |
| `spec.failedJobsHistoryLimit` | 1 |

### 3d. `oneShot` → Job

| Job field | Source |
|-----------|--------|
| `spec.completions` | 1 |
| `spec.parallelism` | 1 |
| `spec.backoffLimit` | `Workload.spec.retryPolicy.maxAttempts - 1` (default: 3) |
| `spec.activeDeadlineSeconds` | `Workload.spec.timeout` (optional) |
| `spec.template` | Same PodSpec as `service` |

---

## 4. Retry and pipeline integration

The current Workload CRD v1alpha1 (hub#1690) has `spec.pipelineRef` and
`spec.retryPolicy` for pipeline-execution workloads. These are additive to the
mapping above:

| `spec.pipelineRef` present | Behavior |
|---------------------------|---------|
| Yes | Controller injects a `DCORE_PIPELINE_REF` env var into the Pod; the application resolves the pipeline at startup via the distributed-core SDK |
| No | Standard K8s workload; no pipeline injection |

---

## 5. Pod security defaults (all kinds)

The PodSpecBuilder (hub#1530) applies these defaults to every generated PodSpec:

| SecurityContext field | Default | Notes |
|-----------------------|---------|-------|
| `runAsNonRoot` | `true` | Image must define a non-root user |
| `readOnlyRootFilesystem` | `true` | Mount writable volumes explicitly |
| `allowPrivilegeEscalation` | `false` | |
| `capabilities.drop` | `["ALL"]` | |
| `seccompProfile.type` | `RuntimeDefault` | |

---

## 6. Status propagation

The WorkloadController writes back to `Workload.status` after reconcile:

| `status.phase` | Condition |
|---------------|-----------|
| `Pending` | Child object not yet Ready |
| `Running` | All replicas Ready (Deployment/StatefulSet) or Job active |
| `Succeeded` | Job completed successfully (`oneShot`/`cron`) |
| `Failed` | Pod CrashLoopBackOff or Job exhausted backoffLimit |
| `Unknown` | Informer out of sync |

---

## 7. Owner references and garbage collection

All child objects (Deployment/StatefulSet/Job/CronJob, Service, ServiceAccount,
RoleBinding) carry an `ownerReference` pointing to the parent `Workload` CR.
When the `Workload` is deleted, K8s cascades deletion to all owned objects.

---

*Update this document when hub#1527 (scaffold) or hub#1528 (PodSpecBuilder) introduces changes.*
