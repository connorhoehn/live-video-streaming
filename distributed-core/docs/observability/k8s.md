# Kubernetes Observability — Install Guide

> **Audience**: Platform engineers deploying distributed-core to a real
> (or local Colima) Kubernetes cluster. Covers the full observability
> stack: metrics scraping, dashboards, alerting, event reasons, audit
> policy, and log conventions.

---

## 1. Prerequisites

| Component | Version | Notes |
|---|---|---|
| Helm | ≥ 3.14 | `helm version` |
| kubectl | ≥ 1.28 | `kubectl version --client` |
| Colima (local) or cluster | any | `colima status` for local |
| cert-manager | ≥ 1.14 | Required for operator TLS |

---

## 2. Install kube-prometheus-stack

The recommended approach is the `kube-prometheus-stack` Helm chart,
which bundles Prometheus, Alertmanager, and Grafana with sensible
defaults and the Prometheus Operator CRDs (`ServiceMonitor`,
`PodMonitor`, `PrometheusRule`).

```bash
helm repo add prometheus-community https://prometheus-community.github.io/helm-charts
helm repo update

helm install dcore-prometheus prometheus-community/kube-prometheus-stack \
  --namespace distributed-core \
  --create-namespace \
  --set prometheus.prometheusSpec.scrapeInterval=30s \
  --set prometheus.prometheusSpec.evaluationInterval=30s \
  --set grafana.adminPassword=changeme \
  --set alertmanager.enabled=true
```

For production, use a values file instead of `--set`:

```bash
helm install dcore-prometheus prometheus-community/kube-prometheus-stack \
  --namespace distributed-core \
  -f helm/distributed-core-dashboard/values.yaml \
  --set prometheus.enabled=true
```

Verify:

```bash
kubectl get pods -n distributed-core | grep prometheus
# Expected: prometheus-dcore-prometheus-*, alertmanager-*, grafana-*
```

---

## 3. ServiceMonitor wiring

Two ServiceMonitors are provided in `k8s/observability/`:

### 3a. Operator metrics (`servicemonitor-dcore-operator.yaml`)

Scrapes the operator's `/metrics` endpoint on port `8081`.

```bash
kubectl apply -f k8s/observability/servicemonitor-dcore-operator.yaml -n distributed-core
```

Verify:

```bash
kubectl get servicemonitor dcore-operator -n distributed-core
```

The `release: dcore-prometheus` label on the ServiceMonitor must match
the Prometheus `serviceMonitorSelector`. This label is set by default in
the provided manifest. If you changed the Helm release name, update it:

```yaml
metadata:
  labels:
    release: <your-helm-release-name>
```

### 3b. Node PodMonitor (`podmonitor-dcore-node.yaml`)

Scrapes each distributed-core node pod's `/metrics` endpoint. Applied at
the StatefulSet level via pod labels.

```bash
kubectl apply -f k8s/observability/podmonitor-dcore-node.yaml -n distributed-core
```

### 3c. Dashboard backend

The dashboard backend exposes `/metrics` on port `9000` (shared with the
UI). The ServiceMonitor is included in the `distributed-core-dashboard`
Helm chart and is installed automatically.

---

## 4. Dashboard inventory

| Metric prefix | Source | Port | Path |
|---|---|---|---|
| `dcore_node_*` | distributed-core node StatefulSet | 9464 (opt-in) | `/metrics` |
| `dcore_*` (dashboard) | dashboard backend | 9000 | `/metrics` |
| `dcore_*` (operator) | operator binary | 8081 | `/metrics` |
| `dc_*` (spin-offs) | any Workload CR consumer | 9090 | `/metrics` |
| `kube_*` | kube-state-metrics (bundled) | auto | auto |
| `container_*` | cAdvisor (bundled) | auto | auto |
| `controller_runtime_*` | operator controller-runtime | 8081 | `/metrics` |

Access Grafana at http://localhost:3000 (after Tilt port-forward or
`kubectl port-forward`):

```bash
kubectl port-forward svc/dcore-prometheus-grafana 3000:80 -n distributed-core
```

---

## 5. PrometheusRule — alerting rules

Apply the pre-authored alert rules:

```bash
kubectl apply -f k8s/observability/prometheus-rules.yaml -n distributed-core
```

