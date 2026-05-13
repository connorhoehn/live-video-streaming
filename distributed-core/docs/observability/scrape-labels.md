# Scrape label conventions

**Hub task:** hub#1487  
**Date:** 2026-05-06

This document defines the mandatory and optional Prometheus labels injected via
relabeling so that PromQL queries are stable across releases and deployments.

---

## Mandatory labels (every distributed-core target)

| Label | Source | Value example | Notes |
|-------|--------|---------------|-------|
| `app.kubernetes.io/name` | K8s pod/service label | `dcore-node`, `dcore-dashboard` | Standard K8s recommended label; set in all Helm chart templates |
| `dc_component` | Static relabel in ServiceMonitor/PodMonitor | `node`, `dashboard`, `operator` | Distinguishes components in multi-component Grafana dashboards |
| `kubernetes_namespace` | `__meta_kubernetes_namespace` | `distributed-core` | Added by relabeling; enables namespace-scoped queries |

## Per-component labels

### distributed-core node (PodMonitor)

| Label | Source | Value example |
|-------|--------|---------------|
| `dc_node_id` | `__meta_kubernetes_pod_name` | `dcore-node-0`, `dcore-node-1` |
| `dc_component` | static | `node` |

### dashboard backend (ServiceMonitor)

| Label | Source | Value example |
|-------|--------|---------------|
| `dc_release` | `__meta_kubernetes_service_label_app` | `dcore-dashboard` |
| `dc_component` | static | `dashboard` |

### operator (ServiceMonitor — future, hub#1484)

| Label | Source | Value example |
|-------|--------|---------------|
| `dc_component` | static | `operator` |
| `dc_release` | `__meta_kubernetes_service_label_app` | `dcore-operator` |

## Relabeling snippet (copy-paste for new monitors)

```yaml
relabelings:
  # Component identifier (replace 'node' with actual component name).
  - targetLabel: dc_component
    replacement: node
  # Pod/service name → dc_node_id (for StatefulSet pods only).
  - sourceLabels: [__meta_kubernetes_pod_name]
    targetLabel: dc_node_id
  # Namespace passthrough.
  - sourceLabels: [__meta_kubernetes_namespace]
    targetLabel: kubernetes_namespace
```

## PromQL query conventions

Always scope queries to a component using `dc_component=`:

```promql
# Queue depth for all distributed-core nodes
dcore_queue_depth{dc_component="node"}

# Per-node breakdown
dcore_queue_depth{dc_component="node"} by (dc_node_id)

# Dashboard request rate
rate(http_requests_total{dc_component="dashboard"}[5m])
```

## Metric name prefix

All metrics emitted by distributed-core components use the `dcore_` prefix,
set via `MetricsRegistry(id, { namespace: 'dcore' })`.

Format: `dcore_<component>_<measurement>_{unit_suffix}`

Unit suffixes follow Prometheus conventions:
- `_total` — monotonic counter
- `_seconds` — duration
- `_bytes` — data size
- no suffix — gauge

Do **not** include component name in the metric itself; use the `dc_component`
label instead. Example: `dcore_queue_depth{dc_component="node"}` not
`dcore_node_queue_depth`.
