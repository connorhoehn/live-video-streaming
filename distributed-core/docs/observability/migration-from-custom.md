# Migration: custom observability → K8s-native

This document maps every symbol removed in the k8s-cleanup wave to its K8s-native
replacement. Use it to update consumers that imported from `distributed-core/controlplane`.

---

## Removed symbols and replacements

### Metrics

| Removed | Replacement | Notes |
|---|---|---|
| `MetricsTimeSeriesStore` | `Prometheus TSDB` | Metrics scraped from `/metrics` via ServiceMonitor. See `docs/observability/metrics-endpoint.md`. |
| `MetricsAggregator` | `Prometheus recording rules` | Precomputed aggregates in `k8s/observability/prometheus-rules.yaml` (`distributed-core.recording` group). |
| `GET /api/metrics` | `GET /metrics` (Prometheus format) | Operator exposes Prometheus-format metrics. Query via PromQL. |
| `GET /api/introspection` | PromQL queries | Use `dcore_*` metric names directly. |

### Alerting

| Removed | Replacement | Notes |
|---|---|---|
| `AlertHistory` | `core/v1.Event` via `EventRecorder` | `kubectl get events -n dcore-system --field-selector source=distributed-core-operator` |
| `AlertPipeline` | `PrometheusRule` + Alertmanager routes | Define alert expr in `k8s/observability/prometheus-rules.yaml`; route in `k8s/observability/alertmanager-config.yaml`. |
| `WebhookSender` | Alertmanager webhook receiver | Set `receivers[].webhookConfigs` in Alertmanager config. |
| `POST /api/alerting/rules` | `kubectl apply -f my-prometheusrule.yaml` | Rules are CRs; gitops-managed. |
| `GET /api/alerts` | `kubectl get events` or Alertmanager `/api/v2/alerts` | Routed alerts visible in Alertmanager UI. |
| `GET /api/anomalies` | PrometheusRule with `stddev_over_time` | Example in `docs/decisions/anomaly-detector-kill.md`. |

### Intelligence / policy engines

| Removed | Replacement | Notes |
|---|---|---|
| `AnomalyDetector` | `PrometheusRule` with `stddev_over_time / avg_over_time` | See `docs/decisions/anomaly-detector-kill.md` for ready-to-use rule. |
| `PolicyEngine` + `PolicyRule` | `PrometheusRule` CR | `expr` field replaces threshold condition; `for` replaces `durationMs`; `labels.severity` replaces action type. |
| `AutoScaler` | `ScalingPolicy` CRD + HPA | Create `ScalingPolicy` CR; operator reconciles to `HorizontalPodAutoscaler`. |
| `POST /api/policies` | `kubectl apply -f my-prometheusrule.yaml` | — |
| `GET /api/autoscaler` | `kubectl get hpa -n dcore-system` | — |

### Topology / operations

| Removed | Replacement | Notes |
|---|---|---|
| Topology WebSocket (`/ws`) | `list+watch ClusterMember CR` | `kubectl get clustermembers -n dcore-system -w` |
| `GET /api/topology` | ClusterMember CR status | Status conditions carry zone, region, role. |
| `ScalingController` (deprecated) | `ScalingPolicy` CRD | Will be deleted in task 1645. |

---

## Quick-reference PromQL equivalents

```promql
# Was: MetricsAggregator.getP95RequestDuration()
histogram_quantile(0.95, sum by (workload, le) (rate(dc_request_duration_seconds_bucket[5m])))

# Was: MetricsAggregator.getErrorRate()
sum by (workload) (rate(dcore_pipeline_step_errors_total[5m]))
/ sum by (workload) (rate(dcore_pipeline_step_executions_total[5m]))

# Was: AnomalyDetector z-score on reconcile duration
stddev_over_time(dcore_reconcile_duration_seconds[1h])
  / avg_over_time(dcore_reconcile_duration_seconds[1h]) > 0.5
```

---

## Grafana dashboard

A drop-in dashboard JSON for the metrics above is tracked in
`k8s/observability/` (see `docs/observability/k8s.md`).
Import via Grafana UI → Dashboards → Import → Upload JSON.