This creates a `PrometheusRule` CR with rules across five categories:

| Category | Example alerts |
|---|---|
| performance | `DcorePipelineHighLatency`, `DcoreHighRequestLatency` |
| capacity | `DcoreHighQueueDepth`, `DcoreContainerHighMemory` |
| health | `DcoreWorkloadDown`, `DcorePodCrashLooping`, `DcoreDeploymentReplicasMismatch` |
| security | `DcoreHighAuthFailureRate`, `DcoreAuthFailureBurst` |
| topology | `DcoreNodeLowPeerCount`, `DcoreNodeIsolated`, `DcoreRaftLeaderMissing` |

Verify the rules are loaded by Prometheus:

```bash
kubectl port-forward svc/dcore-prometheus-kube-prometheus 9090:9090 -n distributed-core
# Open http://localhost:9090/rules
```

### Tuning thresholds

Edit `k8s/observability/prometheus-rules.yaml` and re-apply. For
production, mount the file as a Helm values override:

```yaml
# values-prod.yaml
additionalPrometheusRulesMap:
  distributed-core:
    groups:
      - name: distributed-core.performance
        rules:
          - alert: DcorePipelineHighLatency
            expr: ...
            for: 10m    # relax for production bursty workloads
```

---

## 6. Alertmanager routing

The routing tree in `k8s/observability/alertmanager-config.yaml`
defines:

- **Critical** alerts → PagerDuty + Slack `#alerts-critical`
- **Warning** alerts → Slack `#alerts-warning`
- **Security** alerts → expedited 1m group_wait regardless of severity
- **Inhibit rules**: suppress warning when critical fires for same workload

To apply via kube-prometheus-stack Helm values:

```bash
helm upgrade dcore-prometheus prometheus-community/kube-prometheus-stack \
  --namespace distributed-core \
  --set-file alertmanager.config=k8s/observability/alertmanager-config.yaml
```

Replace placeholder values before applying:

```bash
kubectl create secret generic alertmanager-secrets \
  --from-literal=PD_SERVICE_KEY=<your-key> \
  --from-literal=SLACK_WEBHOOK_URL=https://hooks.slack.com/services/... \
  -n distributed-core
```

---

## 7. Kubernetes Event reasons

The operator emits `Events` on Workload, ScalingPolicy, Runbook, RunbookExecution,
Application, and ResourceClaim CRs. Each event carries `reason` (machine-readable)
and `message` (human-readable detail).

Inspect events:
```bash
# All events on a specific resource
kubectl describe workload my-service -n dcore-system

# Watch all dcore operator events in real-time
kubectl get events -n dcore-system \
  --field-selector reportingComponent=distributed-core-operator -w

# Filter by reason
kubectl get events -n dcore-system -o json | \
  jq '.items[] | select(.reason=="ReconcileFailed") | {name:.involvedObject.name, msg:.message}'
```

### Full reason taxonomy

#### Reconcile lifecycle

| Reason | Type | Involved Object | Description |
|---|---|---|---|
| `Reconciled` | Normal | Workload, ScalingPolicy, Application, ResourceClaim | Object reconciled successfully; child resources applied. |
| `ReconcileFailed` | Warning | any | Reconcile loop returned an error; requeued with backoff. |
| `GenerationSkipped` | Normal | any | `metadata.generation` matches `status.observedGeneration`; no-op. |
| `FinalizerAdded` | Normal | any | Cleanup finalizer registered on new object. |
| `FinalizerRemoved` | Normal | any | Finalizer removed; object deletion complete. |

#### Workload

| Reason | Type | Description |
|---|---|---|
| `DeploymentApplied` | Normal | `apps/v1.Deployment` created or updated. |
| `StatefulSetApplied` | Normal | `apps/v1.StatefulSet` created or updated. |
| `ServiceApplied` | Normal | Headless `v1.Service` created for StatefulSet. |
| `PdbApplied` | Normal | `policy/v1.PodDisruptionBudget` created or updated. |
| `ApplyFailed` | Warning | K8s API server rejected an apply; see message for detail. |
| `ScaleTargetUpdated` | Normal | `Deployment.spec.replicas` patched to match `spec.replicas`. |

#### ScalingPolicy + HPA

| Reason | Type | Description |
|---|---|---|
| `HpaApplied` | Normal | `autoscaling/v2.HorizontalPodAutoscaler` created or updated. |
| `HpaDeleted` | Normal | HPA removed because ScalingPolicy was deleted. |
| `WorkloadNotFound` | Warning | ScalingPolicy references a Workload that does not exist. |

#### Runbook + RunbookExecution

| Reason | Type | Description |
|---|---|---|
| `RunbookExecuted` | Normal | RunbookExecution reached `Succeeded` phase. |
| `RunbookStepStarted` | Normal | Individual step began executing. |
| `RunbookStepFailed` | Warning | Step returned non-zero exit or timeout. |
| `RunbookAborted` | Warning | RunbookExecution cancelled (phase → Aborted). |

#### Cluster membership + leader election

| Reason | Type | Involved Object | Description |
|---|---|---|---|
| `NodeJoined` | Normal | Application | A distributed-core node joined the cluster. `message` includes node ID + zone. |
| `NodeLeft` | Warning | Application | A node left or was evicted. |
| `LeaderElected` | Normal | Application | This operator replica won the `Lease` and is now leader. |
| `LeaderLost` | Warning | Application | Leader lock was not renewed in time; failover in progress. |

#### Alerting (Prometheus-routed)

| Reason | Type | Description |
|---|---|---|
| `ThresholdBreached` | Warning | A PrometheusRule alert fired; Alertmanager routed it back via webhook. |
| `ThresholdResolved` | Normal | Alert resolved; Alertmanager sent `resolved` notification. |

---

## 8. Audit policy

The audit policy configuration is documented in
`docs/k8s-control-plane/` and enforced via the `audit-policy` ConfigMap.
Key points:

- **Level `Metadata`** for all `core.distributed.dev` CRD operations
  (captures actor, resource, verb; no request body logged)
- **Level `Request`** for `ScalingPolicy` updates (captures spec changes)
- **Level `None`** for `GET /healthz` and `/metrics` scrape paths
  (reduces noise)

---

## 9. Log conventions

All operator logs follow structured JSON output:

```json
{
  "level": "info",
  "ts": "2026-05-06T03:00:00Z",
  "logger": "workload-reconciler",
  "msg": "reconciled",
  "namespace": "distributed-core",
  "workload": "my-service",
  "kind": "Deployment",
  "generation": 3
}
```

Log levels:
- `debug` — per-reconcile loop detail (off by default; set `LOG_LEVEL=debug`)
- `info` — reconcile outcomes, scaling events
- `warn` — transient errors, requeued items
- `error` — unrecoverable errors, operator panics

Aggregate logs with:

```bash
kubectl logs -l app.kubernetes.io/part-of=distributed-core -n distributed-core --follow
```

---

## 10. SLO pointers

| SLO | Expression | Target |
|---|---|---|
| API availability | `avg_over_time(dc_up[1h]) >= 0.999` | 99.9% |
| p95 request latency | `job:dcore_request_duration_seconds:p95 < 1` | < 1s |
| Pipeline error rate | `job:dcore_pipeline_error_rate < 0.01` | < 1% |
| Pod restart budget | `increase(kube_pod_container_status_restarts_total[1h]) < 3` | < 3/hr |

Recording rules for these are in `prometheus-rules.yaml` under the
`distributed-core.recording` group.

---

## 11. Tracing (future)

Distributed tracing is not yet implemented. The planned approach:

- OpenTelemetry SDK in each workload (auto-instrument HTTP + pipeline steps)
- OTLP export to Jaeger or Tempo (bundled in Helm chart when ready)
- Trace context propagated via W3C `traceparent` header

When tracing lands, the `dcore_pipeline_run_duration_seconds` histogram
will be augmented with a corresponding trace span per pipeline step.

---

## Quick reference

```bash
# Port-forwards for local observability
kubectl port-forward svc/dcore-prometheus-kube-prometheus 9090:9090 -n distributed-core &
kubectl port-forward svc/dcore-prometheus-grafana 3000:80 -n distributed-core &
kubectl port-forward svc/dcore-prometheus-alertmanager 9093:9093 -n distributed-core &

# Check scrape targets
open http://localhost:9090/targets

# Check firing alerts
open http://localhost:9093

# Grafana dashboards
open http://localhost:3000
```
